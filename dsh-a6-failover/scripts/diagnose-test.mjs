/**
 * diagnose.js 的单元测试：纯函数，直接喂假错误。
 *
 * 这些用例对应 0.11.4 现场真实踩过的坑，改诊断文案时不要把它们删掉——
 * 它们锁住的不是措辞，是「必须指出该改哪个配置」这件事。
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  compactDiagnosis, deepCode, diagnoseControlFailure, diagnoseStreamFailure,
  formatDiagnosis, isConnectFailure,
} from '../lib/diagnose.js';

test('deepCode 能挖出 fetch 的 cause 里的 undici 码', () => {
  const error = new TypeError('fetch failed');
  error.cause = Object.assign(new Error('connect timeout'), { code: 'UND_ERR_CONNECT_TIMEOUT' });
  assert.equal(deepCode(error), 'UND_ERR_CONNECT_TIMEOUT');
});

test('deepCode 在完全没有 code 时退回 message 里的码', () => {
  assert.equal(deepCode(new Error('request failed EAI_AGAIN')), 'EAI_AGAIN');
});

test('isConnectFailure 认 undici 与 errno 两套码', () => {
  for (const code of ['UND_ERR_CONNECT_TIMEOUT', 'ECONNREFUSED', 'ENOTFOUND', 'ETIMEDOUT', 'NETWORK']) {
    assert.equal(isConnectFailure(code), true, code);
  }
  assert.equal(isConnectFailure('A6_BAD_JSON'), false);
  assert.equal(isConnectFailure(''), false);
});

test('A6_BAD_JSON：必须指出「打开 /api/status 看是不是 HTML」', () => {
  const error = Object.assign(new Error('控制面返回了无效 JSON'), { code: 'A6_BAD_JSON', status: 200 });
  const d = diagnoseControlFailure(error, { controlBase: 'https://a6api.vip' });
  assert.equal(d.severity, 'fatal');
  assert.match(d.title, /a6api\.vip/);
  assert.match(d.cause, /不是 JSON/);
  assert.match(d.solution, /\/api\/status/);
  assert.match(d.solution, /HTML/);
});

test('A6_NETWORK：给出可直接粘的 curl 探针和控制面地址', () => {
  const error = Object.assign(new TypeError('fetch failed'), { code: 'A6_NETWORK' });
  error.cause = Object.assign(new Error('timeout'), { code: 'UND_ERR_CONNECT_TIMEOUT' });
  const d = diagnoseControlFailure(error, { controlBase: 'https://api.a6api.vip' });
  assert.match(d.cause, /UND_ERR_CONNECT_TIMEOUT/);
  assert.match(d.solution, /curl -sS -m 8 https:\/\/api\.a6api\.vip\/api\/status/);
});

test('A6_NETWORK：配了代理时要在原因里写明', () => {
  const error = Object.assign(new Error('网络失败或站点跳转'), { code: 'A6_NETWORK' });
  const d = diagnoseControlFailure(error, { controlBase: 'https://x.test', proxyUrl: 'http://127.0.0.1:7897' });
  assert.match(d.solution, /已配置代理 http:\/\/127\.0\.0\.1:7897/);
});

test('A6_PROXY：指向代理端口本身，而不是站点', () => {
  const error = Object.assign(new Error('代理连接失败：ECONNREFUSED'), { code: 'A6_PROXY' });
  const d = diagnoseControlFailure(error, { controlBase: 'https://x.test', proxyUrl: 'http://127.0.0.1:7897' });
  assert.match(d.title, /代理/);
  assert.match(d.solution, /代理软件正在运行/);
});

test('A6_HTTP 401/404/429 各自给出不同处置', () => {
  const unauthorized = diagnoseControlFailure(
    Object.assign(new Error('控制面 HTTP 401'), { code: 'A6_HTTP', status: 401 }), {});
  assert.match(unauthorized.solution, /访问令牌/);

  const notFound = diagnoseControlFailure(
    Object.assign(new Error('控制面 HTTP 404'), { code: 'A6_HTTP', status: 404 }), { controlBase: 'https://x.test' });
  assert.match(notFound.cause, /api\/marketplace\/pins/);

  const limited = diagnoseControlFailure(
    Object.assign(new Error('控制面 HTTP 429'), { code: 'A6_HTTP', status: 429 }), {});
  assert.equal(limited.severity, 'degraded');
});

test('没有 code 的普通 Error 也能按 message 兜底分类', () => {
  const d = diagnoseControlFailure(new Error('控制面返回了无效 JSON'), { controlBase: 'https://x.test' });
  assert.equal(d.code, 'A6_BAD_JSON');
});

test('控制面返回 HTML 的解析失败不能被当成「站点还活着」', () => {
  // 这条锁的是 0.11.4 的根因：A6_BAD_JSON 曾经不算控制面失败，熔断永不触发。
  const error = Object.assign(new Error('控制面返回了无效 JSON'), { code: 'A6_BAD_JSON' });
  const d = diagnoseControlFailure(error, { controlBase: 'https://a6api.vip' });
  assert.equal(d.severity, 'fatal');
  assert.notEqual(d.code, '');
});

test('diagnoseStreamFailure：连接失败要说明「站点侧不会有调用记录」', () => {
  const d = diagnoseStreamFailure(
    { code: 'UND_ERR_CONNECT_TIMEOUT', message: 'fetch failed' },
    { provider: 'a6api-a6-1', model: 'deepseek-v4.1-flash-1017', baseURL: 'https://api.a6api.vip' });
  assert.equal(d.kind, 'network');
  assert.match(d.cause, /不会留下任何调用记录/);
  assert.match(d.solution, /curl -sS -m 8 https:\/\/api\.a6api\.vip\/v1\/models/);
  assert.match(d.solution, /HTTPS_PROXY/);
  assert.match(d.solution, /只作用于控制面/);
});

test('diagnoseStreamFailure：非连接类失败返回 null（交给上层兜底文案）', () => {
  assert.equal(diagnoseStreamFailure({ code: 'STREAM_FAILURE' }, {}), null);
});

test('diagnoseStreamFailure：401 / 额度 / 模型名各有专属诊断', () => {
  assert.equal(diagnoseStreamFailure({ code: 'UNAUTHORIZED' }, {}).kind, 'credential');
  assert.equal(diagnoseStreamFailure({ code: 'QUOTA' }, {}).kind, 'quota');
  const model = diagnoseStreamFailure({ code: 'MODEL_NOT_FOUND' }, { model: 'x-1' });
  assert.match(model.title, /x-1/);
});

test('formatDiagnosis 把三段拼成宿主可直接显示的文字', () => {
  const text = formatDiagnosis({ title: '标题', cause: '原因', solution: '办法' });
  assert.equal(text, '**标题**\n原因：原因\n解决：办法');
  assert.equal(formatDiagnosis(null), '');
});

test('compactDiagnosis 只留关键字段，不把长文案写进日志', () => {
  const compact = compactDiagnosis({ code: 'A6_BAD_JSON', severity: 'fatal', title: 't', solution: 's' });
  assert.deepEqual(compact, { code: 'A6_BAD_JSON', severity: 'fatal', kind: 'control', title: 't', hint: 's' });
  assert.equal(compactDiagnosis(null), null);
});
