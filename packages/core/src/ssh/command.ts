import { AppError } from '@kepcup/shared';

/**
 * 远程命令构造（D152，docs/design/65-ssh-ops.md §7.1 / §7.2）。
 *
 * exec channel 没有 PTY：每条命令是独立的非交互 `sh -c`，不保留 `cd` / 环境变量 /
 * shell 历史。`cwd` 用单引号转义后前缀 `cd … &&`；`default_shell` 非空时包成
 * `<shell> -lc <quoted command>`，否则交给 sshd 用用户默认 shell 执行原始命令串。
 */

/** `cwd` 接受绝对 POSIX 路径，≤1024 字符（设计 §7.2）。 */
export const SSH_CWD_MAX_CHARS = 1024;

/**
 * POSIX 单引号转义：把 `'` 变成 `'\''`。命令 / cwd / shell 路径都只在远端 shell
 * 里作为数据出现，不做任何变量展开或命令替换。
 */
export function shQuote(value: string): string {
  return `'${value.split("'").join("'\\''")}'`;
}

/** 校验 `cwd` 形状（绝对 POSIX 路径、有界长度、无 NUL）；不做文件系统访问。 */
export function assertSshExecCwd(cwd: string): void {
  if (cwd.length === 0 || cwd.length > SSH_CWD_MAX_CHARS) {
    throw new AppError('INVALID_INPUT', `cwd 必须是 1–${SSH_CWD_MAX_CHARS} 个字符的绝对路径`);
  }
  if (!cwd.startsWith('/')) {
    throw new AppError('INVALID_INPUT', 'cwd 必须是绝对 POSIX 路径（以 / 开头）');
  }
  if (cwd.includes('\0')) {
    throw new AppError('INVALID_INPUT', 'cwd 不能包含 NUL');
  }
}

/**
 * 最终交给 exec channel 的命令串。
 *
 * - `cwd` 非空：`cd '<cwd>' && <command>`；
 * - `defaultShell` 非空：`'<shell>' -lc '<inner>'`（登录 shell，用户显式指定时）；
 * - 否则：`inner` 原样交给 sshd（sshd 用远程用户的默认 shell `-c` 执行）。
 */
export function buildRemoteCommand(
  host: { defaultShell: string | null },
  command: string,
  cwd?: string,
): string {
  const inner = cwd === undefined ? command : `cd ${shQuote(cwd)} && ${command}`;
  if (host.defaultShell === null || host.defaultShell === '') return inner;
  return `${shQuote(host.defaultShell)} -lc ${shQuote(inner)}`;
}
