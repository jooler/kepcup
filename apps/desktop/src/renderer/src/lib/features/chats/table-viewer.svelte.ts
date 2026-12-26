import { releaseFocusBeforeHide, restoreFocusAfterOverlay } from '$lib/focus-release';
import type { MessageViewerHost } from './message-viewer-scope';

/**
 * 对话消息里 Markdown 表格「全屏查看」在会话内打开的表格阅读浮层。与消息全屏查看
 * （MessageViewer）/ 报告阅读（ReportViewer）同一范式：只覆盖对话 pane（ChatsArea 的
 * 会话区 / CardChat 的对话列），左栏与右栏保持可见可操作；状态是全局单例，宿主按
 * scope 只渲染属于自己的一条。
 *
 * 覆盖依赖包（streamdown-svelte）自带的整窗 fixed 全屏浮层：那个浮层挂在消息 DOM 里
 * 但固定定位到视口，会把左栏、右栏一起盖住。消息表格改用自定义表格块后，把表格的
 * 原始 markdown（token.raw）交给本浮层重新渲染（保留行内格式与外链确认）。
 */
export interface TableViewerSession {
  readonly conversationId: string | null;
}

export interface OpenTableDocument {
  /** 打开时所属会话；会话切走后浮层自动关闭（与消息全屏查看同一守卫）。 */
  conversationId: string;
  session: TableViewerSession;
  /** 渲染浮层的宿主 scope（主会话 pane / 看板卡片对话）。 */
  host: MessageViewerHost;
  /** 表格原始 markdown 源（streamdown 表格 token.raw）。 */
  markdown: string;
  /** 来自用户消息时按用户 markdown 管线渲染（@提及胶囊、关掉流式残缺补全）。 */
  userMessage: boolean;
  /** 来源消息的 mentions token（本地路径 @提及 的注册表，与消息气泡 / 消息全屏同口径）。 */
  mentions: readonly string[];
}

class TableViewerState {
  current: OpenTableDocument | null = $state(null);
  /** 打开前持有焦点的元素（下层马上会被 inert + aria-hidden，已先移走），关闭时归还。 */
  #focusReturn: HTMLElement | null = null;

  get open(): boolean {
    return this.current !== null;
  }

  show(document: OpenTableDocument): void {
    // 对话区（或看板对话列）马上会被置 inert + aria-hidden：先把焦点从表格工具条
    // 移走，否则 Chromium 报 "Blocked aria-hidden ... descendant retained focus"。
    this.#focusReturn = releaseFocusBeforeHide();
    this.current = {
      conversationId: document.conversationId,
      session: document.session,
      host: document.host,
      markdown: document.markdown,
      userMessage: document.userMessage,
      mentions: [...document.mentions],
    };
  }

  close(): void {
    if (this.current === null) return;
    this.current = null;
    const target = this.#focusReturn;
    this.#focusReturn = null;
    restoreFocusAfterOverlay(target);
  }
}

/**
 * 浮层归属是否失效：打开它的会话切走 / 临时会话被释放。口径与
 * messageViewerRequestStale 一致。
 */
export function tableViewerRequestStale(document: OpenTableDocument | null): boolean {
  if (document === null) return false;
  return document.session.conversationId !== document.conversationId;
}

export const tableViewer = new TableViewerState();
