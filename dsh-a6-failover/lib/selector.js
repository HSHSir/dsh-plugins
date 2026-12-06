/**
 * 商家（渠道）选择：从站点返回的 channels 里挑下一家。
 *
 * 规则沿用模型管家 smart_route.py 的硬门槛，顺序即「先排除不能用的，再排除不够便宜的」：
 *   1. 只留目标模型的 listing
 *   2. 渠道/供应商未被禁用
 *   3. **按实际用量折算的成本倍率 ≤ maxEffectiveRatio**（默认 0.7，见 pricing.js）
 *   4. p50 延迟 ≤ hardP50Ms
 *   5. 站点失败率 ≤ maxFailRate
 * 排序用绝对刻度打分（成本/延迟/失败率），不做 min-max 归一化——成功率那一列几乎
 * 都是 99%~100%，归一化会把 0.1% 的噪声放大成满量程，让排序失去意义。
 *
 * 缓存收益只参与排序打分，不参与淘汰：它决定「你实际花多少」（命中缓存的那部分按缓存读价
 * 计费），但站点缓存率有采样噪声、也可能整片没数据，拿它卡门槛会把商家一次性打死。
 * 缓存收益优先取有效的站点 24h 缓存率，其次用请求 usage 的实测命中率，再用缓存读价与官方
 * 缓存读价的比值打分。这个比值无需等待流量，且能区分相同折扣、实际报价不同的商家。
 */

import { normalizeWorkload, priceModel, actualCostRatio, quotedCacheReadRatio } from './pricing.js';
import { OFFICIAL_DISCOUNT, officialRealPrice, fxFreshness } from './official.js';

const COST_LOG_SCALE = 0.002;
const CACHE_SNAPSHOT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * 站点缓存率的字段名（按顺序取第一个有值的）。
 *
 * 实测（2026-11-23，a6api.vip）：
 *   - `/api/marketplace/channels` 的 listing **完全不含**缓存率字段；
 *   - 缓存率只出现在 `/api/subscriptions` 的路由池对象上（auto_channels /
 *     auto_pool_preview.items），字段名 **cache_hit_rate_bps**（10000 = 100%），
 *     旁边是 cache_hit_attempts / cache_hit_snapshot_at / cache_hit_snapshot_fresh 和快照到期时间；
 *   - 早期前端 bundle 里的原始字段为 cache_hit_rate_24h + cache_hit_state，
 *     别的站点/版本可能还在用，留着兼容。
 */
const CACHE_RATE_FIELDS = ['cache_hit_rate_bps', 'cache_hit_rate_24h', 'recent_cache_hit_rate', 'cache_hit_rate', 'cache_rate_24h'];

/**
 * 商家上下文窗口。
 *
 * 实测（2026-11-26，a6api.vip）：`/api/marketplace/channels` 的 listing **没有任何**
 * context/window 字段（45 个字段全部核对过），channel 层也没有，`/api/pricing` 的
 * long_context_pricing.threshold 是**长上下文计费档位**而不是窗口上限，控制台前端也
 * 不读 listing 上的能力字段来判定窗口。所以站点**给不出**可信的商家窗口值。
 *
 * 能拿到证据的只有两处，按可信度排序：
 *   1. `measured`：我们自己的请求在这条路由上撞过上下文失败 → 它的窗口 ≲ 当时的 token 数；
 *   2. `declared`：商家在描述/频道名里自己写明的大小（"1M上下文"、"25万上下文"、"128K"）。
 *
 * 两者都没有时**不判淘汰**——「不知道」不等于「小」，按未知当小会把绝大多数商家一次性打死。
 */
const CONTEXT_WINDOW_FIELDS = ['context_window', 'context_length', 'max_context_length',
  'max_context_tokens', 'context_window_tokens', 'max_context'];

const UNIT_SCALE = { k: 1000, m: 1000000, '万': 10000, '千': 1000 };
// 数字在前："1M上下文"、"500k 上下文"、"25万上下文"、"250K context"
const CONTEXT_BEFORE = /(\d+(?:\.\d+)?)\s*([kKmM万千])?\s*(?:tokens?)?\s*(?:上下文|context)/g;
// 关键词在前："上下文 128K"、"Context > 128K"
const CONTEXT_AFTER = /(?:上下文|context)\s*(?:窗口|window|长度|length)?\s*[:：>＞]?\s*(\d+(?:\.\d+)?)\s*([kKmM万千])?/gi;

function scaleContextNumber(value, unit) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  const key = String(unit || '').toLowerCase();
  if (UNIT_SCALE[key]) return Math.round(n * UNIT_SCALE[key]);
  // 没有单位：只有大数字才当 token 数（"上下文 300000"），小数字（"1 个上下文"）不算。
  return n >= 1000 ? Math.round(n) : 0;
}

/** 商家自己声明的上下文窗口（取文中最大的那个），没有就返回 0。 */
export function declaredContextWindow(item, channel) {
  for (const field of CONTEXT_WINDOW_FIELDS) {
    const value = toInt(item?.[field]) || toInt(channel?.[field]);
    if (value > 0) return value;
  }
  const texts = [item?.description, item?.channel_name, channel?.channel_name, item?.supplier_name];
  let best = 0;
  for (const raw of texts) {
    const text = String(raw || '');
    if (!text || !/\d/.test(text)) continue;
    for (const pattern of [CONTEXT_BEFORE, CONTEXT_AFTER]) {
      pattern.lastIndex = 0;
      let match;
      while ((match = pattern.exec(text)) !== null) {
        const size = scaleContextNumber(match[1], match[2]);
        if (size > best) best = size;
      }
    }
  }
  return best;
}

/**
 * 这条候选的上下文窗口下限：有实测上限就用实测，否则用商家声明值，都没有返回 0（未知）。
 * @param {object} candidate 候选（含 channelId 与 contextWindow）
 * @param {Map<number, {atMost:number}>} [measured] store.contextWindows 的结果
 */
export function contextWindowFloor(candidate, measured) {
  const declared = Number(candidate?.contextWindow) || 0;
  const learned = measured instanceof Map ? measured.get(Number(candidate?.channelId)) : null;
  const atMost = Number(learned?.atMost) || 0;
  if (declared > 0 && atMost > 0) return Math.min(declared, atMost);
  return declared || atMost;
}

/** 已知窗口是否小于配置下限。未知（0）一律放行。 */
export function belowContextFloor(candidate, measured, cfg) {
  const floor = Number(cfg?.minContextWindowTokens) || 0;
  if (!(floor > 0)) return false;
  const known = contextWindowFloor(candidate, measured);
  return known > 0 && known < floor;
}

function toInt(value) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : 0;
}

function numericField(value) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return NaN;
  return Number(value);
}

function basisPointRate(value) {
  const n = numericField(value);
  return Number.isFinite(n) && n >= 0 && n <= 10000 ? n / 10000 : null;
}

function validCacheState(row) {
  const state = String(row.cache_hit_state || '').trim().toLowerCase();
  const fresh = row.cache_hit_snapshot_fresh;
  return (!state || state === 'rate' || state === 'zero') && (fresh == null || fresh === true);
}

function snapshotTimeSeconds(value) {
  const n = numericField(value);
  if (Number.isSafeInteger(n) && n > 0) return n >= 1e12 ? n / 1000 : n;
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/i.test(value)) {
    return Date.parse(value) / 1000;
  }
  return NaN;
}

function validSnapshotTime(at, now, expiresAt) {
  if (expiresAt != null && (!Number.isSafeInteger(expiresAt) || expiresAt <= now || (at != null && expiresAt <= at * 1000))) return false;
  if (at == null) return true;
  const timestamp = at * 1000;
  return Number.isFinite(timestamp) && at > 0 && timestamp <= now && now - timestamp < CACHE_SNAPSHOT_MAX_AGE_MS;
}

/**
 * 站点成功率字段的口径（实测 a6api.vip）：
 *   10000 = 100%，9930 = 99.3%，1785 = 17.85%
 * 字段固定按基点解析，1 表示 0.01%。
 */
export function successRate(value) {
  return basisPointRate(value) ?? 0;
}

/**
 * 把 `/api/subscriptions` 的响应压成 `Map<listing_id, { rate, attempts, at, expiresAt }>`。
 *
 * 这条接口才是缓存率唯一的数据源：路由池里的 auto_channels 与 auto_pool_preview.items
 * 都带 cache_hit_rate_bps，且 listing_id 与商家列表 100% 对得上（实测 62/62）。
 * 只收有采样且仍有效的快照，包括有采样的真实 0%。
 */
export function cacheRatesFromSubscriptions(payload, now = Date.now()) {
  const out = new Map();
  const subs = payload && typeof payload === 'object' ? payload.data?.items : null;
  if (!Array.isArray(subs)) return out;
  const take = (row) => {
    if (!row || typeof row !== 'object' || !validCacheState(row)) return;
    const listingId = toInt(row.listing_id);
    if (listingId <= 0) return;
    const rate = basisPointRate(row.cache_hit_rate_bps);
    const attempts = numericField(row.cache_hit_attempts);
    const at = snapshotTimeSeconds(row.cache_hit_snapshot_at);
    // 控制台用 Date.now() 直接比较到期时间，其字段单位为毫秒。
    const expiresAt = row.cache_hit_snapshot_expires_at == null ? null : numericField(row.cache_hit_snapshot_expires_at);
    if (rate === null || !Number.isSafeInteger(attempts) || attempts <= 0 || !validSnapshotTime(at, now, expiresAt)) return;
    const prev = out.get(listingId);
    if (!prev || at > prev.at || (at === prev.at && attempts > prev.attempts)) {
      out.set(listingId, { rate, attempts, at, expiresAt });
    }
  };
  for (const sub of subs) {
    if (!sub || typeof sub !== 'object') continue;
    if (Array.isArray(sub.auto_channels)) for (const row of sub.auto_channels) take(row);
    const preview = sub.auto_pool_preview;
    if (preview && Array.isArray(preview.items)) for (const row of preview.items) take(row);
  }
  return out;
}

/**
 * 商家的 24h 缓存率。口径与 recent_success_rate 一致：10000 = 100%，9930 = 99.3%。
 *
 * 取值顺序：路由池快照（cacheRates，最权威）→ 行内字段 → 渠道层字段。
 * cache_hit_state 不在 {rate, zero} 里时，站点是在说「这一类没有数据」——返回 null，
 * 打分时按中性处理；当 0% 会把新商家一棍子打死。
 */
function siteCacheOf(item, cacheRates, now) {
  if (!item || typeof item !== 'object') return null;
  if (cacheRates instanceof Map) {
    const listingId = toInt(item.listing_id);
    const hit = listingId > 0 ? cacheRates.get(listingId) : null;
    if (Number.isFinite(hit?.rate) && hit.rate >= 0 && hit.rate <= 1 && validSnapshotTime(hit.at, now, hit.expiresAt)) {
      return { value: hit.rate, source: 'site-rate', at: hit.at ?? null, expiresAt: hit.expiresAt ?? null };
    }
  }
  if (!validCacheState(item)) return null;
  const at = item.cache_hit_snapshot_at == null ? null : snapshotTimeSeconds(item.cache_hit_snapshot_at);
  const expiresAt = item.cache_hit_snapshot_expires_at == null ? null : numericField(item.cache_hit_snapshot_expires_at);
  if (!validSnapshotTime(at, now, expiresAt)) return null;
  for (const field of CACHE_RATE_FIELDS) {
    const rate = basisPointRate(item[field]);
    if (rate === null) continue;
    const attempts = numericField(item.cache_hit_attempts);
    if ((item.cache_hit_attempts != null || field === 'cache_hit_rate_bps')
        && (!Number.isSafeInteger(attempts) || attempts <= 0)) continue;
    return { value: rate, source: 'site-rate', at, expiresAt };
  }
  return null;
}

export function cacheRateOf(item, cacheRates, now = Date.now()) {
  return siteCacheOf(item, cacheRates, now)?.value ?? null;
}

/** 兼容旧报表的折扣读取接口，排序使用缓存读价相对官方的成本。 */
export function cacheDiscountOf(item) {
  if (!item || typeof item !== 'object') return null;
  const inputMicros = numericField(item.input_price_micros);
  if (inputMicros <= 0) return null;
  const raw = item.cache_read_price_micros;
  if (raw === null || raw === undefined || raw === '') return null;
  const readMicros = Number(raw);
  if (!Number.isFinite(readMicros) || readMicros < 0) return null;
  return Math.min(Math.max(1 - readMicros / inputMicros, 0), 1);
}

/**
 * 我们自己测出来的命中率：`Map<channel_id, { rate, samples }>`（来自 state.js 的 usage 累计）。
 * 样本少于 cacheMeasureMinSamples 就当没有——一次命中率 0% 的请求会把新商家冤死。
 */
export function measuredHitOf(item, channel, measured, cfg = {}) {
  return measuredCacheOf(toInt(item?.channel_id || channel?.channel_id), measured, cfg);
}

function measuredCacheOf(id, measured, cfg) {
  if (!(measured instanceof Map) || measured.size === 0) return null;
  if (id <= 0) return null;
  const stat = measured.get(id);
  if (!stat || !Number.isFinite(stat.rate) || stat.rate < 0 || stat.rate > 1) return null;
  const configured = numericField(cfg.cacheMeasureMinSamples);
  const minSamples = Number.isFinite(configured) ? Math.max(1, configured) : 3;
  const samples = numericField(stat.samples);
  // 样本数带时间衰减，新样本在读回时可能已经略低于整数。按展示使用的有效样本整数判断。
  if (!Number.isFinite(samples) || Math.round(samples) < minSamples) return null;
  return { value: stat.rate, source: 'measured', samples };
}

function effectiveLimit(cfg) {
  const configured = Number.isFinite(cfg.maxEffectiveRatio) && cfg.maxEffectiveRatio >= 0 ? cfg.maxEffectiveRatio : 0.7;
  // 绝对红线：无论门槛被调多松，都不选「实测成本 ≥ 官网」的商家。
  // 这是本插件唯一不能让步的承诺——目标就是比官网便宜。
  if (cfg.requireBelowOfficial !== false) {
    const ceiling = Number.isFinite(cfg.officialCeilingRatio) && cfg.officialCeilingRatio > 0
      ? cfg.officialCeilingRatio : 1;
    return Math.min(configured, ceiling);
  }
  return configured;
}

function actualCostMinSamples(cfg) {
  const configured = Number(cfg?.actualCostMinSamples);
  return Number.isFinite(configured) ? Math.max(1, configured) : 3;
}

/**
 * 这家商家的**实测真实成本比**：用我们真的打出去的那堆 token 分别乘商家价与官方价。
 *
 * 为什么不复用 priceModel：priceModel 要先假设命中率与输出比（新商家只能猜 0.2 / 0.03），
 * 而这里一个假设都不用——命中率和输出比是请求自己长出来的。样本不够就返回 null，
 * 交给估算口径，绝不拿一两次请求给商家定罪。
 *
 * @returns {{ok:boolean, ratio:number, merchantMicros:number, officialMicros:number,
 *   cacheHitRate:number, outputRatio:number, samples:number}|null}
 */
export function actualCostOf(merchantRaw, officialRaw, usage, cfg) {
  const samples = Number(usage?.samples || 0);
  if (!(samples >= actualCostMinSamples(cfg))) return null;
  const priced = actualCostRatio(merchantRaw, officialRaw, usage);
  return priced.ok ? { ...priced, samples } : null;
}

/** 候选快照里的价格字段 → 实测比价用的 { merchantRaw, officialRaw }。 */
function priceRawOf(candidate) {
  return {
    merchantRaw: {
      inputMicros: candidate.inputMicros,
      outputMicros: candidate.outputMicros,
      cacheReadMicros: candidate.cacheReadMicros,
      cacheWriteMicros: candidate.cacheWriteMicros,
    },
    officialRaw: {
      inputMicros: candidate.officialInputMicros,
      outputMicros: candidate.officialOutputMicros,
      cacheReadMicros: candidate.officialCacheReadMicros,
      cacheWriteMicros: candidate.officialCacheWriteMicros,
    },
  };
}

function normalizedCost(ratio, cfg) {
  const ceiling = Math.max(effectiveLimit(cfg), COST_LOG_SCALE);
  const scaled = ratio / COST_LOG_SCALE;
  const logCost = Number.isFinite(scaled) ? Math.log1p(scaled) : Math.log(ratio) - Math.log(COST_LOG_SCALE);
  return logCost / Math.log1p(ceiling / COST_LOG_SCALE);
}

function cacheCostBenefit(cacheReadRatio, cfg) {
  if (cfg.cacheFallbackDiscount !== false && Number.isFinite(cacheReadRatio) && cacheReadRatio > 0) {
    return { value: 1 / (1 + normalizedCost(cacheReadRatio, cfg)), source: 'cache-read-cost' };
  }
  return { value: null, source: 'none' };
}

/** 缓存收益优先取有效站点值、实测值，再取缓存读取成本。 */
export function cacheBenefitOf(item, channel, cacheRates, cfg = {}, measured = null, now = Date.now()) {
  return siteCacheOf(item, cacheRates, now) ?? siteCacheOf(channel, cacheRates, now)
    ?? measuredHitOf(item, channel, measured, cfg) ?? cacheCostBenefit(quotedCacheReadRatio(item, item?.official_price), cfg);
}

function cacheFields(benefit) {
  return {
    cacheHealth: benefit.value,
    cacheSource: benefit.source,
    cacheSamples: benefit.samples ?? 0,
    cacheRate24h: benefit.source === 'site-rate' ? benefit.value : null,
    cacheSnapshotAt: benefit.at ?? null,
    cacheSnapshotExpiresAt: benefit.expiresAt ?? null,
  };
}

/**
 * 展示用：给一条**从缓存里读出来的**候选补上「官网真实价」。
 *
 * 缓存里只存原始单价与汇率，价格每次现算。这样：
 *   · 改公式立刻生效，不用清 state.json 或等缓存过期；
 *   · 汇率变动自动反映（缓存里存的是当时那份快照的汇率，配合 fxFreshness 可以标出过期）；
 *   · 界面上不会再出现「代码已更新、数字还停在旧公式」的情况。
 *
 * 兼容旧缓存：没有原始单价的，退回缓存里的 officialCnyPerMillion（并标明来源）。
 */
export function withCalibratedPrice(candidate, fallbackFx = null) {
  if (!candidate || typeof candidate !== 'object') return candidate;
  const officialRaw = {
    inputMicros: candidate.officialInputMicros,
    cacheReadMicros: candidate.officialCacheReadMicros,
    outputMicros: candidate.officialOutputMicros,
  };
  if (!Number.isFinite(officialRaw.inputMicros)) {
    // 旧缓存：单价没存，只能用当时算好的值，并把来源标成 legacy 供界面提示
    return {
      ...candidate,
      officialPriceSource: Number.isFinite(candidate.officialCnyPerMillion) ? 'legacy' : 'unavailable',
      officialDiscount: null,
    };
  }
  const merchantRaw = {
    inputMicros: candidate.inputMicros,
    cacheReadMicros: candidate.cacheReadMicros,
    outputMicros: candidate.outputMicros,
  };
  /**
   * 汇率兜底链：候选自带的 → 调用方给的当前汇率 → official.js 的参考值。
   *
   * 为什么需要 `fallbackFx`：`currencyFx` 是 0.11.1 才加进候选的，
   * 之前缓存的候选一律没有这个字段。少了它就只能退到参考汇率，
   * 而这个模型的真实汇率可能是另一天的值——价格会悄悄偏掉。
   * 调用方（strategyStatus / pricePayload）手上有当前汇率，传进来即可对齐。
   */
  const fx = fxOf(candidate) ?? (Number(fallbackFx) > 0 ? Number(fallbackFx) : null);
  const calibrated = applyCalibratedPrices(officialRaw, merchantRaw, fx);
  // 同时给一份「不乘校准系数」的挂牌价直算：排查时能一眼看出校准前后的差距。
  // 注意键名：officialRealPrice 收的是 { input, cacheRead, output }，不是 { inputMicros, ... }。
  const listed = officialRealPrice(
    {
      input: officialRaw.inputMicros,
      cacheRead: officialRaw.cacheReadMicros,
      output: officialRaw.outputMicros,
    },
    fx,
    1,
  );
  return {
    ...candidate,
    ...calibrated,
    // 实际用的汇率也回传：界面能显示「按 X.XXXX 算的」
    effectiveFx: fx,
    officialListedCnyPerMillion: listed.ok ? listed.cnyPerMInput : null,
  };
}

/**
 * 把「官网挂牌价直算」换成「官网真实价」（校准后）。
 *
 * 为什么收成一个函数：这个字段在**三处**被写回（初次分类、实测重判、老快照补齐）。
 * 只要有一处漏了校准，界面就退回旧口径——上一版正是这样：初次分类校准了，
 * 但 `recheckEffectiveRatio()` 又拿旧值覆盖回去，重启后看到的还是 ¥0.378。
 *
 * 同时算商家侧校准价，保证两边同口径，百分比才有意义。
 */
function applyCalibratedPrices(officialRaw, merchantRaw, fx) {
  const officialReal = officialRealPrice(
    {
      input: officialRaw?.inputMicros,
      cacheRead: officialRaw?.cacheReadMicros,
      output: officialRaw?.outputMicros,
    },
    fx,
  );
  const merchantReal = officialRealPrice(
    {
      input: merchantRaw?.inputMicros,
      cacheRead: merchantRaw?.cacheReadMicros,
      output: merchantRaw?.outputMicros,
    },
    fx,
  );
  return {
    officialCnyPerMillion: officialReal.ok ? officialReal.cnyPerMInput : null,
    merchantRealCnyPerMillion: merchantReal.ok ? merchantReal.cnyPerMInput : null,
    officialPriceSource: officialReal.ok ? 'calibrated' : 'unavailable',
    officialDiscount: officialReal.ok ? OFFICIAL_DISCOUNT : null,
  };
}

/** 候选里存的汇率；老快照没有这个字段就返回 null（调用方决定是否退让）。 */
function fxOf(candidate) {
  const value = Number(candidate?.currencyFx);
  return Number.isFinite(value) && value > 0 ? value : null;
}

/**
 * 用**当前**实测命中率重判真实成本门槛。
 *
 * 缓存表是 refresh 那一刻的快照：当时没实测的商家按默认命中率假设过关，后来攒了实测、
 * 真实成本可能已经超过 maxEffectiveRatio，但快照里的 effRatio 是旧的、门槛也不会重跑。
 * 每次取候选时按最新实测重算一次，超门槛就当场剔除（返回 null）。
 *
 * 只有当这家有实测命中率时才重判；没有实测就保持快照原判，不误杀新商家。
 */
function recheckEffectiveRatio(candidate, cfg, measured) {
  const hit = measuredCacheOf(candidate.channelId, measured, cfg);
  if (!hit) return candidate; // 没实测：沿用快照判定
  const workload = normalizeWorkload(cfg);
  // 老快照没有完整的 official 报价字段：这里重算不出正确的 ratio，
  // 跳过重判沿用快照判定，等下次 refresh 用新结构补全后再重判（不误杀）。
  if (!Number.isFinite(candidate.officialCacheReadMicros)) return candidate;
  const merchantRaw = {
    inputMicros: candidate.inputMicros,
    outputMicros: candidate.outputMicros,
    cacheReadMicros: candidate.cacheReadMicros,
    cacheWriteMicros: candidate.cacheWriteMicros,
  };
  const officialRaw = {
    inputMicros: candidate.officialInputMicros,
    outputMicros: candidate.officialOutputMicros,
    cacheReadMicros: candidate.officialCacheReadMicros,
    cacheWriteMicros: candidate.officialCacheWriteMicros,
  };

  const options = {
    merchantCacheHitRate: hit.value,
    officialCacheHitRate: candidate.officialCacheHitRate,
    // 币种/单位缺省时 priceModel 默认 USD + per_1m_tokens，与快照一致。
  };
  const priced = priceModel(merchantRaw, officialRaw, workload, options);
  if (!priced.ok) return null; // 重算失败也无法证明它够便宜，剔除
  const limit = effectiveLimit(cfg);
  if (priced.ratio > limit) return null; // 真实成本超门槛 → 剔除
  // 更新 effRatio/成本展示，让打分也用最新实测。
  // 官网价必须走同一条校准，否则这里会把初次分类的校准值覆盖回挂牌价。
  const calibrated = applyCalibratedPrices(officialRaw, merchantRaw, fxOf(candidate));
  return { ...candidate, effRatio: priced.ratio, cnyPerMillion: priced.cnyPerMillion,
    ...calibrated,
    merchantCacheHitRate: priced.merchantCacheHitRate, merchantCacheHitMeasured: true,
    priceCategories: priced.categories, cacheReadRatio: priced.cacheReadRatio };
}

/** 缓存候选重排时更新实测值，并让已过期的站点快照回退。 */
export function refreshCandidateCache(candidate, cfg, measured, now = Date.now(), stats = null) {
  // 按最新实测重判真实成本门槛；超标的直接剔除（返回 null）。
  const rechecked = recheckEffectiveRatio(candidate, cfg, measured);
  if (!rechecked) return null;
  candidate = rechecked;
  // 实测真实成本红线：样本够了就按「真打出去的 token」比一次官网价。
  // 估算口径可能因为命中率假设偏乐观，账单口径不会——这条线就是「只用比官网便宜的」。
  const usage = measured instanceof Map ? measured.get(candidate.channelId) : null;
  const { merchantRaw, officialRaw } = priceRawOf(candidate);
  const actual = actualCostOf(merchantRaw, officialRaw, usage, cfg);
  if (actual && actual.ratio > effectiveLimit(cfg)) return null;
  candidate = {
    ...candidate,
    actualRatio: actual ? actual.ratio : null,
    actualSamples: actual ? actual.samples : 0,
    actualMerchantMicros: actual ? actual.merchantMicros : null,
    actualOfficialMicros: actual ? actual.officialMicros : null,
  };
  // 老快照没存官方折算价：按快照价格补一次，只为设置页能并排对比「这家的价 vs 官网价」。
  // 只补展示字段，判门槛用的 effRatio 不动。
  // 注意走校准函数：这里是第二条会把旧挂牌价写回来的路径。
  if (!Number.isFinite(candidate.officialCnyPerMillion) && Number.isFinite(officialRaw.inputMicros)) {
    const priced = priceModel(merchantRaw, officialRaw, normalizeWorkload(cfg),
      { merchantCacheHitRate: Number.isFinite(candidate.merchantCacheHitRate) ? candidate.merchantCacheHitRate : undefined });
    if (priced.ok) {
      candidate = {
        ...candidate,
        ...applyCalibratedPrices(officialRaw, merchantRaw, fxOf(candidate)),
        cnyPerMillion: Number.isFinite(candidate.cnyPerMillion) ? candidate.cnyPerMillion : priced.cnyPerMillion,
      };
    }
  }
  // 实测的失败率与延迟每次重排都要刷新：它们比缓存快照变得快得多。
  const stat = stats instanceof Map ? stats.get(candidate.channelId) : null;
  // siteLatencyMs 是站点自己的值，这里不动它——只有本机实测首块延迟够样本时才用它覆盖，
  // 那是「我们真打了这一家」的证据，比站点自报更可信。p50 不参与打分，只更新门槛用的 realP50Ms。
  const measuredLatency = stat && stat.p50Ms > 0 && stat.latencySamples >= 2 ? Math.round(stat.p50Ms) : 0;
  // 生成速度只有本机实测这一个来源：站点没有吞吐字段，拿任何东西反推都是编的。
  const measuredSpeed = measured instanceof Map ? measured.get(candidate.channelId) : null;
  const speedFields = {
    tokensPerSecond: Number.isFinite(measuredSpeed?.tokensPerSecond) && measuredSpeed.tokensPerSecond > 0
      ? measuredSpeed.tokensPerSecond : null,
    speedSamples: Math.round(Number(measuredSpeed?.speedSamples || 0)) || 0,
  };
  const live = stat ? {
    measuredCalls: Number(stat.calls || 0),
    measuredFails: Number((stat.fails || 0).toFixed(2)),
    realFailRate: smoothedFailRate(stat.calls, stat.fails, 1 - candidate.successRate),
    realP50Ms: measuredLatency || candidate.p50Ms,
    latencySource: measuredLatency ? 'measured' : (candidate.siteLatencySource || 'site'),
    ...(measuredLatency ? { siteLatencyMs: measuredLatency, siteLatencyOrigin: 'measured-first-block' } : {}),
  } : {};
  if (candidate.cacheSource === 'site-rate'
      && validSnapshotTime(candidate.cacheSnapshotAt, now, candidate.cacheSnapshotExpiresAt)) {
    return { ...candidate, ...live, ...speedFields };
  }
  const benefit = measuredCacheOf(candidate.channelId, measured, cfg) ?? cacheCostBenefit(candidate.cacheReadRatio, cfg);
  return { ...candidate, ...cacheFields(benefit), ...live, ...speedFields };
}

/**
 * 官网基准价：默认用站点返回的 official_price，配置了 officialPriceOverride 就换成它。
 *
 * 实测站点 official_price 比 DeepSeek 官网真实账单低一个数量级（站点 ¥0.15 输入 vs
 * 账单折算 ¥1.0 量级）。分母偏小会让所有商家都显得贵，门槛把合格商家误杀，所以允许
 * 用真实账单校准出一组价覆盖进去。
 *
 * **币种必须跟着商家报价走**：priceBasis 要求两侧币种一致，否则直接判 currency-mismatch。
 * 所以覆盖值只替换三个数字，其余字段（pricing_currency / pricing_unit / charge_type）
 * 原样保留 —— 相当于「按商家那条报文的单位来理解这三个数」。
 */
export function officialWithOverride(item, cfg) {
  const raw = item?.official_price && typeof item.official_price === 'object' ? item.official_price : {};
  const override = cfg?.officialPriceOverride;
  if (!override || !(Number(override.input) > 0)) return raw;
  const micros = (yuan) => Math.round(Number(yuan) * 1e6);
  return {
    ...raw,
    input_price_micros: micros(override.input),
    output_price_micros: micros(override.output),
    cache_read_price_micros: micros(override.cacheRead),
    price_source: 'config-override',
  };
}

/** 平滑失败率：样本少的时候别把「一次失败」当死刑。 */export function smoothedFailRate(realCalls, realFails, siteFailRate) {
  const calls = Math.max(0, toInt(realCalls));
  const fails = Math.max(0, toInt(realFails));
  const prior = Number.isFinite(siteFailRate) ? Math.min(1, Math.max(0, siteFailRate)) : 0.02;
  return (fails + prior * 5) / (calls + 5);
}

/**
 * 判一条 listing 值不值得用：把「是否可用」与「贵不贵」一次算清。
 * 运行时（parseCandidates）与对账脚本（scripts/price-report.mjs）共用这一份判定，
 * 免得「报表说能用、运行时却不用」。
 *
 * @returns {{ ok: boolean, reason: string, candidate?: object, priced?: object }}
 */
export function classifyListing(item, channel, cfg, options = {}) {
  const workload = options.workload || normalizeWorkload(cfg);
  const badChannels = options.badChannels instanceof Set ? options.badChannels : new Set();
  const excludeChannels = options.excludeChannels instanceof Set ? options.excludeChannels : new Set();
  const limit = effectiveLimit(cfg);

  if (!item || typeof item !== 'object') return { ok: false, reason: 'bad-row' };
  if (item.supplier_channel_disabled || item.user_channel_disabled) return { ok: false, reason: 'disabled' };

  const official = officialWithOverride(item, cfg);
  const channelId = toInt(item.channel_id || channel?.channel_id);
  if (channelId <= 0) return { ok: false, reason: 'bad-row' };
  if (excludeChannels.has(channelId)) return { ok: false, reason: 'failed-this-call' };
  if (badChannels.has(channelId)) return { ok: false, reason: 'known-bad' };
  // 上下文太小的商家直接不要：长任务塞不进去，重开多少次都是白花钱。
  // 只有「已知」窗口才判：站点不提供窗口字段，未声明/未实测过的一律放行。
  const declared = declaredContextWindow(item, channel);
  if (belowContextFloor(
    { channelId, contextWindow: declared },
    options.contextWindows,
    cfg,
  )) return { ok: false, reason: 'context-too-small' };

  // 商家侧命中率：优先用我们自己请求出来的实测值——中转站上游经常换池，
  // 「报价里说缓存很便宜」和「你的请求真的命中缓存」是两件事。
  const measuredHit = options.measuredRates instanceof Map
    ? measuredHitOf(item, channel, options.measuredRates, cfg)
    : null;
  /**
   * 三态，别把「没测过」冒充成「测出来是 0」：
   *   { hit: 数字, measured: true }  —— 本机实测；
   *   cfg.merchantCacheHitRate 是数字 —— 配置写死的调试值；
   *   其余 —— 未测，交给 priceModel 用 unmeasuredMerchantCacheHitRate 兜底。
   */
  const merchantCache = measuredHit && Number.isFinite(measuredHit.value)
    ? { hit: measuredHit.value, measured: true }
    : (Number.isFinite(cfg.merchantCacheHitRate)
      ? { hit: cfg.merchantCacheHitRate, measured: false }
      : { hit: null, measured: false });

  // 渠道级实测：成功/失败次数与首块延迟。有了它就不用全靠站点给的群体口径。
  const stat = options.measuredStats instanceof Map ? options.measuredStats.get(channelId) : null;
  const measuredCalls = stat && Number.isFinite(stat.calls) ? stat.calls : 0;
  // 输出/输入比也按实测走：标价里 output 常常是 input 的 3~4 倍，这个比例直接决定真实成本。
  const useOutputRatio = stat && Number.isFinite(stat.outputRatio) && stat.outputRatio > 0
    && measuredCalls >= (Number.isFinite(cfg.outputRatioMinSamples) ? cfg.outputRatioMinSamples : 2)
    && cfg.useMeasuredOutputRatio !== false;
  let listingWorkload = useOutputRatio
    ? { ...workload, outputToInput: Math.min(Math.max(stat.outputRatio, 0), 3) }
    : workload;
  // 汇率直接取站点的实时支付汇率（listing 自带），不再依赖手填的 fxCnyPerUsd。
  // 站点把它标注为「快照支付汇率 CNY/USD」，同一份数据里每个 listing 都一致。
  const siteFx = numericField(item.realtime_ratio_exchange_rate ?? channel?.realtime_ratio_exchange_rate);
  if (Number.isFinite(siteFx) && siteFx > 0) listingWorkload = { ...listingWorkload, fx: siteFx };

  const priced = priceModel(item, official, listingWorkload, { merchantCacheHitRate: merchantCache.hit });
  if (!priced.ok) return { ok: false, reason: priced.code, priced };

  /**
   * 官网真实价：把站点的挂牌 `official_price` 按「DS 官网真实账单」校准成
   * 「你实际会被官网收多少」。见 lib/official.js 文件头（含锚点与验算）。
   *
   * 只影响**展示**，不影响红线判定：判定用的是 ratio = 商家blend/官方blend，
   * 校准系数在分子分母同时出现会约掉，改不动谁合格。这点很重要——
   * 换成校准价后，绝不会因为数字变了就把原本合格的商家踢掉。
   */
  const calibrated = applyCalibratedPrices(
    {
      inputMicros: numericField(official.input_price_micros),
      cacheReadMicros: numericField(official.cache_read_price_micros),
      outputMicros: numericField(official.output_price_micros),
    },
    {
      inputMicros: numericField(item.input_price_micros),
      cacheReadMicros: numericField(item.cache_read_price_micros),
      outputMicros: numericField(item.output_price_micros),
    },
    Number.isFinite(siteFx) && siteFx > 0 ? siteFx : null,
  );
  // **实测真实成本红线**：这家要是有够多真实样本，就不再靠假设命中率估算——
  // 直接拿「我们真打出去的 token 分布」乘两侧报价比一次。比官网贵就当场剔除，
  // 这是「只用比官网便宜的商家」最硬的保证：估算是可能错的，账单不会。
  const usageStat = options.measuredRates instanceof Map ? options.measuredRates.get(channelId) : null;
  const actual = actualCostOf({
    inputMicros: numericField(item.input_price_micros),
    outputMicros: numericField(item.output_price_micros),
    cacheReadMicros: numericField(item.cache_read_price_micros),
    cacheWriteMicros: numericField(item.cache_write_price_micros),
  }, {
    inputMicros: numericField(official.input_price_micros),
    outputMicros: numericField(official.output_price_micros),
    cacheReadMicros: numericField(official.cache_read_price_micros),
    cacheWriteMicros: numericField(official.cache_write_price_micros),
  }, usageStat, cfg);
  if (actual && actual.ratio > limit) {
    return { ok: false, reason: `actual-over-${Math.round(limit * 100)}pct`, priced, actual };
  }
  // 门槛与打分统一用**这家自己的真实成本倍率 priced.ratio（effRatio）**：
  // 商家报价 × 它自己的命中率（实测优先，没测过用 unmeasuredMerchantCacheHitRate）× 实测输出比。
  //
  // 曾经未实测商家用「官网同等命中率」的标价倍率判门槛、打分却用 effRatio，两个口径不一致：
  // 标价倍率 0.23 判通过，打分 effRatio 1.37 排到前面——超门槛商家就这样漏进候选表。
  // 现在两侧同一个 priced.ratio，超 maxEffectiveRatio 就剔除，口径统一。
  // 未实测商家不再被 0 命中率悲观判死：默认假设 0.2 命中率，是折中的真实成本估算。
  if (priced.ratio > limit) {
    return { ok: false, reason: `effective-over-${Math.round(limit * 100)}pct`, priced };
  }
  if (cfg.maxPriceRatio < 1 && priced.categories.input > cfg.maxPriceRatio) {
    return { ok: false, reason: 'headline-over-limit', priced };
  }

  const p50 = toInt(item.p50_ttft_ms) || toInt(item.recent_p50_ms);
  // p50 只用于入选门槛；排序用的是下面算出来的 siteLatencyMs（站点最近一次真实响应耗时）。

  const rate = successRate(item.recent_success_rate);
  // 可靠性：有实测就用实测（贝叶斯平滑，先验取站点的群体失败率），没有才退回站点口径。
  const failRate = smoothedFailRate(measuredCalls, stat?.fails, 1 - rate);
  if (failRate * 100 > cfg.maxFailRate) return { ok: false, reason: 'high-fail-rate', priced };
  // 门槛：实测首块延迟优先（至少两次采样），否则用站点 p50。这一步只负责「能不能用」。
  const measuredP50 = stat && stat.p50Ms > 0 && stat.latencySamples >= 2 ? Math.round(stat.p50Ms) : 0;
  const effectiveP50 = measuredP50 || p50;
  if (effectiveP50 <= 0) return { ok: false, reason: 'no-latency', priced };
  if (effectiveP50 > cfg.hardP50Ms) return { ok: false, reason: 'too-slow', priced };
  // 不再按站点 sample_count 淘汰：样本少的商家也可以进候选，
  // 真实好坏交给每次取候选时的实测重判（见 refreshCandidateCache）。
  const samples = toInt(item.sample_count);

  // 打分用的延迟：站点最近一次真实响应耗时，没测过才退回 p50（并标明来源，别把「没测过」当「很快」）。
  const siteLatency = siteLatencyOf(item, p50);

  const benefit = cacheBenefitOf(item, channel, options.cacheRates, cfg, options.measuredRates, options.now);

  return {
    ok: true,
    reason: '',
    priced,
    candidate: {
      channelId,
      listingId: toInt(item.listing_id),
      supplierId: toInt(item.supplier_id || channel?.supplier_id),
      channelName: String(item.channel_name || channel?.channel_name || ''),
      supplierName: String(item.supplier_name || channel?.supplier_name || ''),
      inputMicros: numericField(item.input_price_micros),
      officialInputMicros: numericField(official.input_price_micros),
      outputMicros: numericField(item.output_price_micros),
      officialOutputMicros: numericField(official.output_price_micros),
      cacheReadMicros: numericField(item.cache_read_price_micros),
      officialCacheReadMicros: numericField(official.cache_read_price_micros),
      cacheWriteMicros: numericField(item.cache_write_price_micros),
      officialCacheWriteMicros: numericField(official.cache_write_price_micros),
      pricingCurrency: String(item.pricing_currency || 'USD').toUpperCase(),
      /**
       * 分类时用的汇率，存下来给后续重算用。
       *
       * 必须有这个字段：`refreshCandidateCache()` 会在每次取候选时按最新实测重判，
       * 它拿不到 listing 原始对象，只能靠候选自己带上汇率。少了它，重算只能退回
       * 配置里的旧默认值（7.2），官网价就会在刷新后被悄悄改回旧口径。
       */
      currencyFx: Number.isFinite(siteFx) && siteFx > 0 ? siteFx : null,
      // ratio = 只看 input 的标价倍率；effRatio = 实际用量折算后的倍率（判定与打分都用它）
      ratio: priced.categories.input,
      effRatio: priced.ratio,
      // 实测真实成本比（够样本才有）：「比官网便宜吗」的最终判据，估算只作兜底
      actualRatio: actual ? actual.ratio : null,
      actualSamples: actual ? actual.samples : 0,
      actualMerchantMicros: actual ? actual.merchantMicros : null,
      actualOfficialMicros: actual ? actual.officialMicros : null,
      maxCategoryRatio: priced.maxCategoryRatio,
      cnyPerMillion: priced.cnyPerMillion,
      // 「官网真实价」：用 DS 真实账单校准过，不是挂牌价直算（见 applyCalibratedPrices）
      ...calibrated,
      // 「挂牌价直算」保留一份：排查时能看出校准前后的差距
      officialListedCnyPerMillion: priced.officialCnyPerMillion,
      merchantCacheHitRate: priced.merchantCacheHitRate,
      officialCacheHitRate: priced.officialCacheHitRate,
      merchantCacheHitMeasured: priced.merchantCacheHitMeasured,
      priceCategories: priced.categories,
      p50Ms: p50,
      // 门槛用的有效延迟（实测首块 p50 优先，否则站点 p50）——只决定能不能入选
      realP50Ms: effectiveP50,
      latencySource: measuredP50 ? 'measured' : (toInt(item.p50_ttft_ms) > 0 ? 'site-ttft' : 'site'),
      siteLatencySource: toInt(item.p50_ttft_ms) > 0 ? 'site-ttft' : 'site',
      // 真正参与打分的延迟：站点最近一次真实响应耗时（last_test_response_ms），
      // 没测过才退回 p50（来源为 p50-fallback，一眼能看出这不是实测）
      siteLatencyMs: siteLatency.value,
      siteLatencyOrigin: siteLatency.source,
      outputRatio: useOutputRatio ? listingWorkload.outputToInput : null,
      outputRatioSource: useOutputRatio ? 'measured' : 'config',
      successRate: rate,
      // 商家声明的上下文窗口（token）：0 = 未声明，站点不提供这个值。
      contextWindow: declared,
      contextWindowSource: declared > 0 ? 'declared' : 'unknown',
      ...cacheFields(benefit),
      cacheReadRatio: priced.cacheReadRatio,
      sampleCount: samples,
      realFailRate: failRate,
      measuredCalls,
      measuredFails: stat && Number.isFinite(stat.fails) ? Number(stat.fails.toFixed(2)) : 0,
      failRate,
    },
  };
}

/**
 * 解析候选商家。
 * @param {object} [options.workload] 用量配比（默认取 cfg 里的同名四项）
 * @returns {{ candidates: Array, total: number, rejected: Record<string, number> }}
 */
/**
 * 从一批 listing 里取出汇率与它的新鲜度。
 *
 * 汇率在同一次响应里对所有 listing 一致（站点标注为「快照支付汇率 CNY/USD」），
 * 所以取第一条有值的即可；但**必须**把 snapshot 时间和 stale 标记带出来，
 * 否则界面上那个价格看起来像实时价，实际可能是几分钟前的汇率算的。
 */
function fxInfoOf(pairs, snapshotAt, stale, now = Date.now()) {
  let rate = null;
  let domestic = null;
  for (const [item, channel] of pairs) {
    const value = numericField(item?.realtime_ratio_exchange_rate ?? channel?.realtime_ratio_exchange_rate);
    if (Number.isFinite(value) && value > 0) {
      rate = value;
      const flag = item?.realtime_ratio_domestic ?? channel?.realtime_ratio_domestic;
      domestic = typeof flag === 'boolean' ? flag : null;
      break;
    }
  }
  if (rate == null) {
    return { rate: null, domestic: null, source: 'listing', snapshotAt, ageMs: null, stale: true, staleReason: 'no-rate' };
  }
  const freshness = fxFreshness({ snapshotAt, stale }, now);
  return {
    rate,
    domestic,
    source: 'listing',
    // 站点快照时间：前端据此显示「N 秒前的汇率」
    snapshotAt,
    ageMs: freshness.ageMs,
    stale: !freshness.fresh,
    staleReason: freshness.reason,
  };
}

export function parseCandidates(payload, modelName, cfg, options = {}) {
  const workload = options.workload || normalizeWorkload(cfg);
  const listingOptions = { ...options, workload, now: options.now ?? Date.now() };
  const rejected = {};
  const bump = (reason) => { rejected[reason] = (rejected[reason] || 0) + 1; };

  const data = payload && typeof payload === 'object' ? payload.data : null;
  if (!data) return { candidates: [], total: 0, rejected: { 'no-data': 1 } };

  /*
   * 两种数据形状：
   *   旧接口 /channels        → data 是 channel[]，每条带 listings[]；
   *   新接口 /channels/search → data.items 是扁平 listing[]（服务端已按模型过滤）。
   * 统一成 { listing, channel } 对：search 接口下 listing 自带 channel 级字段，
   * 直接拿它自己当 channel 上下文（classifyListing 内部都以 item.* 优先）。
   */
  const pairs = [];
  if (Array.isArray(data)) {
    for (const channel of data) {
      if (!channel || !Array.isArray(channel.listings)) continue;
      for (const item of channel.listings) if (item && typeof item === 'object') pairs.push([item, channel]);
    }
  } else if (Array.isArray(data.items)) {
    for (const item of data.items) if (item && typeof item === 'object') pairs.push([item, item]);
  } else {
    return { candidates: [], total: 0, rejected: { 'no-data': 1 } };
  }

  let total = 0;
  const seen = new Set();
  const candidates = [];
  for (const [item, channel] of pairs) {
    if (String(item.model_name || '') !== modelName) continue;
    total += 1;

    const verdict = classifyListing(item, channel, cfg, listingOptions);
    if (!verdict.ok) {
      bump(verdict.reason);
      continue;
    }
    if (seen.has(verdict.candidate.channelId)) continue;
    seen.add(verdict.candidate.channelId);
    candidates.push(verdict.candidate);
  }

  /**
   * 汇率新鲜度随结果一起回传。
   *
   * 汇率是乘数：它滞后多少，价格就差多少。站点的 marketplace 快照每分钟推进
   * 一次（`snapshot_generated_at` 前移、`stale` 清除），所以界面能据此告诉
   * 用户「这个数字是几分钟前的汇率算的」。没有这个信息，用户没法判断
   * 某个显示价什么时候该重新看。
   */
  const snapshotAt = Number(data.snapshot_generated_at) > 0 ? Number(data.snapshot_generated_at) : null;
  const fx = fxInfoOf(pairs, snapshotAt, data.stale, listingOptions.now);
  return { candidates, total, rejected, fx };
}

/**
 * 打分：真正决定你掏多少钱的是「实测命中率 × 报价 + 实测输出比」，所以成本项
 * 直接吃 effRatio（已含这两项），不再单列缓存分——同一件事算两遍会把「缓存好但
 * 标价略高」的商家过度压低。
 *
/**
 * 延迟口径：站点的**最近一次真实响应耗时**（listing.last_test_response_ms），
 * 不是历史 p50。
 *
 * p50 是"过去 1000 次的中位数"，回答的是"这家历史上稳不稳"——它已经用在入选门槛
 * （hardP50Ms）里了。排序要回答的是"现在打这家要等多久"，那是 last_test_response_ms。
 * 两者混用会让"历史上一直很快、此刻很慢"的商家拿到不该有的延迟分。
 *
 * 站点没测过（值 <= 0）才退回 p50，并标记来源，避免把"没测过"当成"很快"。
 */
export function siteLatencyOf(item, fallbackP50 = 0) {
  const tested = toInt(item?.last_test_response_ms);
  if (tested > 0) return { value: tested, source: 'site-test' };
  const p50 = toInt(item?.p50_ttft_ms) || toInt(item?.recent_p50_ms) || toInt(fallbackP50);
  return p50 > 0 ? { value: p50, source: 'p50-fallback' } : { value: 0, source: 'none' };
}

/**
 * 打分：真正决定你掏多少钱的是「实测命中率 × 报价 + 实测输出比」，所以成本项
 * 直接吃 effRatio（已含这两项），不再单列缓存分——同一件事算两遍会把「缓存好但
 * 标价略高」的商家过度压低。
 *
 * 三个维度，分数越低越好：
 *   cost      = 对数归一的真实倍率（对数是为了让 2% 与 70% 的差别不被 0.02 淹没）
 *   failRate  = 平滑后的实测失败率（有实测用实测，没有用站点群体值）
 *   latency   = 站点最近一次真实响应耗时 / latencyRefMs（封顶 3 倍）
 *
 * **p50 不参与打分**，它只在 classifyListing 里当入选门槛。混进来会让"历史快、此刻慢"
 * 的商家占便宜，而这正是 pick 之后要立刻承担的风险。
 *
 * 权重默认 成本 60 : 可靠性 30 : 延迟 10 —— 「便宜」仍然是主要目标，
 * 但一家 20% 失败率的便宜商家不该赢过 1% 失败率、贵 15% 的商家。
 */
export function rankCandidates(candidates, cfg) {
  if (!Array.isArray(candidates) || candidates.length === 0) return [];
  const latencySpan = Math.max(cfg.latencyRefMs || cfg.hardP50Ms || 1, 1);
  const weightOf = (value, fallback = 0) => (Number.isFinite(Number(value)) ? Number(value) : fallback);
  const priceWeight = weightOf(cfg.priceWeight, 60);
  const reliabilityWeight = weightOf(cfg.reliabilityWeight, 30);
  const latencyWeight = weightOf(cfg.latencyWeight, 10);
  const weightSum = (priceWeight + reliabilityWeight + latencyWeight) || 1;

  return candidates
    .map((candidate) => {
      // 成本优先吃**实测真实比**（账单口径），没有实测才退回估算 effRatio。
      // 实测过的便宜才是真的便宜；没实测的只是「看起来便宜」。
      const measuredRatio = Number.isFinite(candidate.actualRatio) ? candidate.actualRatio : null;
      const costRatio = measuredRatio ?? (Number.isFinite(candidate.effRatio) ? candidate.effRatio : candidate.ratio);
      let cost = Number.isFinite(costRatio) && costRatio >= 0 ? normalizedCost(costRatio, cfg) : 1;
      // 未实测的成本惩罚：同一个标价，已经用账单证明便宜的那家排前面。
      // 只影响排序、不影响门槛——门槛交给 classifyListing/refreshCandidateCache。
      const unmeasuredPenalty = Number(cfg.unmeasuredCostPenalty);
      if (measuredRatio === null && Number.isFinite(unmeasuredPenalty) && unmeasuredPenalty > 0) {
        cost *= 1 + unmeasuredPenalty;
      }
      const reliability = Math.min(Math.max(Number.isFinite(candidate.realFailRate)
        ? candidate.realFailRate : candidate.failRate, 0), 1);
      // 只认站点延迟；p50 是门槛用的历史值，不进这里。
      const latencyMs = Number.isFinite(candidate.siteLatencyMs) ? candidate.siteLatencyMs : 0;
      const latency = Math.min(Math.max(latencyMs, 0) / latencySpan, 3);
      const score = (priceWeight * cost + reliabilityWeight * reliability + latencyWeight * latency) / weightSum;
      return { ...candidate, score };
    })
    .sort((a, b) => a.score - b.score || a.channelId - b.channelId);
}

/**
 * 挑下一家：已排好序的候选里，跳过本条路由的「已知坏」与本轮的失败集合。
 * @returns 候选对象或 null
 */
export function pickNext(candidates, { excludeChannels = new Set() } = {}) {
  for (const candidate of candidates) {
    if (excludeChannels.has(candidate.channelId)) continue;
    return candidate;
  }
  return null;
}

/**
 * 只挑前几家落盘，别把几 MB 的候选表塞进状态文件。
 *
 * **这里刻意不存任何「折算好的价格」**（officialCnyPerMillion / merchantReal…）：
 * 那些是「单价 × 公式参数 × 汇率」算出来的派生物，公式或汇率一变，存下来的值就过期了。
 * 上一版正是踩了这个坑——state.json 里留着旧公式算的 ¥0.378，重启后界面照样显示它，
 * 因为 `previewCandidateOf()` 直接读缓存、不会重算。
 *
 * 改成只存**原始单价（micros）+ 汇率**这些事实，展示时用当前公式现算。
 * 这样改公式、汇率变动都会立刻反映到界面，不需要用户清缓存或改文件。
 */
export function trimCandidates(ranked, limit = 24) {
  return ranked.slice(0, limit).map((candidate) => ({
    channelId: candidate.channelId,
    listingId: candidate.listingId,
    channelName: candidate.channelName,
    supplierName: candidate.supplierName,
    ratio: Number((candidate.ratio ?? 0).toFixed(4)),
    effRatio: Number((candidate.effRatio ?? candidate.ratio ?? 0).toFixed(4)),
    actualRatio: Number.isFinite(candidate.actualRatio) ? Number(candidate.actualRatio.toFixed(4)) : null,
    actualSamples: Math.round(Number(candidate.actualSamples || 0)),
    // 商家「成本/百万」也是派生物，但它是商家侧、与官网公式无关，保留（同样存原始单价更稳）
    cnyPerMillion: Number((candidate.cnyPerMillion ?? 0).toFixed(3)),
    // 原始单价：展示时据此现算，永远跟当前公式一致
    inputMicros: candidate.inputMicros ?? null,
    outputMicros: candidate.outputMicros ?? null,
    cacheReadMicros: candidate.cacheReadMicros ?? null,
    cacheWriteMicros: candidate.cacheWriteMicros ?? null,
    officialInputMicros: candidate.officialInputMicros ?? null,
    officialOutputMicros: candidate.officialOutputMicros ?? null,
    officialCacheReadMicros: candidate.officialCacheReadMicros ?? null,
    officialCacheWriteMicros: candidate.officialCacheWriteMicros ?? null,
    pricingCurrency: candidate.pricingCurrency || 'USD',
    currencyFx: Number.isFinite(candidate.currencyFx) ? candidate.currencyFx : null,
    p50Ms: candidate.p50Ms,
    siteLatencyMs: candidate.siteLatencyMs ?? null,
    siteLatencyOrigin: candidate.siteLatencyOrigin || 'none',
    tokensPerSecond: Number.isFinite(candidate.tokensPerSecond) && candidate.tokensPerSecond > 0
      ? Number(candidate.tokensPerSecond.toFixed(1)) : null,
    speedSamples: Math.round(Number(candidate.speedSamples || 0)),
    failRate: candidate.failRate,
    successRate: Number(candidate.successRate.toFixed(4)),
    cacheRate24h: Number.isFinite(candidate.cacheRate24h) ? Number(candidate.cacheRate24h.toFixed(4)) : null,
    cacheHealth: Number.isFinite(candidate.cacheHealth) ? Number(candidate.cacheHealth.toFixed(4)) : null,
    cacheSource: candidate.cacheSource || 'none',
    cacheReadRatio: candidate.cacheReadRatio ?? null,
    cacheSnapshotAt: candidate.cacheSnapshotAt ?? null,
    cacheSnapshotExpiresAt: candidate.cacheSnapshotExpiresAt ?? null,
    cacheSamples: Math.round(Number(candidate.cacheSamples || 0)),
    sampleCount: candidate.sampleCount,
    score: Number(candidate.score.toFixed(4)),
  }));
}

/**
 * 先按 p50 砍掉慢的一半，再对剩下的一半打分。
 *
 * p50 在这里的作用是**入选**，不是评分：它筛掉「历史上一贯慢」的商家，剩下的交给
 * rankCandidates 用真实成本和站点实时延迟排序。两层分开，p50 就不会和延迟分重复计罚。
 */
export function rankFastestHalf(rows, cfg) {
  const eligible = rows.filter(row => row.realP50Ms > 0 && row.realP50Ms <= cfg.hardP50Ms
    && row.realFailRate * 100 <= cfg.maxFailRate);
  eligible.sort((a, b) => a.realP50Ms - b.realP50Ms || a.channelId - b.channelId);
  return rankCandidates(eligible.slice(0, Math.ceil(eligible.length / 2)), cfg);
}
