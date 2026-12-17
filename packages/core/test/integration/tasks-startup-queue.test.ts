import { describe, expect, it } from 'vitest';
import type { TaskEventContent } from '@kepcup/shared';
import { createTestStack, makeBot, openDirect, waitFor, type TestStack } from '@kepcup/testkit';
import { TaskHost, type TaskRunControl } from '../../src/dispatch/tasks.js';
import type { RunIdentity } from '../../src/agent/types.js';

/**
 * D123 ③ 独立审查修复：任务读到的「启动前排队时长与原因」。上报的原因必须是
 * 排队时间里实际等得最久的那一个（执行器顺序报「等写入租约」→「等模型并发
 * 额度」，最后一条几乎总是通用额度），并且不能把任务自己算成阻塞者。
 */

const quietLogger = { info() {}, warn() {}, error() {}, debug() {} } as never;

function domain(stack: TestStack) {
  return stack.core.services.domain!;
}

function turnIdentity(botId: string, conversationId: string): RunIdentity {
  return { runId: 'run_turn_1', botId, conversationId, loopType: 'turn' };
}

/**
 * A TaskHost over the test core's real domain services whose executions are
 * driven by hand, on an injectable clock.
 */
function handDrivenHost(stack: TestStack, limits?: { perConversation?: number }) {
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
    renderOptions: async (selfBotId, _messages) => ({
      selfBotId,
      timeZone: 'UTC',
      botNames: new Map(),
    }),
    publishRunStatus: () => {},
    execute: (task, control) => {
      controls.set(task.id, control);
    },
    wake: async () => {},
    // D154: distinguish the bot's home from the workdir root. These queue
    // tests declare write domains, which require a workdir cwd.
    resolveCwd: async (_botId, _conversationId, requested) =>
      requested === 'home' ? '/home/bot' : '/repo/project',
    onSettled: async () => {},
    releaseExecution: () => {},
    recordVisibleMessage: () => {},
    ...(limits?.perConversation !== undefined
      ? { limits: { perConversation: limits.perConversation } }
      : {}),
  });
  return { host, controls, clock, d };
}

const input = (writes: boolean | string[] = false) => ({
  title: 't',
  instruction: 'i',
  sourceMessageIds: [] as string[],
  ...(writes === false ? { writes: false } : { writes }),
});

/** A launched task's row leaves `queued` when its engine run attaches. */
async function running(d: ReturnType<typeof domain>, taskId: string) {
  await d.runs.update(taskId, { status: 'running' });
}

const taskEvents = async (stack: TestStack, taskId: string) =>
  (await domain(stack).messages.taskEvents(taskId)).map(
    (message) => message.content as TaskEventContent,
  );

describe('D123 ③: the startup queue a task reads about itself', () => {
  it('reports the reason it waited longest on, not the last one before the run', async () => {
    const stack = await createTestStack();
    try {
      const bot = await makeBot(stack.core, '小艾');
      const conv = await openDirect(stack.core, bot.id);
      const identity = turnIdentity(bot.id, conv.id);
      const { host, controls, clock, d } = handDrivenHost(stack);
      const started = await host.start(identity, input(true));
      await running(d, started.taskId);
      const control = controls.get(started.taskId)!;
      // The executor reports the lease first, then the provider slot.
      control.waiting('等写入租约');
      clock.t += 247_000;
      control.waiting('等模型并发额度');
      clock.t += 4_000;
      control.waiting(null);

      const self = (await host.list(identity)).find((task) => task.taskId === started.taskId)!;
      expect(self.startupQueueMs).toBe(251_000);
      expect(self.startupQueueReason).toBe('等写入租约');
      // A task is never its own blocker: it must not name itself as the holder.
      expect(self.startupQueueReason).not.toContain(started.taskId);
    } finally {
      await stack.cleanup();
    }
  });

  it('keeps the submit-time reason (no publisher wired) and names the real limit', async () => {
    const stack = await createTestStack();
    try {
      const bot = await makeBot(stack.core, '小艾');
      const conv = await openDirect(stack.core, bot.id);
      const identity = turnIdentity(bot.id, conv.id);
      // D140-1: write domains no longer queue at the task layer — the
      // per-conversation cap (1 here) is the submit-time blocker left.
      const { host, controls, clock, d } = handDrivenHost(stack, { perConversation: 1 });
      const first = await host.start(identity, input(['apps/**']));
      await running(d, first.taskId);
      const firstControl = controls.get(first.taskId)!;
      // The first task holds the conversation slot while the second queues...
      const queued = await host.start(identity, input(['apps/**']));
      expect(queued.state).toBe('submitted');
      expect(queued.queueReason).toContain('本对话 1/1');
      expect((await taskEvents(stack, queued.taskId)).length).toBeGreaterThan(0);
      // ...for a minute, then the slot frees.
      clock.t += 60_000;
      firstControl.finish();
      await waitFor(() => (controls.has(queued.taskId) ? true : null), {
        label: 'queued task launched after the slot frees',
      });
      const secondControl = controls.get(queued.taskId)!;
      await running(d, queued.taskId);
      // The lease hands over at once: the queue is the submit-time wait.
      secondControl.waiting('等写入租约');
      clock.t += 300;
      secondControl.waiting(null);

      const self = (await host.list(identity)).find((task) => task.taskId === queued.taskId)!;
      expect(self.startupQueueMs).toBe(60_300);
      expect(self.startupQueueReason).toBe('等并发额度（本对话 1/1）');
    } finally {
      await stack.cleanup();
    }
  });

  it('stays silent for a handover under a second', async () => {
    const stack = await createTestStack();
    try {
      const bot = await makeBot(stack.core, '小艾');
      const conv = await openDirect(stack.core, bot.id);
      const identity = turnIdentity(bot.id, conv.id);
      const { host, controls, clock, d } = handDrivenHost(stack);
      const started = await host.start(identity, input(true));
      await running(d, started.taskId);
      const control = controls.get(started.taskId)!;
      control.waiting('等写入租约');
      clock.t += 400;
      control.waiting(null);

      const self = (await host.list(identity)).find((task) => task.taskId === started.taskId)!;
      expect(self.startupQueueMs).toBeUndefined();
      expect(self.startupQueueReason).toBeUndefined();
    } finally {
      await stack.cleanup();
    }
  });

  it('recovery failure digest skips request steps and survives a huge stored request', async () => {
    const stack = await createTestStack();
    try {
      const bot = await makeBot(stack.core, '小艾');
      const conv = await openDirect(stack.core, bot.id);
      const { host, d } = handDrivenHost(stack);
      const task = await d.runs.create({
        botId: bot.id,
        conversationId: conv.id,
        loopType: 'task',
        triggerReason: null,
        triggerMessageIds: [],
        taskTitle: '大请求恢复',
        taskWrites: false,
        originRunId: 'run_turn_old',
      });
      await d.messages.appendTaskEvent({
        conversationId: conv.id,
        ownerBotId: bot.id,
        taskId: task.id,
        phase: 'brief',
        text: 'x',
        title: '大请求恢复',
        writes: false,
      });
      await d.runs.update(task.id, { status: 'running' });
      // 历史脏数据：request 步骤带巨型载荷（旧版本未脱敏的图片 base64）。恢复
      // 摘要只需要非 request 步骤，绝不能把 request 读进内存。
      await d.runs.appendStep({
        runId: task.id,
        type: 'request',
        payload: { messages: [{ role: 'user', content: 'x'.repeat(2_000_001) }] },
      });
      await d.runs.appendStep({
        runId: task.id,
        type: 'assistant',
        payload: { text: '恢复前的最后说明', stopReason: 'stop' },
      });
      const calls: Array<{ runId: string; options?: { includeRequest?: boolean } }> = [];
      const original = d.runs.stepsFor.bind(d.runs);
      d.runs.stepsFor = async (runId, options) => {
        calls.push({ runId, ...(options !== undefined ? { options } : {}) });
        return await original(runId, options);
      };
      const repaired = await host.recover();
      expect(repaired.map((run) => run.id)).toContain(task.id);
      expect(calls.some((call) => call.runId === task.id)).toBe(true);
      expect(
        calls
          .filter((call) => call.runId === task.id)
          .every((call) => call.options?.includeRequest === false),
      ).toBe(true);
      const last = (await taskEvents(stack, task.id)).at(-1);
      expect(last?.phase).toBe('failure');
      expect(last?.text).toContain('恢复前的最后说明');
      expect(last?.text).not.toContain('xxxxxxxx');
    } finally {
      await stack.cleanup();
    }
  });

  it('drops the queue trace of a task cancelled while still queued', async () => {
    const stack = await createTestStack();
    try {
      const bot = await makeBot(stack.core, '小艾');
      const conv = await openDirect(stack.core, bot.id);
      const identity = turnIdentity(bot.id, conv.id);
      const { host, controls, clock, d } = handDrivenHost(stack, { perConversation: 1 });
      const first = await host.start(identity, input(['apps/**']));
      await running(d, first.taskId);
      clock.t += 1_000;
      const queued = await host.start(identity, input(['apps/**']));
      expect(queued.state).toBe('submitted');
      await host.cancel(identity, { taskId: queued.taskId, reason: 'user_cancelled' });
      expect(controls.has(queued.taskId)).toBe(false);

      // The holder finishes: the cancelled task must not be revived from a
      // stale queue trace.
      controls.get(first.taskId)!.finish();
      expect(controls.has(queued.taskId)).toBe(false);
      const cancelled = (await host.list(identity)).find((task) => task.taskId === queued.taskId)!;
      expect(cancelled.status).toBe('cancelled');
      expect(cancelled.startupQueueMs).toBeUndefined();
    } finally {
      await stack.cleanup();
    }
  });
});
