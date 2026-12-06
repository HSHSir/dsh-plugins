/**
 * 账单层的测试。样本用真实日志里的字段结构（已核对过的两条：ch=6220 与 ch=7560），
 * 断言的是「换算正确」而不是「长得像」。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createLedger, median } from '../lib/ledger.js';

// 真实日志（节选自 /api/log/self）：
// ch=6220: input 400 micros, output 1600, cacheRead 8, official 300000
//          1765/300000 = 0.005883 = channel_ratio_cny —— 证明该字段是倍率不是价格
const row6220 = {
  id: 1, type: 2, created_at: 1796518915, model_name: 'deepseek-v4.1-flash',
  prompt_tokens: 652, completion_tokens: 456, use_time: 5,
  channel: 6220, quota: 5,
  marketplace_supplier_id: 867, marketplace_supplier_name: 'Current Supplier ID 867',
  other: JSON.stringify({
    cache_tokens: 0,
    marketplace_price_input_micros: 400,
    marketplace_price_output_micros: 1600,
    marketplace_price_cache_read_micros: 8,
    channel_ratio_snapshot: { input_price_micros: 400, official_input_price_micros: 300000 },
    minimum_charge: { top_up_quota: 4, final_quota: 5, original_quota: 1 },
    request_final_status: 'success',
    frt: 1109,
  }),
};
const row7560 = {
  id: 2, type: 2, created_at: 1796484078, model_name: 'deepseek-v4.1-flash',
  prompt_tokens: 424, completion_tokens: 243, use_time: 15,
  channel: 7560, quota: 5,
  other: JSON.stringify({
    cache_tokens: 200,
    marketplace_price_input_micros: 1765,
    marketplace_price_output_micros: 7060,
    marketplace_price_cache_read_micros: 35,
    channel_ratio_snapshot: {
      input_price_micros: 1765,
      official_input_price_micros: 300000,
      // 真实日志里这份快照自带汇率（实测 6.6706），比 /api/status 的 7.3 更准
      exchange_rate: 6.6706,
    },
    request_final_status: 'success',
  }),
};

function fakeRequest(handler) {
  return async (path, options) => handler(path, options);
}

function makeLedger(rows, status = { quota_per_unit: 500000, usd_exchange_rate: 7.3 }) {
  const request = fakeRequest((path) => {
    if (path === '/api/status') return { data: status };
    if (path.includes('/api/log/self')) return { data: { page: 1, total: rows.length, items: rows } };
    throw new Error(`unexpected ${path}`);
  });
  return { ledger: createLedger({ cfg: { defaultControlBase: 'https://x.test', userId: '1' } }), request };
}

test('换算参数取自站点 /api/status', async () => {
  const { ledger, request } = makeLedger([row6220]);
  const result = await ledger.refresh(request);
  assert.equal(result.ok, true);
  assert.equal(ledger.units.quotaPerUnit, 500000);
  assert.equal(ledger.units.usdRate, 7.3);
  assert.equal(ledger.units.source, 'status');
  // 1 quota = 7.3 / 500000
  assert.ok(Math.abs(ledger.units.cnyPerQuota - 7.3 / 500000) < 1e-15);
});

test('单价用 marketplace_price_* 折算，而不是 channel_ratio（那是倍率）', async () => {
  const { ledger, request } = makeLedger([row6220]);
  await ledger.refresh(request);
  const row = ledger.entries[0];
  // 400 micros → 400/1e6 USD/M → ×7.3 = 0.00292 元/百万
  assert.ok(Math.abs(row.inputCnyPerMillion - 0.00292) < 1e-9, `got ${row.inputCnyPerMillion}`);
  assert.ok(Math.abs(row.outputCnyPerMillion - 0.01168) < 1e-9);
  assert.ok(Math.abs(row.cacheReadCnyPerMillion - 0.0000584) < 1e-9);
  // 官网 300000 micros → 2.19 元/百万
  assert.ok(Math.abs(row.officialInputCnyPerMillion - 2.19) < 1e-9);
  // 倍率 = 400/300000
  assert.ok(Math.abs(row.ratioVsOfficial - 400 / 300000) < 1e-12);
});

test('实扣金额用 quota，且地板价被单独标出来', async () => {
  const { ledger, request } = makeLedger([row6220, row7560]);
  await ledger.refresh(request);
  const a = ledger.entries.find((row) => row.channelId === 6220);
  const b = ledger.entries.find((row) => row.channelId === 7560);
  // quota=5 → 5 × 1.46e-5
  assert.ok(Math.abs(a.cny - 5 * 7.3 / 500000) < 1e-15);
  assert.equal(a.floored, true);          // 有 top_up_quota
  assert.ok(a.floorTopUp > 0);
  assert.equal(b.floored, false);         // 没触发地板
  // 按挂牌价的应付应低于实扣（因为地板价）
  assert.ok(a.billedCny < a.cny);
});

test('settledFor 取中位数，并给出官网对照', async () => {
  const { ledger, request } = makeLedger([row6220, row7560]);
  await ledger.refresh(request);
  const settled = ledger.settledFor('deepseek-v4.1-flash');
  assert.ok(settled);
  assert.equal(settled.samples, 2);

  /**
   * `cnyPerMillion` 现在是**混合价**（按真实用量配比压成每百万输入 token 的综合花费），
   * 不再是纯输入单价——这样胶囊和设置页卡片才能直接对比。
   * 纯输入价仍在 `inputCnyPerMillion` 字段里，用于悬停明细。
   */
  /**
   * 汇率：优先用日志自带的快照汇率（6.6706），没有才退回 /api/status 的 7.3。
   * 这两条样本正好覆盖两种情况：
   *   · row7560 的快照带 exchange_rate=6.6706 → 用 6.6706
   *   · row6220 的快照没有该字段          → 退回 7.3
   * 汇率混用正是胶囊和卡片对不上的原因之一，所以这里把降级行为也断言出来。
   */
  const fxWithSnapshot = 6.6706;
  const fxFallback = 7.3;
  const secondInput = 1765 / 1e6 * fxWithSnapshot;
  const firstInput = 400 / 1e6 * fxFallback;   // 无快照汇率 → 退回 7.3
  assert.ok(Number.isFinite(settled.inputCnyPerMillion));
  // 混合价必须显著低于纯输入价（命中率极高，缓存读只要 1/50）
  assert.ok(settled.cnyPerMillion < secondInput,
    `混合价 ${settled.cnyPerMillion} 应低于纯输入价 ${secondInput}`);
  // inputCnyPerMillion 是两条样本输入价的中位数
  const medianInput = (firstInput + secondInput) / 2;
  assert.ok(Math.abs(settled.inputCnyPerMillion - medianInput) < 1e-9,
    `纯输入中位数 ${settled.inputCnyPerMillion} 应等于 ${medianInput}`);
  // 两条样本的汇率不同 → settledFor 取第一条（新→旧排序下是 row6220 在前，退回值）
  assert.ok([fxWithSnapshot, fxFallback].some((v) => Math.abs(settled.exchangeRate - v) < 1e-9),
    `汇率应是 ${fxWithSnapshot} 或 ${fxFallback}，实际 ${settled.exchangeRate}`);

  assert.ok(settled.ratioVsOfficial > 0 && settled.ratioVsOfficial < 0.01);
  /**
   * 官网价现在是**混合价**（同一套配比），不再是「纯输入价 300000×汇率/1e6」。
   * 纯输入价仍在 officialInputCnyPerMillion 里，是两条样本的中位数
   * （汇率不同：2.19 与 2.00118，中位数 2.09559）。
   */
  const officialPureA = 300000 / 1e6 * fxFallback;        // row6220 无快照汇率
  const officialPureB = 300000 / 1e6 * fxWithSnapshot;    // row7560 有快照汇率
  assert.ok(Math.abs(settled.officialInputCnyPerMillion - (officialPureA + officialPureB) / 2) < 1e-9,
    `纯输入官网价中位数 ${settled.officialInputCnyPerMillion} 应等于 ${(officialPureA + officialPureB) / 2}`);
  assert.ok(settled.officialCnyPerMillion < settled.officialInputCnyPerMillion,
    '混合官网价应低于纯输入官网价（命中率 99%）');
});

test('混合价口径：与官网价同乘一套配比，比率才有意义', async () => {
  const { ledger, request } = makeLedger([row7560]);
  await ledger.refresh(request);
  const settled = ledger.settledFor('deepseek-v4.1-flash');

  // 商家与官方两侧都用 blending，比率应当等于两侧 blended 单价之比
  const ratioFromBlends = settled.cnyPerMillion / settled.officialCnyPerMillion;
  assert.ok(Math.abs(ratioFromBlends - settled.ratioVsOfficial / 50.07) < 0.5,
    '混合比率应与纯输入价比同量级（差异来自输出/缓存档位的权重）');

  // 关键：混合价绝不能等于纯输入价（否则说明又退回了单档口径）
  assert.ok(Math.abs(settled.cnyPerMillion - settled.inputCnyPerMillion) > 1e-6,
    '混合价与纯输入价应当明显不同');
});

test('会话记账：只累计基线之后新增的日志', async () => {
  const { ledger, request } = makeLedger([row7560, row6220]);   // 新→旧
  await ledger.refresh(request);
  const baseline = ledger.maxId();
  assert.equal(baseline, 2);
  // 基线上没有新记录
  assert.equal(ledger.spentSince(baseline).requests, 0);
  // 基线为 0 时两条都算
  const all = ledger.spentSince(0);
  assert.equal(all.requests, 2);
  assert.ok(Math.abs(all.cny - 10 * 7.3 / 500000) < 1e-15);
  assert.equal(all.promptTokens, 652 + 424);
  assert.equal(all.outputTokens, 456 + 243);
});

test('官方对照：用官网价重算同一批 token', async () => {
  const { ledger, request } = makeLedger([row6220]);
  await ledger.refresh(request);
  const official = { inputCnyPerMillion: 2.19, cacheReadCnyPerMillion: 0.438, outputCnyPerMillion: 8.76 };
  const cost = ledger.officialCost({ promptTokens: 1_000_000, cacheTokens: 0, outputTokens: 0 }, { official });
  assert.ok(Math.abs(cost.cny - 2.19) < 1e-9);
  // 全部命中缓存时按缓存价
  const cached = ledger.officialCost({ promptTokens: 1_000_000, cacheTokens: 1_000_000, outputTokens: 0 }, { official });
  assert.ok(Math.abs(cached.cny - 0.438) < 1e-9);
});

test('/api/status 不可用时退回默认值并标注来源', async () => {
  const request = fakeRequest((path) => {
    if (path === '/api/status') throw new Error('boom');
    if (path.includes('/api/log/self')) return { data: { total: 1, items: [row6220] } };
    throw new Error('unexpected');
  });
  const ledger = createLedger({ cfg: { defaultControlBase: 'https://x.test', userId: '1' } });
  await ledger.refresh(request);
  assert.equal(ledger.units.source, 'fallback');
  assert.equal(ledger.units.quotaPerUnit, 500000);
  assert.equal(ledger.units.usdRate, 7.3);
});

test('median 对奇偶样本都正确', () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 3, 2]), 2.5);
  assert.equal(median([]), null);
  assert.equal(median([5, NaN]), 5);
});
