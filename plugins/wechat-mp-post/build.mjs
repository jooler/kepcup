#!/usr/bin/env node
/**
 * 构建微信公众号投稿的 MCPB 包：
 *
 *   node plugins/wechat-mp-post/build.mjs            # 构建 server.mjs + MCPB
 *   node plugins/wechat-mp-post/build.mjs --no-zip   # 只构建 server.mjs（测试用，不依赖系统 zip）
 *
 * 步骤：
 * 1. 校验 plugin.json / mcp/manifest.json 的版本、实例字段与 env 注入是否一致；
 * 2. 用 apps/desktop 的 esbuild 把 src/main.mjs 打成单文件 ESM（无第三方运行时依赖）；
 * 3. 把 manifest.json + server.mjs 打成确定性的 mcp/wechat-mp-post.mcpb。
 *
 * 构建缓存放在 {@link os.tmpdir()} 而不是插件目录：app-validator 的目录模式不读
 * `.kepcup-ignore`，缓存留在插件里会让 `validate plugins/wechat-mp-post` 失败。
 */
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  mkdirSync,
  readFileSync,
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
const buildDir = path.join(os.tmpdir(), 'kepcup-wechat-mp-post-build');
const stagingDir = path.join(buildDir, 'package');
const output = path.join(here, 'mcp', 'wechat-mp-post.mcpb');
const skipZip = process.argv.includes('--no-zip');

const BANNER = `/*! 微信公众号投稿 server
 * 原创代码，无第三方运行时依赖；仅使用 Node 内置模块与全局 fetch / FormData。
 */`;

const plugin = JSON.parse(readFileSync(path.join(here, 'plugin.json'), 'utf8'));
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
const allSources = ['main.mjs', 'api.mjs', 'lib.mjs', 'html.mjs', 'images.mjs', 'session.mjs']
  .map((file) => readFileSync(path.join(here, 'src', file), 'utf8'))
  .join('\n');
const usedEnv = new Set(
  [...allSources.matchAll(/process\.env\.(WECHAT_MP_[A-Z0-9_]+)/g)].map((match) => match[1]),
);
const declaredEnv = new Set(Object.keys(envMap));
const localOnlyEnv = new Set([
  'WECHAT_MP_API_BASE',
  'WECHAT_MP_STATE_DIR',
  'WECHAT_MP_DEBUG',
]);
for (const name of usedEnv) {
  if (!localOnlyEnv.has(name) && !declaredEnv.has(name)) {
    throw new Error(`源码读取 ${name}，但 mcp/manifest.json 没有注入`);
  }
}
for (const name of declaredEnv) {
  if (!usedEnv.has(name)) {
    throw new Error(`mcp/manifest.json 注入了 ${name}，但源码没有读取`);
  }
}
console.log(
  `清单一致性检查通过（${instanceFields.length} 个实例字段，${declaredEnv.size} 个 env）`,
);

// --- 2. esbuild 单文件打包 ----------------------------------------------------------
const requireFromDesktop = createRequire(path.join(repoRoot, 'apps', 'desktop', 'package.json'));
const esbuild = requireFromDesktop('esbuild');
mkdirSync(buildDir, { recursive: true });
const serverFile = path.join(buildDir, 'server.mjs');
await esbuild.build({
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
});
console.log(`server.mjs 构建完成（${(statSync(serverFile).size / 1024).toFixed(1)} KB）`);

if (skipZip) {
  console.log('--no-zip：跳过 MCPB 打包');
  process.exit(0);
}

// --- 3. MCPB（manifest.json + server.mjs） ---------------------------------------
rmSync(stagingDir, { recursive: true, force: true });
mkdirSync(stagingDir, { recursive: true });
cpSync(path.join(here, 'mcp', 'manifest.json'), path.join(stagingDir, 'manifest.json'));
cpSync(serverFile, path.join(stagingDir, 'server.mjs'));

// 固定时间戳与权限位，保证同源码 / 不同 umask 下重复构建字节一致。
const fixedTime = new Date('1980-01-01T00:00:00Z');
for (const file of ['manifest.json', 'server.mjs']) {
  const absolute = path.join(stagingDir, file);
  utimesSync(absolute, fixedTime, fixedTime);
  chmodSync(absolute, 0o644);
}

rmSync(output, { force: true });
try {
  execFileSync('zip', ['-X', '-q', '-9', output, 'manifest.json', 'server.mjs'], {
    cwd: stagingDir,
    stdio: 'inherit',
    env: { ...process.env, TZ: 'UTC' },
  });
} catch (error) {
  throw new Error(
    `打包失败（需要系统 zip 命令）：${error instanceof Error ? error.message : String(error)}`,
    { cause: error },
  );
}
rmSync(stagingDir, { recursive: true, force: true });
console.log(`MCPB 构建完成：${output}（${(statSync(output).size / 1024).toFixed(1)} KB）`);
