/**
 * 探针测试 + 「连不上」三态区分。
 *
 * 0.11.7 的价值在于把「连不上」拆开：DNS 解析失败 / 解析到了但 TCP 不通 /
 * TCP 通（说明问题不在网络）。三者给用户的处置完全不同，混成一句话等于没说。
 * 这里用注入的假 lookup/connect 覆盖三态，不依赖真实网络。
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { describeProbe, endpointOf, probeEndpoint } from '../lib/probe.js';
import { diagnoseStreamFailure } from '../lib/diagnose.js';
import { guardedStream } from '../lib/stream-guard.js';
import { normalizeConfig } from '../lib/config.js';

test('endpointOf：取 host/port，非法输入返回 null', () => {
  assert.deepEqual(endpointOf('https://a6api.shop/v1'), { host: 'a6api.shop', port: 443, protocol: 'https:' });
  assert.deepEqual(endpointOf('http://127.0.0.1:8080/v1'), { host: '127.0.0.1', port: 8080, protocol: 'http:' });
  assert.deepEqual(endpointOf('example.com'), { host: 'example.com', port: 443, protocol: 'https:' });
  assert.equal(endpointOf(''), null);
  assert.equal(endpointOf('::://bad'), null);
});

test('probeEndpoint：DNS 解析失败 → dns-failed，不再尝试 TCP', async () => {
  let connectCalled = false;
  const result = await probeEndpoint('https://dead.test/v1', {
    timeoutMs: 500,
    lookup: async () => { throw Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }); },
    connect: () => { connectCalled = true; return { once() {}, setTimeout() {}, destroy() {} }; },
  });
  assert.equal(result.verdict, 'dns-failed');
  assert.equal(result.dns.ok, false);
  assert.equal(result.dns.error, 'ENOTFOUND');
  assert.equal(connectCalled, false, 'DNS 都失败了就不该再建连接');
  assert.match(describeProbe(result).summary, /DNS 解析 dead\.test 失败/);
});

test('probeEndpoint：域名解析不到任何地址 → dns-failed', async () => {
  const result = await probeEndpoint('https://empty.test', {
    timeoutMs: 500, lookup: async () => [], connect: () => { throw new Error('should not connect'); },
  });
  assert.equal(result.verdict, 'dns-failed');
  assert.equal(result.dns.error, 'ENOTFOUND');
});

test('probeEndpoint：解析到了但 TCP 拒绝 → unreachable，summary 写明地址与错误码', async () => {
  const result = await probeEndpoint('https://dead-ip.test', {
    timeoutMs: 500,
    lookup: async () => [{ address: '31.13.84.34', family: 4 }],
    connect: () => {
      const handlers = {};
      const socket = {
        once(event, fn) { handlers[event] = fn; return socket; },
        setTimeout() { return socket; },
        destroy() {},
      };
      setImmediate(() => handlers.error?.(Object.assign(new Error('refused'), { code: 'ECONNREFUSED' })));
      return socket;
    },
  });
  assert.equal(result.verdict, 'unreachable');
  assert.equal(result.tcp.ok, false);
  assert.equal(result.tcp.error, 'ECONNREFUSED');
  const summary = describeProbe(result).summary;
  assert.match(summary, /31\.13\.84\.34/);
  assert.match(summary, /TCP 443 连不上/);
});

test('probeEndpoint：TCP 通过 → reachable', async () => {
  const result = await probeEndpoint('https://ok.test/v1', {
    timeoutMs: 500,
    lookup: async () => [{ address: '1.2.3.4', family: 4 }],
    connect: () => {
      const handlers = {};
      const socket = {
        once(event, fn) { handlers[event] = fn; return socket; },
        setTimeout() { return socket; },
        destroy() {},
      };
      setImmediate(() => handlers.connect?.());
      return socket;
    },
  });
  assert.equal(result.verdict, 'reachable');
  assert.equal(result.tcp.ok, true);
  assert.match(describeProbe(result).summary, /问题不在网络可达性/);
});

test('诊断文案随探针结论变化：三态各给不同处置', () => {
  const base = { code: 'UND_ERR_CONNECT_TIMEOUT' };
  const ctxBase = { provider: 'p', model: 'm', baseURL: 'https://x.test' };

  const reachable = diagnoseStreamFailure(base, { ...ctxBase,
    probeVerdict: 'reachable', probeSummary: 'x.test 可连通（解析到 1.2.3.4，TCP 443 用时 20ms）' });
  assert.match(reachable.cause, /实测：x\.test 可连通/);
  assert.match(reachable.solution, /不是本机出不去/);
  assert.match(reachable.solution, /curl -sS -m 8 https:\/\/x\.test\/v1\/models/);

  const dnsFailed = diagnoseStreamFailure(base, { ...ctxBase, probeVerdict: 'dns-failed', probeSummary: 'DNS 解析 x.test 失败（ENOTFOUND）' });
  assert.match(dnsFailed.solution, /DNS 被污染|解析不出/);

  const unreachable = diagnoseStreamFailure(base, { ...ctxBase, probeVerdict: 'unreachable', probeSummary: 'TCP 443 连不上' });
  assert.match(unreachable.solution, /HTTPS_PROXY/);
  assert.match(unreachable.solution, /只作用于控制面/);

  for (const d of [reachable, dnsFailed, unreachable]) assert.equal(d.probe, ctxBase.probeVerdict ?? d.probe);
});

test('没有探针结论时退回通用文案（不假装探测过）', () => {
  const d = diagnoseStreamFailure({ code: 'ECONNREFUSED' }, { baseURL: 'https://x.test', provider: 'p', model: 'm' });
  assert.doesNotMatch(d.cause, /实测：/);
  assert.match(d.solution, /curl -sS -m 8 https:\/\/x\.test\/v1\/models/);
});

const cfg = normalizeConfig({
  maxSwitchesPerCall: 0, sameRouteRetries: 0,
  firstResponseTimeoutMs: 5000, firstResponseBudgetMs: 5000, streamStallTimeoutMs: 5000,
  switchOnThrown: true,
});

function failingStream() {
  return (async function* () {
    const error = new TypeError('fetch failed');
    error.cause = Object.assign(new Error('timeout'), { code: 'UND_ERR_CONNECT_TIMEOUT' });
    throw error;
  })();
}

test('guardedStream 会在连接类失败时探活，并把结论写进错误与事件', async () => {
  const events = [];
  const probes = [];
  const stream = guardedStream({
    options: { provider: 'a6api-a6-1', model: 'm1' },
    cfg,
    openStream: () => failingStream(),
    planSwitch: async () => ({ ok: false, reason: 'no-candidate' }),
    onFailure: () => {}, onSuccess: () => {}, onEvent: (e) => events.push(e), onUsage: () => {},
    resolveBaseURL: () => 'https://api.dead.test',
    probe: async (url, opts) => {
      probes.push([url, opts.timeoutMs]);
      return { host: 'api.dead.test', port: 443, dns: { ok: true, addresses: ['31.13.84.34'], error: '' },
        tcp: { ok: false, ms: 3000, error: 'ETIMEDOUT' }, verdict: 'unreachable' };
    },
  });

  let thrown;
  try { for await (const chunk of stream) void chunk; } catch (error) { thrown = error; }

  assert.deepEqual(probes, [['https://api.dead.test', 5000]], '应恰好探一次，且用配置的超时');
  assert.match(thrown.message, /实测：DNS 把 api\.dead\.test 解析到 31\.13\.84\.34，但 TCP 443 连不上/);
  const probeEvent = events.find(e => e.type === 'probe');
  assert.ok(probeEvent, '探活结论应落进事件日志');
  assert.equal(probeEvent.verdict, 'unreachable');
});

test('guardedStream 非连接类失败不探活（不拖慢失败反馈）', async () => {
  const probes = [];
  const stream = guardedStream({
    options: { provider: 'p', model: 'm' },
    cfg,
    openStream: async function* () { throw Object.assign(new Error('invalid api key'), { code: 'AUTH' }); },
    planSwitch: async () => ({ ok: false, reason: 'x' }),
    onFailure: () => {}, onSuccess: () => {}, onEvent: () => {}, onUsage: () => {},
    resolveBaseURL: () => 'https://x.test',
    probe: async (...args) => { probes.push(args); return { verdict: 'reachable' }; },
  });
  try { for await (const chunk of stream) void chunk; } catch { /* 预期抛出 */ }
  assert.equal(probes.length, 0, '鉴权失败与网络无关，不该探活');
});

test('探针自身抛错不影响主错误', async () => {
  const stream = guardedStream({
    options: { provider: 'p', model: 'm' },
    cfg,
    openStream: () => failingStream(),
    planSwitch: async () => ({ ok: false, reason: 'x' }),
    onFailure: () => {}, onSuccess: () => {}, onEvent: () => {}, onUsage: () => {},
    resolveBaseURL: () => 'https://x.test',
    probe: async () => { throw new Error('probe exploded'); },
  });
  let thrown;
  try { for await (const chunk of stream) void chunk; } catch (error) { thrown = error; }
  assert.ok(thrown);
  assert.match(thrown.message, /连不上模型服务/);
  assert.doesNotMatch(thrown.message, /probe exploded/);
});
