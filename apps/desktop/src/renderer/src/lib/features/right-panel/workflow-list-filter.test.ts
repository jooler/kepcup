import { describe, expect, it } from 'vitest';
import type { WorkflowsListItem } from '@kepcup/shared';
import {
  collectWorkflowTags,
  filterWorkflows,
  hasWorkflowListFilter,
} from './workflow-list-filter';

/** 右栏工作流列表的搜索 / 标签筛选（D74 P2）：纯函数行为。 */

function item(workflowId: string, overrides: Partial<WorkflowsListItem> = {}): WorkflowsListItem {
  return {
    workflowId,
    name: `流程 ${workflowId}`,
    description: '',
    valid: true,
    inputs: [],
    stepCount: 1,
    updatedAt: 1000,
    ...overrides,
  };
}

describe('collectWorkflowTags', () => {
  it('聚合并去重（忽略空值与首尾空白），按本地化排序', () => {
    const tags = collectWorkflowTags([
      item('a', { tags: ['日报', 'weekly', ' 日报 '] }),
      item('b', { tags: ['', '  ', 'ops'] }),
      item('c'),
    ]);
    expect(tags).toEqual([...tags].sort((x, y) => x.localeCompare(y)));
    expect(new Set(tags)).toEqual(new Set(['日报', 'weekly', 'ops']));
    expect(tags).toHaveLength(3);
  });

  it('没有标签时返回空数组', () => {
    expect(collectWorkflowTags([item('a'), item('b', { tags: [] })])).toEqual([]);
  });
});

describe('filterWorkflows', () => {
  const items = [
    item('daily-report', {
      name: '每日日报',
      description: '汇总昨天的对话',
      tags: ['日报', 'daily'],
    }),
    item('deploy-check', {
      name: '发布前自检',
      description: '跑测试与 lint',
      tags: ['dev', 'daily'],
    }),
    item('no-tags', { name: '无标签流程', description: '' }),
  ];

  it('空条件返回全部', () => {
    expect(filterWorkflows(items, { query: '', tags: [] }).map((w) => w.workflowId)).toEqual([
      'daily-report',
      'deploy-check',
      'no-tags',
    ]);
  });

  it('关键字匹配名称 / 描述 / id / 标签（大小写不敏感）', () => {
    expect(filterWorkflows(items, { query: '日报', tags: [] }).map((w) => w.workflowId)).toEqual([
      'daily-report',
    ]);
    expect(filterWorkflows(items, { query: 'LINT', tags: [] }).map((w) => w.workflowId)).toEqual([
      'deploy-check',
    ]);
    expect(filterWorkflows(items, { query: 'no-TAGS', tags: [] }).map((w) => w.workflowId)).toEqual(
      ['no-tags'],
    );
    expect(filterWorkflows(items, { query: 'daily', tags: [] }).map((w) => w.workflowId)).toEqual([
      'daily-report',
      'deploy-check',
    ]);
  });

  it('标签筛选可多选（命中全部已选标签）', () => {
    expect(filterWorkflows(items, { query: '', tags: ['daily'] }).map((w) => w.workflowId)).toEqual(
      ['daily-report', 'deploy-check'],
    );
    expect(
      filterWorkflows(items, { query: '', tags: ['daily', '日报'] }).map((w) => w.workflowId),
    ).toEqual(['daily-report']);
    expect(filterWorkflows(items, { query: '', tags: ['缺失'] })).toEqual([]);
  });

  it('标签与关键字同时生效（AND）', () => {
    expect(
      filterWorkflows(items, { query: '自检', tags: ['daily'] }).map((w) => w.workflowId),
    ).toEqual(['deploy-check']);
    expect(filterWorkflows(items, { query: '日报', tags: ['dev'] })).toEqual([]);
  });
});

describe('hasWorkflowListFilter', () => {
  it('空白关键字不算筛选；标签或非空关键字算', () => {
    expect(hasWorkflowListFilter({ query: '', tags: [] })).toBe(false);
    expect(hasWorkflowListFilter({ query: '   ', tags: [] })).toBe(false);
    expect(hasWorkflowListFilter({ query: 'a', tags: [] })).toBe(true);
    expect(hasWorkflowListFilter({ query: '', tags: ['daily'] })).toBe(true);
  });
});
