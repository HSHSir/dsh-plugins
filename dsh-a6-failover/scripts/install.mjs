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
 * 所以安装和卸载都交给 DSH 自己，本脚本只负责：
 *   1. 清理旧版脚本留下的痕迹（手工 patch 段、旧 `file:` 依赖、node_modules 里的副本链接）；
 *   2. 调用 `dsh plugin`（不可用时打印插件页指引）完成标准安装；
 *   3. `--uninstall` 走标准卸载，再清理同一批痕迹。
 *
 * 用法：
 *   node scripts/install.mjs --profile desktop             # 清痕迹 + 标准安装
 *   node scripts/install.mjs --profile desktop --clean     # 只清痕迹，不安装
 *   node scripts/install.mjs --profile desktop --uninstall # 标准卸载 + 清痕迹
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

// 旧版脚本写进 profile 的标记与依赖特征：只用于清理，本版不再写入。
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

/** 去掉旧版脚本写入的手工 patch 段（含更老的无标记格式）。 */
export function removeLegacyBlock(text) {
  let next = text;
  for (;;) {
    const begin = next.indexOf(LEGACY_BEGIN);
    if (begin < 0) break;
    const end = next.indexOf(LEGACY_END, begin);
    next = `${next.slice(0, begin)}${end >= 0 ? next.slice(end + LEGACY_END.length).replace(/^\n/, '') : ''}`;
  }
  // 老版本（file 路径行、无标记）写的段：一并清掉
  const lines = next.split('\n');
  const out = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (/^\s*- id:\s*a6-failover\s*$/.test(lines[i])) {
      while (out.length && /^\s*(#.*|- insert:\s*)$/.test(out[out.length - 1])) out.pop();
      while (i + 1 < lines.length && /^\s{2,}/.test(lines[i + 1])) i += 1;
      continue;
    }
    out.push(lines[i]);
  }
  next = out.join('\n').replace(/\n{3,}/g, '\n\n');
  const body = next.split('\n').map((line) => line.replace(/(^|\s)#.*$/, '')).filter((line) => line.trim()).join('\n').trim();
  return body === '' ? '[]\n' : next;
}

/** 读 profile 的 package.json；坏文件返回 null，让调用方跳过而不是报错。 */
function readProfileJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

/**
 * 清理旧版安装留下的三类痕迹。返回做过的每件事，供 dry-run 打印。
 * 只动「旧脚本特征」的东西：市场/插件页装的依赖、指向源码目录的链接都不碰。
 */
function cleanLegacy({ profileDir, pluginDir, dryRun }) {
  const done = [];
  const patchFile = path.join(profileDir, 'cordis.patch.yml');
  const packageFile = path.join(profileDir, 'package.json');
  const linkPath = path.join(profileDir, 'node_modules', PKG);

  // 1) 手工 patch 段
  if (fs.existsSync(patchFile)) {
    const text = fs.readFileSync(patchFile, 'utf8');
    if (text.includes(PLUGIN_ID)) {
      const next = removeLegacyBlock(text);
      if (next !== text) {
        if (!dryRun) {
          const backup = backupThenWrite(patchFile, next);
          done.push(`已移除手工 patch 段（备份：${backup}）`);
        } else done.push('将移除手工 patch 段');
      }
    }
  }

  // 2) 旧脚本登记的 file: 依赖
  const json = fs.existsSync(packageFile) ? readProfileJson(packageFile) : null;
  if (json && json.dependencies && typeof json.dependencies === 'object') {
    const spec = json.dependencies[PKG];
    const legacy = typeof spec === 'string' && LEGACY_DEP_PREFIXES.some((p) => spec.startsWith(p));
    if (legacy) {
      if (!dryRun) {
        const next = { ...json };
        delete next.dependencies[PKG];
        const backup = backupThenWrite(packageFile, `${JSON.stringify(next, null, 2)}\n`);
        done.push(`已移除旧依赖 ${PKG}（备份：${backup}）`);
      } else done.push(`将移除旧依赖 ${PKG}（当前：${spec}）`);
    }
  }

  // 3) node_modules 里指向旧运行时副本（$DSH_HOME/plugins/<pkg>）的链接
  if (isLink(linkPath)) {
    let target = '';
    try { target = fs.realpathSync(linkPath); } catch { target = ''; }
    const sameAsCopy = target && path.resolve(target) === path.resolve(pluginDir);
    if (sameAsCopy) {
      if (!dryRun) { removePath(linkPath); done.push(`已移除旧副本链接 ${linkPath}`); }
      else done.push(`将移除旧副本链接 ${linkPath}`);
    }
  }

  return done;
}

/** 给可能含空格的参数加引号；命令整串交给 shell，避免 shell:true 配 args 的弃用告警。 */
function quoteArg(value) {
  return /[\s"]/.test(value) ? `"${value.replace(/"/g, '\\"')}"` : value;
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

/** 把包名补进 profile 的 dsh.profile.bundles，让组合包被选中（与插件页安装一致）。 */
function ensureSelected(profileDir, { dryRun }) {
  const packageFile = path.join(profileDir, 'package.json');
  const json = readProfileJson(packageFile);
  if (!json) return 'package.json 读不了，跳过组合包登记';
  const dsh = json.dsh && typeof json.dsh === 'object' ? json.dsh : (json.dsh = {});
  const profile = dsh.profile && typeof dsh.profile === 'object' ? dsh.profile : (dsh.profile = {});
  const bundles = Array.isArray(profile.bundles) ? profile.bundles : (profile.bundles = []);
  if (bundles.includes(PKG)) return null;
  if (dryRun) return `将把 ${PKG} 补进 dsh.profile.bundles`;
  bundles.push(PKG);
  const backup = backupThenWrite(packageFile, `${JSON.stringify(json, null, 2)}\n`);
  return `已把 ${PKG} 补进 dsh.profile.bundles（备份：${backup}）`;
}

function dropSelected(profileDir, { dryRun }) {
  const packageFile = path.join(profileDir, 'package.json');
  const json = readProfileJson(packageFile);
  if (!json || !json.dsh || !json.dsh.profile || !Array.isArray(json.dsh.profile.bundles)) return null;
  const bundles = json.dsh.profile.bundles;
  if (!bundles.includes(PKG)) return null;
  if (dryRun) return `将从 dsh.profile.bundles 移除 ${PKG}`;
  json.dsh.profile.bundles = bundles.filter((name) => name !== PKG);
  const backup = backupThenWrite(packageFile, `${JSON.stringify(json, null, 2)}\n`);
  return `已从 dsh.profile.bundles 移除 ${PKG}（备份：${backup}）`;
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
  const pluginDir = path.join(home, 'plugins', PKG);

  console.log(`目标：${home} / profile=${profile}`);
  console.log(`插件目录：${sourceRoot}`);
  if (args.dryRun) console.log('（dry-run：不写任何文件）');

  const legacy = cleanLegacy({ profileDir, pluginDir, dryRun: args.dryRun });
  for (const line of legacy) console.log(line);
  if (legacy.length === 0) console.log('profile 里没有旧版脚本留下的痕迹。');

  if (args.clean) {
    console.log('\n只做清理，未安装。安装：去掉 --clean 重跑本脚本。');
    return;
  }

  // 标准卸载：先让 DSH 自己摘掉组合包，再清痕迹与可选副本。
  if (args.uninstall) {
    let unloaded = false;
    if (detectDsh()) {
      unloaded = runDsh(['plugin', '--profile', profile, 'remove', PKG], args.dryRun) === 0;
      if (!args.dryRun && unloaded) console.log('已通过 dsh plugin 卸载。');
      else if (!args.dryRun) console.error('dsh plugin 卸载失败（可能是桌面版 profile 被应用独占），请在插件页卸载。');
    } else {
      console.error('PATH 里没有 dsh，请在 DSH「插件」页卸载。');
    }
    if (unloaded) {
      const dropped = dropSelected(profileDir, { dryRun: args.dryRun });
      if (dropped) console.log(dropped);
    }
    if (args.purge) {
      if (fs.existsSync(pluginDir)) {
        if (args.dryRun) console.log(`将删除旧运行时副本 ${pluginDir}`);
        else { removePath(pluginDir); console.log(`已删除旧运行时副本 ${pluginDir}`); }
      }
    }
    console.log('\n插件页应已不再出现该条目；若仍在，刷新页面或重启 DSH。');
    return;
  }

  // 标准安装：交给 DSH（插件页内部走同一个 plugin-manager 流程）。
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

  const code = runDsh(['plugin', '--profile', profile, 'add', sourceRoot], args.dryRun);
  if (code !== 0) {
    console.error(`
dsh plugin 安装失败（桌面版 profile 会被应用独占，属正常限制）。
请在 DSH 里安装：
  「插件」页 →「添加插件」→ 选择本地目录 ${sourceRoot}
`);
    return;
  }

  const selected = ensureSelected(profileDir, { dryRun: args.dryRun });
  if (selected) console.log(selected);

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
