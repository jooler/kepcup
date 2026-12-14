import { describe, expect, it } from 'vitest';
import {
  PENDING_INSTALLS_MAX,
  PENDING_INSTALLS_STORAGE_KEY,
  addPendingInstall,
  comparePluginVersions,
  loadPendingInstalls,
  pendingInstallFromInspect,
  reconcilePendingInstalls,
  savePendingInstalls,
  type PendingInstallsStorage,
  type PendingPluginInstall,
} from './pending-installs';

function item(overrides: Partial<PendingPluginInstall> = {}): PendingPluginInstall {
  return {
    id: 'io.github.alice/doc-tools',
    version: '1.2.0',
    name: 'Doc Tools',
    sizeBytes: 1024,
    updating: false,
    preparedAt: 100,
    ...overrides,
  };
}

/** 极简 localStorage 替身（node 环境无 DOM）。 */
function fakeStorage(initial: Record<string, string> = {}): PendingInstallsStorage & {
  values: Map<string, string>;
} {
  const values = new Map(Object.entries(initial));
  return {
    values,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value);
    },
  };
}

describe('pendingInstallFromInspect', () => {
  it('从检视结果取展示字段；existing 非空标记为更新', () => {
    const base = {
      id: 'io.github.alice/doc-tools',
      version: '1.2.0',
      name: 'Doc Tools',
      sizeBytes: 2048,
    };
    expect(pendingInstallFromInspect({ ...base, existing: null }, 123)).toEqual({
      ...base,
      updating: false,
      preparedAt: 123,
    });
    expect(pendingInstallFromInspect({ ...base, existing: { version: '1.1.0' } }, 456)).toEqual({
      ...base,
      updating: true,
      preparedAt: 456,
    });
  });
});

describe('addPendingInstall', () => {
  it('新记录置顶；不同插件共存', () => {
    const first = item({ id: 'io.github.a/one', preparedAt: 1 });
    const second = item({ id: 'io.github.a/two', preparedAt: 2 });
    const list = addPendingInstall(addPendingInstall([], first), second);
    expect(list.map((entry) => entry.id)).toEqual(['io.github.a/two', 'io.github.a/one']);
  });

  it('同一插件只保留最近一次下载（换版本也替换，不出现重复卡片）', () => {
    const list = addPendingInstall(
      addPendingInstall([], item({ version: '1.0.0', preparedAt: 1 })),
      item({ version: '2.0.0', preparedAt: 2 }),
    );
    expect(list.map((entry) => entry.version)).toEqual(['2.0.0']);

    // 之后又下载了同插件的旧版本：以用户最近一次动作为准，仍然只留一条。
    const replaced = addPendingInstall(list, item({ version: '1.0.0', preparedAt: 3 }));
    expect(replaced).toHaveLength(1);
    expect(replaced[0]).toMatchObject({ version: '1.0.0', preparedAt: 3 });
  });

  it('超过上限时丢弃最旧记录', () => {
    let list: PendingPluginInstall[] = [];
    for (let index = 0; index < PENDING_INSTALLS_MAX + 5; index += 1) {
      list = addPendingInstall(
        list,
        item({ id: `io.github.a/plugin-${index}`, preparedAt: index }),
      );
    }
    expect(list).toHaveLength(PENDING_INSTALLS_MAX);
    expect(list[0]?.id).toBe(`io.github.a/plugin-${PENDING_INSTALLS_MAX + 4}`);
    expect(list.some((entry) => entry.id === 'io.github.a/plugin-0')).toBe(false);
  });
});

describe('reconcilePendingInstalls', () => {
  it('安装版本 >= 待安装版本时移除；卸载或安装版本更低时保留', () => {
    const pending = [
      item({ id: 'same/version', version: '1.2.0' }),
      item({ id: 'newer/installed', version: '1.2.0' }),
      item({ id: 'older/installed', version: '2.0.0' }),
      item({ id: 'not/installed', version: '1.0.0' }),
      item({ id: 'update/pending', version: '1.3.0', updating: true }),
    ];
    const installed = [
      { id: 'same/version', version: '1.2.0' },
      { id: 'newer/installed', version: '1.3.0' },
      { id: 'older/installed', version: '1.9.0' },
      { id: 'update/pending', version: '1.2.0' },
    ];
    expect(reconcilePendingInstalls(pending, installed).map((entry) => entry.id)).toEqual([
      'older/installed',
      'not/installed',
      'update/pending',
    ]);
  });

  it('空清单直接返回空数组', () => {
    expect(reconcilePendingInstalls([], [{ id: 'x/y', version: '1.0.0' }])).toEqual([]);
  });

  it('预发布 / 构建元数据也按 semver 对账', () => {
    const pending = [
      item({ id: 'pre/keep', version: '1.0.0', preparedAt: 1 }),
      item({ id: 'pre/drop', version: '2.0.0-beta.2', preparedAt: 2 }),
    ];
    const installed = [
      // 已装版本更低（同号预发布）：保留，仍可升级到正式版。
      { id: 'pre/keep', version: '1.0.0-beta.9' },
      // 仅构建元数据不同：按同版本清掉记录。
      { id: 'pre/drop', version: '2.0.0-beta.2+build.7' },
    ];
    expect(reconcilePendingInstalls(pending, installed).map((entry) => entry.id)).toEqual([
      'pre/keep',
    ]);
  });
});

describe('comparePluginVersions', () => {
  it('按数字段比较', () => {
    expect(comparePluginVersions('1.2.0', '1.2.0')).toBe(0);
    expect(comparePluginVersions('1.2.0', '1.10.0')).toBeLessThan(0);
    expect(comparePluginVersions('2.0.0', '1.99.99')).toBeGreaterThan(0);
  });

  it('正式版大于同号预发布版；预发布段逐段比较', () => {
    expect(comparePluginVersions('1.0.0', '1.0.0-beta')).toBeGreaterThan(0);
    expect(comparePluginVersions('1.0.0-beta.2', '1.0.0-beta.1')).toBeGreaterThan(0);
    expect(comparePluginVersions('1.0.0-beta.2', '1.0.0-beta.10')).toBeLessThan(0);
    // 数字标识符小于字母标识符（semver 规则）。
    expect(comparePluginVersions('1.0.0-1', '1.0.0-alpha')).toBeLessThan(0);
  });

  it('忽略构建元数据', () => {
    expect(comparePluginVersions('1.0.0+build.2', '1.0.0+build.1')).toBe(0);
  });
});

describe('loadPendingInstalls / savePendingInstalls', () => {
  it('往返保存并读回（按 preparedAt 倒序）', () => {
    const storage = fakeStorage();
    savePendingInstalls(storage, [
      item({ id: 'io.github.a/one', version: '1.0.0', preparedAt: 1 }),
      item({ id: 'io.github.a/two', version: '1.1.0', preparedAt: 2 }),
    ]);
    expect(loadPendingInstalls(storage).map((entry) => entry.id)).toEqual([
      'io.github.a/two',
      'io.github.a/one',
    ]);
    expect(storage.values.has(PENDING_INSTALLS_STORAGE_KEY)).toBe(true);
  });

  it('存储不可用 / 内容损坏 / 非数组时按空列表', () => {
    expect(loadPendingInstalls(null)).toEqual([]);
    expect(loadPendingInstalls(fakeStorage({ [PENDING_INSTALLS_STORAGE_KEY]: '{oops' }))).toEqual(
      [],
    );
    expect(loadPendingInstalls(fakeStorage({ [PENDING_INSTALLS_STORAGE_KEY]: '{"a":1}' }))).toEqual(
      [],
    );
  });

  it('丢弃字段不合法的记录并按插件 id 去重（保留下载更晚的一条）', () => {
    const storage = fakeStorage({
      [PENDING_INSTALLS_STORAGE_KEY]: JSON.stringify([
        { id: '', version: '1.0.0', name: 'x', preparedAt: 1 },
        { id: 'io.github.a/one', version: 'not-semver', name: 'x', preparedAt: 1 },
        { id: 'io.github.a/one', version: '1.0.0', name: '', sizeBytes: -1, preparedAt: 2 },
        { id: 'io.github.a/one', version: '1.0.0', name: 'One', sizeBytes: 10, preparedAt: 3 },
        // 同插件更高版本但下载更早：按最近一次下载（preparedAt 3）去重。
        { id: 'io.github.a/one', version: '1.1.0', name: 'One', preparedAt: 1 },
        { id: 'io.github.a/two', version: '2.0.0', name: 'Two', preparedAt: 4, updating: true },
      ]),
    });
    expect(loadPendingInstalls(storage)).toEqual([
      {
        id: 'io.github.a/two',
        version: '2.0.0',
        name: 'Two',
        sizeBytes: 0,
        updating: true,
        preparedAt: 4,
      },
      {
        id: 'io.github.a/one',
        version: '1.0.0',
        name: 'One',
        sizeBytes: 10,
        updating: false,
        preparedAt: 3,
      },
    ]);
  });

  it('读取 / 写入异常都吞掉，不影响调用方', () => {
    const throwing: PendingInstallsStorage = {
      getItem: () => {
        throw new Error('denied');
      },
      setItem: () => {
        throw new Error('quota');
      },
    };
    expect(loadPendingInstalls(throwing)).toEqual([]);
    expect(() => savePendingInstalls(throwing, [item()])).not.toThrow();
  });
});
