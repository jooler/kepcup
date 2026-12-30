import type { Delegation } from '@kepcup/shared';

/**
 * B 侧接收药丸（`delegation_received`）标题的 i18n key（docs/design/27-butler-and-delegation.md §3.2）：
 * 委托还在进行（submitted / working / awaiting_tasks）显示「已开始处理 {name} 的委托」；
 * 已结算的终态改为对应语义（completed「已完成」、failed「未能完成」、cancelled「已取消」），
 * 不再对已处理完毕的委托继续显示「已开始处理」。模板统一保留 `{name}` 槽位。
 */
export type DelegationReceivedTitleKey =
  | 'delegation.receivedTitle'
  | 'delegation.receivedTitleCompleted'
  | 'delegation.receivedTitleFailed'
  | 'delegation.receivedTitleCancelled';

export function delegationReceivedTitleKey(
  status: Delegation['status'] | null,
): DelegationReceivedTitleKey {
  switch (status) {
    case 'completed':
      return 'delegation.receivedTitleCompleted';
    case 'failed':
      return 'delegation.receivedTitleFailed';
    case 'cancelled':
      return 'delegation.receivedTitleCancelled';
    default:
      return 'delegation.receivedTitle';
  }
}
