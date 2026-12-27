import type { Delegation } from '@kepcup/shared';
import { releaseFocusBeforeHide, restoreFocusAfterOverlay } from '$lib/focus-release';
import { core } from '$lib/rpc/client.svelte';
import { ConversationViewStash } from './conversation-view-stash';

/**
 * 跨 Bot 委派（D71 v2 / D113）的渲染端缓存：双方用户对话里的药丸卡按
 * delegationId 读委派行，`delegation.updated` 推送实时重绘（排队 → 处理中 →
 * 完成 / 失败 / 取消）。懒启动：第一枚药丸出现时才订阅。药丸点击打开
 * `openDetailId` 指向的交换会话详情视图（ChatsArea 整区替换，同任务详情页
 * 范式）；详情按会话缓存（park / restore）：切到别的会话再切回来恢复，
 * 显式返回或会话消失才丢弃（docs/design/12-ui-layout.md「会话内二级视图与状态缓存」）。
 */
class DelegationsState {
  byId = $state<Record<string, Delegation>>({});
  /** 当前打开详情视图的委派 id（null = 关闭）。 */
  openDetailId = $state<string | null>(null);
  /** 打开前持有焦点的元素（下层马上会被 inert + aria-hidden，已先移走），返回时归还。 */
  #focusReturn: HTMLElement | null = null;
  /** 离开会话时正打开的委派详情（按会话缓存）。 */
  readonly #parked = new ConversationViewStash<string>();
  #started = false;
  #loading = new Set<string>();

  start(): void {
    if (this.#started) return;
    this.#started = true;
    core.onEvent('delegation.updated', (payload) => {
      const { delegation } = payload as { delegation: Delegation };
      this.byId = { ...this.byId, [delegation.id]: delegation };
    });
  }

  /** Loads a delegation once (pills mount lazily while scrolling history). */
  async ensure(id: string): Promise<void> {
    this.start();
    if (id.length === 0 || this.byId[id] !== undefined || this.#loading.has(id)) return;
    this.#loading.add(id);
    try {
      const result = (await core.call('delegations.get', { id })) as {
        delegation: Delegation | null;
      };
      if (result.delegation !== null) {
        this.byId = { ...this.byId, [id]: result.delegation };
      }
    } catch {
      // Pill falls back to its placeholder.
    } finally {
      this.#loading.delete(id);
    }
  }

  async cancel(id: string): Promise<void> {
    const result = (await core.call('delegations.cancel', { id })) as {
      delegation: Delegation | null;
    };
    if (result.delegation !== null) {
      this.byId = { ...this.byId, [id]: result.delegation };
    }
  }

  /** Opens the exchange-conversation detail view for this delegation. */
  openDetail(id: string): void {
    this.start();
    void this.ensure(id);
    // 详情层会把对话区置 inert + aria-hidden：先把焦点从委派药丸移走。
    this.#focusReturn = releaseFocusBeforeHide();
    this.openDetailId = id;
  }

  /**
   * Closes the detail view. `restoreFocus` is only for explicit returns
   * (back / footer close): hand focus back to the pill that opened it.
   */
  closeDetail(options: { restoreFocus?: boolean } = {}): void {
    if (this.openDetailId === null) return;
    this.openDetailId = null;
    const target = options.restoreFocus === true ? this.#focusReturn : null;
    this.#focusReturn = null;
    restoreFocusAfterOverlay(target);
  }

  /**
   * 离开会话（切换会话 / 主区卸载）：打开着的委派详情收进缓存，切回该会话时恢复。
   * 不归还焦点。
   */
  park(conversationId: string): void {
    if (this.openDetailId === null) return;
    this.#parked.put(conversationId, this.openDetailId);
    this.openDetailId = null;
    this.#focusReturn = null;
  }

  /** 回到某个会话：恢复它离开时打开的委派详情（若有）。 */
  restore(conversationId: string | null): void {
    if (conversationId === null || this.openDetailId !== null) return;
    const id = this.#parked.take(conversationId);
    if (id === null) return;
    this.start();
    void this.ensure(id);
    this.#focusReturn = null;
    this.openDetailId = id;
  }

  /**
   * 会话消失（删除 / 归档 / 关闭）：丢弃它的缓存。`active` 表示当前显示的就是这个会话
   * （chat.close 清空当前会话）——它的详情层也一并关闭。
   */
  forgetConversation(conversationId: string, active = false): void {
    this.#parked.forget(conversationId);
    if (!active || this.openDetailId === null) return;
    this.openDetailId = null;
    this.#focusReturn = null;
  }

  /** 身份切换 / 登出：清空缓存并关掉当前详情层。 */
  clear(): void {
    this.#parked.clear();
    this.openDetailId = null;
    this.#focusReturn = null;
  }
}

export const delegations = new DelegationsState();
