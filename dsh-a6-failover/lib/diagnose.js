/**
 * 故障诊断：把底层错误翻译成「发生了什么 + 该怎么办」。
 *
 * 为什么单独一个模块：这件事只在出错时才跑，但一旦出错就是用户唯一能看见的信息。
 * 0.11.4 的真实教训——控制面域名退化成停靠页时，`A6_BAD_JSON` 被 `ensurePlatform`
 * 当成「控制面还活着」，熔断永不触发，每一轮对话都抛同一句
 * 「平台默认路由待恢复：尚未确认该令牌全部模型已解除固定商家」，
 * 用户看了两周也猜不到真正的原因是域名不对。
 * 所以这里的目标不是「把错误说清楚」，而是「说清楚该改哪个配置项」。
 *
 * 约定：diagnose* 全部是纯函数，不碰网络、不读文件，便于 node --test 直接喂假数据。
 */

/**
 * 连接层错误码。fetch 的 `error.cause.code` 是 undici 的错误码，
 * Node 原生 socket 用的是 errno 风格的大写码，两套都收。
 */
const CONNECT_CODES = new Set([
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_CLOSED', 'UND_ERR_CONNECT', 'UND_ERR_DESTROYED',
  'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH',
  'ENETUNREACH', 'EPIPE', 'CERT_HAS_EXPIRED', 'ERR_TLS_CERT_ALTNAME_INVALID', 'DEPTH_ZERO_SELF_SIGNED_CERT',
  'NETWORK', 'TIMEOUT',
]);

/** 这个码是不是「连不上」，而不是「连上了但对方回错」。 */
export function isConnectFailure(code) {
  return CONNECT_CODES.has(String(code || '').trim().toUpperCase());
}

/** 从任意错误对象里把最底层的错误码挖出来（fetch 的 cause 常常套两层）。 */
export function deepCode(error, depth = 0) {
  if (!error || depth > 4) return '';
  const direct = String(error.code || error.failure?.code || '').trim();
  if (direct) return direct.toUpperCase();
  const nested = error.cause || error.failure?.cause || error.response?.data;
  const fromCause = deepCode(nested, depth + 1);
  if (fromCause) return fromCause;
  // fetch 只给一句 "fetch failed"，真正的码在 cause 里；再退一步看 message。
  // 字符类必须含下划线：EAI_AGAIN / ERR_TLS_CERT_ALTNAME_INVALID 都带下划线。
  const match = /(UND_ERR_[A-Z_]+|E[A-Z][A-Z0-9_]{1,30}|ERR_[A-Z_]+)/.exec(String(error.message || ''));
  return match ? match[1] : '';
}

function hostOf(value) {
  try { return new URL(String(value || '').trim()).host; } catch { return String(value || ''); }
}

/**
 * 控制面失败诊断。
 *
 * @param {Error & { code?: string, status?: number, cause?: any }} error
 * @param {{ controlBase?: string, proxyUrl?: string, connectionMode?: string }} site
 * @returns {{ code: string, title: string, cause: string, solution: string, severity: 'fatal'|'degraded' }}
 */
export function diagnoseControlFailure(error, site = {}) {
  const raw = String(error?.code || diagnoseControlFailure._fallbackCode(error) || 'A6_CONTROL');
  const status = Number(error?.status || 0);
  const host = hostOf(site.controlBase);
  const proxy = String(site.proxyUrl || '').trim();
  const underlying = deepCode(error?.cause) || deepCode(error);
  const proxied = proxy ? `已配置代理 ${proxy}` : '当前没有配置代理';

  switch (raw) {
    case 'A6_CONTROL_ORIGIN':
      return {
        code: raw, severity: 'fatal',
        title: '控制面地址不是合法的 HTTPS 站点',
        cause: `defaultControlBase = ${site.controlBase || '（空）'}，但它必须是纯 https 源（不能带路径、查询串或账号密码）。`,
        solution: '在设置页把「控制面」填成只有一个主机名的地址，例如 https://api.example.com。',
      };
    case 'A6_NETWORK': {
      const probe = `curl -sS -m 8 ${site.controlBase || `https://${host}`}/api/status`;
      return {
        code: raw, severity: 'fatal',
        title: `连不上控制面 ${host}`,
        cause: underlying
          ? `底层错误 ${underlying}：${host} 被解析到了连不通的地址，或本机网络出不去。`
          : `请求 ${host} 没有拿到任何响应（DNS 失败 / TCP 超时 / TLS 握手失败）。`,
        solution: `${proxied}。先确认本机能直连：${probe}。`
          + '直连超时说明该域名在本机被解析到了不可达地址（域名被停、CDN 节点故障或 DNS 污染），'
          + '要么换一个能直连的站点入口，要么把「代理」填上（如 http://127.0.0.1:7897）并确认代理本身可用。',
      };
    }
    case 'A6_PROXY':
    case 'A6_PROXY_TIMEOUT':
      return {
        code: raw, severity: 'fatal',
        title: '本地代理连接失败',
        cause: `${proxied}，但代理没能建立到 ${host} 的 CONNECT 隧道（${underlying || error?.message || '连接被拒或超时'}）。`,
        solution: '确认代理软件正在运行且监听该端口；若代理需要认证，地址要写成 http://user:pass@host:port。也可以先把代理清空，改成直连试试。',
      };
    case 'A6_BAD_JSON':
      return {
        code: raw, severity: 'fatal',
        title: `${host} 返回的不是控制台接口数据`,
        cause: `请求 ${site.controlBase}/api/marketplace/pins 拿到了 HTTP ${status || 200}，但响应体不是 JSON。`
          + '这通常意味着该地址已经不是控制台后端：可能是域名被停了只留一个静态页、被劫持插入脚本，'
          + '或者你填的是站点首页而不是控制台所在的主机。',
        solution: `在浏览器打开 ${site.controlBase}/api/status，正常应返回一段 JSON（含 data 字段）。`
          + '如果返回的是 HTML 页面，说明这个地址不是控制台，请换成站点控制台所在的域名'
          + '（多为 api.<站点域>，或站点主域名本身，取决于部署）；'
          + '同时检查该域名是否已换过入口——控制台能正常登录不代表这个主机名还提供 API。',
      };
    case 'A6_REJECTED':
      return {
        code: raw, severity: 'fatal',
        title: '控制台拒绝了这次请求',
        cause: `控制面返回 success=false（HTTP ${status || 200}）。多半是凭据失效，或该账号没有市场/固定商家的权限。`,
        solution: '到设置页重新填「访问令牌」和「用户 ID」（在站点「令牌/个人设置」里取），保存后刷新商家表确认。',
      };
    case 'A6_HTTP':
      if (status === 401 || status === 403) {
        return {
          code: raw, severity: 'fatal',
          title: `控制台鉴权失败（HTTP ${status}）`,
          cause: '访问令牌无效、过期，或用户 ID 与控制台账号不匹配。',
          solution: '重新填写访问令牌与用户 ID；如果站点改过令牌，旧的会立即失效。',
        };
      }
      if (status === 404) {
        return {
          code: raw, severity: 'fatal',
          title: `控制台没有这个接口（HTTP 404）`,
          cause: `${site.controlBase} 上没有 /api/marketplace/pins。可能这个站点不是 new-api 系控制台，或者版本太旧没有商家市场。`,
          solution: '确认站点控制台里有「商家市场 / 固定商家」页面；没有该功能则本插件不适用，改用平台默认路由。',
        };
      }
      if (status === 429) {
        return {
          code: raw, severity: 'degraded',
          title: `控制台限流（HTTP 429）`,
          cause: '控制面请求太频繁，被站点限流。',
          solution: '把「控制面超时」调大、减少商家表刷新频率，稍等几分钟再试。',
        };
      }
      return {
        code: raw, severity: 'degraded',
        title: `控制面返回 HTTP ${status || '错误'}`,
        cause: `请求 ${host} 被拒绝或服务端出错。`,
        solution: '稍后重试；持续出现请打开站点控制台确认服务是否正常。',
      };
    case 'A6_TOO_LARGE':
      return {
        code: raw, severity: 'fatal',
        title: '控制面响应异常大',
        cause: '接口返回的体积远超正常 JSON 响应，多半是打到了别的服务（例如整站首页或下载页）。',
        solution: `确认 ${site.controlBase}/api/status 返回的是 JSON；不是的话控制面地址填错了。`,
      };
    case 'A6_BAD_PINS':
      return {
        code: raw, severity: 'fatal',
        title: '固定商家列表格式不符合预期',
        cause: '接口返回了 JSON，但 data 不是数组。站点版本可能与本插件不兼容。',
        solution: '在浏览器打开 /api/marketplace/pins 看返回结构；结构不同说明站点改过接口，需要更新插件。',
      };
    case 'A6_TOKEN_UNRESOLVED':
      return {
        code: raw, severity: 'fatal',
        title: '无法确定这个 provider 对应哪个令牌',
        cause: `站点上有多个令牌，插件没能在其中唯一定位到 ${host} 的令牌。`,
        solution: '在 providerOverrides 里给该 provider 显式指定 tokenId，或把访问令牌填成该令牌的 key 以便比对。',
      };
    default:
      return {
        code: raw, severity: 'degraded',
        title: '控制面操作失败',
        cause: String(error?.message || '未提供原因'),
        solution: `检查 ${site.controlBase} 是否可访问、凭据是否有效；详细请求日志见 $DSH_HOME/a6-failover/events.jsonl。`,
      };
  }
}
/** 允许在没有 error.code 时回退到 message 判断（a6.js 之外抛出的普通 Error）。 */
diagnoseControlFailure._fallbackCode = (error) => {
  const text = String(error?.message || '');
  if (/无效 JSON/.test(text)) return 'A6_BAD_JSON';
  if (/网络失败|fetch failed/i.test(text)) return 'A6_NETWORK';
  return '';
};

/**
 * 数据面（模型请求）失败诊断。
 *
 * 这一层的价值在于区分「商家坏了」和「你根本连不上站点」——
 * 后者换一百次商家也没用，而且站点侧一条日志都不会有。
 *
 * @param {{ code?: string, status?: number, message?: string, cause?: any }} failure
 * @param {{ provider?: string, model?: string, baseURL?: string, proxy?: string }} ctx
 */
export function diagnoseStreamFailure(failure, ctx = {}) {
  const raw = String(failure?.code || '').trim().toUpperCase();
  const underlying = deepCode(failure?.cause) || deepCode(failure);
  const host = hostOf(ctx.baseURL);
  const target = host || ctx.provider || '模型服务';

  if (isConnectFailure(raw) || isConnectFailure(underlying)) {
    const probeUrl = String(ctx.baseURL || `https://${host}`).replace(/\/+$/, '');
    // ctx.probeSummary 由真实探针填（见 lib/probe.js）：没有它，这句话只能猜「大概是 DNS」。
    const probeLine = ctx.probeSummary ? `实测：${ctx.probeSummary}。` : '';
    const advice = (() => {
      if (ctx.probeVerdict === 'reachable') {
        return `实测 TCP 可以建连，说明不是本机出不去，网络到 ${host} 是通的。`
          + `继续查这个主机名是否真的提供 OpenAI 兼容接口：curl -sS -m 8 ${probeUrl}/v1/models`
          + '（返回 404 / HTML 说明 /v1 不在这台主机上；返回 401 说明主机对、但 Key 不属于该站点）。';
      }
      if (ctx.probeVerdict === 'dns-failed') {
        return `实测 DNS 解析不出 ${host} 的地址：域名可能已停用，或本机 DNS 被污染。`
          + '换一个能解析的站点入口，或改用可信 DNS 后重启 DSH。';
      }
      if (ctx.probeVerdict === 'unreachable') {
        return `实测解析出的地址 TCP 连不上：本机到这些地址的网络不通（污染 / 被墙 / 节点故障）。`
          + '换一个能直连的站点入口；或给 DSH 主进程设置 HTTPS_PROXY 环境变量后重启'
          + '（插件里的「代理」只作用于控制面，不影响模型请求）。';
      }
      return `先确认 ${host || 'provider 的 baseURL'} 在命令行能通：curl -sS -m 8 ${probeUrl}/v1/models。`
        + '若直连超时，说明该主机名在本机解析到了不可达地址；换一个能直连的站点入口，'
        + '或给 DSH 主进程设置 HTTPS_PROXY 环境变量后重启（注意：插件里的「代理」只作用于控制面，不影响模型请求）。';
    })();
    return {
      code: raw || underlying, severity: 'fatal', kind: 'network',
      title: `连不上模型服务 ${target}`,
      cause: `请求根本没有到达站点（底层 ${underlying || raw}）：DNS 解析不可达、TCP 被拒或超时。`
        + '这种情况下站点后台不会留下任何调用记录。' + probeLine,
      solution: advice,
      probe: ctx.probeVerdict || '',
    };
  }
  if (raw === 'AUTH' || raw === 'UNAUTHORIZED' || raw === 'INVALID_CREDENTIAL' || failure?.status === 401) {
    return {
      code: raw || 'AUTH', severity: 'fatal', kind: 'credential',
      title: '模型请求鉴权失败',
      cause: 'API Key 无效、过期，或该 key 在这个站点上不存在。',
      solution: '检查环境变量里的 key 与 provider 配置是否对应同一站点；换了站点入口后，key 需要是那个站点签发的。',
    };
  }
  if (raw === 'QUOTA' || raw === 'ACCOUNT_QUOTA' || raw === 'BILLING') {
    return {
      code: raw, severity: 'fatal', kind: 'quota',
      title: '额度不足',
      cause: '该令牌或账号余额不足，站点拒绝服务。',
      solution: '到站点控制台充值，或换一个还有额度的令牌。',
    };
  }
  if (raw === 'MODEL_NOT_FOUND' || raw === 'UNKNOWN_MODEL' || failure?.status === 404) {
    return {
      code: raw, severity: 'fatal', kind: 'model',
      title: `站点上没有模型 ${ctx.model || ''}`.trim(),
      cause: '该站点不提供这个模型名，或你的令牌没有该模型的权限（令牌可能设了模型白名单）。',
      solution: '在站点控制台确认模型名拼写；若令牌有「模型限制」，把该模型加进白名单或解除限制。',
    };
  }
  return null;
}

/**
 * 把诊断拼成给宿主看的一段话。
 *
 * DSH 只显示 error.message，所以「原因 + 怎么办」必须都塞进 message；
 * 保留 code 供界面/日志分类。
 */
export function formatDiagnosis(diagnosis) {
  if (!diagnosis) return '';
  const lines = [`**${diagnosis.title}**`];
  if (diagnosis.cause) lines.push(`原因：${diagnosis.cause}`);
  if (diagnosis.solution) lines.push(`解决：${diagnosis.solution}`);
  return lines.join('\n');
}

/** 给日志用的紧凑形式（events.jsonl 里不应塞大段中文，留关键字段即可）。 */
export function compactDiagnosis(diagnosis) {
  if (!diagnosis) return null;
  return {
    code: diagnosis.code,
    severity: diagnosis.severity,
    kind: diagnosis.kind || 'control',
    title: diagnosis.title,
    hint: diagnosis.solution,
  };
}
