/**
 * 官网真实价：用 DeepSeek 官网的真实账单做锚点，把站点给的官方挂牌价校准成
 * 「你实际会被官网收多少钱」。
 *
 * ## 为什么单靠站点的 official_price 不够
 *
 * 站点 listing 里的 `official_price` 是 DeepSeek 的**挂牌价**（flash: 输入 0.3、缓存读
 * 0.06、输出 1.2 USD/百万）。直接拿它乘 token 算出来的钱，比官网真收的**高**。
 * 实测对齐（用户提供的官网仪表盘，近 30 天）：
 *
 *   官网实际   ¥15.99 / 324,561,581 tokens / 1,421 次请求
 *   挂牌价直算 ¥26.55（按站点支付汇率 6.6706 折算）
 *   → 官网实收 ≈ 挂牌价的 **60.2%**
 *
 * 差额来自官方自己的折扣/阶梯与缓存计费细节，不是汇率问题——三个候选汇率
 * （7.3 / 6.73 / 6.6706）都差着同一量级，换汇率补不平。所以要乘一个校准系数。
 *
 * ## 标准公式（所有模型同一套，只是定价不同）
 *
 * 1) **用量结构**用 DS 官网真实数据定，不再用 95% 这种拍脑袋的假设：
 *      2026-11-17 单日明细：输入(命中缓存) 120,787,328 / 输入(未命中) 1,012,916 / 输出 391,475
 *      → 缓存命中率 h = 99.1684%，输出/输入比 r = 0.3214%
 *
 * 2) **单价**从站点 listing 的 `official_price` 取（输入 / 缓存读 / 输出），
 *    按上面的结构压成「每百万输入 token」的混合价：
 *      blend = (1−h)×输入 + h×缓存读 + r×输出        （单位 micros）
 *
 * 3) **换算**：micros/1e6 = 美元每百万，再乘站点**实时**汇率（`realtime_ratio_exchange_rate`）。
 *
 * 4) **校准**：乘 `OFFICIAL_DISCOUNT`（默认 0.602295），把挂牌价折成官网实收。
 *
 * 这样 flash 的官网价会落在 ¥0.0491/百万输入左右，与「¥15.99 / 324.56M」完全同源；
 * 其它模型（gpt-6-luna、gemini-4-argon…）按各自官方挂牌价的相对倍数等比缩放。
 */

/** DS 官网近 30 天账单锚点（用户提供，作为唯一标准）。 */
export const OFFICIAL_ANCHOR = Object.freeze({
  cny: 15.99,
  requests: 1421,
  tokens: 324561581,
  windowDays: 30,
});

/** 2026-11-17 单日明细：用来定「标准用量结构」。 */
export const OFFICIAL_STRUCTURE = Object.freeze({
  cachedInput: 120787328,
  uncachedInput: 1012916,
  output: 391475,
});

const inputTotal = OFFICIAL_STRUCTURE.cachedInput + OFFICIAL_STRUCTURE.uncachedInput;

/**
 * 标准缓存命中率。**不是猜的**，是上面单日明细算出来的。
 * 99.17% 远高于旧默认的 95%——这也解释了为什么原来的估算偏高：
 * 命中率低估会让官方混合价虚高（未命中输入价是缓存读价的 50 倍）。
 */
export const STANDARD_CACHE_HIT = OFFICIAL_STRUCTURE.cachedInput / inputTotal;

/** 标准输出/输入比。同样是实测值（0.3214%），比旧默认 3% 小一个数量级。 */
export const STANDARD_OUTPUT_RATIO = OFFICIAL_STRUCTURE.output / inputTotal;

/** 每百万「输入」token 的官网真实价（元）。由锚点直接除出来。 */
export const ANCHOR_CNY_PER_M_INPUT = (OFFICIAL_ANCHOR.cny / (OFFICIAL_ANCHOR.tokens / 1e6))
  / (1 + STANDARD_OUTPUT_RATIO);

/**
 * 校准系数：官网实收 ÷ 挂牌价直算。
 *
 * 用发布时抓到的 flash 挂牌价与站点支付汇率算出一个具体比值：
 *   blend(flash 挂牌) = (1−h)×300000 + h×6000 + r×1200000 = 12301.9 micros
 *   直算 = 12301.9/1e6 × 6.6706 = ¥0.08206 / 百万输入
 *   实收 = ¥0.04911
 *   k = 0.04911 / 0.08206 = 0.5985…
 *
 * 它是个**常量**而不是每次现算：锚点是固定的一次性事实，现算只会把误差引回来。
 * 想换锚点改这里，或通过 config 的 officialAnchorCny 覆盖。
 */
const REFERENCE_FX = 6.6706;
const REFERENCE_FLASH = { input: 300000, cacheRead: 6000, output: 1200000 };

export function discountFactor() {
  const blend = (1 - STANDARD_CACHE_HIT) * REFERENCE_FLASH.input
    + STANDARD_CACHE_HIT * REFERENCE_FLASH.cacheRead
    + STANDARD_OUTPUT_RATIO * REFERENCE_FLASH.output;
  const listed = (blend / 1e6) * REFERENCE_FX;
  return ANCHOR_CNY_PER_M_INPUT / listed;
}

/** 默认校准系数（约 0.60）。 */
export const OFFICIAL_DISCOUNT = discountFactor();

/**
 * 把站点给的官方挂牌价（micros）算成官网真实价（元/百万输入 token）。
 *
 * @param {{input:number, cacheRead:number, output:number}} officialMicros 站点 official_price 三档
 * @param {number} fx 站点实时汇率（元/USD）
 * @param {number} [discount] 校准系数，默认 OFFICIAL_DISCOUNT
 * @returns {{ok:boolean, cnyPerMInput:number|null, blendMicros:number|null, reason?:string}}
 */
export function officialRealPrice(officialMicros, fx, discount = OFFICIAL_DISCOUNT) {
  const input = Number(officialMicros?.input);
  if (!(input > 0)) return { ok: false, cnyPerMInput: null, blendMicros: null, reason: '官方输入价缺失' };
  const cacheRead = Number(officialMicros.cacheRead);
  const output = Number(officialMicros.output);
  // 缺档按对称规则退化：缓存读缺 → 按输入价（等于缓存无折扣）；输出缺 → 0。
  const cr = Number.isFinite(cacheRead) && cacheRead > 0 ? cacheRead : input;
  const out = Number.isFinite(output) && output > 0 ? output : 0;
  const rate = Number.isFinite(fx) && fx > 0 ? fx : REFERENCE_FX;

  const blendMicros = (1 - STANDARD_CACHE_HIT) * input
    + STANDARD_CACHE_HIT * cr
    + STANDARD_OUTPUT_RATIO * out;
  const cnyPerMInput = (blendMicros / 1e6) * rate * discount;
  if (!Number.isFinite(cnyPerMInput)) {
    return { ok: false, cnyPerMInput: null, blendMicros: null, reason: '折算结果非数值' };
  }
  return { ok: true, cnyPerMInput, blendMicros, discount, fx: rate };
}

/**
 * 反向：给定一个「官网真实价」目标（元/百万输入），求等价的官方挂牌价 input micros。
 * 用于把 user 手填的 `officialPriceOverride` 换算成站点口径。
 */
export function microsFromRealPrice(cnyPerMInput, fx, discount = OFFICIAL_DISCOUNT) {
  const target = Number(cnyPerMInput);
  const rate = Number.isFinite(fx) && fx > 0 ? fx : REFERENCE_FX;
  if (!(target > 0)) return null;
  // blend = 目标 / (fx × discount) × 1e6
  const blendMicros = (target / (rate * discount)) * 1e6;
  // blend = (1−h)×I + h×(I/50) + r×(4I)  →  I 的系数
  const coef = (1 - STANDARD_CACHE_HIT) + STANDARD_CACHE_HIT / 50 + STANDARD_OUTPUT_RATIO * 4;
  return blendMicros / coef;
}

/** 供界面显示：这套公式到底用了哪些假设。 */
export function structureSummary() {
  return {
    cacheHit: STANDARD_CACHE_HIT,
    outputRatio: STANDARD_OUTPUT_RATIO,
    discount: OFFICIAL_DISCOUNT,
    anchorCnyPerMInput: ANCHOR_CNY_PER_M_INPUT,
    anchor: OFFICIAL_ANCHOR,
    structure: OFFICIAL_STRUCTURE,
  };
}

/**
 * 汇率新鲜度：站点的 marketplace 快照**每分钟推进一次**（实测：
 * `data.snapshot_generated_at` 每 ~60s 前移，`data.stale` 在新快照生成后清除），
 * 每个 listing 的 `realtime_ratio_exchange_rate` 就在这份快照里。
 *
 * 所以：
 *   · 汇率比 1 分钟更细的刷新毫无意义——同一份快照里的值是同一个；
 *   · 比几分钟更久的缓存会让汇率滞后，而汇率是乘数，滞后多少就错多少。
 *
 * 这里用 60s 作为「快照级别」的保活窗口，与站点自己的节奏对齐。
 */
export const FX_SNAPSHOT_TTL_MS = 60 * 1000;

/**
 * 判断一份 listing 快照的汇率还算不算新鲜。
 *
 * @param {{fetchedAt?:number, snapshotAt?:number, stale?:boolean}} meta
 * @param {number} now
 * @returns {{fresh:boolean, ageMs:number|null, reason:string}}
 */
export function fxFreshness(meta, now = Date.now()) {
  const snapshotAt = Number(meta?.snapshotAt) > 0 ? Number(meta.snapshotAt) * 1000 : null;
  const fetchedAt = Number(meta?.fetchedAt) > 0 ? Number(meta.fetchedAt) : null;
  const base = snapshotAt ?? fetchedAt;
  if (base == null) return { fresh: false, ageMs: null, reason: 'unknown-age' };
  const ageMs = Math.max(0, now - base);
  // 站点自己标了 stale，直接认为需要刷新——这是它给的权威信号。
  if (meta?.stale === true) return { fresh: false, ageMs, reason: 'site-stale' };
  if (ageMs > FX_SNAPSHOT_TTL_MS) return { fresh: false, ageMs, reason: 'aged' };
  return { fresh: true, ageMs, reason: 'ok' };
}
