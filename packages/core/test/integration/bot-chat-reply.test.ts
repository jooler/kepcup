import { afterEach, describe, expect, it } from 'vitest';
import type { Conversation, Message, Run } from '@kepcup/shared';
import {
  createTestStack,
  listAllMessages,
  listMessages,
  listRuns,
  makeBot,
  openDirect,
  sendBatch,
  step,
  waitFor,
  type TestStack,
} from '@kepcup/testkit';
import { rawMain } from '../support/raw-db.js';

/**
 * D157 follow-up（用户实测闭环）：A 在用户对话里用 message_bot 问 B，B 被
 * bot_chat 唤醒后回复（普通最终回复或再调用 message_bot），回复会自动回传到
 * A 最初发问的 origin 对话里以内部 `bot_reply` 事件唤醒 A —— A 的最终回复
 * 直接落在用户对话里；B 的收尾最终回复不重复回传，A 的反馈也不会反向唤醒 B
 * （单向一次，不 ping-pong）。
 */

const stacks: TestStack[] = [];
afterEach(async () => {
  for (const stack of stacks.splice(0)) {
    stack.llm.releaseAll();
    await stack.cleanup();
  }
});

interface Rig {
  stack: TestStack;
  a: { id: string; name: string };
  b: { id: string; name: string };
  aConv: Conversation;
}

async function makeRig(): Promise<Rig> {
  const stack = await createTestStack();
  stacks.push(stack);
  const { core } = stack;
  const a = await makeBot(core, '小甲');
  const b = await makeBot(core, '小乙');
  const aConv = await openDirect(core, a.id);
  return { stack, a, b, aConv };
}

const turnRunsIn = async (rig: Rig, conversationId: string): Promise<Run[]> =>
  (await listRuns(rig.stack.core, conversationId)).filter((run) => run.loopType === 'turn');

const waitForTurnRun = async (
  rig: Rig,
  conversationId: string,
  predicate: (run: Run) => boolean,
  label: string,
): Promise<Run> =>
  await waitFor(
    async () =>
      (await turnRunsIn(rig, conversationId)).find(
        (run) => run.status === 'completed' && predicate(run),
      ) ?? null,
    { timeoutMs: 20_000, label },
  );

const pairOf = async (rig: Rig): Promise<Conversation> => {
  const { core } = rig.stack;
  const domain = core.services.domain!;
  const pair = await domain.conversations.findPair(rig.a.id, rig.b.id);
  if (pair === null) throw new Error('配对会话未创建');
  return pair;
};

const botReplyEventOf = (messages: Message[], conversationId: string): Message | undefined =>
  messages.find(
    (message) =>
      message.conversationId === conversationId &&
      message.kind === 'system_event' &&
      (message.content as { event?: string }).event === 'bot_reply',
  );

const delay = async (ms: number): Promise<void> =>
  await new Promise((resolve) => setTimeout(resolve, ms));

describe('D157: bot_chat 回复自动回传并唤醒发起方（origin 对话）', () => {
  it('B 的普通最终回复回传到 origin 用户对话并唤醒 A；A 在用户对话里反馈，不再反向唤醒 B', async () => {
    const rig = await makeRig();
    const { core, llm } = rig.stack;
    const { a, b, aConv } = rig;

    llm.script('mock-main', [
      step()
        .expect(
          (req) =>
            req.lastUserText().includes('ASK_TAG_1') &&
            req.lastUserText().includes('<trigger reason="direct"'),
        )
        .replyToolCall('message_bot', { bot_id: b.id, message: 'ASK_TO_B 你现在在跑哪些任务？' }),
      step()
        .expect(
          (req) =>
            req.lastUserText().includes('ASK_TAG_1') &&
            req.lastUserText().includes('<trigger reason="direct"'),
        )
        .replyText('已去问小乙，拿到回复我再告诉你。'),
      step()
        .expect((req) => req.lastUserText().includes('<trigger reason="bot_chat"'))
        .replyText('B_ANSWER 当前只有 1 条任务在进行中，快收尾了。'),
      step()
        .expect((req) => req.lastUserText().includes('event="bot_reply"'))
        .replyText('收到小乙回复：当前只有 1 条任务在进行中。'),
    ]);

    const [userMsg] = await sendBatch(core, aConv.id, ['ASK_TAG_1 帮我问问小乙现在在跑哪些任务']);
    expect(userMsg).toBeDefined();

    // A 被唤醒在 origin 用户对话里（triggerReason=event），并给出反馈。
    const wakeRun = await waitForTurnRun(
      rig,
      aConv.id,
      (run) => run.triggerReason === 'event',
      'A 在 origin 对话里被 bot_reply 唤醒',
    );
    expect(wakeRun.botId).toBe(a.id);

    const pair = await pairOf(rig);
    // 配对会话：B 的普通最终回复落在那里；B 只被唤醒一次（没有 A 的 bot_chat wake run）。
    const pairMessages = await listAllMessages(core, pair.id);
    const reply = pairMessages.find(
      (message) =>
        message.senderType === 'bot' &&
        message.senderBotId === b.id &&
        (message.content as { text?: string }).text?.includes('B_ANSWER') === true,
    );
    expect(reply).toBeDefined();
    expect((await turnRunsIn(rig, pair.id)).filter((run) => run.botId === b.id)).toHaveLength(1);
    expect((await turnRunsIn(rig, pair.id)).filter((run) => run.botId === a.id)).toHaveLength(0);

    // origin 对话：内部 bot_reply 事件携带 B 的回复全文 + 配对会话/回复消息 id + origin。
    const allMessages = await listAllMessages(core, aConv.id);
    const event = botReplyEventOf(allMessages, aConv.id);
    expect(event).toBeDefined();
    const eventContent = event!.content as { text?: string; internal?: boolean };
    expect(eventContent.internal).toBe(true);
    const eventText = eventContent.text ?? '';
    expect(eventText).toContain('B_ANSWER 当前只有 1 条任务在进行中，快收尾了。');
    expect(eventText).toContain(pair.id);
    expect(eventText).toContain(reply!.id);
    expect(eventText).toContain(aConv.id);
    expect(eventText).toContain(userMsg!.id);
    // 用户可见消息里看不到这条内部事件（只有 A 的文字反馈）。
    const visible = await listMessages(core, aConv.id);
    expect(botReplyEventOf(visible, aConv.id)).toBeUndefined();
    expect(visible.some((m) => (m.content as { text?: string }).text?.includes('B_ANSWER'))).toBe(
      false,
    );

    // A 的反馈落在 origin 用户对话里（可见）。
    const feedback = visible.find(
      (message) =>
        message.senderType === 'bot' &&
        message.senderBotId === a.id &&
        (message.content as { text?: string }).text === '收到小乙回复：当前只有 1 条任务在进行中。',
    );
    expect(feedback).toBeDefined();

    // 唤醒 A 的那次请求：带宿主说明与回复全文 / 配对 / origin 信息。
    const wakeRequests = llm
      .requestsFor('mock-main')
      .filter((req) => req.lastUserText().includes('event="bot_reply"'));
    expect(wakeRequests).toHaveLength(1);
    const wakeBody = wakeRequests[0]!.lastUserText();
    expect(wakeBody).toContain('B_ANSWER 当前只有 1 条任务在进行中，快收尾了。');
    expect(wakeBody).toContain(pair.id);
    expect(wakeBody).toContain('请立刻把结论与关键信息反馈给用户');

    // 单向一次：A 的反馈不会反向再唤醒 B；往返计数 = A→B + B 回传。
    const state = rawMain(core.services)
      .prepare('select consecutive_hops, last_from_bot_id from bot_chat_state where pair_key = ?')
      .get(pair.pairKey!) as { consecutive_hops: number; last_from_bot_id: string };
    expect(state).toMatchObject({ consecutive_hops: 2, last_from_bot_id: b.id });
    await delay(400);
    expect((await turnRunsIn(rig, pair.id)).filter((run) => run.loopType === 'turn')).toHaveLength(
      1,
    );
    expect((await turnRunsIn(rig, aConv.id)).filter((run) => run.botId === a.id)).toHaveLength(2);
    expect(rig.stack.llm.requestsFor('mock-main')).toHaveLength(4);
  }, 60_000);

  it('B 用 message_bot 回复同样回到 origin 用户对话唤醒 A；收尾最终回复不重复回传', async () => {
    const rig = await makeRig();
    const { core, llm } = rig.stack;
    const { a, b, aConv } = rig;

    llm.script('mock-main', [
      step()
        .expect(
          (req) =>
            req.lastUserText().includes('ASK_TAG_2') &&
            req.lastUserText().includes('<trigger reason="direct"'),
        )
        .replyToolCall('message_bot', { bot_id: b.id, message: 'ASK_TO_B 你在跑哪些任务？' }),
      step()
        .expect(
          (req) =>
            req.lastUserText().includes('ASK_TAG_2') &&
            req.lastUserText().includes('<trigger reason="direct"'),
        )
        .replyText('已去问小乙。'),
      step()
        .expect((req) => req.lastUserText().includes('<trigger reason="bot_chat"'))
        .replyToolCall('message_bot', {
          bot_id: a.id,
          message: 'B_BOTCHAT_ANSWER 现在有 2 条任务在进行中。',
        }),
      step()
        .expect((req) => req.lastUserText().includes('<trigger reason="bot_chat"'))
        .replyText('已用 message_bot 回给甲。'),
      step()
        .expect((req) => req.lastUserText().includes('event="bot_reply"'))
        .replyText('小乙回我了：现在有 2 条任务在进行中。'),
    ]);

    const [userMsg] = await sendBatch(core, aConv.id, ['ASK_TAG_2 帮我问问小乙的任务情况']);
    expect(userMsg).toBeDefined();

    await waitForTurnRun(
      rig,
      aConv.id,
      (run) => run.triggerReason === 'event',
      'A 在 origin 对话里被 message_bot 回复唤醒',
    );
    // 等 B 这一轮彻底收尾（其最终回复不产生第二个 bot_reply 事件）。
    await waitForTurnRun(
      rig,
      (await pairOf(rig)).id,
      (run) => run.botId === b.id,
      'B 的 bot_chat 轮完成',
    );
    await delay(400);

    const pair = await pairOf(rig);
    const pairMessages = await listAllMessages(core, pair.id);
    const bReply = pairMessages.find(
      (message) =>
        message.senderType === 'bot' &&
        message.senderBotId === b.id &&
        (message.content as { botChat?: boolean }).botChat === true,
    );
    expect(bReply).toBeDefined();
    expect((bReply!.content as { text?: string }).text).toBe(
      'B_BOTCHAT_ANSWER 现在有 2 条任务在进行中。',
    );
    // 收尾的最终回复「已用 message_bot 回给甲。」是面向用户的汇报，不再落进配对会话（对方不该看到）。
    const bTexts = pairMessages.filter(
      (message) =>
        message.senderType === 'bot' && message.senderBotId === b.id && message.kind === 'text',
    );
    expect(bTexts).toHaveLength(1);
    expect(
      pairMessages.some((message) =>
        (message.content as { text?: string }).text?.includes('已用 message_bot 回给甲。'),
      ),
    ).toBe(false);

    const allMessages = await listAllMessages(core, aConv.id);
    const events = allMessages.filter(
      (message) =>
        message.kind === 'system_event' &&
        (message.content as { event?: string }).event === 'bot_reply',
    );
    expect(events).toHaveLength(1);
    const eventText = (events[0]!.content as { text?: string }).text ?? '';
    expect(eventText).toContain('B_BOTCHAT_ANSWER 现在有 2 条任务在进行中。');
    expect(eventText).toContain(pair.id);
    expect(eventText).toContain(bReply!.id);
    expect(eventText).toContain(aConv.id);
    expect(eventText).toContain(userMsg!.id);

    // 可见消息里只有 A 的反馈；A 没有被在配对会话里再唤醒（pair 只有 B 的 1 个 turn run）。
    const visible = await listMessages(core, aConv.id);
    expect(
      visible.some(
        (message) =>
          message.senderType === 'bot' &&
          message.senderBotId === a.id &&
          (message.content as { text?: string }).text === '小乙回我了：现在有 2 条任务在进行中。',
      ),
    ).toBe(true);
    expect((await turnRunsIn(rig, pair.id)).filter((run) => run.botId === b.id)).toHaveLength(1);
    expect((await turnRunsIn(rig, pair.id)).filter((run) => run.botId === a.id)).toHaveLength(0);
    expect(
      llm
        .requestsFor('mock-main')
        .filter((req) => req.lastUserText().includes('event="bot_reply"')),
    ).toHaveLength(1);
  }, 60_000);

  it('B 用 send_message 在配对会话里回复后，收尾最终回复不再落库；回复自动回传给发起方', async () => {
    const rig = await makeRig();
    const { core, llm } = rig.stack;
    const { a, b, aConv } = rig;

    llm.script('mock-main', [
      step()
        .expect(
          (req) =>
            req.lastUserText().includes('ASK_TAG_3') &&
            req.lastUserText().includes('<trigger reason="direct"'),
        )
        .replyToolCall('message_bot', { bot_id: b.id, message: 'ASK_TO_B_3 帮我看下任务状态' }),
      step()
        .expect(
          (req) =>
            req.lastUserText().includes('ASK_TAG_3') &&
            req.lastUserText().includes('<trigger reason="direct"'),
        )
        .replyText('已去问小乙。'),
      step()
        .expect((req) => req.lastUserText().includes('<trigger reason="bot_chat"'))
        .replyToolCall('send_message', { text: 'B_SEND_ANSWER 任务正常。' }),
      step()
        .expect((req) => req.lastUserText().includes('<trigger reason="bot_chat"'))
        .replyText('我已回复小甲：任务正常。'),
      step()
        .expect((req) => req.lastUserText().includes('event="bot_reply"'))
        .replyText('小乙回我了：任务正常。'),
    ]);

    const [userMsg] = await sendBatch(core, aConv.id, ['ASK_TAG_3 帮我问问小乙任务状态']);
    expect(userMsg).toBeDefined();

    const wakeRun = await waitForTurnRun(
      rig,
      aConv.id,
      (run) => run.triggerReason === 'event',
      'A 在 origin 对话里被 B 的 send_message 回复唤醒',
    );
    expect(wakeRun.botId).toBe(a.id);

    const pair = await pairOf(rig);
    await waitForTurnRun(rig, pair.id, (run) => run.botId === b.id, 'B 的 bot_chat 轮完成');
    await delay(400);

    // 配对会话里 B 的可见文本只有 send_message 那一条；没有「我已回复…」的汇报。
    const pairMessages = await listAllMessages(core, pair.id);
    const bTexts = pairMessages.filter(
      (message) =>
        message.senderType === 'bot' && message.senderBotId === b.id && message.kind === 'text',
    );
    expect(bTexts).toHaveLength(1);
    expect((bTexts[0]!.content as { text?: string }).text).toBe('B_SEND_ANSWER 任务正常。');
    expect(
      pairMessages.some((message) =>
        (message.content as { text?: string }).text?.includes('我已回复小甲'),
      ),
    ).toBe(false);

    // B 的 send_message 回复被当作本轮回复回传到 A 的 origin 对话。
    const allMessages = await listAllMessages(core, aConv.id);
    const events = allMessages.filter(
      (message) =>
        message.kind === 'system_event' &&
        (message.content as { event?: string }).event === 'bot_reply',
    );
    expect(events).toHaveLength(1);
    expect((events[0]!.content as { text?: string }).text ?? '').toContain(
      'B_SEND_ANSWER 任务正常。',
    );
    const visible = await listMessages(core, aConv.id);
    expect(
      visible.some(
        (message) =>
          message.senderType === 'bot' &&
          message.senderBotId === a.id &&
          (message.content as { text?: string }).text === '小乙回我了：任务正常。',
      ),
    ).toBe(true);
  }, 60_000);

  it('B 的任务结算唤醒轮（reason=task）在配对会话里的最终回复也回传到 origin 对话并唤醒 A', async () => {
    const rig = await makeRig();
    const { core, llm } = rig.stack;
    const { a, b, aConv } = rig;

    const taskStep = step().inTask().replyText('TASK-RESULT 阶段 C 服务端已完成');
    llm.script('mock-main', [
      step()
        .inTurn()
        .expect(
          (req) =>
            req.lastUserText().includes('ASK_TAG_TASK') &&
            req.lastUserText().includes('<trigger reason="direct"'),
        )
        .replyToolCall('message_bot', {
          bot_id: b.id,
          message: 'ASK_TASK_TO_B 做阶段 C，完成后把结果回报给我',
        }),
      step()
        .inTurn()
        .expect(
          (req) =>
            req.lastUserText().includes('ASK_TAG_TASK') &&
            req.lastUserText().includes('<trigger reason="direct"'),
        )
        .replyText('已去请小乙处理阶段 C。'),
      step()
        .inTurn()
        .expect((req) => req.lastUserText().includes('<trigger reason="bot_chat"'))
        .replyToolCall('start_task', {
          title: '阶段 C',
          instruction: '完成阶段 C 并回报',
          source_message_ids: [],
          writes: false,
        }),
      step()
        .inTurn()
        .expect((req) => req.lastUserText().includes('<trigger reason="bot_chat"'))
        .replyText('已开始阶段 C，完成后回报。'),
      taskStep,
      step()
        .inTurn()
        .expect((req) => req.lastUserText().includes('<trigger reason="task"'))
        .replyText('REPORT_TAG 阶段 C 服务端已完成（apps/connect 693e3a8）。'),
      step()
        .inTurn()
        .expect(
          (req) =>
            req.lastUserText().includes('event="bot_reply"') &&
            req.lastUserText().includes('已开始阶段 C'),
        )
        .replyText('小乙已开始阶段 C。'),
      step()
        .inTurn()
        .expect(
          (req) =>
            req.lastUserText().includes('event="bot_reply"') &&
            req.lastUserText().includes('REPORT_TAG'),
        )
        .replyText('小乙已完成阶段 C 服务端。'),
    ]);

    const [userMsg] = await sendBatch(core, aConv.id, ['ASK_TAG_TASK 请让小乙完成阶段 C']);
    expect(userMsg).toBeDefined();

    // 任务完成后的最终回复（在配对会话里）回传到 A 的 origin 对话：有 bot_reply 事件。
    const reportEvent = await waitFor(
      async () =>
        (await listAllMessages(core, aConv.id)).find(
          (message) =>
            message.kind === 'system_event' &&
            (message.content as { event?: string; text?: string }).event === 'bot_reply' &&
            ((message.content as { text?: string }).text ?? '').includes('REPORT_TAG'),
        ) ?? null,
      { timeoutMs: 20_000, label: 'A 收到任务完成后的 bot_reply 事件' },
    );
    const reportText = (reportEvent.content as { text?: string }).text ?? '';
    expect(reportText).toContain('阶段 C 服务端已完成（apps/connect 693e3a8）。');
    expect(reportText).toContain(aConv.id);

    // A 在 origin 对话里被唤醒并给出反馈（任务报告）。
    await waitFor(
      async () =>
        (await listMessages(core, aConv.id)).find(
          (message) =>
            message.senderType === 'bot' &&
            message.senderBotId === a.id &&
            (message.content as { text?: string }).text === '小乙已完成阶段 C 服务端。',
        ) ?? null,
      { timeoutMs: 20_000, label: 'A 在 origin 对话里反馈任务结果' },
    );

    // B 的 task 唤醒轮确实跑在配对会话里（triggerReason=task）。
    const pair = await pairOf(rig);
    const pairTurnRuns = await turnRunsIn(rig, pair.id);
    const taskWakeRun = pairTurnRuns.find(
      (run) => run.botId === b.id && run.triggerReason === 'task',
    );
    expect(taskWakeRun).toBeDefined();
    expect(taskWakeRun!.status).toBe('completed');

    // 配对会话里也保留 B 的最终回复消息（作为报告消息 id 出现在事件文本里）。
    const pairMessages = await listAllMessages(core, pair.id);
    const reportMessage = pairMessages.find(
      (message) =>
        message.senderType === 'bot' &&
        message.senderBotId === b.id &&
        (message.content as { text?: string }).text?.includes('REPORT_TAG') === true,
    );
    expect(reportMessage).toBeDefined();
    expect(reportText).toContain(`配对会话 ${pair.id}`);
    expect(reportText).toContain(`回复消息 ${reportMessage!.id}`);
  }, 60_000);
});
