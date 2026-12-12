// dsh-a6-failover 的浏览器半侧：在「设置」里加一栏，能看状态、改参数、盯价格表。
// 格式必须是客户端模块系统的 lazy-CJS factory（和 dsh-computer-use-win / dsh-purge 一样）：
// 向页面的模块加载器登记包名与 factory(require)。没有打包器，全部手写。
window.__ModuleLoader__.load({
  id: 'dsh-a6-failover',
  factory: (require) => {
    const React = require('react');
    const h = React.createElement;

    const NS = 'a6-failover.settings';
    const REFRESH_MS = 10000;

    /** 页面可能挂在子路径下：把 /a6-failover/... 解析成绝对 URL。 */
    function apiUrl(pathname) {
      try {
        const base = new URL(document.baseURI || window.location.href);
        base.search = '';
        base.hash = '';
        return new URL(pathname.replace(/^\//, ''), base).toString();
      } catch {
        return pathname;
      }
    }

    async function getJson(pathname, init) {
      const response = await fetch(apiUrl(pathname), {
        ...init,
        headers: { accept: 'application/json', 'x-a6-failover': 'settings', ...(init?.body ? { 'content-type': 'application/json' } : {}) },
      });
      const text = await response.text();
      let payload;
      try { payload = text ? JSON.parse(text) : {}; } catch { payload = { ok: false, error: `返回的不是 JSON：${text.slice(0, 120)}` }; }
      if (!response.ok && payload.ok !== false) payload = { ok: false, error: `HTTP ${response.status}` };
      return payload;
    }

    const pct = (value, digits = 1) => (
      typeof value === 'number' && Number.isFinite(value) ? `${(value * 100).toFixed(digits)}%` : '—'
    );
    const money = (value) => (typeof value === 'number' && Number.isFinite(value) ? `¥${value.toFixed(3)}` : '—');
    const clock = (ms) => {
      if (!ms) return '—';
      const d = new Date(ms);
      return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
    };

    // ---- 样式 ----
    const S = {
      wrap: { display: 'flex', flexDirection: 'column', gap: 14, fontSize: 13, lineHeight: 1.6 },
      row: { display: 'flex', gap: 14, flexWrap: 'wrap' },
      card: { flex: '1 1 260px', minWidth: 240, border: '1px solid rgba(128,128,128,.28)', borderRadius: 10, padding: '12px 14px' },
      cardTitle: { fontSize: 12, opacity: 0.65, marginBottom: 8, letterSpacing: '.04em' },
      kv: { display: 'grid', gridTemplateColumns: 'auto 1fr', gap: '4px 12px', alignItems: 'baseline' },
      key: { opacity: 0.6, whiteSpace: 'nowrap' },
      val: { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', wordBreak: 'break-all' },
      dot: (ok) => ({ display: 'inline-block', width: 8, height: 8, borderRadius: 4, marginRight: 6, background: ok ? '#2fbf71' : '#c0562b' }),
      table: { width: '100%', borderCollapse: 'collapse', fontSize: 12 },
      th: { textAlign: 'left', padding: '4px 6px', opacity: 0.6, fontWeight: 500, borderBottom: '1px solid rgba(128,128,128,.25)' },
      td: { padding: '4px 6px', borderBottom: '1px solid rgba(128,128,128,.12)', fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace' },
      btn: { border: '1px solid rgba(128,128,128,.4)', background: 'transparent', color: 'inherit', borderRadius: 6, padding: '3px 10px', cursor: 'pointer', fontSize: 12 },
      btnPrimary: { border: '1px solid rgba(120,170,255,.7)', background: 'rgba(120,170,255,.16)', color: 'inherit', borderRadius: 6, padding: '4px 14px', cursor: 'pointer', fontSize: 12 },
      hint: { opacity: 0.6, fontSize: 12 },
      err: { color: '#d4574a', fontSize: 12 },
      ok: { color: '#2fbf71', fontSize: 12 },
      fieldGrid: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(240px, 1fr))', gap: '10px 16px' },
      field: { display: 'flex', flexDirection: 'column', gap: 3 },
      label: { fontSize: 12, opacity: 0.75 },
      input: {
        background: 'rgba(128,128,128,.10)', border: '1px solid rgba(128,128,128,.35)', borderRadius: 6,
        padding: '5px 8px', color: 'inherit', fontSize: 12, fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
      },
      summary: { cursor: 'pointer', fontWeight: 600, marginBottom: 10 },
    };

    function KV({ rows }) {
      return h('div', { style: S.kv }, rows.flatMap(([key, value], index) => [
        h('div', { key: `k${index}`, style: S.key }, key),
        h('div', { key: `v${index}`, style: S.val }, value),
      ]));
    }

    function Card({ title, children }) {
      return h('div', { style: S.card }, h('div', { style: S.cardTitle }, title), children);
    }

    function eventLine(event) {
      if (event.type === 'boot') return `启用（${event.providerPattern}）`;
      if (event.type === 'delivery-review') return `交付待核对 · 第 ${event.turn ?? '—'} 回合的最终回复只提到后续步骤，本轮未观察到文档交付。核对编号 ${event.requestRef || '—'}`;
      if (event.type === 'model-failure') return `异常 ${event.kind || ''} ${event.code || ''} @${event.provider}/${event.model}`;
      if (event.type === 'switched') return `换商家 → ${event.channelName || event.channelId || event.mode}`;
      if (event.type === 'pin') return `固定 ${event.channelName || event.channelId}（${pct(event.effRatio)} 官网价）`;
      if (event.type === 'unpin') return `撤销固定 ${event.channelId}`;
      if (event.type === 'switch-deduped' || event.type === 'switch-shared') return `并发合并（沿用 ${event.channelId}）`;
      if (event.type === 'step-retry') return `回合重跑（${event.mode}）`;
      if (event.type === 'config-saved') return `设置已保存（${(event.keys || []).length} 项）`;
      if (event.type === 'config-cleared') return '本地设置已清除';
      if (event.type === 'context-switched') {
        const to = event.to || {};
        return `上下文塞不下 → 换到大窗口路由 ${to.provider}/${to.model}（估算 ${event.estimated}）`;
      }
      if (event.type === 'context-switch-unavailable') return `上下文塞不下，但没有更大窗口可用：${event.reason || ''}`;
      if (event.type === 'context-switch-rate-limited') return '上下文换模型已达每小时上限';
      return event.type;
    }

    // ---- 字段定义（分组；label / 单位 / 步长） ----
    const GROUPS = [
  {
    "title": "1 · 门槛",
    "open": true,
    "description": "先淘汰不符合条件的商家，只有全部通过才进入打分。门槛比较的是这家自己的真实成本（报价 × 它自己的命中率）；还没实测过的商家按标价判定，不会被一次性打死。",
    "fields": [
      {
        "key": "maxEffectiveRatio",
        "label": "实际成本 / 官网成本上限",
        "type": "number",
        "hint": "0.7 表示最多为官网成本的 70%。有本机实测命中率时按真实成本判，否则按标价倍率判。",
        "step": 0.05,
        "min": 0
      },
      {
        "key": "requireBelowOfficial",
        "label": "绝不选成本 ≥ 官网的商家",
        "type": "bool",
        "hint": "默认开。无论上面的上限调多松，成本达到官网价的商家一律不选——插件只承诺「比官网便宜」。"
      },
      {
        "key": "actualCostMinSamples",
        "label": "账单口径最少样本（次）",
        "type": "number",
        "hint": "默认 3。真实请求攒够这么多次后，改用「真打出去的 token 分布 × 两侧报价」直接比价，不再靠假设命中率估算；样本不够才退回估算，不会一两次请求就把新商家判死。",
        "step": 1,
        "min": 1
      },
      {
        "key": "proxyUrl",
        "label": "HTTP 代理地址",
        "type": "text",
        "hint": "例如 http://127.0.0.1:7897。A6API 的域名解析到私有地址段（172.80.127.x），不走代理时插件连不上控制面。留空则读环境变量 HTTPS_PROXY / HTTP_PROXY / ALL_PROXY。"
      },
      {
        "key": "connectionMode",
        "label": "连接方式",
        "type": "select",
        "options": [
          { "value": "direct-first", "label": "直连优先（不行切代理，推荐）" },
          { "value": "proxy-first", "label": "代理优先（不行切直连）" },
          { "value": "direct-only", "label": "只直连" },
          { "value": "proxy-only", "label": "只走代理" }
        ],
        "hint": "默认直连优先：直连在下面的探活超时内连不上，才自动切代理。"
      },
      {
        "key": "directProbeMs",
        "label": "直连探活超时（毫秒）",
        "type": "number",
        "step": 500,
        "min": 200,
        "hint": "默认 1500ms。直连超过这个时间没连上就判定不通，立即切代理。"
      },
      {
        "key": "channelsRefreshMs",
        "label": "后台刷新商家表间隔（分钟）",
        "type": "number",
        "scale": 60000,
        "step": 10,
        "hint": "默认 60 分钟。只刷新 DSH 实际用过的模型（用 channels/search 接口，单模型约 571KB），不下载站点上其他模型；切换只读缓存。"
      },
      {
        "key": "officialPriceOverride",
        "label": "官网基准价（元/百万 token）",
        "type": "price3",
        "hint": "留空则用站点返回的 official_price。站点这个价实测比 DeepSeek 真实账单低一个数量级，会把合格商家判成贵的；填成你账单上的口径（默认 98% 命中、0.5% 输出占比时约 5.96 元/亿）。"
      },
      {
        "key": "maxPriceRatio",
        "label": "额外限制输入单价（可选）",
        "type": "number",
        "hint": "1 表示关闭。0.5 表示输入单价最多为官网一半；不考虑缓存优惠。通常保持 1，仅使用实际成本门槛。",
        "step": 0.05,
        "min": 0
      },
      {
        "key": "hardP50Ms",
        "label": "p50 延迟上限（毫秒）",
        "type": "number",
        "hint": "只用于入选：p50 超过上限的商家直接淘汰，且在候选过半时优先保留 p50 更低的那一半。p50 本身不参与打分。",
        "step": 500,
        "min": 0
      },
      {
        "key": "maxFailRate",
        "label": "失败率上限（%）",
        "type": "number",
        "hint": "使用站点成功率换算的失败率。",
        "step": 1,
        "min": 0
      },
      {
        "key": "minContextWindowTokens",
        "label": "上下文窗口下限（token，0 = 不过滤）",
        "type": "number",
        "hint": "低于这个窗口的商家会被淘汰，例如填 300000 只留 300K 以上。注意：站点数据里没有商家窗口字段，只有商家自己在描述里写明的（如「1M上下文」「25万上下文」）和我们撞过上下文超限学到的才作数；没有证据的商家一律保留，不会被误杀。",
        "step": 10000,
        "min": 0
      },
      {
        "key": "cacheHitRate",
        "label": "成本估算 · 缓存命中率",
        "type": "number",
        "hint": "0～1；是估算用量，不是插件实时测得的命中率。",
        "step": 0.01,
        "min": 0
      },
      {
        "key": "outputToInputRatio",
        "label": "成本估算 · 输出 / 输入 token",
        "type": "number",
        "hint": "例如 0.03 表示输出约占输入的 3%。",
        "step": 0.001,
        "min": 0
      },
      {
        "key": "cacheWriteShare",
        "label": "成本估算 · 缓存写入 / 输入 token",
        "type": "number",
        "hint": "仅站点提供缓存写入价时影响成本；通常设为 0。",
        "step": 0.01,
        "min": 0
      },
      {
        "key": "assumeMissingCacheAsInput",
        "label": "缺少缓存读取价时按输入价估算",
        "type": "bool",
        "hint": "关闭时缺失或零缓存价按 0 计算。"
      }
    ],
    "note": "固定门槛：模型匹配、渠道未禁用、价格有效、排除本次调用失败商家及已知坏商家。"
  },
  {
    "title": "2 · 打分",
    "open": true,
    "description": "分数越低越优先。成本、可靠性、延迟的默认权重为 60 / 30 / 10。权重按总和折算，无需凑成 100；全部为 0 时所有商家同分。p50 只在门槛阶段使用，不参与打分。",
    "fields": [
      {
        "key": "priceWeight",
        "label": "成本权重",
        "type": "slider",
        "sliderMax": 200,
        "hint": "按实际成本倍率（商家报价 × 它自己的命中率 × 实测输出比）的对数刻度计分。可拖动滑条或右侧输入精确值。",
        "step": 5,
        "min": 0
      },
      {
        "key": "reliabilityWeight",
        "label": "可靠性权重",
        "type": "slider",
        "sliderMax": 200,
        "hint": "失败率越高，总分越高，排名越靠后。优先使用平滑后的实测失败率，缺少实测时使用站点失败率。",
        "step": 5,
        "min": 0
      },
      {
        "key": "latencyWeight",
        "label": "延迟权重",
        "type": "slider",
        "sliderMax": 200,
        "hint": "用站点「延迟」列（最近一次真实响应耗时），越低越好；没测过才退回 p50 并标明来源。p50 本身不参与打分。",
        "step": 5,
        "min": 0
      },
      {
        "key": "latencyRefMs",
        "label": "延迟参考值（毫秒）",
        "type": "number",
        "hint": "达到参考值记 1 倍延迟惩罚；达到 3 倍后封顶。",
        "step": 500,
        "min": 0
      },
      {
        "key": "unmeasuredCostPenalty",
        "label": "未实测商家的成本惩罚",
        "type": "number",
        "hint": "默认 0.1（成本项加 10%）。同一个标价，已经有真实账单证明便宜的那家排在「看起来便宜」的前面；只影响排序，不影响门槛。填 0 关闭。",
        "step": 0.05,
        "min": 0
      }
    ],
    "note": "缓存命中率已计入成本估算。保存权重后，点「重新拉取」查看更新后的排名。"
  },
  {
    "title": "3 · 切换与等待",
    "open": false,
    "description": "等待时间按每次尝试独立计算：原路一次、每次换到的商家各一次，不再共享总预算。换商次数由「单次请求最多换商」控制。控制面整体不可用时会自动降级到平台默认路由，不让整轮对话失败。",
    "fields": [
      {
        "key": "controlUnavailableMs",
        "label": "控制面连续无响应多久后降级（秒）",
        "hint": "默认 120 秒。站点整体挂掉时，超过这个时长就停止打扰控制面，把这轮请求直接交给平台默认路由。0 = 关闭（旧行为，会一直重试并反复报错）。",
        "type": "number",
        "scale": 1000,
        "step": 10,
        "min": 0
      },
      {
        "key": "controlProbeMs",
        "label": "降级后探活间隔（秒）",
        "hint": "默认 30 秒。降级期间只读探活，一旦通了立刻恢复智能选商。",
        "type": "number",
        "scale": 1000,
        "step": 5,
        "min": 5
      },
      {
        "key": "firstResponseTimeoutMs",
        "label": "原路无响应多久开始换商（秒）",
        "hint": "默认 30 秒；只统计有效首块，心跳不算。到点才开始换商，所以首块预算要大于它才有意义。",
        "type": "number",
        "scale": 1000,
        "step": 1
      },
      {
        "key": "firstResponseBudgetMs",
        "label": "换到新商家后等首块的上限（秒）",
        "hint": "每次换到的商家各自计时，互不共享：给 60 就是每家新商家最多等 60 秒。默认 180 秒，上限 180 秒。",
        "type": "number",
        "scale": 1000,
        "step": 1
      },
      {
        "key": "streamStallTimeoutMs",
        "label": "输出开始后的停顿上限（秒）",
        "hint": "默认 30 秒。已有内容后连续无进展达到此值则结束，不重播已输出内容。",
        "type": "number",
        "scale": 1000,
        "step": 1
      },
      {
        "key": "sameRouteRetries",
        "label": "换商前原路重试次数",
        "hint": "0 不重试，1 重试一次。只用于可恢复的快速失败，不能延长等待预算。",
        "type": "number",
        "step": 1
      },
      {
        "key": "switchOnThrown",
        "label": "传输异常或请求抛错时切换",
        "type": "bool",
        "hint": ""
      },
      {
        "key": "switchOnFinishError",
        "label": "流以错误或异常中止结束时切换",
        "type": "bool",
        "hint": ""
      },
      {
        "key": "switchOnEmpty",
        "label": "无正文且无工具调用时切换",
        "type": "bool",
        "hint": ""
      },
      {
        "key": "switchOnTruncated",
        "label": "流结束但缺少 finish 时切换",
        "type": "bool",
        "hint": ""
      },
      {
        "key": "maxSwitchesPerCall",
        "label": "单次流调用最多切换次数",
        "type": "number",
        "hint": "范围 0～6；已输出有效内容后不再自动重播。",
        "step": 1,
        "min": 0
      },
      {
        "key": "maxSwitchesPerHour",
        "label": "每小时商家切换预算",
        "type": "number",
        "hint": "滑动一小时；耗尽后仍可尝试备用路由。",
        "step": 1,
        "min": 0
      },
      {
        "key": "takeOverExistingPin",
        "label": "接管站点已有的固定商家",
        "type": "bool",
        "hint": "关闭时：站点上若已有非本插件设置的固定商家，插件保留它并停止本次选商（报 A6_ROUTE_NOT_READY）。开启后：选出更合适的商家就解除原固定并改绑，失败会还原；原来那家最合适时直接沿用，不改站点设置。注意：被解除的那条外部固定不会自动恢复。"
      },
      {
        "key": "fallbackRoutes",
        "label": "备用路由（按顺序）",
        "type": "routes",
        "hint": "每行一个 provider/model；模型名称中可以包含 /。留空表示不使用备用路由。"
      },
      {
        "key": "autoSwitchOnContextFailure",
        "label": "上下文不足时自动换更大窗口路由",
        "type": "bool",
        "hint": "遇到明确的上下文错误时，只从已配置的备用路由中选择。"
      },
      {
        "key": "contextHeadroomRatio",
        "label": "上下文余量倍数",
        "type": "number",
        "hint": "1.05 = 在估算 token 之外多留 5%。",
        "step": 0.05,
        "min": 0
      },
      {
        "key": "maxContextSwitchesPerHour",
        "label": "上下文换路由每小时上限",
        "type": "number",
        "hint": "",
        "step": 1,
        "min": 0
      }
    ],
    "note": "用户取消不会触发切换；鉴权、配额等永久性错误会被拦截。上下文换路由使用独立预算。"
  },
  {
    "title": "4 · 其它",
    "open": false,
    "description": "插件启用、站点接入、显示与维护设置。",
    "fields": [
      {
        "key": "enabled",
        "label": "启用自动切换",
        "type": "bool",
        "hint": ""
      },
      {
        "key": "providerPattern",
        "label": "接管的 provider（正则）",
        "type": "text",
        "hint": "默认 ^a6api。"
      },
      {
        "key": "providers",
        "label": "额外接管的 provider",
        "type": "list",
        "hint": "以逗号分隔。"
      },
      {
        "key": "defaultControlBase",
        "label": "默认控制面地址",
        "type": "text",
        "hint": "无法从 provider 地址推导时使用，例如 https://a6api.vip。"
      },
      {
        "key": "accessToken",
        "label": "系统访问令牌",
        "type": "secret",
        "hint": "留空不修改；未填写时尝试读取模型管家凭据。"
      },
      {
        "key": "userId",
        "label": "站点用户 ID",
        "type": "text",
        "hint": ""
      },
      {
        "key": "channelCacheTtlMs",
        "label": "商家候选缓存有效期（毫秒）",
        "type": "number",
        "hint": "过期后在下次选商时拉取；不会定时自动拉取。",
        "step": 60000,
        "min": 0
      },
      {
        "key": "controlTimeoutMs",
        "label": "控制面请求超时（毫秒）",
        "type": "number",
        "hint": "拉取商家表的超时至少为 30000 毫秒。",
        "step": 1000,
        "min": 0
      },
      {
        "key": "verbose",
        "label": "在 DSH 日志输出摘要",
        "type": "bool",
        "hint": ""
      },
      {
        "key": "logEvents",
        "label": "写入事件日志文件",
        "type": "bool",
        "hint": ""
      }
    ]
  }
];

    const LIMITS = {
      firstResponseTimeoutMs: [1000, 180000], firstResponseBudgetMs: [1000, 180000], streamStallTimeoutMs: [1000, 600000], sameRouteRetries: [0, 1],
      maxSwitchesPerCall: [0, 6], maxSwitchesPerHour: [0, 500],
      degradeAfterFailures: [1, 50], degradeCooldownMs: [0, 86400000], switchDedupeMs: [0, 60000],
      contextHeadroomRatio: [1, 4], maxContextSwitchesPerHour: [0, 100],
      maxEffectiveRatio: [0, 100], cacheHitRate: [0, 1], outputToInputRatio: [0, 100],
      cacheWriteShare: [0, 1], hardP50Ms: [1, Number.MAX_SAFE_INTEGER],
      latencyRefMs: [1, Number.MAX_SAFE_INTEGER], maxFailRate: [0, 100],
      controlTimeoutMs: [1000, 180000],
      controlUnavailableMs: [0, 3600000], controlProbeMs: [5000, 600000],
      minContextWindowTokens: [0, 10000000],
      priceWeight: [0, 1000], reliabilityWeight: [0, 1000], latencyWeight: [0, 1000],
      actualCostMinSamples: [1, 500], unmeasuredCostPenalty: [0, 10], officialCeilingRatio: [0.01, 100],
    };
    const isNumericField = (field) => field.type === 'number' || field.type === 'slider';
    for (const group of GROUPS) for (const field of group.fields) {
      if (!isNumericField(field)) continue;
      [field.min, field.max] = LIMITS[field.key] || [0, Number.MAX_SAFE_INTEGER];
    }
    const ALL_FIELDS = GROUPS.flatMap((group) => group.fields.map((field) => ({ ...field, group: group.title })));

    function Field({ field, value, onChange, secretSet }) {
      const id = `a6f-${field.key}`;
      const common = { id, style: S.input };
      let control;
      if (field.type === 'bool') {
        control = h('input', {
          id,
          type: 'checkbox',
          checked: value === true,
          onChange: (event) => onChange(event.target.checked),
        });
      } else if (field.type === 'select') {
        control = h('select', { ...common, value: value || field.options?.[0]?.value || '',
          onChange: (event) => onChange(event.target.value) },
          ...(field.options || []).map((opt) => h('option', { key: opt.value, value: opt.value }, opt.label)));
      } else if (field.type === 'routes') {
        control = h('textarea', { ...common, rows: 3, value: Array.isArray(value) ? value.map((r) => `${r.provider}/${r.model}`).join('\n') : (value ?? ''), onChange: (event) => onChange(event.target.value) });
      } else if (field.type === 'price3') {
        // 三个数字塞在一行：输入 / 输出 / 缓存读，单位元每百万 token。
        const cur = value && typeof value === 'object' ? value : {};
        const sub = (key, label, scale) => h('label', { style: S.field, htmlFor: `${id}-${key}` },
          h('span', { style: S.label }, label),
          h('input', {
            id: `${id}-${key}`,
            style: S.input,
            type: 'number',
            step: key === 'cacheRead' ? 0.001 : 0.1,
            min: 0,
            value: cur[key] == null ? '' : cur[key],
            onChange: (event) => {
              const next = { ...cur };
              if (event.target.value === '') delete next[key];
              else next[key] = Number(event.target.value) / scale;
              onChange(Object.keys(next).length ? next : null);
            },
          }));
        control = h('div', { style: { display: 'grid', gap: 4 } },
          sub('input', '输入', field.scale || 1),
          sub('output', '输出', field.scale || 1),
          sub('cacheRead', '缓存读', field.scale || 1));
      } else if (field.type === 'secret') {
        control = h('input', {
          ...common,
          type: 'password',
          autoComplete: 'off',
          placeholder: secretSet ? '已设置（留空不改）' : '未设置',
          value: value ?? '',
          onChange: (event) => onChange(event.target.value),
        });
      } else if (field.type === 'number') {
        control = h('input', {
          ...common,
          type: 'number',
          step: field.step || 1,
          min: field.min / (field.scale || 1),
          max: field.max / (field.scale || 1),
          value: value === '' || value == null ? '' : Number(value) / (field.scale || 1),
          onChange: (event) => onChange(event.target.value === '' ? '' : Number(event.target.value) * (field.scale || 1)),
        });
      } else if (field.type === 'slider') {
        const scale = field.scale || 1;
        const sliderMax = (field.sliderMax ?? field.max) / scale;
        const step = field.step || 1;
        const num = value === '' || value == null ? 0 : Number(value) / scale;
        const safeNum = Number.isFinite(num) ? num : 0;
        const sliderStyle = { ...S.input, flex: 1, minWidth: 120, padding: '2px 6px', accentColor: '#6ea8fe' };
        const boxStyle = { ...S.input, width: 72, textAlign: 'center' };
        control = h('div', { style: { display: 'flex', alignItems: 'center', gap: 10 } },
          h('input', {
            id, type: 'range', style: sliderStyle,
            min: field.min / scale, max: sliderMax, step,
            value: Math.max(field.min / scale, Math.min(sliderMax, safeNum)),
            'aria-label': `${field.label}滑条`,
            onChange: (event) => onChange(Number(event.target.value) * scale),
          }),
          h('input', {
            type: 'number', style: boxStyle, step, min: field.min / scale, max: field.max / scale,
            value: value === '' || value == null ? '' : safeNum,
            'aria-label': `${field.label}数值`,
            onChange: (event) => onChange(event.target.value === '' ? '' : Number(event.target.value) * scale),
          }));
      } else {
        control = h('input', {
          ...common,
          type: 'text',
          value: value ?? '',
          onChange: (event) => onChange(event.target.value),
        });
      }
      return h('label', { style: S.field, htmlFor: id },
        h('span', { style: S.label }, field.label),
        control,
        field.hint ? h('span', { style: S.hint }, field.hint) : null);
    }

    // 卡片右上角的空间只有半个格子，用短名；详细含义见下面的按钮与说明。
    const modeNames = { platform: '平台默认', auto: '智能·自动', manual: '智能·手动', restoring: '恢复中', 'awaiting-request': '待请求', unknown: '待确认' };

    function Strategy({ strategy, version, enabled, reload }) {
      const [pending, setPending] = React.useState('');
      const [error, setError] = React.useState('');
      const routes = strategy?.routes || [];
      const change = async (mode) => {
        setPending(mode);
        setError('');
        try {
          const result = await getJson('/a6-failover/strategy', { method: 'POST', body: JSON.stringify({ mode }) });
          if (result.ok === false) throw new Error(result.error || '策略操作失败');
        } catch (err) { setError(err.message || '策略操作失败'); }
        finally { await reload(); setPending(''); }
      };
      const pickBest = async (provider, model, mode = 'reset') => {
        const busyKey = `${provider}|${model}|${mode}`;
        setPending(busyKey);
        setError('');
        try {
          const result = await getJson('/a6-failover/select-best', {
            method: 'POST', body: JSON.stringify({ provider, model, mode }),
          });
          if (result.ok === false) throw new Error(result.error || '选商失败');
        } catch (err) { setError(err.message || '手动选商失败'); }
        finally { await reload(); setPending(''); }
      };
      const legacy = !strategy && version === '0.5.1';
      const restoring = strategy?.phase === 'restoring';
      const smart = strategy?.manual || strategy?.mode === 'smart';
      const target = smart || restoring ? 'platform' : 'smart';
      const label = !enabled ? '插件已停用' : legacy ? '旧版策略 · 优先固定商家'
        : !strategy ? '当前宿主未提供策略状态' : restoring ? '正在恢复平台默认策略'
        : strategy.manual ? '智能路由策略（手动开启）' : smart ? '智能路由策略（故障接管）' : '平台默认策略';
      return h(Card, { title: '当前路由策略' },
        h('div', { style: S.row }, h('strong', { 'aria-live': 'polite' }, label),
          h('button', { style: S.btnPrimary, disabled: !strategy || !!pending || (!enabled && target === 'smart'),
            onClick: () => change(target) }, pending ? '正在切换…' : target === 'platform' || legacy ? '切换到平台默认策略' : '切换到智能路由策略')),
        !strategy && h('div', { style: S.hint }, legacy ? '当前运行 v0.5.1。完全退出并重启 DSH 后，即可在这里一键切换。' : '请刷新状态或检查插件版本。'),
        // 策略不落盘是设计：重启就回平台默认、插件顺手清账。写清楚省得每次重启都要猜。
        strategy && !smart && !restoring && h('div', { style: { ...S.hint, marginTop: 6 } },
          '平台默认：插件不选商。重启 DSH 后一定回到这个状态，并把上一轮留下的固定商家清干净。'),
        strategy && (smart || restoring) && h('div', { style: { ...S.hint, marginTop: 6 } },
          '智能路由只在本次运行有效；重启 DSH 后回到平台默认策略。'),
        error && h('div', { role: 'alert', style: S.err }, error),
        !routes.length && h('div', { style: { ...S.hint, marginTop: 10 } },
          '还没有路由记录：发一次走 A6 的请求，或在本页点「重新拉取」后再回来。'),
        h('div', {
          style: {
            display: 'grid',
            // 设置面板内容区实测约 540px：两列要 2×240+10=490 才放得下，
            // 290px 会退回一列（正是上一版看着「和旧版一样」的原因）。
            gridTemplateColumns: 'repeat(auto-fill, minmax(240px, 1fr))',
            gap: 8,
            marginTop: 10,
            alignItems: 'start',
          },
        },
        routes.map(r => {
          const source = { measured: '本机实测', 'site-rate': '站点统计' }[r.cacheSource];
          const busyReset = pending === `${r.provider}|${r.model}|reset`;
          const busyNext = pending === `${r.provider}|${r.model}|next`;
          const chosen = r.channelId ? `#${r.channelId}` : '未确认';
          const seq = r.selectionIndex ? ` · 第 ${r.selectionIndex}${r.selectionTotal ? `/${r.selectionTotal}` : ''} 家` : '';
          const officialCost = Number.isFinite(r.officialCnyPerMillion) ? r.officialCnyPerMillion : null;
          /**
           * 商家成本必须和官网用**同一口径**（都按标准配比混合、同一个汇率），
           * 否则比率就是两个不同单位在相除。
           *
           * 之前用 `cnyPerMillion`（pricing.js 的老混合价，汇率写死 7.2），
           * 而官网价用校准公式（汇率 6.6706）。实测某渠道两者差 13.1 倍，
           * 于是卡片显示「15%」而真实是「1.1%」——这就是用户看到的不一致。
           * 现在优先用 `merchantRealCnyPerMillion`，老缓存没有才退回旧字段。
           */
          const mineCost = Number.isFinite(r.merchantRealCnyPerMillion)
            ? r.merchantRealCnyPerMillion
            : (Number.isFinite(r.cnyPerMillion) ? r.cnyPerMillion : null);
          const costRatio = mineCost != null && officialCost ? mineCost / officialCost : null;
          const speed = Number.isFinite(r.tokensPerSecond) && r.tokensPerSecond > 0
            ? `${r.tokensPerSecond.toFixed(1)} token/s${r.speedSamples ? `（${r.speedSamples} 次）` : ''}`
            : '暂无实测';
          const latency = Number.isFinite(r.siteLatencyMs)
            ? `${r.siteLatencyMs} ms（${({ 'site-test': '站点', 'p50-fallback': 'p50 兜底', 'measured-first-block': '本机', none: '无' })[r.siteLatencyOrigin] || '待确认'}）`
            : '无数据';
          const supplier = r.supplierName || (r.supplierId ? `Supplier ${r.supplierId}` : '');
          return h('div', {
            key: `${r.provider}/${r.model}`,
            style: { border: '1px solid rgba(128,128,128,.24)', borderRadius: 10, padding: '9px 10px', minWidth: 0 },
          },
            h('div', { style: { display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 8 } },
              h('strong', {
                title: `${r.provider}/${r.model}`,
                style: { fontFamily: 'ui-monospace, monospace', fontSize: 12.5, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
              }, r.model),
              h('span', { style: { ...S.hint, whiteSpace: 'nowrap' } }, modeNames[r.mode] || '—')),
            h('div', { style: { ...S.hint, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
              title: [r.provider, chosen, r.supplierName, r.channelName].filter(Boolean).join(' / ') },
              `${r.provider} · ${chosen}${seq}${supplier ? ` · ${supplier}` : ''}`),
            h('div', { style: { ...S.kv, fontSize: 12, marginTop: 6 } },
              h('span', { style: S.key }, '成本/百万'), h('span', { style: S.val },
                mineCost == null ? '—' : money(mineCost)),
              h('span', {
                style: S.key,
                title: '同一批 token 在 DeepSeek 官网要花多少。\n'
                  + '按官网真实账单（近 30 天 ¥15.99 / 324,561,581 tokens）校准，'
                  + '不是你站点的挂牌价直算。',
              }, '官网真实价'), h('span', {
                style: S.val,
                title: [
                  r.officialPriceSource === 'calibrated'
                    ? `官网真实价 ¥${(officialCost ?? 0).toFixed(6)}/百万输入`
                    : '没有校准数据，退回挂牌价直算',
                  Number.isFinite(r.officialListedCnyPerMillion)
                    ? `挂牌价直算 ¥${r.officialListedCnyPerMillion.toFixed(4)}`
                    : '',
                  Number.isFinite(r.officialDiscount)
                    ? `校准系数 ${(r.officialDiscount * 100).toFixed(1)}%`
                    : '',
                  // 汇率是乘数：不写出来，用户没法核对为什么两个价差那么多
                  Number.isFinite(r.effectiveFx) ? `汇率 ${r.effectiveFx}` : '',
                  Number.isFinite(r.merchantRealCnyPerMillion)
                    ? `商家同口径 ¥${r.merchantRealCnyPerMillion.toFixed(6)}`
                    : '',
                ].filter(Boolean).join('\n'),
              },
                officialCost == null ? '—'
                  : `${money(officialCost)}${costRatio != null ? `（${pct(costRatio, 0)}）` : ''}${r.preview ? ' · 参考' : ''}`),
              h('span', { style: S.key }, '缓存命中'), h('span', { style: S.val },
                source && Number.isFinite(r.cacheRate) ? `${pct(r.cacheRate)}（${source}）` : '无观测'),
              h('span', { style: S.key }, '首字延迟'), h('span', { style: S.val }, latency),
              h('span', { style: S.key }, '生成速度'), h('span', { style: S.val }, speed)),
            h('div', { style: { ...S.row, marginTop: 8, justifyContent: 'flex-start', gap: 8 } },
              h('button', { style: S.btnPrimary, disabled: (busyReset || busyNext) || !enabled,
                onClick: () => pickBest(r.provider, r.model, 'reset') },
                busyReset ? '选择中…' : '选最佳'),
              h('button', { style: S.btnPrimary, disabled: (busyReset || busyNext) || !enabled,
                onClick: () => pickBest(r.provider, r.model, 'next') },
                busyNext ? '切换中…' : '换一家')));
        })));
    }

    /**
     * 失败诊断卡：把「发生了什么 / 为什么 / 怎么办」摊开。
     *
     * 只显示一条（最近一次）。历史上这里只有「最近事件」表格，
     * 而事件里的 code 是折叠过的，用户看不懂；诊断卡片补的就是
     * 「这句话对应的操作是什么」。severity=fatal 用红色，degraded 用中性提示。
     */
    function Diagnosis({ d }) {
      const fatal = d.severity === 'fatal';
      const accent = fatal ? '#d4574a' : 'rgba(128,128,128,.6)';
      const when = d.at ? new Date(d.at).toLocaleString() : '';
      return h('div', {
        style: {
          border: `1px solid ${fatal ? 'rgba(212,87,74,.55)' : 'rgba(128,128,128,.28)'}`,
          borderRadius: 10, padding: '12px 14px', marginTop: 8,
        },
      },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
          h('span', { style: { fontWeight: 600, color: accent } }, fatal ? '需要处理' : '提示'),
          h('span', { style: { fontWeight: 600 } }, d.title || ''),
          d.code ? h('code', { style: S.hint }, d.code) : null,
          d.model ? h('span', { style: S.hint }, `${d.provider || ''} / ${d.model}`) : null,
          h('span', { style: { flex: 1 } }),
          h('span', { style: S.hint }, when)),
        d.cause ? h('div', { style: { marginTop: 6, fontSize: 13 } }, `原因：${d.cause}`) : null,
        d.hint ? h('div', { style: { marginTop: 6, fontSize: 13, color: accent } }, `解决：${d.hint}`) : null,
        h('div', { style: { ...S.hint, marginTop: 6 } },
          '同一事件的完整记录见下方「最近事件」，字段化日志在 ',
          h('code', null, '~/.dsh/a6-failover/events.jsonl')));
    }

    function Evidence({ events }) {
      const [feedback, setFeedback] = React.useState('');
      const entries = events.filter(e => e.type === 'format-anomaly').slice(-20).reverse();
      if (!entries.length) return null;
      return h(Card, { title: '格式异常 · 人工复核' },
        h('div', { style: S.hint }, '复制本地记录后可自行向平台举报。请结合实际响应确认原因。'),
        entries.map((e, index) => {
          const fields = ['at', 'requestId', 'code', 'rule', 'provider', 'model', 'channelId', 'attempt', 'elapsedMs', 'firstResponseMs', 'postContent'];
          const text = JSON.stringify(Object.fromEntries(fields.filter(k => ['string', 'number', 'boolean'].includes(typeof e[k])).map(k => [k, e[k]])), null, 2);
          return h('details', { key: `${e.at}|${index}` },
            h('summary', null, [e.at, e.requestId, e.code || '格式异常'].filter(Boolean).join(' · ')),
            h('pre', { style: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } }, text),
            h('button', { style: S.btn, onClick: async () => {
              try { await navigator.clipboard.writeText(text); setFeedback('已复制脱敏记录'); }
              catch { setFeedback('剪贴板不可用，可选中上方记录手动复制。'); }
            } }, '复制脱敏证据'));
        }), h('span', { role: 'status', style: S.hint }, feedback));
    }

    function Panel() {
      const [status, setStatus] = React.useState({ phase: 'loading', data: null, error: '' });
      const [form, setForm] = React.useState({ values: null, error: '', notice: '', saving: false, secretSet: false });
      const [busy, setBusy] = React.useState('');
      const alive = React.useRef(true);

      const loadStatus = React.useCallback(async () => {
        try {
          const data = await getJson('/a6-failover/status');
          if (!alive.current) return;
          setStatus((prev) => ({
            phase: data.ok === false ? 'error' : 'ready',
            data: data.ok === false ? prev.data : data,
            error: data.ok === false ? (data.error || '接口报错') : '',
          }));
        } catch (error) {
          if (!alive.current) return;
          setStatus((prev) => ({ ...prev, phase: 'error', error: String(error && error.message ? error.message : error) }));
        }
      }, []);

      const loadConfig = React.useCallback(async () => {
        try {
          const data = await getJson('/a6-failover/config');
          if (!alive.current) return;
          if (data.ok === false) throw new Error(data.error || '读配置失败');
          setForm((prev) => ({ ...prev, values: data.values || {}, secretSet: Boolean(data.values?.accessTokenSet), error: '' }));
        } catch (error) {
          if (!alive.current) return;
          setForm((prev) => ({ ...prev, error: String(error && error.message ? error.message : error) }));
        }
      }, []);

      React.useEffect(() => {
        alive.current = true;
        loadStatus();
        loadConfig();
        const timer = setInterval(loadStatus, REFRESH_MS);
        return () => { alive.current = false; clearInterval(timer); };
      }, [loadStatus, loadConfig]);

      const setValue = (key, value) => setForm((prev) => ({
        ...prev,
        notice: '',
        values: { ...(prev.values || {}), [key]: value },
        // 标记「有一次待保存的改动」：effect 只认这个计数器，不认识具体字段，
        // 所以连续改多个字段也只会触发一次提交（最后一次）。
        autoSave: Date.now(),
      }));

      /** 组装并校验要提交的 payload。抽出来给「自动保存」和「手动重试」共用。 */
      const buildPayload = () => {
        const payload = { ...(form.values || {}) };
        for (const field of ALL_FIELDS) {
          if (!isNumericField(field)) continue;
          const raw = payload[field.key];
          if (raw === '' || raw === undefined || raw === null) { delete payload[field.key]; continue; }
          const parsed = Number(raw);
          if (!Number.isFinite(parsed)) throw new Error(`${field.label} 不是数字`);
          if (parsed < field.min || parsed > field.max) throw new Error(`${field.label}应在 ${field.min}～${field.max} 之间`);
          payload[field.key] = parsed;
        }
        if (typeof payload.fallbackRoutes === 'string') {
          payload.fallbackRoutes = payload.fallbackRoutes.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).map((line) => {
            const slash = line.indexOf('/');
            if (slash <= 0 || slash === line.length - 1) throw new Error('备用路由格式应为 provider/model');
            const provider = line.slice(0, slash).trim();
            const model = line.slice(slash + 1).trim();
            if (!provider || !model) throw new Error('备用路由的 provider 和 model 都不能为空');
            return { provider, model };
          });
        }
        if (payload.providers && typeof payload.providers === 'string') {
          payload.providers = payload.providers.split(/[,，\s]+/).filter(Boolean);
        }
        return payload;
      };

      const save = async () => {
        setForm((prev) => ({ ...prev, saving: true, error: '', notice: '' }));
        try {
          const result = await getJson('/a6-failover/config', { method: 'POST', body: JSON.stringify(buildPayload()) });
          if (result.ok === false) throw new Error(result.error || '保存失败');
          setForm((prev) => ({ ...prev, values: result.values || prev.values, secretSet: Boolean(result.values?.accessTokenSet), notice: '已保存并立即生效', error: '' }));
          if (result.status) setStatus({ phase: 'ready', data: result.status, error: '' });
        } catch (error) {
          setForm((prev) => ({ ...prev, error: String(error && error.message ? error.message : error) }));
        } finally {
          setForm((prev) => ({ ...prev, saving: false }));
        }
      };

      /**
       * 改完就存：字段 onChange 之后 800ms 无新编辑即自动提交。
       *
       * 为什么不是失焦即存：数字框每敲一个字符都算一次「改动」，失焦会漏掉
       * 「改完直接切走」；而每次按键都存会把半截数字（比如把 0.7 删成空再打 0.5）
       * 写进配置。800ms 防抖刚好卡在「停手」和「还来得及改」之间。
       *
       * 校验失败时**不写盘**，只在界面上标红——自动保存不能把非法值落下去。
       */
      const autoSaveTimer = React.useRef(null);
      const pendingSave = React.useRef(0);
      React.useEffect(() => {
        if (!form.autoSave) return undefined;
        const next = Number(form.autoSave);
        pendingSave.current = next;
        if (autoSaveTimer.current) clearTimeout(autoSaveTimer.current);
        autoSaveTimer.current = setTimeout(async () => {
          // 期间又改过就把这次让给更新的那次
          if (pendingSave.current !== next) return;
          setForm((prev) => ({ ...prev, saving: true, error: '' }));
          try {
            const result = await getJson('/a6-failover/config', { method: 'POST', body: JSON.stringify(buildPayload()) });
            if (result.ok === false) throw new Error(result.error || '保存失败');
            setForm((prev) => (pendingSave.current === next
              ? { ...prev, values: result.values || prev.values, secretSet: Boolean(result.values?.accessTokenSet), notice: '已自动保存', error: '' }
              : prev));
            if (result.status) setStatus({ phase: 'ready', data: result.status, error: '' });
          } catch (error) {
            setForm((prev) => ({ ...prev, error: String(error && error.message ? error.message : error) }));
          } finally {
            setForm((prev) => ({ ...prev, saving: false, autoSave: pendingSave.current === next ? 0 : prev.autoSave }));
          }
        }, 800);
        return () => { if (autoSaveTimer.current) clearTimeout(autoSaveTimer.current); };
      }, [form.autoSave]);

      const resetConfig = async () => {
        setForm((prev) => ({ ...prev, saving: true, error: '', notice: '' }));
        try {
          const result = await getJson('/a6-failover/config', { method: 'DELETE' });
          if (result.ok === false) throw new Error(result.error || '清除失败');
          setForm((prev) => ({ ...prev, values: result.values || {}, secretSet: Boolean(result.values?.accessTokenSet), notice: '已清除本地设置，回落到 profile patch 里的值', error: '' }));
          if (result.status) setStatus({ phase: 'ready', data: result.status, error: '' });
          else loadStatus();
        } catch (error) {
          setForm((prev) => ({ ...prev, error: String(error && error.message ? error.message : error) }));
        } finally {
          setForm((prev) => ({ ...prev, saving: false }));
        }
      };

      const refreshPrices = async (channel) => {
        setBusy(channel.model);
        try {
          const result = await getJson('/a6-failover/refresh', {
            method: 'POST',
            body: JSON.stringify({ model: channel.model, controlBase: channel.controlBase }),
          });
          if (result.ok === false) throw new Error(result.error || '刷新失败');
          if (result.status) setStatus({ phase: 'ready', data: result.status, error: '' });
        } catch (error) {
          setStatus((prev) => ({ ...prev, error: String(error && error.message ? error.message : error) }));
        } finally {
          setBusy('');
        }
      };

      const data = status.data;
      if (!data && status.phase === 'loading') {
        return h('div', { style: S.wrap }, h('div', { style: S.hint }, '正在读取 a6-failover 状态…'));
      }
      if (!data) {
        return h('div', { style: S.wrap },
          h('div', { style: S.err }, '读不到插件状态：', status.error || '未知错误'),
          h('div', { style: S.hint }, '插件可能没被加载；重启 DSH 后如果还这样，把这段报错发出来。'));
      }

      const plugin = data.plugin || {};
      const limits = data.limits || {};
      const price = data.price || {};
      // 站点控制台地址：优先用后端给的 /console/dashboard，取不到就退回站点根。
      const dashboardUrl = String(plugin.dashboardUrl || '').trim()
        || (plugin.controlBase ? `${String(plugin.controlBase).replace(/\/+$/, '')}/console/dashboard` : '');
      const degraded = (data.routes || []).filter((route) => route.degradedUntil > Date.now());
      const channels = data.channels || [];
      const overridden = (data.overrides && data.overrides.keys) || [];
      const values = form.values || {};

      return h('div', { style: S.wrap },
        // 概览（页面最上方一行）：标题 + 状态 + 「打开官网」。
        // 「打开官网」放在这里而不是插件设置卡片里：它是**跳出去**的动作，
        // 不属于任何一组设置，放在内容区就会跟着配置一起往下滚，越改越找不着。
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' } },
          h('span', { style: { fontWeight: 600 } }, 'A6 换商家'),
          h('span', { style: S.hint }, `v${data.version || '?'}`),
          h('span', null, h('span', { style: S.dot(plugin.enabled) }, ''), plugin.enabled ? '已启用' : '已停用'),
          overridden.length ? h('span', { style: S.hint }, `本地覆盖 ${overridden.length} 项`) : null,
          status.error ? h('span', { style: S.err }, status.error) : null,
          h('span', { style: { flex: 1 } }),
          dashboardUrl ? h('button', {
            style: S.btnPrimary,
            title: `在浏览器打开 ${dashboardUrl}`,
            onClick: () => {
              // 桌面端 window.open 可能被拦截：被拦就退化成同标签跳转。
              const opened = window.open(dashboardUrl, '_blank', 'noopener,noreferrer');
              if (!opened) window.location.href = dashboardUrl;
            },
          }, '打开官网') : null,
          h('button', { style: S.btn, onClick: loadStatus }, '刷新状态')),

        h(Strategy, { strategy: data.strategy, version: data.version, enabled: plugin.enabled, reload: loadStatus }),
        // 最近的失败诊断：只在有内容时出现，出现在最上方——
        // 用户遇到「跑不动」时第一眼要看的是这里，而不是底下几十行配置。
        data.lastDiagnosis ? h(Diagnosis, { d: data.lastDiagnosis }) : null,
        h(Evidence, { events: data.evidence ?? data.events ?? [] }),

        // 设置表单
        h('div', { style: { border: '1px solid rgba(120,170,255,.35)', borderRadius: 10, padding: '12px 14px' } },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', marginBottom: 6 } },
            h('span', { style: { fontWeight: 600 } }, '插件设置'),
            // 改完就存，没有保存按钮：把这条规则直接写在标题旁边。
            h('span', { style: S.hint }, form.saving ? '保存中…' : '改完自动保存，立即生效'),
            form.notice ? h('span', { style: S.ok }, form.notice) : null,
            form.error ? h('span', { style: S.err }, form.error) : null,
            h('span', { style: { flex: 1 } }),
            h('button', { style: S.btn, disabled: form.saving, onClick: loadConfig }, '重读'),
            h('button', { style: S.btn, disabled: form.saving, onClick: resetConfig }, '清除本地覆盖')),

          GROUPS.map((group) => h('details', { key: group.title, open: group.open, style: { marginTop: 8 } },
            h('summary', { style: S.summary }, group.title),
            h('div', { style: { ...S.hint, marginBottom: 10 } }, group.description),
            h('div', { style: S.fieldGrid }, group.fields.map((field) => h(Field, {
              key: field.key,
              field,
              value: values[field.key],
              secretSet: field.key === 'accessToken' ? Boolean(values.accessTokenSet) : false,
              onChange: (next) => setValue(field.key, next),
            }))),
            group.note ? h('div', { style: { ...S.hint, marginTop: 10 } }, group.note) : null)),

          h('div', { style: { ...S.hint, marginTop: 10 } },
            '存在：', h('code', null, data.overrides?.file || ''),
            '（覆盖 profile patch 里的同名字段；清除后回落到 patch）',
            h('br', null),
            '凭据优先级：这里填的 > 模型管家的 ~/.model_probe/routing.json > 无')),

        // 概览卡片
        h('div', { style: S.row },
          h(Card, { title: '接管范围' },
            h(KV, {
              rows: [
                ['provider 匹配', plugin.providerPattern || '—'],
                ['控制面', plugin.controlBase || '—'],
                ['凭据来源', (plugin.credentialSources || []).join(' / ') || '—'],
                ['备用路由', (plugin.fallbackRoutes || []).length ? plugin.fallbackRoutes.map((r) => `${r.provider}/${r.model}`).join('，') : '未配置'],
              ],
            })),
          h(Card, { title: '切换预算' },
            h(KV, {
              rows: [
                ['单次调用', `最多 ${limits.maxSwitchesPerCall} 次`],
                ['本小时已用', `${limits.switchesLastHour} / ${limits.maxSwitchesPerHour}`],
                ['降级路由', degraded.length ? degraded.map((r) => `${r.provider}/${r.model}`).join('，') : '无'],
                ['并发去重窗口', `${limits.switchDedupeMs} ms`],
                ['上下文换模型', `${limits.autoSwitchOnContextFailure ? '开' : '关'}（上限 ${limits.maxContextSwitchesPerHour}/小时）`],
              ],
            })),
          h(Card, { title: '当前价格线' },
            h(KV, {
              rows: [
                ['实际 ≤ 官网', pct(price.maxEffectiveRatio, 0)],
                ['绝不选 ≥ 官网价', price.requireBelowOfficial === false ? '关（只按上限）' : '开'],
                ['账单口径', `样本 ≥ ${price.actualCostMinSamples ?? 3} 次后按真实 token 比价`],
                ['未实测惩罚', `${Math.round((price.unmeasuredCostPenalty ?? 0) * 100)}%`],
                ['缓存命中假设', pct(price.cacheHitRate, 0)],
                ['输出/输入', pct(price.outputToInputRatio, 2)],
                ['权重 成本/可靠性/延迟', `${price.priceWeight ?? '—'} / ${price.reliabilityWeight ?? '—'} / ${price.latencyWeight ?? '—'}`],
                ['延迟参考 / 淘汰线', `${price.latencyRefMs} ms 记 1 倍惩罚 / >${price.hardP50Ms} ms 淘汰`],
              ],
            })),
          // 官网真实价公式：把每个假设都摊开，让人能自己复核这个数
          h(Card, { title: '官网真实价公式' },
            h(KV, {
              rows: [
                ['标准用量结构', `命中 ${pct(price.official?.cacheHit, 2)} · 输出比 ${pct(price.official?.outputRatio, 3)}`],
                ['结构来源', 'DS 官网 2026-11-17 单日明细'],
                ['校准系数', `${pct(price.official?.discount, 1)}（挂牌价 → 实收）`],
                ['账单锚点', price.official
                  ? `¥${price.official.anchor?.cny} / ${(price.official.anchor?.tokens / 1e6).toFixed(2)}M tokens / ${price.official.anchor?.windowDays} 天`
                  : '—'],
                ['折算后', `¥${Number(price.official?.anchorCnyPerMInput ?? 0).toFixed(6)} / 百万输入`],
                ['汇率', `${price.fxSource === 'site-realtime' ? '站点实时' : price.fxSource} · 每分钟随快照更新`],
              ],
            }))),

        // 商家价格表
        h(Card, { title: '商家候选排名（缓存过期后按需刷新）' },
          channels.length === 0
            ? h('div', { style: S.hint }, '还没有拉过商家列表。第一次换商家、或点下面的「重新拉取」都会拉。')
            : channels.map((channel) => h('div', { key: `${channel.controlBase}|${channel.model}`, style: { marginBottom: 12 } },
              h('div', { style: { display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', marginBottom: 6 } },
                h('span', { style: { fontFamily: 'ui-monospace, monospace' } }, channel.model),
                h('span', { style: S.hint }, `${(channel.total || 0)} 条 ${channel.at ? `· ${clock(channel.at)} 拉取` : ''}`),
                h('button', {
                  style: S.btn,
                  disabled: busy === channel.model,
                  onClick: () => refreshPrices(channel),
                }, busy === channel.model ? '拉取中…' : '重新拉取')),
              Object.keys(channel.rejected || {}).length
                ? h('div', { style: S.hint }, '忽略原因：', Object.entries(channel.rejected).map(([reason, count]) => `${reason}×${count}`).join('，'))
                : null,
              h('table', { style: S.table },
                h('thead', null, h('tr', null,
                  ['排名 / 商家', '总分 ↓', '实际/官方', '¥/M输入', '缓存数据', '上下文', '首字延迟', '生成速度', '成功率'].map((label) => h('th', { key: label, style: S.th }, label)))),
                h('tbody', null, (channel.candidates || []).map((candidate, index) => h('tr', { key: candidate.channelId },
                  h('td', { style: S.td }, `${index + 1}. ${candidate.channelId} ${candidate.channelName || ''}`.trim()),
                   h('td', { style: S.td }, Number.isFinite(candidate.score) ? candidate.score.toFixed(4) : '—'),
                  h('td', { style: S.td }, pct(candidate.effRatio ?? candidate.ratio)),
                  h('td', { style: S.td }, money(candidate.cnyPerMillion)),
                   h('td', { style: S.td },
                     candidate.cacheSource === 'site-rate' && Number.isFinite(candidate.cacheRate24h)
                       ? `站点 ${pct(candidate.cacheRate24h)}`
                       : candidate.cacheSource === 'measured' && Number.isFinite(candidate.cacheHealth)
                         ? `实测 ${pct(candidate.cacheHealth)}${candidate.cacheSamples ? `（${candidate.cacheSamples} 次）` : ''}`
                          : candidate.cacheSource === 'cache-read-cost' && Number.isFinite(candidate.cacheReadRatio)
                            ? `读价为官网的 ${pct(candidate.cacheReadRatio)}`
                           : '无数据'),
                  h('td', { style: S.td }, Number(candidate.contextWindow) > 0
                    ? `${Math.round(Number(candidate.contextWindow) / 1000)}K${candidate.contextWindowSource === 'measured' ? '（实测）' : ''}`
                    : '未知'),
                  h('td', { style: S.td }, Number.isFinite(candidate.siteLatencyMs) && candidate.siteLatencyMs > 0
                    ? `${candidate.siteLatencyMs} ms` : '无数据'),
                  h('td', { style: S.td }, Number.isFinite(candidate.tokensPerSecond) && candidate.tokensPerSecond > 0
                    ? `${Number(candidate.tokensPerSecond).toFixed(1)} t/s` : '暂无'),
                  h('td', { style: S.td }, pct(candidate.successRate))))))))),

        // 事件
        h(Card, { title: `最近事件（${(data.events || []).length}）` },
          (data.events || []).length === 0
            ? h('div', { style: S.hint }, '还没有事件。切到 a6 的模型跑一轮就会有了。')
            : h('table', { style: S.table },
              h('tbody', null, data.events.slice().reverse().map((event, index) => h('tr', { key: index },
                h('td', { style: { ...S.td, width: 70, opacity: 0.65 } }, clock(Date.parse(event.at || 0))),
                h('td', { style: S.td }, eventLine(event))))))),

        h('div', { style: S.hint },
          '数据文件：', h('code', null, data.files?.state || ''), ' · ', h('code', null, data.files?.events || '')));
    }

    // ---- 输入框价格胶囊 ----
    /**
     * 读「当前选中的模型」。
     *
     * 为什么读 DOM 而不是 props：`conversation.input.right` 是 list 槽，ownerProps 是
     * 空对象（不传 provider/model）；`modelSelection` 也不是暴露给插件的公开投影
     * （useProjection 只认 inbox / contextPressure / plan / goal / todos 等）。
     * 而 model-selection 的 README 明确写了：它的标签 span 带 `data-provider-id` 与
     * `data-model-id`，插件可以据此定位——这是文档化的定位方式，不是猜 class 名。
     *
     * 菜单打开时选项行也带这两个属性，所以只取「在 composer 里、可见」的那个：
     * 从自己的挂载点往上找最近的公共祖先，再在其中查，菜单是 portal 到 body 的，不会误取。
     */
    function readSelection(node) {
      const usable = (el) => {
        const id = el.getAttribute('data-model-id');
        const provider = el.getAttribute('data-provider-id');
        if (!id || !provider) return null;
        const rect = el.getBoundingClientRect();
        if (!(rect.width > 0 && rect.height > 0)) return null;
        // 菜单里的选项行也带这两个属性（option placement），而且菜单是 portal 到
        // body 的。先排掉菜单/弹层里的候选，只留 composer 的 trigger。
        if (el.closest('[role="menu"], [role="dialog"], [role="listbox"], [aria-modal="true"]')) return null;
        return { provider, model: id };
      };
      // 优先在自己这一层（composer 内）找：找到的就是当前 trigger。
      for (let scope = node?.parentElement; scope && scope !== document.body; scope = scope.parentElement) {
        const hit = [...scope.querySelectorAll('[data-model-id]')].map(usable).find(Boolean);
        if (hit) return hit;
      }
      return [...document.querySelectorAll('[data-model-id]')].map(usable).find(Boolean) || null;
    }

    /**
     * 选中 a6 中转模型时，在发送按钮左侧显示「这家/百万 / 官网百分之几」。
     *
     * 为什么挂在 `conversation.input.right`（提交按钮前的紧凑控件区，list 槽）而
     * 不是 `conversation.input.model.label`：后者是 **single** 槽，dsh-connect-workbuddy
     * 已经用 priority -105 占着它，抢过去只会把它顶掉；list 槽是加性的，两边共存。
     *
     * 数据来源是 `/a6-failover/price`：只回一个模型的几个数，绝不能拉整包状态
     * （那会把打字卡住）。拿不到就整块不渲染，宁可少显示也不报错打扰用户。
     */
    function ModelPricePill(props) {
      // props 里的 provider/model 只在宿主将来肯传时才有；现在为空，所以以 DOM 为准。
      const [selection, setSelection] = React.useState(null);
      const [data, setData] = React.useState(null);
      const holder = React.useRef(null);

      React.useEffect(() => {
        const read = () => {
          const next = readSelection(holder.current);
          setSelection((prev) => (prev && next && prev.provider === next.provider && prev.model === next.model ? prev : next));
        };
        read();
        // 只在 data-model-id 变化时触发：切模型/换会话才回调，打字不会。
        const observer = new MutationObserver(read);
        observer.observe(document.body, { subtree: true, attributes: true, attributeFilter: ['data-model-id', 'data-provider-id'] });
        const timer = setInterval(read, 3000);
        return () => { observer.disconnect(); clearInterval(timer); };
      }, []);

      const providerId = selection?.provider || String(props?.provider?.id || '');
      const modelId = selection?.model || String(props?.model?.id || props?.model?.name || '');

      React.useEffect(() => {
        if (!modelId) { setData(null); return undefined; }
        let live = true;
        // 记住上一次的换商序号：一变说明后端刚换过商家，立刻重拉，不干等轮询。
        let lastSeq = null;
        let fastTimer = null;
        const load = () => {
          getJson(`/a6-failover/price?provider=${encodeURIComponent(providerId)}&model=${encodeURIComponent(modelId)}`)
            .then((next) => {
              if (!live) return;
              if (!next || !next.ok) { setData(null); return; }
              setData(next);
              if (lastSeq !== null && next.switchSeq !== lastSeq) {
                // 刚换过商：这个模型的牌子可能在几十毫秒后又变（下一家已固定），
                // 补一次快查，让胶囊尽快收敛到新商家，而不是停在中间态。
                if (fastTimer) clearTimeout(fastTimer);
                fastTimer = setTimeout(() => { if (live) load(); }, 1200);
              }
              lastSeq = next.switchSeq;
            })
            .catch(() => { if (live) setData(null); });
        };
        load();
        // 轮询是兜底：真正的换商由 switchSeq 变化触发上面那次快查。
        const timer = setInterval(load, 20000);
        return () => { live = false; clearInterval(timer); if (fastTimer) clearTimeout(fastTimer); };
      }, [providerId, modelId]);

      if (!data || !data.enabled || data.unmanaged) return h('span', { ref: holder, style: { display: 'none' } });
      const cny = Number.isFinite(data.cnyPerMillion) ? data.cnyPerMillion : null;
      const official = Number.isFinite(data.officialCnyPerMillion) ? data.officialCnyPerMillion : null;
      const ratio = Number.isFinite(data.ratio) ? data.ratio : null;
      const session = data.session && Number.isFinite(data.session.cny) ? data.session : null;
      // 一个数都没有就别占地方。
      if (cny == null && ratio == null && !session) return h('span', { ref: holder, style: { display: 'none' } });

      const cheap = ratio != null && ratio < 1;
      const tone = ratio == null ? 'rgba(128,128,128,.9)' : cheap ? '#2fbf71' : '#e0763c';
      const money = (value) => (value < 0.01 ? value.toFixed(4) : value.toFixed(3));
      // 实付金额通常很小，用小额格式：>1 元看两位，>0.01 看三位，再小看四位。
      const spent = (value) => (value >= 1 ? value.toFixed(2) : value >= 0.01 ? value.toFixed(3) : value.toFixed(4));
      const parts = [];
      if (cny != null) parts.push(`¥${money(cny)}/M`);
      if (ratio != null) parts.push(`官网${(ratio * 100).toFixed(ratio < 0.1 ? 1 : 0)}%`);
      if (session && session.cny > 0) parts.push(`本会话 ¥${spent(session.cny)}`);
      const label = parts.join(' · ');

      const measured = data.priceSource === 'log';
      const title = [
        data.channelId ? `下一轮将打 #${data.channelId}` : '当前商家未确认',
        data.supplierName || data.channelName || '',
        // 换商对「下一轮」生效：正在跑的这一轮仍在旧商家上，别让胶囊把这句吞掉。
        data.inFlight > 0 ? '本轮请求已在旧商家上执行，胶囊显示的是下一轮将使用的商家' : '',
        '',
        measured
          ? `单价来源：站点调用日志实测（最近 ${data.measuredSamples} 条中位数）`
          : '单价来源：候选表报价（站点日志样本不足，仅供参考）',
        // cny 现在是「按真实用量配比压成的综合价」，不是纯输入价——别标错
        cny != null ? `综合 ¥${money(cny)} / 百万输入 tok（命中 ${Math.round((data.cacheHitRate ?? 0) * 100) || 99}% 缓存后）` : '',
        Number.isFinite(data.inputCnyPerMillion) ? `  其中纯输入 ¥${money(data.inputCnyPerMillion)}` : '',
        Number.isFinite(data.outputCnyPerMillion) ? `  输出 ¥${money(data.outputCnyPerMillion)}` : '',
        Number.isFinite(data.cacheReadCnyPerMillion) ? `  缓存读 ¥${money(data.cacheReadCnyPerMillion)}` : '',
        official != null ? `官网真实价 ¥${money(official)} / 百万输入 tok（已按 DS 账单校准）` : '',
        ratio != null ? `合计是官网的 ${(ratio * 100).toFixed(2)}%` : '',
        Number.isFinite(data.cacheRate) ? `缓存命中 ${(data.cacheRate * 100).toFixed(1)}%` : '',
        Number.isFinite(data.flooredShare) && data.flooredShare > 0
          ? `其中 ${(data.flooredShare * 100).toFixed(0)}% 的请求触发了最低消费，实付高于按量计费`
          : '',
        session ? '' : '',
        session
          ? `本会话（含缓存命中的真实扣费）：¥${spent(session.cny)} · ${session.requests} 次请求`
          : '本会话花费：还没有新的调用记录',
        session ? `本次会话 token：输入 ${session.promptTokens.toLocaleString()}（缓存 ${session.cacheTokens.toLocaleString()}）· 输出 ${session.outputTokens.toLocaleString()}` : '',
        session && session.cny > 0 && session.promptTokens > 0
          ? `折合混合单价 ¥${(session.cny / ((session.promptTokens + session.outputTokens) / 1e6)).toFixed(3)} / 百万 tok`
          : '',
        data.exchangeRate ? `站点汇率 ${data.exchangeRate} 元/USD（1 USD = 500000 quota）` : '',
        data.preview ? '（未实测，按候选第一名估算）' : '',
      ].filter((line) => line !== '').join('\n');

      return h('span', {
        ref: holder,
        title,
        style: {
          display: 'inline-flex', alignItems: 'center', gap: 4,
          padding: '1px 7px', marginRight: 4, borderRadius: 999,
          border: `1px solid ${tone}`, color: tone,
          fontSize: 11, lineHeight: 1.7, whiteSpace: 'nowrap',
          fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
        },
      }, label);
    }

    // ---- 设置栏品牌图标 ----
    /**
     * 站点品牌图，**内嵌成 data URI**，不是远端 URL。
     *
     * 照 dsh-connect-workbuddy 的做法：它的 `WORKBUDDY_PLUGIN_ICON` 就是一个
     * data URI 常量。内嵌的理由有三条，都是实际踩过的：
     *   1) 设置面板打开很快，远端图要等网络，会先闪一下空白；
     *   2) A6 的域名解析到私有地址段（172.80.127.x），不走代理时根本连不上，
     *      图标就会一直加载失败；
     *   3) 离线/代理切换时图标不该跟着坏。
     * 源图取站点自己的 /ui/new/brand/a6-icon-dark.png（128×128），缩到 32×32
     * 再编码，只有 4KB —— 换成远端要多一次请求还更不可靠。
     */
    const A6_ICON = 'data:image/png;base64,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';

    function BrandIcon(props) {
      const size = typeof props?.size === 'number' ? props.size : 16;
      return h('img', {
        src: A6_ICON,
        alt: '',
        width: size,
        height: size,
        draggable: false,
        'aria-hidden': 'true',
        style: {
          width: size,
          height: size,
          borderRadius: '50%',
          objectFit: 'contain',
          display: 'block',
          flexShrink: 0,
          // 未选中时压暗一点，和宿主其它图标同样的视觉差。
          opacity: props?.active === false ? 0.75 : 1,
        },
      });
    }

    function apply(ctx) {
      // 语言包：设置栏标题走 locale，和 dsh-computer-use-win 同一套写法
      const dictionaries = { zh: { nav: 'A6 换商家' }, en: { nav: 'A6 failover' } };
      if (ctx.locale && typeof ctx.locale.register === 'function') {
        ctx.effect(() => ctx.locale.register(NS, dictionaries));
      }
      const t = ctx.locale && typeof ctx.locale.bind === 'function' ? ctx.locale.bind(NS) : () => 'A6 换商家';

      /**
       * 设置页的 id，**同时也是图标的地址**。
       *
       * 宿主渲染导航时用 `{ only: row.id }` 去匹配图标注册，所以两边必须用同一个
       * 字符串。写成常量而不是两处字面量，是为了让这件事在代码里就是结构性的：
       * 想改 id 只有一处可改，不可能出现"改了一边忘了另一边"导致图标静默消失。
       */
      const SECTION_ID = 'a6-failover';

      /**
       * 注册设置页，**并在同一个 inject 回调里挂上品牌图标**。
       *
       * 这是照 dsh-connect-workbuddy 的做法抄下来的，两个细节一错就不显示：
       *
       *   1) **id 必须完全相同**。宿主渲染导航时调的是
       *        renderSlot('settings.section.icon', {size, active}, {only: row.id})
       *      `only` 匹配的是「注册 settings.section 时用的 id」。图标注册如果换了
       *      另一个 id（哪怕只是加个 -icon 后缀），就永远匹配不上，宿主静默回落到
       *      内置齿轮——不报错、不提示，只是图标没变。上一版就是这么失效的。
       *
       *   2) **必须在 section 的 inject 回调内部注册**。图标的格子只有在页面
       *      id 存在时才有意义；写在回调外面，section 还没注册时图标先注册，
       *      宿主找不到对应的 row，同样不会渲染。嵌套注册让两者的生命周期绑在一起，
       *      Cordis 销毁这个 fiber 时两个一起撤。
       *
       * 不要加 `only` 字段：`only` 是**渲染时**宿主传的调用参数，不是注册时的声明。
       */
      try {
        ctx.slots.inject('settings.section', () => {
          const disposers = [];
          disposers.push(ctx.slots.register({
            name: 'settings.section',
            id: SECTION_ID,
            order: 17,
            label: () => t('nav'),
            locale: NS,
          }, Panel));
          try {
            const iconInject = ctx.slots.inject('settings.section.icon', () => {
              const disposeIcon = ctx.slots.register({
                name: 'settings.section.icon',
                id: SECTION_ID,   // ← 与上面完全一致，这是唯一能命中的写法
                locale: NS,
              }, BrandIcon);
              disposers.push(disposeIcon);
              return disposeIcon;
            });
            if (typeof iconInject === 'function') disposers.push(iconInject);
          } catch (error) {
            // 图标挂不上不影响设置页本身，宿主会用自己的齿轮图标。
            console.error('[a6-failover] 设置栏图标注册失败（页面不受影响）：', error);
          }
          return () => {
            for (const dispose of disposers) {
              try { dispose(); } catch { /* 单个清理失败不该拖累其它 */ }
            }
          };
        });
      } catch (error) {
        console.error('[a6-failover] 设置页注册失败：', error);
      }

      // 输入框价格胶囊：list 槽，加性，不会顶掉别人的贡献。
      try {
        ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
          name: 'conversation.input.right',
          id: 'a6-failover-price',
          order: 4,
          locale: NS,
        }, ModelPricePill));
      } catch (error) {
        console.error('[a6-failover] 价格胶囊槽注册失败（不影响插件主体）：', error);
      }
    }

    return { apply, inject: ['slots', 'locale'] };
  },
});
