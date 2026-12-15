import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';

import {
  AppError,
  GIT_DIFF_MAX_BYTES,
  GIT_STATUS_MAX_FILES,
  type GitChangedFile,
  type GitDiffResult,
  type GitFileStatus,
  type GitStatusResult,
} from '@kepcup/shared';

/**
 * Read-only git workspace view for the Bot detail Git tab.
 *
 * Every command runs the system git CLI directly against the conversation's
 * bound workdir (argv array, no shell). Status uses `--porcelain=v2 -z
 * --branch` so staged/index and working-tree changes, renames, untracked files
 * and conflicts come from one authoritative read. Diff disables external diff
 * helpers and textconv (`--no-ext-diff --no-textconv`) so user-configured
 * commands never execute in the host process, and optional locks are disabled
 * (`GIT_OPTIONAL_LOCKS=0`) so viewing status never writes the workdir's index.
 */

const GIT_PROBE_TIMEOUT_MS = 10_000;
const GIT_STATUS_TIMEOUT_MS = 20_000;
const GIT_DIFF_TIMEOUT_MS = 20_000;
const GIT_STATUS_MAX_BUFFER = 4 * 1024 * 1024;
const GIT_STDERR_MAX_BYTES = 64 * 1024;

interface GitRunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  truncated: boolean;
  spawnError: string | null;
}

function gitProcessEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of [
    'GIT_DIR',
    'GIT_WORK_TREE',
    'GIT_COMMON_DIR',
    'GIT_INDEX_FILE',
    'GIT_OBJECT_DIRECTORY',
    'GIT_ALTERNATE_OBJECT_DIRECTORIES',
    'GIT_PREFIX',
    'GIT_NAMESPACE',
  ]) {
    delete env[key];
  }
  env.GIT_TERMINAL_PROMPT = '0';
  env.GIT_OPTIONAL_LOCKS = '0';
  env.GIT_LITERAL_PATHSPECS = '1';
  return env;
}

function runGit(
  args: string[],
  options: { cwd?: string; maxBytes?: number; timeoutMs?: number } = {},
): Promise<GitRunResult> {
  const maxBytes = options.maxBytes ?? GIT_STATUS_MAX_BUFFER;
  const timeoutMs = options.timeoutMs ?? GIT_STATUS_TIMEOUT_MS;
  return new Promise((resolve) => {
    const child = spawn('git', args, {
      ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
      env: gitProcessEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;
    let truncated = false;
    let timedOut = false;
    let spawnError: string | null = null;
    let settled = false;

    const finish = (code: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        code,
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8'),
        timedOut,
        truncated,
        spawnError,
      });
    };
    const kill = (): void => {
      try {
        child.kill('SIGKILL');
      } catch {
        // already gone
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, timeoutMs);
    timer.unref?.();

    child.stdout?.on('data', (chunk: Buffer) => {
      if (truncated) return;
      if (outBytes + chunk.length > maxBytes) {
        const remain = Math.max(0, maxBytes - outBytes);
        if (remain > 0) {
          outChunks.push(chunk.subarray(0, remain));
          outBytes += remain;
        }
        truncated = true;
        kill();
        return;
      }
      outChunks.push(chunk);
      outBytes += chunk.length;
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (errBytes >= GIT_STDERR_MAX_BYTES) return;
      const take = Math.min(chunk.length, GIT_STDERR_MAX_BYTES - errBytes);
      errChunks.push(chunk.subarray(0, take));
      errBytes += take;
    });
    child.on('error', (error: Error) => {
      spawnError = String(error);
      finish(127);
    });
    child.on('close', (code) => finish(code ?? 1));
  });
}

function gitFailure(result: GitRunResult): string {
  const text = `${result.stderr}\n${result.stdout}`.trim();
  if (text.length === 0) return `git exited with ${String(result.code)}`;
  return text
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .slice(-4)
    .join(' / ');
}

function gitMissing(): AppError {
  return new AppError('GIT_CLI_MISSING', '系统未安装 git 命令行，无法读取工作目录的 git 状态');
}

function splitNul(value: string): string[] {
  return value.split('\0').filter((entry) => entry.length > 0);
}

/** Split a porcelain record into its fixed leading tokens and the trailing path. */
function splitHead(record: string, tokenCount: number): { tokens: string[]; rest: string } | null {
  const tokens: string[] = [];
  let index = 0;
  for (let count = 0; count < tokenCount; count += 1) {
    const space = record.indexOf(' ', index);
    if (space === -1) return null;
    tokens.push(record.slice(index, space));
    index = space + 1;
  }
  return { tokens, rest: record.slice(index) };
}

function statusFromCode(code: string): GitFileStatus | null {
  switch (code) {
    case 'M':
    case 'T':
      return 'modified';
    case 'A':
      return 'added';
    case 'D':
      return 'deleted';
    case 'R':
      return 'renamed';
    case 'C':
      return 'copied';
    case 'U':
      return 'conflicted';
    default:
      return null;
  }
}

function stripStatusPrefix(rawPath: string, prefix: string): string | null {
  const normalized = rawPath.replaceAll('\\', '/');
  const normalizedPrefix = prefix.replaceAll('\\', '/');
  if (normalizedPrefix.length > 0) {
    if (!normalized.startsWith(normalizedPrefix)) return null;
  }
  const relative =
    normalizedPrefix.length > 0 ? normalized.slice(normalizedPrefix.length) : normalized;
  if (relative.length === 0 || relative.startsWith('/') || relative.split('/').includes('..')) {
    return null;
  }
  return relative;
}

export interface ParsedGitStatus {
  branch: string | null;
  head: string | null;
  detached: boolean;
  upstream: string | null;
  ahead: number;
  behind: number;
  files: GitChangedFile[];
  truncated: boolean;
}

/**
 * Parses `git status --porcelain=v2 -z --branch` output. `prefix` is
 * `git rev-parse --show-prefix` (the workdir's path relative to the repo root,
 * empty at the root or `sub/dir/` for a subdirectory workdir) and is stripped
 * so returned paths are always workdir-relative.
 */
export function parsePorcelainV2Status(output: string, prefix = ''): ParsedGitStatus {
  let branch: string | null = null;
  let head: string | null = null;
  let detached = false;
  let upstream: string | null = null;
  let ahead = 0;
  let behind = 0;
  const files: GitChangedFile[] = [];
  let truncated = false;

  const pushFile = (file: GitChangedFile): void => {
    if (files.length >= GIT_STATUS_MAX_FILES) {
      truncated = true;
      return;
    }
    files.push(file);
  };

  const records = output.split('\0');
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index];
    if (record === undefined || record.length === 0) continue;
    if (record.startsWith('# ')) {
      const header = record.replace(/\r?\n$/, '');
      if (header.startsWith('# branch.oid ')) {
        const oid = header.slice('# branch.oid '.length).trim();
        head = oid === '(initial)' ? null : oid;
      } else if (header.startsWith('# branch.head ')) {
        const name = header.slice('# branch.head '.length).trim();
        if (name === '(detached)') {
          detached = true;
          branch = null;
        } else {
          branch = name;
        }
      } else if (header.startsWith('# branch.upstream ')) {
        upstream = header.slice('# branch.upstream '.length).trim() || null;
      } else if (header.startsWith('# branch.ab ')) {
        const match = /^\+(\d+) -(\d+)$/.exec(header.slice('# branch.ab '.length).trim());
        if (match !== null) {
          ahead = Number(match[1]);
          behind = Number(match[2]);
        }
      }
      continue;
    }

    const kind = record[0];
    if (kind === '1') {
      const split = splitHead(record, 8);
      if (split === null) continue;
      const xy = split.tokens[1] ?? '..';
      const path = stripStatusPrefix(split.rest, prefix);
      if (path === null) continue;
      const indexStatus = statusFromCode(xy[0] ?? '.');
      if (xy[0] !== '.' && indexStatus !== null) {
        pushFile({ path, originalPath: null, status: indexStatus, staged: true });
      }
      const worktreeStatus = statusFromCode(xy[1] ?? '.');
      if (xy[1] !== '.' && worktreeStatus !== null) {
        pushFile({ path, originalPath: null, status: worktreeStatus, staged: false });
      }
      continue;
    }
    if (kind === '2') {
      const split = splitHead(record, 9);
      if (split === null) continue;
      const xy = split.tokens[1] ?? '..';
      const path = stripStatusPrefix(split.rest, prefix);
      // With -z the source path is the following NUL-terminated record.
      const originalRaw = records[index + 1];
      index += 1;
      if (path === null) continue;
      const originalPath =
        originalRaw === undefined ? null : stripStatusPrefix(originalRaw, prefix);
      const indexStatus = statusFromCode(xy[0] ?? '.');
      if (xy[0] !== '.' && indexStatus !== null) {
        pushFile({ path, originalPath, status: indexStatus, staged: true });
      }
      const worktreeStatus = statusFromCode(xy[1] ?? '.');
      if (xy[1] !== '.' && worktreeStatus !== null) {
        pushFile({ path, originalPath: null, status: worktreeStatus, staged: false });
      }
      continue;
    }
    if (kind === 'u') {
      const split = splitHead(record, 10);
      if (split === null) continue;
      const path = stripStatusPrefix(split.rest, prefix);
      if (path === null) continue;
      pushFile({ path, originalPath: null, status: 'conflicted', staged: false });
      continue;
    }
    if (kind === '?') {
      const path = stripStatusPrefix(record.slice(2), prefix);
      if (path === null) continue;
      pushFile({ path, originalPath: null, status: 'untracked', staged: false });
    }
  }

  files.sort((left, right) => {
    const byPath = left.path.localeCompare(right.path);
    if (byPath !== 0) return byPath;
    return left.staged === right.staged ? 0 : left.staged ? -1 : 1;
  });
  return { branch, head, detached, upstream, ahead, behind, files, truncated };
}

function isBinaryDiff(diffText: string): boolean {
  return /^(?:Binary files .* differ|GIT binary patch)$/m.test(diffText);
}

function normalizeRepoPath(input: string): string | null {
  const normalized = input.replaceAll('\\', '/').replace(/^\.\//, '');
  if (
    normalized.length === 0 ||
    normalized.startsWith('/') ||
    /^[a-zA-Z]:/.test(normalized) ||
    normalized.includes('\0')
  ) {
    return null;
  }
  const segments = normalized.split('/');
  if (segments.some((segment) => segment.length === 0 || segment === '.' || segment === '..')) {
    return null;
  }
  return normalized;
}

async function probeRepo(workdirPath: string): Promise<'repo' | 'none' | 'missing'> {
  if (!existsSync(workdirPath)) return 'missing';
  const result = await runGit(['-C', workdirPath, 'rev-parse', '--is-inside-work-tree'], {
    timeoutMs: GIT_PROBE_TIMEOUT_MS,
  });
  if (result.spawnError !== null) throw gitMissing();
  if (result.timedOut) {
    throw new AppError('TIMEOUT', '读取 git 仓库信息超时');
  }
  if (result.code !== 0 || result.stdout.trim() !== 'true') return 'none';
  return 'repo';
}

export async function readGitStatus(workdirPath: string): Promise<GitStatusResult> {
  const probe = await probeRepo(workdirPath);
  if (probe !== 'repo') return { isRepo: false };
  const prefixResult = await runGit(['-C', workdirPath, 'rev-parse', '--show-prefix'], {
    timeoutMs: GIT_PROBE_TIMEOUT_MS,
  });
  if (prefixResult.spawnError !== null) throw gitMissing();
  const prefix = prefixResult.code === 0 ? prefixResult.stdout.trim() : '';
  const status = await runGit(
    [
      '-C',
      workdirPath,
      'status',
      '--porcelain=v2',
      '-z',
      '--branch',
      '--untracked-files=all',
      '--',
      '.',
    ],
    { maxBytes: GIT_STATUS_MAX_BUFFER, timeoutMs: GIT_STATUS_TIMEOUT_MS },
  );
  if (status.spawnError !== null) throw gitMissing();
  if (status.timedOut) throw new AppError('TIMEOUT', '读取 git 状态超时');
  if (status.code !== 0 && !status.truncated) {
    throw new AppError('INTERNAL', `读取 git 状态失败：${gitFailure(status)}`);
  }
  const parsed = parsePorcelainV2Status(status.stdout, prefix);
  return {
    isRepo: true,
    branch: parsed.branch,
    head: parsed.head,
    detached: parsed.detached,
    upstream: parsed.upstream,
    ahead: parsed.ahead,
    behind: parsed.behind,
    files: parsed.files,
    truncated: parsed.truncated || status.truncated,
  };
}

export async function readGitDiff(
  workdirPath: string,
  input: { path: string; staged: boolean; originalPath?: string | null },
): Promise<GitDiffResult> {
  const path = normalizeRepoPath(input.path);
  if (path === null) {
    throw new AppError('PATH_OUT_OF_SCOPE', '文件路径不在工作目录内');
  }
  const originalPath =
    input.originalPath !== undefined && input.originalPath !== null
      ? normalizeRepoPath(input.originalPath)
      : null;
  if (input.originalPath !== undefined && input.originalPath !== null && originalPath === null) {
    throw new AppError('PATH_OUT_OF_SCOPE', '原文件路径不在工作目录内');
  }
  const probe = await probeRepo(workdirPath);
  if (probe === 'missing') {
    throw new AppError('WORKDIR_MISSING', '工作目录不存在或不可访问');
  }
  if (probe === 'none') {
    throw new AppError('INVALID_INPUT', '工作目录不是 git 仓库');
  }
  const paths = originalPath !== null && originalPath !== path ? [path, originalPath] : [path];
  const args = [
    '-C',
    workdirPath,
    'diff',
    '--no-ext-diff',
    '--no-textconv',
    '--no-color',
    '--unified=3',
  ];
  if (input.staged) args.push('--cached');
  args.push('--', ...paths);
  let result = await runGit(args, {
    maxBytes: GIT_DIFF_MAX_BYTES,
    timeoutMs: GIT_DIFF_TIMEOUT_MS,
  });
  if (result.spawnError !== null) throw gitMissing();
  if (result.timedOut) throw new AppError('TIMEOUT', '读取 git 差异超时');
  if (result.code !== 0 && !result.truncated) {
    throw new AppError('INTERNAL', `读取 git 差异失败：${gitFailure(result)}`);
  }
  let truncated = result.truncated;

  if (!input.staged && result.stdout.trim().length === 0 && !truncated) {
    const others = await runGit(
      ['-C', workdirPath, 'ls-files', '--others', '--exclude-standard', '-z', '--', path],
      { timeoutMs: GIT_PROBE_TIMEOUT_MS },
    );
    if (others.spawnError !== null) throw gitMissing();
    if (others.code === 0 && splitNul(others.stdout).includes(path)) {
      const untracked = await runGit(
        [
          '-C',
          workdirPath,
          'diff',
          '--no-index',
          '--no-ext-diff',
          '--no-color',
          '--unified=3',
          '--',
          '/dev/null',
          path,
        ],
        { maxBytes: GIT_DIFF_MAX_BYTES, timeoutMs: GIT_DIFF_TIMEOUT_MS },
      );
      if (untracked.spawnError !== null) throw gitMissing();
      if (untracked.timedOut) throw new AppError('TIMEOUT', '读取 git 差异超时');
      if (untracked.code !== 0 && untracked.code !== 1 && !untracked.truncated) {
        throw new AppError('INTERNAL', `读取 git 差异失败：${gitFailure(untracked)}`);
      }
      result = untracked;
      truncated = untracked.truncated;
    }
  }

  const raw = result.stdout;
  const binary = isBinaryDiff(raw);
  return {
    path,
    originalPath: originalPath !== null && originalPath !== path ? originalPath : null,
    diffText: binary ? '' : raw,
    binary,
    truncated,
  };
}
