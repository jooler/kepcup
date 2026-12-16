import { describe, expect, it } from 'vitest';
import type { PluginSummary } from '@kepcup/shared';
import { updatablePlugins, updateAllToast } from './updates-view';

function plugin(id: string, updateAvailable: { version: string } | null): PluginSummary {
  return {
    id,
    name: id,
    version: '1.0.0',
    updateAvailable,
  } as PluginSummary;
}

describe('updatablePlugins（更新页签列表口径）', () => {
  it('只保留 updateAvailable !== null 的插件，并保持原顺序', () => {
    const list = [
      plugin('a', { version: '1.1.0' }),
      plugin('b', null),
      plugin('c', { version: '2.0.0' }),
      plugin('d', null),
    ];
    expect(updatablePlugins(list).map((entry) => entry.id)).toEqual(['a', 'c']);
    // 不修改入参。
    expect(list.map((entry) => entry.id)).toEqual(['a', 'b', 'c', 'd']);
  });

  it('全部已是最新时返回空列表', () => {
    expect(updatablePlugins([plugin('a', null), plugin('b', null)])).toEqual([]);
  });
});

describe('updateAllToast（全部更新结果 toast 口径）', () => {
  it('全部成功：success + allDone', () => {
    expect(updateAllToast({ done: 3, skipped: 0 })).toEqual({
      tone: 'success',
      key: 'plugins.update.allDone',
      params: { done: 3, skipped: 0 },
    });
  });

  it('部分跳过：warning + allResult（带跳过数量）', () => {
    expect(updateAllToast({ done: 2, skipped: 1 })).toEqual({
      tone: 'warning',
      key: 'plugins.update.allResult',
      params: { done: 2, skipped: 1 },
    });
  });

  it('全部跳过：warning + allSkipped', () => {
    expect(updateAllToast({ done: 0, skipped: 2 })).toEqual({
      tone: 'warning',
      key: 'plugins.update.allSkipped',
      params: { done: 0, skipped: 2 },
    });
  });

  it('没有可更新项（并发下更新已消失）：按全部成功 0 个处理', () => {
    expect(updateAllToast({ done: 0, skipped: 0 })).toEqual({
      tone: 'success',
      key: 'plugins.update.allDone',
      params: { done: 0, skipped: 0 },
    });
  });
});
