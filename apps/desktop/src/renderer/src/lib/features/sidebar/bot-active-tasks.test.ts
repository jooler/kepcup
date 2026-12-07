import { describe, expect, test } from 'vitest';
import {
  applyTaskUpdate,
  countsByBot,
  isActiveTaskState,
  ledgerFromSnapshot,
  mergeSnapshot,
} from './bot-active-tasks';

describe('bot active tasks ledger', () => {
  test('快照按 Bot 计数', () => {
    const ledger = ledgerFromSnapshot([
      { taskId: 't1', botId: 'b1' },
      { taskId: 't2', botId: 'b1' },
      { taskId: 't3', botId: 'b2' },
    ]);
    expect(countsByBot(ledger)).toEqual({ b1: 2, b2: 1 });
  });

  test('进行中口径：submitted / running 算，其余不算', () => {
    expect(isActiveTaskState('submitted')).toBe(true);
    expect(isActiveTaskState('running')).toBe(true);
    expect(isActiveTaskState('completed')).toBe(false);
    expect(isActiveTaskState('failed')).toBe(false);
    expect(isActiveTaskState('cancelled')).toBe(false);
    expect(isActiveTaskState('interrupted')).toBe(false);
  });

  test('进入进行中只记一次，重复事件不重复计数', () => {
    const ledger = ledgerFromSnapshot([]);
    const view = { taskId: 't1', botId: 'b1', state: 'running' };
    expect(applyTaskUpdate(ledger, view)).toEqual(['t1']);
    expect(applyTaskUpdate(ledger, view)).toEqual([]);
    expect(countsByBot(ledger)).toEqual({ b1: 1 });
  });

  test('离开进行中扣数且不会扣成负数', () => {
    const ledger = ledgerFromSnapshot([{ taskId: 't1', botId: 'b1' }]);
    expect(applyTaskUpdate(ledger, { taskId: 't1', botId: 'b1', state: 'completed' })).toEqual([
      't1',
    ]);
    expect(countsByBot(ledger)).toEqual({});
    // 同一个任务的终态再来一次：未知终态，不扣。
    expect(applyTaskUpdate(ledger, { taskId: 't1', botId: 'b1', state: 'failed' })).toEqual([]);
    expect(countsByBot(ledger)).toEqual({});
  });

  test('未知任务的终态事件忽略（不扣别的 Bot）', () => {
    const ledger = ledgerFromSnapshot([{ taskId: 't1', botId: 'b1' }]);
    expect(applyTaskUpdate(ledger, { taskId: 't9', botId: 'b2', state: 'cancelled' })).toEqual([]);
    expect(countsByBot(ledger)).toEqual({ b1: 1 });
  });

  test('botId 为空的事件不参与徽标', () => {
    const ledger = ledgerFromSnapshot([]);
    expect(applyTaskUpdate(ledger, { taskId: 't1', botId: null, state: 'running' })).toEqual([]);
    expect(countsByBot(ledger)).toEqual({});
  });

  test('不同 Bot 的任务互不影响', () => {
    const ledger = ledgerFromSnapshot([]);
    applyTaskUpdate(ledger, { taskId: 't1', botId: 'b1', state: 'running' });
    applyTaskUpdate(ledger, { taskId: 't2', botId: 'b2', state: 'running' });
    applyTaskUpdate(ledger, { taskId: 't3', botId: 'b2', state: 'submitted' });
    applyTaskUpdate(ledger, { taskId: 't2', botId: 'b2', state: 'completed' });
    expect(countsByBot(ledger)).toEqual({ b1: 1, b2: 1 });
  });

  test('快照重建叠加在途事件：新增保留、结束删除', () => {
    const current = ledgerFromSnapshot([
      { taskId: 't1', botId: 'b1' },
      { taskId: 't2', botId: 'b1' },
    ]);
    const merged = mergeSnapshot(
      [
        { taskId: 't1', botId: 'b1' },
        { taskId: 't3', botId: 'b2' },
      ],
      current,
      { added: new Set(['t2']), removed: new Set(['t1']) },
    );
    expect(countsByBot(merged)).toEqual({ b2: 1, b1: 1 });
    expect([...merged.keys()].sort()).toEqual(['t2', 't3']);
  });

  test('D153：快照里的后台任务不进台账（前端防御）', () => {
    const ledger = ledgerFromSnapshot([
      { taskId: 't1', botId: 'b1' },
      { taskId: 'bg', botId: 'b1', background: true },
      { taskId: 'fg', botId: 'b2', background: false },
    ]);
    expect(countsByBot(ledger)).toEqual({ b1: 1, b2: 1 });
    expect([...ledger.keys()].sort()).toEqual(['fg', 't1']);
  });

  test('D153：后台任务的增量直接忽略，不会把它加回台账', () => {
    const ledger = ledgerFromSnapshot([{ taskId: 't1', botId: 'b1' }]);
    expect(
      applyTaskUpdate(ledger, { taskId: 'bg', botId: 'b1', state: 'running', background: true }),
    ).toEqual([]);
    expect(
      applyTaskUpdate(ledger, { taskId: 'bg', botId: 'b1', state: 'submitted', background: true }),
    ).toEqual([]);
    // 已在台账的任务收到一条 background=true 的事件（异常混合来源）：忽略，不误扣。
    expect(
      applyTaskUpdate(ledger, { taskId: 't1', botId: 'b1', state: 'completed', background: true }),
    ).toEqual([]);
    expect(countsByBot(ledger)).toEqual({ b1: 1 });
  });

  test('D153：前台增量行为不变（缺省 background 与 false 等价）', () => {
    const ledger = ledgerFromSnapshot([]);
    expect(applyTaskUpdate(ledger, { taskId: 'fg', botId: 'b1', state: 'running' })).toEqual([
      'fg',
    ]);
    expect(countsByBot(ledger)).toEqual({ b1: 1 });
    expect(
      applyTaskUpdate(ledger, { taskId: 'fg2', botId: 'b2', state: 'submitted', background: false }),
    ).toEqual(['fg2']);
    expect(countsByBot(ledger)).toEqual({ b1: 1, b2: 1 });
  });
});
