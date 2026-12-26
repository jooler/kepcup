import { afterEach, describe, expect, it } from 'vitest';
import { createTestStack, makeBot, openDirect, type TestStack } from '@kepcup/testkit';

/**
 * D157 P2.1 (real orchestrator wiring): a `bot_chat` wake run (message_bot)
 * lives in the persistent bot_direct pair conversation and owns no delegation.
 * Its approval cards / permission prompts must land in the executing bot's
 * own direct chat (same owner bucket as the pair) — never in the pair
 * conversation itself and never widened to an unrelated delegation's chats.
 */

const stacks: TestStack[] = [];
afterEach(async () => {
  for (const stack of stacks.splice(0)) await stack.cleanup();
});

describe('D157: bot_chat approval home', () => {
  it('lands in the executor bot direct chat and ignores unrelated delegations on the same pair', async () => {
    const stack = await createTestStack();
    stacks.push(stack);
    const { core } = stack;
    const domain = core.services.domain!;
    const a = await makeBot(core, '小甲');
    const b = await makeBot(core, '小乙');
    const aConv = (await openDirect(core, a.id)).id;
    const bConv = (await openDirect(core, b.id)).id;
    const pair = await domain.conversations.openPair(a.id, b.id, null);

    // An earlier delegation on the same pair conversation (must not be borrowed).
    const delegation = await domain.delegations.create({
      fromBotId: a.id,
      toBotId: b.id,
      fromConversationId: aConv,
      taskText: '早先的委派',
      depth: 1,
      fromRunId: null,
    });
    await domain.delegations.patch(delegation.id, { exchangeConversationId: pair.id });
    await domain.delegations.transition(delegation.id, ['submitted'], 'working', {
      toConversationId: bConv,
      runId: 'run_delegated_other',
    });

    const approval = await domain.approvals.submitNonBlocking(
      { runId: 'run_bot_chat', botId: b.id, conversationId: pair.id, loopType: 'turn' },
      'access',
      { path: '/tmp/demo', access: 'read' },
      () => {},
    );
    expect(approval.conversationId).toBe(bConv);
    expect(approval.conversationId).not.toBe(pair.id);

    // Visible in the executor's chat; not widened into the unrelated issuer chat.
    const inB = await domain.approvals.listVisibleIn(bConv);
    expect(inB.some((row) => row.id === approval.id)).toBe(true);
    const inA = await domain.approvals.listVisibleIn(aConv);
    expect(inA.some((row) => row.id === approval.id)).toBe(false);
  });
});
