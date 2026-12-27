import type { WidgetCard } from '@kepcup/shared';
import { ConversationViewStash } from '$lib/stores/conversation-view-stash';

/**
 * 组件覆盖层的全局状态（海报点击后真正运行的地方）：一次一个组件；conversationId
 * 用于「切会话自动关闭」（同 FileViewer 的会话归属守卫）。主对话 pane 的组件覆盖层
 * 按会话缓存（park / restore）：切到别的会话再切回来重新运行；显式关闭或会话消失才
 * 丢弃（docs/design/12-ui-layout.md「会话内二级视图与状态缓存」）。
 */
export interface OpenWidgetCard {
  messageId: string;
  card: WidgetCard;
  conversationId: string;
}

class WidgetViewerState {
  current: OpenWidgetCard | null = $state(null);
  /** 离开会话时正运行的组件（按会话缓存）。 */
  readonly #parked = new ConversationViewStash<OpenWidgetCard>();

  get open(): boolean {
    return this.current !== null;
  }

  show(messageId: string, card: WidgetCard, conversationId: string): void {
    this.#parked.forget(conversationId);
    this.current = { messageId, card, conversationId };
  }

  /** 显式关闭（关闭按钮 / Esc / 移交独立窗口）：该会话不再记忆这个组件。 */
  close(): void {
    if (this.current !== null) this.#parked.forget(this.current.conversationId);
    this.current = null;
  }

  /**
   * 离开会话（切换会话 / 主区卸载）：主对话 pane 里正运行的组件收进缓存，切回该会话时恢复；
   * 属于其它会话（看板卡片对话等临时会话）的覆盖层直接关闭。
   */
  park(conversationId: string): void {
    const doc = this.current;
    if (doc === null) return;
    if (doc.conversationId !== conversationId) {
      this.current = null;
      return;
    }
    this.#parked.put(conversationId, doc);
    this.current = null;
  }

  /** 回到某个会话：恢复它离开时运行的组件（若有）。 */
  restore(conversationId: string | null): void {
    if (conversationId === null || this.current !== null) return;
    const doc = this.#parked.take(conversationId);
    if (doc === null) return;
    this.current = doc;
  }

  /** 会话消失（删除 / 归档 / 关闭）：丢弃它的缓存；当前正显示的是它则一并关闭。 */
  forgetConversation(conversationId: string): void {
    this.#parked.forget(conversationId);
    if (this.current?.conversationId === conversationId) this.current = null;
  }

  /** 身份切换 / 登出：清空缓存并关掉当前覆盖层。 */
  clear(): void {
    this.#parked.clear();
    this.current = null;
  }
}

export const widgetViewer = new WidgetViewerState();

/**
 * 「在新窗口打开」的 IPC 载荷（widget-window.md §3）。`current` 是 `$state` 深代理，
 * Electron IPC 的结构化克隆序列化不了 Proxy（`DataCloneError`，实测 2026-11-05）——
 * 直传会在 `invoke` 边界就炸，表现是按钮一按即弹「未能打开组件窗口」、窗口不创建。
 * 必须 `$state.snapshot` 拍成纯 JSON 再过桥。
 */
export function widgetWindowHandoffPayload(current: OpenWidgetCard): {
  messageId: string;
  card: WidgetCard;
} {
  return { messageId: current.messageId, card: $state.snapshot(current.card) };
}
