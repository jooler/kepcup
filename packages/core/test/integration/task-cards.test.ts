import { afterEach, describe, expect, it } from 'vitest';
import {
  NARRATION_MAX_CHARS,
  type Message,
  type Run,
  type TaskEventContent,
  type TaskView,
} from '@kepcup/shared';
import {
  createTestStack,
  isTaskRequest,
  listMessages,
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
 * D75 W3 消息与界面（docs/design/30-supervisor-and-tasks.md §4.3、§6.1、
 * §2.4.6）：任务卡（对话中的可见卡片 + `task.updated` 视图）、追加行（含
 * 降级）、取消卡的改动摘要（工作区如实说明没有回退）、问题卡绑定任务且
 * 点选直注、失败任务重试出新卡；卡片在 Bot 上下文里的渲染行。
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

async function tasksOf(stack: TestStack, conversationId: string): Promise<Run[]> {
  return (await domain(stack).runs.listByConversation(conversationId, 100))
    .filter((run) => run.loopType === 'task')
    .sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
}

async function onlyTaskId(stack: TestStack, conversationId: string): Promise<string> {
  const tasks = await tasksOf(stack, conversationId);
  if (tasks.length !== 1) throw new Error(`expected one task, got ${tasks.length}`);
  return tasks[0]!.id;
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

function recordTaskViews(stack: TestStack): TaskView[] {
  const views: TaskView[] = [];
  stack.core.onEvent('task.updated', (payload) => views.push(payload.task));
  return views;
}

async function taskView(stack: TestStack, taskId: string): Promise<TaskView> {
  const result = (await stack.core.rpc.call('tasks.get', { taskId })) as { task: TaskView | null };
  if (result.task === null) throw new Error(`no view for ${taskId}`);
  return result.task;
}

const turnWith = (fragment: string) => (req: MockChatRequest) =>
  !isTaskRequest(req) && req.lastUserText().includes(fragment);
const isWake = (req: MockChatRequest) =>
  !isTaskRequest(req) && req.lastUserText().includes('<trigger reason="task"');

function contextText(req: MockChatRequest): string {
  return JSON.stringify(req.body.messages ?? []);
}

describe('D75 task cards (W3)', () => {
  it('start → card + task.updated; inject line; user cancel from the card → cancelled view with the home "no revert" summary', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const views = recordTaskViews(stack);
    let cardTaskId = '';
    const bot = await makeBot(core, '小卡');
    const conv = await openDirect(core, bot.id);

    const taskHeld = step().inTask().hold().replyText('不会走到这里');
    llm.script('mock-main', [
      step().inTurn().expect(turnWith('写两个文件')).replyToolCall('start_task', {
        title: '写文件',
        instruction: '在工作区写 notes/a.txt',
        source_message_ids: [],
        writes: true,
      }),
      step().inTurn().replyText('ACK 我去写'),
      step().inTask().replyTextAndToolCall('PROGRESS 先写第一个', 'write', {
        path: 'notes/a.txt',
        content: 'A',
      }),
      taskHeld,
      step()
        .inTurn()
        .expect(turnWith('顺便写上日期'))
        .replyToolCall('inject_task', () => ({
          task_id: cardTaskId,
          text: 'INJECT 顺便写上日期',
        })),
      step().inTurn().replyText('REPLY-2 已转给任务'),
      step().inTurn().expect(isWake).replyText('任务已取消'),
    ]);

    await sendBatch(core, conv.id, ['帮我写两个文件']);
    await waitVisible(stack, conv.id, 'ACK');
    const taskId = await onlyTaskId(stack, conv.id);
    cardTaskId = taskId;

    // The visible card is a shared card row bound to the task, before the ack.
    const visible = await listMessages(core, conv.id);
    const card = visible.find((m) => m.kind === 'card');
    expect(card).toMatchObject({ senderType: 'system', taskId });
    expect(card?.content).toMatchObject({
      cardType: 'task',
      runId: taskId,
      ownerBotId: bot.id,
    });
    const ack = visible.find((m) => textOf(m).includes('ACK'))!;
    expect(card!.seq).toBeLessThan(ack.seq);
    expect(views.some((view) => view.taskId === taskId)).toBe(true);

    // Running, with its progress on the single status overlay (task card / lastProgress).
    await waitFor(() => (taskHeld.consumed ? true : null), { label: 'task held' });
    const running = await waitFor(
      () =>
        views.find(
          (view) =>
            view.taskId === taskId &&
            view.state === 'running' &&
            (view.lastProgress ?? '').includes('PROGRESS'),
        ) ?? null,
      { label: 'running view with status' },
    );
    // D154: no bound workdir → the task defaults to the bot's home.
    expect(running).toMatchObject({ title: '写文件', writes: true, cwdKind: 'home' });
    const active = (await core.rpc.call('tasks.active', { conversationId: conv.id })) as {
      tasks: TaskView[];
    };
    expect(active.tasks.map((view) => view.taskId)).toEqual([taskId]);

    // A new message: the turn injects; the card gets the inject line.
    await sendBatch(core, conv.id, ['顺便写上日期']);
    await waitVisible(stack, conv.id, 'REPLY-2');
    const injected = await waitFor(
      () => views.find((view) => view.taskId === taskId && view.injects.length === 1) ?? null,
      { label: 'inject view' },
    );
    expect(injected.injects[0]).toMatchObject({
      text: 'INJECT 顺便写上日期',
      delivery: 'delivered',
    });
    // D150: the task card is a UI record — the bot's context carries no line for it.
    // (Progress lives on the card / <tasks> segment; the round-trip itself is task_event rows.)
    const turn2 = llm.requestsFor('mock-main').find(turnWith('顺便写上日期'))!;
    expect(contextText(turn2)).not.toContain(`任务卡 ${taskId}`);

    // The user cancels from the card (runs.cancel): D93 wakes the bot with the
    // cancellation reason, and the card keeps its cancel summary.
    await core.rpc.call('runs.cancel', { runId: taskId });
    const cancelledRun = await waitRun(stack, taskId, ['cancelled'], 'task cancelled');
    expect(cancelledRun.errorReason).toBe('user_cancelled');
    const failure = (await domain(stack).messages.taskEvents(taskId)).at(-1)
      ?.content as TaskEventContent;
    expect(failure).toMatchObject({
      phase: 'failure',
      status: 'cancelled',
      errorReason: 'user_cancelled',
    });
    await waitVisible(stack, conv.id, '任务已取消');
    const cancelled = await waitFor(
      () => views.find((view) => view.taskId === taskId && view.state === 'cancelled') ?? null,
      { label: 'cancelled view' },
    );
    expect(cancelled).toMatchObject({
      cancelReason: '用户取消',
      changes: null,
      queueReason: null,
    });
    expect((await taskView(stack, taskId)).state).toBe('cancelled');
    expect(
      ((await core.rpc.call('tasks.active', { conversationId: conv.id })) as { tasks: TaskView[] })
        .tasks,
    ).toEqual([]);
  }, 60_000);

  it('long task progress keeps the full line for the card tooltip while lastProgress stays clipped', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const views = recordTaskViews(stack);
    const progressTexts: string[] = [];
    core.onEvent('run.progress', (payload) => {
      const text = (payload as { text?: string }).text;
      if (typeof text === 'string') progressTexts.push(text);
    });
    const bot = await makeBot(core, '小长');
    const conv = await openDirect(core, bot.id);

    const fullText = `进度开始 ${'查'.repeat(NARRATION_MAX_CHARS + 24)} 完整尾部`;
    const clipped = `${fullText.slice(0, NARRATION_MAX_CHARS)}…`;
    llm.script('mock-main', [
      step().inTurn().expect(turnWith('跑长进度')).replyToolCall('start_task', {
        title: '长进度',
        instruction: 'TASK-LONG 跑长进度',
        source_message_ids: [],
        writes: false,
      }),
      step().inTurn().replyText('ACK 长进度'),
      step().inTask().replyTextAndToolCall(fullText, 'search_messages', { query: '进度' }),
      step().inTask().hold().replyText('不会走到这里'),
      step().inTurn().expect(isWake).replyText('长进度已取消'),
    ]);

    await sendBatch(core, conv.id, ['跑长进度']);
    const taskId = await waitFor(async () => (await tasksOf(stack, conv.id))[0]?.id ?? null, {
      label: 'task',
    });
    const running = await waitFor(
      () =>
        views.find(
          (view) =>
            view.taskId === taskId && view.state === 'running' && view.lastProgress !== null,
        ) ?? null,
      { label: 'running view with long progress' },
    );
    // 卡片 / 状态行仍是 120 字截断口径；完整文本另走 lastProgressFull。
    expect(running.lastProgress).toBe(clipped);
    expect(running.lastProgressFull).toBe(fullText);
    expect(running.lastProgressFull).not.toBe(running.lastProgress);
    // 实时事件文本仍是截断口径，完整文本只在 TaskView 里。
    expect(progressTexts).toContain(clipped);
    expect(progressTexts).not.toContain(fullText);
    expect((await domain(stack).runs.getOrThrow(taskId)).lastProgress).toBe(fullText);

    // 未完成结算后保留最后一行：截断行与完整文本都不丢。
    await core.rpc.call('runs.cancel', { runId: taskId });
    const cancelled = await waitFor(
      () => views.find((view) => view.taskId === taskId && view.state === 'cancelled') ?? null,
      { label: 'cancelled view' },
    );
    expect(cancelled.lastProgress).toBe(clipped);
    expect(cancelled.lastProgressFull).toBe(fullText);
    await waitVisible(stack, conv.id, '长进度已取消');
  }, 60_000);

  it('a task asks on a question card bound to it; the picked option goes straight into the task', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const views = recordTaskViews(stack);
    const bot = await makeBot(core, '小问');
    const conv = await openDirect(core, bot.id);
    const updated: Message[] = [];
    core.onEvent('message.updated', (payload) => updated.push(payload.message));

    const final = step()
      .inTask()
      .expect((req) => contextText(req).includes('用户的回答：B 方案'))
      .replyText('RESULT 按 B 方案完成');
    llm.script('mock-main', [
      step().inTurn().expect(turnWith('部署一下')).replyToolCall('start_task', {
        title: '部署',
        instruction: '部署预览环境',
        source_message_ids: [],
        writes: false,
      }),
      step().inTurn().replyText('ACK 开始部署'),
      step()
        .inTask()
        .replyToolCall('ask_user', { question: '用哪个方案？', options: ['A 方案', 'B 方案'] }),
      final,
      step().inTurn().expect(isWake).replyText('RELAY 部署好了（B 方案）'),
    ]);

    await sendBatch(core, conv.id, ['部署一下']);
    const taskId = await waitFor(async () => (await tasksOf(stack, conv.id))[0]?.id ?? null, {
      label: 'task',
    });
    const question = await waitFor(
      async () =>
        (await listMessages(core, conv.id)).find(
          (m) =>
            m.kind === 'system_event' &&
            'event' in m.content &&
            m.content.event === 'task_question',
        ) ?? null,
      { label: 'question card' },
    );
    expect(question).toMatchObject({ taskId, senderType: 'system' });
    expect(question.content).toMatchObject({ text: '用哪个方案？', options: ['A 方案', 'B 方案'] });
    const waiting = await waitFor(
      () => views.find((view) => view.taskId === taskId && view.awaitingInput) ?? null,
      { label: 'awaiting view' },
    );
    expect(waiting.questionMessageId).toBe(question.id);
    expect((await domain(stack).runs.getOrThrow(taskId)).awaitingInput).toBe(true);
    const phases = (await domain(stack).messages.taskEvents(taskId)).map(
      (m) => (m.content as TaskEventContent).phase,
    );
    expect(phases).toContain('question');

    await core.rpc.call('tasks.answer', { messageId: question.id, answer: 'B 方案' });
    await waitRun(stack, taskId, ['completed'], 'task completed');
    expect(final.consumed).toBe(true);
    // The card shows the answer; the task recorded it as an inject (no turn ran for it).
    const answered = updated.find((m) => m.id === question.id);
    expect(answered?.content).toMatchObject({ answer: 'B 方案' });
    const inject = (await domain(stack).messages.taskEvents(taskId))
      .map((m) => m.content as TaskEventContent)
      .find((c) => c.phase === 'inject');
    expect(inject).toMatchObject({ delivery: 'delivered' });
    expect(inject?.text).toContain('B 方案');
    expect((await domain(stack).runs.getOrThrow(taskId)).awaitingInput).toBe(false);
    await waitVisible(stack, conv.id, 'RELAY');
    // A second answer is refused.
    await expect(
      core.rpc.call('tasks.answer', { messageId: question.id, answer: 'A 方案' }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  }, 60_000);

  it('ask_user form (D87 P4 L2): the card carries the fields; structured values are checked and reach the task as untrusted JSON', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '小表');
    const conv = await openDirect(core, bot.id);
    const final = step()
      .inTask()
      .expect((req) => contextText(req).includes('用户在问题卡上的回答（表单'))
      .replyText('RESULT 已按 12 人订好');
    llm.script('mock-main', [
      step().inTurn().expect(turnWith('订个场地')).replyToolCall('start_task', {
        title: '订场地',
        instruction: '订一个聚会场地',
        source_message_ids: [],
        writes: false,
      }),
      step().inTurn().replyText('ACK 开始订'),
      step()
        .inTask()
        .replyToolCall('ask_user', {
          question: '补充一下聚会信息',
          mode: 'form',
          fields: [
            { name: 'guests', label: '人数', type: 'number', required: true },
            { name: 'date', label: '日期', type: 'date', required: true },
            { name: 'venue', label: '场地', type: 'select', options: ['室内', '室外'] },
          ],
        }),
      final,
      step().inTurn().expect(isWake).replyText('RELAY 订好了'),
    ]);

    await sendBatch(core, conv.id, ['订个场地']);
    const question = await waitFor(
      async () =>
        (await listMessages(core, conv.id)).find(
          (m) =>
            m.kind === 'system_event' &&
            'event' in m.content &&
            m.content.event === 'task_question',
        ) ?? null,
      { label: 'form question card' },
    );
    expect(question.content).toMatchObject({
      questionMode: 'form',
      questionFields: [
        expect.objectContaining({ name: 'guests', type: 'number', required: true }),
        expect.objectContaining({ name: 'date', type: 'date' }),
        expect.objectContaining({ name: 'venue', options: ['室内', '室外'] }),
      ],
    });
    // 校验与 core 同一份：必填缺失、非数字、不在选项里都被拒，问题仍在等。
    await expect(
      core.rpc.call('tasks.answer', {
        messageId: question.id,
        answer: 'x',
        values: { date: '2026-11-01' },
      }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(
      core.rpc.call('tasks.answer', {
        messageId: question.id,
        answer: 'x',
        values: { guests: '很多', date: '2026-11-01' },
      }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await core.rpc.call('tasks.answer', {
      messageId: question.id,
      answer: '（卡片会重新生成显示行）',
      values: { guests: '12', date: '2026-11-01', venue: '室内' },
    });
    const taskId = await onlyTaskId(stack, conv.id);
    await waitRun(stack, taskId, ['completed'], 'task completed');
    expect(final.consumed).toBe(true);
    const result = (await domain(stack).runs.stepsFor(taskId)).find(
      (step) => step.type === 'tool_result' && step.payload['toolName'] === 'ask_user',
    );
    expect(String(result?.payload['content'])).toContain(
      '<untrusted>{"guests":12,"date":"2026-11-01","venue":"室内"}</untrusted>',
    );
    const card = (await domain(stack).messages.getById(question.id))!;
    expect(card.content).toMatchObject({ answer: '人数：12；日期：2026-11-01；场地：室内' });
    await waitVisible(stack, conv.id, 'RELAY');
  }, 60_000);

  it('ask_user multi: custom entries typed by the user are valid picks and reach the task as untrusted JSON', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '小多');
    const conv = await openDirect(core, bot.id);
    const final = step()
      .inTask()
      .expect((req) => contextText(req).includes('用户在问题卡上的回答（多选'))
      .replyText('RESULT 已照单全收');
    llm.script('mock-main', [
      step().inTurn().expect(turnWith('买点水果')).replyToolCall('start_task', {
        title: '买水果',
        instruction: '买水果',
        source_message_ids: [],
        writes: false,
      }),
      step().inTurn().replyText('ACK 去买'),
      step()
        .inTask()
        .replyToolCall('ask_user', {
          question: '买哪些？',
          mode: 'multi',
          options: ['苹果', '橙子', '香蕉'],
        }),
      final,
      step().inTurn().expect(isWake).replyText('RELAY 买好了'),
    ]);

    await sendBatch(core, conv.id, ['买点水果']);
    const question = await waitFor(
      async () =>
        (await listMessages(core, conv.id)).find(
          (m) =>
            m.kind === 'system_event' &&
            'event' in m.content &&
            m.content.event === 'task_question',
        ) ?? null,
      { label: 'multi question card' },
    );
    expect(question.content).toMatchObject({
      questionMode: 'multi',
      options: ['苹果', '橙子', '香蕉'],
    });
    // 自定义条目（用户手输、不在候选里）与候选一起提交；按候选序在前、自定义在后整理。
    await core.rpc.call('tasks.answer', {
      messageId: question.id,
      answer: '（卡片会重新生成显示行）',
      values: ['芒果', '苹果', ' 芒果 '],
    });
    const taskId = await onlyTaskId(stack, conv.id);
    await waitRun(stack, taskId, ['completed'], 'task completed');
    const result = (await domain(stack).runs.stepsFor(taskId)).find(
      (step) => step.type === 'tool_result' && step.payload['toolName'] === 'ask_user',
    );
    expect(String(result?.payload['content'])).toContain('<untrusted>["苹果","芒果"]</untrusted>');
    const card = (await domain(stack).messages.getById(question.id))!;
    expect(card.content).toMatchObject({ answer: '苹果、芒果' });
  }, 60_000);

  it("a free-text answer relayed by the turn's inject_task answers the open question", async () => {
    const stack = await start();
    let answerTaskId = '';
    const { core, llm } = stack;
    const bot = await makeBot(core, '小答');
    const conv = await openDirect(core, bot.id);

    llm.script('mock-main', [
      step().inTurn().expect(turnWith('整理照片')).replyToolCall('start_task', {
        title: '整理照片',
        instruction: '整理照片',
        source_message_ids: [],
        writes: false,
      }),
      step().inTurn().replyText('ACK 开始整理'),
      step()
        .inTask()
        .replyToolCall('ask_user', { question: '按什么分组？', options: ['按日期'] }),
      step()
        .inTurn()
        .expect(turnWith('按地点'))
        .replyToolCall('inject_task', () => ({
          task_id: answerTaskId,
          text: '用户说：按地点分组',
        })),
      step().inTurn().replyText('REPLY 已转告任务'),
      step()
        .inTask()
        .expect((req) => contextText(req).includes('用户的回答：用户说：按地点分组'))
        .replyText(''),
    ]);

    await sendBatch(core, conv.id, ['帮我整理照片']);
    const taskId = await waitFor(async () => (await tasksOf(stack, conv.id))[0]?.id ?? null, {
      label: 'task',
    });
    answerTaskId = taskId;
    await waitFor(
      async () => ((await domain(stack).runs.get(taskId))?.awaitingInput ? true : null),
      {
        label: 'awaiting input',
      },
    );
    await sendBatch(core, conv.id, ['按地点吧']);
    await waitRun(stack, taskId, ['completed'], 'task completed');
    const card = (await listMessages(core, conv.id)).find(
      (m) => m.kind === 'system_event' && m.taskId === taskId,
    );
    expect(card?.content).toMatchObject({ answer: '用户说：按地点分组' });
  }, 60_000);

  it('a failed task is retried from its card: a new task with its own card continues it', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const views = recordTaskViews(stack);
    const bot = await makeBot(core, '小重');
    const conv = await openDirect(core, bot.id);

    llm.script('mock-main', [
      step().inTurn().expect(turnWith('查一下')).replyToolCall('start_task', {
        title: '查资料',
        instruction: '查资料',
        source_message_ids: [],
        writes: false,
      }),
      step().inTurn().replyText('ACK 去查'),
      step().inTask().failWith(400, 'bad request'),
      step().inTurn().expect(isWake).replyText('WAKE 任务失败了'),
      step().inTask().replyText('完成'),
    ]);

    await sendBatch(core, conv.id, ['帮我查一下']);
    const taskId = await waitFor(async () => (await tasksOf(stack, conv.id))[0]?.id ?? null, {
      label: 'task',
    });
    await waitRun(stack, taskId, ['failed'], 'task failed');
    await waitVisible(stack, conv.id, 'WAKE');
    const failedView = await taskView(stack, taskId);
    expect(failedView).toMatchObject({ state: 'failed', continuedByTaskId: null, changes: null });

    const retried = (await core.rpc.call('runs.retry', { runId: taskId })) as { run: Run | null };
    expect(retried.run).toMatchObject({ loopType: 'task', continuedFromRunIds: [taskId] });
    const newId = retried.run!.id;
    await waitRun(stack, newId, ['completed'], 'retried task completed');
    const cards = (await listMessages(core, conv.id)).filter((m) => m.kind === 'card');
    expect(cards.map((m) => m.taskId)).toEqual([taskId, newId]);
    await waitFor(
      () =>
        views.find((view) => view.taskId === taskId && view.continuedByTaskId === newId) ?? null,
      { label: 'old card points at the retry' },
    );
    expect((await taskView(stack, newId)).continuesTaskId).toBe(taskId);
  }, 60_000);

  it('D153: a background task gets no card and no settlement message (the view still carries background)', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '后台');
    const conv = await openDirect(core, bot.id);

    llm.script('mock-main', [
      step().inTurn().expect(turnWith('顺便整理')).replyToolCall('start_task', {
        title: '整理笔记',
        instruction: '整理自己的笔记',
        source_message_ids: [],
        writes: false,
        background: true,
        continue_turn: true,
      }),
      step().inTurn().replyText('ACK 我去整理'),
      step().inTask().replyText('BG-RESULT 整理好了'),
      // The settlement wakes a background turn; its reply is suppressed.
      step().inTurn().expect(isWake).replyText('BG-WAKE 收到整理结果'),
    ]);

    await sendBatch(core, conv.id, ['帮我把事情安排好，顺便整理一下']);
    await waitVisible(stack, conv.id, 'ACK');
    const taskId = await onlyTaskId(stack, conv.id);
    await waitRun(stack, taskId, ['completed'], 'background task completed');

    const view = await taskView(stack, taskId);
    expect(view.background).toBe(true);
    const messages = await listMessages(core, conv.id);
    expect(messages.filter((m) => m.kind === 'card')).toEqual([]);
    expect(messages.some((m) => textOf(m).includes('BG-RESULT'))).toBe(false);
    expect(messages.some((m) => textOf(m).includes('BG-WAKE'))).toBe(false);
  }, 60_000);
});
