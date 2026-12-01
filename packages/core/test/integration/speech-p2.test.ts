import { afterEach, describe, expect, it } from 'vitest';
import {
  ACK_MAX_CHARS,
  SEND_MESSAGE_MAX_PER_RUN,
  SEND_MESSAGE_MAX_PER_RUN_GROUP,
} from '@kepcup/shared';
import {
  TestClock,
  createTestStack,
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
 * D147 P2 集成测试（todo/bot-speech-model.md §3.1 / §3.3 / §3.5 / §5 P2）：
 * 1. start_task / delegate_to_bot 首参 `ack` 声明与说明
 * 2. userWaiting && 无可见输出时缺 `ack` / 超长 `ack` → INVALID_INPUT 且不建行不发消息
 * 3. 非 userWaiting（scheduled / task wake / delegation）或已有可见输出 → 可选 `ack`
 * 4. 校验失败（TASK_LIMIT_REACHED / 重复委派）绝不发出 `ack`
 * 5. ACK_MAX_PER_RUN=2 护栏（超出后任务正常派，不发多余 ack 且结果提示模型）
 * 6. ack.seq < card.seq；带 todoSource / scheduleSource / voiceMode 标签
 * 7. 对话轮工具旁文字不外发，任务状态行（run.progress / last_progress）不受影响
 * 8. send_message 单轮次数上限（私聊 8 / 群聊 4），超限明确报错不静默丢弃
 * 9. 环境变量 KEPCUP_SPEECH_MODEL=1 与下游衔接（项目组 routed / workbench）
 */

const stacks: TestStack[] = [];

afterEach(async () => {
  for (const stack of stacks.splice(0)) await stack.cleanup();
});

async function start(options: Parameters<typeof createTestStack>[0] = {}): Promise<TestStack> {
  const stack = await createTestStack({ speechModelV2: true, ...options });
  stacks.push(stack);
  return stack;
}

function systemText(request: MockChatRequest): string {
  const first = request.body.messages?.[0];
  return typeof first?.content === 'string' ? first.content : '';
}

function toolDef(request: MockChatRequest, name: string) {
  const tools = (request.body.tools ?? []) as Array<{
    function?: {
      name?: string;
      description?: string;
      parameters?: { properties?: Record<string, unknown> };
    };
  }>;
  return tools.find((t) => t.function?.name === name)?.function;
}

describe('P2 promise ack & tool-prose suppression', () => {
  it('declares ack as first parameter of start_task/delegate_to_bot and activates via KEPCUP_SPEECH_MODEL=1', async () => {
    const stack = await createTestStack({ env: { KEPCUP_SPEECH_MODEL: '1' } });
    stacks.push(stack);
    const { core, llm } = stack;
    const bot = await makeBot(core, '阿参');
    const conv = await openDirect(core, bot.id);

    llm.script('mock-main', [step().inTurn().replyText('好')]);
    await sendBatch(core, conv.id, ['测试工具schema']);
    await waitForMessage(core, conv.id, (m) => m.senderType === 'bot');

    const req = llm.requestsFor('mock-main')[0]!;
    const st = toolDef(req, 'start_task')!;
    const dt = toolDef(req, 'delegate_to_bot')!;
    expect(Object.keys(st.parameters?.properties ?? {})[0]).toBe('ack');
    expect(st.description).toContain('第一个参数 ack');
    expect(Object.keys(dt.parameters?.properties ?? {})[0]).toBe('ack');
    expect(dt.description).toContain('第一个参数 ack');
    for (const name of ['inject_task', 'cancel_task', 'update_delegation']) {
      const description = toolDef(req, name)?.description ?? '';
      expect(description).not.toContain('同一条回复');
      expect(description).toContain('最终回复');
    }
  }, 20_000);

  it('rejects missing or oversized ack on user-waiting turn without creating task or message, then accepts retry with ack', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '阿校');
    const conv = await openDirect(core, bot.id);

    llm.script('mock-main', [
      // Missing ack -> rejected before creating task/card/message
      step()
        .inTurn()
        .expect((r) => r.lastUserText().includes('跑个脚本'))
        .replyToolCall('start_task', {
          title: '坏调用',
          instruction: 'NO-ACK',
          source_message_ids: [],
          writes: false,
        }),
      // Oversized ack -> rejected too
      step()
        .inTurn()
        .expect((r) => JSON.stringify(r.body.messages).includes('请在 ack 里先对他说一句'))
        .replyToolCall('start_task', {
          ack: '字'.repeat(ACK_MAX_CHARS + 1),
          title: '超长确认',
          instruction: 'LONG-ACK',
          source_message_ids: [],
          writes: false,
        }),
      // Valid ack -> creates task + emits ack before task card
      step()
        .inTurn()
        .expect((r) => JSON.stringify(r.body.messages).includes('ack 确认过长'))
        .replyToolCall('start_task', {
          ack: '好，我拉个任务去跑脚本，等会告诉你结果。',
          title: '真任务',
          instruction: 'RUN-OK-TASK',
          source_message_ids: [],
          writes: false,
        }),
      step().inTurn().replyText(''),
      step()
        .inTask()
        .expect((r) => r.lastUserText().includes('RUN-OK-TASK'))
        .replyText('脚本跑完了'),
      step()
        .inTurn()
        .expect((r) => r.lastUserText().includes('<trigger reason="task"'))
        .replyText('脚本跑完，没有报错。'),
    ]);

    await sendBatch(core, conv.id, ['帮我跑个脚本']);
    await waitForMessage(
      core,
      conv.id,
      (m) => m.senderType === 'bot' && m.content.text === '脚本跑完，没有报错。',
    );

    const tasks = (await listRuns(core, conv.id)).filter((r) => r.loopType === 'task');
    expect(tasks).toHaveLength(1);
    expect(tasks[0]!.taskTitle).toBe('真任务');

    const msgs = await listMessages(core, conv.id);
    const ack = msgs.find((m) => m.content.text === '好，我拉个任务去跑脚本，等会告诉你结果。');
    const card = msgs.find((m) => m.kind === 'card' && m.content.cardType === 'task');
    expect(ack).toBeDefined();
    expect(card).toBeDefined();
    expect(ack!.seq).toBeLessThan(card!.seq);
    // Ensure failed attempts emitted nothing
    expect(msgs.filter((m) => m.senderType === 'bot')).toHaveLength(2);
  }, 25_000);

  it('enforces ACK_MAX_PER_RUN, allows omitting ack after prior visible output, and emits no ack when validation fails', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '阿限');
    const conv = await openDirect(core, bot.id);

    llm.script('mock-main', [
      // Task 1: ack #1
      step()
        .inTurn()
        .expect((r) => r.lastUserText().includes('连开四个任务'))
        .replyToolCall('start_task', {
          ack: '确认1',
          title: '任务一',
          instruction: 'T1',
          source_message_ids: [],
          writes: false,
        }),
      // Task 2: omit ack (has visible output) -> allowed!
      step()
        .inTurn()
        .replyToolCall('start_task', {
          title: '任务二',
          instruction: 'T2',
          source_message_ids: [],
          writes: false,
        }),
      // Task 3: ack #2 -> emits
      step()
        .inTurn()
        .replyToolCall('start_task', {
          ack: '确认2',
          title: '任务三',
          instruction: 'T3',
          source_message_ids: [],
          writes: false,
        }),
      // Task 4: ack #3 -> exceeds ACK_MAX_PER_RUN (2): starts task WITHOUT emitting ack #3, warns model
      step()
        .inTurn()
        .replyToolCall('start_task', {
          ack: '确认3（应被抑制）',
          title: '任务四',
          instruction: 'T4',
          source_message_ids: [],
          writes: false,
        }),
      // Task 5 exceeds TASK_START_MAX_PER_TURN (4) before capability checks.
      // The limit error must be returned and this ack must not be sent.
      step()
        .inTurn()
        .expect((r) => JSON.stringify(r.body.messages).includes('达上限'))
        .replyToolCall('start_task', {
          ack: '失败调用的ack',
          title: '第五个任务',
          instruction: 'T5',
          source_message_ids: [],
          writes: false,
        }),
      step()
        .inTurn()
        .expect((r) => JSON.stringify(r.body.messages).includes('本轮最多派出'))
        .replyText('四个任务都已排队启动。'),
      step().inTask().replyText('T完成'),
      step().inTask().replyText('T完成'),
      step().inTask().replyText('T完成'),
      step().inTask().replyText('T完成'),
      step()
        .inTurn()
        .expect((r) => r.lastUserText().includes('<trigger reason="task"'))
        .replyText('四个任务全部完成。'),
    ]);

    await sendBatch(core, conv.id, ['连开四个任务']);
    await waitForMessage(
      core,
      conv.id,
      (m) => m.senderType === 'bot' && m.content.text === '四个任务全部完成。',
    );

    const msgs = await listMessages(core, conv.id);
    const botTexts = msgs.filter((m) => m.senderType === 'bot').map((m) => m.content.text);
    expect(botTexts).toContain('确认1');
    expect(botTexts).toContain('确认2');
    expect(botTexts).not.toContain('确认3（应被抑制）');
    expect(botTexts).not.toContain('失败调用的ack');
    const opener = (await listRuns(core, conv.id)).find(
      (run) => run.loopType === 'turn' && run.triggerReason === 'direct',
    );
    expect(opener?.status).toBe('completed');
  }, 25_000);

  it('allows omitting ack on non-user-waiting scheduled turns, while emitting optional ack with scheduleSource tag', async () => {
    const clock = new TestClock();
    const stack = await start({ clock, timers: clock });
    const { core, llm } = stack;
    const bot = await makeBot(core, '阿定');
    const conv = await openDirect(core, bot.id);

    const sched1 = stack.core.services.schedules!.createOnce({
      botId: bot.id,
      conversationId: conv.id,
      runAt: clock.now() + 60_000,
      title: '定时拉任务',
      note: 'SCHED-ONE',
    });
    const sched2 = stack.core.services.schedules!.createOnce({
      botId: bot.id,
      conversationId: conv.id,
      runAt: clock.now() + 120_000,
      title: '定时扫描',
      note: 'SCHED-TWO',
    });

    llm.script('mock-main', [
      // Scheduled turn 1 starts a task WITHOUT ack -> allowed
      step()
        .inTurn()
        .expect((r) => r.lastUserText().includes('SCHED-ONE'))
        .replyToolCall('start_task', {
          title: '定时巡检',
          instruction: 'SCHED-TASK-1',
          source_message_ids: [],
          writes: false,
        }),
      step().inTurn().replyText(''),
      step()
        .inTask()
        .expect((r) => r.lastUserText().includes('SCHED-TASK-1'))
        .replyText('巡检正常'),
      step()
        .inTurn()
        .expect((r) => r.lastUserText().includes('<trigger reason="task"'))
        .replyText('定时巡检结束：一切正常。'),
      // Scheduled turn 2 starts a task WITH optional ack -> ack carries scheduleSource tag
      step()
        .inTurn()
        .expect((r) => r.lastUserText().includes('SCHED-TWO'))
        .replyToolCall('start_task', {
          ack: '开始执行定时扫描，稍后给你结果。',
          title: '定时扫描任务',
          instruction: 'SCHED-TASK-2',
          source_message_ids: [],
          writes: false,
        }),
      step().inTurn().replyText(''),
      step()
        .inTask()
        .expect((r) => r.lastUserText().includes('SCHED-TASK-2'))
        .replyText('扫描正常'),
      step()
        .inTurn()
        .expect((r) => r.lastUserText().includes('<trigger reason="task"'))
        .replyText('定时扫描结束。'),
    ]);

    clock.advance(60_000);
    await waitForMessage(
      core,
      conv.id,
      (m) => m.senderType === 'bot' && m.content.text === '定时巡检结束：一切正常。',
    );
    const schedTurn = (await listRuns(core, conv.id)).find(
      (r) => r.loopType === 'turn' && r.triggerReason === 'scheduled',
    )!;
    expect(schedTurn.outputMessageIds).toEqual([]);
    const steps1 = stack.core.services.domain!.runs.stepsFor(schedTurn.id);
    const speech1 = steps1.find(
      (s) => s.type === 'system' && (s.payload as { event?: string }).event === 'speech',
    );
    expect((speech1?.payload as { silent_wait?: boolean } | undefined)?.silent_wait).toBe(false);

    clock.advance(60_000);
    await waitForMessage(
      core,
      conv.id,
      (m) => m.senderType === 'bot' && m.content.text === '定时扫描结束。',
    );

    const all = await listAllMessages(core, conv.id);
    const optAck = all.find((m) => m.content.text === '开始执行定时扫描，稍后给你结果。');
    expect(optAck?.content).toMatchObject({ scheduleId: sched2.id, scheduleTitle: '定时扫描' });
    expect(sched1.id).toBeTruthy();
  }, 20_000);

  it('rejects missing ack on delegate_to_bot when user waiting and emits no ack when validation fails', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const a = await makeBot(core, '甲委');
    const b = await makeBot(core, '乙接');
    const conv = await openDirect(core, a.id);

    llm.script('mock-main', [
      // Missing ack -> fails cleanly
      step()
        .inTurn()
        .expect((r) => systemText(r).includes('名字：甲委') && r.lastUserText().includes('找乙接处理'))
        .replyToolCall('delegate_to_bot', { bot_id: b.id, task: '查情况' }),
      // Validation fail (delegate to nonexistent bot even with ack) -> no ack sent!
      step()
        .inTurn()
        .expect((r) => JSON.stringify(r.body.messages).includes('请在 ack 里先对他说一句'))
        .replyToolCall('delegate_to_bot', {
          ack: '不存在的bot不应发出此ack',
          bot_id: 'bot_nonexistent',
          task: '查情况',
        }),
      // Valid delegation with ack -> ack BEFORE delegation_sent card
      step()
        .inTurn()
        .expect((r) => JSON.stringify(r.body.messages).includes('不存在或已删除'))
        .replyToolCall('delegate_to_bot', {
          ack: '好的，我转交给乙接看一下。',
          bot_id: b.id,
          task: '帮看情况',
        }),
      step().inTurn().replyText(''),
      step()
        .inTurn()
        .expect((r) => r.lastUserText().includes('<trigger reason="delegation"'))
        .replyText('看过了没问题'),
      step()
        .inTurn()
        .expect((r) => r.lastUserText().includes('委派结果通知'))
        .replyText('乙接已确认没问题。'),
    ]);

    await sendBatch(core, conv.id, ['找乙接处理一下']);
    await waitForMessage(
      core,
      conv.id,
      (m) => m.senderType === 'bot' && m.content.text === '乙接已确认没问题。',
    );

    const msgs = await listMessages(core, conv.id);
    const ack = msgs.find((m) => m.content.text === '好的，我转交给乙接看一下。');
    const card = msgs.find((m) => m.kind === 'card' && m.content.cardType === 'delegation_sent');
    expect(ack).toBeDefined();
    expect(card).toBeDefined();
    expect(ack!.seq).toBeLessThan(card!.seq);
    expect(msgs.some((m) => m.content.text === '不存在的bot不应发出此ack')).toBe(false);
    const opener = (await listRuns(core, conv.id)).find(
      (run) => run.loopType === 'turn' && run.triggerReason === 'direct',
    );
    const speech = stack.core.services.domain!.runs
      .stepsFor(opener!.id)
      .find((stepRow) => (stepRow.payload as { event?: string }).event === 'speech');
    expect((speech?.payload as { ack_rejected?: number } | undefined)?.ack_rejected).toBeGreaterThanOrEqual(
      1,
    );
  }, 25_000);

  it('enforces SEND_MESSAGE_MAX_PER_RUN (direct=8, group=4) with explicit INVALID_INPUT error', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const directBot = await makeBot(core, '阿多');
    const directConv = await openDirect(core, directBot.id);

    const directSteps = Array.from({ length: SEND_MESSAGE_MAX_PER_RUN + 1 }, (_, i) =>
      step()
        .inTurn()
        .replyToolCall('send_message', { text: `直聊第${i + 1}条` }),
    );
    directSteps.push(
      step()
        .inTurn()
        .expect((r) => JSON.stringify(r.body.messages).includes(`最多 ${SEND_MESSAGE_MAX_PER_RUN} 条`))
        .replyText('直聊合并收尾'),
    );
    llm.script('mock-main', directSteps);

    await sendBatch(core, directConv.id, ['连发九条']);
    await waitForMessage(core, directConv.id, (m) => m.content.text === '直聊合并收尾');

    const directBotTexts = (await listMessages(core, directConv.id))
      .filter((m) => m.senderType === 'bot')
      .map((m) => m.content.text);
    expect(directBotTexts).toHaveLength(SEND_MESSAGE_MAX_PER_RUN + 1);
    expect(directBotTexts).not.toContain(`直聊第${SEND_MESSAGE_MAX_PER_RUN + 1}条`);

    // Group chat cap = 4
    const lead = await makeBot(core, '群主');
    const member = await makeBot(core, '群员');
    const project = await makeProject(core, '限流群', [lead.id, member.id], { leadBotId: lead.id });

    const groupSteps = Array.from({ length: SEND_MESSAGE_MAX_PER_RUN_GROUP + 1 }, (_, i) =>
      step()
        .inTurn()
        .expect((r) => systemText(r).includes('名字：群主'))
        .replyToolCall('send_message', { text: `群聊第${i + 1}条` }),
    );
    groupSteps.push(
      step()
        .inTurn()
        .expect(
          (r) =>
            systemText(r).includes('名字：群主') &&
            JSON.stringify(r.body.messages).includes(`最多 ${SEND_MESSAGE_MAX_PER_RUN_GROUP} 条`),
        )
        .replyText('群聊收尾'),
    );
    llm.script('mock-main', groupSteps);

    await sendDrafts(core, project.id, [{ text: '@群主 连发五条', mentions: [lead.id] }]);
    await waitForMessage(core, project.id, (m) => m.content.text === '群聊收尾');

    const groupTexts = (await listMessages(core, project.id))
      .filter((m) => m.senderType === 'bot')
      .map((m) => m.content.text);
    expect(groupTexts).toHaveLength(SEND_MESSAGE_MAX_PER_RUN_GROUP + 1);
    expect(groupTexts).not.toContain(`群聊第${SEND_MESSAGE_MAX_PER_RUN_GROUP + 1}条`);
  }, 25_000);

  it('wires downstream correctly: workbench todoSource on ack + delivery tracking, and project routed lastReplier', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '阿办');
    await openDirect(core, bot.id);

    llm.script('mock-main', [
      step()
        .inTurn()
        .expect((r) => systemText(r).includes('名字：阿办') && r.lastUserText().includes('【工作台】待办A'))
        .replyToolCall('start_task', {
          ack: '收到待办A，我建任务处理。',
          title: '待办A执行',
          instruction: 'TODO-A-EXEC',
          source_message_ids: [],
          writes: false,
        }),
      step().inTurn().replyText(''),
      step()
        .inTask()
        .expect((r) => r.lastUserText().includes('TODO-A-EXEC'))
        .replyText('待办A完成结果'),
      step()
        .inTurn()
        .expect((r) => r.lastUserText().includes('<trigger reason="task"'))
        .replyText('待办A已全部搞定。'),
    ]);

    const { todo } = (await core.rpc.call('todos.create', {
      title: '待办A',
      notes: '做完它',
      assignee: { kind: 'bot', botId: bot.id },
      when: 'now',
    })) as { todo: { id: string; lastRun: { id: string; conversationId: string } } };

    await waitFor(
      async () => {
        const res = (await core.rpc.call('todos.get', { id: todo.id })) as {
          todo: { status: string };
        };
        return res.todo.status === 'delivered' ? res.todo : null;
      },
      { label: 'workbench todo settled to delivered' },
    );

    const msgs = await listMessages(core, todo.lastRun.conversationId);
    const ack = msgs.find((m) => m.content.text === '收到待办A，我建任务处理。');
    expect(ack?.content).toMatchObject({ todoId: todo.id, todoTitle: '待办A' });

    // Project team routed turn starting task with ack sets lastReplier & skips lead_fallback
    const lead = await makeBot(core, '组长');
    const m = await makeBot(core, '执行手');
    const proj = await makeProject(core, '项目P2', [lead.id, m.id], { leadBotId: lead.id });
    llm.script('mock-light', [
      step()
        .expect((r) => r.lastUserText().includes('成员名册：'))
        .replyJson({ decision: 'route', targets: [m.id], reason: '交给执行手' }),
    ]);
    llm.script('mock-main', [
      step()
        .inTurn()
        .expect((r) => systemText(r).includes('名字：执行手') && r.lastUserText().includes('做件事'))
        .replyToolCall('start_task', {
          ack: '我开任务跟进这件事。',
          title: '群任务',
          instruction: 'PROJ-T',
          source_message_ids: [],
          writes: false,
        }),
      step().inTurn().replyText(''),
      step().inTask().replyText('做完了'),
      step()
        .inTurn()
        .expect((r) => r.lastUserText().includes('<trigger reason="task"'))
        .replyText('群任务已完成。'),
    ]);

    await sendDrafts(core, proj.id, [{ text: '谁来做件事' }]);
    await waitForMessage(core, proj.id, (m2) => m2.content.text === '群任务已完成。');

    const routedTurns = (await listRuns(core, proj.id)).filter(
      (r) => r.loopType === 'turn' && r.botId === lead.id,
    );
    expect(routedTurns).toHaveLength(0); // lead_fallback was NOT triggered!
  }, 25_000);

  it('rewrites the final reply after ack when a newer user message arrives, and does not repeat the ack', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '阿改');
    const conv = await openDirect(core, bot.id);

    const draft = step()
      .inTurn()
      .expect((r) => JSON.stringify(r.body.messages).includes('task_id'))
      .hold()
      .replyText('开始查了');
    llm.script('mock-main', [
      step()
        .inTurn()
        .expect((r) => r.lastUserText().includes('查一下库存'))
        .replyToolCall('start_task', {
          ack: '我先去查库存，有结果告诉你。',
          title: '查库存',
          instruction: '查库存',
          source_message_ids: [],
          writes: false,
        }),
      draft,
      step()
        .inTurn()
        .expect((r) => r.lastUserText().includes('改查价格'))
        .replyText('好，按新要求查价格。'),
      step().inTask().replyText('价格已查'),
      step()
        .inTurn()
        .expect((r) => r.lastUserText().includes('<trigger reason="task"'))
        .replyText('价格查完了。'),
    ]);

    await sendBatch(core, conv.id, ['查一下库存']);
    await waitFor(() => (llm.requestsFor('mock-main').length >= 2 ? true : null), {
      label: 'draft final held',
    });
    await sendBatch(core, conv.id, ['改查价格']);
    draft.release();

    await waitForMessage(core, conv.id, (m) => m.content.text === '价格查完了。');
    const texts = (await listMessages(core, conv.id))
      .filter((m) => m.senderType === 'bot')
      .map((m) => m.content.text);
    expect(texts).toContain('我先去查库存，有结果告诉你。');
    expect(texts).toContain('好，按新要求查价格。');
    expect(texts).not.toContain('开始查了');

    const opener = (await listRuns(core, conv.id)).find(
      (run) => run.loopType === 'turn' && run.triggerReason === 'direct',
    );
    const steps = stack.core.services.domain!.runs.stepsFor(opener!.id);
    expect(
      steps.some((row) => (row.payload as { event?: string }).event === 'pre_send_absorbed'),
    ).toBe(true);
    const speech = steps.find((row) => (row.payload as { event?: string }).event === 'speech');
    expect(
      (speech?.payload as { pre_send_continuations?: number } | undefined)?.pre_send_continuations,
    ).toBeGreaterThanOrEqual(1);
  }, 25_000);
});
