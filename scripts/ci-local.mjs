#!/usr/bin/env node
/**
 * 本地一条命令跑完 CI 的 quality job + 全量单测 + 插件测试。
 *
 * 与 `.github/workflows/ci.yml` 的 quality job 对齐，但在本机原生执行：
 *
 *   1. typecheck            pnpm typecheck
 *   2. lint                 eslint（只扫 git 跟踪 + 未跟踪但未被 gitignore 的源码；
 *                           直接 `pnpm lint` 会被本机 gitignored 产物如
 *                           apps/desktop/release、apps/team-server/deploy-out
 *                           污染出几万条错误，CI 干净 checkout 没有这个问题）
 *   3. schema-typecheck     pnpm schema:typecheck
 *   4. schema-generate      pnpm schema:generate:check
 *   5. schema-parity        pnpm schema:parity
 *   6. test                 pnpm test（全量单测，本机约十几分钟）
 *   7. plugins              pnpm test:plugins
 *
 * 任一步失败立即停止并以非零退出码结束。
 *
 * 用法：
 *   pnpm ci:local
 *   node scripts/ci-local.mjs --only lint,typecheck
 *   node scripts/ci-local.mjs --skip test
 *
 * --only / --skip 接受英文逗号分隔的步骤名：
 *   typecheck, lint, schema-typecheck, schema-generate, schema-parity, test, plugins
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const eslintBin = path.join(root, 'node_modules/eslint/bin/eslint.js');
const LINT_PATTERNS = ['*.ts', '*.tsx', '*.js', '*.mjs', '*.cjs', '*.svelte'];
// 单批参数总长度控制在 16k 字符、300 个文件以内：既避免命令行过长，
// 也减少 eslint 冷启动次数（Windows CreateProcess 参数上限约 32k 字符）。
const LINT_BATCH_MAX_CHARS = 16_000;
const LINT_BATCH_MAX_FILES = 300;

function formatDuration(ms) {
  return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;
}

function run(command, args) {
  const result = spawnSync(command, args, { cwd: root, stdio: 'inherit', env: process.env });
  if (result.error !== undefined) throw result.error;
  return result.status ?? 1;
}

/** 优先用当前 pnpm 进程的 JS 入口，避免 PATH 上没有 pnpm。 */
function runPnpm(args) {
  const execPath = process.env.npm_execpath;
  if (execPath !== undefined && existsSync(execPath)) {
    return run(process.execPath, [execPath, ...args]);
  }
  return run('pnpm', args);
}

/** 按参数长度与文件数把文件列表切批。 */
function buildBatches(files) {
  const batches = [];
  let current = [];
  let chars = 0;
  for (const file of files) {
    const wouldOverflow =
      current.length > 0 &&
      (current.length >= LINT_BATCH_MAX_FILES || chars + file.length + 1 > LINT_BATCH_MAX_CHARS);
    if (wouldOverflow) {
      batches.push(current);
      current = [];
      chars = 0;
    }
    current.push(file);
    chars += file.length + 1;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

/** 取 git 跟踪 + 未跟踪但未被 gitignore 的源码文件（过滤掉已删除的路径）。 */
function collectLintFiles() {
  const result = spawnSync(
    'git',
    ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...LINT_PATTERNS],
    { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  );
  if (result.error !== undefined) throw result.error;
  if (result.status !== 0) {
    console.error(`[ci:local] git ls-files 失败：${(result.stderr ?? '').trim()}`);
    return null;
  }
  const files = new Set();
  for (const file of result.stdout.split('\0')) {
    if (file.length > 0 && existsSync(path.join(root, file))) files.add(file);
  }
  return [...files].sort();
}

function runLint() {
  if (!existsSync(eslintBin)) {
    console.error(`[ci:local] 找不到本地 eslint：${eslintBin}（先执行 pnpm install）`);
    return 1;
  }
  const files = collectLintFiles();
  if (files === null) return 1;
  console.log(
    `[ci:local] lint 目标文件：${files.length} 个（git 跟踪 + 未跟踪源码，已排除 gitignored 产物）`,
  );
  if (files.length === 0) return 0;
  const batches = buildBatches(files);
  for (let i = 0; i < batches.length; i += 1) {
    const batch = batches[i];
    console.log(`[ci:local] lint 批次 ${i + 1}/${batches.length}（${batch.length} 文件）`);
    const status = run(process.execPath, [eslintBin, '--no-warn-ignored', ...batch]);
    if (status !== 0) return status;
  }
  return 0;
}

const STEPS = [
  { name: 'typecheck', description: 'pnpm typecheck', run: () => runPnpm(['typecheck']) },
  { name: 'lint', description: 'eslint（仅源码文件，排除 gitignored 产物）', run: runLint },
  {
    name: 'schema-typecheck',
    description: 'pnpm schema:typecheck',
    run: () => runPnpm(['schema:typecheck']),
  },
  {
    name: 'schema-generate',
    description: 'pnpm schema:generate:check',
    run: () => runPnpm(['schema:generate:check']),
  },
  {
    name: 'schema-parity',
    description: 'pnpm schema:parity',
    run: () => runPnpm(['schema:parity']),
  },
  { name: 'test', description: 'pnpm test（全量单测）', run: () => runPnpm(['test']) },
  { name: 'plugins', description: 'pnpm test:plugins', run: () => runPnpm(['test:plugins']) },
];
const STEP_NAMES = new Set(STEPS.map((step) => step.name));

function printUsage() {
  console.log(`用法：node scripts/ci-local.mjs [--only <步骤,…>] [--skip <步骤,…>]
步骤：${STEPS.map((step) => step.name).join(', ')}`);
}

function parseStepList(raw, flag) {
  const names = raw
    .split(',')
    .map((name) => name.trim())
    .filter((name) => name.length > 0);
  if (names.length === 0) {
    console.error(`[ci:local] ${flag} 需要至少一个步骤名`);
    process.exit(1);
  }
  const unknown = names.filter((name) => !STEP_NAMES.has(name));
  if (unknown.length > 0) {
    console.error(`[ci:local] ${flag} 含未知步骤：${unknown.join(', ')}`);
    printUsage();
    process.exit(1);
  }
  return new Set(names);
}

function parseArgs(argv) {
  let only = null;
  let skip = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      printUsage();
      process.exit(0);
    }
    if (arg === '--only' || arg === '--skip') {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) {
        console.error(`[ci:local] ${arg} 缺少参数`);
        process.exit(1);
      }
      i += 1;
      if (arg === '--only') only = parseStepList(value, arg);
      else skip = parseStepList(value, arg);
      continue;
    }
    if (arg.startsWith('--only=')) {
      only = parseStepList(arg.slice('--only='.length), '--only');
      continue;
    }
    if (arg.startsWith('--skip=')) {
      skip = parseStepList(arg.slice('--skip='.length), '--skip');
      continue;
    }
    console.error(`[ci:local] 未知参数：${arg}`);
    printUsage();
    process.exit(1);
  }
  return { only, skip };
}

const { only, skip } = parseArgs(process.argv.slice(2));
const selected = STEPS.filter(
  (step) => (only === null || only.has(step.name)) && (skip === null || !skip.has(step.name)),
);
if (selected.length === 0) {
  console.error('[ci:local] 没有可执行的步骤（--only / --skip 过滤后为空）');
  process.exit(1);
}

const totalStart = Date.now();
for (let i = 0; i < selected.length; i += 1) {
  const step = selected[i];
  console.log(`\n[ci:local] (${i + 1}/${selected.length}) ${step.name} — ${step.description}`);
  const start = Date.now();
  const status = step.run();
  const elapsed = formatDuration(Date.now() - start);
  if (status !== 0) {
    console.error(
      `[ci:local] ✗ ${step.name} 失败（${elapsed}，退出码 ${status}），后续步骤已停止`,
    );
    process.exit(status);
  }
  console.log(`[ci:local] ✓ ${step.name} 通过（${elapsed}）`);
}
console.log(
  `\n[ci:local] 全部通过：${selected.length} 步，总耗时 ${formatDuration(Date.now() - totalStart)}`,
);
