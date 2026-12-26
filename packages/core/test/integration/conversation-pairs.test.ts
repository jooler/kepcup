import { afterEach, describe, expect, it } from 'vitest';
import type { Conversation } from '@kepcup/shared';
import { AppError } from '@kepcup/shared';
import { withCaller, type CoreHarness } from '@kepcup/core';
import { createTestStack, makeBot, type TestStack } from '@kepcup/testkit';
import { rawMain } from '../support/raw-db.js';

/**
 * D157 `conversations.listPairs`: persistent Bot↔Bot pair conversations
 * (pair_key IS NOT NULL) with previews and active delegation counts. Owner
 * scoping mirrors conversations.list — a caller sees only their own pairs,
 * and a caller-less (single-user) desktop sees only owner-null pairs.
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

async function callAs(
  core: CoreHarness,
  method: string,
  input?: Record<string, unknown>,
  principalId?: string,
): Promise<unknown> {
  const spec = core.services.appMethods[method];
  if (spec === undefined) throw new Error(`method not bound: ${method}`);
  const parsed = input === undefined ? undefined : spec.input.safeParse(input);
  if (parsed !== undefined && !parsed.success) {
    throw new AppError('INVALID_INPUT', `Invalid input for ${method}`);
  }
  const task = async () => spec.output.parse(await spec.handle(parsed?.data));
  return principalId === undefined ? task() : withCaller({ principalId }, task);
}

interface PairListResult {
  conversations: Array<{
    conversation: Conversation;
    activeDelegationCount: number;
  }>;
}

describe('conversations.listPairs', () => {
  it('lists persistent pairs only (no legacy exchanges / direct chats), newest first, with preview and active delegation count', async () => {
    const { core } = await start();
    const domain = core.services.domain!;
    const aim = await makeBot(core, '小艾');
    const ben = await makeBot(core, '小班');
    const cam = await makeBot(core, '小灿');

    const pairAB = await domain.conversations.openPair(aim.id, ben.id);
    const pairAC = await domain.conversations.openPair(aim.id, cam.id);
    await domain.conversations.openPair(aim.id, ben.id);
    const direct = await domain.conversations.openDirect(aim.id);
    // Legacy per-delegation exchange rows (no pair_key) stay off the listing.
    const legacyId = 'conv_legacy_exchange';
    rawMain(core.services)
      .prepare(
        "insert into conversations (id, type, from_bot_id, to_bot_id, created_at) values (?, 'bot_direct', ?, ?, ?)",
      )
      .run(legacyId, ben.id, cam.id, 500);

    await domain.messages.append({
      conversationId: pairAB.id,
      senderType: 'bot',
      senderBotId: aim.id,
      kind: 'text',
      text: '甲乙上次的结论',
      at: 1_000,
    });
    await domain.messages.append({
      conversationId: pairAC.id,
      senderType: 'bot',
      senderBotId: cam.id,
      kind: 'text',
      text: '甲丙最新消息',
      at: 2_000,
    });
    const first = await domain.delegations.create({
      fromBotId: aim.id,
      toBotId: ben.id,
      fromConversationId: direct.conversation.id,
      taskText: '任务一',
      depth: 1,
      fromRunId: null,
    });
    await domain.delegations.patch(first.id, { exchangeConversationId: pairAB.id });
    const second = await domain.delegations.create({
      fromBotId: aim.id,
      toBotId: ben.id,
      fromConversationId: direct.conversation.id,
      taskText: '任务二',
      depth: 1,
      fromRunId: null,
    });
    await domain.delegations.patch(second.id, { exchangeConversationId: pairAB.id });
    const done = await domain.delegations.create({
      fromBotId: aim.id,
      toBotId: cam.id,
      fromConversationId: direct.conversation.id,
      taskText: '已完成的任务',
      depth: 1,
      fromRunId: null,
    });
    await domain.delegations.transition(done.id, ['submitted'], 'cancelled', {});

    const result = (await callAs(core, 'conversations.listPairs')) as PairListResult;
    expect(result.conversations.map((entry) => entry.conversation.id)).toEqual([
      pairAC.id,
      pairAB.id,
    ]);
    expect(result.conversations.every((entry) => entry.conversation.pairKey !== undefined)).toBe(
      true,
    );
    const ac = result.conversations[0]!;
    expect(ac.conversation.lastMessageText).toBe('甲丙最新消息');
    expect(ac.activeDelegationCount).toBe(0);
    const ab = result.conversations[1]!;
    expect(ab.conversation.lastMessageText).toBe('甲乙上次的结论');
    expect(ab.activeDelegationCount).toBe(2);
  });

  it('scopes pairs by owner principal and fails closed without a caller', async () => {
    const { core } = await start();
    const domain = core.services.domain!;
    const aim = await makeBot(core, '小艾');
    const ben = await makeBot(core, '小班');

    const singleUserPair = await domain.conversations.openPair(aim.id, ben.id, null);
    const alicePair = await domain.conversations.openPair(aim.id, ben.id, 'mbr_A');
    const bobPair = await domain.conversations.openPair(aim.id, ben.id, 'mbr_B');
    expect(alicePair.id).not.toBe(bobPair.id);
    expect(alicePair.id).not.toBe(singleUserPair.id);

    const listed = async (principalId?: string): Promise<string[]> =>
      (
        (await callAs(core, 'conversations.listPairs', undefined, principalId)) as PairListResult
      ).conversations.map((entry) => entry.conversation.id);

    expect(await listed()).toEqual([singleUserPair.id]);
    expect(await listed('mbr_A')).toEqual([alicePair.id]);
    expect(await listed('mbr_B')).toEqual([bobPair.id]);
    expect(await listed('mbr_C')).toEqual([]);

    // The pair conversation itself is readable only by its owner.
    const readable = (await callAs(
      core,
      'messages.list',
      { conversationId: alicePair.id, limit: 10 },
      'mbr_A',
    )) as { messages: unknown[] };
    expect(Array.isArray(readable.messages)).toBe(true);
    await expect(
      callAs(core, 'messages.list', { conversationId: alicePair.id, limit: 10 }, 'mbr_B'),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});
