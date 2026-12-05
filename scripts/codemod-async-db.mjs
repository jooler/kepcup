#!/usr/bin/env node
/**
 * codemod-async-db: move `@kepcup/core` from synchronous better-sqlite3 to the
 * async `Database` contract (`packages/core/src/data/types.ts`).
 *
 * Everything is located through the TypeScript checker: a call is a DB call
 * when its receiver is typed as a database / statement handle, and a call site
 * needs `await` when its callee's declaration turned async. No source text is
 * matched by regular expressions. Depends on Node built-ins and the
 * repository's own `typescript`.
 *
 *   list       [--slice P1B]                  inventory files, by P1 slice
 *   plan       [--out <dir>] [--json]         read-only analysis
 *   apply      --files <path…|@listfile> --out <dir>
 *              [--no-propagate] [--propagate-roots <dir…>] [--max-rounds N]
 *   verify     [--root <dir>] [--tests <dir>] [--baseline <file>] [--dump-baseline <file>]
 *   selftest
 *
 * `--repo <dir>` points every command at another checkout (an isolated copy
 * for a dry run); it defaults to the repository this script lives in.
 *
 * `apply`, `plan` and `verify` hold one or two TypeScript programs of the
 * whole package, which do not fit Node's default heap: they re-exec themselves
 * once with a larger one (`HEAP_GB`).
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getHeapStatistics } from 'node:v8';
import {
  CORE_SRC,
  CORE_TEST,
  EXEMPT_FILES,
  Scope,
  inventoryTargets,
  resolvePath,
} from './lib/codemod-async-db/constants.mjs';
import { REPO_ROOT, canonPath } from './lib/codemod-async-db/program.mjs';
import { runApply } from './lib/codemod-async-db/runner.mjs';
import {
  planCommand,
  renderDiagnosticsMarkdown,
  renderManualMarkdown,
  summarizeDiagnostics,
} from './lib/codemod-async-db/report.mjs';
import { selftest } from './lib/codemod-async-db/selftest.mjs';
import { verifyCommand } from './lib/codemod-async-db/verify.mjs';

const USAGE = `Usage: node scripts/codemod-async-db.mjs <command> [options]

Commands
  list [--slice P1A|P1B|P1C|P1D|P1E]
      DB-touching files of packages/core/src by P1 slice (exempt files left out).
  plan [--out <dir>] [--json]
      Read-only analysis: DB usage per file and slice, transaction shapes, the
      calls inside transaction callbacks, sync islands, public signatures that
      turn async. Writes plan.json + plan.md + manual-plan.md to --out.
  apply --files <path…|@listfile> --out <dir> [--no-propagate]
        [--propagate-roots <dir…>] [--max-rounds N]
      Rewrites the target files and propagates await / async to every caller
      in packages/core/src. Writes manifest.json + manual.md + diagnostics.* to
      --out.
  verify [--root <dir>] [--tests <dir>] [--baseline <file>] [--dump-baseline <file>]
      Gate of the migration: floating DB promises, transaction scope, leftover
      SqliteDatabase / openDatabase, discarded promises. Exit code 1 on findings.
  selftest
      Runs the built-in fixtures.

Common options
  --repo <dir>    Another checkout to operate on (defaults to this repository).
  Exempt (never rewritten): ${EXEMPT_FILES.map((file) => file.replace(`${CORE_SRC}/`, '')).join(', ')}, ${CORE_SRC}/data/**
`;

/** Heap size (GB) of `apply`, `plan` and `verify`. */
const HEAP_GB = 12;
const HEAVY_COMMANDS = new Set(['apply', 'plan', 'verify']);
/** Set on the re-executed child: it runs with the heap it got instead of spawning again. */
const REEXECUTED_ENV = 'KEPCUP_CODEMOD_LARGE_HEAP';

/**
 * Runs the command again with a larger heap when the current one is smaller.
 * Once: where V8 cannot grant that heap, running out of memory is a clearer
 * end than the same command spawning itself forever.
 */
function withLargeHeap(command, argv) {
  if (!HEAVY_COMMANDS.has(command)) return false;
  if (process.env[REEXECUTED_ENV] === '1') return false;
  if (getHeapStatistics().heap_size_limit >= HEAP_GB * 1024 ** 3) return false;
  const result = spawnSync(
    process.execPath,
    [`--max-old-space-size=${HEAP_GB * 1024}`, fileURLToPath(import.meta.url), command, ...argv],
    { stdio: 'inherit', env: { ...process.env, [REEXECUTED_ENV]: '1' } },
  );
  process.exit(result.status ?? 1);
  return true;
}

function parseArgs(argv) {
  const valueOptions = new Set([
    '--out',
    '--root',
    '--tests',
    '--baseline',
    '--dump-baseline',
    '--repo',
    '--max-rounds',
    '--slice',
  ]);
  const listOptions = new Set(['--files', '--propagate-roots']);
  const options = { _: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (valueOptions.has(arg)) {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) throw new Error(`${arg} needs a value`);
      options[arg.slice(2)] = value;
      index += 1;
    } else if (listOptions.has(arg)) {
      const values = [];
      while (argv[index + 1] !== undefined && !argv[index + 1].startsWith('--'))
        values.push(argv[++index]);
      options[arg.slice(2)] = values;
    } else if (arg.startsWith('--')) {
      options[arg.slice(2)] = true;
    } else options._.push(arg);
  }
  return options;
}

/** Expands `@listfile` entries and resolves paths against the checkout. */
function expandFiles(repo, files) {
  const out = [];
  for (const entry of files) {
    if (entry.startsWith('@')) {
      for (const line of fs.readFileSync(resolvePath(repo, entry.slice(1)), 'utf8').split('\n')) {
        if (line.trim() !== '' && !line.startsWith('#')) out.push(resolvePath(repo, line.trim()));
      }
    } else out.push(resolvePath(repo, entry));
  }
  return out;
}

function listSources(dir) {
  return fs
    .readdirSync(dir, { recursive: true })
    .map((entry) => path.join(dir, entry))
    .filter((file) => file.endsWith('.ts') && fs.statSync(file).isFile());
}

function listCommand({ repo, options }) {
  const slice = options.slice;
  if (slice !== undefined && !/^P1[A-E]$/.test(slice)) throw new Error(`unknown slice: ${slice}`);
  const files = inventoryTargets(repo, slice);
  for (const file of files) console.log(path.relative(repo, file));
  console.error(`${files.length} file(s)${slice === undefined ? '' : ` in ${slice}`}`);
}

function planCli({ repo, options }) {
  const targets = inventoryTargets(repo);
  const scope = new Scope({ root: repo, targets });
  const configPath = `${repo}/packages/core/tsconfig.json`;
  const started = Date.now();
  const { report } = planCommand({
    scope,
    configPath,
    outDir: options.out,
    targets: targets.map((file) => scope.rel(file)),
  });
  const bySlice = Object.fromEntries(
    Object.entries(report.bySlice).map(([slice, row]) => [
      slice,
      `files ${row.files}, prepare ${row.prepare}, transaction ${row.transaction}, islands ${report.islands.filter((island) => island.slice === slice).length}`,
    ]),
  );
  const summary = {
    elapsedMs: Date.now() - started,
    ...report.totals,
    transactionsWhoseCallbackCallsAnotherSlice: report.crossSlice.transactions,
    bySlice,
  };
  if (options.json) process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  else {
    console.log(
      `plan: ${summary.files} files, ${summary.prepare} prepare, ${summary.chained} chained + ${summary.variable} variable statements, ${summary.transactions} transactions (${summary.immediate} immediate)`,
    );
    console.log(
      `signatures turning async: ${summary.signatures} (${summary.publicSignatures} public names); sync islands: ${summary.islands}`,
    );
    console.log(
      `transactions whose callback calls another slice: ${summary.transactionsWhoseCallbackCallsAnotherSlice}`,
    );
    for (const [slice, line] of Object.entries(bySlice)) console.log(`  ${slice}: ${line}`);
  }
  if (options.out !== undefined) {
    const manual = report.manual ?? [];
    fs.writeFileSync(
      path.join(options.out, 'manual-plan.md'),
      renderManualMarkdown(manual, { title: 'Manual work estimated by plan' }),
    );
    console.log(`wrote ${path.join(options.out, 'plan.json')}, plan.md, manual-plan.md`);
  }
}

/**
 * Formats with the repository's prettier options. When they are missing in
 * the checkout (an isolated copy) the options of the repository this script
 * lives in are used; when their plugins need files the checkout does not
 * have, it retries with the same options minus the plugins.
 */
function formatPrettier(repo, files, outDir) {
  const bin = path.join(REPO_ROOT, 'node_modules/prettier/bin/prettier.cjs');
  if (!fs.existsSync(bin)) return 'prettier not found: files left unformatted';
  const run = (args) =>
    spawnSync(process.execPath, [bin, '--write', '--log-level', 'warn', ...args, ...files], {
      cwd: repo,
      encoding: 'utf8',
    });
  // Always an explicit config: without one prettier would silently use its defaults.
  const config = [
    path.join(repo, '.prettierrc.json'),
    path.join(REPO_ROOT, '.prettierrc.json'),
  ].find((file) => fs.existsSync(file));
  if (config === undefined) {
    const result = run([]);
    return result.status === 0
      ? 'prettier with its default options (no .prettierrc.json found)'
      : `prettier exited with ${result.status}: ${result.stderr.slice(0, 300)}`;
  }
  const result = run(['--config', config]);
  if (result.status === 0) return 'prettier';
  const options = JSON.parse(fs.readFileSync(config, 'utf8'));
  delete options.plugins;
  delete options.tailwindStylesheet;
  const fallback = path.join(outDir, 'prettier.fallback.json');
  fs.writeFileSync(fallback, `${JSON.stringify(options, null, 2)}\n`);
  const retried = run(['--config', fallback]);
  return retried.status === 0
    ? `prettier with a plugin-less copy of the repository options (${path.basename(fallback)}); the checkout lacks the files the plugins read`
    : `prettier exited with ${retried.status}: ${retried.stderr.slice(0, 300)}`;
}

function remapLines(items, before, repo) {
  const formatted = new Map();
  const linesOf = (file) => {
    let lines = formatted.get(file);
    if (lines === undefined) {
      lines = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n') : [];
      formatted.set(file, lines);
    }
    return lines;
  };
  const squeeze = (text) => text.replace(/\s+/g, '');
  for (const item of items) {
    if (!(item.line > 0)) continue;
    const old = before.get(`${repo}/${item.file}`);
    if (old === undefined) continue;
    const oldLine = old.split('\n')[item.line - 1] ?? '';
    const fragment = squeeze(oldLine.slice(Math.max(0, (item.column ?? 1) - 1))).slice(0, 40);
    if (fragment.length < 4) continue;
    const needle = fragment.slice(0, 24);
    const lines = linesOf(`${repo}/${item.file}`);
    let best = 0;
    let bestDistance = Infinity;
    for (let index = 0; index < lines.length; index += 1) {
      const at = squeeze(lines[index]).indexOf(needle);
      if (at < 0) continue;
      const distance = Math.abs(index + 1 - item.line);
      if (distance < bestDistance) {
        bestDistance = distance;
        best = index + 1;
      }
    }
    if (best > 0) item.line = best;
  }
}

function applyCommand({ repo, options }) {
  const files = options.files ?? [];
  if (files.length === 0) throw new Error('apply needs --files <path…|@listfile>');
  if (options.out === undefined) throw new Error('apply needs --out <dir>');
  const targets = expandFiles(repo, files);
  for (const target of targets) {
    if (!fs.existsSync(target)) throw new Error(`no such file: ${target}`);
    if (!target.startsWith(`${repo}/`))
      throw new Error(`--files must live under the checkout: ${target}`);
  }
  const propagateRoots = (options['propagate-roots'] ?? []).map((dir) => resolvePath(repo, dir));
  const noPropagate = options['no-propagate'] === true;
  if (noPropagate && propagateRoots.length > 0)
    throw new Error('--no-propagate and --propagate-roots exclude each other');
  const scope = new Scope({ root: repo, targets, propagateRoots, noPropagate });
  const extraFiles = propagateRoots.flatMap((dir) => listSources(dir));
  const started = Date.now();
  const result = runApply({
    scope,
    configPath: `${repo}/packages/core/tsconfig.json`,
    extraFiles,
    maxRounds: Number(options['max-rounds'] ?? 12),
    log: (line) => console.log(line),
  });
  // Write the final text, then hand the changed files to prettier.
  const changed = [...result.overlays.keys()].sort();
  for (const file of changed) fs.writeFileSync(file, result.overlays.get(file));
  const outDir = options.out;
  fs.mkdirSync(outDir, { recursive: true });
  const formatting =
    changed.length === 0 ? 'no file changed' : formatPrettier(repo, changed, outDir);
  if (changed.length > 0 && !formatting.startsWith('no file')) {
    const before = new Map(changed.map((file) => [file, result.overlays.get(file)]));
    remapLines(result.diagnostics, before, repo);
    remapLines(result.manual, before, repo);
  }
  fs.mkdirSync(outDir, { recursive: true });
  const summary = summarizeDiagnostics(result.diagnostics);
  const manifest = {
    command: 'apply',
    repo,
    targets: targets.map((file) => scope.rel(file)),
    noPropagate,
    propagateRoots: propagateRoots.map((dir) => scope.rel(dir)),
    elapsedMs: Date.now() - started,
    stoppedByLimit: result.stoppedByLimit,
    rounds: result.rounds,
    totals: result.total,
    formatting,
    changedFiles: result.changedFiles,
    signatures: result.signatures,
    manual: result.manual,
    diagnostics: summary,
  };
  fs.writeFileSync(path.join(outDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  fs.writeFileSync(path.join(outDir, 'manual.md'), renderManualMarkdown(result.manual));
  fs.writeFileSync(
    path.join(outDir, 'diagnostics.md'),
    renderDiagnosticsMarkdown(result.diagnostics, summary),
  );
  fs.writeFileSync(
    path.join(outDir, 'diagnostics.txt'),
    `${result.diagnostics.map((diagnostic) => `${diagnostic.file}(${diagnostic.line},${diagnostic.column}): error TS${diagnostic.code}: ${diagnostic.message}`).join('\n')}\n`,
  );
  console.log(
    `apply: ${result.changedFiles.length} files changed in ${result.rounds.length} round(s), ${result.total.awaits} await, ${result.total.asyncFns} async functions, ${result.total.transactions} transactions rewritten (${formatting})`,
  );
  console.log(
    `remaining diagnostics: ${summary.total} in ${summary.files} files; manual items: ${result.manual.length}${result.stoppedByLimit ? '; STOPPED AT --max-rounds' : ''}`,
  );
}

function verifyCli({ repo, options }) {
  const findings = verifyCommand({
    repo,
    root: options.root ?? CORE_SRC,
    tests:
      options.tests === undefined
        ? fs.existsSync(path.join(repo, CORE_TEST))
          ? CORE_TEST
          : undefined
        : options.tests,
    baseline: options.baseline === undefined ? undefined : resolvePath(repo, options.baseline),
    dumpBaseline:
      options['dump-baseline'] === undefined
        ? undefined
        : resolvePath(repo, options['dump-baseline']),
    out: options.out === undefined ? undefined : resolvePath(repo, options.out),
    log: (line) => console.log(line),
  });
  console.log(
    `verify: ${findings.new} new finding(s) (${findings.total} before baseline) in ${findings.elapsedMs} ms`,
  );
  if (findings.new > 0) process.exitCode = 1;
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  if (withLargeHeap(command, rest)) return;
  if (command === undefined || command === '--help' || command === '-h' || command === 'help') {
    console.log(USAGE);
    return;
  }
  const options = parseArgs(rest);
  const repo = options.repo === undefined ? REPO_ROOT : canonPath(path.resolve(options.repo));
  if (!fs.existsSync(path.join(repo, 'packages/core/tsconfig.json'))) {
    throw new Error(`not a checkout with packages/core: ${repo}`);
  }
  switch (command) {
    case 'list':
      return listCommand({ repo, options });
    case 'plan':
      return planCli({ repo, options });
    case 'apply':
      return applyCommand({ repo, options });
    case 'verify':
      return verifyCli({ repo, options });
    case 'selftest': {
      const failures = await selftest({ repo: options.repo === undefined ? REPO_ROOT : repo });
      if (failures > 0) process.exitCode = 1;
      return;
    }
    default:
      throw new Error(`unknown command: ${command}\n\n${USAGE}`);
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
  process.exitCode = 1;
});
