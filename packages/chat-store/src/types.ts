export const CHAT_SCHEMA_VERSION = 3;
export const DEFAULT_ATTACHMENT_LIMIT_BYTES = 2 * 1024 * 1024 * 1024;
export const TOKEN_DOWNLOAD_URL_SKEW_MS = 5_000;

/** 附件变体：原图 / 预览图 / 缩略图（与 OpenAPI `ImAttachmentVariantName` 一致）。 */
export type AttachmentVariant = 'thumb' | 'preview' | 'original';
export type AttachmentMediaType = 'image' | 'video' | 'audio' | 'file';
export type AttachmentVariantStatus = 'none' | 'pending' | 'ready' | 'failed';

/** 服务端衍生变体元数据（OpenAPI `ImAttachmentDerivative`）。 */
export interface AttachmentDerivativeInfo {
  mime: string;
  sizeBytes: number;
  width?: number | null;
  height?: number | null;
}

/** 服务端契约的最小结构面（字段名与 OpenAPI Im* schema 一致）。 */
export interface ServerAttachment {
  id: string;
  fileName: string;
  mime: string;
  sizeBytes: number;
  width?: number | null;
  height?: number | null;
  sha256: string;
  mediaType?: AttachmentMediaType | null;
  variantStatus?: AttachmentVariantStatus | null;
  originalExpiresAt?: string | null;
  originalDeletedAt?: string | null;
  thumb?: AttachmentDerivativeInfo | null;
  preview?: AttachmentDerivativeInfo | null;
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
  /** 入群时的会话 seq 水位：新成员只能看到 seq > joinedSeq 的新消息（缺省 = 不过滤）。 */
  joinedSeq?: number | null;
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

/** 下载换取响应里按变体携带的短时效预签名 URL 条目。 */
export interface ImAttachmentVariantUrl {
  variant: AttachmentVariant;
  url: string;
  expiresAt: string;
  fileName?: string;
  mime: string;
  sizeBytes: number;
  width?: number | null;
  height?: number | null;
  sha256?: string;
}

export interface ImAttachmentDownloadUrl {
  url: string;
  expiresAt: string;
  fileName: string;
  mime: string;
  sizeBytes: number;
  sha256: string;
  /** 主 url 实际对应的变体（降级时可能不同于请求的 variant）。 */
  variant?: AttachmentVariant;
  mediaType?: AttachmentMediaType;
  /** full=原图仍在；placeholder=原图已清理（degraded=true，仍返回可用的 thumb / preview）。 */
  state?: 'full' | 'placeholder';
  /** 请求的变体不可用而降级。 */
  degraded?: boolean;
  originalExpiresAt?: string | null;
  originalDeletedAt?: string | null;
  variants?: Partial<Record<AttachmentVariant, ImAttachmentVariantUrl>>;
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

/** 用户公开资料（OpenAPI `ImUserSummary`）：不含手机号原文、邮箱、bio 等敏感字段。 */
export interface ImUserSummary {
  userId: string;
  displayName: string;
  avatarUrl: string | null;
  phoneMasked?: string;
}

export interface ImUserSearchResult {
  items: ImUserSummary[];
  nextCursor: string | null;
}

/** 真人消息内容搜索命中的会话类型（OpenAPI `ImConversationType`）。 */
export type ImMessageSearchConversationType = 'direct' | 'group' | 'official' | 'self';

/** 真人消息内容搜索命中（OpenAPI `ImMessageSearchHit`）。 */
export interface ImMessageSearchHit {
  conversationId: string;
  conversationType: ImMessageSearchConversationType;
  /** 会话显示名（与桌面端会话标题口径一致；无可用名称时为空串）。 */
  conversationTitle: string;
  messageId: string;
  seq: number;
  /** 命中上下文片段（≤200 字，含省略号）。 */
  snippet: string;
  senderUserId: string | null;
  senderDisplayName: string | null;
  createdAt: string;
}

/** 真人消息内容搜索结果（OpenAPI `ImMessageSearchResponse`）。 */
export interface ImMessageSearchResult {
  items: ImMessageSearchHit[];
  nextCursor: string | null;
}

/** 更新本地成员快照中当前账号自己的显示名 / 头像（`updateSelfProfile`）。 */
export interface UpdateSelfProfileInput {
  displayName?: string;
  /** 传 null 表示清空头像。 */
  avatarUrl?: string | null;
}

/**
 * 当前用户通讯录联系人条目（OpenAPI `ImContact`）：公开资料 + 仅本人可见的
 * 备注 / 备注头像 / 标签 / 拉黑状态。`isSelf=true` 是通讯录第一项（当前用户自己）。
 */
export interface ImContact {
  userId: string;
  displayName: string;
  avatarUrl: string | null;
  remark: string;
  /** 仅本人可见的备注头像 data URL（未设置 / 自己条目为 null）。 */
  remarkAvatar: string | null;
  tags: string[];
  blocked: boolean;
  isSelf: boolean;
  updatedAt: string | null;
}

export interface ImContactListResult {
  items: ImContact[];
  /** 我收到的待处理好友请求数（服务端 `GET /api/v1/im/contacts` 必返回，用于角标）。 */
  pendingRequestCount: number;
}

export type ImFriendRequestStatus = 'pending' | 'accepted' | 'rejected';

/** 好友请求里携带的用户公开资料（OpenAPI `ImFriendRequestUser`）。 */
export interface ImFriendRequestUser {
  userId: string;
  displayName: string;
  avatarUrl: string | null;
}

/** 好友请求（OpenAPI `ImFriendRequest`）：请求方 / 接收方 + 验证消息 + 状态与时间。 */
export interface ImFriendRequest {
  id: string;
  requester: ImFriendRequestUser;
  addressee: ImFriendRequestUser;
  message: string;
  status: ImFriendRequestStatus;
  createdAt: string;
  updatedAt: string;
  respondedAt: string | null;
}

/** 待处理好友请求列表（OpenAPI `ImFriendRequestListResponse`，仅 pending）。 */
export interface ImFriendRequestListResult {
  received: ImFriendRequest[];
  sent: ImFriendRequest[];
  pendingCount: number;
}

export interface CreateImFriendRequestInput {
  targetUserId: string;
  /** 可选验证消息（服务端 trim 后 ≤200 字符）。 */
  message?: string;
}

/** PUT 全量替换：省略的字段视为清空（不清空时显式传原值）。 */
export interface UpdateImContactMetaInput {
  remark?: string;
  /** 备注头像 data URL；`null` / 空串 / 省略均视为清空。 */
  remarkAvatar?: string | null;
  tags?: string[];
}

export type ImGroupMemberRole = 'owner' | 'admin' | 'member';

export interface UpdateConversationInput {
  title?: string;
  avatarUrl?: string;
  announcement?: string;
}

export type SendableMessageType = 'text' | 'image' | 'video' | 'voice' | 'file';
export type AttachmentMessageType = Exclude<SendableMessageType, 'text'>;

export interface SendMessageBody {
  clientMessageId: string;
  messageType: SendableMessageType;
  text?: string;
  attachmentId?: string;
  replyToId?: string;
  /** 仅 voice 消息：{ durationMs }（1–60000 ms）。 */
  payload?: Record<string, unknown>;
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
    query?: { variant?: AttachmentVariant },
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
  /** 幂等获取 / 创建自我会话（Saved Messages，type=self）。 */
  getOrCreateSelfConversation?(signal?: AbortSignal): Promise<ServerConversation>;
  recallMessage?(conversationId: string, messageId: string, signal?: AbortSignal): Promise<void>;
  createReport?(
    body: { messageId: string; category: string; description?: string },
    signal?: AbortSignal,
  ): Promise<{ id: string; status: string }>;
  searchImUsers?(
    query: { q: string; limit?: number; cursor?: string },
    signal?: AbortSignal,
  ): Promise<ImUserSearchResult>;
  getImUserProfile?(userId: string, signal?: AbortSignal): Promise<ImUserSummary>;
  searchImMessages?(
    query: { q: string; limit?: number; cursor?: string },
    signal?: AbortSignal,
  ): Promise<ImMessageSearchResult>;
  listImContacts?(signal?: AbortSignal): Promise<ImContactListResult>;
  updateImContactMeta?(
    userId: string,
    body: UpdateImContactMetaInput,
    signal?: AbortSignal,
  ): Promise<ImContact>;
  clearImContactMeta?(userId: string, signal?: AbortSignal): Promise<void>;
  deleteImContact?(userId: string, signal?: AbortSignal): Promise<void>;
  blockImContact?(userId: string, signal?: AbortSignal): Promise<ImContact>;
  unblockImContact?(userId: string, signal?: AbortSignal): Promise<ImContact>;
  listImFriendRequests?(signal?: AbortSignal): Promise<ImFriendRequestListResult>;
  createImFriendRequest?(
    body: CreateImFriendRequestInput,
    signal?: AbortSignal,
  ): Promise<ImFriendRequest>;
  acceptImFriendRequest?(requestId: string, signal?: AbortSignal): Promise<ImFriendRequest>;
  rejectImFriendRequest?(requestId: string, signal?: AbortSignal): Promise<ImFriendRequest>;
  updateConversation?(
    conversationId: string,
    body: UpdateConversationInput,
    signal?: AbortSignal,
  ): Promise<ServerConversation>;
  leaveConversation?(conversationId: string, signal?: AbortSignal): Promise<void>;
  addConversationMembers?(
    conversationId: string,
    body: { userIds: string[] },
    signal?: AbortSignal,
  ): Promise<ServerConversation>;
  removeConversationMember?(
    conversationId: string,
    userId: string,
    signal?: AbortSignal,
  ): Promise<void>;
  updateConversationMemberRole?(
    conversationId: string,
    userId: string,
    body: { role: ImGroupMemberRole },
    signal?: AbortSignal,
  ): Promise<ServerConversation>;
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
  /** 入群时的会话 seq 水位（旧库 / 服务端未下发时缺省）。 */
  joinedSeq?: number | null;
}

export type MessageStatus = 'pending' | 'sending' | 'sent' | 'failed';

export type AttachmentLocalStatus = 'none' | 'downloading' | 'ready' | 'failed';

/** 单个衍生变体（thumb / preview）的本地缓存状态。 */
export interface AttachmentVariantLocal {
  localStatus: AttachmentLocalStatus;
  localRelPath: string | null;
  downloadedBytes: number;
  lastAccessAt: number | null;
  localError: string | null;
  mime: string | null;
  sizeBytes: number | null;
  width: number | null;
  height: number | null;
}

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
  localStatus: AttachmentLocalStatus;
  localRelPath: string | null;
  downloadedBytes: number;
  lastAccessAt: number | null;
  localError: string | null;
  createdAt: number;
  mediaType: AttachmentMediaType | null;
  variantStatus: AttachmentVariantStatus;
  originalExpiresAt: number | null;
  originalDeletedAt: number | null;
  thumb: AttachmentDerivativeInfo | null;
  preview: AttachmentDerivativeInfo | null;
  /** 衍生变体本地缓存状态（未请求过时 localStatus='none'）。 */
  variantCache: { thumb: AttachmentVariantLocal; preview: AttachmentVariantLocal };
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
  /** 语音消息时长（毫秒），由 payload.durationMs 归一；无则 null。 */
  durationMs: number | null;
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
  payloadJson: string | null;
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

/** flushOutbox 的增量回执：附带本次实际变动的消息（状态流转 / 服务端回执合并）。 */
export interface SendOutboxChangesResult extends SendOutboxResult {
  messages: MessageRecord[];
}

export interface ProcessActionsResult {
  done: number;
  retried: number;
  dropped: number;
}

/** processPendingActions 的增量回执：附带本次撤回等动作实际改动的消息。 */
export interface ProcessActionsChangesResult extends ProcessActionsResult {
  messages: MessageRecord[];
}

export interface SyncOnceResult {
  appliedEvents: number;
  resynced: boolean;
  cursor: number;
}

/** syncOnce 的增量回执：附带本次事件应用新增 / 改动的消息（resynced 时为空）。 */
export interface SyncOnceChangesResult extends SyncOnceResult {
  messages: MessageRecord[];
  /** 本次事件是否改动了会话元数据（新建会话 / 群信息 / 成员 / 已读等），渲染层据此刷新会话列表。 */
  metadataChanged: boolean;
}

export interface DownloadAttachmentResult {
  attachmentId: string;
  localRelPath: string;
  absolutePath: string;
  sizeBytes: number;
  sha256: string;
  resumed: boolean;
  /** 请求的变体（默认 original）。 */
  variant: AttachmentVariant;
  /** 服务端实际返回 / 落盘的变体（降级时可能不同）。 */
  resolvedVariant: AttachmentVariant;
  degraded: boolean;
  state: 'full' | 'placeholder';
}

/** 换取附件短时效预签名 URL 的结果（渲染层用于视频 / 语音播放或按需加载）。 */
export interface AttachmentUrlResult {
  attachmentId: string;
  url: string;
  expiresAt: string;
  fileName: string;
  mime: string;
  sizeBytes: number;
  sha256: string;
  variant: AttachmentVariant;
  resolvedVariant: AttachmentVariant;
  mediaType: AttachmentMediaType | null;
  state: 'full' | 'placeholder';
  degraded: boolean;
  originalExpiresAt: number | null;
  originalDeletedAt: number | null;
  variants: Partial<Record<AttachmentVariant, ImAttachmentVariantUrl>>;
}

export interface EvictResult {
  /**
   * 被淘汰的本地缓存条目：原图记 `attachmentId`，衍生变体记 `attachmentId:variant`
   * （thumb / preview 与总容量共同参与 LRU；删文件但保留元数据行）。
   */
  evicted: string[];
  freedBytes: number;
}

/** 已知消息类型；未知类型不丢弃，按占位渲染。 */
export const KNOWN_MESSAGE_TYPES = ['text', 'image', 'video', 'voice', 'file', 'system'] as const;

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
