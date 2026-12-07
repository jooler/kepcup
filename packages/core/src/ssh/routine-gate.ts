/**
 * SSH 命令级持续授权的例行门（D152，docs/design/65-ssh-ops.md §9.3）。
 *
 * grant 只对「同一条精确命令」生效；在给出「本对话内 / 对该 Bot」这类更宽的
 * 授权档之前，命令还必须同时满足这里的保守条件（fail closed）：
 *
 * 1. 远程用户不是 `root`（大小写不敏感）；
 * 2. 命令不含 `sudo` / `doas` / `su` / `pkexec` 作为程序或明显参数；
 * 3. 不命中硬拒绝列表（rm -rf /、mkfs、dd of=/dev/、分区 / 关机 / 磁盘 / 容器清理等）；
 * 4. 命令长度 ≤ 4 KiB（长脚本每次人工）；
 * 5. 命令已过 secret 扫描（由调用方在建卡前做；本函数是纯文本启发式）。
 *
 * 这是**保守启发式，不是沙箱**：真正的控制是用户看到并批准了精确命令。不满足时
 * 卡片只提供「仅这一次 / 拒绝」；本模块不判断命令是否安全，只判断是否「够短、
 * 够窄、够例行」以至于可以给持续授权。
 */

/** grant 只给短命令：长脚本每次人工确认。 */
export const SSH_ROUTINE_MAX_COMMAND_CHARS = 4 * 1024;

/**
 * 提权程序：任何 token 的 basename 命中就拒绝（`sudo` / `doas` / `su` /
 * `pkexec`，含 `sh -c 'sudo …'` 里的内层程序）。`grep sudo README.md` 这种把
 * `sudo` 当搜索词的命令也会退回逐次确认——保守，宁可少给持续授权。
 */
const PRIVILEGE_PROGRAMS: ReadonlySet<string> = new Set(['sudo', 'doas', 'su', 'pkexec']);

/**
 * 硬拒绝列表（设计 §9.3 的可扩展子集）。每条是保守的文本模式：宁可让一条本可
 * 授权的命令退回逐次确认，也不能把破坏性命令写成持续授权。
 *
 * 匹配前命令会先去掉引号（`rm -rf "/"` ≡ `rm -rf /`）；rm / chmod / chown 的
 * 选项段同时接受短选项、`--long-option` 与裸 `--`。
 */
const DESTRUCTIVE_PATTERNS: ReadonlyArray<{ pattern: RegExp; reason: string }> = [
  // rm -rf / 及常见变体（/、/*、/.*、~、$HOME、--no-preserve-root 等）。
  {
    pattern:
      /\brm\s+(?:-[a-zA-Z]*[rR][a-zA-Z]*\s+|--[a-z][a-z-]*\s+|--\s+)*(?:\/|~|\$HOME|\$\{HOME\})(?:\s|\/|\*|\.|;|&|\||$)/,
    reason: 'recursive delete of / or home',
  },
  // 文件系统 / 分区 / 磁盘。
  { pattern: /\bmkfs(?:\.[a-zA-Z0-9]+)?\b/, reason: 'mkfs' },
  { pattern: /\bdd\b[^|;&\n]*\bof\s*=\s*\/dev\//i, reason: 'dd to a device' },
  { pattern: /\bwipefs\b/, reason: 'wipefs' },
  { pattern: /\bfdisk\b/, reason: 'fdisk' },
  { pattern: /\bparted\b/, reason: 'parted' },
  { pattern: /\bsgdisk\b|\bgdisk\b|\bcfdisk\b/, reason: 'partition tool' },
  { pattern: /\b(?:blkdiscard|shred)\b[^|;&\n]*\/dev\//i, reason: 'disk destroyer' },
  {
    pattern: /(?:^|[\s"'=])\/dev\/(?:sd[a-z]|nvme\d|disk\d|hd[a-z]|vd[a-z]|xvd[a-z]|mmcblk\d)/i,
    reason: 'raw block device path',
  },
  // 关机 / 重启（任何位置，含 nohup / timeout 等 wrapper 前缀；保守）。
  { pattern: /\b(?:shutdown|reboot|poweroff|halt)\b/i, reason: 'power state change' },
  {
    pattern: /\bsystemctl\s+(?:reboot|poweroff|halt|suspend|kexec)\b/,
    reason: 'systemctl power state change',
  },
  { pattern: /\b(?:tel)?init\s+[06]\b/, reason: 'init runlevel' },
  // fork bomb（与 command-guard 同一形状）。
  { pattern: /:\s*\(\s*\)\s*\{[^}]*:\s*\|\s*:[^}]*\}\s*;?\s*:/, reason: 'fork bomb' },
  // 全局权限 / 所有者重写。
  {
    pattern: /\bchmod\s+(?:-[a-zA-Z]+\s+|--[a-z][a-z-]*\s+|--\s+)*777\s+\/(?:\s|$|\*|\.)/,
    reason: 'chmod 777 /',
  },
  {
    pattern: /\bchown\s+(?:-[a-zA-Z]+\s+|--[a-z][a-z-]*\s+|--\s+)*[^\s]+\s+\/(?:\s|$|\*|\.)/,
    reason: 'chown on /',
  },
  // ZFS / Docker 的不可逆清理。
  { pattern: /\bzpool\s+destroy\b/, reason: 'zpool destroy' },
  { pattern: /\bdocker\s+system\s+prune\s+-a\b/, reason: 'docker system prune -a' },
  { pattern: /\bdocker\s+volume\s+prune\b/, reason: 'docker volume prune' },
  // 应用数据 / 配置的整树删除（常见误授权目标）。
  {
    pattern:
      /\brm\s+(?:-[a-zA-Z]*[rR][a-zA-Z]*\s+|--[a-z][a-z-]*\s+|--\s+)*\/(?:etc|usr|bin|sbin|lib|lib32|lib64|boot|var|home|root|Users|System|Library|Applications|private|opt)(?:\s|\/|\*|\.|;|&|\||$)/,
    reason: 'recursive delete of a system tree',
  },
];

export interface SshRoutineGateVerdict {
  /** true 才允许卡片提供 conversation / bot 档。 */
  eligible: boolean;
  /** 不合格原因（短标签；供 core 决定 durations 与审计，不是用户文案）。 */
  reasons: string[];
}

/**
 * 例行门判定（纯函数）：`username` 是远程主机行上的用户名，`command` 是原样
 * 将执行的命令字符串（精确 hash 的来源）。返回 `reasons` 为空当且仅当 eligible。
 */
export function sshRoutineGate(input: {
  username: string;
  command: string;
}): SshRoutineGateVerdict {
  const reasons: string[] = [];
  if (input.username.trim().toLowerCase() === 'root') {
    reasons.push('root user');
  }
  // 4 KiB 是字节上限（多字节字符按 UTF-8 实际字节计），不是 JS code units。
  if (Buffer.byteLength(input.command, 'utf8') > SSH_ROUTINE_MAX_COMMAND_CHARS) {
    reasons.push('command longer than 4 KiB');
  }
  if (input.command.trim().length === 0) {
    reasons.push('empty command');
  }
  const tokens = commandTokens(input.command);
  for (const token of tokens) {
    const program = basenameOf(token).toLowerCase();
    if (PRIVILEGE_PROGRAMS.has(program)) {
      reasons.push(`privilege escalation: ${program}`);
      break;
    }
  }
  // 引号不影响命令语义（`rm -rf "/"` ≡ `rm -rf /`）：先去掉再匹配破坏性列表。
  const normalized = input.command.replace(/["']/g, '');
  for (const { pattern, reason } of DESTRUCTIVE_PATTERNS) {
    if (pattern.test(normalized)) {
      if (!reasons.includes(reason)) reasons.push(reason);
    }
  }
  return { eligible: reasons.length === 0, reasons };
}

/**
 * 保守 token 扫描：按空白与 shell 分隔符切词，剥掉成对的引号。命令字符串里的
 * 引号 / 转义不追求与 shell 完全一致——这里只是给「程序名 / 明显参数」一个
 * 位置感，任何不确定都由调用方退回「仅这一次」。
 */
function commandTokens(command: string): string[] {
  return command
    .split(/[\s;|&()<>]+/)
    .map((token) => token.replace(/^['"`]+|['"`]+$/g, ''))
    .filter((token) => token.length > 0);
}

function basenameOf(word: string): string {
  const unified = word.replaceAll('\\', '/');
  const base = unified.slice(unified.lastIndexOf('/') + 1);
  return base.replace(/\.exe$/i, '');
}
