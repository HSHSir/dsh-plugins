/**
 * 站点真实账单：直接读 A6API 的调用日志，而不是拿单价去估。
 *
 * 为什么必须这样做：日志里的 `quota` 是站点**已经扣掉的钱**，而单价 × token
 * 只是估算——两者能差出数量级。实测证据（398 条真实请求）：
 *
 *   · 67/398 条请求触发了 `model-minimum-charge-v1` 地板价，
 *     例如 in=424 out=243 的实际 token 成本只值 1 quota，站点按最低消费扣 5 quota；
 *   · 同一模型不同渠道的结算倍率从 0.0013 到 0.0059 不等，相差 4 倍多；
 *   · 站点自己会缓存命中（`other.cache_tokens` 累计 2100 万 tok），
 *     按「未命中价 × 全部输入」估算会高估一大截。
 *
 * 换算关系来自站点自己的接口，并用真实日志校验过：
 *   GET /api/status → quota_per_unit = 500000, usd_exchange_rate = 7.3
 *   即 1 quota = 7.3 / 500000 = 1.46e-5 元。
 *   校验：398 条日志去掉地板补贴后，「实际 quota ÷ 理论 quota」= **1.000**，
 *   证明 1 USD = 500000 quota 精确成立；再乘 7.3 得人民币。
 *   （用仪表盘 ¥15.99 反推得 7.93，与 7.3 差 8.6%——差值来自日志只覆盖
 *   最近 382 条、token 结构不同，量级一致，故采用站点自报的 7.3。）
 *
 * 字段含义的坑（已实测确认）：
 *   `channel_ratio_cny` / `channel_ratio_usd` **不是价格**，而是「相对官网的倍率」。
 *   证据：input_price_micros=1765、official_input_price_micros=300000，
 *   1765 / 300000 = 0.005883，与该字段值完全相同。
 *   真实单价要用 `marketplace_price_input_micros`（每百万 tok 的百万分之一美元）。
 */

// 标准用量配比：与路由卡片、官网真实价共用同一组常数，保证三处口径一致。
import { STANDARD_CACHE_HIT, STANDARD_OUTPUT_RATIO } from './official.js';

const QUOTA_PER_UNIT_FALLBACK = 500000;
const USD_RATE_FALLBACK = 7.3;

export class Ledger {
  constructor({ cfg, log }) {
    this.cfg = cfg;
    this.log = log;
    this.units = null;              // { quotaPerUnit, usdRate, cnyPerQuota, at, source }
    this.entries = [];              // 归一化后的调用记录（新→旧）
    this.fetchedAt = 0;
    this.total = null;              // 站点报告的日志总条数
    this.lastError = null;
    this.inflight = null;
  }

  identity() {
    return JSON.stringify([this.cfg.defaultControlBase, String(this.cfg.userId || '')]);
  }

  /** 站点换算参数。缓存 30 分钟：汇率和 quota_per_unit 不会分钟级变。 */
  async unitsOf(request) {
    const fresh = this.units && Date.now() - this.units.at < 30 * 60 * 1000;
    if (fresh) return this.units;
    let quotaPerUnit = QUOTA_PER_UNIT_FALLBACK;
    let usdRate = USD_RATE_FALLBACK;
    let source = 'fallback';
    try {
      const raw = await request('/api/status', { maxBytes: 1024 * 1024 });
      const data = raw?.data ?? raw ?? {};
      const qpu = Number(data.quota_per_unit ?? data.quotaPerUnit);
      const rate = Number(data.usd_exchange_rate ?? data.usdExchangeRate);
      if (Number.isFinite(qpu) && qpu > 0) { quotaPerUnit = qpu; source = 'status'; }
      if (Number.isFinite(rate) && rate > 0) usdRate = rate;
    } catch (error) {
      this.log?.(`读取站点换算参数失败，用默认值：${error?.message || error}`);
    }
    this.units = {
      quotaPerUnit,
      usdRate,
      // new-api 的 quota 以美元为基准：quota / quota_per_unit = 美元。
      cnyPerQuota: usdRate / quotaPerUnit,
      at: Date.now(),
      source,
    };
    return this.units;
  }

  /** 拉一页原始日志。 */
  async page(request, page, size) {
    const raw = await request(`/api/log/self?p=${page}&size=${size}&type=0`, {
      maxBytes: 32 * 1024 * 1024,
    });
    const data = raw?.data ?? {};
    return { items: Array.isArray(data.items) ? data.items : [], total: Number(data.total || 0) };
  }

  /**
   * 把一条原始日志归一化成账单行。
   *
   * 只信 `quota`（站点实扣）和 `other` 里的结算快照；`prompt_tokens` 只用来
   * 算「命中率」这类比率，不用来乘单价——那样会漏掉地板价和倍率差异。
   */
  normalize(raw, units) {
    let other = {};
    try { other = JSON.parse(raw?.other || '{}'); } catch { other = {}; }
    const quota = Number(raw?.quota || 0);
    const truth = other.channel_ratio_snapshot || null;
    const minCharge = other.minimum_charge || null;
    const prompt = Number(raw?.prompt_tokens || 0);
    const completion = Number(raw?.completion_tokens || 0);
    const cacheTokens = Number(other.cache_tokens || 0);

    // 真实单价：marketplace_price_*_micros 是「每百万 tok 的百万分之一美元」。
    // 注意别用 channel_ratio_cny：那是相对官网的倍率，不是价格（见文件头）。
    const inputMicros = Number(other.marketplace_price_input_micros ?? truth?.input_price_micros ?? 0);
    const outputMicros = Number(other.marketplace_price_output_micros ?? 0);
    const cacheReadMicros = Number(other.marketplace_price_cache_read_micros ?? 0);
    const officialInputMicros = Number(truth?.official_input_price_micros ?? 0);

    /**
     * 汇率：**优先用这条日志自己带的快照汇率**。
     *
     * `channel_ratio_snapshot.exchange_rate` 是站点在下单那一刻记下的人民币汇率
     * （实测 6.6706），和路由卡片用的 `realtime_ratio_exchange_rate` 是同一个来源。
     * `units.usdRate` 是 /api/status 的 `usd_exchange_rate`（7.3），它是**充值口径**，
     * 不是计价口径，两者相差约 9.4%。
     *
     * 之前这里一律用 units.usdRate，导致胶囊算出 ¥0.013、卡片算出别的数，同一个模型两个价。
     * 现在跟卡片对齐：有快照汇率就用快照，没有才退回 units.usdRate。
     */
    const rate = Number(truth?.exchange_rate) > 0 ? Number(truth.exchange_rate) : units.usdRate;

    // 换算成「元 / 百万 tok」。micros / 1e6 = 美元/百万，再乘汇率。
    const perMillion = (micros) => (micros > 0
      ? (micros / 1_000_000) * rate
      : null);

    // 该次请求的真实成本：非缓存输入 + 缓存读取 + 输出，各自按站点挂牌价。
    const billedUsd = (Math.max(prompt - cacheTokens, 0) * inputMicros
      + cacheTokens * cacheReadMicros
      + completion * outputMicros) / 1e12;
    const billedCny = billedUsd * rate;

    return {
      id: raw?.id,
      at: Number(raw?.created_at || 0) * 1000,
      model: String(raw?.model_name || ''),
      channelId: Number(raw?.channel ?? raw?.marketplace_target_channel_id ?? 0) || null,
      supplierId: Number(raw?.marketplace_supplier_id || other.marketplace_supplier_id || 0) || null,
      supplierName: String(raw?.marketplace_supplier_name || ''),
      quota,
      // 站点实扣（含地板价），这是唯一权威金额
      cny: quota * units.cnyPerQuota,
      // 按挂牌价的「应付」，两者不等就是地板价抬高了
      billedCny,
      floored: Boolean(minCharge && Number(minCharge.top_up_quota || 0) > 0),
      floorTopUp: minCharge ? Number(minCharge.top_up_quota || 0) * units.cnyPerQuota : 0,
      promptTokens: prompt,
      outputTokens: completion,
      cacheTokens,
      cacheHit: prompt > 0 ? Math.min(cacheTokens / prompt, 1) : null,
      useTimeMs: Number(raw?.use_time || 0) * 1000,
      frtMs: Number(other.frt || 0) || null,
      // 站点挂牌单价（元/百万 tok）
      inputCnyPerMillion: perMillion(inputMicros),
      outputCnyPerMillion: perMillion(outputMicros),
      cacheReadCnyPerMillion: perMillion(cacheReadMicros),
      officialInputCnyPerMillion: perMillion(officialInputMicros),
      // 相对官网倍率（这才是 channel_ratio 的真实含义）——纯输入价比，仅供参考
      ratioVsOfficial: officialInputMicros > 0 && inputMicros > 0
        ? inputMicros / officialInputMicros
        : null,
      /**
       * **混合价**：与路由卡片、官网真实价用的是同一套配比。
       *
       * 为什么不能只给「输入单价」：真实用量里 99% 的输入命中缓存（按 1/50 价计费），
       * 输出只占 0.32%。纯输入价会把这个渠道算贵几十倍，和卡片的数字完全对不上。
       * 这里按标准配比压成「每百万输入 token 的综合花费」，两边就能直接比。
       */
      cnyPerMillionInput: blendPerMillion({
        input: inputMicros,
        cacheRead: cacheReadMicros,
        output: outputMicros,
      }, rate),
      officialCnyPerMillionInput: blendPerMillion({
        input: officialInputMicros,
        // 官方缓存读/输出价不在日志里，按官方挂牌比例（缓存读=输入/50，输出=输入×4）推。
        // 这个比例对 DeepSeek 全系模型成立，与路由层从 listing 拿到的三档价一致。
        cacheRead: officialInputMicros / 50,
        output: officialInputMicros * 4,
      }, rate),
      exchangeRate: rate,
      group: String(raw?.group || ''),
      status: String(other.request_final_status || ''),
    };
  }

  /**
   * 刷新日志。默认拉最近 `pages` 页 × 100 条。
   *
   * 只拉最近几页是刻意的：胶囊要的是「现在的单价」和「本次会话花了多少」，
   * 全量历史（382 条 = 4 页）只在需要校准时才拉。
   */
  async refresh(request, { pages = 4, size = 100 } = {}) {
    if (this.inflight) return this.inflight;
    this.inflight = (async () => {
      try {
        const units = await this.unitsOf(request);
        const rows = [];
        let total = null;
        for (let p = 0; p < pages; p++) {
          const { items, total: reported } = await this.page(request, p, size);
          total = Number.isFinite(reported) && reported >= 0 ? reported : total;
          if (!items.length) break;
          rows.push(...items);
          if (total !== null && rows.length >= total) break;
        }
        const entries = rows
          .filter((item) => Number(item?.type) === 2)   // type 2 = 消费
          .map((item) => this.normalize(item, units))
          .sort((a, b) => b.at - a.at);
        this.entries = entries;
        this.total = total;
        this.fetchedAt = Date.now();
        this.lastError = null;
        return { ok: true, count: entries.length, total, units };
      } catch (error) {
        this.lastError = error?.message || String(error);
        return { ok: false, error: this.lastError };
      } finally {
        this.inflight = null;
      }
    })();
    return this.inflight;
  }

  /**
   * 某模型最近的真实成交单价（元/百万输入 tok）。
   *
   * 取最近 N 条该模型记录里 `inputCnyPerMillion` 的中位数：单条会被促销打偏，
   * 中位数抗噪。样本不足返回 null，让调用方退回候选表报价。
   *
   * 这是**站点挂牌价**，不是「实扣 / token」——后者会被地板价和缓存命中搅乱，
   * 不宜当作单价展示。实扣金额单独用 `cny` 字段给会话累计用。
   */
  settledFor(model, { samples = 8, channelId = null } = {}) {
    const rows = this.entries
      .filter((row) => row.model === model && (channelId == null || row.channelId === channelId))
      .filter((row) => Number.isFinite(row.cnyPerMillionInput) && row.cnyPerMillionInput > 0)
      .slice(0, samples);
    if (!rows.length) return null;
    const ratios = rows.map((row) => row.ratioVsOfficial).filter((value) => Number.isFinite(value) && value > 0);
    return {
      // 「每百万输入 token 的综合花费」：与路由卡片同口径，可直接对比
      cnyPerMillion: median(rows.map((row) => row.cnyPerMillionInput)),
      // 三档单价单独给出来，悬停时能看到构成
      inputCnyPerMillion: median(rows.map((row) => row.inputCnyPerMillion).filter(Number.isFinite)),
      outputCnyPerMillion: median(rows.map((row) => row.outputCnyPerMillion).filter(Number.isFinite)),
      cacheReadCnyPerMillion: median(rows.map((row) => row.cacheReadCnyPerMillion).filter(Number.isFinite)),
      // 官网侧也走混合价：不再是「纯输入价」
      officialCnyPerMillion: median(rows.map((row) => row.officialCnyPerMillionInput).filter(Number.isFinite)),
      officialInputCnyPerMillion: median(rows.map((row) => row.officialInputCnyPerMillion).filter(Number.isFinite)),
      ratioVsOfficial: median(ratios),
      samples: rows.length,
      channelId: rows[0].channelId,
      supplierId: rows[0].supplierId,
      supplierName: rows[0].supplierName,
      lastAt: rows[0].at,
      // 这段样本里有多少条被地板价抬过
      flooredShare: rows.filter((row) => row.floored).length / rows.length,
      cacheHit: median(rows.filter((row) => row.cacheHit != null).map((row) => row.cacheHit)),
      exchangeRate: rows[0].exchangeRate,
    };
  }

  /** 某模型最近一次真实请求的完整结算（含真实 token 与实扣金额）。 */
  latestFor(model, { channelId = null } = {}) {
    const row = this.entries.find((entry) => entry.model === model
      && (channelId == null || entry.channelId === channelId));
    return row || null;
  }

  /** 全站/全模型累计：用于「仪表盘口径」对照。 */
  totalSpent({ since = 0 } = {}) {
    const rows = this.entries.filter((row) => row.at >= since);
    const quota = rows.reduce((sum, row) => sum + row.quota, 0);
    return {
      requests: rows.length,
      quota,
      cny: rows.reduce((sum, row) => sum + row.cny, 0),
      promptTokens: rows.reduce((sum, row) => sum + row.promptTokens, 0),
      outputTokens: rows.reduce((sum, row) => sum + row.outputTokens, 0),
      cacheTokens: rows.reduce((sum, row) => sum + row.cacheTokens, 0),
    };
  }

  /** 本次会话（自 `sinceId` 之后新产生的日志）实扣。 */
  spentSince(sinceId) {
    const rows = this.entries.filter((row) => Number(row.id) > Number(sinceId || 0));
    return {
      requests: rows.length,
      cny: rows.reduce((sum, row) => sum + row.cny, 0),
      quota: rows.reduce((sum, row) => sum + row.quota, 0),
      promptTokens: rows.reduce((sum, row) => sum + row.promptTokens, 0),
      outputTokens: rows.reduce((sum, row) => sum + row.outputTokens, 0),
      cacheTokens: rows.reduce((sum, row) => sum + row.cacheTokens, 0),
      lastAt: rows.length ? Math.max(...rows.map((row) => row.at)) : null,
    };
  }

  /** 当前最大日志 id：会话开始时记一次，之后用它算「本次会话」。 */
  maxId() {
    let max = 0;
    for (const row of this.entries) if (Number(row.id) > max) max = Number(row.id);
    return max;
  }

  /**
   * 同一批 token 如果走 DeepSeek 官网要花多少。
   *
   * 用站点自己在 `official_price` 里维护的官价（与 DeepSeek 公布价一致：
   * flash 输入 0.3 USD/M、缓存读 0.06、输出 1.2，乘 7.3 即 ¥2.19 / ¥0.44 / ¥8.76）。
   * 这是「同样用量换成官网」的对照，不是把商家价反推。
   */
  officialCost(tokens, { official }) {
    if (!official) return null;
    const input = Number(official.inputCnyPerMillion);
    const cacheRead = Number(official.cacheReadCnyPerMillion);
    const output = Number(official.outputCnyPerMillion);
    if (!(input > 0)) return null;
    const cache = Number(tokens.cacheTokens || 0);
    const prompt = Number(tokens.promptTokens || 0);
    const out = Number(tokens.outputTokens || 0);
    const uncached = Math.max(prompt - cache, 0);
    const cny = (uncached * input + cache * (cacheRead > 0 ? cacheRead : input) + out * (output > 0 ? output : 0)) / 1e6;
    return { cny, input, cacheRead, output, uncached, cache, out };
  }

  snapshot() {
    return {
      fetchedAt: this.fetchedAt,
      total: this.total,
      entries: this.entries.length,
      units: this.units,
      error: this.lastError,
    };
  }
}

export function median(values) {
  const nums = values.filter((value) => Number.isFinite(value)).sort((a, b) => a - b);
  if (!nums.length) return null;
  const mid = Math.floor(nums.length / 2);
  return nums.length % 2 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2;
}

/**
 * 按**标准用量配比**把三档单价压成「每百万输入 token 的综合花费」。
 *
 * 配比来自 DS 官网真实明细（命中 99.17%、输出/输入 0.321%），与
 * `lib/official.js` 用的是同一组常数——这样胶囊、卡片、官网真实价三处
 * 才可能在同一个刻度上直接比较。
 *
 * @param {{input:number, cacheRead:number, output:number}} micros 三档单价（每百万 token 的百万分之一美元）
 * @param {number} fx 人民币汇率
 * @returns {number|null} 元 / 百万输入 token
 */
export function blendPerMillion(micros, fx) {
  const input = Number(micros?.input);
  if (!(input > 0)) return null;
  const cacheRead = Number(micros.cacheRead) > 0 ? Number(micros.cacheRead) : input;
  const output = Number(micros.output) > 0 ? Number(micros.output) : 0;
  const blend = (1 - STANDARD_CACHE_HIT) * input
    + STANDARD_CACHE_HIT * cacheRead
    + STANDARD_OUTPUT_RATIO * output;
  const rate = Number(fx) > 0 ? Number(fx) : 7;
  const value = (blend / 1_000_000) * rate;
  return Number.isFinite(value) ? value : null;
}

export function createLedger(options) {
  return new Ledger(options);
}
