/**
 * 左栏右键菜单（本地会话 / Connect 会话 / team-server 条目 / 分组菜单）共用的纯逻辑：
 * - Esc 层是否需要登记（四类菜单任一打开都要响应 Esc 关闭）；
 * - 菜单内方向键 / Home / End 的焦点移动目标。
 */

export interface SidebarMenuOpenState {
  contextMenu: boolean;
  sectionMenu: boolean;
  connectContextMenu: boolean;
  teamContextMenu: boolean;
}

export function hasOpenSidebarMenu(state: SidebarMenuOpenState): boolean {
  return (
    state.contextMenu || state.sectionMenu || state.connectContextMenu || state.teamContextMenu
  );
}

/**
 * 计算菜单键盘焦点目标下标；非导航键或空菜单返回 null。
 * 当前无焦点项（index < 0）时：ArrowDown / Home → 首项，ArrowUp / End → 末项。
 */
export function menuFocusTarget(key: string, currentIndex: number, count: number): number | null {
  if (count <= 0) return null;
  if (key === 'Home') return 0;
  if (key === 'End') return count - 1;
  if (key === 'ArrowDown') return currentIndex < 0 ? 0 : (currentIndex + 1) % count;
  if (key === 'ArrowUp') return currentIndex < 0 ? count - 1 : (currentIndex - 1 + count) % count;
  return null;
}
