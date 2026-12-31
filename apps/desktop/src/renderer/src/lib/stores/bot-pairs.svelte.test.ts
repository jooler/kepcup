import { flushSync } from 'svelte';
import type { Conversation, Message } from '@kepcup/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Bot↔Bot 持久配对会话渲染端 store（D157）：listPairs 拉取、按活动排序、
 * message.created 就地更新预览、conversation.updated / delegation.updated
 * 去抖重拉、open/close 开关。真实 Svelte 响应式运行时（desktop-svelte）。
 */

const calls: Array<{ method: string; params: unknown }> = [];
const handlers = new Map<string, Set<(payload: unknown) => void>>();
let listResult: Array<{ conversation: Conversation; activeDelegationCount: number }> = [];

vi.mock('$lib/rpc/client.svelte', () => ({
  core: {
    coreStatus: null,
    onEvent: (event: string, handler: (payload: unknown) => void) => {
      const set = handlers.get(event) ?? new Set();
      set.add(handler);
      handlers.set(event, set);
      return () => set.delete(handler);
    },
    call: async (method: string, params?: unknown) => {
      calls.push({ method, params });
      if (method === 'conversations.listPairs') {
        return { conversations: listResult };
      }
      return {};
    },
  },
}));

const { botPairs } = await import('./bot-pairs.svelte');

function conversation(id: string, overrides: Partial<Conversation> = {}): Conversation {
  return {
    id,
    type: 'bot_direct',
    title: null,
    directBotId: null,
    leadBotId: null,
    parentProjectId: null,
    cardTodoId: null,
    fromBotId: 'bot_a',
    toBotId: 'bot_b',
    pairKey: 'owner:|bot_a:bot_b',
    workdirId: null,
    readOnly: false,
    archivedAt: null,
    summary: null,
    summaryUptoSeq: 0,
    lastSeq: 0,
    lastReadSeq: 0,
    lastMessageAt: null,
    createdAt: 1,
    ...overrides,
  } as Conversation;
}

function botMessage(conversationId: string, text: string, seq: number, at: number): Message {
  return {
    id: `msg_${seq}`,
    conversationId,
    senderType: 'bot',
    senderBotId: 'bot_a',
    kind: 'text',
    status: 'sent',
    seq,
    runId: null,
    replyTo: null,
    batchId: null,
    taskId: null,
    mentions: [],
    attachments: [],
    createdAt: at,
    message: undefined,
    content: { text },
  } as unknown as Message;
}

const emit = (event: string, payload: unknown): void => {
  for (const handler of handlers.get(event) ?? []) handler(payload);
};

beforeEach(() => {
  calls.length = 0;
  listResult = [];
  botPairs.pairs = [];
  botPairs.openConversationId = null;
  botPairs.setActive(true);
});

describe('botPairs store（Bot 对话分组数据）', () => {
  it('refresh 拉取 listPairs 并按最近活动倒序', async () => {
    listResult = [
      { conversation: conversation('conv_old', { lastMessageAt: 100 }), activeDelegationCount: 0 },
      { conversation: conversation('conv_new', { lastMessageAt: 300 }), activeDelegationCount: 2 },
    ];
    await botPairs.refresh();
    expect(calls.filter((call) => call.method === 'conversations.listPairs')).toHaveLength(1);
    expect(botPairs.pairs.map((item) => item.conversation.id)).toEqual(['conv_new', 'conv_old']);
    expect(botPairs.pairs[0]?.activeDelegationCount).toBe(2);
  });

  it('start 订阅事件：message.created 命中配对会话时更新预览并重排', async () => {
    listResult = [
      { conversation: conversation('conv_old', { lastMessageAt: 100 }), activeDelegationCount: 0 },
      { conversation: conversation('conv_new', { lastMessageAt: 300 }), activeDelegationCount: 0 },
    ];
    botPairs.start();
    await botPairs.refresh();
    emit('message.created', {
      conversationId: 'conv_old',
      message: botMessage('conv_old', '旧会话的新消息', 5, 400),
    });
    flushSync();
    expect(botPairs.pairs.map((item) => item.conversation.id)).toEqual(['conv_old', 'conv_new']);
    expect(botPairs.pairs[0]?.conversation.lastMessageText).toBe('旧会话的新消息');
    expect(botPairs.pairs[0]?.conversation.lastMessageAt).toBe(400);
    // 非配对会话的消息不触发更新
    emit('message.created', {
      conversationId: 'conv_other',
      message: botMessage('conv_other', '无关消息', 1, 500),
    });
    flushSync();
    expect(botPairs.pairs.some((item) => item.conversation.lastMessageText === '无关消息')).toBe(
      false,
    );
  });

  it('delegation.updated 去抖后重拉（更新进行中委托数）', async () => {
    botPairs.start();
    await botPairs.refresh();
    calls.length = 0;
    listResult = [
      { conversation: conversation('conv_1', { lastMessageAt: 100 }), activeDelegationCount: 3 },
    ];
    emit('delegation.updated', { delegation: {} });
    await new Promise((resolve) => setTimeout(resolve, 220));
    expect(calls.filter((call) => call.method === 'conversations.listPairs')).toHaveLength(1);
    expect(botPairs.pairs[0]?.activeDelegationCount).toBe(3);
  });

  it('conversation.updated 命中已知配对时合并元数据；新配对去抖重拉', async () => {
    listResult = [
      { conversation: conversation('conv_1', { lastMessageAt: 100 }), activeDelegationCount: 0 },
    ];
    botPairs.start();
    await botPairs.refresh();
    emit('conversation.updated', {
      conversation: conversation('conv_1', { lastMessageAt: 900, lastSeq: 9 }),
    });
    flushSync();
    expect(botPairs.pairs[0]?.conversation.lastMessageAt).toBe(900);
    // 普通会话的 conversation.updated 被忽略
    calls.length = 0;
    emit('conversation.updated', {
      conversation: { ...conversation('conv_direct'), type: 'direct', pairKey: null },
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(calls.filter((call) => call.method === 'conversations.listPairs')).toHaveLength(0);

    // 新配对会话 → 去抖重拉
    listResult = [
      {
        conversation: conversation('conv_2', { lastMessageAt: 1000 }),
        activeDelegationCount: 0,
      },
    ];
    emit('conversation.updated', { conversation: conversation('conv_2') });
    await new Promise((resolve) => setTimeout(resolve, 220));
    expect(botPairs.pairs.map((item) => item.conversation.id)).toEqual(['conv_2']);
  });

  it('setActive(false) 后 refresh 与事件重拉跳过；重新激活并刷新可恢复', async () => {
    botPairs.start();
    botPairs.setActive(false);
    calls.length = 0;
    listResult = [
      { conversation: conversation('conv_off', { lastMessageAt: 100 }), activeDelegationCount: 0 },
    ];
    await botPairs.refresh();
    emit('delegation.updated', { delegation: {} });
    await new Promise((resolve) => setTimeout(resolve, 220));
    expect(calls.filter((call) => call.method === 'conversations.listPairs')).toHaveLength(0);

    botPairs.setActive(true);
    await botPairs.refresh();
    expect(calls.filter((call) => call.method === 'conversations.listPairs')).toHaveLength(1);
    expect(botPairs.pairs.map((item) => item.conversation.id)).toEqual(['conv_off']);
  });

  it('未激活（左栏分组隐藏）时跳过拉取，force=true 仍可拉取（全局搜索用）', async () => {
    listResult = [{ conversation: conversation('conv_force'), activeDelegationCount: 0 }];
    botPairs.setActive(false);
    await botPairs.refresh();
    expect(calls.filter((call) => call.method === 'conversations.listPairs')).toHaveLength(0);
    await botPairs.refresh(true);
    expect(calls.filter((call) => call.method === 'conversations.listPairs')).toHaveLength(1);
    expect(botPairs.pairs.map((item) => item.conversation.id)).toEqual(['conv_force']);
    // force 不会改写激活态，左栏分组仍保持隐藏。
    botPairs.setActive(false);
    calls.length = 0;
    await botPairs.refresh();
    expect(calls.filter((call) => call.method === 'conversations.listPairs')).toHaveLength(0);
  });

  it('open / close 控制详情覆盖层开关', () => {
    botPairs.open('conv_1');
    expect(botPairs.openConversationId).toBe('conv_1');
    botPairs.close();
    expect(botPairs.openConversationId).toBeNull();
  });

  it('跨实例委派隐藏配对会话（pair_key 带 |remote:）不进列表且不触发事件重拉', async () => {
    listResult = [
      {
        conversation: conversation('conv_remote', {
          pairKey: 'owner:|bot_a:bot_b|remote:inbound:hash1',
        }),
        activeDelegationCount: 0,
      },
      { conversation: conversation('conv_local'), activeDelegationCount: 0 },
    ];
    botPairs.start();
    await botPairs.refresh();
    expect(botPairs.pairs.map((item) => item.conversation.id)).toEqual(['conv_local']);
    calls.length = 0;
    emit('conversation.updated', {
      conversation: conversation('conv_remote2', {
        pairKey: 'owner:|bot_a:bot_b|remote:inbound:hash1',
      }),
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(calls.filter((call) => call.method === 'conversations.listPairs')).toHaveLength(0);
  });
});
