import type { SidebarLayout } from '@kepcup/shared';
import { sectionIdOf, UNASSIGNED_SECTION_ID } from './sidebar-sections';

/**
 * 左栏「分组负责人」徽标的判定与位置（纯函数，便于单测）。
 *
 * - 负责人挂在左栏命名分组上（`sidebar_layout.leaders[sectionId]`）。只有该 Bot 与
 *   用户的单聊（`type === 'direct'`、非只读）在某个命名分组里、且该分组负责人就是
 *   这个 Bot（`leaders[sectionId] === bot.id`）、Bot 处于 active 时才显示徽标。
 * - 「未指定」分组不显示负责人；项目组 / Bot 间对话等非单聊行不显示。
 * - 展开态：徽标放在名字文字左侧、与名字同一行（inline 形态），只显示证件卡 icon（IdCard，无底色/圆形背景/阴影），
 *   尺寸与颜色跟随名字文字（text-sm），不再叠在头像角上。
 * - 图标态（折叠侧栏没有名字文字）：保持头像右上角的 icon 角标；同时可能挂着「待确认权限卡片」时
 *   权限卡片优先，负责人徽标让到它左侧，避免两个角标重叠。
 */
export interface GroupLeaderConversation {
  id: string;
  type: string;
  readOnly?: boolean;
  directBotId?: string | null;
  bot?: { id: string; status: string } | null;
}

export function isConversationGroupLeader(
  layout: Pick<SidebarLayout, 'sections' | 'assignments' | 'leaders'> | null | undefined,
  conversation: GroupLeaderConversation | null | undefined,
): boolean {
  if (layout === null || layout === undefined) return false;
  if (conversation === null || conversation === undefined) return false;
  if (conversation.type !== 'direct' || conversation.readOnly === true) return false;
  const bot = conversation.bot;
  if (bot === null || bot === undefined || bot.status !== 'active') return false;
  // 该行必须确实是这个 Bot 的单聊，避免附带的 Bot 与对话不匹配时报出错误徽标。
  if (conversation.directBotId !== undefined && conversation.directBotId !== bot.id) return false;
  // 旧 core / 旧载荷可能缺新字段（leaders 等）：按「无负责人 / 无归属」容错，不能抛错崩掉侧栏。
  const sections = Array.isArray(layout.sections) ? layout.sections : [];
  const assignments =
    layout.assignments !== null && typeof layout.assignments === 'object' ? layout.assignments : {};
  const leaders =
    layout.leaders !== null && typeof layout.leaders === 'object' ? layout.leaders : {};
  const sectionId = sectionIdOf({ sections, assignments }, conversation.id);
  if (sectionId === UNASSIGNED_SECTION_ID) return false;
  return leaders[sectionId] === bot.id;
}

export type GroupLeaderBadgeVariant = 'inline' | 'corner';

export interface GroupLeaderBadgePlacement {
  visible: boolean;
  /** inline = 名字文字左侧同行（展开态）；corner = 头像右上角角标（图标态）。 */
  variant: GroupLeaderBadgeVariant;
  /** 仅 corner 形态使用的绝对定位 class（相对头像容器）。 */
  positionClass: string;
}

export function groupLeaderBadgePlacement(input: {
  /** 展开态（头像在行内）还是图标态（折叠侧栏的 52px 按钮）。 */
  expanded: boolean;
  /** 同一头像上是否有待确认权限卡片（仅图标态角标需要避让）。 */
  hasPendingCard: boolean;
  /** 该行的 Bot 是否为分组负责人。 */
  groupLeader: boolean;
}): GroupLeaderBadgePlacement {
  if (!input.groupLeader) return { visible: false, variant: 'inline', positionClass: '' };
  if (input.expanded) {
    return { visible: true, variant: 'inline', positionClass: '' };
  }
  return {
    visible: true,
    variant: 'corner',
    positionClass: input.hasPendingCard ? '-top-0.5 right-4' : '-top-0.5 -right-0.5',
  };
}
