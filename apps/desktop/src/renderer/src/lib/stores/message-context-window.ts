import type { Message } from '@kepcup/shared';

/** Messages fetched before the target when jumping to an unloaded message. */
export const MESSAGE_CONTEXT_BEFORE_LIMIT = 30;
/** Messages fetched after the target (a full page) when jumping to it. */
export const MESSAGE_CONTEXT_AFTER_LIMIT = 60;

export type MessageListCall = (method: string, input?: unknown) => Promise<unknown>;

export interface MessageContextWindow {
  messages: Message[];
  /** Whether another page of visible messages exists before the earliest loaded one. */
  hasEarlier: boolean;
  /** Whether another page exists after the latest loaded one. */
  hasLater: boolean;
  /** The target id is part of the loaded window (it may have been recalled / hidden since search). */
  containsTarget: boolean;
}

/**
 * Loads a pagination window around one target message using the existing
 * `messages.list` beforeSeq / afterSeq cursors (no new RPC): one page ending
 * at the target (`beforeSeq = seq + 1`) and one page right after it
 * (`afterSeq = seq`). Rows are merged by seq in ascending order; duplicates
 * across the two pages (none in practice) collapse.
 */
export async function loadMessageContextWindow(
  call: MessageListCall,
  conversationId: string,
  messageId: string,
  seq: number,
  limits: { before?: number; after?: number } = {},
): Promise<MessageContextWindow> {
  const beforeLimit = limits.before ?? MESSAGE_CONTEXT_BEFORE_LIMIT;
  const afterLimit = limits.after ?? MESSAGE_CONTEXT_AFTER_LIMIT;
  const before = (await call('messages.list', {
    conversationId,
    beforeSeq: seq + 1,
    limit: beforeLimit,
  })) as { messages: Message[] };
  const after = (await call('messages.list', {
    conversationId,
    afterSeq: seq,
    limit: afterLimit,
  })) as { messages: Message[] };
  const bySeq = new Map<number, Message>();
  for (const message of [...before.messages, ...after.messages]) bySeq.set(message.seq, message);
  const messages = [...bySeq.values()].sort((left, right) => left.seq - right.seq);
  return {
    messages,
    hasEarlier: before.messages.length >= beforeLimit,
    hasLater: after.messages.length >= afterLimit,
    containsTarget: messages.some((message) => message.id === messageId),
  };
}
