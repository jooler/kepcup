import { afterEach, describe, expect, it } from 'vitest';
import type { Bot, Message } from '@kepcup/shared';
import {
  createTestStack,
  listRuns,
  makeBot,
  makeProject,
  openDirect,
  sendBatch,
  sendDrafts,
  step,
  waitFor,
  waitForEvent,
  waitForMessage,
  waitForRun,
  type TestStack,
} from '@kepcup/testkit';

/**
 * 访谈状态卡死兜底（docs/design/27 / 03）：非管家 Bot 在单聊的对话轮正常完成、
 * 画像已非空壳、本轮没有新问题卡、且有可见最终文本回复时，宿主确定性收口
 * （清 setup_state + 广播 bot.updated），不再依赖模型记得调用 finish_setup。
 */

const stacks: TestStack[] = [];

afterEach(async () => {
  for (const stack of stacks.splice(0)) await stack.cleanup();
});

async function start(): Promise<TestStack> {
  const stack = await createTestStack();
  stacks.push(stack);
  return stack;
}

async function createInterviewBot(
  core: TestStack['core'],
): Promise<{ bot: Bot; conversationId: string }> {
  const created = (await core.rpc.call('bots.create', {
    profile: {},
    interview: true,
  })) as { bot: Bot };
  const started = (await core.rpc.call('bots.interview.start', { id: created.bot.id })) as {
    conversationId: string;
  };
  return { bot: created.bot, conversationId: started.conversationId };
}

async function answerInterview(
  core: TestStack['core'],
  conversationId: string,
  text: string,
): Promise<void> {
  await core.rpc.call('bots.interview.answer', { conversationId, text });
}

async function skipSetupPath(core: TestStack['core'], conversationId: string): Promise<void> {
  await core.rpc.call('bots.interview.answerPath', { conversationId, path: null });
}

async function getBot(core: TestStack['core'], id: string): Promise<Bot> {
  const result = (await core.rpc.call('bots.get', { id })) as { bot: Bot };
  return result.bot;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('bot setup 自动收口守卫', () => {
  it('有效 profile + 可见最终回复且未调 finish_setup：结算时自动清除访谈态并广播 bot.updated', async () => {
    const { core, llm } = await start();
    const { bot, conversationId } = await createInterviewBot(core);
    const updated = waitForEvent<{ bot: Bot }>(
      core,
      'bot.updated',
      (payload) => payload.bot.id === bot.id && (payload.bot.setupState ?? null) === null,
    );
    llm.script('mock-main', [
      step().replyToolCall('save_profile', {
        changes: [{ field: 'role.responsibilities', value: '整理每日资讯' }],
      }),
      step().replyText('记住了，我会帮你整理每日资讯。'),
    ]);
    await answerInterview(core, conversationId, '负责帮我整理每日资讯');
    await skipSetupPath(core, conversationId);
    await waitForRun(core, conversationId, 'completed');
    await updated;

    const after = await getBot(core, bot.id);
    expect(after.setupState ?? null).toBeNull();
    expect(after.profile.role.responsibilities).toBe('整理每日资讯');

    // 收口后下一轮不再注入访谈指引与 setup 工具。
    llm.script('mock-main', [step().replyText('好的。')]);
    await core.rpc.call('messages.send', { conversationId, text: '在吗' });
    await waitForMessage(
      core,
      conversationId,
      (m) =>
        m.senderBotId === bot.id &&
        m.kind === 'text' &&
        'text' in m.content &&
        m.content.text.includes('好的'),
    );
    const request = llm.requestsFor('mock-main').at(-1)!;
    expect(JSON.stringify(request.body.messages)).not.toContain('<setup_interview>');
    expect(JSON.stringify(request.body.tools)).not.toContain('save_profile');
  }, 30_000);

  it('本轮又发了 setup 问题卡（ask_question）：不自动收口', async () => {
    const { core, llm } = await start();
    const { bot, conversationId } = await createInterviewBot(core);
    llm.script('mock-main', [
      step().replyToolCall('save_profile', {
        changes: [{ field: 'role.responsibilities', value: '整理每日资讯' }],
      }),
      step().replyToolCall('ask_question', {
        acknowledgement: '明白。',
        question: '你偏好什么语气？',
        options: ['简洁', '轻松'],
      }),
    ]);
    await answerInterview(core, conversationId, '负责整理资讯');
    await skipSetupPath(core, conversationId);
    await waitForRun(core, conversationId, 'completed');

    const after = await getBot(core, bot.id);
    expect(after.setupState).toBe('interviewing');
    expect(after.profile.role.responsibilities).toBe('整理每日资讯');
    const questions = (
      await core.services.domain!.messages.list(conversationId, { limit: 200 })
    ).filter(
      (m: Message) =>
        m.kind === 'system_event' &&
        'event' in m.content &&
        m.content.event === 'bot_setup_question',
    );
    expect(questions).toHaveLength(2);
  }, 30_000);

  it('其他 Bot 代发（relay_to_bot）触发的轮有可见回复：不自动收口', async () => {
    const { core, llm } = await start();
    const { bot, conversationId } = await createInterviewBot(core);
    // 访谈进行到第二问：画像已有效，问题卡未作答。
    llm.script('mock-main', [
      step().replyToolCall('save_profile', {
        changes: [{ field: 'role.responsibilities', value: '整理每日资讯' }],
      }),
      step().replyToolCall('ask_question', {
        acknowledgement: '明白。',
        question: '你偏好什么语气？',
        options: ['简洁', '轻松'],
      }),
    ]);
    await answerInterview(core, conversationId, '负责整理资讯');
    await skipSetupPath(core, conversationId);
    await waitForRun(core, conversationId, 'completed');
    expect((await getBot(core, bot.id)).setupState).toBe('interviewing');

    const relayer = await makeBot(core, '小甲');
    const relayerConv = await openDirect(core, relayer.id);
    llm.script('mock-main', [
      step()
        .expect((req) => req.lastUserText().includes('把资料转给小乙'))
        .replyToolCall('relay_to_bot', { bot_id: bot.id, message: '请帮忙查一下资料' }),
      step()
        .expect((req) => req.lastUserText().includes('请帮忙查一下资料'))
        .replyText('收到，我马上处理。'),
      step()
        .expect((req) => req.lastUserText().includes('把资料转给小乙'))
        .replyText('已转告小乙。'),
    ]);
    await sendBatch(core, relayerConv.id, ['把资料转给小乙']);
    await waitFor(
      async () =>
        (await listRuns(core, conversationId)).find(
          (run) =>
            run.loopType === 'turn' && run.triggerReason === 'relay' && run.status === 'completed',
        ) ?? null,
      { label: 'relay turn completed', timeoutMs: 20_000 },
    );
    await waitForMessage(
      core,
      conversationId,
      (m) =>
        m.senderBotId === bot.id &&
        m.kind === 'text' &&
        'text' in m.content &&
        m.content.text.includes('马上处理'),
    );
    // 收口在结算里紧跟 run.status 广播执行：留出结算尾部时间再断言未被清掉。
    await delay(300);
    expect((await getBot(core, bot.id)).setupState).toBe('interviewing');
  }, 30_000);

  it('系统事件（event）触发的轮有可见回复：不自动收口', async () => {
    const { core, llm } = await start();
    const created = (await core.rpc.call('bots.create', {
      profile: { identity: { name: '小乙', bio: '整理资料的助手' } },
      interview: true,
    })) as { bot: Bot };
    const bot = created.bot;
    expect(bot.setupState).toBe('interviewing');
    const conv = await openDirect(core, bot.id);
    llm.script('mock-main', [step().inTurn().replyText('事件已处理。')]);
    await core.services.orchestrator!.deliverEventToBot(
      bot.id,
      conv.id,
      'test_event',
      '有新的系统事件',
    );
    await waitFor(
      async () =>
        (await listRuns(core, conv.id)).find(
          (run) =>
            run.loopType === 'turn' && run.triggerReason === 'event' && run.status === 'completed',
        ) ?? null,
      { label: 'event turn completed', timeoutMs: 20_000 },
    );
    await waitForMessage(
      core,
      conv.id,
      (m) =>
        m.senderBotId === bot.id &&
        m.kind === 'text' &&
        'text' in m.content &&
        m.content.text.includes('事件已处理'),
    );
    await delay(300);
    expect((await getBot(core, bot.id)).setupState).toBe('interviewing');
  }, 30_000);

  it('画像仍为空壳（未 save_profile）：可见回复也不自动收口', async () => {
    const { core, llm } = await start();
    const { bot, conversationId } = await createInterviewBot(core);
    llm.script('mock-main', [step().replyText('我还在了解你的需求。')]);
    await answerInterview(core, conversationId, '先聊聊');
    await skipSetupPath(core, conversationId);
    await waitForRun(core, conversationId, 'completed');
    await waitForMessage(
      core,
      conversationId,
      (m) => m.senderBotId === bot.id && m.kind === 'text' && 'text' in m.content,
    );
    expect((await getBot(core, bot.id)).setupState).toBe('interviewing');
  }, 30_000);

  it('静默结束（skip_reply）不自动收口', async () => {
    const { core, llm } = await start();
    const { bot, conversationId } = await createInterviewBot(core);
    llm.script('mock-main', [
      step().replyToolCall('save_profile', {
        changes: [{ field: 'role.responsibilities', value: '整理每日资讯' }],
      }),
      step().replyToolCall('skip_reply', { reason: '无需回复' }),
    ]);
    await answerInterview(core, conversationId, '负责整理资讯');
    await skipSetupPath(core, conversationId);
    await waitForRun(core, conversationId, 'completed');
    const after = await getBot(core, bot.id);
    expect(after.setupState).toBe('interviewing');
    expect(after.profile.role.responsibilities).toBe('整理每日资讯');
  }, 30_000);

  it('失败的对话轮不自动收口', async () => {
    const { core, llm } = await start();
    const { bot, conversationId } = await createInterviewBot(core);
    llm.script('mock-main', [
      step().replyToolCall('save_profile', {
        changes: [{ field: 'role.responsibilities', value: '整理每日资讯' }],
      }),
      step().failWith(400, 'mock model failure'),
    ]);
    await answerInterview(core, conversationId, '负责整理资讯');
    await skipSetupPath(core, conversationId);
    await waitForRun(core, conversationId, 'failed');
    const after = await getBot(core, bot.id);
    expect(after.setupState).toBe('interviewing');
    expect(after.profile.role.responsibilities).toBe('整理每日资讯');
  }, 30_000);

  it('项目组访谈轮不自动收口（即使画像已有效且有可见回复）', async () => {
    const { core, llm } = await start();
    const created = (await core.rpc.call('bots.create', {
      profile: {},
      interview: true,
    })) as { bot: Bot };
    const other = await makeBot(core, '阿乙');
    const group = await makeProject(core, '访谈试用项目', [created.bot.id, other.id]);
    llm.script('mock-main', [
      step().replyToolCall('save_profile', {
        changes: [{ field: 'role.responsibilities', value: '项目协作' }],
      }),
      step().replyText('我记下了。'),
    ]);
    await sendDrafts(core, group.id, [{ text: '你好', mentions: [created.bot.id] }]);
    await waitForMessage(
      core,
      group.id,
      (m) =>
        m.senderBotId === created.bot.id &&
        m.kind === 'text' &&
        'text' in m.content &&
        m.content.text.includes('记下'),
    );
    const after = await getBot(core, created.bot.id);
    expect(after.setupState).toBe('interviewing');
    expect(after.profile.role.responsibilities).toBe('项目协作');
  }, 30_000);

  it('管家访谈不自动收口', async () => {
    const { core, llm } = await start();
    const ensured = (await core.rpc.call('butler.ensure', { interview: true })) as {
      bot: Bot;
      conversationId: string;
    };
    const before = await getBot(core, ensured.bot.id);
    expect(before.setupState).toBe('interviewing');
    llm.script('mock-main', [step().replyText('了解了，我来帮你安排。')]);
    await core.rpc.call('bots.interview.answer', {
      conversationId: ensured.conversationId,
      text: '工作：编程与技术',
    });
    await waitForRun(core, ensured.conversationId, 'completed');
    await waitForMessage(
      core,
      ensured.conversationId,
      (m) =>
        m.senderBotId === ensured.bot.id &&
        m.kind === 'text' &&
        'text' in m.content &&
        m.content.text.includes('安排'),
    );
    expect((await getBot(core, ensured.bot.id)).setupState).toBe('interviewing');
  }, 30_000);
});
