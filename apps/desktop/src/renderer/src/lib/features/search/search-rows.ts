/**
 * 全局搜索结果的纯逻辑辅助：高频设置 id 清单与 key 去重。
 *
 * Svelte keyed each 出现重复 key 会抛 `each_key_duplicate` 让整个搜索框崩溃，
 * 因此快捷设置 id 与各组结果行在渲染前都按 key 去重（保持首次出现顺序）。
 */

/** 高频设置（产品钦定的 9 条，顺序固定）。 */
export const QUICK_SETTING_IDS = [
  'settings',
  'default-models',
  'nav-schedules',
  'theme-auto',
  'theme-light',
  'theme-dark',
  'nav-taint-guard',
  'profile',
  'nav-diagnostics',
] as const;

/** 字符串列表去重，保持首次出现顺序。 */
export function uniqueStrings<T extends string>(values: readonly T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const value of values) {
    if (seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

/** 按 `key` 去重结果行，保持首次出现顺序。 */
export function dedupeRowsByKey<T extends { key: string }>(rows: readonly T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const row of rows) {
    if (seen.has(row.key)) continue;
    seen.add(row.key);
    out.push(row);
  }
  return out;
}
