import type { Message } from '@kepcup/shared';
import { releaseFocusBeforeHide, restoreFocusAfterOverlay } from '$lib/focus-release';
import type { MentionTarget } from './composer-text';
import { composerTextToMarkdown } from './user-markdown';
import { isVoiceMessage } from './voice-message';
import type { MessageViewerHost } from './message-viewer-scope';

/**
 * The chat session that surfaced a message row. The full-screen message overlay
 * is mounted at the app root (outside temporary session contexts such as the
 * delegation exchange detail or a board card dialog), so the "switched
 * conversation" guard must watch the session that opened it instead of
 * `chat.main` — same contract as the file artifact overlay.
 */
export interface MessageViewerSession {
  readonly conversationId: string | null;
}

/** Whether the overlay renders the text as a user message (mention pills, hard breaks). */
export type MessageViewerRole = 'user' | 'bot';

/**
 * Global state of the full-screen message viewer: one message at a time.
 * `content` is the raw markdown source (user messages are converted through
 * `composerTextToMarkdown` in the overlay, matching the bubble pipeline);
 * the owning session scopes the auto-close guard.
 */
export interface OpenMessageDocument {
  messageId: string;
  conversationId: string;
  session: MessageViewerSession;
  /** 渲染浮层的宿主 scope（主会话 pane / 看板卡片对话）。 */
  host: MessageViewerHost;
  /** Sender label shown in the overlay header. */
  title: string;
  role: MessageViewerRole;
  content: string;
  /** Mention tokens carried by the message (local file references for user markdown). */
  mentions: readonly string[];
}

class MessageViewerState {
  current: OpenMessageDocument | null = $state(null);
  /** 打开前持有焦点的元素（下层马上会被 inert + aria-hidden，已先移走），关闭时归还。 */
  #focusReturn: HTMLElement | null = null;

  get open(): boolean {
    return this.current !== null;
  }

  show(document: OpenMessageDocument): void {
    // 对话区（或看板对话列）马上会被置 inert + aria-hidden：先把焦点从消息行 /
    // 菜单移走，否则 Chromium 报 "Blocked aria-hidden ... descendant retained focus"。
    this.#focusReturn = releaseFocusBeforeHide();
    this.current = { ...document, mentions: [...document.mentions] };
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
 * Whether a message has markdown body that the full-screen viewer can render:
 * non-recalled, non-voice text messages from a user or bot with non-empty text.
 * Cards, system events, pure attachments and voice bubbles are excluded.
 */
export function canViewMessageFullscreen(message: Message): boolean {
  if (message.kind !== 'text' || message.status === 'recalled') return false;
  if (message.senderType !== 'user' && message.senderType !== 'bot') return false;
  if (isVoiceMessage(message)) return false;
  return 'text' in message.content && message.content.text.length > 0;
}

/**
 * True when the session that opened the viewer no longer displays the message's
 * conversation (switched away, or the temporary session was disposed/cleared).
 */
export function messageViewerRequestStale(request: OpenMessageDocument | null): boolean {
  return request !== null && request.session.conversationId !== request.conversationId;
}

/**
 * Markdown source for the overlay: user messages share the bubble pipeline
 * (`composerTextToMarkdown`: @ 提及 → mention 链接、单换行硬换行), Bot messages
 * render their stored markdown as-is.
 */
export function messageViewerMarkdown(
  document: OpenMessageDocument,
  targets: readonly MentionTarget[],
): string {
  return document.role === 'user'
    ? composerTextToMarkdown(document.content, [...targets])
    : document.content;
}

export const messageViewer = new MessageViewerState();
