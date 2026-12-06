/**
 * 状态层：派生价格字段不允许落盘。
 *
 * 真实故障（2026-12-06）：官网价公式改了、插件也重启了，界面还是显示旧值 ¥0.378。
 * 根因是 state.json 的候选缓存里**存着**旧公式算好的 `officialCnyPerMillion`，
 * 展示路径直接读缓存、不重算。代码再新，也敌不过磁盘上那份旧数字。
 *
 * 这组测试守的是「缓存只存事实、价格一律现算」这条边界。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStore } from '../lib/state.js';

const DERIVED = [
  'officialCnyPerMillion',
  'merchantRealCnyPerMillion',
  'officialPriceSource',
  'officialDiscount',
  'officialListedCnyPerMillion',
];

function makeHome(seedChannels) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'a6-state-'));
  const dir = path.join(home, 'a6-failover');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({
    version: 5,
    channels: seedChannels,
    tokens: {}, routes: {}, usage: {}, outcomes: {}, contextLimits: {}, pins: {}, bad: {}, switches: [],
  }), 'utf8');
  return { home, dir };
}

// 真实缓存里那条 flash 候选（含旧公式算好的价）
function legacyCandidate(overrides = {}) {
  return {
    channelId: 7356,
    officialCnyPerMillion: 0.37822302000000013,
    merchantRealCnyPerMillion: 0.001,
    officialPriceSource: 'calibrated',
    officialDiscount: 0.5984423014544134,
    officialListedCnyPerMillion: 0.08206074450738221,
    officialInputMicros: 300000,
    officialCacheReadMicros: 6000,
    officialOutputMicros: 1200000,
    inputMicros: 1200,
    cacheReadMicros: 24,
    outputMicros: 4800,
    currencyFx: 6.6706,
    ratio: 0.004,
    effRatio: 0.004,
    cnyPerMillion: 0.000196,
    score: 0.9,
    ...overrides,
  };
}

const KEY = 'https://a6api.vip|deepseek-v4.1-flash';

test('加载旧 state 时抹掉派生价格字段', () => {
  const { home, dir } = makeHome({ [KEY]: { at: Date.now(), candidates: [legacyCandidate()] } });
  try {
    const store = createStore({ dshHome: home, logEvents: false });
    const candidate = store.getChannels('https://a6api.vip', 'deepseek-v4.1-flash').candidates[0];
    for (const field of DERIVED) {
      assert.equal(Object.hasOwn(candidate, field), false, `${field} 不该留在内存里`);
    }
    // 事实字段必须保留，否则展示时算不出价格
    assert.equal(candidate.officialInputMicros, 300000);
    assert.equal(candidate.officialCacheReadMicros, 6000);
    assert.equal(candidate.officialOutputMicros, 1200000);
    assert.equal(candidate.currencyFx, 6.6706);
    assert.equal(candidate.channelId, 7356);

    // 落盘后磁盘上也不该再有（否则下次启动又读回旧值）
    store.flush?.();
    const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
    const diskCandidate = onDisk.channels[KEY].candidates[0];
    for (const field of DERIVED) {
      assert.equal(Object.hasOwn(diskCandidate, field), false, `磁盘上不该留 ${field}`);
    }
    assert.equal(diskCandidate.officialInputMicros, 300000);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('写入新候选时也不落派生价格', () => {
  const { home, dir } = makeHome({});
  try {
    const store = createStore({ dshHome: home, logEvents: false });
    // 故意塞一个带派生字段的完整候选（模拟某个调用方偷懒没走 trimCandidates）
    store.setChannels('https://a6api.vip', 'deepseek-v4.1-flash', [legacyCandidate()]);
    store.flush?.();

    const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
    const saved = onDisk.channels[KEY].candidates[0];
    for (const field of DERIVED) {
      assert.equal(Object.hasOwn(saved, field), false, `${field} 不该被写进 state`);
    }
    assert.equal(saved.officialInputMicros, 300000);
    assert.equal(saved.currencyFx, 6.6706);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('清理不误伤别的字段：评分/延迟/命中率照旧保留', () => {
  const candidate = legacyCandidate({
    p50Ms: 7486, siteLatencyMs: 3200, tokensPerSecond: 55.5, cacheRate24h: 0.6858,
    successRate: 0.99, sampleCount: 12, cacheSamples: 8,
  });
  const { home } = makeHome({ [KEY]: { at: Date.now(), candidates: [candidate] } });
  try {
    const store = createStore({ dshHome: home, logEvents: false });
    const saved = store.getChannels('https://a6api.vip', 'deepseek-v4.1-flash').candidates[0];
    assert.equal(saved.p50Ms, 7486);
    assert.equal(saved.siteLatencyMs, 3200);
    assert.equal(saved.tokensPerSecond, 55.5);
    assert.equal(saved.cacheRate24h, 0.6858);
    assert.equal(saved.successRate, 0.99);
    assert.equal(saved.sampleCount, 12);
    assert.equal(saved.cacheSamples, 8);
    assert.equal(saved.ratio, 0.004);
    assert.equal(saved.score, 0.9);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('空缓存/畸形候选不炸', () => {
  const { home } = makeHome({
    [KEY]: { at: Date.now(), candidates: [null, undefined, {}, { channelId: 1, officialInputMicros: 300000 }] },
    'https://a6api.vip|broken': { at: Date.now(), candidates: 'not-an-array' },
  });
  try {
    const store = createStore({ dshHome: home, logEvents: false });
    const row = store.getChannels('https://a6api.vip', 'deepseek-v4.1-flash');
    assert.ok(Array.isArray(row.candidates));
    // 有原始单价的保留，没有的保持原样
    assert.equal(row.candidates[3].officialInputMicros, 300000);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
