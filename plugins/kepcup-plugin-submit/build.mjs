#!/usr/bin/env node
/**
 * 构建 KepCup 插件投稿的 MCPB 包：
 *
 *   node plugins/kepcup-plugin-submit/build.mjs            # 构建 server.mjs + cli.mjs + MCPB
 *   node plugins/kepcup-plugin-submit/build.mjs --no-zip   # 只构建 server.mjs / cli.mjs（测试用）
 *   node plugins/kepcup-plugin-submit/build.mjs --build-dir <dir>
 *
 * 步骤：
 * 1. 校验 plugin.json / mcp/manifest.json / package.json 的版本、实例字段与 env 注入一致，
 *    以及源码读取的环境变量与清单注入三向一致；
 * 2. 用 apps/desktop 的 esbuild 把 src/main.mjs 与 src/cli.mjs 各打成单文件 ESM
 *    （只用 Node 内置模块，无第三方运行时依赖、离线可构建）；
 * 3. 把 manifest.json + server.mjs + cli.mjs 打成确定性的 mcp/kepcup-plugin-submit.mcpb
 *    （纯 Node 写 ZIP，固定时间戳与权限，跨平台字节一致）。
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildZip } from './src/zip.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..');
const absRoot = existsSync(path.join(repoRoot, 'apps', 'desktop', 'package.json'))
  ? repoRoot
  : here;
const output = path.join(here, 'mcp', 'kepcup-plugin-submit.mcpb');
const skipZip = process.argv.includes('--no-zip');
const buildDirArgIndex = process.argv.indexOf('--build-dir');
const explicitBuildDir = buildDirArgIndex === -1 ? undefined : process.argv[buildDirArgIndex + 1];
if (
  buildDirArgIndex !== -1 &&
  (explicitBuildDir === undefined || explicitBuildDir.startsWith('--'))
) {
  throw new Error('--build-dir 需要目录参数');
}

const BANNER = `/*! KepCup 插件投稿 server / cli
 * 原创代码，无第三方运行时依赖；仅使用 Node 内置模块。
 */`;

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
if (plugin.version !== packageJson.version) {
  throw new Error(
    `版本不一致：plugin.json ${plugin.version} vs package.json ${packageJson.version}`,
  );
}
const mainSource = readFileSync(path.join(here, 'src', 'main.mjs'), 'utf8');
if (!mainSource.includes(`const SERVER_VERSION = '${plugin.version}'`)) {
  throw new Error(`src/main.mjs 的 SERVER_VERSION 与 plugin.json（${plugin.version}）不一致`);
}
const cliSource = readFileSync(path.join(here, 'src', 'cli.mjs'), 'utf8');
if (!cliSource.includes(`const CLI_VERSION = '${plugin.version}'`)) {
  throw new Error(`src/cli.mjs 的 CLI_VERSION 与 plugin.json（${plugin.version}）不一致`);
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
  if (field.title !== config.title) {
    throw new Error(`字段 ${key} 的 title 不一致`);
  }
  if (field.description !== config.description) {
    throw new Error(`字段 ${key} 的 description 不一致`);
  }
}
for (const field of instanceFields) {
  if (!(field.key in userConfig)) {
    throw new Error(`instanceFields.${field.key} 没有在 mcp/manifest.json 的 user_config 里声明`);
  }
}

// env 注入 ↔ 代码读取 ↔ user_config 三向一致
const envMap = mcpManifest.server?.mcp_config?.env ?? {};
for (const [name, template] of Object.entries(envMap)) {
  for (const match of String(template).matchAll(/\$\{user_config\.([^}]+)\}/g)) {
    if (!(match[1] in userConfig)) {
      throw new Error(`env ${name} 引用了未声明的 user_config.${match[1]}`);
    }
  }
}
const srcDir = path.join(here, 'src');
const sourceFiles = readdirSync(srcDir)
  .filter((name) => name.endsWith('.mjs'))
  .sort();
const allSources = sourceFiles
  .map((file) => readFileSync(path.join(srcDir, file), 'utf8'))
  .join('\n');
const usedEnv = new Set(
  [...allSources.matchAll(/process\.env\.(KEPCUP_PLUGIN_SUBMIT_[A-Z0-9_]+)/g)].map(
    (match) => match[1],
  ),
);
const declaredEnv = new Set(Object.keys(envMap));
// 仅本地调试 / 测试使用、不来自 user_config 的环境变量。
const localOnlyEnv = new Set([
  'KEPCUP_PLUGIN_SUBMIT_API_BASE',
  'KEPCUP_PLUGIN_SUBMIT_STATE_DIR',
  'KEPCUP_PLUGIN_SUBMIT_DEBUG',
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
  `清单一致性检查通过（${instanceFields.length} 个实例字段，${declaredEnv.size} 个 env，${sourceFiles.length} 个源码文件）`,
);

// --- 2. esbuild 单文件打包 ----------------------------------------------------------
const requireFromDesktop = createRequire(path.join(repoRoot, 'apps', 'desktop', 'package.json'));
let esbuild;
try {
  esbuild = requireFromDesktop('esbuild');
} catch (error) {
  throw new Error(
    `找不到 esbuild（需要 KepCup 仓库的 apps/desktop 依赖）：${error instanceof Error ? error.message : String(error)}`,
    { cause: error },
  );
}
const buildDir =
  explicitBuildDir === undefined
    ? mkdtempSync(path.join(os.tmpdir(), 'kepcup-plugin-submit-build-'))
    : path.resolve(explicitBuildDir);
const ownsBuildDir = explicitBuildDir === undefined;
try {
  mkdirSync(buildDir, { recursive: true });
  const serverFile = path.join(buildDir, 'server.mjs');
  const cliFile = path.join(buildDir, 'cli.mjs');
  const shared = {
    absWorkingDir: absRoot,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node20',
    sourcemap: false,
    minify: false,
    legalComments: 'inline',
    banner: { js: BANNER },
  };
  await esbuild.build({
    ...shared,
    entryPoints: [path.join(srcDir, 'main.mjs')],
    outfile: serverFile,
  });
  await esbuild.build({
    ...shared,
    entryPoints: [path.join(srcDir, 'cli.mjs')],
    outfile: cliFile,
  });
  console.log(
    `server.mjs 构建完成（${(statSync(serverFile).size / 1024).toFixed(1)} KB）、cli.mjs（${(statSync(cliFile).size / 1024).toFixed(1)} KB）`,
  );

  if (skipZip) {
    console.log('--no-zip：跳过 MCPB 打包');
  } else {
    // --- 3. MCPB（manifest.json + server.mjs + cli.mjs） ---------------------------
    const mcpb = buildZip([
      { name: 'manifest.json', data: readFileSync(path.join(here, 'mcp', 'manifest.json')) },
      { name: 'server.mjs', data: readFileSync(serverFile) },
      { name: 'cli.mjs', data: readFileSync(cliFile) },
    ]);
    rmSync(output, { force: true });
    writeFileSync(output, mcpb);
    console.log(`MCPB 构建完成：${output}（${(statSync(output).size / 1024).toFixed(1)} KB）`);
  }
} finally {
  if (ownsBuildDir) rmSync(buildDir, { recursive: true, force: true });
}
