import { afterEach, describe, expect, it } from 'vitest';
import type { Message } from '@kepcup/shared';
import {
  createTestStack,
  isTaskRequest,
  listMessages,
  listRuns,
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
 * 对话轮提问卡（`ask_user` 的对话形态）：Bot 发卡即结束本轮（不阻塞），用户
 * 作答后卡片写回已答行、落一条隐藏气泡的 `questionAnswer` 用户消息，并唤醒
 * 发问的 Bot 跑下一轮。任务面的阻塞式提问由 task-cards / task-awaiting-input
 * 覆盖，这里只锁对话轮这条链路。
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

const turnWith = (fragment: string) => (req: MockChatRequest) =>
  !isTaskRequest(req) && req.lastUserText().includes(fragment);

function contextText(req: MockChatRequest): string {
  return JSON.stringify(req.body.messages ?? []);
}

/** 只取尾部触发段：证明隐藏的回答消息真的进了 trigger，而不是只出现在 recent 卡片行。 */
function triggerText(req: MockChatRequest): string {
  const text = req.lastUserText();
  const start = text.lastIndexOf('<trigger');
  return start >= 0 ? text.slice(start) : text;
}

function questionCard(messages: Message[]): Message | null {
  return (
    messages.find(
      (message) =>
        message.kind === 'system_event' &&
        'event' in message.content &&
        message.content.event === 'conversation_question',
    ) ?? null
  );
}

describe('对话轮提问卡（ask_user）', () => {
  it('发卡结束本轮；用户点选后卡片显示已答，隐藏回答气泡唤醒下一轮', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '小问');
    const conv = await openDirect(core, bot.id);
    llm.script('mock-main', [
      step()
        .inTurn()
        .expect(turnWith('什么时候发'))
        .replyToolCall('ask_user', {
          question: '什么时候发布？',
          options: ['现在', '明天'],
        }),
      step()
        .inTurn()
        .expect((req) => triggerText(req).includes('明天'))
        .replyText('REPLY 明天发布'),
    ]);

    await sendBatch(core, conv.id, ['什么时候发']);
    const card = await waitFor(async () => questionCard(await listMessages(core, conv.id)), {
      label: 'conversation question card',
      timeoutMs: 20_000,
    });
    expect(card.senderType).toBe('system');
    expect(card.content).toMatchObject({
      text: '什么时候发布？',
      options: ['现在', '明天'],
      questionBotId: bot.id,
    });

    await core.rpc.call('questions.answer', { messageId: card.id, answer: '明天' });
    const reply = await waitFor(
      async () =>
        (await listMessages(core, conv.id)).find(
          (message) =>
            message.kind === 'text' &&
            message.senderType === 'bot' &&
            'text' in message.content &&
            message.content.text.includes('REPLY 明天发布'),
        ) ?? null,
      { label: 'woken reply', timeoutMs: 20_000 },
    );
    expect(reply.senderBotId).toBe(bot.id);

    const messages = await listMessages(core, conv.id);
    const answered = messages.find((message) => message.id === card.id);
    expect(answered?.content).toMatchObject({ answer: '明天' });
    const answerMessage = messages.find(
      (message) =>
        message.kind === 'text' &&
        message.senderType === 'user' &&
        'questionAnswer' in message.content &&
        message.content.questionAnswer === true,
    );
    expect(answerMessage).toMatchObject({ mentions: [] });
    expect(answerMessage?.content).toMatchObject({ text: '明天', questionAnswer: true });
    // 对话轮提问不建任务。
    expect(
      (await domain(stack).runs.listByConversation(conv.id, 100)).filter(
        (run) => run.loopType === 'task',
      ),
    ).toHaveLength(0);
    // 同一张卡不能重复回答。
    await expect(
      core.rpc.call('questions.answer', { messageId: card.id, answer: '现在' }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  }, 60_000);

  it('普通对话：用户在输入框自由回答也会写回卡片并进入下一轮', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '小自由');
    const conv = await openDirect(core, bot.id);
    llm.script('mock-main', [
      step()
        .inTurn()
        .expect(turnWith('问一下'))
        .replyToolCall('ask_user', {
          question: '什么时候发？',
          options: ['现在', '明天'],
        }),
      step()
        .inTurn()
        .expect((req) => contextText(req).includes('明天'))
        .replyText('REPLY 收到明天'),
    ]);

    await sendBatch(core, conv.id, ['问一下']);
    const card = await waitFor(async () => questionCard(await listMessages(core, conv.id)), {
      label: 'free-text question card',
      timeoutMs: 20_000,
    });
    await sendBatch(core, conv.id, ['明天']);
    await waitFor(
      async () =>
        (await listMessages(core, conv.id)).find(
          (message) =>
            message.kind === 'text' &&
            message.senderType === 'bot' &&
            'text' in message.content &&
            message.content.text.includes('REPLY 收到明天'),
        ) ?? null,
      { label: 'free-text answer reply', timeoutMs: 20_000 },
    );
    const messages = await listMessages(core, conv.id);
    expect(messages.find((message) => message.id === card.id)?.content).toMatchObject({
      answer: '明天',
    });
    expect(
      messages.find(
        (message) =>
          message.kind === 'text' && message.senderType === 'user' && message.replyTo === card.id,
      )?.content,
    ).toMatchObject({ text: '明天' });
  }, 60_000);

  it('回答消息携带调用者主体（团队成员身份不丢）', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '小主体');
    const conv = await openDirect(core, bot.id);
    const card = await domain(stack).messages.append({
      conversationId: conv.id,
      senderType: 'system',
      senderBotId: bot.id,
      kind: 'system_event',
      event: 'conversation_question',
      text: '选哪个？',
      options: ['A', 'B'],
      questionBotId: bot.id,
    });
    llm.script('mock-main', [step().inTurn().replyText('REPLY 主体收到')]);
    const answer = await stack.core.services.orchestrator!.answerUserQuestion(
      card.id,
      'B',
      undefined,
      {
        id: 'mbr_A',
        name: '阿甲',
      },
    );
    expect(answer).toMatchObject({
      senderPrincipalId: 'mbr_A',
      senderName: '阿甲',
      replyTo: card.id,
    });
    expect(answer.content).toMatchObject({ questionAnswer: true });
    await waitFor(
      async () =>
        (await listMessages(core, conv.id)).find(
          (message) =>
            message.kind === 'text' &&
            message.senderType === 'bot' &&
            'text' in message.content &&
            message.content.text.includes('REPLY 主体收到'),
        ) ?? null,
      { label: 'principal answer reply', timeoutMs: 20_000 },
    );
  }, 60_000);

  it('多张未答卡并存时，输入框自由文本不自动关联（不能误关其中一张）', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '小多问');
    const conv = await openDirect(core, bot.id);
    const messages = domain(stack).messages;
    const first = await messages.append({
      conversationId: conv.id,
      senderType: 'system',
      senderBotId: bot.id,
      kind: 'system_event',
      event: 'conversation_question',
      text: '第一问？',
      options: ['A'],
      questionBotId: bot.id,
    });
    const second = await messages.append({
      conversationId: conv.id,
      senderType: 'system',
      senderBotId: bot.id,
      kind: 'system_event',
      event: 'conversation_question',
      text: '第二问？',
      options: ['B'],
      questionBotId: bot.id,
    });
    llm.script('mock-main', [step().inTurn().replyText('REPLY 收到')]);
    await sendBatch(core, conv.id, ['随便说一句']);
    await waitFor(
      async () =>
        (await listMessages(core, conv.id)).find(
          (message) =>
            message.kind === 'text' &&
            message.senderType === 'bot' &&
            'text' in message.content &&
            message.content.text.includes('REPLY 收到'),
        ) ?? null,
      { label: 'two-card reply', timeoutMs: 20_000 },
    );
    const after = await listMessages(core, conv.id);
    expect(after.find((message) => message.id === first.id)?.content).not.toMatchObject({
      answer: expect.anything(),
    });
    expect(after.find((message) => message.id === second.id)?.content).not.toMatchObject({
      answer: expect.anything(),
    });
  }, 60_000);

  it('表单模式：校验字段后用可读一行写回卡片，下一轮看到回答', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '小表');
    const conv = await openDirect(core, bot.id);
    llm.script('mock-main', [
      step()
        .inTurn()
        .expect(turnWith('订场地'))
        .replyToolCall('ask_user', {
          question: '补充聚会信息',
          mode: 'form',
          fields: [
            { name: 'guests', label: '人数', type: 'number', required: true },
            { name: 'venue', label: '场地', type: 'select', options: ['室内', '室外'] },
          ],
        }),
      step()
        .inTurn()
        .expect((req) => triggerText(req).includes('人数：12'))
        .replyText('REPLY 已订'),
    ]);

    await sendBatch(core, conv.id, ['订场地']);
    const card = await waitFor(async () => questionCard(await listMessages(core, conv.id)), {
      label: 'form question card',
      timeoutMs: 20_000,
    });
    expect(card.content).toMatchObject({
      questionMode: 'form',
      questionFields: [
        expect.objectContaining({ name: 'guests', type: 'number', required: true }),
        expect.objectContaining({ name: 'venue', options: ['室内', '室外'] }),
      ],
    });
    await expect(
      core.rpc.call('questions.answer', {
        messageId: card.id,
        answer: 'x',
        values: { venue: '室外' },
      }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });

    await core.rpc.call('questions.answer', {
      messageId: card.id,
      answer: 'x',
      values: { guests: '12', venue: '室外' },
    });
    await waitFor(
      async () =>
        (await listMessages(core, conv.id)).find(
          (message) =>
            message.kind === 'text' &&
            message.senderType === 'bot' &&
            'text' in message.content &&
            message.content.text.includes('REPLY 已订'),
        ) ?? null,
      { label: 'form answered reply', timeoutMs: 20_000 },
    );
    const answered = (await listMessages(core, conv.id)).find((message) => message.id === card.id);
    expect(answered?.content).toMatchObject({ answer: '人数：12；场地：室外' });
  }, 60_000);

  it('项目组：只发提问卡的轮算已回应（不触发负责人兜底），回答点名唤醒发问的 Bot', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const lead = await makeBot(core, '阿领');
    const member = await makeBot(core, '阿甲');
    const conv = await makeProject(core, '问题项目组', [lead.id, member.id], {
      leadBotId: lead.id,
    });
    let roundIdle = false;
    core.onEvent('project.turn', (payload) => {
      if ((payload as { phase?: string }).phase === 'idle') roundIdle = true;
    });
    llm.script('mock-light', [
      step()
        .expect((req) => req.lastUserText().includes('成员名册：'))
        .replyJson({ decision: 'route', targets: [member.id], reason: '归阿甲' }),
    ]);
    llm.script('mock-main', [
      step()
        .inTurn()
        .expect((req) => JSON.stringify(req.body).includes('名字：阿甲'))
        .replyToolCall('ask_user', { question: '用哪个方案？', options: ['A', 'B'] }),
      step()
        .inTurn()
        .expect((req) => JSON.stringify(req.body).includes('名字：阿甲'))
        .expect((req) => contextText(req).includes('B'))
        .replyText('REPLY 用 B'),
    ]);

    await sendDrafts(core, conv.id, [{ text: '这个怎么弄' }]);
    const card = await waitFor(async () => questionCard(await listMessages(core, conv.id)), {
      label: 'project question card',
      timeoutMs: 20_000,
    });
    // 发问轮结束后这一回合应当直接收尾：没有文字输出也不算沉默，不能让负责人
    // 兜底再答一遍。
    await waitFor(() => (roundIdle ? true : null), {
      label: 'project round ends after question card',
      timeoutMs: 20_000,
    });
    const afterAsk = (await listRuns(core, conv.id)).filter((run) => run.loopType === 'turn');
    expect(afterAsk.filter((run) => run.botId === lead.id)).toHaveLength(0);
    expect(afterAsk.filter((run) => run.botId === member.id)).toHaveLength(1);

    await core.rpc.call('questions.answer', { messageId: card.id, answer: 'B' });
    await waitFor(
      async () =>
        (await listMessages(core, conv.id)).find(
          (message) =>
            message.kind === 'text' &&
            message.senderType === 'bot' &&
            'text' in message.content &&
            message.content.text.includes('REPLY 用 B'),
        ) ?? null,
      { label: 'project answer reply', timeoutMs: 20_000 },
    );
    const afterAnswer = (await listRuns(core, conv.id)).filter((run) => run.loopType === 'turn');
    expect(afterAnswer.filter((run) => run.botId === lead.id)).toHaveLength(0);
    expect(afterAnswer.filter((run) => run.botId === member.id)).toHaveLength(2);
  }, 60_000);

  it('项目组：用户在输入框自由回答时关联到唯一未答卡，确定性点名发问的 Bot（不走续接判断 / 网关）', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const lead = await makeBot(core, '阿领');
    const member = await makeBot(core, '阿甲');
    const conv = await makeProject(core, '自由回答项目组', [lead.id, member.id], {
      leadBotId: lead.id,
    });
    llm.script('mock-light', [
      step()
        .expect((req) => req.lastUserText().includes('成员名册：'))
        .replyJson({ decision: 'route', targets: [member.id], reason: '归阿甲' }),
    ]);
    llm.script('mock-main', [
      step()
        .inTurn()
        .expect((req) => JSON.stringify(req.body).includes('名字：阿甲'))
        .replyToolCall('ask_user', { question: '用哪个方案？', options: ['A', 'B'] }),
      step()
        .inTurn()
        .expect((req) => JSON.stringify(req.body).includes('名字：阿甲'))
        .expect((req) => triggerText(req).includes('B'))
        .replyText('REPLY 自由回答收到 B'),
    ]);

    await sendDrafts(core, conv.id, [{ text: '这个怎么弄' }]);
    await waitFor(async () => questionCard(await listMessages(core, conv.id)), {
      label: 'free-answer question card',
      timeoutMs: 20_000,
    });
    // 等发问的那一轮真正结算，避免自由回答被并进第一轮。
    await waitFor(
      async () =>
        (await listRuns(core, conv.id)).find(
          (run) => run.botId === member.id && run.loopType === 'turn' && run.status === 'completed',
        ) ?? null,
      { label: 'question turn completed', timeoutMs: 20_000 },
    );
    expect((await domain(stack).messages.lastVisibleBotMessage(conv.id))?.senderBotId).toBe(
      member.id,
    );
    await sendDrafts(core, conv.id, [{ text: 'B' }]);
    await waitFor(
      async () =>
        (await listMessages(core, conv.id)).find(
          (message) =>
            message.kind === 'text' &&
            message.senderType === 'bot' &&
            'text' in message.content &&
            message.content.text.includes('REPLY 自由回答收到 B'),
        ) ?? null,
      { label: 'free-text answer reply', timeoutMs: 20_000 },
    );
    const messages = await listMessages(core, conv.id);
    const card = questionCard(messages);
    expect(card?.content).toMatchObject({ answer: 'B' });
    const answer = messages.find(
      (message) =>
        message.kind === 'text' && message.senderType === 'user' && message.replyTo === card?.id,
    );
    expect(answer?.content).toMatchObject({ text: 'B' });
    // 唯一未答卡被自动关联 → 显式目标，不再调用续接判断。
    expect(llm.requestsFor('mock-light')).toHaveLength(1);
    const runs = (await listRuns(core, conv.id)).filter((run) => run.loopType === 'turn');
    expect(runs.filter((run) => run.botId === lead.id)).toHaveLength(0);
    expect(runs.filter((run) => run.botId === member.id)).toHaveLength(2);
  }, 60_000);
});
