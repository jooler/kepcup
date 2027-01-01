import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  TASK_REDELIVER_AFTER_MS,
  type Bot,
  type Message,
  type Run,
  type RunStep,
  type TaskEventContent,
} from '@kepcup/shared';
import {
  agentTurn,
  createTestStack,
  fakeAgentSpawner,
  isTaskRequest,
  listMessages,
  makeBot,
  makeProject,
  openDirect,
  sendBatch,
  sendDrafts,
  step,
  waitFor,
  type CoreHarness,
  type FakeAcpAgentHandle,
  type MockChatRequest,
  type TestStack,
} from '@kepcup/testkit';
import { botHomePath, resolvePaths, workspacePathFor } from '../../src/infra/paths.js';

import { rawMain, rawRuns } from '../support/raw-db.js';

/**
 * D75 W2 对话轮（docs/design/30-supervisor-and-tasks.md §2.1、§3.2–§3.3、§4、
 * §6.2、§7.1）端到端：对话轮派任务并立即回复、结算后马上能处理新消息、任务
 * 结果唤醒新一轮并高度总结、同时结算的任务合并为一轮、对话轮内写
 * 工具被拒、对话轮运行中到达的消息进下一轮、inject_task / cancel_task、群聊
 * 顺序响应不等任务。脚本用模拟模型服务的 turn / task 两条泳道（inTurn / inTask）。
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

async function runsOf(
  stack: TestStack,
  conversationId: string,
  loopType: Run['loopType'],
): Promise<Run[]> {
  return (await domain(stack).runs.listByConversation(conversationId, 100))
    .filter((run) => run.loopType === loopType)
    .sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
}

const isTerminal = (run: Run): boolean =>
  run.status === 'completed' ||
  run.status === 'failed' ||
  run.status === 'cancelled' ||
  run.status === 'interrupted';

function waitRun(stack: TestStack, id: string, statuses: Run['status'][], label: string) {
  return waitFor(
    async () => {
      const run = await domain(stack).runs.get(id);
      return run !== null && statuses.includes(run.status) ? run : null;
    },
    { label, timeoutMs: 20_000 },
  );
}

function waitTurns(
  stack: TestStack,
  conversationId: string,
  count: number,
  label: string,
): Promise<Run[]> {
  return waitFor(
    async () => {
      const turns = await runsOf(stack, conversationId, 'turn');
      return turns.length >= count && turns.slice(0, count).every(isTerminal) ? turns : null;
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

function waitRequest(
  stack: TestStack,
  predicate: (req: MockChatRequest) => boolean,
  label: string,
): Promise<MockChatRequest> {
  return waitFor(() => stack.llm.requestsFor('mock-main').find(predicate) ?? null, {
    label,
    timeoutMs: 20_000,
  });
}

function toolNames(req: MockChatRequest): string[] {
  return ((req.body.tools ?? []) as Array<{ function?: { name?: string } }>).map(
    (tool) => tool.function?.name ?? '',
  );
}

/** The first user message of a request: context + <tasks> + trigger. */
function firstUserText(req: MockChatRequest): string {
  const first = (req.body.messages ?? []).find((m) => m.role === 'user');
  return typeof first?.content === 'string' ? first.content : JSON.stringify(first?.content ?? '');
}

async function entries(stack: TestStack, taskId: string): Promise<TaskEventContent[]> {
  return (await domain(stack).messages.taskEvents(taskId)).map(
    (m) => m.content as TaskEventContent,
  );
}

async function stepsOf(stack: TestStack, runId: string): Promise<RunStep[]> {
  return await domain(stack).runs.stepsFor(runId);
}

const turnWith = (fragment: string) => (req: MockChatRequest) =>
  !isTaskRequest(req) && req.lastUserText().includes(fragment);
const isWake = (req: MockChatRequest) =>
  !isTaskRequest(req) && req.lastUserText().includes('<trigger reason="task"');

/** The bot's only task in the conversation (start_task args are scripted). */
async function onlyTaskId(stack: TestStack, conversationId: string): Promise<string> {
  const tasks = await runsOf(stack, conversationId, 'task');
  if (tasks.length !== 1) throw new Error(`expected one task, got ${tasks.length}`);
  return tasks[0]!.id;
}

describe('D75 supervisor turns (W2)', () => {
  it('turn starts a task and replies, settles at once, takes the next message, then summarizes the result on wake', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '小艾');
    const conv = await openDirect(core, bot.id);

    const taskWrite = step().inTask().replyTextAndToolCall('TASK-PROGRESS 先写报告文件', 'write', {
      path: 'report.md',
      content: 'REPORT-BODY',
    });
    const taskFinal = step().inTask().hold().replyText('RESULT-FULL 报告已写入 report.md，共三节');
    llm.script('mock-main', [
      step().inTurn().expect(turnWith('写一份报告')).replyToolCall('start_task', {
        title: '写报告',
        instruction: 'TASK-REPORT 写一份报告到 report.md',
        source_message_ids: [],
        writes: true,
      }),
      step().inTurn().replyText('ACK-1 好的，我开始写报告了'),
      taskWrite,
      taskFinal,
      step().inTurn().expect(turnWith('今天星期几')).replyText('REPLY-2 今天星期四；报告还在写'),
      // §6.1 2026-11 修订：the report stays on the card; the wake turn summarizes it.
      step().inTurn().expect(isWake).replyText('SUMMARY 报告已写入 report.md，共三节'),
    ]);

    await sendBatch(core, conv.id, ['帮我写一份报告']);
    await waitVisible(stack, conv.id, 'ACK-1');
    const [turn1] = await waitTurns(stack, conv.id, 1, 'turn 1 settled');
    expect(turn1!.status).toBe('completed');
    const taskId = await onlyTaskId(stack, conv.id);
    expect(await domain(stack).runs.getOrThrow(taskId)).toMatchObject({
      taskTitle: '写报告',
      taskWrites: true,
      originRunId: turn1!.id,
    });
    // The turn's toolset: read-only queries + task management, no writes.
    // （333d3c89：对话轮也有 bash，但只放行只读命令。）
    const turn1Request = llm.requestsFor('mock-main').find(turnWith('写一份报告'))!;
    const turnTools = toolNames(turn1Request);
    expect(turnTools).toEqual(
      expect.arrayContaining([
        'send_message',
        'skip_reply',
        'read',
        'grep',
        'bash',
        'start_task',
        'inject_task',
        'cancel_task',
        'list_tasks',
      ]),
    );
    for (const name of ['write', 'edit', 'request_access', 'acquire_workdir_write']) {
      expect(turnTools).not.toContain(name);
    }
    expect(firstUserText(turn1Request)).not.toContain('<tasks>');
    // The task got the working toolset, not the task tools (depth 1).
    const taskRequest = await waitRequest(stack, isTaskRequest, 'task request');
    expect(toolNames(taskRequest)).toEqual(expect.arrayContaining(['write', 'bash']));
    expect(toolNames(taskRequest)).not.toContain('start_task');

    // The turn settled right away: a new message gets its own turn while the
    // task is still held mid-run.
    await waitFor(() => (taskWrite.consumed ? true : null), { label: 'task wrote' });
    await sendBatch(core, conv.id, ['今天星期几？']);
    await waitVisible(stack, conv.id, 'REPLY-2');
    expect((await domain(stack).runs.getOrThrow(taskId)).status).toBe('running');
    const turn2Request = llm.requestsFor('mock-main').find(turnWith('今天星期几'))!;
    // <tasks> lists the in-flight task; no D56 auto continuation for turns.
    expect(firstUserText(turn2Request)).toContain('<tasks>');
    expect(firstUserText(turn2Request)).toContain(
      `[${taskId}] <untrusted>写报告</untrusted>  running`,
    );
    expect(firstUserText(turn2Request)).not.toContain('<continuation>');
    // The task's interim narration is a single status overlay on the run / task card.
    await waitFor(
      async () => {
        const run = await domain(stack).runs.getOrThrow(taskId);
        return run.lastProgress?.includes('TASK-PROGRESS') ? true : null;
      },
      { label: 'task status overlay' },
    );

    taskFinal.release();
    await waitRun(stack, taskId, ['completed'], 'task completed');
    // D154: no bound workdir → the ordinary task default is the bot's home.
    const file = path.join(
      botHomePath(resolvePaths(core.services.paths.home), bot.id),
      'report.md',
    );
    expect(existsSync(file) ? readFileSync(file, 'utf8') : null).toBe('REPORT-BODY');
    // The result is private (no visible final message of the task) …
    expect((await entries(stack, taskId)).map((e) => e.phase)).toEqual(['brief', 'result']);
    // … it woke a turn that summarized it; the report itself is never a chat message.
    await waitVisible(stack, conv.id, 'SUMMARY');
    const turns = await waitTurns(stack, conv.id, 3, 'wake turn settled');
    expect(turns[2]).toMatchObject({ triggerReason: 'task', status: 'completed' });
    const wakeRequest = llm.requestsFor('mock-main').find(isWake)!;
    // The triggering result is in full in the trigger segment.
    expect(wakeRequest.lastUserText()).toContain('RESULT-FULL 报告已写入 report.md，共三节');
    // Consumed at the waking turn's terminal state (§3.2).
    await waitFor(
      async () =>
        (await domain(stack).runs.getOrThrow(taskId)).resultConsumedAt !== null ? true : null,
      { label: 'result consumed' },
    );
    const visible = (await listMessages(core, conv.id)).map(textOf);
    expect(visible.filter((t) => t.includes('RESULT-FULL'))).toHaveLength(0);
    // The turn's toolset has no verbatim-forward tool any more.
    expect(turnTools).not.toContain('forward_task_result');
  }, 60_000);

  it('two tasks settling while a turn runs merge into one waking turn', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '小艾');
    const conv = await openDirect(core, bot.id);

    const finalReply = step().inTurn().hold().replyText('ACK 两件事都派出去了');
    llm.script('mock-main', [
      step().inTurn().replyToolCall('start_task', {
        title: '查 A',
        instruction: 'TASK-A 查 A',
        source_message_ids: [],
        writes: false,
      }),
      step().inTurn().replyToolCall('start_task', {
        title: '查 B',
        instruction: 'TASK-B 查 B',
        source_message_ids: [],
        writes: false,
      }),
      finalReply,
      step()
        .inTask()
        .expect((req) => req.lastUserText().includes('TASK-A'))
        .replyText('RESULT-A 结论甲'),
      step()
        .inTask()
        .expect((req) => req.lastUserText().includes('TASK-B'))
        .replyText('RESULT-B 结论乙'),
      step().inTurn().expect(isWake).replyText('MERGED 两个结论：甲、乙'),
      // 审查 I-3：同批两条结果走消费门，延迟提醒（对账重投）后的第二轮。
      step().inTurn().expect(isWake).replyText('REMINDER 两个结论已转述'),
    ]);

    await sendBatch(core, conv.id, ['帮我查一下 A 和 B']);
    await waitFor(async () => ((await runsOf(stack, conv.id, 'task')).length === 2 ? true : null), {
      label: 'two tasks started',
    });
    const [taskA, taskB] = await runsOf(stack, conv.id, 'task');
    await waitRun(stack, taskA!.id, ['completed'], 'task A completed');
    await waitRun(stack, taskB!.id, ['completed'], 'task B completed');
    // Both results were delivered while turn 1 still ran: buffered, not steered.
    expect(await runsOf(stack, conv.id, 'turn')).toHaveLength(1);
    finalReply.release();
    await waitVisible(stack, conv.id, 'MERGED');
    const turns = await waitTurns(stack, conv.id, 2, 'merged wake turn settled');
    expect(turns).toHaveLength(2);
    expect(turns[1]!.triggerReason).toBe('task');
    const resultIds = await Promise.all(
      [taskA!.id, taskB!.id].map(
        async (id) => (await domain(stack).messages.terminalTaskEvent(id))!.id,
      ),
    );
    expect([...turns[1]!.triggerMessageIds].sort()).toEqual([...resultIds].sort());
    const wakeRequests = llm.requestsFor('mock-main').filter(isWake);
    expect(wakeRequests).toHaveLength(1);
    expect(wakeRequests[0]!.lastUserText()).toContain('RESULT-A 结论甲');
    expect(wakeRequests[0]!.lastUserText()).toContain('RESULT-B 结论乙');
    expect((await stepsOf(stack, turns[0]!.id)).some((s) => s.type === 'steer')).toBe(false);
    // 审查 I-3：同批两条终态结果不是「纯单条结果批」→ 走消费门。这一轮只转述、没宣告
    // 任何任务 → 暂缓（不消费），等对账在 TASK_REDELIVER_AFTER_MS 后重投一次提醒。
    for (const task of [taskA!, taskB!]) {
      expect((await domain(stack).runs.getOrThrow(task.id)).resultConsumedAt).toBeNull();
    }
    await stack.core.services.orchestrator!.tasks.sweep(
      Date.now() + TASK_REDELIVER_AFTER_MS + 60_000,
    );
    await waitVisible(stack, conv.id, 'REMINDER');
    await waitTurns(stack, conv.id, 3, 'reminder wake turn settled');
    await waitFor(
      async () =>
        (
          await Promise.all(
            [taskA!, taskB!].map(async (t) => await domain(stack).runs.getOrThrow(t.id)),
          )
        ).every((run) => run.resultConsumedAt !== null)
          ? true
          : null,
      { label: 'both results consumed' },
    );
  }, 60_000);

  it('a write tool in a turn is refused (not in the turn toolset; nothing written)', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '小艾');
    const conv = await openDirect(core, bot.id);
    llm.script('mock-main', [
      step().inTurn().replyToolCall('write', { path: 'sneaky.txt', content: 'x' }),
      step().inTurn().replyToolCall('bash', { command: 'touch sneaky2.txt' }),
      step().inTurn().replyText('DONE 我得派个任务来做'),
    ]);
    await sendBatch(core, conv.id, ['写个文件']);
    await waitVisible(stack, conv.id, 'DONE');
    const [turn] = await waitTurns(stack, conv.id, 1, 'turn settled');
    expect(turn!.status).toBe('completed');
    // write / edit 不在对话轮工具面：引擎把调用直接答成 tool error。bash 在
    // （333d3c89），但写入命令被只读闸门当场拒绝 —— 两者都不会落下文件。
    const [first, second, third] = llm.requestsFor('mock-main');
    expect(toolNames(first!)).not.toContain('write');
    expect(toolNames(first!)).toContain('bash');
    for (const req of [second!, third!]) {
      const toolMessages = (req.body.messages ?? []).filter((m) => m.role === 'tool');
      expect(toolMessages.length).toBeGreaterThan(0);
    }
    const refused = (await stepsOf(stack, turn!.id)).filter((s) => s.type === 'tool_result');
    expect(refused).toHaveLength(1);
    expect(JSON.stringify(refused[0]!.payload)).toContain('只读');
    const ws = workspacePathFor(resolvePaths(core.services.paths.home), bot.id, conv.id);
    expect(existsSync(path.join(ws, 'sneaky.txt'))).toBe(false);
    expect(existsSync(path.join(ws, 'sneaky2.txt'))).toBe(false);
  }, 30_000);

  it('steers a user message arriving while a turn runs into the running loop (same turn, no new turn)', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '小艾');
    const conv = await openDirect(core, bot.id);
    const held = step().inTurn().expect(turnWith('第一条')).hold().replyText('REPLY-FIRST');
    llm.script('mock-main', [
      held,
      step().inTurn().expect(turnWith('第二条')).replyText('REPLY-SECOND'),
    ]);
    const [first] = await sendBatch(core, conv.id, ['第一条']);
    await waitRequest(stack, turnWith('第一条'), 'turn 1 request');
    const [second] = await sendBatch(core, conv.id, ['第二条']);
    expect(await runsOf(stack, conv.id, 'turn')).toHaveLength(1);
    held.release();
    await waitVisible(stack, conv.id, 'REPLY-SECOND');
    await new Promise((r) => setTimeout(r, 150));
    const turns = await waitTurns(stack, conv.id, 1, 'merged single turn settled');
    expect(turns[0]!.triggerMessageIds).toEqual([first!.id, second!.id]);
    // 新消息以 steer 直接注入本轮（引擎 steer 事件落 steer 步骤），不是发前拦截草稿。
    expect((await stepsOf(stack, turns[0]!.id)).some((s) => s.type === 'steer')).toBe(true);
    const secondRequest = llm.requestsFor('mock-main').find(turnWith('第二条'))!;
    expect(secondRequest.lastUserText()).toMatch(/<trigger reason="direct">[\s\S]*第二条/);
    expect((await listMessages(core, conv.id)).some((m) => m.content.text === 'REPLY-FIRST')).toBe(
      false,
    );
  }, 30_000);

  it('inject_task steers a running task; cancel_task cancels one without waking a turn', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '小艾');
    const conv = await openDirect(core, bot.id);

    const taskFirst = step().inTask().hold().replyText('TASK-DRAFT 初稿');
    llm.script('mock-main', [
      step().inTurn().expect(turnWith('翻译这段')).replyToolCall('start_task', {
        title: '翻译',
        instruction: 'TASK-TRANSLATE 翻译这段',
        source_message_ids: [],
        writes: false,
      }),
      step().inTurn().replyText('ACK 开始翻译'),
      taskFirst,
      // The steered instruction reaches the task as a follow-up request.
      step()
        .inTask()
        .expect((req) => req.lastUserText().includes('<task_inject>'))
        .replyText('RESULT-FORMAL 正式语气的译文'),
      step()
        .inTurn()
        .expect(turnWith('正式一点'))
        .replyToolCall('inject_task', () => ({
          // Tool args resolve synchronously; read the latest task id through the
          // DB handle (the run accessors are async now).
          task_id: (
            rawRuns(stack.core.services)
              .prepare(
                "select id from runs where conversation_id = ? and loop_type = 'task' order by created_at desc limit 1",
              )
              .get(conv.id) as { id: string }
          ).id,
          text: 'INJECT-FORMAL 用正式语气',
        })),
      step().inTurn().replyText('ROUTED 已把「正式一点」转给翻译任务'),
      step().inTurn().expect(isWake).replyText('RELAY 译好了'),
      // Second task: cancelled by the next turn.
      step().inTurn().expect(turnWith('再查个资料')).replyToolCall('start_task', {
        title: '查资料',
        instruction: 'TASK-RESEARCH 查资料',
        source_message_ids: [],
        writes: false,
      }),
      step().inTurn().replyText('ACK 去查了'),
      step()
        .inTask()
        .expect((req) => req.lastUserText().includes('TASK-RESEARCH'))
        .hold()
        .replyText('never'),
      step()
        .inTurn()
        .expect(turnWith('不用查了'))
        .replyToolCall('cancel_task', () => ({
          task_id: (
            rawRuns(stack.core.services)
              .prepare(
                "select id from runs where conversation_id = ? and loop_type = 'task' and task_title = ? order by created_at desc limit 1",
              )
              .get(conv.id, '查资料') as { id: string }
          ).id,
          reason: '用户不需要了',
        })),
      step().inTurn().replyText('CANCELLED 好，查资料那条停了'),
    ]);

    await sendBatch(core, conv.id, ['翻译这段']);
    await waitVisible(stack, conv.id, 'ACK 开始翻译');
    await waitRequest(stack, isTaskRequest, 'task request held');
    await sendBatch(core, conv.id, ['正式一点']);
    await waitVisible(stack, conv.id, 'ROUTED');
    const translateId = await onlyTaskId(stack, conv.id);
    expect((await entries(stack, translateId)).find((e) => e.phase === 'inject')).toMatchObject({
      text: 'INJECT-FORMAL 用正式语气',
      delivery: 'delivered',
    });
    taskFirst.release();
    await waitRun(stack, translateId, ['completed'], 'translation completed');
    expect((await entries(stack, translateId)).at(-1)).toMatchObject({
      phase: 'result',
      text: 'RESULT-FORMAL 正式语气的译文',
    });
    await waitVisible(stack, conv.id, 'RELAY');

    await sendBatch(core, conv.id, ['再查个资料']);
    await waitVisible(stack, conv.id, 'ACK 去查了');
    await waitRequest(
      stack,
      (req) => isTaskRequest(req) && req.lastUserText().includes('TASK-RESEARCH'),
      'research task request',
    );
    await sendBatch(core, conv.id, ['不用查了']);
    await waitVisible(stack, conv.id, 'CANCELLED');
    const research = (await runsOf(stack, conv.id, 'task')).find((t) => t.taskTitle === '查资料')!;
    const cancelled = await waitRun(stack, research.id, ['cancelled'], 'research cancelled');
    expect(cancelled.resultConsumedAt).not.toBeNull();
    expect((await entries(stack, research.id)).map((e) => e.phase)).toEqual([
      'brief',
      'cancel',
      'failure',
    ]);
    // No turn was woken for the cancellation (§3.3).
    const turnsAfter = await waitTurns(stack, conv.id, 5, 'all turns settled');
    expect(turnsAfter).toHaveLength(5);
    expect(turnsAfter.filter((t) => t.triggerReason === 'task')).toHaveLength(1);
  }, 60_000);

  it('group chat: ordered responses advance at turn terminal without waiting for tasks', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const x = await makeBot(core, '阿甲');
    const y = await makeBot(core, '阿乙');
    const conv = await makeProject(core, '测试群', [x.id, y.id]);
    const xTask = step().inTask().hold().replyText('RESULT-X 查好了');
    llm.script('mock-main', [
      // X's turn (first target) starts a task and replies at once.
      step()
        .inTurn()
        .expect((req) => req.lastUserText().includes('你们俩看看'))
        .replyToolCall('start_task', {
          title: '查一下',
          instruction: 'TASK-X 查一下',
          source_message_ids: [],
          writes: false,
        }),
      step().inTurn().replyText('X-ACK 我去查一下'),
      xTask,
      // Y's turn runs while X's task still works.
      step()
        .inTurn()
        .expect((req) => req.lastUserText().includes('在你之前'))
        .replyText('Y-REPLY 我补充一句'),
      step().inTurn().expect(isWake).replyText('X-RELAY 查到了'),
    ]);

    await sendDrafts(core, conv.id, [{ text: '你们俩看看', mentions: [x.id, y.id] }]);
    await waitVisible(stack, conv.id, 'X-ACK');
    const yReply = await waitVisible(stack, conv.id, 'Y-REPLY');
    expect(yReply.senderBotId).toBe(y.id);
    const xTaskRun = (await runsOf(stack, conv.id, 'task'))[0]!;
    expect(xTaskRun.botId).toBe(x.id);
    // The round finished while the task is still running.
    expect((await domain(stack).runs.getOrThrow(xTaskRun.id)).status).toBe('running');
    await waitFor(
      () => (core.services.orchestrator!.projectTurnState(conv.id).phase === 'idle' ? true : null),
      { label: 'round over' },
    );
    xTask.release();
    const relay = await waitVisible(stack, conv.id, 'X-RELAY');
    expect(relay.senderBotId).toBe(x.id);
    // Only the task's owner was woken.
    const wakeTurns = (await runsOf(stack, conv.id, 'turn')).filter(
      (t) => t.triggerReason === 'task',
    );
    expect(wakeTurns.map((t) => t.botId)).toEqual([x.id]);
  }, 60_000);

  it('a turn may take more than eight tool steps without a task and still reply', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '小艾');
    const conv = await openDirect(core, bot.id);
    llm.script('mock-main', [
      ...Array.from({ length: 9 }, () => step().inTurn().replyToolCall('list_tasks', {})),
      step().inTurn().replyText('查完了，没有要派的任务'),
    ]);
    await sendBatch(core, conv.id, ['一直查']);
    const [turn] = await waitTurns(stack, conv.id, 1, 'turn settled');
    expect(turn).toMatchObject({ status: 'completed', error: null });
    expect(llm.requestsFor('mock-main')).toHaveLength(10);
    expect(await runsOf(stack, conv.id, 'task')).toHaveLength(0);
    await waitVisible(stack, conv.id, '查完了');
  }, 30_000);

  it('a turn that starts a task and keeps working past eight steps still replies', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '小艾');
    const conv = await openDirect(core, bot.id);
    const taskHold = step().inTask().hold().replyText('RESULT-TASK 编码完成');
    llm.script('mock-main', [
      step().inTurn().replyToolCall('start_task', {
        title: '编码',
        instruction: 'TASK-CODE 实现功能',
        source_message_ids: [],
        writes: true,
      }),
      ...Array.from({ length: 8 }, () => step().inTurn().replyToolCall('list_tasks', {})),
      step().inTurn().replyText('已经派出去了'),
      taskHold,
    ]);
    await sendBatch(core, conv.id, ['帮我写代码']);
    const [turn] = await waitTurns(stack, conv.id, 1, 'turn settled after start_task');
    expect(turn).toMatchObject({ status: 'completed', error: null });
    expect(await runsOf(stack, conv.id, 'task')).toHaveLength(1);
    expect((await runsOf(stack, conv.id, 'task'))[0]!.originRunId).toBe(turn!.id);
    await waitVisible(stack, conv.id, '已经派出去了');
    taskHold.release();
  }, 30_000);

  it('an agent-only bot: the built-in turn dispatches the task and the waking turn relays the report', async () => {
    const started: FakeAcpAgentHandle[] = [];
    const stack = await createTestStack({
      agentLaunch: () => ({ command: 'in-process', args: [], env: {} }),
      agentSpawn: fakeAgentSpawner(
        { fake: { turns: [agentTurn().text('RESULT-AGENT 已经整理好了')] } },
        started,
      ) as never,
    });
    stacks.push(stack);
    const { core, llm } = stack;
    await core.rpc.call('settings.update', {
      agents: { fake: { enabled: true } },
    });
    const created = await makeBot(core, '外援');
    const bot = (
      (await core.rpc.call('bots.update', {
        id: created.id,
        profile: {
          ...created.profile,
          runtime: {
            ...created.profile.runtime,
            agent: { ...created.profile.runtime.agent, id: 'fake' },
          },
        },
      })) as { bot: Bot }
    ).bot;
    const conv = await openDirect(core, bot.id);

    // 对话轮（内置）派出任务；2026-11 修订起不再有无模型的确定性降级——消息
    // 经 start_task 带给任务，任务报告由唤醒的对话轮转述（§6.1）。
    llm.script('mock-main', [
      step()
        .inTurn()
        .expect((req) => req.lastUserText().includes('帮我整理一下资料'))
        .replyToolCall('start_task', () => ({
          title: '整理资料',
          instruction: 'ORGANIZE 整理用户给的资料',
          // Tool args resolve synchronously; read the user rows through the DB
          // handle (the message accessor is async now).
          source_message_ids: (
            rawMain(stack.core.services)
              .prepare(
                "select id from messages where conversation_id = ? and sender_type = 'user' order by seq desc limit 10",
              )
              .all(conv.id) as Array<{ id: string }>
          ).map((m) => m.id),
          writes: false,
        })),
      step().inTurn().replyText('ACK 我交给外援'),
      step()
        .inTurn()
        .expect((req) => req.lastUserText().includes('已经整理好了'))
        .replyText('RELAY 外援说：已经整理好了'),
    ]);

    const [source] = await sendBatch(core, conv.id, ['帮我整理一下资料']);
    const task = await waitFor(async () => (await runsOf(stack, conv.id, 'task'))[0] ?? null, {
      label: 'task started by the turn',
    });
    expect(task.triggerMessageIds).toEqual([source!.id]);
    const [turn1] = await waitTurns(stack, conv.id, 1, 'starting turn settled');
    expect(turn1).toMatchObject({ status: 'completed', engine: 'builtin' });
    expect(task.originRunId).toBe(turn1!.id);

    const done = await waitRun(stack, task.id, ['completed'], 'agent task completed');
    expect(done.engine).toBe('agent:fake');
    // The waking turn relays; the report itself is not a chat message (§6.1).
    const relay = await waitVisible(stack, conv.id, 'RELAY 外援说');
    expect(relay.senderBotId).toBe(bot.id);
    expect((relay.content as { origin?: string }).origin).toBeUndefined();
    await waitFor(
      async () =>
        (await domain(stack).runs.getOrThrow(task.id)).resultConsumedAt !== null ? true : null,
      { label: 'result consumed' },
    );
    expect(started[0]!.observed.prompts[0]!.text).toContain('帮我整理一下资料');
  }, 60_000);

  it('an external-agent bot with a built-in model: its turns run on the built-in engine, never on an agent:* provider slot', async () => {
    const started: FakeAcpAgentHandle[] = [];
    const stack = await createTestStack({
      agentLaunch: () => ({ command: 'in-process', args: [], env: {} }),
      agentSpawn: fakeAgentSpawner({ fake: { turns: [] } }, started) as never,
    });
    stacks.push(stack);
    const { core, llm } = stack;
    await core.rpc.call('settings.update', {
      agents: { fake: { enabled: true } },
    });
    const created = await makeBot(core, '外援');
    const bot = (
      (await core.rpc.call('bots.update', {
        id: created.id,
        profile: {
          ...created.profile,
          runtime: {
            ...created.profile.runtime,
            agent: { ...created.profile.runtime.agent, id: 'fake' },
          },
        },
      })) as { bot: Bot }
    ).bot;
    const conv = await openDirect(core, bot.id);
    const scheduler = core.services.scheduler!;
    const submitted: Array<{ provider: string; key: string }> = [];
    const submit = scheduler.submit.bind(scheduler);
    scheduler.submit = ((job: Parameters<typeof submit>[0]) => {
      submitted.push({ provider: job.provider, key: job.key });
      return submit(job);
    }) as typeof scheduler.submit;

    llm.script('mock-main', [step().inTurn().replyText('BUILTIN-TURN 我在')]);
    await sendBatch(core, conv.id, ['在吗']);
    await waitVisible(stack, conv.id, 'BUILTIN-TURN');
    const [turn] = await waitTurns(stack, conv.id, 1, 'turn settled');
    expect(turn).toMatchObject({ status: 'completed', engine: 'builtin' });
    expect(turn!.provider?.startsWith('agent:')).toBe(false);
    const turnJobs = submitted.filter((job) => job.key === `${bot.id}:${conv.id}`);
    expect(turnJobs).toHaveLength(1);
    expect(turnJobs.every((job) => !job.provider.startsWith('agent:'))).toBe(true);
    // The agent process was never started for the turn.
    expect(started).toHaveLength(0);
  }, 30_000);
});
