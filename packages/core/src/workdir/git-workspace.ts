import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';

import {
  AppError,
  GIT_COMMIT_FILES_MAX,
  GIT_COMMIT_MESSAGE_MAX_BYTES,
  GIT_DIFF_MAX_BYTES,
  GIT_STATUS_MAX_FILES,
  type GitChangedFile,
  type GitCommit,
  type GitCommitFile,
  type GitCommitRef,
  type GitCommitResult,
  type GitDiffResult,
  type GitFileStatus,
  type GitLogFilter,
  type GitLogResult,
  type GitStatusResult,
} from '@kepcup/shared';

/**
 * Git workspace view for the Bot detail Git tab (VS Code-like source control).
 *
 * Every command runs the system git CLI directly against the conversation's
 * bound workdir (argv array, no shell). Read commands use `--no-ext-diff
 * --no-textconv`, `GIT_TERMINAL_PROMPT=0`, `GIT_LITERAL_PATHSPECS=1` and
 * `GIT_OPTIONAL_LOCKS=0` so viewing status never writes the index. Local
 * write operations (stage / unstage / discard / commit) are called only from
 * the local desktop binding (the team server denies them) and run through
 * `WorkdirRuntime`'s per-workdir serialisation queue.
 */

const GIT_PROBE_TIMEOUT_MS = 10_000;
const GIT_STATUS_TIMEOUT_MS = 20_000;
const GIT_DIFF_TIMEOUT_MS = 20_000;
const GIT_LOG_TIMEOUT_MS = 20_000;
const GIT_WRITE_TIMEOUT_MS = 120_000;
const GIT_STATUS_MAX_BUFFER = 4 * 1024 * 1024;
const GIT_LOG_MAX_BUFFER = 8 * 1024 * 1024;
const GIT_STDERR_MAX_BYTES = 64 * 1024;

interface GitRunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  truncated: boolean;
  spawnError: string | null;
}

function gitProcessEnv(options: { allowLocks?: boolean } = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('GIT_CONFIG_KEY_') || key.startsWith('GIT_CONFIG_VALUE_')) {
      delete env[key];
    }
  }
  for (const key of [
    'GIT_DIR',
    'GIT_WORK_TREE',
    'GIT_COMMON_DIR',
    'GIT_INDEX_FILE',
    'GIT_OBJECT_DIRECTORY',
    'GIT_ALTERNATE_OBJECT_DIRECTORIES',
    'GIT_PREFIX',
    'GIT_NAMESPACE',
    'GIT_CONFIG_COUNT',
    'GIT_CONFIG_PARAMETERS',
    'GIT_EXTERNAL_DIFF',
    'GIT_DIFF_OPTS',
    'GIT_PAGER',
    'PAGER',
  ]) {
    delete env[key];
  }
  env.GIT_TERMINAL_PROMPT = '0';
  if (options.allowLocks === true) delete env.GIT_OPTIONAL_LOCKS;
  else env.GIT_OPTIONAL_LOCKS = '0';
  env.GIT_LITERAL_PATHSPECS = '1';
  return env;
}

function runGit(
  args: string[],
  options: {
    cwd?: string;
    maxBytes?: number;
    timeoutMs?: number;
    input?: string;
    allowLocks?: boolean;
  } = {},
): Promise<GitRunResult> {
  const maxBytes = options.maxBytes ?? GIT_STATUS_MAX_BUFFER;
  const timeoutMs = options.timeoutMs ?? GIT_STATUS_TIMEOUT_MS;
  return new Promise((resolve) => {
    // Disable repository-local fsmonitor hooks for every command: they can run
    // arbitrary host commands on plain `git status`, including readonly polling
    // and team-side reads. -c overrides repo/global config for this invocation.
    const child = spawn('git', ['-c', 'core.fsmonitor=false', ...args], {
      ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
      env: gitProcessEnv({ allowLocks: options.allowLocks === true }),
      stdio: [options.input !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });
    if (options.input !== undefined) {
      child.stdin?.on('error', () => {
        // The child may close stdin early (e.g. commit rejected before reading).
      });
      child.stdin?.end(options.input);
    }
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
      if (timedOut || truncated) {
        // A hook/grandchild may hold inherited stdio pipes open after git dies.
        child.stdout?.destroy();
        child.stderr?.destroy();
        child.stdin?.destroy();
      }
      resolve({
        code,
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8'),
        timedOut,
        truncated,
        spawnError,
      });
    };
    const killTree = (): void => {
      if (child.pid === undefined) {
        try {
          child.kill('SIGKILL');
        } catch {
          // already gone
        }
        return;
      }
      try {
        if (process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch {
        try {
          child.kill('SIGKILL');
        } catch {
          // already gone
        }
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killTree();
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
        killTree();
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
    // On timeout / truncation, resolve as soon as git itself exits instead of
    // waiting for inherited pipes from hooks or filters to close.
    child.on('exit', (code) => {
      if (timedOut || truncated) finish(code);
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
      return 'modified';
    case 'T':
      return 'typeChanged';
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
          '--no-textconv',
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

// --- Graph / commit history (read-only) ----------------------------------------

interface GitHeadContext {
  head: string | null;
  currentRef: string | null;
  upstream: string | null;
  detached: boolean;
}

async function readHeadContext(workdirPath: string): Promise<GitHeadContext> {
  const headResult = await runGit(['-C', workdirPath, 'rev-parse', '--verify', '--quiet', 'HEAD'], {
    timeoutMs: GIT_PROBE_TIMEOUT_MS,
  });
  if (headResult.spawnError !== null) throw gitMissing();
  const head = headResult.code === 0 ? headResult.stdout.trim() || null : null;

  const branchResult = await runGit(
    ['-C', workdirPath, 'symbolic-ref', '--quiet', '--short', 'HEAD'],
    { timeoutMs: GIT_PROBE_TIMEOUT_MS },
  );
  if (branchResult.spawnError !== null) throw gitMissing();
  const currentRef = branchResult.code === 0 ? branchResult.stdout.trim() || null : null;

  const upstreamResult = await runGit(
    ['-C', workdirPath, 'rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'],
    { timeoutMs: GIT_PROBE_TIMEOUT_MS },
  );
  if (upstreamResult.spawnError !== null) throw gitMissing();
  const upstream =
    upstreamResult.code === 0 && !upstreamResult.stdout.trim().startsWith('-')
      ? upstreamResult.stdout.trim() || null
      : null;
  return { head, currentRef, upstream, detached: head !== null && currentRef === null };
}

async function resolveUpstreamOid(workdirPath: string, upstream: string): Promise<string | null> {
  if (upstream.startsWith('-')) return null;
  const result = await runGit(
    ['-C', workdirPath, 'rev-parse', '--verify', '--quiet', `${upstream}^{commit}`],
    { timeoutMs: GIT_PROBE_TIMEOUT_MS },
  );
  if (result.spawnError !== null) throw gitMissing();
  return result.code === 0 ? result.stdout.trim() || null : null;
}

function parseCommitDecorations(raw: string, currentRef: string | null): GitCommitRef[] {
  const refs: GitCommitRef[] = [];
  const seen = new Set<string>();
  const add = (kind: GitCommitRef['kind'], name: string, isCurrent: boolean): void => {
    if (name.length === 0) return;
    const key = `${kind}:${name}`;
    if (seen.has(key)) return;
    seen.add(key);
    refs.push({ name, kind, isCurrent });
  };
  for (const rawToken of raw.split(',')) {
    let token = rawToken.trim();
    if (token.length === 0) continue;
    let explicitHead = false;
    if (token.includes(' -> ')) {
      const [left, right] = token.split(' -> ');
      token = (right ?? '').trim();
      if ((left ?? '').trim() === 'HEAD') explicitHead = true;
      // Symbolic remote HEAD (e.g. origin/HEAD -> origin/main) should not be shown.
      if (!explicitHead && left?.trim().startsWith('refs/remotes/')) continue;
    }
    if (token === 'HEAD' || token.length === 0) continue;
    let kind: GitCommitRef['kind'];
    if (token.startsWith('tag: ')) {
      token = token.slice('tag: '.length).trim();
      kind = 'tag';
      if (token.startsWith('refs/tags/')) token = token.slice('refs/tags/'.length);
    } else if (token.startsWith('refs/heads/')) {
      kind = 'local';
      token = token.slice('refs/heads/'.length);
    } else if (token.startsWith('refs/remotes/')) {
      kind = 'remote';
      token = token.slice('refs/remotes/'.length);
    } else if (token.startsWith('refs/tags/')) {
      kind = 'tag';
      token = token.slice('refs/tags/'.length);
    } else {
      continue;
    }
    if (token.length === 0) continue;
    if (kind === 'remote' && token.endsWith('/HEAD')) continue;
    const isCurrent =
      kind === 'local' && (explicitHead || (currentRef !== null && token === currentRef));
    add(kind, token, isCurrent);
  }
  const kindRank: Record<GitCommitRef['kind'], number> = { local: 0, remote: 1, tag: 2 };
  refs.sort((left, right) => {
    if (left.isCurrent !== right.isCurrent) return left.isCurrent ? -1 : 1;
    if (left.kind !== right.kind) return kindRank[left.kind] - kindRank[right.kind];
    return left.name.localeCompare(right.name);
  });
  return refs;
}

function truncateUtf8Bytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  // Decoding a byte slice that cuts a multi-byte sequence yields trailing
  // replacement characters; strip those so no broken glyph is returned.
  return Buffer.from(text, 'utf8')
    .subarray(0, maxBytes)
    .toString('utf8')
    .replace(/\uFFFD+$/u, '');
}

export function parseGitLogOutput(
  output: string,
  limit: number,
  currentRef: string | null = null,
): { commits: GitCommit[]; hasMore: boolean } {
  const commits: GitCommit[] = [];
  let recordCount = 0;
  for (const record of output.split('\0')) {
    if (record.length === 0) continue;
    const fields = record.split('\x1f');
    if (fields.length < 8) continue;
    recordCount += 1;
    if (commits.length >= limit) continue;
    const hash = fields[0] ?? '';
    const shortHash = fields[1] ?? hash.slice(0, 7);
    const parents = (fields[2] ?? '')
      .split(' ')
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
    const authorName = fields[3] ?? '';
    const authorEmail = fields[4] ?? '';
    const timestamp = Number(fields[5] ?? '0');
    const message = truncateUtf8Bytes(
      (fields.slice(7).join('\x1f') ?? '').replace(/\r?\n$/, ''),
      GIT_COMMIT_MESSAGE_MAX_BYTES,
    );
    const subject = message.split(/\r?\n/, 1)[0] ?? '';
    commits.push({
      hash,
      shortHash,
      parents,
      authorName,
      authorEmail,
      authoredAt: Number.isFinite(timestamp) ? Math.max(0, timestamp) * 1000 : 0,
      subject,
      message,
      refs: parseCommitDecorations(fields[6] ?? '', currentRef),
    });
  }
  return { commits, hasMore: recordCount > limit };
}

async function requireRepoPath(workdirPath: string): Promise<{ prefix: string }> {
  const probe = await probeRepo(workdirPath);
  if (probe === 'missing') {
    throw new AppError('WORKDIR_MISSING', '工作目录不存在或不可访问');
  }
  if (probe === 'none') {
    throw new AppError('INVALID_INPUT', '工作目录不是 git 仓库');
  }
  const prefixResult = await runGit(['-C', workdirPath, 'rev-parse', '--show-prefix'], {
    timeoutMs: GIT_PROBE_TIMEOUT_MS,
  });
  if (prefixResult.spawnError !== null) throw gitMissing();
  return { prefix: prefixResult.code === 0 ? prefixResult.stdout.trim() : '' };
}

export async function readGitLog(
  workdirPath: string,
  input: { limit: number; skip: number; filter: GitLogFilter },
): Promise<GitLogResult> {
  const { prefix } = await requireRepoPath(workdirPath);
  const context = await readHeadContext(workdirPath);
  const empty: GitLogResult = {
    commits: [],
    hasMore: false,
    truncated: false,
    head: context.head,
    currentRef: context.currentRef,
    upstream: context.upstream,
    detached: context.detached,
  };
  if (context.head === null && input.filter === 'auto') return empty;

  const format = '%H%x1f%h%x1f%P%x1f%aN%x1f%aE%x1f%at%x1f%D%x1f%B';
  const args = [
    '-C',
    workdirPath,
    '-c',
    'i18n.logOutputEncoding=UTF-8',
    'log',
    '--topo-order',
    '--decorate=full',
    `--format=${format}`,
    '-z',
    `-n${input.limit + 1}`,
    `--skip=${input.skip}`,
  ];
  if (input.filter === 'all') {
    // Explicit ref namespaces only: --all would also include refs/stash and
    // refs/notes commits, which are not part of the Graph's ref model.
    args.push('--branches', '--remotes', '--tags');
    if (context.head !== null) args.push(context.head);
  } else {
    args.push(context.head!);
    if (context.upstream !== null) {
      const upstreamOid = await resolveUpstreamOid(workdirPath, context.upstream);
      if (upstreamOid !== null && upstreamOid !== context.head) args.push(upstreamOid);
    }
  }
  // At the repository root the whole history belongs to the workdir: adding a
  // `.` pathspec would enable history simplification, hiding merge/empty
  // commits and rewriting parent relationships. Only scope subdirectory
  // workdirs with a pathspec.
  if (prefix.length > 0) args.push('--', '.');
  const result = await runGit(args, {
    maxBytes: GIT_LOG_MAX_BUFFER,
    timeoutMs: GIT_LOG_TIMEOUT_MS,
  });
  if (result.spawnError !== null) throw gitMissing();
  if (result.timedOut) throw new AppError('TIMEOUT', '读取 git 提交历史超时');
  if (result.code !== 0 && !result.truncated) {
    throw new AppError('INTERNAL', `读取 git 提交历史失败：${gitFailure(result)}`);
  }
  let output = result.stdout;
  if (result.truncated) {
    // Drop an incomplete trailing record cut off by the output cap.
    const lastNul = output.lastIndexOf('\0');
    output = lastNul >= 0 ? output.slice(0, lastNul + 1) : '';
  }
  const parsed = parseGitLogOutput(output, input.limit, context.currentRef);
  return {
    commits: parsed.commits,
    hasMore: parsed.hasMore && !result.truncated,
    truncated: result.truncated,
    head: context.head,
    currentRef: context.currentRef,
    upstream: context.upstream,
    detached: context.detached,
  };
}

function requireGitOid(value: string, label: string): string {
  const normalized = value.trim().toLowerCase();
  if (!/^[0-9a-f]{4,64}$/.test(normalized)) {
    throw new AppError('INVALID_INPUT', `${label} 不是有效的提交哈希`);
  }
  return normalized;
}

async function resolveFirstParent(workdirPath: string, commit: string): Promise<string | null> {
  const result = await runGit(
    ['-C', workdirPath, 'rev-list', '--parents', '-n', '1', commit, '--'],
    { timeoutMs: GIT_PROBE_TIMEOUT_MS },
  );
  if (result.spawnError !== null) throw gitMissing();
  if (result.code !== 0) {
    throw new AppError('INVALID_INPUT', `找不到提交 ${commit}`);
  }
  const tokens = result.stdout
    .trim()
    .split(/\s+/)
    .filter((token) => token.length > 0);
  return tokens.length > 1 ? (tokens[1] ?? null) : null;
}

async function emptyTreeHash(workdirPath: string): Promise<string> {
  const result = await runGit(['-C', workdirPath, 'hash-object', '-t', 'tree', '/dev/null'], {
    timeoutMs: GIT_PROBE_TIMEOUT_MS,
  });
  if (result.spawnError !== null) throw gitMissing();
  return result.code === 0 && result.stdout.trim().length > 0
    ? result.stdout.trim()
    : '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
}

function commitStatusFromCode(code: string): GitFileStatus | null {
  switch (code.charAt(0)) {
    case 'A':
      return 'added';
    case 'M':
      return 'modified';
    case 'D':
      return 'deleted';
    case 'R':
      return 'renamed';
    case 'C':
      return 'copied';
    case 'T':
      return 'typeChanged';
    default:
      return null;
  }
}

export function parseCommitFilesOutput(
  output: string,
  prefix = '',
): { files: GitCommitFile[]; truncated: boolean } {
  const tokens = splitNul(output);
  const files: GitCommitFile[] = [];
  let truncated = false;
  let index = 0;
  while (index < tokens.length) {
    const rawStatus = tokens[index++] ?? '';
    if (rawStatus.length === 0) continue;
    const statusCode = rawStatus.charAt(0);
    let oldRaw: string | null = null;
    let newRaw: string | null;
    if (statusCode === 'R' || statusCode === 'C') {
      oldRaw = tokens[index++] ?? null;
      newRaw = tokens[index++] ?? null;
    } else {
      newRaw = tokens[index++] ?? null;
    }
    if (newRaw === null) break;
    const path = stripStatusPrefix(newRaw, prefix);
    if (path === null) continue;
    const status = commitStatusFromCode(rawStatus);
    if (status === null) continue;
    let originalPath = oldRaw !== null ? stripStatusPrefix(oldRaw, prefix) : null;
    if (originalPath === path) originalPath = null;
    if (files.length >= GIT_COMMIT_FILES_MAX) {
      truncated = true;
      continue;
    }
    files.push({
      path,
      originalPath,
      status,
    });
  }
  files.sort((left, right) => left.path.localeCompare(right.path));
  return { files, truncated };
}

export async function readGitCommitFiles(
  workdirPath: string,
  input: { commit: string; parent?: string | null },
): Promise<{ files: GitCommitFile[]; truncated: boolean }> {
  const { prefix } = await requireRepoPath(workdirPath);
  const commit = requireGitOid(input.commit, 'commit');
  const parent =
    input.parent === undefined
      ? await resolveFirstParent(workdirPath, commit)
      : input.parent === null
        ? null
        : requireGitOid(input.parent, 'parent');
  const args = ['-C', workdirPath];
  if (parent === null) {
    args.push(
      'diff-tree',
      '--root',
      '--no-commit-id',
      '-r',
      '--name-status',
      '-z',
      '--find-renames=50%',
      commit,
    );
  } else {
    args.push('diff', '--name-status', '-z', '--find-renames=50%', '--no-ext-diff', parent, commit);
  }
  args.push('--', '.');
  const result = await runGit(args, {
    maxBytes: GIT_LOG_MAX_BUFFER,
    timeoutMs: GIT_LOG_TIMEOUT_MS,
  });
  if (result.spawnError !== null) throw gitMissing();
  if (result.timedOut) throw new AppError('TIMEOUT', '读取提交文件列表超时');
  if (result.code !== 0 && !result.truncated) {
    throw new AppError('INTERNAL', `读取提交文件列表失败：${gitFailure(result)}`);
  }
  return parseCommitFilesOutput(result.stdout, prefix);
}

export async function readGitCommitDiff(
  workdirPath: string,
  input: { commit: string; parent?: string | null; path: string; originalPath?: string | null },
): Promise<GitDiffResult> {
  const probe = await probeRepo(workdirPath);
  if (probe === 'missing') {
    throw new AppError('WORKDIR_MISSING', '工作目录不存在或不可访问');
  }
  if (probe === 'none') {
    throw new AppError('INVALID_INPUT', '工作目录不是 git 仓库');
  }
  const commit = requireGitOid(input.commit, 'commit');
  const parent =
    input.parent === undefined
      ? await resolveFirstParent(workdirPath, commit)
      : input.parent === null
        ? null
        : requireGitOid(input.parent, 'parent');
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
  const paths = originalPath !== null && originalPath !== path ? [path, originalPath] : [path];
  const base = parent ?? (await emptyTreeHash(workdirPath));
  const result = await runGit(
    [
      '-C',
      workdirPath,
      'diff',
      '--no-ext-diff',
      '--no-textconv',
      '--no-color',
      '--unified=3',
      base,
      commit,
      '--',
      ...paths,
    ],
    { maxBytes: GIT_DIFF_MAX_BYTES, timeoutMs: GIT_DIFF_TIMEOUT_MS },
  );
  if (result.spawnError !== null) throw gitMissing();
  if (result.timedOut) throw new AppError('TIMEOUT', '读取 git 差异超时');
  if (result.code !== 0 && !result.truncated) {
    throw new AppError('INTERNAL', `读取 git 差异失败：${gitFailure(result)}`);
  }
  const raw = result.stdout;
  const binary = isBinaryDiff(raw);
  return {
    path,
    originalPath: originalPath !== null && originalPath !== path ? originalPath : null,
    diffText: binary ? '' : raw,
    binary,
    truncated: result.truncated,
  };
}

// --- local write operations (desktop-local Git tab; team server denies) --------

function normalizeGitPaths(paths: readonly string[]): string[] {
  if (paths.length === 0) {
    throw new AppError('INVALID_INPUT', '至少需要一个文件路径');
  }
  const normalized: string[] = [];
  for (const raw of paths) {
    const path = normalizeRepoPath(raw);
    if (path === null) {
      throw new AppError('PATH_OUT_OF_SCOPE', '文件路径不在工作目录内');
    }
    if (!normalized.includes(path)) normalized.push(path);
  }
  return normalized;
}

async function requireWriteRepo(workdirPath: string): Promise<void> {
  const probe = await probeRepo(workdirPath);
  if (probe === 'missing') {
    throw new AppError('WORKDIR_MISSING', '工作目录不存在或不可访问');
  }
  if (probe === 'none') {
    throw new AppError('INVALID_INPUT', '工作目录不是 git 仓库');
  }
}

function writeFailure(prefix: string, result: GitRunResult): AppError {
  if (result.spawnError !== null) return gitMissing();
  if (result.timedOut) return new AppError('TIMEOUT', `${prefix}超时`);
  return new AppError('GIT_WRITE_FAILED', `${prefix}失败：${gitFailure(result)}`);
}

export async function stageGitPaths(workdirPath: string, paths: readonly string[]): Promise<void> {
  const normalized = normalizeGitPaths(paths);
  await requireWriteRepo(workdirPath);
  const result = await runGit(['-C', workdirPath, 'add', '-A', '--', ...normalized], {
    allowLocks: true,
    timeoutMs: GIT_STATUS_TIMEOUT_MS,
  });
  if (result.spawnError !== null) throw gitMissing();
  if (result.timedOut || result.code !== 0) throw writeFailure('暂存更改', result);
}

export async function unstageGitPaths(
  workdirPath: string,
  files: readonly { path: string; originalPath?: string | null }[],
): Promise<void> {
  if (files.length === 0) {
    throw new AppError('INVALID_INPUT', '至少需要一个文件路径');
  }
  const normalized: string[] = [];
  for (const file of files) {
    for (const raw of [file.path, ...(file.originalPath ? [file.originalPath] : [])]) {
      const path = normalizeRepoPath(raw);
      if (path === null) {
        throw new AppError('PATH_OUT_OF_SCOPE', '文件路径不在工作目录内');
      }
      if (!normalized.includes(path)) normalized.push(path);
    }
  }
  await requireWriteRepo(workdirPath);
  const headCheck = await runGit(['-C', workdirPath, 'rev-parse', '--verify', '--quiet', 'HEAD'], {
    timeoutMs: GIT_PROBE_TIMEOUT_MS,
  });
  if (headCheck.spawnError !== null) throw gitMissing();
  const args =
    headCheck.code === 0
      ? ['-C', workdirPath, 'restore', '--staged', '--', ...normalized]
      : ['-C', workdirPath, 'rm', '--cached', '-r', '-f', '-q', '--', ...normalized];
  const result = await runGit(args, {
    allowLocks: true,
    timeoutMs: GIT_STATUS_TIMEOUT_MS,
  });
  if (result.spawnError !== null) throw gitMissing();
  if (result.timedOut || result.code !== 0) throw writeFailure('取消暂存', result);
}

export async function discardGitPaths(
  workdirPath: string,
  paths: readonly string[],
): Promise<void> {
  const normalized = normalizeGitPaths(paths);
  await requireWriteRepo(workdirPath);
  // `restore --worktree` restores tracked files from the index (staged changes
  // stay intact) and refuses untracked paths instead of deleting them.
  const result = await runGit(['-C', workdirPath, 'restore', '--worktree', '--', ...normalized], {
    allowLocks: true,
    timeoutMs: GIT_STATUS_TIMEOUT_MS,
  });
  if (result.spawnError !== null) throw gitMissing();
  if (result.timedOut || result.code !== 0) throw writeFailure('放弃更改', result);
}

export async function commitGitChanges(
  workdirPath: string,
  input: { message: string; stageAll?: boolean },
): Promise<GitCommitResult> {
  if (input.message.trim().length === 0) {
    throw new AppError('INVALID_INPUT', '提交信息不能为空');
  }
  const { prefix } = await requireRepoPath(workdirPath);
  if (prefix.length > 0) {
    // The Git tab shows only the workdir subtree, but git commits the whole
    // shared index. Refuse rather than silently committing staged changes
    // outside the visible workdir. stageAll only stages the subtree itself, so
    // checking before staging avoids leaving partial index changes on reject.
    const staged = await runGit(
      ['-C', workdirPath, 'diff', '--cached', '--name-only', '-z', '--no-renames'],
      { maxBytes: GIT_LOG_MAX_BUFFER, timeoutMs: GIT_STATUS_TIMEOUT_MS },
    );
    if (staged.spawnError !== null) throw gitMissing();
    if (staged.timedOut || staged.code !== 0) throw writeFailure('检查暂存区', staged);
    const outside = splitNul(staged.stdout).filter(
      (repoPath) => !repoPath.replaceAll('\\', '/').startsWith(prefix),
    );
    if (outside.length > 0) {
      throw new AppError(
        'GIT_WRITE_FAILED',
        `暂存区包含工作目录之外的改动（如 ${outside[0] ?? ''}），已拒绝提交；请先取消暂存这些文件`,
      );
    }
  }
  if (input.stageAll === true) {
    const stageResult = await runGit(['-C', workdirPath, 'add', '--all', '--', '.'], {
      allowLocks: true,
      timeoutMs: GIT_STATUS_TIMEOUT_MS,
    });
    if (stageResult.spawnError !== null) throw gitMissing();
    if (stageResult.timedOut || stageResult.code !== 0) {
      throw writeFailure('暂存更改', stageResult);
    }
  }
  const message = input.message.endsWith('\n') ? input.message : `${input.message}\n`;
  const commitResult = await runGit(['-C', workdirPath, 'commit', '--quiet', '--file', '-'], {
    allowLocks: true,
    input: message,
    timeoutMs: GIT_WRITE_TIMEOUT_MS,
  });
  if (commitResult.spawnError !== null) throw gitMissing();
  if (commitResult.timedOut || commitResult.code !== 0) {
    throw writeFailure('提交', commitResult);
  }
  const headResult = await runGit(['-C', workdirPath, 'log', '-1', '--format=%H%x1f%s', 'HEAD'], {
    timeoutMs: GIT_PROBE_TIMEOUT_MS,
  });
  if (headResult.spawnError !== null) throw gitMissing();
  if (headResult.code !== 0) {
    throw new AppError('GIT_WRITE_FAILED', `提交成功但读取新提交失败：${gitFailure(headResult)}`);
  }
  const [hash = '', subject = ''] = headResult.stdout.trim().split('\x1f');
  return { hash, subject };
}
