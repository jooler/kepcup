import { afterEach, describe, expect, it } from 'vitest';
import {
  createTestStack,
  makeBot,
  openDirect,
  sendBatch,
  step,
  waitFor,
  type TestStack,
} from '@kepcup/testkit';

/**
 * D153 P6 / design 66：后台事务（`runs.background = true`）对用户是静默的，
 * 侧栏的绿点（`runningBotIds`）只表示「用户正在等的轮次」。一个正在跑的
 * 后台轮不得点亮它；前台轮照常点亮。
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

function orchestrator(stack: TestStack) {
  return stack.core.services.orchestrator!;
}

function domain(stack: TestStack) {
  return stack.core.services.domain!;
}

/** Waits until the conversation's turn run is executing and its model call is held. */
async function waitHeldTurn(stack: TestStack, conversationId: string, held: { consumed: boolean }) {
  return waitFor(
    async () => {
      if (!held.consumed) return null;
      const turns = (await domain(stack).runs.listByConversation(conversationId, 10)).filter(
        (run) => run.loopType === 'turn',
      );
      return turns.length === 1 && turns[0]!.status === 'running' ? turns[0]! : null;
    },
    { label: 'held turn running', timeoutMs: 20_000 },
  );
}

describe('D153 background runs and the sidebar running indicator', () => {
  it('a held background turn keeps the bot out of runningBotIds', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '静默执行');
    const conv = await openDirect(core, bot.id);
    const held = step().inTurn().hold().replyText('BG 结论（用户看不到）');
    llm.script('mock-main', [held]);

    await orchestrator(stack).deliverEventToBot(bot.id, conv.id, 'test_event', '后台检查', {
      internal: true,
      background: true,
    });

    const run = await waitHeldTurn(stack, conv.id, held);
    expect(run.background).toBe(true);
    // The run is really live (the mailbox is busy) — only the indicator ignores it.
    expect(orchestrator(stack).isMailboxIdle(bot.id, conv.id)).toBe(false);
    expect(orchestrator(stack).runningBotIds(conv.id)).toEqual([]);

    held.release();
    await waitFor(() => (orchestrator(stack).isMailboxIdle(bot.id, conv.id) ? true : null), {
      label: 'background turn finished',
      timeoutMs: 20_000,
    });
    expect(orchestrator(stack).runningBotIds(conv.id)).toEqual([]);
  }, 40_000);

  it('a held foreground turn still lists the bot in runningBotIds', async () => {
    const stack = await start();
    const { core, llm } = stack;
    const bot = await makeBot(core, '前台执行');
    const conv = await openDirect(core, bot.id);
    const held = step().inTurn().hold().replyText('FG 回复');
    llm.script('mock-main', [held]);

    await sendBatch(core, conv.id, ['前台的问题']);

    const run = await waitHeldTurn(stack, conv.id, held);
    expect(run.background).toBe(false);
    expect(orchestrator(stack).runningBotIds(conv.id)).toEqual([bot.id]);

    held.release();
    await waitFor(() => (orchestrator(stack).isMailboxIdle(bot.id, conv.id) ? true : null), {
      label: 'foreground turn finished',
      timeoutMs: 20_000,
    });
    expect(orchestrator(stack).runningBotIds(conv.id)).toEqual([]);
  }, 40_000);
});
