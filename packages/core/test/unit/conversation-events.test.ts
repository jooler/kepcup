import { describe, expect, it } from 'vitest';
import type { Bot, Conversation } from '@kepcup/shared';
import { createEventBus } from '../../src/infra/events.js';
import { withDirectConversationBots } from '../../src/infra/conversation-events.js';

/**
 * conversation.updated 出核前补单聊 bot：renderer 把「单聊无 bot」当作 Bot
 * 已删除而不加入左栏，原始 domain 行直接推出去时新 Bot 要刷新才可见。
 *
 * DB 访问异步化后 `bots.get` 是异步的：补 bot 的事件进微任务队列，队列空且
 * 不需要补 bot 时仍同步投递；队列排空期间所有事件按 FIFO 保序。
 */

type Events = {
  'conversation.updated': { conversation: Conversation };
  'other.event': { value: number };
};

function conversation(overrides: Partial<Conversation> = {}): Conversation {
  return {
    id: 'conv_1',
    type: 'direct',
    title: null,
    directBotId: 'bot_1',
    workdirId: null,
    readOnly: false,
    summary: null,
    summaryUptoSeq: 0,
    lastSeq: 0,
    lastReadSeq: 0,
    lastMessageAt: null,
    createdAt: 1,
    ...overrides,
  } as Conversation;
}

const BOT = { id: 'bot_1', name: '写手', status: 'active' } as Bot;

function setup(lookup: ((id: string) => Bot | null | Promise<Bot | null>) | null) {
  const bus = withDirectConversationBots(createEventBus<Events>(), () => lookup);
  const seen: Conversation[] = [];
  bus.on('conversation.updated', ({ conversation: c }) => seen.push(c));
  return { bus, seen };
}

/** Lets every queued microtask (the lookup await chain) run. */
async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('withDirectConversationBots', () => {
  it('单聊原始行：异步补上 bot', async () => {
    const { bus, seen } = setup(async (id) => (id === 'bot_1' ? BOT : null));
    bus.emit('conversation.updated', { conversation: conversation() });
    // `bots.get` is async now: the lookup is out, nothing has been delivered yet.
    expect(seen).toHaveLength(0);
    await flush();
    expect(seen[0]?.bot).toEqual(BOT);
  });

  it('Bot 查不到：显式 null（与 conversations.list 视图一致）', async () => {
    const { bus, seen } = setup(async () => null);
    bus.emit('conversation.updated', { conversation: conversation() });
    await flush();
    expect(seen[0]?.bot).toBeNull();
  });

  it('已带 bot（含 null）、群聊、域未就绪：同步原样放行', () => {
    const other = { ...BOT, name: '别的' } as Bot;
    const { bus, seen } = setup(async () => BOT);
    bus.emit('conversation.updated', { conversation: conversation({ bot: other }) });
    bus.emit('conversation.updated', { conversation: conversation({ bot: null }) });
    bus.emit('conversation.updated', {
      conversation: conversation({ type: 'project', directBotId: null }),
    });
    // Nothing to look up: delivered in the same turn, before any await.
    expect(seen.map((c) => c.bot)).toEqual([other, null, undefined]);

    const locked = setup(null);
    locked.bus.emit('conversation.updated', { conversation: conversation() });
    expect(locked.seen[0]?.bot).toBeUndefined();
  });

  it('lookup 抛错 / reject：原样投递，队列继续工作', async () => {
    const thrown = setup(() => {
      throw new Error('database closed');
    });
    thrown.bus.emit('conversation.updated', { conversation: conversation() });
    await flush();
    expect(thrown.seen[0]?.bot).toBeUndefined();

    const rejecting = setup(async () => {
      throw new Error('database closed');
    });
    rejecting.bus.emit('conversation.updated', { conversation: conversation() });
    await flush();
    expect(rejecting.seen[0]?.bot).toBeUndefined();

    // The failed lookup must not stop the queue: the next event still resolves its bot.
    const flaky = setup(async (id) => {
      if (id === 'bot_1') throw new Error('database closed');
      return BOT;
    });
    flaky.bus.emit('conversation.updated', { conversation: conversation() });
    flaky.bus.emit('conversation.updated', {
      conversation: conversation({ id: 'conv_2', directBotId: 'bot_2' }),
    });
    await flush();
    expect(flaky.seen.map((c) => c.bot)).toEqual([undefined, BOT]);
  });

  it('补 bot 的事件之后的其它事件：顺序不变', async () => {
    const { bus, seen } = setup(async () => BOT);
    const values: number[] = [];
    bus.on('other.event', ({ value }) => values.push(value));
    bus.emit('conversation.updated', { conversation: conversation() });
    bus.emit('other.event', { value: 1 });
    bus.emit('conversation.updated', { conversation: conversation({ id: 'conv_2' }) });
    bus.emit('other.event', { value: 2 });
    // Everything waits behind the pending lookup — in order.
    expect(seen).toHaveLength(0);
    expect(values).toEqual([]);
    await flush();
    expect(seen.map((c) => c.id)).toEqual(['conv_1', 'conv_2']);
    expect(values).toEqual([1, 2]);
  });

  it('多个补 bot 的事件：FIFO', async () => {
    const { bus, seen } = setup(async (id) => (id === 'bot_2' ? null : BOT));
    bus.emit('conversation.updated', { conversation: conversation() });
    bus.emit('conversation.updated', { conversation: conversation({ id: 'conv_2' }) });
    bus.emit('conversation.updated', {
      conversation: conversation({ id: 'conv_3', directBotId: 'bot_2' }),
    });
    await flush();
    expect(seen.map((c) => c.id)).toEqual(['conv_1', 'conv_2', 'conv_3']);
    expect(seen.map((c) => c.bot)).toEqual([BOT, BOT, null]);
  });

  it('监听器在排空过程中再 emit：入队，不死锁', async () => {
    const { bus, seen } = setup(async () => BOT);
    const values: number[] = [];
    bus.on('other.event', ({ value }) => values.push(value));
    bus.on('conversation.updated', ({ conversation: c }) => {
      if (c.id === 'conv_1') bus.emit('other.event', { value: 7 });
    });
    bus.emit('conversation.updated', { conversation: conversation() });
    await flush();
    expect(seen[0]?.bot).toEqual(BOT);
    expect(values).toEqual([7]);
  });

  it('其它事件与 on/clear 不受影响', () => {
    const { bus } = setup(async () => BOT);
    const values: number[] = [];
    const off = bus.on('other.event', ({ value }) => values.push(value));
    bus.emit('other.event', { value: 1 });
    off();
    bus.emit('other.event', { value: 2 });
    bus.on('other.event', ({ value }) => values.push(value));
    bus.clear();
    bus.emit('other.event', { value: 3 });
    expect(values).toEqual([1]);
  });
});
