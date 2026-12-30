import { afterEach, describe, expect, it } from 'vitest';
import { createTestStack, makeBot, openDirect, type TestStack } from '@kepcup/testkit';

/**
 * D157 P2.1 (real orchestrator wiring): a `bot_chat` wake run (message_bot)
 * lives in the persistent bot_direct pair conversation and owns no delegation.
 * Its approval row lands in the executing bot's own direct chat (same owner
 * bucket as the pair), while the audience surfaces the same card in BOTH
 * participant bots' user chats and in the pair conversation itself — one
 * row, one decision; never widened to unrelated delegations' chats.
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

    // The bot_chat wake run really lives in the pair conversation (the audience
    // resolver reads the run's conversation from the runs service).
    const botChatRun = await domain.runs.create({
      botId: b.id,
      conversationId: pair.id,
      loopType: 'turn',
      triggerReason: 'bot_chat',
      triggerMessageIds: [],
    });
    const approval = await domain.approvals.submitNonBlocking(
      { runId: botChatRun.id, botId: b.id, conversationId: pair.id, loopType: 'turn' },
      'access',
      { path: '/tmp/demo', access: 'read' },
      () => {},
    );
    expect(approval.conversationId).toBe(bConv);
    expect(approval.conversationId).not.toBe(pair.id);

    const c = await makeBot(core, '小丙');
    const cConv = (await openDirect(core, c.id)).id;

    // Same card, one row: visible in the executor's chat, the issuer's chat
    // and the pair conversation itself; unrelated chats stay clean.
    const inB = await domain.approvals.listVisibleIn(bConv);
    expect(inB.some((row) => row.id === approval.id)).toBe(true);
    expect(inB.find((row) => row.id === approval.id)?.visibleConversationIds).toEqual(
      expect.arrayContaining([aConv, pair.id]),
    );
    const inA = await domain.approvals.listVisibleIn(aConv);
    expect(inA.some((row) => row.id === approval.id)).toBe(true);
    const inPair = await domain.approvals.listVisibleIn(pair.id);
    expect(inPair.some((row) => row.id === approval.id)).toBe(true);
    expect(inPair.find((row) => row.id === approval.id)?.visibleConversationIds).toEqual(
      expect.arrayContaining([aConv]),
    );
    // Bot↔Bot source: every surface sees the pair conversation + both bot names.
    const source = inPair.find((row) => row.id === approval.id)?.sourceConversation;
    expect(source?.conversationId).toBe(pair.id);
    expect(source?.participants).toEqual(
      expect.arrayContaining([
        { botId: a.id, name: '小甲' },
        { botId: b.id, name: '小乙' },
      ]),
    );
    expect(inA.find((row) => row.id === approval.id)?.sourceConversation).toEqual(source);
    expect(inB.find((row) => row.id === approval.id)?.sourceConversation).toEqual(source);
    const inC = await domain.approvals.listVisibleIn(cConv);
    expect(inC.some((row) => row.id === approval.id)).toBe(false);

    // The row is still stored once (home = executor direct chat); the pair and
    // issuer chat had no card message copied into them.
    expect(approval.conversationId).toBe(bConv);
    expect((await domain.messages.list(pair.id)).filter((m) => m.kind === 'card')).toHaveLength(0);
    expect((await domain.messages.list(aConv)).filter((m) => m.kind === 'card')).toHaveLength(0);

    // Audience projection is read-only: no direct chat is created for bots
    // without one (c only got its chat above via explicit openDirect, and the
    // pair members already had theirs).
    const d = await makeBot(core, '小丁');
    const pairAD = await domain.conversations.openPair(d.id, a.id, null);
    const directBefore = (await domain.conversations.listDirectByBot(d.id)).length;
    const pairRun = await domain.runs.create({
      botId: a.id,
      conversationId: pairAD.id,
      loopType: 'turn',
      triggerReason: 'bot_chat',
      triggerMessageIds: [],
    });
    const dApproval = await domain.approvals.submitNonBlocking(
      { runId: pairRun.id, botId: a.id, conversationId: pairAD.id, loopType: 'turn' },
      'access',
      { path: '/tmp/demo2', access: 'read' },
      () => {},
    );
    // D never chatted with the user: the card lands in A's chat and stays
    // visible in the pair, but no direct chat is created for D.
    expect(dApproval.conversationId).toBe(aConv);
    expect(
      (await domain.approvals.listVisibleIn(pairAD.id)).some((row) => row.id === dApproval.id),
    ).toBe(true);
    expect((await domain.conversations.listDirectByBot(d.id)).length).toBe(directBefore);
  });

  it('plain direct-chat approvals carry no Bot↔Bot source conversation', async () => {
    const stack = await createTestStack();
    stacks.push(stack);
    const { core } = stack;
    const domain = core.services.domain!;
    const a = await makeBot(core, '小甲');
    const aConv = (await openDirect(core, a.id)).id;
    const run = await domain.runs.create({
      botId: a.id,
      conversationId: aConv,
      loopType: 'turn',
      triggerReason: 'user_message',
      triggerMessageIds: [],
    });
    const approval = await domain.approvals.submitNonBlocking(
      { runId: run.id, botId: a.id, conversationId: aConv, loopType: 'turn' },
      'access',
      { path: '/tmp/plain', access: 'read' },
      () => {},
    );
    const rows = await domain.approvals.listVisibleIn(aConv);
    const row = rows.find((candidate) => candidate.id === approval.id);
    expect(row).toBeDefined();
    expect(row?.visibleConversationIds).toBeUndefined();
    expect(row?.sourceConversation).toBeUndefined();
  });
});
