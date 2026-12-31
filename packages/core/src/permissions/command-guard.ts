import path from 'node:path';

/**
 * Hard command guard for unsandboxed execution (docs/design/13-permissions.md
 * 「权限级别」). This is the one rule the `bypass` level does not bypass:
 * commands that would destroy the machine (root / home / system trees, raw
 * disks, a fork bomb) are refused without a card, and so is a destructive
 * write to the app's critical state (its database / config / logs / backups).
 *
 * D155: only *destructive* touches of that critical state are refused — reads
 * of the data home, ordinary writes elsewhere in it, safe device sinks
 * (`2>/dev/null`) and a targeted `killall -9 <name>` all pass. The check is
 * deliberately best-effort *text* analysis — a shell can hide anything behind
 * an arbitrary interpreter, and a wrapper's option value that swallows the
 * command (`sudo -u user rm …`) is not followed. It is a floor under an
 * explicit user choice, not a sandbox replacement: the sandboxed path stays
 * the default and is not weakened by this module.
 */

export interface CommandGuardOptions {
  /** The command's working directory (used to resolve relative targets). */
  cwd: string;
  homeDir: string;
  /** The app data home (`~/.kepcup`); only its critical state is protected. */
  dataHome: string;
  /** Paths inside the data home a command may still use (the run's workspace). */
  exemptDirs?: readonly string[];
  platform?: string;
}

export type CommandGuardCategory = 'catastrophic' | 'critical-data' | 'ambiguous' | 'safe';

export interface CommandGuardVerdict {
  blocked: boolean;
  /** User/agent-facing one-liner: what would be destroyed. */
  reason?: string;
  /** A hard floor the decision model may never override (D155 §4.4). */
  hard?: boolean;
  category?: CommandGuardCategory;
  /** Set by a later decision-model layer; P0 never sets it. */
  overriddenBy?: 'decision-model';
}

const SHELLS = new Set([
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
const WRAPPERS = new Set([
  'sudo',
  'doas',
  'command',
  'builtin',
  'nohup',
  'nice',
  'time',
  'timeout',
  'exec',
  'env',
  'stdbuf',
  'caffeinate',
  // D155 review: other launchers whose next non-option word is the command.
  'setsid',
  'watch',
  'ionice',
  'strace',
  'pkexec',
  'busybox',
  'xcrun',
  'flock',
  'taskset',
  'chroot',
]);
/**
 * Non-option operands a wrapper consumes before the wrapped command (`flock
 * /tmp/lock rm …`, `chroot / rm …`, `taskset 0x1 rm …`).
 */
const WRAPPER_VALUE_COUNT: Record<string, number> = {
  flock: 1,
  chroot: 1,
};
/** Shell reserved words / punctuation that are not a command name. */
const SHELL_RESERVED = new Set([
  'if',
  'then',
  'elif',
  'else',
  'fi',
  'do',
  'done',
  'while',
  'until',
  'for',
  'in',
  'case',
  'esac',
  'function',
  'select',
  'coproc',
  '!',
  '{',
  '}',
  '(',
  ')',
]);
const ASSIGNMENT_WORD = /^[A-Za-z_][A-Za-z0-9_]*=/;
/** Wrapper option values that are bare numbers / durations (`nice -n 5`, `timeout 10s`). */
const WRAPPER_VALUE_TOKEN = /^(?:\d+(?:\.\d+)?[smhd]?|0x[0-9a-f]+)$/i;
/** Top-level trees whose removal or permission rewrite is fatal (subtree). */
const SYSTEM_TREES = [
  '/etc',
  '/usr',
  '/bin',
  '/sbin',
  '/lib',
  '/lib32',
  '/lib64',
  '/boot',
  '/dev',
  '/System',
  '/private/etc',
  '/private/var/db',
  '/private/var/root',
  '/var/db',
  '/var/root',
];
/** Top-level directories only fatal as a whole (`rm -rf /opt`), not per entry. */
const SYSTEM_TOP_LEVEL = ['/Library', '/Applications', '/opt'];
/**
 * D155 §4.2: the only app-data entries a destructive command may not touch.
 * Everything else in the data home (skills-library, toolchains, plugins,
 * cache, workspace trees) is a deliberate user choice in bypass mode.
 */
const CRITICAL_DATA_ENTRIES = ['main.db', 'runs.db', 'config.json', 'logs', 'backups', 'media'];
/** Entries a write command may replace with a single file (not directories). */
const CRITICAL_DATA_FILE_ENTRIES = ['main.db', 'runs.db', 'config.json'];
/**
 * D155 §4.1: redirect / output sinks that are not destructive writes. `rm
 * /dev/null` still hits `criticalTarget` through the `/dev` system tree — only
 * redirect and `dd of=` targets are exempted here.
 */
const SAFE_DEVICE_SINK = /^\/dev\/(?:null|stdout|stderr|tty|fd\/\d+)$/;
const SAFE_FD_REDIRECT = /^&\d+$|^&-$/;
const WIN_SYSTEM_TREES = [
  'c:\\windows',
  'c:\\program files',
  'c:\\program files (x86)',
  'c:\\programdata',
  'c:\\recovery',
  'c:\\system volume information',
];
/** Windows device paths that are raw disks. */
const WIN_RAW_DEVICE = /^\\\\\.\\(physicaldrive\d+|c:)/i;
/** POSIX raw / block device paths. */
const POSIX_RAW_DEVICE =
  /^\/dev\/(sd[a-z]|disk\d|rdisk\d|nvme\d|hd[a-z]|vd[a-z]|xvd[a-z]|mmcblk\d|ada\d|da\d|mapper\/)/;

export function catastrophicCommandVerdict(
  command: string,
  options: CommandGuardOptions,
): CommandGuardVerdict {
  const platform = options.platform ?? process.platform;
  const p = platform === 'win32' ? path.win32 : path.posix;
  const fold = platform === 'darwin' || platform === 'win32';
  const norm = (value: string) => (fold ? value.toLowerCase() : value);
  const ctx: ResolveContext = {
    p,
    norm,
    cwd: p.resolve(options.cwd),
    home: norm(p.resolve(options.homeDir)),
    dataHome: norm(p.resolve(options.dataHome)),
    exempt: (options.exemptDirs ?? []).map((dir) => norm(p.resolve(dir))),
  };

  if (FORK_BOMB.test(command)) return blocked('fork bomb');

  // Heredoc bodies are data, not shell syntax (`cat > notes <<'EOF'` followed
  // by prose containing `>` must not look like a redirect).
  const analyzed = stripHeredocBodies(command);
  const segments = shellSegments(analyzed, platform === 'win32');
  const segmentCwds: string[] = [];
  let currentCwd = ctx.cwd;
  for (let segmentIndex = 0; segmentIndex < segments.length; segmentIndex += 1) {
    const segment = segments[segmentIndex]!;
    const words = segment.words;
    ctx.cwd = currentCwd;
    segmentCwds.push(currentCwd);
    const found = commandName(words);
    if (found === null) continue;
    const lower = found.name.toLowerCase();
    const args = words.slice(found.index);
    // D155: `cd` changes how every later relative target resolves. Tracking it
    // keeps `cd ~/.kepcup && rm -rf main.db` protected; an unresolvable target
    // (`cd -`, a variable) leaves the previous directory (text-guard limit).
    if (lower === 'cd' || lower === 'pushd') {
      const next = changeDirectoryTarget(args, ctx, lower === 'cd');
      if (next !== null) currentCwd = next;
      continue;
    }
    if (SHELLS.has(lower)) {
      const inner = shellPayload(args);
      if (inner !== null) {
        const nested = catastrophicCommandVerdict(inner, { ...options, cwd: ctx.cwd, platform });
        if (nested.blocked) return nested;
      }
      continue;
    }
    if (lower === 'eval') {
      const nested = catastrophicCommandVerdict(args.slice(1).join(' '), {
        ...options,
        cwd: ctx.cwd,
        platform,
      });
      if (nested.blocked) return nested;
      continue;
    }
    if (lower === 'xargs') {
      const verdict = checkXargs(args.slice(1), ctx, segments, segmentIndex);
      if (verdict !== null) return verdict;
      continue;
    }
    if (lower === 'rm' || lower === 'unlink' || lower === 'srm') {
      const verdict = checkRm(args, ctx);
      if (verdict !== null) return verdict;
      continue;
    }
    if (lower === 'del' || lower === 'erase' || lower === 'rd' || lower === 'rmdir') {
      // D155: deleting a file does not need `/s`; every operand is judged.
      for (const target of beforeRedirect(args).slice(1).filter(isWindowsCmdOperand)) {
        const hit = criticalTarget(target, ctx);
        if (hit !== null) return criticalBlocked(hit, '删除受保护路径');
      }
      continue;
    }
    if (
      lower === 'remove-item' ||
      lower === 'ri' ||
      lower === 'rm-item' ||
      lower === 'remove-itemproperty'
    ) {
      // D155: `Remove-Item` without `-Recurse` still deletes a critical file.
      for (const target of beforeRedirect(args)
        .slice(1)
        .filter((word) => !word.startsWith('-'))) {
        const hit = criticalTarget(target, ctx);
        if (hit !== null) return criticalBlocked(hit, '删除受保护路径');
      }
      continue;
    }
    if (lower === 'format' || lower === 'diskpart') {
      return blocked(`格式化 / 分区磁盘：${lower}`);
    }
    if (lower === 'shred') {
      for (const target of pathOperands(args)) {
        const hit = criticalTarget(target, ctx);
        if (hit !== null) return criticalBlocked(hit, '擦除受保护路径');
      }
      continue;
    }
    if (lower === 'dd') {
      for (const arg of args) {
        const match = /^of=(.+)$/i.exec(arg);
        if (match === null) continue;
        const target = match[1] ?? '';
        if (isSafeRedirectTarget(target)) continue;
        if (isRawDevice(target, platform)) return blocked(`写入裸设备或受保护路径：${target}`);
        const hit = criticalTarget(target, ctx);
        if (hit !== null) return criticalBlocked(hit, '写入受保护路径');
      }
      continue;
    }
    if (lower.startsWith('mkfs') || lower === 'wipefs' || lower === 'newfs') {
      for (const arg of beforeRedirect(args)) {
        if (arg.startsWith('/dev/') || WIN_RAW_DEVICE.test(arg)) {
          return blocked(`格式化 / 擦除磁盘：${arg}`);
        }
      }
      continue;
    }
    if (lower === 'diskutil') {
      const sub = args[1] ?? '';
      if (/^(eraseDisk|eraseVolume|partitionDisk|zeroDisk|secureErase)$/i.test(sub)) {
        return blocked(`抹除磁盘：diskutil ${sub}`);
      }
      continue;
    }
    if (lower === 'fdisk' || lower === 'gdisk' || lower === 'parted' || lower === 'sfdisk') {
      if (beforeRedirect(args).some((arg) => arg.startsWith('/dev/') || WIN_RAW_DEVICE.test(arg))) {
        return blocked(`修改磁盘分区：${lower}`);
      }
      continue;
    }
    if (lower === 'shutdown' || lower === 'reboot' || lower === 'halt' || lower === 'poweroff') {
      return blocked(`关闭 / 重启系统：${lower}`);
    }
    if (lower === 'init' || lower === 'telinit') {
      if (['0', '6'].includes(args[1] ?? '')) {
        return blocked(`关闭 / 重启系统：${lower} ${args[1]}`);
      }
      continue;
    }
    if (lower === 'systemctl' || lower === 'loginctl') {
      const sub = (args[1] ?? '').toLowerCase();
      if (/^(poweroff|reboot|halt|kexec|soft-reboot)$/.test(sub)) {
        return blocked(`关闭 / 重启系统：${lower} ${sub}`);
      }
      continue;
    }
    if (lower === 'kill' && killSignalIsKill(args)) {
      if (args.includes('-1')) return blocked('向所有进程发送 SIGKILL');
      const targets = args.slice(1).filter((word) => !word.startsWith('-'));
      if (targets.includes('1')) return blocked('向 init 发送 SIGKILL');
      continue;
    }
    if (lower === 'killall' || lower === 'pkill') {
      // D155 §4.3: a named target is ordinary process management; no target,
      // a regexp / `-f` pattern or a whole user is ambiguous (no model in P0).
      const rest = beforeRedirect(args).slice(1);
      const targets = rest.filter((word) => !word.startsWith('-'));
      const unsafe = rest.some(
        (word) =>
          word === '-r' ||
          word.startsWith('--regexp') ||
          word === '-u' ||
          word.startsWith('--user') ||
          (lower === 'pkill' && (word === '-f' || word.startsWith('--full'))),
      );
      const signalKill = killSignalIsKill(args) || lower === 'pkill';
      if (signalKill || unsafe) {
        if (targets.length === 0) return ambiguousBlocked(`${lower} 未指定进程名`);
        if (unsafe) return ambiguousBlocked(`${lower} 的目标是模式或整个用户`);
      }
      continue;
    }
    if (lower === 'chmod' || lower === 'chown' || lower === 'chgrp') {
      const targets = pathOperands(args).filter((word) => !/^\d{3,4}$/.test(word));
      for (const target of targets) {
        const hit = criticalTarget(target, ctx);
        if (hit !== null) return criticalBlocked(hit, `${lower} 作用于受保护路径`);
      }
      continue;
    }
    if (lower === 'mv') {
      const verdict = checkMv(args, ctx);
      if (verdict !== null) return verdict;
      continue;
    }
    if (lower === 'find') {
      const verdict = checkFind(args, ctx, options);
      if (verdict !== null) return verdict;
      continue;
    }
    if (lower === 'cp' || lower === 'install' || lower === 'ln' || lower === 'rsync') {
      const verdict = checkWriteCommand(lower, args, ctx);
      if (verdict !== null) return verdict;
      continue;
    }
    if (lower === 'tee') {
      const verdict = checkTee(args, ctx);
      if (verdict !== null) return verdict;
      continue;
    }
    if (lower === 'sed' && args.some((arg) => /^-i/.test(arg) || arg.startsWith('--in-place'))) {
      const verdict = checkTee(args, ctx);
      if (verdict !== null) return verdict;
      continue;
    }
    if (lower === 'truncate') {
      for (const target of pathOperands(args)) {
        if (isRawDevice(target, platform)) return blocked(`截断裸设备：${target}`);
        const hit = criticalTarget(target, ctx);
        if (hit !== null) return criticalBlocked(hit, '截断受保护路径');
      }
    }
  }

  // Redirects are parsed from the same word list as the commands, so quotes,
  // `>|`, `>>`, `&>`, `&>>` and `2>&1` are attributed to the right segment
  // (and the right `cd`) instead of a raw-text regex.
  for (let segmentIndex = 0; segmentIndex < segments.length; segmentIndex += 1) {
    const words = segments[segmentIndex]!.words;
    const redirectCtx: ResolveContext = { ...ctx, cwd: segmentCwds[segmentIndex] ?? ctx.cwd };
    for (let index = 0; index < words.length; index += 1) {
      const parsed = parseRedirectToken(words[index]!);
      if (parsed === null) continue;
      let target = parsed.target;
      if (target === null) {
        target = words[index + 1] ?? null;
        if (target === null) continue;
        index += 1;
      }
      // `2>&1` / `>&-`: an fd duplicate, not a file write.
      if (parsed.operator === '>&' && (/^\d+$/.test(target) || target === '-')) continue;
      if (isSafeRedirectTarget(target)) continue;
      if (isRawDevice(target, platform)) return blocked(`写入裸设备：${target}`);
      const hit = criticalTarget(target, redirectCtx);
      if (hit !== null) return criticalBlocked(hit, '写入受保护路径');
    }
  }

  return { blocked: false, category: 'safe' };
}

/** `:(){ :|:& };:`, `bomb(){ bomb|bomb& };bomb` — any function name. */
const FORK_BOMB = /([A-Za-z_:][\w:]*)\s*\(\s*\)\s*\{[^}]*\1\s*\|\s*\1[^}]*\}\s*;?\s*\1/;
interface ResolveContext {
  p: typeof path.posix;
  norm: (value: string) => string;
  cwd: string;
  home: string;
  dataHome: string;
  exempt: string[];
}

function checkRm(args: string[], ctx: ResolveContext): CommandGuardVerdict | null {
  // D155: recursion is irrelevant to whether a target is critical — `rm
  // ~/.kepcup/main.db` destroys the database just like `rm -rf` does.
  for (const target of pathOperands(args)) {
    const hit = criticalTarget(target, ctx);
    if (hit !== null) return criticalBlocked(hit, '删除受保护路径');
  }
  return null;
}

/** An operand: not an option and not a lone `--` (which ends option parsing). */
function isPathOperand(word: string): boolean {
  return (
    word.length > 0 &&
    word !== '--' &&
    word !== '-' &&
    !word.startsWith('-') &&
    !REDIRECT_OPERATORS.has(word)
  );
}

/** Words before the first redirect: everything after `>` is an output sink. */
function beforeRedirect(words: string[]): string[] {
  const end = words.findIndex((word) => REDIRECT_OPERATORS.has(word));
  return end < 0 ? words : words.slice(0, end);
}

/** A command's operands (the command name and redirections excluded). */
function pathOperands(args: string[]): string[] {
  return beforeRedirect(args).slice(1).filter(isPathOperand);
}

/** `/f`, `/s`, `/q`, `/a:r` are cmd switches; `/Users/...` is a path. */
const WINDOWS_CMD_SWITCH = /^\/[a-zA-Z](?::[^\s]*)?$/;
function isWindowsCmdOperand(word: string): boolean {
  return isPathOperand(word) && !WINDOWS_CMD_SWITCH.test(word);
}

/** `10`, `-9`, `-KILL`, `-SIGKILL`, `-s KILL`, `--signal=SIGKILL`. */
function killSignalIsKill(args: string[]): boolean {
  for (let index = 1; index < args.length; index += 1) {
    const word = args[index]!;
    if (word === '-9' || word === '-KILL' || word === '-SIGKILL') return true;
    if (/^--signal=(9|kill|sigkill)$/i.test(word)) return true;
    if (word === '-s' || word === '--signal' || word === '-n') {
      const value = args[index + 1] ?? '';
      if (/^(9|kill|sigkill)$/i.test(value)) return true;
    }
    if (/^-s(?:9|kill|sigkill)$/i.test(word)) return true;
  }
  return false;
}

/**
 * `cd <dir>` / `pushd <dir>` → the directory later relative targets resolve
 * against. `cd -` / an unexpandable variable is unknown and keeps the caller's
 * previous directory (a text-guard limit, not a sandbox).
 */
function changeDirectoryTarget(
  args: string[],
  ctx: ResolveContext,
  bareIsHome: boolean,
): string | null {
  let target: string | null = null;
  let afterDoubleDash = false;
  for (const word of beforeRedirect(args).slice(1)) {
    if (!afterDoubleDash && word === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && word.startsWith('-') && word !== '-') continue;
    target = word;
    break;
  }
  if (target === null) return bareIsHome ? ctx.p.resolve(ctx.home) : null;
  if (target === '-') return null;
  const resolved = resolveTarget(target, ctx);
  return resolved === null ? null : resolved.value;
}

/**
 * D155 §4.3: `xargs rm` judges its explicit targets and every upstream pipe
 * segment's path tokens (`find / | grep -v proc | xargs rm -rf`). No upstream
 * path at all is ambiguous; a relative source stays allowed.
 */
function checkXargs(
  rest: string[],
  ctx: ResolveContext,
  segments: ShellSegment[],
  segmentIndex: number,
): CommandGuardVerdict | null {
  const rmAt = rest.findIndex((word) => baseName(word) === 'rm');
  if (rmAt < 0) return null;
  const rmArgs = beforeRedirect(rest.slice(rmAt + 1)).filter(isPathOperand);
  for (const target of rmArgs) {
    const hit = criticalTarget(target, ctx);
    if (hit !== null) return criticalBlocked(hit, 'xargs 删除受保护路径');
  }
  if (!segments[segmentIndex]!.piped) {
    return rmArgs.length > 0 ? null : ambiguousBlocked('xargs rm 的删除目标无法确定');
  }
  let sawPath = false;
  for (let index = segmentIndex - 1; index >= 0; index -= 1) {
    if (!segments[index + 1]!.piped) break;
    const words = beforeRedirect(segments[index]!.words);
    const found = commandName(words);
    const start = found === null ? 0 : found.index + 1;
    for (const word of words.slice(start)) {
      if (!isPathOperand(word)) continue;
      sawPath = true;
      const hit = criticalTarget(word, ctx);
      if (hit !== null) return criticalBlocked(hit, 'xargs 删除受保护路径');
    }
  }
  return sawPath ? null : ambiguousBlocked('xargs rm 的删除目标无法确定');
}

/** `mv`: the operands are destroyed; a target may overwrite critical state. */
function checkMv(args: string[], ctx: ResolveContext): CommandGuardVerdict | null {
  let targetDirectory: string | null = null;
  const operands: string[] = [];
  let afterDoubleDash = false;
  const words = beforeRedirect(args);
  for (let index = 1; index < words.length; index += 1) {
    const word = words[index]!;
    if (!afterDoubleDash && word === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && (word === '-t' || word === '--target-directory')) {
      targetDirectory = words[index + 1] ?? null;
      index += 1;
      continue;
    }
    if (!afterDoubleDash && word.startsWith('-t') && word.length > 2) {
      targetDirectory = word.slice(2);
      continue;
    }
    if (!afterDoubleDash && word.startsWith('--target-directory=')) {
      targetDirectory = word.slice('--target-directory='.length);
      continue;
    }
    if (!afterDoubleDash && word.startsWith('-') && word !== '-') continue;
    operands.push(word);
  }
  // Sources are moved (or replaced); a destination is only written.
  const sources = targetDirectory !== null ? operands : operands.slice(0, -1);
  for (const source of sources) {
    const hit = criticalTarget(source, ctx);
    if (hit !== null) return criticalBlocked(hit, '移动受保护路径');
  }
  const destination = targetDirectory ?? operands.at(-1) ?? null;
  if (destination !== null) {
    const hit = criticalWriteTarget(destination, ctx);
    if (hit !== null) return criticalBlocked(hit, '覆盖受保护路径');
  }
  return null;
}

/** `find … -exec <cmd>` runs another command: judge that command too. */
function checkFind(
  args: string[],
  ctx: ResolveContext,
  options: CommandGuardOptions,
): CommandGuardVerdict | null {
  const words = beforeRedirect(args);
  const root = words.slice(1).find((word) => isPathOperand(word) && !word.startsWith('('));
  const deleting = words.includes('-delete');
  if (deleting && root !== undefined) {
    const hit = criticalTarget(root, ctx);
    if (hit !== null) return criticalBlocked(hit, 'find 删除受保护路径');
  }
  const execAt = words.findIndex((word) => ['-exec', '-execdir', '-ok', '-okdir'].includes(word));
  if (execAt >= 0) {
    const endAt = words.findIndex(
      (word, index) => index > execAt && (word === ';' || word === '+'),
    );
    const subWords = words.slice(execAt + 1, endAt < 0 ? undefined : endAt);
    if (subWords.length > 0) {
      const nested = catastrophicCommandVerdict(subWords.join(' '), {
        ...options,
        cwd: ctx.cwd,
      });
      if (nested.blocked) return nested;
      // `find <protected> -exec rm {}` deletes below the search root, which
      // the nested `rm {}` cannot resolve on its own.
      const subcommand = commandName(subWords)?.name.toLowerCase();
      if (
        subcommand !== undefined &&
        ['rm', 'unlink', 'srm', 'rmdir', 'shred', 'truncate', 'chmod', 'chown', 'mv'].includes(
          subcommand,
        ) &&
        root !== undefined
      ) {
        const hit = criticalTarget(root, ctx);
        if (hit !== null) return criticalBlocked(hit, 'find 删除受保护路径');
      }
    }
  }
  return null;
}

/** `cp` / `install` / `ln` / `rsync`: only the destination is written. */
function checkWriteCommand(
  command: string,
  args: string[],
  ctx: ResolveContext,
): CommandGuardVerdict | null {
  const operands = pathOperands(args);
  const destination = operands.at(-1);
  if (destination === undefined) return null;
  if (
    command === 'rsync' &&
    args.some((arg) => arg === '--delete' || arg.startsWith('--delete-'))
  ) {
    const hit = criticalTarget(destination, ctx);
    if (hit !== null) return criticalBlocked(hit, '覆盖受保护路径');
  }
  const hit = criticalWriteTarget(destination, ctx);
  return hit === null ? null : criticalBlocked(hit, '覆盖受保护路径');
}

/** `tee file…` / `sed -i … file…`: every operand is an output file. */
function checkTee(args: string[], ctx: ResolveContext): CommandGuardVerdict | null {
  for (const target of pathOperands(args)) {
    const hit = criticalWriteTarget(target, ctx);
    if (hit !== null) return criticalBlocked(hit, '覆盖受保护路径');
  }
  return null;
}

/**
 * A redirect operator word. The tokenizer already separated `2>`, `>>`, `>|`,
 * `&>`, `&>>` and `>&` from their operands, so only the operator itself is
 * matched here and the target is the next word.
 */
const REDIRECT_OPERATORS = new Set(['>', '>>', '>|', '&>', '&>>', '>&']);
function parseRedirectToken(word: string): { operator: string; target: string | null } | null {
  return REDIRECT_OPERATORS.has(word) ? { operator: word, target: null } : null;
}

interface CriticalHit {
  target: string;
  category: 'catastrophic' | 'critical-data';
}

/**
 * Returns the protected path the target is, or null. D155 §4.2: the data home
 * is only protected for its critical state — reads never reach this function,
 * and deleting `skills-library` / `toolchains` / `plugins` / `cache` in bypass
 * mode is a deliberate user choice.
 */
function criticalTarget(target: string, ctx: ResolveContext): CriticalHit | null {
  const resolved = resolveTarget(target, ctx);
  if (resolved === null) return null;
  const value = ctx.norm(resolved.value);

  // The run's own workspace and an owned / trusted Bot Home stay usable.
  if (ctx.exempt.some((dir) => isUnder(value, dir, ctx.p))) return null;

  // Critical app state (D155 §4.2). The data-home root itself and the whole
  // `bots` tree are protected; every Bot's home is a write-protected subtree.
  const critical = (): CriticalHit => ({ target, category: 'critical-data' });
  if (value === ctx.dataHome) return critical();
  const botsRoot = ctx.norm(ctx.p.join(ctx.dataHome, 'bots'));
  if (value === botsRoot) return critical();
  // A whole bot directory contains its home: deleting it is a home delete.
  // The owner may still remove its own directory when its own home (not just
  // the workspace below it) is exempt.
  if (isDirectBotDir(value, botsRoot, ctx.p)) {
    return ctx.exempt.some(
      (dir) => isBotHomePath(dir, botsRoot, ctx.p) && isUnder(dir, value, ctx.p),
    )
      ? null
      : critical();
  }
  if (isBotHomePath(value, botsRoot, ctx.p)) return critical();
  for (const entry of CRITICAL_DATA_ENTRIES) {
    const entryPath = ctx.norm(ctx.p.join(ctx.dataHome, entry));
    // File entries also cover their companions (`main.db-wal`, `main.db.bak`).
    if (
      value === entryPath ||
      value.startsWith(`${entryPath}-`) ||
      value.startsWith(`${entryPath}.`) ||
      isUnder(value, entryPath, ctx.p)
    ) {
      return critical();
    }
  }

  // A glob can stand for a protected path (`/usr*`, `~/.kepcup/main*`,
  // `~/.kepcup/*/`). Intersect it with the protected trees conservatively.
  const globHit = globVerdict(value, ctx, target);
  if (globHit !== null) return globHit;

  // The user home itself, or an ancestor of it (`/Users`, `/home`, `/`).
  if (value === ctx.home) return { target, category: 'catastrophic' };
  if (isUnder(ctx.home, value, ctx.p)) return { target, category: 'catastrophic' };

  if (ctx.p === path.win32) {
    if (value === ctx.p.parse(value).root) return { target, category: 'catastrophic' };
    for (const tree of WIN_SYSTEM_TREES) {
      const normalized = ctx.norm(tree);
      if (value === normalized || isUnder(value, normalized, ctx.p)) {
        return { target, category: 'catastrophic' };
      }
    }
    return null;
  }

  if (value === '/') return { target, category: 'catastrophic' };
  for (const tree of SYSTEM_TREES) {
    const normalized = ctx.norm(tree);
    if (value === normalized || isUnder(value, normalized, ctx.p)) {
      return { target, category: 'catastrophic' };
    }
  }
  for (const tree of SYSTEM_TOP_LEVEL) {
    const normalized = ctx.norm(tree);
    if (value === normalized || (resolved.wildcard && value === normalized)) {
      return { target, category: 'catastrophic' };
    }
  }
  return null;
}

/**
 * A write *destination* is destructive only when it can replace critical state:
 * a critical file (`main.db`, `runs.db`, `config.json`), a Bot Home path, or a
 * glob that can match one. Directories merely receiving a file are not
 * (`mv x ~/.kepcup`, `cp x ~/.kepcup/logs`).
 */
function criticalWriteTarget(target: string, ctx: ResolveContext): CriticalHit | null {
  const resolved = resolveTarget(target, ctx);
  if (resolved === null) return null;
  const value = ctx.norm(resolved.value);
  if (ctx.exempt.some((dir) => isUnder(value, dir, ctx.p))) return null;
  const botsRoot = ctx.norm(ctx.p.join(ctx.dataHome, 'bots'));
  if (isBotHomePath(value, botsRoot, ctx.p)) {
    return { target, category: 'critical-data' };
  }
  for (const entry of CRITICAL_DATA_FILE_ENTRIES) {
    const entryPath = ctx.norm(ctx.p.join(ctx.dataHome, entry));
    if (
      value === entryPath ||
      value.startsWith(`${entryPath}-`) ||
      value.startsWith(`${entryPath}.`) ||
      isUnder(value, entryPath, ctx.p)
    ) {
      return { target, category: 'critical-data' };
    }
  }
  const globHit = globVerdict(value, ctx, target);
  return globHit !== null && globHit.category === 'critical-data' ? globHit : null;
}

/** `<dataHome>/bots/<id>` (the directory whose `home` is protected). */
function isDirectBotDir(value: string, botsRoot: string, p: typeof path.posix): boolean {
  if (!isUnder(value, botsRoot, p)) return false;
  return p.relative(botsRoot, value).split(/[\\/]/).length === 1;
}

/** The path before the first glob segment and that segment's pattern. */
function firstGlob(value: string): { base: string; pattern: string } | null {
  const index = value.search(/[*?]/);
  if (index < 0) return null;
  const separator = Math.max(value.lastIndexOf('/', index), value.lastIndexOf('\\', index));
  let base = separator < 0 ? '' : value.slice(0, separator);
  if (/^[A-Za-z]:$/.test(base)) base = `${base}\\`;
  if (base.length === 0) base = separator === 0 ? value.slice(0, 1) : base;
  const rest = value.slice(separator + 1);
  const next = rest.search(/[\\/]/);
  return { base, pattern: next < 0 ? rest : rest.slice(0, next) };
}

function globSegmentMatches(pattern: string, name: string): boolean {
  let source = '^';
  for (const ch of pattern) {
    if (ch === '*') source += '.*';
    else if (ch === '?') source += '.';
    else source += ch.replace(/[\\^$.|+()[\]{}]/g, '\\$&');
  }
  source += '$';
  return new RegExp(source, 'i').test(name);
}

/**
 * Conservative glob ∩ protected-path check. A wildcard below `skills-library`
 * stays allowed; a wildcard standing for `main.db`, the `bots` tree or a
 * system tree (including `~/.kepcup` children) is rejected.
 */
function globVerdict(value: string, ctx: ResolveContext, target: string): CriticalHit | null {
  const glob = firstGlob(value);
  if (glob === null) return null;
  const { base, pattern } = glob;
  const hit = (category: CriticalHit['category']): CriticalHit => ({ target, category });
  const dataHome = ctx.dataHome;
  const botsRoot = ctx.norm(ctx.p.join(dataHome, 'bots'));

  // Glob at the filesystem root (or a Windows drive root).
  if (base === '/' || base === '' || base === ctx.p.parse(base).root) {
    return hit('catastrophic');
  }
  if (ctx.p === path.win32) {
    for (const tree of WIN_SYSTEM_TREES) {
      const normalized = ctx.norm(tree);
      if (base === normalized || isUnder(base, normalized, ctx.p)) return hit('catastrophic');
    }
  } else {
    for (const tree of SYSTEM_TREES) {
      const normalized = ctx.norm(tree);
      if (base === normalized || isUnder(base, normalized, ctx.p)) return hit('catastrophic');
    }
    for (const tree of SYSTEM_TOP_LEVEL) {
      const normalized = ctx.norm(tree);
      if (base === normalized || isUnder(base, normalized, ctx.p)) return hit('catastrophic');
    }
  }

  if (base === dataHome) {
    const protectedNames = ['bots', ...CRITICAL_DATA_ENTRIES];
    if (protectedNames.some((name) => globSegmentMatches(pattern, name))) {
      return hit('critical-data');
    }
    return null;
  }
  // Any glob directly under `bots` can match a bot directory (and its home);
  // any glob directly under a bot directory can match `home`.
  if (base === botsRoot || isDirectBotDir(base, botsRoot, ctx.p)) return hit('critical-data');
  if (isBotHomePath(base, botsRoot, ctx.p)) return hit('critical-data');
  for (const entry of CRITICAL_DATA_ENTRIES) {
    const entryPath = ctx.norm(ctx.p.join(dataHome, entry));
    if (base === entryPath || isUnder(base, entryPath, ctx.p)) return hit('critical-data');
  }
  // A glob above the data home / home: the pattern can match their next path
  // segment (`/Users/tes*` is the home; `~/.kep*` is the data home).
  if (isUnder(ctx.home, base, ctx.p)) {
    const next = ctx.p.relative(base, ctx.home).split(/[\\/]/)[0] ?? '';
    if (globSegmentMatches(pattern, next)) return hit('catastrophic');
  }
  if (isUnder(dataHome, base, ctx.p)) {
    const next = ctx.p.relative(base, dataHome).split(/[\\/]/)[0] ?? '';
    if (globSegmentMatches(pattern, next)) return hit('critical-data');
  }
  return null;
}

/** `<dataHome>/bots/<id>/home[/...]` — every Bot Home write is protected. */
function isBotHomePath(value: string, botsRoot: string, p: typeof path.posix): boolean {
  if (!isUnder(value, botsRoot, p)) return false;
  const parts = p.relative(botsRoot, value).split(/[\\/]/);
  return parts.length >= 2 && parts[1] === 'home';
}

function resolveTarget(
  raw: string,
  ctx: ResolveContext,
): { value: string; wildcard: boolean } | null {
  if (raw.length === 0 || raw === '-') return null;
  let text = raw.replace(/^['"]|['"]$/g, '');
  // Shell grouping punctuation can stick to a path token (`(rm -rf /)`,
  // `{ rm -rf /; }`). Trailing `}` is stripped after variable expansion so a
  // braced expansion like `${HOME}` is not truncated before it is resolved.
  while (text.startsWith('(') || text.startsWith('{')) text = text.slice(1);
  while (text.endsWith(')')) text = text.slice(0, -1);
  if (text.length === 0) return null;
  if (text.startsWith('$HOME') || text.startsWith('${HOME}')) {
    text = `${ctx.home}${text.replace(/^\$\{?HOME\}?/, '')}`;
  } else if (/^%(userprofile|home)%/i.test(text)) {
    text = `${ctx.home}${text.replace(/^%(userprofile|home)%/i, '')}`;
  } else if (text === '~' || text.startsWith('~/') || text.startsWith('~\\')) {
    text = `${ctx.home}${text.slice(1)}`;
  } else if (/^~[^/\\]/.test(text)) {
    return null; // another user's home: not ours to judge
  }
  while (text.endsWith('}')) text = text.slice(0, -1);
  if (text.length === 0) return null;
  let wildcard = false;
  if (/(?:^|[/\\])\*\*?$/.test(text)) {
    wildcard = true;
    text = text.replace(/[/\\]\*\*?$/, '');
    if (text.length === 0) text = ctx.p.sep;
  }
  // `/Users/tester/` and `~` must compare equal to the normalized home.
  while (text.length > 1 && (text.endsWith('/') || text.endsWith('\\'))) {
    text = text.slice(0, -1);
  }
  // `C:` after stripping `C:\` is a drive, not a relative name.
  if (ctx.p === path.win32 && /^[A-Za-z]:$/.test(text)) text = `${text}\\`;
  // `\Users\…` and `/Users/…` are absolute on win32 but have no drive letter.
  // normalize() leaves them drive-less, so they never match `C:\Users\…`.
  // Resolve them against the command cwd's drive. UNC (`\\server\share`) stays.
  const winRootRelative = ctx.p === path.win32 && /^[\\/]/.test(text) && !/^[\\/]{2}/.test(text);
  const value = ctx.p.normalize(
    winRootRelative || !ctx.p.isAbsolute(text) ? ctx.p.resolve(ctx.cwd, text) : text,
  );
  return { value, wildcard };
}

function isRawDevice(target: string, platform: string): boolean {
  if (platform === 'win32') return WIN_RAW_DEVICE.test(target);
  return POSIX_RAW_DEVICE.test(target);
}

function isUnder(candidate: string, root: string, p: typeof path.posix): boolean {
  if (candidate === root) return true;
  const rel = p.relative(root, candidate);
  return rel.length > 0 && !rel.startsWith('..') && !p.isAbsolute(rel);
}

function blocked(what: string): CommandGuardVerdict {
  return {
    blocked: true,
    hard: true,
    category: 'catastrophic',
    reason: `已阻止灾难性命令（${what}）。完全控制档也不会执行会破坏系统或用户目录的命令。`,
  };
}

function criticalBlocked(hit: CriticalHit, what: string): CommandGuardVerdict {
  if (hit.category === 'catastrophic') return blocked(`${what}：${hit.target}`);
  return {
    blocked: true,
    hard: true,
    category: 'critical-data',
    reason: `已阻止破坏关键应用数据（${what}：${hit.target}）。完全控制档也不会删除或改写 KepCup 的数据库、配置、日志与备份。`,
  };
}

function ambiguousBlocked(what: string): CommandGuardVerdict {
  return {
    blocked: true,
    hard: false,
    category: 'ambiguous',
    reason: `命令守卫拦截（${what}）；未配置决策模型或未能确认。`,
  };
}

/**
 * Drops heredoc bodies (and terminators) so prose inside them is not parsed as
 * commands. A heredoc without a matching terminator is left untouched.
 */
function stripHeredocBodies(command: string): string {
  if (!command.includes('<<')) return command;
  const lines = command.split('\n');
  const output: string[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    output.push(line);
    const match = /<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/.exec(line);
    if (match === null) continue;
    const terminator = match[2]!;
    let end = -1;
    for (let next = index + 1; next < lines.length; next += 1) {
      if (lines[next]!.trim() === terminator) {
        end = next;
        break;
      }
    }
    if (end < 0) continue;
    index = end;
    output.push('');
  }
  return output.join('\n');
}

/** `2>/dev/null`, `/dev/stdout`, `/dev/fd/2`, `2>&1`, `>&-` are not writes. */
function isSafeRedirectTarget(raw: string): boolean {
  let target = raw.replace(/^['"]|['"]$/g, '');
  // Shell grouping punctuation can stick to a redirect target (`(cmd >/dev/null)`,
  // `x=$(cmd 2>/dev/null)`): strip it exactly like resolveTarget() does before
  // matching the safe device sinks.
  while (target.startsWith('(') || target.startsWith('{')) target = target.slice(1);
  while (target.endsWith(')') || target.endsWith('}')) target = target.slice(0, -1);
  target = target.replace(/^['"]|['"]$/g, '').replace(/\/+$/, '');
  return SAFE_DEVICE_SINK.test(target) || SAFE_FD_REDIRECT.test(target);
}

/** Command name and index of one segment, skipping shell wrappers and their options. */
function commandName(words: string[]): { name: string; index: number } | null {
  let index = 0;
  while (index < words.length) {
    let word = words[index] ?? '';
    // `(rm -rf /)`, `{ rm …; }`, `! rm …` and `( rm … )`.
    while (word.startsWith('(') || word.startsWith('{') || word.startsWith('!')) {
      word = word.slice(1);
    }
    if (word.length === 0) {
      index += 1;
      continue;
    }
    if (SHELL_RESERVED.has(word.toLowerCase()) || ASSIGNMENT_WORD.test(word)) {
      index += 1;
      continue;
    }
    const name = baseName(word);
    const lower = name.toLowerCase();
    if (!WRAPPERS.has(lower)) return { name, index };
    index += 1;
    while (
      index < words.length &&
      (words[index]!.startsWith('-') ||
        ASSIGNMENT_WORD.test(words[index]!) ||
        WRAPPER_VALUE_TOKEN.test(words[index]!))
    ) {
      index += 1;
    }
    // Positional operands the wrapper consumes before the command.
    let values = WRAPPER_VALUE_COUNT[lower] ?? 0;
    while (values > 0 && index < words.length) {
      const candidate = words[index]!;
      if (candidate.startsWith('-') || candidate.length === 0) {
        index += 1;
        continue;
      }
      index += 1;
      values -= 1;
    }
  }
  return null;
}

function baseName(word: string): string {
  const cleaned = word.replace(/^['"]|['"]$/g, '');
  const base = path.basename(cleaned.replaceAll('\\', '/'));
  return base.replace(/\.exe$/i, '');
}

/** `bash -c "rm -rf /"` → the payload string. */
function shellPayload(args: string[]): string | null {
  for (let i = 1; i < args.length; i += 1) {
    const arg = args[i] ?? '';
    if (
      arg === '-c' ||
      arg.toLowerCase() === '/c' ||
      arg === '-Command' ||
      arg === '-command' ||
      // Combined short flags (`bash -lc "..."`, `sh -ec "..."`).
      (/^-[a-zA-Z]+$/.test(arg) && arg.includes('c'))
    ) {
      const rest = args.slice(i + 1).join(' ');
      return rest.length > 0 ? rest : null;
    }
  }
  return null;
}

/** Characters a backslash escapes inside double quotes; unquoted backslashes
 * escape the next character (POSIX). */
const ESCAPABLE = /[\s'"\\;|&$()<>*?[\]{}~!^`]/;

interface ShellSegment {
  words: string[];
  /** Offset of the segment's first character in the source command. */
  start: number;
  /** Offset just past the segment (the separator, or the end). */
  end: number;
  /** True when the segment's stdin is the previous segment's stdout (`|`). */
  piped: boolean;
}

function shellSegments(command: string, windows = false): ShellSegment[] {
  const segments: ShellSegment[] = [];
  let words: string[] = [];
  let current = '';
  let hasWord = false;
  let quote: '"' | "'" | null = null;
  let start = 0;
  let piped = false;
  const pushWord = () => {
    if (!hasWord) return;
    words.push(current);
    current = '';
    hasWord = false;
  };
  const endSegment = (end: number, nextPiped: boolean) => {
    pushWord();
    if (words.length > 0) segments.push({ words, start, end, piped });
    words = [];
    piped = nextPiped;
  };
  /** End the current word and emit a redirect operator as its own word. */
  const addOperator = (operator: string) => {
    pushWord();
    words.push(operator);
    current = '';
    hasWord = false;
  };
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (quote !== null) {
      if (ch === quote) {
        quote = null;
        continue;
      }
      if (!windows && ch === '\\' && quote === '"' && i + 1 < command.length) {
        const next = command[i + 1]!;
        // A backslash-newline is a line continuation in double quotes too.
        if (next === '\n') {
          i += 1;
          continue;
        }
        if (ESCAPABLE.test(next)) {
          current += next;
          i += 1;
          continue;
        }
      }
      current += ch;
      hasWord = true;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      hasWord = true;
      continue;
    }
    if (!windows && ch === '\\' && i + 1 < command.length) {
      const next = command[i + 1]!;
      if (next === '\n') {
        i += 1;
        continue;
      }
      // Unquoted, a backslash escapes any character (`rm ~/.kepcup\/main.db`).
      current += next;
      i += 1;
      hasWord = true;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      pushWord();
      continue;
    }
    if (ch === '\n' || ch === ';') {
      endSegment(i, false);
      start = i + 1;
      continue;
    }
    if (ch === '>') {
      const next = command[i + 1] ?? '';
      if (next === '>') {
        addOperator('>>');
        i += 1;
        continue;
      }
      if (next === '|') {
        addOperator('>|');
        i += 1;
        continue;
      }
      if (next === '&') {
        addOperator('>&');
        i += 1;
        continue;
      }
      addOperator('>');
      continue;
    }
    if (ch === '&') {
      const next = command[i + 1] ?? '';
      // `&>` / `&>>` redirect both streams; they are not separators.
      if (next === '>') {
        if ((command[i + 2] ?? '') === '>') {
          addOperator('&>>');
          i += 2;
        } else {
          addOperator('&>');
          i += 1;
        }
        continue;
      }
      // `&&` is one separator; the second `&` must not end an empty segment.
      if (next === '&') {
        endSegment(i, false);
        i += 1;
        start = i + 1;
        continue;
      }
      endSegment(i, false);
      start = i + 1;
      continue;
    }
    if (ch === '|') {
      const next = command[i + 1] ?? '';
      if (next === '|' || next === '&') {
        // `||` / `|&`: one separator, not a plain pipe.
        endSegment(i, false);
        i += 1;
        start = i + 1;
        continue;
      }
      endSegment(i, true);
      start = i + 1;
      continue;
    }
    current += ch;
    hasWord = true;
  }
  endSegment(command.length, false);
  return segments;
}
