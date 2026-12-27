import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskView } from '@kepcup/shared';

/**
 * 左栏进行中任务台账（`botActiveTasks`）：`tasks.activeByBot` 的入参契约是
 * `z.void()`（无参），客户端多传 `{}` 会被 core 以 INVALID_INPUT 拒绝、徽标
 * 快照永远建不起来且每次聚焦都报错。这里锁住调用形状、失败恢复、单飞合并，
 * 以及「core 就绪 / 重连自动对账」（不再依赖打开右栏）。
 */

const mocks = vi.hoisted(() => {
  const calls: unknown[][] = [];
  const handlers: Record<string, (payload: unknown) => void> = {};
  const responses: unknown[] = [];
  const registrations: string[] = [];
  const core = {
    coreStatus: { status: 'ready' } as { status: string } | null,
    onEvent(event: string, handler: (payload: unknown) => void) {
      registrations.push(event);
      handlers[event] = handler;
      return () => undefined;
    },
    async call(...args: unknown[]) {
      calls.push(args);
      const next = responses.shift();
      if (next instanceof Error) throw next;
      return next ?? { tasks: [] };
    },
  };
  return { core, calls, handlers, responses, registrations };
});

vi.mock('$lib/rpc/client.svelte', () => ({ core: mocks.core }));

const { core, calls, handlers, responses, registrations } = mocks;
const { BotActiveTasksState } = await import('./bot-active-tasks.svelte');

/** 让所有微任务（拉取 → 合并 → finally 补拉）落地。 */
const flush = async (): Promise<void> => {
  await new Promise((resolve) => setTimeout(resolve, 0));
};

const emitCoreStatus = (status: string): void => {
  handlers['core.status']?.({ status });
};

beforeEach(() => {
  calls.length = 0;
  responses.length = 0;
  registrations.length = 0;
  for (const key of Object.keys(handlers)) delete handlers[key];
  core.coreStatus = { status: 'ready' };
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

  it('start 幂等：重复调用不重复订阅、也不额外多拉一次', async () => {
    responses.push({ tasks: [] });
    const state = new BotActiveTasksState();
    state.start();
    state.start();
    await flush();
    expect(registrations).toEqual(['task.updated', 'core.status']);
    expect(calls).toHaveLength(1);
  });

  it('core 未就绪时 start 不发请求，core.status 变 ready 后自动建快照（不依赖右栏）', async () => {
    core.coreStatus = null;
    responses.push({ tasks: [{ taskId: 't1', botId: 'b1' }] });
    const state = new BotActiveTasksState();
    state.start();
    expect(calls).toEqual([]);

    emitCoreStatus('starting');
    await flush();
    expect(calls).toEqual([]);

    emitCoreStatus('ready');
    await flush();
    expect(calls).toEqual([['tasks.activeByBot']]);
    expect(state.countFor('b1')).toBe(1);
  });

  it('拉取失败后，core.status 再次 ready（重连）会重新对账', async () => {
    responses.push(new Error('not connected'));
    const state = new BotActiveTasksState();
    state.start();
    await flush();
    expect(calls).toHaveLength(1);
    expect(state.countFor('b1')).toBe(0);

    responses.push({ tasks: [{ taskId: 't1', botId: 'b1' }] });
    emitCoreStatus('ready');
    await flush();
    expect(calls).toHaveLength(2);
    expect(state.countFor('b1')).toBe(1);
  });

  it('就绪后断开重连：再次 ready 会重拉并对账（断线期间结束的任务不再计数）', async () => {
    responses.push({ tasks: [{ taskId: 't1', botId: 'b1' }] });
    const state = new BotActiveTasksState();
    state.start();
    await flush();
    expect(state.countFor('b1')).toBe(1);

    // 断线期间任务结束，重连后的快照里没有它。
    responses.push({ tasks: [] });
    emitCoreStatus('ready');
    await flush();
    expect(calls).toHaveLength(2);
    expect(state.countFor('b1')).toBe(0);
  });

  it('ready 到达时已有在途拉取（可能发在旧连接上）：落地后再补拉一次', async () => {
    let release!: (value: unknown) => void;
    const pending = new Promise((resolve) => {
      release = resolve;
    });
    responses.push(pending);
    const state = new BotActiveTasksState();
    state.start();
    expect(calls).toHaveLength(1);

    emitCoreStatus('ready');
    await flush();
    expect(calls).toHaveLength(1);

    responses.push({ tasks: [{ taskId: 't1', botId: 'b1' }] });
    release({ tasks: [] });
    await flush();
    expect(calls).toHaveLength(2);
    expect(state.countFor('b1')).toBe(1);
  });

  it('在途拉取被拒（旧连接关闭）后，排队的 ready 补拉生效且旧结果不写入', async () => {
    let reject!: (reason: unknown) => void;
    const pending = new Promise((_, fail) => {
      reject = fail;
    });
    responses.push(pending);
    const state = new BotActiveTasksState();
    state.start();
    emitCoreStatus('ready');
    await flush();

    // 旧连接上的第一次拉取被拒（端口关闭），排队的补拉紧接落地。
    responses.push({ tasks: [{ taskId: 't1', botId: 'b1' }] });
    reject(new Error('port closed'));
    await flush();
    expect(calls).toHaveLength(2);
    expect(state.countFor('b1')).toBe(1);
  });
});
