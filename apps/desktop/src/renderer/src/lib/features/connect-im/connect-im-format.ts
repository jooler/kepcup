import type {
  ConversationRecord,
  ImContact,
  MemberRecord,
  MessageRecord,
} from '@kepcup/chat-store';
import { contactDisplayNameForUser } from '../contacts/contact-edit';
import { formatVoiceDuration, voiceDurationMs } from './connect-im-media';
// 相对导入：本模块被纯逻辑单测（desktop 项目）直接引入，那边没有 $lib 别名。
import { t } from '../../i18n';

export function isOwnMessage(message: MessageRecord, selfUserId: string | null): boolean {
  return (
    selfUserId !== null && message.senderType === 'user' && message.senderUserId === selfUserId
  );
}

/**
 * 1:1 会话对端成员（active 优先，其次任意非本人成员）；非 1:1（群聊 / 自我 / 官方）
 * 或无对端时返回 null。聊天头药丸、右栏联系人资料与 1:1 建群共用同一口径。
 */
export function directPeerOf(
  conversation: ConversationRecord | null,
  members: readonly MemberRecord[],
  selfUserId: string | null,
): MemberRecord | null {
  if (conversation === null || conversation.type !== 'direct') return null;
  return (
    members.find((member) => member.status === 'active' && member.userId !== selfUserId) ??
    members.find((member) => member.userId !== selfUserId) ??
    null
  );
}

export function conversationTitle(
  conversation: ConversationRecord,
  members: readonly MemberRecord[],
  selfUserId: string | null,
  selfDisplayName: string | null = null,
  contacts: readonly ImContact[] = [],
): string {
  const trimmed = conversation.title.trim();
  if (trimmed !== '') return trimmed;
  if (conversation.type === 'direct') {
    const peer =
      members.find((member) => member.userId !== selfUserId && member.status === 'active') ??
      members.find((member) => member.userId !== selfUserId);
    if (peer !== undefined) {
      // 备注名优先（仅当前用户可见），其次成员快照显示名，最后 userId 截断。
      return contactDisplayNameForUser(
        contacts,
        peer.userId,
        peer.displayName?.trim() || peer.userId.slice(0, 8),
        selfUserId,
      );
    }
    return t('connectIm.directFallback');
  }
  if (conversation.type === 'official') return t('connectIm.official');
  // 自我会话（Saved Messages，服务端 type='self'，title 恒为空串）：直接显示当前用户
  // 自己的用户名（成员表里的本人 displayName，其次当前账号 displayName），不再用
  // 固定占位标题「我自己」。
  if (conversation.type === 'self') {
    const selfMember =
      members.find((member) => member.userId === selfUserId) ?? members[0] ?? undefined;
    const memberName = (selfMember?.displayName ?? '').trim();
    if (memberName !== '') return memberName;
    const accountName = (selfDisplayName ?? '').trim();
    if (accountName !== '') return accountName;
    return t('connectIm.selfConversation');
  }
  return t('connectIm.groupFallback');
}

export function memberDisplayName(
  members: readonly MemberRecord[],
  userId: string | null,
  selfUserId: string | null,
  contacts: readonly ImContact[] = [],
): string {
  if (userId === null) return t('connectIm.systemLabel');
  if (userId === selfUserId) return t('connectIm.selfLabel');
  const member = members.find((item) => item.userId === userId);
  return contactDisplayNameForUser(
    contacts,
    userId,
    member?.displayName?.trim() || userId.slice(0, 8),
    selfUserId,
  );
}

/**
 * 当前用户在该会话的 joinedSeq（成员入群时的会话 seq 水位）：新拉入的群成员只能看到
 * 入群之后的新消息（seq > joinedSeq）。服务端契约 / 本地下发缺省时为 null（不过滤）。
 */
export function selfJoinedSeq(
  members: readonly MemberRecord[],
  selfUserId: string | null,
): number | null {
  if (selfUserId === null) return null;
  const self = members.find((member) => member.userId === selfUserId);
  const value = self?.joinedSeq;
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** 过滤入群前的历史消息（seq <= joinedSeq 丢弃；本地待发消息 seq 为 null 保留）。 */
export function visibleMessagesForMember(
  messages: readonly MessageRecord[],
  joinedSeq: number | null,
): MessageRecord[] {
  if (joinedSeq === null) return [...messages];
  return messages.filter((message) => message.seq === null || message.seq > joinedSeq);
}

/**
 * 本人 joinedSeq 是否增大（从未知 / 较小值变为更大的正数）：返回新水位（> 0），否则 null。
 * 被移出后重新加入 / 首次拿到入群水位时用于触发本地旧缓存裁剪与消息重载。
 */
export function increasedSelfJoinedSeq(
  previousMembers: readonly MemberRecord[],
  nextMembers: readonly MemberRecord[],
  selfUserId: string | null,
): number | null {
  const next = selfJoinedSeq(nextMembers, selfUserId);
  if (next === null || next <= 0) return null;
  const previous = selfJoinedSeq(previousMembers, selfUserId);
  if (previous !== null && next <= previous) return null;
  return next;
}

/** 成员集合（userId + status）是否变化：用于决定刷新会话详情后是否重载消息。 */
export function memberSetChanged(
  previousMembers: readonly MemberRecord[],
  nextMembers: readonly MemberRecord[],
): boolean {
  const signature = (members: readonly MemberRecord[]): string =>
    members
      .map((member) => `${member.userId}:${member.status}`)
      .sort()
      .join('|');
  return signature(previousMembers) !== signature(nextMembers);
}

/**
 * 新建群聊默认群名：拉入成员（1:1 对端 + 所选真人）的显示名用「、」连接，按码点截断
 * 至 64 字（服务端 title 上限）；无可用名字时回落「群聊」。
 */
export function defaultGroupTitle(names: readonly string[], fallback?: string): string {
  const joined = names
    .map((name) => name.trim())
    .filter((name) => name.length > 0)
    .join('、');
  const capped = Array.from(joined).slice(0, 64).join('').trim();
  return capped.length > 0 ? capped : (fallback ?? t('connectIm.groupFallback'));
}

export interface SystemMessageInfo {
  event: string | null;
  text: string;
  known: boolean;
}

export function parseSystemPayload(payloadJson: string | null): Record<string, unknown> {
  if (payloadJson === null || payloadJson.trim() === '') return {};
  try {
    const parsed: unknown = JSON.parse(payloadJson);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // 非法 JSON：按未知系统消息渲染。
  }
  return {};
}

export function systemMessageInfo(payloadJson: string | null): SystemMessageInfo {
  const payload = parseSystemPayload(payloadJson);
  const event = typeof payload.event === 'string' ? payload.event : null;
  switch (event) {
    case 'group_created':
      return { event, text: t('connectIm.system.groupCreated'), known: true };
    case 'group_renamed': {
      const title = typeof payload.title === 'string' ? payload.title : '';
      return {
        event,
        text: t('connectIm.system.groupRenamed', { title }),
        known: true,
      };
    }
    case 'group_avatar_updated':
      return { event, text: t('connectIm.system.groupAvatarUpdated'), known: true };
    case 'group_announcement_updated':
      return { event, text: t('connectIm.system.groupAnnouncementUpdated'), known: true };
    case 'member_joined':
      return { event, text: t('connectIm.system.memberJoined'), known: true };
    case 'member_left':
      return { event, text: t('connectIm.system.memberLeft'), known: true };
    case 'member_removed':
      return { event, text: t('connectIm.system.memberRemoved'), known: true };
    case 'role_changed':
      return { event, text: t('connectIm.system.roleChanged'), known: true };
    case 'owner_transferred':
      return { event, text: t('connectIm.system.ownerTransferred'), known: true };
    case 'conversation_dissolved':
      return { event, text: t('connectIm.system.conversationDissolved'), known: true };
    default:
      return {
        event,
        text:
          event === null
            ? t('connectIm.system.unknown')
            : `${t('connectIm.system.unknown')} (${event})`,
        known: false,
      };
  }
}

/** 官方账号「插件审核通过并上架」通知的 payload.event 取值（messageType 复用 text）。 */
export const PLUGIN_REVIEW_APPROVED_EVENT = 'plugin_review_approved';

export interface OfficialPluginReviewApproval {
  pluginId: string;
  pluginName: string | null;
  version: string | null;
  reviewId: string | null;
  approvedAt: string | null;
}

/**
 * 解析官方账号消息里的「插件审核通过并上架」通知：
 * senderType==='official' && messageType==='text'，payload.event === 'plugin_review_approved'
 * 且 pluginId 非空；非法 JSON / 缺字段 / 其他 event / 非官方或非 text 消息一律返回 null。
 */
export function parseOfficialPluginReviewApproval(
  message: Pick<MessageRecord, 'senderType' | 'messageType' | 'payloadJson'>,
): OfficialPluginReviewApproval | null {
  if (message.senderType !== 'official' || message.messageType !== 'text') return null;
  const payload = parseSystemPayload(message.payloadJson);
  if (payload.event !== PLUGIN_REVIEW_APPROVED_EVENT) return null;
  const pluginId = typeof payload.pluginId === 'string' ? payload.pluginId.trim() : '';
  if (pluginId === '') return null;
  return {
    pluginId,
    pluginName: typeof payload.pluginName === 'string' ? payload.pluginName : null,
    version: typeof payload.version === 'string' ? payload.version : null,
    reviewId: typeof payload.reviewId === 'string' ? payload.reviewId : null,
    approvedAt: typeof payload.approvedAt === 'string' ? payload.approvedAt : null,
  };
}

/** 会话列表最后一条消息摘要。 */
export function messageSummary(message: MessageRecord | null): string {
  if (message === null) return '';
  if (message.recalledAt !== null) return t('connectIm.recalled');
  if (message.messageType === 'system') return systemMessageInfo(message.payloadJson).text;
  if (message.messageType === 'text') return message.body;
  if (message.messageType === 'image') {
    const caption = message.body.trim();
    return caption === '' ? t('connectIm.image') : `${t('connectIm.image')} ${caption}`;
  }
  if (message.messageType === 'video') {
    const caption = message.body.trim();
    return caption === '' ? t('connectIm.video') : `${t('connectIm.video')} ${caption}`;
  }
  if (message.messageType === 'voice') {
    const duration = formatVoiceDuration(voiceDurationMs(message));
    return `${t('connectIm.voice')} ${duration}`;
  }
  if (message.messageType === 'file') {
    const name = message.attachment?.fileName ?? message.body.trim();
    return name === '' ? t('connectIm.file') : `${t('connectIm.file')} ${name}`;
  }
  return t('connectIm.unknownMessageType', { type: message.messageType });
}

export function formatClock(ms: number | null, now = Date.now()): string {
  if (ms === null || !Number.isFinite(ms)) return '';
  const date = new Date(ms);
  const current = new Date(now);
  const sameDay =
    date.getFullYear() === current.getFullYear() &&
    date.getMonth() === current.getMonth() &&
    date.getDate() === current.getDate();
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  if (sameDay) return `${hh}:${mm}`;
  return `${date.getMonth() + 1}/${date.getDate()} ${hh}:${mm}`;
}

export function lastMessageTime(message: MessageRecord | null): number | null {
  if (message === null) return null;
  return message.createdAtServer ?? message.createdAtClient;
}

/**
 * 失败消息是否可重试：官方会话只读（未来官方服务消息通道），隐藏重试入口；
 * 状态层 `retryMessage` 同样拒绝，两层同一口径（`#assertConversationWritable`）。
 */
export function canRetryMessage(
  message: MessageRecord,
  conversation: ConversationRecord | null,
): boolean {
  if (conversation?.type === 'official') return false;
  return message.status === 'failed';
}

export function canRecallMessage(
  message: MessageRecord,
  selfUserId: string | null,
  now = Date.now(),
): boolean {
  if (message.messageId === null || message.recalledAt !== null) return false;
  if (!isOwnMessage(message, selfUserId)) return false;
  if (message.status !== 'sent') return false;
  const created = message.createdAtServer ?? message.createdAtClient;
  return now - created <= 2 * 60 * 1000;
}

export function isDirectPeerRead(
  message: MessageRecord,
  conversation: ConversationRecord | null,
  members: readonly MemberRecord[],
  selfUserId: string | null,
): boolean {
  if (conversation === null || conversation.type !== 'direct') return false;
  if (message.seq === null || message.status !== 'sent') return false;
  const peer = members.find((member) => member.userId !== selfUserId && member.status === 'active');
  if (peer === undefined) return false;
  return peer.lastReadSeq >= message.seq;
}
