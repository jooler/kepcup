import { afterEach, describe, expect, it } from 'vitest';
import type { Message, Run } from '@kepcup/shared';
import {
  createTestStack,
  isTaskRequest,
  listMessages,
  makeBot,
  openDirect,
  step,
  waitFor,
  type CoreHarness,
  type MockChatRequest,
  type TestStack,
} from '@kepcup/testkit';
import type { RunIdentity } from '../../src/agent/types.js';

/**
 * D153 P1B：后台事务的运行时静默（todo/bot-independence-and-background-transactions.md
 * §3、§4.4、§5 P1）。
 *
 * - 后台轮（`runs.background = true` 的对话轮）：不落可见最终消息、不推
 *   `run.progress`（narration / 工具进度）、不写 `last_progress`，但轮照常执行；
 *   `send_message` 是唯一能让用户看到的通道。
 * - 后台任务：不落任务卡 / 结算消息、不推 `run.progress`（任务详情页的状态仍记录）；
 *   结算唤醒后台轮；对账按后台位拆批，前台组先、后台组后，前台结果不能被吞掉。
 * - 重试保留 `background`（I7）；后台轮只能派 / 操作后台任务（D153-3 / D153-12）。
 */

const stacks: TestStack[] = [];

afterEach(async () => {
  for (const stack of stacks.splice(0)) {
    stack.llm.releaseAll();
    await stack.cleanup();
  }
});

async function start(): Promise<TestStack> {
  const stack = await createTestStack();
  stacks.push(stack);
  return stack;
}

function domain(stack: { core: CoreHarness }) {
  return stack.core.services.domain!;
}

function orchestrator(stack: { core: CoreHarness }) {
  return stack.core.services.orchestrator!;
}

/** A turn identity for direct `tasks.start` calls (never persisted as a run). */
function turnIdentity(botId: string, conversationId: string): RunIdentity {
  return { runId: 'run_turn_background_driver', botId, conversationId, loopType: 'turn' };
}

async function runsOf(stack: TestStack, conversationId: string, loopType: Run['loopType']) {
  return (await domain(stack).runs.listByConversation(conversationId, 100))
    .filter((run) => run.loopType === loopType)
    .sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
}

function waitRun(stack: TestStack, id: string, statuses: Run['status'][], label: string) {
  return waitFor(
    async () => {
      const run = await domain(stack).runs.get(id);
      return run !== null && statuses.includes(run.status) ? run : null;
    },
    { label, timeoutMs: 20_000 },
  );
}

function waitTurns(stack: TestStack, conversationId: string, count: number, label: string) {
  return waitFor(
    async () => {
      const turns = await runsOf(stack, conversationId, 'turn');
      if (turns.length < count) return null;
      return turns.every((run) => run.status === 'completed' || run.status === 'failed')
        ? turns
        : null;
    },
    { label, timeoutMs: 20_000 },
  );
}

function textOf(message: Message): string {
  return 'text' in message.content ? message.content.text : '';
}

function waitVisible(stack: TestStack, conversationId: string, fragment: string): Promise<Message> {
  return waitFor(
    async () =>
      (await listMessages(stack.core, conversationId)).find((m) => textOf(m).includes(fragment)) ??
      null,
    { label: `visible message containing ${fragment}`, timeoutMs: 20_000 },
  );
}

const isWake = (req: MockChatRequest) =>
  !isTaskRequest(req) && req.lastUserText().includes('<trigger reason="task"');

describe('D153 background runs (P1)', () => {
  it('a background turn completes silently: no visible reply, no narration, no last_progress', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '静默');
    const conv = await openDirect(core, bot.id);
    const progress: unknown[] = [];
    core.onEvent('run.progress', (payload) => progress.push(payload));
    llm.script('mock-main', [step().inTurn().replyText('BEHIND 后台结论：一切正常')]);

    await orchestrator(stack).deliverEventToBot(bot.id, conv.id, 'test_event', '检查一下状态', {
      internal: true,
      background: true,
    });

    const run = await waitFor(
      async () => {
        const turns = await runsOf(stack, conv.id, 'turn');
        return turns.length === 1 && turns[0]!.status === 'completed' ? turns[0]! : null;
      },
      { label: 'background turn completed', timeoutMs: 20_000 },
    );
    expect(run.background).toBe(true);
    // The turn really ran (a model request), it just says nothing publicly.
    expect(llm.requestsFor('mock-main')).toHaveLength(1);
    const messages = await listMessages(core, conv.id);
    expect(messages.filter((message) => message.senderType === 'bot')).toEqual([]);
    expect(messages.some((message) => textOf(message).includes('BEHIND'))).toBe(false);
    // Neither narration nor tool progress was published, nor a status overlay kept.
    expect(progress).toEqual([]);
    expect((await domain(stack).runs.getOrThrow(run.id)).lastProgress).toBeNull();
  }, 40_000);

  it('a background turn can reach the user through send_message (only the escalation channel)', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '通道');
    const conv = await openDirect(core, bot.id);
    llm.script('mock-main', [
      step().inTurn().replyToolCall('send_message', { text: '需要你确认一下插件授权，我才好继续' }),
      step().inTurn().replyText('FINAL 后台收尾，不该出现在对话里'),
    ]);

    await orchestrator(stack).deliverEventToBot(bot.id, conv.id, 'test_event', '检查插件状态', {
      internal: true,
      background: true,
    });

    const visible = await waitVisible(stack, conv.id, '插件授权');
    expect(visible.senderType).toBe('bot');
    await waitTurns(stack, conv.id, 1, 'background turn completed');
    const messages = await listMessages(core, conv.id);
    expect(messages.some((message) => textOf(message).includes('FINAL'))).toBe(false);
  }, 40_000);

  it('a background task has no task card, no settlement message and no run.progress (status stays on the task view)', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '幕后');
    const conv = await openDirect(core, bot.id);
    const progress: Array<{ runId?: string }> = [];
    core.onEvent('run.progress', (payload) => progress.push(payload));
    const held = step().inTask().hold().replyText('BG-RESULT 记忆已整理');
    llm.script('mock-main', [
      step().inTask().replyTextAndToolCall('PROGRESS 正在整理', 'read', { path: 'memory.md' }),
      held,
      step().inTurn().replyText('WAKE 收到后台结果（不该可见）'),
    ]);

    const started = await orchestrator(stack).tasks.start(turnIdentity(bot.id, conv.id), {
      title: '整理记忆',
      instruction: '后台整理本周的记忆',
      sourceMessageIds: [],
      writes: false,
      background: true,
    });
    // The task detail page still records its status while it runs …
    await waitFor(
      async () => {
        const task = await domain(stack).runs.getOrThrow(started.taskId);
        return task.lastProgress?.includes('PROGRESS') ? true : null;
      },
      { label: 'background task status recorded' },
    );
    // … but it is never published as a run progress event.
    expect(progress.filter((entry) => entry['runId'] === started.taskId)).toEqual([]);

    held.release();
    const task = await waitRun(stack, started.taskId, ['completed'], 'background task completed');
    expect(task.background).toBe(true);
    const view = await orchestrator(stack).tasks.view(started.taskId);
    expect(view?.background).toBe(true);

    // The settlement woke a background turn (its final text is suppressed too).
    const turns = await waitTurns(stack, conv.id, 1, 'background wake turn completed');
    expect(turns[0]!.background).toBe(true);
    const messages = await listMessages(core, conv.id);
    expect(messages.filter((message) => message.kind === 'card')).toEqual([]);
    expect(messages.some((message) => textOf(message).includes('BG-RESULT'))).toBe(false);
    expect(messages.some((message) => textOf(message).includes('WAKE'))).toBe(false);
  }, 60_000);

  it('a background task settles into a background turn — never a foreground one', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '继后');
    const conv = await openDirect(core, bot.id);
    llm.script('mock-main', [
      step().inTask().replyText('BG-DONE 巡视完成'),
      step().inTurn().expect(isWake).replyText('BG-WAKE 收到巡视结果'),
    ]);

    const started = await orchestrator(stack).tasks.start(turnIdentity(bot.id, conv.id), {
      title: '巡视',
      instruction: '巡视一下自己的资料',
      sourceMessageIds: [],
      writes: false,
      background: true,
    });
    await waitRun(stack, started.taskId, ['completed'], 'background task completed');
    const turns = await waitFor(
      async () => {
        const list = await runsOf(stack, conv.id, 'turn');
        return list.length > 0 && list.every((run) => run.status === 'completed') ? list : null;
      },
      { label: 'background wake turn', timeoutMs: 20_000 },
    );
    expect(turns).toHaveLength(1);
    expect(turns[0]).toMatchObject({
      triggerReason: 'task',
      status: 'completed',
      background: true,
    });
    // Nothing of the background task reached the conversation.
    const messages = await listMessages(core, conv.id);
    expect(messages.filter((message) => message.kind === 'card')).toEqual([]);
    expect(messages.some((message) => textOf(message).includes('BG-DONE'))).toBe(false);
    expect(messages.some((message) => textOf(message).includes('BG-WAKE'))).toBe(false);
  }, 40_000);

  it('a mixed settlement batch splits: foreground first, background after (I5 / D153-7)', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '混批');
    const conv = await openDirect(core, bot.id);
    // Seed two terminal, never-consumed tasks — one background, one foreground —
    // and let the reconciliation collect them in one sweep.
    await settledTask(stack, bot.id, conv.id, 'FG-RESULT 用户交代的结果', false);
    await settledTask(stack, bot.id, conv.id, 'BG-RESULT 后台巡视的结果', true);
    // I5 / D153-7 defense: the orchestrator still treats a *directly passed*
    // mixed batch as foreground (a user-visible result is never swallowed).
    // The reconciliation itself now splits the collected entries by the
    // background bit: the foreground group wakes first, the background group
    // after, each as its own merged batch (one turn each).
    llm.script('mock-main', [
      step().inTurn().expect(isWake).replyText('FG-WAKE 收到 FG-RESULT'),
      step().inTurn().expect(isWake).replyText('BG-WAKE 收到 BG-RESULT（不该可见）'),
    ]);

    await orchestrator(stack).tasks.sweep();

    // The foreground result surfaces on the first (foreground) turn, whose
    // trigger batch carries only the foreground entry (the background result
    // may already sit in the model's conversation context, but never in the
    // foreground trigger batch).
    const visible = await waitVisible(stack, conv.id, 'FG-WAKE');
    expect(visible.senderType).toBe('bot');
    expect(textOf(visible)).toContain('FG-RESULT');
    expect(textOf(visible)).not.toContain('BG-RESULT');
    const triggerOf = (request: MockChatRequest) =>
      request.lastUserText().split(/<trigger reason="task"[^>]*>/)[1] ?? '';
    const wakes = llm.requestsFor('mock-main').filter(isWake);
    expect(wakes.length).toBeGreaterThanOrEqual(1);
    expect(triggerOf(wakes[0]!)).toContain('FG-RESULT');
    expect(triggerOf(wakes[0]!)).not.toContain('BG-RESULT');

    const turns = await waitTurns(stack, conv.id, 2, 'split wake turns completed');
    expect(turns).toHaveLength(2);
    // Two turns, not one: one foreground and one background, foreground first.
    expect(turns[0]!.background).toBe(false);
    expect(turns[1]!.background).toBe(true);
    // The background group wakes on its own turn, with its own entry only.
    const backgroundWake = llm
      .requestsFor('mock-main')
      .filter(isWake)
      .find((request) => triggerOf(request).includes('BG-RESULT'));
    expect(backgroundWake).toBeDefined();
    expect(triggerOf(backgroundWake!)).not.toContain('FG-RESULT');
    // The background turn's final text is still suppressed, and nothing of the
    // background result leaked into the conversation.
    const messages = await listMessages(core, conv.id);
    expect(messages.some((message) => textOf(message).includes('BG-WAKE'))).toBe(false);
    expect(messages.some((message) => textOf(message).includes('BG-RESULT'))).toBe(false);
  }, 40_000);

  it('a background turn can only dispatch background tasks (start_task cannot downgrade)', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '派单');
    const conv = await openDirect(core, bot.id);
    llm.script('mock-main', [
      step().inTurn().replyToolCall('start_task', {
        title: '自我整理',
        instruction: '整理自己的笔记',
        source_message_ids: [],
        writes: false,
        background: false,
        continue_turn: false,
      }),
      step().inTask().replyText('完成'),
    ]);

    await orchestrator(stack).deliverEventToBot(bot.id, conv.id, 'test_event', '自我维护一次', {
      internal: true,
      background: true,
    });

    const tasks = await waitFor(
      async () => {
        const list = await runsOf(stack, conv.id, 'task');
        return list.length === 1 ? list : null;
      },
      { label: 'task dispatched from background turn', timeoutMs: 20_000 },
    );
    expect(tasks[0]!.background).toBe(true);
    const messages = await listMessages(core, conv.id);
    expect(messages.filter((message) => message.kind === 'card')).toEqual([]);
  }, 40_000);

  it('a background turn cannot inject into or cancel a foreground task (D153-12)', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '越界');
    const conv = await openDirect(core, bot.id);
    let foregroundId = '';
    const held = step().inTask().hold().replyText('完成');
    llm.script('mock-main', [
      held,
      // Function args: the ids are evaluated when the response is written.
      step()
        .inTurn()
        .replyToolCall('inject_task', () => ({
          task_id: foregroundId,
          text: '后台想改前台任务',
          continue_turn: true,
        })),
      step()
        .inTurn()
        .replyToolCall('cancel_task', () => ({
          task_id: foregroundId,
          reason: '后台想取消前台任务',
        })),
      step().inTurn().replyText('DONE 后台收尾'),
    ]);
    // The foreground task stays running (held) while the background turn runs.
    const foreground = await orchestrator(stack).tasks.start(turnIdentity(bot.id, conv.id), {
      title: '前台任务',
      instruction: '用户交代的事',
      sourceMessageIds: [],
      writes: false,
    });
    foregroundId = foreground.taskId;
    expect((await domain(stack).runs.getOrThrow(foreground.taskId)).background).toBe(false);

    await orchestrator(stack).deliverEventToBot(bot.id, conv.id, 'test_event', '检查前台任务', {
      internal: true,
      background: true,
    });
    const bgTurn = await waitFor(
      async () => {
        const turns = await runsOf(stack, conv.id, 'turn');
        return turns.length >= 1 && turns[0]!.status === 'completed' ? turns[0]! : null;
      },
      { label: 'background turn completed', timeoutMs: 20_000 },
    );
    const results = (await domain(stack).runs.stepsFor(bgTurn.id))
      .filter((entry) => entry.type === 'tool_result')
      .map((entry) => entry.payload);
    expect(results).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ toolName: 'inject_task', errorCode: 'INVALID_INPUT' }),
        expect.objectContaining({ toolName: 'cancel_task', errorCode: 'INVALID_INPUT' }),
      ]),
    );
    // The foreground task was not touched.
    const untouched = await domain(stack).runs.getOrThrow(foreground.taskId);
    expect(untouched.status).toBe('running');
    held.release();
    await waitRun(stack, foreground.taskId, ['completed'], 'foreground task released');
  }, 60_000);

  it('a failed background turn keeps its background flag on retry (I7)', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '重试');
    const conv = await openDirect(core, bot.id);
    llm.script('mock-main', [
      step().inTurn().failWith(400, 'scripted failure'),
      step().inTurn().replyText('RETRIED 后台又跑了一次'),
    ]);

    await orchestrator(stack).deliverEventToBot(bot.id, conv.id, 'test_event', '会失败的后台事务', {
      internal: true,
      background: true,
    });
    const failed = await waitFor(
      async () => {
        const turns = await runsOf(stack, conv.id, 'turn');
        return turns.length === 1 && turns[0]!.status === 'failed' ? turns[0]! : null;
      },
      { label: 'background turn failed', timeoutMs: 20_000 },
    );
    expect(failed.background).toBe(true);

    const retried = (await core.rpc.call('runs.retry', { runId: failed.id })) as {
      run: Run | null;
    };
    expect(retried.run).not.toBeNull();
    expect(retried.run).toMatchObject({ background: true, loopType: 'turn' });
    const retryRun = await waitRun(stack, retried.run!.id, ['completed'], 'retried turn completed');
    expect(retryRun.background).toBe(true);
    const messages = await listMessages(core, conv.id);
    expect(messages.some((message) => textOf(message).includes('RETRIED'))).toBe(false);
  }, 40_000);
});

/**
 * A terminal task with its private result entry, never consumed — exactly the
 * state the reconciliation (sweep) collects into one wake batch.
 */
async function settledTask(
  stack: TestStack,
  botId: string,
  conversationId: string,
  text: string,
  background: boolean,
): Promise<string> {
  const d = domain(stack);
  const task = await d.runs.create({
    botId,
    conversationId,
    loopType: 'task',
    triggerReason: null,
    triggerMessageIds: [],
    taskTitle: background ? '后台任务' : '前台任务',
    taskWrites: false,
    taskCwd: null,
    originRunId: null,
    background,
  });
  await d.messages.appendTaskEvent({
    conversationId,
    ownerBotId: botId,
    taskId: task.id,
    phase: 'brief',
    text: '去做这件事',
    title: task.taskTitle ?? '任务',
    writes: false,
  });
  await d.messages.appendTaskEvent({
    conversationId,
    ownerBotId: botId,
    taskId: task.id,
    phase: 'result',
    text,
    status: 'completed',
  });
  await d.runs.update(task.id, { status: 'completed' });
  return task.id;
}
