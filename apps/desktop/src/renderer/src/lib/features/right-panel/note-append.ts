import { CONVERSATION_NOTE_TEXT_MAX_CHARS, newId, type ConversationNote } from '@kepcup/shared';
import { core } from '$lib/rpc/client.svelte';
import type { SourceId } from '$lib/rpc/connections.svelte';

/**
 * 从消息侧把文本追加为右栏「便签」tab 的一条新便签。便签只在 Bot 与用户的
 * 私聊里提供（与 RightPanel 的 tab 可见性同一条件），行属于本机 main.db——
 * 团队来源的会话没有本机行，调用方据此隐藏入口。
 */
export function notesAppendTarget(
  source: SourceId,
  conversation: { id: string; type: string } | null | undefined,
): string | null {
  if (source !== 'local' || conversation?.type !== 'direct') return null;
  return conversation.id;
}

type NoteAppendedListener = (note: ConversationNote) => void;

/**
 * 打开中的便签 tab 按对话订阅追加结果：RPC 落库后直接上屏，不重新拉列表。
 * 键是对话 id（便签 tab 的列表只属于一个对话）。
 */
const listeners = new Map<string, Set<NoteAppendedListener>>();

export function onConversationNoteAppended(
  conversationId: string,
  listener: NoteAppendedListener,
): () => void {
  const set = listeners.get(conversationId) ?? new Set<NoteAppendedListener>();
  set.add(listener);
  listeners.set(conversationId, set);
  return () => {
    set.delete(listener);
    if (set.size === 0) listeners.delete(conversationId);
  };
}

/** 便签正文：首尾空白去掉并按便签上限截断（消息正文上限 10 万）；纯空白返回 null。 */
export function noteTextOf(raw: string): string | null {
  const text = raw.trim().slice(0, CONVERSATION_NOTE_TEXT_MAX_CHARS);
  return text.length === 0 ? null : text;
}

/**
 * 追加一条便签：id 由渲染层生成（与便签 tab 新建同一做法），落库成功后
 * 通知同对话打开中的便签 tab。返回 null 表示没有可落库的正文，不调 RPC。
 */
export async function appendConversationNote(
  conversationId: string,
  rawText: string,
): Promise<ConversationNote | null> {
  const text = noteTextOf(rawText);
  if (text === null) return null;
  const result = (await core.call('notes.create', {
    id: newId('note'),
    conversationId,
    text,
  })) as { note: ConversationNote };
  for (const listener of listeners.get(conversationId) ?? []) listener(result.note);
  return result.note;
}
