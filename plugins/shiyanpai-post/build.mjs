#!/usr/bin/env node
/**
 * 构建实研派投稿的 MCPB 包：
 *
 *   node plugins/shiyanpai-post/build.mjs            # 构建 server.mjs + MCPB
 *   node plugins/shiyanpai-post/build.mjs --no-zip   # 只构建 server.mjs（测试用，跳过 MCPB 打包）
 *   node plugins/shiyanpai-post/build.mjs --out <p>  # 把 MCPB 写到指定路径（测试 / CI，不碰入库产物）
 *
 * 步骤：
 * 1. 校验 plugin.json / mcp/manifest.json 的版本、实例字段与 env 注入是否一致；
 * 2. 在系统临时目录安装固定版本的 marked / sanitize-html（只在首次 / 版本变化时联网），
 *    用 apps/desktop 的 esbuild 把 src/main.mjs 打成单文件 ESM（无运行时依赖）；
 * 3. 把 manifest.json + server.mjs 打成确定性的 mcp/shiyanpai-post.mcpb（纯 Node 写
 *    ZIP，不依赖系统 `zip` 命令，macOS / Windows / Linux 产物字节一致）。
 *
 * 构建缓存放在 {@link os.tmpdir()} 而不是插件目录：app-validator 的目录模式不读
 * `.kepcup-ignore`，缓存留在插件里会让 `validate plugins/shiyanpai-post` 因
 * node_modules 符号链接失败。产物 mcp/shiyanpai-post.mcpb 入库。
 */
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateRawSync } from 'node:zlib';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..');
// esbuild 的模块注释相对 absWorkingDir：在 KepCup 仓库里固定用仓库根，
// 在不在仓库里时退回插件目录，保证从任意 cwd 构建产物字节一致。
const absRoot = existsSync(path.join(repoRoot, 'apps', 'desktop', 'package.json'))
  ? repoRoot
  : here;
const buildDir = path.join(os.tmpdir(), 'kepcup-shiyanpai-post-build');
const output = path.join(here, 'mcp', 'shiyanpai-post.mcpb');
const MARKED_VERSION = '18.0.11';
const SANITIZE_HTML_VERSION = '2.17.0';

const argv = process.argv.slice(2);
let outPath = output;
let skipZip = false;
for (let index = 0; index < argv.length; index += 1) {
  const arg = argv[index];
  if (arg === '--no-zip') {
    skipZip = true;
  } else if (arg === '--out') {
    const value = argv[index + 1];
    if (typeof value !== 'string' || value === '') throw new Error('--out 需要一个输出路径');
    outPath = path.resolve(value);
    index += 1;
  } else if (arg.startsWith('--out=')) {
    outPath = path.resolve(arg.slice('--out='.length));
  } else {
    throw new Error(`未知参数：${arg}（支持 --no-zip、--out <path>）`);
  }
}

const BANNER = `/*! 实研派投稿 MCP server
 * bundled: marked v${MARKED_VERSION} (MIT License, Copyright (c) 2018+ MarkedJS, 2011-2018 Christopher Jeffrey)
 * bundled: sanitize-html v${SANITIZE_HTML_VERSION} (MIT License, Copyright (c) 2013, 2014, 2015 P'unk Avenue LLC)
 */
import { createRequire as __kepcupCreateRequire } from 'node:module';
// sanitize-html 的 CJS 依赖（postcss）会动态 require 内置模块；ESM bundle 需要一个
// 真实的 require 函数，否则 esbuild 的 __require 会抛 "Dynamic require ... not supported"。
const require = __kepcupCreateRequire(import.meta.url);`;

const plugin = JSON.parse(readFileSync(path.join(here, 'plugin.json'), 'utf8'));
const packageJson = JSON.parse(readFileSync(path.join(here, 'package.json'), 'utf8'));
const mcpManifest = JSON.parse(readFileSync(path.join(here, 'mcp', 'manifest.json'), 'utf8'));
const contribution = plugin.contributions?.mcp?.[0];
if (contribution === undefined || contribution.kind !== 'mcpb') {
  throw new Error('plugin.json 缺少 mcpb 贡献');
}

// --- 1. 清单一致性 ---------------------------------------------------------------
if (plugin.version !== mcpManifest.version) {
  throw new Error(
    `版本不一致：plugin.json ${plugin.version} vs mcp/manifest.json ${mcpManifest.version}`,
  );
}
if (packageJson.version !== plugin.version) {
  throw new Error(
    `版本不一致：plugin.json ${plugin.version} vs package.json ${packageJson.version}`,
  );
}
const mainSource = readFileSync(path.join(here, 'src', 'main.mjs'), 'utf8');
if (!mainSource.includes(`const SERVER_VERSION = '${plugin.version}'`)) {
  throw new Error(`src/main.mjs 的 SERVER_VERSION 与 plugin.json（${plugin.version}）不一致`);
}
const instanceFields = contribution.instanceFields ?? [];
const userConfig = mcpManifest.user_config ?? {};
const fieldsByKey = new Map(instanceFields.map((field) => [field.key, field]));
for (const [key, config] of Object.entries(userConfig)) {
  const field = fieldsByKey.get(key);
  if (field === undefined) {
    throw new Error(`user_config.${key} 没有在 plugin.json 的 instanceFields 里声明`);
  }
  if (field.type !== config.type) {
    throw new Error(`字段 ${key} 类型不一致：${field.type} vs ${config.type}`);
  }
  if ((field.sensitive === true) !== (config.sensitive === true)) {
    throw new Error(`字段 ${key} 的 sensitive 声明不一致`);
  }
  if ((field.required === true) !== (config.required === true)) {
    throw new Error(`字段 ${key} 的 required 声明不一致`);
  }
}
for (const field of instanceFields) {
  if (!(field.key in userConfig)) {
    throw new Error(`instanceFields.${field.key} 没有在 mcp/manifest.json 的 user_config 里声明`);
  }
}

// 包内登录动作（kepcup.instanceLogin）：宿主按 `field` 的 user_config 值拉起进程，
// 字段写错会在安装后被拒——构建期先拦一次。
const instanceLogin = mcpManifest.kepcup?.instanceLogin;
if (instanceLogin !== undefined) {
  if (typeof instanceLogin.field !== 'string' || !(instanceLogin.field in userConfig)) {
    throw new Error(
      `kepcup.instanceLogin.field 必须是 user_config 的键（收到：${String(instanceLogin.field)}）`,
    );
  }
  for (const key of ['sendCodeTool', 'submitTool']) {
    if (typeof instanceLogin[key] !== 'string' || instanceLogin[key] === '') {
      throw new Error(`kepcup.instanceLogin.${key} 必须是非空工具名`);
    }
  }
}

// env 注入 ↔ 代码读取 ↔ user_config 三向一致：改字段名 / env 名时静默断线会表现为
// “字段填了但服务端读不到”，构建期直接失败。
const envMap = mcpManifest.server?.mcp_config?.env ?? {};
for (const [name, template] of Object.entries(envMap)) {
  for (const match of String(template).matchAll(/\$\{user_config\.([^}]+)\}/g)) {
    if (!(match[1] in userConfig)) {
      throw new Error(`env ${name} 引用了未声明的 user_config.${match[1]}`);
    }
  }
}
// 扫描 src/ 下全部模块（不只是 main.mjs）：video.mjs 等子模块也会读环境变量
// （如 SHIYANPAI_FFMPEG_BIN），改坏 / 改名测试钩子时构建期就能拦住。
const srcDir = path.join(here, 'src');
const srcFiles = readdirSync(srcDir)
  .filter((name) => name.endsWith('.mjs'))
  .sort();
const usedEnv = new Set();
for (const name of srcFiles) {
  const source = readFileSync(path.join(srcDir, name), 'utf8');
  for (const match of source.matchAll(/process\.env\.(SHIYANPAI_[A-Z0-9_]+)/g)) {
    usedEnv.add(match[1]);
  }
}
const declaredEnv = new Set(Object.keys(envMap));
const localOnlyEnv = new Set([
  'SHIYANPAI_API_BASE',
  'SHIYANPAI_STATE_DIR',
  'SHIYANPAI_DEBUG',
  'SHIYANPAI_RENDER_BRIDGE_FILE',
  // 测试钩子：指向替身 ffmpeg 脚本（video.mjs 读取），不进 manifest 注入。
  'SHIYANPAI_FFMPEG_BIN',
]);
for (const name of usedEnv) {
  if (!localOnlyEnv.has(name) && !declaredEnv.has(name)) {
    throw new Error(`src/ 读取 ${name}，但 mcp/manifest.json 没有注入`);
  }
}
for (const name of declaredEnv) {
  if (!usedEnv.has(name)) {
    throw new Error(`mcp/manifest.json 注入了 ${name}，但 src/ 没有读取`);
  }
}
console.log(
  `清单一致性检查通过（${instanceFields.length} 个实例字段，${declaredEnv.size} 个 env）`,
);

// Windows 上 PATH 里的 npm 是 npm.cmd，execFileSync 不经 shell 无法直接启动
// （spawnSync npm ENOENT）。改为用 npm 自带的 npm-cli.js 经 process.execPath 执行，
// 三端通用且不需要 shell。npm 不一定紧挨着 Node 可执行文件，因此依次检查 Node
// 可执行文件所在目录及其上两级目录下的两种标准布局。
const resolveNpmCli = () => {
  const nodeDir = path.dirname(realpathSync(process.execPath));
  const bases = [nodeDir, path.dirname(nodeDir), path.dirname(path.dirname(nodeDir))];
  const candidates = [];
  for (const base of bases) {
    // Windows 官方安装包 / GitHub hosted toolcache：npm 与 node.exe 同目录。
    candidates.push(path.join(base, 'node_modules', 'npm', 'bin', 'npm-cli.js'));
    // Unix：<prefix>/bin/node → <prefix>/lib/node_modules/npm/bin/npm-cli.js。
    candidates.push(path.join(base, 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'));
  }
  const found = candidates.find((candidate) => existsSync(candidate));
  if (found === undefined) {
    throw new Error(`找不到 npm-cli.js（相对 ${process.execPath}）：${candidates.join('，')}`);
  }
  return found;
};

// --- 2. marked + sanitize-html + esbuild -------------------------------------------
mkdirSync(buildDir, { recursive: true });
const packageVersion = (name) => {
  const file = path.join(buildDir, 'node_modules', name, 'package.json');
  if (!existsSync(file)) return null;
  return JSON.parse(readFileSync(file, 'utf8')).version;
};
const dependenciesReady =
  packageVersion('marked') === MARKED_VERSION &&
  packageVersion('sanitize-html') === SANITIZE_HTML_VERSION;
if (!dependenciesReady) {
  console.log(`安装构建期依赖 marked@${MARKED_VERSION} / sanitize-html@${SANITIZE_HTML_VERSION}…`);
  writeFileSync(
    path.join(buildDir, 'package.json'),
    JSON.stringify({ name: 'shiyanpai-post-build', private: true, version: '1.0.0' }, null, 2),
  );
  execFileSync(
    process.execPath,
    [
      resolveNpmCli(),
      'install',
      '--omit=dev',
      '--no-audit',
      '--no-fund',
      `marked@${MARKED_VERSION}`,
      `sanitize-html@${SANITIZE_HTML_VERSION}`,
    ],
    { cwd: buildDir, stdio: 'inherit' },
  );
}

const requireFromDesktop = createRequire(path.join(repoRoot, 'apps', 'desktop', 'package.json'));
const esbuild = requireFromDesktop('esbuild');

const markedDir = path.join(buildDir, 'node_modules', 'marked');
const markedPackageJson = JSON.parse(readFileSync(path.join(markedDir, 'package.json'), 'utf8'));
const markedEntry =
  typeof markedPackageJson.module === 'string'
    ? path.join(markedDir, markedPackageJson.module)
    : path.join(markedDir, 'lib', 'marked.cjs');

const serverFile = path.join(buildDir, 'server.mjs');
await esbuild.build({
  absWorkingDir: absRoot,
  entryPoints: [path.join(here, 'src', 'main.mjs')],
  outfile: serverFile,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  sourcemap: false,
  minify: false,
  legalComments: 'inline',
  banner: { js: BANNER },
  nodePaths: [path.join(buildDir, 'node_modules')],
  alias: { marked: markedEntry },
});
// esbuild 会在模块注释与 CJS 包装键里写入依赖与源码路径：临时目录名随机、仓库路径也
// 随机器变化。统一归一化成稳定占位符，保证不同机器 / 不同仓库路径 / 不同 TMPDIR 下
// 重建出的 MCPB 字节一致（与 release-skills/shiyanpai-post/build.mjs 同一做法）。
const buildDirs = [...new Set([buildDir, realpathSync(buildDir)])];
const replaceTokens = new Set();
for (const dir of buildDirs) {
  const absolute = dir.split(path.sep).join('/');
  const relative = path.relative(absRoot, dir).split(path.sep).join('/');
  if (absolute !== '') replaceTokens.add(absolute);
  if (relative !== '') replaceTokens.add(relative);
}
let normalizedServer = readFileSync(serverFile, 'utf8');
for (const token of [...replaceTokens].sort((a, b) => b.length - a.length)) {
  normalizedServer = normalizedServer.split(token).join('<build>');
}
const pluginRelative = path.relative(absRoot, here).split(path.sep).join('/');
const srcPrefix = pluginRelative === '' ? 'src/' : `${pluginRelative}/src/`;
for (const name of readdirSync(path.join(here, 'src'))) {
  normalizedServer = normalizedServer.split(`${srcPrefix}${name}`).join(`<plugin>/src/${name}`);
}
const serverBytes = Buffer.from(normalizedServer, 'utf8');
console.log(`server.mjs 构建完成（${(serverBytes.length / 1024).toFixed(1)} KB）`);

if (skipZip) {
  console.log('--no-zip：跳过 MCPB 打包');
  process.exit(0);
}

// --- 3. MCPB（manifest.json + server.mjs） ---------------------------------------
// 纯 Node 写 ZIP（deflate + CRC32，Unix "version made by"，UTF-8 文件名，无 ZIP64），
// 不调用系统 `zip`（Windows runner 没有该命令）。条目按名字排序、时间戳固定为
// 1980-01-01 00:00、权限 0644，保证同源码在不同 OS / umask 下产出相同字节。
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function buildZip(entries) {
  const DOS_DATE = 0x0021; // 1980-01-01
  const DOS_TIME = 0;
  const sorted = [...entries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const entry of sorted) {
    const name = Buffer.from(entry.name, 'utf8');
    const raw = entry.data;
    const body = raw.length > 0 ? deflateRawSync(raw, { level: 9 }) : raw;
    const method = raw.length > 0 ? 8 : 0;
    const crc = crc32(raw);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, body);

    const mode = 0o100000 | 0o644;
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(DOS_TIME, 12);
    central.writeUInt16LE(DOS_DATE, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE((mode << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += 30 + name.length + body.length;
  }
  const centralBuffer = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(sorted.length, 8);
  eocd.writeUInt16LE(sorted.length, 10);
  eocd.writeUInt32LE(centralBuffer.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuffer, eocd]);
}

const mcpb = buildZip([
  {
    name: 'manifest.json',
    data: readFileSync(path.join(here, 'mcp', 'manifest.json')),
  },
  { name: 'server.mjs', data: serverBytes },
]);
mkdirSync(path.dirname(outPath), { recursive: true });
rmSync(outPath, { force: true });
writeFileSync(outPath, mcpb);
console.log(`MCPB 构建完成：${outPath}（${(statSync(outPath).size / 1024).toFixed(1)} KB）`);
