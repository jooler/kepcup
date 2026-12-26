import { messagePreviewText, type Conversation, type Message } from '@kepcup/shared';
import { core } from '$lib/rpc/client.svelte';
import { sortBotPairs, type BotPairItem } from '../features/bot-pairs/bot-pairs-view';

interface BotPairWireItem {
  conversation: Conversation;
  activeDelegationCount: number;
}

/**
 * Bot↔Bot 持久配对会话（D157）的渲染端 store：左栏「Bot 对话」分组的数据源。
 *
 * - 初次 / 重连后经 `conversations.listPairs` 拉取（服务端已按 owner 过滤并按
 *   最近活动倒序）；失败保持当前列表。
 * - `message.created` 命中已知配对会话时就地更新预览（不再重拉全表）。
 * - `conversation.updated`（新配对会话建立 / 元数据变化）与 `delegation.updated`
 *   （进行中委托数变化）合并去抖后重拉。
 * - `openConversationId` 是主区详情覆盖层的开关（ChatsArea 渲染 BotPairView），
 *   与委派详情互斥由调用方 / chat.select 关闭。
 */
export class BotPairsState {
  pairs = $state<BotPairItem[]>([]);
  /** 当前打开的配对会话 id（null = 关闭详情覆盖层）。 */
  openConversationId = $state<string | null>(null);
  #started = false;
  #pulling: Promise<void> | null = null;
  #refreshTimer: ReturnType<typeof setTimeout> | null = null;

  start(): void {
    if (this.#started) return;
    this.#started = true;
    core.onEvent('message.created', (payload) => {
      const data = payload as { conversationId?: string; message?: Message };
      if (data.conversationId === undefined || data.message === undefined) return;
      if (!this.pairs.some((item) => item.conversation.id === data.conversationId)) return;
      this.#applyIncoming(data.conversationId, data.message);
    });
    core.onEvent('message.updated', (payload) => {
      const data = payload as { conversationId?: string };
      if (data.conversationId === undefined) return;
      if (!this.pairs.some((item) => item.conversation.id === data.conversationId)) return;
      this.#scheduleRefresh();
    });
    core.onEvent('conversation.updated', (payload) => {
      const conversation = (payload as { conversation?: Conversation }).conversation;
      if (conversation?.type !== 'bot_direct' || conversation.pairKey == null) return;
      const existing = this.pairs.find((item) => item.conversation.id === conversation.id);
      if (existing === undefined) {
        this.#scheduleRefresh();
        return;
      }
      this.pairs = sortBotPairs(
        this.pairs.map((item) =>
          item.conversation.id === conversation.id
            ? { ...item, conversation: { ...item.conversation, ...conversation } }
            : item,
        ),
      );
    });
    core.onEvent('delegation.updated', () => {
      this.#scheduleRefresh();
    });
    if (typeof core.onConnected === 'function') {
      core.onConnected(() => void this.refresh());
    }
    void this.refresh();
  }

  #applyIncoming(conversationId: string, message: Message): void {
    const preview = messagePreviewText(message);
    if (preview === null) return;
    const next = this.pairs.map((item) => {
      if (item.conversation.id !== conversationId) return item;
      return {
        ...item,
        conversation: {
          ...item.conversation,
          lastMessageText: preview,
          lastPreviewSeq: message.seq,
          lastMessageAt: Math.max(item.conversation.lastMessageAt ?? 0, message.createdAt ?? 0),
          lastSeq: Math.max(item.conversation.lastSeq ?? 0, message.seq ?? 0),
        },
      };
    });
    this.pairs = sortBotPairs(next);
  }

  #scheduleRefresh(): void {
    if (this.#refreshTimer !== null) return;
    this.#refreshTimer = setTimeout(() => {
      this.#refreshTimer = null;
      void this.refresh();
    }, 150);
  }

  /** 拉取配对会话列表；并发触发共享同一次在途拉取。 */
  refresh(): Promise<void> {
    if (this.#pulling !== null) return this.#pulling;
    const pulling = this.#pull().finally(() => {
      if (this.#pulling === pulling) this.#pulling = null;
    });
    this.#pulling = pulling;
    return pulling;
  }

  async #pull(): Promise<void> {
    try {
      const result = (await core.call('conversations.listPairs')) as {
        conversations: BotPairWireItem[];
      };
      this.pairs = sortBotPairs(
        result.conversations.map((entry) => ({
          conversation: entry.conversation,
          activeDelegationCount: entry.activeDelegationCount,
        })),
      );
    } catch {
      // Keep current list: reconnect / next event refreshes again.
    }
  }

  open(conversationId: string): void {
    this.openConversationId = conversationId;
  }

  close(): void {
    this.openConversationId = null;
  }
}

export const botPairs = new BotPairsState();
