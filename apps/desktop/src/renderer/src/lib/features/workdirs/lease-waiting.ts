import type { MessageKey } from '../../i18n/locales/zh-CN';

/**
 * 写入租约排队文案（docs/design/08-workdir.md「并发：写入租约」）：
 * 持有者正在做的事（任务标题 / 外部智能体说明）由 core 的 `lease.waiting`
 * 事件原样带来，状态行**完整展示**——审查 S3 的口径是「租约 reason 不截断」，
 * 长标题在这里换行（`statusTextClass`）而不是打省略号。
 */
export type LeaseWaitingSource = {
  /** 持有者的显示名（Bot 名；取不到时退回 bot id）。 */
  name: string;
  /** 持有者正在做什么；null / 空串只有基文案。 */
  reason: string | null;
};

/** 状态行文字容器类名：有租约 reason 时换行展示全文，其余状态仍单行省略。 */
export function statusTextClass(wraps: boolean): string {
  return wraps ? 'min-w-0 break-words' : 'min-w-0 truncate';
}

/**
 * 租约排队的显示文案。`translate` 与 i18n 的 `t` 同形（测试注入假实现，
 * 组件传真的 `t`），reason 只去首尾空白、正文一点不剪。
 */
export function leaseWaitingText(
  source: LeaseWaitingSource,
  translate: (key: MessageKey, params?: Record<string, string | number>) => string,
): string {
  const base = translate('workdirs.leaseWaiting', { name: source.name });
  const reason = source.reason?.trim() ?? '';
  return reason.length > 0 ? base + translate('workdirs.leaseWaitingDoing', { reason }) : base;
}
