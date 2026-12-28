import type { Message } from '@kepcup/shared';
// 相对导入：本模块被纯逻辑单测（desktop 项目）直接引入，那边没有 $lib 别名。
import { isVoiceMessage } from './voice-message';

/**
 * 正文为空（MessageBody 不渲染任何气泡）的 Bot 文本消息（2026-12 空消息空行修复）。
 *
 * 判定与 MessageBody 的 bot 分支逐条对齐（那里 `botText.trim().length > 0` 才渲染
 * 气泡）：Bot 文本、未撤回、非语音消息，正文缺失或纯空白。撤回文案、语音消息、
 * 用户消息（含纯附件消息）、卡片 / 系统事件都不在此列。
 */
export function isBotEmptyTextMessage(message: Message): boolean {
  if (message.senderType !== 'bot') return false;
  if (message.kind !== 'text') return false;
  if (message.status === 'recalled') return false;
  if (isVoiceMessage(message)) return false;
  const text = 'text' in message.content ? message.content.text : '';
  return typeof text !== 'string' || text.trim().length === 0;
}

/**
 * 完全没有任何可渲染内容的空消息：正文为空的 Bot 文本消息，并且没有附件、没有
 * 文件卡（`content.artifacts`）。这类消息不进会话记录（`isVisibleInTranscript`
 * 过滤），不渲染任何消息容器、也不计入未读徽标；空正文但带附件 / 文件卡的消息
 * 仍然可见（由 ChatMessageRow 渲染紧凑附注区）。
 */
export function isEmptyTranscriptMessage(message: Message): boolean {
  if (!isBotEmptyTextMessage(message)) return false;
  const attachments = message.attachments ?? [];
  if (attachments.length > 0) return false;
  const content = message.content;
  const artifacts = 'artifacts' in content ? (content.artifacts ?? []) : [];
  if (artifacts.length > 0) return false;
  // 其余会单独渲染在气泡外的附注（引用、定时 / 事项来源）同样算有内容。
  if (typeof message.replyTo === 'string' && message.replyTo.length > 0) return false;
  if ('scheduleId' in content && content.scheduleId) return false;
  if ('todoId' in content && content.todoId) return false;
  return true;
}
