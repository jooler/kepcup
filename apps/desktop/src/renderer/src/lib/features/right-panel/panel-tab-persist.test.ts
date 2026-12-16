import { describe, expect, it } from 'vitest';
import {
  defaultPanelTab,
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
  it('pins the tab order with tasks first, configuration last, excludes the removed folder tab, and filters notes outside direct chats', () => {
    expect(PANEL_TAB_ORDER).toEqual(['tasks', 'widgets', 'git', 'notes', 'detail']);
    // Bot 详情的 tab 列表不含「文件夹」tab（已移除，仅保留底层能力）。
    expect(PANEL_TAB_ORDER as readonly string[]).not.toContain('files');
    expect(visiblePanelTabs('direct')).toEqual(['tasks', 'widgets', 'git', 'notes', 'detail']);
    expect(visiblePanelTabs('direct') as string[]).not.toContain('files');
    // 非私聊：便签不显示，Git 由 RightPanel 按仓库可用性动态过滤。
    for (const type of ['project', 'card', 'bot_direct', 'dm', null]) {
      expect(visiblePanelTabs(type)).toEqual(['tasks', 'widgets', 'git', 'detail']);
      expect(panelTabAvailable('notes', type)).toBe(false);
      expect(panelTabAvailable('git', type)).toBe(true);
    }
    expect(panelTabAvailable('notes', 'direct')).toBe(true);
    // 默认落点：第一个可用 tab（「任务」），不再落已移至末位的配置（detail）。
    expect(defaultPanelTab('direct')).toBe('tasks');
    expect(defaultPanelTab('project')).toBe('tasks');
    expect(defaultPanelTab(null)).toBe('tasks');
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

  it('falls back to the first available tab when the remembered tab is no longer valid', () => {
    const storage = fakeStorage();
    // 旧版本记住的「文件夹」tab（files）已移除：读出来是 null，恢复时回退第一个可用 tab。
    storage.setItem(
      PANEL_TAB_STORAGE_KEY,
      JSON.stringify({ legacy: 'files', notes: 'notes', tasks: 'tasks' }),
    );
    expect(loadPanelTab(storage, 'legacy')).toBeNull();
    expect(restorePanelTab(storage, 'legacy', 'direct')).toBe('tasks');
    // 便签在非私聊不适用，也回退第一个可用 tab。
    expect(restorePanelTab(storage, 'notes', 'project')).toBe('tasks');
    expect(restorePanelTab(storage, 'notes', 'direct')).toBe('notes');
    expect(restorePanelTab(storage, 'tasks', 'project')).toBe('tasks');
    // 原来在首位的「详情」tab 改名配置并移到末位：已持久化的旧选择仍正常恢复。
    savePanelTab(storage, 'config', 'detail');
    expect(restorePanelTab(storage, 'config', 'direct')).toBe('detail');
    expect(restorePanelTab(storage, 'config', 'project')).toBe('detail');
    // 没有记录 / 没有对话 / 存储不可用都回退第一个可用 tab。
    expect(restorePanelTab(storage, 'missing', 'direct')).toBe('tasks');
    expect(restorePanelTab(storage, null, 'direct')).toBe('tasks');
    expect(restorePanelTab(null, 'tasks', 'direct')).toBe('tasks');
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
