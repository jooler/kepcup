import type { ChecklistItem } from '@kepcup/shared';
import { describe, expect, it } from 'vitest';
import { matchesChecklistFilter, sortChecklist } from './checklist-model';

/** 待办清单的纯逻辑：排序（与 core 同口径）与本地筛选判定（写操作就地更新用）。 */

function item(id: string, patch: Partial<ChecklistItem> = {}): ChecklistItem {
  return {
    id,
    title: id,
    notes: '',
    done: false,
    doneAt: null,
    source: 'user',
    botId: null,
    createdAt: 1,
    updatedAt: 1,
    ...patch,
  };
}

describe('sortChecklist', () => {
  it('未完成在前、同状态新建在前、id 倒序兜底（与 core 的 order by 一致）', () => {
    const sorted = sortChecklist([
      item('chk_a', { createdAt: 10 }),
      item('chk_b', { done: true, createdAt: 30 }),
      item('chk_c', { createdAt: 20 }),
      item('chk_d', { done: true, createdAt: 30 }),
    ]);
    expect(sorted.map((entry) => entry.id)).toEqual(['chk_c', 'chk_a', 'chk_d', 'chk_b']);
  });

  it('不修改入参数组', () => {
    const input = [item('chk_a', { createdAt: 1 }), item('chk_b', { createdAt: 2 })];
    const copy = [...input];
    sortChecklist(input);
    expect(input).toEqual(copy);
  });
});

describe('matchesChecklistFilter', () => {
  const open = item('chk_a', { title: '给客户回邮件', notes: '附上报价单' });
  const done = item('chk_b', { title: '买咖啡豆', notes: '', done: true });

  it('status：all 全留、open 只留未完成、done 只留已完成', () => {
    expect(matchesChecklistFilter(open, { status: 'all', query: '' })).toBe(true);
    expect(matchesChecklistFilter(open, { status: 'open', query: '' })).toBe(true);
    expect(matchesChecklistFilter(open, { status: 'done', query: '' })).toBe(false);
    expect(matchesChecklistFilter(done, { status: 'open', query: '' })).toBe(false);
    expect(matchesChecklistFilter(done, { status: 'done', query: '' })).toBe(true);
  });

  it('query：标题或说明的子串，忽略大小写与首尾空白', () => {
    expect(matchesChecklistFilter(open, { status: 'all', query: '  报价  ' })).toBe(true);
    expect(matchesChecklistFilter(open, { status: 'all', query: '邮件' })).toBe(true);
    expect(matchesChecklistFilter(open, { status: 'all', query: '周报' })).toBe(false);
    const latin = item('chk_c', { title: 'Send Invoice', notes: 'TO ACCT' });
    expect(matchesChecklistFilter(latin, { status: 'all', query: 'invoice' })).toBe(true);
    expect(matchesChecklistFilter(latin, { status: 'all', query: 'acct' })).toBe(true);
  });

  it('status 与 query 同时生效', () => {
    expect(matchesChecklistFilter(done, { status: 'done', query: '咖啡' })).toBe(true);
    expect(matchesChecklistFilter(done, { status: 'open', query: '咖啡' })).toBe(false);
  });
});
