import { afterEach, describe, expect, it } from 'vitest';
import type { Conversation, Message, Run } from '@kepcup/shared';
import {
  TestClock,
  createTestStack,
  isTaskRequest,
  listAllMessages,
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
  type MockChatRequest,
  type TestStack,
} from '@kepcup/testkit';

/**
 * D148 发言特征化：带工具调用的文字是状态（run.progress.narration），不进消息。
 * 钉住 9 类场景的可见消息序列，并核对 run_steps 里的 `speech` 事件：
 * 1. 直接回答
 * 2. 派任务：状态不落气泡，任务卡 + 终态转述仍在
 * 3. send_message（持久消息 + 最终回复）
 * 4. skip_reply
 * 5. mustReply 项目组回合
 * 6. 委派回合
 * 7. 工作台派发回合
 * 8. 语音对话回合（最终回复 origin=voice；状态不落库）
 * 9. 定时触发回合
 * 10. narration_coverage 与 duplicate_reply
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

function toolDesc(request: MockChatRequest, name: string): string | undefined {
  const tools = (request.body.tools ?? []) as Array<{
    function?: { name?: string; description?: string };
  }>;
  return tools.find((t) => t.function?.name === name)?.function?.description;
}

function toolNames(request: MockChatRequest): string[] {
  return ((request.body.tools ?? []) as Array<{ function?: { name?: string } }>)
    .map((t) => t.function?.name ?? '')
    .filter((name) => name.length > 0);
}

function systemText(request: MockChatRequest): string {
  const first = request.body.messages?.[0];
  return typeof first?.content === 'string' ? first.content : '';
}

function visibleSummary(messages: Message[]) {
  return messages.map((m) => ({
    senderType: m.senderType,
    kind: m.kind,
    text: m.kind === 'text' ? m.content.text : undefined,
    cardType: m.kind === 'card' ? m.content.cardType : undefined,
  }));
}

async function speechMetricOf(stack: TestStack, runId: string) {
  const found = (await stack.core.services.domain!.runs.stepsFor(runId)).find(
    (s) =>
      s.type === 'system' &&
      typeof s.payload === 'object' &&
      s.payload !== null &&
      (s.payload as { event?: unknown }).event === 'speech',
  );
  expect(found).toBeDefined();
  return found!.payload as {
    event: 'speech';
    visible_messages_per_run: number;
    duplicate_reply: boolean;
    started_async_work: boolean;
    status_only: boolean;
    narration_coverage: number | null;
    first_status_ms: number | null;
    pre_send_continuations: number;
  };
}

function waitForTurnStatus(
  core: TestStack['core'],
  conversationId: string,
  predicate: (r: Run) => boolean,
  label: string,
): Promise<Run> {
  return waitFor(
    async () =>
      (await listRuns(core, conversationId)).find((r) => r.loopType === 'turn' && predicate(r)) ??
      null,
    { label, timeoutMs: 15_000 },
  );
}

describe('P0 bot speech model characterization & telemetry', () => {
  it('① direct reply: 1 visible message, updated send_message/skip_reply descriptions, speech step recorded', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '阿答');
    const conv = await openDirect(core, bot.id);

    llm.script('mock-main', [
      step()
        .expect((r) => r.lastUserText().includes('你好'))
        .replyText('你好，我在。'),
    ]);

    await sendBatch(core, conv.id, ['你好']);
    const reply = await waitForMessage(core, conv.id, (m) => m.senderType === 'bot');
    const run = await waitForTurnStatus(
      core,
      conv.id,
      (r) => r.id === reply.runId && r.status === 'completed',
      'direct turn',
    );

    const messages = await listMessages(core, conv.id);
    expect(visibleSummary(messages)).toEqual([
      { senderType: 'user', kind: 'text', text: '你好', cardType: undefined },
      { senderType: 'bot', kind: 'text', text: '你好，我在。', cardType: undefined },
    ]);

    const req = llm.requestsFor('mock-main')[0]!;
    expect(toolDesc(req, 'send_message')).toContain('在回合中途再对用户说一句话');
    expect(toolDesc(req, 'send_message')).toContain('不要用它汇报进度');
    expect(toolDesc(req, 'skip_reply')).toContain('已经回应过且没有新情况');

    const metric = await speechMetricOf(stack, run.id);
    expect(metric.event).toBe('speech');
    expect(metric.visible_messages_per_run).toBe(1);
    expect(metric.narration_coverage).toBeNull();
    expect(metric.first_status_ms).toBeNull();
    expect(metric.duplicate_reply).toBe(false);
    expect(metric.pre_send_continuations).toBe(0);
  }, 20_000);

  it('② start_task narration is a status event, not a bubble; a silent tool call keeps coverage at 0', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '阿任');
    const conv = await openDirect(core, bot.id);
    const narrations: string[] = [];
    core.onEvent('run.progress', (payload) => {
      const narration = (payload as { narration?: string }).narration;
      if (narration !== undefined) narrations.push(narration);
    });

    llm.script('mock-main', [
      // Turn 1: the status sentence accompanies start_task. The dispatch ends the turn
      // (D148): no second request, so no trailing "我已经拉起了任务……" reply either.
      step()
        .expect((r) => r.lastUserText().includes('查一下日志'))
        .replyTextAndToolCall('我拉个任务去查，请稍等。', 'start_task', {
          title: '查日志',
          instruction: '检查系统日志',
          source_message_ids: [],
          writes: false,
          continue_turn: false,
        }),
      // Task run
      step()
        .expect((r) => r.lastUserText().includes('检查系统日志'))
        .replyText('日志一切正常'),
      // Turn 2: task settlement wake
      step()
        .expect((r) => r.lastUserText().includes('<trigger reason="task"'))
        .replyText('查完了，日志一切正常。'),
    ]);

    await sendBatch(core, conv.id, ['查一下日志']);
    await waitForMessage(
      core,
      conv.id,
      (m) => m.kind === 'text' && m.content.text === '查完了，日志一切正常。',
    );

    const messages = await listMessages(core, conv.id);
    expect(visibleSummary(messages)).toEqual([
      { senderType: 'user', kind: 'text', text: '查一下日志', cardType: undefined },
      { senderType: 'system', kind: 'card', text: undefined, cardType: 'task' },
      { senderType: 'bot', kind: 'text', text: '查完了，日志一切正常。', cardType: undefined },
    ]);
    expect(messages.some((m) => m.kind === 'text' && m.content.text.includes('我拉个任务'))).toBe(
      false,
    );
    expect(narrations).toEqual(['我拉个任务去查，请稍等。']);
    // 派出即结束本轮：这条用户消息只触发了一次模型请求（没有「派出后再收尾」的第二次）。
    expect(
      llm
        .requestsFor('mock-main')
        .filter(
          (r) =>
            !isTaskRequest(r) &&
            r.lastUserText().includes('<trigger reason="direct"') &&
            r.lastUserText().includes('查一下日志'),
        ),
    ).toHaveLength(1);

    const firstTurn = await waitForTurnStatus(
      core,
      conv.id,
      (r) => r.triggerReason === 'direct' && r.status === 'completed',
      'first turn',
    );
    const m1 = await speechMetricOf(stack, firstTurn.id);
    expect(m1.visible_messages_per_run).toBe(0);
    expect(m1.narration_coverage).toBe(1);
    expect(m1.first_status_ms).toBeGreaterThanOrEqual(0);
    // 没有气泡，但派了任务：任务卡是可见产出，不是「答案被写在工具旁而丢了」。
    expect(m1.started_async_work).toBe(true);
    expect(m1.status_only).toBe(false);
    expect(firstTurn.lastProgress ?? null).toBeNull();

    // A later tool call with no prose does not publish another narration.
    llm.script('mock-main', [
      step()
        .expect((r) => r.lastUserText().includes('再查一次'))
        .replyToolCall('start_task', {
          title: '再查一次',
          instruction: '再查一遍',
          source_message_ids: [],
          writes: false,
          continue_turn: false,
        }),
      step()
        .expect((r) => r.lastUserText().includes('再查一遍'))
        .replyText('第二次也正常'),
      step()
        .expect((r) => r.lastUserText().includes('<trigger reason="task"'))
        .replyText('第二次也正常。'),
    ]);

    await sendBatch(core, conv.id, ['再查一次']);
    await waitForMessage(
      core,
      conv.id,
      (m) => m.kind === 'text' && m.content.text === '第二次也正常。',
    );

    const silentTurn = await waitForTurnStatus(
      core,
      conv.id,
      (r) => r.id !== firstTurn.id && r.triggerReason === 'direct' && r.status === 'completed',
      'silent turn',
    );
    const mSilent = await speechMetricOf(stack, silentTurn.id);
    expect(mSilent.visible_messages_per_run).toBe(0);
    expect(mSilent.narration_coverage).toBe(0);
    expect(mSilent.first_status_ms).toBeNull();
    expect(narrations).toEqual(['我拉个任务去查，请稍等。']);
  }, 25_000);

  it('③ send_message: mid-turn message + final reply in sequence', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '阿发');
    const conv = await openDirect(core, bot.id);

    llm.script('mock-main', [
      step()
        .expect((r) => r.lastUserText().includes('分两条发'))
        .replyToolCall('send_message', { text: '第一句中间消息' }),
      step().replyText('第二句最终回复'),
    ]);

    await sendBatch(core, conv.id, ['分两条发']);
    await waitForMessage(core, conv.id, (m) => m.content.text === '第二句最终回复');

    const messages = await listMessages(core, conv.id);
    expect(visibleSummary(messages)).toEqual([
      { senderType: 'user', kind: 'text', text: '分两条发', cardType: undefined },
      { senderType: 'bot', kind: 'text', text: '第一句中间消息', cardType: undefined },
      { senderType: 'bot', kind: 'text', text: '第二句最终回复', cardType: undefined },
    ]);

    const turn = await waitForTurnStatus(
      core,
      conv.id,
      (r) => r.status === 'completed',
      'send_message turn',
    );
    expect(await speechMetricOf(stack, turn.id)).toMatchObject({
      visible_messages_per_run: 2,
      narration_coverage: 0,
      first_status_ms: null,
      duplicate_reply: false,
    });
  }, 20_000);

  it('④ skip_reply & ⑤ mustReply project turns: continuation can skip_reply cleanly; routed omits skip_reply', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const lead = await makeBot(core, '阿领');
    const m = await makeBot(core, '阿甲');
    const conv: Conversation = await makeProject(core, '研发组', [lead.id, m.id], {
      leadBotId: lead.id,
    });

    // ⑤ mustReply routed turn
    llm.script('mock-light', [
      step()
        .expect((r) => r.lastUserText().includes('成员名册：'))
        .replyJson({ decision: 'route', targets: [m.id], reason: '阿甲处理' }),
    ]);
    llm.script('mock-main', [
      step()
        .expect((r) => systemText(r).includes('名字：阿甲'))
        .replyText('阿甲收到处理中'),
    ]);

    await sendDrafts(core, conv.id, [{ text: '谁看一下这个问题' }]);
    const routedRun = await waitForTurnStatus(
      core,
      conv.id,
      (r) => r.botId === m.id && r.triggerReason === 'routed' && r.status === 'completed',
      'routed mustReply turn',
    );
    const routedReq = llm
      .requestsFor('mock-main')
      .find((r) => systemText(r).includes('名字：阿甲'))!;
    expect(toolNames(routedReq)).not.toContain('skip_reply');
    expect((await speechMetricOf(stack, routedRun.id)).visible_messages_per_run).toBe(1);

    // ④ continuation turn where 阿甲 skips reply
    llm.script('mock-light', [
      step()
        .expect((r) => r.lastUserText().includes('你的名片：阿甲'))
        .replyJson({ decision: 'respond', confidence: 0.9, reason: '延续阿甲回合' }),
    ]);
    llm.script('mock-main', [
      step()
        .expect((r) => r.lastUserText().includes('好的不用回'))
        .replyToolCall('skip_reply', { reason: '用户客套无需回复' }),
    ]);

    await sendDrafts(core, conv.id, [{ text: '好的不用回' }]);
    const skipRun = await waitForTurnStatus(
      core,
      conv.id,
      (r) => r.botId === m.id && r.id !== routedRun.id && r.status === 'completed',
      'skip_reply turn',
    );

    const messages = await listMessages(core, conv.id);
    expect(visibleSummary(messages)).toEqual([
      { senderType: 'user', kind: 'text', text: '谁看一下这个问题', cardType: undefined },
      { senderType: 'bot', kind: 'text', text: '阿甲收到处理中', cardType: undefined },
      { senderType: 'user', kind: 'text', text: '好的不用回', cardType: undefined },
    ]);
    expect(await speechMetricOf(stack, skipRun.id)).toEqual({
      event: 'speech',
      visible_messages_per_run: 0,
      duplicate_reply: false,
      started_async_work: false,
      status_only: false,
      narration_coverage: 0,
      first_status_ms: null,
      pre_send_continuations: 0,
    });
  }, 25_000);

  it('⑥ delegation turn: status is not a bubble; card then relay stay', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const a = await makeBot(core, '小甲');
    const b = await makeBot(core, '小乙');
    const aConv = await openDirect(core, a.id);

    llm.script('mock-main', [
      step()
        .expect(
          (r) => systemText(r).includes('名字：小甲') && r.lastUserText().includes('找小乙问一下'),
        )
        .replyTextAndToolCall('我转给小乙确认一下。', 'delegate_to_bot', {
          bot_id: b.id,
          task: '请小乙给出结论',
          continue_turn: false,
        }),
      step()
        .expect((r) => r.lastUserText().includes('<trigger reason="delegation"'))
        .replyText('结论是方案可行'),
      step()
        .expect((r) => r.lastUserText().includes('委派结果通知'))
        .replyText('小乙反馈方案可行。'),
    ]);

    await sendBatch(core, aConv.id, ['找小乙问一下方案是否可行']);
    await waitForMessage(
      core,
      aConv.id,
      (m) => m.kind === 'text' && m.content.text === '小乙反馈方案可行。',
    );

    const messages = await listMessages(core, aConv.id);
    expect(visibleSummary(messages)).toEqual([
      { senderType: 'user', kind: 'text', text: '找小乙问一下方案是否可行', cardType: undefined },
      { senderType: 'system', kind: 'card', text: undefined, cardType: 'delegation_sent' },
      { senderType: 'bot', kind: 'text', text: '小乙反馈方案可行。', cardType: undefined },
    ]);
    expect(messages.some((m) => m.kind === 'text' && m.content.text.includes('我转给小乙'))).toBe(
      false,
    );
    // 转交即结束本轮：小甲这轮只发生了一次模型请求（D148）。
    expect(
      llm
        .requestsFor('mock-main')
        .filter(
          (r) =>
            !isTaskRequest(r) &&
            r.lastUserText().includes('<trigger reason="direct"') &&
            systemText(r).includes('名字：小甲') &&
            r.lastUserText().includes('找小乙问一下'),
        ),
    ).toHaveLength(1);

    const firstTurn = await waitForTurnStatus(
      core,
      aConv.id,
      (r) => r.triggerReason === 'direct' && r.status === 'completed',
      'delegation initiator turn',
    );
    expect(await speechMetricOf(stack, firstTurn.id)).toMatchObject({
      visible_messages_per_run: 0,
      narration_coverage: 1,
      // 委派的委托药丸是可见产出。
      started_async_work: true,
      status_only: false,
    });
    expect((await speechMetricOf(stack, firstTurn.id)).first_status_ms).toBeGreaterThanOrEqual(0);
  }, 25_000);

  it('⑦ workbench turn: dispatches workbench message and bot reply with todo metadata + speech step', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '阿工');
    const conv = await openDirect(core, bot.id);

    llm.script('mock-main', [
      step()
        .expect((r) => r.lastUserText().includes('【工作台】整理周报'))
        .replyText('周报已经整理完毕。'),
    ]);

    const created = (await core.rpc.call('todos.create', {
      title: '整理周报',
      notes: '汇总进展',
      assignee: { kind: 'bot', botId: bot.id },
      when: 'now',
    })) as { todo: { id: string } };

    const reply = await waitForMessage(
      core,
      conv.id,
      (m) => m.senderType === 'bot' && m.content.text === '周报已经整理完毕。',
    );
    expect(reply.content).toMatchObject({
      text: '周报已经整理完毕。',
      todoId: created.todo.id,
      todoTitle: '整理周报',
    });

    const messages = await listMessages(core, conv.id);
    expect(messages[0]).toMatchObject({
      senderType: 'user',
      content: { origin: 'workbench', todoId: created.todo.id },
    });

    const turn = await waitForTurnStatus(
      core,
      conv.id,
      (r) => r.status === 'completed',
      'workbench turn',
    );
    expect((await speechMetricOf(stack, turn.id)).visible_messages_per_run).toBe(1);
  }, 20_000);

  it('⑧ voice turn: final reply is origin=voice; the status line is not stored', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '阿声');
    const conv = await openDirect(core, bot.id);

    await core.rpc.call('conversations.setVoiceMode', {
      conversationId: conv.id,
      active: true,
    });

    llm.script('mock-main', [
      step()
        .expect((r) => r.lastUserText().includes('语音测试'))
        .replyTextAndToolCall('我先看一下列表', 'list_bots', {}),
      step().replyText('已经查好给你看'),
    ]);

    // 语音对话模式的真实发送路径带 voiceMode:true（普通文字消息是文字轮，不带）：
    // 单凭会话级语音模式标记已不足以把普通文字消息判成语音轮。
    await core.rpc.call('messages.send', {
      conversationId: conv.id,
      text: '语音测试',
      voiceMode: true,
    });
    const last = await waitForMessage(
      core,
      conv.id,
      (m) => m.kind === 'text' && m.content.text === '已经查好给你看',
    );

    const messages = await listMessages(core, conv.id);
    expect(visibleSummary(messages)).toEqual([
      { senderType: 'user', kind: 'text', text: '语音测试', cardType: undefined },
      { senderType: 'bot', kind: 'text', text: '已经查好给你看', cardType: undefined },
    ]);
    expect(messages.some((m) => m.kind === 'text' && m.content.text === '我先看一下列表')).toBe(
      false,
    );
    expect(messages[1]!.content).toMatchObject({ origin: 'voice' });
    expect((await speechMetricOf(stack, last.runId!)).visible_messages_per_run).toBe(1);
  }, 20_000);

  it('⑨ scheduled turn: carries scheduleSource; no narration when there is no tool call', async () => {
    const clock = new TestClock();
    const stack = await start({ clock, timers: clock });
    const { core, llm } = stack;
    const bot = await makeBot(core, '阿时');
    const conv = await openDirect(core, bot.id);

    const schedule = await stack.core.services.schedules!.createOnce({
      botId: bot.id,
      conversationId: conv.id,
      runAt: clock.now() + 60_000,
      note: '提醒喝水',
    });

    llm.script('mock-main', [
      step()
        .expect((r) => r.lastUserText().includes('<trigger reason="scheduled"'))
        .replyText('时间到，记得喝水。'),
    ]);

    clock.advance(60_000);
    const run = await waitForTurnStatus(
      core,
      conv.id,
      (r) => r.triggerReason === 'scheduled' && r.status === 'completed',
      'scheduled turn',
    );

    const messages = await listAllMessages(core, conv.id);
    const reply = messages.find((m) => m.senderType === 'bot' && m.kind === 'text');
    expect(reply?.content).toMatchObject({
      text: '时间到，记得喝水。',
      scheduleId: schedule.id,
      scheduleTitle: '提醒喝水',
    });

    expect(await speechMetricOf(stack, run.id)).toMatchObject({
      visible_messages_per_run: 1,
      narration_coverage: null,
      first_status_ms: null,
      duplicate_reply: false,
    });
  }, 20_000);

  it('⑩ telemetry: tool prose is narration not messages; an edit is not duplicate_reply', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const lead = await makeBot(core, '阿大');
    const m = await makeBot(core, '阿二');
    const project = await makeProject(core, '讨论组', [lead.id, m.id], { leadBotId: lead.id });

    // Five tool-side lines are one status overlay each, not five bubbles.
    llm.script('mock-main', [
      step()
        .expect((r) => systemText(r).includes('名字：阿大'))
        .replyTextAndToolCall('第一步', 'list_bots', {}),
      step().replyTextAndToolCall('第二步', 'list_bots', {}),
      step().replyTextAndToolCall('第三步', 'list_bots', {}),
      step().replyTextAndToolCall('第四步', 'list_bots', {}),
      step().replyTextAndToolCall('第五步', 'list_bots', {}),
      step().replyText('全部完成'),
    ]);

    await sendDrafts(core, project.id, [{ text: '@阿大 连续查五次', mentions: [lead.id] }]);
    const groupTurn = await waitForTurnStatus(
      core,
      project.id,
      (r) => r.botId === lead.id && r.status === 'completed',
      'group turn with interim cap',
    );
    const groupMetric = await speechMetricOf(stack, groupTurn.id);
    expect(groupMetric.visible_messages_per_run).toBe(1);
    expect(groupMetric.narration_coverage).toBe(1);
    expect(groupMetric.first_status_ms).toBeGreaterThanOrEqual(0);
    const groupTexts = (await listMessages(core, project.id))
      .filter((m) => m.senderBotId === lead.id && m.kind === 'text')
      .map((m) => m.content.text);
    expect(groupTexts).toEqual(['全部完成']);

    // An edit wakes a new turn on the same message. That is a fresh reply, not duplicate_reply.
    const directBot = await makeBot(core, '阿重');
    const directConv = await openDirect(core, directBot.id);

    llm.script('mock-main', [
      step()
        .expect((r) => r.lastUserText().includes('第一版问题'))
        .replyText('首轮答复'),
      step()
        .expect((r) => r.lastUserText().includes('第二版补充'))
        .replyText('二轮重复答复'),
    ]);

    const [userMsg] = await sendBatch(core, directConv.id, ['第一版问题']);
    const firstDirectRun = await waitForTurnStatus(
      core,
      directConv.id,
      (r) => r.status === 'completed',
      'first direct turn',
    );
    expect((await speechMetricOf(stack, firstDirectRun.id)).duplicate_reply).toBe(false);

    await core.rpc.call('messages.edit', { id: userMsg!.id, text: '第二版补充' });
    const secondDirectRun = await waitForTurnStatus(
      core,
      directConv.id,
      (r) => r.id !== firstDirectRun.id && r.status === 'completed',
      'second turn on edited user msg',
    );
    expect((await speechMetricOf(stack, secondDirectRun.id)).duplicate_reply).toBe(false);
  }, 25_000);
});
