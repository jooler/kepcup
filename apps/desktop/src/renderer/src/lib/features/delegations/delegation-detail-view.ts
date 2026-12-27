import type { Delegation } from '@kepcup/shared';

/**
 * 委派详情视图的正文状态（D113，docs/design/27-butler-and-delegation.md §3.2）：
 * 纯函数——委派行缺失 / 交换会话丢失 → 不可用文案；正向跨实例委派无本地
 * 交换会话 → 远程详情面板（任务 / 状态 / 结果）；会话还在拉 → 加载占位；
 * 免打扰 parked 的委派尚未投递（0 条消息）→ 空态；其余正常渲染消息列表。
 */
export type DelegationDetailViewState = 'unavailable' | 'loading' | 'empty' | 'messages' | 'remote';

export function detailViewState(input: {
  /** 委派行是否已读到（药丸懒加载可能还没回来）。 */
  hasDelegation: boolean;
  /**
   * 正向跨实例委派（remoteDirection === 'outbound'）：远端侧没有本地交换
   * 会话，详情展示任务文本 / 状态 / 结果摘要，不进配对会话。
   */
  remoteOutbound?: boolean;
  /** 委派行上的交换会话 id（v1 存量行 / 正向远程行没有）。 */
  exchangeConversationId: string | null;
  /** 详情视图对该会话的 open 是否已返回（成功或失败）。 */
  openSettled: boolean;
  /** open 返回 false：会话已不存在（被清理）。 */
  openFailed: boolean;
  /** 会话当前消息数。 */
  messageCount: number;
}): DelegationDetailViewState {
  if (!input.hasDelegation) return 'unavailable';
  if (input.remoteOutbound === true) return 'remote';
  if (input.exchangeConversationId === null || input.openFailed) {
    return 'unavailable';
  }
  if (!input.openSettled) return 'loading';
  return input.messageCount > 0 ? 'messages' : 'empty';
}

export type DelegationStatusMessageKey =
  | 'delegation.status.submitted'
  | 'delegation.status.working'
  | 'delegation.status.awaiting_tasks'
  | 'delegation.status.completed'
  | 'delegation.status.failed'
  | 'delegation.status.cancelled';

/** 委派状态文案的 i18n key（远端详情面板等非头部位置复用）。 */
export function delegationStatusMessageKey(
  status: Delegation['status'],
): DelegationStatusMessageKey {
  switch (status) {
    case 'submitted':
      return 'delegation.status.submitted';
    case 'working':
      return 'delegation.status.working';
    case 'awaiting_tasks':
      return 'delegation.status.awaiting_tasks';
    case 'completed':
      return 'delegation.status.completed';
    case 'failed':
      return 'delegation.status.failed';
    case 'cancelled':
      return 'delegation.status.cancelled';
  }
}
