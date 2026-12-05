import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Message, Run, TaskEventContent, TaskView } from '@kepcup/shared';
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
import { TaskClaimRegistry } from '../../src/workdir/claims.js';
import type { RunIdentity } from '../../src/agent/types.js';
import { createSqliteDatabase } from '@kepcup/core';

/**
 * 结算与收尾解耦（收尾时序缺陷）：最后一条 LLM 消息返回后，终态 / 状态推送 /
 * 唤醒必须在**同一时间点**落地，不能被子代理收尾（≤10s）与影子快照
 * （libgit2 index.addAll，O(文件数)，同 workdir 串行）挡住——那两段只挡尾段
 * （claim 释放 / 临时气泡清理 / 队列 pump）。
 *
 * 三个面：
 * 1. TaskHost 的两段结算契约（settleVisible / settleTail）；
 * 2. 尾段失败不影响终态与唤醒；
 * 3. 真编排链路：releaseRun（影子快照）被调用的那一刻，任务必须已是 completed。
 */

const stacks: TestStack[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const stack of stacks.splice(0)) {
    stack.llm.releaseAll();
    await stack.cleanup();
  }
});

async function start(options: Parameters<typeof createTestStack>[0] = {}): Promise<TestStack> {
  const stack = await createTestStack(options);
  stacks.push(stack);
  return stack;
}

function domain(stack: TestStack) {
  return stack.core.services.domain!;
}

function tasksOf(stack: TestStack) {
  return stack.core.services.orchestrator!.tasks;
}

function runOf(stack: TestStack, id: string): Promise<Run | null> {
  return domain(stack).runs.get(id);
}

async function entries(stack: TestStack, taskId: string): Promise<TaskEventContent[]> {
  return (await domain(stack).messages.taskEvents(taskId)).map(
    (m) => m.content as TaskEventContent,
  );
}

function turnIdentity(botId: string, conversationId: string, runId = 'run_turn_1'): RunIdentity {
  return { runId, botId, conversationId, loopType: 'turn' };
}

const quietLogger = { info() {}, warn() {}, error() {}, debug() {} } as never;

const isTaskRequest = (marker: string) => (req: MockChatRequest) =>
  req.lastUserText().includes('<task_brief') && req.lastUserText().includes(marker);
const isWakeRequest = (req: MockChatRequest) =>
  req.lastUserText().includes('<trigger reason="task"');

/**
 * A TaskHost over the test core's real domain services whose executions are
 * driven by hand (`controls`) and whose visible effects are recorded.
 */
function handDrivenHost(
  stack: TestStack,
  overrides: { claims?: unknown; wake?: (entry: Message) => void } = {},
) {
  const d = domain(stack);
  const controls = new Map<string, TaskRunControl>();
  const woken: Message[] = [];
  const published: TaskView[] = [];
  const claims = new TaskClaimRegistry();
  const host = new TaskHost({
    db: createSqliteDatabase(stack.core.services.mainDb!),
    runs: d.runs,
    messages: d.messages,
    conversations: d.conversations,
    bots: d.bots,
    clock: { now: () => Date.now() },
    logger: quietLogger,
    timeZone: 'UTC',
    // 一项任务一个名额：第二个任务停在 queued，尾段放行才启动。
    limits: { global: 1 },
    renderOptions: async (selfBotId, _messages) => ({
      selfBotId,
      timeZone: 'UTC',
      botNames: new Map(),
    }),
    publishRunStatus: () => {},
    publishTask: (view) => published.push(view),
    execute: (task, control) => {
      controls.set(task.id, control);
    },
    wake: async (_botId, _conversationId, entry) => {
      woken.push(entry);
      overrides.wake?.(entry);
    },
    resolveCwd: async () => path.join(tmpdir(), 'tasks-settle-phases-ws'),
    onSettled: async () => {},
    releaseExecution: () => {},
    recordVisibleMessage: () => {},
    claims: (overrides.claims ?? claims) as TaskClaimRegistry,
  });
  return { host, controls, woken, published, claims };
}

describe('TaskHost: 结算两段（可见 / 尾段）', () => {
  it('settleVisible 立刻落地终态、task.updated 与唤醒；尾段才释放 claim 并欠账清零', async () => {
    const stack = await start();
    const bot = await makeBot(stack.core, '甲');
    const conv = await openDirect(stack.core, bot.id);
    const { host, controls, woken, published, claims } = handDrivenHost(stack);

    const { taskId } = await host.start(turnIdentity(bot.id, conv.id), {
      title: 'T',
      instruction: '做点事',
      sourceMessageIds: [],
      writes: false,
    });
    await waitFor(() => (controls.has(taskId) ? true : null), { label: '任务启动' });
    claims.set({ taskId, paths: ['src/a.ts'], reason: '改文件', since: Date.now() } as never);

    const visible = await host.settleVisible(taskId, { status: 'completed', resultText: 'RESULT' });
    expect(visible.tail).toBe(true);
    // 可见部分：终态行 + 终态条目 + task.updated + 唤醒，claim 同步作废。
    expect((await runOf(stack, taskId))?.status).toBe('completed');
    expect((await entries(stack, taskId)).at(-1)?.phase).toBe('result');
    expect(published.some((view) => view.status === 'completed')).toBe(true);
    expect(woken.map((entry) => entry.taskId)).toEqual([taskId]);
    expect(claims.entryOf(taskId)).toBeNull();

    await host.settleTail(taskId);
    // 幂等：可见部分再走一次不重复唤醒、也不再欠尾段。
    const again = await host.settleVisible(taskId, { status: 'completed', resultText: 'RESULT' });
    expect(again.tail).toBe(false);
    expect(woken).toHaveLength(1);

    controls.get(taskId)?.finish();
  });

  it('尾段失败不影响终态：临时气泡清理抛错只告警，任务仍 completed、唤醒不重复', async () => {
    const stack = await start();
    const bot = await makeBot(stack.core, '甲');
    const conv = await openDirect(stack.core, bot.id);
    const { host, controls, woken } = handDrivenHost(stack);
    vi.spyOn(domain(stack).messages, 'purgeTaskInterim').mockImplementation(() => {
      throw new Error('purge boom');
    });

    const { taskId } = await host.start(turnIdentity(bot.id, conv.id), {
      title: 'T',
      instruction: '做点事',
      sourceMessageIds: [],
      writes: false,
    });
    await waitFor(() => (controls.has(taskId) ? true : null), { label: '任务启动' });

    expect((await host.settleVisible(taskId, { status: 'completed', resultText: 'R' })).tail).toBe(
      true,
    );
    await expect(host.settleTail(taskId)).resolves.toBeUndefined();
    expect((await runOf(stack, taskId))?.status).toBe('completed');
    expect(woken).toHaveLength(1);

    controls.get(taskId)?.finish();
  });
});

describe('编排：可见结算先于影子快照', () => {
  it('releaseRun（影子快照）被调用时，任务已经是 completed', async () => {
    const stack = await start();
    const bot = await makeBot(stack.core, '甲');
    const conv = await openDirect(stack.core, bot.id);
    const runtime = stack.core.services.workdirRuntime!;
    const original = runtime.releaseRun.bind(runtime);
    const seen: Array<[string, string | null]> = [];
    vi.spyOn(runtime, 'releaseRun').mockImplementation(async (runId, writes) => {
      seen.push([runId, (await runOf(stack, runId))?.status ?? null]);
      return original(runId, writes);
    });

    stack.llm.script('mock-main', [
      step().expect(isTaskRequest('TASK-ORDER')).replyText('RESULT-ORDER'),
      step().expect(isWakeRequest).replyText('任务完成'),
    ]);
    const { taskId } = await tasksOf(stack).start(turnIdentity(bot.id, conv.id), {
      title: 'T',
      instruction: 'TASK-ORDER 做点事',
      sourceMessageIds: [],
      writes: false,
    });
    await waitFor(
      async () => ((await runOf(stack, taskId))?.status === 'completed' ? true : null),
      {
        label: '任务完成',
        timeoutMs: 20_000,
      },
    );

    const calls = seen.filter(([runId]) => runId === taskId);
    expect(calls.length).toBeGreaterThan(0);
    // 回归护栏：结算排在收尾之前时，这里会是 'running'（旧时序）。
    expect(calls.every(([, status]) => status === 'completed')).toBe(true);
  });

  it('收尾失败（快照抛错）不影响终态与唤醒', async () => {
    const stack = await start();
    const bot = await makeBot(stack.core, '甲');
    const conv = await openDirect(stack.core, bot.id);
    const runtime = stack.core.services.workdirRuntime!;
    const original = runtime.releaseRun.bind(runtime);
    vi.spyOn(runtime, 'releaseRun').mockImplementation(async (runId, writes) => {
      if ((await runOf(stack, runId))?.loopType === 'task') throw new Error('snapshot boom');
      return original(runId, writes);
    });

    stack.llm.script('mock-main', [
      step().expect(isTaskRequest('TASK-BOOM')).replyText('RESULT-BOOM'),
      step().expect(isWakeRequest).replyText('任务完成'),
    ]);
    const { taskId } = await tasksOf(stack).start(turnIdentity(bot.id, conv.id), {
      title: 'T',
      instruction: 'TASK-BOOM 做点事',
      sourceMessageIds: [],
      writes: false,
    });
    await waitFor(
      async () => ((await runOf(stack, taskId))?.status === 'completed' ? true : null),
      {
        label: '任务完成（收尾失败不影响）',
        timeoutMs: 20_000,
      },
    );
    // 唤醒已投递：唤醒轮真的跑起来了。
    await waitFor(() => (stack.llm.requestsFor('mock-main').some(isWakeRequest) ? true : null), {
      label: '唤醒投递',
      timeoutMs: 20_000,
    });
    expect((await runOf(stack, taskId))?.status).toBe('completed');
    expect((await entries(stack, taskId)).at(-1)?.phase).toBe('result');
  });
});
