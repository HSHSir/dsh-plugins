/**
 * 官网真实价的校准测试。
 *
 * 核心断言只有一条，但它很重要：**用 DS 官网的真实账单反代，必须回到账单本身**。
 * 这条守住之后，「官网对比」这个数字才有意义——否则它只是拿挂牌价乘了乘 token。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  OFFICIAL_ANCHOR,
  OFFICIAL_STRUCTURE,
  STANDARD_CACHE_HIT,
  STANDARD_OUTPUT_RATIO,
  ANCHOR_CNY_PER_M_INPUT,
  OFFICIAL_DISCOUNT,
  officialRealPrice,
  microsFromRealPrice,
  fxFreshness,
  FX_SNAPSHOT_TTL_MS,
  structureSummary,
} from '../lib/official.js';

// 站点给 deepseek-v4.1-flash 的挂牌价（实测）
const FLASH = { input: 300000, cacheRead: 6000, output: 1200000 };
const FX = 6.6706;

test('标准结构直接由 DS 官网真实明细算出，不是拍脑袋的常数', () => {
  const inputTotal = OFFICIAL_STRUCTURE.cachedInput + OFFICIAL_STRUCTURE.uncachedInput;
  assert.ok(Math.abs(STANDARD_CACHE_HIT - OFFICIAL_STRUCTURE.cachedInput / inputTotal) < 1e-12);
  assert.ok(Math.abs(STANDARD_OUTPUT_RATIO - OFFICIAL_STRUCTURE.output / inputTotal) < 1e-12);
  // 实测值：命中率极高、输出占比极小——与旧默认 95% / 3% 差得很远
  assert.ok(STANDARD_CACHE_HIT > 0.99, `命中率应 >99%，实际 ${STANDARD_CACHE_HIT}`);
  assert.ok(STANDARD_OUTPUT_RATIO < 0.005, `输出比应 <0.5%，实际 ${STANDARD_OUTPUT_RATIO}`);
});

test('反代验证：官网真实价 × 30 天 token ≈ 账单 ¥15.99', () => {
  const { cnyPerMInput } = officialRealPrice(FLASH, FX);
  assert.ok(cnyPerMInput > 0);
  // 用同一套结构还原总花费
  const totalInputTokens = OFFICIAL_ANCHOR.tokens / (1 + STANDARD_OUTPUT_RATIO);
  const total = (totalInputTokens / 1e6) * cnyPerMInput;
  // 单日结构外推到 30 天会有零点几个百分点的误差，1% 以内即算闭环
  const error = Math.abs(total - OFFICIAL_ANCHOR.cny) / OFFICIAL_ANCHOR.cny;
  assert.ok(error < 0.01, `反代得 ¥${total.toFixed(2)}，与 ¥${OFFICIAL_ANCHOR.cny} 误差 ${(error * 100).toFixed(2)}%`);
});

test('校准系数显著低于 1：挂牌价直算会高估官网收费', () => {
  assert.ok(OFFICIAL_DISCOUNT > 0.5 && OFFICIAL_DISCOUNT < 0.7, `k 应约 0.6，实际 ${OFFICIAL_DISCOUNT}`);
  // 旧口径（不乘 k）会高估 1/k 倍
  const listed = officialRealPrice(FLASH, FX, 1).cnyPerMInput;
  const real = officialRealPrice(FLASH, FX).cnyPerMInput;
  assert.ok(Math.abs(listed / real - 1 / OFFICIAL_DISCOUNT) < 1e-9);
});

test('不同模型按各自挂牌价等比缩放，公式是同一套', () => {
  const flash = officialRealPrice(FLASH, FX).cnyPerMInput;
  // 输入价翻倍的模型，官网真实价也应翻倍（缓存读与输出同比缩放）
  const doubled = officialRealPrice({ input: 600000, cacheRead: 12000, output: 2400000 }, FX).cnyPerMInput;
  assert.ok(Math.abs(doubled / flash - 2) < 1e-9);
  // 只有输入价变、缓存读与输出不变时：缩放比例小于 2，因为权重不同
  const inputOnly = officialRealPrice({ input: 600000, cacheRead: 6000, output: 1200000 }, FX).cnyPerMInput;
  assert.ok(inputOnly > flash && inputOnly < doubled);
});

test('缺档对称退化：缓存读缺失按输入价算，不凭空造出便宜', () => {
  const noCache = officialRealPrice({ input: 1000, cacheRead: 0, output: 0 }, FX);
  assert.equal(noCache.ok, true);
  // 缓存读退化为输入价 = 缓存无折扣
  const withCache = officialRealPrice({ input: 1000, cacheRead: 1000, output: 0 }, FX);
  assert.ok(Math.abs(noCache.cnyPerMInput - withCache.cnyPerMInput) < 1e-12);
  // 输入价缺失直接判失败，不用 0 凑数
  assert.equal(officialRealPrice({ input: 0 }, FX).ok, false);
});

test('汇率影响是线性的：汇率涨 10%，价格涨 10%', () => {
  const a = officialRealPrice(FLASH, FX).cnyPerMInput;
  const b = officialRealPrice(FLASH, FX * 1.1).cnyPerMInput;
  assert.ok(Math.abs(b / a - 1.1) < 1e-9);
});

test('反向换算能把手填的官网价还原回站点 micros', () => {
  const back = microsFromRealPrice(ANCHOR_CNY_PER_M_INPUT, FX);
  // flash 的挂牌 input 是 300000
  assert.ok(Math.abs(back - 300000) / 300000 < 0.02, `反推得 ${back.toFixed(0)} micros`);
});

test('汇率新鲜度：站点自己的 stale 标记优先于时间判断', () => {
  const now = 1_000_000_000_000;
  // 站点标了 stale → 不管多新都不可用
  const stale = fxFreshness({ snapshotAt: now / 1000, stale: true }, now);
  assert.equal(stale.fresh, false);
  assert.equal(stale.reason, 'site-stale');
  // 新鲜快照
  const fresh = fxFreshness({ snapshotAt: (now - 10000) / 1000, stale: false }, now);
  assert.equal(fresh.fresh, true);
  // 超过一个快照周期
  const aged = fxFreshness({ snapshotAt: (now - FX_SNAPSHOT_TTL_MS - 1000) / 1000 }, now);
  assert.equal(aged.fresh, false);
  assert.equal(aged.reason, 'aged');
  // 完全没有时间信息 → 不小概率当成新鲜的
  assert.equal(fxFreshness({}, now).fresh, false);
});

test('structureSummary 把公式的每个假设都摊开给界面看', () => {
  const s = structureSummary();
  for (const key of ['cacheHit', 'outputRatio', 'discount', 'anchorCnyPerMInput', 'anchor', 'structure']) {
    assert.ok(key in s, `缺少 ${key}`);
  }
  assert.equal(s.anchor.cny, OFFICIAL_ANCHOR.cny);
  assert.equal(s.anchor.tokens, OFFICIAL_ANCHOR.tokens);
});
