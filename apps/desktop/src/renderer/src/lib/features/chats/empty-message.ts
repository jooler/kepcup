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
 * 气泡下方「⏰ 标题」定时来源（与 ChatMessageRow 的 scheduleTitle 同口径：
 * 非用户消息 + scheduleId 非空 + 标题非空字符串才渲染）。统一谓词避免
 * 「空消息判定认为有内容、渲染层却不渲染」的口径漂移。
 */
export function scheduleSourceTitleOf(message: Message): string | null {
  if (message.senderType === 'user') return null;
  if (!('scheduleId' in message.content) || !message.content.scheduleId) return null;
  const title = message.content.scheduleTitle;
  return typeof title === 'string' && title.length > 0 ? title : null;
}

export interface TodoSourceRef {
  id: string;
  title: string;
}

/**
 * 气泡下方「📋 标题」事项来源（与 ChatMessageRow 的 todoSource 同口径：
 * 非用户消息 + todoId 非空 + todoTitle 已定义才渲染）。
 */
export function todoSourceOf(message: Message): TodoSourceRef | null {
  if (message.senderType === 'user') return null;
  if (!('todoId' in message.content) || !message.content.todoId) return null;
  if (message.content.todoTitle === undefined) return null;
  return { id: message.content.todoId, title: message.content.todoTitle };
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
  // 其余会单独渲染在气泡外的附注（引用、定时 / 事项来源）同样算有内容——
  // 判定与 ChatMessageRow 的实际渲染条件同一谓词（标题缺失时那里也不渲染）。
  if (typeof message.replyTo === 'string' && message.replyTo.length > 0) return false;
  if (scheduleSourceTitleOf(message) !== null) return false;
  if (todoSourceOf(message) !== null) return false;
  return true;
}

/** 紧凑附注区判定所需的渲染上下文（来自 ChatMessageRow 的派生状态）。 */
export interface CompactArtifactsContext {
  /** 消息按用户样式渲染（交换会话发起方算用户侧）。 */
  rendersAsUser: boolean;
  /** 有可见附件（已剔除被同任务文件卡覆盖的文档附件）。 */
  hasShownAttachments: boolean;
  /** 有可渲染的引用块（引用消息已加载或已隐藏）。 */
  hasQuoted: boolean;
  /** 团队对端成员消息（带头像与发送人名，走常规消息行）。 */
  isTeamPeer: boolean;
  /** 另一 Bot 代发标注（用户消息）。 */
  isDelegatedBy: boolean;
  /** 项目组对话：头像即发送者身份，空正文消息仍走常规消息行。 */
  isProjectChat: boolean;
}

/**
 * 是否走「紧凑附注区」分支（2026-12 空消息空行修复）：正文为空的 Bot 文本消息，
 * 不渲染空气泡行、头像与操作栏占位，只渲染附注区（文件卡 / 来源提示 / reaction）。
 *
 * 项目组对话例外：头像即发送者身份，多 Bot 场景必须能看出文件由谁产出，保留
 * 常规消息行（带 BotAvatar）；带附件 / 引用 / 团队对端 / 代发标注的消息同样
 * 走常规行（附件行、引用块等即消息体）。
 */
export function isCompactArtifactsOnly(message: Message, ctx: CompactArtifactsContext): boolean {
  if (ctx.rendersAsUser || ctx.isProjectChat) return false;
  if (!isBotEmptyTextMessage(message)) return false;
  return !ctx.hasShownAttachments && !ctx.hasQuoted && !ctx.isTeamPeer && !ctx.isDelegatedBy;
}
