import { describe, expect, it } from 'vitest';
import {
  loadRightPanelCollapsed,
  RIGHT_PANEL_COLLAPSED_STORAGE_KEY,
  saveRightPanelCollapsed,
  type RightPanelCollapsedStorage,
} from './panel-collapsed-persist';

/** 极简 localStorage 替身（node 环境无 DOM）。 */
function fakeStorage(initial: Record<string, string> = {}): RightPanelCollapsedStorage & {
  store: Map<string, string>;
} {
  const store = new Map(Object.entries(initial));
  return {
    store,
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => void store.set(key, value),
  };
}

describe('right panel collapsed persistence', () => {
  it('存取回路：展开 / 收起状态原样取回', () => {
    const storage = fakeStorage();
    saveRightPanelCollapsed(storage, false);
    expect(loadRightPanelCollapsed(storage)).toBe(false);
    expect(storage.store.get(RIGHT_PANEL_COLLAPSED_STORAGE_KEY)).toBe('expanded');

    saveRightPanelCollapsed(storage, true);
    expect(loadRightPanelCollapsed(storage)).toBe(true);
    expect(storage.store.get(RIGHT_PANEL_COLLAPSED_STORAGE_KEY)).toBe('collapsed');
  });

  it('无存储 / 未写入 / 无法识别的值 → null（调用方按默认收起处理）', () => {
    expect(loadRightPanelCollapsed(null)).toBeNull();
    expect(loadRightPanelCollapsed(fakeStorage())).toBeNull();
    expect(
      loadRightPanelCollapsed(fakeStorage({ [RIGHT_PANEL_COLLAPSED_STORAGE_KEY]: '' })),
    ).toBeNull();
    expect(
      loadRightPanelCollapsed(fakeStorage({ [RIGHT_PANEL_COLLAPSED_STORAGE_KEY]: 'true' })),
    ).toBeNull();
    expect(
      loadRightPanelCollapsed(fakeStorage({ [RIGHT_PANEL_COLLAPSED_STORAGE_KEY]: '{not json' })),
    ).toBeNull();
  });

  it('localStorage 读写抛异常时吞掉，不阻塞调用方', () => {
    const broken: RightPanelCollapsedStorage = {
      getItem: () => {
        throw new Error('unavailable');
      },
      setItem: () => {
        throw new DOMException('quota exceeded', 'QuotaExceededError');
      },
    };
    expect(loadRightPanelCollapsed(broken)).toBeNull();
    expect(() => saveRightPanelCollapsed(broken, false)).not.toThrow();
  });

  it('storage 为 null 时写入是空操作', () => {
    expect(() => saveRightPanelCollapsed(null, false)).not.toThrow();
  });
});
