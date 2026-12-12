/**
 * 数据面失败的用户可见文案：必须自带「原因 + 怎么验证」。
 *
 * 0.11.4 现场：模型请求因 DNS 污染连不上，`stream-guard` 把
 * `UND_ERR_CONNECT_TIMEOUT` 折叠成 `STREAM_FAILURE`，68 条日志一模一样，
 * DSH 界面上也只有一句「模型流抛出异常」。用户无法判断该改配置还是换站点。
 * 这里锁住两件事：
 *   1. 连接类错误码不再被折叠（原样透出，便于 grep）
 *   2. 交出去的 message 里带可执行的验证命令
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { guardedStream } from '../lib/stream-guard.js';
import { normalizeConfig } from '../lib/config.js';

const cfg = normalizeConfig({
  maxSwitchesPerCall: 0,
  sameRouteRetries: 0,
  firstResponseTimeoutMs: 5000,
  firstResponseBudgetMs: 5000,
  streamStallTimeoutMs: 5000,
  switchOnThrown: true,
});

/** 让 openStream 抛一个带 cause 的连接错误。 */
async function* throwingStream() {
  const error = new TypeError('fetch failed');
  error.cause = Object.assign(new Error('connect ECONNREFUSED'), { code: 'UND_ERR_CONNECT_TIMEOUT' });
  throw error;
}

test('连接失败：failure.code 保留底层码，message 带诊断与验证命令', async () => {
  const seen = [];
  const stream = guardedStream({
    options: { provider: 'a6api-a6-1', model: 'm1' },
    cfg,
    openStream: () => throwingStream(),
    planSwitch: async () => ({ ok: false, reason: 'no-candidate' }),
    onFailure: (failure) => seen.push(failure),
    onSuccess: () => {},
    onEvent: () => {},
    onUsage: () => {},
    resolveBaseURL: () => 'https://api.a6api.vip',
  });

  let thrown;
  try {
    for await (const chunk of stream) {
      void chunk;
    }
  } catch (error) { thrown = error; }

  assert.ok(thrown, '连接失败最终必须抛出，不能静默成功');
  assert.match(thrown.message, /连不上模型服务/, 'message 要说清是连不上，而不是含糊的 STREAM_FAILURE');
  assert.match(thrown.message, /原因：/);
  assert.match(thrown.message, /解决：/);
  assert.match(thrown.message, /curl -sS -m 8 https:\/\/api\.a6api\.vip\/v1\/models/, '要给出可直接执行的验证命令');

  assert.ok(seen.length >= 1, '仍然要触发 onFailure，让统计与拉黑照常工作');
  assert.equal(seen[0].code, 'UND_ERR_CONNECT_TIMEOUT', '连接类错误码不能被折叠成 STREAM_FAILURE');
});

test('非连接类失败：兜底文案说清试了几次、换了几家', async () => {
  const stream = guardedStream({
    options: { provider: 'a6api-a6-1', model: 'm2' },
    cfg,
    openStream: async function* () { throw Object.assign(new Error('模型流抛出异常'), { code: 'SOMETHING_ODD' }); },
    planSwitch: async () => ({ ok: false, reason: 'no-candidate' }),
    onFailure: () => {},
    onSuccess: () => {},
    onEvent: () => {},
    onUsage: () => {},
    resolveBaseURL: () => 'https://x.test',
  });

  let thrown;
  try { for await (const chunk of stream) void chunk; } catch (error) { thrown = error; }
  assert.ok(thrown);
  assert.match(thrown.message, /这一轮没跑通/);
  assert.match(thrown.message, /已尝试 \d+ 次、换过 \d+ 家商家/);
  assert.match(thrown.message, /解决：/);
});
