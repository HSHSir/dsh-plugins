/**
 * dsh-a6-failover 本地安装 / 清理脚本。
 *
 * 为什么不再写 profile 补丁：
 *   0.11.3 及以前，本脚本在 <profile>/cordis.patch.yml 里插一段 `- insert:` 手工行，
 *   绕过了 DSH 的组合包（bundle）生命周期。那一行因此不受组合包停用/卸载控制：
 *   在插件页点「卸载」会被 plugin-manager 判为 bundle-in-use
 *   （「其他配置仍在使用这个组合包的组件，请先停用它们」），重启也卸不掉。
 *
 * 插件本身已经是标准组合包（package.json 的 dsh.bundle.patch 指向自带的 cordis.patch.yml），
 * 依赖与组合包选择都交给 DSH：`dsh plugin` 在 pnpm 成功后会自动维护
 * profile 的 dsh.profile.bundles（dsh-plugin-manager 的 reconcile）。本脚本只做 DSH 不做的事：
 *   1. 清掉旧版脚本写进 cordis.patch.yml 的手工段（bundle-in-use 的唯一来源）；
 *   2. 卸载后清掉指向旧运行时副本的悬空链接。
 *
 * 顺序是硬约束：先让 DSH 装 / 卸成功，再动本地痕迹。任何一步失败就停手、不改文件，
 * 避免「CLI 装不上，但旧安装已经被拆掉」。
 *
 * 用法：
 *   node scripts/install.mjs --profile desktop             # 标准安装，成功后清手工段
 *   node scripts/install.mjs --profile desktop --clean     # 只清手工段，不装也不卸
 *   node scripts/install.mjs --profile desktop --uninstall # 标准卸载，再清手工段与悬空链接
 *   node scripts/install.mjs --profile desktop --dry-run   # 只打印要做什么，不写文件
 *   node scripts/install.mjs --profile desktop --purge     # 卸载时连 $DSH_HOME/plugins 下的旧副本一起删
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { inspectFile, scanDir } from './check-encoding.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const sourceRoot = path.resolve(here, '..');
const PLUGIN_ID = 'a6-failover';
const PKG = 'dsh-a6-failover';

// 旧版脚本写进 profile 的标记与依赖特征：只用于识别，本版不再写入。
const LEGACY_BEGIN = `# >>> ${PLUGIN_ID} (installed by scripts/install.mjs — 删这段即可卸载)`;
const LEGACY_END = `# <<< ${PLUGIN_ID}`;
const LEGACY_DEP_PREFIXES = ['file:../../plugins/', 'link:../../plugins/'];

// 安装前做编码门禁的文件（与发布包一致）。
const RUNTIME_FILES = [
  'package.json', 'README.md', 'LICENSE', 'client.js', 'cordis.patch.yml',
  'assets/a6-icon.png', 'lib',
];

function parseArgs(argv) {
  const out = { profile: '', dryRun: false, uninstall: false, clean: false, purge: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') out.dryRun = true;
    else if (arg === '--uninstall') out.uninstall = true;
    else if (arg === '--clean') out.clean = true;
    else if (arg === '--purge') out.purge = true;
    else if (arg === '--profile') out.profile = String(argv[i + 1] || '');
    else if (arg.startsWith('--profile=')) out.profile = arg.slice('--profile='.length);
  }
  return out;
}

const dshHome = () => String(process.env.DSH_HOME || '').trim() || path.join(os.homedir(), '.dsh');

function existingProfiles(home) {
  const dir = path.join(home, 'profiles');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
    .filter((entry) => fs.existsSync(path.join(dir, entry.name, 'package.json')))
    .map((entry) => entry.name);
}

function isLink(target) {
  try { return fs.lstatSync(target).isSymbolicLink(); } catch { return false; }
}

function removePath(target) {
  if (!fs.existsSync(target) && !isLink(target)) return;
  try { fs.rmSync(target, { recursive: true, force: true }); } catch { /* 链接坏了就算了 */ }
}

function backupThenWrite(file, text) {
  const backup = `${file}.bak-${Date.now()}`;
  fs.copyFileSync(file, backup);
  fs.writeFileSync(file, text, 'utf8');
  return path.basename(backup);
}

/** 先备份，再写临时文件后改名：中途被杀也不会留下半个 package.json。 */
function writeJsonAtomic(file, json) {
  const backup = `${file}.bak-${Date.now()}`;
  fs.copyFileSync(file, backup);
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, `${JSON.stringify(json, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, file);
  return path.basename(backup);
}

/** 去掉旧版脚本写入的手工 patch 段（含更老的无标记格式）。 */
export function removeLegacyBlock(text) {
  let next = text;
  for (;;) {
    const begin = next.indexOf(LEGACY_BEGIN);
    if (begin < 0) break;
    const end = next.indexOf(LEGACY_END, begin);
    next = `${next.slice(0, begin)}${end >= 0 ? next.slice(end + LEGACY_END.length).replace(/^\n/, '') : ''}`;
  }

  // 老版本（file 路径行、无标记）写的段：逐条删 `- id: a6-failover`，
  // 只吞缩进更深的子行，同级条目原样保留。
  const lines = next.split('\n');
  const kept = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!/^\s*- id:\s*a6-failover\s*$/.test(line)) { kept.push(line); continue; }
    const indent = line.match(/^(\s*)/)[1].length;
    let j = i + 1;
    while (j < lines.length) {
      const candidate = lines[j];
      if (candidate.trim() === '') { j += 1; continue; }
      if (candidate.match(/^(\s*)/)[1].length > indent) { j += 1; continue; }
      break;
    }
    i = j - 1;
  }

  // `- insert:` 下面已经没有子项时，连同空壳一起清掉。
  const pruned = [];
  for (let k = 0; k < kept.length; k += 1) {
    const line = kept[k];
    if (!/^\s*- insert:\s*$/.test(line)) { pruned.push(line); continue; }
    let m = k + 1;
    while (m < kept.length && kept[m].trim() === '') m += 1;
    const insertIndent = line.match(/^(\s*)/)[1].length;
    const childIndent = m < kept.length ? kept[m].match(/^(\s*)/)[1].length : -1;
    if (childIndent > insertIndent) pruned.push(line);
  }

  next = pruned
    .map((line) => (line.trim() === '' ? '' : line))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n');
  const body = next.split('\n')
    .map((line) => line.replace(/(^|\s)#.*$/, ''))
    .filter((line) => line.trim())
    .join('\n')
    .trim();
  return body === '' ? '[]\n' : next;
}

/** 读 profile 的 package.json；坏文件返回 null，让调用方跳过而不是报错。 */
function readProfileJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

/** 旧版脚本登记的依赖写法（副本在 $DSH_HOME/plugins 下）。 */
export function isLegacyDepSpec(spec) {
  return typeof spec === 'string' && LEGACY_DEP_PREFIXES.some((prefix) => spec.startsWith(prefix));
}

function dependencySpec(packageFile, name) {
  const json = readProfileJson(packageFile);
  const spec = json && json.dependencies ? json.dependencies[name] : undefined;
  return typeof spec === 'string' ? spec : undefined;
}

export function bundleSelected(packageFile, name) {
  const json = readProfileJson(packageFile);
  const bundles = json && json.dsh && json.dsh.profile ? json.dsh.profile.bundles : undefined;
  return Array.isArray(bundles) && bundles.includes(name);
}

/**
 * 安装动作顺序：先让 DSH 把包装好，成功后才清旧痕迹。
 * 抽成纯函数是为了让顺序本身可测——顺序错了就是 0.11.4 的那个故障。
 */
export function planInstall() {
  return ['plugin-add', 'clean-legacy-patch'];
}

/**
 * 卸载动作顺序：依赖还在就交给 pnpm；依赖不在就直接改组合包选择
 * （pnpm 对不存在的依赖会以 ERR_PNPM_CANNOT_REMOVE_MISSING_DEPS 失败）。
 * 两种情况下清理都排在最后。
 */
export function planUninstall({ hasDependency, hasSelection }) {
  const steps = [];
  if (hasDependency) steps.push('plugin-remove');
  else if (hasSelection) steps.push('drop-selection');
  steps.push('clean-legacy-patch', 'clean-legacy-link');
  return steps;
}

/** 旧版脚本写的手工段：bundle-in-use 的来源，只删它，不动依赖。 */
function cleanLegacyPatch(profileDir, { dryRun }) {
  const patchFile = path.join(profileDir, 'cordis.patch.yml');
  if (!fs.existsSync(patchFile)) return [];
  const text = fs.readFileSync(patchFile, 'utf8');
  if (!text.includes(PLUGIN_ID)) return [];
  const next = removeLegacyBlock(text);
  if (next === text) return [];
  if (dryRun) return ['将移除手工 patch 段'];
  const backup = backupThenWrite(patchFile, next);
  return [`已移除手工 patch 段（备份：${backup}）`];
}

/** 指向旧运行时副本的 node_modules 链接；只在卸载后清理，安装路径不碰。 */
function cleanLegacyLink(profileDir, pluginDir, { dryRun }) {
  const linkPath = path.join(profileDir, 'node_modules', PKG);
  if (!isLink(linkPath)) return [];
  let target = '';
  try { target = fs.realpathSync(linkPath); } catch { return []; }
  if (!target || path.resolve(target) !== path.resolve(pluginDir)) return [];
  if (dryRun) return [`将移除旧副本链接 ${linkPath}`];
  removePath(linkPath);
  return [`已移除旧副本链接 ${linkPath}`];
}

function dropSelected(profileDir, { dryRun }) {
  const packageFile = path.join(profileDir, 'package.json');
  const json = readProfileJson(packageFile);
  const profile = json && json.dsh && json.dsh.profile ? json.dsh.profile : undefined;
  const bundles = profile ? profile.bundles : undefined;
  if (!Array.isArray(bundles) || !bundles.includes(PKG)) return null;
  if (dryRun) return `将从 dsh.profile.bundles 移除 ${PKG}`;
  profile.bundles = bundles.filter((name) => name !== PKG);
  const backup = writeJsonAtomic(packageFile, json);
  return `已从 dsh.profile.bundles 移除 ${PKG}（备份：${backup}）`;
}

/** 给可能含空格的参数加引号；命令整串交给 shell，避免 shell:true 配 args 的弃用告警。 */
function quoteArg(value) {
  if (value.includes('"')) throw new Error(`参数里含双引号，无法安全传给 shell：${value}`);
  return /\s/.test(value) ? `"${value}"` : value;
}

/** 探测 PATH 里是否有可用的 dsh CLI（Windows 上是 dsh.cmd）。 */
function detectDsh() {
  const probe = spawnSync('dsh --version', { shell: true, encoding: 'utf8' });
  return probe.status === 0;
}

function runDsh(args, dryRun) {
  const line = `dsh ${args.map(quoteArg).join(' ')}`;
  if (dryRun) { console.log(`将执行：${line}`); return 0; }
  console.log(`执行：${line}`);
  const result = spawnSync(line, { shell: true, stdio: 'inherit' });
  return result.status ?? 1;
}

function checkEncoding() {
  const issues = RUNTIME_FILES.flatMap((rel) => {
    const target = path.join(sourceRoot, rel);
    if (!fs.existsSync(target)) return [];
    if (fs.statSync(target).isDirectory()) return scanDir(target);
    if (!/\.(js|mjs|cjs|json|md|ya?ml)$/.test(target)) return [];
    const info = inspectFile(target);
    return info.ok ? [] : [info];
  });
  if (issues.length > 0) {
    console.error(`源文件编码检查失败：${issues.map((item) => path.relative(sourceRoot, item.path)).join(', ')}`);
    console.error('请先把这些文件保存为 UTF-8 无 BOM，再重新安装。');
    process.exit(1);
  }
}

/** 还有哪些 profile 依赖着 $DSH_HOME/plugins 下的这份副本。 */
function otherProfilesUsingCopy(home, profile, pluginDir) {
  const dir = path.join(home, 'profiles');
  return existingProfiles(home).filter((name) => {
    if (name === profile) return false;
    return isLegacyDepSpec(dependencySpec(path.join(dir, name, 'package.json'), PKG));
  });
}

function report(lines, emptyMessage) {
  for (const line of lines) console.log(line);
  if (lines.length === 0 && emptyMessage) console.log(emptyMessage);
}

const main = () => {
  const args = parseArgs(process.argv.slice(2));
  const home = dshHome();

  if (!fs.existsSync(path.join(home, 'profiles'))) {
    console.error(`找不到 DSH_HOME：${home}\\profiles。先打开一次 DeepSeek Harness 让它建目录。`);
    process.exit(1);
  }

  const profiles = existingProfiles(home);
  const profile = args.profile || (profiles.includes('desktop') ? 'desktop' : profiles[0] || '');
  if (!profile || !profiles.includes(profile)) {
    console.error(`没有这个 profile：${profile || '(空)'}。现有：${profiles.join(', ') || '（无）'}`);
    process.exit(1);
  }

  const profileDir = path.join(home, 'profiles', profile);
  const packageFile = path.join(profileDir, 'package.json');
  const pluginDir = path.join(home, 'plugins', PKG);

  console.log(`目标：${home} / profile=${profile}`);
  console.log(`插件目录：${sourceRoot}`);
  if (args.dryRun) console.log('（dry-run：不写任何文件）');

  // 只清理：不装也不卸，依赖与组合包选择原样保留，插件仍然可用。
  if (args.clean) {
    report(cleanLegacyPatch(profileDir, { dryRun: args.dryRun }),
      'profile 里没有旧版脚本写的手工 patch 段。');
    console.log(`
只清了手工 patch 段，没有安装也没有卸载。
插件此刻仍然可加载；要彻底移除，请到 DSH「插件」页点该条目的「卸载」。
要重新安装，去掉 --clean 重跑本脚本。
`);
    return;
  }

  if (args.uninstall) {
    const hasDependency = dependencySpec(packageFile, PKG) !== undefined;
    const hasSelection = bundleSelected(packageFile, PKG);
    if (!hasDependency) {
      console.log(`dependencies 里已经没有 ${PKG}，跳过 pnpm remove（它对不存在的依赖会直接报错）。`);
    }

    for (const step of planUninstall({ hasDependency, hasSelection })) {
      if (step === 'plugin-remove') {
        if (!detectDsh()) {
          console.error('PATH 里没有 dsh，无法用命令行移除依赖。请在 DSH「插件」页点「卸载」；本脚本不改动任何文件。');
          process.exitCode = 1;
          return;
        }
        if (runDsh(['plugin', '--profile', profile, 'remove', PKG], args.dryRun) !== 0) {
          console.error('dsh plugin remove 失败，未清理任何本地文件。请先完全退出 DSH 再重试，或在「插件」页卸载。');
          process.exitCode = 1;
          return;
        }
      } else if (step === 'drop-selection') {
        const dropped = dropSelected(profileDir, { dryRun: args.dryRun });
        if (dropped) console.log(dropped);
      } else if (step === 'clean-legacy-patch') {
        report(cleanLegacyPatch(profileDir, { dryRun: args.dryRun }),
          '没有需要清理的手工 patch 段。');
      } else if (step === 'clean-legacy-link') {
        report(cleanLegacyLink(profileDir, pluginDir, { dryRun: args.dryRun }),
          '没有指向旧副本的悬空链接。');
      }
    }

    // pnpm remove 成功时 reconcile 会自己清掉选择；没清就兜一层（dry-run 不预览这层，
    // 避免把"可能不需要"的动作说成"将移除"）。
    if (!args.dryRun && hasDependency && bundleSelected(packageFile, PKG)) {
      const dropped = dropSelected(profileDir, { dryRun: args.dryRun });
      if (dropped) console.log(dropped);
    }

    if (args.purge) {
      const others = otherProfilesUsingCopy(home, profile, pluginDir);
      if (others.length > 0) {
        console.error(`--purge 已跳过：${others.join('、')} 的 dependencies 仍指向 ${pluginDir}，删掉会让这些 profile 一起加载失败。`);
      } else if (!fs.existsSync(pluginDir)) {
        console.log(`旧运行时副本不存在：${pluginDir}`);
      } else if (args.dryRun) {
        console.log(`将删除旧运行时副本 ${pluginDir}`);
      } else {
        removePath(pluginDir);
        console.log(`已删除旧运行时副本 ${pluginDir}`);
      }
    }

    console.log('\n插件页应已不再出现该条目；若仍在，刷新页面或重启 DSH。');
    return;
  }

  // 标准安装：先交给 DSH，成功后才动旧痕迹。
  if (!args.dryRun) checkEncoding();

  if (!detectDsh()) {
    console.log(`
PATH 里没有 dsh，请在 DSH 里安装：
  1. 打开「插件」页 →「添加插件」→ 选择本地目录：
       ${sourceRoot}
  2. 装好后如果该条目是关闭状态，点一下开关启用。
`);
    return;
  }

  for (const step of planInstall()) {
    if (step === 'plugin-add') {
      if (runDsh(['plugin', '--profile', profile, 'add', sourceRoot], args.dryRun) !== 0) {
        console.error(`
dsh plugin add 失败，没有改动任何本地文件（旧安装仍按原样可用）。
先完全退出 DSH（含托盘进程）再重试；或在「插件」页「添加插件」选择本地目录：
  ${sourceRoot}
`);
        process.exitCode = 1;
        return;
      }
    } else if (step === 'clean-legacy-patch') {
      report(cleanLegacyPatch(profileDir, { dryRun: args.dryRun }),
        '没有需要清理的手工 patch 段。');
    }
  }

  if (!bundleSelected(packageFile, PKG)) {
    console.warn(`提示：${PKG} 没进 dsh.profile.bundles；到「插件」页把该条目的开关打开即可。`);
  }

  console.log(`
下一步：
  1. 完全退出 DeepSeek Harness（含托盘进程），再打开；
  2. 打开「设置」——左侧会多出一栏「A6 换商家」；
  3. 命令行确认宿主半侧在跑：
       Invoke-RestMethod http://127.0.0.1:<端口>/a6-failover/status

停用与卸载都在 DSH 里做：插件页点开关停用，点「卸载」移除。
本脚本的清理路径：node scripts/install.mjs --profile ${profile} --clean
`);
};

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) main();
