import { afterEach, describe, expect, it } from 'vitest';
import {
  createTestStack,
  makeBot,
  openDirect,
  step,
  waitFor,
  type MockChatRequest,
  type TestStack,
} from '@kepcup/testkit';
import { TaskHost, type TaskRunControl } from '../../src/dispatch/tasks.js';
import type { RunIdentity } from '../../src/agent/types.js';

/**
 * 任务并发上限改为设置项（设置 → 通用 → 任务并发上限，条目 general.task-concurrency）：
 * TaskHost 每次并发判定现读设置、越界 / 0 / 非数字夹取或回退；设置改动后立即重算队列。
 */

const quietLogger = { info() {}, warn() {}, error() {}, debug() {} } as never;
const stacks: TestStack[] = [];

afterEach(async () => {
  for (const stack of stacks.splice(0)) {
    stack.llm.releaseAll();
    await stack.cleanup();
  }
});

async function startStack(): Promise<TestStack> {
  const stack = await createTestStack();
  stacks.push(stack);
  return stack;
}

function domain(stack: TestStack) {
  return stack.core.services.domain!;
}

function turnIdentity(botId: string, conversationId: string, runId = 'run_turn_1'): RunIdentity {
  return { runId, botId, conversationId, loopType: 'turn' };
}

const input = (title = 't') => ({
  title,
  instruction: title,
  sourceMessageIds: [] as string[],
  writes: false,
});

/** A launched task's row leaves `queued` when its engine run attaches. */
async function running(d: ReturnType<typeof domain>, taskId: string) {
  await d.runs.update(taskId, { status: 'running' });
}

interface LiveLimits {
  current: { global: number; perConversation: number };
  fail?: boolean;
}

/** TaskHost over the real domain services with hand-driven executions and live concurrency settings. */
function handDrivenHost(stack: TestStack, live: LiveLimits, limits?: { perConversation?: number }) {
  const d = domain(stack);
  const clock = { t: 1_000_000, now: () => clock.t };
  const controls = new Map<string, TaskRunControl>();
  const host = new TaskHost({
    db: stack.core.services.mainDb!,
    runs: d.runs,
    messages: d.messages,
    conversations: d.conversations,
    bots: d.bots,
    clock,
    logger: quietLogger,
    timeZone: 'UTC',
    taskConcurrencyLimits: async () => {
      if (live.fail === true) throw new Error('settings unavailable');
      return live.current;
    },
    renderOptions: async (selfBotId) => ({
      selfBotId,
      timeZone: 'UTC',
      botNames: new Map(),
    }),
    publishRunStatus: () => {},
    execute: (task, control) => {
      controls.set(task.id, control);
    },
    wake: async () => {},
    resolveCwd: async () => '/repo/project',
    onSettled: async () => {},
    releaseExecution: () => {},
    recordVisibleMessage: () => {},
    ...(limits?.perConversation !== undefined
      ? { limits: { perConversation: limits.perConversation } }
      : {}),
  });
  return { host, controls, d };
}

describe('TaskHost live task concurrency limits (general.task-concurrency)', () => {
  it('reads the global limit live and starts queued tasks after raising it', async () => {
    const stack = await startStack();
    const bot = await makeBot(stack.core, '小艾');
    const conv = await openDirect(stack.core, bot.id);
    const identity = turnIdentity(bot.id, conv.id);
    const live: LiveLimits = { current: { global: 1, perConversation: 6 } };
    const { host, controls, d } = handDrivenHost(stack, live);

    const first = await host.start(identity, input());
    await running(d, first.taskId);
    const second = await host.start(identity, input());
    expect(second.state).toBe('submitted');
    expect(second.queueReason).toContain('全局 1/1');
    expect(controls.has(second.taskId)).toBe(false);
    expect((await d.runs.get(second.taskId))?.status).toBe('queued');

    // 调大全局上限并刷新队列：已排队的任务立刻启动，不等 sweep。
    live.current = { global: 2, perConversation: 6 };
    await host.refreshConcurrencyLimits();
    expect(controls.has(second.taskId)).toBe(true);
  });

  it('uses the per-conversation limit for the queue reason denominator', async () => {
    const stack = await startStack();
    const bot = await makeBot(stack.core, '小艾');
    const conv = await openDirect(stack.core, bot.id);
    const identity = turnIdentity(bot.id, conv.id);
    const { host, controls, d } = handDrivenHost(stack, {
      current: { global: 8, perConversation: 1 },
    });
    const first = await host.start(identity, input());
    await running(d, first.taskId);
    const second = await host.start(identity, input());
    expect(second.state).toBe('submitted');
    expect(second.queueReason).toContain('本对话 1/1');
    expect(controls.has(second.taskId)).toBe(false);
  });

  it('clamps 0 and falls back to fixed limits for NaN or lookup failures', async () => {
    const stack = await startStack();
    const bot = await makeBot(stack.core, '小艾');
    const conv = await openDirect(stack.core, bot.id);
    const identity = turnIdentity(bot.id, conv.id);
    // 全局 0 夹到 1（不会让队列永远卡死）；本对话 NaN 回退固定值。
    const live: LiveLimits = { current: { global: 0, perConversation: Number.NaN } };
    const { host, d } = handDrivenHost(stack, live, { perConversation: 6 });
    const first = await host.start(identity, input());
    await running(d, first.taskId);
    const second = await host.start(identity, input());
    expect(second.state).toBe('submitted');
    expect(second.queueReason).toContain('全局 1/1');
  });

  it('falls back to fixed limits when reading settings fails', async () => {
    const stack = await startStack();
    const bot = await makeBot(stack.core, '小艾');
    const conv = await openDirect(stack.core, bot.id);
    const identity = turnIdentity(bot.id, conv.id);
    const live: LiveLimits = { current: { global: 8, perConversation: 6 }, fail: true };
    const { host, d } = handDrivenHost(stack, live, { perConversation: 1 });
    const first = await host.start(identity, input());
    await running(d, first.taskId);
    const second = await host.start(identity, input());
    expect(second.state).toBe('submitted');
    expect(second.queueReason).toContain('本对话 1/1');
  });

  it('clamps negative limits to 1', async () => {
    const stack = await startStack();
    const bot = await makeBot(stack.core, '小艾');
    const conv = await openDirect(stack.core, bot.id);
    const identity = turnIdentity(bot.id, conv.id);
    const { host, d } = handDrivenHost(stack, {
      current: { global: -5, perConversation: 6 },
    });
    const first = await host.start(identity, input('n1'));
    await running(d, first.taskId);
    const second = await host.start(identity, input('n2'));
    expect(second.state).toBe('submitted');
    expect(second.queueReason).toContain('全局 1/1');
  });

  it('lowering the limit below running tasks keeps them alive and still queues new ones', async () => {
    const stack = await startStack();
    const bot = await makeBot(stack.core, '小艾');
    const conv = await openDirect(stack.core, bot.id);
    const identity = turnIdentity(bot.id, conv.id);
    const live: LiveLimits = { current: { global: 3, perConversation: 6 } };
    const { host, controls, d } = handDrivenHost(stack, live);
    const runningIds: string[] = [];
    for (const title of ['l1', 'l2', 'l3']) {
      const started = await host.start(identity, input(title));
      await running(d, started.taskId);
      runningIds.push(started.taskId);
    }
    const fourth = await host.start(identity, input('l4'));
    expect(fourth.state).toBe('submitted');
    expect(fourth.queueReason).toContain('全局 3/3');

    // 降到 2：运行中的 3 个任务不被误杀，排在队里的不新起，排队原因按新上限算。
    live.current = { global: 2, perConversation: 6 };
    await host.refreshConcurrencyLimits();
    for (const id of runningIds) {
      expect(controls.has(id)).toBe(true);
      expect((await d.runs.get(id))?.status).toBe('running');
    }
    expect(controls.has(fourth.taskId)).toBe(false);
    expect((await d.runs.get(fourth.taskId))?.status).toBe('queued');
    // 另一来源轮再派一个：仍按新上限排队，原因是「全局 3/2」。
    const fifth = await host.start(turnIdentity(bot.id, conv.id, 'run_turn_2'), input('l5'));
    expect(fifth.state).toBe('submitted');
    expect(fifth.queueReason).toContain('全局 3/2');
  });
});

const isTaskRequest = (marker: string) => (req: MockChatRequest) =>
  req.lastUserText().includes('<task_brief') && req.lastUserText().includes(marker);

function waitRun(stack: TestStack, id: string, statuses: string[], label: string) {
  return waitFor(
    async () => {
      const run = await domain(stack).runs.get(id);
      return run !== null && statuses.includes(run.status) ? run : null;
    },
    { label, timeoutMs: 15_000 },
  );
}

describe('settings → general.task-concurrency hot reload', () => {
  it('settings.update merges the partial patch and immediately starts the queued task', async () => {
    const stack = await startStack();
    const { core, llm } = stack;
    const bot = await makeBot(core, '小艾');
    const conv = await openDirect(core, bot.id);
    const host = stack.core.services.orchestrator!.tasks;

    const held1 = step().expect(isTaskRequest('CONC-1')).hold().replyToolCall('skip_reply', {
      reason: 'done',
    });
    const held2 = step().expect(isTaskRequest('CONC-2')).hold().replyToolCall('skip_reply', {
      reason: 'done',
    });
    llm.script('mock-main', [held1, held2]);
    await core.rpc.call('settings.update', {
      taskConcurrency: { global: 1, perConversation: 6 },
      providerConcurrency: { default: 4, 'custom:mock': 8 },
    });
    const fetched = (await core.rpc.call('settings.get')) as {
      taskConcurrency: { global: number; perConversation: number };
    };
    expect(fetched.taskConcurrency).toEqual({ global: 1, perConversation: 6 });

    const identity = turnIdentity(bot.id, conv.id, 'run_turn_conc');
    const base = { sourceMessageIds: [], writes: false };
    const first = await host.start(identity, { ...base, title: 'c1', instruction: 'CONC-1' });
    await waitRun(stack, first.taskId, ['running'], 'first task running');
    const second = await host.start(identity, { ...base, title: 'c2', instruction: 'CONC-2' });
    expect(second.state).toBe('submitted');
    expect(second.queueReason).toContain('全局 1/1');
    expect((await domain(stack).runs.get(second.taskId))?.status).toBe('queued');

    // 只改全局上限：本对话上限按部分 patch 保留为 6；settings.changed 立刻唤醒队列。
    const updated = (await core.rpc.call('settings.update', {
      taskConcurrency: { global: 2 },
    })) as { taskConcurrency: { global: number; perConversation: number } };
    expect(updated.taskConcurrency).toEqual({ global: 2, perConversation: 6 });
    await waitRun(
      stack,
      second.taskId,
      ['running', 'completed'],
      'queued task started after raising limit',
    );
    llm.releaseAll();
    await waitRun(stack, first.taskId, ['completed'], 'first task completed');
    await waitRun(stack, second.taskId, ['completed'], 'second task completed');
  }, 30_000);

  it('settings.items.apply writes the item and immediately starts the queued task', async () => {
    const stack = await startStack();
    const { core, llm } = stack;
    const bot = await makeBot(core, '小艾');
    const conv = await openDirect(core, bot.id);
    const host = stack.core.services.orchestrator!.tasks;

    const held1 = step().expect(isTaskRequest('APPLY-1')).hold().replyToolCall('skip_reply', {
      reason: 'done',
    });
    const held2 = step().expect(isTaskRequest('APPLY-2')).hold().replyToolCall('skip_reply', {
      reason: 'done',
    });
    llm.script('mock-main', [held1, held2]);
    const applied = (await core.rpc.call('settings.items.apply', {
      itemId: 'general.task-concurrency',
      values: { global: 1, perConversation: 6 },
      expected: null,
    })) as { status: string; values: Record<string, unknown> };
    expect(applied.status).toBe('applied');
    expect(applied.values).toMatchObject({ global: 1, perConversation: 6 });

    const identity = turnIdentity(bot.id, conv.id, 'run_turn_apply');
    const base = { sourceMessageIds: [], writes: false };
    const first = await host.start(identity, { ...base, title: 'a1', instruction: 'APPLY-1' });
    await waitRun(stack, first.taskId, ['running'], 'first task running');
    const second = await host.start(identity, { ...base, title: 'a2', instruction: 'APPLY-2' });
    expect(second.state).toBe('submitted');
    expect(second.queueReason).toContain('全局 1/1');
    expect((await domain(stack).runs.get(second.taskId))?.status).toBe('queued');

    // 经设置条目的写入路径调大上限：同样立即唤醒队列（部分 patch 保留本对话上限）。
    const raised = (await core.rpc.call('settings.items.apply', {
      itemId: 'general.task-concurrency',
      values: { global: 2 },
      expected: null,
    })) as { status: string; values: Record<string, unknown> };
    expect(raised.status).toBe('applied');
    expect(raised.values).toMatchObject({ global: 2, perConversation: 6 });
    await waitRun(
      stack,
      second.taskId,
      ['running', 'completed'],
      'queued task started after items.apply',
    );
    llm.releaseAll();
    await waitRun(stack, first.taskId, ['completed'], 'first task completed');
    await waitRun(stack, second.taskId, ['completed'], 'second task completed');
  }, 30_000);
});

describe('codemode worker pool follows general.task-concurrency', () => {
  const original = process.env.PI_CODEMODE_MAX_WORKERS;
  afterEach(() => {
    if (original === undefined) delete process.env.PI_CODEMODE_MAX_WORKERS;
    else process.env.PI_CODEMODE_MAX_WORKERS = original;
  });

  it('initialises from the setting and syncs the env when not explicitly set', async () => {
    delete process.env.PI_CODEMODE_MAX_WORKERS;
    const stack = await startStack();
    expect(process.env.PI_CODEMODE_MAX_WORKERS).toBe('8');
    await stack.core.rpc.call('settings.update', { taskConcurrency: { global: 12 } });
    await waitFor(async () => (process.env.PI_CODEMODE_MAX_WORKERS === '12' ? true : null), {
      label: 'codemode worker env synced to the raised limit',
    });
  });

  it('keeps an explicitly provided env value untouched', async () => {
    delete process.env.PI_CODEMODE_MAX_WORKERS;
    const stack = await createTestStack({ env: { PI_CODEMODE_MAX_WORKERS: '3' } });
    stacks.push(stack);
    expect(process.env.PI_CODEMODE_MAX_WORKERS).toBe('3');
    await stack.core.rpc.call('settings.update', { taskConcurrency: { global: 12 } });
    const updated = (await stack.core.rpc.call('settings.get')) as {
      taskConcurrency: { global: number };
    };
    expect(updated.taskConcurrency.global).toBe(12);
    // 等后台的 settings.changed 处理跑完，env 仍保持显式值。
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(process.env.PI_CODEMODE_MAX_WORKERS).toBe('3');
  });
});
