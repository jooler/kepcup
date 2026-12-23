import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskView } from '@kepcup/shared';

/**
 * 左栏进行中任务台账（`botActiveTasks`）：`tasks.activeByBot` 的入参契约是
 * `z.void()`（无参），客户端多传 `{}` 会被 core 以 INVALID_INPUT 拒绝、徽标
 * 快照永远建不起来且每次聚焦都报错。这里锁住调用形状、失败恢复与单飞合并。
 */

const { calls, handlers, responses } = vi.hoisted(() => ({
  calls: [] as unknown[][],
  handlers: {} as Record<string, (payload: unknown) => void>,
  responses: [] as unknown[],
}));

vi.mock('$lib/rpc/client.svelte', () => ({
  core: {
    coreStatus: { status: 'ready' },
    onEvent: (event: string, handler: (payload: unknown) => void) => {
      handlers[event] = handler;
      return () => undefined;
    },
    call: async (...args: unknown[]) => {
      calls.push(args);
      const next = responses.shift();
      if (next instanceof Error) throw next;
      return next ?? { tasks: [] };
    },
  },
}));

const { BotActiveTasksState } = await import('./bot-active-tasks.svelte');

beforeEach(() => {
  calls.length = 0;
  responses.length = 0;
  for (const key of Object.keys(handlers)) delete handlers[key];
});

describe('BotActiveTasksState', () => {
  it('refresh 以无参调用 tasks.activeByBot，并按快照计数（后台任务不计）', async () => {
    responses.push({
      tasks: [
        { taskId: 't1', botId: 'b1' },
        { taskId: 't2', botId: 'b1' },
        { taskId: 'bg', botId: 'b2', background: true },
      ],
    });
    const state = new BotActiveTasksState();
    await state.refresh();

    // 关键：只有一个参数，不能是 `('tasks.activeByBot', {})`。
    expect(calls).toEqual([['tasks.activeByBot']]);
    expect(state.countFor('b1')).toBe(2);
    expect(state.countFor('b2')).toBe(0);
  });

  it('并发触发共享同一次在途拉取（单飞，不重叠堆积）', async () => {
    let release!: (value: unknown) => void;
    const pending = new Promise((resolve) => {
      release = resolve;
    });
    responses.push(pending);
    const state = new BotActiveTasksState();

    const first = state.refresh();
    const second = state.refresh();
    expect(second).toBe(first);
    expect(calls).toEqual([['tasks.activeByBot']]);

    release({ tasks: [{ taskId: 't1', botId: 'b1' }] });
    await Promise.all([first, second]);
    expect(state.countFor('b1')).toBe(1);
    expect(calls).toHaveLength(1);

    // 落地后可再次拉取。
    responses.push({ tasks: [] });
    await state.refresh();
    expect(calls).toHaveLength(2);
    expect(state.countFor('b1')).toBe(0);
  });

  it('拉取失败不抛错、保持当前计数，且不会卡死在途状态', async () => {
    responses.push(new Error('Invalid input for tasks.activeByBot'));
    const state = new BotActiveTasksState();
    await expect(state.refresh()).resolves.toBeUndefined();
    expect(state.countFor('b1')).toBe(0);

    responses.push({ tasks: [{ taskId: 't1', botId: 'b1' }] });
    await state.refresh();
    expect(state.countFor('b1')).toBe(1);
    expect(calls).toHaveLength(2);
  });

  it('start 订阅 task.updated 增量，并先建一次快照', async () => {
    responses.push({ tasks: [{ taskId: 't1', botId: 'b1' }] });
    const state = new BotActiveTasksState();
    state.start();
    await state.refresh(); // 与 start 内的在途刷新合流
    expect(calls).toEqual([['tasks.activeByBot']]);
    expect(state.countFor('b1')).toBe(1);

    const task = (taskId: string, botId: string, taskState: string): TaskView =>
      ({
        taskId,
        botId,
        conversationId: 'c1',
        title: '任务',
        state: taskState,
        status: taskState,
        background: false,
      }) as TaskView;

    handlers['task.updated']?.({ task: task('t2', 'b2', 'running') });
    expect(state.countFor('b2')).toBe(1);
    handlers['task.updated']?.({ task: task('t2', 'b2', 'completed') });
    expect(state.countFor('b2')).toBe(0);
    expect(state.countFor('b1')).toBe(1);
  });
});
