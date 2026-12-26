import { spawn } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';

import {
  AppError,
  GIT_COMMIT_FILES_MAX,
  GIT_COMMIT_MESSAGE_MAX_BYTES,
  GIT_DIFF_MAX_BYTES,
  GIT_STATUS_MAX_FILES,
  isSafeGitRefName,
  type GitBranch,
  type GitBranchesResult,
  type GitChangedFile,
  type GitCommit,
  type GitCommitFile,
  type GitCommitRef,
  type GitCommitResult,
  type GitDiffResult,
  type GitFileStatus,
  type GitLogFilter,
  type GitLogResult,
  type GitRemote,
  type GitRemotesResult,
  type GitRemoteTagsResult,
  type GitStash,
  type GitStashPushResult,
  type GitStashesResult,
  type GitStatusResult,
  type GitTag,
  type GitTagsResult,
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
const GIT_NETWORK_TIMEOUT_MS = 180_000;
const GIT_STATUS_MAX_BUFFER = 4 * 1024 * 1024;
const GIT_LOG_MAX_BUFFER = 8 * 1024 * 1024;
const GIT_REF_LIST_MAX_BUFFER = 1024 * 1024;
const GIT_STDERR_MAX_BYTES = 64 * 1024;

interface GitRunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  truncated: boolean;
  spawnError: string | null;
}

function gitProcessEnv(
  options: { allowLocks?: boolean; literalPathspec?: boolean } = {},
): NodeJS.ProcessEnv {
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
  // No git command here ever needs an interactive editor: commit uses
  // `--file -` / `--no-edit`, tags use `-m`, merge commits from pull must not
  // block waiting for one.
  env.GIT_EDITOR = 'true';
  env.GIT_SEQUENCE_EDITOR = 'true';
  env.GIT_MERGE_AUTOEDIT = 'no';
  if (options.allowLocks === true) delete env.GIT_OPTIONAL_LOCKS;
  else env.GIT_OPTIONAL_LOCKS = '0';
  env.GIT_LITERAL_PATHSPECS = options.literalPathspec === false ? '0' : '1';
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
    literalPathspec?: boolean;
  } = {},
): Promise<GitRunResult> {
  const maxBytes = options.maxBytes ?? GIT_STATUS_MAX_BUFFER;
  const timeoutMs = options.timeoutMs ?? GIT_STATUS_TIMEOUT_MS;
  return new Promise((resolve) => {
    // Disable repository-local fsmonitor hooks for every command: they can run
    // arbitrary host commands on plain `git status`, including readonly polling
    // and team-side reads. -c overrides repo/global config for this invocation.
    const child = spawn(
      'git',
      ['-c', 'core.fsmonitor=false', '-c', 'protocol.ext.allow=never', ...args],
      {
        ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
        env: gitProcessEnv({
          allowLocks: options.allowLocks === true,
          ...(options.literalPathspec !== undefined
            ? { literalPathspec: options.literalPathspec }
            : {}),
        }),
        stdio: [options.input !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
      },
    );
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
  // One rev-parse yields the workdir prefix plus the git-dir paths that tell
  // whether a rebase is in progress (VS Code shows "Abort Rebase" then).
  const revParse = await runGit(
    [
      '-C',
      workdirPath,
      'rev-parse',
      '--show-prefix',
      '--git-path',
      'rebase-merge',
      '--git-path',
      'rebase-apply',
    ],
    { maxBytes: 64 * 1024, timeoutMs: GIT_PROBE_TIMEOUT_MS },
  );
  if (revParse.spawnError !== null) throw gitMissing();
  const revLines = revParse.code === 0 ? revParse.stdout.split(/\r?\n/) : [];
  const prefix = (revLines[0] ?? '').trim();
  const rebaseInProgress = revLines
    .slice(1, 3)
    .filter((line) => line.length > 0)
    .some((line) => existsSync(path.resolve(workdirPath, line.trim())));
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
    rebaseInProgress,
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
  input: { message: string; stageAll?: boolean; amend?: boolean; signoff?: boolean },
): Promise<GitCommitResult> {
  const amend = input.amend === true;
  if (input.message.trim().length === 0 && !amend) {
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
  const commitArgs = ['-C', workdirPath, 'commit', '--quiet'];
  if (amend) commitArgs.push('--amend');
  if (input.signoff === true) commitArgs.push('--signoff');
  if (input.message.trim().length > 0) commitArgs.push('--file', '-');
  else commitArgs.push('--no-edit');
  const commitResult = await runGit(commitArgs, {
    allowLocks: true,
    ...(input.message.trim().length > 0 ? { input: message } : {}),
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

// --- branches / tags / remotes / stashes / network operations ----------------

function assertRefToken(raw: string, label: string): string {
  const value = raw.trim();
  if (!isSafeGitRefName(value)) {
    throw new AppError('INVALID_INPUT', `${label}名称无效`);
  }
  return value;
}

async function validateNewBranchName(workdirPath: string, raw: string): Promise<string> {
  const value = assertRefToken(raw, '分支');
  const result = await runGit(['-C', workdirPath, 'check-ref-format', '--branch', value], {
    timeoutMs: GIT_PROBE_TIMEOUT_MS,
  });
  if (result.spawnError !== null) throw gitMissing();
  if (result.timedOut) throw new AppError('TIMEOUT', '校验分支名称超时');
  if (result.code !== 0) {
    throw new AppError('INVALID_INPUT', `分支名称无效：${value}`);
  }
  return value;
}

async function validateNewTagName(workdirPath: string, raw: string): Promise<string> {
  const value = assertRefToken(raw, '标签');
  const result = await runGit(['-C', workdirPath, 'check-ref-format', `refs/tags/${value}`], {
    timeoutMs: GIT_PROBE_TIMEOUT_MS,
  });
  if (result.spawnError !== null) throw gitMissing();
  if (result.timedOut) throw new AppError('TIMEOUT', '校验标签名称超时');
  if (result.code !== 0) {
    throw new AppError('INVALID_INPUT', `标签名称无效：${value}`);
  }
  return value;
}

function normalizeRemoteName(raw: string): string {
  const value = raw.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value)) {
    throw new AppError('INVALID_INPUT', '远程仓库名称无效');
  }
  return value;
}

function hasControlChar(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function normalizeRemoteUrl(raw: string): string {
  const value = raw.trim();
  if (value.length === 0 || value.length > 2048 || value.startsWith('-') || hasControlChar(value)) {
    throw new AppError('INVALID_INPUT', '远程仓库地址无效');
  }
  return value;
}

async function ensureCommitish(
  workdirPath: string,
  raw: string,
  label: string,
): Promise<{ ref: string; oid: string }> {
  const ref = assertRefToken(raw, label);
  const result = await runGit(
    ['-C', workdirPath, 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`],
    { timeoutMs: GIT_PROBE_TIMEOUT_MS },
  );
  if (result.spawnError !== null) throw gitMissing();
  if (result.timedOut) throw new AppError('TIMEOUT', `解析${label}超时`);
  const oid = result.stdout.trim();
  if (result.code !== 0 || !/^[0-9a-f]{4,64}$/i.test(oid)) {
    throw new AppError('INVALID_INPUT', `${label}不存在：${ref}`);
  }
  return { ref, oid };
}

export async function readGitBranches(workdirPath: string): Promise<GitBranchesResult> {
  await requireRepoPath(workdirPath);
  const context = await readHeadContext(workdirPath);
  const result = await runGit(
    [
      '-C',
      workdirPath,
      'for-each-ref',
      '--format=%(refname:short)%1f%(refname)%1f%(objectname)%1f%(upstream:short)%1f%(HEAD)',
      'refs/heads',
      'refs/remotes',
    ],
    { maxBytes: GIT_REF_LIST_MAX_BUFFER, timeoutMs: GIT_LOG_TIMEOUT_MS },
  );
  if (result.spawnError !== null) throw gitMissing();
  if (result.timedOut) throw new AppError('TIMEOUT', '读取分支列表超时');
  if (result.code !== 0 && !result.truncated) {
    throw new AppError('INTERNAL', `读取分支列表失败：${gitFailure(result)}`);
  }
  const local: GitBranch[] = [];
  const remote: GitBranch[] = [];
  for (const line of result.stdout.split('\n')) {
    if (line.length === 0) continue;
    const [name = '', full = '', hash = '', upstream = '', head = ''] = line.split('\x1f');
    if (name.length === 0) continue;
    const isRemote = full.startsWith('refs/remotes/');
    if (isRemote && name.endsWith('/HEAD')) continue;
    const entry: GitBranch = {
      name,
      isRemote,
      isCurrent: !isRemote && head === '*',
      upstream: !isRemote && upstream.length > 0 ? upstream : null,
      hash,
    };
    if (isRemote) remote.push(entry);
    else local.push(entry);
  }
  const byName = (left: GitBranch, right: GitBranch): number => left.name.localeCompare(right.name);
  local.sort(byName);
  remote.sort(byName);
  return {
    branches: [...local, ...remote],
    detached: context.detached,
    currentRef: context.currentRef,
  };
}

export async function readGitTags(workdirPath: string): Promise<GitTagsResult> {
  await requireRepoPath(workdirPath);
  const result = await runGit(
    [
      '-C',
      workdirPath,
      'for-each-ref',
      '--format=%(refname:short)%1f%(objectname)%1f%(*objectname)',
      'refs/tags',
    ],
    { maxBytes: GIT_REF_LIST_MAX_BUFFER, timeoutMs: GIT_LOG_TIMEOUT_MS },
  );
  if (result.spawnError !== null) throw gitMissing();
  if (result.timedOut) throw new AppError('TIMEOUT', '读取标签列表超时');
  if (result.code !== 0 && !result.truncated) {
    throw new AppError('INTERNAL', `读取标签列表失败：${gitFailure(result)}`);
  }
  const tags: GitTag[] = [];
  for (const line of result.stdout.split('\n')) {
    if (line.length === 0) continue;
    const [name = '', objectHash = '', derefHash = ''] = line.split('\x1f');
    if (name.length === 0) continue;
    tags.push({ name, hash: derefHash || objectHash });
  }
  tags.sort((left, right) => left.name.localeCompare(right.name));
  return { tags };
}

export async function readGitRemotes(workdirPath: string): Promise<GitRemotesResult> {
  await requireRepoPath(workdirPath);
  const result = await runGit(['-C', workdirPath, 'remote', '-v'], {
    maxBytes: GIT_REF_LIST_MAX_BUFFER,
    timeoutMs: GIT_PROBE_TIMEOUT_MS,
  });
  if (result.spawnError !== null) throw gitMissing();
  if (result.timedOut) throw new AppError('TIMEOUT', '读取远程仓库列表超时');
  if (result.code !== 0 && !result.truncated) {
    throw new AppError('INTERNAL', `读取远程仓库列表失败：${gitFailure(result)}`);
  }
  const map = new Map<string, { fetchUrl: string; pushUrl: string | null }>();
  for (const line of result.stdout.split('\n')) {
    const match = /^(\S+)\t(.+) \((fetch|push)\)$/.exec(line);
    if (match === null) continue;
    const name = match[1]!;
    const url = match[2]!;
    const kind = match[3];
    const entry = map.get(name) ?? { fetchUrl: '', pushUrl: null };
    if (kind === 'fetch') entry.fetchUrl = url;
    else entry.pushUrl = url;
    map.set(name, entry);
  }
  const remotes: GitRemote[] = [...map.entries()]
    .map(([name, entry]) => ({
      name,
      fetchUrl: entry.fetchUrl,
      pushUrl: entry.pushUrl ?? entry.fetchUrl,
    }))
    .sort((left, right) => left.name.localeCompare(right.name));
  return { remotes };
}

export async function readGitStashes(workdirPath: string): Promise<GitStashesResult> {
  await requireRepoPath(workdirPath);
  const result = await runGit(
    ['-C', workdirPath, 'stash', 'list', '--format=%gd%x1f%H%x1f%P%x1f%ct%x1f%gs'],
    { maxBytes: GIT_REF_LIST_MAX_BUFFER, timeoutMs: GIT_LOG_TIMEOUT_MS },
  );
  if (result.spawnError !== null) throw gitMissing();
  if (result.timedOut) throw new AppError('TIMEOUT', '读取贮藏列表超时');
  if (result.code !== 0 && !result.truncated) {
    throw new AppError('INTERNAL', `读取贮藏列表失败：${gitFailure(result)}`);
  }
  const stashes: GitStash[] = [];
  for (const line of result.stdout.split('\n')) {
    if (line.length === 0) continue;
    const [ref = '', hash = '', parents = '', timestamp = '0', message = ''] = line.split('\x1f');
    const indexMatch = /^stash@\{(\d+)\}$/.exec(ref);
    if (indexMatch === null || hash.length === 0) continue;
    const seconds = Number(timestamp);
    const parentList = parents.split(' ').filter((token) => token.length > 0);
    stashes.push({
      index: Number(indexMatch[1]),
      ref,
      hash,
      parent: parentList[0] ?? null,
      untracked: parentList[2] ?? null,
      message,
      createdAt: Number.isFinite(seconds) ? Math.max(0, seconds) * 1000 : 0,
    });
  }
  stashes.sort((left, right) => left.index - right.index);
  return { stashes };
}

async function requireRemoteName(workdirPath: string, raw: string): Promise<string> {
  const name = normalizeRemoteName(raw);
  const { remotes } = await readGitRemotes(workdirPath);
  if (!remotes.some((remote) => remote.name === name)) {
    throw new AppError('INVALID_INPUT', `远程仓库不存在：${name}`);
  }
  return name;
}

export async function checkoutGitRef(
  workdirPath: string,
  input: { ref: string; create?: boolean; startPoint?: string | null },
): Promise<void> {
  await requireWriteRepo(workdirPath);
  if (input.create === true) {
    const name = await validateNewBranchName(workdirPath, input.ref);
    // Pass the original ref token (not the resolved oid) so `git checkout -b`
    // keeps automatic upstream tracking for e.g. `origin/feature`.
    const startPoint =
      input.startPoint !== undefined && input.startPoint !== null && input.startPoint.length > 0
        ? (await ensureCommitish(workdirPath, input.startPoint, '起点')).ref
        : null;
    const args = ['-C', workdirPath, 'checkout', '--quiet', '-b', name];
    if (startPoint !== null) args.push(startPoint);
    const result = await runGit(args, { allowLocks: true, timeoutMs: GIT_WRITE_TIMEOUT_MS });
    if (result.spawnError !== null) throw gitMissing();
    if (result.timedOut || result.code !== 0) {
      throw writeFailure('创建并切换分支', result);
    }
    return;
  }
  const ref = assertRefToken(input.ref, '引用');
  const localRef = await runGit(
    ['-C', workdirPath, 'show-ref', '--verify', '--quiet', `refs/heads/${ref}`],
    { timeoutMs: GIT_PROBE_TIMEOUT_MS },
  );
  if (localRef.spawnError !== null) throw gitMissing();
  if (localRef.timedOut) throw new AppError('TIMEOUT', '解析引用超时');
  let args: string[];
  if (localRef.code === 0) {
    args = ['-C', workdirPath, 'checkout', '--quiet', ref];
  } else {
    const { oid } = await ensureCommitish(workdirPath, ref, '引用');
    args = ['-C', workdirPath, 'checkout', '--quiet', '--detach', oid];
  }
  const result = await runGit(args, { allowLocks: true, timeoutMs: GIT_WRITE_TIMEOUT_MS });
  if (result.spawnError !== null) throw gitMissing();
  if (result.timedOut || result.code !== 0) {
    throw writeFailure('切换分支', result);
  }
}

export async function pullGit(
  workdirPath: string,
  input: { rebase?: boolean; remote?: string; branch?: string } = {},
): Promise<void> {
  await requireWriteRepo(workdirPath);
  const hasRemote = input.remote !== undefined && input.remote.length > 0;
  const hasBranch = input.branch !== undefined && input.branch.length > 0;
  if (hasRemote !== hasBranch) {
    throw new AppError('INVALID_INPUT', '拉取指定分支时需要同时指定远程仓库和分支');
  }
  const args = ['-C', workdirPath, 'pull'];
  if (input.rebase === true) args.push('--rebase');
  if (hasRemote && hasBranch) {
    args.push(
      await requireRemoteName(workdirPath, input.remote!),
      assertRefToken(input.branch!, '分支'),
    );
  }
  const result = await runGit(args, {
    allowLocks: true,
    timeoutMs: GIT_NETWORK_TIMEOUT_MS,
  });
  if (result.spawnError !== null) throw gitMissing();
  if (result.timedOut || result.code !== 0) throw writeFailure('拉取', result);
}

export async function pushGit(
  workdirPath: string,
  input: { remote?: string; branch?: string; setUpstream?: boolean; force?: boolean },
): Promise<void> {
  await requireWriteRepo(workdirPath);
  const remote =
    input.remote !== undefined ? await requireRemoteName(workdirPath, input.remote) : null;
  const branch = input.branch !== undefined ? assertRefToken(input.branch, '分支') : null;
  if (branch !== null && remote === null) {
    throw new AppError('INVALID_INPUT', '推送分支时需要指定远程仓库');
  }
  if (input.setUpstream === true && (remote === null || branch === null)) {
    throw new AppError('INVALID_INPUT', '设置上游分支需要指定远程仓库和分支');
  }
  const args = ['-C', workdirPath, 'push'];
  if (input.force === true) args.push('--force-with-lease');
  if (input.setUpstream === true) args.push('--set-upstream');
  if (remote !== null) args.push(remote);
  if (branch !== null) args.push(branch);
  const result = await runGit(args, {
    allowLocks: true,
    timeoutMs: GIT_NETWORK_TIMEOUT_MS,
  });
  if (result.spawnError !== null) throw gitMissing();
  if (result.timedOut || result.code !== 0) throw writeFailure('推送', result);
}

export async function fetchGit(
  workdirPath: string,
  input: { remote?: string; prune?: boolean; all?: boolean } = {},
): Promise<void> {
  await requireWriteRepo(workdirPath);
  if (input.remote !== undefined && input.all === true) {
    throw new AppError('INVALID_INPUT', '不能同时指定远程仓库和全部远程');
  }
  const args = ['-C', workdirPath, 'fetch'];
  if (input.remote !== undefined) {
    args.push(await requireRemoteName(workdirPath, input.remote));
  } else if (input.all === true) {
    args.push('--all');
  }
  if (input.prune === true) args.push('--prune');
  const result = await runGit(args, {
    allowLocks: true,
    timeoutMs: GIT_NETWORK_TIMEOUT_MS,
  });
  if (result.spawnError !== null) throw gitMissing();
  if (result.timedOut || result.code !== 0) throw writeFailure('获取', result);
}

export async function createGitBranch(
  workdirPath: string,
  input: { name: string; checkout?: boolean; startPoint?: string | null },
): Promise<void> {
  await requireWriteRepo(workdirPath);
  const name = await validateNewBranchName(workdirPath, input.name);
  const startPoint =
    input.startPoint !== undefined && input.startPoint !== null && input.startPoint.length > 0
      ? (await ensureCommitish(workdirPath, input.startPoint, '起点')).ref
      : null;
  const args = ['-C', workdirPath];
  if (input.checkout === true) args.push('checkout', '--quiet', '-b', name);
  else args.push('branch', name);
  if (startPoint !== null) args.push(startPoint);
  const result = await runGit(args, { allowLocks: true, timeoutMs: GIT_WRITE_TIMEOUT_MS });
  if (result.spawnError !== null) throw gitMissing();
  if (result.timedOut || result.code !== 0) {
    throw writeFailure(input.checkout === true ? '创建并切换分支' : '创建分支', result);
  }
}

export async function deleteGitBranch(
  workdirPath: string,
  input: { name: string; force?: boolean },
): Promise<void> {
  await requireWriteRepo(workdirPath);
  const name = assertRefToken(input.name, '分支');
  const context = await readHeadContext(workdirPath);
  if (context.currentRef === name) {
    throw new AppError('INVALID_INPUT', '不能删除当前所在的分支');
  }
  const flag = input.force === true ? '-D' : '-d';
  const result = await runGit(['-C', workdirPath, 'branch', flag, name], {
    allowLocks: true,
    timeoutMs: GIT_WRITE_TIMEOUT_MS,
  });
  if (result.spawnError !== null) throw gitMissing();
  if (result.timedOut || result.code !== 0) throw writeFailure('删除分支', result);
}

export async function renameGitBranch(
  workdirPath: string,
  input: { oldName: string; newName: string },
): Promise<void> {
  await requireWriteRepo(workdirPath);
  const oldName = assertRefToken(input.oldName, '分支');
  const newName = await validateNewBranchName(workdirPath, input.newName);
  const result = await runGit(['-C', workdirPath, 'branch', '-m', oldName, newName], {
    allowLocks: true,
    timeoutMs: GIT_WRITE_TIMEOUT_MS,
  });
  if (result.spawnError !== null) throw gitMissing();
  if (result.timedOut || result.code !== 0) throw writeFailure('重命名分支', result);
}

export async function undoLastGitCommit(workdirPath: string): Promise<void> {
  await requireWriteRepo(workdirPath);
  const parent = await runGit(
    ['-C', workdirPath, 'rev-parse', '--verify', '--quiet', 'HEAD~1^{commit}'],
    { timeoutMs: GIT_PROBE_TIMEOUT_MS },
  );
  if (parent.spawnError !== null) throw gitMissing();
  if (parent.timedOut) throw new AppError('TIMEOUT', '读取提交信息超时');
  if (parent.code !== 0) {
    throw new AppError('INVALID_INPUT', '没有可撤销的提交（当前是第一个提交或尚未提交）');
  }
  const { prefix } = await requireRepoPath(workdirPath);
  if (prefix.length > 0) {
    // A subdirectory workdir only shows its own history; never reset a commit
    // that also changed paths outside the visible workdir.
    const changed = await runGit(
      [
        '-C',
        workdirPath,
        'diff-tree',
        '--no-commit-id',
        '--name-only',
        '-r',
        '-z',
        '--no-renames',
        'HEAD',
      ],
      { maxBytes: GIT_LOG_MAX_BUFFER, timeoutMs: GIT_STATUS_TIMEOUT_MS },
    );
    if (changed.spawnError !== null) throw gitMissing();
    if (changed.timedOut || changed.code !== 0) throw writeFailure('检查提交', changed);
    const outside = splitNul(changed.stdout).filter(
      (repoPath) => !repoPath.replaceAll('\\', '/').startsWith(prefix),
    );
    if (outside.length > 0) {
      throw new AppError(
        'GIT_WRITE_FAILED',
        `该提交包含工作目录之外的改动（如 ${outside[0] ?? ''}），已拒绝撤销；请在仓库根目录操作`,
      );
    }
  }
  const result = await runGit(['-C', workdirPath, 'reset', '--soft', 'HEAD~1'], {
    allowLocks: true,
    timeoutMs: GIT_WRITE_TIMEOUT_MS,
  });
  if (result.spawnError !== null) throw gitMissing();
  if (result.timedOut || result.code !== 0) throw writeFailure('撤销上次提交', result);
}

export async function addGitRemote(
  workdirPath: string,
  input: { name: string; url: string },
): Promise<void> {
  await requireWriteRepo(workdirPath);
  const name = normalizeRemoteName(input.name);
  const url = normalizeRemoteUrl(input.url);
  const result = await runGit(['-C', workdirPath, 'remote', 'add', name, url], {
    allowLocks: true,
    timeoutMs: GIT_PROBE_TIMEOUT_MS,
  });
  if (result.spawnError !== null) throw gitMissing();
  if (result.timedOut || result.code !== 0) throw writeFailure('添加远程仓库', result);
}

export async function setGitRemoteUrl(
  workdirPath: string,
  input: { name: string; url: string },
): Promise<void> {
  await requireWriteRepo(workdirPath);
  const name = await requireRemoteName(workdirPath, input.name);
  const url = normalizeRemoteUrl(input.url);
  const result = await runGit(['-C', workdirPath, 'remote', 'set-url', name, url], {
    allowLocks: true,
    timeoutMs: GIT_PROBE_TIMEOUT_MS,
  });
  if (result.spawnError !== null) throw gitMissing();
  if (result.timedOut || result.code !== 0) throw writeFailure('修改远程地址', result);
}

export async function removeGitRemote(workdirPath: string, input: { name: string }): Promise<void> {
  await requireWriteRepo(workdirPath);
  const name = await requireRemoteName(workdirPath, input.name);
  const result = await runGit(['-C', workdirPath, 'remote', 'remove', name], {
    allowLocks: true,
    timeoutMs: GIT_PROBE_TIMEOUT_MS,
  });
  if (result.spawnError !== null) throw gitMissing();
  if (result.timedOut || result.code !== 0) throw writeFailure('移除远程仓库', result);
}

export async function stashGitChanges(
  workdirPath: string,
  input: { message?: string; includeUntracked?: boolean; staged?: boolean },
): Promise<GitStashPushResult> {
  await requireWriteRepo(workdirPath);
  const { prefix } = await requireRepoPath(workdirPath);
  const message = input.message?.trim() ?? '';
  if (message.length > 500) {
    throw new AppError('INVALID_INPUT', '贮藏说明过长');
  }
  const args = ['-C', workdirPath, 'stash', 'push'];
  if (message.length > 0) args.push('-m', message);
  if (input.includeUntracked === true) args.push('--include-untracked');
  if (input.staged === true) args.push('--staged');
  // Subdirectory workdirs only stash their own subtree so hidden changes
  // outside the visible workdir are never swept in.
  if (prefix.length > 0) args.push('--', '.');
  const stashHead = async (): Promise<string> => {
    const head = await runGit(
      ['-C', workdirPath, 'rev-parse', '--verify', '--quiet', 'refs/stash'],
      { timeoutMs: GIT_PROBE_TIMEOUT_MS },
    );
    if (head.spawnError !== null) throw gitMissing();
    if (head.timedOut) throw new AppError('TIMEOUT', '读取贮藏引用超时');
    return head.code === 0 ? head.stdout.trim() : '';
  };
  const before = await stashHead();
  // `--include-untracked` internally runs `git clean` with pathspec magic
  // that literal pathspecs break (untracked files are left behind), so this
  // one fixed-pathspec invocation opts out of GIT_LITERAL_PATHSPECS.
  const result = await runGit(args, {
    allowLocks: true,
    literalPathspec: false,
    timeoutMs: GIT_WRITE_TIMEOUT_MS,
  });
  if (result.spawnError !== null) throw gitMissing();
  if (result.timedOut || result.code !== 0) throw writeFailure('贮藏更改', result);
  const after = await stashHead();
  return { ok: true, stashed: after.length > 0 && after !== before };
}

async function requireStashIndex(workdirPath: string, index: number): Promise<void> {
  const { stashes } = await readGitStashes(workdirPath);
  if (!stashes.some((stash) => stash.index === index)) {
    throw new AppError('INVALID_INPUT', `找不到贮藏 stash@{${String(index)}}`);
  }
}

export async function applyGitStash(
  workdirPath: string,
  input: { index: number; pop?: boolean },
): Promise<void> {
  await requireWriteRepo(workdirPath);
  await requireStashIndex(workdirPath, input.index);
  const action = input.pop === true ? 'pop' : 'apply';
  const result = await runGit(
    ['-C', workdirPath, 'stash', action, `stash@{${String(input.index)}}`],
    { allowLocks: true, timeoutMs: GIT_WRITE_TIMEOUT_MS },
  );
  if (result.spawnError !== null) throw gitMissing();
  if (result.timedOut || result.code !== 0) {
    throw writeFailure(input.pop === true ? '弹出贮藏' : '应用贮藏', result);
  }
}

export async function dropGitStash(workdirPath: string, input: { index: number }): Promise<void> {
  await requireWriteRepo(workdirPath);
  await requireStashIndex(workdirPath, input.index);
  const result = await runGit(
    ['-C', workdirPath, 'stash', 'drop', `stash@{${String(input.index)}}`],
    { allowLocks: true, timeoutMs: GIT_WRITE_TIMEOUT_MS },
  );
  if (result.spawnError !== null) throw gitMissing();
  if (result.timedOut || result.code !== 0) throw writeFailure('删除贮藏', result);
}

export async function createGitTag(
  workdirPath: string,
  input: { name: string; message?: string; target?: string | null },
): Promise<void> {
  await requireWriteRepo(workdirPath);
  const name = await validateNewTagName(workdirPath, input.name);
  const message = input.message?.trim() ?? '';
  if (message.length > 500) {
    throw new AppError('INVALID_INPUT', '标签说明过长');
  }
  const target =
    input.target !== undefined && input.target !== null && input.target.length > 0
      ? assertRefToken(input.target, '目标')
      : null;
  if (target !== null) await ensureCommitish(workdirPath, target, '目标');
  const args = ['-C', workdirPath, 'tag'];
  if (message.length > 0) args.push('-a', '-m', message);
  args.push(name);
  if (target !== null) args.push(target);
  const result = await runGit(args, { allowLocks: true, timeoutMs: GIT_WRITE_TIMEOUT_MS });
  if (result.spawnError !== null) throw gitMissing();
  if (result.timedOut || result.code !== 0) throw writeFailure('创建标签', result);
}

export async function deleteGitTag(workdirPath: string, input: { name: string }): Promise<void> {
  await requireWriteRepo(workdirPath);
  const name = assertRefToken(input.name, '标签');
  const result = await runGit(['-C', workdirPath, 'tag', '-d', name], {
    allowLocks: true,
    timeoutMs: GIT_WRITE_TIMEOUT_MS,
  });
  if (result.spawnError !== null) throw gitMissing();
  if (result.timedOut || result.code !== 0) throw writeFailure('删除标签', result);
}

export async function dropAllGitStashes(workdirPath: string): Promise<void> {
  await requireWriteRepo(workdirPath);
  const result = await runGit(['-C', workdirPath, 'stash', 'clear'], {
    allowLocks: true,
    timeoutMs: GIT_WRITE_TIMEOUT_MS,
  });
  if (result.spawnError !== null) throw gitMissing();
  if (result.timedOut || result.code !== 0) throw writeFailure('清空贮藏', result);
}

export async function pushGitTags(
  workdirPath: string,
  input: { remote?: string } = {},
): Promise<void> {
  await requireWriteRepo(workdirPath);
  const args = ['-C', workdirPath, 'push', '--tags'];
  if (input.remote !== undefined && input.remote.length > 0) {
    args.push(await requireRemoteName(workdirPath, input.remote));
  }
  const result = await runGit(args, {
    allowLocks: true,
    timeoutMs: GIT_NETWORK_TIMEOUT_MS,
  });
  if (result.spawnError !== null) throw gitMissing();
  if (result.timedOut || result.code !== 0) throw writeFailure('推送标签', result);
}

export async function mergeGit(workdirPath: string, input: { ref: string }): Promise<void> {
  await requireWriteRepo(workdirPath);
  const ref = (await ensureCommitish(workdirPath, input.ref, '引用')).ref;
  const result = await runGit(['-C', workdirPath, 'merge', '--no-edit', ref], {
    allowLocks: true,
    timeoutMs: GIT_WRITE_TIMEOUT_MS,
  });
  if (result.spawnError !== null) throw gitMissing();
  if (result.timedOut || result.code !== 0) throw writeFailure('合并', result);
}

export async function rebaseGit(workdirPath: string, input: { ref: string }): Promise<void> {
  await requireWriteRepo(workdirPath);
  const ref = (await ensureCommitish(workdirPath, input.ref, '引用')).ref;
  const result = await runGit(['-C', workdirPath, 'rebase', ref], {
    allowLocks: true,
    timeoutMs: GIT_WRITE_TIMEOUT_MS,
  });
  if (result.spawnError !== null) throw gitMissing();
  if (result.timedOut || result.code !== 0) throw writeFailure('变基', result);
}

export async function abortGitRebase(workdirPath: string): Promise<void> {
  await requireWriteRepo(workdirPath);
  const result = await runGit(['-C', workdirPath, 'rebase', '--abort'], {
    allowLocks: true,
    timeoutMs: GIT_WRITE_TIMEOUT_MS,
  });
  if (result.spawnError !== null) throw gitMissing();
  if (result.timedOut || result.code !== 0) throw writeFailure('中止变基', result);
}

export async function deleteRemoteGitBranch(
  workdirPath: string,
  input: { remote: string; branch: string },
): Promise<void> {
  await requireWriteRepo(workdirPath);
  const remote = await requireRemoteName(workdirPath, input.remote);
  const branch = assertRefToken(input.branch, '远程分支');
  const result = await runGit(['-C', workdirPath, 'push', remote, '--delete', branch], {
    allowLocks: true,
    timeoutMs: GIT_NETWORK_TIMEOUT_MS,
  });
  if (result.spawnError !== null) throw gitMissing();
  if (result.timedOut || result.code !== 0) throw writeFailure('删除远程分支', result);
}

export async function deleteRemoteGitTag(
  workdirPath: string,
  input: { remote: string; name: string },
): Promise<void> {
  await requireWriteRepo(workdirPath);
  const remote = await requireRemoteName(workdirPath, input.remote);
  const name = assertRefToken(input.name, '标签');
  const result = await runGit(
    ['-C', workdirPath, 'push', remote, '--delete', `refs/tags/${name}`],
    {
      allowLocks: true,
      timeoutMs: GIT_NETWORK_TIMEOUT_MS,
    },
  );
  if (result.spawnError !== null) throw gitMissing();
  if (result.timedOut || result.code !== 0) throw writeFailure('删除远程标签', result);
}

export async function listRemoteGitTags(
  workdirPath: string,
  input: { remote: string },
): Promise<GitRemoteTagsResult> {
  await requireRepoPath(workdirPath);
  const remote = await requireRemoteName(workdirPath, input.remote);
  const result = await runGit(['-C', workdirPath, 'ls-remote', '--tags', '--refs', remote], {
    maxBytes: GIT_REF_LIST_MAX_BUFFER,
    timeoutMs: GIT_NETWORK_TIMEOUT_MS,
  });
  if (result.spawnError !== null) throw gitMissing();
  if (result.timedOut) throw new AppError('TIMEOUT', '读取远程标签超时');
  if (result.code !== 0) {
    throw new AppError('GIT_WRITE_FAILED', `读取远程标签失败：${gitFailure(result)}`);
  }
  const names = new Set<string>();
  for (const line of result.stdout.split('\n')) {
    const match = /^[0-9a-f]+\trefs\/tags\/(.+)$/.exec(line.trim());
    if (match !== null && match[1]!.length > 0) names.add(match[1]!);
  }
  return { tags: [...names].sort((left, right) => left.localeCompare(right)) };
}

function canonicalPathForCompare(input: string): string {
  let current = path.resolve(input);
  const tail: string[] = [];
  while (!existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) break;
    tail.unshift(path.basename(current));
    current = parent;
  }
  let base = current;
  try {
    // realpathSync.native resolves Windows 8.3 short names and casing too, so a
    // temp dir under RUNNER~1 compares equal to git's long toplevel path.
    base = realpathSync.native(current);
  } catch {
    try {
      base = realpathSync(current);
    } catch {
      // Keep the resolved path when the existing ancestor cannot be canonicalised.
    }
  }
  return tail.length > 0 ? path.join(base, ...tail) : base;
}

function pathCompareKey(input: string): string {
  return process.platform === 'win32' ? input.toLowerCase() : input;
}

export async function createGitWorktree(
  workdirPath: string,
  input: { path: string; branch?: string; commitish?: string },
): Promise<void> {
  await requireWriteRepo(workdirPath);
  const rawWorktreePath = input.path.trim();
  if (
    rawWorktreePath.length === 0 ||
    rawWorktreePath.length > 4096 ||
    rawWorktreePath.startsWith('-') ||
    hasControlChar(rawWorktreePath) ||
    !path.isAbsolute(rawWorktreePath)
  ) {
    throw new AppError('INVALID_INPUT', '工作树路径必须是有效的绝对路径');
  }
  const worktreePath = path.resolve(rawWorktreePath);
  const topLevelResult = await runGit(['-C', workdirPath, 'rev-parse', '--show-toplevel'], {
    timeoutMs: GIT_PROBE_TIMEOUT_MS,
  });
  if (topLevelResult.spawnError !== null) throw gitMissing();
  const repoRoot = canonicalPathForCompare(
    topLevelResult.code === 0 && topLevelResult.stdout.trim().length > 0
      ? topLevelResult.stdout.trim()
      : workdirPath,
  );
  const canonicalRoot = pathCompareKey(repoRoot);
  const canonicalTarget = pathCompareKey(canonicalPathForCompare(worktreePath));
  if (canonicalTarget === canonicalRoot || canonicalTarget.startsWith(`${canonicalRoot}${path.sep}`)) {
    throw new AppError('INVALID_INPUT', '工作树路径不能位于当前仓库内部');
  }
  const commitish = await ensureCommitish(workdirPath, input.commitish ?? 'HEAD', '起点');
  const args = ['-C', workdirPath, 'worktree', 'add'];
  if (input.branch !== undefined && input.branch.length > 0) {
    const branch = await validateNewBranchName(workdirPath, input.branch);
    args.push('-b', branch);
  } else {
    args.push('--detach');
  }
  args.push(worktreePath, commitish.ref);
  const result = await runGit(args, {
    allowLocks: true,
    timeoutMs: GIT_WRITE_TIMEOUT_MS,
  });
  if (result.spawnError !== null) throw gitMissing();
  if (result.timedOut || result.code !== 0) throw writeFailure('创建工作树', result);
}
