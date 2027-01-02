import { describe, expect, it } from 'vitest';
import type { OkrGoal, OkrKeyResult } from '@kepcup/shared';
import { okrProgress, parseKeyResultLines, sortOkrGoals } from './bot-okr-model';

function kr(id: string, overrides: Partial<OkrKeyResult> = {}): OkrKeyResult {
  return {
    id,
    goalId: 'okr_1',
    title: `关键结果 ${id}`,
    done: false,
    doneAt: null,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function goal(id: string, overrides: Partial<OkrGoal> = {}): OkrGoal {
  return {
    id,
    botId: 'bot_1',
    title: `目标 ${id}`,
    status: 'active',
    completedAt: null,
    createdAt: 1,
    updatedAt: 1,
    keyResults: [],
    ...overrides,
  };
}

describe('okrProgress：关键结果进度（已完成 / 总数）', () => {
  it('没有关键结果 = 0/0（目标保持进行中，不触发提醒）', () => {
    expect(okrProgress(goal('okr_1'))).toEqual({ done: 0, total: 0 });
  });

  it('按 done 统计已完成数', () => {
    expect(
      okrProgress(
        goal('okr_1', {
          keyResults: [kr('a', { done: true }), kr('b'), kr('c', { done: true })],
        }),
      ),
    ).toEqual({ done: 2, total: 3 });
  });
});

describe('sortOkrGoals：createdAt 倒序，同毫秒按 id 倒序', () => {
  it('新建的在前；同 createdAt 时 id 大的在前（与 core okr_goals_order 一致）', () => {
    const sorted = sortOkrGoals([
      goal('okr_b', { createdAt: 5 }),
      goal('okr_c', { createdAt: 9 }),
      goal('okr_a', { createdAt: 5 }),
    ]);
    expect(sorted.map((entry) => entry.id)).toEqual(['okr_c', 'okr_b', 'okr_a']);
  });

  it('不改动入参数组', () => {
    const input = [goal('okr_a', { createdAt: 1 }), goal('okr_b', { createdAt: 2 })];
    const sorted = sortOkrGoals(input);
    expect(sorted).not.toBe(input);
    expect(input.map((entry) => entry.id)).toEqual(['okr_a', 'okr_b']);
  });
});

describe('parseKeyResultLines：新建表单「每行一个关键结果」的拆分', () => {
  it('按行拆分、去首尾空白、丢掉空行', () => {
    expect(parseKeyResultLines('  第一步  \n\n第二步\n\r\n第三步\r\n')).toEqual([
      '第一步',
      '第二步',
      '第三步',
    ]);
  });

  it('空文本 / 只有空白 = 空列表', () => {
    expect(parseKeyResultLines('')).toEqual([]);
    expect(parseKeyResultLines('  \n \n')).toEqual([]);
  });

  it('不拆分行内内容（一行就是一个完整标题）', () => {
    expect(parseKeyResultLines('完成设计、实现与测试')).toEqual(['完成设计、实现与测试']);
  });
});
