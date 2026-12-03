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
});
