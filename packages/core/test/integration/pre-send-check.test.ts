import { afterEach, describe, expect, it } from 'vitest';
import type { Conversation, Run } from '@kepcup/shared';
import {
  TestClock,
  createTestStack,
  listMessages,
  listRuns,
  makeBot,
  makeProject,
  openDirect,
  sendBatch,
  sendDrafts,
  step,
  waitFor,
  waitForMessage,
  waitForRun,
  type MockChatRequest,
  type TestStack,
} from '@kepcup/testkit';

import { rawMain } from '../support/raw-db.js';

/**
 * D147 P1 发前必检新消息（todo/bot-speech-model.md §3.4 / §5 P1）：
 * 1. turn_end 边界拦截：新用户消息到达时拦截草稿，模型重写 / 补充 / skip_reply；下轮不重发
 * 2. send_message 对话轮分支拦截：发送取消并把新消息带回工具结果；任务分支不拦截
 * 3. 选择性吸收：scheduled / task / 非编辑 event 不中断当前生成；delegation / 异 episode / episode 期间 user 不合批
 * 4. 同 episode bot_mention 在 turn_end 吸收并更新 runs.episodeHop
 * 5. message_edited 途中到达时在 turn_end 吸收并拿到最新正文，下轮不重跑
 */

const stacks: TestStack[] = [];

afterEach(async () => {
  for (const stack of stacks.splice(0)) await stack.cleanup();
});

async function start(options: Parameters<typeof createTestStack>[0] = {}): Promise<TestStack> {
  const stack = await createTestStack(options);
  stacks.push(stack);
  return stack;
}

function systemText(request: MockChatRequest): string {
  const first = request.body.messages?.[0];
  return typeof first?.content === 'string' ? first.content : '';
}

function isTurnRequestWith(text: string) {
  return (req: MockChatRequest) =>
    !req.lastUserText().includes('<task_brief') && req.lastUserText().includes(text);
}

describe('P1 pre-send new message check (§3.4)', () => {
  it('steers a new user message into the running loop: the same turn continues with the new instruction and does not re-trigger after release', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '小预');
    const conv = await openDirect(core, bot.id);

    const draftStep = step()
      .inTurn()
      .expect(isTurnRequestWith('订周三会议室'))
      .hold()
      .replyText('好的，我帮你订周三会议室。');
    llm.script('mock-main', [
      draftStep,
      step().inTurn().expect(isTurnRequestWith('改到周四')).replyText('明白，改订周四会议室。'),
    ]);

    const [m1] = await sendBatch(core, conv.id, ['订周三会议室']);
    await waitFor(() => (llm.requestsFor('mock-main').length >= 1 ? true : null), {
      label: 'first turn LLM request',
    });

    const [m2] = await sendBatch(core, conv.id, ['不用周三了，改到周四']);
    draftStep.release();

    const run = await waitForRun(core, conv.id, 'completed');
    await new Promise((r) => setTimeout(r, 150));

    const turns = (await listRuns(core, conv.id)).filter((r) => r.loopType === 'turn');
    expect(turns).toHaveLength(1);
    expect(run.triggerMessageIds).toEqual([m1!.id, m2!.id]);

    const botTexts = (await listMessages(core, conv.id))
      .filter((m) => m.senderType === 'bot')
      .map((m) => m.content.text);
    expect(botTexts).toEqual(['明白，改订周四会议室。']);

    const reqs = llm.requestsFor('mock-main');
    expect(reqs).toHaveLength(2);
    // 新消息直接注入本轮（steer），不是发前拦截草稿：第二条请求是 steer 消息本身。
    expect(reqs[1]!.lastUserText()).toContain('已直接注入本轮');
    expect(reqs[1]!.lastUserText()).toContain('<trigger reason="direct">');
    expect(reqs[1]!.lastUserText()).toContain('不用周三了，改到周四');
    expect(reqs[1]!.lastUserText()).not.toContain('尚未发出');
    // steer 事件落一条 steer 步骤（run_steps）。
    const steps = await stack.core.services.domain!.runs.stepsFor(run.id);
    expect(steps.some((row) => row.type === 'steer')).toBe(true);
  }, 20_000);

  it('allows skip_reply after absorbing a cancelling user message in turn_end', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '小静');
    const conv = await openDirect(core, bot.id);

    const draftStep = step()
      .inTurn()
      .expect(isTurnRequestWith('查一下天气'))
      .hold()
      .replyText('今天晴。');
    llm.script('mock-main', [
      draftStep,
      step()
        .inTurn()
        .expect(isTurnRequestWith('算了不用回'))
        .replyToolCall('skip_reply', { reason: '用户明确要求不用回' }),
    ]);

    await sendBatch(core, conv.id, ['查一下天气']);
    await waitFor(() => (llm.requestsFor('mock-main').length >= 1 ? true : null), {
      label: 'draft LLM request',
    });

    await sendBatch(core, conv.id, ['算了不用回']);
    draftStep.release();

    await waitForRun(core, conv.id, 'completed');
    await new Promise((r) => setTimeout(r, 150));

    const botMessages = (await listMessages(core, conv.id)).filter((m) => m.senderType === 'bot');
    expect(botMessages).toHaveLength(0);
    expect((await listRuns(core, conv.id)).filter((r) => r.loopType === 'turn')).toHaveLength(1);
  }, 20_000);

  it('cancels turn send_message when new user message arrived and lets model adapt; does not block task send_message', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '小发');
    const conv = await openDirect(core, bot.id);

    const sendCallHold = step()
      .inTurn()
      .expect(isTurnRequestWith('第一条指令'))
      .hold()
      .replyToolCall('send_message', { text: '过时的一半进度' });
    llm.script('mock-main', [
      sendCallHold,
      step()
        .inTurn()
        .expect((req) => JSON.stringify(req.body.messages).includes('发送已取消'))
        .replyText('收到新增补充，一并处理完成。'),
    ]);

    const [m1] = await sendBatch(core, conv.id, ['第一条指令']);
    await waitFor(() => (llm.requestsFor('mock-main').length >= 1 ? true : null), {
      label: 'turn request before send_message',
    });

    const [m2] = await sendBatch(core, conv.id, ['追加要求：带上汇总']);
    sendCallHold.release();

    const run = await waitForRun(core, conv.id, 'completed');
    await new Promise((r) => setTimeout(r, 150));

    const botTexts = (await listMessages(core, conv.id))
      .filter((m) => m.senderType === 'bot')
      .map((m) => m.content.text);
    expect(botTexts).toEqual(['收到新增补充，一并处理完成。']);
    expect(run.triggerMessageIds).toEqual([m1!.id, m2!.id]);
    expect((await listRuns(core, conv.id)).filter((r) => r.loopType === 'turn')).toHaveLength(1);
    const secondBody = JSON.stringify(llm.requestsFor('mock-main')[1]!.body.messages);
    expect(secondBody).toContain('发送已取消');
    expect(secondBody).toContain('追加要求：带上汇总');
  }, 20_000);

  it('absorbs mid-turn message_edited in turn_end with latest text and avoids a second edit turn', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '小改');
    const conv = await openDirect(core, bot.id);

    const draftHold = step()
      .inTurn()
      .expect(isTurnRequestWith('原定周五出发'))
      .hold()
      .replyText('已记下周五。');
    llm.script('mock-main', [
      draftHold,
      step()
        .inTurn()
        .expect(isTurnRequestWith('改期下周一'))
        .replyText('收到修改，已改为下周一出发。'),
    ]);

    const [orig] = await sendBatch(core, conv.id, ['原定周五出发']);
    await waitFor(() => (llm.requestsFor('mock-main').length >= 1 ? true : null), {
      label: 'turn holding before edit',
    });

    await core.rpc.call('messages.edit', { id: orig!.id, text: '改期下周一出发' });
    draftHold.release();

    await waitForRun(core, conv.id, 'completed');
    await new Promise((r) => setTimeout(r, 150));

    const turns = (await listRuns(core, conv.id)).filter((r) => r.loopType === 'turn');
    expect(turns).toHaveLength(1);
    const botTexts = (await listMessages(core, conv.id))
      .filter((m) => m.senderType === 'bot')
      .map((m) => m.content.text);
    expect(botTexts).toEqual(['收到修改，已改为下周一出发。']);
    expect(llm.requestsFor('mock-main')[1]!.lastUserText()).toContain('event="message_edited"');
  }, 20_000);

  it('does NOT interrupt turn_end for scheduled or non-edit system batches (left for next turn)', async () => {
    const clock = new TestClock();
    const stack = await start({ clock, timers: clock });
    const { core, llm } = stack;
    const bot = await makeBot(core, '小稳');
    const conv = await openDirect(core, bot.id);

    await stack.core.services.schedules!.createOnce({
      botId: bot.id,
      conversationId: conv.id,
      runAt: clock.now() + 30_000,
      note: '定时检查',
    });

    const draftHold = step()
      .inTurn()
      .expect(isTurnRequestWith('手头这个问题'))
      .hold()
      .replyText('手头问题解答。');
    llm.script('mock-main', [
      draftHold,
      step()
        .inTurn()
        .expect((r) => r.lastUserText().includes('<trigger reason="scheduled"'))
        .replyText('定时提醒执行完毕。'),
    ]);

    await sendBatch(core, conv.id, ['手头这个问题']);
    await waitFor(() => (llm.requestsFor('mock-main').length >= 1 ? true : null), {
      label: 'user turn active',
    });

    // Advance timer right before waiting for fire
    clock.advance(30_000);
    // Wait deterministically until the schedule job fires into the mailbox buffer
    await waitFor(
      () => {
        const row = rawMain(stack.core.services)
          .prepare('select last_fired_at from schedules where bot_id = ?')
          .get(bot.id) as { last_fired_at: number | null } | undefined;
        return row?.last_fired_at !== null && row?.last_fired_at !== undefined ? true : null;
      },
      { label: 'scheduled job fired' },
    );
    await Promise.resolve();
    draftHold.release();

    const scheduledTurn = await waitFor(
      async () =>
        (await listRuns(core, conv.id)).find(
          (r) => r.triggerReason === 'scheduled' && r.status === 'completed',
        ) ?? null,
      { label: 'separate scheduled turn', timeoutMs: 15_000 },
    );
    expect(scheduledTurn).toBeDefined();

    const texts = (await listMessages(core, conv.id))
      .filter((m) => m.senderType === 'bot')
      .map((m) => m.content.text);
    expect(texts).toEqual(['手头问题解答。', '定时提醒执行完毕。']);
  }, 20_000);

  it('absorbs a same-episode bot_mention and updates episodeHop', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const lead = await makeBot(core, '阿领');
    const a = await makeBot(core, '阿甲');
    const b = await makeBot(core, '阿乙');
    const project: Conversation = await makeProject(core, '协作组', [lead.id, a.id, b.id], {
      leadBotId: lead.id,
    });

    const aEpisodeHold = step()
      .inTurn()
      .expect(
        (r) => systemText(r).includes('名字：阿甲') && r.lastUserText().includes('@阿甲 看一眼'),
      )
      .hold()
      .replyText('阿甲初版意见');

    llm.script('mock-main', [
      // Lead initiates episode by @ing 阿甲 and 阿乙
      step()
        .inTurn()
        .expect(
          (r) => systemText(r).includes('名字：阿领') && r.lastUserText().includes('讨论一下'),
        )
        .replyText('@阿甲 看一眼；@阿乙 准备补充'),
      aEpisodeHold,
      // Turn 2 after absorbing same-episode @ from 阿乙
      step()
        .inTurn()
        .expect(
          (r) => systemText(r).includes('名字：阿甲') && r.lastUserText().includes('补充一点'),
        )
        .replyText('阿甲综合补充回复'),
      // 阿乙 sends another @阿甲 in the same episode while 阿甲 is held
      step()
        .inTurn()
        .expect(
          (r) => systemText(r).includes('名字：阿乙') && r.lastUserText().includes('准备补充'),
        )
        .replyText('@阿甲 我补充一点细节'),
    ]);

    await sendDrafts(core, project.id, [{ text: '@阿领 讨论一下', mentions: [lead.id] }]);
    await waitFor(() =>
      llm.requestsFor('mock-main').some((r) => systemText(r).includes('名字：阿甲')) ? true : null,
    );
    // Wait until 阿乙's turn has completed so its #episodes.mention definitely landed in 阿甲's mailbox buffer
    await waitFor(
      async () =>
        (await listRuns(core, project.id)).find(
          (r) => r.botId === b.id && r.loopType === 'turn' && r.status === 'completed',
        ) ?? null,
      { label: 'B bot_mention delivered to mailbox' },
    );

    aEpisodeHold.release();
    const finalReply = await waitForMessage(
      core,
      project.id,
      (m) => m.senderBotId === a.id && m.content.text === '阿甲综合补充回复',
    );
    const aRuns = (await listRuns(core, project.id)).filter(
      (r) => r.botId === a.id && r.loopType === 'turn',
    );
    expect(aRuns).toHaveLength(1);
    const aRun: Run = aRuns[0]!;
    expect(aRun.episodeId).toBeTruthy();
    expect(aRun.episodeHop).toBeGreaterThanOrEqual(2);
    expect(finalReply.content.text).toBe('阿甲综合补充回复');
    // Stale draft never sent
    const aTexts = (await listMessages(core, project.id))
      .filter((m) => m.senderBotId === a.id)
      .map((m) => m.content.text);
    expect(aTexts).toEqual(['阿甲综合补充回复']);
  }, 25_000);

  it('drops a recalled buffered message without a spurious LLM continuation', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '小稳二');
    const conv = await openDirect(core, bot.id);

    const draftHold = step()
      .inTurn()
      .expect(isTurnRequestWith('第一问'))
      .hold()
      .replyText('第一答');
    llm.script('mock-main', [draftHold]);

    await sendBatch(core, conv.id, ['第一问']);
    await waitFor(() => (llm.requestsFor('mock-main').length >= 1 ? true : null), {
      label: 'first request',
    });

    // Send a follow-up while holding, then recall it before turn_end fires
    const [m2] = await sendBatch(core, conv.id, ['发错了准备撤回']);
    await core.rpc.call('messages.recall', { id: m2!.id });
    draftHold.release();

    await waitForRun(core, conv.id, 'completed');
    await new Promise((r) => setTimeout(r, 150));

    // Only 1 LLM call (recalled buffered message never triggered continuation), only 1 turn
    expect(llm.requestsFor('mock-main')).toHaveLength(1);
    expect((await listRuns(core, conv.id)).filter((r) => r.loopType === 'turn')).toHaveLength(1);
    const botTexts = (await listMessages(core, conv.id))
      .filter((m) => m.senderType === 'bot')
      .map((m) => m.content.text);
    expect(botTexts).toEqual(['第一答']);
  }, 20_000);

  it('allows task send_message even while a user message sits buffered for the turn mailbox', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '小任');
    const conv = await openDirect(core, bot.id);

    const taskSendHold = step()
      .inTask()
      .expect((r) => r.lastUserText().includes('TASK-SEND'))
      .hold()
      .replyToolCall('send_message', { text: '任务里正常发出的消息' });
    llm.script('mock-main', [
      // Turn 1 starts a task and holds nothing until task starts; hold turn's final reply so turn mailbox stays busy
      step().inTurn().expect(isTurnRequestWith('执行任务并回复')).replyToolCall('start_task', {
        title: '任务发消息',
        instruction: 'TASK-SEND 发送',
        source_message_ids: [],
        writes: false,
      }),
      step()
        .inTurn()
        .expect((r) => JSON.stringify(r.body.messages).includes('task_id'))
        .hold()
        .replyText('正在运行中'),
      taskSendHold,
      step()
        .inTask()
        .expect((r) => JSON.stringify(r.body.messages).includes('已发送'))
        .replyText('任务结束'),
      step()
        .inTurn()
        .expect(isTurnRequestWith('中途用户追加'))
        .replyText('已处理完并发消息和追加问题'),
    ]);

    await sendBatch(core, conv.id, ['执行任务并回复']);
    // Wait until turn post-tool request is held so turn mailbox IS running, and task request is held too
    await waitFor(
      () =>
        llm
          .requestsFor('mock-main')
          .some((r) => JSON.stringify(r.body.messages).includes('task_id')) &&
        llm.requestsFor('mock-main').some((r) => r.lastUserText().includes('TASK-SEND'))
          ? true
          : null,
      { label: 'both turn and task active' },
    );

    // User sends another message -> sits in turn mailbox while turn is running
    await sendBatch(core, conv.id, ['中途用户追加']);
    // Task executes send_message -> MUST NOT be cancelled by turn pre-send check
    taskSendHold.release();

    const taskSent = await waitForMessage(
      core,
      conv.id,
      (m) => m.senderType === 'bot' && m.content.text === '任务里正常发出的消息',
    );
    expect(taskSent.content.text).toBe('任务里正常发出的消息');
    llm.releaseAll();

    await waitForMessage(
      core,
      conv.id,
      (m) => m.senderType === 'bot' && m.content.text === '已处理完并发消息和追加问题',
    );
  }, 20_000);

  it('drops the schedule tag when a scheduled turn steers in a user message', async () => {
    const clock = new TestClock();
    const stack = await start({ clock, timers: clock });
    const { core, llm } = stack;
    const bot = await makeBot(core, '阿时');
    const conv = await openDirect(core, bot.id);

    await stack.core.services.schedules!.createOnce({
      botId: bot.id,
      conversationId: conv.id,
      runAt: clock.now() + 30_000,
      title: '晨间扫描',
      note: 'SCHED-ABSORB',
    });

    const hold = step()
      .inTurn()
      .expect((r) => r.lastUserText().includes('SCHED-ABSORB'))
      .hold()
      .replyText('定时草稿不该发出');
    llm.script('mock-main', [
      hold,
      step()
        .inTurn()
        .expect((r) => r.lastUserText().includes('现在问你'))
        .replyText('这是回答你的'),
    ]);

    clock.advance(30_000);
    await waitFor(() => (llm.requestsFor('mock-main').length >= 1 ? true : null), {
      label: 'scheduled turn started',
    });
    await sendBatch(core, conv.id, ['现在问你']);
    hold.release();

    const reply = await waitForMessage(
      core,
      conv.id,
      (m) => m.senderType === 'bot' && m.content.text === '这是回答你的',
    );
    expect(reply.content).not.toHaveProperty('scheduleId');
    expect(reply.content).not.toMatchObject({ scheduleTitle: '晨间扫描' });
    const turns = (await listRuns(core, conv.id)).filter((run) => run.loopType === 'turn');
    expect(turns).toHaveLength(1);
    // 用户新消息被 steer 进这一轮（引擎收下并继续），不再挂定时来源。
    const steered = (await stack.core.services.domain!.runs.stepsFor(turns[0]!.id)).some(
      (row) => row.type === 'steer',
    );
    expect(steered).toBe(true);
  }, 20_000);

  it('still replies to a user message that arrived before the running turn was cancelled', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '阿撤');
    const conv = await openDirect(core, bot.id);

    const hold = step()
      .inTurn()
      .expect(isTurnRequestWith('第一句'))
      .hold()
      .replyText('这句不该发出');
    llm.script('mock-main', [
      hold,
      step().inTurn().expect(isTurnRequestWith('第二句')).replyText('第二句收到'),
    ]);

    await sendBatch(core, conv.id, ['第一句']);
    await waitFor(() => (llm.requestsFor('mock-main').length >= 1 ? true : null), {
      label: 'first turn held',
    });
    await sendBatch(core, conv.id, ['第二句']);
    const running = (await listRuns(core, conv.id)).find(
      (run) => run.loopType === 'turn' && run.status === 'running',
    );
    expect(running).toBeDefined();
    await core.rpc.call('runs.cancel', { runId: running!.id });
    hold.release();

    await waitForMessage(
      core,
      conv.id,
      (m) => m.senderType === 'bot' && m.content.text === '第二句收到',
    );
    const texts = (await listMessages(core, conv.id))
      .filter((m) => m.senderType === 'bot')
      .map((m) => m.content.text);
    expect(texts).not.toContain('这句不该发出');
  }, 20_000);
});
