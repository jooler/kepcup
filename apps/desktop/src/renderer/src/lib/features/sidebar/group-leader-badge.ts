import type { SidebarLayout } from '@kepcup/shared';
import { sectionIdOf, UNASSIGNED_SECTION_ID } from './sidebar-sections';

/**
 * 左栏「分组负责人」徽标的判定与位置（纯函数，便于单测）。
 *
 * - 负责人挂在左栏命名分组上（`sidebar_layout.leaders[sectionId]`）。只有该 Bot 与
 *   用户的单聊（`type === 'direct'`、非只读）在某个命名分组里、且该分组负责人就是
 *   这个 Bot（`leaders[sectionId] === bot.id`）、Bot 处于 active 时才显示徽标。
 * - 「未指定」分组不显示负责人；项目组 / Bot 间对话等非单聊行不显示。
 * - 展开态：徽标放在名字文字左侧、与名字同一行，只显示证件卡 icon（IdCard，无底色/圆形背景/阴影），
 *   尺寸与颜色跟随名字文字（text-sm），不再叠在头像角上。
 * - 图标态（折叠侧栏只显示头像，没有名字文字）：不显示负责人徽标（头像右上角只留给待确认权限卡片 /
 *   未读 / 任务数等角标簇，不再叠加负责人角标）。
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

export interface GroupLeaderBadgePlacement {
  visible: boolean;
}

export function groupLeaderBadgePlacement(input: {
  /** 展开态（头像在行内、有名字文字）还是图标态（折叠侧栏的 52px 头像按钮）。 */
  expanded: boolean;
  /** 该行的 Bot 是否为分组负责人。 */
  groupLeader: boolean;
}): GroupLeaderBadgePlacement {
  // 徽标只挂在展开态的名字文字左侧（inline）；图标态只显示头像，不再显示负责人徽标。
  return { visible: input.expanded && input.groupLeader };
}
