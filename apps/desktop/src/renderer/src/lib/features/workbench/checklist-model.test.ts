import type { ChecklistFeedback, ChecklistItem } from '@kepcup/shared';
import { CHECKLIST_FEEDBACK_MAX_CHARS } from '@kepcup/shared';
import { describe, expect, it } from 'vitest';
import {
  canEditChecklistItem,
  checklistFeedbackCount,
  insertChecklistFeedback,
  matchesChecklistFilter,
  sortChecklist,
  sortChecklistFeedback,
  validateChecklistFeedback,
} from './checklist-model';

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

function feedback(id: string, patch: Partial<ChecklistFeedback> = {}): ChecklistFeedback {
  return {
    id,
    itemId: 'chk_a',
    content: id,
    authorSource: 'user',
    authorBotId: null,
    createdAt: 1,
    ...patch,
  };
}

describe('作者权限与反馈计数', () => {
  it('用户自建条目可编辑；数字员工创建的条目对用户只读', () => {
    expect(canEditChecklistItem(item('chk_u', { source: 'user' }))).toBe(true);
    expect(canEditChecklistItem(item('chk_b', { source: 'bot', botId: 'bot_1' }))).toBe(false);
  });

  it('feedbackCount：缺字段的旧夹具按 0；有值原样返回', () => {
    expect(checklistFeedbackCount(item('a'))).toBe(0);
    expect(checklistFeedbackCount(item('b', { feedbackCount: 3 }))).toBe(3);
  });
});

describe('反馈排序 / 校验', () => {
  it('按 created_at asc, id asc 排序（与 core 同口径）', () => {
    const sorted = sortChecklistFeedback([
      feedback('c', { createdAt: 20 }),
      feedback('b', { createdAt: 10 }),
      feedback('a', { createdAt: 10 }),
    ]);
    expect(sorted.map((entry) => entry.id)).toEqual(['a', 'b', 'c']);
  });

  it('insertChecklistFeedback：按 id 去重并按时间插入，不改入参', () => {
    const current = [feedback('a', { createdAt: 1 })];
    const next = insertChecklistFeedback(current, feedback('b', { createdAt: 2 }));
    expect(next.map((entry) => entry.id)).toEqual(['a', 'b']);
    expect(current.map((entry) => entry.id)).toEqual(['a']);
    const dup = insertChecklistFeedback(next, feedback('b', { createdAt: 2, content: '更新' }));
    expect(dup.map((entry) => entry.id)).toEqual(['a', 'b']);
    expect(dup.find((entry) => entry.id === 'b')?.content).toBe('b');
  });

  it('validateChecklistFeedback：去首尾空白、非空、不超过 shared 上限', () => {
    expect(validateChecklistFeedback('   ')).toEqual({ ok: false, reason: 'empty' });
    expect(validateChecklistFeedback('  请补充说明 ')).toEqual({
      ok: true,
      value: '请补充说明',
    });
    const tooLong = 'a'.repeat(CHECKLIST_FEEDBACK_MAX_CHARS + 1);
    expect(validateChecklistFeedback(tooLong)).toEqual({ ok: false, reason: 'too-long' });
    expect(validateChecklistFeedback('a'.repeat(CHECKLIST_FEEDBACK_MAX_CHARS)).ok).toBe(true);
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
