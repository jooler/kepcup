import { afterEach, describe, expect, it } from 'vitest';
import { NARRATION_MAX_CHARS, type Run, type TaskView } from '@kepcup/shared';
import {
  createTestStack,
  listMessages,
  listRuns,
  makeBot,
  openDirect,
  sendBatch,
  step,
  waitForMessage,
  waitForRun,
  type TestStack,
} from '@kepcup/testkit';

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
      step()
        .replyTextAndToolCall('请用  sk-narration-secret   查一下', 'search_messages', { query: 'a' }),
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

    const speech = core.services.domain!.runs.stepsFor(turn.id).find(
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
      core.services.domain!.runs.stepsFor(turn.id).filter((s) => s.type === 'assistant').length,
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
      step()
        .inTurn()
        .replyToolCall('start_task', {
          title: '看日志',
          instruction: 'TASK-STATUS 看日志',
          source_message_ids: [],
          writes: false,
        }),
      step().inTurn().replyText(''),
      step()
        .inTask()
        .replyTextAndToolCall('任务里看一下日志', 'search_messages', { query: 'log' }),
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
