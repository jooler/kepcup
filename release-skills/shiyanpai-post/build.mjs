#!/usr/bin/env node
/**
 * 构建实研派投稿 CLI 单文件产物：
 *
 *   node build.mjs                 # 写 scripts/shiyanpai-post.mjs（入库）
 *   node build.mjs --out <path>    # 写到指定路径（用于一致性校验 / CI）
 *
 * 依赖来自 `build-deps/package.json` + `build-deps/package-lock.json`（esbuild /
 * marked / sanitize-html 全部锁定精确版本），用 `npm ci` 装到系统临时目录（唯一
 * mkdtemp 目录，用完清理），不污染仓库；esbuild 把 `src/cli.mjs` 打成单个 ESM
 * 文件（Node >= 20，运行时无 node_modules）。产物入库；同源码重复构建应得到相同字节，
 * 且与所在目录布局无关（仓库内 release-skills/shiyanpai-post 或独立仓库根都一致）。
 */
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdtempSync,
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

const here = path.dirname(fileURLToPath(import.meta.url));
const output = path.join(here, 'scripts', 'shiyanpai-post.mjs');
const packageJson = JSON.parse(readFileSync(path.join(here, 'package.json'), 'utf8'));
const mainSource = readFileSync(path.join(here, 'src', 'cli.mjs'), 'utf8');
if (!mainSource.includes(`export const CLI_VERSION = '${packageJson.version}';`)) {
  throw new Error(`src/cli.mjs 的 CLI_VERSION 与 package.json（${packageJson.version}）不一致`);
}

// 构建期依赖的精确版本来自 build-deps/package.json（与 build-deps/package-lock.json 配套）。
const buildDepsDir = path.join(here, 'build-deps');
const buildDeps = JSON.parse(readFileSync(path.join(buildDepsDir, 'package.json'), 'utf8'));
const ESBUILD_VERSION = buildDeps.dependencies?.esbuild;
const MARKED_VERSION = buildDeps.dependencies?.marked;
const SANITIZE_HTML_VERSION = buildDeps.dependencies?.['sanitize-html'];
if (!ESBUILD_VERSION || !MARKED_VERSION || !SANITIZE_HTML_VERSION) {
  throw new Error('build-deps/package.json 缺少 esbuild / marked / sanitize-html 的精确版本');
}
if (!existsSync(path.join(buildDepsDir, 'package-lock.json'))) {
  throw new Error('缺少 build-deps/package-lock.json（构建依赖必须锁版本）');
}

// 可选 `--out <path>`：写到别处用于校验，不覆盖入库产物。
const argv = process.argv.slice(2);
let outPath = output;
for (let index = 0; index < argv.length; index += 1) {
  const arg = argv[index];
  if (arg === '--out') {
    const value = argv[index + 1];
    if (typeof value !== 'string' || value === '') throw new Error('--out 需要一个输出路径');
    outPath = path.resolve(value);
    index += 1;
  } else if (arg.startsWith('--out=')) {
    outPath = path.resolve(arg.slice('--out='.length));
  } else {
    throw new Error(`未知参数：${arg}（仅支持 --out <path>）`);
  }
}

const BANNER = `#!/usr/bin/env node
/*! 实研派投稿 CLI ${packageJson.version}
 * bundled: marked v${MARKED_VERSION} (MIT License, Copyright (c) 2018+ MarkedJS, 2011-2018 Christopher Jeffrey)
 * bundled: sanitize-html v${SANITIZE_HTML_VERSION} (MIT License, Copyright (c) 2013, 2014, 2015 P'unk Avenue LLC)
 */
import { createRequire as __createRequire } from 'node:module';
// sanitize-html 的 CJS 依赖（postcss）会动态 require 内置模块；ESM bundle 需要一个
// 真实的 require 函数，否则 esbuild 的 __require 会抛 "Dynamic require ... not supported"。
const require = __createRequire(import.meta.url);`;

// Windows 上 PATH 里的 npm 是 npm.cmd，execFileSync 不经 shell 无法直接启动。
// 用 npm 自带的 npm-cli.js 经 process.execPath 执行，三端通用且不需要 shell。
const resolveNpmCli = () => {
  const nodeDir = path.dirname(realpathSync(process.execPath));
  const bases = [nodeDir, path.dirname(nodeDir), path.dirname(path.dirname(nodeDir))];
  const candidates = [];
  for (const base of bases) {
    candidates.push(path.join(base, 'node_modules', 'npm', 'bin', 'npm-cli.js'));
    candidates.push(path.join(base, 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'));
  }
  const found = candidates.find((candidate) => existsSync(candidate));
  if (found === undefined) {
    throw new Error(`找不到 npm-cli.js（相对 ${process.execPath}）：${candidates.join('，')}`);
  }
  return found;
};

// esbuild 的模块注释相对 absWorkingDir：在 KepCup 仓库里沿用仓库根（与历史产物一致），
// 在独立仓库里就是本 skill 目录。
const repoRootCandidate = path.resolve(here, '..', '..');
const absRoot = existsSync(path.join(repoRootCandidate, 'apps', 'desktop', 'package.json'))
  ? repoRootCandidate
  : here;

const buildDir = mkdtempSync(path.join(os.tmpdir(), 'shiyanpai-post-cli-build-'));
let esbuild;
try {
  process.stdout.write(
    `安装构建期依赖（npm ci：esbuild@${ESBUILD_VERSION} / marked@${MARKED_VERSION} / sanitize-html@${SANITIZE_HTML_VERSION}）…\n`,
  );
  copyFileSync(path.join(buildDepsDir, 'package.json'), path.join(buildDir, 'package.json'));
  copyFileSync(
    path.join(buildDepsDir, 'package-lock.json'),
    path.join(buildDir, 'package-lock.json'),
  );
  execFileSync(
    process.execPath,
    [resolveNpmCli(), 'ci', '--omit=dev', '--no-audit', '--no-fund', '--loglevel=error'],
    { cwd: buildDir, stdio: 'inherit' },
  );

  const requireFromBuild = createRequire(path.join(buildDir, 'package.json'));
  const installedVersion = (name) =>
    JSON.parse(readFileSync(path.join(buildDir, 'node_modules', name, 'package.json'), 'utf8'))
      .version;
  for (const [name, expected] of [
    ['esbuild', ESBUILD_VERSION],
    ['marked', MARKED_VERSION],
    ['sanitize-html', SANITIZE_HTML_VERSION],
  ]) {
    const actual = installedVersion(name);
    if (actual !== expected) {
      throw new Error(`构建依赖版本漂移：${name} 期望 ${expected}，实际安装 ${actual}`);
    }
  }
  esbuild = requireFromBuild('esbuild');

  const markedDir = path.join(buildDir, 'node_modules', 'marked');
  const markedPackageJson = JSON.parse(readFileSync(path.join(markedDir, 'package.json'), 'utf8'));
  const markedEntry =
    typeof markedPackageJson.module === 'string'
      ? path.join(markedDir, markedPackageJson.module)
      : path.join(markedDir, 'lib', 'marked.cjs');

  const bundleFile = path.join(buildDir, 'shiyanpai-post.mjs');
  await esbuild.build({
    absWorkingDir: absRoot,
    entryPoints: [path.join(here, 'src', 'cli.mjs')],
    outfile: bundleFile,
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

  // esbuild 会在模块注释与 CJS 包装键里写入依赖路径；临时目录名随机，
  // 归一化成稳定占位符，保证同源码在不同机器 / 不同临时目录下字节一致。
  // macOS 的 /var 是 /private/var 的符号链接：esbuild 会按真实路径输出，两种形态都归一化。
  const buildDirs = [...new Set([buildDir, realpathSync(buildDir)])];
  const replaceTokens = new Set();
  for (const dir of buildDirs) {
    const absolute = dir.split(path.sep).join('/');
    const relative = path.relative(absRoot, dir).split(path.sep).join('/');
    if (absolute !== '') replaceTokens.add(absolute);
    if (relative !== '') replaceTokens.add(relative);
  }
  const bundleText = readFileSync(bundleFile, 'utf8');
  let normalized = bundleText;
  for (const token of [...replaceTokens].sort((a, b) => b.length - a.length)) {
    normalized = normalized.split(token).join('<build>');
  }
  // 模块注释 / CJS 包装键里的 skill 源码路径也归一化成 `<skill>/src/<file>`，让
  // 「仓库内 release-skills/shiyanpai-post」与「独立仓库根」两种布局产出相同字节。
  // 只替换本 skill 的 src 文件，避免误伤 node_modules 里同名的 `src/` 路径。
  const skillRelative = path.relative(absRoot, here).split(path.sep).join('/');
  const srcDirPrefix = skillRelative === '' ? 'src/' : `${skillRelative}/src/`;
  for (const name of readdirSync(path.join(here, 'src'))) {
    normalized = normalized.split(`${srcDirPrefix}${name}`).join(`<skill>/src/${name}`);
  }

  writeFileSync(outPath, normalized);
  chmodSync(outPath, 0o755);
  const content = readFileSync(outPath, 'utf8');
  if (!content.startsWith('#!/usr/bin/env node\n')) {
    throw new Error('构建产物缺少 #!/usr/bin/env node shebang');
  }
  process.stdout.write(
    `CLI 构建完成：${outPath}（${(statSync(outPath).size / 1024).toFixed(1)} KB，版本 ${packageJson.version}）\n`,
  );
} finally {
  // esbuild 的常驻服务子进程在 Windows 上会锁住 node_modules 里的 esbuild.exe，
  // 先停服务再删临时目录；maxRetries 兜底其它短暂句柄（npm 子进程刚退出等）。
  await esbuild?.stop?.();
  rmSync(buildDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
