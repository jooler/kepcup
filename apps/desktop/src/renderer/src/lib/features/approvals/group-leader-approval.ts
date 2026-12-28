import { groupLeaderActionApprovalPayloadSchema, type GroupLeaderActionKind } from '@kepcup/shared';

/**
 * `group_leader_action` 审批卡的纯展示视图：只取载荷里可直接展示的事实
 * （操作摘要、目标成员、详情行），解析失败返回 null（卡片退回通用渲染）。
 */
export interface GroupLeaderApprovalView {
  action: GroupLeaderActionKind;
  summary: string;
  targetBotName: string;
  targetBotId: string | null;
  details: string[];
}

export function groupLeaderApprovalView(payload: unknown): GroupLeaderApprovalView | null {
  const parsed = groupLeaderActionApprovalPayloadSchema.safeParse(payload);
  if (!parsed.success) return null;
  return {
    action: parsed.data.action,
    summary: parsed.data.summary,
    targetBotName: parsed.data.targetBotName,
    targetBotId: parsed.data.targetBotId ?? null,
    details: [...parsed.data.details],
  };
}
