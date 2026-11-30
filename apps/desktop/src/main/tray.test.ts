import { beforeEach, describe, expect, test, vi } from 'vitest';

/**
 * Store / Flatpak / Snap 版由平台更新：托盘不能出现「检查更新…」（点了只会
 * 得到 idle 下的「已是最新」）。普通安装保持原菜单。Electron 的 Tray 不可在
 * 单测里实例化，这里 mock 掉 Tray/Menu 只断言模板。
 */
const mocks = vi.hoisted(() => ({
  templates: [] as Array<Array<{ label?: string }>>,
}));

vi.mock('electron', () => ({
  Tray: class {
    setToolTip(): void {}
    setContextMenu(template: Array<{ label?: string }>): void {
      mocks.templates.push(template);
    }
    on(): void {}
    destroy(): void {}
  },
  Menu: {
    buildFromTemplate: (template: Array<{ label?: string }>): Array<{ label?: string }> => template,
  },
}));

vi.mock('./app-brand', () => ({
  APP_NAME: 'KepCup',
  loadTrayIcon: () => ({ isEmpty: () => false }),
}));

import { createTray } from './tray';

function create(options: { showCheckUpdates: boolean }): void {
  createTray({
    onOpenWindow: vi.fn(),
    onQuit: vi.fn(),
    onToggleUnattended: vi.fn(),
    showCheckUpdates: options.showCheckUpdates,
    onCheckUpdates: vi.fn(),
    onToggleRemote: vi.fn(),
    onPairPhone: vi.fn(),
    onComputerStop: vi.fn(),
  });
}

function lastLabels(): string[] {
  return (mocks.templates.at(-1) ?? [])
    .map((item) => item.label)
    .filter((label): label is string => label !== undefined);
}

beforeEach(() => {
  mocks.templates.length = 0;
});

describe('tray menu update entry', () => {
  test('normal install keeps the manual check item', () => {
    create({ showCheckUpdates: true });
    expect(lastLabels()).toContain('检查更新…');
  });

  test('Store / Flatpak / Snap builds omit the manual check item', () => {
    create({ showCheckUpdates: false });
    expect(lastLabels()).not.toContain('检查更新…');
    expect(lastLabels()).toContain('打开窗口');
  });
});
