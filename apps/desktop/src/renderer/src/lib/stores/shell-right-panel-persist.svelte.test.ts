import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RIGHT_PANEL_COLLAPSED_STORAGE_KEY } from '$lib/features/right-panel/panel-collapsed-persist';
import { restorePanelTab, savePanelTab } from '$lib/features/right-panel/panel-tab-persist';

/**
 * 右栏（Bot 详情）开合状态持久化：前端 reload / 应用重启后从 localStorage
 * 还原上次展开 / 收起状态，而不是被内存初始值一律重置为收起；存储缺失 / 损坏 /
 * 抛出异常时安全回退到默认收起。
 */

class MemoryStorage {
  readonly #values = new Map<string, string>();
  get length(): number {
    return this.#values.size;
  }
  clear(): void {
    this.#values.clear();
  }
  getItem(key: string): string | null {
    return this.#values.get(key) ?? null;
  }
  key(index: number): string | null {
    return [...this.#values.keys()][index] ?? null;
  }
  removeItem(key: string): void {
    this.#values.delete(key);
  }
  setItem(key: string, value: string): void {
    this.#values.set(key, value);
  }
}

let storage: MemoryStorage;

/** 模拟前端 reload：清空模块实例，用当前 localStorage 重新加载 shell store。 */
async function reloadShell() {
  vi.resetModules();
  const mod = await import('./shell.svelte');
  return mod.shell;
}

beforeEach(() => {
  storage = new MemoryStorage();
  vi.stubGlobal('localStorage', storage);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe('右栏开合状态 reload 后还原', () => {
  it('上次展开：reload 后仍是展开（不再一律被关闭）', async () => {
    storage.setItem(RIGHT_PANEL_COLLAPSED_STORAGE_KEY, 'expanded');
    const shell = await reloadShell();
    expect(shell.rightPanelCollapsed).toBe(false);
  });

  it('上次收起：reload 后仍是收起', async () => {
    storage.setItem(RIGHT_PANEL_COLLAPSED_STORAGE_KEY, 'collapsed');
    const shell = await reloadShell();
    expect(shell.rightPanelCollapsed).toBe(true);
  });

  it('无记录 / 无法识别 / 存储异常 → 默认收起，不报错', async () => {
    expect((await reloadShell()).rightPanelCollapsed).toBe(true);

    storage.setItem(RIGHT_PANEL_COLLAPSED_STORAGE_KEY, 'bogus');
    expect((await reloadShell()).rightPanelCollapsed).toBe(true);

    vi.stubGlobal('localStorage', {
      getItem: () => {
        throw new Error('unavailable');
      },
      setItem: () => {
        throw new Error('unavailable');
      },
    });
    const shell = await reloadShell();
    expect(shell.rightPanelCollapsed).toBe(true);
    expect(() => shell.toggleRightPanel()).not.toThrow();
    expect(shell.rightPanelCollapsed).toBe(false);
  });

  it('交互变化写入 localStorage（toggle / 直接赋值 / 深链展开）', async () => {
    const shell = await reloadShell();
    expect(shell.rightPanelCollapsed).toBe(true);

    shell.toggleRightPanel();
    expect(shell.rightPanelCollapsed).toBe(false);
    expect(storage.getItem(RIGHT_PANEL_COLLAPSED_STORAGE_KEY)).toBe('expanded');

    shell.rightPanelCollapsed = true;
    expect(storage.getItem(RIGHT_PANEL_COLLAPSED_STORAGE_KEY)).toBe('collapsed');

    shell.openBotPanel('artifacts');
    expect(shell.rightPanelCollapsed).toBe(false);
    expect(storage.getItem(RIGHT_PANEL_COLLAPSED_STORAGE_KEY)).toBe('expanded');
  });

  it('reload 后同时还原右栏展开与该对话上次停留的 tab', async () => {
    storage.setItem(RIGHT_PANEL_COLLAPSED_STORAGE_KEY, 'expanded');
    savePanelTab(storage, 'conv-a', 'artifacts');
    savePanelTab(storage, 'conv-b', 'detail');

    const shell = await reloadShell();
    expect(shell.rightPanelCollapsed).toBe(false);
    expect(restorePanelTab(storage, 'conv-a', 'direct')).toBe('artifacts');
    expect(restorePanelTab(storage, 'conv-b', 'direct')).toBe('detail');
  });

  it('记下的 tab 失效 / 对话不存在时安全回退到默认 tab', async () => {
    storage.setItem(RIGHT_PANEL_COLLAPSED_STORAGE_KEY, 'expanded');
    storage.setItem(
      'kepcup.rightPanel.tabByConversation.v1',
      JSON.stringify({ 'conv-removed': 'widgets', 'conv-legacy': 'files', 'conv-notes': 'notes' }),
    );

    const shell = await reloadShell();
    expect(shell.rightPanelCollapsed).toBe(false);
    // D74：旧值 widgets 归一为 artifacts（原「组件」tab 改名「产物」）。
    expect(restorePanelTab(storage, 'conv-removed', 'direct')).toBe('artifacts');
    expect(restorePanelTab(storage, 'conv-legacy', 'direct')).toBe('tasks');
    expect(restorePanelTab(storage, 'conv-notes', 'direct')).toBe('tasks');
    expect(restorePanelTab(storage, 'missing', 'direct')).toBe('tasks');
  });
});
