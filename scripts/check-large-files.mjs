#!/usr/bin/env node
/**
 * 大文件守卫：阻止未走 Git LFS 的大文件进入普通 git 对象。
 *
 * 背景：GitHub 对单个文件有 100 MB 硬限制（GH001），大二进制一旦进入普通 blob，
 * 即使后续提交转成 LFS 指针，旧 blob 仍留在历史中，整条分支推送都会被拒绝。
 *
 * 用法：
 *   node scripts/check-large-files.mjs --staged
 *     pre-commit：检查暂存区文件，非 LFS 且 ≥ 50 MB 则拒绝。
 *   node scripts/check-large-files.mjs --push < refs
 *     pre-push：stdin 为 git 传入的 `<local ref> <local oid> <remote ref> <remote oid>` 行，
 *     扫描待推范围历史中非 LFS 且 ≥ 100 MB 的 blob。
 *   node scripts/check-large-files.mjs --ci [--base <commit>]
 *     CI：扫描 PR/push 范围（基准取 --base 或 CHECK_LARGE_FILES_CI_BASE）的同样超限 blob；
 *     基准缺失时退化为扫描 HEAD 可达历史。
 *
 * 说明：LFS 指针文件只有约 130 字节，必然低于阈值，因此按 blob 大小即可排除 LFS 指针。
 * 本地钩子可用 `SKIP_LARGE_FILE_CHECK=1` 紧急绕过（CI 模式不生效）。
 */
import { spawnSync } from 'node:child_process';
import process from 'node:process';

// GitHub 的文件大小提示/上限按十进制 MB（100.00 MB = 100,000,000 字节），阈值保持一致。
const KB = 1000;
const MB = 1000 * 1000;
const SKIP_ENV = 'SKIP_LARGE_FILE_CHECK';

function readLimitEnv(name, fallback) {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

const STAGED_LIMIT = readLimitEnv('CHECK_LARGE_FILES_STAGED_LIMIT_BYTES', 50 * MB);
const PUSH_LIMIT = readLimitEnv('CHECK_LARGE_FILES_PUSH_LIMIT_BYTES', 100 * MB);

function runGit(args, options = {}) {
  const result = spawnSync('git', args, {
    cwd: options.cwd,
    input: options.input,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  return result;
}

function gitOrThrow(args, options) {
  const result = runGit(args, options);
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || '').trim();
    throw new Error(`git ${args.join(' ')} 失败：${detail || `exit ${result.status}`}`);
  }
  return result;
}

function formatSize(bytes) {
  if (bytes >= MB) return `${(bytes / MB).toFixed(1)} MB`;
  if (bytes >= KB) return `${(bytes / KB).toFixed(1)} KB`;
  return `${bytes} B`;
}

async function readStdin() {
  if (process.stdin.isTTY) return '';
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function getBlobSizes(oids) {
  const unique = [...new Set(oids)];
  const sizes = new Map();
  if (unique.length === 0) return sizes;
  const out = gitOrThrow(['cat-file', '--batch-check=%(objectname) %(objecttype) %(objectsize)'], {
    input: `${unique.join('\n')}\n`,
  }).stdout;
  for (const line of out.split('\n')) {
    if (!line) continue;
    const [oid, type, size] = line.split(' ');
    if (type === 'blob') sizes.set(oid, Number(size));
  }
  return sizes;
}

function getStagedEntries() {
  const names = gitOrThrow([
    'diff',
    '--cached',
    '--name-only',
    '--diff-filter=ACMR',
    '--no-renames',
    '-z',
  ])
    .stdout.split('\0')
    .filter(Boolean);
  if (names.length === 0) return [];
  const index = gitOrThrow(['ls-files', '-s', '-z']).stdout;
  const oidByPath = new Map();
  for (const entry of index.split('\0')) {
    if (!entry) continue;
    const tab = entry.indexOf('\t');
    if (tab < 0) continue;
    const meta = entry.slice(0, tab).split(' ');
    oidByPath.set(entry.slice(tab + 1), meta[1]);
  }
  return names
    .map((filePath) => ({ path: filePath, oid: oidByPath.get(filePath) }))
    .filter((entry) => Boolean(entry.oid));
}

function scanStaged(limit) {
  const entries = getStagedEntries();
  const sizes = getBlobSizes(entries.map((entry) => entry.oid));
  const violations = [];
  for (const entry of entries) {
    const size = sizes.get(entry.oid);
    if (size !== undefined && size >= limit) {
      violations.push({ ...entry, size });
    }
  }
  return violations;
}

function scanHistory(revArgs, limit) {
  const list = gitOrThrow(['rev-list', '--objects', ...revArgs]).stdout;
  if (!list) return [];
  const oids = [];
  const pathByOid = new Map();
  for (const line of list.split('\n')) {
    if (!line) continue;
    const space = line.indexOf(' ');
    const oid = space < 0 ? line : line.slice(0, space);
    const filePath = space < 0 ? '' : line.slice(space + 1);
    oids.push(oid);
    if (filePath && !pathByOid.has(oid)) pathByOid.set(oid, filePath);
  }
  const sizes = getBlobSizes(oids);
  const violations = [];
  for (const [oid, size] of sizes) {
    if (size >= limit) {
      violations.push({ oid, size, path: pathByOid.get(oid) ?? '(unknown path)' });
    }
  }
  return violations;
}

function scanPush(stdin, limit) {
  const lines = stdin
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const violations = new Map();
  for (const line of lines) {
    const [localRef, localOid, , remoteOid] = line.split(/\s+/);
    if (!localOid || /^0+$/.test(localOid)) continue;
    const hasRemote = Boolean(remoteOid) && !/^0+$/.test(remoteOid);
    let found;
    try {
      found = scanHistory(hasRemote ? [localOid, `^${remoteOid}`] : [localOid], limit);
    } catch (error) {
      if (!hasRemote) throw error;
      // 远端 oid 不在本地对象库（例如强制推送的旧基准）时退化为扫描该引用的全部可达历史。
      found = scanHistory([localOid], limit);
    }
    for (const item of found) {
      violations.set(`${item.oid}:${item.path}`, { ...item, ref: localRef ?? '' });
    }
  }
  return [...violations.values()];
}

function scanCi(baseFromArg, limit) {
  const base = (baseFromArg ?? process.env.CHECK_LARGE_FILES_CI_BASE ?? '').trim();
  const revArgs = ['HEAD'];
  if (base && !/^0+$/.test(base)) {
    const verified = runGit(['rev-parse', '--verify', '--quiet', `${base}^{commit}`]);
    if (verified.status === 0) {
      revArgs.push(`^${base}`);
    } else {
      console.warn(
        `[check-large-files] 基准 ${base} 不在本地历史（浅克隆？），改为扫描 HEAD 可达历史`,
      );
    }
  }
  return scanHistory(revArgs, limit);
}

function report(kind, violations, limit) {
  const heading =
    kind === 'staged'
      ? `暂存区存在 ≥ ${formatSize(limit)} 且未走 Git LFS 的文件`
      : kind === 'push'
        ? `待推送历史中存在 ≥ ${formatSize(limit)} 且未走 Git LFS 的大文件（GitHub 单文件上限 100 MB，推送会被拒绝）`
        : `PR/push 范围历史中存在 ≥ ${formatSize(limit)} 且未走 Git LFS 的大文件`;
  const fix =
    kind === 'staged'
      ? '请先把匹配规则加入 .gitattributes 并执行 `git lfs track "<pattern>"`（或把该文件移出仓库），再把 LFS 指针提交。'
      : '请用 `git lfs track` 将其迁移为 LFS 指针，或从历史中移除该 blob（改写历史后需与远端协调）。';
  const bypass = kind === 'ci' ? '' : `\n本地紧急绕过：${SKIP_ENV}=1（不适用于 CI）`;
  const lines = violations.map(
    (item) =>
      `  - ${formatSize(item.size)}  ${item.path}  (blob ${item.oid}${item.ref ? `, ref ${item.ref}` : ''})`,
  );
  console.error(`[check-large-files] ✖ ${heading}：\n${lines.join('\n')}\n${fix}${bypass}`);
}

function printHelp() {
  console.log(
    '用法：node scripts/check-large-files.mjs --staged | --push | --ci [--base <commit>]',
  );
}

async function main() {
  const argv = process.argv.slice(2);
  let mode = '';
  let base;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--staged' || arg === '--push' || arg === '--ci') {
      mode = arg.slice(2);
    } else if (arg === '--base') {
      base = argv[i + 1];
      i += 1;
      if (!base) throw new Error('--base 缺少 commit 参数');
    } else if (arg === '--help' || arg === '-h') {
      printHelp();
      return 0;
    } else {
      console.error(`[check-large-files] 未知参数：${arg}`);
      printHelp();
      return 2;
    }
  }
  if (!mode) {
    printHelp();
    return 2;
  }
  if (mode !== 'ci' && process.env[SKIP_ENV] === '1') {
    console.error(`[check-large-files] 已设置 ${SKIP_ENV}=1，跳过 ${mode} 检查`);
    return 0;
  }

  const limit = mode === 'staged' ? STAGED_LIMIT : PUSH_LIMIT;
  let violations;
  if (mode === 'staged') {
    violations = scanStaged(limit);
  } else if (mode === 'push') {
    violations = scanPush(await readStdin(), limit);
  } else {
    violations = scanCi(base, limit);
  }

  if (violations.length > 0) {
    report(mode, violations, limit);
    return 1;
  }
  const scope = mode === 'staged' ? '暂存区' : mode === 'push' ? '待推送范围' : 'CI 检查范围';
  console.log(`[check-large-files] ${scope}：未发现超限的非 LFS 大文件`);
  return 0;
}

process.exitCode = await main().catch((error) => {
  console.error(`[check-large-files] ${error instanceof Error ? error.message : String(error)}`);
  return 2;
});
