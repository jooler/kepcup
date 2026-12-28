export const CHAT_SCHEMA_VERSION = 1;
export const DEFAULT_ATTACHMENT_LIMIT_BYTES = 2 * 1024 * 1024 * 1024;
export const TOKEN_DOWNLOAD_URL_SKEW_MS = 5_000;

/** 服务端契约的最小结构面（字段名与 OpenAPI Im* schema 一致）。 */
export interface ServerAttachment {
  id: string;
  fileName: string;
  mime: string;
  sizeBytes: number;
  width?: number | null;
  height?: number | null;
  sha256: string;
}

export interface ServerMessage {
  id: string;
  conversationId: string;
  seq: number;
  senderType: string;
  senderUserId: string | null;
  senderOfficialAccountId: string | null;
  messageType: string;
  text: string;
  payload?: Record<string, unknown> | null;
  attachment?: ServerAttachment | null;
  replyToId: string | null;
  clientMessageId: string | null;
  recalledAt: string | null;
  createdAt: string;
}

export interface ServerConversationMember {
  userId: string;
  displayName: string;
  avatarUrl: string | null;
  role: string;
  lastReadSeq: number;
  joinedAt: string;
}

export interface ServerConversation {
  id: string;
  type: string;
  title: string;
  avatarUrl: string | null;
  announcement: string | null;
  ownerUserId: string | null;
  status: string;
  lastSeq: number;
  lastReadSeq: number;
  unreadCount: number;
  mutedUntil: string | null;
  memberCount: number;
  lastMessage?: ServerMessage | null;
  members?: ServerConversationMember[] | null;
  createdAt: string;
  updatedAt: string;
}

export interface ServerEvent {
  seq: number;
  eventType: string;
  conversationId: string | null;
  messageId: string | null;
  payload: Record<string, unknown>;
  createdAt: string;
}

export interface ImConversationListResult {
  items: ServerConversation[];
  nextCursor: string | null;
}

export interface ImMessageListResult {
  items: ServerMessage[];
  hasMore: boolean;
}

export interface ImSyncResult {
  events: ServerEvent[];
  cursor: number;
  hasMore: boolean;
  resyncRequired: boolean;
}

export interface ImAttachmentDownloadUrl {
  url: string;
  expiresAt: string;
  fileName: string;
  mime: string;
  sizeBytes: number;
  sha256: string;
}

export interface CreateConversationInput {
  type: 'direct' | 'group';
  targetUserId?: string;
  title?: string;
  memberUserIds?: string[];
}

export interface CreateConversationResult {
  created: boolean;
  conversation: ServerConversation;
}

export interface SendMessageBody {
  clientMessageId: string;
  messageType?: 'text' | 'image' | 'file';
  text?: string;
  attachmentId?: string;
  replyToId?: string;
}

export interface UploadAttachmentInput {
  bytes: Uint8Array;
  fileName: string;
}

/**
 * 同步 / 发送 / 附件换取所需的 Connect API 子集。
 * 由调用方注入（桌面端复用 @kepcup/shared ConnectClient；测试用 fake）。
 */
export interface ChatApi {
  listConversations(
    query?: { cursor?: string; limit?: number },
    signal?: AbortSignal,
  ): Promise<ImConversationListResult>;
  getConversation(conversationId: string, signal?: AbortSignal): Promise<ServerConversation>;
  listMessages(
    conversationId: string,
    query?: { beforeSeq?: number; afterSeq?: number; limit?: number },
    signal?: AbortSignal,
  ): Promise<ImMessageListResult>;
  sendMessage(
    conversationId: string,
    body: SendMessageBody,
    signal?: AbortSignal,
  ): Promise<ServerMessage>;
  uploadImAttachment(
    conversationId: string,
    file: UploadAttachmentInput,
    signal?: AbortSignal,
  ): Promise<ServerAttachment>;
  downloadImAttachment(
    attachmentId: string,
    signal?: AbortSignal,
  ): Promise<ImAttachmentDownloadUrl>;
  syncImEvents(
    query?: { cursor?: number; limit?: number },
    signal?: AbortSignal,
  ): Promise<ImSyncResult>;
  markConversationRead(
    conversationId: string,
    body: { seq: number },
    signal?: AbortSignal,
  ): Promise<void>;
  createConversation?(
    body: CreateConversationInput,
    signal?: AbortSignal,
  ): Promise<CreateConversationResult>;
  recallMessage?(conversationId: string, messageId: string, signal?: AbortSignal): Promise<void>;
  createReport?(
    body: { messageId: string; category: string; description?: string },
    signal?: AbortSignal,
  ): Promise<{ id: string; status: string }>;
}

export type ConversationStatus = string;

export interface ConversationRecord {
  conversationId: string;
  type: string;
  title: string;
  avatarUrl: string | null;
  ownerUserId: string | null;
  announcement: string | null;
  status: string;
  lastSeq: number;
  lastMessageAt: number | null;
  lastMessageId: string | null;
  lastReadSeq: number;
  unreadCount: number;
  mutedUntil: number | null;
  syncedSeq: number;
  createdAt: number;
  updatedAt: number;
}

export interface MemberRecord {
  conversationId: string;
  userId: string;
  role: string;
  status: string;
  displayName: string | null;
  avatarUrl: string | null;
  lastReadSeq: number;
  joinedAt: number | null;
}

export type MessageStatus = 'pending' | 'sending' | 'sent' | 'failed';

export interface AttachmentRecord {
  attachmentId: string;
  conversationId: string;
  messageId: string | null;
  fileName: string;
  mime: string;
  sizeBytes: number;
  width: number | null;
  height: number | null;
  sha256: string;
  remoteStatus: 'none' | 'uploading' | 'uploaded' | 'failed';
  localStatus: 'none' | 'downloading' | 'ready' | 'failed';
  localRelPath: string | null;
  downloadedBytes: number;
  lastAccessAt: number | null;
  localError: string | null;
  createdAt: number;
}

export interface MessageRecord {
  localId: string;
  messageId: string | null;
  clientMessageId: string | null;
  conversationId: string;
  seq: number | null;
  senderType: string;
  senderUserId: string | null;
  senderOfficialAccountId: string | null;
  messageType: string;
  body: string;
  payloadJson: string | null;
  replyToId: string | null;
  attachmentId: string | null;
  status: MessageStatus;
  errorCode: string | null;
  createdAtClient: number;
  createdAtServer: number | null;
  recalledAt: number | null;
  deletedAt: number | null;
  updatedAt: number;
  attachment?: AttachmentRecord | null;
}

export interface OutboxRecord {
  clientMsgId: string;
  conversationId: string;
  messageType: string;
  body: string;
  replyToId: string | null;
  attachmentId: string | null;
  attemptCount: number;
  nextAttemptAt: number;
  lastError: string | null;
  createdAt: number;
}

export interface PendingActionRecord {
  id: string;
  actionType: string;
  conversationId: string | null;
  payloadJson: string;
  attemptCount: number;
  nextAttemptAt: number;
  lastError: string | null;
  createdAt: number;
}

export interface SendOutboxResult {
  sent: number;
  failed: number;
  retried: number;
}

export interface ProcessActionsResult {
  done: number;
  retried: number;
  dropped: number;
}

export interface SyncOnceResult {
  appliedEvents: number;
  resynced: boolean;
  cursor: number;
}

export interface DownloadAttachmentResult {
  attachmentId: string;
  localRelPath: string;
  absolutePath: string;
  sizeBytes: number;
  sha256: string;
  resumed: boolean;
}

export interface EvictResult {
  evicted: string[];
  freedBytes: number;
}

/** 已知消息类型；未知类型不丢弃，按占位渲染。 */
export const KNOWN_MESSAGE_TYPES = ['text', 'image', 'file', 'system'] as const;

export function isKnownMessageType(messageType: string): boolean {
  return (KNOWN_MESSAGE_TYPES as readonly string[]).includes(messageType);
}

/** 已知系统事件；未知事件同样保留原始 payload。 */
export const KNOWN_SYSTEM_EVENTS = [
  'group_created',
  'group_renamed',
  'group_avatar_updated',
  'group_announcement_updated',
  'member_joined',
  'member_left',
  'member_removed',
  'role_changed',
  'owner_transferred',
  'conversation_dissolved',
] as const;

export function isKnownSystemEvent(event: unknown): boolean {
  return typeof event === 'string' && (KNOWN_SYSTEM_EVENTS as readonly string[]).includes(event);
}
