import type { Bot } from '@kepcup/shared';

/**
 * 左栏「分组负责人」徽标的判定与位置（纯函数，便于单测）。
 *
 * - 只有 active Bot 且 `groupLeader === true` 才显示徽标。
 * - 头像右上角同时可能挂着「待确认权限卡片」：权限卡片优先（更需要用户注意），
 *   负责人徽标让到它左侧（展开态）/ 左侧偏移（图标态），避免两个角标重叠。
 */
export function isGroupLeaderBot(
  bot: Pick<Bot, 'groupLeader' | 'status'> | null | undefined,
): boolean {
  return bot?.status === 'active' && bot?.groupLeader === true;
}

export interface GroupLeaderBadgePlacement {
  visible: boolean;
  /** 绝对定位 class（相对头像容器）。 */
  positionClass: string;
}

export function groupLeaderBadgePlacement(input: {
  /** 展开态（头像在行内）还是图标态（折叠侧栏的 52px 按钮）。 */
  expanded: boolean;
  /** 同一头像上是否有待确认权限卡片。 */
  hasPendingCard: boolean;
  /** 该行的 Bot 是否为分组负责人。 */
  groupLeader: boolean;
}): GroupLeaderBadgePlacement {
  if (!input.groupLeader) return { visible: false, positionClass: '' };
  if (input.expanded) {
    return {
      visible: true,
      positionClass: input.hasPendingCard ? '-top-1 right-6' : '-top-1 -right-1',
    };
  }
  return {
    visible: true,
    positionClass: input.hasPendingCard ? '-top-0.5 right-4' : '-top-0.5 -right-0.5',
  };
}
