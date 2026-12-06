import { afterEach, describe, expect, it } from 'vitest';
import { NARRATION_MAX_CHARS, type Run, type TaskView } from '@kepcup/shared';
import {
  createTestStack,
  isTaskRequest,
  listAllMessages,
  listMessages,
  listRuns,
  makeBot,
  openDirect,
  sendBatch,
  step,
  waitFor,
  waitForMessage,
  waitForRun,
  type TestStack,
} from '@kepcup/testkit';

import { rawRuns } from '../support/raw-db.js';

/**
 * D148 状态覆盖：对话轮工具旁文字走 run.progress.narration，不落消息；
 * 任务轮仍刷新任务卡。取代已删除的 ack / speechModelV2 用例。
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

describe('D148 turn status overlay', () => {
  it('redacts, clips to 120, skips a repeated line, and does not store the text', async () => {
    const stack = await start();
    const { core, llm } = stack;
    core.services.domain!.secrets.setValue('narration-probe', 'sk-narration-secret');
    const bot = await makeBot(core, '阿状');
    const conv = await openDirect(core, bot.id);
    const narrations: string[] = [];
    core.onEvent('run.progress', (payload) => {
      const narration = (payload as { narration?: string }).narration;
      if (narration !== undefined) narrations.push(narration);
    });

    const clipped = `${'查'.repeat(NARRATION_MAX_CHARS)}…`;
    llm.script('mock-main', [
      step().replyTextAndToolCall('请用  sk-narration-secret   查一下', 'search_messages', {
        query: 'a',
      }),
      step().replyTextAndToolCall('查'.repeat(NARRATION_MAX_CHARS + 10), 'search_messages', {
        query: 'b',
      }),
      step().replyTextAndToolCall('查'.repeat(NARRATION_MAX_CHARS + 10), 'search_messages', {
        query: 'c',
      }),
      step().replyToolCall('search_messages', { query: 'd' }),
      step().replyText('查完了'),
    ]);

    await sendBatch(core, conv.id, ['查一下']);
    await waitForMessage(core, conv.id, (m) => m.kind === 'text' && m.content.text === '查完了');
    const turn = await waitForRun(core, conv.id, 'completed', { loopType: 'turn' });

    expect(narrations).toEqual(['请用 [REDACTED] 查一下', clipped]);
    const stored = (await listMessages(core, conv.id)).filter((m) => m.senderBotId === bot.id);
    expect(stored.map((m) => (m.kind === 'text' ? m.content.text : ''))).toEqual(['查完了']);
    expect(JSON.stringify(stored)).not.toContain('sk-narration-secret');
    expect(turn.lastProgress ?? null).toBeNull();

    const speech = (await core.services.domain!.runs.stepsFor(turn.id)).find(
      (s) =>
        s.type === 'system' &&
        typeof s.payload === 'object' &&
        s.payload !== null &&
        (s.payload as { event?: string }).event === 'speech',
    );
    expect(speech?.payload).toMatchObject({
      event: 'speech',
      visible_messages_per_run: 1,
      narration_coverage: 0.75,
    });
    expect(
      (speech?.payload as { first_status_ms?: number | null }).first_status_ms,
    ).toBeGreaterThanOrEqual(0);
    expect(
      (await core.services.domain!.runs.stepsFor(turn.id)).filter((s) => s.type === 'assistant')
        .length,
    ).toBeGreaterThanOrEqual(4);
  }, 20_000);

  it('task prose still refreshes the task card and is not a chat bubble', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '阿任');
    const conv = await openDirect(core, bot.id);
    const progress: Array<{ text?: string; narration?: string }> = [];
    const taskViews: TaskView[] = [];
    core.onEvent('run.progress', (payload) => {
      progress.push(payload as { text?: string; narration?: string });
    });
    core.onEvent('task.updated', (payload) => {
      taskViews.push((payload as { task: TaskView }).task);
    });

    llm.script('mock-main', [
      step().inTurn().replyToolCall('start_task', {
        title: '看日志',
        instruction: 'TASK-STATUS 看日志',
        source_message_ids: [],
        writes: false,
      }),
      step().inTurn().replyText(''),
      step().inTask().replyTextAndToolCall('任务里看一下日志', 'search_messages', { query: 'log' }),
      step().inTask().replyText('日志正常'),
      step().inTurn().replyText('转述完毕'),
    ]);

    await sendBatch(core, conv.id, ['看日志']);
    await waitForMessage(core, conv.id, (m) => m.kind === 'text' && m.content.text === '转述完毕');
    const task = (await listRuns(core, conv.id)).find((run: Run) => run.loopType === 'task');
    expect(task).toBeDefined();
    expect(progress.some((entry) => entry.text === '任务里看一下日志')).toBe(true);
    expect(progress.some((entry) => entry.narration === '任务里看一下日志')).toBe(false);
    expect(taskViews.some((view) => view.lastProgress === '任务里看一下日志')).toBe(true);
    expect(task?.lastProgress ?? null).toBeNull();
    const texts = (await listMessages(core, conv.id))
      .filter((m) => m.kind === 'text')
      .map((m) => m.content.text);
    expect(texts).not.toContain('任务里看一下日志');
  }, 25_000);
});

describe('D148 派出后的本轮收尾', () => {
  it('continue_turn:true（逃生口）：派出后本轮继续，那条最终回复照常落库', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '阿续');
    const conv = await openDirect(core, bot.id);

    llm.script('mock-main', [
      step()
        .inTurn()
        .expect((r) => r.lastUserText().includes('先派再答'))
        .replyToolCall('start_task', {
          title: '跑一下',
          instruction: 'TASK 跑一下',
          source_message_ids: [],
          writes: false,
          continue_turn: true,
        }),
      step().inTurn().replyText('任务派出了；另外，你问的那个答案是 42。'),
      step().inTask().replyText('跑完了'),
      step()
        .inTurn()
        .expect((r) => r.lastUserText().includes('<trigger reason="task"'))
        .replyText('结果出来了。'),
    ]);

    await sendBatch(core, conv.id, ['先派再答']);
    await waitForMessage(
      core,
      conv.id,
      (m) => m.kind === 'text' && m.content.text === '结果出来了。',
    );

    const botTexts = (await listMessages(core, conv.id))
      .filter((m) => m.senderType === 'bot' && m.kind === 'text')
      .map((m) => m.content.text);
    expect(botTexts).toEqual(['任务派出了；另外，你问的那个答案是 42。', '结果出来了。']);
    // 逃生口打开：这条用户消息触发了两次模型请求（派出一次、收尾一次）。
    expect(
      llm
        .requestsFor('mock-main')
        .filter(
          (r) =>
            !isTaskRequest(r) &&
            r.lastUserText().includes('<trigger reason="direct"') &&
            r.lastUserText().includes('先派再答'),
        ),
    ).toHaveLength(2);
  }, 25_000);

  it('继续写 continue_turn:false（等价于省略）：派出即结束，对话里只有任务卡与结果转述', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '阿止');
    const conv = await openDirect(core, bot.id);

    llm.script('mock-main', [
      step()
        .inTurn()
        .expect((r) => r.lastUserText().includes('直接派'))
        .replyToolCall('start_task', {
          title: '跑一下',
          instruction: 'TASK 直接派',
          source_message_ids: [],
          writes: false,
          continue_turn: false,
        }),
      step().inTask().replyText('跑完了'),
      step()
        .inTurn()
        .expect((r) => r.lastUserText().includes('<trigger reason="task"'))
        .replyText('结果出来了。'),
    ]);

    await sendBatch(core, conv.id, ['直接派']);
    await waitForMessage(
      core,
      conv.id,
      (m) => m.kind === 'text' && m.content.text === '结果出来了。',
    );

    const messages = await listMessages(core, conv.id);
    expect(
      messages.map((m) => (m.kind === 'card' ? `card:${m.content.cardType}` : m.senderType)),
    ).toEqual(['user', 'card:task', 'bot']);
    const first = (await listRuns(core, conv.id)).find(
      (run: Run) => run.loopType === 'turn' && run.triggerReason === 'direct',
    );
    expect(first?.status).toBe('completed');
    // 这一轮没有任何落库的 Bot 消息，可见产出就是任务卡。
    expect(first?.outputMessageIds ?? []).toEqual([]);
    expect(
      llm
        .requestsFor('mock-main')
        .filter(
          (r) =>
            !isTaskRequest(r) &&
            r.lastUserText().includes('<trigger reason="direct"') &&
            r.lastUserText().includes('直接派'),
        ),
    ).toHaveLength(1);
  }, 25_000);

  it('inject_task 转入成功即结束本轮：不落「已转给正在跑的任务」；没调用它的回复不受影响', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '阿补');
    const conv = await openDirect(core, bot.id);
    const held = step().inTask().hold().replyText('任务先停在这里');

    llm.script('mock-main', [
      step()
        .inTurn()
        .expect((r) => r.lastUserText().includes('先做补底'))
        .replyToolCall('start_task', {
          title: '补底',
          instruction: 'TASK 补底',
          source_message_ids: [],
          writes: false,
          continue_turn: false,
        }),
      held,
      step()
        .inTurn()
        .expect((r) => r.lastUserText().includes('再加圆角'))
        .replyToolCall('inject_task', () => {
          // mock 的工具参数回调是同步的：按 listByConversation 的排序直接读库。
          const task = (
            rawRuns(stack.core.services)
              .prepare(
                "select id, status from runs where conversation_id = ? and loop_type = 'task' order by created_at desc limit 20",
              )
              .all(conv.id) as Array<{ id: string; status: string }>
          ).find((run) => run.status !== 'completed');
          return {
            task_id: task?.id ?? 'missing',
            text: '再加一个最小档位的圆角',
            source_message_ids: [],
            continue_turn: false,
          };
        }),
    ]);

    await sendBatch(core, conv.id, ['先做补底']);
    await waitForRun(core, conv.id, 'running', { loopType: 'task' });

    await sendBatch(core, conv.id, ['再加圆角']);
    await waitFor(
      async () => {
        const done = (await listRuns(core, conv.id)).filter(
          (run) => run.loopType === 'turn' && run.status === 'completed',
        );
        return done.length >= 2 ? done : null;
      },
      { label: 'supplement turn completed' },
    );
    // 转入痕迹在任务卡注入行（系统消息），不落 Bot 气泡。
    await waitFor(
      async () => {
        const inject = (await listAllMessages(core, conv.id)).find(
          (m) => (m.content as { phase?: string }).phase === 'inject',
        );
        return inject ?? null;
      },
      { label: 'inject entry visible' },
    );
    const botTexts = (await listMessages(core, conv.id))
      .filter((m) => m.senderType === 'bot' && m.kind === 'text')
      .map((m) => m.content.text);
    expect(botTexts).toEqual([]);

    // 与任务无关的下一句照常回复，不被「有任务在跑」误伤。
    llm.script('mock-main', [
      step()
        .inTurn()
        .expect((r) => r.lastUserText().includes('今天星期几'))
        .replyText('今天星期三。'),
    ]);
    await sendBatch(core, conv.id, ['今天星期几']);
    await waitForMessage(
      core,
      conv.id,
      (m) => m.kind === 'text' && m.content.text === '今天星期三。',
    );
    // 放行任务步并等它消费完，避免用例结束时还挂着 held 请求。
    held.release();
    await waitFor(() => (held.consumed ? true : null), { label: 'held task step finished' });
  }, 25_000);
});
