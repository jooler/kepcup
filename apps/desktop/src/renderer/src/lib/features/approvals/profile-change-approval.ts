import { profileChangeApprovalPayloadSchema } from '@kepcup/shared';

/**
 * `profile_change` 审批卡的纯展示视图：
 * - 自己改自己（载荷无 `botId`）：`crossBot = false`；
 * - 分组负责人 / 管家代成员提议（载荷有 `botId`）：`crossBot = true`，目标名优先
 *   `botName`，旧载荷缺省回退 `botId`。
 */
export interface ProfileChangeApprovalView {
  crossBot: boolean;
  targetBotId: string | null;
  targetBotName: string | null;
  changes: Array<{ field: string; value: string }>;
  reason: string;
}

export function profileChangeApprovalView(payload: unknown): ProfileChangeApprovalView | null {
  const parsed = profileChangeApprovalPayloadSchema.safeParse(payload);
  if (!parsed.success) return null;
  const targetBotId = parsed.data.botId ?? null;
  return {
    crossBot: targetBotId !== null,
    targetBotId,
    targetBotName: targetBotId !== null ? (parsed.data.botName ?? targetBotId) : null,
    changes: parsed.data.changes.map((change) => ({ ...change })),
    reason: parsed.data.reason,
  };
}
