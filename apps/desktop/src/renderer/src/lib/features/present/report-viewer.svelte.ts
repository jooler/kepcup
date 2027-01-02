import { releaseFocusBeforeHide, restoreFocusAfterOverlay } from '$lib/focus-release';
import { ConversationViewStash } from '$lib/stores/conversation-view-stash';
import { messageViewer } from '../chats/message-viewer.svelte';
import type { MessageViewerHost } from '../chats/message-viewer-scope';

/**
 * report 卡点击后在会话内打开的「报告阅读浮层」。与消息全屏查看同一范式：
 * 只覆盖对话 pane（ChatsArea 的会话区 / CardChat 的对话列），右栏保持可见；
 * 状态是全局单例，宿主按 scope 只渲染属于自己的一条。主对话 pane 的报告按会话缓存：
 * 切到别的会话再切回来恢复（park / restore，docs/design/12-ui-layout.md「会话内二级视图
 * 与状态缓存」）；显式关闭（关闭按钮 / Esc）或会话消失才丢弃。
 *
 * 右栏「产物 → 报告」打开的文档不绑定会话（`session: null`、`host: 'panel'`），复用
 * 同一个 ReportViewer：宽屏并排 / 抽屉形态由 ChatsArea 在对话 pane 的覆盖层栈渲染
 * （只盖对话组件、不盖右栏，ChatView 常驻底层不重建，关闭即恢复）；窄屏右栏本身是
 * 全屏覆盖层，由 BotReportsTab 在其上挂浮层。不参与 park / restore，也不做会话归属
 * 的失效判定；关闭 / 离开报告列表时直接关闭。
 */
export interface ReportViewerSession {
  readonly conversationId: string | null;
  /** 只在会话已加载消息时做「消息被删 → 自动关闭」的二次校验（按 seq 判断是否在加载窗口内）。 */
  readonly view?: {
    readonly messages: readonly { readonly id: string; readonly seq: number }[];
  } | null;
}

/** 打开时的报告快照：标题 + 摘要 + 分节 + 结论（纯文本）。 */
export interface ReportPayload {
  readonly title: string;
  readonly summary: string;
  readonly sections: readonly { readonly heading: string; readonly body: string }[];
  readonly conclusion?: string;
}

/** 报告阅读浮层的宿主：会话 pane（主对话 / 看板卡片对话）或右栏「产物 → 报告」打开的独立文档。 */
export type ReportViewerHost = MessageViewerHost | 'panel';

export interface OpenReportDocument {
  /** 产生这张报告卡的消息 id / seq（远程同步删掉该消息时浮层自动关闭）。 */
  messageId: string | null;
  messageSeq: number | null;
  /** 报告卡的来源会话（右栏打开时只作溯源，不绑定当前会话）。 */
  conversationId: string;
  /** 会话内浮层的宿主会话；右栏「产物 → 报告」打开的独立文档为 null（不参与失效 / 缓存）。 */
  session: ReportViewerSession | null;
  /** 渲染浮层的宿主 scope（主会话 pane / 看板卡片对话 / 右栏报告文档：宽屏在对话 pane 内，窄屏浮于右栏层上）。 */
  host: ReportViewerHost;
  report: ReportPayload;
}

class ReportViewerState {
  current: OpenReportDocument | null = $state(null);
  /** 打开前持有焦点的元素（下层马上会被 inert + aria-hidden，已先移走），关闭时归还。 */
  #focusReturn: HTMLElement | null = null;
  /** 离开会话时正打开的报告（按会话缓存，只收主对话 pane host='chats' 的文档）。 */
  readonly #parked = new ConversationViewStash<OpenReportDocument>();

  get open(): boolean {
    return this.current !== null;
  }

  show(document: OpenReportDocument): void {
    // 同一时间只允许一个全文类浮层：打开报告时收起消息全屏查看（反之亦然）。
    messageViewer.close();
    // 会话内文档覆盖该会话之前缓存的报告；右栏独立文档不碰缓存。
    if (document.session !== null) this.#parked.forget(document.conversationId);
    // 对话区（或看板对话列）马上会被置 inert + aria-hidden：先把焦点从封面卡
    // 移走，否则 Chromium 报 "Blocked aria-hidden ... descendant retained focus"。
    this.#focusReturn = releaseFocusBeforeHide();
    this.current = {
      messageId: document.messageId,
      messageSeq: document.messageSeq,
      conversationId: document.conversationId,
      session: document.session,
      host: document.host,
      report: {
        title: document.report.title,
        summary: document.report.summary,
        sections: document.report.sections.map((section) => ({
          heading: section.heading,
          body: section.body,
        })),
        ...(document.report.conclusion !== undefined
          ? { conclusion: document.report.conclusion }
          : {}),
      },
    };
  }

  /** 显式关闭（关闭按钮 / Esc）：该会话不再记忆这份报告（右栏独立文档不碰会话缓存）。 */
  close(): void {
    if (this.current === null) return;
    if (this.current.session !== null) this.#parked.forget(this.current.conversationId);
    const target = this.#focusReturn;
    this.#discard();
    restoreFocusAfterOverlay(target);
  }

  /**
   * 离开会话（切换会话 / 主区卸载）：主对话 pane 里正显示的报告收进缓存，切回该会话时恢复；
   * 临时会话（委派交换会话等）的浮层随外层一起关闭。不归还焦点。
   */
  park(conversationId: string): void {
    const doc = this.current;
    if (doc === null || doc.host !== 'chats' || doc.session === null) return;
    if (doc.conversationId !== conversationId) {
      this.#discard();
      return;
    }
    this.#parked.put(conversationId, doc);
    this.#discard();
  }

  /** 回到某个会话：恢复它离开时打开的报告（若有）。 */
  restore(conversationId: string | null): void {
    if (conversationId === null) return;
    // 右栏独立文档（session === null）不绑定任何会话：同帧里会话缓存仍要恢复，它让位。
    if (this.current !== null && this.current.session !== null) return;
    const doc = this.#parked.take(conversationId);
    if (doc === null) return;
    if (this.current !== null) this.#discard();
    this.current = doc;
    this.#focusReturn = null;
  }

  /** 会话消失（删除 / 归档 / 关闭）：丢弃它的缓存；当前正显示的是它则一并关闭。 */
  forgetConversation(conversationId: string): void {
    this.#parked.forget(conversationId);
    if (this.current?.conversationId === conversationId) this.#discard();
  }

  /** 身份切换 / 登出：清空缓存并关掉当前浮层。 */
  clear(): void {
    this.#parked.clear();
    this.#discard();
  }

  #discard(): void {
    this.current = null;
    this.#focusReturn = null;
  }
}

/**
 * 浮层归属是否失效：打开它的会话切走 / 被释放，或该消息已从当前消息列表里消失
 * （远程同步删除）。口径与 messageViewerRequestStale 一致。
 */
export function reportViewerRequestStale(document: OpenReportDocument | null): boolean {
  if (document === null || document.session === null) return false;
  if (document.session.conversationId !== document.conversationId) return true;
  const view = document.session.view;
  if (document.messageId === null || document.messageSeq === null || view == null) return false;
  const loaded = view.messages;
  if (loaded.length === 0) return false;
  const first = loaded[0]!;
  const last = loaded[loaded.length - 1]!;
  // 更早的消息分页加载窗口之外：不据此判定失效（避免历史被重新分页时误关）。
  if (document.messageSeq < first.seq) return false;
  // 比当前最新的消息还新，说明它已被删除；在窗口区间内则按 id 精确确认。
  if (document.messageSeq > last.seq) return true;
  return !loaded.some((message) => message.id === document.messageId);
}

export const reportViewer = new ReportViewerState();
