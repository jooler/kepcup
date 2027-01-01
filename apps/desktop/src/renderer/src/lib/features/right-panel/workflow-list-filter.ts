import type { WorkflowsListItem } from '@kepcup/shared';

/**
 * 右栏「产物 → 工作流」列表的搜索 / 标签筛选纯逻辑（D74 P2，node 可测）：
 * - 搜索词匹配名称 / 描述 / id / 标签（大小写不敏感，子串匹配）；
 * - 标签筛选多选，命中全部已选标签（AND）；
 * - 可筛选的标签从当前列表实时聚合（去重、忽略空值、按本地化排序）。
 */

export interface WorkflowListFilter {
  readonly query: string;
  readonly tags: readonly string[];
}

/** 聚合当前列表里出现过的全部标签（去重、排序）。 */
export function collectWorkflowTags(items: readonly WorkflowsListItem[]): string[] {
  const tags = new Set<string>();
  for (const item of items) {
    for (const tag of item.tags ?? []) {
      const trimmed = tag.trim();
      if (trimmed.length > 0) tags.add(trimmed);
    }
  }
  return [...tags].sort((a, b) => a.localeCompare(b));
}

/** 按搜索词与已选标签过滤工作流列表（不改动入参顺序）。 */
export function filterWorkflows(
  items: readonly WorkflowsListItem[],
  filter: WorkflowListFilter,
): WorkflowsListItem[] {
  const query = filter.query.trim().toLowerCase();
  const tags = filter.tags.filter((tag) => tag.length > 0);
  return items.filter((item) => {
    const itemTags = item.tags ?? [];
    if (tags.length > 0 && !tags.every((tag) => itemTags.includes(tag))) return false;
    if (query.length === 0) return true;
    if (item.name.toLowerCase().includes(query)) return true;
    if (item.description.toLowerCase().includes(query)) return true;
    if (item.workflowId.toLowerCase().includes(query)) return true;
    return itemTags.some((tag) => tag.toLowerCase().includes(query));
  });
}

/** 列表是否处于筛选态（用于显示「清除筛选」与空结果提示）。 */
export function hasWorkflowListFilter(filter: WorkflowListFilter): boolean {
  return filter.query.trim().length > 0 || filter.tags.length > 0;
}
