import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { TaskView } from '@kepcup/shared';
import { groupProjectTasks, taskAge } from './project-tasks';

/**
 * 项目组「任务」页的分组 / 排序 / 时间档位（project-tasks.ts）：按发起者 Bot
 * 分组、组内时间倒序、成员间按最近任务时间倒序、未知发起者兜底排最后。
 */

function taskView(taskId: string, overrides: Partial<TaskView> = {}): TaskView {
  return {
    taskId,
    botId: 'bot_a',
    conversationId: 'conv_project',
    title: `任务 ${taskId}`,
    state: 'running',
    status: 'running',
    background: false,
    writes: false,
    writeDomains: null,
    claims: [],
    cwdKind: 'workspace',
    queueReason: null,
    awaitingInput: false,
    questionMessageId: null,
    createdAt: 1_000,
    startedAt: 1_000,
    endedAt: null,
    error: null,
    cancelReason: null,
    injects: [],
    lastProgress: null,
    changes: null,
    setup: null,
    continuesTaskId: null,
    continuedByTaskId: null,
    capabilities: [],
    ...overrides,
  };
}

const MEMBERS = [
  { botId: 'bot_a', name: '甲' },
  { botId: 'bot_b', name: '乙' },
];

describe('groupProjectTasks', () => {
  it('按发起者分组，组内时间倒序，成员间按最近任务时间倒序', () => {
    const groups = groupProjectTasks(
      [
        taskView('a_old', { botId: 'bot_a', createdAt: 1_000 }),
        taskView('b_new', { botId: 'bot_b', createdAt: 3_000 }),
        taskView('a_new', { botId: 'bot_a', createdAt: 5_000 }),
        taskView('b_old', { botId: 'bot_b', createdAt: 2_000 }),
      ],
      MEMBERS,
    );
    expect(groups.map((group) => group.botId)).toEqual(['bot_a', 'bot_b']);
    expect(groups.map((group) => group.name)).toEqual(['甲', '乙']);
    expect(groups[0]!.tasks.map((task) => task.taskId)).toEqual(['a_new', 'a_old']);
    expect(groups[1]!.tasks.map((task) => task.taskId)).toEqual(['b_new', 'b_old']);
    expect(groups.map((group) => group.activeCount)).toEqual([2, 2]);
  });

  it('成员顺序按各自最近一条任务的时间；同刻按名字升序', () => {
    const groups = groupProjectTasks(
      [
        taskView('a1', { botId: 'bot_a', createdAt: 1_000 }),
        taskView('b1', { botId: 'bot_b', createdAt: 9_000 }),
      ],
      MEMBERS,
    );
    expect(groups.map((group) => group.botId)).toEqual(['bot_b', 'bot_a']);

    const tied = groupProjectTasks(
      [
        taskView('a1', { botId: 'bot_a', createdAt: 5_000 }),
        taskView('b1', { botId: 'bot_b', createdAt: 5_000 }),
      ],
      MEMBERS,
    );
    // '乙' vs '甲'：localeCompare 由运行环境定序，这里只断「不是按插入顺序碰巧」。
    expect(tied.map((group) => group.tasks[0]!.taskId)).toEqual(['b1', 'a1']);
    expect(new Set(tied.map((group) => group.botId))).toEqual(new Set(['bot_a', 'bot_b']));
    expect(tied[0]!.name!.localeCompare(tied[1]!.name!)).toBeLessThan(0);
  });

  it('无发起者 / 未知成员归兜底组并固定排最后；不改动传入数组', () => {
    const input = [
      taskView('unknown_bot', { botId: 'bot_gone', createdAt: 9_000 }),
      taskView('no_bot', { botId: null, createdAt: 8_000 }),
      taskView('a1', { botId: 'bot_a', createdAt: 1_000 }),
    ];
    const snapshot = input.map((task) => task.taskId);
    const groups = groupProjectTasks(input, MEMBERS);
    // 不在名册里的 Bot 自成一组（名字留空，渲染层回落到通讯录 / botId），
    // 只有「没有发起者」的任务进兜底组，且兜底组固定排最后。
    expect(groups.map((group) => group.botId)).toEqual(['bot_gone', 'bot_a', null]);
    expect(groups[0]!.name).toBeNull();
    expect(groups[2]!.name).toBeNull();
    expect(groups[2]!.tasks.map((task) => task.taskId)).toEqual(['no_bot']);
    // 传入数组顺序不受影响（排序在副本上做）。
    expect(input.map((task) => task.taskId)).toEqual(snapshot);
  });

  it('空列表给出空分组；已结算任务计入总数但不计入进行中', () => {
    expect(groupProjectTasks([], MEMBERS)).toEqual([]);
    const groups = groupProjectTasks(
      [
        taskView('done', { state: 'completed', status: 'completed', createdAt: 2_000 }),
        taskView('live', { state: 'running', createdAt: 1_000 }),
      ],
      MEMBERS,
    );
    expect(groups).toHaveLength(1);
    expect(groups[0]!.tasks.map((task) => task.taskId)).toEqual(['done', 'live']);
    expect(groups[0]!.activeCount).toBe(1);
  });
});

describe('ProjectTasksView 后台标记', () => {
  const SOURCE = readFileSync(new URL('./ProjectTasksView.svelte', import.meta.url), 'utf8');

  it('复用 isBackgroundTask，并用既有 i18n 文案标记后台任务', () => {
    expect(SOURCE).toContain("import { isBackgroundTask } from '../tasks/task-view';");
    const start = SOURCE.indexOf('{#if isBackgroundTask(task)}');
    expect(start).toBeGreaterThan(-1);
    // 标记必须在该条件块内部：只检查字符串存在会漏掉「标记实际无条件渲染」的回归。
    const block = SOURCE.slice(start, SOURCE.indexOf('{/if}', start));
    expect(block).toContain('data-testid="project-task-background"');
    expect(block).toContain('task.backgroundBadge');
    // 悬停解释复用既有说明文案。
    expect(block).toContain("title={t('task.backgroundHint')}");
  });

  it('标记紧跟标题、位于 writes 标记之前（前台行不加额外结构）', () => {
    const title = SOURCE.indexOf('{task.title.length > 0');
    const background = SOURCE.indexOf('data-testid="project-task-background"');
    const writes = SOURCE.indexOf("{t('task.run.writes')}");
    expect(title).toBeGreaterThan(-1);
    expect(background).toBeGreaterThan(title);
    expect(writes).toBeGreaterThan(background);
    // 行内结构只在 background 为真时多一个 span，其余标记保持原样。
    expect(SOURCE).toContain('{#if task.writes}');
  });
});

describe('taskAge', () => {
  const NOW = 10_000_000_000;

  it('1 分钟内「刚刚」，时钟回拨同样按刚刚', () => {
    expect(taskAge(NOW - 1_000, NOW)).toEqual({ kind: 'now' });
    expect(taskAge(NOW - 59_999, NOW)).toEqual({ kind: 'now' });
    expect(taskAge(NOW + 5_000, NOW)).toEqual({ kind: 'now' });
  });

  it('分钟 / 小时 / 天的档位与向下取整', () => {
    expect(taskAge(NOW - 60_000, NOW)).toEqual({ kind: 'relative', unit: 'minute', value: 1 });
    expect(taskAge(NOW - 59 * 60_000, NOW)).toEqual({
      kind: 'relative',
      unit: 'minute',
      value: 59,
    });
    expect(taskAge(NOW - 60 * 60_000, NOW)).toEqual({ kind: 'relative', unit: 'hour', value: 1 });
    expect(taskAge(NOW - 23 * 3_600_000, NOW)).toEqual({
      kind: 'relative',
      unit: 'hour',
      value: 23,
    });
    expect(taskAge(NOW - 24 * 3_600_000, NOW)).toEqual({ kind: 'relative', unit: 'day', value: 1 });
    expect(taskAge(NOW - 6 * 86_400_000, NOW)).toEqual({ kind: 'relative', unit: 'day', value: 6 });
  });

  it('7 天及以上改为显示日期', () => {
    expect(taskAge(NOW - 7 * 86_400_000, NOW)).toEqual({ kind: 'date' });
    expect(taskAge(NOW - 400 * 86_400_000, NOW)).toEqual({ kind: 'date' });
  });
});
