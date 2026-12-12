/**
 * 回归测试：控制面「连得上但回了不能用」必须降级，而不是把每一轮对话都判死。
 *
 * 对应 0.11.4 的真实事故：
 *   apex 域名退化成停靠页 → `listPins` 拿到 200 + HTML → A6_BAD_JSON
 *   → `ensurePlatform` 的 catch 里 `controlDeadFor()` 为 false
 *   → 每次都抛 A6_ROUTE_NOT_READY，熔断永不触发
 *   → 用户每一轮都失败，持续两周，日志里只有同一句中文。
 *
 * 这里锁住三件事：
 *   1. 这类错误必须被识别为「控制面不可用」（controlUnusableError）
 *   2. 识别之后必须放行平台默认路由（beginRequest 不抛错）
 *   3. 事件日志里必须带上可执行的 hint，而不是只有一句「待恢复」
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { createSwitcher } from '../lib/switcher.js';
import { normalizeConfig } from '../lib/config.js';

/** 最小 store：switcher 只用到这几个方法，全部内存实现。 */
function makeStore() {
  const events = [];
  const tokens = new Map();
  return {
    events,
    getToken: (site, provider) => tokens.get(`${site}|${provider}`) || null,
    setToken: (site, provider, value) => tokens.set(`${site}|${provider}`, { ...value, at: Date.now() }),
    setOwnedPin() {},
    ownedPins() { return {}; },
    logEvent(event) { events.push(event); },
    allowSwitch() { return true; },
    noteSwitch() {},
    noteBadChannel() {},
    badChannels() { return {}; },
    channelStats() { return {}; },
    noteUsage() { return null; },
    getChannels() { return null; },
    setChannels() {},
    allChannels() { return []; },
    usageRates() { return {}; },
    contextWindows() { return {}; },
    snapshot() { return {}; },
  };
}

const STATIC_PAGE = '<html><head><link rel="icon" href="data:;"></head><body><script src="//evil.test/a.js"></script></body></html>';

function makeSwitcher({ reply, overrides = {}, baseURL = 'https://ok.test' } = {}) {
  const store = makeStore();
  const cfg = normalizeConfig({
    enabled: true,
    providerPattern: '^a6api',
    defaultControlBase: baseURL,
    accessToken: 'token-for-test',
    userId: '35386',
    credentialSources: [],
    providerOverrides: { 'a6api-a6-1': { tokenId: 163420 } },
    controlUnavailableMs: 120000,
    controlProbeMs: 600000,
    ...overrides,
  });
  const switcher = createSwitcher({
    cfg,
    store,
    // 真实运行时 baseURL 解析器返回的就是 provider 配置里的地址，
    // 这里保持一致，否则控制面会被推成另一个主机、凭据对不上，测的就不是目标路径了。
    resolver: { baseURL: () => cfg.defaultControlBase },
    log: () => {},
    routing: () => ({ sites: {}, bad: {} }),
  });
  return { switcher, store, cfg };
}

test('控制面返回 HTML：放行平台默认路由，不抛 A6_ROUTE_NOT_READY', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });

  globalThis.fetch = async (url) => {
    const path = new URL(url).pathname;
    if (path === '/api/marketplace/pins') return new Response(STATIC_PAGE, { status: 200 });
    if (path === '/api/token/') return new Response(JSON.stringify({ data: { items: [] } }), { status: 200 });
    return new Response('{}', { status: 200 });
  };

  const { switcher, store } = makeSwitcher();
  t.after(() => switcher.dispose());

  const outcome = await switcher.beginRequest('a6api-a6-1', 'deepseek-v4.1-flash-1017')
    .then((release) => { if (typeof release === 'function') release(); return 'released'; },
      (error) => `threw:${error.code}`);

  assert.equal(outcome, 'released', '控制面不可用时必须放行，而不是让整轮请求失败');

  const unusable = store.events.find(e => e.type === 'control-unusable');
  assert.ok(unusable, '必须记一条 control-unusable 事件');
  assert.equal(unusable.code, 'A6_BAD_JSON');
  assert.equal(unusable.severity, 'fatal', 'A6_BAD_JSON 是致命配置问题，不能标成 degraded');
  assert.ok(unusable.hint && unusable.hint.length > 10, '事件里必须带可执行的 hint');
  assert.match(unusable.hint, /\/api\/status/, 'hint 要告诉用户去验证哪个端点');

  const degraded = store.events.find(e => e.type === 'control-degraded');
  assert.ok(degraded, '必须记一条 control-degraded，说明本轮已降级');
  assert.match(degraded.reason, /放行平台默认路由/);
});

test('控制面返回 HTML：连续请求都放行，不因残留失败状态反复拦人', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });

  let calls = 0;
  globalThis.fetch = async () => { calls += 1; return new Response(STATIC_PAGE, { status: 200 }); };

  const { switcher } = makeSwitcher();
  t.after(() => switcher.dispose());

  for (let i = 0; i < 3; i += 1) {
    const outcome = await switcher.beginRequest('a6api-a6-1', 'm1')
      .then((release) => { if (typeof release === 'function') release(); return 'released'; },
        (error) => `threw:${error.code}`);
    assert.equal(outcome, 'released', `第 ${i + 1} 次请求也应放行`);
  }
});

test('真正的连不上（A6_NETWORK）同样降级，且诊断指向网络而非商家', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });

  globalThis.fetch = async () => {
    const error = new TypeError('fetch failed');
    error.cause = Object.assign(new Error('connect timeout'), { code: 'UND_ERR_CONNECT_TIMEOUT' });
    throw error;
  };

  const { switcher, store } = makeSwitcher();
  t.after(() => switcher.dispose());

  const outcome = await switcher.beginRequest('a6api-a6-1', 'm1')
    .then((release) => { if (typeof release === 'function') release(); return 'released'; },
      (error) => `threw:${error.code}`);
  assert.equal(outcome, 'released');

  const unusable = store.events.find(e => e.type === 'control-unusable');
  assert.ok(unusable);
  assert.equal(unusable.code, 'A6_NETWORK');
  assert.match(unusable.hint, /curl -sS/);
});

test('控制面正常时不受影响：清账成功、无诊断事件', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });

  const pins = [];
  globalThis.fetch = async (url, options = {}) => {
    const path = new URL(url).pathname;
    if (path === '/api/marketplace/pins' && (!options.method || options.method === 'GET')) {
      return new Response(JSON.stringify({ success: true, data: pins }), { status: 200 });
    }
    return new Response(JSON.stringify({ success: true, data: {} }), { status: 200 });
  };

  const { switcher, store } = makeSwitcher({ overrides: { defaultControlBase: 'https://ok.test' } });
  t.after(() => switcher.dispose());

  const outcome = await switcher.beginRequest('a6api-a6-1', 'm1')
    .then((release) => { if (typeof release === 'function') release(); return 'released'; },
      (error) => `threw:${error.code}`);
  assert.equal(outcome, 'released');
  assert.equal(store.events.filter(e => e.type === 'control-unusable').length, 0);
});

test('商家记录清不干净（控制面正常）仍然拦下，但不误判成控制面挂了', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });

  // pins 永远返回同一条：unpin 后还在 → 走「清不掉」分支，这是商家/站点状态问题。
  globalThis.fetch = async (url) => {
    const path = new URL(url).pathname;
    if (path === '/api/marketplace/pins') {
      return new Response(JSON.stringify({
        success: true,
        data: [{ token_id: 163420, model_name: 'm1', channel_id: 42 }],
      }), { status: 200 });
    }
    return new Response(JSON.stringify({ success: true }), { status: 200 });
  };

  const { switcher } = makeSwitcher({ overrides: { defaultControlBase: 'https://ok.test' } });
  t.after(() => switcher.dispose());

  const outcome = await switcher.beginRequest('a6api-a6-1', 'm1')
    .then((release) => { if (typeof release === 'function') release(); return 'released'; },
      (error) => `threw:${error.code}`);
  assert.equal(outcome, 'threw:A6_ROUTE_NOT_READY', '清不干净时应拦下，避免带着残留固定商家跑错商家');
});
