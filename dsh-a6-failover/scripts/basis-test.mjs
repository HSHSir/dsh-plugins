/**
 * 卡片与胶囊必须同口径。
 *
 * 真实故障（2026-12-06）：设置页显示「¥0.007 / 15%」，胶囊显示「¥0.0005 / 1.8%」。
 * 拆开看是两处独立缺陷：
 *
 *  1. 卡片「成本/百万」用 `cnyPerMillion`（pricing.js 老混合价，汇率写死 7.2），
 *     而官网价用校准公式（汇率 6.6706）——同一张卡里两个单位在相除。
 *     实测某渠道两者差 13.1 倍。
 *  2. `currencyFx` 是 0.11.1 才加的字段，早期缓存的候选没有它，只能退回参考汇率，
 *     而那个参考汇率可能不是当前值。
 *
 * 修法：卡片改用 `merchantRealCnyPerMillion`（与官网同一条公式），
 * 并给 `withCalibratedPrice()` 加 `fallbackFx` 让老缓存也能取到当前汇率。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { withCalibratedPrice } from '../lib/selector.js';
import { ANCHOR_CNY_PER_M_INPUT } from '../lib/official.js';

// 真实缓存里的 gemini-3.8-flash 第一候选（含旧口径 cnyPerMillion）
const GEMINI = {
  channelId: 4951,
  inputMicros: 55000, cacheReadMicros: 5500, outputMicros: 275000,
  officialInputMicros: 750000, officialCacheReadMicros: 75000, officialOutputMicros: 3750000,
  // 关键：没有 currencyFx（老缓存）
  cnyPerMillion: 0.35587651000000003,
  officialCnyPerMillion: undefined,
  ratio: 0.07333333333333333,
};

test('老缓存没有 currencyFx 时，能用调用方给的汇率兜底', () => {
  const withFallback = withCalibratedPrice(GEMINI, 6.6706);
  assert.equal(withFallback.effectiveFx, 6.6706);
  assert.equal(withFallback.officialPriceSource, 'calibrated');
  assert.ok(Number.isFinite(withFallback.officialCnyPerMillion));
  assert.ok(Number.isFinite(withFallback.merchantRealCnyPerMillion));

  // 不传兜底时也会算，但汇率是参考值——结果应当不同
  const without = withCalibratedPrice(GEMINI);
  assert.ok(!Number.isFinite(without.effectiveFx) || without.effectiveFx !== 6.6706,
    '不传兜底时不该凭空得到 6.6706');
});

test('卡片比率：商家与官网必须是同口径相除', () => {
  const calibrated = withCalibratedPrice(GEMINI, 6.6706);
  const sameBasis = calibrated.merchantRealCnyPerMillion / calibrated.officialCnyPerMillion;
  // 用旧字段（cnyPerMillion）相除会得到完全不同的数
  const mixedBasis = calibrated.cnyPerMillion / calibrated.officialCnyPerMillion;

  // 旧口径把成本算高了十几倍，这是 15% vs 1.8% 的来源
  assert.ok(mixedBasis > sameBasis * 5,
    `旧口径比率 ${(mixedBasis*100).toFixed(1)}% 应远大于同口径 ${(sameBasis*100).toFixed(2)}%`);
  // 同口径比率应当是个小数（几 %），不是两位数
  assert.ok(sameBasis > 0 && sameBasis < 0.5, `同口径比率应 <50%，实际 ${(sameBasis*100).toFixed(2)}%`);
});

test('汇率线性影响商家与官网两侧，比率不变', () => {
  const a = withCalibratedPrice(GEMINI, 6.6706);
  const b = withCalibratedPrice(GEMINI, 7.3);
  // 两侧同乘汇率 → 比率应当几乎不变（差异只来自官方缺失档位的退化）
  const ratioA = a.merchantRealCnyPerMillion / a.officialCnyPerMillion;
  const ratioB = b.merchantRealCnyPerMillion / b.officialCnyPerMillion;
  assert.ok(Math.abs(ratioA - ratioB) < 1e-9, '汇率应当在分子分母约掉');
  // 但绝对价格会变
  assert.ok(b.officialCnyPerMillion > a.officialCnyPerMillion);
});

test('flash 的官网价仍然精确等于锚点（回归保护）', () => {
  const flash = {
    channelId: 7560,
    inputMicros: 1765, cacheReadMicros: 35, outputMicros: 7060,
    officialInputMicros: 300000, officialCacheReadMicros: 6000, officialOutputMicros: 1200000,
    currencyFx: 6.6706,
  };
  const out = withCalibratedPrice(flash, 6.6706);
  assert.ok(Math.abs(out.officialCnyPerMillion - ANCHOR_CNY_PER_M_INPUT) < 1e-9,
    `得 ${out.officialCnyPerMillion}，应等于锚点 ${ANCHOR_CNY_PER_M_INPUT}`);
});

test('候选自带汇率优先于兜底汇率', () => {
  const own = { ...GEMINI, currencyFx: 7.0 };
  const out = withCalibratedPrice(own, 6.6706);
  assert.equal(out.effectiveFx, 7.0, '候选自己的汇率应当赢');
});
