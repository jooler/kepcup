import type { PluginSummary } from '@kepcup/shared';

/**
 * 扩展中心「更新」页签的纯函数口径：有更新的插件集合与「全部更新」结果 toast。
 * 组件与单测共用，避免「更新页 / 已安装页 / 页签角标」各算各的。
 */

/** 有可更新版本的已安装插件（保持已安装清单原顺序，与已安装页的置顶排序互补）。 */
export function updatablePlugins(plugins: readonly PluginSummary[]): PluginSummary[] {
  return plugins.filter((plugin) => plugin.updateAvailable !== null);
}

export type UpdateAllToastKey =
  'plugins.update.allDone' | 'plugins.update.allResult' | 'plugins.update.allSkipped';

export interface UpdateAllToast {
  tone: 'success' | 'warning';
  key: UpdateAllToastKey;
  params: { done: number; skipped: number };
}

/**
 * 全部更新结果 → toast 口径：全部成功用 success；有跳过项用 warning（0 个成功时只提示
 * 需逐个确认，混合结果保留已更新数量），网络 / 执行失败由调用方 catch 后给 error。
 */
export function updateAllToast(result: { done: number; skipped: number }): UpdateAllToast {
  const params = { done: result.done, skipped: result.skipped };
  if (result.skipped === 0) {
    return { tone: 'success', key: 'plugins.update.allDone', params };
  }
  if (result.done === 0) {
    return { tone: 'warning', key: 'plugins.update.allSkipped', params };
  }
  return { tone: 'warning', key: 'plugins.update.allResult', params };
}
