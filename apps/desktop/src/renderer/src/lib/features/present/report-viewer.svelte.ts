import { releaseFocusBeforeHide, restoreFocusAfterOverlay } from '$lib/focus-release';
import { messageViewer } from '../chats/message-viewer.svelte';
import type { MessageViewerHost } from '../chats/message-viewer-scope';

/**
 * report 卡点击后在会话内打开的「报告阅读浮层」。与消息全屏查看同一范式：
 * 只覆盖对话 pane（ChatsArea 的会话区 / CardChat 的对话列），右栏保持可见；
 * 状态是全局单例，宿主按 scope 只渲染属于自己的一条。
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

export interface OpenReportDocument {
  /** 产生这张报告卡的消息 id / seq（远程同步删掉该消息时浮层自动关闭）。 */
  messageId: string | null;
  messageSeq: number | null;
  conversationId: string;
  session: ReportViewerSession;
  /** 渲染浮层的宿主 scope（主会话 pane / 看板卡片对话）。 */
  host: MessageViewerHost;
  report: ReportPayload;
}

class ReportViewerState {
  current: OpenReportDocument | null = $state(null);
  /** 打开前持有焦点的元素（下层马上会被 inert + aria-hidden，已先移走），关闭时归还。 */
  #focusReturn: HTMLElement | null = null;

  get open(): boolean {
    return this.current !== null;
  }

  show(document: OpenReportDocument): void {
    // 同一时间只允许一个全文类浮层：打开报告时收起消息全屏查看（反之亦然）。
    messageViewer.close();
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

  close(): void {
    if (this.current === null) return;
    this.current = null;
    const target = this.#focusReturn;
    this.#focusReturn = null;
    restoreFocusAfterOverlay(target);
  }
}

/**
 * 浮层归属是否失效：打开它的会话切走 / 被释放，或该消息已从当前消息列表里消失
 * （远程同步删除）。口径与 messageViewerRequestStale 一致。
 */
export function reportViewerRequestStale(document: OpenReportDocument | null): boolean {
  if (document === null) return false;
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
