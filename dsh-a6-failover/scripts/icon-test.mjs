/**
 * 设置页图标注册的回归测试。
 *
 * 为什么值得单独测：宿主对图标注册失败**完全静默**——不报错、不提示，
 * 只是回落到内置齿轮。上一版就是这么"改完看起来没问题、实际图标没变"的：
 *   1) 图标注册用了 `a6-failover-icon`，而 section 用 `a6-failover`，
 *      宿主按 `{only: row.id}` 匹配永远命中不了；
 *   2) 图标注册写在 section 的 inject 回调**外面**，section 还没注册就先注册了图标；
 *   3) 把 `only` 当成了注册字段（它其实是渲染时宿主传的调用参数）。
 *
 * 这三条都改完界面才正常，且都没有任何运行时信号，所以只能靠静态断言守住。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const SRC = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8');

test('设置页 id 写成单个常量，section 与图标共用', () => {
  assert.match(SRC, /const SECTION_ID = 'a6-failover';/, '必须有 SECTION_ID 常量');
  // 两处注册都用常量，不允许再有字面量 id
  const sectionReg = /name: 'settings\.section',\s*id: SECTION_ID/;
  const iconReg = /name: 'settings\.section\.icon',\s*id: SECTION_ID/;
  assert.match(SRC, sectionReg, 'settings.section 必须用 SECTION_ID');
  assert.match(SRC, iconReg, 'settings.section.icon 必须用同一个 SECTION_ID');
});

test('不再出现拼错的图标 id', () => {
  // 上一版的 bug：给图标单独起名，导致 only 永远匹配不上
  assert.equal(SRC.includes('a6-failover-icon'), false, "图标 id 不能是 'a6-failover-icon'");
});

test('图标注册嵌套在 settings.section 的 inject 回调内部', () => {
  const sectionInject = SRC.indexOf("ctx.slots.inject('settings.section'");
  const iconInject = SRC.indexOf("ctx.slots.inject('settings.section.icon'");
  assert.ok(sectionInject > 0, 'section 注册必须存在');
  assert.ok(iconInject > sectionInject, '图标注册必须在 section 之后（即嵌套在内）');
});

test('图标注册不写 only 字段', () => {
  const iconInject = SRC.indexOf("ctx.slots.inject('settings.section.icon'");
  assert.ok(iconInject > 0);
  const block = SRC.slice(iconInject, iconInject + 420);
  // only 是渲染参数；写成注册字段不生效，容易让人误以为已经绑定了归属
  assert.equal(/^\s*only:/m.test(block), false, 'register({...}) 里不应出现 only');
});

test('图标内嵌 data URI，不依赖网络', () => {
  assert.match(SRC, /const A6_ICON = 'data:image\/png;base64,[A-Za-z0-9+/=]+'/, '图标必须是内嵌 data URI');
  // 不允许退回远端 URL：A6 域名在私有网段，不走代理加载不出来
  assert.equal(SRC.includes('a6api.vip/ui/new/brand'), false, '图标不应引用远端站点图片');
});

test('内嵌图标是有效 PNG 且尺寸合理', () => {
  const m = /const A6_ICON = 'data:image\/png;base64,([A-Za-z0-9+/=]+)'/.exec(SRC);
  assert.ok(m, '必须能取出 base64');
  const buf = Buffer.from(m[1], 'base64');
  assert.equal(buf.slice(0, 8).toString('hex'), '89504e470d0a1a0a', 'PNG 签名必须正确');
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  assert.equal(width, height, '图标应为正方形');
  assert.ok(width >= 16 && width <= 64, `图标边长应合理，实际 ${width}`);
  // 图标要塞进 client.js，别让它无限增大
  assert.ok(buf.length < 12 * 1024, `图标应压缩过，实际 ${buf.length} 字节`);
});

test('「打开官网」在页面最上方的概览行，且不属于设置卡片', () => {
  const btn = SRC.search(/'打开官网'\)/);
  const settingsCard = SRC.indexOf("'插件设置'");
  assert.ok(btn > 0, '必须有打开官网按钮');
  assert.ok(settingsCard > 0, '必须有插件设置卡片');
  assert.ok(btn < settingsCard, '按钮必须在设置卡片之前（概览行）');
  // 只该有一个，避免两处都放
  assert.equal((SRC.match(/'打开官网'\)/g) || []).length, 1, '按钮只应出现一次');
});

test('设置页没有保存按钮', () => {
  assert.equal(SRC.includes("'保存中…' : '保存'"), false, '不应再有保存按钮');
  assert.equal(/>\s*'保存'\s*\)/.test(SRC), false, '不应再有「保存」文案按钮');
  // 但自动保存的提示要在
  assert.match(SRC, /改完自动保存/, '自动保存的说明要保留');
});
