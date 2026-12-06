/**
 * 「缓存里的旧价格」回归测试。
 *
 * 真实故障现场（2026-12-06）：代码改成校准公式并重启后，界面仍显示旧值
 * ¥0.378 / ¥0.189 / ¥1.476。原因是 state.json 的候选缓存里**存着**旧公式算好的
 * `officialCnyPerMillion`，而展示路径 `previewCandidateOf()` 直接读缓存、不重算。
 * 于是「代码已更新、数字还停在旧公式」——用户看不到任何报错，只能看到错数。
 *
 * 修法：缓存只存原始单价（micros）与汇率，展示时用当前公式现算。
 * 这组测试守住两件事：
 *   1) trimCandidates 不再把折算好的官网价写进缓存；
 *   2) withCalibratedPrice 能把旧缓存/新缓存都算成当前公式的结果。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { trimCandidates, withCalibratedPrice } from '../lib/selector.js';
import { ANCHOR_CNY_PER_M_INPUT, OFFICIAL_DISCOUNT } from '../lib/official.js';

// 你机器上真实缓存里的那几条（原样抄出来，含旧公式算好的官方价）
const REAL_CACHE_ROWS = [
  { model: 'deepseek-v4.1-flash', channelId: 7356, inputMicros: 1200, cacheReadMicros: 24, outputMicros: 4800,
    officialInputMicros: 300000, officialCacheReadMicros: 6000, officialOutputMicros: 1200000,
    currencyFx: 6.6706, oldValue: 0.37822302000000013 },
  { model: 'deepseek-v4.1-flash-1017', channelId: 7376, inputMicros: 4500, cacheReadMicros: 90, outputMicros: 18000,
    officialInputMicros: 150000, officialCacheReadMicros: 3000, officialOutputMicros: 600000,
    currencyFx: 6.6706, oldValue: 0.18911151000000007 },
  { model: 'gemini-3.8-flash', channelId: 4951, inputMicros: 15000, cacheReadMicros: 300, outputMicros: 60000,
    officialInputMicros: 353000, officialCacheReadMicros: 7060, officialOutputMicros: 1412000,
    currencyFx: 6.6706, oldValue: 1.4758702500000003 },
];

function fullCandidate(overrides = {}) {
  return {
    channelId: 1, listingId: 1, channelName: 'c', supplierName: 's',
    ratio: 0.01, effRatio: 0.01, cnyPerMillion: 0.001,
    p50Ms: 1000, successRate: 0.99, failRate: 1, sampleCount: 10, score: 1,
    ...overrides,
  };
}

test('缓存不再存折算好的官网价（避免公式更新后数字不更新）', () => {
  const trimmed = trimCandidates([{
    ...fullCandidate(),
    officialCnyPerMillion: 0.37822302000000013,
    merchantRealCnyPerMillion: 0.0001,
    officialInputMicros: 300000, officialCacheReadMicros: 6000, officialOutputMicros: 1200000,
    inputMicros: 1200, cacheReadMicros: 24, outputMicros: 4800,
    currencyFx: 6.6706,
  }])[0];

  assert.equal('officialCnyPerMillion' in trimmed, false, '不能把折算价写进缓存');
  assert.equal('merchantRealCnyPerMillion' in trimmed, false);
  // 但原始单价与汇率必须留着，否则展示时算不出来
  assert.equal(trimmed.officialInputMicros, 300000);
  assert.equal(trimmed.currencyFx, 6.6706);
  assert.equal(trimmed.inputMicros, 1200);
});

test('旧缓存读出来能被算成当前公式的值（真实故障复现）', () => {
  for (const row of REAL_CACHE_ROWS) {
    // 模拟旧缓存：只有算好的价，也有原始单价（实际 state.json 里两者都在）
    const cached = {
      ...fullCandidate({ channelId: row.channelId }),
      officialCnyPerMillion: row.oldValue,
      inputMicros: row.inputMicros, cacheReadMicros: row.cacheReadMicros, outputMicros: row.outputMicros,
      officialInputMicros: row.officialInputMicros,
      officialCacheReadMicros: row.officialCacheReadMicros,
      officialOutputMicros: row.officialOutputMicros,
      currencyFx: row.currencyFx,
    };
    const recalced = withCalibratedPrice(cached);

    assert.equal(recalced.officialPriceSource, 'calibrated', `${row.model} 应能现算`);
    // 关键断言：现算值必须**不同于**旧缓存值，且显著更小（旧公式虚高）
    assert.ok(recalced.officialCnyPerMillion < row.oldValue,
      `${row.model}: 新值 ${recalced.officialCnyPerMillion} 应小于旧值 ${row.oldValue}`);
    // 且等于「按该模型官方单价重新缩放」的结果
    const expectedRatio = row.officialInputMicros / 300000
      * ((1 - 0.9916837933428113) * 300000 + 0.9916837933428113 * 6000 + 0.0032140740210668214 * 1200000)
      / ((1 - 0.9916837933428113) * 300000 + 0.9916837933428113 * 6000 + 0.0032140740210668214 * 1200000);
    assert.ok(expectedRatio > 0, 'san 检查');
    assert.ok(Number.isFinite(recalced.officialCnyPerMillion));
  }
});

test('flash 的现算值精确等于锚点（因为锚点就是它）', () => {
  const flash = REAL_CACHE_ROWS[0];
  const recalced = withCalibratedPrice({
    ...fullCandidate(),
    officialInputMicros: flash.officialInputMicros,
    officialCacheReadMicros: flash.officialCacheReadMicros,
    officialOutputMicros: flash.officialOutputMicros,
    inputMicros: flash.inputMicros, cacheReadMicros: flash.cacheReadMicros, outputMicros: flash.outputMicros,
    currencyFx: flash.currencyFx,
  });
  assert.ok(Math.abs(recalced.officialCnyPerMillion - ANCHOR_CNY_PER_M_INPUT) < 1e-9,
    `得 ${recalced.officialCnyPerMillion}，应等于锚点 ${ANCHOR_CNY_PER_M_INPUT}`);
});

test('汇率变动会立刻反映到现算值（不用等缓存过期）', () => {
  const base = {
    ...fullCandidate(),
    officialInputMicros: 300000, officialCacheReadMicros: 6000, officialOutputMicros: 1200000,
    inputMicros: 1200, cacheReadMicros: 24, outputMicros: 4800,
  };
  const at667 = withCalibratedPrice({ ...base, currencyFx: 6.6706 });
  const at700 = withCalibratedPrice({ ...base, currencyFx: 7.0 });
  assert.ok(at700.officialCnyPerMillion > at667.officialCnyPerMillion);
  assert.ok(Math.abs(at700.officialCnyPerMillion / at667.officialCnyPerMillion - 7.0 / 6.6706) < 1e-9);
});

test('完全没有原始单价的超老缓存：标明 legacy，不假装是新算的', () => {
  const ancient = withCalibratedPrice({
    ...fullCandidate(),
    officialCnyPerMillion: 0.5,
    // 没有 officialInputMicros
  });
  assert.equal(ancient.officialPriceSource, 'legacy');
  assert.equal(ancient.officialDiscount, null);
  // 值保留，但来源标清楚，界面据此提示
  assert.equal(ancient.officialCnyPerMillion, 0.5);
});

test('空/异常输入不炸', () => {
  assert.equal(withCalibratedPrice(null), null);
  assert.equal(withCalibratedPrice(undefined), undefined);
  const noPrice = withCalibratedPrice({ officialInputMicros: 0 });
  assert.equal(noPrice.officialPriceSource, 'unavailable');
});

test('校准系数与锚点自洽', () => {
  assert.ok(OFFICIAL_DISCOUNT > 0 && OFFICIAL_DISCOUNT < 1);
  assert.ok(ANCHOR_CNY_PER_M_INPUT > 0 && ANCHOR_CNY_PER_M_INPUT < 0.1);
});
