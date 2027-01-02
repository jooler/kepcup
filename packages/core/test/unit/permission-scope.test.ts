import { describe, expect, it } from 'vitest';
import type { Delegation } from '@kepcup/shared';

import {
  createDelegatorPermissionResolver,
  createPermissionScopeResolver,
  type DelegatorPermissionDeps,
  type PermissionScopeConversations,
} from '../../src/permissions/scope.js';

type ConversationRow = Awaited<ReturnType<PermissionScopeConversations['get']>>;

function conversationsFake(
  rows: Record<string, ConversationRow>,
  directs: Record<
    string,
    Array<{ id: string; ownerPrincipalId?: string | null; readOnly?: boolean }>
  > = {},
): PermissionScopeConversations {
  return {
    get: async (id: string) => rows[id] ?? null,
    listDirectByBot: async (botId: string) => directs[botId] ?? [],
  };
}

const delegation = (over: Partial<Delegation>): Delegation =>
  ({
    id: 'dlg_1',
    fromBotId: 'bot_a',
    toBotId: 'bot_b',
    fromConversationId: 'conv_a',
    toConversationId: 'conv_b',
    exchangeConversationId: 'conv_pair',
    fromRunId: 'run_a',
    runId: 'run_b',
    remoteDirection: null,
    ...over,
  }) as Delegation;

describe('createPermissionScopeResolver', () => {
  it('climbs a chain: pair -> delegation origin -> direct chat', async () => {
    const conversations = conversationsFake({
      conv_pair: { id: 'conv_pair', type: 'bot_direct', ownerPrincipalId: null },
      conv_a: { id: 'conv_a', type: 'direct', ownerPrincipalId: null },
    });
    const resolve = createPermissionScopeResolver({
      conversations,
      runs: { get: async () => null },
      delegations: { anyByRun: async () => delegation({}), byTaskId: async () => null },
    });
    await expect(resolve('conv_pair', { runId: 'run_b', botId: 'bot_b' })).resolves.toBe('conv_a');
  });

  it('inbound remote delegation inherits the local executing chat (toConversationId)', async () => {
    const conversations = conversationsFake({
      conv_pair: { id: 'conv_pair', type: 'bot_direct', ownerPrincipalId: null },
      conv_b: { id: 'conv_b', type: 'direct', ownerPrincipalId: null },
    });
    const resolve = createPermissionScopeResolver({
      conversations,
      runs: { get: async () => null },
      delegations: {
        anyByRun: async () =>
          delegation({ remoteDirection: 'inbound', fromConversationId: 'remote_conv' }),
        byTaskId: async () => null,
      },
    });
    await expect(resolve('conv_pair', { runId: 'run_b', botId: 'bot_b' })).resolves.toBe('conv_b');
  });

  it('D157 fallback: a bot_direct run with no delegation inherits the executing Bot own direct chat', async () => {
    const conversations = conversationsFake(
      { conv_pair: { id: 'conv_pair', type: 'bot_direct', ownerPrincipalId: null } },
      {
        bot_b: [
          { id: 'conv_b_other', ownerPrincipalId: 'user_x' },
          { id: 'conv_b', ownerPrincipalId: null },
        ],
      },
    );
    const resolve = createPermissionScopeResolver({
      conversations,
      runs: { get: async () => null },
      delegations: { anyByRun: async () => null, byTaskId: async () => null },
    });
    // bot_chat wake / task started inside the pair: no delegation, B's own chat decides.
    await expect(resolve('conv_pair', { runId: 'run_chat', botId: 'bot_b' })).resolves.toBe(
      'conv_b',
    );
  });

  it('D157 fallback keeps the owner bucket and skips read-only chats', async () => {
    const conversations = conversationsFake(
      { conv_pair: { id: 'conv_pair', type: 'bot_direct', ownerPrincipalId: 'user_x' } },
      {
        bot_b: [
          { id: 'conv_b_single', ownerPrincipalId: null },
          { id: 'conv_b_closed', ownerPrincipalId: 'user_x', readOnly: true },
          { id: 'conv_b_owned', ownerPrincipalId: 'user_x' },
        ],
      },
    );
    const resolve = createPermissionScopeResolver({
      conversations,
      runs: { get: async () => null },
      delegations: { anyByRun: async () => null, byTaskId: async () => null },
    });
    await expect(resolve('conv_pair', { runId: 'run_chat', botId: 'bot_b' })).resolves.toBe(
      'conv_b_owned',
    );
  });

  it('without a botId (context-free read from the UI) or without a direct chat the pair stays itself', async () => {
    const conversations = conversationsFake(
      { conv_pair: { id: 'conv_pair', type: 'bot_direct', ownerPrincipalId: null } },
      { bot_b: [] },
    );
    const resolve = createPermissionScopeResolver({
      conversations,
      runs: { get: async () => null },
      delegations: { anyByRun: async () => null, byTaskId: async () => null },
    });
    await expect(resolve('conv_pair')).resolves.toBe('conv_pair');
    await expect(resolve('conv_pair', { runId: 'run_chat', botId: 'bot_b' })).resolves.toBe(
      'conv_pair',
    );
  });

  it('board-card chats inherit from their project conversation', async () => {
    const conversations = conversationsFake({
      conv_card: { id: 'conv_card', type: 'card', parentProjectId: 'conv_project' },
      conv_project: { id: 'conv_project', type: 'project' },
    });
    const resolve = createPermissionScopeResolver({
      conversations,
      runs: { get: async () => null },
      delegations: { anyByRun: async () => null, byTaskId: async () => null },
    });
    await expect(resolve('conv_card')).resolves.toBe('conv_project');
  });

  it('climbed bot_direct hop with no delegation resolves the delegator bot own direct chat', async () => {
    const conversations = conversationsFake(
      {
        conv_pair_bc: { id: 'conv_pair_bc', type: 'bot_direct', ownerPrincipalId: null },
        conv_pair_ab: { id: 'conv_pair_ab', type: 'bot_direct', ownerPrincipalId: null },
        conv_b: { id: 'conv_b', type: 'direct', ownerPrincipalId: null },
      },
      {
        bot_b: [{ id: 'conv_b', ownerPrincipalId: null }],
        bot_c: [{ id: 'conv_c', ownerPrincipalId: null }],
      },
    );
    const resolve = createPermissionScopeResolver({
      conversations,
      runs: {
        get: async (id) =>
          id === 'run_b' ? { id: 'run_b', originRunId: null } : { id, originRunId: null },
      },
      delegations: {
        anyByRun: async (id) =>
          id === 'run_c'
            ? delegation({
                fromBotId: 'bot_b',
                toBotId: 'bot_c',
                fromConversationId: 'conv_pair_ab',
                fromRunId: 'run_b',
                runId: 'run_c',
              })
            : null,
        byTaskId: async () => null,
      },
    });
    // 第二跳落回 bot_direct 且没有委派行：用发起方 bot_b 自己的私聊，而不是最初执行方 bot_c 的。
    await expect(resolve('conv_pair_bc', { runId: 'run_c', botId: 'bot_c' })).resolves.toBe(
      'conv_b',
    );
  });

  it('climbed chain with no resolvable run id stops at the pair conversation (manual) instead of guessing a bot chat', async () => {
    const conversations = conversationsFake(
      {
        conv_pair_bc: { id: 'conv_pair_bc', type: 'bot_direct', ownerPrincipalId: null },
        conv_pair_ab: { id: 'conv_pair_ab', type: 'bot_direct', ownerPrincipalId: null },
      },
      {
        bot_b: [{ id: 'conv_b', ownerPrincipalId: null }],
        bot_c: [{ id: 'conv_c', ownerPrincipalId: null }],
      },
    );
    const resolve = createPermissionScopeResolver({
      conversations,
      runs: { get: async () => null },
      delegations: {
        // 历史委派行没有 from_run_id：爬升到第二个 bot_direct 后 runId 为 null。
        anyByRun: async (id) =>
          id === 'run_c'
            ? delegation({
                fromBotId: 'bot_b',
                toBotId: 'bot_c',
                fromConversationId: 'conv_pair_ab',
                fromRunId: null,
                runId: 'run_c',
              })
            : null,
        byTaskId: async () => null,
      },
    });
    await expect(resolve('conv_pair_bc', { runId: 'run_c', botId: 'bot_c' })).resolves.toBe(
      'conv_pair_ab',
    );
  });

  it('a direct chat is its own scope', async () => {
    const conversations = conversationsFake({
      conv_direct: { id: 'conv_direct', type: 'direct', ownerPrincipalId: null },
    });
    const resolve = createPermissionScopeResolver({
      conversations,
      runs: { get: async () => null },
      delegations: { anyByRun: async () => null, byTaskId: async () => null },
    });
    await expect(resolve('conv_direct', { runId: 'run_1', botId: 'bot_a' })).resolves.toBe(
      'conv_direct',
    );
  });
});

describe('createDelegatorPermissionResolver（委托第二轮机：发起方档位）', () => {
  function deps(
    over: Partial<DelegatorPermissionDeps> & {
      rows?: Record<
        string,
        Awaited<ReturnType<PermissionScopeConversations['get']>> & {
          fromBotId?: string | null;
          toBotId?: string | null;
          pairKey?: string | null;
        }
      >;
    } = {},
  ): DelegatorPermissionDeps {
    const rows = over.rows ?? {};
    const conversations = {
      get: async (id: string) => rows[id] ?? null,
      listDirectByBot: async (botId: string) =>
        botId === 'bot_a' ? [{ id: 'conv_a', ownerPrincipalId: null }] : [],
    };
    return {
      conversations,
      runs: { get: async () => null },
      messages: { getById: async () => null },
      delegations: { anyByRun: async () => null, byTaskId: async () => null },
      permissionMode: {
        effective: async (id) => ({
          mode: id === 'conv_a' ? ('bypass' as const) : ('manual' as const),
        }),
      },
      ...over,
    };
  }

  const fromPeerTrigger = {
    runs: {
      get: async () => ({
        id: 'run_chat',
        originRunId: null,
        triggerReason: 'bot_chat',
        triggerMessageIds: ['msg_from_a'],
      }),
    },
    messages: {
      getById: async (id: string) =>
        id === 'msg_from_a'
          ? { conversationId: 'conv_pair', senderType: 'bot', senderBotId: 'bot_a' }
          : null,
    },
  };

  it('配对会话里无委派行的 bot_chat 轮（对端消息触发）：发起方 = 另一方 Bot，取其私聊档位', async () => {
    const resolve = createDelegatorPermissionResolver(
      deps({
        rows: {
          conv_pair: {
            id: 'conv_pair',
            type: 'bot_direct',
            fromBotId: 'bot_a',
            toBotId: 'bot_b',
            pairKey: 'owner:|bot_a:bot_b',
            ownerPrincipalId: null,
          },
        },
        ...fromPeerTrigger,
      }),
    );
    // 执行方是 bot_b → 发起方（另一方）是 bot_a，其私聊 conv_a 为 bypass。
    await expect(
      resolve({ runId: 'run_chat', botId: 'bot_b', conversationId: 'conv_pair' }),
    ).resolves.toEqual({ mode: 'bypass', botId: 'bot_a' });
    // 执行方是 bot_a 时对端 bot_b 无私聊 → null（维持原流程）。
    await expect(
      resolve({ runId: 'run_chat', botId: 'bot_a', conversationId: 'conv_pair' }),
    ).resolves.toBeNull();
  });

  it('M1 方向判定：B 自行 start_task 产生的任务（触发消息不含对端消息）不继承 A 的 bypass', async () => {
    const resolve = createDelegatorPermissionResolver(
      deps({
        rows: {
          conv_pair: {
            id: 'conv_pair',
            type: 'bot_direct',
            fromBotId: 'bot_a',
            toBotId: 'bot_b',
            pairKey: 'owner:|bot_a:bot_b',
            ownerPrincipalId: null,
          },
        },
        runs: {
          get: async () => ({
            id: 'run_self_task',
            originRunId: 'run_chat',
            triggerReason: null,
            triggerMessageIds: [],
          }),
        },
        messages: fromPeerTrigger.messages,
      }),
    );
    // 配对会话 + 无委派行 + 对端是 bypass，但任务不是对端消息触发的 → null。
    await expect(
      resolve({ runId: 'run_self_task', botId: 'bot_b', conversationId: 'conv_pair' }),
    ).resolves.toBeNull();
  });

  it('M1 方向判定：触发消息来自执行方自己（不是对端）时不认对端为发起方', async () => {
    const resolve = createDelegatorPermissionResolver(
      deps({
        rows: {
          conv_pair: {
            id: 'conv_pair',
            type: 'bot_direct',
            fromBotId: 'bot_a',
            toBotId: 'bot_b',
            pairKey: 'owner:|bot_a:bot_b',
          },
        },
        runs: {
          get: async () => ({
            id: 'run_self',
            originRunId: null,
            triggerReason: 'bot_chat',
            triggerMessageIds: ['msg_from_b'],
          }),
        },
        messages: {
          getById: async () => ({
            conversationId: 'conv_pair',
            senderType: 'bot',
            senderBotId: 'bot_b',
          }),
        },
      }),
    );
    await expect(
      resolve({ runId: 'run_self', botId: 'bot_b', conversationId: 'conv_pair' }),
    ).resolves.toBeNull();
  });

  it('按对端消息派生的任务（source 引用对端消息）仍走第二轮机', async () => {
    const resolve = createDelegatorPermissionResolver(
      deps({
        rows: {
          conv_pair: {
            id: 'conv_pair',
            type: 'bot_direct',
            fromBotId: 'bot_a',
            toBotId: 'bot_b',
            pairKey: 'owner:|bot_a:bot_b',
          },
        },
        runs: {
          get: async () => ({
            id: 'run_derived',
            originRunId: 'run_chat',
            triggerReason: null,
            triggerMessageIds: ['msg_from_a'],
          }),
        },
        messages: fromPeerTrigger.messages,
      }),
    );
    await expect(
      resolve({ runId: 'run_derived', botId: 'bot_b', conversationId: 'conv_pair' }),
    ).resolves.toEqual({ mode: 'bypass', botId: 'bot_a' });
  });

  it('有委派行的 run 不重复走第二轮机（resolveScope 已按发起对话继承）', async () => {
    const resolve = createDelegatorPermissionResolver(
      deps({
        rows: {
          conv_pair: {
            id: 'conv_pair',
            type: 'bot_direct',
            fromBotId: 'bot_a',
            toBotId: 'bot_b',
            pairKey: 'owner:|bot_a:bot_b',
          },
        },
        delegations: { anyByRun: async () => delegation({}), byTaskId: async () => null },
      }),
    );
    await expect(
      resolve({ runId: 'run_b', botId: 'bot_b', conversationId: 'conv_pair' }),
    ).resolves.toBeNull();
  });

  it('远端 / 隐藏配对会话、非 bot_direct 会话、对方为手动档都返回 null', async () => {
    const remote = createDelegatorPermissionResolver(
      deps({
        rows: {
          conv_pair: {
            id: 'conv_pair',
            type: 'bot_direct',
            fromBotId: 'bot_a',
            toBotId: 'bot_b',
            pairKey: 'owner:|bot_a:bot_b|remote:abc',
          },
        },
      }),
    );
    await expect(
      remote({ runId: 'run_chat', botId: 'bot_b', conversationId: 'conv_pair' }),
    ).resolves.toBeNull();

    const direct = createDelegatorPermissionResolver(
      deps({ rows: { conv_a: { id: 'conv_a', type: 'direct' } } }),
    );
    await expect(
      direct({ runId: 'run_1', botId: 'bot_b', conversationId: 'conv_a' }),
    ).resolves.toBeNull();

    const manual = createDelegatorPermissionResolver(
      deps({
        rows: {
          conv_pair: {
            id: 'conv_pair',
            type: 'bot_direct',
            fromBotId: 'bot_a',
            toBotId: 'bot_b',
            pairKey: 'owner:|bot_a:bot_b',
          },
        },
        ...fromPeerTrigger,
        permissionMode: { effective: async () => ({ mode: 'manual' as const }) },
      }),
    );
    await expect(
      manual({ runId: 'run_chat', botId: 'bot_b', conversationId: 'conv_pair' }),
    ).resolves.toBeNull();

    const auto = createDelegatorPermissionResolver(
      deps({
        rows: {
          conv_pair: {
            id: 'conv_pair',
            type: 'bot_direct',
            fromBotId: 'bot_a',
            toBotId: 'bot_b',
            pairKey: 'owner:|bot_a:bot_b',
          },
        },
        ...fromPeerTrigger,
        permissionMode: { effective: async () => ({ mode: 'auto' as const }) },
      }),
    );
    await expect(
      auto({ runId: 'run_chat', botId: 'bot_b', conversationId: 'conv_pair' }),
    ).resolves.toBeNull();
  });
});
