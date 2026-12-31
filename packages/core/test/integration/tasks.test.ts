import { mkdtemp, rm } from 'node:fs/promises';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  TASK_MAX_WALL_MS,
  TASK_REDELIVER_AFTER_MS,
  type Message,
  type Run,
  type TaskEventContent,
} from '@kepcup/shared';
import {
  createTestCore,
  createTestStack,
  makeBot,
  makeProject,
  startMockLlm,
  openDirect,
  step,
  waitFor,
  type CoreHarness,
  type MockChatRequest,
  type MockLlmServer,
  type TestStack,
} from '@kepcup/testkit';
import { createMemoryKeystore } from '@kepcup/core';
import { buildTaskTools } from '../../src/tools/task-tools.js';
import type { RunIdentity, ToolDefinition, ToolResult } from '../../src/agent/types.js';

/**
 * D75 W1-A 任务层（docs/design/30-supervisor-and-tasks.md §3、§4.1、§2.4.5）：
 * 派出 → 执行 → 私有结果条目 → 唤醒；配额排队；取消；崩溃修复与对账；
 * reaper；深度 1；删除对话 / Bot 中止任务。本波任务工具尚未注册进工具面，
 * 用例经 TaskHost 与 buildTaskTools 直接驱动（模拟一个对话轮的身份）。
 */

const stacks: TestStack[] = [];

afterEach(async () => {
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

function domain(stack: { core: CoreHarness }) {
  return stack.core.services.domain!;
}

function tasksOf(stack: TestStack) {
  return stack.core.services.orchestrator!.tasks;
}

/** A user message written straight to the table (no response run triggered). */
async function userMessage(
  stack: TestStack,
  conversationId: string,
  text: string,
): Promise<Message> {
  return domain(stack).messages.append({
    conversationId,
    senderType: 'user',
    kind: 'text',
    text,
  });
}

function turnIdentity(botId: string, conversationId: string, runId = 'run_turn_1'): RunIdentity {
  return { runId, botId, conversationId, loopType: 'turn' };
}

function tool(tools: ToolDefinition[], name: string): ToolDefinition {
  const found = tools.find((t) => t.name === name);
  if (!found) throw new Error(`tool ${name} missing`);
  return found;
}

async function call(t: ToolDefinition, params: unknown): Promise<ToolResult> {
  return t.execute(params, {
    identity: { runId: 'x', botId: null, conversationId: null, loopType: 'turn' },
    signal: new AbortController().signal,
    terminate: () => {},
    progress: () => {},
  });
}

async function runOf(stack: TestStack, id: string): Promise<Run> {
  return domain(stack).runs.getOrThrow(id);
}

async function entries(stack: TestStack, taskId: string): Promise<TaskEventContent[]> {
  return (await domain(stack).messages.taskEvents(taskId)).map(
    (m) => m.content as TaskEventContent,
  );
}

const isTaskRequest = (marker: string) => (req: MockChatRequest) =>
  req.lastUserText().includes('<task_brief') && req.lastUserText().includes(marker);
const isWakeRequest = (req: MockChatRequest) =>
  req.lastUserText().includes('<trigger reason="task"');

/** Restarts on `home` with a mock model scripted BEFORE boot (recovery runs at boot). */
async function boot(
  home: string,
  keystore: ReturnType<typeof createMemoryKeystore>,
  script: (llm: MockLlmServer) => void = () => {},
): Promise<{ core: CoreHarness; llm: MockLlmServer; close(): Promise<void> }> {
  const llm = await startMockLlm();
  script(llm);
  const core = await createTestCore({ home, keystore, env: { KEPCUP_MOCK_LLM_URL: llm.url } });
  return {
    core,
    llm,
    async close() {
      llm.releaseAll();
      await core.close();
      await llm.stop();
    },
  };
}

function waitRun(stack: TestStack, id: string, statuses: Run['status'][], label: string) {
  return waitFor(
    async () => {
      const run = await domain(stack).runs.get(id);
      return run !== null && statuses.includes(run.status) ? run : null;
    },
    { label, timeoutMs: 15_000 },
  );
}

async function wakeRuns(stack: { core: CoreHarness }, conversationId: string): Promise<Run[]> {
  return (await domain(stack).runs.listByConversation(conversationId, 50)).filter(
    (r) => r.loopType === 'turn' && r.triggerReason === 'task',
  );
}

describe('D75 task layer (TaskHost)', () => {
  it('start → execute → private result entry, no visible final message, status overlay cleared on success, wake + consume', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '小艾');
    const conv = await openDirect(core, bot.id);
    const source = await userMessage(stack, conv.id, '帮我把 parser 的测试补全 SRC-ALPHA');

    llm.script('mock-main', [
      step()
        .expect(isTaskRequest('TASK-ALPHA'))
        .replyTextAndToolCall('INTERIM-ALPHA 先看一下现有的执行记录', 'list_my_runs', {}),
      step().expect(isTaskRequest('TASK-ALPHA')).replyText('RESULT-ALPHA 新增 14 个用例'),
      step().expect(isWakeRequest).replyText('补测试做完了：新增 14 个用例'),
    ]);

    const tools = buildTaskTools({
      identity: turnIdentity(bot.id, conv.id),
      tasks: tasksOf(stack),
    });
    const started = await call(tool(tools, 'start_task'), {
      title: '补全测试',
      instruction: 'TASK-ALPHA 为 parser 补单测',
      source_message_ids: [source.id],
      writes: false,
    });
    expect(started.ok).toBe(true);
    const taskId = /"task_id":"(run_[^"]+)"/.exec(started.content)?.[1];
    expect(taskId).toBeDefined();

    const task = await waitRun(stack, taskId!, ['completed'], 'task completed');
    expect(task.loopType).toBe('task');
    expect(task.taskTitle).toBe('补全测试');
    expect(task.taskWrites).toBe(false);
    expect(task.originRunId).toBe('run_turn_1');
    expect(task.triggerMessageIds).toEqual([source.id]);

    // The brief carried the instruction and the user's original message.
    const firstTaskRequest = llm.requestsFor('mock-main').find(isTaskRequest('TASK-ALPHA'));
    expect(firstTaskRequest?.lastUserText()).toContain('SRC-ALPHA');

    // brief → result entries, private to the bot.
    const events = await entries(stack, taskId!);
    expect(events.map((e) => e.phase)).toEqual(['brief', 'result']);
    expect(events[1]).toMatchObject({ text: 'RESULT-ALPHA 新增 14 个用例', status: 'completed' });
    const resultEntry = (await domain(stack).messages.terminalTaskEvent(taskId!))!;
    expect(resultEntry.ownerBotId).toBe(bot.id);

    // No visible final message; interim is a status overlay (cleared on success), not chat bubbles.
    const visible = await domain(stack).messages.listVisible(conv.id, { limit: 100 });
    expect(
      visible.some((m) => 'text' in m.content && m.content.text.includes('RESULT-ALPHA')),
    ).toBe(false);
    expect(
      visible.some((m) => 'text' in m.content && m.content.text.includes('INTERIM-ALPHA')),
    ).toBe(false);
    expect((await runOf(stack, taskId!)).lastProgress ?? null).toBeNull();

    // The wake hook delivered the entry as a reason:'task' trigger batch …
    const wake = await waitFor(
      async () => (await wakeRuns(stack, conv.id)).find((r) => r.status === 'completed') ?? null,
      { label: 'wake run completed', timeoutMs: 15_000 },
    );
    expect(wake.triggerMessageIds).toEqual([resultEntry.id]);
    // … and its terminal state consumed the result.
    await waitFor(
      async () => ((await runOf(stack, taskId!)).resultConsumedAt !== null ? true : null),
      {
        label: 'result consumed',
      },
    );
  }, 30_000);

  it('执行任务的模型用量按 run_id = task.id 记账，任务详情页的用量聚合能读到', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '小艾');
    const conv = await openDirect(core, bot.id);
    const source = await userMessage(stack, conv.id, '跑一下 USAGE-ONE');

    llm.script('mock-main', [
      step()
        .expect(isTaskRequest('USAGE-ONE'))
        .replyText('USAGE-ONE-DONE', { prompt_tokens: 4_000, completion_tokens: 120 }),
      step().expect(isWakeRequest).replyText('好'),
    ]);

    const tools = buildTaskTools({
      identity: turnIdentity(bot.id, conv.id),
      tasks: tasksOf(stack),
    });
    const started = await call(tool(tools, 'start_task'), {
      title: '用量核对',
      instruction: 'USAGE-ONE 只回复一句话',
      source_message_ids: [source.id],
      writes: false,
    });
    expect(started.ok).toBe(true);
    const taskId = /"task_id":"(run_[^"]+)"/.exec(started.content)?.[1];
    await waitRun(stack, taskId!, ['completed'], 'task completed');

    // tasks.usage 按 run_id 查账本：能读到这次调用的聚合，说明任务的账本行
    // 就记在 task.id 下（TaskHost 建 run 与 agent 记账同一条 run）。
    const usage = await domain(stack).usage.usageForRun(taskId!);
    expect(usage).not.toBeNull();
    expect(usage?.calls).toBeGreaterThanOrEqual(1);
    expect(usage?.contextTokens).toBe(4_000);
    expect(usage?.inputTokens).toBe(4_000);
    // mock 不报缓存字段 → cache_read 为 0：加权命中率是 0%（prompt token 全部
    // 没命中缓存），不是 null（分母 input 有值）。
    expect(usage?.cacheHitRate).toBe(0);
  }, 30_000);

  it('quota overflow returns submitted with a reason and starts automatically when a slot frees; per-turn cap rejects', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '小艾');
    const conv = await openDirect(core, bot.id);
    const host = tasksOf(stack);

    const held = step().expect(isTaskRequest('TASK-Q1')).hold().replyToolCall('skip_reply', {
      reason: 'done',
    });
    llm.script('mock-main', [
      held,
      step().expect(isTaskRequest('TASK-Q2')).hold().replyToolCall('skip_reply', { reason: 'x' }),
      step().expect(isTaskRequest('TASK-Q3')).hold().replyToolCall('skip_reply', { reason: 'x' }),
      step().expect(isTaskRequest('TASK-Q4')).hold().replyToolCall('skip_reply', { reason: 'x' }),
      step().expect(isTaskRequest('TASK-Q5')).hold().replyToolCall('skip_reply', { reason: 'x' }),
      step().expect(isTaskRequest('TASK-Q6')).hold().replyToolCall('skip_reply', { reason: 'x' }),
      step().expect(isTaskRequest('TASK-Q7')).replyToolCall('skip_reply', { reason: 'x' }),
    ]);
    // D140：TASK_CONCURRENCY_PER_CONVERSATION = 6。默认厂商并发 4（只读任务还要
    // 给回复留一个空位）会让第 4 个起「等模型并发额度」，先把 mock 厂商的并发
    // 提到 8，让 6 个任务真正同时 running，才能观测对话级 6/6 的排队。
    await core.rpc.call('settings.update', {
      providerConcurrency: { default: 4, 'custom:mock': 8 },
    });
    const turn1 = turnIdentity(bot.id, conv.id, 'run_turn_q1');
    const turn2 = turnIdentity(bot.id, conv.id, 'run_turn_q2');
    const base = { sourceMessageIds: [], writes: false };
    const t1 = await host.start(turn1, { ...base, title: 'q1', instruction: 'TASK-Q1' });
    const t2 = await host.start(turn1, { ...base, title: 'q2', instruction: 'TASK-Q2' });
    const t3 = await host.start(turn1, { ...base, title: 'q3', instruction: 'TASK-Q3' });
    const t4 = await host.start(turn1, { ...base, title: 'q4', instruction: 'TASK-Q4' });
    // `start` reports the row's true state at return: the launched runs flip to
    // running on the next tick, so wait for the snapshot statuses.
    for (const t of [t1, t2, t3, t4]) {
      await waitRun(stack, t.taskId, ['running'], `task ${t.taskId} running`);
    }
    expect((await runOf(stack, t1.taskId)).status).toBe('running');
    expect((await runOf(stack, t2.taskId)).status).toBe('running');
    expect((await runOf(stack, t3.taskId)).status).toBe('running');
    expect((await runOf(stack, t4.taskId)).status).toBe('running');
    // TASK_START_MAX_PER_TURN = 4（D140）
    await expect(
      host.start(turn1, { ...base, title: 'q9', instruction: 'TASK-Q9' }),
    ).rejects.toThrow(/本轮最多派出 4 个任务/);
    const t5 = await host.start(turn2, { ...base, title: 'q5', instruction: 'TASK-Q5' });
    const t6 = await host.start(turn2, { ...base, title: 'q6', instruction: 'TASK-Q6' });
    for (const t of [t5, t6]) {
      await waitRun(stack, t.taskId, ['running'], `task ${t.taskId} running`);
    }
    expect((await runOf(stack, t5.taskId)).status).toBe('running');
    expect((await runOf(stack, t6.taskId)).status).toBe('running');
    // TASK_CONCURRENCY_PER_CONVERSATION = 6（D140）→ the 7th waits.
    const t7 = await host.start(turn2, { ...base, title: 'q7', instruction: 'TASK-Q7' });
    expect(t7.state).toBe('submitted');
    expect(t7.queueReason).toContain('本对话 6/6');
    expect((await runOf(stack, t7.taskId)).status).toBe('queued');
    const listed = (await host.list(turn2)).find((s) => s.taskId === t7.taskId);
    expect(listed).toMatchObject({ state: 'submitted', injectable: true });
    expect(listed?.queueReason).toContain('本对话');

    // Free one slot: q1 finishes (skip_reply → empty result, no wake) → q7 starts.
    await waitFor(() => (llm.requestsFor('mock-main').length >= 6 ? true : null), {
      label: 'six task requests held',
    });
    held.release();
    const q1 = await waitRun(stack, t1.taskId, ['completed'], 'q1 completed');
    expect(q1.resultConsumedAt).not.toBeNull(); // empty result: consumed, never woken
    await waitRun(stack, t7.taskId, ['running', 'completed'], 'q7 auto-started');
    expect((await entries(stack, t1.taskId)).at(-1)).toMatchObject({ phase: 'result', text: '' });
    llm.releaseAll();
    await waitRun(stack, t2.taskId, ['completed'], 'q2 completed');
    await waitRun(stack, t3.taskId, ['completed'], 'q3 completed');
    await waitRun(stack, t4.taskId, ['completed'], 'q4 completed');
    await waitRun(stack, t5.taskId, ['completed'], 'q5 completed');
    await waitRun(stack, t6.taskId, ['completed'], 'q6 completed');
    await waitRun(stack, t7.taskId, ['completed'], 'q7 completed');
    expect(await wakeRuns(stack, conv.id)).toHaveLength(0);
  }, 30_000);

  it('two undeclared write tasks on the same cwd run in parallel (D140-1)', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '小艾');
    const conv = await openDirect(core, bot.id);
    const host = tasksOf(stack);
    const workdirDir = mkdtempSync(path.join(tmpdir(), 'd140-parallel-'));
    writeFileSync(path.join(workdirDir, 'README.md'), '# p\n');
    const bound = (await core.rpc.call('workdirs.select', {
      conversationId: conv.id,
      path: workdirDir,
    })) as { workdir: { path: string } };
    const heldA = step().expect(isTaskRequest('TASK-W1')).hold().replyToolCall('skip_reply', {
      reason: 'x',
    });
    const heldB = step().expect(isTaskRequest('TASK-W2')).hold().replyToolCall('skip_reply', {
      reason: 'x',
    });
    llm.script('mock-main', [heldA, heldB]);
    const turn = turnIdentity(bot.id, conv.id);
    const w1 = await host.start(turn, {
      title: 'w1',
      instruction: 'TASK-W1',
      sourceMessageIds: [],
      writes: true,
    });
    const w2 = await host.start(turn, {
      title: 'w2',
      instruction: 'TASK-W2',
      sourceMessageIds: [],
      writes: true,
    });
    // D140-1: both write tasks take the shared lease — neither queues behind
    // the other at the task layer (the transient「等写入租约」/「等模型并发
    // 额度」 handoff may still show before the engine starts).
    expect(w1.state).toBe('submitted');
    expect(w2.state).toBe('submitted');
    expect(w2.queueReason ?? '').not.toContain('等写域');
    expect((await runOf(stack, w1.taskId)).taskCwd).toBe(bound.workdir.path);
    expect((await runOf(stack, w2.taskId)).taskCwd).toBe(bound.workdir.path);
    // Both engine runs start and each sandbox sees hasLease (shared holders).
    const runtime = core.services.workdirRuntime!;
    await waitFor(() => (heldA.consumed && heldB.consumed ? true : null), {
      label: 'both write tasks running',
    });
    const identityOf = (taskId: string) => ({
      runId: taskId,
      botId: bot.id,
      conversationId: conv.id,
      loopType: 'task' as const,
    });
    expect((await runtime.policyInfo(identityOf(w1.taskId)))?.hasLease).toBe(true);
    expect((await runtime.policyInfo(identityOf(w2.taskId)))?.hasLease).toBe(true);
    heldA.release();
    heldB.release();
    await waitRun(stack, w1.taskId, ['completed'], 'w1 completed');
    await waitRun(stack, w2.taskId, ['completed'], 'w2 completed');
    // Overlap: the later start precedes the earlier end (真并行，不是先后).
    const w1Run = await runOf(stack, w1.taskId);
    const w2Run = await runOf(stack, w2.taskId);
    const laterStart = Math.max(w1Run.startedAt ?? 0, w2Run.startedAt ?? 0);
    const earlierEnd = Math.min(w1Run.endedAt ?? 0, w2Run.endedAt ?? 0);
    expect(laterStart).toBeLessThan(earlierEnd);
  }, 30_000);

  it('cancel_task writes cancel + failure(status=cancelled) entries and never wakes', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '小艾');
    const conv = await openDirect(core, bot.id);
    llm.script('mock-main', [step().expect(isTaskRequest('TASK-C')).hold().replyText('不会到达')]);
    const tools = buildTaskTools({
      identity: turnIdentity(bot.id, conv.id),
      tasks: tasksOf(stack),
    });
    const started = await tasksOf(stack).start(turnIdentity(bot.id, conv.id), {
      title: '会被取消',
      instruction: 'TASK-C',
      sourceMessageIds: [],
      writes: false,
    });
    await waitRun(stack, started.taskId, ['running'], 'task running');
    await waitFor(() => (llm.requestsFor('mock-main').length >= 1 ? true : null), {
      label: 'task request held',
    });

    // Inject into the running task is delivered (steered).
    const injected = await call(tool(tools, 'inject_task'), {
      task_id: started.taskId,
      text: '顺便看看 README',
    });
    expect(injected.ok).toBe(true);
    expect(injected.content).toContain('已转给任务');

    const cancelled = await call(tool(tools, 'cancel_task'), {
      task_id: started.taskId,
      reason: '用户改主意了',
    });
    expect(cancelled.ok).toBe(true);
    const run = await runOf(stack, started.taskId);
    expect(run.status).toBe('cancelled');
    expect(run.resultConsumedAt).not.toBeNull();
    const phases = await entries(stack, started.taskId);
    expect(phases.map((e) => e.phase)).toEqual(['brief', 'inject', 'cancel', 'failure']);
    expect(phases[1]).toMatchObject({ delivery: 'delivered' });
    expect(phases[3]).toMatchObject({ status: 'cancelled' });
    // The slot frees once the aborted execution has unwound.
    await waitFor(() => (tasksOf(stack).launchedCount() === 0 ? true : null), {
      label: 'slot freed',
    });

    // Cancelling again is refused; nothing woke the bot.
    const again = await call(tool(tools, 'cancel_task'), { task_id: started.taskId, reason: 'x' });
    expect(again).toMatchObject({ ok: false, errorCode: 'RUN_ALREADY_FINISHED' });
    llm.releaseAll();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await wakeRuns(stack, conv.id)).toHaveLength(0);
    expect((await runOf(stack, started.taskId)).status).toBe('cancelled');
  }, 30_000);

  it('cancelById without userInitiated (update gate / delegation) never wakes the bot', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '小系统');
    const conv = await openDirect(core, bot.id);
    const held = step().expect(isTaskRequest('TASK-SYS-CANCEL')).hold().replyText('不会到达');
    llm.script('mock-main', [held]);
    const started = await tasksOf(stack).start(turnIdentity(bot.id, conv.id), {
      title: '系统取消',
      instruction: 'TASK-SYS-CANCEL',
      sourceMessageIds: [],
      writes: false,
    });
    await waitRun(stack, started.taskId, ['running'], 'task running');
    tasksOf(stack).cancelById(started.taskId, '更新闸门');
    await waitRun(stack, started.taskId, ['cancelled'], 'task cancelled');
    expect((await runOf(stack, started.taskId)).errorReason).toBeNull();
    expect(await wakeRuns(stack, conv.id)).toEqual([]);
    held.release();
    llm.releaseAll();
  }, 30_000);

  it('start_task inside a task is rejected (depth 1), by the tool and by the host', async () => {
    const stack = await start();
    const bot = await makeBot(stack.core, '小艾');
    const conv = await openDirect(stack.core, bot.id);
    const taskIdentity: RunIdentity = {
      runId: 'run_task_x',
      botId: bot.id,
      conversationId: conv.id,
      loopType: 'task',
    };
    const tools = buildTaskTools({ identity: taskIdentity, tasks: tasksOf(stack) });
    const result = await call(tool(tools, 'start_task'), {
      title: 't',
      instruction: 'i',
      source_message_ids: [],
      writes: false,
    });
    expect(result).toMatchObject({ ok: false, errorCode: 'NOT_SUPPORTED' });
    await expect(
      tasksOf(stack).start(taskIdentity, {
        title: 't',
        instruction: 'i',
        sourceMessageIds: [],
        writes: false,
      }),
    ).rejects.toThrow(/深度 1/);
    expect(await domain(stack).runs.listTasks({ conversationId: conv.id })).toHaveLength(0);

    // Parameter validation: a foreign message id is refused.
    const other = await openDirect(stack.core, (await makeBot(stack.core, '别人')).id);
    const foreign = await userMessage(stack, other.id, '别的对话');
    const turnTools = buildTaskTools({
      identity: turnIdentity(bot.id, conv.id),
      tasks: tasksOf(stack),
    });
    const refused = await call(tool(turnTools, 'start_task'), {
      title: 't',
      instruction: 'i',
      source_message_ids: [foreign.id],
      writes: false,
    });
    expect(refused).toMatchObject({ ok: false, errorCode: 'INVALID_INPUT' });
  });

  it('a settled task exposes its report on the task view, never as a chat message', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '小艾');
    const conv = await openDirect(core, bot.id);
    llm.script('mock-main', [
      step().expect(isTaskRequest('TASK-F')).replyText('REPORT-F 第一行\n第二行'),
      step().expect(isWakeRequest).replyText('报告好了'),
    ]);
    const identity = turnIdentity(bot.id, conv.id);
    const started = await tasksOf(stack).start(identity, {
      title: '报告',
      instruction: 'TASK-F',
      sourceMessageIds: [],
      writes: false,
    });
    await waitRun(stack, started.taskId, ['completed'], 'task completed');
    // §6.1 2026-11 修订：the report is read on the task page (tasks.get), not
    // forwarded verbatim into the conversation.
    const view = (await core.rpc.call('tasks.get', { taskId: started.taskId })) as {
      task: { result: { text: string; status: string } | null } | null;
    };
    expect(view.task?.result).toEqual({
      text: 'REPORT-F 第一行\n第二行',
      status: 'completed',
    });
    const visible = await domain(stack).messages.listVisible(conv.id, { limit: 100 });
    expect(visible.some((m) => 'text' in m.content && m.content.text.includes('REPORT-F'))).toBe(
      false,
    );
    // The turn's toolset no longer has a verbatim-forward tool.
    const tools = buildTaskTools({
      identity: turnIdentity(bot.id, conv.id, 'run_turn_2'),
      tasks: tasksOf(stack),
    });
    expect(tools.map((entry) => entry.name)).not.toContain('forward_task_result');
    const listed = await call(tool(tools, 'list_tasks'), {});
    expect(listed.content).toContain(`[${started.taskId}] 报告  completed`);
  }, 30_000);

  it('the reaper forces a task over TASK_MAX_WALL_MS to failed (failure entry first) and wakes the bot', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '小艾');
    const conv = await openDirect(core, bot.id);
    llm.script('mock-main', [
      step().expect(isTaskRequest('TASK-R')).hold().replyText('不会到达'),
      step().expect(isWakeRequest).replyText('那个任务超时了'),
      // `now` far ahead also makes the reconciliation re-deliver (the first
      // delivery looks stale) — at-least-once, so allow extra turns.
      step().replyText('知道了'),
      step().replyText('知道了'),
      step().replyText('知道了'),
    ]);
    // D93: the wall-clock test disables the no-progress watchdog so the
    // total-time path is the one under test.
    const current = await domain(stack).settings.get();
    await domain(stack).settings.update({
      taskLoop: { ...current.taskLoop, stallTimeoutMinutes: 0, maxWallMinutes: 240 },
    });
    const started = await tasksOf(stack).start(turnIdentity(bot.id, conv.id), {
      title: '挂死',
      instruction: 'TASK-R',
      sourceMessageIds: [],
      writes: false,
    });
    await waitRun(stack, started.taskId, ['running'], 'task running');
    await waitFor(() => (llm.requestsFor('mock-main').length >= 1 ? true : null), {
      label: 'task request held',
    });
    const later = Date.now() + TASK_MAX_WALL_MS + 60_000;
    const sweeping = tasksOf(stack).sweep(later);
    // The reaper has decided but the aborted execution has not unwound yet.
    expect(tasksOf(stack).launchedCount()).toBe(1);
    await sweeping;
    const run = await runOf(stack, started.taskId);
    expect(run.status).toBe('failed');
    expect(run.errorReason).toBe('wall_timeout');
    expect(run.error).toContain('超过时限');
    const failure = (await entries(stack, started.taskId)).at(-1);
    expect(failure).toMatchObject({ phase: 'failure', status: 'failed' });
    const entryId = (await domain(stack).messages.terminalTaskEvent(started.taskId))!.id;
    const wake = await waitFor(
      async () =>
        (await wakeRuns(stack, conv.id)).find((r) => r.triggerMessageIds[0] === entryId) ?? null,
      { label: 'wake run', timeoutMs: 15_000 },
    );
    expect(wake.triggerMessageIds).toEqual([entryId]);

    // The aborted execution unwinds and stops holding its slot; a later sweep
    // must not resurrect it.
    expect(tasksOf(stack).launchedCount()).toBe(0);
    await tasksOf(stack).sweep(later + 2 * 60_000);
    expect(tasksOf(stack).launchedCount()).toBe(0);
    llm.releaseAll();
  }, 30_000);

  it('maxWallMinutes=0 removes the fixed 4-hour cap (the task keeps running)', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '小长');
    const conv = await openDirect(core, bot.id);
    const held = step().expect(isTaskRequest('TASK-NO-WALL')).hold().replyText('完成');
    llm.script('mock-main', [held]);
    const current = await domain(stack).settings.get();
    await domain(stack).settings.update({
      taskLoop: { ...current.taskLoop, stallTimeoutMinutes: 0, maxWallMinutes: 0 },
    });
    const started = await tasksOf(stack).start(turnIdentity(bot.id, conv.id), {
      title: '长跑',
      instruction: 'TASK-NO-WALL',
      sourceMessageIds: [],
      writes: false,
    });
    await waitRun(stack, started.taskId, ['running'], 'task running');
    await waitFor(() => (llm.requestsFor('mock-main').length >= 1 ? true : null), {
      label: 'task request held',
    });
    await tasksOf(stack).sweep(Date.now() + TASK_MAX_WALL_MS + 60_000);
    expect((await runOf(stack, started.taskId)).status).toBe('running');
    held.release();
    llm.releaseAll();
    await waitRun(stack, started.taskId, ['completed'], 'no-wall task completed');
  }, 30_000);

  it('a built-in task with no engine activity over the stall timeout fails and wakes the bot', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '小停');
    const conv = await openDirect(core, bot.id);
    llm.script('mock-main', [
      step().expect(isTaskRequest('TASK-STALL')).hold().replyText('不会到达'),
      step().expect(isWakeRequest).replyText('那个任务卡住了'),
    ]);
    const current = await domain(stack).settings.get();
    await domain(stack).settings.update({
      taskLoop: { ...current.taskLoop, stallTimeoutMinutes: 20, maxWallMinutes: 0 },
    });
    const started = await tasksOf(stack).start(turnIdentity(bot.id, conv.id), {
      title: '卡住',
      instruction: 'TASK-STALL',
      sourceMessageIds: [],
      writes: false,
    });
    await waitRun(stack, started.taskId, ['running'], 'task running');
    await waitFor(() => (llm.requestsFor('mock-main').length >= 1 ? true : null), {
      label: 'task request held',
    });
    await tasksOf(stack).sweep(Date.now() + 21 * 60_000);
    const run = await runOf(stack, started.taskId);
    expect(run.status).toBe('failed');
    expect(run.errorReason).toBe('stalled');
    expect(run.error).toContain('长时间没有进展');
    const failure = (await entries(stack, started.taskId)).at(-1);
    expect(failure).toMatchObject({ phase: 'failure', status: 'failed' });
    const entryId = (await domain(stack).messages.terminalTaskEvent(started.taskId))!.id;
    const wake = await waitFor(
      async () =>
        (await wakeRuns(stack, conv.id)).find((r) => r.triggerMessageIds[0] === entryId) ?? null,
      { label: 'wake run', timeoutMs: 15_000 },
    );
    expect(wake.triggerMessageIds).toEqual([entryId]);
    llm.releaseAll();
  }, 30_000);

  it('a model length stop fails the task instead of silently completing empty', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '小截');
    const conv = await openDirect(core, bot.id);
    llm.script('mock-main', [
      step().expect(isTaskRequest('TASK-LENGTH')).replyFinish('length', '写到一半'),
      step().expect(isWakeRequest).replyText('那个任务被截断了'),
    ]);
    const started = await tasksOf(stack).start(turnIdentity(bot.id, conv.id), {
      title: '截断',
      instruction: 'TASK-LENGTH',
      sourceMessageIds: [],
      writes: false,
    });
    const run = await waitRun(stack, started.taskId, ['failed'], 'task failed');
    expect(run.error).toContain('输出达到上限');
    const failure = (await entries(stack, started.taskId)).at(-1);
    expect(failure).toMatchObject({ phase: 'failure', status: 'failed' });
    const entryId = (await domain(stack).messages.terminalTaskEvent(started.taskId))!.id;
    await waitFor(
      async () =>
        (await wakeRuns(stack, conv.id)).find((r) => r.triggerMessageIds[0] === entryId) ?? null,
      { label: 'wake run', timeoutMs: 15_000 },
    );
  }, 30_000);

  it('deleting the conversation or the bot aborts its tasks', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '小艾');
    const conv = await openDirect(core, bot.id);
    const bot2 = await makeBot(core, '小贝');
    const conv2 = await openDirect(core, bot2.id);
    const heldD1 = step().expect(isTaskRequest('TASK-D1')).hold().replyText('不会到达');
    const heldD2 = step().expect(isTaskRequest('TASK-D2')).hold().replyText('不会到达');
    llm.script('mock-main', [heldD1, heldD2]);
    const statuses = new Map<string, string>();
    core.onEvent('run.status', ({ run }) => {
      statuses.set(run.id, run.status);
    });
    const d1 = await tasksOf(stack).start(turnIdentity(bot.id, conv.id), {
      title: 'd1',
      instruction: 'TASK-D1',
      sourceMessageIds: [],
      writes: false,
    });
    const d2 = await tasksOf(stack).start(turnIdentity(bot2.id, conv2.id), {
      title: 'd2',
      instruction: 'TASK-D2',
      sourceMessageIds: [],
      writes: false,
    });
    await waitRun(stack, d1.taskId, ['running'], 'd1 running');
    await waitRun(stack, d2.taskId, ['running'], 'd2 running');
    expect(tasksOf(stack).launchedCount()).toBe(2);

    await core.rpc.call('conversations.delete', { id: conv.id });
    expect(statuses.get(d1.taskId)).toBe('cancelled');
    // The engine's abort lands when the in-flight model call returns, and an
    // execution whose run rows were deleted under it may never come back:
    // the stopped execution keeps its slot until the reaper evicts it.
    // On some platforms abort already unwinds and frees the slot before
    // release(); either way, after release + sweep only d2 should remain.
    heldD1.release();
    await tasksOf(stack).sweep(Date.now() + 2 * 60_000);
    expect(tasksOf(stack).launchedCount()).toBe(1);

    await core.rpc.call('bots.delete', { id: bot2.id });
    expect(statuses.get(d2.taskId)).toBe('cancelled');
    heldD2.release();
    await tasksOf(stack).sweep(Date.now() + 2 * 60_000);
    expect(tasksOf(stack).launchedCount()).toBe(0);
    llm.releaseAll();
    // Cancelled tasks never wake anyone (and the deleted bot has no runs left).
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(await wakeRuns(stack, conv2.id)).toHaveLength(0);
    expect(llm.requests().filter(isWakeRequest)).toHaveLength(0);
  }, 30_000);
});

describe('D75 task recovery (§3.2 修复, §7.4)', () => {
  async function seedTask(
    core: CoreHarness,
    input: { botId: string; conversationId: string; title: string; status: Run['status'] },
  ): Promise<Run> {
    const { runs, messages } = core.services.domain!;
    const task = await runs.create({
      botId: input.botId,
      conversationId: input.conversationId,
      loopType: 'task',
      triggerReason: null,
      triggerMessageIds: [],
      taskTitle: input.title,
      taskWrites: false,
      originRunId: 'run_turn_old',
    });
    await messages.appendTaskEvent({
      conversationId: input.conversationId,
      ownerBotId: input.botId,
      taskId: task.id,
      phase: 'brief',
      text: input.title,
      title: input.title,
      writes: false,
    });
    return input.status === 'queued' ? task : await runs.update(task.id, { status: input.status });
  }

  it('repairs unsettled tasks before the blanket interruption and re-delivers unconsumed results', async () => {
    const home = await mkdtemp(path.join(tmpdir(), 'kepcup-tasks-'));
    const keystore = createMemoryKeystore();
    try {
      const first = await boot(home, keystore);
      const bot = await makeBot(first.core, '小艾');
      const conv = await openDirect(first.core, bot.id);
      const { runs, messages } = first.core.services.domain!;
      const scope = { botId: bot.id, conversationId: conv.id };
      // A: crashed after the result entry, before the terminal row.
      const a = await seedTask(first.core, { ...scope, title: 'TASK-A', status: 'running' });
      await messages.appendTaskEvent({
        ...scope,
        ownerBotId: bot.id,
        taskId: a.id,
        phase: 'result',
        text: 'RESULT-A',
        status: 'completed',
      });
      // B: crashed mid-run (waiting for an approval), no entry.
      const b = await seedTask(first.core, {
        ...scope,
        title: 'TASK-B',
        status: 'waiting_approval',
      });
      // C: fully settled but never consumed (crash before delivery).
      const c = await seedTask(first.core, { ...scope, title: 'TASK-C', status: 'running' });
      await messages.appendTaskEvent({
        ...scope,
        ownerBotId: bot.id,
        taskId: c.id,
        phase: 'failure',
        text: '任务失败：FAILED-C',
        status: 'failed',
        error: 'FAILED-C',
      });
      await runs.update(c.id, { status: 'failed', error: 'FAILED-C' });
      // A plain response run left running is still blanket-interrupted.
      const r = await runs.create({
        ...scope,
        loopType: 'turn',
        triggerReason: 'direct',
        triggerMessageIds: [],
      });
      await runs.update(r.id, { status: 'running' });
      await first.close();

      const second = await boot(home, keystore, (llm) =>
        llm.script('mock-main', [
          step().expect(isWakeRequest).replyText('收到 1'),
          step().expect(isWakeRequest).replyText('收到 2'),
          step().expect(isWakeRequest).replyText('收到 3'),
          step().replyText('收到 4'),
        ]),
      );
      try {
        const after = async (id: string) => second.core.services.domain!.runs.getOrThrow(id);
        const phases = async (id: string) =>
          (await second.core.services.domain!.messages.taskEvents(id)).map(
            (m) => m.content as TaskEventContent,
          );
        // A adopts its entry's status — not interrupted — and keeps one terminal entry.
        expect((await after(a.id)).status).toBe('completed');
        expect((await phases(a.id)).map((e) => e.phase)).toEqual(['brief', 'result']);
        // B: failure entry first, then interrupted.
        expect((await after(b.id)).status).toBe('interrupted');
        expect((await phases(b.id)).map((e) => e.phase)).toEqual(['brief', 'failure']);
        expect((await phases(b.id))[1]).toMatchObject({ status: 'interrupted' });
        expect((await after(c.id)).status).toBe('failed');
        expect((await after(r.id)).status).toBe('interrupted');

        // 审查 I-3：对账把 A、B、C 三条终态条目合进同一批（一轮）——同批多条结果走
        // 消费门。第一轮只回「收到 1」、既没接续也没宣告 → 三条都暂缓（不消费）。
        await waitFor(
          async () => {
            const runs = await wakeRuns(second, conv.id);
            return runs.some((r) => r.status === 'completed') ? true : null;
          },
          { label: 'first wake turn completed', timeoutMs: 20_000 },
        );
        await waitFor(
          () => (second.core.services.orchestrator!.isMailboxIdle(bot.id, conv.id) ? true : null),
          { label: 'mailbox idle after first wake', timeoutMs: 20_000 },
        );
        expect((await wakeRuns(second, conv.id)).length).toBeGreaterThan(0);
        const seen = JSON.stringify(second.llm.requestsFor('mock-main').map((q) => q.body));
        expect(seen).toContain('RESULT-A');
        expect(seen).toContain('FAILED-C');
        expect(seen).toContain('应用退出，任务中断');
        for (const id of [a.id, b.id, c.id]) {
          expect((await after(id)).resultConsumedAt).toBeNull();
        }
        // 延迟提醒（对账在 TASK_REDELIVER_AFTER_MS 后重投一次）仍不宣告 → 到达暂缓
        // 上限（TASK_RESULT_GATE_MAX_DEFERRALS=1）强制消费并记 warn，不反复重投。
        await second.core.services.orchestrator!.tasks.sweep(
          Date.now() + TASK_REDELIVER_AFTER_MS + 60_000,
        );
        for (const id of [a.id, b.id, c.id]) {
          await waitFor(async () => ((await after(id)).resultConsumedAt !== null ? true : null), {
            label: `task ${id} consumed`,
            timeoutMs: 20_000,
          });
        }
      } finally {
        await second.close();
      }
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }, 60_000);

  it('a submitted task survives a restart and is re-queued', async () => {
    const home = await mkdtemp(path.join(tmpdir(), 'kepcup-tasks-'));
    const keystore = createMemoryKeystore();
    try {
      const first = await boot(home, keystore);
      const bot = await makeBot(first.core, '小艾');
      const conv = await openDirect(first.core, bot.id);
      const task = await seedTask(first.core, {
        botId: bot.id,
        conversationId: conv.id,
        title: 'TASK-REQUEUE',
        status: 'queued',
      });
      await first.close();

      const second = await boot(home, keystore, (llm) =>
        llm.script('mock-main', [
          step().expect(isTaskRequest('TASK-REQUEUE')).replyToolCall('skip_reply', { reason: 'x' }),
        ]),
      );
      try {
        const settled = await waitFor(
          async () => {
            const run = await second.core.services.domain!.runs.get(task.id);
            return run !== null && run.status !== 'queued' && run.status !== 'running' ? run : null;
          },
          { label: 're-queued task settled', timeoutMs: 15_000 },
        );
        expect(settled.status).toBe('completed');
        expect(settled.resultConsumedAt).not.toBeNull();
      } finally {
        await second.close();
      }
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }, 30_000);
});

describe('D115/D116 用户直注与每 Bot 任务列表（docs/design/56）', () => {
  it('injectById：运行中任务直注 delivered，条目照写 Bot 私有时间线，不产生对话消息', async () => {
    const stack = await start();
    const { llm } = stack;
    const bot = await makeBot(stack.core, '小艾');
    const conv = await openDirect(stack.core, bot.id);
    const held = step().expect(isTaskRequest('TASK-USER-INJECT')).hold().replyText('不会到达');
    llm.script('mock-main', [held]);
    const started = await tasksOf(stack).start(turnIdentity(bot.id, conv.id), {
      title: '用户直注',
      instruction: 'TASK-USER-INJECT',
      sourceMessageIds: [],
      writes: false,
    });
    await waitRun(stack, started.taskId, ['running'], 'task running');
    await waitFor(() => (llm.requestsFor('mock-main').length >= 1 ? true : null), {
      label: 'task request held',
    });

    // 身份从 run 行取（不经过对话轮）：与 inject_task 同一注入路径。
    const injected = await tasksOf(stack).injectById(started.taskId, '顺便看看 README');
    expect(injected.delivery).toBe('delivered');
    const phases = await entries(stack, started.taskId);
    expect(phases.map((e) => e.phase)).toEqual(['brief', 'inject']);
    expect(phases[1]).toMatchObject({ delivery: 'delivered', text: '顺便看看 README' });
    // 直注不产生对话消息：条目是 Bot 私有的 task_event，可见消息里没有它。
    const visible = await domain(stack).messages.listVisible(conv.id, { limit: 100 });
    expect(
      visible.some((m) => 'text' in m.content && m.content.text.includes('顺便看看 README')),
    ).toBe(false);
    held.release();
    llm.releaseAll();
    await waitRun(
      stack,
      started.taskId,
      ['completed', 'failed', 'cancelled', 'interrupted'],
      'inject task settled',
    );
  }, 30_000);

  it('injectById：终态任务拒绝（RUN_ALREADY_FINISHED）；任务不存在 / 非 task loop → NOT_FOUND', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '小艾');
    const conv = await openDirect(core, bot.id);
    llm.script('mock-main', [
      step().expect(isTaskRequest('TASK-INJECT-DONE')).replyText('DONE'),
      step().expect(isWakeRequest).replyText('好'),
    ]);
    const started = await tasksOf(stack).start(turnIdentity(bot.id, conv.id), {
      title: '已完成',
      instruction: 'TASK-INJECT-DONE',
      sourceMessageIds: [],
      writes: false,
    });
    await waitRun(stack, started.taskId, ['completed'], 'task completed');
    await expect(tasksOf(stack).injectById(started.taskId, '晚了一步')).rejects.toMatchObject({
      code: 'RUN_ALREADY_FINISHED',
    });
    // 任务 id 不存在 → NOT_FOUND（对话轮身份 run_turn_1 只是伪 identity，无 runs 行）。
    await expect(tasksOf(stack).injectById('run_missing', 'x')).rejects.toThrow(/找不到任务/);
    await expect(tasksOf(stack).injectById('run_turn_1', 'x')).rejects.toThrow(/找不到任务/);
  }, 30_000);

  it('injectById 附件直注：运行中 steer 携附件元数据并 claim 到注入条目，模型收到 image blocks', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '小艾');
    const conv = await openDirect(core, bot.id);
    const att = (await core.rpc.call('attachments.upload', {
      conversationId: conv.id,
      fileName: 'photo.png',
      mime: 'image/png',
      bytesBase64: 'aGVsbG8=',
    })) as { attachment: { id: string; size: number } };

    const held = step().expect(isTaskRequest('TASK-INJECT-ATTACH')).hold().replyText('不会到达');
    llm.script('mock-main', [held, step().replyText('收到附件')]);
    const started = await tasksOf(stack).start(turnIdentity(bot.id, conv.id), {
      title: '附件直注',
      instruction: 'TASK-INJECT-ATTACH',
      sourceMessageIds: [],
      writes: false,
    });
    await waitRun(stack, started.taskId, ['running'], 'task running');
    await waitFor(() => (llm.requestsFor('mock-main').length >= 1 ? true : null), {
      label: 'task request held',
    });

    const injected = await tasksOf(stack).injectById(started.taskId, '顺便看看这张图', [
      att.attachment.id,
    ]);
    expect(injected.delivery).toBe('delivered');

    // steer 步骤携带附件元数据（任务时间线 chip 的数据源）。
    const { steps } = (await core.rpc.call('runs.steps', { runId: started.taskId })) as {
      steps: Array<{ type: string; payload: Record<string, unknown> }>;
    };
    const steer = steps.filter((s) => s.type === 'steer').at(-1);
    expect(steer).toBeDefined();
    expect(String(steer!.payload['text'])).toContain('顺便看看这张图');
    expect(steer!.payload['attachments']).toEqual([
      {
        id: att.attachment.id,
        fileName: 'photo.png',
        mime: 'image/png',
        size: att.attachment.size,
      },
    ]);

    // 附件已 claim 到注入条目（status 'sent'）；TaskView.injects 带附件元数据
    // 与模型 ref（任务卡不渲染附件）。
    const status = (await core.rpc.call('attachments.status', {
      conversationId: conv.id,
      ids: [att.attachment.id],
    })) as { statuses: Array<{ id: string; state: string }> };
    expect(status.statuses[0]).toEqual({ id: att.attachment.id, state: 'sent' });
    const view = await tasksOf(stack).view(started.taskId);
    expect(view?.injects[0]?.attachments).toEqual([
      {
        id: att.attachment.id,
        fileName: 'photo.png',
        mime: 'image/png',
        size: att.attachment.size,
      },
    ]);
    expect(view?.model).not.toBeNull();

    // 放行后注入进入下一请求：image block 到达模型（mock-main 声明 input image）。
    held.release();
    await waitFor(() => (llm.requestsFor('mock-main').length >= 2 ? true : null), {
      label: 'steered request',
    });
    const bodies = JSON.stringify(llm.requestsFor('mock-main').map((q) => q.body));
    expect(bodies).toContain('aGVsbG8=');
  }, 30_000);

  it('injectById 附件直注：他人会话 / 已占用的附件 → INVALID_INPUT', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '小艾');
    const other = await makeBot(core, '小丁');
    const conv = await openDirect(core, bot.id);
    const otherConv = await openDirect(core, other.id);
    const foreign = (await core.rpc.call('attachments.upload', {
      conversationId: otherConv.id,
      fileName: 'x.png',
      mime: 'image/png',
      bytesBase64: 'aGVsbG8=',
    })) as { attachment: { id: string } };
    const mine = (await core.rpc.call('attachments.upload', {
      conversationId: conv.id,
      fileName: 'mine.png',
      mime: 'image/png',
      bytesBase64: 'aGVsbG8=',
    })) as { attachment: { id: string } };

    llm.script('mock-main', [
      step().expect(isTaskRequest('TASK-INJECT-GUARD')).hold().replyText('不会到达'),
    ]);
    const started = await tasksOf(stack).start(turnIdentity(bot.id, conv.id), {
      title: '附件校验',
      instruction: 'TASK-INJECT-GUARD',
      sourceMessageIds: [],
      writes: false,
    });
    await waitRun(stack, started.taskId, ['running'], 'task running');

    await expect(
      stack.core.rpc.call('tasks.inject', {
        taskId: started.taskId,
        text: '拿别人的附件',
        attachmentIds: [foreign.attachment.id],
      }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });

    // 先把 mine 占用掉（直发对话消息），再注入 → 已被占用。
    await stack.core.rpc.call('messages.send', {
      conversationId: conv.id,
      text: '先占用',
      attachmentIds: [mine.attachment.id],
    });
    await expect(
      stack.core.rpc.call('tasks.inject', {
        taskId: started.taskId,
        text: '再次占用同一附件',
        attachmentIds: [mine.attachment.id],
      }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    stack.llm.releaseAll();
    await waitRun(stack, started.taskId, ['completed'], 'guard task completed');
  }, 30_000);

  it('未启动任务的附件直注：入简报 <later_instructions>（附件行），启动时图片进视觉通道', async () => {
    const home = await mkdtemp(path.join(tmpdir(), 'kepcup-tasks-'));
    const keystore = createMemoryKeystore();
    try {
      const first = await boot(home, keystore);
      const bot = await makeBot(first.core, '小艾');
      const conv = await openDirect(first.core, bot.id);
      const att = (await first.core.rpc.call('attachments.upload', {
        conversationId: conv.id,
        fileName: 'photo.png',
        mime: 'image/png',
        bytesBase64: 'aGVsbG8=',
      })) as { attachment: { id: string } };
      const runs = domain(first).runs;
      const task = await runs.create({
        botId: bot.id,
        conversationId: conv.id,
        loopType: 'task',
        triggerReason: null,
        triggerMessageIds: [],
        taskTitle: 'TASK-INJECT-BRIEF',
        taskWrites: false,
        originRunId: 'run_turn_old',
      });
      await domain(first).messages.appendTaskEvent({
        conversationId: conv.id,
        ownerBotId: bot.id,
        taskId: task.id,
        phase: 'brief',
        text: 'TASK-INJECT-BRIEF',
        title: 'TASK-INJECT-BRIEF',
        writes: false,
      });
      const injected = await tasksOf(first).injectById(task.id, '再补一张截图', [
        att.attachment.id,
      ]);
      expect(injected.delivery).toBe('delivered');
      await first.close();

      const second = await boot(home, keystore, (llm) =>
        llm.script('mock-main', [
          step()
            .expect(isTaskRequest('TASK-INJECT-BRIEF'))
            .replyToolCall('skip_reply', { reason: 'x' }),
        ]),
      );
      try {
        await waitFor(
          async () => {
            const run = await second.core.services.domain!.runs.get(task.id);
            return run !== null && run.status !== 'queued' && run.status !== 'running' ? run : null;
          },
          { label: 'brief-attachment task settled', timeoutMs: 15_000 },
        );
        // 简报的 later_instructions 带附件行；图片本体走视觉通道（image block）。
        const seen = JSON.stringify(second.llm.requestsFor('mock-main').map((q) => q.body));
        expect(seen).toContain('<later_instructions>');
        expect(seen).toContain('再补一张截图');
        expect(seen).toContain('photo.png [image/png]');
        expect(seen).toContain('aGVsbG8=');
      } finally {
        await second.close();
      }
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }, 30_000);

  it('injectById 附件直注：重复 id 去重不自毁；纯附件（text 空）可注入；>4 张只前 4 张进视觉通道', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '小艾');
    const conv = await openDirect(core, bot.id);
    const upload = async (name: string) =>
      (await core.rpc.call('attachments.upload', {
        conversationId: conv.id,
        fileName: name,
        mime: 'image/png',
        bytesBase64: 'aGVsbG8=',
      })) as { attachment: { id: string; size: number } };

    const held = step().expect(isTaskRequest('TASK-INJECT-EDGE')).hold().replyText('不会到达');
    llm.script('mock-main', [held, step().replyText('收到')]);
    const started = await tasksOf(stack).start(turnIdentity(bot.id, conv.id), {
      title: '附件边界',
      instruction: 'TASK-INJECT-EDGE',
      sourceMessageIds: [],
      writes: false,
    });
    await waitRun(stack, started.taskId, ['running'], 'task running');
    await waitFor(() => (llm.requestsFor('mock-main').length >= 1 ? true : null), {
      label: 'task request held',
    });

    // 重复 id：去重后同一附件只 claim 一次，不触发「已被占用」自毁。
    const dup = await upload('dup.png');
    const injected = await tasksOf(stack).injectById(started.taskId, '同一张图说两遍', [
      dup.attachment.id,
      dup.attachment.id,
    ]);
    expect(injected.delivery).toBe('delivered');

    // 纯附件（text 空）注入：steer 文本只有附件行。
    const pure = await upload('pure.png');
    const pureInject = await tasksOf(stack).injectById(started.taskId, '', [pure.attachment.id]);
    expect(pureInject.delivery).toBe('delivered');

    // >4 张：视觉通道只取前 4 张（全部 6 张仍进文本行 / claim）。
    const many = await Promise.all(
      ['1', '2', '3', '4', '5', '6'].map((n) => upload(`many-${n}.png`)),
    );
    const manyInject = await tasksOf(stack).injectById(started.taskId, '六张图', [
      ...many.map((m) => m.attachment.id),
    ]);
    expect(manyInject.delivery).toBe('delivered');

    held.release();
    await waitFor(() => (llm.requestsFor('mock-main').length >= 2 ? true : null), {
      label: 'steered requests',
    });
    // 放行后的请求体（可能多条，也可能把排队 steer 合并进一条）：视觉通道的
    // image block 合计 = 重复 id 1 张 + 纯附件 1 张 + 六张里前 4 张。
    const afterStart = llm
      .requestsFor('mock-main')
      .slice(1)
      .map((q) => JSON.stringify(q.body))
      .join('');
    expect(afterStart.split('aGVsbG8=').length - 1).toBe(6);
    // 纯附件注入的 steer 文本只有附件行（无正文指令）。
    const { steps } = (await core.rpc.call('runs.steps', { runId: started.taskId })) as {
      steps: Array<{ type: string; payload: Record<string, unknown> }>;
    };
    const steers = steps.filter((s) => s.type === 'steer');
    const pureSteerText = String(steers[1]!.payload['text']);
    expect(pureSteerText).toContain('pure.png [image/png]');
    expect(pureSteerText).not.toContain('<source_messages>');
  }, 30_000);

  it('listByBotViews：跨对话全集、按 created_at 倒序、不混入其它 Bot 的任务；limit 截断', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '小艾');
    const other = await makeBot(core, '小丁');
    const conv = await openDirect(core, bot.id);
    const otherConv = await openDirect(core, other.id);
    const project = await makeProject(core, '直注项目', [bot.id, other.id], { leadBotId: bot.id });
    llm.script('mock-main', [
      step().expect(isTaskRequest('TASK-BYBOT-A1')).replyText('A1 完成'),
      step().expect(isTaskRequest('TASK-BYBOT-O1')).replyText('O1 完成'),
      step().expect(isTaskRequest('TASK-BYBOT-A2')).replyText('A2 完成'),
      step().expect(isTaskRequest('TASK-BYBOT-P1')).replyText('P1 完成'),
      step().expect(isWakeRequest).replyText('好'),
      step().expect(isWakeRequest).replyText('好'),
      step().expect(isWakeRequest).replyText('好'),
      step().expect(isWakeRequest).replyText('好'),
    ]);
    const startAs = (identity: RunIdentity, instruction: string, title: string) =>
      tasksOf(stack).start(identity, {
        title,
        instruction,
        sourceMessageIds: [],
        writes: false,
      });
    const a1 = await startAs(
      turnIdentity(bot.id, conv.id, 'run_turn_a1'),
      'TASK-BYBOT-A1',
      '直聊一',
    );
    await new Promise((resolve) => setTimeout(resolve, 5));
    const o1 = await startAs(
      { runId: 'run_turn_o1', botId: other.id, conversationId: otherConv.id, loopType: 'turn' },
      'TASK-BYBOT-O1',
      '别人的',
    );
    await new Promise((resolve) => setTimeout(resolve, 5));
    const a2 = await startAs(
      turnIdentity(bot.id, conv.id, 'run_turn_a2'),
      'TASK-BYBOT-A2',
      '直聊二',
    );
    await new Promise((resolve) => setTimeout(resolve, 5));
    const p1 = await startAs(
      { runId: 'run_turn_p1', botId: bot.id, conversationId: project.id, loopType: 'turn' },
      'TASK-BYBOT-P1',
      '项目里的',
    );
    for (const id of [a1.taskId, o1.taskId, a2.taskId, p1.taskId]) {
      await waitRun(stack, id, ['completed'], `task ${id} completed`);
    }

    const views = await tasksOf(stack).listByBotViews(bot.id, 100);
    // 直聊两条 + 项目一条，跨对话全集；created_at 间隔 5ms → 严格倒序。
    expect(views.map((view) => view.taskId)).toEqual([p1.taskId, a2.taskId, a1.taskId]);
    expect(views.some((view) => view.taskId === o1.taskId)).toBe(false);
    // limit 截断取最新。
    const limited = await tasksOf(stack).listByBotViews(bot.id, 2);
    expect(limited.map((view) => view.taskId)).toEqual([p1.taskId, a2.taskId]);
    // 其它 Bot 只看到自己的。
    expect((await tasksOf(stack).listByBotViews(other.id, 100)).map((view) => view.taskId)).toEqual(
      [o1.taskId],
    );
  }, 30_000);
});
