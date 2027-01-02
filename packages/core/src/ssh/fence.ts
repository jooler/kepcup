/**
 * SSH 远程执行围栏（D152，docs/design/65-ssh-ops.md §2.3 / §10）。
 *
 * 对「ssh-ops 生效」的 Bot（effective 插件集含 `io.kepcup/ssh-ops`）宿主强制：
 *
 * 1. 文件工具不能读 / 写 `~/.ssh`（网关 `checkPath` 硬拒绝，不可授权、不进审批卡）；
 * 2. `bash` 不能直连 `ssh` / `scp` / `sftp`，也不能用带远端目标或 `-e ssh` /
 *    `--rsh=ssh` 的 `rsync`；命令文本命中 `~/.ssh` / `$HOME/.ssh` /
 *    `%USERPROFILE%\.ssh` 同样拒绝。
 *
 * 围栏在 `bypass` / 无人值守下同样生效（`NETWORK_PROGRAMS` 的「沙箱外审批」在
 * 无人值守下会被自动批准，所以直连 SSH 必须在判决之前硬拒绝）。这是**产品级
 * 硬拒绝**，不是沙箱：沙箱外任意代码（`python -c` / `node -e` / 编译出的二进制）
 * 仍可自行打开 socket；`docker` / `kubectl` / 云 CLI 也不在围栏内（§2.4 / §10.4
 * 的残余风险，不伪装成完整网络隔离）。
 *
 * 命令判定是保守的文本启发式：识别程序位置（含 shell wrapper / `bash -c` 内层）、
 * rsync 的远端目标与 rsh，以及 `~/.ssh` 路径文本；解析失败时对 `ssh` / `scp` /
 * `sftp` token 保守拒绝。**不保证覆盖所有动态构造**（`eval "$(printf ssh)"`、
 * 脚本文件、`find -exec` 之外的解释器内联代码等）——真正的控制是「受支持的远程
 * 执行只能走 broker」这一产品边界与审计。
 */

import path from 'node:path';

import { canonicalPath, expandTilde } from '../infra/paths.js';
import { isInsidePath } from '../sandbox/sensitive-paths.js';
import { literalCommandSegments } from '../permissions/allowlist-match.js';

/** 官方 SSH 运维插件 id（effective 插件集里的值）。 */
export const SSH_OPS_PLUGIN_ID = 'io.kepcup/ssh-ops';

/** 围栏是否对这份 effective 插件集生效（只看启用集，不看是否有主机绑定）。 */
export function isSshFenceActive(effectiveIds: ReadonlySet<string>): boolean {
  return effectiveIds.has(SSH_OPS_PLUGIN_ID);
}

export type SshCommandFenceVerdict =
  | {
      blocked: false;
      /**
       * 判决放行的是一次 github.com 的 SSH 传输（显式 URL 或配置化 remote 解析结果）：
       * `git_remote` 据此保留 SSH 传输，其余放行情况仍对子进程禁用 SSH。
       */
      githubSsh?: true;
    }
  | {
      blocked: true;
      /** 拒绝来源：`ssh` / `scp` / `sftp` / `rsync` / `path` / `git`（审计用）。 */
      program: string;
      /** 稳定短原因（审计 / 测试用；用户文案由 `sshFenceDeniedMessage` 生成）。 */
      reason: string;
    };

/** git 远端方向：`fetch` 用 `url`；`push` 优先用 `remote.<name>.pushurl`（缺省回落到 `url`）。 */
export type GitRemoteDirection = 'fetch' | 'push';

/**
 * 把配置化的 git remote 名解析成实际 URL 列表（`origin`；`null` = 该方向的默认远端，
 * 例如 `branch.<name>.remote` / `remote.pushDefault`）。读不到、有 include / 配置改写
 * 或任何歧义时返回 `null`——调用方 fail-closed。
 */
export type GitRemoteResolver = (
  remote: string | null,
  direction: GitRemoteDirection,
) => readonly string[] | null;

/** git 围栏判决选项（bash / script 命令围栏与 `git_remote` 工具共用同一策略）。 */
export interface GitFenceOptions {
  /** 放行 github.com 的 SSH 传输（其它主机 / 仿冒域名的 SSH 仍拒）。 */
  allowGithub?: boolean;
  /** 解析配置化 remote 名；缺省时 `git <remote-cmd> origin` 这类命令保守拒绝。 */
  resolveRemote?: GitRemoteResolver;
}

/** `sshCommandFence` 的附加选项。 */
export interface SshCommandFenceOptions {
  /**
   * 解析配置化 git remote 名（网关按命令 cwd 的仓库配置提供）。缺省时保持
   * fail-closed：未显式给出 HTTPS / 本地路径 / GitHub SSH 的远端子命令一律拒绝。
   */
  resolveGitRemote?: GitRemoteResolver;
}

/**
 * SSH 客户端 family：`ssh` / `scp` / `sftp`，以及包着 ssh 的 `sshpass` /
 * `autossh` / `ssh-copy-id` / `ssh-keyscan`（它们最终都会打开 SSH 连接）。直接运行即拒绝。
 */
const SSH_PROGRAMS: ReadonlySet<string> = new Set([
  'ssh',
  'scp',
  'sftp',
  'sshpass',
  'autossh',
  'ssh-copy-id',
  'ssh-keyscan',
]);
const SHELLS: ReadonlySet<string> = new Set([
  'sh',
  'bash',
  'zsh',
  'dash',
  'ksh',
  'fish',
  'csh',
  'tcsh',
  'pwsh',
  'powershell',
  'cmd',
]);
/**
 * 执行「后面那条命令」的包装器：剥掉 wrapper 与它的选项后，第一个非选项 token
 * 才是真正被执行的程序。`eval` 单独处理（它把参数拼成一条命令）。
 */
const WRAPPERS: ReadonlySet<string> = new Set([
  'command',
  'builtin',
  'exec',
  'env',
  'nohup',
  'nice',
  'time',
  'timeout',
  'sudo',
  'doas',
  'pkexec',
  'setsid',
  'stdbuf',
  'caffeinate',
  'ionice',
  'taskset',
  'chrt',
  'flock',
  'chroot',
  'unshare',
  'nsenter',
  'runuser',
  'systemd-run',
  'xargs',
  'parallel',
  'watch',
  'busybox',
  'toybox',
]);
/** 这些 wrapper 的第一个非选项参数是文件 / 数字而不是被执行程序。 */
const WRAPPER_LEADING_VALUE: ReadonlySet<string> = new Set(['flock', 'chroot']);
/** 带值的短选项（按 wrapper 家族）：跳过 `-n 5` / `-u bob` 这类选项值。 */
const WRAPPER_VALUE_OPTIONS: Readonly<Record<string, ReadonlySet<string>>> = {
  sudo: new Set([
    '-u',
    '--user',
    '-g',
    '--group',
    '-p',
    '--prompt',
    '-C',
    '--close-from',
    '-h',
    '--host',
    '-r',
    '--role',
    '-t',
    '--type',
    '-U',
    '--other-user',
    '-D',
    '--chdir',
    '-R',
    '--chroot',
    '-T',
    '--command-timeout',
  ]),
  doas: new Set(['-u', '-C']),
  pkexec: new Set(['--user']),
  runuser: new Set([
    '-u',
    '--user',
    '-g',
    '--group',
    '-G',
    '--supp-group',
    '-s',
    '--shell',
    '-c',
    '--command',
  ]),
  env: new Set(['-u', '--unset', '-C', '--chdir', '-S', '--split-string', '-P']),
  exec: new Set(['-a']),
  timeout: new Set(['-s', '--signal', '-k', '--kill-after']),
  nice: new Set(['-n', '--adjustment']),
  ionice: new Set(['-c', '--class', '-n', '--classdata', '-p', '--pid', '-P', '--pgid', '-t']),
  taskset: new Set(['-c', '--cpu-list', '-p', '--pid']),
  chrt: new Set(['-p', '--pid', '-T', '-P', '-D', '-R']),
  xargs: new Set([
    '-a',
    '--arg-file',
    '-d',
    '--delimiter',
    '-E',
    '--eof',
    '-I',
    '--replace',
    '-L',
    '--max-lines',
    '-n',
    '--max-args',
    '-P',
    '--max-procs',
    '-s',
    '--max-chars',
    '--process-slot-var',
  ]),
  watch: new Set(['-n', '--interval', '-d', '--differences']),
  nsenter: new Set([
    '-t',
    '--target',
    '-S',
    '--setuid',
    '-G',
    '--setgid',
    '-r',
    '--root',
    '-w',
    '--wd',
  ]),
  'systemd-run': new Set([
    '-u',
    '--unit',
    '-p',
    '--property',
    '-E',
    '--setenv',
    '-M',
    '--machine',
    '--working-directory',
    '--description',
    '--slice',
    '--uid',
    '--gid',
    '--host',
    '--nice',
    '--service-type',
  ]),
  parallel: new Set([
    '-j',
    '--jobs',
    '-n',
    '--max-args',
    '-N',
    '-L',
    '-S',
    '-I',
    '-C',
    '-d',
    '--workdir',
    '--max-procs',
    '--delay',
    '--colsep',
    '--delimiter',
    '--sshlogin',
    '--sshloginfile',
    '--env',
    '--rpl',
    '--results',
    '--joblog',
    '--timeout',
    '--tmpdir',
    '--arg-file',
    '--tagstring',
    '--recend',
    '--recstart',
    '--header',
    '--halt',
    '--wd',
    '--blocksize',
    '--retries',
    '--load',
    '--memfree',
    '--nice',
    '--basefile',
    '--template',
  ]),
};
/**
 * 布尔旗标（不消费下一个 token）：把它们和「未建模的未知选项」区分开，
 * 避免 `parallel --resume-failed ssh …` / `xargs --null ssh …` 被误判为
 * 「选项吞掉了程序」而漏掉后面的 ssh。值选项在 {@link WRAPPER_VALUE_OPTIONS}。
 */
const WRAPPER_FLAG_OPTIONS: Readonly<Record<string, ReadonlySet<string>>> = {
  parallel: new Set([
    '--resume-failed',
    '--bar',
    '--eta',
    '--progress',
    '--dry-run',
    '--keep-order',
    '-k',
    '--group',
    '--ungroup',
    '--line-buffer',
    '--will-cite',
    '--no-notice',
    '--plus',
  ]),
  xargs: new Set(['--null', '--no-run-if-empty', '-0', '-r', '-t', '-x', '-p']),
  exec: new Set(['-c', '-l']),
};
/** 纯数字 / 时长 token（`timeout 10s ssh` / `nice 5 ssh` / `xargs -n 1 ssh`）。 */
const WRAPPER_DURATION = /^\d+(?:\.\d+)?(?:ms|s|m|h|d)?$/i;
/** 环境变量赋值前缀。 */
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

/** `~/.ssh` / `$HOME/.ssh` / `${HOME}/.ssh` / `%USERPROFILE%\.ssh` 文本命中。 */
const SSH_DIR_TEXT_PATTERN =
  /(?:^|[\s"'=:;,|&()<>])(?:~|\$HOME|\$\{HOME\}|\$USERPROFILE|\$\{USERPROFILE\}|%(?:USERPROFILE|HOME)%)[\\/]\.ssh(?:[\\/\s"'`.;,|&<>)]|$)/i;
/**
 * 独立的 `.ssh` 路径段：`cat .ssh/id_rsa`、`cd ~ && tee .ssh/authorized_keys`。
 * 前面必须是路径 / 单词边界（`my.ssh/x` 不算），后面必须是路径 / 单词结束
 * （`.ssh2` / `.ssh_config` 不算）。
 */
const SSH_DIR_SEGMENT_PATTERN = /(?:^|[\s"'=:;,|&()<>/\\])\.ssh(?:[\\/\s"'`.;,|&<>)\]}:/\\]|$)/i;

function basenameOf(word: string): string {
  const cleaned = word.replace(/^['"`]+|['"`]+$/g, '');
  const unified = cleaned.replaceAll('\\', '/');
  const base = unified.slice(unified.lastIndexOf('/') + 1);
  return base.replace(/\.exe$/i, '').toLowerCase();
}

function blocked(program: string, reason: string): SshCommandFenceVerdict {
  return { blocked: true, program, reason };
}

/**
 * Case-insensitive path-token match for `{home}/.ssh` in a command string. The
 * token must end at a separator / whitespace — `{home}/.ssh2` and
 * `{home}/.sshfoo` do not match, `{home}/.ssh` / `{home}/.ssh/id` / `{home}/.ssh.bak`
 * do.
 */
const PATH_TOKEN_TERMINATOR = /[\s"'`.;,|&<>)\]}:/\\]/;
function containsPathToken(command: string, sshDir: string): boolean {
  const haystack = command.replaceAll('\\', '/').toLowerCase();
  let index = haystack.indexOf(sshDir);
  while (index >= 0) {
    const next = haystack[index + sshDir.length];
    if (next === undefined || PATH_TOKEN_TERMINATOR.test(next)) return true;
    index = haystack.indexOf(sshDir, index + 1);
  }
  return false;
}

/** Quotes only separate shell words; `"$HOME"/.ssh` still names the SSH dir. */
function stripQuotes(command: string): string {
  return command.replace(/["']/g, '');
}

/**
 * 命令围栏判定（纯函数）。`platform` 只影响 Windows 形态的 shell payload 解析；
 * 程序 / 路径文本的判定在两端一致（Windows 盘符在 rsync 远端判定里单独排除）。
 * `homeDir` 可选：传入时连**绝对路径** `{home}/.ssh` 也按 `~/.ssh` 拒绝（命令
 * 可以绕过 `~` 直接写死家目录；网关把真实 home 传进来）。
 */
export function sshCommandFence(
  command: string,
  platform?: string,
  homeDir?: string,
  options?: SshCommandFenceOptions,
): SshCommandFenceVerdict {
  const isWindows = platform === 'win32';
  // 路径文本先查：`cat ~/.ssh/id_rsa` 没有 SSH 程序，但必须拒绝。去掉引号再
  // 查一次：`"$HOME"/.ssh` 这类把变量与路径分开引用的写法在真实 shell 里等价；
  // 独立的 `.ssh` 路径段（`cd ~ && cat .ssh/id_rsa`）同样拒绝。
  const unquoted = stripQuotes(command);
  if (
    SSH_DIR_TEXT_PATTERN.test(command) ||
    SSH_DIR_TEXT_PATTERN.test(unquoted) ||
    SSH_DIR_SEGMENT_PATTERN.test(unquoted)
  ) {
    return blocked('path', '~/.ssh');
  }
  if (homeDir !== undefined && homeDir.length > 0) {
    const sshDir = path.join(homeDir, '.ssh').replaceAll('\\', '/').toLowerCase();
    if (containsPathToken(unquoted, sshDir)) {
      return blocked('path', '~/.ssh');
    }
  }
  // bash / script 与 git_remote 同一策略：GitHub SSH 传输放行，其它 SSH 仍拒；
  // 配置化 remote 名能否解析由调用方提供的 resolver 决定（没有 resolver 时 fail-closed）。
  const gitOptions: GitFenceOptions = {
    allowGithub: true,
    ...(options?.resolveGitRemote !== undefined ? { resolveRemote: options.resolveGitRemote } : {}),
  };
  const verdict = fenceCommand(command, isWindows, 0, gitOptions);
  if (verdict !== null) return verdict;
  return { blocked: false };
}

/** 用户 / 模型可见的拒绝文案（不含密钥、不含完整命令）。 */
export function sshFenceDeniedMessage(verdict: { program: string; reason: string }): string {
  if (verdict.program === 'path') {
    return 'SSH 运维围栏：员工不能通过命令访问 ~/.ssh（SSH 密钥目录）。连接主机请使用 ssh_exec 工具（经宿主连接已授权主机）。';
  }
  if (verdict.program === 'git') {
    return `SSH 运维围栏：员工不能通过 git 使用非 GitHub 的 SSH 传输（${verdict.reason}）。git 只放行 github.com 的 SSH 远端；其它主机的远程执行请使用 ssh_exec 工具（经宿主连接已授权主机）。`;
  }
  return `SSH 运维围栏：员工不能直接运行 ${verdict.program}（${verdict.reason}）。远程执行请使用 ssh_exec 工具（经宿主连接已授权主机）。`;
}

/** Recursion depth for nested `bash -c '…'` payloads. */
const MAX_NESTING = 3;

/**
 * One command line → a fence verdict, or null when nothing matches. `gitOptions`
 * carries the shared git policy (GitHub SSH allowed, configured-remote resolver);
 * it is dropped when the command line changes directory, because the resolver
 * reads the repository of the exec cwd and a `cd` would point git elsewhere.
 */
function fenceCommand(
  command: string,
  isWindows: boolean,
  depth: number,
  gitOptions: GitFenceOptions,
): SshCommandFenceVerdict | null {
  if (depth > MAX_NESTING) return blocked('ssh', 'shell nesting too deep');
  if (isWindows) {
    // The literal parser is POSIX: on Windows backslashes are path separators,
    // not escapes (`C:\Users\x` must stay one token). Split on whitespace and
    // `;` / `&` / `|` per segment; quoted payloads are still readable for
    // `cmd /c "ssh …"`.
    const rawSegments = command
      .split(/[;&|]+/)
      .map((rawSegment) =>
        rawSegment
          .trim()
          .split(/\s+/)
          .filter((word) => word.length > 0)
          .map((word) => word.replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1')),
      );
    // A `cd` anywhere in the line means git may run in another repository than the
    // exec cwd — the resolver is dropped for the whole line (fail-closed).
    const windowsOptions = rawSegments.some((words) => isCdSegment(words))
      ? withoutResolver(gitOptions)
      : gitOptions;
    for (const words of rawSegments) {
      if (words.length === 0) continue;
      const verdict = fenceSegment(words, isWindows, depth, windowsOptions);
      if (verdict !== null) return verdict;
    }
    return null;
  }
  const segments = literalCommandSegments(command);
  if (segments === null) {
    // Parse failure (expansions / globs / heredocs): token-scan conservatively for
    // an SSH-family token (and a crude rsync check). `echo ssh` parses fine, so
    // this does not fire on it. GitHub SSH / remote resolution stay off here.
    return unparsableCommandVerdict(command, isWindows);
  }
  // A `cd` anywhere in the line means git may run in a repository other than the
  // exec cwd — the resolver (which reads the cwd's repo config) is dropped for the
  // whole line, so configured remote names fall back to the conservative deny.
  const effectiveOptions = segments.some((segment) => isCdSegment(segment.words))
    ? withoutResolver(gitOptions)
    : gitOptions;
  for (const segment of segments) {
    const verdict = fenceSegment(segment.words, isWindows, depth, effectiveOptions);
    if (verdict !== null) return verdict;
  }
  return null;
}

/** `cd` / `pushd` segment: the git repository the command runs in is no longer cwd. */
function isCdSegment(words: readonly string[]): boolean {
  const resolved = programOf([...words]);
  return resolved !== null && (resolved.program === 'cd' || resolved.program === 'pushd');
}

function withoutResolver(options: GitFenceOptions): GitFenceOptions {
  if (options.resolveRemote === undefined) return options;
  const { resolveRemote: _dropped, ...rest } = options;
  return rest;
}

/** Evaluates one literal segment (`words` starts at the segment's first token). */
function fenceSegment(
  words: string[],
  isWindows: boolean,
  depth: number,
  gitOptions: GitFenceOptions,
): SshCommandFenceVerdict | null {
  return fenceWords(words, isWindows, depth, true, gitOptions);
}

/**
 * Shared segment evaluator. `scanExec` walks `find … -exec …` arguments; the
 * recursive tail call disables it, so N `-exec` tokens cost O(N²) at worst and
 * never explode exponentially.
 */
function fenceWords(
  words: string[],
  isWindows: boolean,
  depth: number,
  scanExec: boolean,
  gitOptions: GitFenceOptions,
): SshCommandFenceVerdict | null {
  // Commands that carry another command line as an option value rather than as
  // the next program: `env -S 'ssh …'`, `su -c 'ssh …'`, `runuser … -c '…'`,
  // including after wrappers (`sudo runuser … -c …`).
  const optionPayload = commandOptionPayload(words, isWindows);
  if (optionPayload !== null) {
    const inner = fenceCommand(optionPayload, isWindows, depth + 1, gitOptions);
    if (inner !== null) return inner;
  }
  // `find … -exec ssh …` / `-execdir`: the executed program is an argument, not
  // the segment's first word. Each tail is parsed once (no recursive re-scan).
  if (scanExec) {
    for (let i = 0; i < words.length - 1; i += 1) {
      const word = words[i]!;
      if (word === '-exec' || word === '-execdir' || word === '-ok' || word === '-okdir') {
        const inner = fenceWords(words.slice(i + 1), isWindows, depth, false, gitOptions);
        if (inner !== null) return inner;
      }
    }
  }
  const resolved = programOf(words);
  if (resolved === null) return null;
  const name = resolved.program;
  const args = words.slice(resolved.index + 1);
  if (SSH_PROGRAMS.has(name)) return blocked(name, `direct ${name} program`);
  // `watch 'ssh host'` / `parallel 'ssh {}'` / `xargs 'ssh host'`: the wrapper's
  // program is a whole command line in one quoted token.
  if (/\s/.test(name)) {
    const inner = fenceCommand(name, isWindows, depth + 1, gitOptions);
    if (inner !== null) return inner;
  }
  if (name === 'rsync') {
    const reason = rsyncFenceReason(args);
    if (reason !== null) return blocked('rsync', reason);
    return null;
  }
  if (name === 'git') {
    const evaluation = evaluateGitCommand(args, gitOptions);
    if (evaluation.verdict !== null) return evaluation.verdict;
  }
  if (name === 'eval') {
    const payload = args.join(' ');
    if (payload.length === 0) return null;
    return fenceCommand(payload, isWindows, depth + 1, gitOptions);
  }
  if (name === 'script') {
    const payload = shellPayload(args, name);
    if (payload !== null) return fenceCommand(payload, isWindows, depth + 1, gitOptions);
    // `script /dev/null ssh host`: the first positional is the typescript file,
    // the rest is the command line.
    const positional = scriptPositionalPayload(args);
    return positional !== null ? fenceCommand(positional, isWindows, depth + 1, gitOptions) : null;
  }
  if (SHELLS.has(name)) {
    const payload = shellPayload(args, name);
    if (payload === null) return null;
    return fenceCommand(payload, isWindows, depth + 1, gitOptions);
  }
  // An unmodeled wrapper option may have swallowed its value as the "program"
  // (`systemd-run --working-directory /tmp ssh host` → program `/tmp`). When the
  // resolved program is not a known non-SSH command, scan the remaining tokens
  // conservatively — but never for `sudo echo ssh` (no unknown option / known
  // program), which stays a harmless command.
  if (resolved.unknownOption && !KNOWN_NON_SSH_PROGRAMS.has(name)) {
    const scanned = unparsableCommandVerdict(words.slice(resolved.index).join(' '), isWindows);
    if (scanned !== null) return scanned;
  }
  return null;
}

/**
 * The nested command line some programs take as an option value:
 * `env -S 'ssh …'` / `env --split-string='ssh …'`, `su -c '…'`,
 * `su --command='…'`, `runuser … -c '…'`. Walks the executable-wrapper chain
 * first (`sudo runuser … -c …`). Returns null when no such option exists.
 */
function commandOptionPayload(words: string[], isWindows: boolean): string | null {
  let i = 0;
  for (;;) {
    while (i < words.length && ASSIGNMENT.test(words[i]!)) i += 1;
    if (i >= words.length) return null;
    const name = basenameOf(words[i]!);
    const payload = payloadOptionOf(name, words.slice(i + 1), isWindows);
    if (payload !== null) return payload;
    if (!WRAPPERS.has(name)) return null;
    i = advanceWrapper(words, i, name).index;
  }
}

function payloadOptionOf(name: string, args: string[], isWindows: boolean): string | null {
  if (name === 'env') {
    for (let i = 0; i < args.length; i += 1) {
      const word = args[i]!;
      if (word === '-S' || word === '--split-string') return args[i + 1] ?? null;
      if (word.startsWith('--split-string=')) return word.slice('--split-string='.length);
      if (/^-S.+/.test(word)) return word.slice(2);
    }
    return null;
  }
  if (name === 'su' || name === 'runuser') {
    for (let i = 0; i < args.length; i += 1) {
      const word = args[i]!;
      if (word.startsWith('--command=')) return word.slice('--command='.length);
      if (word === '-c' || word === '--command') return args.slice(i + 1).join(' ');
      // `su -lc '…'`: combined short flags containing c (login shell command).
      if (name === 'su' && !isWindows && /^-[a-zA-Z]+$/.test(word) && word.includes('c')) {
        return args.slice(i + 1).join(' ');
      }
    }
  }
  if (name === 'flock') {
    for (let i = 0; i < args.length; i += 1) {
      const word = args[i]!;
      if (word.startsWith('--command=')) return word.slice('--command='.length);
      if (word === '-c' || word === '--command') return args.slice(i + 1).join(' ');
    }
  }
  return null;
}

/**
 * Index after a wrapper and its options (`>= words.length` when they run out).
 * `--opt=value` consumes only its own token; `--opt value` consumes the next.
 * An option not in the table is flagged `unknownOption`: the caller then treats
 * the next bare token as suspicious (it may be that option's value, not a
 * program) and conservatively scans the remaining tokens for SSH.
 */
function advanceWrapper(
  words: string[],
  wrapperIndex: number,
  name: string,
): { index: number; unknownOption: boolean } {
  let i = wrapperIndex + 1;
  const values = WRAPPER_VALUE_OPTIONS[name];
  const leading = WRAPPER_LEADING_VALUE.has(name);
  let skippedLeading = false;
  let unknownOption = false;
  while (i < words.length) {
    const word = words[i]!;
    if (word.startsWith('-')) {
      if (word === '-' || word === '--') {
        i += 1;
        continue;
      }
      if (values !== undefined && values.has(word)) {
        i += 2;
        continue;
      }
      if (values !== undefined && hasInlineLongValue(values, word)) {
        i += 1;
        continue;
      }
      if (WRAPPER_FLAG_OPTIONS[name]?.has(word) === true) {
        i += 1;
        continue;
      }
      unknownOption = true;
      i += 1;
      continue;
    }
    if (ASSIGNMENT.test(word) || WRAPPER_DURATION.test(word)) {
      i += 1;
      continue;
    }
    // `flock /tmp/lock ssh …` / `chroot /srv/jail ssh …`: the first bare word
    // is a file / directory, not the executed program.
    if (leading && !skippedLeading) {
      skippedLeading = true;
      i += 1;
      continue;
    }
    break;
  }
  return { index: i, unknownOption };
}

function hasInlineLongValue(values: ReadonlySet<string>, word: string): boolean {
  for (const option of values) {
    if (option.startsWith('--') && word.startsWith(`${option}=`)) return true;
  }
  return false;
}

/** Common non-SSH programs: an unknown wrapper option before one is not fuzzy. */
const KNOWN_NON_SSH_PROGRAMS: ReadonlySet<string> = new Set([
  'awk',
  'cat',
  'cp',
  'curl',
  'cut',
  'date',
  'df',
  'diff',
  'docker',
  'du',
  'echo',
  'env',
  'false',
  'find',
  'free',
  'git',
  'grep',
  'head',
  'hostname',
  'id',
  'journalctl',
  'kubectl',
  'less',
  'ls',
  'mkdir',
  'mv',
  'node',
  'npm',
  'pnpm',
  'ps',
  'python',
  'python3',
  'rg',
  'rm',
  'sed',
  'sort',
  'systemctl',
  'tail',
  'top',
  'touch',
  'tr',
  'true',
  'uname',
  'uniq',
  'uptime',
  'wget',
  'wc',
  'whoami',
]);

/**
 * The program a segment actually runs: skips `VAR=value` prefixes and executable
 * wrappers with their options (`sudo -u bob`, `timeout 10s`, `env FOO=bar`).
 * `unknownOption` records any wrapper option the tables do not model.
 */
function programOf(
  words: string[],
): { program: string; index: number; unknownOption: boolean } | null {
  let i = 0;
  let unknownOption = false;
  for (;;) {
    while (i < words.length && ASSIGNMENT.test(words[i]!)) i += 1;
    if (i >= words.length) return null;
    const name = basenameOf(words[i]!);
    if (!WRAPPERS.has(name)) return { program: name, index: i, unknownOption };
    const advanced = advanceWrapper(words, i, name);
    unknownOption = unknownOption || advanced.unknownOption;
    i = advanced.index;
  }
}

/** `bash -c "…"` / `cmd /c …` / `pwsh -Command …` payload, or null. */
function shellPayload(args: string[], shell: string): string | null {
  const isCmd = shell === 'cmd';
  const isPowerShell = shell === 'pwsh' || shell === 'powershell';
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    let flag: boolean;
    if (isCmd) {
      flag = arg.toLowerCase() === '/c';
    } else if (isPowerShell) {
      // PowerShell: only -c / -Command / --command. Combined POSIX short flags
      // (`-lc`) and `-ExecutionPolicy` / `-NoProfile` are not command payloads;
      // `-EncodedCommand` stays a documented residual risk.
      flag =
        arg.toLowerCase() === '-c' ||
        arg.toLowerCase() === '-command' ||
        arg.toLowerCase() === '--command';
    } else {
      flag =
        arg === '-c' ||
        arg.toLowerCase() === '-command' ||
        arg.toLowerCase() === '--command' ||
        arg === '/c' ||
        (/^-[a-zA-Z]+$/.test(arg) && arg.includes('c'));
    }
    if (!flag) continue;
    const rest = args.slice(i + 1).join(' ');
    return rest.length > 0 ? rest : null;
  }
  return null;
}

/** `script` options that take a value (so positional detection stays aligned). */
const SCRIPT_VALUE_OPTIONS: ReadonlySet<string> = new Set([
  '-E',
  '--echo',
  '-I',
  '--log-in',
  '-O',
  '--log-out',
  '-T',
  '--log-timing',
  '--logging-format',
  '--timing',
  '-B',
  '--log-io',
]);

/**
 * `script [options] [file [command …]]`: the command is everything after the
 * typescript file. Returns null when there is no command part.
 */
function scriptPositionalPayload(args: string[]): string | null {
  const positionals: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const word = args[i]!;
    if (word.startsWith('-')) {
      if (SCRIPT_VALUE_OPTIONS.has(word)) {
        i += 1;
        continue;
      }
      if (hasInlineLongValue(SCRIPT_VALUE_OPTIONS, word)) continue;
      continue;
    }
    positionals.push(word);
  }
  if (positionals.length < 2) return null;
  return positionals.slice(1).join(' ');
}

/**
 * rsync: a remote target (`host:path`, `user@host:path`, `[v6]:path`, `rsync://`)
 * or a remote shell (`-e ssh` / `--rsh=ssh` / `--rsh ssh` / `-essh`) means SSH —
 * unless the userspace tool itself is `rsync` over an external daemon (still a
 * remote channel, also fenced). Local paths (`./x:y`, `/x:y`, `~/x:y`, Windows
 * drive `C:\…`) are not remote.
 */
function rsyncFenceReason(args: string[]): string | null {
  for (let i = 0; i < args.length; i += 1) {
    const word = args[i]!;
    const lower = word.toLowerCase();
    if (lower === '-e' || lower === '--rsh') {
      const value = args[i + 1];
      if (value !== undefined && looksLikeSshCommand(value)) return 'rsync remote shell';
      continue;
    }
    if (lower.startsWith('--rsh=')) {
      if (looksLikeSshCommand(lower.slice('--rsh='.length))) return 'rsync remote shell';
      continue;
    }
    if (/^-e[^-]/.test(word)) {
      if (looksLikeSshCommand(lower.slice(2))) return 'rsync remote shell';
      continue;
    }
    if (word.startsWith('-')) continue;
    if (looksLikeRemoteRsyncTarget(word)) return 'rsync remote target';
  }
  return null;
}

/** `ssh` / `/usr/bin/ssh` / `C:\…\ssh.exe` / `ssh -p 22` as an rsh value. */
function looksLikeSshCommand(value: string): boolean {
  const first = value.trim().split(/\s+/)[0] ?? '';
  if (first.length === 0) return false;
  return basenameOf(first) === 'ssh' || /(^|[\\/\s])ssh(?:\.exe)?(\s|$)/i.test(value);
}

/** `host:path` style rsync endpoint (not a local POSIX / Windows path). */
function looksLikeRemoteRsyncTarget(word: string): boolean {
  if (word.startsWith('rsync://') || word.startsWith('ssh://')) return true;
  if (/^\[[^\]]+\]:/.test(word)) return true; // IPv6 literal
  if (word.startsWith('./') || word.startsWith('../') || word.startsWith('~/')) return false;
  if (word.startsWith('/') || word.startsWith('.\\') || word.startsWith('..\\')) return false;
  if (/^[A-Za-z]:[\\/]/.test(word)) return false; // Windows drive
  const colon = word.indexOf(':');
  if (colon <= 0) return false;
  const host = word.slice(0, colon);
  // A colon in a local relative name is legal; the design's conservative rule is
  // that anything of the `host:path` shape counts as remote.
  return /^[A-Za-z0-9._~@-]+$/.test(host);
}

/**
 * A remote argument explicitly targeting github.com over SSH: scp-like
 * `[user@]github.com:owner/repo` or `ssh://[user@]github.com[:port]/owner/repo`
 * (also `git+ssh://` / `ssh+git://`). Any other host (including lookalikes such
 * as `github.com.evil.example`) is not allowed.
 */
function isGithubSshRemote(raw: string): boolean {
  const lower = raw.toLowerCase();
  if (
    lower.startsWith('ssh://') ||
    lower.startsWith('git+ssh://') ||
    lower.startsWith('ssh+git://')
  ) {
    const rest = raw.slice(raw.indexOf('://') + 3);
    try {
      const url = new URL(`ssh://${rest}`);
      return url.hostname.toLowerCase() === 'github.com' && url.pathname.length > 1;
    } catch {
      return false;
    }
  }
  if (raw.includes('://') || raw.startsWith('-')) return false;
  const colon = raw.indexOf(':');
  if (colon <= 0) return false;
  const host = raw.slice(0, colon).replace(/^.*@/, '').toLowerCase();
  return host === 'github.com' && raw.length > colon + 1;
}

interface GitSshTransportScan {
  reason: string | null;
  githubSsh: boolean;
}

/** One argument that names an SSH / scp-like / ext transport or overrides git config. */
function scanGitSshTransport(
  args: readonly string[],
  includeScp = true,
  allowGithub = false,
): GitSshTransportScan {
  let githubSsh = false;
  for (const raw of args) {
    const lower = raw.toLowerCase();
    if (
      lower.startsWith('ssh://') ||
      lower.startsWith('git+ssh://') ||
      lower.startsWith('ssh+git://')
    ) {
      if (allowGithub && isGithubSshRemote(raw)) {
        githubSsh = true;
        continue;
      }
      return { reason: 'ssh remote', githubSsh };
    }
    if (lower.startsWith('ext::')) return { reason: 'ext remote helper', githubSsh };
    if (
      raw === '-c' ||
      (raw.startsWith('-c') && !raw.startsWith('--')) ||
      raw === '--config' ||
      raw.startsWith('--config=') ||
      raw.startsWith('--config-env')
    ) {
      return { reason: 'git config override', githubSsh };
    }
    if (includeScp && looksLikeScpRemoteTarget(raw)) {
      if (allowGithub && isGithubSshRemote(raw)) {
        githubSsh = true;
        continue;
      }
      return { reason: 'scp-style ssh remote', githubSsh };
    }
  }
  return { reason: null, githubSsh };
}

/** `[user@]host:path` / `host:/path` (not a local path / Windows drive / URL scheme). */
function looksLikeScpRemoteTarget(word: string): boolean {
  if (word.length === 0 || word.startsWith('-')) return false;
  if (
    word.startsWith('/') ||
    word.startsWith('./') ||
    word.startsWith('../') ||
    word.startsWith('~/') ||
    word.startsWith('.\\') ||
    word.startsWith('..\\') ||
    word.startsWith('~\\')
  ) {
    return false;
  }
  if (/^[A-Za-z]:[\\/]/.test(word)) return false;
  const colon = word.indexOf(':');
  if (colon <= 0) return false;
  if (word[colon + 1] === '/' && word[colon + 2] === '/') return false;
  const host = word.slice(0, colon);
  return /^[A-Za-z0-9._~@-]+$/.test(host);
}

const GIT_GLOBAL_VALUE_OPTIONS: ReadonlySet<string> = new Set([
  '-C',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--super-prefix',
  '--config-env',
]);

interface GitSubcommandInfo {
  sub: string;
  rest: string[];
  /** `-C` / `--git-dir` / `--work-tree`: git targets another repository than the cwd. */
  repoOverride: boolean;
}

/** First non-option token after `git` plus the remaining arguments (best effort). */
function gitSubcommandInfo(args: readonly string[]): GitSubcommandInfo | null {
  let i = 0;
  let repoOverride = false;
  while (i < args.length) {
    const word = args[i]!;
    if (word === '--') {
      i += 1;
      break;
    }
    if (!word.startsWith('-') || word === '-') {
      return { sub: word, rest: args.slice(i + 1), repoOverride };
    }
    if (word === '-C' || word === '--git-dir' || word === '--work-tree') {
      repoOverride = true;
      i += 2;
      continue;
    }
    if (word.startsWith('--git-dir=') || word.startsWith('--work-tree=')) repoOverride = true;
    i += GIT_GLOBAL_VALUE_OPTIONS.has(word) ? 2 : 1;
  }
  return i < args.length ? { sub: args[i]!, rest: args.slice(i + 1), repoOverride } : null;
}

/** Git subcommands that can contact a configured remote (which may be SSH). */
function gitRemoteContactSubcommand(info: GitSubcommandInfo): string | null {
  const { sub, rest } = info;
  if (
    sub === 'clone' ||
    sub === 'fetch' ||
    sub === 'pull' ||
    sub === 'push' ||
    sub === 'ls-remote' ||
    sub === 'send-pack' ||
    sub === 'fetch-pack'
  ) {
    return sub;
  }
  if (
    sub === 'remote' &&
    rest.some(
      (arg) =>
        arg === 'add' ||
        arg === 'set-url' ||
        arg === 'update' ||
        arg === 'set-head' ||
        arg === 'prune',
    )
  ) {
    return sub;
  }
  if (sub === 'submodule' && rest.some((arg) => arg === 'add' || arg === 'update' || arg === 'sync')) {
    return sub;
  }
  if (sub === 'archive' && rest.includes('--remote')) return sub;
  return null;
}

const EMPTY_STRING_SET: ReadonlySet<string> = new Set();

/**
 * Options that consume the next token as their value, per subcommand. Unknown options
 * are treated as flags: a value mistakenly read as the remote name fails closed
 * (the resolver finds no such remote).
 */
const GIT_SUBCOMMAND_VALUE_OPTIONS: Readonly<Record<string, ReadonlySet<string>>> = {
  clone: new Set([
    '-b',
    '--branch',
    '--depth',
    '--deepen',
    '--shallow-since',
    '--shallow-exclude',
    '-o',
    '--origin',
    '-u',
    '--upload-pack',
    '--template',
    '--reference',
    '--reference-if-able',
    '--separate-git-dir',
    '--bundle-uri',
    '-j',
    '--jobs',
    '--filter',
    '--submodule-prefix',
  ]),
  push: new Set(['-o', '--push-option', '--receive-pack', '--exec']),
  fetch: new Set([
    '--depth',
    '--deepen',
    '--shallow-since',
    '--shallow-exclude',
    '--negotiation-tip',
    '--refmap',
    '--upload-pack',
    '-o',
    '--server-option',
    '-j',
    '--jobs',
    '--filter',
  ]),
  pull: new Set([
    '--depth',
    '--deepen',
    '--shallow-since',
    '--shallow-exclude',
    '--negotiation-tip',
    '--refmap',
    '--upload-pack',
    '-o',
    '--server-option',
    '-j',
    '--jobs',
    '--filter',
    '-s',
    '--strategy',
    '-X',
    '--strategy-option',
    '--cleanup',
    '--into-name',
  ]),
  'ls-remote': new Set(['--upload-pack', '-o', '--server-option', '--sort', '--format']),
  'fetch-pack': new Set([
    '--upload-pack',
    '--depth',
    '--shallow-since',
    '--shallow-exclude',
    '--filter',
    '--refmap',
  ]),
  'send-pack': new Set(['--receive-pack', '--exec']),
};

/**
 * Options that swap the remote program git runs (upload-pack / receive-pack): a local
 * command hook that can spawn arbitrary programs, so they stay fenced even with a
 * GitHub URL or an HTTPS remote.
 */
const GIT_REMOTE_HOOK_OPTIONS: Readonly<Record<string, readonly string[]>> = {
  clone: ['-u', '--upload-pack'],
  push: ['--receive-pack', '--exec'],
  'send-pack': ['--receive-pack', '--exec'],
  fetch: ['--upload-pack'],
  pull: ['--upload-pack'],
  'ls-remote': ['--upload-pack'],
  'fetch-pack': ['--upload-pack'],
};

function gitRemoteHookReason(info: GitSubcommandInfo): string | null {
  const hooks = GIT_REMOTE_HOOK_OPTIONS[info.sub];
  if (hooks === undefined) return null;
  for (const word of info.rest) {
    for (const hook of hooks) {
      if (word === hook || word.startsWith(`${hook}=`)) return `git ${info.sub} ${hook} override`;
      // Attached short value: `-ush` for `-u sh`.
      if (!hook.startsWith('--') && word.startsWith(hook) && word.length > hook.length) {
        return `git ${info.sub} ${hook} override`;
      }
    }
  }
  return null;
}

/** The repository argument (remote name / URL) of a remote-contacting subcommand. */
function gitRemoteArgument(info: GitSubcommandInfo): string | null {
  const values = GIT_SUBCOMMAND_VALUE_OPTIONS[info.sub] ?? EMPTY_STRING_SET;
  for (let i = 0; i < info.rest.length; i += 1) {
    const word = info.rest[i]!;
    if (word === '--') return i + 1 < info.rest.length ? info.rest[i + 1]! : null;
    if (word.startsWith('--repo=')) return word.slice('--repo='.length);
    if (word === '--repo') return info.rest[i + 1] ?? null;
    if (word.startsWith('-') && word !== '-') {
      if (word.includes('=')) continue;
      if (values.has(word)) i += 1;
      continue;
    }
    return word;
  }
  return null;
}

/** A remote argument explicitly known not to use SSH (HTTPS / local path). */
function isExplicitSafeGitRemote(value: string): boolean {
  const lower = value.toLowerCase();
  if (lower.startsWith('http://') || lower.startsWith('https://') || lower.startsWith('file://')) {
    return true;
  }
  return (
    value.startsWith('/') ||
    value.startsWith('./') ||
    value.startsWith('../') ||
    value.startsWith('~/') ||
    value.startsWith('.\\') ||
    value.startsWith('..\\') ||
    value.startsWith('~\\') ||
    /^[A-Za-z]:[\\/]/.test(value)
  );
}

/**
 * Explicit SSH-like git transport / config override (shared by the bash fence and the
 * gateway's `git_remote` host tool). Pure; no filesystem / git config access.
 */
export function gitSshTransportVerdict(
  args: readonly string[],
  options?: { allowGithub?: boolean },
): SshCommandFenceVerdict {
  const scan = scanGitSshTransport(args, true, options?.allowGithub === true);
  if (scan.reason !== null) return blocked('git', scan.reason);
  return scan.githubSsh ? { blocked: false, githubSsh: true } : { blocked: false };
}

interface GitFenceEvaluation {
  verdict: SshCommandFenceVerdict | null;
  githubSsh: boolean;
}

/**
 * The git policy shared by the bash / script command fence and `git_remote`:
 *
 * - Allowed: github.com SSH transports (`git@github.com:owner/repo`,
 *   `ssh://git@github.com[:port]/owner/repo`, `git+ssh://` / `ssh+git://`),
 *   HTTPS / HTTP / local paths, and configured remote names whose URLs (resolved from
 *   the repository config by the caller's resolver) are all GitHub SSH or HTTPS / local.
 * - Rejected: any other SSH host (including lookalikes like `github.com.evil.example`),
 *   `ext::`, `-c` / `--config` overrides, `--recurse-submodules`, `--all` / `--multiple`
 *   (every configured remote), upload-pack / receive-pack command hooks, and remote names
 *   the resolver cannot resolve (no resolver / no repo / remote not found / config uses
 *   `include` or `url.*.insteadOf`).
 */
function evaluateGitCommand(
  args: readonly string[],
  options: GitFenceOptions,
): GitFenceEvaluation {
  const allowGithub = options.allowGithub === true;
  // Schemes / ext / config overrides are suspicious anywhere; scp-like `a:b` is only
  // checked for remote-contacting subcommands so local `git show HEAD:file` still works.
  const direct = scanGitSshTransport(args, false, allowGithub);
  if (direct.reason !== null) {
    return { verdict: blocked('git', direct.reason), githubSsh: false };
  }
  const info = gitSubcommandInfo(args);
  if (info === null) return { verdict: null, githubSsh: direct.githubSsh };
  const remote = gitRemoteContactSubcommand(info);
  if (remote === null) return { verdict: null, githubSsh: direct.githubSsh };
  const scp = scanGitSshTransport(gitScpScanArgs(info, remote), true, allowGithub);
  if (scp.reason !== null) return { verdict: blocked('git', scp.reason), githubSsh: false };
  const githubSsh = direct.githubSsh || scp.githubSsh;
  if (
    args.some(
      (arg) =>
        arg === '--recurse-submodules' ||
        arg.startsWith('--recurse-submodules=') ||
        arg === '--recurse_submodules',
    )
  ) {
    return {
      verdict: blocked('git', 'recursive submodules can use SSH transports'),
      githubSsh: false,
    };
  }
  const hook = gitRemoteHookReason(info);
  if (hook !== null) return { verdict: blocked('git', hook), githubSsh: false };
  if (
    (info.sub === 'fetch' || info.sub === 'pull') &&
    info.rest.some((arg) => arg === '--all' || arg === '--multiple')
  ) {
    return {
      verdict: blocked('git', `git ${info.sub} --all may contact a configured SSH remote`),
      githubSsh: false,
    };
  }
  if (githubSsh) return { verdict: null, githubSsh };
  const positionalRemote =
    remote === 'push' ||
    remote === 'fetch' ||
    remote === 'pull' ||
    remote === 'ls-remote' ||
    remote === 'send-pack' ||
    remote === 'fetch-pack' ||
    remote === 'clone';
  // The explicit-safe check reads the remote argument itself, never arbitrary
  // arguments: `git -C /tmp/other push origin main` carries a path that is not a remote.
  const target = positionalRemote ? gitRemoteArgument(info) : null;
  const explicitSafe = positionalRemote
    ? target !== null && isExplicitSafeGitRemote(target)
    : info.rest.some(isExplicitSafeGitRemote);
  if (explicitSafe) return { verdict: null, githubSsh };
  if (!positionalRemote) {
    // remote / submodule / archive: no configured remote name to resolve.
    return {
      verdict: blocked('git', `git ${remote} may use a configured SSH remote`),
      githubSsh: false,
    };
  }
  if (target !== null && allowGithub && isGithubSshRemote(target)) {
    return { verdict: null, githubSsh: true };
  }
  if (remote === 'clone') {
    // clone takes the repository as its argument; nothing to resolve from config.
    return {
      verdict: blocked('git', 'git clone may use a configured SSH remote'),
      githubSsh: false,
    };
  }
  const resolver = options.resolveRemote;
  if (resolver === undefined || info.repoOverride) {
    return { verdict: blocked('git', `git ${remote} may use a configured SSH remote`), githubSsh: false };
  }
  const direction: GitRemoteDirection =
    remote === 'push' || remote === 'send-pack' ? 'push' : 'fetch';
  const urls = resolver(target, direction);
  if (urls === null || urls.length === 0) {
    return { verdict: blocked('git', `git ${remote} may use a configured SSH remote`), githubSsh: false };
  }
  let resolvedGithubSsh = false;
  for (const url of urls) {
    if (allowGithub && isGithubSshRemote(url)) {
      resolvedGithubSsh = true;
      continue;
    }
    if (isExplicitSafeGitRemote(url)) continue;
    return {
      verdict: blocked('git', `git ${remote} remote resolves to a non-GitHub SSH transport`),
      githubSsh: false,
    };
  }
  return { verdict: null, githubSsh: githubSsh || resolvedGithubSsh };
}

/**
 * The arguments scanned as a possible scp-like `host:path` SSH remote. For the
 * primary remote subcommands the remote is the first positional argument; later
 * arguments are refspecs (`HEAD:main`, `feat:main`), which are not transports.
 * clone / remote / submodule / archive keep scanning every argument (conservative).
 */
function gitScpScanArgs(info: GitSubcommandInfo, remote: string): readonly string[] {
  if (
    remote === 'push' ||
    remote === 'fetch' ||
    remote === 'pull' ||
    remote === 'ls-remote' ||
    remote === 'send-pack' ||
    remote === 'fetch-pack' ||
    remote === 'clone'
  ) {
    const target = gitRemoteArgument(info);
    return target === null ? [] : [target];
  }
  return info.rest;
}

/** Bash git fence verdict (null = allowed). */
function gitCommandFenceVerdict(
  args: readonly string[],
  options: GitFenceOptions,
): SshCommandFenceVerdict | null {
  return evaluateGitCommand(args, options).verdict;
}

/**
 * Full git verdict for the gateway's `git_remote` tool (args = the argv after `git`,
 * e.g. `push origin main`). Never null: allowed verdicts carry `githubSsh` when the
 * operation reaches GitHub over SSH (explicit URL or resolved configured remote).
 */
export function gitRemoteFenceVerdict(
  args: readonly string[],
  options?: GitFenceOptions,
): SshCommandFenceVerdict {
  const evaluation = evaluateGitCommand(args, {
    allowGithub: options?.allowGithub === true,
    ...(options?.resolveRemote !== undefined ? { resolveRemote: options.resolveRemote } : {}),
  });
  if (evaluation.verdict !== null) return evaluation.verdict;
  return evaluation.githubSsh ? { blocked: false, githubSsh: true } : { blocked: false };
}

/**
 * Conservative fallback for unparsable command lines: any token whose basename is
 * `ssh` / `scp` / `sftp` is refused, and a crude rsync / git scan catches a remote
 * target / rsh / SSH assignment even when globs / substitutions defeated the literal
 * parser. Called only when `literalCommandSegments` failed, so `echo ssh` (parsable)
 * is not affected.
 */
function unparsableCommandVerdict(
  command: string,
  isWindows: boolean,
): SshCommandFenceVerdict | null {
  const words = command
    .split(isWindows ? /[\s;&|()<>]+/ : /[\s;&|()<>'"`]+/)
    .filter((word) => word.length > 0);
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i]!;
    if (ASSIGNMENT.test(word)) {
      const value = word.slice(word.indexOf('=') + 1);
      const valueName = basenameOf(value);
      if (
        SSH_PROGRAMS.has(valueName) ||
        looksLikeSshCommand(value) ||
        /(^|[\\/\s])ssh(?:\.exe)?(\s|$)/i.test(value)
      ) {
        return blocked('ssh', 'ssh program in assignment');
      }
    }
    const name = basenameOf(word);
    if (SSH_PROGRAMS.has(name)) return blocked(name, 'ssh token in unparsable command');
    if (name === 'rsync') {
      const reason = rsyncFenceReason(words.slice(i + 1));
      if (reason !== null) return blocked('rsync', `${reason} in unparsable command`);
    }
    if (name === 'git') {
      // Unparsable command line: conservative policy (no GitHub SSH, no remote resolution).
      const verdict = gitCommandFenceVerdict(words.slice(i + 1), {});
      if (verdict !== null) return verdict;
    }
  }
  return null;
}

/**
 * Path fence: is `inputPath` inside the user's `~/.ssh`? `~`, `$HOME`, `${HOME}`,
 * `$USERPROFILE`, `${USERPROFILE}` and `%USERPROFILE%` / `%HOME%` prefixes expand
 * to `homeDir`; the comparison is case-insensitive on darwin / win32 (same rule
 * as the gateway's compare normalization).
 */
export function sshFencePathVerdict(inputPath: string, homeDir: string): boolean {
  const resolved = canonicalPath(expandPathForFence(inputPath, homeDir));
  const sshDir = canonicalPath(path.join(homeDir, '.ssh'));
  return isInsidePath(normalizeForCompare(resolved), normalizeForCompare(sshDir));
}

/**
 * Tree fence: does `candidatePath` contain the user's `~/.ssh` (is an ancestor
 * of it, or the directory itself)? A search / traversal root like `~`, `/` or
 * `/home` would otherwise reach the keys through ripgrep / glob even though the
 * exact `~/.ssh` path check passes.
 */
export function sshFenceContainsSshDir(candidatePath: string, homeDir: string): boolean {
  // Volume roots (`/`, `\`, `C:\`) are whole-volume searches — same fail-closed
  // posture as POSIX `/`. On Windows a bare `\` resolves to the cwd drive, which
  // may differ from the home drive; still refuse so ripgrep / glob cannot walk a
  // drive root under the SSH fence.
  if (isVolumeRootPath(candidatePath)) return true;
  const candidate = canonicalPath(expandPathForFence(candidatePath, homeDir));
  if (isVolumeRootPath(candidate)) return true;
  const sshDir = canonicalPath(path.join(homeDir, '.ssh'));
  // isInsidePath(sshDir, candidate) = sshDir is candidate or below it.
  return isInsidePath(normalizeForCompare(sshDir), normalizeForCompare(candidate));
}

/** `/`, `\`, `C:`, `C:\`, or a path that resolves to a drive / FS root. */
function isVolumeRootPath(input: string): boolean {
  const trimmed = input.trim();
  if (trimmed === '/' || trimmed === '\\') return true;
  if (/^[A-Za-z]:[\\/]?$/.test(trimmed)) return true;
  const resolved = path.resolve(trimmed);
  return path.parse(resolved).root === resolved;
}

/**
 * Home-variable / tilde expansion for fence paths, **against the supplied
 * `homeDir`** (not the process home): `~` itself and `~/…` resolve under it, and
 * `$HOME` / `%USERPROFILE%` spellings expand too. Backslashes become separators
 * so Windows-shaped strings are handled on every platform.
 */
export function expandPathForFence(inputPath: string, homeDir: string): string {
  if (inputPath === '~') return homeDir;
  if (inputPath.startsWith('~/') || inputPath.startsWith('~\\')) {
    return path.join(homeDir, inputPath.slice(2));
  }
  return expandHomeVariables(expandTilde(inputPath), homeDir).replaceAll('\\', path.sep);
}

function expandHomeVariables(input: string, homeDir: string): string {
  return input
    .replace(/\$\{HOME\}/gi, homeDir)
    .replace(/\$HOME/gi, homeDir)
    .replace(/\$\{USERPROFILE\}/gi, homeDir)
    .replace(/\$USERPROFILE/gi, homeDir)
    .replace(/%USERPROFILE%/gi, homeDir)
    .replace(/%HOME%/gi, homeDir);
}

function normalizeForCompare(value: string): string {
  return process.platform === 'darwin' || process.platform === 'win32'
    ? value.toLowerCase()
    : value;
}
