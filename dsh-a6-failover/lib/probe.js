/**
 * 主机可达性探针：把「连不上」拆成 DNS / TCP 两段来看。
 *
 * 为什么需要它：0.11.6 已经能把错误说清楚（`UND_ERR_CONNECT_TIMEOUT`），
 * 但「连不上」仍然是一句话——到底是域名解析不出地址、解析到了死 IP、
 * 还是 TCP 被拒、还是网络能到只是站点在 502？这三者对用户的处置完全不同：
 *   - DNS 被污染 / 解析失败 → 换入口域名，或改 DNS
 *   - TCP 不通（解析出的地址连不上）→ 换入口域名，或给主进程配代理
 *   - TCP 通但请求失败 → 与网络无关，去查鉴权 / 模型名 / 站点状态
 * 单看错误码区分不出来，必须真的探一次。所以这里做最小探针：
 * 解析 + 建一条 TCP 连接，够了。不发业务请求、不带凭据。
 *
 * 依赖注入是为了可测：`lookup` / `connect` 都可由调用方替换，
 * 默认实现用 node:dns 与 node:net，不碰业务代码。
 */

import dns from 'node:dns/promises';
import net from 'node:net';

const DEFAULT_TIMEOUT_MS = 5000;

/** 从 baseURL 里取 host / port；不是合法 URL 时返回 null。 */
export function endpointOf(baseURL) {
  const text = String(baseURL || '').trim();
  if (!text) return null;
  let url;
  try { url = new URL(text.includes('://') ? text : `https://${text}`); } catch { return null; }
  if (!url.hostname) return null;
  const port = Number(url.port) || (url.protocol === 'http:' ? 80 : 443);
  return { host: url.hostname, port, protocol: url.protocol };
}

/**
 * 给 Promise 套一个超时。
 *
 * 返回 `{ settled: true, value }` 或 `{ settled: false }`——**不用 `error` 字段做区分**，
 * 因为被包装的 Promise 自己的成功返回值里也可能带 `error`（探针结果就是这样），
 * 靠字段存在与否判断会永远走「失败」分支。
 */
function withTimeout(promise, ms) {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({ settled: false });
    }, ms);
    timer.unref?.();
    Promise.resolve(promise).then(
      (value) => { if (!settled) { settled = true; clearTimeout(timer); resolve({ settled: true, value }); } },
      (error) => { if (!settled) { settled = true; clearTimeout(timer); resolve({ settled: true, value: Promise.reject ? undefined : undefined, error }); } },
    );
  });
}

function errorCodeOf(error, fallback) {
  const direct = error?.code || error?.message || '';
  return String(direct || fallback);
}

/**
 * 探一个地址。
 *
 * @param {string} baseURL  provider 的 baseURL（或控制面地址）
 * @param {object} [options]
 * @param {number} [options.timeoutMs] 每段各自的超时，默认 5s
 * @param {Function} [options.lookup]  替换 DNS 解析（测试用）
 * @param {Function} [options.connect] 替换 TCP 连接（测试用）
 * @returns {Promise<{ host, port, dns, tcp, verdict }>}
 *   verdict: 'dns-failed' | 'unreachable' | 'reachable'
 */
export async function probeEndpoint(baseURL, options = {}) {
  const endpoint = endpointOf(baseURL);
  if (!endpoint) {
    return {
      host: '', port: 0,
      dns: { ok: false, addresses: [], error: 'INVALID_URL' },
      tcp: { ok: false, ms: 0, error: '' },
      verdict: 'dns-failed',
    };
  }
  const timeoutMs = Math.max(200, Number(options.timeoutMs) || DEFAULT_TIMEOUT_MS);
  const lookup = options.lookup || (async (host) => dns.lookup(host, { all: true }));
  const connect = options.connect || ((host, port) => net.connect({ host, port }));

  // ---- 1) DNS ----
  const lookupOutcome = await withTimeout(lookup(endpoint.host), timeoutMs);
  if (!lookupOutcome.settled) {
    return { ...endpoint, dns: { ok: false, addresses: [], error: 'DNS_TIMEOUT' },
      tcp: { ok: false, ms: 0, error: '' }, verdict: 'dns-failed' };
  }
  if (lookupOutcome.error) {
    return { ...endpoint, dns: { ok: false, addresses: [], error: errorCodeOf(lookupOutcome.error, 'DNS_FAILED') },
      tcp: { ok: false, ms: 0, error: '' }, verdict: 'dns-failed' };
  }
  const rows = Array.isArray(lookupOutcome.value) ? lookupOutcome.value : [lookupOutcome.value];
  const addresses = rows
    .map((row) => (typeof row === 'string' ? row : row?.address))
    .filter(Boolean);
  if (!addresses.length) {
    return { ...endpoint, dns: { ok: false, addresses: [], error: 'ENOTFOUND' },
      tcp: { ok: false, ms: 0, error: '' }, verdict: 'dns-failed' };
  }
  const dnsResult = { ok: true, addresses, error: '' };

  // ---- 2) TCP：连解析出来的第一个地址即可代表「这台机器能不能到」 ----
  const target = addresses[0];
  const startedAt = Date.now();
  const connectOutcome = await withTimeout(new Promise((resolve) => {
    let socket;
    try { socket = connect(target, endpoint.port); } catch (error) {
      resolve({ ok: false, error: errorCodeOf(error, 'CONNECT_FAILED') });
      return;
    }
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      try { socket.destroy(); } catch { /* 已关 */ }
      resolve(value);
    };
    socket.once('connect', () => finish({ ok: true, error: '' }));
    socket.once('error', (error) => finish({ ok: false, error: errorCodeOf(error, 'CONNECT_FAILED') }));
    socket.setTimeout?.(timeoutMs, () => finish({ ok: false, error: 'ETIMEDOUT' }));
  }), timeoutMs + 200);

  if (!connectOutcome.settled) {
    return { ...endpoint, dns: dnsResult, tcp: { ok: false, ms: Date.now() - startedAt, error: 'ETIMEDOUT' }, verdict: 'unreachable' };
  }
  const tcp = connectOutcome.error
    ? { ok: false, ms: Date.now() - startedAt, error: errorCodeOf(connectOutcome.error, 'CONNECT_FAILED') }
    : { ok: Boolean(connectOutcome.value?.ok), ms: Date.now() - startedAt, error: String(connectOutcome.value?.error || '') };
  return { ...endpoint, dns: dnsResult, tcp, verdict: tcp.ok ? 'reachable' : 'unreachable' };
}

/**
 * 把探针结果写成人话。
 *
 * 返回的 `verdict` 供上层分类，`summary` 供诊断文案直接引用。
 */
export function describeProbe(result) {
  if (!result) return { verdict: 'unknown', summary: '未探测' };
  const host = result.host || '该主机';
  const addresses = (result.dns?.addresses || []).join(', ');
  if (result.verdict === 'dns-failed') {
    return {
      verdict: 'dns-failed',
      summary: `DNS 解析 ${host} 失败（${result.dns?.error || '无可用地址'}）`,
    };
  }
  if (result.verdict === 'unreachable') {
    return {
      verdict: 'unreachable',
      summary: `DNS 把 ${host} 解析到 ${addresses}，但 TCP ${result.port} 连不上（${result.tcp?.error || '超时'}，耗时 ${result.tcp?.ms ?? 0}ms）`,
    };
  }
  return {
    verdict: 'reachable',
    summary: `${host} 可连通（解析到 ${addresses}，TCP ${result.port} 用时 ${result.tcp?.ms ?? 0}ms）——问题不在网络可达性`,
  };
}
