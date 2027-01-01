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

function orchestratorOf(core: TestStack['core']) {
  const orchestrator = core.services.orchestrator;
  if (orchestrator === null) throw new Error('orchestrator unavailable');
  return orchestrator;
}

/**
 * 结算确定性屏障：邮箱释放（`#releaseTurnMailbox`）发生在 `#settleRun` 之后，
 * 等邮箱空闲即可确认包括自动收口在内的整个结算尾部已经执行完，不依赖固定延时。
 */
async function waitMailboxIdle(
  core: TestStack['core'],
  botId: string,
  conversationId: string,
): Promise<void> {
  await waitFor(() => (orchestratorOf(core).isMailboxIdle(botId, conversationId) ? true : null), {
    label: 'mailbox idle after turn settle',
    timeoutMs: 20_000,
  });
}

/** 访谈进行到第二问：画像已有效、问题卡未作答（Bot 仍 interviewing）。 */
async function createInterviewBotWithQuestion(
  core: TestStack['core'],
  llm: TestStack['llm'],
): Promise<{ bot: Bot; conversationId: string }> {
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
  await waitMailboxIdle(core, bot.id, conversationId);
  expect((await getBot(core, bot.id)).setupState).toBe('interviewing');
  return { bot, conversationId };
}

async function startTeam(): Promise<TestStack> {
  const stack = await createTestStack({
    principals: { describe: (id) => ({ name: `成员 ${id}` }) },
  });
  stacks.push(stack);
  return stack;
}

async function createTeamInterviewBot(
  core: TestStack['core'],
  ownerPrincipalId: string,
): Promise<{ bot: Bot; conversationId: string }> {
  const created = (await core.rpc.call('bots.create', {
    profile: {},
    interview: true,
  })) as { bot: Bot };
  const opened = await core.services.domain!.conversations.openDirect(created.bot.id, {
    ownerPrincipalId,
  });
  await orchestratorOf(core).beginSetupInterview(created.bot.id, opened.conversation.id);
  return { bot: created.bot, conversationId: opened.conversation.id };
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
    await waitMailboxIdle(core, bot.id, conversationId);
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
    await waitMailboxIdle(core, bot.id, conv.id);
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

  it('组件回传（origin: widget）触发的 direct 轮有可见回复：不自动收口', async () => {
    const { core, llm } = await start();
    const created = (await core.rpc.call('bots.create', {
      profile: { identity: { name: '小丙', bio: '整理资料的助手' } },
      interview: true,
    })) as { bot: Bot };
    const bot = created.bot;
    expect(bot.setupState).toBe('interviewing');
    const conv = await openDirect(core, bot.id);
    const widgets = core.services.widgets;
    if (widgets === null) throw new Error('widget service unavailable');
    const widget = await widgets.create({
      botId: bot.id,
      conversationId: conv.id,
      title: '快捷回传',
      description: '',
      html: '<!DOCTYPE html><p>回传</p>',
      scope: 'conversation',
      runId: 'run_widget_test',
      check: {
        status: 'passed',
        summary: {
          craftId: 'wcf_t',
          gateRounds: 1,
          reviewRounds: 1,
          reviewSkipped: false,
          previewed: true,
          knownIssues: [],
        },
      },
    });
    if (!widget.ok || widget.cardMessageId === null) throw new Error(JSON.stringify(widget));
    llm.script('mock-main', [
      step()
        .inTurn()
        .expect((req) => req.lastUserText().includes('组件传回的内容'))
        .replyText('收到组件回传。'),
    ]);
    const opened = (await core.rpc.call('widgets.ui.open', {
      messageId: widget.cardMessageId,
    })) as { resourceId: string };
    const sent = (await core.rpc.call('widgets.ui.reply', {
      resourceId: opened.resourceId,
      text: '组件传回的内容',
    })) as { ok: boolean; messageId?: string };
    expect(sent.ok).toBe(true);
    await waitForMessage(
      core,
      conv.id,
      (m) =>
        m.senderBotId === bot.id &&
        m.kind === 'text' &&
        'text' in m.content &&
        m.content.text.includes('收到组件回传'),
    );
    await waitMailboxIdle(core, bot.id, conv.id);
    expect((await getBot(core, bot.id)).setupState).toBe('interviewing');
  }, 30_000);

  it('direct 与 relay 合并批触发的轮有可见回复：不自动收口', async () => {
    const { core, llm } = await start();
    const { bot, conversationId } = await createInterviewBotWithQuestion(core, llm);
    const relayer = await makeBot(core, '小甲');
    const relayerConv = await openDirect(core, relayer.id);
    const held = step()
      .inTurn()
      .expect((req) => req.lastUserText().includes('第一轮'))
      .hold()
      .replyToolCall('skip_reply', { reason: '等待后续合并批' });
    llm.script('mock-main', [
      held,
      step()
        .inTurn()
        .expect((req) => req.lastUserText().includes('缓冲直聊消息'))
        .replyText('合并批回复。'),
      // steer 注入的直聊消息已被模型看到，但发送前新消息检查又吸收了缓冲的 relay 批：
      // 草稿拦下，模型按合并批（direct + relay）重新回复。
      step()
        .inTurn()
        .expect((req) => req.lastUserText().includes('请帮忙查一下资料'))
        .replyText('合并批回复。'),
      step()
        .inTurn()
        .expect((req) => req.lastUserText().includes('把资料转给小乙'))
        .replyToolCall('relay_to_bot', { bot_id: bot.id, message: '请帮忙查一下资料' }),
      step()
        .inTurn()
        .expect((req) => req.lastUserText().includes('把资料转给小乙'))
        .replyText('已转告小乙。'),
    ]);
    await sendBatch(core, conversationId, ['第一轮']);
    await waitFor(() => (held.consumed ? true : null), {
      label: 'held turn request',
      timeoutMs: 20_000,
    });
    await sendBatch(core, conversationId, ['缓冲直聊消息']);
    await sendBatch(core, relayerConv.id, ['把资料转给小乙']);
    await waitForMessage(
      core,
      conversationId,
      (m) =>
        m.senderType === 'user' &&
        m.kind === 'text' &&
        'text' in m.content &&
        m.content.text.includes('请帮忙查一下资料'),
    );
    held.release();
    await waitForMessage(
      core,
      conversationId,
      (m) =>
        m.senderBotId === bot.id &&
        m.kind === 'text' &&
        'text' in m.content &&
        m.content.text.includes('合并批回复'),
    );
    await waitMailboxIdle(core, bot.id, conversationId);
    const runs = await listRuns(core, conversationId);
    const merged = runs.find(
      (run) =>
        run.loopType === 'turn' &&
        run.triggerReason === 'direct' &&
        run.triggerMessageIds.length >= 2,
    );
    expect(merged).toBeDefined();
    const parts = await core.services.domain!.runs.triggerPartsOf(merged!.id);
    expect(parts?.map((part) => part.reason).sort()).toEqual(['direct', 'relay']);
    expect((await getBot(core, bot.id)).setupState).toBe('interviewing');
  }, 30_000);

  it('direct 与编辑事件（event）合并批触发的轮有可见回复：不自动收口', async () => {
    const { core, llm } = await start();
    const { bot, conversationId } = await createInterviewBotWithQuestion(core, llm);
    const held = step()
      .inTurn()
      .expect((req) => req.lastUserText().includes('第一轮原文'))
      .hold()
      .replyToolCall('skip_reply', { reason: '等待后续合并批' });
    llm.script('mock-main', [
      held,
      step()
        .inTurn()
        .expect((req) => req.lastUserText().includes('缓冲直聊消息'))
        .replyText('编辑合并批回复。'),
      // steer 注入的直聊消息已被模型看到，但发送前新消息检查又吸收了缓冲的编辑事件：
      // 草稿拦下，模型按合并批（direct + event）重新回复。
      step()
        .inTurn()
        .expect((req) => req.lastUserText().includes('第一轮改写后'))
        .replyText('编辑合并批回复。'),
    ]);
    const sent = await sendBatch(core, conversationId, ['第一轮原文']);
    const first = sent[0]!;
    await waitFor(() => (held.consumed ? true : null), {
      label: 'held turn request',
      timeoutMs: 20_000,
    });
    await core.rpc.call('messages.edit', { id: first.id, text: '第一轮改写后' });
    await sendBatch(core, conversationId, ['缓冲直聊消息']);
    held.release();
    await waitForMessage(
      core,
      conversationId,
      (m) =>
        m.senderBotId === bot.id &&
        m.kind === 'text' &&
        'text' in m.content &&
        m.content.text.includes('编辑合并批回复'),
    );
    await waitMailboxIdle(core, bot.id, conversationId);
    const runs = await listRuns(core, conversationId);
    const merged = runs.find(
      (run) =>
        run.loopType === 'turn' &&
        run.triggerReason === 'direct' &&
        run.triggerMessageIds.length >= 2 &&
        run.triggerMessageIds.includes(first.id),
    );
    expect(merged).toBeDefined();
    const parts = await core.services.domain!.runs.triggerPartsOf(merged!.id);
    // 编辑事件批的消息就是 first 本身（已在该轮 direct 段里），发送前吸收合并时按
    // 消息 id 去重（取最新编辑后的正文），触发来源只剩 direct 一段；编辑通知本身
    // 仍作为 pre-send 吸收的触发段交给了模型（上面「第一轮改写后」那步匹配到）。
    expect(parts?.map((part) => part.reason).sort()).toEqual(['direct']);
    expect((await getBot(core, bot.id)).setupState).toBe('interviewing');
  }, 30_000);

  it('团队多主体：触发消息发送主体与会话归属主体不一致：不自动收口', async () => {
    const { core, llm } = await startTeam();
    const { bot, conversationId } = await createTeamInterviewBot(core, 'mbr_a');
    llm.script('mock-main', [
      step().replyToolCall('save_profile', {
        changes: [{ field: 'role.responsibilities', value: '整理每日资讯' }],
      }),
      step().replyText('好的，我会整理每日资讯。'),
    ]);
    const other = { id: 'mbr_b', name: '成员B' };
    await orchestratorOf(core).answerSetupQuestion(conversationId, '负责整理资讯', other);
    await orchestratorOf(core).answerSetupPath(conversationId, null, { principal: other });
    await waitForMessage(
      core,
      conversationId,
      (m) =>
        m.senderBotId === bot.id &&
        m.kind === 'text' &&
        'text' in m.content &&
        m.content.text.includes('我会整理'),
    );
    await waitMailboxIdle(core, bot.id, conversationId);
    expect((await getBot(core, bot.id)).setupState).toBe('interviewing');
  }, 30_000);

  it('团队多主体：发送主体与会话归属主体一致且本会话已发首问卡：自动收口', async () => {
    const { core, llm } = await startTeam();
    const { bot, conversationId } = await createTeamInterviewBot(core, 'mbr_a');
    llm.script('mock-main', [
      step().replyToolCall('save_profile', {
        changes: [{ field: 'role.responsibilities', value: '整理每日资讯' }],
      }),
      step().replyText('好的，我会整理每日资讯。'),
    ]);
    const owner = { id: 'mbr_a', name: '成员A' };
    await orchestratorOf(core).answerSetupQuestion(conversationId, '负责整理资讯', owner);
    await orchestratorOf(core).answerSetupPath(conversationId, null, { principal: owner });
    await waitForMessage(
      core,
      conversationId,
      (m) =>
        m.senderBotId === bot.id &&
        m.kind === 'text' &&
        'text' in m.content &&
        m.content.text.includes('我会整理'),
    );
    await waitMailboxIdle(core, bot.id, conversationId);
    const after = await getBot(core, bot.id);
    expect(after.setupState ?? null).toBeNull();
    expect(after.profile.role.responsibilities).toBe('整理每日资讯');
  }, 30_000);

  it('团队多主体：会话未发出首问卡（非访谈所在会话）即使主体一致也不自动收口', async () => {
    const { core, llm } = await startTeam();
    const created = (await core.rpc.call('bots.create', {
      profile: { identity: { name: '小丙', bio: '整理资料的助手' } },
      interview: true,
    })) as { bot: Bot };
    const bot = created.bot;
    expect(bot.setupState).toBe('interviewing');
    const opened = await core.services.domain!.conversations.openDirect(bot.id, {
      ownerPrincipalId: 'mbr_a',
    });
    llm.script('mock-main', [step().replyText('我可以帮忙整理资料。')]);
    await orchestratorOf(core).sendMessage(opened.conversation.id, {
      text: '你好',
      principal: { id: 'mbr_a', name: '成员A' },
    });
    await waitForMessage(
      core,
      opened.conversation.id,
      (m) =>
        m.senderBotId === bot.id &&
        m.kind === 'text' &&
        'text' in m.content &&
        m.content.text.includes('整理资料'),
    );
    await waitMailboxIdle(core, bot.id, opened.conversation.id);
    expect((await getBot(core, bot.id)).setupState).toBe('interviewing');
  }, 30_000);
});
