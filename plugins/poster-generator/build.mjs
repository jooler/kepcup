#!/usr/bin/env node
/**
 * 构建海报生成的 MCPB 包：
 *
 *   node plugins/poster-generator/build.mjs            # 构建 server.mjs + MCPB
 *   node plugins/poster-generator/build.mjs --no-zip   # 只构建 server.mjs（测试用，不依赖系统 zip）
 *
 * 步骤：
 * 1. 校验 plugin.json / mcp/manifest.json / package.json / src/main.mjs 的版本一致；
 * 2. 校验实例字段 ↔ user_config ↔ env 注入 ↔ 代码读取四向一致；
 * 3. 用 apps/desktop 的 esbuild 把 src/main.mjs 打成单文件 ESM（无运行时依赖）；
 * 4. 把 manifest.json + server.mjs 打成确定性的 mcp/poster-generator.mcpb。
 *
 * 构建缓存放在 {@link os.tmpdir()} 而不是插件目录：app-validator 的目录模式不读
 * `.kepcup-ignore`，缓存留在插件里会让目录校验看到多余文件。
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, cpSync, mkdirSync, readFileSync, rmSync, statSync, utimesSync } from 'node:fs';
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
const mainSource = readFileSync(path.join(here, 'src', 'main.mjs'), 'utf8');
if (!mainSource.includes(`const SERVER_VERSION = '${plugin.version}'`)) {
  throw new Error(`src/main.mjs 的 SERVER_VERSION 与 plugin.json（${plugin.version}）不一致`);
}

// --- 2. 实例字段 ↔ user_config ↔ env ↔ 代码 -------------------------------------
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

// 包内密码登录动作：宿主用表单里的账号 / 密码拉起临时进程调用 loginTool。
const passwordLogin = mcpManifest.kepcup?.passwordLogin;
if (passwordLogin !== undefined) {
  if (typeof passwordLogin.loginTool !== 'string' || passwordLogin.loginTool === '') {
    throw new Error('kepcup.passwordLogin.loginTool 必须是非空工具名');
  }
  const hasSensitiveString = Object.values(userConfig).some(
    (field) => field.sensitive === true && field.type === 'string',
  );
  if (!hasSensitiveString) {
    throw new Error('kepcup.passwordLogin 需要至少一个 sensitive:true 的字符串 user_config 字段');
  }
  const loginStart = mainSource.indexOf('const LOGIN_TOOLS = [');
  const loginEnd = loginStart === -1 ? -1 : mainSource.indexOf('\n];', loginStart);
  const loginSource =
    loginStart === -1 || loginEnd === -1 ? '' : mainSource.slice(loginStart, loginEnd);
  if (!loginSource.includes(`name: '${passwordLogin.loginTool}'`)) {
    throw new Error(
      `kepcup.passwordLogin.loginTool "${passwordLogin.loginTool}" 不在 src/main.mjs 的 LOGIN_TOOLS 里`,
    );
  }
}

const envMap = mcpManifest.server?.mcp_config?.env ?? {};
for (const [name, template] of Object.entries(envMap)) {
  for (const match of String(template).matchAll(/\$\{user_config\.([^}]+)\}/g)) {
    if (!(match[1] in userConfig)) {
      throw new Error(`env ${name} 引用了未声明的 user_config.${match[1]}`);
    }
  }
}
const usedEnv = new Set(
  [...mainSource.matchAll(/process\.env\.(POSTER_GENERATOR_[A-Z0-9_]+)/g)].map((match) => match[1]),
);
const declaredEnv = new Set(Object.keys(envMap));
const localOnlyEnv = new Set([
  'POSTER_GENERATOR_BASE',
  'POSTER_GENERATOR_STATE_DIR',
  'POSTER_GENERATOR_DEBUG',
]);
for (const name of usedEnv) {
  if (!localOnlyEnv.has(name) && !declaredEnv.has(name)) {
    throw new Error(`src/main.mjs 读取 ${name}，但 mcp/manifest.json 没有注入`);
  }
}
for (const name of declaredEnv) {
  if (!usedEnv.has(name)) {
    throw new Error(`mcp/manifest.json 注入了 ${name}，但 src/main.mjs 没有读取`);
  }
}
console.log(
  `清单一致性检查通过（${instanceFields.length} 个实例字段，${declaredEnv.size} 个 env）`,
);

// --- 3. esbuild -------------------------------------------------------------------
mkdirSync(buildDir, { recursive: true });
const requireFromDesktop = createRequire(path.join(repoRoot, 'apps', 'desktop', 'package.json'));
const esbuild = requireFromDesktop('esbuild');
const serverFile = path.join(buildDir, 'server.mjs');
await esbuild.build({
  // 固定工作目录：esbuild 的 source 注释路径与调用 build.mjs 时的 cwd 无关，
  // 从仓库根或插件目录构建得到同一份字节。
  absWorkingDir: here,
  entryPoints: [path.join(here, 'src', 'main.mjs')],
  outfile: serverFile,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  sourcemap: false,
  minify: false,
  legalComments: 'inline',
});
console.log(`server.mjs 构建完成（${(statSync(serverFile).size / 1024).toFixed(1)} KB）`);

if (skipZip) {
  console.log('--no-zip：跳过 MCPB 打包');
  process.exit(0);
}

// --- 4. MCPB（manifest.json + server.mjs） ----------------------------------------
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
