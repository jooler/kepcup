import type { Bot, Conversation } from '@kepcup/shared';
import type { EventBus } from './events.js';

type ConversationEvents = { 'conversation.updated': { conversation: Conversation } };

/** A queued delivery: the event name and payload, emitted once it reaches the head. */
interface PendingEmit {
  event: string;
  payload: unknown;
}

/**
 * `conversation.updated` 出核前补上单聊的 `bot` 视图字段。
 *
 * 各发布点（butler 建团队、delegation、openDirect、groups…）发的是原始
 * domain 行，没有 `bot`；renderer 把「单聊无 bot」当作 Bot 已删除而不加入
 * 侧栏——新 Bot 的单聊要刷新后（conversations.list 走 view）才出现。
 * 在总线上统一补，所有发布点与订阅者（RPC 桥、测试）看到的都是同一形状。
 * 已带 `bot`（含显式 null）的负载原样放行；`lookupBot()` 返回 null（域未就绪）
 * 也原样放行。
 *
 * ## DB 访问异步化后的语义（P1C）
 *
 * `bots.get` 变成异步了，没有同步数据源，所以补 `bot` 只能靠一次 `await`：
 *
 * - `emit` 仍是同步函数（返回 void）。**队列空、且这条事件不需要补 bot** 时同步
 *   投递，行为与异步化之前完全一致：非 `conversation.updated`、非单聊、已带
 *   `bot`（含显式 `null`）、`lookupBot()` 为 null。
 * - 需要补 bot 的事件进入一条微任务队列：`bot = await lookup(directBotId)`，然后
 *   投递 `{ ...payload, conversation: { ...conversation, bot } }`。lookup 抛错 /
 *   reject / 返回 `undefined` → 原样投递；返回 `null` → 显式 `bot: null`（与
 *   `conversations.list` 的视图一致）。
 * - **保序**：从有一个补 bot 的事件入队开始，到队列排空为止，同一轮里后续的
 *   **所有** `emit`（任何事件）都排在这条队列后面（FIFO）。否则紧接着同步发出的
 *   `message.created` 会先于 `conversation.updated` 到达 renderer。代价只是这一轮
 *   的事件晚几个微任务投递（同一个宏任务内，不跨 I/O）。
 * - 监听器在排空过程中再 `emit`（重入）→ 入队，由同一条排空循环处理，不死锁。
 *   任何情况下不产生 unhandled rejection；单次 lookup 失败后队列继续排空。
 *
 * 为什么集中在总线层：全仓有二十多个 `conversation.updated` 发布点（分属多个
 * 切片），逐个补 bot 一定会漏，包装总线是唯一不漏的形状。
 */
export function withDirectConversationBots<M extends ConversationEvents>(
  bus: EventBus<M>,
  lookupBot: () => ((botId: string) => Bot | null | Promise<Bot | null>) | null,
): EventBus<M> {
  const emitNow = bus.emit.bind(bus);
  /** Non-null while a bot lookup is out: every emit waits behind it, in order. */
  let queue: PendingEmit[] | null = null;
  /** True while the single drain loop runs (it may sit in an await with an empty queue). */
  let draining = false;

  const deliver = (event: string, payload: unknown): void => {
    emitNow(event as keyof M & string, payload as M[keyof M & string]);
  };

  /** The conversation + bot id of an event that still needs its `bot` field, else null. */
  const botFillOf = (
    event: string,
    payload: unknown,
  ): { conversation: Conversation; botId: string } | null => {
    if (event !== 'conversation.updated') return null;
    const { conversation } = payload as M['conversation.updated'];
    if (conversation.directBotId === null || conversation.bot !== undefined) return null;
    return { conversation, botId: conversation.directBotId };
  };

  /** Emits one queued event, resolving its bot first when it still needs one. */
  const deliverQueued = async (next: PendingEmit): Promise<void> => {
    const fill = botFillOf(next.event, next.payload);
    const lookup = fill === null ? null : lookupBot();
    if (fill === null || lookup === null) {
      deliver(next.event, next.payload);
      return;
    }
    let bot: Bot | null | undefined;
    try {
      bot = await lookup(fill.botId);
    } catch {
      // The lookup failed (a closed database, a broken listener): deliver as emitted.
      bot = undefined;
    }
    if (bot === undefined) {
      deliver(next.event, next.payload);
      return;
    }
    deliver(next.event, {
      ...(next.payload as Record<string, unknown>),
      conversation: { ...fill.conversation, bot },
    });
  };

  /** One drain loop for the whole queue; reentrant emits join it as it runs. */
  const drain = async (): Promise<void> => {
    draining = true;
    try {
      while (queue !== null && queue.length > 0) {
        const next = queue[0]!;
        queue.shift();
        await deliverQueued(next);
      }
    } finally {
      queue = null;
      draining = false;
    }
  };

  return {
    ...bus,
    on: bus.on.bind(bus),
    clear: bus.clear.bind(bus),
    emit(event, payload) {
      if (queue === null) {
        if (botFillOf(event, payload) === null) {
          deliver(event, payload);
          return;
        }
        if (lookupBot() === null) {
          deliver(event, payload);
          return;
        }
        queue = [];
      }
      queue.push({ event, payload });
      // One loop only: a push while it sits in an await is picked up by that loop.
      if (!draining) void drain();
    },
  };
}
