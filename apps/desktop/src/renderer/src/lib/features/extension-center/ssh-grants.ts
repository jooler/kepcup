import type { SshGrantSummary } from '@kepcup/shared';
import type { MessageKey } from '$lib/i18n';

/**
 * 扩展中心「持续授权」列表的纯展示逻辑（D152 Phase 3C，65 号文档 §9.2）。
 *
 * 只处理 `SshGrantSummary` 里的事实：verb、作用域（对话 / 该 Bot）、创建 / 到期 /
 * 最近使用时间。**没有** action hash / 命令原文的入口——`actionPreview` 已经是
 * 脱敏 + 截断后的展示串，组件原样渲染即可。
 */

/** 授权动作类别的文案 key（P0 只产生 exec；SFTP 两档为 P1 预留）。 */
export const SSH_GRANT_VERB_LABEL_KEYS: Record<SshGrantSummary['verb'], MessageKey> = {
  exec: 'ssh.grants.verb.exec',
  sftp_read: 'ssh.grants.verb.sftpRead',
  sftp_write: 'ssh.grants.verb.sftpWrite',
};

/** verb 文案 key；未知值按 `exec` 兜底（不与 core 的动作语义分叉）。 */
export function sshGrantVerbLabelKey(verb: string): MessageKey {
  if (verb === 'sftp_read') return SSH_GRANT_VERB_LABEL_KEYS.sftp_read;
  if (verb === 'sftp_write') return SSH_GRANT_VERB_LABEL_KEYS.sftp_write;
  return SSH_GRANT_VERB_LABEL_KEYS.exec;
}

/** 作用域文案：有 `conversationId` = 只在该对话内；null = 对该 Bot 总是允许。 */
export function sshGrantScopeLabelKey(grant: Pick<SshGrantSummary, 'conversationId'>): MessageKey {
  return grant.conversationId === null
    ? 'ssh.approval.durations.bot'
    : 'ssh.approval.durations.conversation';
}

export interface SshGrantTimeTexts {
  createdAt: string;
  expiresAt: string;
  lastUsedAt: string;
}

/** 未记录的时间统一显示 `—`（不把 `Invalid Date` / 0 当成 1970 年）。 */
export const SSH_GRANT_EMPTY_TIME = '—';

/**
 * 行的三个时间文案。`format` 由调用方注入（`new Date(at).toLocaleString()`），
 * 让本模块保持纯函数、可单测。
 */
export function sshGrantTimeTexts(
  grant: Pick<SshGrantSummary, 'createdAt' | 'expiresAt' | 'lastUsedAt'>,
  format: (at: number) => string,
): SshGrantTimeTexts {
  return {
    createdAt: format(grant.createdAt),
    expiresAt: format(grant.expiresAt),
    lastUsedAt: grant.lastUsedAt === null ? SSH_GRANT_EMPTY_TIME : format(grant.lastUsedAt),
  };
}

/**
 * 撤销完成后是否刷新当前页面：只有页面仍停在**被撤销授权的那台主机**时才重拉。
 * revoke 是异步的，用户可能已经切到别的主机（甚至退出编辑页）；此时用
 * `grant.hostId` 去刷新会覆盖当前主机的列表（或把已离开的页面写活）。
 */
export function shouldRefreshGrantsAfterRevoke(
  currentHostId: string | null | undefined,
  grantHostId: string,
): boolean {
  return currentHostId !== null && currentHostId !== undefined && currentHostId === grantHostId;
}
