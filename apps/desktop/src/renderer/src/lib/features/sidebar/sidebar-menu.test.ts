import { describe, expect, it } from 'vitest';
import { hasOpenSidebarMenu, menuFocusTarget } from './sidebar-menu';

describe('左栏右键菜单 Esc 层与键盘导航', () => {
  it('四类菜单任一打开都需要登记 Esc 层（含 Connect / team-server 条目菜单）', () => {
    const closed = {
      contextMenu: false,
      sectionMenu: false,
      connectContextMenu: false,
      teamContextMenu: false,
    };
    expect(hasOpenSidebarMenu(closed)).toBe(false);
    expect(hasOpenSidebarMenu({ ...closed, contextMenu: true })).toBe(true);
    expect(hasOpenSidebarMenu({ ...closed, sectionMenu: true })).toBe(true);
    expect(hasOpenSidebarMenu({ ...closed, connectContextMenu: true })).toBe(true);
    expect(hasOpenSidebarMenu({ ...closed, teamContextMenu: true })).toBe(true);
  });

  it('方向键 / Home / End 的焦点目标下标', () => {
    expect(menuFocusTarget('ArrowDown', 0, 3)).toBe(1);
    expect(menuFocusTarget('ArrowDown', 2, 3)).toBe(0);
    expect(menuFocusTarget('ArrowUp', 0, 3)).toBe(2);
    expect(menuFocusTarget('ArrowUp', 2, 3)).toBe(1);
    expect(menuFocusTarget('Home', 2, 3)).toBe(0);
    expect(menuFocusTarget('End', 0, 3)).toBe(2);
    // 当前没有焦点项时：向下 / Home 到首项，向上 / End 到末项。
    expect(menuFocusTarget('ArrowDown', -1, 3)).toBe(0);
    expect(menuFocusTarget('ArrowUp', -1, 3)).toBe(2);
    // 非导航键与空菜单不消费。
    expect(menuFocusTarget('Enter', 0, 3)).toBeNull();
    expect(menuFocusTarget('ArrowDown', 0, 0)).toBeNull();
  });
});
