## 0.11.5 安装脚本：先装后清，卸载不再误伤

### 故障
0.11.4 把安装/卸载改走 `dsh plugin` 后，脚本仍先把旧痕迹清干净再调用 CLI。在「0.11.3 脚本装出来的」profile 上两条路径都踩坑：

- `--uninstall`：先删掉 `file:../../plugins/dsh-a6-failover` 依赖，随后 `pnpm remove` 对不存在的依赖报 `ERR_PNPM_CANNOT_REMOVE_MISSING_DEPS`（exit 1）。脚本把这个失败归因成「桌面版 profile 被应用独占」，并跳过 `dropSelected`，留下「`bundles` 里还选着、依赖和 `node_modules` 链接都没了」的状态，重启时 `skipping profile bundle ... cannot resolve`。
- 安装：`dsh plugin add` 失败（应用运行时会被独占）后直接 `return`，而此时依赖、链接、patch 段已被删除，插件从能用变不能用，且没有回滚。

### 根因
`main()` 里 `cleanLegacy()` 排在 `dsh plugin` 之前，失败路径不回滚；`dropSelected()` 只在 `dsh plugin remove` 成功时执行。依赖被手删后 CLI 必然失败，于是永远走不到 `dropSelected`。

### 修法
1. 顺序反转：`planInstall()` = 先 `plugin-add` 再清手工段；`planUninstall()` = 先 `plugin-remove`（或跳过）再清理。任何一步失败立即停手、不改文件，并以 exit 1 退出。
2. 卸载前读 `dependencies`：依赖已不在就跳过 pnpm（它对缺失依赖必失败），直接改组合包选择；提示不再误报「应用独占」。
3. 删掉 `ensureSelected()`：`dsh plugin` 的 `reconcile()` 本来就会把新依赖里的组合包写进 `dsh.profile.bundles`（实测确认），脚本再手写只会绕过文件锁与原子写。`dropSelected()` 只保留作卸载兜底，并改成备份 + 临时文件改名。
4. 清理拆成两件事：手工 patch 段（安装/卸载/`--clean` 都清）、指向旧副本的悬空链接（只在卸载后清）。不再手改 `dependencies`，安装路径也不动 `node_modules` 链接。
5. `removeLegacyBlock()` 只吞缩进更深的子行，同级条目保留；`- insert:` 空壳一并清掉；纯空白行归一。
6. `--purge` 前扫其他 profile，还有谁依赖 `$DSH_HOME/plugins/dsh-a6-failover` 就拒绝并点名。
7. `quoteArg()` 遇双引号直接报错，不再输出 cmd 下无效的 `\"`。

### 验证
隔离 `DSH_HOME` 实测四条路径：安装（依赖变 `link:`、`bundles` 自动登记、手工段删除且其他行保留）、卸载（依赖与选择一起清空）、残留场景（依赖已删 + `bundles` 仍在 → 跳过 pnpm、清掉选择、exit 0）、失败场景（`add` 必失败时 patch 文件哈希不变、exit 1）。真实 desktop patch 只读验算 23363 → 22922 字节。

`npm test` 新增 `scripts/install-test.mjs`（10 项顺序与清理回归）；全套 51 个测试条目、自测 170 项通过，`check-encoding --strict` 干净。

### 发布
GitHub tag `v0.11.5`，CI 在 tag 推送时打包 `dsh-a6-failover-0.11.5.tgz` 附到 release。

## 0.11.4 安装与卸载改走标准组合包通道

### 故障
插件页点「卸载」报「其他配置仍在使用这个组合包的组件，请先停用它们」，完全退出重启也卸不掉。

### 根因
`scripts/install.mjs` 往 `<profile>/cordis.patch.yml` 追加了一段用户层补丁 `- insert: { id: a6-failover, name: dsh-a6-failover, ... }`。这段行独立于组合包（bundle）的生命周期：组合包停用后它仍在 loader 里活跃，plugin-manager 的 `removeBundle` 因此按「行仍在使用」拒绝卸载（错误码 `bundle-in-use`）。

### 修法
1. `install.mjs` 不再写 profile 补丁。安装改为调用 `dsh plugin --profile <p> add <目录>`（没有 dsh 时提示走插件页「添加插件」），并补 `dsh.profile.bundles`；
2. `--uninstall` 走标准卸载；新增 `--clean`（只清旧遗留）与 `--purge`（连 `$DSH_HOME/plugins` 里的旧副本一起删）；
3. 不再把运行时代码拷到 `$DSH_HOME/plugins`，避免「装两份、重启加载旧副本」；
4. `INSTALL.txt` 与 README 安装段改为「插件页/市场安装 + 插件页卸载」。

### 发布
GitHub tag `v0.11.4`，CI（`.github/workflows/release.yml`）在 tag 推送时自动 `npm pack` 并把 `dsh-a6-failover-0.11.4.tgz` 附到 release。npm 尚未发布，发布后本节再补。

### 验证
`npm test` 170 项通过 / 0 失败；`scripts/check-encoding.mjs --strict` 无问题。

## 0.11.3 卡片与胶囊仍不一致：卡片用错了分子

### 故障
0.11.2 之后官网价两边一致了，但**商家价**还是两套：
卡片 `¥0.007 / 15%`，胶囊 `¥0.0005 / 1.8%`。

### 根因：同一张卡里两个单位相除
卡片「成本/百万」读的是 `cnyPerMillion`（`pricing.js` 的旧混合价，汇率写死 7.2），
而「官网真实价」读的是校准公式（汇率 6.6706）。拿两个不同单位相除，比率自然失真。

实测某渠道：`cnyPerMillion = 0.3559` vs `merchantRealCnyPerMillion = 0.0271`，**差 13.1 倍**。

另有一个隐藏缺陷：`currencyFx` 是 0.11.1 才加进候选的，早期缓存的候选没有这个字段，
只能退回参考汇率——那个值可能不是当前的。

### 修法
1. 卡片「成本/百万」改用 `merchantRealCnyPerMillion`（与官网同一条公式、同一个汇率）
2. `withCalibratedPrice(candidate, fallbackFx)` 新增兜底汇率参数；
   `strategyStatus()` 用 `anyFxOf(snap)` 从整份缓存里捞一个当前汇率
   （站点对同一次响应里所有 listing 用同一汇率，所以随便哪家的都对）
3. 界面把 `effectiveFx` 显示在悬停里——汇率是乘数，不写出来用户没法核对

### 顺带确认：卡片显示「第一候选」，胶囊显示「实际在跑的那家」
这是设计如此，不是 bug：
- 有 `lastSwitch` 记录时卡片显示**实际在跑的那家**（和胶囊一致）
- 重启后（平台默认、没有 pin）显示**候选表第一名**并标 `· 参考`

实测两边取到同一家（ch=7560，输入价同为 1765）时，数字完全一致。

### 验证
- 新增 `scripts/basis-test.mjs` **5 项**（同口径、汇率兜底、锚点回归）
- 全套 `node --test` **82/82**、`self-test` **170/170**
- 冷启动实测：5 条路由的 `effectiveFx` 全部取到 6.6706，不再有 `undefined`

## 0.11.2 设置页与胶囊对不上：统一三处口径

### 故障
设置页卡片显示 `¥0.049 / 96%`，胶囊却显示 `¥0.013/M · 官网 0.6%`。同一个模型两个价。

### 三处差异（全部实测定位）
拿同一条真实日志（ch=7560，1765/35/7060 micros）逐项对账：

| 项 | 胶囊（改造前） | 卡片 | 影响 |
|---|---|---|---|
| **汇率** | `usd_exchange_rate` = 7.3（充值口径） | `realtime_ratio_exchange_rate` = 6.6706（计价口径） | 差 9.4% |
| **计价口径** | 纯输入价 `1765/1e6×7.3` | 混合价（命中 99% 缓存后） | 差 **26.8 倍** |
| **校准系数** | 没乘 | 乘 0.598 | 差 1.67 倍 |

### 修法
1. **汇率**：`ledger.normalize()` 优先用日志自带的 `channel_ratio_snapshot.exchange_rate`（6.6706），
   没有才退回 `usdExchangeRate`。7.3 是充值口径，不是计价口径。
2. **口径**：新增 `blendPerMillion()`，按标准配比（命中 99.17% / 输出 0.321%）把三档单价
   压成「每百万输入 token 的综合花费」。`settledFor()` 的 `cnyPerMillion` 改为混合价，
   纯输入价保留在 `inputCnyPerMillion`。
3. **校准**：`pricePayload()` 在退回账单层官网价时乘 `OFFICIAL_DISCOUNT`；
   有路由层校准值时优先用它。

### 结果
同一条日志，两处算出完全相同的数：

```
胶囊  官网真实价 ¥0.049109   商家 ¥0.000547   比率 1.11%
卡片  官网真实价 ¥0.049109   商家 ¥0.000547   比率 1.11%
相对差 0.000%
```

### 悬停文案
`输入 ¥x` → `综合 ¥x（命中 99% 缓存后）` + 明细「纯输入 / 输出 / 缓存读」，
官网价标注「已按 DS 账单校准」，别再让人以为那是输入单价。

### 验证
- `ledger-test` 补了混合价与快照汇率的断言（9/9）
- 全套 `node --test` **77/77**、`self-test` **170/170**

## 0.11.1 修复：重启后仍显示旧官网价

### 故障
0.11.0 装了、重启了，卡片仍然显示 ¥0.378 / ¥0.189 / ¥1.476 —— 全是旧公式的值。

### 根因：缓存里存着「算好的价格」
`state.json` 的候选缓存里持久化了 `officialCnyPerMillion`（旧公式结果），
而展示路径 `previewCandidateOf()` **直接读缓存、不重算**。
代码换了，磁盘上那份旧数字还在，界面照读不误。

排查中还发现另外三处会写回旧值：
1. `recheckEffectiveRatio()` 每次取候选时重算，用旧公式覆盖了初次分类的校准值；
2. `refreshCandidateCache()` 给老快照补价格时同样用旧公式；
3. 候选里**没存汇率**（`currencyFx`），重算只能退回配置默认值。

### 修法：缓存只存事实，价格一律现算
- `trimCandidates()` 不再输出任何折算价，改为存原始单价（micros）+ 汇率
- 新增 `withCalibratedPrice()`：展示时按当前公式现算
- 三处写回点统一收进 `applyCalibratedPrices()`，只有这一个出口
- 候选新增 `currencyFx`，重算不再丢汇率
- `createStore()` 加载旧 state 时自动抹掉派生字段并回写；
  `setChannels()` 落盘前再兜一层，防止调用方塞完整对象
- `strategyStatus()` 里来自 `lastSwitch` 的 `row` 也统一现算

### 效果
改公式 / 汇率变动 → 界面立刻变，**不需要清缓存**。
用真实 `state.json` 验证：15/15 条旧缓存全部算出新值，旧公式残留 0 条。

### 验证
- 新增 `scripts/cache-price-test.mjs` **7 项**、`scripts/state-price-test.mjs` **4 项**
- 全套：`node --test` **80/80**、`self-test` **170/170**
- 冷启动链路实测：5 条路由全部 `calibrated`，flash 精确等于锚点 ¥0.049109

## 0.11.0 官网真实价：用 DS 官网账单做锚点的标准公式

### 1) 问题：旧「官网对比」不是官网真实价
旧算法把站点挂牌价按**拍脑袋的假设**折算：命中率 95%、输出比 3%、汇率 7.2。
实测用你的官网仪表盘对齐后发现它**虚高 1.67~7.7 倍**：

```
站点挂牌价直算（fx 6.6706）= ¥26.55 / 30 天
官网实际账单            = ¥15.99 / 30 天
→ 挂牌价直算高估 66%
```

差额不是汇率问题——7.3 / 6.73 / 6.6706 三个汇率都差同一量级，换汇率补不平。

### 2) 新增 `lib/official.js`：以你给的 DS 真实数据为准的标准公式

**标准用量结构**（来自 2026-11-17 单日真实明细，不再用假设）：
```
输入(命中缓存) 120,787,328 / 输入(未命中) 1,012,916 / 输出 391,475
→ 缓存命中率 99.1684%（旧假设 95%，低估）
→ 输出/输入比 0.3214%（旧假设 3%，高估近 10 倍）
```

**公式**（所有模型同一套，只是定价不同）：
```
字面价 = (1−命中率)×官方输入价 + 命中率×官方缓存读价 + 输出比×官方输出价
官网真实价 = 字面价 / 1e6 × 站点实时汇率 × 校准系数
```
- 官方三档价从站点 listing 的 `official_price` 取
- 汇率用 listing 自带的 `realtime_ratio_exchange_rate`（站点实时）
- 校准系数 **59.84%** = 官网实收 ÷ 挂牌价直算

**闭环验证**：用这套公式反代 flash 的 324,561,581 tokens，得 **¥15.89 vs ¥15.99，误差 0.6%**
（差额来自单日结构外推到 30 天）。

### 3) 汇率改为实时 + 新鲜度可见
实测站点 marketplace 快照**每分钟推进一次**（`snapshot_generated_at` 前移、`stale` 清除）。
- 汇率取 listing 的 `realtime_ratio_exchange_rate`（当前 6.6706，随快照更新）
- 新增 `fxFreshness()` + `FX_SNAPSHOT_TTL_MS = 60s`，与站点节奏对齐
- 界面显示汇率来源与更新时间；站点标了 `stale` 就认为需要刷新（用它给的权威信号）

### 4) 界面
- 卡片标签「官网对比」→ **「官网真实价」**，悬停显示校准前/后两个数字与系数
- 新增「官网真实价公式」卡片，把结构来源、校准系数、账单锚点、汇率来源全摊开
- 保留 `officialListedCnyPerMillion`（挂牌价直算）供排查对比

### 5) 红线判定不受影响
`ratio = 商家blend / 官方blend`，校准系数在分子分母同时出现会约掉。
所以换口径**绝不会**把原本合格的商家踢掉——只影响展示，不影响谁入选。

### 6) 验证
- 新增 `scripts/official-test.mjs` **9 项**，核心断言是「反代必须回到账单本身」
- 全套：`node --test` **65/65**、`self-test` **170/170**
- 真实站点跑通：27 条候选，官网真实价统一 ¥0.049109

## 0.10.2 图标真正生效 + 打开官网移到顶部

### 1) 图标为什么上一版没生效
两个细节都错了，而且宿主**不报任何错**，只是静默回落到内置齿轮：

- **id 必须和 `settings.section` 完全相同**。宿主渲染导航时调
  `renderSlot('settings.section.icon', {size, active}, {only: row.id})`，
  `only` 匹配的就是 section 注册时用的 id。上一版图标用了 `a6-failover-icon`
  （加了个 `-icon` 后缀），永远匹配不上。
- **必须在 section 的 `inject` 回调内部注册**。图标格子只有在页面 id 存在时才有意义；
  写在回调外面，section 还没注册图标就先注册了，宿主找不到对应 row。
- 另外 `only` 是**渲染时**宿主传的调用参数，不是注册字段，上一版把它写进了 register 里。

现在照 `dsh-connect-workbuddy` 的结构：`const SECTION_ID = 'a6-failover'` 一个常量，
`settings.section` 和 `settings.section.icon` 都用它，图标注册嵌套在 section 回调内，
并收集 disposer 让两者生命周期绑定。

### 2) 图标改成内嵌 data URI
WorkBuddy 的 `WORKBUDDY_PLUGIN_ICON` 就是 data URI 常量，照抄这个做法：
源图是站点自己的 `a6-icon-dark.png`（128×128），缩到 32×32 再 base64，只有 **2.9KB**。
内嵌而不走远端链接，理由是实测过的：A6 域名解析到私有地址段（172.80.127.x），
不走代理根本连不上，远端图标会一直加载失败；而且设置面板打开很快，等网络会先闪空白。

### 3) 「打开官网」移到页面最上方
从「插件设置」卡片里挪到最顶部的概览行（标题/版本/启用状态那一行），靠右。
它是**跳出去**的动作，不属于任何一组设置；放在内容区会跟着配置一起往下滚，越改越找不着。
「重读 / 清除本地覆盖」留在设置卡片里。

### 4) 验证
- 结构自检 10/10：id 一致、嵌套注册、无 `only` 字段、data URI 内嵌、
  按钮在设置卡之前且只有一处、无保存按钮。
- 内嵌图标解码校验：2922 字节、PNG 签名正确、32×32，肉眼确认是 A6 品牌图。
- 全套测试：`node --test` **48/48**、`self-test` **170/170**。

## 0.10.1 设置页：品牌图标、打开官网、去掉保存按钮

### 1) 设置栏图标换成中转站的品牌图
走宿主自己的通道，**不改 DOM**：`SettingsPanel` 渲染每一行时调
```
renderSlot('settings.section.icon', { size, active }, { only: row.id, fallback: navIcon(row.id) })
```
`only` 就是本插件注册 section 时用的 `id`。所以注册到同一个 list 槽、用
`only: 'a6-failover'` 精确认领自己那一格——别的设置项（账号、模型、插件管理…）不受影响；
注册失败宿主自动回落内置齿轮图标。
- 图源用站点自己的 `https://a6api.vip/ui/new/brand/a6-icon-dark.png`（实测 200、image/png、128×128），
  站点换 logo 时自动跟随；dark 失败换 light，都失败画 A6 圆环矢量兜底，离线不破图。

### 2) 「打开官网」按钮
- 后端 `status.plugin.dashboardUrl` 由 `defaultControlBase` 拼 `/console/dashboard`
  （实测该地址 200，与站点控制台一致）。
- `window.open` 新标签打开；被拦截时退化为同标签跳转。

### 3) 移除保存按钮，改完自动保存
- 字段改动后 **800ms 防抖**自动提交，标题旁的状态文字显示「保存中…/已自动保存」。
- 为什么不是失焦即存：数字框每敲一个字符都算改动，失焦会漏掉「改完直接切走」；
  每次按键都存又会把半截数字（把 0.7 删成空再打 0.5）写进配置。800ms 卡在两者之间。
- **校验失败不写盘**：非法数字只在界面标红，自动保存不会把坏值落下去。
- 后端 `saveOverrides` 本来就是增量合并（`{...current, ...picked}`），
  所以自动保存只提交变化字段也不会丢掉其它已存的值。
- 保留「重读」和「清除本地覆盖」——它们不是保存，是恢复类操作。

### 4) 验证
- 图标 URL 实测可加载：`brand icon loaded: true, natural size: 128×128`。
- `/console/dashboard`、`/console/token`、`/console` 均返回 200。
- 全套测试：`node --test` **48/48**、`self-test` **170/170**。

## 0.10.0 胶囊改用站点真实账单：实测单价 + 官网对照 + 本会话花费

### 1) 官网真实价：改用站点自己维护的官价
- 站点的 listing 里带 `official_price`，与 DeepSeek 公布价一致（flash：输入 0.3 USD/M、
  缓存读 0.06、输出 1.2）。插件直接读它，再乘站点汇率，得到 `¥2.19 / ¥0.44 / ¥8.76` 每百万 tok。
- 原来的「官网对比」是拿候选表的官价估算；现在有实测日志时，单价和官网价**来自同一条真实请求**，
  比例是同一口径相除，不再是两个来源拼出来。

### 2) 单价改为「站点调用日志实测」
新增 `lib/ledger.js`，读 `/api/log/self`：
- **单价**用 `marketplace_price_input_micros`（每百万 tok 的百万分之一美元）折算，
  取最近 8 条中位数抗噪。
- **金额**用 `quota`——那是站点**已经扣掉的**钱，不是估算。
- 换算 `1 USD = 500000 quota`，用 398 条真实日志验证：去掉地板价补贴后
  「实际 quota ÷ 理论 quota」= **1.000**，精确成立；汇率取站点自报 `usd_exchange_rate = 7.3`。

实测确认的两个坑（已写进代码注释）：
- `channel_ratio_cny` **不是价格**，是相对官网的倍率
  （1765 / 300000 = 0.005883，与该字段值完全相同）。
- 67/398 条请求触发 `model-minimum-charge-v1` 地板价：真实按量只值 1 quota，站点扣 5。
  所以「单价 × token」永远算不准，必须记实扣。

### 3) 胶囊新增「本会话已花费」
- 启动时记一个日志 id 基线，之后只累计比它新的记录，得到本次运行的实扣金额。
- 胶囊文本从 `¥0.0129/M · 官网 7%` 变成
  `¥0.107/M · 官网9.8% · 本会话 ¥0.0432`（三个数字各自独立，缺哪个就不显示哪个）。
- 悬停给出完整账：单价来源与样本数、输入/输出/缓存读三档单价、官网同项价、地板上浮比例、
  会话请求数与 token 明细、折合混合单价、站点汇率。

实测示例（真实日志 398 条）：同样这批 token 走官网要 **¥45.81**，站点实扣 **¥1.65**，省 96.4%。

### 4) 不拖慢输入框
账单按需刷新但**不让请求等它**：先用上次缓存回一版（前端照旧轮询），后台再补一次。
日志接口正常 3 秒内返回，站点慢时也不会卡住打字。

### 5) 测试
- 新增 `scripts/ledger-test.mjs` 8 项，用真实日志的字段结构断言换算（含 `channel_ratio` 是倍率这条）。
- 全套：`node --test` **48/48**、`self-test` **170/170**。

## 0.9.1 撤销 0.9.0 的策略持久化：重启即回到平台默认

按用户要求还原：**重启 DSH 后就是平台默认策略**。

- 移除 `store.policyMode()` / `setPolicyMode()` 与 `loadPolicy()`，策略重新只存在内存里，
  启动必为 `platform`。
- `startRecovery()` 恢复成无条件清账：每次启动都把该令牌下遗留的固定商家清掉，
  让平台路由从干净状态开始。`beginRequest()` 同样恢复无条件 `ensurePlatform()`。
- 保留 0.9.0 里唯一真正的改进：`setStrategy('platform')` 清理失败时不谎报「已恢复」，
  而是把 `owned` 回填 `pendingRestore` 继续拦请求并抛错。
- 设置页文案改为「重启 DSH 后一定回到这个状态」「智能路由只在本次运行有效」。
- 测试：self-test 170 项、`node --test` 40/40；4 条用例按新旧语义两度改写的部分已
  还原为「启动清理」的断言，其中一条只放宽为「最终清干净」而非「恰好清 1 次」。
- **保留**：路由卡网格、价格胶囊、`switchSeq` 即时刷新，均不受本次撤销影响。

## 0.9.0 平台默认就是平台默认：插件不再自动接管

- **启动不再动平台**：`startRecovery()` 在平台默认模式下什么都不做——不遍历令牌、不 `listPins`、
  不 `unpin`。以前它无条件跑 `ensurePlatform()` 把令牌下**所有**固定商家清掉（包括你在控制台
  自己 pin 的渠道），这是「插件默认在切平台策略」的根源。现在的边界：只有本插件写下的 pin
  （`ownedPins`）会被归还，别人的一概不碰。
- **`beginRequest` 同样收口**：`manual=false` 时不再调 `ensurePlatform()`，只做「还自己的账」。
  平台默认模式下一次控制面请求都不发。
- **策略落盘**：新增 `store.policyMode()` / `setPolicyMode()`，选择存进 `state.json`。
  以前策略只活在内存里，重启必然回到 platform，而启动清理又同时在动平台——两者叠在一起
  才像「默认接管」。现在重启按你最后一次明确的选择恢复，默认 `platform`。
- **显式切换仍然完整清理**：`setStrategy('platform')` 走 `startRecovery([], { force: true })`，
  该清的照清；清不掉就抛错并把 `owned` 塞回 `pendingRestore`，继续拦受影响请求——
  不会谎报「已恢复」然后带着旧 pin 静默跑。
- 设置页在平台默认下明写「插件不动平台的固定商家，也不自动选商」；智能路由下明写
  「已记住，重启后仍生效」。
- 测试：self-test 177 项（新增 6 项策略落盘）、`node --test` 40/40，其中 4 条旧用例按新语义
  重写——它们原本断言「启动清理 2 次控制面请求」，现在反过来断言「启动 0 次」。

## 0.8.9 换商后胶囊立刻跟着变

回答「中途智能路由换商家，胶囊会跟着变吗」：会，但 0.8.8 有两处不到位，已修。

- 延迟：原来只靠 20 秒轮询，换完商最长要等 20 秒胶囊才更新。新增 `switcher.switchSeq()`（换商单调计数，
  adopt / 自动 pin / 手动选商三处自增），`/a6-failover/price` 带上它；前端发现值变了立刻重拉，
  并在 1.2 秒后再补一次，让「牌已经翻到下一家」后胶囊尽快收敛。20 秒轮询退化为纯兜底。
- 语义：换商只对**下一轮**生效，正在跑的这一轮仍在旧商家上。胶囊悬停现在写「下一轮将打 #渠道」，
  并在此刻有请求在跑时补一句「本轮请求已在旧商家上执行」，避免把新价看成本轮实际花费。
- 测试：self-test 170 项、node --test 40/40、编码检查全绿；`switchSeq` 三个自增点与导出已静态校验。

## 0.8.8 输入框价格胶囊：选中 a6 模型就显示「比官网便宜多少」

- 新增 `conversation.input.right`（list 槽，加性）贡献：选中受管 a6 模型时，在发送按钮左侧显示一枚胶囊
  `¥0.0129/M · 官网 7%`，绿色=比官网便宜、橙色=比官网贵；悬停显示渠道、官网同用量价、缓存命中与是否只是候选参考。
- 不抢 `conversation.input.model.label`：那是 single 槽，dsh-connect-workbuddy 已用 priority -105 占用，
  抢过去会把它顶掉。list 槽两边共存。
- 新端点 `/a6-failover/price?provider=&model=`：只回这个模型的成本/官网价/比例/缓存/延迟几个数，
  20 秒轮询；不复用整包 `/a6-failover/status`（几百 KB，会拖慢输入）。
- 非受管模型、插件停用、取不到价格时整块不渲染，不占位也不报错。
- 修复：胶囊之前整块不渲染。`conversation.input.right` 是 list 槽，ownerProps 为空对象（不传
  provider/model），组件第一行就拿到 undefined 直接返回 null；`modelSelection` 也不是暴露给插件的
  公开投影。现在改为读模型选择器在 trigger 上声明的 `data-provider-id` / `data-model-id`
  （model-selection README 文档化的定位方式），并用 `role="menu/dialog/listbox/aria-modal"` 排除
  菜单里同名属性的选项行，菜单打开时不会误读。
- 测试：self-test 170 项、node --test 40/40、编码检查全绿。

## 0.8.7 按真实账单比价：比官网贵就不选

目标只有一个——**只用比官网便宜的商家**。0.8.6 之前的门槛全靠「假设命中率 × 报价」估算：
新商家按 20% 命中率猜，老商家按实测命中率推。估算一旦乐观（真实输出占比远高于 3%、
上游缓存根本没命中），看起来 0.5 倍官网价的商家，月底账单会比官网还贵。

- 新增**实测真实成本比** `actualRatio`（pricing.actualCostRatio）：拿这台机器真的打出去的
  token 分布（缓存读 / 缓存写 / 未命中输入 / 输出）分别乘商家报价与官方报价，直接比一次。
  零假设——命中率、输出比都是请求自己长出来的，估算是可能错的，账单不会。
- 门槛统一吃这个口径：`classifyListing` 与 `refreshCandidateCache` 在样本够时按 `actualRatio`
  判 `maxEffectiveRatio`，超线当场剔除（reason=`actual-over-70pct`）；样本不足（默认 <3 次）
  才退回估算，绝不一两次请求给新商家定罪。
- 新增**绝对红线** `requireBelowOfficial`（默认开）：无论 `maxEffectiveRatio` 被调多松，
  都不选成本 ≥ 官网的商家；`officialCeilingRatio`（默认 1）可与门槛取更严者。
- 打分改为**实测优先**：有 `actualRatio` 就用它做成本项，没有才用估算 `effRatio`；
  未实测商家额外乘 `unmeasuredCostPenalty`（默认 10%），把「看起来便宜」排到「已经证明便宜」后面。
- state 的 usage 统计多带 `cacheRead / cacheWrite / uncachedInput / output` 原始 token 明细，
  命中率与成本共用同一份数据，不再靠命中率反推。
- 配置/设置持久化/状态接口同步：`requireBelowOfficial`、`officialCeilingRatio`、
  `actualCostMinSamples`、`unmeasuredCostPenalty`，设置页可见。
- 设置页「当前路由策略」改成卡片网格（`auto-fill minmax(290px,1fr)`，一行至少两列）：
  每条路由只留模型名、商家/渠道、成本、缓存、延迟、速度六项，按钮缩成「选最佳 / 换一家」。
- 成本行并排显示**预估官网成本**：`¥0.028 / 官网 ¥0.100（28%）`，一眼看出比官网便宜多少；
  老快照缺官方折算价时按快照价格补算，不必等重新拉表。
- 测试：self-test 170 项（新增 14 项：账单口径超线剔除、样本不足不判、刷新时剔除、
  红线兜底、未实测惩罚翻转排序）、node --test 40/40、编码检查全绿。

## 0.8.6 工具数量超限 400 也允许换商

- 现象：请求携带 342 个工具声明时，某些商家上游返回 400「Chat tools carries 342 declarations; the limit is 256」，插件当成永久错误直接判失败。
- 跨商家实测：同样 342 工具请求，当前商家 400，换 ch5795/5276/7440/7429 全部 200——是部分商家的上游限制，换商可绕开，并非模型通用硬限制。
- 修复：stream-guard.js 新增 isToolLimitFacts 识别「tools ... declarations ... limit N」字样，判为可换商、非永久、立即换商（reason=merchant-tool-limit）；只匹配明确的上限错误，避免把真正的请求格式错误误判。
- 测试：self-test 156 项（新增 4 项工具超限断言）、node --test 41/41、编码检查全绿。

## 0.8.5 输出后卡住时换商继续当前任务

- 现象：商家输出一段正文后停滞（`A6_STREAM_STALL`，post-output stall），插件虽隔离了问题商家并为下一轮绑了新商家，但当前轮被判失败、要用户手动重发。
- 根因：`stream-guard.js` 的 `classifyFailure` 对 `sawVisible`（已有输出）一律 `retryable=false`——本是防止重放重复执行工具调用副作用，但把"纯文本后卡住"也误伤了。
- 修复：跟踪本次流是否出现过工具调用块（`sawToolCall`）。`A6_STREAM_STALL` 且已有输出但**无工具调用**时，判为可重试且 `switchImmediately=true`（同一家已卡，原路重试无意义，直接换商重放当前轮）；出现过工具调用则保持不可重试，防止重复副作用。
- 日志实证：ch5565 stall → 隔离 → 换到 ch7394（2 秒），但当前轮仍抛错；修复后这类纯文本 stall 在当前轮换商重放继续任务。
- 测试：guard-test 新增 2 项（纯文本 stall 换商重放 / 带工具 stall 不重放）；self-test、node --test、编码检查全绿。

## 0.8.4 生成速度实测 + 延迟字段改名

- **新增「生成速度」**（token/秒）：取自本机每次真实请求的 `usage.outputTokens` 除以「首个可见字到流结束」的毫秒数。
  - 只算首块之后那一段：首块延迟是排队与冷启动，和吐字快慢是两件事，混在一起会让首块快的商家显得也快。
  - 耗时 < 200 ms 的样本直接丢弃，避免分母被计时精度放大。
  - 多笔样本按「总输出 token / 总耗时」折算，不是各笔速度求平均；与命中率共用三天半衰期衰减，比值不受衰减影响。
  - 站点侧没有任何吞吐字段（82 个 listing 字段逐个核对过），所以只显示本机实测，没有实测就显示「暂无」，不拿 p50 反推。
- **延迟显示改名并精简**：设置页每条路由原来显示「候选延迟 P50」和「打分用延迟」两行，现合并为一行「首字延迟」；商家表原来的 `p50` 列换成「首字延迟」「生成速度」两列。
- 商家表新增列后仍受「缓存前 N 家」限制，不额外拉表。
- 测试：self-test 152 项（新增 10 项生成速度断言）、node --test 42/42 全绿。

## 0.8.3 新增「换一家」按钮（按排序依次切换）

- 每条路由在「选最佳商家」旁新增「换一家」按钮。
  - **选最佳商家**：-force 重排候选表，固定排序快照，从第 1 家开始（`mode=reset`）。
  - **换一家**：沿刚固定的排序快照依次取第 2/3/4… 家，跳过已失效渠道，到末尾后重新排序从头来（`mode=next`）。
- 摘要显示「第 N/M 家」序号；后端 `selectBest` 加 `mode` 参数与 `manualOrder` 内存态（重启后自动降级为 reset）。
- endpoint `/a6-failover/select-best` 接受 `mode: reset|next`；固定失败会回退序号，不留半条账本。
- 测试：self-test 142 项（新增 5 项序号逻辑）、node --test 41/41 全绿。

## 0.8.2 设置页权重改用滑条

- 成本/可靠性/延迟三个权重字段从纯数字输入框改成**滑条 + 数值输入框**：滑条范围 0~200、步长 5，可拖动快速调，也可在旁边输入框填精确值（校验上限放宽到 0~1000）。
- `Field` 组件新增 `slider` 类型；保存校验与 numeric 字段初始化同步兼容 slider。其余参数输入方式不变。
- 测试：self-test 137 项、node --test 41/41 全绿。

## 0.8.1 统一门槛与打分的成本口径

解决「成本权重 90 却选出 effRatio 超门槛的贵商家」。

- **根因**：门槛对未实测商家用「官网同等命中率」的标价倍率判（如 0.23 通过），打分却用真实成本倍率 effRatio（1.37 排前面）——两个口径不一致，超线商家漏进候选表。实测候选 59 家里有 13 家 effRatio>0.7。
- **修复**：
  - `selector.js` 门槛统一用 `priced.ratio`（effRatio），删掉 headline 双口径逻辑；超 `maxEffectiveRatio` 直接剔除。
  - `config.js` 的 `unmeasuredMerchantCacheHitRate` 默认 0 → 0.2（用户在用值），未实测商家按 20% 命中率估算真实成本，不再按 0 命中率悲观判死。门槛与打分同一基准。
  - `status.js` 增加展示该假设值。
- **验收**：真实站点 deepseek-v4.1-flash 候选表中 effRatio>0.7 的商家从 13 家降到 0 家；用户 config.json 该键同步改为 0.2（备份 `.pre-gate-fix-bak`）。
- 测试：self-test 137 项、node --test 41/41 全绿（更新了 4 处因口径变化失效的 fixture）。

## 0.8.0 手动选最佳商家 + 设置页直观展示

- 新增设置页「选最佳商家」按钮：每条已管理的路由旁点击后，按当前候选表（真实成本/成功率/延迟打分）取第一名，排除当前固定商家，直接固定过去并回查确认，1~2 秒完成。
- 后端新增 `/a6-failover/select-best`（POST，body: provider/model）：`switcher.selectBest()` 复用现有选商与账本机制；失败时清理账本、不污染站点 pin。
- UI 每条路由的摘要直接显示「当前 #渠道ID」，展开可见商家/渠道、预计成本、缓存命中率、延迟，选完立即刷新状态。
- 端到端实测：选中 ch7274 并返回完整价格/缓存/延迟信息，测试后已恢复原固定商家。
- 测试仍全绿：self-test 136 项、node --test 41/41、编码检查通过。

## 0.7.9 商家非标准格式错误（reasoning_content）允许换商

- **背景**：某些中转站上游不是标准 OpenAI 格式——思考模式 + 工具调用时，强制要求历史 assistant 消息带 `reasoning_content`（标准格式不需要）。跨商家实测：同一标准请求在 1764/6940/7030 返回 200，只有 5927 返回 400 `invalid_request`。
- **修正**：`stream-guard.js` 的 `failureFacts` 现在把 `reason`/`upstream_message`/`detail` 等字段也纳入错误文本；`classifyFailure` 新增精确识别——`INVALID_REQUEST`/4xx 且错误文本含 `reasoning_content` + `required/missing/缺少/必填`，判为可换商（`switchImmediately`），不再当永久错误放行。其它 4xx（AUTH/QUOTA/MODEL_NOT_FOUND 等）保持 permanent。
- 这样遇到 5927 这类"格式挑剔"的商家会自动换到兼容的商家，无需改请求体。
- 测试：self-test 136 项（新增 5 项格式错误识别）、node --test 41 项全绿。

## 0.7.8 修复 tokenPlainKey 未传连接参数导致崩溃

- `tokenPlainKey()` 函数体引用了 `connectionMode` / `directProbeMs`，但函数签名没收这两个参数，任何调用都会在代理/直连配置下抛 `ReferenceError: connectionMode is not defined`。已补进签名并透传给 `a6Request`。
- 补回归测试：验证 `tokenPlainKey` 能正常返回明文 key（self-test 131 项）。
- 排查 `reasoning_content is required in thinking mode with tools` 报错（用户会话）：确认是**请求体问题**——思考模型要求历史 assistant 消息带 `reasoning_content`，换商家无效（实测带该字段或去掉历史 assistant 均 200）。插件把它判为 permanent 错误不换商是正确行为，未改动这块逻辑。

## 0.7.7 设置持久化：参数固化进默认值，配置文件只留个人凭证

解决「插件更新后设置被恢复默认」的问题。

- **把用户在用的全部非个人参数固化成插件 DEFAULTS**（13 项）：`reliabilityWeight` 10、`latencyWeight` 80、`hardP50Ms` 10000、`maxFailRate` 20、`minContextWindowTokens` 290000、`firstResponseTimeoutMs` 55000、`firstResponseBudgetMs` 60000、`maxSwitchesPerCall` 6、`maxSwitchesPerHour` 50、`takeOverExistingPin` true、`verbose` true 等。这样配置覆盖层被清空/覆盖安装后，生效值仍是用户在用的值。
- **个人凭证仍走外部配置**：`accessToken`、`userId`、`defaultControlBase` 等接入字段保留在 `~/.dsh/a6-failover/config.json`（插件目录外，覆盖安装不碰），该文件已从 57 项精简到 7 项。
- **保存加自动备份**：`saveOverrides` 写盘前先把当前 config.json 复制为 `config.json.bak`（只留上一版）。
- **启动自动恢复**：`loadOverrides` 发现主文件丢失但 `.bak` 存在时，自动恢复一次。
- 验收：精简后的 config.json 合并新默认值，生效配置与原 57 项完整配置逐字段一致。
- 测试：self-test 130 项（修正 1 处依赖旧默认 0 的用例）、node --test 41 项全绿。

> 原完整设置已备份到 `~/.dsh/a6-failover-settings-backup.json`（插件目录外）。

## 0.7.6 移除样本数门槛，每次取候选按最新实测重判真实成本

修掉一个"商家实测变贵了却仍被选中"的问题（典型：4183 实测命中率只有 40%，真实成本是官网的 1.3 倍，超过 0.7 门槛，却因为门槛只在拉表时判一次而一直留在候选里排第一）。

- **移除 `minSamples`（设置页「商家统计至少需要几次请求」）**：不再因站点 `sample_count` 少就淘汰商家。样本少的商家也进候选，好坏交给实测重判。配置/覆盖层/设置页/状态输出全链路删除。
- **每次取候选按最新实测重判真实成本门槛**（`refreshCandidateCache`）：用当前实测命中率重算 `effRatio`，超过 `maxEffectiveRatio`（默认 0.7）当场剔除；实测命中率的商家才重判，无实测的沿用快照判定不误杀。重判同时更新 `effRatio`/`cnyPerMillion`，让打分也用最新值。
- **候选快照补全官方报价字段**：新增 `officialOutputMicros / officialCacheReadMicros / officialCacheWriteMicros / pricingCurrency`，供重算使用。老快照缺字段时跳过重判（等下次刷新），不误杀。
- `selectionKey` 版本 4→5（快照结构变了，旧缓存失效重拉）。
- 实测：新快照 145 家经重判剔除 2 家超标商家，4183（实测命中率 40%、eff 1.30）被正确剔除。
- 测试：self-test 130 项（新增 3 项重判用例）、node --test 41 项全绿。

## 0.7.5 换用市场搜索接口：单模型 571KB，只刷 DSH 在用模型，汇率自动取

这一版把商家表从「每模型全量下载 15MB」改成「服务端按模型过滤 571KB」。

- **新增 `fetchChannelSearch()`**：改用网页市场页在用的 `/api/marketplace/channels/search?model=X&page=1&page_size=500`。
  - 实测同一模型：旧接口 15.47MB / 7.6s（服务端**忽略** model_name，返回全站 7455 listing）；新接口 571KB / 0.4s（服务端已过滤，193 条）。小 26 倍、快 19 倍。
  - 字段与旧接口逐字段一致（67 个），`classifyListing` 需要的报价/延迟/成功率/缓存价全在。
  - **保留旧接口回退**：新接口失败（404/权限变化）自动降级到 `/api/marketplace/channels`。
  - `parseCandidates` 兼容新接口的扁平 `data.items[]` 结构（原来只认 `channel[].listings[]`）。
- **只刷 DSH 实际用过的模型**：后台刷新的模型清单从「已缓存表的模型」改为
  `knownRoutes ∪ prewarmRoutes ∪ owned ∪ allChannels` 并集（只有真实请求过/配置过/固定过/缓存过的模型）。站点上新冒出来、DSH 没添加的模型永远不下载。
- **刷新频率 30min → 1h**：`channelsRefreshMs` 默认 3600000；`channelCacheTtlMs` 默认 3300000（55 分钟）；`channelsTimeoutMs` 默认 30000（新接口够快）。`QUOTE_MAX_AGE_MS` 60min 不变。
- **移除 `fxCnyPerUsd` 配置项**：汇率直接从 listing 的 `realtime_ratio_exchange_rate` 取（站点实时支付汇率，实测 6.6757），取不到时用内置兜底 7.2。设置页对应输入框已删除，配置覆盖层也清掉了这个键。
- `selectionKey` 版本 3→4（配置结构变了，让旧缓存失效重拉）。
- 实测（真实站点）：新接口拉表 1.62s / 71 家（原 25.7s），缓存命中 0ms，真实切换 1.20s 成功 pin ch=5697。
- 测试：self-test 127 项、node --test 41 项全绿，编码检查干净。

## 0.7.4 每次换商独立计时 + 上下文窗口下限

- **首块预算不再整轮共用**：去掉 `totalDeadline`，改成每次尝试各算各的。原商家连同它的同路重试共用一笔 `firstResponseTimeoutMs`（默认 30 秒，到点才换商）；每换到一家新商家重新计一笔 `firstResponseBudgetMs`。设置页把「换到新商家后等首块的上限」从 180 秒改成 60 秒，就是每家新商家最多等 60 秒，不会因为前一家慢就把后面的机会吃光。
- **控制面改用独立超时**：向站点确认固定商家的往返走 `controlTimeoutMs`（独立计时，下限 200 毫秒），既不吃首块预算，超时也只表示这次不换商（`A6_SWITCH_TIMEOUT`），不再让整个请求失败。
- **新增 `minContextWindowTokens`**（默认 `0`，不过滤）：设成 300000 就过滤明显放不下长上下文的商家。站点接口没有窗口字段，因此只认有证据的来源——商家描述里自述的「1M上下文 / 500k context / 25万上下文 / 上下文 128K」，或上游报错里直说的 `maximum context length is N`（本地保留 7 天）。两者都有取较小值；**无证据的商家一律保留**，不按猜测淘汰。设置页商家表新增「上下文」列区分声明值、实测值与未知。
- **新增 `parseContextCapacity`**：只接受上游明确写出的窗口上限。不用 DSH 自己的压缩报错反推，因为那个阈值本来就是按模型窗口减预留算出来的，会把模型的窗口当成商家的窗口。
- 回归：`scripts/guard-test.mjs` 三条依赖共享预算的旧测试改为验证独立计时（19 项全过）；`scripts/self-test.mjs` 新增 14 项窗口解析与过滤断言（127 项全过）；`routing-test` 5 项、`delivery-test` 16 项、编码检查均通过。

## 0.7.3 限制访问提示改为可换商重试

- 识别到占位响应 ID 后，先扣住“临时限制访问”的提示正文；finish 确认是占位错误时丢弃这段文字并按可恢复错误处理，不再冒充成功回答，也不会把错误文案显示给用户。
- 这类错误即使已出现正文也允许换商家；跳过同商家重试，直接切换到下一个候选。普通错误在已输出正文后仍不重播，避免重复交付。
- 新增回归：占位错误触发换商且提示文案不外泄；普通响应 ID 正常交付。

## 0.7.2 识别上游限制访问占位响应

- 将实际会话中确认的 responseId `resp_freeipblk00000000000000000` 从正常 stop 转为 `A6_UPSTREAM_ACCESS_RESTRICTED`，不再记为成功。
- 只匹配该明确标记，不按普通回答的关键词判错。标记在 finish 才出现，已交付内容后不重播；未验证限制来源或换商能否解决。

## 0.7.1 直连优先，失败自动切代理

- **新增 `connectionMode`**（默认 `direct-first`）：先直连，直连在 `directProbeMs`（默认 1500ms）内连不上就自动切代理。可选 `proxy-first` / `direct-only` / `proxy-only`。
  - 直连给短探活超时，避免每次都等 10~20 秒才切代理；连得上就一直走直连，不碰代理。
  - HTTP 4xx/5xx 是站点真的回了，不算「连不上」，不会绕代理。
  - 修了 `viaProxy` 闭包引用了未声明的 `proxyUrl` 变量（会让所有代理请求 0 秒失败并被包装成 `A6_NETWORK`）。
- 设置页新增「连接方式」下拉与「直连探活超时」字段；`lib/overrides.js` 同步加入白名单。
- 实测：`proxy-only` 1.21s OK；`direct-first` 2.38s OK（1.5s 探活失败后切代理）。
- 修复后的全量测试：self-test 108 项、node --test 38 项全绿，编码检查干净。

## 0.7.0 代理支持 + 切换不再现场拉表

这一版解决「网页明明能打开，插件却一直失败」的根本原因。

- **新增 `proxyUrl`**：A6API 的域名（`main.apisnode.cc`）解析到 **172.80.127.x 私有地址段**，直连必然超时，浏览器能打开是因为走了系统代理。Node 的 fetch 不读系统代理，所以之前所有控制面请求都在连一个够不着的私网 IP。
  - 用 Node 内置 `http`/`https` 手写 CONNECT 隧道（不依赖 undici，DSH 的 Node 里 import 不到它）。
  - **CONNECT 之后必须手动 `tls.connect`**：直接把裸 socket 交给 `https.Agent.createConnection`，Agent 会认为「已是 TLS 会话」而跳过握手，明文发到 443 上，边缘节点回 `HTTP 400 Domain Not Configured`——看起来像域名没配，实际是没加密。
  - 隧道串行化：本地代理解析（verge-mihomo）在同时开多条隧道时会掐掉新连接，25 MB 的表和订阅列表并发会互相搞死。
- **补全 `proxyUrl` 透传**：`pinChannel` / `unpinChannel` / `tokenPlainKey` 三个函数之前没带这个参数，导致「查 pin 正常、写 pin 必然失败」。
- **切换只读缓存，绝不现场拉表**：商家表实测 25 MB、15~60 秒。现在 `pickCachedCandidates` 只读本地缓存（毫秒级），表由新增的 `channelsRefreshMs`（默认 30 分钟）后台刷新。
- **新增 `channelsTimeoutMs`**（默认 90 秒）：商家表专用超时，不再和「查 pin」那种几百字节的请求共用 `controlTimeoutMs`（20 秒）。
- `planSwitch` 的整体兜底超时改为 `controlTimeoutMs + channelsTimeoutMs`，只防挂死，不再误伤。
- 实测（真实站点）：预热商家表 25.7s / 73 家 → 切换 **5.81s 成功，pin 到 ch228**。

## 0.6.7 控制面不可用时降级，不再让整轮对话失败

站点整体挂掉（TCP 通、HTTP 全超时）时，插件原本每轮都去试一次切换、失败锁 15 秒、下一轮再试，失败次数一路堆到 36，最后抛 `A6_ROUTE_NOT_READY` 让整轮对话失败。用户看到的就是「处理失败 · 控制面处于冷却期」反复出现。

- **新增控制面熔断**：连续失败超过 `controlUnavailableMs`（默认 **2 分钟**）后整体放弃，不再打扰控制面，直接把请求交给平台默认路由跑完。`0` 关闭（旧行为）。
- **新增低频探活**：降级期间每 `controlProbeMs`（默认 30 秒）只读探测一次，站点一活过来立刻恢复智能选商，并记 `control-recovered` 事件。
- **四处放行**（原本都抛 `A6_ROUTE_NOT_READY`）：
  - `planSwitch` 熔断短路带 `unavailable` 标记，不再去试备用路由；
  - `beginRequest` 遇到 `unavailable` 只记 `control-degraded` 事件并放行；
  - `ensurePlatform` 清理固定商家失败时，控制面不可用就放行（残留 pin 交给平台路由处理）；
  - `restoringAll` / `restorePending` 在控制面不可用时不再拦请求。
- 冷却期本身也参与熔断判定（冷却只表示「别立刻重试」，熔断才是「整体放弃」）。
- 实测（死站）：第 1 次 10.6 秒超时 → 第 2 次熔断 → 入口 **2 毫秒**返回放行，不再抛错。

## 0.6.6 按官网真实账单校准

- **修一个静默失效的 bug**：`normalizeWorkload` 不是幂等的——它读配置键 `unmeasuredMerchantCacheHitRate`，却输出短名 `unmeasuredCacheHitRate`，而 `priceModel` 内部会再洗一次，第二次就读不到，把商家缓存假设**静默清成 0**。后果是所有商家都被按「完全无缓存」估价，真实成本高估数倍，且没有任何报错。现在两套键名都认，`outputToInput` 同理。
- **新增 `officialPriceOverride`**：官网基准价（元/百万 token，`{input, output, cacheRead}`）。实测站点返回的 `official_price` 比 DeepSeek 官网真实账单低一个数量级（站点 ¥0.15 输入 vs 账单折算 ¥1.0 量级），拿站点价当分母会让所有商家都显得贵、门槛误杀合格商家。填了就替换分母，留空仍用站点价。
- 覆盖值按商家那条报文的单位解释，不篡改 `pricing_currency` / `pricing_unit`，避免 `priceBasis` 判币种冲突。
- 实测影响（193 条 listing，官网基准改用真实账单校准后）：成本超线淘汰从 8 家降到 **1 家**，真实成本回到 0.22~0.83 的合理区间。

## 0.6.5 选商口径三项修正

- **价格门槛改用商家自己的真实成本**：以前用「官网同等命中率」判门槛，会放进来「标价便宜、缓存读价极低、实际几乎不命中」的商家（实测案例：input 0.44 倍看着达标，按实测 15% 命中率算是官网的 2.59 倍）。现在有本机实测命中率就按真实成本判；**还没实测过的商家仍按标价倍率判**，不会被 `unmeasuredMerchantCacheHitRate=0` 一次打死。
- **p50 退出打分，只做入选门槛**：`hardP50Ms` 与「取较快一半」继续用 p50，`rankCandidates` 不再读 p50。以前 p50 既筛又算分，等于对历史慢的商家罚两次，还会让「历史上一直很快、此刻很慢」的商家占到不该有的延迟分。
- **延迟得分改用站点「延迟」列**：新增 `siteLatencyOf()`，优先取 listing 的 `last_test_response_ms`（站点最近一次真实响应耗时），没测过才退回 p50 并标记 `p50-fallback`；本机首块实测够 2 个样本时用实测覆盖，标记 `measured-first-block`。状态页新增「打分用延迟」一行，能看出这个数是站点实测、p50 兜底还是本机实测。
- 顺带修掉一个旧 bug：`classifyListing` 过去总把 `unmeasuredMerchantCacheHitRate` 当成实测值传给 `priceModel`，使 `merchantCacheHitMeasured` 误报为 true。现在命中率是三态（实测 / 配置写死 / 未测），未测时交给 `priceModel` 自己兜底。
- 实测影响（193 条 listing、本机 6 家已有实测）：门槛从「全部放行」变成淘汰 66 家成本超线；channel 4137 由第 1 名变为淘汰，7074 由第 8 名升到第 3 名。

## 0.6.4 接管站点已有的固定商家

- 新增 `takeOverExistingPin`（设置页「2 · 商家筛选与打分」→「接管站点已有的固定商家」，默认关闭）。关闭时行为与 0.6.3 一致：站点上出现非本插件设置的固定商家就保留它，本次选商以 `A6_ROUTE_NOT_READY` 结束。
- 开启后：先按价格与质量门槛选候选。选出更合适的商家 → 解除外部固定、改绑候选，失败则把原固定按原 `fallback_to_smart_routing` 还原，并记 `pin-takeover` / `pin-takeover-rollback` 事件；原来那家就是最优 → 只借用（`adopt`），不改站点设置，也不写归属记录，因此空闲时不会替它 unpin。
- 新增事件 `pin-preserved`（保留外部固定时记下渠道与原因）、`pin-adopted`。
- 注意：被解除的外部固定不会在插件空闲后自动恢复，这是接管的代价。

## 0.6.3 设置页更新

- 切换与等待新增：原路首块等待（默认30秒，1～180）、首块总预算（默认180秒，1～180）、输出后停顿（默认30秒，1～600）、原路快速失败重试（0或1次）。保存后对后续请求生效。
- 解释输入单价额外门槛和最少站点样本数；删除无参数排序分组及已不参与切换的旧降级、去重设置。

# 0.6.2 发布说明

- 有效首块总预算从 60 秒提高到 180 秒，包含原路重试、换商及新商家响应。原路 30 秒换商触发和首块后的停顿规则保持不变。

# 0.6.1 发布说明

- 启动和手动恢复平台默认：清除受管令牌下全部模型固定记录并回查，保留其他令牌。失败显示恢复中并后台重试。
- 手动智能路由改为按新请求固定模型，不再提前绑定全部已知模型。
- 启动确认失败返回明确的 A6_ROUTE_NOT_READY。设置页增加等待模型新请求状态。
- 38 项测试通过，包含 63 项集成断言；真实账户曾完成受管令牌 7→0 解绑，其他令牌 4→4 保留。尚未验证真实模型响应速度。

## 0.6.0 发布说明

- 新启动的 DSH 默认交给平台选路，健康请求直接发出。自动接管跟踪所有受管会话，空闲后释放插件持有的固定商家。
- 手动智能路由对当前 DSH 进程生效，设置页可查看各路由的商家、价格、缓存率来源和历史 P50，并可手动恢复平台路由。
- 从发起模型流开始计算首块有效响应。30 秒无进展触发切换，原路重试、切换和等待新商家共享 60 秒首块预算。已产生有效内容时保留输出。
- 候选先过价格和质量门槛，再从历史 P50 最低的一半中选择商家。格式异常留下本地证据，供用户自行判断和举报。

## 0.5.1 发布说明

- 固定商家请求携带 `fallbackToSmartRouting`。开启时允许站点在固定商家不可用时自行选路；只有能确认固定渠道的用量才归入该渠道。
- 已输出内容的请求遇到可恢复故障时，本轮报告错误。默认对可识别的固定渠道记录 `channel-quarantined`，后续选商在隔离期内排除该渠道。`postContentBadTtlMs` 默认 30 分钟，到期后该渠道可重新参与筛选。
- `events.jsonl` 中的 `boot` 事件记录 `version`、预热路由数量 `prewarmRoutes` 和站点智能兜底开关 `fallbackToSmartRouting`。核验安装时，查看最近一次 `boot` 的 `version` 是否为 `0.5.1`。
