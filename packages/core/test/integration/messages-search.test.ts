import { afterEach, describe, expect, it } from 'vitest';
import type { Conversation, Message } from '@kepcup/shared';
import { AppError } from '@kepcup/shared';
import { withCaller, type CoreHarness } from '@kepcup/core';
import { createTestStack, makeBot, type TestStack } from '@kepcup/testkit';

/**
 * `messages.search` RPC (global message search from the sidebar): principal
 * scoping for team deployments, single-user dormancy, conversation metadata /
 * sender labels / snippets, and exclusion of non-visible rows.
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
  input: Record<string, unknown>,
  principalId?: string,
): Promise<unknown> {
  const spec = core.services.appMethods[method];
  if (spec === undefined) throw new Error(`method not bound: ${method}`);
  const parsed = spec.input.safeParse(input);
  if (!parsed.success) throw new AppError('INVALID_INPUT', `Invalid input for ${method}`);
  const task = async () => spec.output.parse(await spec.handle(parsed.data));
  return principalId === undefined ? task() : withCaller({ principalId }, task);
}

interface SearchHitView {
  messageId: string;
  conversationId: string;
  conversationType: string;
  conversationTitle: string | null;
  seq: number;
  senderType: 'user' | 'bot' | 'system';
  senderBotId: string | null;
  senderName: string | null;
  createdAt: number;
  snippet: string;
}

async function searchAs(
  core: CoreHarness,
  query: string,
  principalId?: string,
  limit = 20,
): Promise<SearchHitView[]> {
  const output = (await callAs(core, 'messages.search', { query, limit }, principalId)) as {
    hits: SearchHitView[];
  };
  return output.hits;
}

let clock = 1_700_000_000_000;
function nextAt(): number {
  clock += 1_000;
  return clock;
}

async function appendText(
  core: CoreHarness,
  input: {
    conversationId: string;
    text: string;
    senderType?: 'user' | 'bot';
    senderBotId?: string;
    senderPrincipalId?: string;
  },
): Promise<Message> {
  return await core.services.domain!.messages.append({
    conversationId: input.conversationId,
    senderType: input.senderType ?? 'user',
    kind: 'text',
    text: input.text,
    at: nextAt(),
    ...(input.senderBotId !== undefined ? { senderBotId: input.senderBotId } : {}),
    ...(input.senderPrincipalId !== undefined
      ? { senderPrincipalId: input.senderPrincipalId }
      : {}),
  });
}

async function openDirectAs(
  core: CoreHarness,
  botId: string,
  principalId: string,
): Promise<Conversation> {
  const result = (await callAs(core, 'conversations.openDirect', { botId }, principalId)) as {
    conversation: Conversation;
  };
  return result.conversation;
}

describe('messages.search binding', () => {
  it('scopes direct-chat hits to the calling principal and returns hit metadata', async () => {
    const { core } = await start();
    const bot = await makeBot(core, '小艾');
    const convA = await openDirectAs(core, bot.id, 'mbr_A');
    const convB = await openDirectAs(core, bot.id, 'mbr_B');
    const messageA = await appendText(core, {
      conversationId: convA.id,
      text: '发布计划 ALPHA_MARKER 来自 A',
      senderPrincipalId: 'mbr_A',
    });
    const messageB = await appendText(core, {
      conversationId: convB.id,
      text: '发布计划 ALPHA_MARKER 来自 B',
      senderPrincipalId: 'mbr_B',
    });
    const botMessageA = await appendText(core, {
      conversationId: convA.id,
      text: 'ALPHA_MARKER 小艾回复',
      senderType: 'bot',
      senderBotId: bot.id,
    });

    const alice = await searchAs(core, 'ALPHA_MARKER', 'mbr_A');
    expect(alice.map((hit) => hit.messageId)).toEqual([botMessageA.id, messageA.id]);
    expect(alice[0]).toMatchObject({
      conversationId: convA.id,
      conversationType: 'direct',
      conversationTitle: '小艾',
      senderType: 'bot',
      senderBotId: bot.id,
      senderName: '小艾',
      seq: botMessageA.seq,
    });
    expect(alice[0]!.snippet).toContain('ALPHA_MARKER');
    expect(alice[1]).toMatchObject({
      senderType: 'user',
      senderName: null,
      conversationTitle: '小艾',
    });

    const bob = await searchAs(core, 'ALPHA_MARKER', 'mbr_B');
    expect(bob.map((hit) => hit.messageId)).toEqual([messageB.id]);

    // No caller = single-user install: every visible conversation is searched.
    const singleUser = await searchAs(core, 'ALPHA_MARKER');
    expect(new Set(singleUser.map((hit) => hit.messageId))).toEqual(
      new Set([botMessageA.id, messageA.id, messageB.id]),
    );
  });

  it('shares project-chat hits only with project members', async () => {
    const { core } = await start();
    const bot = await makeBot(core, '小艾');
    const created = (await callAs(
      core,
      'projects.create',
      {
        title: '发布组',
        leadBotId: bot.id,
        memberBotIds: [bot.id],
        principalIds: ['mbr_A', 'mbr_B'],
      },
      'mbr_A',
    )) as { conversation: Conversation };
    const project = created.conversation;
    const message = await appendText(core, {
      conversationId: project.id,
      text: 'PROJECT_MARKER 项目计划',
      senderType: 'bot',
      senderBotId: bot.id,
    });

    for (const principalId of ['mbr_A', 'mbr_B']) {
      const hits = await searchAs(core, 'PROJECT_MARKER', principalId);
      expect(hits.map((hit) => hit.messageId)).toEqual([message.id]);
      expect(hits[0]).toMatchObject({
        conversationType: 'project',
        conversationTitle: '发布组',
        senderName: '小艾',
      });
    }
    // Non-member never sees the project conversation's messages.
    expect(await searchAs(core, 'PROJECT_MARKER', 'mbr_C')).toEqual([]);
  });

  it('searches principal-owned Bot pair conversations only for their owner', async () => {
    const { core } = await start();
    const botA = await makeBot(core, '小艾');
    const botB = await makeBot(core, '小贝');
    const domain = core.services.domain!;
    const pairA = await domain.conversations.openPair(botA.id, botB.id, 'mbr_A');
    const message = await appendText(core, {
      conversationId: pairA.id,
      text: 'PAIR_MARKER 配对交流',
      senderType: 'bot',
      senderBotId: botA.id,
    });

    const hits = await searchAs(core, 'PAIR_MARKER', 'mbr_A');
    expect(hits.map((hit) => hit.messageId)).toEqual([message.id]);
    expect(hits[0]).toMatchObject({
      conversationType: 'bot_direct',
      conversationTitle: '小艾 ⇄ 小贝',
    });
    expect(await searchAs(core, 'PAIR_MARKER', 'mbr_B')).toEqual([]);
  });

  it('hides non-visible rows (internal events, private task entries, recalled) and validates input', async () => {
    const { core } = await start();
    const bot = await makeBot(core, '小艾');
    const conv = await openDirectAs(core, bot.id, 'mbr_A');
    const domain = core.services.domain!;
    const visible = await appendText(core, {
      conversationId: conv.id,
      text: 'VISIBLE_MARKER 正常消息',
      senderPrincipalId: 'mbr_A',
    });
    await domain.messages.append({
      conversationId: conv.id,
      senderType: 'system',
      kind: 'system_event',
      event: 'wiki_ingested',
      internal: true,
      text: 'VISIBLE_MARKER 内部事务',
      at: nextAt(),
    });
    await domain.messages.append({
      conversationId: conv.id,
      senderType: 'system',
      kind: 'system_event',
      event: 'wiki_ingested',
      text: 'VISIBLE_MARKER 内部事件名',
      at: nextAt(),
    });
    const recalled = await appendText(core, {
      conversationId: conv.id,
      text: 'VISIBLE_MARKER 已撤回',
      senderPrincipalId: 'mbr_A',
    });
    await domain.messages.recall(recalled.id);

    const hits = await searchAs(core, 'VISIBLE_MARKER', 'mbr_A');
    expect(hits.map((hit) => hit.messageId)).toEqual([visible.id]);

    await expect(callAs(core, 'messages.search', { query: '   ' }, 'mbr_A')).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    });
    await expect(
      callAs(core, 'messages.search', { query: 'x', limit: 51 }, 'mbr_A'),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  });
});
