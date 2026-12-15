import { describe, expect, it } from 'vitest';
import {
  loadPanelTab,
  PANEL_TAB_MAX_CONVERSATIONS,
  PANEL_TAB_ORDER,
  PANEL_TAB_STORAGE_KEY,
  panelTabAvailable,
  restorePanelTab,
  savePanelTab,
  visiblePanelTabs,
  type PanelTabStorage,
} from './panel-tab-persist';

/** 极简 localStorage 替身（node 环境无 DOM）。 */
function fakeStorage(initial: Record<string, string> = {}): PanelTabStorage & {
  store: Map<string, string>;
} {
  const store = new Map(Object.entries(initial));
  return {
    store,
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => void store.set(key, value),
  };
}

describe('right panel tab persistence', () => {
  it('pins the tab order, excludes the removed folder tab, and filters notes outside direct chats', () => {
    expect(PANEL_TAB_ORDER).toEqual(['detail', 'widgets', 'tasks', 'git', 'notes']);
    // Bot 详情的 tab 列表不含「文件夹」tab（已移除，仅保留底层能力）。
    expect(PANEL_TAB_ORDER as readonly string[]).not.toContain('files');
    expect(visiblePanelTabs('direct')).toEqual(['detail', 'widgets', 'tasks', 'git', 'notes']);
    expect(visiblePanelTabs('direct') as string[]).not.toContain('files');
    // 非私聊：便签不显示，Git 由 RightPanel 按仓库可用性动态过滤。
    for (const type of ['project', 'card', 'bot_direct', 'dm', null]) {
      expect(visiblePanelTabs(type)).toEqual(['detail', 'widgets', 'tasks', 'git']);
      expect(panelTabAvailable('notes', type)).toBe(false);
      expect(panelTabAvailable('git', type)).toBe(true);
    }
    expect(panelTabAvailable('notes', 'direct')).toBe(true);
  });

  it('records one tab per conversation', () => {
    const storage = fakeStorage();
    savePanelTab(storage, 'c1', 'tasks');
    savePanelTab(storage, 'c2', 'widgets');
    expect(loadPanelTab(storage, 'c1')).toBe('tasks');
    expect(loadPanelTab(storage, 'c2')).toBe('widgets');
    expect(loadPanelTab(storage, 'missing')).toBeNull();
  });

  it('supports the git tab and drops unknown tab ids', () => {
    const storage = fakeStorage();
    savePanelTab(storage, 'c1', 'git');
    expect(loadPanelTab(storage, 'c1')).toBe('git');
    storage.setItem(
      PANEL_TAB_STORAGE_KEY,
      JSON.stringify({ c1: 'git', c2: 'folders', c3: 'notes' }),
    );
    expect(loadPanelTab(storage, 'c1')).toBe('git');
    expect(loadPanelTab(storage, 'c2')).toBeNull();
    expect(loadPanelTab(storage, 'c3')).toBe('notes');
  });

  it('falls back to detail when the remembered tab is no longer valid', () => {
    const storage = fakeStorage();
    // 旧版本记住的「文件夹」tab（files）已移除：读出来是 null，恢复时回退详情。
    storage.setItem(
      PANEL_TAB_STORAGE_KEY,
      JSON.stringify({ legacy: 'files', notes: 'notes', tasks: 'tasks' }),
    );
    expect(loadPanelTab(storage, 'legacy')).toBeNull();
    expect(restorePanelTab(storage, 'legacy', 'direct')).toBe('detail');
    // 便签在非私聊不适用，也回退详情。
    expect(restorePanelTab(storage, 'notes', 'project')).toBe('detail');
    expect(restorePanelTab(storage, 'notes', 'direct')).toBe('notes');
    expect(restorePanelTab(storage, 'tasks', 'project')).toBe('tasks');
    // 没有记录 / 没有对话 / 存储不可用都回退详情。
    expect(restorePanelTab(storage, 'missing', 'direct')).toBe('detail');
    expect(restorePanelTab(storage, null, 'direct')).toBe('detail');
    expect(restorePanelTab(null, 'tasks', 'direct')).toBe('detail');
  });

  it('overwrites the same conversation without touching the others', () => {
    const storage = fakeStorage();
    savePanelTab(storage, 'c1', 'tasks');
    savePanelTab(storage, 'c2', 'notes');
    savePanelTab(storage, 'c1', 'detail');
    expect(loadPanelTab(storage, 'c1')).toBe('detail');
    expect(loadPanelTab(storage, 'c2')).toBe('notes');
  });

  it('treats corrupted or unknown data as empty', () => {
    const storage = fakeStorage({ [PANEL_TAB_STORAGE_KEY]: '{not json' });
    expect(loadPanelTab(storage, 'c1')).toBeNull();
    storage.setItem(PANEL_TAB_STORAGE_KEY, JSON.stringify(['detail']));
    expect(loadPanelTab(storage, 'c1')).toBeNull();
    storage.setItem(PANEL_TAB_STORAGE_KEY, JSON.stringify({ c1: 'bogus', c2: 'tasks' }));
    expect(loadPanelTab(storage, 'c1')).toBeNull();
    expect(loadPanelTab(storage, 'c2')).toBe('tasks');
  });

  it('returns null when storage is unavailable', () => {
    expect(loadPanelTab(null, 'c1')).toBeNull();
    expect(() => savePanelTab(null, 'c1', 'tasks')).not.toThrow();
  });

  it('evicts the least recently used conversation beyond the cap', () => {
    const storage = fakeStorage();
    for (let index = 0; index < PANEL_TAB_MAX_CONVERSATIONS; index += 1) {
      savePanelTab(storage, `c${index}`, 'tasks');
    }
    // 重新访问 c0：刷新顺序，最久未访问变成 c1。
    savePanelTab(storage, 'c0', 'widgets');
    savePanelTab(storage, 'overflow', 'notes');
    expect(loadPanelTab(storage, 'c0')).toBe('widgets');
    expect(loadPanelTab(storage, 'c1')).toBeNull();
    expect(loadPanelTab(storage, 'overflow')).toBe('notes');
  });
});
