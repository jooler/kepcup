import { afterEach, describe, expect, it } from 'vitest';
import type { Message, Run, TaskEventContent } from '@kepcup/shared';
import { TASK_REDELIVER_AFTER_MS } from '@kepcup/shared';
import {
  createTestStack,
  isTaskRequest,
  listRuns,
  makeBot,
  openDirect,
  sendBatch,
  step,
  waitFor,
  type CoreHarness,
  type MockChatRequest,
  type TestStack,
} from '@kepcup/testkit';

/**
 * P0-A / P0-B / P1 端到端验收：
 * - 终态任务条目带来源元数据（标题 / 链根 / 前序 / 来源用户原话 / 来源轮摘要），
 *   结果唤醒请求里出现 `<task_origin>`；
 * - 未收尾任务链段 `<task_chain>` 在穿插大量消息（超出 legacy 30 条窗口）后仍带出
 *   链根用户原话与当前任务状态；
 * - 结果与用户消息合并成同一轮且模型没接续 / 没宣告时，结果不被消费；对账延迟
 *   重投一次后，模型在回复里点明任务标题才消费；
 * - 多步链（continues_task_id）的终态结果唤醒轮接续下一步，并在全部完成后显式
 *   宣告：链根 / 前序 / 来源轮摘要都在 `<task_origin>` 里，结果被消费。
 */

const stacks: TestStack[] = [];

afterEach(async () => {
  for (const stack of stacks.splice(0)) {
    stack.llm.releaseAll();
    await stack.cleanup();
  }
});

function domain(stack: { core: CoreHarness }) {
  return stack.core.services.domain!;
}

function orchestrator(stack: { core: CoreHarness }) {
  return stack.core.services.orchestrator!;
}

function textOf(message: Message | null | undefined): string {
  if (message == null) return '';
  return message.content !== undefined && 'text' in message.content ? message.content.text : '';
}

function waitVisible(stack: TestStack, conversationId: string, fragment: string): Promise<Message> {
  return waitFor(
    async () => {
      const { messages } = (await stack.core.rpc.call('messages.list', {
        conversationId,
        limit: 200,
      })) as { messages: Message[] };
      return messages.find((m) => textOf(m).includes(fragment)) ?? null;
    },
    { label: `visible message ${fragment}`, timeoutMs: 30_000 },
  );
}

async function waitIdle(stack: TestStack, botId: string, conversationId: string): Promise<void> {
  await waitFor(() => (orchestrator(stack).isMailboxIdle(botId, conversationId) ? true : null), {
    label: 'mailbox idle',
    timeoutMs: 20_000,
  });
}

async function waitTaskStatus(
  stack: TestStack,
  taskId: string,
  status: Run['status'],
): Promise<Run> {
  return waitFor(
    async () => {
      const run = await domain(stack).runs.get(taskId);
      return run !== null && run.status === status ? run : null;
    },
    { label: `task ${taskId} ${status}`, timeoutMs: 30_000 },
  );
}

function wakeRequests(llm: TestStack['llm']): MockChatRequest[] {
  return llm
    .requestsFor('mock-main')
    .filter((req) => !isTaskRequest(req) && req.lastUserText().includes('<trigger reason="task"'));
}

function toolResultTexts(request: MockChatRequest): string[] {
  return (request.body.messages ?? [])
    .filter((m) => m.role === 'tool')
    .map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)));
}

describe('长任务多轮续跑：任务来源 / 任务链 / 压缩锚点 / 结果消费门', () => {
  it('writes task_origin metadata on the terminal entry and renders it in the result wake trigger', async () => {
    const stack = await createTestStack();
    stacks.push(stack);
    const { core, llm } = stack;
    const bot = await makeBot(core, '写手');
    const conv = await openDirect(core, bot.id);

    llm.script('mock-main', [
      step()
        .inTurn()
        .expect((req) => req.lastUserText().includes('请帮我补全 parser 的测试'))
        .replyTextAndToolCall('我先派个任务', 'start_task', {
          title: '补全测试',
          instruction: '为 parser 补单测',
          source_message_ids: [],
          writes: false,
          continue_turn: true,
        }),
      step()
        .inTurn()
        .expect((req) => toolResultTexts(req).some((t) => t.includes('已派出任务')))
        .replyText('已派任务'),
      step().inTask().replyText('TASK-DONE 补齐 14 个用例'),
      step()
        .inTurn()
        .expect((req) => req.lastUserText().includes('TASK-DONE'))
        .replyText('补全测试做完了：新增 14 个用例'),
    ]);

    await sendBatch(core, conv.id, ['请帮我补全 parser 的测试']);
    const reply = await waitVisible(stack, conv.id, '补全测试做完了');
    expect(textOf(reply)).toContain('新增 14 个用例');

    const tasks = await domain(stack).runs.listTasks({ conversationId: conv.id, botId: bot.id });
    expect(tasks).toHaveLength(1);
    const task = tasks[0]!;
    const terminal = await domain(stack).messages.terminalTaskEvent(task.id);
    expect(terminal).not.toBeNull();
    const content = terminal!.content as TaskEventContent;
    expect(content.phase).toBe('result');
    expect(content.title).toBe('补全测试');
    expect(content.chainRootId).toBe(task.id);
    expect(content.originRunId).toBe(task.originRunId);
    expect(content.originRunId).not.toBeNull();
    expect(content.sourceMessageIds).toEqual([expect.stringMatching(/^msg_/)]);

    const wake = wakeRequests(llm).find((req) => req.lastUserText().includes('TASK-DONE'));
    expect(wake).toBeDefined();
    const body = wake!.lastUserText();
    expect(body).toContain('<task_origin>');
    expect(body).toContain('来源用户原话');
    expect(body).toContain('请帮我补全 parser 的测试');
    expect(body).toContain('来源轮摘要');
    expect(body).toContain('start_task');
    expect(body).toContain('补全测试');
  }, 45_000);

  it('keeps the unfinished <task_chain> segment with the root user words after the recent window loses them', async () => {
    const stack = await createTestStack();
    stacks.push(stack);
    const { core, llm } = stack;
    const bot = await makeBot(core, '写手');
    const conv = await openDirect(core, bot.id);

    const taskStep = step().inTask().hold().replyText('HELD-TASK 稍后完成');
    const chatterSteps = Array.from({ length: 20 }, (_, index) =>
      step()
        .inTurn()
        .expect((req) => req.lastUserText().includes(`穿插闲聊 ${index}`))
        .replyText(`收到闲聊 ${index}`),
    );
    llm.script('mock-main', [
      step()
        .inTurn()
        .expect((req) => req.lastUserText().includes('ROOT-INSTR 原始长任务指令'))
        .replyToolCall('start_task', {
          title: '长线分析',
          instruction: '分多步完成长线分析',
          source_message_ids: [],
          writes: false,
          continue_turn: false,
        }),
      taskStep,
      ...chatterSteps,
    ]);

    const [rootMessage] = await sendBatch(core, conv.id, ['ROOT-INSTR 原始长任务指令']);
    await waitFor(() => (taskStep.consumed ? true : null), {
      label: 'task request held',
      timeoutMs: 20_000,
    });
    const tasks = await domain(stack).runs.listTasks({ conversationId: conv.id, botId: bot.id });
    expect(tasks).toHaveLength(1);

    for (let index = 0; index < 20; index += 1) {
      await sendBatch(core, conv.id, [`穿插闲聊 ${index}`]);
      await waitVisible(stack, conv.id, `收到闲聊 ${index}`);
      await waitIdle(stack, bot.id, conv.id);
    }

    const lastRequest = llm
      .requestsFor('mock-main')
      .filter((req) => !isTaskRequest(req) && req.lastUserText().includes('穿插闲聊 19'))
      .at(-1);
    expect(lastRequest).toBeDefined();
    const lastBody = lastRequest!.lastUserText();
    // 原始用户消息已被 legacy 30 条窗口挤掉（消息 id 不在上下文里），但常驻
    // <task_chain> 仍带着链根用户原话与当前任务状态。
    expect(lastBody).not.toContain(rootMessage!.id);
    expect(lastBody).toContain('<task_chain>');
    expect(lastBody).toContain('链根用户原话');
    expect(lastBody).toContain('ROOT-INSTR 原始长任务指令');
    expect(lastBody).toContain('长线分析');
    expect(lastBody).toContain('running');
    taskStep.release();
  }, 60_000);

  it('holds the result of a merged turn until the bot declares or continues it, then consumes after the delayed reminder', async () => {
    const stack = await createTestStack();
    stacks.push(stack);
    const { core, llm } = stack;
    const bot = await makeBot(core, '写手');
    const conv = await openDirect(core, bot.id);

    const taskStep = step().inTask().hold().replyText('T1-RESULT 第一步做完');
    // skip_reply 不做发送前吸收（pre-send check 只覆盖最终回复与 send_message）；
    // 用户新消息会被中途 steer 进 U2 轮，所以这里用「编辑 U2 已见消息」的
    // message_edited 事件批（不能 steer，留在 mailbox 缓冲里）与任务结果合并成一轮。
    const u2Step = step()
      .inTurn()
      .expect((req) => req.lastUserText().includes('顺便问个事'))
      .hold()
      .replyToolCall('skip_reply', { reason: 'holding' });
    const mergedTurn = step()
      .inTurn()
      .expect(
        (req) =>
          req.lastUserText().includes('<trigger reason="task"') &&
          req.lastUserText().includes('event="message_edited"'),
      )
      .replyText('好的，记下了');
    const reminderTurn = step()
      .inTurn()
      .expect(
        (req) =>
          req.lastUserText().includes('<trigger reason="task"') &&
          !req.lastUserText().includes('event="message_edited"'),
      )
      .replyText('任务 长任务甲 已完成，已无后续步骤');

    llm.script('mock-main', [
      step()
        .inTurn()
        .expect((req) => req.lastUserText().includes('开始长任务'))
        .replyToolCall('start_task', {
          title: '长任务甲',
          instruction: '做第一步',
          source_message_ids: [],
          writes: false,
          continue_turn: false,
        }),
      taskStep,
      u2Step,
      mergedTurn,
      reminderTurn,
    ]);

    await sendBatch(core, conv.id, ['开始长任务']);
    await waitFor(() => (taskStep.consumed ? true : null), {
      label: 'task request held',
      timeoutMs: 20_000,
    });
    const tasks = await domain(stack).runs.listTasks({ conversationId: conv.id, botId: bot.id });
    expect(tasks).toHaveLength(1);
    const taskId = tasks[0]!.id;

    const u2Sent = await sendBatch(core, conv.id, ['顺便问个事']);
    await waitFor(() => (u2Step.consumed ? true : null), {
      label: 'U2 turn held',
      timeoutMs: 20_000,
    });
    // Task settles while U2's turn is running → its result buffers; the edit of the
    // message U2 already saw buffers as a message_edited event batch too.
    taskStep.release();
    await waitTaskStatus(stack, taskId, 'completed');
    await core.rpc.call('messages.edit', { id: u2Sent[0]!.id, text: '顺便问个事（改）' });
    u2Step.release();
    await waitVisible(stack, conv.id, '好的，记下了');
    await waitIdle(stack, bot.id, conv.id);

    // Merged batch (task result + message_edited): the bot answered but neither
    // continued nor declared the task result → the consumption gate leaves it unconsumed.
    expect((await domain(stack).runs.getOrThrow(taskId)).resultConsumedAt).toBeNull();
    const mergedRequest = llm
      .requestsFor('mock-main')
      .filter(
        (req) =>
          !isTaskRequest(req) &&
          req.lastUserText().includes('<trigger reason="task"') &&
          req.lastUserText().includes('event="message_edited"'),
      )
      .at(-1);
    expect(mergedRequest).toBeDefined();
    expect(mergedRequest!.lastUserText()).toContain('<task_chain>');
    expect(mergedRequest!.lastUserText()).toContain('长任务甲');

    // The reconciliation re-delivers after TASK_REDELIVER_AFTER_MS (one reminder).
    await orchestrator(stack).tasks.sweep(Date.now() + TASK_REDELIVER_AFTER_MS + 60_000);
    await waitVisible(stack, conv.id, '任务 长任务甲 已完成');
    await waitIdle(stack, bot.id, conv.id);
    expect((await domain(stack).runs.getOrThrow(taskId)).resultConsumedAt).not.toBeNull();
    const reminderRequest = llm
      .requestsFor('mock-main')
      .filter(
        (req) =>
          !isTaskRequest(req) &&
          req.lastUserText().includes('<trigger reason="task"') &&
          !req.lastUserText().includes('event="message_edited"'),
      )
      .at(-1);
    expect(reminderRequest).toBeDefined();
    expect(reminderRequest!.lastUserText()).toContain('<task_origin>');
    expect(reminderRequest!.lastUserText()).toContain('长任务甲');
  }, 60_000);

  it('continues a multi-step chain via continues_task_id: origin shows chain root / previous / origin turn summary and both results are consumed', async () => {
    const stack = await createTestStack();
    stacks.push(stack);
    const { core, llm } = stack;
    const bot = await makeBot(core, '写手');
    const conv = await openDirect(core, bot.id);

    llm.script('mock-main', [
      step()
        .inTurn()
        .expect((req) => req.lastUserText().includes('请分两步做这件长活'))
        .replyToolCall('start_task', {
          title: '第一步任务',
          instruction: '做第一步',
          source_message_ids: [],
          writes: false,
          continue_turn: false,
        }),
      step()
        .inTask()
        .expect((req) => JSON.stringify(req.body).includes('做第一步'))
        .replyText('STEP1-DONE 第一步完成'),
      step()
        .inTurn()
        .expect((req) => req.lastUserText().includes('STEP1-DONE'))
        .replyToolCall('start_task', (req: MockChatRequest) => {
          const found = /任务 (run_[A-Za-z0-9_]+)→你（结果）/.exec(req.lastUserText());
          return {
            title: '第二步任务',
            instruction: '做第二步',
            source_message_ids: [],
            writes: false,
            continues_task_id: found?.[1] ?? '',
            continue_turn: true,
          };
        }),
      step()
        .inTurn()
        .expect((req) => toolResultTexts(req).some((text) => text.includes('已派出任务')))
        .replyText('已接续第二步'),
      step()
        .inTask()
        .expect((req) => JSON.stringify(req.body).includes('做第二步'))
        .replyText('STEP2-DONE 第二步完成'),
      step()
        .inTurn()
        .expect((req) => req.lastUserText().includes('STEP2-DONE'))
        .replyText('第二步任务已完成，全部工作结束'),
    ]);

    await sendBatch(core, conv.id, ['请分两步做这件长活']);
    await waitVisible(stack, conv.id, '第二步任务已完成');
    await waitIdle(stack, bot.id, conv.id);

    const tasks = (
      await domain(stack).runs.listTasks({ conversationId: conv.id, botId: bot.id })
    ).sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
    expect(tasks).toHaveLength(2);
    const [t1, t2] = tasks;
    expect(t2!.continuedFromRunIds).toEqual([t1!.id]);
    expect(t2!.originRunId).not.toBe(t1!.originRunId);
    expect((await domain(stack).runs.getOrThrow(t1!.id)).resultConsumedAt).not.toBeNull();
    expect((await domain(stack).runs.getOrThrow(t2!.id)).resultConsumedAt).not.toBeNull();

    const terminal2 = await domain(stack).messages.terminalTaskEvent(t2!.id);
    const content2 = terminal2!.content as TaskEventContent;
    expect(content2.title).toBe('第二步任务');
    expect(content2.chainRootId).toBe(t1!.id);
    expect(content2.continuesTaskId).toBe(t1!.id);
    expect(content2.sourceMessageIds).toEqual([expect.stringMatching(/^msg_/)]);

    const wake2 = wakeRequests(llm).find((req) => req.lastUserText().includes('STEP2-DONE'));
    expect(wake2).toBeDefined();
    const body2 = wake2!.lastUserText();
    expect(body2).toContain('<task_origin>');
    expect(body2).toContain(`链根 ${t1!.id}`);
    expect(body2).toContain(`前序 ${t1!.id}`);
    expect(body2).toContain('来源用户原话');
    expect(body2).toContain('请分两步做这件长活');
    // 来源轮摘要来自「接续第二步」的那一轮（含第二步的派单参数）。
    expect(body2).toContain('做第二步');
    expect(body2).toContain('start_task');
  }, 60_000);

  it('forcibly consumes after the deferral limit when the reminder still neither continues nor declares (no redelivery loop)', async () => {
    const stack = await createTestStack();
    stacks.push(stack);
    const { core, llm } = stack;
    const bot = await makeBot(core, '写手');
    const conv = await openDirect(core, bot.id);

    const taskStep = step().inTask().hold().replyText('T1-RESULT 第一步做完');
    const u2Step = step()
      .inTurn()
      .expect((req) => req.lastUserText().includes('顺便问个事'))
      .hold()
      .replyToolCall('skip_reply', { reason: 'holding' });
    const mergedTurn = step()
      .inTurn()
      .expect(
        (req) =>
          req.lastUserText().includes('<trigger reason="task"') &&
          req.lastUserText().includes('event="message_edited"'),
      )
      .replyText('好的，记下了');
    const reminderTurn = step()
      .inTurn()
      .expect(
        (req) =>
          req.lastUserText().includes('<trigger reason="task"') &&
          !req.lastUserText().includes('event="message_edited"'),
      )
      .replyText('知道了，稍后处理');

    llm.script('mock-main', [
      step()
        .inTurn()
        .expect((req) => req.lastUserText().includes('开始长任务'))
        .replyToolCall('start_task', {
          title: '长任务乙',
          instruction: '做第一步',
          source_message_ids: [],
          writes: false,
          continue_turn: false,
        }),
      taskStep,
      u2Step,
      mergedTurn,
      reminderTurn,
    ]);

    await sendBatch(core, conv.id, ['开始长任务']);
    await waitFor(() => (taskStep.consumed ? true : null), { label: 'task request held' });
    const tasks = await domain(stack).runs.listTasks({ conversationId: conv.id, botId: bot.id });
    const taskId = tasks[0]!.id;
    const u2Sent = await sendBatch(core, conv.id, ['顺便问个事']);
    await waitFor(() => (u2Step.consumed ? true : null), { label: 'U2 turn held' });
    taskStep.release();
    await waitTaskStatus(stack, taskId, 'completed');
    // 用户新消息会被 steer 进运行中的轮；编辑已见消息走 message_edited 事件批（缓冲），
    // 与任务结果在 release 时合并成一轮。
    await core.rpc.call('messages.edit', { id: u2Sent[0]!.id, text: '顺便问个事（改）' });
    u2Step.release();
    await waitVisible(stack, conv.id, '好的，记下了');
    await waitIdle(stack, bot.id, conv.id);
    expect((await domain(stack).runs.getOrThrow(taskId)).resultConsumedAt).toBeNull();

    // First reminder: still neither continued nor declared → deferral limit reached →
    // forced consumption (warn logged), no further redelivery loop.
    await orchestrator(stack).tasks.sweep(Date.now() + TASK_REDELIVER_AFTER_MS + 60_000);
    await waitVisible(stack, conv.id, '知道了，稍后处理');
    await waitIdle(stack, bot.id, conv.id);
    expect((await domain(stack).runs.getOrThrow(taskId)).resultConsumedAt).not.toBeNull();
    const turnsBefore = (await listRuns(core, conv.id)).filter(
      (run) => run.loopType === 'turn',
    ).length;
    await orchestrator(stack).tasks.sweep(Date.now() + 2 * TASK_REDELIVER_AFTER_MS + 60_000);
    await waitIdle(stack, bot.id, conv.id);
    const turnsAfter = (await listRuns(core, conv.id)).filter(
      (run) => run.loopType === 'turn',
    ).length;
    expect(turnsAfter).toBe(turnsBefore);
  }, 60_000);

  it('审查 I-3：同批两条终态结果、只宣告其一 → 只消费宣告的那条，另一条暂缓', async () => {
    const stack = await createTestStack();
    stacks.push(stack);
    const { core, llm } = stack;
    const bot = await makeBot(core, '写手');
    const conv = await openDirect(core, bot.id);

    const taskA = step()
      .inTask()
      .expect((req) => JSON.stringify(req.body).includes('写一份评测报告'))
      .hold()
      .replyText('RESULT-A 评测报告写完了');
    const taskB = step()
      .inTask()
      .expect((req) => JSON.stringify(req.body).includes('整理文档草稿'))
      .hold()
      .replyText('RESULT-B 草稿整理完了');
    const holdTurn = step()
      .inTurn()
      .expect((req) => req.lastUserText().includes('先占住这一轮'))
      .hold()
      .replyToolCall('skip_reply', { reason: 'holding' });
    const mergedTurn = step()
      .inTurn()
      .expect(
        (req) => req.lastUserText().includes('RESULT-A') && req.lastUserText().includes('RESULT-B'),
      )
      .replyText('整理文档草稿已完成，先记下结果');

    llm.script('mock-main', [
      step()
        .inTurn()
        .expect((req) => req.lastUserText().includes('派第一件长活'))
        .replyToolCall('start_task', {
          title: '写评测报告',
          instruction: '写一份评测报告',
          source_message_ids: [],
          writes: false,
          continue_turn: false,
        }),
      taskA,
      step()
        .inTurn()
        .expect((req) => req.lastUserText().includes('再派一件'))
        .replyToolCall('start_task', {
          title: '整理文档草稿',
          instruction: '整理文档草稿',
          source_message_ids: [],
          writes: false,
          continue_turn: false,
        }),
      taskB,
      holdTurn,
      mergedTurn,
    ]);

    await sendBatch(core, conv.id, ['派第一件长活']);
    await waitFor(() => (taskA.consumed ? true : null), {
      label: 'task A held',
      timeoutMs: 20_000,
    });
    await sendBatch(core, conv.id, ['再派一件']);
    await waitFor(() => (taskB.consumed ? true : null), {
      label: 'task B held',
      timeoutMs: 20_000,
    });
    await sendBatch(core, conv.id, ['先占住这一轮']);
    await waitFor(() => (holdTurn.consumed ? true : null), {
      label: 'hold turn held',
      timeoutMs: 20_000,
    });

    const tasks = await domain(stack).runs.listTasks({ conversationId: conv.id, botId: bot.id });
    const a = tasks.find((task) => task.taskTitle === '写评测报告');
    const b = tasks.find((task) => task.taskTitle === '整理文档草稿');
    expect(a).toBeDefined();
    expect(b).toBeDefined();

    // 两条结果都在占位轮进行中结算 → 缓冲在 mailbox；占位轮放行时合并成同一批交付。
    taskA.release();
    taskB.release();
    await waitTaskStatus(stack, a!.id, 'completed');
    await waitTaskStatus(stack, b!.id, 'completed');
    holdTurn.release();
    await waitVisible(stack, conv.id, '先记下结果');
    await waitIdle(stack, bot.id, conv.id);

    // 同批两条结果走消费门：只宣告了「整理文档草稿」→ 只有它被消费，另一条暂缓。
    expect((await domain(stack).runs.getOrThrow(b!.id)).resultConsumedAt).not.toBeNull();
    expect((await domain(stack).runs.getOrThrow(a!.id)).resultConsumedAt).toBeNull();
  }, 60_000);
});
