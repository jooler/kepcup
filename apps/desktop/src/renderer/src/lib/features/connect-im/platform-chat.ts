import type {
  AttachmentMessageType,
  AttachmentRecord,
  AttachmentUrlResult,
  AttachmentVariant,
  ConversationRecord,
  DownloadAttachmentResult,
  ImContact,
  ImContactListResult,
  ImFriendRequest,
  ImFriendRequestListResult,
  ImMessageSearchResult,
  ImUserSearchResult,
  ImUserSummary,
  MessageRecord,
  MemberRecord,
} from '@kepcup/chat-store';

/**
 * `window.kepcup.platform.chat.*` 的渲染层访问口（主进程 @kepcup/chat-store 实现）。
 * 渲染层不直接碰 SQLite / 附件目录，所有读写 / 同步 / 下载都经 IPC；
 * 错误约定同 connectAccount / teamServers：reject Error.message 是 JSON 载荷。
 */
export interface ChatAttachmentContent {
  attachmentId: string;
  variant: AttachmentVariant;
  fileName: string;
  mime: string;
  sizeBytes: number;
  dataBase64: string;
}

export interface PlatformChatApi {
  open(input: { accountId: string }): Promise<{ accountId: string }>;
  logout(): Promise<{ ok: true }>;
  clearLocalData(input?: { accountId?: string }): Promise<{ ok: true }>;
  getConversations(): Promise<{ conversations: ConversationRecord[] }>;
  getConversation(input: {
    conversationId: string;
  }): Promise<{ conversation: ConversationRecord | null; members: MemberRecord[] }>;
  refreshConversation(input: {
    conversationId: string;
  }): Promise<{ conversation: ConversationRecord; members: MemberRecord[] }>;
  /** 旧 preload / 主进程未重启时缺此方法：只影响本地成员快照回写（内存态仍会刷新）。 */
  updateSelfProfile?(input: {
    displayName?: string;
    avatarUrl?: string | null;
  }): Promise<{ updated: number }>;
  /** 旧 preload / 主进程未重启时缺此方法：跳过本地缓存裁剪（读取路径仍按 joinedSeq 兜底下界）。 */
  pruneMessages?(input: {
    conversationId: string;
    maxSeq: number;
  }): Promise<{ removedMessages: number; removedAttachments: number }>;
  createConversation(input: {
    type: 'direct' | 'group';
    targetUserId?: string;
    title?: string;
    memberUserIds?: string[];
  }): Promise<{ created: boolean; conversation: ConversationRecord }>;
  /** 幂等获取 / 创建自我会话（type=self）；旧 preload 缺此方法时不提供入口。 */
  getOrCreateSelfConversation?(): Promise<{ conversation: ConversationRecord }>;
  // 阶段 C 新增能力：旧 preload / 主进程未重启时缺这些方法，按可选能力探测，
  // 缺失只隐藏/禁用相关入口，不把整个 Connect IM 判为不可用。
  searchImUsers?(input: {
    q: string;
    limit?: number;
    cursor?: string;
  }): Promise<ImUserSearchResult>;
  getImUserProfile?(input: { userId: string }): Promise<{ user: ImUserSummary }>;
  /** 真人消息内容搜索（1–100 码点）；旧 preload 缺方法时隐藏消息命中。 */
  searchImMessages?(input: {
    q: string;
    limit?: number;
    cursor?: string;
  }): Promise<ImMessageSearchResult>;
  /** 按 seq 取目标消息前后窗口（搜索结果跳转定位）；旧 preload 缺方法时提示重启。 */
  getMessagesAround?(input: {
    conversationId: string;
    seq: number;
    limit?: number;
  }): Promise<{ items: MessageRecord[]; hasMore: boolean }>;
  // 通讯录（联系人 / 备注标签 / 拉黑 / 删除）：旧 preload / 主进程未重启时缺这些方法，
  // 同样按可选能力探测（缺方法时通讯录真人联系人 tab 显示不可用提示）。
  listImContacts?(): Promise<ImContactListResult>;
  updateImContactMeta?(input: {
    userId: string;
    remark?: string;
    remarkAvatar?: string | null;
    tags?: string[];
  }): Promise<ImContact>;
  clearImContactMeta?(input: { userId: string }): Promise<{ ok: true }>;
  deleteImContact?(input: { userId: string }): Promise<{ ok: true }>;
  blockImContact?(input: { userId: string }): Promise<ImContact>;
  unblockImContact?(input: { userId: string }): Promise<ImContact>;
  // 好友请求（添加好友）：旧 preload / 主进程未重启时缺这些方法，按可选能力探测。
  listImFriendRequests?(): Promise<ImFriendRequestListResult>;
  createImFriendRequest?(input: {
    targetUserId: string;
    message?: string;
  }): Promise<ImFriendRequest>;
  acceptImFriendRequest?(input: { requestId: string }): Promise<ImFriendRequest>;
  rejectImFriendRequest?(input: { requestId: string }): Promise<ImFriendRequest>;
  updateConversation?(input: {
    conversationId: string;
    title?: string;
    avatarUrl?: string;
    announcement?: string;
  }): Promise<{ conversation: ConversationRecord; members: MemberRecord[] }>;
  addConversationMembers?(input: {
    conversationId: string;
    userIds: string[];
  }): Promise<{ conversation: ConversationRecord; members: MemberRecord[] }>;
  removeConversationMember?(input: {
    conversationId: string;
    userId: string;
  }): Promise<{ conversation: ConversationRecord | null; members: MemberRecord[] }>;
  updateConversationMemberRole?(input: {
    conversationId: string;
    userId: string;
    role: 'owner' | 'admin' | 'member';
  }): Promise<{ conversation: ConversationRecord; members: MemberRecord[] }>;
  leaveConversation?(input: { conversationId: string }): Promise<{ ok: true }>;
  getMessages(input: {
    conversationId: string;
    limit?: number;
    beforeSeq?: number;
    afterSeq?: number;
  }): Promise<{ items: MessageRecord[]; hasMore: boolean }>;
  sendText(input: {
    conversationId: string;
    text: string;
    replyToId?: string;
    clientMessageId?: string;
  }): Promise<{ message: MessageRecord }>;
  sendAttachment(input: {
    conversationId: string;
    fileName: string;
    messageType: AttachmentMessageType;
    caption?: string;
    durationMs?: number;
    replyToId?: string;
    clientMessageId?: string;
    bytesBase64?: string;
  }): Promise<{ message: MessageRecord; attachment: AttachmentRecord }>;
  retryMessage(input: { localId: string }): Promise<{ ok: boolean }>;
  /** `messages` 为本次实际变动的消息（发送中 / 已确认 / 失败 / 待重试）；旧主进程可能缺省。 */
  flushOutbox(): Promise<{
    sent: number;
    failed: number;
    retried: number;
    messages?: MessageRecord[];
  }>;
  /**
   * `messages` 为本次增量同步新增 / 改动的消息（resynced 时为空）；`metadataChanged` 表示
   * 本次是否改动了会话元数据（新建 / 群信息 / 成员 / 已读）；旧主进程可能都缺省。
   */
  sync(): Promise<{
    appliedEvents: number;
    resynced: boolean;
    cursor: number;
    messages?: MessageRecord[];
    metadataChanged?: boolean;
  }>;
  loadOlderMessages(input: {
    conversationId: string;
    beforeSeq?: number;
    limit?: number;
  }): Promise<{ items: MessageRecord[]; hasMore: boolean }>;
  syncConversation(input: { conversationId: string }): Promise<{ fetched: number }>;
  downloadAttachment(input: {
    attachmentId: string;
    variant?: AttachmentVariant;
  }): Promise<DownloadAttachmentResult>;
  getAttachmentLocalPath(input: {
    attachmentId: string;
    variant?: AttachmentVariant;
  }): Promise<{ absolutePath: string; localRelPath: string } | null>;
  getAttachmentUrl(input: {
    attachmentId: string;
    variant?: AttachmentVariant;
  }): Promise<AttachmentUrlResult>;
  getAttachment(input: { attachmentId: string }): Promise<{ attachment: AttachmentRecord | null }>;
  readAttachment(input: {
    attachmentId: string;
    variant?: AttachmentVariant;
    maxBytes?: number;
  }): Promise<ChatAttachmentContent>;
  markRead(input: { conversationId: string; seq: number }): Promise<{ lastReadSeq: number }>;
  queuePendingAction(input: {
    actionType: 'read' | 'recall' | 'report';
    conversationId?: string;
    payload?: Record<string, unknown>;
  }): Promise<{ id: string }>;
  /** `messages` 为本次动作（如撤回）实际改动的消息；旧主进程可能缺省。 */
  flushPendingActions(): Promise<{
    done: number;
    retried: number;
    dropped: number;
    messages?: MessageRecord[];
  }>;
  clearConversation(input: {
    conversationId: string;
  }): Promise<{ removedMessages: number; removedAttachments: number }>;
  setAttachmentLimit(input: { limitBytes: number }): Promise<{
    evicted: string[];
    freedBytes: number;
  }>;
  usage(): Promise<{
    dbBytes: number;
    walBytes: number;
    shmBytes: number;
    attachmentBytes: number;
    readyAttachmentBytes: number;
    conversationCount: number;
    messageCount: number;
    attachmentCount: number;
    pendingOutboxCount: number;
  }>;
  realtimeStart(): Promise<{ ok: true }>;
  realtimeStop(): Promise<{ ok: true }>;
  onSyncHint(callback: (hint: { cursor: number | null }) => void): () => void;
  onRealtimeStatus(
    callback: (payload: { status: string; detail: string | null }) => void,
  ): () => void;
}

export function getPlatformChatApi(): PlatformChatApi | null {
  if (typeof window === 'undefined') return null;
  const chat = (window as unknown as { kepcup?: { platform?: { chat?: unknown } } }).kepcup
    ?.platform?.chat;
  if (chat === null || chat === undefined || typeof chat !== 'object') return null;
  const candidate = chat as Record<string, unknown>;
  // 基础能力（阶段 2 及之前已发布）：缺失才判不可用。阶段 C 新增方法走可选能力探测。
  const required = [
    'open',
    'logout',
    'clearLocalData',
    'getConversations',
    'getConversation',
    'refreshConversation',
    'createConversation',
    'getMessages',
    'sendText',
    'sendAttachment',
    'retryMessage',
    'flushOutbox',
    'sync',
    'loadOlderMessages',
    'syncConversation',
    'downloadAttachment',
    'getAttachmentLocalPath',
    'getAttachmentUrl',
    'getAttachment',
    'readAttachment',
    'markRead',
    'queuePendingAction',
    'flushPendingActions',
    'clearConversation',
    'setAttachmentLimit',
    'usage',
    'realtimeStart',
    'realtimeStop',
    'onSyncHint',
    'onRealtimeStatus',
  ];
  return required.every((name) => typeof candidate[name] === 'function')
    ? (candidate as unknown as PlatformChatApi)
    : null;
}

export interface ChatErrorInfo {
  code: string | null;
  message: string;
  status: number | null;
}

export function parseChatError(error: unknown): ChatErrorInfo {
  const raw = error instanceof Error ? error.message : String(error ?? '');
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed !== null && typeof parsed === 'object') {
      const data = parsed as { code?: unknown; message?: unknown; status?: unknown };
      return {
        code: typeof data.code === 'string' ? data.code : null,
        message:
          typeof data.message === 'string' && data.message !== ''
            ? data.message
            : typeof data.code === 'string'
              ? data.code
              : raw,
        status: typeof data.status === 'number' ? data.status : null,
      };
    }
  } catch {
    // 非 JSON 包装：原样透出文本。
  }
  return { code: null, message: raw === '' ? '操作失败' : raw, status: null };
}

export interface ChatErrorLike {
  code: string | null;
  message: string;
  status: number | null;
}

export function chatErrorCode(error: unknown): string | null {
  return parseChatError(error).code;
}

/** 读取文件为 base64（分块 btoa，避免大文件 spread 栈溢出）。 */
export async function readFileAsBase64(file: File): Promise<string> {
  const buffer = await file.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const chunk = bytes.subarray(offset, Math.min(bytes.length, offset + chunkSize));
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}
