import { messagePreviewText, type Conversation, type Message } from '@kepcup/shared';
import { releaseFocusBeforeHide, restoreFocusAfterOverlay } from '$lib/focus-release';
import { core } from '$lib/rpc/client.svelte';
import { sortBotPairs, type BotPairItem } from '../features/bot-pairs/bot-pairs-view';

interface BotPairWireItem {
  conversation: Conversation;
  activeDelegationCount: number;
}

/**
 * 跨实例委派（反向入站）的隐藏配对会话在 pair_key 上带 `|remote:` 作用域
 * 后缀（core `pairConversationKey`）：属于系统内部执行，不出现在「Bot 对话」
 * 列表与详情入口。core 的 `conversations.listPairs` 已排除，这里对事件 / 拉取
 * 双路径再做一层防御。
 */
function isRemoteScopedPair(conversation: Pick<Conversation, 'pairKey'>): boolean {
  return (conversation.pairKey ?? '').includes('|remote:');
}

/**
 * Bot↔Bot 持久配对会话（D157）的渲染端 store：数据源 `conversations.listPairs`。
 * 2026-12-27 起左栏不再展示「Bot 对话」分组（用户不需要主动查看 Bot 间对话），
 * 该 store 仅保留给按需的配对会话详情入口使用。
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
  /** 打开前持有焦点的元素（下层马上会被 inert + aria-hidden，已先移走），返回时归还。 */
  #focusReturn: HTMLElement | null = null;
  #started = false;
  #pulling: Promise<void> | null = null;
  #refreshTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * 是否处于活跃状态。左栏「Bot 对话」分组默认隐藏（设置 `showBotPairs` 关闭），
   * 关闭时由 AppSidebar 调 `setActive(false)`：已建立的事件订阅不再触发重拉，
   * `refresh()` 也直接跳过，避免后台发无谓请求；打开时再 `setActive(true)` 并刷新。
   * 默认 true（单测与按需打开分组时不必显式开启）。
   */
  #active = true;

  setActive(active: boolean): void {
    this.#active = active;
  }

  start(): void {
    if (this.#started) return;
    this.#started = true;
    core.onEvent('message.created', (payload) => {
      if (!this.#active) return;
      const data = payload as { conversationId?: string; message?: Message };
      if (data.conversationId === undefined || data.message === undefined) return;
      if (!this.pairs.some((item) => item.conversation.id === data.conversationId)) return;
      this.#applyIncoming(data.conversationId, data.message);
    });
    core.onEvent('message.updated', (payload) => {
      if (!this.#active) return;
      const data = payload as { conversationId?: string };
      if (data.conversationId === undefined) return;
      if (!this.pairs.some((item) => item.conversation.id === data.conversationId)) return;
      this.#scheduleRefresh();
    });
    core.onEvent('conversation.updated', (payload) => {
      if (!this.#active) return;
      const conversation = (payload as { conversation?: Conversation }).conversation;
      if (
        conversation?.type !== 'bot_direct' ||
        conversation.pairKey == null ||
        isRemoteScopedPair(conversation)
      ) {
        return;
      }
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
      if (!this.#active) return;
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

  /** 拉取配对会话列表；并发触发共享同一次在途拉取。未激活（左栏分组隐藏）时跳过。 */
  refresh(): Promise<void> {
    if (!this.#active) return Promise.resolve();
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
        result.conversations
          .filter((entry) => !isRemoteScopedPair(entry.conversation))
          .map((entry) => ({
            conversation: entry.conversation,
            activeDelegationCount: entry.activeDelegationCount,
          })),
      );
    } catch {
      // Keep current list: reconnect / next event refreshes again.
    }
  }

  open(conversationId: string): void {
    // 详情层会把对话区置 inert + aria-hidden：先把焦点从触发层移走。
    this.#focusReturn = releaseFocusBeforeHide();
    this.openConversationId = conversationId;
  }

  /** `restoreFocus` is only for explicit returns (back / close): give focus back. */
  close(options: { restoreFocus?: boolean } = {}): void {
    if (this.openConversationId === null) return;
    this.openConversationId = null;
    const target = options.restoreFocus === true ? this.#focusReturn : null;
    this.#focusReturn = null;
    restoreFocusAfterOverlay(target);
  }
}

export const botPairs = new BotPairsState();
