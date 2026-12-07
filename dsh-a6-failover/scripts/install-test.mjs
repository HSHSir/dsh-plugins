import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  planInstall, planUninstall, isLegacyDepSpec, bundleSelected, removeLegacyBlock,
} from './install.mjs';

test('安装顺序：先 plugin-add，后清手工段', () => {
  assert.deepEqual(planInstall(), ['plugin-add', 'clean-legacy-patch']);
  assert.ok(planInstall().indexOf('plugin-add') < planInstall().indexOf('clean-legacy-patch'));
});

test('卸载顺序：依赖还在时先 pnpm remove，清理排在后面', () => {
  const steps = planUninstall({ hasDependency: true, hasSelection: true });
  assert.equal(steps[0], 'plugin-remove');
  assert.ok(steps.indexOf('plugin-remove') < steps.indexOf('clean-legacy-patch'));
  assert.ok(steps.indexOf('clean-legacy-patch') < steps.indexOf('clean-legacy-link'));
  assert.ok(!steps.includes('drop-selection'));
});

test('卸载：依赖已不在但组合包仍选中，不跑 pnpm remove，直接改选择', () => {
  const steps = planUninstall({ hasDependency: false, hasSelection: true });
  assert.ok(!steps.includes('plugin-remove'));
  assert.equal(steps[0], 'drop-selection');
  assert.ok(steps.indexOf('drop-selection') < steps.indexOf('clean-legacy-patch'));
});

test('卸载：依赖和选择都不在时只剩清理', () => {
  const steps = planUninstall({ hasDependency: false, hasSelection: false });
  assert.deepEqual(steps, ['clean-legacy-patch', 'clean-legacy-link']);
});

test('isLegacyDepSpec 只认旧副本写法，不误伤新版的 link: 绝对路径', () => {
  assert.equal(isLegacyDepSpec('file:../../plugins/dsh-a6-failover'), true);
  assert.equal(isLegacyDepSpec('link:../../plugins/dsh-a6-failover'), true);
  assert.equal(isLegacyDepSpec('link:D:/WorkSpace/dsh-plugins/dsh-a6-failover'), false);
  assert.equal(isLegacyDepSpec('0.11.4'), false);
  assert.equal(isLegacyDepSpec(undefined), false);
});

test('removeLegacyBlock 删掉带标记的整段', () => {
  const before = `- id: keep
  name: keep
# >>> a6-failover (installed by scripts/install.mjs — 删这段即可卸载)
- insert:
    - id: a6-failover
      name: dsh-a6-failover
# <<< a6-failover
- id: tail
  name: tail
`;
  const after = removeLegacyBlock(before);
  assert.ok(!after.includes('a6-failover'));
  assert.ok(after.includes('- id: keep'));
  assert.ok(after.includes('- id: tail'));
});

test('removeLegacyBlock 老格式：同级条目保留，空壳 - insert: 清掉', () => {
  const before = `- insert:
    - id: a6-failover
      name: dsh-a6-failover
    - id: sibling
      name: kept
`;
  const after = removeLegacyBlock(before);
  assert.ok(!after.includes('- id: a6-failover'));
  assert.ok(after.includes('- id: sibling'));
  assert.ok(after.includes('- insert:'));
});

test('removeLegacyBlock 只剩唯一一条时落到空列表', () => {
  const before = `- insert:
    - id: a6-failover
      name: dsh-a6-failover
`;
  assert.equal(removeLegacyBlock(before), '[]\n');
});

test('removeLegacyBlock 对干净文件不改动', () => {
  const clean = '- id: other\n  name: other\n';
  assert.equal(removeLegacyBlock(clean), clean);
});

test('bundleSelected 读 dsh.profile.bundles', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'a6-install-test-'));
  const file = path.join(dir, 'package.json');
  fs.writeFileSync(file, JSON.stringify({
    name: 'p', dependencies: {}, dsh: { profile: { bundles: ['dsh-a6-failover'] } },
  }));
  assert.equal(bundleSelected(file, 'dsh-a6-failover'), true);
  fs.writeFileSync(file, JSON.stringify({ name: 'p', dsh: { profile: { bundles: [] } } }));
  assert.equal(bundleSelected(file, 'dsh-a6-failover'), false);
  fs.writeFileSync(file, '{ 坏 json');
  assert.equal(bundleSelected(file, 'dsh-a6-failover'), false);
  fs.rmSync(dir, { recursive: true, force: true });
});
