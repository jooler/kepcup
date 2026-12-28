/**
 * 右栏「安全与授权 → 设为分组负责人」行的纯判定（无 Svelte / DOM，便于单测）：
 * 负责人挂在 Bot 与用户单聊所在的左栏命名分组上（`sidebar.botGroup`）。
 * - 「未指定」分组、团队会话、管家、已删除 / 非 active、访谈未完成、分组未加载完
 *   时开关禁用并给出原因；
 * - 可开启时：已是负责人 → onHint；同组已有其他负责人 → 提示将替换它；否则 offHint。
 */
export interface GroupLeaderRowInput {
  /** 当前对话在团队来源上（仅桌面单用户支持设置负责人）。 */
  teamConversation: boolean;
  /** Bot 是管家（不能当负责人）。 */
  isButler: boolean;
  /** Bot 是否为 active。 */
  botActive: boolean;
  /** Bot 是否在初始化访谈中。 */
  interviewing: boolean;
  /** 是否已读到左栏分组归属（读取中不误报「未指定」）。 */
  groupLoaded: boolean;
  /** 读取左栏分组归属失败（开关禁用，提示稍后重试）。 */
  groupFailed?: boolean;
  /** Bot 所在左栏命名分组名；null = 「未指定」/ 无命名分组。 */
  groupName: string | null;
  /** 该 Bot 是否已是所在分组负责人。 */
  groupLeader: boolean;
  /** 同一分组里另一个负责人的名字；null = 无。 */
  otherGroupLeaderName: string | null;
}

export type GroupLeaderHintKey =
  | 'rightPanel.groupLeader.teamDisabled'
  | 'rightPanel.groupLeader.butlerDisabled'
  | 'rightPanel.groupLeader.inactiveDisabled'
  | 'rightPanel.groupLeader.interviewingDisabled'
  | 'rightPanel.groupLeader.loading'
  | 'rightPanel.groupLeader.loadFailed'
  | 'rightPanel.groupLeader.noGroup'
  | 'rightPanel.groupLeader.onHint'
  | 'rightPanel.groupLeader.replaceHint'
  | 'rightPanel.groupLeader.offHint';

export interface GroupLeaderRowState {
  disabled: boolean;
  hintKey: GroupLeaderHintKey;
  hintParams: Record<string, string>;
}

export function groupLeaderRowState(input: GroupLeaderRowInput): GroupLeaderRowState {
  if (input.teamConversation) {
    return { disabled: true, hintKey: 'rightPanel.groupLeader.teamDisabled', hintParams: {} };
  }
  if (input.isButler) {
    return { disabled: true, hintKey: 'rightPanel.groupLeader.butlerDisabled', hintParams: {} };
  }
  if (!input.botActive) {
    return { disabled: true, hintKey: 'rightPanel.groupLeader.inactiveDisabled', hintParams: {} };
  }
  if (input.interviewing) {
    return {
      disabled: true,
      hintKey: 'rightPanel.groupLeader.interviewingDisabled',
      hintParams: {},
    };
  }
  if (!input.groupLoaded) {
    if (input.groupFailed === true) {
      return { disabled: true, hintKey: 'rightPanel.groupLeader.loadFailed', hintParams: {} };
    }
    return { disabled: true, hintKey: 'rightPanel.groupLeader.loading', hintParams: {} };
  }
  if (input.groupName === null) {
    return { disabled: true, hintKey: 'rightPanel.groupLeader.noGroup', hintParams: {} };
  }
  const group = input.groupName;
  if (input.groupLeader) {
    return { disabled: false, hintKey: 'rightPanel.groupLeader.onHint', hintParams: { group } };
  }
  if (input.otherGroupLeaderName !== null && input.otherGroupLeaderName.length > 0) {
    return {
      disabled: false,
      hintKey: 'rightPanel.groupLeader.replaceHint',
      hintParams: { group, name: input.otherGroupLeaderName },
    };
  }
  return { disabled: false, hintKey: 'rightPanel.groupLeader.offHint', hintParams: { group } };
}
