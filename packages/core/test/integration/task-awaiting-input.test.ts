import { afterEach, describe, expect, it } from 'vitest';
import type { Message, Run, TaskEventContent, TaskView } from '@kepcup/shared';
import {
  createTestStack,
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
  type MockChatRequest,
  type TestStack,
} from '@kepcup/testkit';

/**
 * 「问题已回答但详情页仍显示『任务在等你回答』」的回归用例（用户反馈
 * 2026-12-01，截图里项目组任务详情底部残留黄色提示）。
 *
 * 口径：run 行的 awaiting_input 与对外视图（TaskView.awaitingInput）必须
 * 始终一致——回答（卡片 / 自由文本 / 超时作废）、作废、结案三条路径之后
 * 都不能留下 true。视图是渲染端提示行的唯一来源。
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

async function taskView(stack: TestStack, taskId: string): Promise<TaskView> {
  const result = (await stack.core.rpc.call('tasks.get', { taskId })) as { task: TaskView | null };
  if (result.task === null) throw new Error(`no view for ${taskId}`);
  return result.task;
}

function questionCard(messages: Message[], taskId: string): Message | null {
  return (
    messages.find(
      (message) =>
        message.taskId === taskId &&
        message.kind === 'system_event' &&
        'event' in message.content &&
        message.content.event === 'task_question',
    ) ?? null
  );
}

const isBot = (name: string) => (request: MockChatRequest) =>
  !isTaskRequest(request) && JSON.stringify(request.body.messages ?? []).includes(name);

describe('任务等问标志（awaiting_input）与视图一致', () => {
  it('项目组任务：卡片回答后 run 行与视图都不再等输入（任务继续跑）', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '阿组');
    const mate = await makeBot(core, '阿旁');
    const conv = await makeProject(core, '部署讨论', [bot.id, mate.id]);
    const views: TaskView[] = [];
    core.onEvent('task.updated', (payload) => views.push((payload as { task: TaskView }).task));
    const afterAnswer = step()
      .inTask()
      .expect((req) => JSON.stringify(req.body.messages ?? []).includes('B 方案'))
      .replyText('RESULT 按 B 方案做完');
    llm.script('mock-main', [
      step().inTurn().expect(isBot('阿组')).replyToolCall('start_task', {
        title: '部署',
        instruction: '部署预览环境',
        source_message_ids: [],
        writes: false,
      }),
      step().inTurn().expect(isBot('阿组')).replyText('ACK 开始部署'),
      step()
        .inTask()
        .replyToolCall('ask_user', { question: '用哪个方案？', options: ['A 方案', 'B 方案'] }),
      afterAnswer,
      step()
        .inTurn()
        .expect((req) => JSON.stringify(req.body.messages ?? []).includes('<trigger reason="task"'))
        .replyText('RELAY 部署好了（B 方案）'),
    ]);

    await sendDrafts(core, conv.id, [{ text: '阿组去部署一下', mentions: [bot.id] }]);
    const taskId = await waitFor(
      async () => (await runsOf(stack, conv.id, 'task'))[0]?.id ?? null,
      {
        label: 'task',
      },
    );
    const card = await waitFor(
      async () => questionCard(await listMessages(core, conv.id), taskId),
      { label: 'question card' },
    );
    expect((await taskView(stack, taskId)).awaitingInput).toBe(true);

    await core.rpc.call('tasks.answer', { messageId: card.id, answer: 'B 方案' });
    await waitFor(
      async () => ((await domain(stack).runs.get(taskId))?.status === 'completed' ? true : null),
      { label: 'task completed' },
    );
    // 任务继续进行过（时间线里有终态原文）：说明回答确实交给了任务。
    const phases = (await domain(stack).messages.taskEvents(taskId)).map(
      (m) => (m.content as TaskEventContent).phase,
    );
    expect(phases).toContain('inject');
    expect((await domain(stack).runs.getOrThrow(taskId)).awaitingInput).toBe(false);
    expect((await taskView(stack, taskId)).awaitingInput).toBe(false);
    // 推送口径：回答后必须有一次 awaitingInput=false 的视图推给渲染端
    // （提示行只看这一份；缺了它详情页就会一直挂着黄条）。
    expect(views.some((view) => view.taskId === taskId && view.awaitingInput === false)).toBe(true);
  }, 60_000);

  it('自由文本回答（注入坞 / 对话转交）同样清掉标志，并推一次 run.status', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '阿问');
    const conv = await openDirect(core, bot.id);
    const statuses: Array<{ id?: string; awaitingInput?: boolean }> = [];
    core.onEvent('run.status', (payload) => {
      const run = (payload as { run?: { id?: string } }).run;
      if (typeof run?.id === 'string') statuses.push(run);
    });
    llm.script('mock-main', [
      step().inTurn().replyToolCall('start_task', {
        title: '部署',
        instruction: '部署预览环境',
        source_message_ids: [],
        writes: false,
      }),
      step().inTurn().replyText('ACK 开始部署'),
      step()
        .inTask()
        .replyToolCall('ask_user', { question: '什么时候发？', options: ['现在', '明天'] }),
      step()
        .inTask()
        .expect((req) => JSON.stringify(req.body.messages ?? []).includes('今晚'))
        .replyText('RESULT 今晚发'),
    ]);

    await sendBatch(core, conv.id, ['部署一下']);
    const taskId = await waitFor(
      async () => (await runsOf(stack, conv.id, 'task'))[0]?.id ?? null,
      {
        label: 'task',
      },
    );
    await waitFor(
      async () => ((await domain(stack).runs.get(taskId))?.awaitingInput ? true : null),
      {
        label: 'question open',
      },
    );
    await core.rpc.call('tasks.inject', { taskId, text: '今晚' });
    expect((await domain(stack).runs.getOrThrow(taskId)).awaitingInput).toBe(false);
    expect((await taskView(stack, taskId)).awaitingInput).toBe(false);
    expect(statuses.some((run) => run.id === taskId)).toBe(true);
    await waitFor(
      async () => ((await domain(stack).runs.get(taskId))?.status === 'completed' ? true : null),
      { label: 'task completed' },
    );
  }, 60_000);

  it('结案 / 作废后不残留等问标志（提问没答就取消）', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '阿停');
    const conv = await openDirect(core, bot.id);
    llm.script('mock-main', [
      step().inTurn().replyToolCall('start_task', {
        title: '部署',
        instruction: '部署预览环境',
        source_message_ids: [],
        writes: false,
      }),
      step().inTurn().replyText('ACK 开始部署'),
      step()
        .inTask()
        .replyToolCall('ask_user', { question: '继续吗？', options: ['继续', '停'] }),
      step().inTask().hold().replyText('不会走到这里'),
    ]);

    await sendBatch(core, conv.id, ['部署一下']);
    const taskId = await waitFor(
      async () => (await runsOf(stack, conv.id, 'task'))[0]?.id ?? null,
      {
        label: 'task',
      },
    );
    await waitFor(
      async () => ((await domain(stack).runs.get(taskId))?.awaitingInput ? true : null),
      {
        label: 'question open',
      },
    );
    await core.rpc.call('runs.cancel', { runId: taskId });
    await waitFor(
      async () => {
        const run = await domain(stack).runs.get(taskId);
        return run !== null && run.status === 'cancelled' ? true : null;
      },
      { label: 'task cancelled' },
    );
    expect((await domain(stack).runs.getOrThrow(taskId)).awaitingInput).toBe(false);
    expect((await taskView(stack, taskId)).awaitingInput).toBe(false);
  }, 60_000);
});
