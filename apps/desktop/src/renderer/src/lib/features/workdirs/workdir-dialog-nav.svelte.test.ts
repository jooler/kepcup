import { describe, expect, it } from 'vitest';
import { WorkdirDialogNav } from './workdir-dialog-nav.svelte';

/**
 * 工作目录嵌套弹框导航：从管理弹框进入目录设置弹框后，任何关闭路径
 * （取消 / 左上角 `<` / X / Esc / 保存 / 移除）都回到管理弹框；独立入口
 * （深链 / 项目组 / 首次绑定）关闭即结束，且不显示 `<`。
 */
function openFromManager(): WorkdirDialogNav {
  const nav = new WorkdirDialogNav();
  nav.openManager();
  nav.openSettings('manager');
  return nav;
}

describe('WorkdirDialogNav', () => {
  it('opens settings above the manager dialog and exposes the back affordance', () => {
    const nav = openFromManager();
    expect(nav.managerOpen).toBe(false);
    expect(nav.settingsOpen).toBe(true);
    expect(nav.canGoBack).toBe(true);
  });

  it('closing settings from the manager flow returns to the manager dialog', () => {
    // 取消 / `<` / X / Esc / 保存 / 移除六个入口都收敛到同一个 closeSettings。
    const nav = openFromManager();
    nav.closeSettings();
    expect(nav).toMatchObject({
      managerOpen: true,
      settingsOpen: false,
      settingsOrigin: 'standalone',
      canGoBack: false,
    });
  });

  it('is idempotent when close is requested more than once', () => {
    const nav = openFromManager();
    nav.closeSettings();
    nav.closeSettings();
    expect(nav.managerOpen).toBe(true);
    expect(nav.settingsOpen).toBe(false);
    expect(nav.canGoBack).toBe(false);
  });

  it('closes everything for standalone entry points and hides the back button', () => {
    const nav = new WorkdirDialogNav();
    nav.openSettings('standalone');
    expect(nav).toMatchObject({
      managerOpen: false,
      settingsOpen: true,
      settingsOrigin: 'standalone',
      canGoBack: false,
    });
    nav.closeSettings();
    expect(nav).toMatchObject({
      managerOpen: false,
      settingsOpen: false,
      settingsOrigin: 'standalone',
      canGoBack: false,
    });
  });

  it('reopening manager clears any leftover restore target', () => {
    const nav = new WorkdirDialogNav();
    nav.openSettings('manager');
    nav.openManager();
    expect(nav).toMatchObject({
      managerOpen: true,
      settingsOpen: false,
      settingsOrigin: 'standalone',
      canGoBack: false,
    });
    nav.closeSettings();
    expect(nav.managerOpen).toBe(true);
  });

  it('reopening settings standalone over an existing manager drops the return target', () => {
    const nav = new WorkdirDialogNav();
    nav.openManager();
    nav.openSettings('manager');
    nav.openSettings('standalone');
    expect(nav.canGoBack).toBe(false);
    nav.closeSettings();
    expect(nav.managerOpen).toBe(false);
    expect(nav.settingsOpen).toBe(false);
  });

  it('manager dialog can be reopened after returning from settings', () => {
    const nav = openFromManager();
    nav.closeSettings();
    expect(nav.managerOpen).toBe(true);
    nav.openSettings('manager');
    expect(nav.managerOpen).toBe(false);
    expect(nav.settingsOpen).toBe(true);
    expect(nav.canGoBack).toBe(true);
  });
});
