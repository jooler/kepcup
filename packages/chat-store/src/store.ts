import {
  closeSync,
  copyFileSync,
  existsSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { Buffer } from 'node:buffer';
import { ChatStoreError, asApiError } from './errors.js';
import { defaultRandomBytes, randomUuidV4, type RandomBytes } from './ids.js';
import {
  CHAT_SCHEMA_VERSION,
  DEFAULT_ATTACHMENT_LIMIT_BYTES,
  TOKEN_DOWNLOAD_URL_SKEW_MS,
  type AttachmentDerivativeInfo,
  type AttachmentMediaType,
  type AttachmentMessageType,
  type AttachmentRecord,
  type AttachmentUrlResult,
  type AttachmentVariant,
  type AttachmentVariantLocal,
  type AttachmentVariantStatus,
  type ChatApi,
  type ConversationRecord,
  type DownloadAttachmentResult,
  type EvictResult,
  type ImAttachmentDownloadUrl,
  type ImAttachmentVariantUrl,
  type MemberRecord,
  type MessageRecord,
  type MessageStatus,
  type OutboxRecord,
  type PendingActionRecord,
  type ProcessActionsChangesResult,
  type ProcessActionsResult,
  type SendOutboxChangesResult,
  type SendOutboxResult,
  type SendMessageBody,
  type ServerAttachment,
  type ServerConversation,
  type ServerConversationMember,
  type ServerEvent,
  type ServerMessage,
  type SyncOnceChangesResult,
  type SyncOnceResult,
  type UploadAttachmentInput,
} from './types.js';
import { CHAT_MIGRATIONS, migrateDatabase, type ChatMigration } from './migrations.js';
import {
  attachmentRelPathFor,
  attachmentVariantRelPathFor,
  chatAccountPaths,
  ensureDir0700,
  ensureFile0600,
  fileExists,
  fileSize,
  resolveAccountRelativePath,
  type ChatAccountPaths,
} from './paths.js';
import {
  closeEncryptedDatabase,
  openEncryptedDatabase,
  secureDatabaseFiles,
  type SqliteDatabase,
} from './sqlite.js';
import { assertChatKey, generateChatKey, type ChatKeyStore } from './key-store.js';

export interface ChatStoreOptions {
  /** `<appData>/kepcup-chat`。 */
  baseDir: string;
  /** Connect 用户 id（账号目录名）；每个账号独立目录 / 库 / 密钥。 */
  accountId: string;
  keyStore: ChatKeyStore;
  now?: () => number;
  randomBytes?: RandomBytes;
  attachmentLimitBytes?: number;
  /** 库迁移列表（测试可注入自定义迁移验证升级路径）。 */
  migrations?: readonly ChatMigration[];
  /** 仅记录说明与错误码，绝不传密钥 / 预签名 URL / 明文内容。 */
  log?: (message: string, error?: unknown) => void;
}

interface ConversationRow {
  conversation_id: string;
  type: string;
  title: string;
  avatar_url: string | null;
  owner_user_id: string | null;
  announcement: string | null;
  status: string;
  last_seq: number;
  last_message_at: number | null;
  last_message_id: string | null;
  last_read_seq: number;
  unread_count: number;
  muted_until: number | null;
  synced_seq: number;
  created_at: number;
  updated_at: number;
}

interface MemberRow {
  conversation_id: string;
  user_id: string;
  role: string;
  status: string;
  display_name: string | null;
  avatar_url: string | null;
  last_read_seq: number;
  joined_at: number | null;
  joined_seq: number | null;
}

interface MessageRow {
  local_id: string;
  message_id: string | null;
  client_msg_id: string | null;
  conversation_id: string;
  seq: number | null;
  sender_type: string;
  sender_user_id: string | null;
  sender_official_account_id: string | null;
  message_type: string;
  body: string;
  payload_json: string | null;
  duration_ms: number | null;
  reply_to_id: string | null;
  attachment_id: string | null;
  status: MessageStatus;
  error_code: string | null;
  created_at_client: number;
  created_at_server: number | null;
  recalled_at: number | null;
  deleted_at: number | null;
  updated_at: number;
}

interface AttachmentRow {
  attachment_id: string;
  conversation_id: string;
  message_id: string | null;
  file_name: string;
  mime: string;
  size_bytes: number;
  width: number | null;
  height: number | null;
  sha256: string;
  remote_status: AttachmentRecord['remoteStatus'];
  local_status: AttachmentRecord['localStatus'];
  local_rel_path: string | null;
  downloaded_bytes: number;
  last_access_at: number | null;
  local_error: string | null;
  created_at: number;
  media_type: string | null;
  variant_status: string;
  original_expires_at: number | null;
  original_deleted_at: number | null;
  thumb_mime: string | null;
  thumb_size_bytes: number | null;
  thumb_width: number | null;
  thumb_height: number | null;
  preview_mime: string | null;
  preview_size_bytes: number | null;
  preview_width: number | null;
  preview_height: number | null;
}

interface AttachmentVariantRow {
  attachment_id: string;
  variant: string;
  mime: string | null;
  size_bytes: number | null;
  width: number | null;
  height: number | null;
  sha256: string | null;
  local_status: string;
  local_rel_path: string | null;
  downloaded_bytes: number;
  last_access_at: number | null;
  local_error: string | null;
  created_at: number;
}

interface OutboxRow {
  client_msg_id: string;
  conversation_id: string;
  message_type: string;
  body: string;
  payload_json: string | null;
  reply_to_id: string | null;
  attachment_id: string | null;
  attempt_count: number;
  next_attempt_at: number;
  last_error: string | null;
  created_at: number;
}

interface PendingActionRow {
  id: string;
  action_type: string;
  conversation_id: string | null;
  payload_json: string;
  attempt_count: number;
  next_attempt_at: number;
  last_error: string | null;
  created_at: number;
}

interface MessagePage {
  items: MessageRecord[];
  hasMore: boolean;
}

const MAX_SYNC_PAGES = 200;

function parseTimeMs(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'string' || value.trim() === '') return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function asString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function asNullableString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function sha256FileHex(file: string): string {
  const hash = createHash('sha256');
  const fd = openSync(file, 'r');
  try {
    const chunk = Buffer.alloc(64 * 1024);
    for (;;) {
      const read = readSync(fd, chunk, 0, chunk.length, null);
      if (read === 0) break;
      hash.update(chunk.subarray(0, read));
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest('hex');
}

function guessMime(fileName: string): string {
  const lower = fileName.toLowerCase();
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.gif')) return 'image/gif';
  if (lower.endsWith('.mp4')) return 'video/mp4';
  if (lower.endsWith('.m4v')) return 'video/x-m4v';
  if (lower.endsWith('.mov')) return 'video/quicktime';
  if (lower.endsWith('.webm')) return 'video/webm';
  if (lower.endsWith('.wav')) return 'audio/wav';
  if (lower.endsWith('.m4a')) return 'audio/mp4';
  if (lower.endsWith('.mp3')) return 'audio/mpeg';
  if (lower.endsWith('.ogg')) return 'audio/ogg';
  if (lower.endsWith('.aac')) return 'audio/aac';
  if (lower.endsWith('.pdf')) return 'application/pdf';
  if (lower.endsWith('.txt') || lower.endsWith('.md')) return 'text/plain';
  if (lower.endsWith('.zip')) return 'application/zip';
  return 'application/octet-stream';
}

function asAttachmentVariant(value: unknown): AttachmentVariant | null {
  return value === 'thumb' || value === 'preview' || value === 'original' ? value : null;
}

function asMediaType(value: unknown): AttachmentMediaType | null {
  return value === 'image' || value === 'video' || value === 'audio' || value === 'file'
    ? value
    : null;
}

function asVariantStatus(value: unknown): AttachmentVariantStatus | null {
  return value === 'none' || value === 'pending' || value === 'ready' || value === 'failed'
    ? value
    : null;
}

function normalizeDerivative(value: unknown): AttachmentDerivativeInfo | null {
  const obj = asRecord(value);
  if (obj === null) return null;
  const mime = asString(obj.mime);
  const sizeBytes = asNumber(obj.sizeBytes);
  if (mime === null || sizeBytes === null) return null;
  return {
    mime,
    sizeBytes,
    width: asNumber(obj.width),
    height: asNumber(obj.height),
  };
}

function mediaTypeForMessageType(messageType: string): AttachmentMediaType {
  if (messageType === 'image') return 'image';
  if (messageType === 'video') return 'video';
  if (messageType === 'voice') return 'audio';
  return 'file';
}

function durationMsFromPayload(payload: Record<string, unknown> | null | undefined): number | null {
  if (payload === null || payload === undefined) return null;
  const value = asNumber(payload.durationMs);
  if (value === null) return null;
  const rounded = Math.round(value);
  return rounded > 0 ? rounded : null;
}

function emptyVariantLocal(): AttachmentVariantLocal {
  return {
    localStatus: 'none',
    localRelPath: null,
    downloadedBytes: 0,
    lastAccessAt: null,
    localError: null,
    mime: null,
    sizeBytes: null,
    width: null,
    height: null,
  };
}

function rowToConversation(row: ConversationRow): ConversationRecord {
  return {
    conversationId: row.conversation_id,
    type: row.type,
    title: row.title,
    avatarUrl: row.avatar_url,
    ownerUserId: row.owner_user_id,
    announcement: row.announcement,
    status: row.status,
    lastSeq: row.last_seq,
    lastMessageAt: row.last_message_at,
    lastMessageId: row.last_message_id,
    lastReadSeq: row.last_read_seq,
    unreadCount: row.unread_count,
    mutedUntil: row.muted_until,
    syncedSeq: row.synced_seq,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToMember(row: MemberRow): MemberRecord {
  return {
    conversationId: row.conversation_id,
    userId: row.user_id,
    role: row.role,
    status: row.status,
    displayName: row.display_name,
    avatarUrl: row.avatar_url,
    lastReadSeq: row.last_read_seq,
    joinedAt: row.joined_at,
    joinedSeq: row.joined_seq ?? null,
  };
}

function derivativeFromColumns(
  mime: string | null,
  sizeBytes: number | null,
  width: number | null,
  height: number | null,
): AttachmentDerivativeInfo | null {
  if (mime === null || sizeBytes === null) return null;
  return { mime, sizeBytes, width, height };
}

function rowToVariantLocal(row: AttachmentVariantRow | undefined): AttachmentVariantLocal {
  if (row === undefined) return emptyVariantLocal();
  const status = row.local_status;
  return {
    localStatus:
      status === 'downloading' || status === 'ready' || status === 'failed' ? status : 'none',
    localRelPath: row.local_rel_path,
    downloadedBytes: row.downloaded_bytes,
    lastAccessAt: row.last_access_at,
    localError: row.local_error,
    mime: row.mime,
    sizeBytes: row.size_bytes,
    width: row.width,
    height: row.height,
  };
}

function rowToAttachment(
  row: AttachmentRow,
  variants?: { thumb?: AttachmentVariantRow; preview?: AttachmentVariantRow },
): AttachmentRecord {
  return {
    attachmentId: row.attachment_id,
    conversationId: row.conversation_id,
    messageId: row.message_id,
    fileName: row.file_name,
    mime: row.mime,
    sizeBytes: row.size_bytes,
    width: row.width,
    height: row.height,
    sha256: row.sha256,
    remoteStatus: row.remote_status,
    localStatus: row.local_status,
    localRelPath: row.local_rel_path,
    downloadedBytes: row.downloaded_bytes,
    lastAccessAt: row.last_access_at,
    localError: row.local_error,
    createdAt: row.created_at,
    mediaType: asMediaType(row.media_type),
    variantStatus: asVariantStatus(row.variant_status) ?? 'none',
    originalExpiresAt: row.original_expires_at,
    originalDeletedAt: row.original_deleted_at,
    thumb: derivativeFromColumns(
      row.thumb_mime,
      row.thumb_size_bytes,
      row.thumb_width,
      row.thumb_height,
    ),
    preview: derivativeFromColumns(
      row.preview_mime,
      row.preview_size_bytes,
      row.preview_width,
      row.preview_height,
    ),
    variantCache: {
      thumb: rowToVariantLocal(variants?.thumb),
      preview: rowToVariantLocal(variants?.preview),
    },
  };
}

function rowToMessage(row: MessageRow, attachment?: AttachmentRecord | null): MessageRecord {
  const record: MessageRecord = {
    localId: row.local_id,
    messageId: row.message_id,
    clientMessageId: row.client_msg_id,
    conversationId: row.conversation_id,
    seq: row.seq,
    senderType: row.sender_type,
    senderUserId: row.sender_user_id,
    senderOfficialAccountId: row.sender_official_account_id,
    messageType: row.message_type,
    body: row.body,
    payloadJson: row.payload_json,
    durationMs: row.duration_ms,
    replyToId: row.reply_to_id,
    attachmentId: row.attachment_id,
    status: row.status,
    errorCode: row.error_code,
    createdAtClient: row.created_at_client,
    createdAtServer: row.created_at_server,
    recalledAt: row.recalled_at,
    deletedAt: row.deleted_at,
    updatedAt: row.updated_at,
  };
  if (attachment !== undefined) record.attachment = attachment;
  return record;
}

function rowToOutbox(row: OutboxRow): OutboxRecord {
  return {
    clientMsgId: row.client_msg_id,
    conversationId: row.conversation_id,
    messageType: row.message_type,
    body: row.body,
    payloadJson: row.payload_json,
    replyToId: row.reply_to_id,
    attachmentId: row.attachment_id,
    attemptCount: row.attempt_count,
    nextAttemptAt: row.next_attempt_at,
    lastError: row.last_error,
    createdAt: row.created_at,
  };
}

function rowToPendingAction(row: PendingActionRow): PendingActionRecord {
  return {
    id: row.id,
    actionType: row.action_type,
    conversationId: row.conversation_id,
    payloadJson: row.payload_json,
    attemptCount: row.attempt_count,
    nextAttemptAt: row.next_attempt_at,
    lastError: row.last_error,
    createdAt: row.created_at,
  };
}

function normalizeServerMessage(
  raw: unknown,
  fallbackConversationId?: string | null,
  fallbackMessageId?: string | null,
): ServerMessage | null {
  const obj = asRecord(raw);
  if (obj === null) return null;
  const id = asString(obj.id) ?? fallbackMessageId;
  const conversationId = asString(obj.conversationId) ?? fallbackConversationId;
  if (id === null || id === undefined || conversationId === null || conversationId === undefined) {
    return null;
  }
  const seq = asNumber(obj.seq);
  if (seq === null) return null;
  const attachmentObj = asRecord(obj.attachment);
  let attachment: ServerAttachment | null = null;
  if (attachmentObj !== null) {
    const attachmentId = asString(attachmentObj.id);
    const fileName = asString(attachmentObj.fileName);
    const mime = asString(attachmentObj.mime);
    const sizeBytes = asNumber(attachmentObj.sizeBytes);
    const sha = asString(attachmentObj.sha256);
    if (attachmentId && fileName !== null && mime !== null && sizeBytes !== null && sha !== null) {
      attachment = {
        id: attachmentId,
        fileName,
        mime,
        sizeBytes,
        width: asNumber(attachmentObj.width),
        height: asNumber(attachmentObj.height),
        sha256: sha,
        mediaType: asMediaType(attachmentObj.mediaType),
        variantStatus: asVariantStatus(attachmentObj.variantStatus),
        originalExpiresAt: asNullableString(attachmentObj.originalExpiresAt),
        originalDeletedAt: asNullableString(attachmentObj.originalDeletedAt),
        thumb: normalizeDerivative(attachmentObj.thumb),
        preview: normalizeDerivative(attachmentObj.preview),
      };
    }
  }
  const payload = asRecord(obj.payload);
  return {
    id,
    conversationId,
    seq,
    senderType: asString(obj.senderType) ?? 'user',
    senderUserId: asNullableString(obj.senderUserId),
    senderOfficialAccountId: asNullableString(obj.senderOfficialAccountId),
    messageType: asString(obj.messageType) ?? 'unknown',
    text: asString(obj.text) ?? '',
    payload: payload ?? undefined,
    attachment,
    replyToId: asNullableString(obj.replyToId),
    clientMessageId: asNullableString(obj.clientMessageId),
    recalledAt: asNullableString(obj.recalledAt),
    createdAt: asString(obj.createdAt) ?? new Date(0).toISOString(),
  };
}

function normalizeConversationSnapshot(
  raw: unknown,
  fallbackId?: string | null,
): (Partial<ServerConversation> & { id: string; lastMessageAt?: string | null }) | null {
  const obj = asRecord(raw);
  if (obj === null) return null;
  const id = asString(obj.id) ?? asString(obj.conversationId) ?? fallbackId ?? undefined;
  if (id === undefined || id === null || id === '') return null;
  const result: Partial<ServerConversation> & { id: string; lastMessageAt?: string | null } = {
    id,
  };
  if (typeof obj.type === 'string') result.type = obj.type;
  if (typeof obj.title === 'string') result.title = obj.title;
  if ('avatarUrl' in obj) result.avatarUrl = asNullableString(obj.avatarUrl);
  if ('announcement' in obj) result.announcement = asNullableString(obj.announcement);
  if ('ownerUserId' in obj) result.ownerUserId = asNullableString(obj.ownerUserId);
  if (typeof obj.status === 'string') result.status = obj.status;
  if (typeof obj.lastSeq === 'number') result.lastSeq = obj.lastSeq;
  if (typeof obj.lastReadSeq === 'number') result.lastReadSeq = obj.lastReadSeq;
  if (typeof obj.unreadCount === 'number') result.unreadCount = obj.unreadCount;
  if ('mutedUntil' in obj) result.mutedUntil = asNullableString(obj.mutedUntil);
  if (typeof obj.memberCount === 'number') result.memberCount = obj.memberCount;
  if ('lastMessageAt' in obj) result.lastMessageAt = asNullableString(obj.lastMessageAt);
  if ('lastMessage' in obj) {
    const msg = normalizeServerMessage(obj.lastMessage, id);
    if (msg !== null) result.lastMessage = msg;
  }
  if (typeof obj.createdAt === 'string') result.createdAt = obj.createdAt;
  if (typeof obj.updatedAt === 'string') result.updatedAt = obj.updatedAt;
  if (Array.isArray(obj.members)) {
    const members: ServerConversationMember[] = [];
    for (const rawMember of obj.members) {
      const member = asRecord(rawMember);
      if (member === null) continue;
      const userId = asString(member.userId);
      if (userId === null) continue;
      members.push({
        userId,
        displayName: asString(member.displayName) ?? '',
        avatarUrl: asNullableString(member.avatarUrl),
        role: asString(member.role) ?? 'member',
        lastReadSeq: asNumber(member.lastReadSeq) ?? 0,
        joinedAt: asString(member.joinedAt) ?? new Date(0).toISOString(),
        joinedSeq: asNumber(member.joinedSeq),
      });
    }
    result.members = members;
  }
  return result;
}

/** 单账号聊天本地仓储（加密 SQLite + 附件目录）。 */
export class ChatStore {
  readonly #options: ChatStoreOptions;
  readonly #paths: ChatAccountPaths;
  readonly #now: () => number;
  readonly #randomBytes: RandomBytes;
  readonly #log: (message: string, error?: unknown) => void;
  #db: SqliteDatabase | null = null;
  #attachmentLimitBytes: number;
  readonly #downloads = new Map<string, Promise<DownloadAttachmentResult>>();
  /** 落盘目标互斥锁（key = `${attachmentId}:${resolvedVariant}`）：不同请求变体降级到同一变体时串行落盘。 */
  readonly #targetLocks = new Map<string, Promise<void>>();
  #flushing: Promise<SendOutboxChangesResult> | null = null;
  #syncing: Promise<SyncOnceChangesResult> | null = null;

  constructor(options: ChatStoreOptions) {
    this.#options = options;
    this.#paths = chatAccountPaths(options.baseDir, options.accountId);
    this.#now = options.now ?? Date.now;
    this.#randomBytes = options.randomBytes ?? defaultRandomBytes;
    this.#log = options.log ?? (() => undefined);
    this.#attachmentLimitBytes = options.attachmentLimitBytes ?? DEFAULT_ATTACHMENT_LIMIT_BYTES;
  }

  get accountId(): string {
    return this.#paths.accountId;
  }

  get paths(): ChatAccountPaths {
    return this.#paths;
  }

  get isOpen(): boolean {
    return this.#db !== null;
  }

  get attachmentLimitBytes(): number {
    return this.#attachmentLimitBytes;
  }

  // --- 生命周期 -------------------------------------------------------------

  /**
   * 打开账号库：无库时按现有密钥新建（没有密钥则生成 32 字节并交 KeyStore 保管），
   * 有库但无密钥 → CHAT_KEY_MISSING（绝不悄悄重建）；有库密钥错 / 损坏 → CHAT_DB_UNREADABLE。
   */
  async open(): Promise<void> {
    if (this.#db !== null) return;
    ensureDir0700(this.#paths.baseDir);
    ensureDir0700(this.#paths.accountDir);
    ensureDir0700(this.#paths.attachmentsDir);
    const dbExists = existsSync(this.#paths.dbFile);
    let key = await this.#options.keyStore.getKey(this.#paths.accountId);
    if (key === null) {
      if (dbExists) {
        throw new ChatStoreError('CHAT_KEY_MISSING', '本地聊天库存在但找不到对应密钥');
      }
      const generated = generateChatKey(this.#randomBytes);
      await this.#options.keyStore.setKey(this.#paths.accountId, generated);
      key = generated;
    } else {
      assertChatKey(key);
    }
    const db = openEncryptedDatabase(this.#paths.dbFile, key);
    try {
      secureDatabaseFiles(this.#paths);
      migrateDatabase(db, {
        ...(this.#options.migrations === undefined ? {} : { migrations: this.#options.migrations }),
        dbBackupPath: this.#paths.dbBackupFile,
      });
      this.#db = db;
      this.transaction(() => {
        this.#setMetaInternal('user_id', this.#paths.accountId);
        this.#setMetaInternal('schema_version', String(CHAT_SCHEMA_VERSION));
        db.prepare("update messages set status = 'pending' where status = 'sending'").run();
      });
      this.#cleanupPartialDownloads();
      this.enforceAttachmentLimit();
      secureDatabaseFiles(this.#paths);
    } catch (error) {
      this.#db = null;
      closeEncryptedDatabase(db);
      throw error;
    }
  }

  close(): void {
    const db = this.#db;
    if (db === null) return;
    this.#db = null;
    closeEncryptedDatabase(db);
    secureDatabaseFiles(this.#paths);
  }

  /** 清理：关闭库、删 `chat.db*` / `chat.db.bak` / `attachments/` 并删除 KeyStore 中的密钥。 */
  async clearLocalData(): Promise<void> {
    this.close();
    rmSync(this.#paths.accountDir, { recursive: true, force: true });
    await this.#options.keyStore.deleteKey(this.#paths.accountId);
  }

  /** 设置附件缓存上限（默认 2 GiB）；立即按新上限淘汰。 */
  setAttachmentLimit(limitBytes: number): EvictResult {
    if (!Number.isFinite(limitBytes) || limitBytes < 0) {
      throw new ChatStoreError('CHAT_INVALID_INPUT', '附件缓存上限不合法');
    }
    this.#attachmentLimitBytes = Math.floor(limitBytes);
    const result = this.enforceAttachmentLimit();
    return result;
  }

  // --- 低层工具 -------------------------------------------------------------

  #requireDb(): SqliteDatabase {
    const db = this.#db;
    if (db === null) throw new ChatStoreError('CHAT_NOT_OPEN', '聊天本地库尚未打开');
    return db;
  }

  /** 把本次写入触碰过的消息 localId 集合转为最新记录（已删行跳过），供渲染层增量更新。 */
  #collectChangedMessages(changed: ReadonlySet<string>): MessageRecord[] {
    const out: MessageRecord[] = [];
    for (const localId of changed) {
      const message = this.getMessageByLocalId(localId);
      if (message !== null) out.push(message);
    }
    return out;
  }

  transaction<T>(fn: () => T): T {
    const db = this.#requireDb();
    return db.transaction(fn)();
  }

  #afterWrite(): void {
    secureDatabaseFiles(this.#paths);
  }

  #getMetaInternal(key: string): string | null {
    const row = this.#requireDb().prepare('select value from local_meta where key = ?').get(key) as
      { value: string } | undefined;
    return row?.value ?? null;
  }

  #setMetaInternal(key: string, value: string): void {
    this.#requireDb()
      .prepare(
        `insert into local_meta(key, value, updated_at) values (?, ?, ?)
         on conflict(key) do update set value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(key, value, this.#now());
  }

  getAccountCursor(): number | null {
    const raw = this.#getMetaInternal('account_cursor');
    if (raw === null) return null;
    const parsed = Number.parseInt(raw, 10);
    return Number.isFinite(parsed) ? parsed : null;
  }

  setAccountCursor(cursor: number): void {
    this.transaction(() => this.#setMetaInternal('account_cursor', String(cursor)));
    this.#afterWrite();
  }

  // --- 会话 / 成员 ----------------------------------------------------------

  getConversations(): ConversationRecord[] {
    // 本人已退出 / 被移出的群聊本地标记为 left / removed，不再出现在会话列表（不可再点开发送）。
    const rows = this.#requireDb()
      .prepare(
        `select * from conversations
         where status not in ('left', 'removed')
         order by coalesce(last_message_at, updated_at) desc, conversation_id desc`,
      )
      .all() as ConversationRow[];
    return rows.map(rowToConversation);
  }

  getConversation(conversationId: string): ConversationRecord | null {
    const row = this.#requireDb()
      .prepare('select * from conversations where conversation_id = ?')
      .get(conversationId) as ConversationRow | undefined;
    return row === undefined ? null : rowToConversation(row);
  }

  getMembers(conversationId: string): MemberRecord[] {
    const rows = this.#requireDb()
      .prepare(
        'select * from members where conversation_id = ? order by joined_at asc, user_id asc',
      )
      .all(conversationId) as MemberRow[];
    return rows.map(rowToMember);
  }

  /**
   * 当前账号在该会话的入群水位（成员 `joined_seq`）：新成员 / 重新加入成员只能看到
   * `seq > joinedSeq` 的消息。无成员行 / 旧库为 null 时返回 0（不设下界）。
   */
  #selfJoinedSeq(conversationId: string): number {
    const row = this.#requireDb()
      .prepare('select joined_seq from members where conversation_id = ? and user_id = ?')
      .get(conversationId, this.#paths.accountId) as { joined_seq: number | null } | undefined;
    const value = row?.joined_seq ?? null;
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
  }

  /** 当前账号在该会话的入群水位（`joinedSeq`，无成员行 / 未知时为 0）。 */
  selfJoinedSeq(conversationId: string): number {
    return this.#selfJoinedSeq(conversationId);
  }

  /**
   * 本地标记本人已退出 / 被移出群聊（与 `conversation.member_changed` 事件同语义）：
   * 成员状态置 `left`、会话状态置 `left`（从会话列表隐藏，避免点开后再发送报 403）。
   */
  markConversationLeft(conversationId: string, userId: string = this.#paths.accountId): void {
    const db = this.#requireDb();
    this.transaction(() => {
      db.prepare('update members set status = ? where conversation_id = ? and user_id = ?').run(
        'left',
        conversationId,
        userId,
      );
      if (userId === this.#paths.accountId) {
        db.prepare(
          'update conversations set status = ?, updated_at = ? where conversation_id = ?',
        ).run('left', this.#now(), conversationId);
      }
    });
    this.#afterWrite();
  }

  /**
   * 更新本地 `members` 表里「本人」的显示名 / 头像（当前账号在设置里改资料后，
   * 以及每次 init 用 `/me` 校准旧缓存）：只改 `user_id = 当前账号` 的行，不动
   * 角色 / 状态 / 入群水位 / 已读等其他字段。返回受影响行数。
   */
  updateSelfProfile(input: { displayName?: string; avatarUrl?: string | null }): number {
    const displayName = input.displayName?.trim();
    if (displayName !== undefined && displayName === '') {
      throw new ChatStoreError('CHAT_INVALID_INPUT', 'displayName 不能为空');
    }
    if (displayName === undefined && input.avatarUrl === undefined) return 0;
    const sets: string[] = [];
    const params: unknown[] = [];
    if (displayName !== undefined) {
      sets.push('display_name = ?');
      params.push(displayName);
    }
    if (input.avatarUrl !== undefined) {
      sets.push('avatar_url = ?');
      params.push(input.avatarUrl);
    }
    const db = this.#requireDb();
    let updated = 0;
    this.transaction(() => {
      const result = db
        .prepare(`update members set ${sets.join(', ')} where user_id = ?`)
        .run(...params, this.#paths.accountId) as { changes?: number } | undefined;
      updated = Number(result?.changes ?? 0);
    });
    if (updated > 0) this.#afterWrite();
    return updated;
  }

  #ensureConversationPlaceholder(conversationId: string, timestamp = this.#now()): void {
    const db = this.#requireDb();
    db.prepare(
      `insert into conversations(
         conversation_id, type, title, status, last_seq, last_read_seq, unread_count,
         synced_seq, created_at, updated_at
       ) values (?, 'direct', '', 'active', 0, 0, 0, 0, ?, ?)
       on conflict(conversation_id) do nothing`,
    ).run(conversationId, timestamp, timestamp);
  }

  /**
   * 从服务端拉取会话详情（含 active 成员昵称 / 头像）并 upsert 本地库。
   * 1:1 会话服务端 title 为空，需要靠 members 解析对端显示名。
   */
  async refreshConversation(
    api: ChatApi,
    conversationId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<{ conversation: ConversationRecord; members: MemberRecord[] }> {
    const snapshot = await api.getConversation(conversationId, options.signal);
    this.upsertConversation(snapshot);
    const conversation = this.getConversation(conversationId);
    if (conversation === null) {
      throw new ChatStoreError('CHAT_CONVERSATION_NOT_FOUND', '本地会话不存在');
    }
    return { conversation, members: this.getMembers(conversationId) };
  }

  /** 应用服务端会话快照（会话列表 / getConversation / conversation.updated 事件）。 */
  upsertConversation(
    raw: ServerConversation | (Partial<ServerConversation> & { id: string }),
  ): void {
    const snapshot = normalizeConversationSnapshot(raw, raw.id);
    if (snapshot === null) throw new ChatStoreError('CHAT_INVALID_INPUT', '会话快照不合法');
    this.transaction(() => this.#upsertConversationSnapshotInternal(snapshot));
    this.#afterWrite();
  }

  #upsertConversationSnapshotInternal(
    snapshot: Partial<ServerConversation> & { id: string; lastMessageAt?: string | null },
    changed?: Set<string>,
  ): void {
    const db = this.#requireDb();
    const existing = this.getConversation(snapshot.id);
    const now = this.#now();
    const lastSeq = Math.max(snapshot.lastSeq ?? 0, existing?.lastSeq ?? 0);
    const serverRead = snapshot.lastReadSeq ?? 0;
    const lastReadSeq = Math.max(serverRead, existing?.lastReadSeq ?? 0);
    const unreadCount = Math.max(0, lastSeq - lastReadSeq);
    const lastMessage = snapshot.lastMessage ?? null;
    const lastMessageAt =
      parseTimeMs(snapshot.lastMessageAt) ??
      (lastMessage !== null ? parseTimeMs(lastMessage.createdAt) : null) ??
      existing?.lastMessageAt ??
      null;
    const lastMessageId =
      lastMessage?.id ??
      (snapshot.lastMessageAt !== undefined
        ? (existing?.lastMessageId ?? null)
        : (existing?.lastMessageId ?? null));
    const createdAt = parseTimeMs(snapshot.createdAt) ?? existing?.createdAt ?? now;
    const updatedAt = parseTimeMs(snapshot.updatedAt) ?? now;
    const title = snapshot.title ?? existing?.title ?? '';
    const type = snapshot.type ?? existing?.type ?? 'direct';
    const status = snapshot.status ?? existing?.status ?? 'active';
    const avatarUrl =
      snapshot.avatarUrl !== undefined ? snapshot.avatarUrl : (existing?.avatarUrl ?? null);
    const announcement =
      snapshot.announcement !== undefined
        ? snapshot.announcement
        : (existing?.announcement ?? null);
    const ownerUserId =
      snapshot.ownerUserId !== undefined ? snapshot.ownerUserId : (existing?.ownerUserId ?? null);
    const mutedUntilMs = parseTimeMs(snapshot.mutedUntil);
    const mutedUntil =
      snapshot.mutedUntil !== undefined
        ? snapshot.mutedUntil === null
          ? null
          : mutedUntilMs
        : (existing?.mutedUntil ?? null);
    db.prepare(
      `insert into conversations(
         conversation_id, type, title, avatar_url, owner_user_id, announcement, status,
         last_seq, last_message_at, last_message_id, last_read_seq, unread_count, muted_until,
         synced_seq, created_at, updated_at
       ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       on conflict(conversation_id) do update set
         type = excluded.type,
         title = excluded.title,
         avatar_url = excluded.avatar_url,
         owner_user_id = excluded.owner_user_id,
         announcement = excluded.announcement,
         status = excluded.status,
         last_seq = excluded.last_seq,
         last_message_at = excluded.last_message_at,
         last_message_id = excluded.last_message_id,
         last_read_seq = excluded.last_read_seq,
         unread_count = excluded.unread_count,
         muted_until = excluded.muted_until,
         synced_seq = excluded.synced_seq,
         created_at = excluded.created_at,
         updated_at = excluded.updated_at`,
    ).run(
      snapshot.id,
      type,
      title,
      avatarUrl,
      ownerUserId,
      announcement,
      status,
      lastSeq,
      lastMessageAt,
      lastMessageId,
      lastReadSeq,
      unreadCount,
      mutedUntil,
      existing?.syncedSeq ?? 0,
      createdAt,
      updatedAt,
    );
    if (snapshot.members !== undefined && snapshot.members !== null) {
      // 快照未下发 joinedSeq（字段可选）时保留本地上次已知的入群水位，避免读取下界被重置。
      const previousJoinedSeq = new Map<string, number | null>();
      const previousMembers = db
        .prepare('select user_id, joined_seq from members where conversation_id = ?')
        .all(snapshot.id) as Array<{ user_id: string; joined_seq: number | null }>;
      for (const row of previousMembers) previousJoinedSeq.set(row.user_id, row.joined_seq);
      db.prepare('delete from members where conversation_id = ?').run(snapshot.id);
      const insertMember = db.prepare(
        `insert into members(
           conversation_id, user_id, role, status, display_name, avatar_url, last_read_seq, joined_at, joined_seq
         ) values (?, ?, ?, 'active', ?, ?, ?, ?, ?)
         on conflict(conversation_id, user_id) do update set
           role = excluded.role,
           status = 'active',
           display_name = excluded.display_name,
           avatar_url = excluded.avatar_url,
           last_read_seq = excluded.last_read_seq,
           joined_at = excluded.joined_at,
           joined_seq = coalesce(excluded.joined_seq, members.joined_seq)`,
      );
      for (const rawMember of snapshot.members) {
        insertMember.run(
          snapshot.id,
          rawMember.userId,
          rawMember.role ?? 'member',
          rawMember.displayName ?? null,
          rawMember.avatarUrl ?? null,
          rawMember.lastReadSeq ?? 0,
          parseTimeMs(rawMember.joinedAt) ?? now,
          rawMember.joinedSeq ?? previousJoinedSeq.get(rawMember.userId) ?? null,
        );
      }
    }
    if (lastMessage !== null) {
      const applied = this.#applyServerMessageInternal(lastMessage, {
        skipConversationUpdate: true,
        ...(changed === undefined ? {} : { changed }),
      });
      if (!applied) {
        // 预览消息属于入群前历史（被 joinedSeq 下界丢弃）：会话指针不能指向未入库的消息，
        // 按当前可见消息重算（无可见消息时置空）。
        this.#recomputeConversationLastMessage(db, snapshot.id, this.#selfJoinedSeq(snapshot.id));
      }
    }
  }

  // --- 消息 -----------------------------------------------------------------

  #attachmentOfRow(row: MessageRow): AttachmentRecord | null {
    if (row.attachment_id === null) return null;
    return this.getAttachment(row.attachment_id);
  }

  #variantRows(attachmentId: string): {
    thumb?: AttachmentVariantRow;
    preview?: AttachmentVariantRow;
  } {
    const rows = this.#requireDb()
      .prepare('select * from attachment_variants where attachment_id = ?')
      .all(attachmentId) as AttachmentVariantRow[];
    const out: { thumb?: AttachmentVariantRow; preview?: AttachmentVariantRow } = {};
    for (const row of rows) {
      if (row.variant === 'thumb') out.thumb = row;
      else if (row.variant === 'preview') out.preview = row;
    }
    return out;
  }

  getAttachment(attachmentId: string): AttachmentRecord | null {
    const row = this.#requireDb()
      .prepare('select * from attachments where attachment_id = ?')
      .get(attachmentId) as AttachmentRow | undefined;
    return row === undefined ? null : rowToAttachment(row, this.#variantRows(attachmentId));
  }

  getMessageByLocalId(localId: string): MessageRecord | null {
    const row = this.#requireDb()
      .prepare('select * from messages where local_id = ?')
      .get(localId) as MessageRow | undefined;
    if (row === undefined) return null;
    return rowToMessage(row, this.#attachmentOfRow(row));
  }

  getMessageByMessageId(messageId: string): MessageRecord | null {
    const row = this.#requireDb()
      .prepare('select * from messages where message_id = ?')
      .get(messageId) as MessageRow | undefined;
    if (row === undefined) return null;
    return rowToMessage(row, this.#attachmentOfRow(row));
  }

  getMessageByClientId(conversationId: string, clientMessageId: string): MessageRecord | null {
    const row = this.#requireDb()
      .prepare('select * from messages where conversation_id = ? and client_msg_id = ?')
      .get(conversationId, clientMessageId) as MessageRow | undefined;
    if (row === undefined) return null;
    return rowToMessage(row, this.#attachmentOfRow(row));
  }

  listMessages(
    conversationId: string,
    options: { limit?: number; beforeSeq?: number; afterSeq?: number } = {},
  ): MessagePage {
    const db = this.#requireDb();
    const limit = Math.max(1, Math.min(200, Math.floor(options.limit ?? 50)));
    // 入群历史隔离读取下界：当前账号只可见 seq > joinedSeq 的消息（与桌面端过滤 / 服务端契约一致）。
    const joinedSeq = this.#selfJoinedSeq(conversationId);
    if (options.beforeSeq !== undefined) {
      const rows = db
        .prepare(
          `select * from messages
           where conversation_id = ? and seq is not null and seq > ? and seq < ?
           order by seq desc limit ?`,
        )
        .all(conversationId, joinedSeq, options.beforeSeq, limit + 1) as MessageRow[];
      const hasMore = rows.length > limit;
      const page = rows.slice(0, limit).reverse();
      return { items: page.map((row) => rowToMessage(row, this.#attachmentOfRow(row))), hasMore };
    }
    if (options.afterSeq !== undefined) {
      const rows = db
        .prepare(
          `select * from messages
           where conversation_id = ? and seq is not null and seq > ?
           order by seq asc limit ?`,
        )
        .all(conversationId, Math.max(options.afterSeq, joinedSeq), limit + 1) as MessageRow[];
      const hasMore = rows.length > limit;
      const page = rows.slice(0, limit);
      return { items: page.map((row) => rowToMessage(row, this.#attachmentOfRow(row))), hasMore };
    }
    const rows = db
      .prepare(
        `select * from messages
         where conversation_id = ? and seq is not null and seq > ?
         order by seq desc limit ?`,
      )
      .all(conversationId, joinedSeq, limit + 1) as MessageRow[];
    const hasMore = rows.length > limit;
    const serverPage = rows.slice(0, limit).reverse();
    const localRows = db
      .prepare(
        `select * from messages
         where conversation_id = ? and seq is null
         order by created_at_client asc, local_id asc`,
      )
      .all(conversationId) as MessageRow[];
    return {
      items: [...serverPage, ...localRows].map((row) =>
        rowToMessage(row, this.#attachmentOfRow(row)),
      ),
      hasMore,
    };
  }

  /** 合并服务端消息快照（发送回执 / 同步事件 / 分页拉取共用，幂等去重）。 */
  applyServerMessage(message: ServerMessage, options: { senderDeviceId?: string } = {}): void {
    this.transaction(() => this.#applyServerMessageInternal(message, options));
    this.#afterWrite();
  }

  #applyServerMessageInternal(
    message: ServerMessage,
    options: {
      skipConversationUpdate?: boolean;
      senderDeviceId?: string;
      /** 传入时记录被合并 / 新增的消息 localId（增量回执用）。 */
      changed?: Set<string>;
    } = {},
  ): boolean {
    const db = this.#requireDb();
    // 入群历史隔离写入兜底：`seq` 为有限数字且 `seq <= joinedSeq` 的服务端消息不落库
    // （与 listMessages 读取下界一致）。对 `seq` 做运行时类型守卫：JS 侧绕过类型传
    // `null / undefined` 时不做下界比较，避免被静默丢弃。本地待发消息（seq 为 null）不走本路径。
    if (
      typeof message.seq === 'number' &&
      Number.isFinite(message.seq) &&
      message.seq <= this.#selfJoinedSeq(message.conversationId)
    ) {
      return false;
    }
    const now = this.#now();
    const createdAtServer = parseTimeMs(message.createdAt) ?? now;
    const recalledAt = parseTimeMs(message.recalledAt);
    const isRecalled = recalledAt !== null;
    const body = isRecalled ? '' : (message.text ?? '');
    const payloadJson =
      !isRecalled && message.payload !== undefined && message.payload !== null
        ? JSON.stringify(message.payload)
        : null;
    const durationMs = isRecalled ? null : durationMsFromPayload(message.payload);
    // 已撤回 / 已下架消息（服务端快照带 recalledAt）不再保留附件引用与元数据，隐藏附件操作。
    const attachment = isRecalled ? null : (message.attachment ?? null);

    if (!this.getConversation(message.conversationId)) {
      this.#ensureConversationPlaceholder(message.conversationId, Math.min(createdAtServer, now));
    }

    const candidates: MessageRow[] = [];
    const pushUnique = (row: MessageRow | undefined): void => {
      if (row !== undefined && !candidates.some((item) => item.local_id === row.local_id)) {
        candidates.push(row);
      }
    };
    pushUnique(
      db.prepare('select * from messages where message_id = ?').get(message.id) as
        MessageRow | undefined,
    );
    if (message.clientMessageId !== null && message.clientMessageId !== '') {
      pushUnique(
        db
          .prepare('select * from messages where conversation_id = ? and client_msg_id = ?')
          .get(message.conversationId, message.clientMessageId) as MessageRow | undefined,
      );
    }
    pushUnique(
      db
        .prepare('select * from messages where conversation_id = ? and seq = ?')
        .get(message.conversationId, message.seq) as MessageRow | undefined,
    );
    const byClient =
      message.clientMessageId !== null && message.clientMessageId !== ''
        ? candidates.find((row) => row.client_msg_id === message.clientMessageId)
        : undefined;
    const byId = candidates.find((row) => row.message_id === message.id);
    const canonical = byClient ?? byId ?? candidates[0];
    for (const row of candidates) {
      if (canonical !== undefined && row.local_id !== canonical.local_id) {
        db.prepare('delete from messages where local_id = ?').run(row.local_id);
      }
    }

    let localId: string;
    if (canonical !== undefined) {
      localId = canonical.local_id;
      db.prepare(
        `update messages set
           message_id = ?,
           client_msg_id = ?,
           conversation_id = ?,
           seq = ?,
           sender_type = ?,
           sender_user_id = ?,
           sender_official_account_id = ?,
           message_type = ?,
           body = ?,
           payload_json = ?,
           duration_ms = ?,
           reply_to_id = ?,
           attachment_id = ?,
           status = 'sent',
           error_code = null,
           created_at_server = ?,
           recalled_at = ?,
           updated_at = ?
         where local_id = ?`,
      ).run(
        message.id,
        message.clientMessageId ?? canonical.client_msg_id,
        message.conversationId,
        message.seq,
        message.senderType,
        message.senderUserId,
        message.senderOfficialAccountId,
        message.messageType,
        body,
        payloadJson,
        durationMs,
        message.replyToId,
        isRecalled ? null : (attachment?.id ?? canonical.attachment_id),
        createdAtServer,
        recalledAt,
        now,
        localId,
      );
    } else {
      localId = randomUuidV4(this.#randomBytes);
      db.prepare(
        `insert into messages(
           local_id, message_id, client_msg_id, conversation_id, seq, sender_type,
           sender_user_id, sender_official_account_id, message_type, body, payload_json,
           duration_ms, reply_to_id, attachment_id, status, error_code, created_at_client,
           created_at_server, recalled_at, updated_at
         ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'sent', null, ?, ?, ?, ?)`,
      ).run(
        localId,
        message.id,
        message.clientMessageId,
        message.conversationId,
        message.seq,
        message.senderType,
        message.senderUserId,
        message.senderOfficialAccountId,
        message.messageType,
        body,
        payloadJson,
        durationMs,
        message.replyToId,
        attachment?.id ?? null,
        createdAtServer,
        createdAtServer,
        recalledAt,
        now,
      );
    }

    options.changed?.add(localId);

    if (message.clientMessageId !== null && message.clientMessageId !== '') {
      // 回执与同步竞争：任一路径先到都清掉 outbox，另一路径再到达仍按 client_msg_id 合并到同一行。
      db.prepare('delete from outbox where client_msg_id = ?').run(message.clientMessageId);
    }

    if (attachment !== null) {
      const mediaType = attachment.mediaType ?? mediaTypeForMessageType(message.messageType);
      db.prepare(
        `insert into attachments(
           attachment_id, conversation_id, message_id, file_name, mime, size_bytes,
           width, height, sha256, remote_status, local_status, downloaded_bytes, created_at,
           media_type, variant_status, original_expires_at, original_deleted_at,
           thumb_mime, thumb_size_bytes, thumb_width, thumb_height,
           preview_mime, preview_size_bytes, preview_width, preview_height
         ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, 'uploaded', 'none', 0, ?, ?, coalesce(?, 'none'), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         on conflict(attachment_id) do update set
           conversation_id = excluded.conversation_id,
           message_id = excluded.message_id,
           file_name = excluded.file_name,
           mime = excluded.mime,
           size_bytes = excluded.size_bytes,
           width = excluded.width,
           height = excluded.height,
           sha256 = excluded.sha256,
           remote_status = 'uploaded',
           media_type = coalesce(excluded.media_type, attachments.media_type),
           original_expires_at = coalesce(excluded.original_expires_at, attachments.original_expires_at),
           original_deleted_at = coalesce(excluded.original_deleted_at, attachments.original_deleted_at),
           thumb_mime = coalesce(excluded.thumb_mime, attachments.thumb_mime),
           thumb_size_bytes = coalesce(excluded.thumb_size_bytes, attachments.thumb_size_bytes),
           thumb_width = coalesce(excluded.thumb_width, attachments.thumb_width),
           thumb_height = coalesce(excluded.thumb_height, attachments.thumb_height),
           preview_mime = coalesce(excluded.preview_mime, attachments.preview_mime),
           preview_size_bytes = coalesce(excluded.preview_size_bytes, attachments.preview_size_bytes),
           preview_width = coalesce(excluded.preview_width, attachments.preview_width),
           preview_height = coalesce(excluded.preview_height, attachments.preview_height),
           variant_status = case when ? is not null then ? else attachments.variant_status end`,
      ).run(
        attachment.id,
        message.conversationId,
        message.id,
        attachment.fileName,
        attachment.mime,
        attachment.sizeBytes,
        attachment.width ?? null,
        attachment.height ?? null,
        attachment.sha256,
        now,
        mediaType,
        attachment.variantStatus ?? null,
        parseTimeMs(attachment.originalExpiresAt),
        parseTimeMs(attachment.originalDeletedAt),
        attachment.thumb?.mime ?? null,
        attachment.thumb?.sizeBytes ?? null,
        attachment.thumb?.width ?? null,
        attachment.thumb?.height ?? null,
        attachment.preview?.mime ?? null,
        attachment.preview?.sizeBytes ?? null,
        attachment.preview?.width ?? null,
        attachment.preview?.height ?? null,
        attachment.variantStatus ?? null,
        attachment.variantStatus ?? null,
      );
    }

    if (options.skipConversationUpdate !== true) {
      const conv = this.getConversation(message.conversationId);
      if (conv !== null) {
        const lastSeq = Math.max(conv.lastSeq, message.seq);
        const isLatest = message.seq >= conv.lastSeq;
        let lastReadSeq = conv.lastReadSeq;
        if (message.senderUserId === this.#paths.accountId && !isRecalled) {
          lastReadSeq = Math.max(lastReadSeq, message.seq);
        }
        const unreadCount = Math.max(0, lastSeq - lastReadSeq);
        const syncedSeq = Math.max(conv.syncedSeq, message.seq);
        db.prepare(
          `update conversations set
             last_seq = ?,
             last_read_seq = ?,
             unread_count = ?,
             last_message_id = ?,
             last_message_at = ?,
             synced_seq = ?,
             updated_at = ?
           where conversation_id = ?`,
        ).run(
          lastSeq,
          lastReadSeq,
          unreadCount,
          isLatest ? message.id : conv.lastMessageId,
          isLatest ? createdAtServer : conv.lastMessageAt,
          syncedSeq,
          now,
          message.conversationId,
        );
      }
    }
    return true;
  }

  #applyRecalledByIdInternal(messageId: string, when: number, changed?: Set<string>): void {
    if (changed !== undefined) {
      const rows = this.#requireDb()
        .prepare('select local_id from messages where message_id = ?')
        .all(messageId) as Array<{ local_id: string }>;
      for (const row of rows) changed.add(row.local_id);
    }
    this.#requireDb()
      .prepare(
        `update messages set body = '', payload_json = null, duration_ms = null,
           attachment_id = null, recalled_at = ?, updated_at = ?
         where message_id = ?`,
      )
      .run(when, this.#now(), messageId);
  }

  // --- 事件应用 / 同步 ------------------------------------------------------

  /** 应用单条账号级同步事件（未知事件忽略但游标照常推进；未知消息类型保留原样）。 */
  applyEvent(event: ServerEvent, changed?: Set<string>): void {
    const payload = asRecord(event.payload) ?? {};
    switch (event.eventType) {
      case 'message.created': {
        if (payload.conversation !== undefined) {
          const snapshot = normalizeConversationSnapshot(
            payload.conversation,
            event.conversationId,
          );
          if (snapshot !== null) this.#upsertConversationSnapshotInternal(snapshot, changed);
        } else if (event.conversationId !== null) {
          this.#ensureConversationPlaceholder(
            event.conversationId,
            parseTimeMs(event.createdAt) ?? this.#now(),
          );
        }
        const msg = normalizeServerMessage(payload.message, event.conversationId, event.messageId);
        if (msg !== null) {
          const senderDeviceId = asString(payload.senderDeviceId) ?? undefined;
          this.#applyServerMessageInternal(msg, {
            ...(senderDeviceId === undefined ? {} : { senderDeviceId }),
            ...(changed === undefined ? {} : { changed }),
          });
        }
        break;
      }
      case 'message.recalled': {
        let msg = normalizeServerMessage(payload.message, event.conversationId, event.messageId);
        if (msg !== null) {
          if (msg.recalledAt === null) {
            // 服务端下架 / 审核拒绝 / 旧版本快照可能缺 recalledAt：用事件时间置位，客户端仍按已撤回渲染。
            msg = {
              ...msg,
              recalledAt:
                event.createdAt !== '' ? event.createdAt : new Date(this.#now()).toISOString(),
            };
          }
          this.#applyServerMessageInternal(msg, changed === undefined ? {} : { changed });
        } else if (event.messageId !== null) {
          this.#applyRecalledByIdInternal(
            event.messageId,
            parseTimeMs(event.createdAt) ?? this.#now(),
            changed,
          );
        }
        break;
      }
      case 'conversation.updated': {
        const snapshot = normalizeConversationSnapshot(payload.conversation, event.conversationId);
        if (snapshot !== null) this.#upsertConversationSnapshotInternal(snapshot, changed);
        break;
      }
      case 'conversation.member_changed': {
        const snapshot = normalizeConversationSnapshot(payload.conversation, event.conversationId);
        if (snapshot !== null) this.#upsertConversationSnapshotInternal(snapshot, changed);
        const conversationId = event.conversationId ?? asString(payload.conversationId);
        const userId = asString(payload.userId);
        const change = asString(payload.change);
        if (conversationId !== null && userId !== null && change !== null) {
          const status =
            change === 'removed'
              ? 'removed'
              : change === 'left'
                ? 'left'
                : change === 'joined'
                  ? 'active'
                  : null;
          if (status !== null && status !== 'active') {
            this.#requireDb()
              .prepare('update members set status = ? where conversation_id = ? and user_id = ?')
              .run(status, conversationId, userId);
            if (userId === this.#paths.accountId) {
              // 本人被移出 / 退出群聊：本地会话标记为非活跃（从列表隐藏，避免点开后再发送报 403）。
              this.#requireDb()
                .prepare(
                  'update conversations set status = ?, updated_at = ? where conversation_id = ?',
                )
                .run(status, this.#now(), conversationId);
            }
          }
        }
        break;
      }
      case 'conversation.read': {
        const conversationId = event.conversationId ?? asString(payload.conversationId);
        const lastReadSeq = asNumber(payload.lastReadSeq);
        if (conversationId !== null && lastReadSeq !== null) {
          this.#applyReadEventInternal(conversationId, lastReadSeq);
        }
        break;
      }
      default:
        break;
    }
  }

  #applyReadEventInternal(conversationId: string, lastReadSeq: number): void {
    const db = this.#requireDb();
    const conv = this.getConversation(conversationId);
    if (conv === null) return;
    const nextRead = Math.max(conv.lastReadSeq, lastReadSeq);
    const unread = Math.max(0, conv.lastSeq - nextRead);
    const now = this.#now();
    db.prepare(
      `update conversations set last_read_seq = ?, unread_count = ?, updated_at = ?
       where conversation_id = ?`,
    ).run(nextRead, unread, now, conversationId);
    db.prepare(
      `update members set last_read_seq = max(last_read_seq, ?)
       where conversation_id = ? and user_id = ?`,
    ).run(nextRead, conversationId, this.#paths.accountId);
    const pendingRows = db
      .prepare("select * from pending_actions where action_type = 'read' and conversation_id = ?")
      .all(conversationId) as PendingActionRow[];
    for (const row of pendingRows) {
      const payload = asRecord(JSON.parse(row.payload_json)) ?? {};
      const seq = asNumber(payload.seq);
      if (seq !== null && seq <= lastReadSeq) {
        db.prepare('delete from pending_actions where id = ?').run(row.id);
      }
    }
  }

  /**
   * 账号级增量同步：首次（无游标）先取当前游标并全量重建；后续按游标循环拉取事件，
   * `resyncRequired=true` 时清空服务端消息缓存（保留本地 pending/failed 与 outbox）后全量重建。
   */
  async syncOnce(
    api: ChatApi,
    options: {
      limit?: number;
      signal?: AbortSignal;
      maxPages?: number;
      messagesPerConversation?: number;
    } = {},
  ): Promise<SyncOnceResult> {
    const result = await this.#syncOnceRun(api, options);
    return {
      appliedEvents: result.appliedEvents,
      resynced: result.resynced,
      cursor: result.cursor,
    };
  }

  /** 同 syncOnce，但附带本次事件应用实际新增 / 改动的消息（渲染层增量合并，不整表重取）。 */
  async syncOnceWithChanges(
    api: ChatApi,
    options: {
      limit?: number;
      signal?: AbortSignal;
      maxPages?: number;
      messagesPerConversation?: number;
    } = {},
  ): Promise<SyncOnceChangesResult> {
    return this.#syncOnceRun(api, options);
  }

  async #syncOnceRun(
    api: ChatApi,
    options: {
      limit?: number;
      signal?: AbortSignal;
      maxPages?: number;
      messagesPerConversation?: number;
    },
  ): Promise<SyncOnceChangesResult> {
    if (this.#syncing !== null) return this.#syncing;
    const run = this.#syncOnceInternal(api, options);
    this.#syncing = run;
    try {
      return await run;
    } finally {
      if (this.#syncing === run) this.#syncing = null;
    }
  }

  async #syncOnceInternal(
    api: ChatApi,
    options: {
      limit?: number;
      signal?: AbortSignal;
      maxPages?: number;
      messagesPerConversation?: number;
    },
  ): Promise<SyncOnceChangesResult> {
    const changed = new Set<string>();
    let cursor = this.getAccountCursor();
    let appliedEvents = 0;
    let resynced = false;
    let metadataChanged = false;
    const pendingRebuild = this.#getMetaInternal('pending_rebuild') === '1';
    if (cursor === null || pendingRebuild) {
      const init = await api.syncImEvents({}, options.signal);
      // 先持久化 pending_rebuild：重建中途失败 / 进程退出后，下次启动仍会强制重建；
      // 游标只在 rebuildCache 成功之后才写入（避免缓存被清空但游标已推进、不再重建）。
      this.transaction(() => this.#setMetaInternal('pending_rebuild', '1'));
      await this.rebuildCache(api, { ...options, clearServerCache: true });
      cursor = init.cursor;
      this.#commitSyncCursor(cursor);
      resynced = true;
      metadataChanged = true;
    }
    const maxPages = options.maxPages ?? MAX_SYNC_PAGES;
    for (let page = 0; page < maxPages; page += 1) {
      const res = await api.syncImEvents({ cursor, limit: options.limit ?? 100 }, options.signal);
      if (res.resyncRequired) {
        this.transaction(() => this.#setMetaInternal('pending_rebuild', '1'));
        await this.rebuildCache(api, { ...options, clearServerCache: true });
        // 服务端对 cursor > current 不回退游标（cursor 原样返回）：重建后不带 cursor
        // 重新获取服务端当前游标，再提交本地游标继续增量同步。
        const latest = await api.syncImEvents({}, options.signal);
        cursor = latest.cursor;
        this.#commitSyncCursor(cursor);
        resynced = true;
        metadataChanged = true;
        continue;
      }
      const events = res.events;
      let nextCursor: number = cursor;
      if (events.length > 0) {
        this.transaction(() => {
          for (const event of events) {
            if (this.#eventChangesConversationMetadata(event)) metadataChanged = true;
            this.applyEvent(event, changed);
          }
          nextCursor = events[events.length - 1]!.seq;
          this.#setMetaInternal('account_cursor', String(nextCursor));
        });
        appliedEvents += events.length;
      } else {
        nextCursor = res.cursor;
        this.setAccountCursor(nextCursor);
      }
      cursor = nextCursor;
      if (!res.hasMore) break;
    }
    this.#afterWrite();
    return {
      appliedEvents,
      resynced,
      cursor,
      messages: this.#collectChangedMessages(changed),
      metadataChanged,
    };
  }

  /**
   * 事件是否影响会话列表元数据：非消息类事件、为本地未知会话建占位，
   * 或 message.created 携带的会话快照改动了本地会话元数据（标题 / 状态 / 头像 / 公告 /
   * 群主 / 静音 / 己端已读水位 / 成员）时为 true，渲染层需补一次会话级刷新。
   */
  #eventChangesConversationMetadata(event: ServerEvent): boolean {
    if (event.eventType !== 'message.created' && event.eventType !== 'message.recalled') {
      return true;
    }
    if (event.eventType === 'message.created') {
      const payload = asRecord(event.payload) ?? {};
      if (payload.conversation !== undefined) {
        const snapshot = normalizeConversationSnapshot(payload.conversation, event.conversationId);
        if (snapshot === null) return false;
        const existing = this.getConversation(snapshot.id);
        if (existing === null) return true;
        return this.#conversationSnapshotChangesMetadata(existing, snapshot);
      }
      return event.conversationId !== null && this.getConversation(event.conversationId) === null;
    }
    // message.recalled：未知会话会经快照 / 消息入库建占位（或更新已有占位），需刷新列表。
    return event.conversationId !== null && this.getConversation(event.conversationId) === null;
  }

  /** 会话快照相对本地会话是否改动了元数据字段（消息序号 / 最新预览派生字段由消息增量更新）。 */
  #conversationSnapshotChangesMetadata(
    existing: ConversationRecord,
    snapshot: Partial<ServerConversation> & { id: string; lastMessageAt?: string | null },
  ): boolean {
    if (snapshot.type !== undefined && snapshot.type !== existing.type) return true;
    if (snapshot.title !== undefined && snapshot.title !== existing.title) return true;
    if (snapshot.status !== undefined && snapshot.status !== existing.status) return true;
    if (snapshot.avatarUrl !== undefined && snapshot.avatarUrl !== existing.avatarUrl) return true;
    if (snapshot.announcement !== undefined && snapshot.announcement !== existing.announcement) {
      return true;
    }
    if (snapshot.ownerUserId !== undefined && snapshot.ownerUserId !== existing.ownerUserId) {
      return true;
    }
    if (snapshot.mutedUntil !== undefined) {
      const mutedUntil = snapshot.mutedUntil === null ? null : parseTimeMs(snapshot.mutedUntil);
      if (mutedUntil !== existing.mutedUntil) return true;
    }
    if (snapshot.lastReadSeq !== undefined && snapshot.lastReadSeq > existing.lastReadSeq) {
      return true;
    }
    if (
      snapshot.members !== undefined &&
      snapshot.members !== null &&
      this.#conversationMembersDiffer(existing.conversationId, snapshot.members)
    ) {
      return true;
    }
    return false;
  }

  /** 快照成员列表与本地成员是否不一致（成员集合 / 名片 / 角色 / 状态 / 已读 / 入群水位）。 */
  #conversationMembersDiffer(
    conversationId: string,
    members: readonly ServerConversationMember[],
  ): boolean {
    const existing = this.getMembers(conversationId);
    if (existing.length !== members.length) return true;
    const byUserId = new Map(existing.map((member) => [member.userId, member]));
    for (const member of members) {
      const current = byUserId.get(member.userId);
      if (current === undefined) return true;
      if (current.status !== 'active') return true;
      if (current.role !== (member.role ?? 'member')) return true;
      if (current.displayName !== (member.displayName ?? '')) return true;
      if (current.avatarUrl !== (member.avatarUrl ?? null)) return true;
      if (current.lastReadSeq !== (member.lastReadSeq ?? 0)) return true;
      if (current.joinedSeq !== (member.joinedSeq ?? current.joinedSeq)) return true;
      if (current.joinedAt !== (parseTimeMs(member.joinedAt) ?? 0)) return true;
    }
    return false;
  }

  /** 重建成功后提交同步游标并清除 pending_rebuild 标志（同一事务）。 */
  #commitSyncCursor(cursor: number): void {
    this.transaction(() => {
      this.#setMetaInternal('account_cursor', String(cursor));
      this.#requireDb().prepare("delete from local_meta where key = 'pending_rebuild'").run();
    });
    this.#afterWrite();
  }

  /**
   * 全量重建：分页拉会话列表 upsert，再按会话拉最新 N 条消息。
   * `clearServerCache=true` 时先清空已缓存的服务端消息（保留本地 pending/failed 与 outbox）。
   */
  async rebuildCache(
    api: ChatApi,
    options: {
      signal?: AbortSignal;
      messagesPerConversation?: number;
      clearServerCache?: boolean;
      maxConversationPages?: number;
    } = {},
  ): Promise<void> {
    if (options.clearServerCache === true) {
      const orphanRelPaths: string[] = [];
      this.transaction(() => {
        const db = this.#requireDb();
        db.prepare("delete from messages where status = 'sent'").run();
        db.prepare("update messages set status = 'pending' where status = 'sending'").run();
        db.prepare('update conversations set synced_seq = 0, last_message_id = null').run();
        const doomedWhere = `local_status <> 'ready'
             and attachment_id not in (
               select attachment_id from messages where attachment_id is not null
               union select attachment_id from outbox where attachment_id is not null
             )`;
        const doomedAttachments = db
          .prepare(`select attachment_id, local_rel_path from attachments where ${doomedWhere}`)
          .all() as Array<{ attachment_id: string; local_rel_path: string | null }>;
        const doomedIds = new Set(doomedAttachments.map((row) => row.attachment_id));
        for (const row of doomedAttachments) {
          if (row.local_rel_path !== null) orphanRelPaths.push(row.local_rel_path);
        }
        // 变体行随 attachments 外键级联删除，但磁盘文件不会被级联带走，先收集路径。
        const variantRows = db
          .prepare(
            'select attachment_id, local_rel_path from attachment_variants where local_rel_path is not null',
          )
          .all() as Array<{ attachment_id: string; local_rel_path: string | null }>;
        for (const row of variantRows) {
          if (doomedIds.has(row.attachment_id) && row.local_rel_path !== null) {
            orphanRelPaths.push(row.local_rel_path);
          }
        }
        db.prepare(`delete from attachments where ${doomedWhere}`).run();
      });
      for (const relPath of orphanRelPaths) {
        try {
          rmSync(resolveAccountRelativePath(this.#paths.accountDir, relPath), { force: true });
        } catch {
          // 路径异常 / 文件已删：忽略。
        }
      }
      this.#afterWrite();
    }
    let cursor: string | undefined;
    const maxPages = options.maxConversationPages ?? 50;
    for (let page = 0; page < maxPages; page += 1) {
      const res = await api.listConversations(
        cursor === undefined ? { limit: 100 } : { cursor, limit: 100 },
        options.signal,
      );
      this.transaction(() => {
        for (const conversation of res.items) {
          const snapshot = normalizeConversationSnapshot(conversation, conversation.id);
          if (snapshot !== null) this.#upsertConversationSnapshotInternal(snapshot);
        }
      });
      cursor = res.nextCursor ?? undefined;
      if (cursor === undefined) break;
    }
    const limit = options.messagesPerConversation ?? 50;
    for (const conversation of this.getConversations()) {
      if (conversation.status === 'dissolved' && conversation.lastSeq === 0) continue;
      try {
        const res = await api.listMessages(conversation.conversationId, { limit }, options.signal);
        this.#applyMessagePage(conversation.conversationId, res.items, { maxSeq: true });
      } catch (error) {
        const apiError = asApiError(error);
        // 已被移出的会话（403）跳过，不阻断其它会话重建。
        if (apiError?.status === 403 || apiError?.status === 404) continue;
        throw error;
      }
    }
    this.#afterWrite();
  }

  #applyMessagePage(
    conversationId: string,
    items: readonly ServerMessage[],
    options: { maxSeq?: boolean } = {},
  ): void {
    if (items.length === 0) return;
    this.transaction(() => {
      for (const item of items) {
        this.#applyServerMessageInternal(item, { skipConversationUpdate: false });
      }
      const maxSeq = items.reduce((max, item) => Math.max(max, item.seq), 0);
      const conv = this.getConversation(conversationId);
      if (conv !== null) {
        const nextSynced =
          options.maxSeq === true ? Math.max(conv.syncedSeq, maxSeq) : conv.syncedSeq;
        const nextLastSeq = Math.max(conv.lastSeq, maxSeq);
        const unread = Math.max(0, nextLastSeq - conv.lastReadSeq);
        this.#requireDb()
          .prepare(
            `update conversations set synced_seq = ?, last_seq = ?, unread_count = ?,
               last_message_at = coalesce(last_message_at, (select created_at_server from messages where conversation_id = ? and seq = ?))
             where conversation_id = ?`,
          )
          .run(nextSynced, nextLastSeq, unread, conversationId, maxSeq, conversationId);
      }
    });
    this.#afterWrite();
  }

  /** 向上翻页历史（本地有缓存则按 beforeSeq 取更旧）。 */
  async loadOlderMessages(
    api: ChatApi,
    conversationId: string,
    options: { limit?: number; beforeSeq?: number; signal?: AbortSignal } = {},
  ): Promise<MessagePage> {
    const limit = Math.max(1, Math.min(100, Math.floor(options.limit ?? 50)));
    let beforeSeq = options.beforeSeq;
    if (beforeSeq === undefined) {
      const row = this.#requireDb()
        .prepare(
          `select min(seq) as min_seq from messages
           where conversation_id = ? and seq is not null and seq > ?`,
        )
        .get(conversationId, this.#selfJoinedSeq(conversationId)) as
        { min_seq: number | null } | undefined;
      beforeSeq = row?.min_seq ?? undefined;
    }
    const query =
      beforeSeq === undefined ? { limit } : beforeSeq <= 1 ? { limit } : { beforeSeq, limit };
    const res = await api.listMessages(conversationId, query, options.signal);
    this.#applyMessagePage(conversationId, res.items, { maxSeq: beforeSeq === undefined });
    const page = this.listMessages(conversationId, {
      limit,
      // 显式传 beforeSeq（游离态向前补页）时也返回刚拉入的前页；去掉条件会让调用方拿到最新页。
      ...(beforeSeq !== undefined && beforeSeq > 1 ? { beforeSeq } : {}),
    });
    // 本地分页的 hasMore 只看缓存里是否还有更早消息：刚拉入整整一页时缓存内恰好只有这一页，
    // 会误判为已到顶。并入服务端分页信息，并按可见下界复核是否仍有更早的可见消息
    // （与 loadMessagesAround 同口径）；显式 beforeSeq <= 1 时没有更早页。
    if (!res.hasMore || page.hasMore || (beforeSeq !== undefined && beforeSeq <= 1)) {
      return page;
    }
    const joinedSeq = this.#selfJoinedSeq(conversationId);
    let oldestVisibleSeq: number | null = null;
    for (const message of page.items) {
      if (message.seq === null) continue;
      if (oldestVisibleSeq === null || message.seq < oldestVisibleSeq) {
        oldestVisibleSeq = message.seq;
      }
    }
    return oldestVisibleSeq !== null && oldestVisibleSeq > joinedSeq + 1
      ? { ...page, hasMore: true }
      : page;
  }

  /**
   * 加载包含指定 seq 的消息窗口（全局搜索命中本地未缓存的消息时跳转定位）：
   * 以 `beforeSeq = seq + 1` 与 `afterSeq = seq` 各拉一页并入库，返回窗口直接合并本次
   * 前后两页（按 seq 去重、遵守 `seq > joinedSeq` 下界），不反查本地——本地可能残留
   * 其它窗口的孤立行或已缓存缺口，反查会拼出断层 / 混入旧窗口行。
   * `hasMore` 按 before 页是否满页且仍存在可见更早消息（最小可见 seq > joinedSeq + 1）计算。
   * 目标位于入群前历史时直接返回空窗口。
   */
  async loadMessagesAround(
    api: ChatApi,
    conversationId: string,
    seq: number,
    options: { limit?: number; signal?: AbortSignal } = {},
  ): Promise<MessagePage> {
    if (!Number.isFinite(seq) || seq <= 0) {
      throw new ChatStoreError('CHAT_INVALID_INPUT', 'seq 必须是正数');
    }
    const limit = Math.max(1, Math.min(50, Math.floor(options.limit ?? 30)));
    const targetSeq = Math.floor(seq);
    const joinedSeq = this.#selfJoinedSeq(conversationId);
    if (targetSeq <= joinedSeq) return { items: [], hasMore: false };
    const before = await api.listMessages(
      conversationId,
      { beforeSeq: targetSeq + 1, limit },
      options.signal,
    );
    this.#applyMessagePage(conversationId, before.items, { maxSeq: false });
    const after = await api.listMessages(
      conversationId,
      { afterSeq: targetSeq, limit },
      options.signal,
    );
    this.#applyMessagePage(conversationId, after.items, { maxSeq: false });

    const bySeq = new Map<number, MessageRecord>();
    for (const message of [...before.items, ...after.items]) {
      if (typeof message.seq !== 'number' || !Number.isFinite(message.seq)) continue;
      if (message.seq <= joinedSeq) continue;
      const row = this.getMessageByMessageId(message.id);
      if (row === null || row.seq === null || row.seq <= joinedSeq) continue;
      bySeq.set(row.seq, row);
    }
    const items = [...bySeq.values()].sort((left, right) => (left.seq ?? 0) - (right.seq ?? 0));

    const beforeVisibleSeqs = before.items
      .map((message) => message.seq)
      .filter((value): value is number => typeof value === 'number' && value > joinedSeq);
    const oldestBeforeSeq =
      beforeVisibleSeqs.length > 0 ? Math.min(...beforeVisibleSeqs) : Number.POSITIVE_INFINITY;
    const hasMore =
      before.items.length >= limit &&
      beforeVisibleSeqs.length >= limit &&
      oldestBeforeSeq > joinedSeq + 1;
    return { items, hasMore };
  }

  /** 本地有缺口时按 afterSeq 补拉（以本地最大 seq 为起点循环）。 */
  async fillConversationGap(
    api: ChatApi,
    conversationId: string,
    options: { limit?: number; signal?: AbortSignal } = {},
  ): Promise<{ fetched: number }> {
    const limit = Math.max(1, Math.min(100, Math.floor(options.limit ?? 100)));
    let fetched = 0;
    for (let page = 0; page < MAX_SYNC_PAGES; page += 1) {
      const row = this.#requireDb()
        .prepare(
          'select max(seq) as max_seq from messages where conversation_id = ? and seq is not null',
        )
        .get(conversationId) as { max_seq: number | null } | undefined;
      const maxSeq = row?.max_seq ?? null;
      const res = await api.listMessages(
        conversationId,
        maxSeq === null ? { limit } : { afterSeq: maxSeq, limit },
        options.signal,
      );
      if (res.items.length === 0) {
        if (maxSeq === null) break;
        // 无更多消息：把 synced_seq 对齐到当前最大 seq。
        const conv = this.getConversation(conversationId);
        if (conv !== null && conv.syncedSeq < maxSeq) {
          this.transaction(() => {
            this.#requireDb()
              .prepare('update conversations set synced_seq = ? where conversation_id = ?')
              .run(maxSeq, conversationId);
          });
        }
        break;
      }
      this.#applyMessagePage(conversationId, res.items, { maxSeq: true });
      fetched += res.items.length;
      if (!res.hasMore) break;
    }
    return { fetched };
  }

  // --- 发送 / outbox / pending actions --------------------------------------

  /** 写本地 pending 文本消息并入 outbox（事务内完成，UI 立即可见）。 */
  sendTextMessage(
    conversationId: string,
    input: { text: string; replyToId?: string; clientMessageId?: string },
  ): MessageRecord {
    if (typeof input.text !== 'string' || input.text.trim() === '') {
      throw new ChatStoreError('CHAT_INVALID_INPUT', '消息文本不能为空');
    }
    const conversation = this.getConversation(conversationId);
    if (conversation === null) {
      throw new ChatStoreError('CHAT_CONVERSATION_NOT_FOUND', '本地会话不存在');
    }
    const clientMessageId = input.clientMessageId ?? randomUuidV4(this.#randomBytes);
    const existing = this.getMessageByClientId(conversationId, clientMessageId);
    if (existing !== null) return existing;
    const now = this.#now();
    const localId = randomUuidV4(this.#randomBytes);
    this.transaction(() => {
      const db = this.#requireDb();
      db.prepare(
        `insert into messages(
           local_id, message_id, client_msg_id, conversation_id, seq, sender_type,
           sender_user_id, sender_official_account_id, message_type, body, payload_json,
           reply_to_id, attachment_id, status, error_code, created_at_client,
           created_at_server, recalled_at, updated_at
         ) values (?, null, ?, ?, null, 'user', ?, null, 'text', ?, null, ?, null, 'pending', null, ?, null, null, ?)`,
      ).run(
        localId,
        clientMessageId,
        conversationId,
        this.#paths.accountId,
        input.text,
        input.replyToId ?? null,
        now,
        now,
      );
      db.prepare(
        `insert into outbox(
           client_msg_id, conversation_id, message_type, body, payload_json, reply_to_id,
           attachment_id, attempt_count, next_attempt_at, last_error, created_at
         ) values (?, ?, 'text', ?, null, ?, null, 0, ?, null, ?)`,
      ).run(clientMessageId, conversationId, input.text, input.replyToId ?? null, now, now);
      db.prepare('update conversations set updated_at = ? where conversation_id = ?').run(
        now,
        conversationId,
      );
    });
    this.#afterWrite();
    const created = this.getMessageByLocalId(localId);
    if (created === null) throw new ChatStoreError('CHAT_MESSAGE_NOT_FOUND', '本地消息写入失败');
    return created;
  }

  /** 落盘本地附件 + pending 消息 + outbox（图片 / 视频 / 语音 / 文件发送入口）。 */
  sendAttachmentMessage(
    conversationId: string,
    input: {
      fileName: string;
      messageType: AttachmentMessageType;
      bytes: Uint8Array;
      caption?: string;
      /** 仅 voice：时长（毫秒，1–60000），写入 payload.durationMs 与 duration_ms。 */
      durationMs?: number;
      replyToId?: string;
      clientMessageId?: string;
    },
  ): { message: MessageRecord; attachment: AttachmentRecord } {
    if (
      input.messageType !== 'image' &&
      input.messageType !== 'video' &&
      input.messageType !== 'voice' &&
      input.messageType !== 'file'
    ) {
      throw new ChatStoreError(
        'CHAT_INVALID_INPUT',
        '附件消息类型必须是 image / video / voice / file',
      );
    }
    let voiceDurationMs: number | null = null;
    if (input.messageType === 'voice' && input.durationMs !== undefined) {
      if (
        typeof input.durationMs !== 'number' ||
        !Number.isFinite(input.durationMs) ||
        input.durationMs < 1 ||
        input.durationMs > 60_000
      ) {
        throw new ChatStoreError('CHAT_INVALID_INPUT', '语音时长必须在 1–60000 毫秒以内');
      }
      voiceDurationMs = Math.round(input.durationMs);
    }
    const payloadJson =
      voiceDurationMs === null ? null : JSON.stringify({ durationMs: voiceDurationMs });
    const mediaType = mediaTypeForMessageType(input.messageType);
    const conversation = this.getConversation(conversationId);
    if (conversation === null) {
      throw new ChatStoreError('CHAT_CONVERSATION_NOT_FOUND', '本地会话不存在');
    }
    const displayName = input.fileName.split(/[\\/]/).pop()?.trim() ?? '';
    if (displayName === '') {
      throw new ChatStoreError('CHAT_INVALID_INPUT', '文件名不能为空');
    }
    if (!(input.bytes instanceof Uint8Array)) {
      throw new ChatStoreError('CHAT_INVALID_INPUT', '缺少附件内容');
    }
    const data = new Uint8Array(input.bytes);
    const clientMessageId = input.clientMessageId ?? randomUuidV4(this.#randomBytes);
    const existing = this.getMessageByClientId(conversationId, clientMessageId);
    if (existing !== null) {
      const attachment =
        existing.attachmentId === null ? null : this.getAttachment(existing.attachmentId);
      if (attachment === null) {
        throw new ChatStoreError('CHAT_INVALID_INPUT', '同一 clientMessageId 已存在');
      }
      return { message: existing, attachment };
    }
    const now = this.#now();
    const localId = randomUuidV4(this.#randomBytes);
    const localAttachmentId = randomUuidV4(this.#randomBytes);
    const relPath = attachmentRelPathFor(now, localAttachmentId, displayName);
    const absolutePath = resolveAccountRelativePath(this.#paths.accountDir, relPath);
    ensureDir0700(path.dirname(absolutePath));
    const tempPath = `${absolutePath}.tmp-${randomUuidV4(this.#randomBytes)}`;
    try {
      writeFileSync(tempPath, data, { mode: 0o600 });
      ensureFile0600(tempPath);
      renameSync(tempPath, absolutePath);
      ensureFile0600(absolutePath);
    } catch (error) {
      rmSync(tempPath, { force: true });
      throw new ChatStoreError('CHAT_ATTACHMENT_WRITE_FAILED', '保存本地附件失败', {
        cause: error,
      });
    }
    const digest = sha256Hex(data);
    const size = data.byteLength;
    this.transaction(() => {
      const db = this.#requireDb();
      db.prepare(
        `insert into attachments(
           attachment_id, conversation_id, message_id, file_name, mime, size_bytes,
           width, height, sha256, remote_status, local_status, local_rel_path,
           downloaded_bytes, last_access_at, local_error, created_at,
           media_type, variant_status
         ) values (?, ?, null, ?, ?, ?, null, null, ?, 'none', 'ready', ?, ?, ?, null, ?, ?, 'none')`,
      ).run(
        localAttachmentId,
        conversationId,
        displayName,
        guessMime(displayName),
        size,
        digest,
        relPath,
        size,
        now,
        now,
        mediaType,
      );
      db.prepare(
        `insert into messages(
           local_id, message_id, client_msg_id, conversation_id, seq, sender_type,
           sender_user_id, sender_official_account_id, message_type, body, payload_json,
           duration_ms, reply_to_id, attachment_id, status, error_code, created_at_client,
           created_at_server, recalled_at, updated_at
         ) values (?, null, ?, ?, null, 'user', ?, null, ?, ?, ?, ?, ?, ?, 'pending', null, ?, null, null, ?)`,
      ).run(
        localId,
        clientMessageId,
        conversationId,
        this.#paths.accountId,
        input.messageType,
        input.caption ?? '',
        payloadJson,
        voiceDurationMs,
        input.replyToId ?? null,
        localAttachmentId,
        now,
        now,
      );
      db.prepare(
        `insert into outbox(
           client_msg_id, conversation_id, message_type, body, payload_json, reply_to_id,
           attachment_id, attempt_count, next_attempt_at, last_error, created_at
         ) values (?, ?, ?, ?, ?, ?, ?, 0, ?, null, ?)`,
      ).run(
        clientMessageId,
        conversationId,
        input.messageType,
        input.caption ?? '',
        payloadJson,
        input.replyToId ?? null,
        localAttachmentId,
        now,
        now,
      );
      db.prepare('update conversations set updated_at = ? where conversation_id = ?').run(
        now,
        conversationId,
      );
    });
    this.#afterWrite();
    const message = this.getMessageByLocalId(localId);
    const attachment = this.getAttachment(localAttachmentId);
    if (message === null || attachment === null) {
      throw new ChatStoreError('CHAT_MESSAGE_NOT_FOUND', '本地消息写入失败');
    }
    return { message, attachment };
  }

  getOutbox(): OutboxRecord[] {
    const rows = this.#requireDb()
      .prepare('select * from outbox order by next_attempt_at asc, created_at asc')
      .all() as OutboxRow[];
    return rows.map(rowToOutbox);
  }

  getPendingActions(): PendingActionRecord[] {
    const rows = this.#requireDb()
      .prepare('select * from pending_actions order by next_attempt_at asc, created_at asc')
      .all() as PendingActionRow[];
    return rows.map(rowToPendingAction);
  }

  /** 失败消息重新入队（UI「重试」）；返回是否已重新排队。 */
  retryFailedMessage(localId: string): boolean {
    const message = this.getMessageByLocalId(localId);
    if (message === null || message.status !== 'failed' || message.clientMessageId === null) {
      return false;
    }
    const now = this.#now();
    this.transaction(() => {
      const db = this.#requireDb();
      db.prepare(
        `update messages set status = 'pending', error_code = null, updated_at = ? where local_id = ?`,
      ).run(now, localId);
      if (message.attachmentId !== null) {
        db.prepare(
          `update attachments set remote_status = case when remote_status = 'failed' then 'none' else remote_status end
           where attachment_id = ?`,
        ).run(message.attachmentId);
      }
      db.prepare(
        `insert into outbox(
           client_msg_id, conversation_id, message_type, body, payload_json, reply_to_id,
           attachment_id, attempt_count, next_attempt_at, last_error, created_at
         ) values (?, ?, ?, ?, ?, ?, ?, 0, ?, null, ?)
         on conflict(client_msg_id) do update set
           payload_json = excluded.payload_json,
           attempt_count = 0,
           next_attempt_at = excluded.next_attempt_at,
           last_error = null`,
      ).run(
        message.clientMessageId,
        message.conversationId,
        message.messageType,
        message.body,
        message.payloadJson,
        message.replyToId,
        message.attachmentId,
        now,
        now,
      );
    });
    this.#afterWrite();
    return true;
  }

  /** 发送 outbox 中到期项（有附件先上传再发送；clientMessageId 幂等）。 */
  async flushOutbox(
    api: ChatApi,
    options: { limit?: number; signal?: AbortSignal; force?: boolean } = {},
  ): Promise<SendOutboxResult> {
    const result = await this.#flushOutboxRun(api, options);
    return { sent: result.sent, failed: result.failed, retried: result.retried };
  }

  /** 同 flushOutbox，但附带本次实际变动的消息（发送中 / 已确认 / 失败 / 待重试）。 */
  async flushOutboxWithChanges(
    api: ChatApi,
    options: { limit?: number; signal?: AbortSignal; force?: boolean } = {},
  ): Promise<SendOutboxChangesResult> {
    return this.#flushOutboxRun(api, options);
  }

  async #flushOutboxRun(
    api: ChatApi,
    options: { limit?: number; signal?: AbortSignal; force?: boolean },
  ): Promise<SendOutboxChangesResult> {
    if (this.#flushing !== null) return this.#flushing;
    const run = this.#flushOutboxInternal(api, options);
    this.#flushing = run;
    try {
      return await run;
    } finally {
      if (this.#flushing === run) this.#flushing = null;
    }
  }

  async #flushOutboxInternal(
    api: ChatApi,
    options: { limit?: number; signal?: AbortSignal; force?: boolean },
  ): Promise<SendOutboxChangesResult> {
    const changed = new Set<string>();
    const now = this.#now();
    const limit = Math.max(1, Math.min(200, Math.floor(options.limit ?? 50)));
    const rows = (
      options.force === true
        ? this.#requireDb()
            .prepare('select * from outbox order by created_at asc limit ?')
            .all(limit)
        : this.#requireDb()
            .prepare(
              'select * from outbox where next_attempt_at <= ? order by next_attempt_at asc, created_at asc limit ?',
            )
            .all(now, limit)
    ) as OutboxRow[];
    const result: SendOutboxResult = { sent: 0, failed: 0, retried: 0 };
    for (const row of rows) {
      const outcome = await this.#processOutboxRow(api, row, options.signal, changed);
      if (outcome === 'sent') result.sent += 1;
      else if (outcome === 'failed') result.failed += 1;
      else result.retried += 1;
    }
    this.#afterWrite();
    return { ...result, messages: this.#collectChangedMessages(changed) };
  }

  async #processOutboxRow(
    api: ChatApi,
    row: OutboxRow,
    signal?: AbortSignal,
    changed?: Set<string>,
  ): Promise<'sent' | 'failed' | 'retried'> {
    const now = this.#now();
    const message = this.getMessageByClientId(row.conversation_id, row.client_msg_id);
    if (message === null) {
      this.transaction(() => {
        this.#requireDb()
          .prepare('delete from outbox where client_msg_id = ?')
          .run(row.client_msg_id);
      });
      return 'failed';
    }
    // 官方会话只读（未来官方服务消息通道）：升级前残留的待发 outbox 行不再重试提交，
    // 直接标记失败并清掉 outbox 行（与渲染层 #assertConversationWritable 同一口径）。
    if (this.getConversation(row.conversation_id)?.type === 'official') {
      this.transaction(() => {
        const db = this.#requireDb();
        db.prepare(
          "update messages set status = 'failed', error_code = ?, updated_at = ? where local_id = ?",
        ).run('IM_OFFICIAL_READ_ONLY', this.#now(), message.localId);
        db.prepare('delete from outbox where client_msg_id = ?').run(row.client_msg_id);
      });
      changed?.add(message.localId);
      this.#log('官方会话只读，跳过 outbox 行', row.client_msg_id);
      return 'failed';
    }
    this.transaction(() => {
      const db = this.#requireDb();
      db.prepare("update messages set status = 'sending', updated_at = ? where local_id = ?").run(
        now,
        message.localId,
      );
    });
    changed?.add(message.localId);
    let attachmentId = row.attachment_id;
    let uploadStage = false;
    try {
      if (row.message_type !== 'text' && attachmentId !== null) {
        uploadStage = true;
        let attachment = this.getAttachment(attachmentId);
        if (attachment === null) {
          throw new ChatStoreError('CHAT_ATTACHMENT_NOT_FOUND', '本地附件不存在');
        }
        if (attachment.remoteStatus !== 'uploaded') {
          if (attachment.localRelPath === null) {
            throw new ChatStoreError('CHAT_ATTACHMENT_NOT_FOUND', '本地附件路径缺失');
          }
          const absolutePath = resolveAccountRelativePath(
            this.#paths.accountDir,
            attachment.localRelPath,
          );
          if (!fileExists(absolutePath)) {
            throw new ChatStoreError('CHAT_ATTACHMENT_NOT_FOUND', '本地附件文件缺失');
          }
          this.transaction(() => {
            this.#requireDb()
              .prepare(
                "update attachments set remote_status = 'uploading', local_error = null where attachment_id = ?",
              )
              .run(attachmentId);
          });
          const upload: UploadAttachmentInput = {
            bytes: new Uint8Array(readFileSync(absolutePath)),
            fileName: attachment.fileName,
          };
          const uploaded = await api.uploadImAttachment(row.conversation_id, upload, signal);
          this.#migrateAttachmentToServer(attachmentId, uploaded);
          attachment = this.getAttachment(uploaded.id);
          attachmentId = uploaded.id;
        }
        uploadStage = false;
      }
      const outboundType =
        row.message_type === 'image' ||
        row.message_type === 'video' ||
        row.message_type === 'voice' ||
        row.message_type === 'file'
          ? row.message_type
          : 'text';
      const body: SendMessageBody = {
        clientMessageId: row.client_msg_id,
        messageType: outboundType,
      };
      if (row.body !== '') body.text = row.body;
      if (outboundType !== 'text' && attachmentId !== null) {
        body.attachmentId = attachmentId;
      }
      if (outboundType === 'voice' && row.payload_json !== null) {
        let parsedPayload: Record<string, unknown> | null = null;
        try {
          parsedPayload = asRecord(JSON.parse(row.payload_json));
        } catch {
          parsedPayload = null;
        }
        const durationMs = parsedPayload === null ? null : asNumber(parsedPayload.durationMs);
        if (durationMs !== null) body.payload = { durationMs: Math.round(durationMs) };
      }
      if (row.reply_to_id !== null) body.replyToId = row.reply_to_id;
      const sent = await api.sendMessage(row.conversation_id, body, signal);
      this.transaction(() => {
        this.#applyServerMessageInternal(sent, changed === undefined ? {} : { changed });
        this.#requireDb()
          .prepare('delete from outbox where client_msg_id = ?')
          .run(row.client_msg_id);
      });
      return 'sent';
    } catch (error) {
      const classified = this.#classifyOutboxFailure(error);
      const attempt = row.attempt_count + 1;
      if (classified.retriable && !classified.permanentLocal) {
        const delay =
          classified.retryAfterMs ?? Math.min(60_000, 1000 * 2 ** Math.max(0, attempt - 1));
        this.transaction(() => {
          const db = this.#requireDb();
          db.prepare(
            `update outbox set attempt_count = ?, next_attempt_at = ?, last_error = ?
             where client_msg_id = ?`,
          ).run(attempt, this.#now() + delay, classified.code, row.client_msg_id);
          if (message !== null) {
            db.prepare(
              "update messages set status = 'pending', error_code = null, updated_at = ? where local_id = ?",
            ).run(this.#now(), message.localId);
            changed?.add(message.localId);
          }
          if (uploadStage && attachmentId !== null) {
            db.prepare(
              "update attachments set remote_status = 'none', local_error = null where attachment_id = ? and remote_status <> 'uploaded'",
            ).run(attachmentId);
          }
        });
        return 'retried';
      }
      this.transaction(() => {
        const db = this.#requireDb();
        if (message !== null) {
          db.prepare(
            "update messages set status = 'failed', error_code = ?, updated_at = ? where local_id = ?",
          ).run(classified.code, this.#now(), message.localId);
          changed?.add(message.localId);
        }
        db.prepare('delete from outbox where client_msg_id = ?').run(row.client_msg_id);
        if (uploadStage && attachmentId !== null) {
          db.prepare(
            "update attachments set remote_status = 'failed', local_error = ? where attachment_id = ? and remote_status <> 'uploaded'",
          ).run(classified.code, attachmentId);
        }
      });
      this.#log('outbox 消息发送失败', classified.code);
      return 'failed';
    }
  }

  #migrateAttachmentToServer(localAttachmentId: string, uploaded: ServerAttachment): void {
    const db = this.#requireDb();
    const local = this.getAttachment(localAttachmentId);
    if (local === null) throw new ChatStoreError('CHAT_ATTACHMENT_NOT_FOUND', '本地附件不存在');
    const now = this.#now();
    let nextRelPath = local.localRelPath;
    if (nextRelPath !== null) {
      const oldAbsolute = resolveAccountRelativePath(this.#paths.accountDir, nextRelPath);
      const wantedRel = attachmentRelPathFor(local.createdAt, uploaded.id, local.fileName);
      const wantedAbsolute = resolveAccountRelativePath(this.#paths.accountDir, wantedRel);
      if (oldAbsolute !== wantedAbsolute && existsSync(oldAbsolute)) {
        ensureDir0700(path.dirname(wantedAbsolute));
        renameSync(oldAbsolute, wantedAbsolute);
        ensureFile0600(wantedAbsolute);
        nextRelPath = wantedRel;
      }
    }
    const mediaType = uploaded.mediaType ?? local.mediaType;
    const variantStatus = uploaded.variantStatus ?? local.variantStatus;
    const originalExpiresAt = parseTimeMs(uploaded.originalExpiresAt) ?? local.originalExpiresAt;
    const originalDeletedAt = parseTimeMs(uploaded.originalDeletedAt) ?? local.originalDeletedAt;
    const thumb = uploaded.thumb ?? local.thumb;
    const preview = uploaded.preview ?? local.preview;
    const metadataArgs = [
      mediaType,
      variantStatus,
      originalExpiresAt,
      originalDeletedAt,
      thumb?.mime ?? null,
      thumb?.sizeBytes ?? null,
      thumb?.width ?? null,
      thumb?.height ?? null,
      preview?.mime ?? null,
      preview?.sizeBytes ?? null,
      preview?.width ?? null,
      preview?.height ?? null,
    ];
    this.transaction(() => {
      const existingServer = this.getAttachment(uploaded.id);
      if (existingServer !== null && existingServer.attachmentId !== localAttachmentId) {
        db.prepare('delete from attachments where attachment_id = ?').run(localAttachmentId);
        db.prepare(
          `update attachments set
             message_id = coalesce(message_id, (select message_id from messages where attachment_id = ? limit 1)),
             file_name = ?, mime = ?, size_bytes = ?, width = ?, height = ?, sha256 = ?,
             remote_status = 'uploaded', local_status = 'ready', local_rel_path = ?,
             downloaded_bytes = ?, last_access_at = coalesce(last_access_at, ?), local_error = null,
             media_type = coalesce(?, media_type), variant_status = ?,
             original_expires_at = coalesce(?, original_expires_at),
             original_deleted_at = coalesce(?, original_deleted_at),
             thumb_mime = coalesce(?, thumb_mime), thumb_size_bytes = coalesce(?, thumb_size_bytes),
             thumb_width = coalesce(?, thumb_width), thumb_height = coalesce(?, thumb_height),
             preview_mime = coalesce(?, preview_mime), preview_size_bytes = coalesce(?, preview_size_bytes),
             preview_width = coalesce(?, preview_width), preview_height = coalesce(?, preview_height)
           where attachment_id = ?`,
        ).run(
          localAttachmentId,
          local.fileName,
          uploaded.mime,
          uploaded.sizeBytes,
          uploaded.width ?? null,
          uploaded.height ?? null,
          uploaded.sha256,
          nextRelPath,
          uploaded.sizeBytes,
          now,
          ...metadataArgs,
          uploaded.id,
        );
      } else {
        db.prepare(
          `update attachments set
             attachment_id = ?,
             file_name = ?, mime = ?, size_bytes = ?, width = ?, height = ?, sha256 = ?,
             remote_status = 'uploaded', local_status = 'ready', local_rel_path = ?,
             downloaded_bytes = ?, last_access_at = ?, local_error = null,
             media_type = coalesce(?, media_type), variant_status = ?,
             original_expires_at = coalesce(?, original_expires_at),
             original_deleted_at = coalesce(?, original_deleted_at),
             thumb_mime = coalesce(?, thumb_mime), thumb_size_bytes = coalesce(?, thumb_size_bytes),
             thumb_width = coalesce(?, thumb_width), thumb_height = coalesce(?, thumb_height),
             preview_mime = coalesce(?, preview_mime), preview_size_bytes = coalesce(?, preview_size_bytes),
             preview_width = coalesce(?, preview_width), preview_height = coalesce(?, preview_height)
           where attachment_id = ?`,
        ).run(
          uploaded.id,
          local.fileName,
          uploaded.mime,
          uploaded.sizeBytes,
          uploaded.width ?? null,
          uploaded.height ?? null,
          uploaded.sha256,
          nextRelPath,
          uploaded.sizeBytes,
          now,
          ...metadataArgs,
          localAttachmentId,
        );
      }
      db.prepare('update messages set attachment_id = ? where attachment_id = ?').run(
        uploaded.id,
        localAttachmentId,
      );
      db.prepare('update outbox set attachment_id = ? where attachment_id = ?').run(
        uploaded.id,
        localAttachmentId,
      );
    });
  }

  #classifyOutboxFailure(error: unknown): {
    retriable: boolean;
    permanentLocal: boolean;
    code: string;
    retryAfterMs?: number;
  } {
    if (error instanceof ChatStoreError) {
      const permanentLocal =
        error.code === 'CHAT_ATTACHMENT_NOT_FOUND' ||
        error.code === 'CHAT_ATTACHMENT_WRITE_FAILED' ||
        error.code === 'CHAT_INVALID_INPUT';
      return { retriable: !permanentLocal, permanentLocal, code: error.code };
    }
    const apiError = asApiError(error);
    if (apiError !== null) {
      const status = apiError.status;
      const code = apiError.code ?? (status === undefined ? 'NETWORK_ERROR' : `HTTP_${status}`);
      if (status === undefined) {
        return { retriable: true, permanentLocal: false, code };
      }
      if (status === 429) {
        let retryAfterMs: number | undefined;
        const details = asRecord(apiError.details);
        const retryAfterSec = details === null ? null : asNumber(details.retryAfterSec);
        if (retryAfterSec !== null && retryAfterSec > 0) {
          retryAfterMs = Math.ceil(retryAfterSec * 1000);
        }
        return retryAfterMs === undefined
          ? { retriable: true, permanentLocal: false, code }
          : { retriable: true, permanentLocal: false, code, retryAfterMs };
      }
      if (status >= 500 || status === 408) {
        return { retriable: true, permanentLocal: false, code };
      }
      if (status >= 400) {
        return { retriable: false, permanentLocal: false, code };
      }
      return { retriable: true, permanentLocal: false, code };
    }
    return { retriable: true, permanentLocal: false, code: 'NETWORK_ERROR' };
  }

  // --- 已读 / pending_actions -----------------------------------------------

  /** 本地推进已读位并入 pending_actions（离线可重试）。返回生效的已读 seq。 */
  markReadLocal(conversationId: string, seq: number): number {
    const conversation = this.getConversation(conversationId);
    if (conversation === null) {
      throw new ChatStoreError('CHAT_CONVERSATION_NOT_FOUND', '本地会话不存在');
    }
    if (!Number.isFinite(seq) || seq < 0) {
      throw new ChatStoreError('CHAT_INVALID_INPUT', '已读 seq 不合法');
    }
    const target = Math.max(0, Math.min(Math.floor(seq), conversation.lastSeq));
    if (target <= conversation.lastReadSeq) return conversation.lastReadSeq;
    const now = this.#now();
    this.transaction(() => {
      const db = this.#requireDb();
      const unread = Math.max(0, conversation.lastSeq - target);
      db.prepare(
        `update conversations set last_read_seq = ?, unread_count = ?, updated_at = ?
         where conversation_id = ?`,
      ).run(target, unread, now, conversationId);
      db.prepare(
        `update members set last_read_seq = max(last_read_seq, ?)
         where conversation_id = ? and user_id = ?`,
      ).run(target, conversationId, this.#paths.accountId);
      const actionId = `read:${conversationId}`;
      const payload = JSON.stringify({ seq: target });
      db.prepare(
        `insert into pending_actions(
           id, action_type, conversation_id, payload_json, attempt_count, next_attempt_at,
           last_error, created_at
         ) values (?, 'read', ?, ?, 0, ?, null, ?)
         on conflict(id) do update set
           payload_json = excluded.payload_json,
           attempt_count = 0,
           next_attempt_at = excluded.next_attempt_at,
           last_error = null`,
      ).run(actionId, conversationId, payload, now, now);
    });
    this.#afterWrite();
    return target;
  }

  /** 通用待发动作入队（read / recall / report）。 */
  queuePendingAction(
    actionType: 'read' | 'recall' | 'report',
    conversationId: string | null,
    payload: Record<string, unknown>,
    id?: string,
  ): string {
    const now = this.#now();
    const actionId = id ?? `${actionType}:${randomUuidV4(this.#randomBytes)}`;
    this.transaction(() => {
      this.#requireDb()
        .prepare(
          `insert into pending_actions(
             id, action_type, conversation_id, payload_json, attempt_count, next_attempt_at,
             last_error, created_at
           ) values (?, ?, ?, ?, 0, ?, null, ?)
           on conflict(id) do update set
             payload_json = excluded.payload_json,
             next_attempt_at = excluded.next_attempt_at,
             last_error = null`,
        )
        .run(actionId, actionType, conversationId, JSON.stringify(payload), now, now);
    });
    this.#afterWrite();
    return actionId;
  }

  /** 发送到期的 pending_actions（read / recall / report）。 */
  async processPendingActions(
    api: ChatApi,
    options: { limit?: number; signal?: AbortSignal } = {},
  ): Promise<ProcessActionsResult> {
    const result = await this.#processPendingActionsInternal(api, options);
    return { done: result.done, retried: result.retried, dropped: result.dropped };
  }

  /** 同 processPendingActions，但附带本次动作（如撤回）实际改动的消息。 */
  async processPendingActionsWithChanges(
    api: ChatApi,
    options: { limit?: number; signal?: AbortSignal } = {},
  ): Promise<ProcessActionsChangesResult> {
    return this.#processPendingActionsInternal(api, options);
  }

  async #processPendingActionsInternal(
    api: ChatApi,
    options: { limit?: number; signal?: AbortSignal },
  ): Promise<ProcessActionsChangesResult> {
    const changed = new Set<string>();
    const now = this.#now();
    const limit = Math.max(1, Math.min(200, Math.floor(options.limit ?? 50)));
    const rows = this.#requireDb()
      .prepare(
        'select * from pending_actions where next_attempt_at <= ? order by next_attempt_at asc, created_at asc limit ?',
      )
      .all(now, limit) as PendingActionRow[];
    const result: ProcessActionsResult = { done: 0, retried: 0, dropped: 0 };
    for (const row of rows) {
      const payload = asRecord(JSON.parse(row.payload_json)) ?? {};
      try {
        if (row.action_type === 'read') {
          if (row.conversation_id === null)
            throw new ChatStoreError('CHAT_INVALID_INPUT', 'read 缺少会话');
          const seq = asNumber(payload.seq);
          if (seq === null) throw new ChatStoreError('CHAT_INVALID_INPUT', 'read 缺少 seq');
          await api.markConversationRead(row.conversation_id, { seq }, options.signal);
        } else if (row.action_type === 'recall') {
          const conversationId = row.conversation_id;
          const messageId = asString(payload.messageId);
          if (conversationId === null || messageId === null || api.recallMessage === undefined) {
            throw new ChatStoreError('CHAT_INVALID_INPUT', 'recall 参数不完整');
          }
          await api.recallMessage(conversationId, messageId, options.signal);
          this.transaction(() =>
            this.#applyRecalledByIdInternal(
              messageId,
              parseTimeMs(payload.recalledAt) ?? this.#now(),
              changed,
            ),
          );
        } else if (row.action_type === 'report') {
          const messageId = asString(payload.messageId);
          const category = asString(payload.category);
          if (messageId === null || category === null || api.createReport === undefined) {
            throw new ChatStoreError('CHAT_INVALID_INPUT', 'report 参数不完整');
          }
          const description = asString(payload.description) ?? undefined;
          await api.createReport(
            description === undefined
              ? { messageId, category }
              : { messageId, category, description },
            options.signal,
          );
        } else {
          throw new ChatStoreError('CHAT_INVALID_INPUT', '未知的待发动作类型');
        }
        this.transaction(() => {
          this.#requireDb().prepare('delete from pending_actions where id = ?').run(row.id);
        });
        result.done += 1;
      } catch (error) {
        const classified = this.#classifyOutboxFailure(error);
        const attempt = row.attempt_count + 1;
        if (classified.retriable && !classified.permanentLocal) {
          const delay =
            classified.retryAfterMs ?? Math.min(60_000, 1000 * 2 ** Math.max(0, attempt - 1));
          this.transaction(() => {
            this.#requireDb()
              .prepare(
                `update pending_actions set attempt_count = ?, next_attempt_at = ?, last_error = ?
                 where id = ?`,
              )
              .run(attempt, this.#now() + delay, classified.code, row.id);
          });
          result.retried += 1;
        } else {
          this.transaction(() => {
            this.#requireDb().prepare('delete from pending_actions where id = ?').run(row.id);
          });
          result.dropped += 1;
        }
      }
    }
    this.#afterWrite();
    return { ...result, messages: this.#collectChangedMessages(changed) };
  }

  // --- 附件下载 / LRU / 清空 ------------------------------------------------

  /**
   * 读取已下载到本地的附件内容（base64）：仅供图片预览等小文件展示；超过 maxBytes 拒绝。
   * 支持 `variant`（默认 original，thumb / preview 读衍生变体缓存）。
   */
  readLocalAttachment(
    attachmentId: string,
    options: { maxBytes?: number; variant?: AttachmentVariant } = {},
  ): {
    attachmentId: string;
    variant: AttachmentVariant;
    fileName: string;
    mime: string;
    sizeBytes: number;
    dataBase64: string;
  } {
    const maxBytes = options.maxBytes ?? 16 * 1024 * 1024;
    const variant = options.variant ?? 'original';
    const attachment = this.getAttachment(attachmentId);
    if (attachment === null) {
      throw new ChatStoreError('CHAT_ATTACHMENT_NOT_FOUND', '附件元数据不存在');
    }
    const local = this.getLocalAttachmentPath(attachmentId, { variant });
    if (local === null) {
      throw new ChatStoreError('CHAT_ATTACHMENT_NOT_READY', '附件尚未下载到本地');
    }
    const bytes = readFileSync(local.absolutePath);
    if (bytes.byteLength > maxBytes) {
      throw new ChatStoreError('CHAT_ATTACHMENT_TOO_LARGE', '附件过大，无法在应用内预览');
    }
    const mime =
      variant === 'original'
        ? attachment.mime
        : (attachment.variantCache[variant].mime ?? attachment.mime);
    return {
      attachmentId,
      variant,
      fileName: attachment.fileName,
      mime,
      sizeBytes: bytes.byteLength,
      dataBase64: bytes.toString('base64'),
    };
  }

  getLocalAttachmentPath(
    attachmentId: string,
    options: { variant?: AttachmentVariant } = {},
  ): { absolutePath: string; localRelPath: string } | null {
    const variant = options.variant ?? 'original';
    const attachment = this.getAttachment(attachmentId);
    if (attachment === null) return null;
    if (variant === 'original') {
      if (attachment.localStatus !== 'ready' || attachment.localRelPath === null) return null;
      const absolutePath = resolveAccountRelativePath(
        this.#paths.accountDir,
        attachment.localRelPath,
      );
      if (!fileExists(absolutePath)) return null;
      this.transaction(() => {
        this.#requireDb()
          .prepare('update attachments set last_access_at = ? where attachment_id = ?')
          .run(this.#now(), attachmentId);
      });
      return { absolutePath, localRelPath: attachment.localRelPath };
    }
    const row = this.#requireDb()
      .prepare('select * from attachment_variants where attachment_id = ? and variant = ?')
      .get(attachmentId, variant) as AttachmentVariantRow | undefined;
    if (row === undefined || row.local_status !== 'ready' || row.local_rel_path === null) {
      return null;
    }
    const absolutePath = resolveAccountRelativePath(this.#paths.accountDir, row.local_rel_path);
    if (!fileExists(absolutePath)) return null;
    this.transaction(() => {
      this.#requireDb()
        .prepare(
          'update attachment_variants set last_access_at = ? where attachment_id = ? and variant = ?',
        )
        .run(this.#now(), attachmentId, variant);
    });
    return { absolutePath, localRelPath: row.local_rel_path };
  }

  /** 校验 / 清理 attachments 下的未完成 `.part` 与 `.tmp` 目录（启动时调用）。 */
  #cleanupPartialDownloads(): void {
    const attachmentsDir = this.#paths.attachmentsDir;
    if (!existsSync(attachmentsDir)) return;
    const tmpDir = path.join(attachmentsDir, '.tmp');
    rmSync(tmpDir, { recursive: true, force: true });
    const walk = (dir: string): void => {
      let entries: Array<{ name: string; isDirectory(): boolean; isFile(): boolean }>;
      try {
        entries = readdirSync(dir, { withFileTypes: true }) as unknown as Array<{
          name: string;
          isDirectory(): boolean;
          isFile(): boolean;
        }>;
      } catch {
        return;
      }
      for (const entry of entries) {
        const full = path.join(dir, String(entry.name));
        if (entry.isDirectory()) {
          walk(full);
        } else if (entry.isFile() && String(entry.name).endsWith('.part')) {
          rmSync(full, { force: true });
        }
      }
    };
    walk(attachmentsDir);
    this.transaction(() => {
      this.#requireDb()
        .prepare(
          `update attachments set local_status = 'none', downloaded_bytes = 0, local_error = null
           where local_status in ('downloading', 'failed') and local_rel_path is null`,
        )
        .run();
      this.#requireDb()
        .prepare(
          `update attachment_variants set local_status = 'none', downloaded_bytes = 0, local_error = null
           where local_status in ('downloading', 'failed') and local_rel_path is null`,
        )
        .run();
    });
  }

  /**
   * 下载附件到本地：换取预签名 URL → 直连下载（Range 续传 / 403 过期重换）→
   * 校验大小与 sha256 → 原子 rename 到正式路径。同一 `attachmentId:variant` 并发单飞。
   * 原图已清理时服务端降级返回 thumb / preview（state=placeholder, degraded=true），
   * 按实际返回的变体落盘，不伪造原图缓存；本地已有缓存永不自动删除。
   */
  downloadAttachment(
    api: ChatApi,
    attachmentId: string,
    options: {
      signal?: AbortSignal;
      fetch?: typeof fetch;
      variant?: AttachmentVariant;
    } = {},
  ): Promise<DownloadAttachmentResult> {
    const variant: AttachmentVariant = options.variant ?? 'original';
    const key = `${attachmentId}:${variant}`;
    const existing = this.#downloads.get(key);
    if (existing !== undefined) return existing;
    const run = this.#downloadAttachmentInternal(api, attachmentId, variant, options);
    this.#downloads.set(key, run);
    const cleanup = (): void => {
      if (this.#downloads.get(key) === run) this.#downloads.delete(key);
    };
    void run.then(cleanup, cleanup);
    return run;
  }

  #withTargetLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const acquire = async (): Promise<() => void> => {
      for (;;) {
        const current = this.#targetLocks.get(key);
        if (current === undefined) break;
        await current.catch(() => undefined);
      }
      let release!: () => void;
      const lock = new Promise<void>((resolve) => {
        release = resolve;
      });
      this.#targetLocks.set(key, lock);
      return () => {
        if (this.#targetLocks.get(key) === lock) this.#targetLocks.delete(key);
        release();
      };
    };
    return acquire().then(async (release) => {
      try {
        return await fn();
      } finally {
        release();
      }
    });
  }

  /**
   * 本地缓存命中：按服务端降级规则查找（原图已删：original 可回退 thumb/preview，
   * 缺少请求衍生变体时回退另一衍生变体；原图未删：thumb/preview 缺失时只回退
   * original，不回退另一衍生变体）。命中非请求变体时 resolvedVariant=实际命中的变体、
   * degraded=true。
   */
  #cachedDownloadResult(
    attachment: AttachmentRecord,
    attachmentId: string,
    variant: AttachmentVariant,
  ): DownloadAttachmentResult | null {
    const originalDeleted = attachment.originalDeletedAt !== null;
    // 服务端对请求变体的解析：请求变体在服务端存在时只接受该变体（本地没缓存就去网络下载，
    // 不拿其它变体顶替）；仅当服务端元数据表明该变体不可用时按服务端降级顺序回退。
    // 服务端回退顺序：原图已删时回退到另一衍生变体；原图未删时 thumb/preview 只回退原图
    // （不再回退另一衍生变体），这里与之一致。
    // 旧缓存里仍保留的原图优先命中（客户端本地缓存永不自动删除）。
    const order: AttachmentVariant[] =
      variant === 'original'
        ? originalDeleted
          ? ['original', 'thumb', 'preview']
          : ['original']
        : variant === 'thumb'
          ? attachment.thumb !== null
            ? ['thumb']
            : originalDeleted
              ? ['preview']
              : ['original']
          : attachment.preview !== null
            ? ['preview']
            : originalDeleted
              ? ['thumb']
              : ['original'];
    for (const candidate of order) {
      if (candidate === 'original') {
        if (attachment.localStatus !== 'ready' || attachment.localRelPath === null) continue;
        const absolute = resolveAccountRelativePath(
          this.#paths.accountDir,
          attachment.localRelPath,
        );
        if (!fileExists(absolute)) {
          this.transaction(() => {
            this.#requireDb()
              .prepare(
                "update attachments set local_status = 'none', local_rel_path = null, downloaded_bytes = 0, local_error = null where attachment_id = ?",
              )
              .run(attachmentId);
          });
          continue;
        }
        this.transaction(() => {
          this.#requireDb()
            .prepare('update attachments set last_access_at = ? where attachment_id = ?')
            .run(this.#now(), attachmentId);
        });
        return {
          attachmentId,
          localRelPath: attachment.localRelPath,
          absolutePath: absolute,
          sizeBytes: attachment.sizeBytes,
          sha256: attachment.sha256,
          resumed: false,
          variant,
          resolvedVariant: 'original',
          degraded: variant !== 'original',
          state: originalDeleted ? 'placeholder' : 'full',
        };
      }
      const row = this.#requireDb()
        .prepare('select * from attachment_variants where attachment_id = ? and variant = ?')
        .get(attachmentId, candidate) as AttachmentVariantRow | undefined;
      if (row === undefined || row.local_status !== 'ready' || row.local_rel_path === null) {
        continue;
      }
      const absolute = resolveAccountRelativePath(this.#paths.accountDir, row.local_rel_path);
      if (!fileExists(absolute)) {
        this.transaction(() => {
          this.#requireDb()
            .prepare(
              `update attachment_variants set local_status = 'none', local_rel_path = null,
                 downloaded_bytes = 0, local_error = null where attachment_id = ? and variant = ?`,
            )
            .run(attachmentId, candidate);
        });
        continue;
      }
      this.transaction(() => {
        this.#requireDb()
          .prepare(
            'update attachment_variants set last_access_at = ? where attachment_id = ? and variant = ?',
          )
          .run(this.#now(), attachmentId, candidate);
      });
      return {
        attachmentId,
        localRelPath: row.local_rel_path,
        absolutePath: absolute,
        sizeBytes: row.size_bytes ?? fileSize(absolute) ?? 0,
        sha256: row.sha256 ?? '',
        resumed: false,
        variant,
        resolvedVariant: candidate,
        degraded: candidate !== variant,
        state: originalDeleted ? 'placeholder' : 'full',
      };
    }
    return null;
  }

  /** 把预签名换取响应里的元数据（原图保留期 / 变体状态 / 衍生尺寸）回写本地缓存。 */
  #applyPresignMetadata(attachmentId: string, response: ImAttachmentDownloadUrl): void {
    const mediaType = asMediaType(response.mediaType);
    const originalExpiresAt = parseTimeMs(response.originalExpiresAt);
    const originalDeletedAt =
      parseTimeMs(response.originalDeletedAt) ??
      (response.state === 'placeholder' ? this.#now() : null);
    const thumb = response.variants?.thumb;
    const preview = response.variants?.preview;
    this.transaction(() => {
      this.#requireDb()
        .prepare(
          `update attachments set
             media_type = coalesce(?, media_type),
             original_expires_at = coalesce(?, original_expires_at),
             original_deleted_at = coalesce(?, original_deleted_at),
             thumb_mime = coalesce(?, thumb_mime),
             thumb_size_bytes = coalesce(?, thumb_size_bytes),
             thumb_width = coalesce(?, thumb_width),
             thumb_height = coalesce(?, thumb_height),
             preview_mime = coalesce(?, preview_mime),
             preview_size_bytes = coalesce(?, preview_size_bytes),
             preview_width = coalesce(?, preview_width),
             preview_height = coalesce(?, preview_height)
           where attachment_id = ?`,
        )
        .run(
          mediaType,
          originalExpiresAt,
          originalDeletedAt,
          thumb?.mime ?? null,
          thumb?.sizeBytes ?? null,
          thumb?.width ?? null,
          thumb?.height ?? null,
          preview?.mime ?? null,
          preview?.sizeBytes ?? null,
          preview?.width ?? null,
          preview?.height ?? null,
          attachmentId,
        );
    });
  }

  async #downloadAttachmentInternal(
    api: ChatApi,
    attachmentId: string,
    requestedVariant: AttachmentVariant,
    options: { signal?: AbortSignal; fetch?: typeof fetch },
  ): Promise<DownloadAttachmentResult> {
    const fetchImpl = options.fetch ?? globalThis.fetch;
    if (typeof fetchImpl !== 'function') {
      throw new ChatStoreError('CHAT_ATTACHMENT_DOWNLOAD_FAILED', '当前环境不支持 fetch');
    }
    const attachment = this.getAttachment(attachmentId);
    if (attachment === null) {
      throw new ChatStoreError('CHAT_ATTACHMENT_NOT_FOUND', '附件元数据不存在');
    }
    const cached = this.#cachedDownloadResult(attachment, attachmentId, requestedVariant);
    if (cached !== null) return cached;
    let currentAttachment = this.getAttachment(attachmentId) ?? attachment;
    const now = this.#now();

    interface Target {
      resolvedVariant: AttachmentVariant;
      relPath: string;
      absolutePath: string;
      partPath: string;
      expectedSize: number;
      expectedSha: string;
      mime: string;
      width: number | null;
      height: number | null;
    }
    let target: Target | null = null;
    const getTarget = (): Target | null => target;
    let have = 0;

    // 预签名失败时尚未解析服务端实际变体：按请求变体的本地路径读取上次中断遗留的
    // .part 字节数，让 failed 元数据与磁盘上可续传的字节保持一致（不把重试的续传起点
    // 重置为 0）。
    const partSizeFor = (targetVariant: AttachmentVariant, mime: string): number => {
      const relPath =
        targetVariant === 'original'
          ? attachmentRelPathFor(now, attachmentId, currentAttachment.fileName)
          : attachmentVariantRelPathFor(now, attachmentId, targetVariant, '', mime);
      return fileSize(`${resolveAccountRelativePath(this.#paths.accountDir, relPath)}.part`) ?? 0;
    };
    const recordedMimeFor = (targetVariant: AttachmentVariant): string => {
      if (targetVariant === 'original') return currentAttachment.mime;
      const derivative =
        targetVariant === 'thumb' ? currentAttachment.thumb : currentAttachment.preview;
      return derivative?.mime ?? currentAttachment.variantCache[targetVariant].mime ?? '';
    };

    const markFailed = (
      targetVariant: AttachmentVariant,
      code: string,
      downloadedBytes: number,
    ): void => {
      if (targetVariant === 'original') {
        this.#markDownloadFailed(attachmentId, code, downloadedBytes);
      } else {
        this.#markVariantFailed(attachmentId, targetVariant, code, downloadedBytes);
      }
    };
    const markUnavailable = (targetVariant: AttachmentVariant, code: string): void => {
      if (targetVariant === 'original') {
        this.#markAttachmentUnavailable(attachmentId, code);
      } else {
        this.#markVariantFailed(attachmentId, targetVariant, code, 0);
      }
    };

    let presigned: ImAttachmentDownloadUrl | null = null;
    const getPresigned = (): ImAttachmentDownloadUrl | null => presigned;
    let resolvedVariant: AttachmentVariant = requestedVariant;
    let state: 'full' | 'placeholder' =
      currentAttachment.originalDeletedAt === null ? 'full' : 'placeholder';
    let degraded = false;

    const fetchPresigned = async (): Promise<ImAttachmentDownloadUrl> => {
      let fetched: ImAttachmentDownloadUrl;
      try {
        fetched = await api.downloadImAttachment(
          attachmentId,
          { variant: requestedVariant },
          options.signal,
        );
      } catch (error) {
        const apiError = asApiError(error);
        if (apiError?.status === 404 || apiError?.status === 403) {
          markUnavailable(requestedVariant, apiError.code ?? 'ATTACHMENT_NOT_FOUND');
          throw new ChatStoreError('CHAT_ATTACHMENT_UNAVAILABLE', '文件已失效', {
            status: apiError.status,
          });
        }
        throw error;
      }
      presigned = fetched;
      resolvedVariant = asAttachmentVariant(fetched.variant) ?? requestedVariant;
      state = fetched.state ?? (fetched.originalDeletedAt ? 'placeholder' : state);
      degraded = fetched.degraded ?? resolvedVariant !== requestedVariant;
      this.#applyPresignMetadata(attachmentId, fetched);
      if (resolvedVariant !== 'original') {
        this.#ensureVariantRow(attachmentId, resolvedVariant, fetched);
      }
      if (target !== null) {
        target.expectedSize = fetched.sizeBytes;
        target.expectedSha = fetched.sha256 ?? target.expectedSha;
        target.mime = fetched.mime;
      }
      if (resolvedVariant === 'original') {
        const row = this.#requireDb()
          .prepare(
            'select file_name, mime, size_bytes, sha256 from attachments where attachment_id = ?',
          )
          .get(attachmentId) as
          { file_name: string; mime: string; size_bytes: number; sha256: string } | undefined;
        if (
          row !== undefined &&
          (row.size_bytes !== fetched.sizeBytes ||
            row.sha256.toLowerCase() !== (fetched.sha256 ?? '').toLowerCase())
        ) {
          this.transaction(() => {
            this.#requireDb()
              .prepare(
                'update attachments set file_name = ?, mime = ?, size_bytes = ?, sha256 = ? where attachment_id = ?',
              )
              .run(
                fetched.fileName,
                fetched.mime,
                fetched.sizeBytes,
                fetched.sha256 ?? '',
                attachmentId,
              );
          });
        }
      }
      return fetched;
    };

    try {
      await fetchPresigned();
    } catch (error) {
      // 换取签名阶段的 404/403 已在 fetchPresigned 内标记不可用并转为 CHAT_ATTACHMENT_UNAVAILABLE；
      // 其余失败（网络 / 5xx 等）与下载阶段一致，按请求变体标记 failed。
      if (!(error instanceof ChatStoreError && error.code === 'CHAT_ATTACHMENT_UNAVAILABLE')) {
        const code =
          error instanceof ChatStoreError ? error.code : 'CHAT_ATTACHMENT_DOWNLOAD_FAILED';
        markFailed(
          requestedVariant,
          code,
          partSizeFor(requestedVariant, recordedMimeFor(requestedVariant)),
        );
      }
      throw error;
    }
    // 不同请求变体可能被服务端解析到同一实际变体（如 original → preview）；在写入落盘前按
    // 实际变体加锁串行，避免并发写同一个 .part / 目标文件。
    return this.#withTargetLock(`${attachmentId}:${resolvedVariant}`, async () => {
      currentAttachment = this.getAttachment(attachmentId) ?? currentAttachment;
      const afterWait = this.#cachedDownloadResult(
        currentAttachment,
        attachmentId,
        requestedVariant,
      );
      if (afterWait !== null) return afterWait;
      const initial = getPresigned();
      if (initial === null) {
        throw new ChatStoreError('CHAT_ATTACHMENT_DOWNLOAD_FAILED', '缺少附件下载地址');
      }
      const activeVariant = resolvedVariant;
      const relPath =
        activeVariant === 'original'
          ? attachmentRelPathFor(now, attachmentId, currentAttachment.fileName)
          : attachmentVariantRelPathFor(now, attachmentId, activeVariant, '', initial.mime);
      const absolutePath = resolveAccountRelativePath(this.#paths.accountDir, relPath);
      const partPath = `${absolutePath}.part`;
      ensureDir0700(path.dirname(absolutePath));
      have = fileSize(partPath) ?? 0;
      if (have > initial.sizeBytes) {
        rmSync(partPath, { force: true });
        have = 0;
      }
      target = {
        resolvedVariant: activeVariant,
        relPath,
        absolutePath,
        partPath,
        expectedSize: initial.sizeBytes,
        expectedSha: initial.sha256 ?? '',
        mime: initial.mime,
        width: initial.variants?.[activeVariant]?.width ?? null,
        height: initial.variants?.[activeVariant]?.height ?? null,
      };
      const activeTarget = target;
      try {
        if (activeTarget.resolvedVariant === 'original') {
          this.transaction(() => {
            this.#requireDb()
              .prepare(
                "update attachments set local_status = 'downloading', downloaded_bytes = ?, local_error = null where attachment_id = ?",
              )
              .run(have, attachmentId);
          });
        } else {
          this.transaction(() => {
            this.#requireDb()
              .prepare(
                `insert into attachment_variants(attachment_id, variant, local_status, downloaded_bytes, created_at)
                 values (?, ?, 'downloading', ?, ?)
                 on conflict(attachment_id, variant) do update set
                   local_status = 'downloading', downloaded_bytes = excluded.downloaded_bytes, local_error = null`,
              )
              .run(attachmentId, activeTarget.resolvedVariant, have, now);
          });
        }
        const resumed = have > 0;

        for (let attempt = 0; attempt < 5; attempt += 1) {
          const before = getPresigned();
          if (
            before === null ||
            (parseTimeMs(before.expiresAt) ?? 0) - TOKEN_DOWNLOAD_URL_SKEW_MS <= this.#now()
          ) {
            await fetchPresigned();
          }
          const current = getPresigned();
          if (current === null) {
            throw new ChatStoreError('CHAT_ATTACHMENT_DOWNLOAD_FAILED', '缺少附件下载地址');
          }
          const headers: Record<string, string> = {};
          if (have > 0) headers.Range = `bytes=${have}-`;
          let response: Response;
          try {
            response = await fetchImpl(current.url, {
              method: 'GET',
              headers,
              ...(options.signal === undefined ? {} : { signal: options.signal }),
            });
          } catch (error) {
            throw new ChatStoreError('CHAT_ATTACHMENT_DOWNLOAD_FAILED', '附件下载请求失败', {
              cause: error,
            });
          }
          if (response.status === 403) {
            await response.body?.cancel().catch(() => undefined);
            presigned = null;
            continue;
          }
          if (response.status === 416 && have > 0) {
            rmSync(activeTarget.partPath, { force: true });
            have = 0;
            continue;
          }
          if (response.status === 206) {
            const contentRange = response.headers.get('content-range') ?? '';
            if (!contentRange.startsWith(`bytes ${have}-`)) {
              await response.body?.cancel().catch(() => undefined);
              rmSync(activeTarget.partPath, { force: true });
              have = 0;
              continue;
            }
          } else if (response.status === 200) {
            if (have > 0) {
              await response.body?.cancel().catch(() => undefined);
              rmSync(activeTarget.partPath, { force: true });
              have = 0;
              const retryWithRange = await fetchImpl(current.url, {
                method: 'GET',
                headers,
                ...(options.signal === undefined ? {} : { signal: options.signal }),
              });
              if (retryWithRange.status === 403) {
                presigned = null;
                continue;
              }
              if (retryWithRange.status !== 200) {
                await retryWithRange.body?.cancel().catch(() => undefined);
                throw new ChatStoreError(
                  'CHAT_ATTACHMENT_DOWNLOAD_FAILED',
                  `附件下载失败（HTTP ${retryWithRange.status}）`,
                  { status: retryWithRange.status },
                );
              }
              have = 0;
              response = retryWithRange;
            }
          } else {
            await response.body?.cancel().catch(() => undefined);
            throw new ChatStoreError(
              'CHAT_ATTACHMENT_DOWNLOAD_FAILED',
              `附件下载失败（HTTP ${response.status}）`,
              { status: response.status },
            );
          }
          const append = response.status === 206 && have > 0;
          if (!append) have = 0;
          const fd = openSync(activeTarget.partPath, append ? 'a' : 'w', 0o600);
          try {
            ensureFile0600(activeTarget.partPath);
            const reader = response.body?.getReader();
            if (reader === undefined) {
              const buffer = Buffer.from(await response.arrayBuffer());
              writeSync(fd, buffer);
              have += buffer.length;
            } else {
              for (;;) {
                const chunk = await reader.read();
                if (chunk.done) break;
                const value = chunk.value;
                const buffer = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
                writeSync(fd, buffer);
                have += buffer.length;
              }
            }
          } finally {
            closeSync(fd);
          }
          if (activeTarget.resolvedVariant === 'original') {
            this.transaction(() => {
              this.#requireDb()
                .prepare('update attachments set downloaded_bytes = ? where attachment_id = ?')
                .run(have, attachmentId);
            });
          } else {
            this.transaction(() => {
              this.#requireDb()
                .prepare(
                  'update attachment_variants set downloaded_bytes = ? where attachment_id = ? and variant = ?',
                )
                .run(have, attachmentId, activeTarget.resolvedVariant);
            });
          }
          if (have > activeTarget.expectedSize) {
            rmSync(activeTarget.partPath, { force: true });
            markFailed(activeTarget.resolvedVariant, 'CHAT_ATTACHMENT_SIZE_MISMATCH', 0);
            throw new ChatStoreError('CHAT_ATTACHMENT_SIZE_MISMATCH', '附件大小与元数据不一致');
          }
          if (have < activeTarget.expectedSize) {
            continue;
          }
          break;
        }

        if (have !== activeTarget.expectedSize) {
          markFailed(activeTarget.resolvedVariant, 'CHAT_ATTACHMENT_SIZE_MISMATCH', have);
          throw new ChatStoreError('CHAT_ATTACHMENT_SIZE_MISMATCH', '附件大小与元数据不一致');
        }
        if (activeTarget.expectedSha !== '') {
          const actualSha = sha256FileHex(activeTarget.partPath);
          if (actualSha.toLowerCase() !== activeTarget.expectedSha.toLowerCase()) {
            rmSync(activeTarget.partPath, { force: true });
            markFailed(activeTarget.resolvedVariant, 'CHAT_ATTACHMENT_HASH_MISMATCH', 0);
            throw new ChatStoreError('CHAT_ATTACHMENT_HASH_MISMATCH', '附件 sha256 校验失败');
          }
        }
        renameSync(activeTarget.partPath, activeTarget.absolutePath);
        ensureFile0600(activeTarget.absolutePath);
        if (activeTarget.resolvedVariant === 'original') {
          this.transaction(() => {
            this.#requireDb()
              .prepare(
                `update attachments set
                   local_status = 'ready',
                   local_rel_path = ?,
                   downloaded_bytes = ?,
                   size_bytes = ?,
                   sha256 = case when ? <> '' then ? else sha256 end,
                   last_access_at = ?,
                   local_error = null
                 where attachment_id = ?`,
              )
              .run(
                activeTarget.relPath,
                activeTarget.expectedSize,
                activeTarget.expectedSize,
                activeTarget.expectedSha,
                activeTarget.expectedSha,
                this.#now(),
                attachmentId,
              );
          });
        } else {
          this.transaction(() => {
            const db = this.#requireDb();
            db.prepare(
              `insert into attachment_variants(
                 attachment_id, variant, mime, size_bytes, width, height, sha256,
                 local_status, local_rel_path, downloaded_bytes, last_access_at, local_error, created_at
               ) values (?, ?, ?, ?, ?, ?, ?, 'ready', ?, ?, ?, null, ?)
               on conflict(attachment_id, variant) do update set
                 mime = excluded.mime,
                 size_bytes = excluded.size_bytes,
                 width = coalesce(excluded.width, attachment_variants.width),
                 height = coalesce(excluded.height, attachment_variants.height),
                 sha256 = coalesce(excluded.sha256, attachment_variants.sha256),
                 local_status = 'ready',
                 local_rel_path = excluded.local_rel_path,
                 downloaded_bytes = excluded.downloaded_bytes,
                 last_access_at = excluded.last_access_at,
                 local_error = null`,
            ).run(
              attachmentId,
              activeTarget.resolvedVariant,
              activeTarget.mime,
              activeTarget.expectedSize,
              activeTarget.width,
              activeTarget.height,
              activeTarget.expectedSha === '' ? null : activeTarget.expectedSha,
              activeTarget.relPath,
              activeTarget.expectedSize,
              this.#now(),
              now,
            );
          });
        }
        // 原图与缩略图 / 预览图变体都计入缓存上限，任一类别落盘后都执行淘汰。
        this.enforceAttachmentLimit();
        this.#afterWrite();
        return {
          attachmentId,
          localRelPath: activeTarget.relPath,
          absolutePath: activeTarget.absolutePath,
          sizeBytes: activeTarget.expectedSize,
          sha256: activeTarget.expectedSha,
          resumed,
          variant: requestedVariant,
          resolvedVariant: activeTarget.resolvedVariant,
          degraded,
          state,
        };
      } catch (error) {
        const failedTarget = getTarget();
        if (error instanceof ChatStoreError && error.code === 'CHAT_ATTACHMENT_UNAVAILABLE') {
          if (failedTarget !== null) rmSync(failedTarget.partPath, { force: true });
          throw error;
        }
        const apiError = asApiError(error);
        if (apiError?.status === 404 || apiError?.status === 403) {
          if (failedTarget !== null) rmSync(failedTarget.partPath, { force: true });
          markUnavailable(
            failedTarget?.resolvedVariant ?? resolvedVariant,
            apiError.code ?? 'ATTACHMENT_NOT_FOUND',
          );
          throw new ChatStoreError('CHAT_ATTACHMENT_UNAVAILABLE', '文件已失效', {
            status: apiError.status,
          });
        }
        const currentSize = failedTarget === null ? 0 : (fileSize(failedTarget.partPath) ?? 0);
        const code =
          error instanceof ChatStoreError ? error.code : 'CHAT_ATTACHMENT_DOWNLOAD_FAILED';
        if (code !== 'CHAT_ATTACHMENT_SIZE_MISMATCH' && code !== 'CHAT_ATTACHMENT_HASH_MISMATCH') {
          markFailed(failedTarget?.resolvedVariant ?? resolvedVariant, code, currentSize);
        }
        throw error;
      }
    });
  }

  #ensureVariantRow(
    attachmentId: string,
    variant: Exclude<AttachmentVariant, 'original'>,
    response: ImAttachmentDownloadUrl,
  ): void {
    const info = response.variants?.[variant];
    this.transaction(() => {
      this.#requireDb()
        .prepare(
          `insert into attachment_variants(
             attachment_id, variant, mime, size_bytes, width, height, sha256, created_at
           ) values (?, ?, ?, ?, ?, ?, ?, ?)
           on conflict(attachment_id, variant) do update set
             mime = coalesce(excluded.mime, attachment_variants.mime),
             size_bytes = coalesce(excluded.size_bytes, attachment_variants.size_bytes),
             width = coalesce(excluded.width, attachment_variants.width),
             height = coalesce(excluded.height, attachment_variants.height),
             sha256 = coalesce(excluded.sha256, attachment_variants.sha256)`,
        )
        .run(
          attachmentId,
          variant,
          info?.mime ?? response.mime,
          info?.sizeBytes ?? (response.variant === variant ? response.sizeBytes : null),
          info?.width ?? null,
          info?.height ?? null,
          info?.sha256 ?? (response.variant === variant ? response.sha256 : null),
          this.#now(),
        );
    });
  }

  // 标记失败不覆盖并发请求刚写好的 ready 状态：不同请求变体可能被服务端解析到同一
  // 实际变体，迟到的失败（例如预签名失败）不能把已落盘、已计入缓存的条目改成 failed。
  #markAttachmentUnavailable(attachmentId: string, code: string): void {
    this.transaction(() => {
      this.#requireDb()
        .prepare(
          "update attachments set local_status = 'failed', local_error = ?, local_rel_path = null, downloaded_bytes = 0 where attachment_id = ? and local_status <> 'ready'",
        )
        .run(code, attachmentId);
    });
    this.#afterWrite();
  }

  #markDownloadFailed(attachmentId: string, code: string, downloadedBytes: number): void {
    this.transaction(() => {
      this.#requireDb()
        .prepare(
          "update attachments set local_status = 'failed', local_error = ?, downloaded_bytes = ? where attachment_id = ? and local_status <> 'ready'",
        )
        .run(code, downloadedBytes, attachmentId);
    });
    this.#afterWrite();
  }

  #markVariantFailed(
    attachmentId: string,
    variant: AttachmentVariant,
    code: string,
    downloadedBytes: number,
  ): void {
    if (variant === 'original') {
      this.#markDownloadFailed(attachmentId, code, downloadedBytes);
      return;
    }
    this.transaction(() => {
      this.#requireDb()
        .prepare(
          `insert into attachment_variants(
             attachment_id, variant, local_status, downloaded_bytes, local_error, created_at
           ) values (?, ?, 'failed', ?, ?, ?)
           on conflict(attachment_id, variant) do update set
             local_status = 'failed', local_error = excluded.local_error,
             downloaded_bytes = excluded.downloaded_bytes, local_rel_path = null
           where attachment_variants.local_status <> 'ready'`,
        )
        .run(attachmentId, variant, downloadedBytes, code, this.#now());
    });
    this.#afterWrite();
  }

  /**
   * 换取附件短时效预签名 URL（不下载字节）：用于视频 / 语音等由渲染层直接播放流；
   * 同时把响应里的原图保留期 / 降级状态 / 变体元数据回写本地缓存。
   */
  async getAttachmentUrl(
    api: ChatApi,
    attachmentId: string,
    options: { variant?: AttachmentVariant; signal?: AbortSignal } = {},
  ): Promise<AttachmentUrlResult> {
    const requestedVariant = options.variant ?? 'original';
    const initial = this.getAttachment(attachmentId);
    if (initial === null) {
      throw new ChatStoreError('CHAT_ATTACHMENT_NOT_FOUND', '附件元数据不存在');
    }
    let fetched: ImAttachmentDownloadUrl;
    try {
      fetched = await api.downloadImAttachment(
        attachmentId,
        { variant: requestedVariant },
        options.signal,
      );
    } catch (error) {
      const apiError = asApiError(error);
      if (apiError?.status === 404 || apiError?.status === 403) {
        // 换取签名失败只报告不可用，不改动本地任何缓存状态：客户端本地缓存不因服务端
        // 临时 403/404（例如签名服务抖动 / 刚过保留期）被标记失效，已有文件仍可离线查看。
        throw new ChatStoreError('CHAT_ATTACHMENT_UNAVAILABLE', '文件已失效', {
          status: apiError.status,
        });
      }
      throw error;
    }
    this.#applyPresignMetadata(attachmentId, fetched);
    const refreshed = this.getAttachment(attachmentId) ?? initial;
    const resolvedVariant = asAttachmentVariant(fetched.variant) ?? requestedVariant;
    const variants: Partial<Record<AttachmentVariant, ImAttachmentVariantUrl>> = {};
    if (fetched.variants !== undefined) {
      for (const key of ['thumb', 'preview', 'original'] as const) {
        const item = fetched.variants[key];
        if (item === undefined) continue;
        variants[item.variant ?? key] = item;
      }
    }
    return {
      attachmentId,
      url: fetched.url,
      expiresAt: fetched.expiresAt,
      fileName: fetched.fileName,
      mime: fetched.mime,
      sizeBytes: fetched.sizeBytes,
      sha256: fetched.sha256 ?? '',
      variant: requestedVariant,
      resolvedVariant,
      mediaType: asMediaType(fetched.mediaType) ?? refreshed.mediaType,
      state:
        fetched.state ??
        (fetched.originalDeletedAt || refreshed.originalDeletedAt ? 'placeholder' : 'full'),
      degraded: fetched.degraded ?? resolvedVariant !== requestedVariant,
      originalExpiresAt: refreshed.originalExpiresAt,
      originalDeletedAt: refreshed.originalDeletedAt,
      variants,
    };
  }

  /**
   * LRU 淘汰：本地附件（原图 + 缩略图 / 预览图变体）总量超过上限时按 last_access_at 升序删文件
   * （保留元数据行，重置为 local_status='none'）；被 outbox 或 pending/sending/failed 消息
   * 引用的附件及其变体不淘汰。`evicted`：原图记 `attachmentId`，变体记 `attachmentId:variant`。
   */
  enforceAttachmentLimit(limitBytes = this.#attachmentLimitBytes): EvictResult {
    const db = this.#requireDb();
    type EvictEntry = {
      key: string;
      kind: 'original' | 'variant';
      attachmentId: string;
      variant: 'thumb' | 'preview' | null;
      sizeBytes: number;
      localRelPath: string | null;
      lastAccessAt: number | null;
    };
    const originalRows = db
      .prepare(
        `select attachment_id, size_bytes, local_rel_path, last_access_at
         from attachments
         where local_status = 'ready'`,
      )
      .all() as Array<{
      attachment_id: string;
      size_bytes: number;
      local_rel_path: string | null;
      last_access_at: number | null;
    }>;
    const variantRows = db
      .prepare(
        `select attachment_id, variant, coalesce(size_bytes, 0) as size_bytes, local_rel_path, last_access_at
         from attachment_variants
         where local_status = 'ready'`,
      )
      .all() as Array<{
      attachment_id: string;
      variant: 'thumb' | 'preview';
      size_bytes: number;
      local_rel_path: string | null;
      last_access_at: number | null;
    }>;
    const entries: EvictEntry[] = [
      ...originalRows.map((row) => ({
        key: `${row.attachment_id}\u0000original`,
        kind: 'original' as const,
        attachmentId: row.attachment_id,
        variant: null,
        sizeBytes: row.size_bytes,
        localRelPath: row.local_rel_path,
        lastAccessAt: row.last_access_at,
      })),
      ...variantRows.map((row) => ({
        key: `${row.attachment_id}\u0000${row.variant}`,
        kind: 'variant' as const,
        attachmentId: row.attachment_id,
        variant: row.variant,
        sizeBytes: row.size_bytes,
        localRelPath: row.local_rel_path,
        lastAccessAt: row.last_access_at,
      })),
    ].sort((a, b) => {
      const da = a.lastAccessAt ?? 0;
      const dbTime = b.lastAccessAt ?? 0;
      if (da !== dbTime) return da - dbTime;
      return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
    });
    const protectedIds = new Set<string>(
      (
        db
          .prepare(
            `select attachment_id from outbox where attachment_id is not null
             union
             select attachment_id from messages
             where status in ('pending','sending','failed') and attachment_id is not null`,
          )
          .all() as Array<{ attachment_id: string }>
      ).map((row) => row.attachment_id),
    );
    let total = entries.reduce((sum, entry) => sum + entry.sizeBytes, 0);
    const evicted: string[] = [];
    let freedBytes = 0;
    for (const entry of entries) {
      if (total <= limitBytes) break;
      if (protectedIds.has(entry.attachmentId)) continue;
      if (entry.localRelPath !== null) {
        try {
          const absolute = resolveAccountRelativePath(this.#paths.accountDir, entry.localRelPath);
          rmSync(absolute, { force: true });
        } catch {
          // 路径异常 / 文件已删：继续清理元数据。
        }
      }
      if (entry.kind === 'original') {
        db.prepare(
          `update attachments set local_status = 'none', local_rel_path = null,
             downloaded_bytes = 0, last_access_at = null, local_error = null
           where attachment_id = ?`,
        ).run(entry.attachmentId);
        evicted.push(entry.attachmentId);
      } else {
        db.prepare(
          `update attachment_variants set local_status = 'none', local_rel_path = null,
             downloaded_bytes = 0, last_access_at = null, local_error = null
           where attachment_id = ? and variant = ?`,
        ).run(entry.attachmentId, entry.variant);
        evicted.push(`${entry.attachmentId}:${entry.variant}`);
      }
      total -= entry.sizeBytes;
      freedBytes += entry.sizeBytes;
    }
    if (evicted.length > 0) this.#afterWrite();
    return { evicted, freedBytes };
  }

  /** 删除不再被 messages / outbox 引用的附件行与本机文件（含变体）；返回删除的附件数。 */
  #removeOrphanAttachments(attachmentIds: Iterable<string>): number {
    const db = this.#requireDb();
    let removedAttachments = 0;
    for (const attachmentId of attachmentIds) {
      const messageRefs = (
        db
          .prepare('select count(*) as n from messages where attachment_id = ?')
          .get(attachmentId) as {
          n: number;
        }
      ).n;
      const outboxRefs = (
        db
          .prepare('select count(*) as n from outbox where attachment_id = ?')
          .get(attachmentId) as {
          n: number;
        }
      ).n;
      if (messageRefs > 0 || outboxRefs > 0) continue;
      const row = db
        .prepare('select local_rel_path from attachments where attachment_id = ?')
        .get(attachmentId) as { local_rel_path: string | null } | undefined;
      const variantPaths = db
        .prepare(
          'select local_rel_path from attachment_variants where attachment_id = ? and local_rel_path is not null',
        )
        .all(attachmentId) as Array<{ local_rel_path: string | null }>;
      for (const relPath of [
        row?.local_rel_path ?? null,
        ...variantPaths.map((v) => v.local_rel_path),
      ]) {
        if (relPath === null) continue;
        try {
          rmSync(resolveAccountRelativePath(this.#paths.accountDir, relPath), { force: true });
        } catch {
          // 文件已不存在 / 路径异常忽略。
        }
      }
      db.prepare('delete from attachment_variants where attachment_id = ?').run(attachmentId);
      db.prepare('delete from attachments where attachment_id = ?').run(attachmentId);
      removedAttachments += 1;
    }
    return removedAttachments;
  }

  /**
   * 按会话 + seq 下界裁剪本地缓存（新成员 / 重新加入成员清理 `seq <= maxSeq` 的入群前历史）：
   * 删除对应消息、清理仅被这些消息引用的附件（含本机文件与衍生变体）。本地待发消息
   * （seq 为 null）保留。返回删除计数；重复调用幂等。
   */
  pruneMessagesUpToSeq(
    conversationId: string,
    maxSeq: number,
  ): { removedMessages: number; removedAttachments: number } {
    const db = this.#requireDb();
    const joinedSeq = this.#selfJoinedSeq(conversationId);
    // 只能裁剪入群前历史：下界夹到当前账号的 joinedSeq，避免误删可见消息。
    const boundary = Math.min(Math.floor(maxSeq), joinedSeq);
    if (!Number.isFinite(boundary) || boundary <= 0) {
      return { removedMessages: 0, removedAttachments: 0 };
    }
    const attachmentRows = db
      .prepare(
        `select distinct attachment_id from messages
         where conversation_id = ? and attachment_id is not null
           and seq is not null and seq <= ?`,
      )
      .all(conversationId, boundary) as Array<{ attachment_id: string }>;
    let removedMessages = 0;
    let removedAttachments = 0;
    this.transaction(() => {
      const changes = db
        .prepare('delete from messages where conversation_id = ? and seq is not null and seq <= ?')
        .run(conversationId, boundary);
      removedMessages = Number(changes.changes ?? 0);
      // 附件引用清理与 clearConversation 同口径：仍被其它消息 / outbox 引用的保留。
      removedAttachments = this.#removeOrphanAttachments(
        attachmentRows.map((row) => row.attachment_id),
      );
      if (removedMessages > 0) {
        this.#recomputeConversationLastMessage(db, conversationId, joinedSeq);
      }
    });
    if (removedMessages > 0 || removedAttachments > 0) this.#afterWrite();
    return { removedMessages, removedAttachments };
  }

  /**
   * 裁剪后按剩余可见消息（`seq > joinedSeq`）与本地待发消息（`seq` 为 null）重算会话最新
   * 消息指针：按时间取更新者（待发消息按 `created_at_client` 与插入序），无消息时置空。
   * 待发消息尚无服务端 messageId，指针落到待发消息时 `last_message_id` 为 null、
   * `last_message_at` 为待发消息的客户端时间。
   */
  #recomputeConversationLastMessage(
    db: SqliteDatabase,
    conversationId: string,
    joinedSeq: number,
  ): void {
    const latest = db
      .prepare(
        `select message_id, created_at_server from messages
         where conversation_id = ? and seq is not null and seq > ?
         order by seq desc limit 1`,
      )
      .get(conversationId, joinedSeq) as
      { message_id: string | null; created_at_server: number | null } | undefined;
    const newestPending = db
      .prepare(
        `select message_id, created_at_client from messages
         where conversation_id = ? and seq is null
         order by created_at_client desc, local_id desc limit 1`,
      )
      .get(conversationId) as
      { message_id: string | null; created_at_client: number | null } | undefined;
    const serverAt = latest?.created_at_server ?? null;
    const pendingAt = newestPending?.created_at_client ?? null;
    const pendingWins = pendingAt !== null && (serverAt === null || pendingAt > serverAt);
    const messageId = pendingWins
      ? (newestPending?.message_id ?? null)
      : (latest?.message_id ?? null);
    const messageAt = pendingWins ? pendingAt : serverAt;
    db.prepare(
      'update conversations set last_message_id = ?, last_message_at = ? where conversation_id = ?',
    ).run(messageId, messageAt, conversationId);
  }

  /** 清空某会话本地记录（消息、outbox、pending_actions 与仅属于该会话的附件文件）。 */
  clearConversation(conversationId: string): {
    removedMessages: number;
    removedAttachments: number;
  } {
    const db = this.#requireDb();
    const attachmentIds = new Set<string>();
    const attachmentRows = db
      .prepare(
        `select attachment_id from attachments where conversation_id = ?
         union
         select attachment_id from messages where conversation_id = ? and attachment_id is not null`,
      )
      .all(conversationId, conversationId) as Array<{ attachment_id: string }>;
    for (const row of attachmentRows) attachmentIds.add(row.attachment_id);
    let removedMessages = 0;
    let removedAttachments = 0;
    this.transaction(() => {
      const changes = db
        .prepare('delete from messages where conversation_id = ?')
        .run(conversationId);
      removedMessages = Number(changes.changes ?? 0);
      db.prepare('delete from outbox where conversation_id = ?').run(conversationId);
      db.prepare('delete from pending_actions where conversation_id = ?').run(conversationId);
      removedAttachments = this.#removeOrphanAttachments(attachmentIds);
      db.prepare(
        'update conversations set synced_seq = 0, last_message_id = null, updated_at = ? where conversation_id = ?',
      ).run(this.#now(), conversationId);
    });
    this.#afterWrite();
    return { removedMessages, removedAttachments };
  }

  // --- 统计（测试 / IPC 用量） ----------------------------------------------

  getUsage(): {
    dbBytes: number;
    walBytes: number;
    shmBytes: number;
    attachmentBytes: number;
    readyAttachmentBytes: number;
    conversationCount: number;
    messageCount: number;
    attachmentCount: number;
    pendingOutboxCount: number;
  } {
    const db = this.#requireDb();
    const sizeOf = (file: string): number => {
      try {
        return statSync(file).size;
      } catch {
        return 0;
      }
    };
    const count = (sql: string): number => {
      const row = db.prepare(sql).get() as { n: number } | undefined;
      return row?.n ?? 0;
    };
    const readyAttachmentBytes = count(
      `select coalesce(sum(size_bytes), 0) as n from (
         select size_bytes from attachments where local_status = 'ready'
         union all
         select coalesce(size_bytes, 0) as size_bytes from attachment_variants where local_status = 'ready'
       )`,
    );
    return {
      dbBytes: sizeOf(this.#paths.dbFile),
      walBytes: sizeOf(this.#paths.dbWalFile),
      shmBytes: sizeOf(this.#paths.dbShmFile),
      attachmentBytes: readyAttachmentBytes,
      readyAttachmentBytes,
      conversationCount: count('select count(*) as n from conversations'),
      messageCount: count('select count(*) as n from messages'),
      attachmentCount: count('select count(*) as n from attachments'),
      pendingOutboxCount: count('select count(*) as n from outbox'),
    };
  }

  /** 调试 / 测试：列出全部表名。 */
  listTables(): string[] {
    const rows = this.#requireDb()
      .prepare("select name from sqlite_master where type = 'table' order by name")
      .all() as Array<{ name: string }>;
    return rows.map((row) => row.name);
  }

  /** 备份当前加密库到 `chat.db.bak`（与迁移前备份同格式，同密钥加密）。 */
  backupEncryptedDatabase(): void {
    const db = this.#requireDb();
    try {
      db.pragma('wal_checkpoint(TRUNCATE)');
    } catch {
      // 尽力而为。
    }
    copyFileSync(this.#paths.dbFile, this.#paths.dbBackupFile);
    ensureFile0600(this.#paths.dbBackupFile);
  }
}

export { CHAT_MIGRATIONS };
