#!/usr/bin/env node
/**
 * 构建海报生成的 MCPB 包：
 *
 *   node plugins/poster-generator/build.mjs            # 生成技能文件 + server.mjs + MCPB
 *   node plugins/poster-generator/build.mjs --no-zip   # 只构建 server.mjs（测试用）
 *
 * 步骤：
 * 1. 校验 plugin.json / mcp/manifest.json / package.json / src/main.js 版本一致；
 * 2. 校验技能文件与 src/guidance 同源（scripts/gen-skill.mjs --check）；
 * 3. 校验固定 MCPB（无 instances / instanceFields / user_config / env）；
 * 4. 校验 23 款字体资产齐全；
 * 5. 用 apps/desktop 的 esbuild 把 src/main.js 打成单文件 ESM；
 * 6. 把 manifest.json + server.mjs + assets/fonts 打成确定性 MCPB。
 *
 * 构建缓存放在 os.tmpdir()：app-validator 的目录模式不读 .kepcup-ignore。
 */
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..');
const buildDir = path.join(os.tmpdir(), 'kepcup-poster-generator-build');
const stagingDir = path.join(buildDir, 'package');
const output = path.join(here, 'mcp', 'poster-generator.mcpb');
const skipZip = process.argv.includes('--no-zip');

const plugin = JSON.parse(readFileSync(path.join(here, 'plugin.json'), 'utf8'));
const mcpManifest = JSON.parse(readFileSync(path.join(here, 'mcp', 'manifest.json'), 'utf8'));
const packageJson = JSON.parse(readFileSync(path.join(here, 'package.json'), 'utf8'));
const contribution = plugin.contributions?.mcp?.[0];
if (contribution === undefined || contribution.kind !== 'mcpb') {
  throw new Error('plugin.json 缺少 mcpb 贡献');
}

// --- 1. 版本一致 ---------------------------------------------------------------
for (const [label, value] of [
  ['mcp/manifest.json', mcpManifest.version],
  ['package.json', packageJson.version],
]) {
  if (plugin.version !== value) {
    throw new Error(`版本不一致：plugin.json ${plugin.version} vs ${label} ${value}`);
  }
}
const mainSource = readFileSync(path.join(here, 'src', 'main.js'), 'utf8');
if (!mainSource.includes(`const SERVER_VERSION = '${plugin.version}'`)) {
  throw new Error(`src/main.js 的 SERVER_VERSION 与 plugin.json（${plugin.version}）不一致`);
}
console.log(`版本一致：${plugin.version}`);

// --- 2. 技能文件同源 -----------------------------------------------------------
execFileSync('node', [path.join(here, 'scripts', 'gen-skill.mjs')], { cwd: here, stdio: 'inherit' });

// --- 3. 固定 MCPB：没有账号 / 实例 / 配置 --------------------------------------
if (Array.isArray(plugin.instances) && plugin.instances.length > 0) {
  throw new Error('海报生成是固定 MCPB：plugin.json 不应声明 instances（不需要添加账号）');
}
if (Array.isArray(contribution.instanceFields) && contribution.instanceFields.length > 0) {
  throw new Error('海报生成是固定 MCPB：mcp 贡献不应声明 instanceFields');
}
if (mcpManifest.user_config !== undefined) {
  throw new Error('海报生成是固定 MCPB：mcp/manifest.json 不应声明 user_config');
}
if (mcpManifest.server?.mcp_config?.env !== undefined) {
  throw new Error('海报生成是固定 MCPB：mcp/manifest.json 不应注入 env');
}
if (Object.keys(plugin.config ?? {}).length > 0) {
  throw new Error('海报生成不提供插件配置：plugin.json 不应声明 config');
}
if ((plugin.contributions?.mcp ?? []).length !== 1 || contribution.file !== 'mcp/poster-generator.mcpb') {
  throw new Error('海报生成必须恰有一个 mcpb 贡献，且 file = mcp/poster-generator.mcpb');
}
if (mcpManifest.kepcup?.instanceLogin !== undefined || mcpManifest.kepcup?.passwordLogin !== undefined) {
  throw new Error('海报生成是固定 MCPB：mcp/manifest.json 不应声明登录动作');
}
const mcpConfigText = JSON.stringify(mcpManifest.server?.mcp_config ?? {});
if (mcpConfigText.includes('"env"')) {
  throw new Error('海报生成是固定 MCPB：server.mcp_config（含 platform_overrides）不应注入 env');
}
console.log('固定 MCPB 检查通过（无账号、无实例字段、无 user_config、无 env / 登录）');

// --- 4. 字体资产齐全 -----------------------------------------------------------
const { BUILTIN_FONTS } = await import('./src/guidance/fonts.js');
const missing = [];
for (const font of BUILTIN_FONTS) {
  const dir = path.join(here, 'assets', 'fonts', font.id, font.version);
  const index = path.join(dir, 'index.css');
  let ok = false;
  try {
    ok = statSync(index).isFile();
  } catch {
    // 缺少 index.css：保持初始的 ok = false
  }
  if (!ok) {
    missing.push(`${font.id}/${font.version}/index.css`);
    continue;
  }
  const css = readFileSync(index, 'utf8');
  const urls = [
    ...new Set(
      [...css.matchAll(/url\(\s*['"]?([^)'"]+\.woff2)['"]?\s*\)/gi)].map((m) => m[1]),
    ),
  ];
  if (urls.length === 0) {
    missing.push(`${font.id}/${font.version}/*.woff2`);
    continue;
  }
  for (const url of urls) {
    const relative = url.startsWith('/fonts/file/fonts/')
      ? url.slice('/fonts/file/fonts/'.length)
      : url.replace(/^\/+/, '');
    const file = path.join(here, 'assets', 'fonts', ...relative.split('/'));
    try {
      if (!statSync(file).isFile()) missing.push(relative);
    } catch {
      missing.push(relative);
    }
  }
}
if (missing.length > 0) {
  throw new Error(`字体资产缺失（${missing.length} 项）：${missing.slice(0, 5).join('、')}`);
}
console.log(`字体资产齐全：${BUILTIN_FONTS.length} 款`);

// --- 5. esbuild -------------------------------------------------------------------
mkdirSync(buildDir, { recursive: true });
const requireFromDesktop = createRequire(path.join(repoRoot, 'apps', 'desktop', 'package.json'));
const esbuild = requireFromDesktop('esbuild');
const serverFile = path.join(buildDir, 'server.mjs');
await esbuild.build({
  absWorkingDir: here,
  entryPoints: [path.join(here, 'src', 'main.js')],
  outfile: serverFile,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  sourcemap: false,
  minify: false,
  legalComments: 'eof',
});
const serverSize = statSync(serverFile).size;
if (serverSize > 8 * 1024 * 1024) {
  throw new Error(`server.mjs 过大（${(serverSize / 1024 / 1024).toFixed(1)}MB），MCPB 不应携带这么多代码`);
}
console.log(`server.mjs 构建完成（${(serverSize / 1024).toFixed(1)} KB）`);

if (skipZip) {
  console.log('--no-zip：跳过 MCPB 打包');
  process.exit(0);
}

// --- 6. MCPB（manifest.json + server.mjs + assets/） ------------------------------
rmSync(stagingDir, { recursive: true, force: true });
mkdirSync(stagingDir, { recursive: true });
cpSync(path.join(here, 'mcp', 'manifest.json'), path.join(stagingDir, 'manifest.json'));
cpSync(serverFile, path.join(stagingDir, 'server.mjs'));
cpSync(path.join(here, 'assets'), path.join(stagingDir, 'assets'), { recursive: true });

const fixedTime = new Date('1980-01-01T00:00:00Z');
function normalizeTimestamps(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const absolute = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      normalizeTimestamps(absolute);
      chmodSync(absolute, 0o755);
    } else {
      chmodSync(absolute, 0o644);
    }
    utimesSync(absolute, fixedTime, fixedTime);
  }
}
normalizeTimestamps(stagingDir);

function listFiles(dir, base = '') {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  )) {
    const rel = base === '' ? entry.name : `${base}/${entry.name}`;
    if (entry.isDirectory()) out.push(...listFiles(path.join(dir, entry.name), rel));
    else if (entry.isFile()) out.push(rel);
  }
  return out;
}

rmSync(output, { force: true });
try {
  // Feed a sorted file list instead of relying on filesystem traversal order:
  // the same inputs must produce the same MCPB across machines and runs.
  const files = listFiles(stagingDir);
  execFileSync('zip', ['-X', '-q', '-1', '-@', output], {
    cwd: stagingDir,
    input: `${files.join('\n')}\n`,
    env: { ...process.env, TZ: 'UTC' },
  });
} catch (error) {
  throw new Error(`打包失败（需要系统 zip 命令）：${error instanceof Error ? error.message : String(error)}`, {
    cause: error,
  });
}
rmSync(stagingDir, { recursive: true, force: true });
console.log(`MCPB 构建完成：${output}（${(statSync(output).size / 1024 / 1024).toFixed(1)} MB）`);
