import { describe, expect, test } from 'vitest';
import {
  connectFoldSignal,
  filterFoldedRows,
  foldHideIds,
  foldRevealIds,
  isFoldEligible,
  localFoldSignal,
  sectionFoldSummary,
  type FoldSignal,
} from './sidebar-fold';

function signal(id: string, overrides: Partial<Omit<FoldSignal, 'id'>> = {}): FoldSignal {
  return { id, unread: false, runningTask: false, active: false, ...overrides };
}

describe('foldHideIds（折叠时只隐藏没有未读、没有执行中任务、不是当前打开的条目）', () => {
  test('只有同时满足三条才归入隐藏；有未读 / 有任务 / 当前打开的都保持显示', () => {
    const signals = [
      signal('plain'),
      signal('unread', { unread: true }),
      signal('task', { runningTask: true }),
      signal('active', { active: true }),
      signal('all', { unread: true, runningTask: true, active: true }),
    ];
    expect(foldHideIds(signals)).toEqual(['plain']);
  });

  test('空列表 / 全部有信号的列表返回空（没有可折叠条目 → 不进入折叠状态）', () => {
    expect(foldHideIds([])).toEqual([]);
    expect(foldHideIds([signal('a', { unread: true })])).toEqual([]);
  });

  test('去重、跳过空 id，并保持传入顺序', () => {
    const signals = [signal('b'), signal(''), signal('a'), signal('b')];
    expect(foldHideIds(signals)).toEqual(['b', 'a']);
  });
});

describe('foldRevealIds（被隐藏条目出现显示信号后立刻恢复显示）', () => {
  test('新消息（未读）/ 拉起任务 / 被打开任一出现就从隐藏集合移除', () => {
    const hidden = ['a', 'b', 'c', 'd'];
    const signals = [
      signal('a'),
      signal('b', { unread: true }),
      signal('c', { runningTask: true }),
      signal('d', { active: true }),
    ];
    expect(foldRevealIds(hidden, signals)).toEqual(['b', 'c', 'd']);
  });

  test('没有信号的隐藏条目保持隐藏；未隐藏的条目不受信号影响', () => {
    const signals = [signal('hidden-quiet'), signal('shown-unread', { unread: true })];
    expect(foldRevealIds(['hidden-quiet'], signals)).toEqual([]);
  });

  test('隐藏集合里已不存在的条目（被删 / 已移走）不出现在结果里，原样忽略', () => {
    const signals = [signal('a', { unread: true })];
    expect(foldRevealIds(['a', 'ghost'], signals)).toEqual(['a']);
  });

  test('空隐藏集合直接返回空', () => {
    expect(foldRevealIds([], [signal('a', { unread: true })])).toEqual([]);
  });
});

describe('isFoldEligible', () => {
  test('三个信号全为空才可折叠', () => {
    expect(isFoldEligible(signal('a'))).toBe(true);
    expect(isFoldEligible(signal('a', { unread: true }))).toBe(false);
    expect(isFoldEligible(signal('a', { runningTask: true }))).toBe(false);
    expect(isFoldEligible(signal('a', { active: true }))).toBe(false);
  });
});

describe('localFoldSignal / connectFoldSignal（行信号 → 折叠信号）', () => {
  test('本地会话：待确认 / 提及 / 未读（查看中不计）/ 任务 / 运行中 / 当前打开', () => {
    const base = {
      id: 'c',
      pendingCount: 0,
      viewing: false,
      mentionCount: 0,
      unreadCount: 0,
      activeTaskCount: 0,
      running: false,
      active: false,
    };
    expect(localFoldSignal(base)).toEqual(signal('c'));
    expect(localFoldSignal({ ...base, pendingCount: 1 }).unread).toBe(true);
    expect(localFoldSignal({ ...base, mentionCount: 2 }).unread).toBe(true);
    expect(localFoldSignal({ ...base, unreadCount: 3 }).unread).toBe(true);
    // 正在查看（viewing）：提及 / 未读不算未读信号，但待确认卡仍算
    expect(localFoldSignal({ ...base, viewing: true, unreadCount: 3 }).unread).toBe(false);
    expect(localFoldSignal({ ...base, viewing: true, mentionCount: 2 }).unread).toBe(false);
    expect(localFoldSignal({ ...base, viewing: true, pendingCount: 1 }).unread).toBe(true);
    expect(localFoldSignal({ ...base, activeTaskCount: 1 }).runningTask).toBe(true);
    expect(localFoldSignal({ ...base, running: true }).runningTask).toBe(true);
    expect(localFoldSignal({ ...base, active: true }).active).toBe(true);
  });

  test('Connect 会话：只看未读与当前打开，没有任务信号', () => {
    expect(connectFoldSignal({ id: 'im', unreadCount: 0, active: false })).toEqual(signal('im'));
    expect(connectFoldSignal({ id: 'im', unreadCount: 2, active: false })).toEqual(
      signal('im', { unread: true }),
    );
    expect(connectFoldSignal({ id: 'im', unreadCount: 0, active: true })).toEqual(
      signal('im', { active: true }),
    );
  });
});

describe('filterFoldedRows（隐藏条目出现信号立刻显示）', () => {
  const rows = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  const byId: Record<string, FoldSignal> = {
    a: signal('a'),
    b: signal('b', { unread: true }),
    c: signal('c', { active: true }),
  };
  test('隐藏且仍安静的不显示；隐藏但出现信号 / 未隐藏的显示', () => {
    expect(filterFoldedRows(rows, ['a', 'b'], (row) => byId[row.id]!).map((r) => r.id)).toEqual([
      'b',
      'c',
    ]);
  });

  test('隐藏集合为空时返回全部（新数组）', () => {
    const all = filterFoldedRows(rows, [], (row) => byId[row.id]!);
    expect(all.map((r) => r.id)).toEqual(['a', 'b', 'c']);
    expect(all).not.toBe(rows);
  });
});

describe('sectionFoldSummary（标题折叠态与隐藏数）', () => {
  test('有混排投影时按 hiddenIds 长度（交集后）计数；空集合为展开态', () => {
    expect(sectionFoldSummary({ hiddenIds: ['a', 'b'] }, false)).toEqual({
      folded: true,
      hiddenCount: 2,
    });
    expect(sectionFoldSummary({ hiddenIds: [] }, true)).toEqual({ folded: false, hiddenCount: 0 });
  });

  test('没有混排投影时退回本地布局折叠态，数字为 0', () => {
    expect(sectionFoldSummary(undefined, true)).toEqual({ folded: true, hiddenCount: 0 });
    expect(sectionFoldSummary(undefined, false)).toEqual({ folded: false, hiddenCount: 0 });
  });
});
