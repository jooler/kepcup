import type { Approval } from '@kepcup/shared';

export interface ApprovalSourceNames {
  first: string;
  second: string;
  conversationId: string;
}

/**
 * 审批来源对话（Bot 间配对会话 / 委派交换会话）的两个参与者显示名。
 * 读取投影里已解析的 `name` 优先；缺失时用 `lookup`（联系人 / 团队名册）
 * 回退，再回退到 botId。没有来源信息或参与者不足两人 → null（不渲染标注）。
 */
export function approvalSourceNamesOf(
  approval: Pick<Approval, 'sourceConversation'>,
  lookup?: (botId: string) => string | undefined,
): ApprovalSourceNames | null {
  const source = approval.sourceConversation;
  if (source === undefined || source.participants.length < 2) return null;
  const nameOf = (participant: { botId: string; name?: string }): string => {
    const projected = participant.name?.trim();
    if (projected !== undefined && projected.length > 0) return projected;
    const resolved = lookup?.(participant.botId)?.trim();
    if (resolved !== undefined && resolved.length > 0) return resolved;
    return participant.botId;
  };
  return {
    first: nameOf(source.participants[0]!),
    second: nameOf(source.participants[1]!),
    conversationId: source.conversationId,
  };
}
