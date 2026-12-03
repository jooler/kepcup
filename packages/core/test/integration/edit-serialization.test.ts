import { afterEach, describe, expect, it } from 'vitest';
import {
  createTestStack,
  isTaskRequest,
  listMessages,
  listRuns,
  makeBot,
  openDirect,
  sendBatch,
  waitFor,
  waitForRun,
  type MockChatRequest,
  type TestStack,
} from '@kepcup/testkit';
import { step } from '@kepcup/testkit';

const stacks: TestStack[] = [];

afterEach(async () => {
  for (const stack of stacks.splice(0)) await stack.cleanup();
});

async function start(): Promise<TestStack> {
  const stack = await createTestStack();
  stacks.push(stack);
  return stack;
}

describe('edit', () => {
  it('editing a voice message keeps origin=voice（不变成普通文本气泡）', async () => {
    const { core, llm } = await start();
    llm.script('mock-main', [step().replyText('收到'), step().replyText('看到修改了')]);
    const bot = await makeBot(core, '小艾');
    const conv = await openDirect(core, bot.id);

    const sent = (await core.rpc.call('messages.send', {
      conversationId: conv.id,
      text: '语音转写原文',
      voiceMode: true,
    })) as { message: { id: string } };
    await waitForRun(core, conv.id, 'completed');

    await core.rpc.call('messages.edit', { id: sent.message.id, text: '改过的文字' });
    const all = await listMessages(core, conv.id);
    const edited = all.find((message) => message.id === sent.message.id);
    expect(edited?.content).toMatchObject({ text: '改过的文字', origin: 'voice' });
  });

  it('an edit after the loop ended triggers a new run', async () => {
    const { core, llm } = await start();
    llm.script('mock-main', [step().replyText('收到第一条'), step().replyText('看到修改了')]);
    const bot = await makeBot(core, '小艾');
    const conv = await openDirect(core, bot.id);

    const [message] = await sendBatch(core, conv.id, ['原始内容']);
    await waitForRun(core, conv.id, 'completed');

    // 编辑前已存在的 run 不算数：首个响应 run 完成后还会跟着触发后台 run
    // （P07 反射 / P01 摘要，triggerReason='background'），不能按「最新一条」
    // 取，否则满载下偶发拿到后台 run。只认编辑后新出现的 event run。
    const runsBefore = new Set((await listRuns(core, conv.id)).map((run) => run.id));
    await core.rpc.call('messages.edit', { id: message!.id, text: '修改后的内容' });
    const second = await waitFor(
      async () => {
        const all = await listRuns(core, conv.id);
        return all.find((run) => run.triggerReason === 'event' && !runsBefore.has(run.id)) ?? null;
      },
      { label: 'edit-triggered run' },
    );
    await waitForRun(core, conv.id, 'completed');

    expect(second.triggerMessageIds).toContain(message!.id);

    const all = await listMessages(core, conv.id);
    const edited = all.find((m) => m.id === message!.id);
    expect(edited?.status).toBe('edited');
    expect(edited?.editedAt).not.toBeNull();
  });
});

describe('provider concurrency', () => {
  it('queues runs of two conversations when the provider limit is 1', async () => {
    const { core, llm } = await start();
    llm.script('mock-main', [
      step()
        .expect((req) => req.lastUserText().includes('对话一'))
        .hold()
        .replyText('一完成'),
      step()
        .expect((req) => req.lastUserText().includes('对话二'))
        .hold()
        .replyText('二完成'),
    ]);
    await core.rpc.call('settings.update', {
      providerConcurrency: { default: 4, 'custom:mock': 1 },
    });

    const botA = await makeBot(core, '甲');
    const botB = await makeBot(core, '乙');
    const convA = await openDirect(core, botA.id);
    const convB = await openDirect(core, botB.id);

    await sendBatch(core, convA.id, ['对话一的消息']);
    await waitForRun(core, convA.id, 'running');
    await sendBatch(core, convB.id, ['对话二的消息']);

    // B must stay queued while A holds the single provider slot. Wait for the
    // first request to actually land (polling, not a wall-clock guess — the
    // former fixed 500ms sleep failed on loaded machines where the first
    // request took longer to start), then give a short grace for any
    // ILLEGITIMATE concurrent dispatch to surface before asserting exactly 1.
    await waitFor(() => (llm.requests().length >= 1 ? true : null), { label: 'first request' });
    await new Promise((r) => setTimeout(r, 300));
    const runsBWhileA = await listRuns(core, convB.id);
    expect(runsBWhileA[0]?.status === 'queued' || runsBWhileA[0]?.status === 'running').toBe(true);
    expect(llm.requests().length).toBe(1);

    llm.releaseAll();
    // 只认响应 run：响应完成后还会跟后台 run（反射 / 摘要），列表里最新的
    // run 不再是被测对象，其 endedAt 会晚于 B 的开始，造成满载误报。
    const runA = await waitForRun(core, convA.id, 'completed');
    const runB = await waitForRun(core, convB.id, 'completed');
    expect(runB.startedAt).toBeGreaterThanOrEqual(runA.endedAt ?? 0);
  }, 20_000);
});

describe('conversation compaction', () => {
  const emptyReflection = {
    runSummary: '无新记忆',
    memories: [],
    profileProposals: [],
    wikiSuggestions: [],
    skillSuggestion: null,
  };

  async function seedClosedRounds(
    core: TestStack['core'],
    conversationId: string,
    botId: string,
    count: number,
  ): Promise<void> {
    const domain = core.services.domain;
    if (domain === null) throw new Error('core domain services unavailable');
    for (let i = 0; i < count; i += 1) {
      domain.messages.append({
        conversationId,
        senderType: 'user',
        kind: 'text',
        text: `消息 ${i + 1}`,
      });
      domain.messages.append({
        conversationId,
        senderType: 'bot',
        senderBotId: botId,
        kind: 'text',
        text: `回复 ${i + 1}`,
      });
    }
  }

  it('enqueues a compaction job past the threshold and injects <summary> afterwards', async () => {
    const { core, llm } = await start();
    llm.script('mock-main', [
      step().replyText('第一批完成'),
      step()
        .expect((req) => JSON.stringify(req.body.messages).includes('<summary>'))
        .replyText('带摘要的回复'),
    ]);
    // P07 起：每次响应完成后还有一个轻量模型的反思 loop，与压缩任务共用
    // mock-light 队列——用谓词对齐（反思输入含 <trigger_messages>，压缩输入
    // 含 <new_messages> / <previous_summary>）。
    llm.script('mock-light', [
      step()
        .expect((req) => req.lastUserText().includes('<trigger_messages>'))
        .replyJson(emptyReflection),
      step()
        .expect((req) => req.lastUserText().includes('<new_messages>'))
        .replyJson({
          summary: '用户在测试对话摘要功能。',
        }),
      step()
        .expect((req) => req.lastUserText().includes('<trigger_messages>'))
        .replyJson(emptyReflection),
    ]);
    const bot = await makeBot(core, '小艾');
    const conv = await openDirect(core, bot.id);

    // D151 P1：阈值是用户轮（COMPACTION_ROUNDS_THRESHOLD = 50）——seed 50 个
    // 闭环轮（user + bot 成对，不经 dispatch），然后一条直发跨过阈值。
    await seedClosedRounds(core, conv.id, bot.id, 50);
    await sendBatch(core, conv.id, ['第 51 条']);
    await waitForRun(core, conv.id, 'completed');

    // The job runner claims the compaction and the light model produces it.
    await waitFor(
      async () => {
        const conversation = (await core.rpc.call('conversations.get', {
          id: conv.id,
        })) as { conversation: { summary: string | null } | null };
        return conversation.conversation?.summary ? true : null;
      },
      { timeoutMs: 20_000, label: 'rolling summary' },
    );
    expect(llm.requestsFor('mock-light').length).toBeGreaterThanOrEqual(1);
    const domain = core.services.domain;
    if (domain === null) throw new Error('core domain services unavailable');
    const compactions = domain.messages.listCompactions(conv.id);
    expect(compactions).toHaveLength(1);
    expect(compactions[0]).toMatchObject({
      seq: 1,
      rounds: 51,
      // 单次上限 50 轮：更早轮次走确定性摘录。
      status: 'partial',
    });
    // 旧 conversation_summary enqueue 已下线：结算只登记新 job。
    expect(domain.jobs.latestByDedupeKey(`conversation_summary:${conv.id}`)).toBeNull();

    // The next response run sees the summary in its context.
    await sendBatch(core, conv.id, ['继续']);
    await waitFor(
      async () => {
        const runs = await listRuns(core, conv.id);
        return runs.length >= 2 && runs.every((r) => r.status === 'completed') ? true : null;
      },
      { timeoutMs: 20_000, label: 'second run completed' },
    );
    expect(llm.requestBodiesContain('<summary>')).toBe(true);
    expect(llm.requestBodiesContain('用户在测试对话摘要功能。')).toBe(true);
  }, 40_000);

  it('单飞：压缩进行中不重复入队，且新 turn 照常执行（不阻塞对话）', async () => {
    const { core, llm } = await start();
    llm.script('mock-main', [step().replyText('第一条回复'), step().replyText('第二条回复')]);
    llm.script('mock-light', [
      step()
        .expect((req) => req.lastUserText().includes('<trigger_messages>'))
        .replyJson(emptyReflection),
      // 压缩请求挂起：run 停在 running，验证单飞与新 turn。
      step()
        .expect((req) => req.lastUserText().includes('<new_messages>'))
        .hold()
        .replyJson({ summary: '压缩中的摘要' }),
      step()
        .expect((req) => req.lastUserText().includes('<trigger_messages>'))
        .replyJson(emptyReflection),
    ]);
    const bot = await makeBot(core, '小艾');
    const conv = await openDirect(core, bot.id);
    const domain = core.services.domain;
    if (domain === null) throw new Error('core domain services unavailable');

    await seedClosedRounds(core, conv.id, bot.id, 50);
    await sendBatch(core, conv.id, ['第 51 条']);
    await waitForRun(core, conv.id, 'completed');
    await waitFor(
      async () =>
        (await listRuns(core, conv.id)).some(
          (run: { loopType: string; status: string }) =>
            run.loopType === 'conversation_compaction' && run.status === 'running',
        )
          ? true
          : null,
      { timeoutMs: 20_000, label: 'compaction running' },
    );
    expect(domain.jobs.activeByDedupeKey(`conversation_compaction:${conv.id}`)).not.toBeNull();

    // 压缩卡在模型调用上时，新 turn 仍然完成（单飞只挡重复压缩）。
    await sendBatch(core, conv.id, ['第二条']);
    await waitFor(
      async () =>
        (await listRuns(core, conv.id)).filter(
          (run: { loopType: string; status: string }) =>
            run.loopType === 'turn' && run.status === 'completed',
        ).length >= 2
          ? true
          : null,
      { timeoutMs: 20_000, label: 'second turn completed while compaction runs' },
    );

    llm.releaseAll();
    await waitFor(async () => (domain.messages.latestCompaction(conv.id)?.summary ? true : null), {
      timeoutMs: 20_000,
      label: 'compaction landed',
    });
    await waitFor(
      async () =>
        (await listRuns(core, conv.id)).filter(
          (run: { loopType: string }) => run.loopType === 'conversation_compaction',
        ).length === 1
          ? true
          : null,
      { timeoutMs: 20_000, label: 'single compaction run' },
    );
    expect(domain.messages.listCompactions(conv.id)).toHaveLength(1);
    expect(domain.jobs.activeByDedupeKey(`conversation_compaction:${conv.id}`)).toBeNull();
  }, 40_000);

  it('占比阈值：最近 turn run 的 contextTokens 越过窗口 0.5 即入队（1 轮也触发）', async () => {
    const { core, llm } = await start();
    llm.script('mock-main', [
      // mock-main 的窗口是 128k：96k prompt tokens / 128k = 0.75 ≥ 0.5。
      step().replyText('收到', { prompt_tokens: 96_000, completion_tokens: 10 }),
    ]);
    llm.script('mock-light', [
      step()
        .expect((req) => req.lastUserText().includes('<trigger_messages>'))
        .replyJson(emptyReflection),
      step()
        .expect((req) => req.lastUserText().includes('<new_messages>'))
        .replyJson({ summary: '按占比触发的摘要' }),
    ]);
    const bot = await makeBot(core, '小艾');
    const conv = await openDirect(core, bot.id);
    const domain = core.services.domain;
    if (domain === null) throw new Error('core domain services unavailable');

    await sendBatch(core, conv.id, ['只有一轮']);
    await waitForRun(core, conv.id, 'completed');
    await waitFor(async () => (domain.messages.latestCompaction(conv.id)?.summary ? true : null), {
      timeoutMs: 20_000,
      label: 'ratio-triggered compaction',
    });

    expect(domain.messages.latestCompaction(conv.id)).toMatchObject({
      seq: 1,
      rounds: 1,
      status: 'ok',
      summary: '按占比触发的摘要',
    });
  }, 40_000);

  it('task settle 的占比阈值只读最近 turn run，不读刚结算的 task run', async () => {
    const { core, llm } = await start();
    const isWake = (req: MockChatRequest) =>
      !isTaskRequest(req) && req.lastUserText().includes('<trigger reason="task"');
    llm.script('mock-main', [
      step().inTurn().replyToolCall('start_task', {
        title: '查天气',
        instruction: '查一下今天的天气',
        source_message_ids: [],
        writes: false,
      }),
      step().inTurn().replyText('已派出'),
      // 任务自己的上下文很大（120k / 128k = 0.94）：若 task settle 用刚结算
      // 的 task runId 判定占比，这里就会误触发压缩。
      step().inTask().replyText('完成', { prompt_tokens: 120_000, completion_tokens: 5 }),
      step().inTurn().expect(isWake).replyText('任务完成'),
    ]);
    llm.script('mock-light', [
      step()
        .expect((req) => req.lastUserText().includes('<trigger_messages>'))
        .replyJson(emptyReflection),
      step()
        .expect((req) => req.lastUserText().includes('<trigger_messages>'))
        .replyJson(emptyReflection),
    ]);
    const bot = await makeBot(core, '小艾');
    const conv = await openDirect(core, bot.id);
    const domain = core.services.domain;
    if (domain === null) throw new Error('core domain services unavailable');

    await sendBatch(core, conv.id, ['帮我查天气']);
    await waitFor(
      async () =>
        (await listRuns(core, conv.id)).filter(
          (run: { loopType: string; status: string }) =>
            run.loopType === 'turn' && run.status === 'completed',
        ).length >= 2
          ? true
          : null,
      { timeoutMs: 20_000, label: 'turn and wake turn completed' },
    );

    // 轮数只有 1 轮（< 50），占比也不得来自 task run → 不应有压缩 job / run。
    expect(domain.messages.listCompactions(conv.id)).toEqual([]);
    expect(domain.jobs.latestByDedupeKey(`conversation_compaction:${conv.id}`)).toBeNull();
    expect(
      (await listRuns(core, conv.id)).some(
        (run: { loopType: string }) => run.loopType === 'conversation_compaction',
      ),
    ).toBe(false);
  }, 40_000);
});
