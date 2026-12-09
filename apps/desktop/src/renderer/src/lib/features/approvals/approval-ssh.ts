import type { ApprovalDuration } from '@kepcup/shared';
import type { MessageKey } from '$lib/i18n';

/**
 * `ssh_exec` / `ssh_sftp` 审批卡的纯展示逻辑（D152 Phase 3C，65 号文档 §9.1）。
 *
 * 卡片只展示 payload 里的事实：主机 label、`user@host:port`、跳板链、完整命令、
 * reason、污点标记与可选时长。**没有**密钥 / 指纹 / `hostUpdatedAt` 的展示入口——
 * `hostUpdatedAt` 只用于 core 决策后复检，出现在卡上只会误导用户。
 *
 * 命令按纯文本渲染（不解析 Markdown、不做终端转义执行）；超长命令截断并在卡片上
 * 明确标注「已截断 / 完整长度」，绝不静默少显示。
 */

/** 卡片上命令的最大展示字符数（core 允许 16 KiB；卡面留可滚动的 4k）。 */
export const SSH_APPROVAL_COMMAND_MAX_CHARS = 4_000;

/** ssh 审批卡允许的时长档（与 payload schema 的枚举一致）。 */
const SSH_APPROVAL_DURATIONS = ['once', 'conversation', 'bot'] as const;

/** 三档时长的文案 key（「仅这一次 / 本对话内 / 对该 Bot 总是允许（只这条命令）」）。 */
export const SSH_APPROVAL_DURATION_LABEL_KEYS: Record<
  (typeof SSH_APPROVAL_DURATIONS)[number],
  MessageKey
> = {
  once: 'ssh.approval.durations.once',
  conversation: 'ssh.approval.durations.conversation',
  bot: 'ssh.approval.durations.bot',
};

/** `ssh_exec` / `ssh_sftp` 卡标题。 */
export const SSH_EXEC_APPROVAL_TITLE_KEY: MessageKey = 'ssh.approval.title';
export const SSH_SFTP_APPROVAL_TITLE_KEY: MessageKey = 'ssh.approval.sftpTitle';

export function sshApprovalTitleKey(kind: 'ssh_exec' | 'ssh_sftp'): MessageKey {
  return kind === 'ssh_sftp' ? SSH_SFTP_APPROVAL_TITLE_KEY : SSH_EXEC_APPROVAL_TITLE_KEY;
}

/** SFTP 操作方向（卡片行 / summary 用）：下载 = 主机 → 工作区；上传 = 工作区 → 主机。 */
export type SshSftpOperation = 'read' | 'write';

const SSH_SFTP_OPERATION_LABEL_KEYS: Record<SshSftpOperation, MessageKey> = {
  read: 'ssh.approval.operation.read',
  write: 'ssh.approval.operation.write',
};

const SSH_SFTP_OPERATION_SHORT_KEYS: Record<SshSftpOperation, MessageKey> = {
  read: 'ssh.approval.operationShort.read',
  write: 'ssh.approval.operationShort.write',
};

export function sshSftpOperationLabelKey(operation: SshSftpOperation): MessageKey {
  return SSH_SFTP_OPERATION_LABEL_KEYS[operation];
}

export function sshSftpOperationShortKey(operation: SshSftpOperation): MessageKey {
  return SSH_SFTP_OPERATION_SHORT_KEYS[operation];
}

/** 上传覆盖策略（写入卡必须让用户看见：覆盖与新建是不同授权）。 */
export function sshSftpOverwriteLabelKey(overwrite: boolean): MessageKey {
  return overwrite ? 'ssh.approval.overwrite.replace' : 'ssh.approval.overwrite.create';
}

/**
 * 文件大小展示（B / KB / MB，1024 进制）。负数 / 非有限值返回空串（调用方不渲染该行），
 * 与文件面板的 `formatFileSize` 同一口径。
 */
export function formatSshFileSize(bytes: number | undefined): string {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${Math.round((bytes / (1024 * 1024)) * 10) / 10} MB`;
}

/**
 * 卡片可选的时长：只认 once / conversation / bot（未知值被丢弃，绝不渲染成别的
 * 档位）；`once` 恒可选且排第一，其余保持 payload 顺序。未过例行门 / 污点期时
 * core 只传 `['once']`，卡片自然不出时长选择。
 */
export function sshApprovalDurations(
  durations: readonly ApprovalDuration[] | undefined,
): ApprovalDuration[] {
  const seen = new Set<ApprovalDuration>();
  const options: ApprovalDuration[] = [];
  for (const duration of durations ?? []) {
    if (!SSH_APPROVAL_DURATIONS.includes(duration as (typeof SSH_APPROVAL_DURATIONS)[number])) {
      continue;
    }
    if (seen.has(duration)) continue;
    seen.add(duration);
    options.push(duration);
  }
  return ['once', ...options.filter((duration) => duration !== 'once')];
}

/** 是否显示时长选择（只有一个选项时不显示，批准即「仅这一次」）。 */
export function sshApprovalChoosesDuration(
  durations: readonly ApprovalDuration[] | undefined,
): boolean {
  return sshApprovalDurations(durations).length > 1;
}

/** 时长按钮文案 key（未知档位按「仅这一次」兜底，不与 core 的档位语义分叉）。 */
export function sshApprovalDurationLabelKey(duration: ApprovalDuration): MessageKey {
  if (duration === 'conversation' || duration === 'bot') {
    return SSH_APPROVAL_DURATION_LABEL_KEYS[duration];
  }
  return SSH_APPROVAL_DURATION_LABEL_KEYS.once;
}

export interface SshApprovalCommandView {
  /** 实际渲染的纯文本（已截断时只是前缀，绝不改写内容）。 */
  text: string;
  truncated: boolean;
  shownChars: number;
  totalChars: number;
}

/** 命令展示视图：超长只截前缀并给出「已截断」标记所需的计数。 */
export function sshApprovalCommandView(
  command: string,
  maxChars: number = SSH_APPROVAL_COMMAND_MAX_CHARS,
): SshApprovalCommandView {
  const limit = Math.max(1, Math.trunc(maxChars));
  if (command.length <= limit) {
    return {
      text: command,
      truncated: false,
      shownChars: command.length,
      totalChars: command.length,
    };
  }
  return {
    text: command.slice(0, limit),
    truncated: true,
    shownChars: limit,
    totalChars: command.length,
  };
}

/**
 * `user@[v6]:port`：主机字段存 IPv6 时不带方括号，展示必须补上（`::1` 与端口拼在
 * 一起有歧义）；已经带成对方括号的（防御性输入）不重复加。
 */
export function sshApprovalAddress(host: { username: string; host: string; port: number }): string {
  const value = host.host;
  const bracketed =
    value.startsWith('[') && value.endsWith(']')
      ? value
      : value.includes(':')
        ? `[${value}]`
        : value;
  return `${host.username}@${bracketed}:${host.port}`;
}
