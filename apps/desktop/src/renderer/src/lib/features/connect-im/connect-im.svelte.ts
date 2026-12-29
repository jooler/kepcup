import type {
  AttachmentRecord,
  AttachmentUrlResult,
  AttachmentVariant,
  ConversationRecord,
  ImGroupMemberRole,
  ImUserSearchResult,
  ImUserSummary,
  MemberRecord,
  MessageRecord,
} from '@kepcup/chat-store';
import { SvelteMap, SvelteSet } from 'svelte/reactivity';
import { t } from '$lib/i18n';
import {
  getConnectAccountApi,
  parseConnectAccountError,
  type ConnectAccountUser,
} from '../connect-account/platform-connect-account';
import {
  getPlatformChatApi,
  parseChatError,
  readFileAsBase64,
  type ChatAttachmentContent,
  type PlatformChatApi,
} from './platform-chat';
import {
  MAX_VOICE_DURATION_MS,
  base64ToUint8Array,
  classifyFileForAttachment,
  isSupportedAttachmentFile,
  validateMediaLimits,
  variantKey,
  type MediaLimitError,
} from './connect-im-media';

export type ConnectImStatus = 'idle' | 'loading' | 'ready' | 'unauthenticated' | 'error';
export type ConnectImRealtimeStatus =
  'idle' | 'connecting' | 'connected' | 'disconnected' | 'unavailable';

export interface ConnectImUsage {
  dbBytes: number;
  walBytes: number;
  shmBytes: number;
  attachmentBytes: number;
  readyAttachmentBytes: number;
  conversationCount: number;
  messageCount: number;
  attachmentCount: number;
  pendingOutboxCount: number;
}

const POLL_INTERVAL_MS = 30_000;
const OUTBOX_RETRY_INTERVAL_MS = 2_000;
const ATTACHMENT_PROGRESS_INTERVAL_MS = 250;
const MESSAGE_PAGE_LIMIT = 60;

function emptyUsage(): ConnectImUsage {
  return {
    dbBytes: 0,
    walBytes: 0,
    shmBytes: 0,
    attachmentBytes: 0,
    readyAttachmentBytes: 0,
    conversationCount: 0,
    messageCount: 0,
    attachmentCount: 0,
    pendingOutboxCount: 0,
  };
}

/**
 * 阶段 2 步骤 7：Connect IM 聊天页状态（Svelte 5 runes）。
 * 全部数据读写经 preload 暴露的 `platform.chat.*`（主进程加密 SQLite + 附件目录），
 * 不在渲染层直连数据库或网络；实时仅用 Centrifugo 提示触发 `/im/sync` 拉取。
 */
export class ConnectImState {
  account = $state<ConnectAccountUser | null>(null);
  status = $state<ConnectImStatus>('idle');
  error = $state<string | null>(null);

  conversations = $state<ConversationRecord[]>([]);
  membersByConversation = $state<Record<string, MemberRecord[]>>({});
  previews = $state<Record<string, MessageRecord | null>>({});

  selectedConversationId = $state<string | null>(null);
  messages = $state<MessageRecord[]>([]);
  messagesHasMore = $state(false);
  loadingMessages = $state(false);

  syncing = $state(false);
  lastSyncError = $state<string | null>(null);
  online = $state(typeof navigator === 'undefined' ? true : navigator.onLine);
  realtimeStatus = $state<ConnectImRealtimeStatus>('idle');
  realtimeDetail = $state<string | null>(null);

  usage = $state<ConnectImUsage>(emptyUsage());
  sendingAttachment = $state(false);
  sendingVoice = $state(false);

  attachmentBusy = $state<Record<string, 'downloading' | 'reading' | null>>({});
  attachmentPreviews = $state<Record<string, string>>({});
  attachmentErrors = $state<Record<string, string | null>>({});

  /** 衍生变体（thumb / preview / original）预览与状态，key = `${attachmentId}:${variant}`。 */
  variantBusy = $state<Record<string, 'downloading' | 'reading' | null>>({});
  variantPreviews = $state<Record<string, string>>({});
  variantErrors = $state<Record<string, string | null>>({});

  #started = false;
  #disposed = false;
  /** 生命周期代号：每次 restart 递增；旧代次在 await 之后看到不一致即退出。 */
  #generation = 0;
  #chat: PlatformChatApi | null = null;
  #pollTimer: ReturnType<typeof setInterval> | null = null;
  #retryTimer: ReturnType<typeof setInterval> | null = null;
  #offSyncHint: (() => void) | null = null;
  #offRealtimeStatus: (() => void) | null = null;
  #listenersRegistered = false;
  #syncingPromise: Promise<void> | null = null;
  #syncQueued = false;
  #flushingOutbox = false;
  /** 上一轮 restart 的旧会话清理（停实时 / 退出本地库）：并发 restart 串行等待，避免新开库撞旧退出。 */
  #cleanup: Promise<void> = Promise.resolve();
  #detailRequested = new SvelteSet<string>();
  #imageRequested = new SvelteSet<string>();
  #variantRequested = new SvelteSet<string>();
  #progressTimers = new SvelteMap<string, ReturnType<typeof setInterval>>();

  get selfUserId(): string | null {
    return this.account?.userId ?? null;
  }

  get activeConversation(): ConversationRecord | null {
    if (this.selectedConversationId === null) return null;
    return (
      this.conversations.find((item) => item.conversationId === this.selectedConversationId) ?? null
    );
  }

  #errorText(error: unknown): string {
    const parsed = parseChatError(error);
    if (parsed.code === 'CHAT_KEY_MISSING')
      return '本地聊天库存在但找不到密钥，请清除本地聊天记录后重试';
    if (parsed.code === 'CHAT_KEYSTORE_UNAVAILABLE')
      return '系统安全存储不可用，无法打开本地聊天库';
    if (parsed.code === 'CHAT_DB_UNREADABLE') return '本地聊天库无法解密或已损坏';
    if (parsed.code === 'CHAT_NO_API') return '当前未连接 KepCup Connect 账号';
    if (parsed.code === 'IM_DISABLED') return 'IM 服务未开启';
    if (parsed.code === 'IM_BANNED') return '当前账号已被禁止使用 IM 发送';
    if (parsed.code === 'IM_MUTED') return '当前账号已被禁言';
    if (parsed.code === 'IM_RATE_LIMITED') return '操作过于频繁，请稍后再试';
    if (parsed.code === 'USER_NOT_FOUND') return '未找到该用户';
    if (parsed.code === 'CONVERSATION_NOT_FOUND') return '会话不存在';
    if (parsed.code === 'CONVERSATION_DISSOLVED') return '群聊已解散';
    if (parsed.code === 'NOT_CONVERSATION_MEMBER') return '你不是该会话成员';
    if (parsed.code === 'NOT_GROUP_ADMIN') return '需要群主或管理员权限';
    if (parsed.code === 'NOT_GROUP_OWNER') return '仅群主可以执行此操作';
    if (parsed.code === 'CONVERSATION_FULL') return '群成员已达上限';
    if (parsed.code === 'TARGET_RESTRICTED') return '目标用户已被限制，无法加入群聊';
    return parsed.message;
  }

  #isActive(generation: number): boolean {
    return generation === this.#generation && !this.#disposed;
  }

  async init(): Promise<void> {
    if (this.#started) return;
    this.#started = true;
    this.#disposed = false;
    const generation = this.#generation;
    const accountApi = getConnectAccountApi();
    const chat = getPlatformChatApi();
    if (accountApi === null || chat === null) {
      this.status = 'error';
      this.error = '当前环境不支持 KepCup Connect 聊天';
      this.#started = false;
      return;
    }
    this.#chat = chat;
    this.status = 'loading';
    this.error = null;
    try {
      const accountStatus = await accountApi.status();
      if (!this.#isActive(generation)) return;
      if (!accountStatus.authenticated) {
        this.account = null;
        this.status = 'unauthenticated';
        // 未登录不占住 started：用户在设置里登录后再次 init 可立即接管。
        this.#started = false;
        return;
      }
      this.account = accountStatus.user;
      await chat.open({ accountId: accountStatus.user.userId });
      if (!this.#isActive(generation)) return;
      this.#registerListeners(chat);
      this.#startTimers();
      await this.loadLocal();
      if (!this.#isActive(generation)) return;
      this.status = 'ready';
      void chat.realtimeStart().catch(() => undefined);
      await this.triggerSync();
    } catch (error) {
      if (!this.#isActive(generation)) return;
      const info = parseConnectAccountError(error);
      this.error = info.code === null ? this.#errorText(error) : info.message;
      this.status = 'error';
      this.#started = false;
    }
  }

  /**
   * 账号登录 / 退出后重建 Connect 状态：先释放旧会话（停实时、退出本地库），
   * 清空内存状态再按当前账号状态重新 init。
   */
  async restart(): Promise<void> {
    const generation = ++this.#generation;
    this.#disposed = true;
    this.#started = false;
    // 重置跨轮并发状态：旧代次在途的 sync / flush 不得阻塞或污染新账号的流程。
    this.#syncingPromise = null;
    this.#syncQueued = false;
    this.#flushingOutbox = false;
    this.#stopTimers();
    this.#unregisterListeners();
    const chat = this.#chat;
    this.#chat = null;
    const previousCleanup = this.#cleanup;
    const cleanup = (async (): Promise<void> => {
      await previousCleanup;
      if (chat === null) return;
      try {
        await chat.realtimeStop();
      } catch {
        // 旧会话已失效也不影响重建。
      }
      try {
        await chat.logout();
      } catch {
        // 同上。
      }
    })();
    this.#cleanup = cleanup.catch(() => undefined);
    await cleanup;
    // 期间有更新的 restart：本次已过期，不再重置状态或重新 init。
    if (generation !== this.#generation) return;
    this.#detailRequested.clear();
    this.#imageRequested.clear();
    for (const timer of this.#progressTimers.values()) clearInterval(timer);
    this.#progressTimers.clear();
    this.account = null;
    this.status = 'idle';
    this.error = null;
    this.conversations = [];
    this.membersByConversation = {};
    this.previews = {};
    this.selectedConversationId = null;
    this.messages = [];
    this.messagesHasMore = false;
    this.loadingMessages = false;
    this.syncing = false;
    this.lastSyncError = null;
    this.realtimeStatus = 'idle';
    this.realtimeDetail = null;
    this.usage = emptyUsage();
    this.sendingAttachment = false;
    this.attachmentBusy = {};
    this.attachmentPreviews = {};
    this.attachmentErrors = {};
    this.variantBusy = {};
    this.variantPreviews = {};
    this.variantErrors = {};
    this.#variantRequested.clear();
    this.sendingVoice = false;
    this.#syncingPromise = null;
    this.#syncQueued = false;
    this.#flushingOutbox = false;
    this.#disposed = false;
    await this.init();
  }

  #registerListeners(chat: PlatformChatApi): void {
    if (this.#listenersRegistered) return;
    this.#listenersRegistered = true;
    this.#offSyncHint = chat.onSyncHint(() => {
      void this.triggerSync();
    });
    this.#offRealtimeStatus = chat.onRealtimeStatus((payload) => {
      const next = payload.status;
      if (
        next === 'idle' ||
        next === 'connecting' ||
        next === 'connected' ||
        next === 'disconnected' ||
        next === 'unavailable'
      ) {
        this.realtimeStatus = next;
      } else {
        this.realtimeStatus = 'unavailable';
      }
      this.realtimeDetail = payload.detail;
      if (next === 'connected') void this.triggerSync();
    });
    if (typeof window !== 'undefined') {
      window.addEventListener('online', this.#onOnline);
      window.addEventListener('offline', this.#onOffline);
      window.addEventListener('focus', this.#onForeground);
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.#onVisibilityChange);
    }
  }

  #unregisterListeners(): void {
    if (!this.#listenersRegistered) return;
    this.#listenersRegistered = false;
    this.#offSyncHint?.();
    this.#offSyncHint = null;
    this.#offRealtimeStatus?.();
    this.#offRealtimeStatus = null;
    if (typeof window !== 'undefined') {
      window.removeEventListener('online', this.#onOnline);
      window.removeEventListener('offline', this.#onOffline);
      window.removeEventListener('focus', this.#onForeground);
    }
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.#onVisibilityChange);
    }
  }

  #onOnline = (): void => {
    this.online = true;
    void this.#resumeNow();
  };

  #onOffline = (): void => {
    this.online = false;
  };

  #onForeground = (): void => {
    if (this.status !== 'ready') return;
    void this.#resumeNow();
  };

  #onVisibilityChange = (): void => {
    if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
      this.#onForeground();
    }
  };

  async #resumeNow(): Promise<void> {
    await this.flushOutbox();
    await this.flushPendingActions();
    await this.triggerSync();
  }

  #startTimers(): void {
    this.#stopTimers();
    this.#pollTimer = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
      if (this.status !== 'ready') return;
      void this.triggerSync();
    }, POLL_INTERVAL_MS);
    this.#retryTimer = setInterval(() => {
      if (this.status !== 'ready') return;
      if (this.usage.pendingOutboxCount > 0) void this.flushOutbox();
    }, OUTBOX_RETRY_INTERVAL_MS);
  }

  #stopTimers(): void {
    if (this.#pollTimer !== null) clearInterval(this.#pollTimer);
    if (this.#retryTimer !== null) clearInterval(this.#retryTimer);
    this.#pollTimer = null;
    this.#retryTimer = null;
  }

  async loadLocal(): Promise<void> {
    const chat = this.#chat;
    if (chat === null || this.status === 'unauthenticated') return;
    const generation = this.#generation;
    try {
      const { conversations } = await chat.getConversations();
      if (generation !== this.#generation) return;
      const previews: Record<string, MessageRecord | null> = {};
      const members: Record<string, MemberRecord[]> = {};
      const merged: ConversationRecord[] = [];
      for (const conversation of conversations) {
        let current = conversation;
        try {
          const page = await chat.getMessages({
            conversationId: conversation.conversationId,
            limit: 1,
          });
          previews[conversation.conversationId] = page.items[page.items.length - 1] ?? null;
        } catch {
          previews[conversation.conversationId] = null;
        }
        try {
          const detail = await chat.getConversation({
            conversationId: conversation.conversationId,
          });
          let list = detail.members;
          if (detail.conversation !== null) current = detail.conversation;
          if (list.length === 0 && conversation.type === 'direct') {
            if (!this.#detailRequested.has(conversation.conversationId)) {
              const refreshed = await chat.refreshConversation({
                conversationId: conversation.conversationId,
              });
              list = refreshed.members;
              current = refreshed.conversation;
              this.#detailRequested.add(conversation.conversationId);
            }
          }
          members[conversation.conversationId] = list;
        } catch {
          members[conversation.conversationId] = members[conversation.conversationId] ?? [];
        }
        merged.push(current);
      }
      if (generation !== this.#generation) return;
      merged.sort((a, b) => (b.lastMessageAt ?? b.updatedAt) - (a.lastMessageAt ?? a.updatedAt));
      this.conversations = merged;
      this.previews = previews;
      this.membersByConversation = members;
      await this.refreshUsage();
    } catch (error) {
      if (generation !== this.#generation) return;
      this.lastSyncError = this.#errorText(error);
    }
  }

  async refreshUsage(): Promise<void> {
    const chat = this.#chat;
    if (chat === null) return;
    try {
      const usage = await chat.usage();
      this.usage = usage;
    } catch {
      // 统计失败不影响聊天主链路。
    }
  }

  async loadCurrentMessages(limit = MESSAGE_PAGE_LIMIT): Promise<void> {
    const chat = this.#chat;
    const conversationId = this.selectedConversationId;
    if (chat === null || conversationId === null) {
      this.messages = [];
      this.messagesHasMore = false;
      return;
    }
    this.loadingMessages = true;
    try {
      const page = await chat.getMessages({ conversationId, limit });
      if (this.selectedConversationId !== conversationId) return;
      this.messages = page.items;
      this.messagesHasMore = page.hasMore;
      for (const message of page.items) {
        if (message.attachment) this.#rememberAttachment(message.attachment);
      }
    } catch (error) {
      this.lastSyncError = this.#errorText(error);
    } finally {
      this.loadingMessages = false;
    }
  }

  async selectConversation(conversationId: string): Promise<void> {
    if (this.selectedConversationId !== conversationId) {
      this.selectedConversationId = conversationId;
      this.messages = [];
      this.messagesHasMore = false;
    }
    const chat = this.#chat;
    if (chat === null) return;
    try {
      await chat.syncConversation({ conversationId });
    } catch {
      // 离线时用本地缓存展示。
    }
    await this.loadCurrentMessages();
    await this.markSelectedRead();
  }

  async markSelectedRead(): Promise<void> {
    const chat = this.#chat;
    const conversation = this.activeConversation;
    if (chat === null || conversation === null) return;
    if (conversation.lastReadSeq >= conversation.lastSeq) return;
    try {
      const result = await chat.markRead({
        conversationId: conversation.conversationId,
        seq: conversation.lastSeq,
      });
      this.conversations = this.conversations.map((item) =>
        item.conversationId === conversation.conversationId
          ? {
              ...item,
              lastReadSeq: Math.max(item.lastReadSeq, result.lastReadSeq),
              unreadCount: Math.max(
                0,
                item.lastSeq - Math.max(item.lastReadSeq, result.lastReadSeq),
              ),
            }
          : item,
      );
      void chat.flushPendingActions().catch(() => undefined);
    } catch {
      // 已读上报失败进 pending_actions，稍后重试。
    }
  }

  async loadOlderMessages(): Promise<void> {
    const chat = this.#chat;
    const conversationId = this.selectedConversationId;
    if (chat === null || conversationId === null) return;
    const minSeq = this.messages.reduce<number | null>(
      (min, message) =>
        message.seq === null ? min : min === null ? message.seq : Math.min(min, message.seq),
      null,
    );
    if (minSeq === null) return;
    try {
      await chat.loadOlderMessages({ conversationId, beforeSeq: minSeq, limit: 50 });
      await this.loadCurrentMessages(Math.min(200, this.messages.length + 50));
    } catch (error) {
      this.lastSyncError = this.#errorText(error);
    }
  }

  async triggerSync(): Promise<void> {
    const chat = this.#chat;
    if (chat === null || this.status !== 'ready' || this.#disposed) return;
    if (this.#syncingPromise !== null) {
      this.#syncQueued = true;
      return this.#syncingPromise;
    }
    const generation = this.#generation;
    const run = (async (): Promise<void> => {
      do {
        this.#syncQueued = false;
        this.syncing = true;
        try {
          await chat.sync();
          if (generation !== this.#generation) return;
          this.lastSyncError = null;
          await this.loadLocal();
          if (generation !== this.#generation) return;
          if (this.selectedConversationId !== null) {
            await this.loadCurrentMessages();
            if (generation !== this.#generation) return;
            await this.markSelectedRead();
            if (generation !== this.#generation) return;
          }
          await this.flushPendingActions();
          if (generation !== this.#generation) return;
        } catch (error) {
          if (generation !== this.#generation) return;
          this.lastSyncError = this.#errorText(error);
        } finally {
          if (generation === this.#generation) this.syncing = false;
        }
      } while (this.#syncQueued && !this.#disposed && generation === this.#generation);
    })();
    this.#syncingPromise = run;
    try {
      await run;
    } finally {
      if (this.#syncingPromise === run) this.#syncingPromise = null;
    }
  }

  async flushOutbox(): Promise<void> {
    const chat = this.#chat;
    if (chat === null || this.status !== 'ready' || this.#flushingOutbox) return;
    this.#flushingOutbox = true;
    const generation = this.#generation;
    try {
      const result = await chat.flushOutbox();
      if (generation !== this.#generation) return;
      if (result.retried > 0) this.lastSyncError = t('connectIm.networkRetry');
      else if (result.sent > 0 || result.failed > 0) {
        if (this.lastSyncError === t('connectIm.networkRetry')) this.lastSyncError = null;
      }
      if (result.sent > 0 || result.failed > 0 || result.retried > 0) {
        await this.loadLocal();
        if (generation !== this.#generation) return;
        if (this.selectedConversationId !== null) {
          await this.loadCurrentMessages();
          if (generation !== this.#generation) return;
          await this.markSelectedRead();
          if (generation !== this.#generation) return;
        }
      }
      await this.refreshUsage();
    } catch (error) {
      if (generation !== this.#generation) return;
      this.lastSyncError = this.#errorText(error);
      await this.refreshUsage();
    } finally {
      if (generation === this.#generation) this.#flushingOutbox = false;
    }
  }

  async flushPendingActions(): Promise<void> {
    const chat = this.#chat;
    if (chat === null || this.status !== 'ready') return;
    try {
      const result = await chat.flushPendingActions();
      if (result.done > 0) {
        await this.loadLocal();
        if (this.selectedConversationId !== null) await this.loadCurrentMessages();
      }
    } catch {
      // 离线时保留 pending_actions 等下次重试。
    }
  }

  async sendText(text: string): Promise<void> {
    const chat = this.#chat;
    const conversationId = this.selectedConversationId;
    if (chat === null || conversationId === null) throw new Error('请选择会话');
    const trimmed = text.trim();
    if (trimmed === '') return;
    try {
      await chat.sendText({ conversationId, text: trimmed });
    } catch (error) {
      throw new Error(this.#errorText(error), { cause: error });
    }
    await this.loadCurrentMessages();
    await this.loadLocal();
    void this.flushOutbox();
  }

  #mediaLimitMessage(error: MediaLimitError): string {
    if (error === 'video-too-large') return t('connectIm.videoTooLarge');
    if (error === 'voice-too-large') return t('connectIm.voiceTooLarge');
    return t('connectIm.voiceTooLong');
  }

  async sendAttachment(file: File, caption = ''): Promise<void> {
    const chat = this.#chat;
    const conversationId = this.selectedConversationId;
    if (chat === null || conversationId === null) throw new Error('请选择会话');
    if (file.size === 0) throw new Error('文件为空');
    if (!isSupportedAttachmentFile(file)) {
      throw new Error(t('connectIm.unsupportedFileType'));
    }
    const kind = classifyFileForAttachment(file);
    const limitError = validateMediaLimits({ kind, sizeBytes: file.size });
    if (limitError !== null) throw new Error(this.#mediaLimitMessage(limitError));
    this.sendingAttachment = true;
    try {
      const bytesBase64 = await readFileAsBase64(file);
      await chat.sendAttachment({
        conversationId,
        fileName: file.name,
        messageType: kind,
        bytesBase64,
        ...(caption.trim() === '' ? {} : { caption: caption.trim() }),
      });
      await this.loadCurrentMessages();
      await this.loadLocal();
      void this.flushOutbox();
    } catch (error) {
      throw new Error(this.#errorText(error), { cause: error });
    } finally {
      this.sendingAttachment = false;
    }
  }

  /** 发送语音消息：WAV 附件 + durationMs（1–60000ms）+ 10MiB 上限校验。 */
  async sendVoice(blob: Blob, durationMs: number): Promise<void> {
    const chat = this.#chat;
    const conversationId = this.selectedConversationId;
    if (chat === null || conversationId === null) throw new Error('请选择会话');
    const limitError = validateMediaLimits({
      kind: 'voice',
      sizeBytes: blob.size,
      durationMs,
    });
    if (limitError !== null) throw new Error(this.#mediaLimitMessage(limitError));
    if (!Number.isFinite(durationMs) || durationMs < 1 || durationMs > MAX_VOICE_DURATION_MS) {
      throw new Error(t('connectIm.voiceTooLong'));
    }
    this.sendingVoice = true;
    try {
      const fileName = `voice-${Date.now()}.wav`;
      const file = new File([blob], fileName, { type: 'audio/wav' });
      const bytesBase64 = await readFileAsBase64(file);
      await chat.sendAttachment({
        conversationId,
        fileName,
        messageType: 'voice',
        bytesBase64,
        durationMs: Math.round(durationMs),
      });
      await this.loadCurrentMessages();
      await this.loadLocal();
      void this.flushOutbox();
    } catch (error) {
      throw new Error(this.#errorText(error), { cause: error });
    } finally {
      this.sendingVoice = false;
    }
  }

  async retryMessage(localId: string): Promise<void> {
    const chat = this.#chat;
    if (chat === null) return;
    try {
      await chat.retryMessage({ localId });
    } catch (error) {
      throw new Error(this.#errorText(error), { cause: error });
    }
    await this.loadCurrentMessages();
    await this.loadLocal();
    void this.flushOutbox();
  }

  async recallMessage(message: MessageRecord): Promise<{ dropped: number; retried: number }> {
    const chat = this.#chat;
    if (chat === null || message.messageId === null) throw new Error('无法撤回该消息');
    try {
      await chat.queuePendingAction({
        actionType: 'recall',
        conversationId: message.conversationId,
        payload: { messageId: message.messageId },
      });
      const result = await chat.flushPendingActions();
      await this.loadCurrentMessages();
      await this.loadLocal();
      return { dropped: result.dropped, retried: result.retried };
    } catch (error) {
      throw new Error(this.#errorText(error), { cause: error });
    }
  }

  async createDirect(targetUserId: string): Promise<string> {
    const chat = this.#chat;
    if (chat === null) throw new Error('当前未连接 KepCup Connect');
    const trimmed = targetUserId.trim();
    if (trimmed === '') throw new Error('请输入对方用户 ID');
    try {
      const created = await chat.createConversation({ type: 'direct', targetUserId: trimmed });
      try {
        await chat.refreshConversation({ conversationId: created.conversation.conversationId });
      } catch {
        // 成员信息稍后同步补全。
      }
      await this.loadLocal();
      await this.selectConversation(created.conversation.conversationId);
      return created.conversation.conversationId;
    } catch (error) {
      throw new Error(this.#errorText(error), { cause: error });
    }
  }

  async createGroup(title: string, memberUserIds: string[]): Promise<string> {
    const chat = this.#chat;
    if (chat === null) throw new Error('当前未连接 KepCup Connect');
    const trimmedTitle = title.trim();
    if (trimmedTitle === '') throw new Error('请输入群聊名称');
    try {
      const created = await chat.createConversation({
        type: 'group',
        title: trimmedTitle,
        memberUserIds,
      });
      try {
        await chat.refreshConversation({ conversationId: created.conversation.conversationId });
      } catch {
        // 成员信息稍后同步补全。
      }
      await this.loadLocal();
      await this.selectConversation(created.conversation.conversationId);
      return created.conversation.conversationId;
    } catch (error) {
      throw new Error(this.#errorText(error), { cause: error });
    }
  }

  /** 搜索可开聊用户（昵称 / 手机号；由服务端校验 2–32 字符与限流）。 */
  async searchUsers(query: string, cursor?: string): Promise<ImUserSearchResult> {
    const chat = this.#chat;
    if (chat === null) throw new Error('当前未连接 KepCup Connect');
    const q = query.trim();
    if (q === '') return { items: [], nextCursor: null };
    try {
      return await chat.searchImUsers({
        q,
        limit: 20,
        ...(cursor === undefined ? {} : { cursor }),
      });
    } catch (error) {
      throw new Error(this.#errorText(error), { cause: error });
    }
  }

  /** 按精确 userId 查询用户公开名片。 */
  async getUserProfile(userId: string): Promise<ImUserSummary> {
    const chat = this.#chat;
    if (chat === null) throw new Error('当前未连接 KepCup Connect');
    const trimmed = userId.trim();
    if (trimmed === '') throw new Error('请输入用户 ID');
    try {
      const result = await chat.getImUserProfile({ userId: trimmed });
      return result.user;
    } catch (error) {
      throw new Error(this.#errorText(error), { cause: error });
    }
  }

  async #afterConversationMutation(conversationId: string): Promise<void> {
    await this.loadLocal();
    if (this.selectedConversationId === conversationId) {
      await this.loadCurrentMessages();
    }
    // 群变更会在服务端写 system 消息（成员/角色/群名公告），拉一次增量同步把新消息拉回来。
    void this.triggerSync();
  }

  /** 修改群聊信息（标题 / 头像 / 公告；群公告传空串表示清空）。 */
  async updateGroupInfo(
    conversationId: string,
    patch: { title?: string; announcement?: string; avatarUrl?: string },
  ): Promise<void> {
    const chat = this.#chat;
    if (chat === null) throw new Error('当前未连接 KepCup Connect');
    const body: { title?: string; announcement?: string; avatarUrl?: string } = {};
    if (patch.title !== undefined) {
      const title = patch.title.trim();
      const titleLength = Array.from(title).length;
      if (titleLength === 0 || titleLength > 64) throw new Error('群聊名称需为 1–64 个字符');
      body.title = title;
    }
    if (patch.announcement !== undefined) {
      const announcement = patch.announcement.trim();
      if (Array.from(announcement).length > 500) throw new Error('群公告不能超过 500 个字符');
      body.announcement = announcement;
    }
    if (patch.avatarUrl !== undefined) {
      const avatarUrl = patch.avatarUrl.trim();
      if (Array.from(avatarUrl).length > 1024) throw new Error('群头像地址不能超过 1024 个字符');
      body.avatarUrl = avatarUrl;
    }
    if (Object.keys(body).length === 0) return;
    try {
      await chat.updateConversation({ conversationId, ...body });
    } catch (error) {
      throw new Error(this.#errorText(error), { cause: error });
    }
    await this.#afterConversationMutation(conversationId);
  }

  async addGroupMembers(conversationId: string, userIds: readonly string[]): Promise<void> {
    const chat = this.#chat;
    if (chat === null) throw new Error('当前未连接 KepCup Connect');
    const unique: string[] = [];
    for (const raw of userIds) {
      const id = raw.trim();
      if (id !== '' && !unique.includes(id)) unique.push(id);
    }
    if (unique.length === 0) throw new Error('请选择要邀请的成员');
    try {
      await chat.addConversationMembers({ conversationId, userIds: unique });
    } catch (error) {
      throw new Error(this.#errorText(error), { cause: error });
    }
    await this.#afterConversationMutation(conversationId);
  }

  async removeGroupMember(conversationId: string, userId: string): Promise<void> {
    if (userId === this.selfUserId) {
      await this.leaveGroup(conversationId);
      return;
    }
    const chat = this.#chat;
    if (chat === null) throw new Error('当前未连接 KepCup Connect');
    try {
      await chat.removeConversationMember({ conversationId, userId });
    } catch (error) {
      throw new Error(this.#errorText(error), { cause: error });
    }
    await this.#afterConversationMutation(conversationId);
  }

  async setMemberRole(
    conversationId: string,
    userId: string,
    role: ImGroupMemberRole,
  ): Promise<void> {
    const chat = this.#chat;
    if (chat === null) throw new Error('当前未连接 KepCup Connect');
    try {
      await chat.updateConversationMemberRole({ conversationId, userId, role });
    } catch (error) {
      throw new Error(this.#errorText(error), { cause: error });
    }
    await this.#afterConversationMutation(conversationId);
  }

  async transferGroupOwner(conversationId: string, userId: string): Promise<void> {
    await this.setMemberRole(conversationId, userId, 'owner');
  }

  async leaveGroup(conversationId: string): Promise<void> {
    const chat = this.#chat;
    if (chat === null) throw new Error('当前未连接 KepCup Connect');
    try {
      await chat.leaveConversation({ conversationId });
    } catch (error) {
      throw new Error(this.#errorText(error), { cause: error });
    }
    if (this.selectedConversationId === conversationId) {
      this.selectedConversationId = null;
      this.messages = [];
      this.messagesHasMore = false;
    }
    await this.loadLocal();
    void this.triggerSync();
  }

  findAttachment(attachmentId: string): AttachmentRecord | null {
    for (const message of this.messages) {
      if (message.attachmentId === attachmentId && message.attachment) return message.attachment;
      if (
        message.attachment &&
        message.attachment.attachmentId === attachmentId &&
        message.attachment
      ) {
        return message.attachment;
      }
    }
    for (const preview of Object.values(this.previews)) {
      if (preview?.attachment && preview.attachment.attachmentId === attachmentId) {
        return preview.attachment;
      }
    }
    return null;
  }

  #rememberAttachment(attachment: AttachmentRecord): void {
    this.messages = this.messages.map((message) =>
      message.attachment && message.attachment.attachmentId === attachment.attachmentId
        ? { ...message, attachment }
        : message,
    );
  }

  #applyAttachmentRecord(attachment: AttachmentRecord): void {
    this.messages = this.messages.map((message) =>
      message.attachment && message.attachment.attachmentId === attachment.attachmentId
        ? { ...message, attachment }
        : message,
    );
  }

  async loadAttachmentPreview(attachmentId: string): Promise<void> {
    const chat = this.#chat;
    if (chat === null) return;
    if (this.attachmentPreviews[attachmentId] !== undefined) return;
    if (this.attachmentBusy[attachmentId] === 'reading') return;
    const attachment = this.findAttachment(attachmentId);
    if (attachment === null || attachment.localStatus !== 'ready') return;
    if (!attachment.mime.startsWith('image/')) return;
    this.attachmentBusy = { ...this.attachmentBusy, [attachmentId]: 'reading' };
    try {
      const content: ChatAttachmentContent = await chat.readAttachment({ attachmentId });
      this.attachmentPreviews = {
        ...this.attachmentPreviews,
        [attachmentId]: `data:${content.mime || attachment.mime};base64,${content.dataBase64}`,
      };
    } catch (error) {
      this.attachmentErrors = {
        ...this.attachmentErrors,
        [attachmentId]: this.#errorText(error),
      };
    } finally {
      this.attachmentBusy = { ...this.attachmentBusy, [attachmentId]: null };
    }
  }

  async ensureImage(attachmentId: string): Promise<void> {
    const attachment = this.findAttachment(attachmentId);
    if (attachment === null) return;
    if (attachment.localStatus === 'ready') {
      await this.loadAttachmentPreview(attachmentId);
      return;
    }
    if (attachment.localStatus !== 'none') return;
    if (this.#imageRequested.has(attachmentId)) return;
    this.#imageRequested.add(attachmentId);
    await this.downloadAttachment(attachmentId);
  }

  async downloadAttachment(attachmentId: string): Promise<void> {
    const chat = this.#chat;
    if (chat === null) return;
    if (this.attachmentBusy[attachmentId] === 'downloading') return;
    this.attachmentBusy = { ...this.attachmentBusy, [attachmentId]: 'downloading' };
    this.attachmentErrors = { ...this.attachmentErrors, [attachmentId]: null };
    if (!this.#progressTimers.has(attachmentId)) {
      const timer = setInterval(() => {
        void chat
          .getAttachment({ attachmentId })
          .then(({ attachment }) => {
            if (attachment !== null) this.#applyAttachmentRecord(attachment);
          })
          .catch(() => undefined);
      }, ATTACHMENT_PROGRESS_INTERVAL_MS);
      this.#progressTimers.set(attachmentId, timer);
    }
    try {
      await chat.downloadAttachment({ attachmentId });
      const { attachment } = await chat.getAttachment({ attachmentId });
      if (attachment !== null) {
        this.#applyAttachmentRecord(attachment);
        if (attachment.mime.startsWith('image/')) {
          await this.loadAttachmentPreview(attachmentId);
        }
      }
    } catch (error) {
      const info = parseChatError(error);
      this.attachmentErrors = {
        ...this.attachmentErrors,
        [attachmentId]:
          info.code === 'CHAT_ATTACHMENT_UNAVAILABLE' ? '文件已失效' : this.#errorText(error),
      };
      try {
        const { attachment } = await chat.getAttachment({ attachmentId });
        if (attachment !== null) this.#applyAttachmentRecord(attachment);
      } catch {
        // 忽略。
      }
    } finally {
      const timer = this.#progressTimers.get(attachmentId);
      if (timer !== undefined) clearInterval(timer);
      this.#progressTimers.delete(attachmentId);
      this.attachmentBusy = { ...this.attachmentBusy, [attachmentId]: null };
    }
  }

  async openAttachment(attachmentId: string): Promise<void> {
    const chat = this.#chat;
    if (chat === null) return;
    const attachment = this.findAttachment(attachmentId);
    if (attachment === null) return;
    if (attachment.localStatus !== 'ready') {
      await this.downloadAttachment(attachmentId);
    }
    const local = await chat.getAttachmentLocalPath({ attachmentId });
    if (local === null) return;
    const openPath = (window as unknown as { kepcup?: { openPath?: (p: string) => Promise<void> } })
      .kepcup?.openPath;
    if (typeof openPath === 'function') await openPath(local.absolutePath);
  }

  async revealAttachment(attachmentId: string): Promise<void> {
    const chat = this.#chat;
    if (chat === null) return;
    const local = await chat.getAttachmentLocalPath({ attachmentId });
    if (local === null) return;
    const show = (
      window as unknown as { kepcup?: { showItemInFolder?: (p: string) => Promise<void> } }
    ).kepcup?.showItemInFolder;
    if (typeof show === 'function') await show(local.absolutePath);
  }

  /** 加载衍生变体预览（thumb / preview / original）：未缓存则下载变体再读本地 base64。 */
  async ensureVariantPreview(
    attachmentId: string,
    variant: AttachmentVariant,
    options: { force?: boolean } = {},
  ): Promise<void> {
    const key = variantKey(attachmentId, variant);
    if (this.variantPreviews[key] !== undefined) return;
    if ((this.variantBusy[key] ?? null) !== null) return;
    if (options.force !== true && this.#variantRequested.has(key)) return;
    this.#variantRequested.add(key);
    const chat = this.#chat;
    if (chat === null) {
      this.#variantRequested.delete(key);
      return;
    }
    const attachment = this.findAttachment(attachmentId);
    if (attachment === null) {
      this.#variantRequested.delete(key);
      return;
    }
    this.variantBusy = { ...this.variantBusy, [key]: 'downloading' };
    this.variantErrors = { ...this.variantErrors, [key]: null };
    try {
      const result = await chat.downloadAttachment({ attachmentId, variant });
      const resolved: AttachmentVariant = result.resolvedVariant ?? variant;
      const got = await chat.getAttachment({ attachmentId });
      if (got.attachment !== null) this.#applyAttachmentRecord(got.attachment);
      this.variantBusy = { ...this.variantBusy, [key]: 'reading' };
      const content: ChatAttachmentContent = await chat.readAttachment({
        attachmentId,
        variant: resolved,
      });
      this.variantPreviews = {
        ...this.variantPreviews,
        [key]: `data:${content.mime || attachment.mime};base64,${content.dataBase64}`,
      };
      this.variantErrors = { ...this.variantErrors, [key]: null };
    } catch (error) {
      const info = parseChatError(error);
      this.variantErrors = {
        ...this.variantErrors,
        [key]:
          info.code === 'CHAT_ATTACHMENT_UNAVAILABLE'
            ? t('connectIm.attachmentUnavailable')
            : this.#errorText(error),
      };
      this.#variantRequested.delete(key);
      try {
        const got = await chat.getAttachment({ attachmentId });
        if (got.attachment !== null) this.#applyAttachmentRecord(got.attachment);
      } catch {
        // 忽略刷新失败。
      }
    } finally {
      this.variantBusy = { ...this.variantBusy, [key]: null };
    }
  }

  async retryVariantPreview(attachmentId: string, variant: AttachmentVariant): Promise<void> {
    const key = variantKey(attachmentId, variant);
    this.variantErrors = { ...this.variantErrors, [key]: null };
    this.#variantRequested.delete(key);
    await this.ensureVariantPreview(attachmentId, variant, { force: true });
  }

  /** 读取本地已缓存附件为 Blob URL（本地语音离线播放；不触发网络，由调用方 revoke）。 */
  async readLocalMediaBlobUrl(
    attachmentId: string,
    variant: AttachmentVariant = 'original',
  ): Promise<{ url: string; mime: string } | null> {
    const chat = this.#chat;
    if (chat === null) return null;
    try {
      const content = await chat.readAttachment({ attachmentId, variant });
      const mime = content.mime || 'application/octet-stream';
      const bytes = base64ToUint8Array(content.dataBase64);
      const url = URL.createObjectURL(new Blob([bytes], { type: mime }));
      return { url, mime };
    } catch {
      return null;
    }
  }

  /** 换取短时效预签名 URL（视频 / 语音播放用；不下载字节，不落库 URL）。 */
  async resolveAttachmentUrl(
    attachmentId: string,
    variant: AttachmentVariant = 'original',
  ): Promise<AttachmentUrlResult> {
    const chat = this.#chat;
    if (chat === null) throw new Error('当前未连接 KepCup Connect');
    try {
      const result = await chat.getAttachmentUrl({ attachmentId, variant });
      try {
        const got = await chat.getAttachment({ attachmentId });
        if (got.attachment !== null) this.#applyAttachmentRecord(got.attachment);
      } catch {
        // 元数据刷新失败不影响播放结果。
      }
      return result;
    } catch (error) {
      throw new Error(this.#errorText(error), { cause: error });
    }
  }

  async clearLocalData(): Promise<void> {
    const chat = this.#chat;
    const accountId = this.account?.userId;
    if (chat === null || accountId === undefined) return;
    await chat.clearLocalData({ accountId });
    this.conversations = [];
    this.membersByConversation = {};
    this.previews = {};
    this.selectedConversationId = null;
    this.messages = [];
    this.messagesHasMore = false;
    this.attachmentPreviews = {};
    this.attachmentErrors = {};
    this.attachmentBusy = {};
    this.variantBusy = {};
    this.variantPreviews = {};
    this.variantErrors = {};
    this.#imageRequested.clear();
    this.#detailRequested.clear();
    this.#variantRequested.clear();
    this.usage = emptyUsage();
    await chat.open({ accountId });
    await this.loadLocal();
    await this.triggerSync();
    void chat.realtimeStart().catch(() => undefined);
  }
}

export const connectIm = new ConnectImState();
