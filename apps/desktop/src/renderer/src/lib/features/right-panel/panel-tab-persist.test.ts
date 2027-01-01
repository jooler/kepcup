import { describe, expect, it } from 'vitest';
import {
  defaultPanelTab,
  loadPanelTab,
  normalizePanelTab,
  PANEL_TAB_MAX_CONVERSATIONS,
  PANEL_TAB_ORDER,
  PANEL_TAB_STORAGE_KEY,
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
  it('pins the tab order with tasks first, configuration last, and excludes removed tabs', () => {
    expect(PANEL_TAB_ORDER).toEqual(['tasks', 'artifacts', 'git', 'detail']);
    // Bot 详情的 tab 列表不含已移除的「文件夹」与「便签」tab，且「组件」已改名「产物」（D74）。
    expect(PANEL_TAB_ORDER as readonly string[]).not.toContain('files');
    expect(PANEL_TAB_ORDER as readonly string[]).not.toContain('notes');
    expect(PANEL_TAB_ORDER as readonly string[]).not.toContain('widgets');
    expect(visiblePanelTabs('direct')).toEqual(['tasks', 'artifacts', 'git', 'detail']);
    // Git 由 RightPanel 按仓库可用性动态过滤，所有对话类型顺序一致。
    for (const type of ['direct', 'project', 'card', 'bot_direct', 'dm', null]) {
      expect(visiblePanelTabs(type)).toEqual(['tasks', 'artifacts', 'git', 'detail']);
    }
    // 默认落点：第一个可用 tab（「任务」），不再落已移至末位的配置（detail）。
    expect(defaultPanelTab('direct')).toBe('tasks');
    expect(defaultPanelTab('project')).toBe('tasks');
    expect(defaultPanelTab(null)).toBe('tasks');
  });

  it('records one tab per conversation', () => {
    const storage = fakeStorage();
    savePanelTab(storage, 'c1', 'tasks');
    savePanelTab(storage, 'c2', 'artifacts');
    expect(loadPanelTab(storage, 'c1')).toBe('tasks');
    expect(loadPanelTab(storage, 'c2')).toBe('artifacts');
    expect(loadPanelTab(storage, 'missing')).toBeNull();
  });

  it('normalizes the legacy widgets tab id to artifacts (D74 rename)', () => {
    expect(normalizePanelTab('widgets')).toBe('artifacts');
    expect(normalizePanelTab('artifacts')).toBe('artifacts');
    expect(normalizePanelTab('tasks')).toBe('tasks');
    expect(normalizePanelTab('bogus')).toBeNull();
    expect(normalizePanelTab(123)).toBeNull();
    const storage = fakeStorage({
      [PANEL_TAB_STORAGE_KEY]: JSON.stringify({ legacy: 'widgets', fresh: 'artifacts' }),
    });
    expect(loadPanelTab(storage, 'legacy')).toBe('artifacts');
    expect(loadPanelTab(storage, 'fresh')).toBe('artifacts');
    expect(restorePanelTab(storage, 'legacy', 'direct')).toBe('artifacts');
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
    expect(loadPanelTab(storage, 'c3')).toBeNull();
  });

  it('falls back to the first available tab when the remembered tab is no longer valid', () => {
    const storage = fakeStorage();
    // 旧版本记住的「文件夹」tab（files）与「便签」tab（notes）已移除：读出来是 null，
    // 恢复时回退第一个可用 tab。
    storage.setItem(
      PANEL_TAB_STORAGE_KEY,
      JSON.stringify({ legacy: 'files', notes: 'notes', tasks: 'tasks' }),
    );
    expect(loadPanelTab(storage, 'legacy')).toBeNull();
    expect(restorePanelTab(storage, 'legacy', 'direct')).toBe('tasks');
    expect(loadPanelTab(storage, 'notes')).toBeNull();
    expect(restorePanelTab(storage, 'notes', 'direct')).toBe('tasks');
    expect(restorePanelTab(storage, 'notes', 'project')).toBe('tasks');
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
    savePanelTab(storage, 'c2', 'artifacts');
    savePanelTab(storage, 'c1', 'detail');
    expect(loadPanelTab(storage, 'c1')).toBe('detail');
    expect(loadPanelTab(storage, 'c2')).toBe('artifacts');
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
    savePanelTab(storage, 'c0', 'artifacts');
    savePanelTab(storage, 'overflow', 'git');
    expect(loadPanelTab(storage, 'c0')).toBe('artifacts');
    expect(loadPanelTab(storage, 'c1')).toBeNull();
    expect(loadPanelTab(storage, 'overflow')).toBe('git');
  });
});
