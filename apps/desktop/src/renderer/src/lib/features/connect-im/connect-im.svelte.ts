import type {
  AttachmentRecord,
  AttachmentUrlResult,
  AttachmentVariant,
  ConversationRecord,
  ImGroupMemberRole,
  ImMessageSearchResult,
  ImUserSearchResult,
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
import { resetConnectAccountScopedState } from './connect-account-reset';
import { sidebarHidden } from '$lib/features/sidebar/sidebar-hidden.svelte';
import { connectEntryKey } from '$lib/features/sidebar/sidebar-hidden';
import {
  increasedSelfJoinedSeq,
  isOwnMessage,
  memberSetChanged,
  selfJoinedSeq,
  visibleMessagesForMember,
} from './connect-im-format';
import { OfficialPluginReviewNotice } from './connect-im-official-plugin-notice';
import {
  applyMessageToConversation,
  applyMessagesToPreviews,
  isSameMessage,
  mergeMessages,
  reuseConversationList,
  reuseMemberList,
  reusePreviews,
  sameMessageRecord,
  withInFlightStatus,
} from './connect-im-messages';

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
/** 跳转定位时按 seq 前后各拉取的消息条数（窗口共 2×limit+1 条）。 */
const MESSAGE_AROUND_LIMIT = 30;
/** 搜索命中跳转后的短暂高亮时长（ms）。 */
const HIGHLIGHT_DURATION_MS = 4_000;
/** 会话详情补拉时扫描的最近消息窗口：系统消息之后可能紧跟普通消息，不能只看最后一条。 */
const SYSTEM_PREVIEW_WINDOW = 20;
/** 水位之后的增量扫描：每页条数（getMessages 上限 200）与单次 loadLocal 最多扫描页数。 */
const SYSTEM_SCAN_PAGE_LIMIT = 100;
const SYSTEM_SCAN_MAX_PAGES = 10;
/** resync / 首次同步后补扫官方会话新消息：每页条数与单会话最多扫描页数。 */
const OFFICIAL_NOTICE_SCAN_PAGE_LIMIT = 100;
const OFFICIAL_NOTICE_SCAN_MAX_PAGES = 5;

function isSystemMessage(message: MessageRecord): boolean {
  return message.senderType === 'system' || message.messageType === 'system';
}

/** 最近消息窗口内最新一条系统消息的 localId（窗口内没有则 null）。 */
function latestSystemMessageId(items: MessageRecord[]): string | null {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const message = items[index]!;
    if (isSystemMessage(message)) return message.localId;
  }
  return null;
}

/** 过滤入群前历史后，是否还存在更早的可见消息（最早可见 seq 仍大于 joinedSeq+1）。 */
function hasVisibleOlderMessages(visible: readonly MessageRecord[], joinedSeq: number): boolean {
  let minSeq: number | null = null;
  for (const message of visible) {
    if (message.seq === null) continue;
    if (minSeq === null || message.seq < minSeq) minSeq = message.seq;
  }
  if (minSeq === null) return false;
  return minSeq > joinedSeq + 1;
}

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
  /** Connect 聊天页是否挂载着（只有页面真正展示时才上报已读，离开页面期间收到的消息保留未读）。 */
  viewActive = $state(false);
  /** 文档是否可见 / 窗口是否聚焦：聊天页开着但应用在后台 / 失焦时同样不算正在查看。 */
  documentVisible = $state(true);
  windowFocused = $state(true);
  messages = $state<MessageRecord[]>([]);
  messagesHasMore = $state(false);
  loadingMessages = $state(false);

  syncing = $state(false);
  lastSyncError = $state<string | null>(null);
  /** 每次同步成功自增：供依赖同步结果的外部状态（好友请求 / 角标）刷新。 */
  syncRevision = $state(0);
  /** 账号资料（昵称 / 头像）更新后自增：供通讯录等缓存静默重拉。 */
  profileRevision = $state(0);
  online = $state(typeof navigator === 'undefined' ? true : navigator.onLine);
  realtimeStatus = $state<ConnectImRealtimeStatus>('idle');
  realtimeDetail = $state<string | null>(null);

  usage = $state<ConnectImUsage>(emptyUsage());
  sendingAttachment = $state(false);
  sendingVoice = $state(false);

  /** 旧 preload / 主进程未重启时缺阶段 C 新增方法：探测后只隐藏 / 禁用相关入口。 */
  searchUsersAvailable = $state(false);
  groupManagementAvailable = $state(false);
  /** 自我会话（Saved Messages）：旧 preload 缺方法时隐藏 / 提示重启。 */
  selfConversationAvailable = $state(false);
  /** 真人消息内容搜索（服务端 searchImMessages）：旧 preload 缺方法时隐藏消息命中。 */
  searchMessagesAvailable = $state(false);
  /** 跳转定位命中的消息：短暂高亮的 messageId（几秒后淡出）。 */
  highlightMessageId = $state<string | null>(null);
  /**
   * 搜索跳转定位后的游离窗口锚点（命中消息 seq）：非 null 时同步 / 轮询触发的重载
   * 不覆盖当前消息窗口与高亮；返回最新或切换会话时清位。
   */
  jumpWindowSeq = $state<number | null>(null);

  get messagesDetached(): boolean {
    return this.jumpWindowSeq !== null;
  }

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
  /** flushOutbox 单飞期间又被触发：当前轮结束后补跑一次（不依赖定时器）。 */
  #flushQueued = false;
  /** 上一轮 restart 的旧会话清理（停实时 / 退出本地库）：并发 restart 串行等待，避免新开库撞旧退出。 */
  #cleanup: Promise<void> = Promise.resolve();
  /** 正在清理中的 restart：期间并发调用的 init 等它完成由该 restart 统一重新 init，不抢先开库。 */
  #restartPending: Promise<void> | null = null;
  /** 旧代次 init 发起的 chat.open 尚未落地：restart 清理先等它完成再 logout，避免 open 晚到重新开库。 */
  #openInFlight: Promise<void> | null = null;
  /** 会话详情（成员 / 名片）补拉状态：在途去重 + 本代次已成功补拉（失败可重试）。 */
  #detailInFlight = new SvelteSet<string>();
  #detailAttempted = new SvelteSet<string>();
  /** 每个会话已处理的最新系统消息 localId：变化时失效并重拉详情（刷新失败不提交水位）。 */
  #lastSystemPreview = new SvelteMap<string, string>();
  /** 会话详情成功刷新的单调代次：loadLocal 提交旧快照时据此避免覆盖刚拉到的新数据。 */
  #detailRevision = new SvelteMap<string, number>();
  /** 已扫描过系统消息窗口的会话 lastSeq：未变化时只取 1 条预览，不重复拉 20 条窗口。 */
  #lastScannedSeq = new SvelteMap<string, number>();
  /** 官方「插件审核通过」通知 → 市场 / 「我的插件」刷新（同一消息只触发一次）。 */
  readonly #officialPluginNotice = new OfficialPluginReviewNotice();
  /** 消息加载序号：只允许最新一次 loadCurrentMessages 写回结果（避免旧响应 / 刷新详情覆盖在途更早页加载）。 */
  #messagesLoadSeq = 0;
  #highlightTimer: ReturnType<typeof setTimeout> | null = null;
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
    if (parsed.code === 'CHAT_KEY_MISSING') return t('connectIm.errKeyMissing');
    if (parsed.code === 'CHAT_KEYSTORE_UNAVAILABLE') return t('connectIm.errKeystoreUnavailable');
    if (parsed.code === 'CHAT_DB_UNREADABLE') return t('connectIm.errDbUnreadable');
    if (parsed.code === 'CHAT_NO_API') return t('connectIm.errNoApi');
    if (parsed.code === 'CHAT_NOT_OPEN') return t('connectIm.errChatNotOpen');
    if (parsed.code === 'IM_DISABLED') return t('connectIm.errImDisabled');
    if (parsed.code === 'IM_BANNED') return t('connectIm.errImBanned');
    if (parsed.code === 'IM_MUTED') return t('connectIm.errImMuted');
    if (parsed.code === 'IM_RATE_LIMITED') return t('connectIm.errRateLimited');
    if (parsed.code === 'IM_QUOTA_EXCEEDED') return t('connectIm.errImQuotaExceeded');
    if (parsed.code === 'ATTACHMENT_QUOTA_EXCEEDED')
      return t('connectIm.errAttachmentQuotaExceeded');
    if (parsed.code === 'IM_GROUP_DISABLED') return t('connectIm.errImGroupDisabled');
    if (parsed.code === 'USER_NOT_FOUND') return t('connectIm.errUserNotFound');
    if (parsed.code === 'CONVERSATION_NOT_FOUND') return t('connectIm.errConversationNotFound');
    if (parsed.code === 'CONVERSATION_DISSOLVED') return t('connectIm.errConversationDissolved');
    if (parsed.code === 'NOT_CONVERSATION_MEMBER') return t('connectIm.errNotMember');
    if (parsed.code === 'NOT_GROUP_ADMIN') return t('connectIm.errNotGroupAdmin');
    if (parsed.code === 'NOT_GROUP_OWNER') return t('connectIm.errNotGroupOwner');
    if (parsed.code === 'CONVERSATION_FULL') return t('connectIm.errConversationFull');
    if (parsed.code === 'TARGET_RESTRICTED') return t('connectIm.errTargetRestricted');
    return parsed.message;
  }

  /**
   * 应用最新账号资料（设置 → KepCup Connect 更新昵称 / 头像后调用，以及面板打开时重读 /me）：
   * 更新 `account`，并同步改写内存与本地库中的「本人」成员快照，左栏自我会话条目、
   * 对话标题 / 群成员列表、全局搜索与通讯录随 `profileRevision` 立即刷新。
   * 账号不一致（已切号）时忽略；身份切换仍走 `restart()`。
   */
  applyAccountProfile(user: ConnectAccountUser): void {
    const previous = this.account;
    if (previous === null) {
      this.account = user;
      return;
    }
    if (previous.userId !== user.userId) return;
    this.account = { ...previous, ...user };
    if (previous.displayName === user.displayName && previous.avatarUrl === user.avatarUrl) return;
    this.profileRevision += 1;
    this.#applySelfProfileToMembers(user);
    void this.#persistSelfProfile(this.account);
  }

  #applySelfProfileToMembers(user: ConnectAccountUser): void {
    const entries = Object.entries(this.membersByConversation);
    if (entries.length === 0) return;
    let changed = false;
    const next: Record<string, MemberRecord[]> = {};
    for (const [conversationId, list] of entries) {
      next[conversationId] = list.map((member) => {
        if (member.userId !== user.userId) return member;
        if (member.displayName === user.displayName && member.avatarUrl === user.avatarUrl) {
          return member;
        }
        changed = true;
        return { ...member, displayName: user.displayName, avatarUrl: user.avatarUrl };
      });
    }
    if (changed) this.membersByConversation = next;
  }

  /** 本地缓存里「本人」成员快照可能过期：通过账号资料覆盖（服务端详情刷新成功时不走这里）。 */
  #withSelfProfile(list: readonly MemberRecord[]): MemberRecord[] {
    const account = this.account;
    if (account === null) return [...list];
    return list.map((member) =>
      member.userId === account.userId
        ? { ...member, displayName: account.displayName, avatarUrl: account.avatarUrl }
        : member,
    );
  }

  async #persistSelfProfile(user: ConnectAccountUser): Promise<void> {
    const chat = this.#chat ?? getPlatformChatApi();
    if (chat === null || typeof chat.updateSelfProfile !== 'function') return;
    try {
      await chat.updateSelfProfile({ displayName: user.displayName, avatarUrl: user.avatarUrl });
    } catch {
      // 旧 preload 缺方法 / 本地库尚未打开：内存态与账号资料已更新，下次 init 再校准。
    }
  }

  #applyCapabilities(chat: PlatformChatApi | null): void {
    this.searchUsersAvailable = typeof chat?.searchImUsers === 'function';
    this.searchMessagesAvailable = typeof chat?.searchImMessages === 'function';
    this.selfConversationAvailable = typeof chat?.getOrCreateSelfConversation === 'function';
    this.groupManagementAvailable =
      chat !== null &&
      typeof chat.updateConversation === 'function' &&
      typeof chat.addConversationMembers === 'function' &&
      typeof chat.removeConversationMember === 'function' &&
      typeof chat.updateConversationMemberRole === 'function' &&
      typeof chat.leaveConversation === 'function';
  }

  #requireGroupCapability(
    method:
      | 'updateConversation'
      | 'addConversationMembers'
      | 'removeConversationMember'
      | 'updateConversationMemberRole'
      | 'leaveConversation',
  ): void {
    const chat = this.#chat;
    if (chat === null) throw new Error(t('connectIm.notConnected'));
    if (typeof chat[method] !== 'function') {
      throw new Error(t('connectIm.featureUnavailableRestart'));
    }
  }

  #isActive(generation: number): boolean {
    return generation === this.#generation && !this.#disposed;
  }

  /** 清除跳转高亮并取消淡出定时器。 */
  #clearHighlight(): void {
    if (this.#highlightTimer !== null) {
      clearTimeout(this.#highlightTimer);
      this.#highlightTimer = null;
    }
    if (this.highlightMessageId !== null) this.highlightMessageId = null;
  }

  /** 短暂高亮目标消息（约 4s 后自动淡出，与数字员工对话的高亮时长一致）。 */
  #setHighlight(messageId: string): void {
    if (this.#highlightTimer !== null) clearTimeout(this.#highlightTimer);
    this.highlightMessageId = messageId;
    this.#highlightTimer = setTimeout(() => {
      this.#highlightTimer = null;
      if (this.highlightMessageId === messageId) this.highlightMessageId = null;
    }, HIGHLIGHT_DURATION_MS);
  }

  async init(): Promise<void> {
    if (this.#started) return;
    if (this.#restartPending !== null) {
      // 旧会话清理（restart）仍在进行：等它完成后由该 restart 负责重置并重新 init，
      // 这里不抢先 open（避免与旧 logout 交错，也避免被 restart 重置回 idle 后卡死）。
      await this.#restartPending;
      return;
    }
    this.#started = true;
    this.#disposed = false;
    const generation = this.#generation;
    const accountApi = getConnectAccountApi();
    const chat = getPlatformChatApi();
    if (accountApi === null || chat === null) {
      this.status = 'error';
      this.error = t('connectIm.environmentUnsupported');
      this.#started = false;
      return;
    }
    this.#chat = chat;
    this.#applyCapabilities(chat);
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
      // 初始化期间设置面板可能已用更新的 /me 结果调用 applyAccountProfile：同账号时以它为准。
      const resolvedAccount =
        this.account !== null && this.account.userId === accountStatus.user.userId
          ? this.account
          : accountStatus.user;
      this.account = resolvedAccount;
      const openPromise = chat.open({ accountId: resolvedAccount.userId });
      const trackedOpen = openPromise.then(
        () => undefined,
        () => undefined,
      );
      this.#openInFlight = trackedOpen;
      try {
        await openPromise;
      } finally {
        if (this.#openInFlight === trackedOpen) this.#openInFlight = null;
      }
      if (!this.#isActive(generation)) return;
      // 用 /me 的最新资料校准本地成员快照（换终端 / 重启后也能丢掉旧昵称与头像）。
      await this.#persistSelfProfile(resolvedAccount);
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
    // 登录 / 登出 / 切账号：先把账号级的外部状态（通讯录、好友请求）复位回可预载态，
    // 避免旧账号的 ready 缓存被当成新账号数据（切号后预载被跳过、登出后计数仍显示）。
    resetConnectAccountScopedState();
    const generation = ++this.#generation;
    this.#disposed = true;
    this.#started = false;
    // 重置跨轮并发状态：旧代次在途的 sync / flush 不得阻塞或污染新账号的流程。
    this.#syncingPromise = null;
    this.#syncQueued = false;
    this.#flushingOutbox = false;
    this.#flushQueued = false;
    this.#stopTimers();
    this.#unregisterListeners();
    const chat = this.#chat;
    this.#chat = null;
    this.#applyCapabilities(null);
    const previousCleanup = this.#cleanup;
    const cleanup = (async (): Promise<void> => {
      await previousCleanup;
      if (chat === null) return;
      // 旧代次 init 的 chat.open 若尚未落地：等它完成再 logout，否则 open 晚到会把刚退出的库重新打开。
      const openInFlight = this.#openInFlight;
      if (openInFlight !== null) {
        try {
          await openInFlight;
        } catch {
          // open 失败由旧 init 的 catch 收尾，这里继续清理。
        }
      }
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
    const pending = this.#cleanup;
    this.#restartPending = pending;
    await cleanup;
    if (this.#restartPending === pending) this.#restartPending = null;
    // 期间有更新的 restart：本次已过期，不再重置状态或重新 init。
    if (generation !== this.#generation) return;
    this.#detailInFlight.clear();
    this.#detailAttempted.clear();
    this.#lastSystemPreview.clear();
    this.#detailRevision.clear();
    this.#lastScannedSeq.clear();
    this.#officialPluginNotice.reset();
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
    this.viewActive = false;
    this.messages = [];
    this.messagesHasMore = false;
    this.loadingMessages = false;
    this.jumpWindowSeq = null;
    this.#clearHighlight();
    this.#messagesLoadSeq += 1;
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
    this.#flushQueued = false;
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
    this.#syncWindowFocusState();
    if (typeof window !== 'undefined') {
      window.addEventListener('online', this.#onOnline);
      window.addEventListener('offline', this.#onOffline);
      window.addEventListener('focus', this.#onForeground);
      window.addEventListener('blur', this.#onBlur);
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
      window.removeEventListener('blur', this.#onBlur);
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

  #syncWindowFocusState(): void {
    if (typeof document === 'undefined') {
      this.documentVisible = true;
      this.windowFocused = true;
      return;
    }
    this.documentVisible = document.visibilityState !== 'hidden';
    const focused = typeof document.hasFocus === 'function' ? document.hasFocus() : true;
    this.windowFocused = this.documentVisible && focused;
  }

  #onBlur = (): void => {
    this.windowFocused = false;
  };

  #onForeground = (): void => {
    this.documentVisible = typeof document === 'undefined' || document.visibilityState !== 'hidden';
    this.windowFocused = true;
    if (this.status !== 'ready') return;
    // 回到窗口时当前正开着的会话视为已看到最新消息：立即标已读并同步。
    void this.markSelectedRead();
    void this.#resumeNow();
  };

  #onVisibilityChange = (): void => {
    this.#syncWindowFocusState();
    if (this.documentVisible && this.windowFocused) {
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
      const capturedRevisions: Record<string, number> = {};
      const merged: ConversationRecord[] = [];
      let reloadSelectedMessages = false;
      for (const conversation of conversations) {
        const conversationId = conversation.conversationId;
        let current = conversation;
        let preview: MessageRecord | null = null;
        const beforeMembers = this.membersByConversation[conversationId] ?? [];
        const capturedRevision = this.#detailRevision.get(conversationId) ?? 0;
        capturedRevisions[conversationId] = capturedRevision;
        const lastSeq = conversation.lastSeq;
        const previousScannedSeq = this.#lastScannedSeq.get(conversationId);
        const needsSystemScan = previousScannedSeq !== lastSeq;
        // 预览每次只取 1 条（含本地 pending 消息）；系统消息增量另按水位扫描。
        try {
          const page = await chat.getMessages({ conversationId, limit: 1 });
          if (generation !== this.#generation) return;
          preview = page.items[page.items.length - 1] ?? null;
        } catch {
          preview = null;
        }
        let latestSystemId: string | null = null;
        let scanOk = false;
        let scannedThrough: number | null = null;
        if (needsSystemScan) {
          try {
            if (previousScannedSeq === undefined || lastSeq < previousScannedSeq) {
              // 首次加载（或水位回退 / resync 后）：只看最近窗口，保持既有口径。
              const scan = await chat.getMessages({
                conversationId,
                limit: SYSTEM_PREVIEW_WINDOW,
              });
              if (generation !== this.#generation) return;
              latestSystemId = latestSystemMessageId(scan.items);
              scannedThrough = lastSeq;
              scanOk = true;
            } else if (lastSeq > previousScannedSeq) {
              // 水位之后的全部增量：分页扫完，新增超过窗口也不会漏掉系统消息。
              let cursor = previousScannedSeq;
              for (let pageIndex = 0; pageIndex < SYSTEM_SCAN_MAX_PAGES; pageIndex += 1) {
                const scan = await chat.getMessages({
                  conversationId,
                  afterSeq: cursor,
                  limit: SYSTEM_SCAN_PAGE_LIMIT,
                });
                if (generation !== this.#generation) return;
                scanOk = true;
                let maxSeq = cursor;
                for (const item of scan.items) {
                  if (item.seq === null || item.seq <= cursor) continue;
                  if (isSystemMessage(item)) latestSystemId = item.localId;
                  if (item.seq > maxSeq) maxSeq = item.seq;
                }
                // 本地还没有更新的消息（同步缺口）：保留原水位，下次再续扫。
                if (maxSeq <= cursor) break;
                cursor = maxSeq;
                scannedThrough = cursor;
                if (!scan.hasMore || cursor >= lastSeq) break;
              }
            }
          } catch {
            scanOk = false;
            latestSystemId = null;
            scannedThrough = null;
          }
        }
        let list: MemberRecord[] = [];
        try {
          const detail = await chat.getConversation({ conversationId });
          if (generation !== this.#generation) return;
          if (detail.conversation !== null) current = detail.conversation;
          list = detail.members ?? [];
        } catch {
          list = this.membersByConversation[conversationId] ?? [];
        }
        // 群成员 / 单聊对端名片只在 getConversation 里返回（会话列表与增量事件不含 members）：
        // 本地缺成员时补拉一次；最近窗口出现未处理过的系统消息（成员 / 角色 / 群名变更）时失效重拉。
        const hasNewSystemMessage =
          latestSystemId !== null && this.#lastSystemPreview.get(conversationId) !== latestSystemId;
        const active = current.status === 'active';
        const needsDetailRefresh =
          active &&
          (list.length === 0 ? !this.#detailAttempted.has(conversationId) : hasNewSystemMessage);
        let detailRefreshOk = false;
        if (needsDetailRefresh && !this.#detailInFlight.has(conversationId)) {
          this.#detailInFlight.add(conversationId);
          try {
            const refreshed = await chat.refreshConversation({ conversationId });
            if (generation !== this.#generation) return;
            list = refreshed.members ?? list;
            if (refreshed.conversation !== null && refreshed.conversation !== undefined) {
              current = refreshed.conversation;
            }
            this.#detailAttempted.add(conversationId);
            // 刷新成功后才提交系统消息水位：失败时下次 loadLocal 继续重试。
            if (latestSystemId !== null) {
              this.#lastSystemPreview.set(conversationId, latestSystemId);
            }
            const ownRevision = (this.#detailRevision.get(conversationId) ?? 0) + 1;
            this.#detailRevision.set(conversationId, ownRevision);
            capturedRevisions[conversationId] = ownRevision;
            detailRefreshOk = true;
          } catch {
            // 拉取失败不标记已尝试、也不提交系统消息水位：后续同步 / 轮询继续重试。
          } finally {
            if (generation === this.#generation) this.#detailInFlight.delete(conversationId);
          }
        }
        // 本人 joinedSeq 增大（重新入群 / 首次拿到入群水位）：裁剪本地 seq <= joinedSeq 的
        // 旧缓存并重取预览；store 读取路径同样按下界兜底。否则过滤可能读到入群前消息的预览。
        const increasedJoinedSeq = increasedSelfJoinedSeq(beforeMembers, list, this.selfUserId);
        if (increasedJoinedSeq !== null) {
          await this.#pruneLocalMessages(conversationId, increasedJoinedSeq);
          if (generation !== this.#generation) return;
          try {
            const fresh = await chat.getMessages({ conversationId, limit: 1 });
            if (generation !== this.#generation) return;
            preview = fresh.items[fresh.items.length - 1] ?? null;
          } catch {
            preview = null;
          }
          if (this.selectedConversationId === conversationId) reloadSelectedMessages = true;
        }
        // 旧 preload 缺 pruneMessages 时读取仍可能带回入群前消息：预览按下界过滤。
        const previewJoinedSeq = selfJoinedSeq(list, this.selfUserId);
        if (
          preview !== null &&
          previewJoinedSeq !== null &&
          preview.seq !== null &&
          preview.seq <= previewJoinedSeq
        ) {
          preview = null;
        }
        previews[conversationId] = preview;
        // 本会话详情刷新失败 / 被在途请求跳过时不提交扫描水位（下次重试）；
        // 非活跃会话出现新系统消息时也不推进水位，恢复 active 后无新消息也能补拉详情。
        const canCommitScan =
          needsSystemScan &&
          scanOk &&
          scannedThrough !== null &&
          (!needsDetailRefresh || detailRefreshOk) &&
          !(hasNewSystemMessage && !active);
        if (canCommitScan && scannedThrough !== null) {
          this.#lastScannedSeq.set(conversationId, scannedThrough);
        }
        members[conversationId] = detailRefreshOk ? list : this.#withSelfProfile(list);
        merged.push(current);
      }
      if (generation !== this.#generation) return;
      // 已删除的会话不再保留补拉 / 系统消息水位等簿记。
      const liveIds = conversations.map((item) => item.conversationId);
      for (const id of [...this.#detailAttempted]) {
        if (!liveIds.includes(id)) this.#detailAttempted.delete(id);
      }
      for (const id of [...this.#lastSystemPreview.keys()]) {
        if (!liveIds.includes(id)) this.#lastSystemPreview.delete(id);
      }
      for (const id of [...this.#detailRevision.keys()]) {
        if (!liveIds.includes(id)) this.#detailRevision.delete(id);
      }
      for (const id of [...this.#lastScannedSeq.keys()]) {
        if (!liveIds.includes(id)) this.#lastScannedSeq.delete(id);
      }
      merged.sort((a, b) => (b.lastMessageAt ?? b.updatedAt) - (a.lastMessageAt ?? a.updatedAt));
      // 本次加载期间 refreshConversationDetail 拉到过新详情（代次变化）时，不用旧快照覆盖它。
      const previousMembers = this.membersByConversation;
      const previousConversations = this.conversations;
      this.conversations = reuseConversationList(
        previousConversations,
        merged.map((item) => {
          const id = item.conversationId;
          if ((this.#detailRevision.get(id) ?? 0) !== (capturedRevisions[id] ?? 0)) {
            return previousConversations.find((existing) => existing.conversationId === id) ?? item;
          }
          return item;
        }),
      );
      this.previews = reusePreviews(this.previews, previews);
      const nextMembers: Record<string, MemberRecord[]> = {};
      for (const [id, value] of Object.entries(members)) {
        const currentRevision = this.#detailRevision.get(id) ?? 0;
        const resolved =
          currentRevision !== (capturedRevisions[id] ?? 0) ? (previousMembers[id] ?? value) : value;
        nextMembers[id] = reuseMemberList(previousMembers[id], resolved);
      }
      const sameMembers =
        Object.keys(nextMembers).length === Object.keys(previousMembers).length &&
        Object.keys(nextMembers).every((id) => nextMembers[id] === previousMembers[id]);
      this.membersByConversation = sameMembers ? previousMembers : nextMembers;
      if (reloadSelectedMessages && this.selectedConversationId !== null) {
        // 本人 joinedSeq 增大、旧缓存被裁剪：退出游离窗口并重载最新消息。
        this.jumpWindowSeq = null;
        await this.loadCurrentMessages();
        if (generation !== this.#generation) return;
      }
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

  /** 清理本地缓存中 seq <= maxSeq 的消息（含仅被它们引用的附件）；旧 preload 缺方法时跳过。 */
  async #pruneLocalMessages(conversationId: string, maxSeq: number): Promise<void> {
    const chat = this.#chat;
    if (chat === null || typeof chat.pruneMessages !== 'function') return;
    try {
      await chat.pruneMessages({ conversationId, maxSeq });
    } catch {
      // 清理失败不阻断读取：本地库读取路径仍按 joined_seq 加下界兜底，下次同步再清。
    }
  }

  async loadCurrentMessages(
    limit?: number,
    options: { preserveJumpWindow?: boolean; keepJumpWindowOnError?: boolean } = {},
  ): Promise<void> {
    const chat = this.#chat;
    const conversationId = this.selectedConversationId;
    // 搜索跳转后的游离窗口：同步 / 轮询触发的重载不覆盖当前消息窗口与高亮。
    if (
      options.preserveJumpWindow === true &&
      conversationId !== null &&
      this.jumpWindowSeq !== null
    ) {
      return;
    }
    // 发送后退出游离窗口回最新：仅在本次加载成功后清除游离位与高亮，
    // 失败（网络错误等）保留游离态与当前窗口，等下次同步 / 重试。
    const deferJumpClear = options.keepJumpWindowOnError === true && this.jumpWindowSeq !== null;
    if (!deferJumpClear) {
      this.jumpWindowSeq = null;
      this.#clearHighlight();
    }
    if (chat === null || conversationId === null) {
      if (deferJumpClear) {
        this.jumpWindowSeq = null;
        this.#clearHighlight();
      }
      this.#messagesLoadSeq += 1;
      this.messages = [];
      this.messagesHasMore = false;
      this.loadingMessages = false;
      return;
    }
    const generation = this.#generation;
    const seq = ++this.#messagesLoadSeq;
    // 未显式指定时保留已加载条数：同步 / 刷新详情等重载不丢弃用户已加载的更早历史。
    const pageLimit = limit ?? Math.min(200, Math.max(MESSAGE_PAGE_LIMIT, this.messages.length));
    this.loadingMessages = true;
    try {
      const page = await chat.getMessages({ conversationId, limit: pageLimit });
      if (!this.#isActive(generation)) return;
      if (this.selectedConversationId !== conversationId || seq !== this.#messagesLoadSeq) return;
      // 新拉入的群成员只能看到入群后（seq > joinedSeq）的新消息：本地缓存里的旧历史也过滤掉。
      const joinedSeq = selfJoinedSeq(
        this.membersByConversation[conversationId] ?? [],
        this.selfUserId,
      );
      const visible = visibleMessagesForMember(page.items, joinedSeq);
      // 在途读取期间可能有乐观插入 / 增量回执写入内存：与内存合并而非直接覆盖，
      // 保留更新的内存条目（发送中 / 已确认 / 新收到的消息），不回退状态也不丢新消息；
      // 早于本次窗口下界的旧内存消息由 mergeMessages 丢弃。
      const memory = visibleMessagesForMember(
        this.messages.filter((message) => message.conversationId === conversationId),
        joinedSeq,
      );
      const pageMaxSeq = visible.reduce<number | null>(
        (max, message) =>
          message.seq === null ? max : max === null ? message.seq : Math.max(max, message.seq),
        null,
      );
      // 页面覆盖的 seq 范围以本次读取为准：内存里只有待发（seq=null）、页面之后的新消息
      // 或页面内已存在消息的更新才并入，避免把旧快照里的过期条目当新消息插入。
      // 空页（pageMaxSeq === null，会话消息被清空 / 裁剪）只保留待发消息，不复活旧服务端消息。
      const memoryToMerge = memory.filter((message) => {
        if (message.seq === null) return true;
        if (pageMaxSeq === null) return false;
        if (message.seq > pageMaxSeq) return true;
        return visible.some((item) => isSameMessage(item, message));
      });
      const merged = mergeMessages(visible, memoryToMerge);
      if (deferJumpClear) {
        this.jumpWindowSeq = null;
        this.#clearHighlight();
      }
      this.messages = merged;
      this.messagesHasMore =
        joinedSeq === null
          ? page.hasMore
          : page.hasMore && hasVisibleOlderMessages(merged, joinedSeq);
      for (const message of merged) {
        if (message.attachment) this.#rememberAttachment(message.attachment);
      }
    } catch (error) {
      if (!this.#isActive(generation)) return;
      if (this.selectedConversationId !== conversationId || seq !== this.#messagesLoadSeq) return;
      this.lastSyncError = this.#errorText(error);
    } finally {
      if (this.#isActive(generation) && seq === this.#messagesLoadSeq) {
        this.loadingMessages = false;
      }
    }
  }

  /**
   * 清掉当前选中的会话（从对话列表移除正在查看的会话时调用）：选中与消息缓存
   * 复位，重新进入 Connect 页时 `resumeViewing` 不会把已移除的会话再拉回来。
   * 不删任何数据：本地聊天库里的会话与消息原样保留。
   */
  clearSelectedConversation(conversationId?: string): void {
    if (this.selectedConversationId === null) return;
    if (conversationId !== undefined && this.selectedConversationId !== conversationId) return;
    this.selectedConversationId = null;
    this.jumpWindowSeq = null;
    this.#clearHighlight();
    this.#messagesLoadSeq += 1;
    this.messages = [];
    this.messagesHasMore = false;
    this.loadingMessages = false;
  }

  async selectConversation(conversationId: string): Promise<void> {
    // 打开会话 = 恢复它：此前若被「从对话列表移除」（左栏纯隐藏），清掉隐藏键让
    // 它回到左栏（数据一直在本地聊天库，不删任何东西）。
    sidebarHidden.show(connectEntryKey(conversationId));
    this.jumpWindowSeq = null;
    this.#clearHighlight();
    if (this.selectedConversationId !== conversationId) {
      this.selectedConversationId = conversationId;
      this.#messagesLoadSeq += 1;
      this.messages = [];
      this.messagesHasMore = false;
      this.loadingMessages = false;
    }
    const chat = this.#chat;
    if (chat === null) return;
    // 打开会话会拉一次该会话最新消息：记下本地 seq 水位，只把本次新增的官方审核通过消息交给通知。
    const beforeLastSeq =
      this.conversations.find((item) => item.conversationId === conversationId)?.lastSeq ?? 0;
    try {
      await chat.syncConversation({ conversationId });
    } catch {
      // 离线时用本地缓存展示。
    }
    await this.loadCurrentMessages();
    await this.markSelectedRead();
    const conversation = this.activeConversation;
    if (conversation !== null && conversation.type === 'official') {
      const fresh = this.messages.filter(
        (message) => message.seq !== null && message.seq > beforeLastSeq,
      );
      void this.#officialPluginNotice.handleMessages(fresh);
    }
    if (
      conversation !== null &&
      conversation.type === 'group' &&
      conversation.status === 'active' &&
      this.groupManagementAvailable
    ) {
      void this.refreshConversationDetail(conversationId);
    }
  }

  /**
   * 主动刷新单个会话详情（成员昵称 / 角色 / 群信息）：打开群管理面板或选中群聊时调用。
   * 失败保留本地缓存不弹错，后续同步仍会按缺成员 / 新系统消息补拉。
   * 仅在成员集合或本人 joinedSeq 变化时重载消息，避免丢弃已加载的更早页；
   * 本人 joinedSeq 增大时先裁剪本地旧缓存（含仅被旧消息引用的附件）。
   */
  async refreshConversationDetail(conversationId: string): Promise<boolean> {
    const chat = this.#chat;
    if (chat === null || this.#detailInFlight.has(conversationId)) return false;
    const generation = this.#generation;
    this.#detailInFlight.add(conversationId);
    try {
      const beforeMembers = this.membersByConversation[conversationId] ?? [];
      const resolved = await chat.refreshConversation({ conversationId });
      if (generation !== this.#generation || this.#disposed) return false;
      const nextMembers = resolved.members ?? [];
      this.#detailAttempted.add(conversationId);
      this.#detailRevision.set(conversationId, (this.#detailRevision.get(conversationId) ?? 0) + 1);
      const refreshed = resolved.conversation as ConversationRecord | null | undefined;
      if (refreshed !== null && refreshed !== undefined) {
        this.conversations = this.conversations.map((item) =>
          item.conversationId === conversationId ? refreshed : item,
        );
      }
      this.membersByConversation = {
        ...this.membersByConversation,
        [conversationId]: nextMembers,
      };
      const increasedJoinedSeq = increasedSelfJoinedSeq(
        beforeMembers,
        nextMembers,
        this.selfUserId,
      );
      if (increasedJoinedSeq !== null) {
        await this.#pruneLocalMessages(conversationId, increasedJoinedSeq);
        if (generation !== this.#generation || this.#disposed) return false;
      }
      const membersChanged = memberSetChanged(beforeMembers, nextMembers);
      if (
        this.selectedConversationId === conversationId &&
        (increasedJoinedSeq !== null || membersChanged)
      ) {
        // 入群水位变大：旧历史已不可见，退出游离窗口并重载最新；仅成员变化时保留游离窗口。
        if (increasedJoinedSeq !== null) this.jumpWindowSeq = null;
        await this.loadCurrentMessages(undefined, {
          preserveJumpWindow: increasedJoinedSeq === null,
        });
      }
      return true;
    } catch {
      return false;
    } finally {
      if (generation === this.#generation) this.#detailInFlight.delete(conversationId);
    }
  }

  /** Connect 聊天页挂载 / 卸载时由 ConnectImView 调用。 */
  setViewActive(active: boolean): void {
    if (this.viewActive === active) return;
    this.viewActive = active;
  }

  /**
   * 当前是否真正在查看该会话：聊天页已挂载 + 已选中该会话 + 文档可见 + 窗口聚焦。
   * 离开 Connect 页（切到 Bot 对话 / 设置）或应用在后台 / 失焦时，收到消息不得标已读。
   */
  isViewingConversation(conversationId: string | null = this.selectedConversationId): boolean {
    if (conversationId === null || this.selectedConversationId !== conversationId) return false;
    if (!this.viewActive) return false;
    // 唯一来源是事件维护的状态字段（注册时初始化，focus / blur / visibilitychange 更新），
    // 不在派生逻辑里再实时读 document.hasFocus() / visibilityState，避免状态与事件口径漂移。
    return this.documentVisible && this.windowFocused;
  }

  /**
   * 正在真正查看的会话 id（左栏据此只对这一个条目隐藏未读角标；其余会话照常显示未读数）。
   * 未选中 / 离开页面 / 文档隐藏 / 窗口失焦时为 null。
   */
  get viewingConversationId(): string | null {
    return this.isViewingConversation() ? this.selectedConversationId : null;
  }

  /**
   * 官方会话只读（未来官方服务消息通道）：拒绝一切用户发送，不写本地 outbox。
   * 找不到会话时同样拒绝（fail-closed）：无法确认可写性时不能放行，避免官方会话在
   * 会话列表尚未加载时绕过只读。
   */
  #assertConversationWritable(conversationId: string | null): void {
    const id = conversationId ?? this.selectedConversationId;
    const conversation =
      id === null ? null : (this.conversations.find((item) => item.conversationId === id) ?? null);
    if (conversation === null) {
      throw new Error(t('connectIm.errConversationNotFound'));
    }
    if (conversation.type === 'official') {
      throw new Error(t('connectIm.officialReadOnly'));
    }
  }

  /** 重新进入 Connect 聊天页（之前已选过会话）时刷新最新消息并上报已读。 */
  async resumeViewing(): Promise<void> {
    if (this.status !== 'ready' || !this.viewActive) return;
    const conversationId = this.selectedConversationId;
    if (conversationId === null) return;
    await this.selectConversation(conversationId);
  }

  async markSelectedRead(): Promise<void> {
    const chat = this.#chat;
    const conversation = this.activeConversation;
    if (chat === null || conversation === null) return;
    if (!this.isViewingConversation(conversation.conversationId)) return;
    if (conversation.lastReadSeq >= conversation.lastSeq) return;
    const generation = this.#generation;
    const conversationId = conversation.conversationId;
    try {
      const result = await chat.markRead({
        conversationId,
        seq: conversation.lastSeq,
      });
      if (!this.#isActive(generation)) return;
      if (!this.conversations.some((item) => item.conversationId === conversationId)) return;
      this.conversations = this.conversations.map((item) =>
        item.conversationId === conversationId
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
    // 游离窗口（搜索跳转定位）：向前补一页拼到当前窗口前面，不用 loadCurrentMessages 覆盖回最新。
    if (this.jumpWindowSeq !== null) {
      await this.#loadOlderInJumpWindow(chat, conversationId, minSeq);
      return;
    }
    try {
      await chat.loadOlderMessages({ conversationId, beforeSeq: minSeq, limit: 50 });
      if (this.selectedConversationId !== conversationId) return;
      await this.loadCurrentMessages(Math.min(200, this.messages.length + 50));
    } catch (error) {
      this.lastSyncError = this.#errorText(error);
    }
  }

  /** 游离窗口向前补页：把 beforeSeq 之前的一页拼到当前窗口前，保持窗口与高亮。 */
  async #loadOlderInJumpWindow(
    chat: PlatformChatApi,
    conversationId: string,
    minSeq: number,
  ): Promise<void> {
    const joinedSeq = selfJoinedSeq(
      this.membersByConversation[conversationId] ?? [],
      this.selfUserId,
    );
    // 已到可见历史下界（seq <= joinedSeq 或 seq=1）：没有更早可见消息。
    if (minSeq <= (joinedSeq ?? 0) + 1) {
      this.messagesHasMore = false;
      return;
    }
    const loadSeq = this.#messagesLoadSeq;
    try {
      const page = await chat.loadOlderMessages({
        conversationId,
        beforeSeq: minSeq,
        limit: 50,
      });
      if (this.selectedConversationId !== conversationId) return;
      if (this.jumpWindowSeq === null || loadSeq !== this.#messagesLoadSeq) return;
      const visibleOlder = visibleMessagesForMember(page.items, joinedSeq);
      const existing = new SvelteSet(this.messages.map((message) => message.localId));
      const older = visibleOlder.filter(
        (message) =>
          !existing.has(message.localId) && (message.seq === null || message.seq < minSeq),
      );
      const merged = [...older, ...this.messages];
      this.messages = merged;
      this.messagesHasMore =
        joinedSeq === null
          ? page.hasMore
          : page.hasMore && hasVisibleOlderMessages(merged, joinedSeq);
      for (const message of older) {
        if (message.attachment) this.#rememberAttachment(message.attachment);
      }
    } catch (error) {
      this.lastSyncError = this.#errorText(error);
    }
  }

  /**
   * 全量同步 / 首次同步（resynced 或旧主进程无增量回执）后补扫官方会话的新消息：
   * 只处理 lastSeq 超过同步前本地水位（baselineLastSeq）的官方会话，且只取 seq > 基线的消息，
   * 避免重启 / resync 后对历史旧消息反复触发市场刷新。
   */
  async #scanOfficialPluginNotices(
    chat: PlatformChatApi,
    baselineLastSeq: ReadonlyMap<string, number>,
    generation: number,
  ): Promise<void> {
    const targets = this.conversations.filter(
      (conversation) =>
        conversation.type === 'official' &&
        conversation.lastSeq > (baselineLastSeq.get(conversation.conversationId) ?? 0),
    );
    for (const conversation of targets) {
      const conversationId = conversation.conversationId;
      let cursor = baselineLastSeq.get(conversationId) ?? 0;
      for (let pageIndex = 0; pageIndex < OFFICIAL_NOTICE_SCAN_MAX_PAGES; pageIndex += 1) {
        let page: { items: MessageRecord[]; hasMore: boolean };
        try {
          page = await chat.getMessages({
            conversationId,
            afterSeq: cursor,
            limit: OFFICIAL_NOTICE_SCAN_PAGE_LIMIT,
          });
        } catch {
          break;
        }
        if (generation !== this.#generation) return;
        void this.#officialPluginNotice.handleMessages(page.items);
        let maxSeq = cursor;
        for (const item of page.items) {
          if (item.seq !== null && item.seq > maxSeq) maxSeq = item.seq;
        }
        if (maxSeq <= cursor || !page.hasMore || maxSeq >= conversation.lastSeq) break;
        cursor = maxSeq;
      }
    }
  }

  /** 增量同步后是否需要补一次会话级刷新（元数据 / 未知会话 / 群系统消息）。 */
  #needsMetadataRefresh(changed: readonly MessageRecord[], metadataChanged: boolean): boolean {
    if (metadataChanged) return true;
    if (changed.length === 0) return false;
    return changed.some(
      (message) =>
        isSystemMessage(message) ||
        !this.conversations.some((item) => item.conversationId === message.conversationId),
    );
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
          // 同步前本地各会话的 seq 水位：全量重建（resync）后据此只补扫本次新增的官方消息。
          const baselineLastSeq = new SvelteMap(
            this.conversations.map((item) => [item.conversationId, item.lastSeq]),
          );
          const syncResult = await chat.sync();
          if (generation !== this.#generation) return;
          if (syncResult?.resynced === true) {
            // 全量重建后本地成员缓存可能残缺，允许重新补拉会话详情。
            this.#detailAttempted.clear();
            this.#lastSystemPreview.clear();
            this.#lastScannedSeq.clear();
          }
          this.lastSyncError = null;
          this.syncRevision += 1;
          // 新版主进程在 sync / outbox 回执里附带本次实际变动的消息：只做增量合并，
          // 不整表重取消息列表（避免发送 / 收到消息时全量刷新导致界面闪烁）。
          // 全量重建（resynced）或旧版主进程缺增量回执时退回整表加载。
          const changedMessages = Array.isArray(syncResult?.messages) ? syncResult.messages : null;
          const incremental = changedMessages !== null && syncResult?.resynced !== true;
          if (incremental) {
            // 增量同步：只合并本次变动的消息，不整表 loadLocal / 不重取消息窗口。
            this.#applyIncomingMessages(changedMessages ?? []);
            if (generation !== this.#generation) return;
            // 官方账号的「插件审核通过」通知：刷新市场与「我的插件」审核态。
            void this.#officialPluginNotice.handleMessages(changedMessages ?? []);
            // 会话 / 成员元数据变更、未知会话的新消息、系统消息才补一次会话级刷新。
            if (
              this.#needsMetadataRefresh(
                changedMessages ?? [],
                syncResult?.metadataChanged === true,
              )
            ) {
              await this.loadLocal();
              if (generation !== this.#generation) return;
            } else {
              // 增量分支不走 loadLocal（它负责刷新 usage）：单独补一次用量 / 待发计数刷新。
              void this.refreshUsage();
            }
          } else {
            await this.loadLocal();
            if (generation !== this.#generation) return;
            // 全量重建 / 无增量回执：只补扫本地水位之后官方会话的新消息。
            await this.#scanOfficialPluginNotices(chat, baselineLastSeq, generation);
            if (generation !== this.#generation) return;
            if (this.selectedConversationId !== null) {
              await this.loadCurrentMessages(undefined, { preserveJumpWindow: true });
              if (generation !== this.#generation) return;
            }
          }
          if (this.selectedConversationId !== null) {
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
    if (chat === null || this.status !== 'ready') return;
    if (this.#flushingOutbox) {
      // 单飞进行中：记为待续跑，当前轮结束后自动补跑一次（避免本次触发被直接丢弃、依赖 2s 定时器）。
      this.#flushQueued = true;
      return;
    }
    const generation = this.#generation;
    this.#flushingOutbox = true;
    try {
      do {
        this.#flushQueued = false;
        await this.#flushOutboxOnce(chat, generation);
      } while (this.#flushQueued && !this.#disposed && generation === this.#generation);
    } finally {
      if (generation === this.#generation) this.#flushingOutbox = false;
    }
  }

  async #flushOutboxOnce(chat: PlatformChatApi, generation: number): Promise<void> {
    try {
      const result = await chat.flushOutbox();
      if (generation !== this.#generation) return;
      if (result.retried > 0) this.lastSyncError = t('connectIm.networkRetry');
      else if (result.sent > 0 || result.failed > 0) {
        if (this.lastSyncError === t('connectIm.networkRetry')) this.lastSyncError = null;
      }
      if (result.sent > 0 || result.failed > 0 || result.retried > 0) {
        if (Array.isArray(result.messages)) {
          // 增量回执：只原地更新本次发送中 / 已确认 / 失败的消息，不重载整页。
          this.#applyIncomingMessages(result.messages);
          if (this.selectedConversationId !== null) {
            await this.markSelectedRead();
            if (generation !== this.#generation) return;
          }
        } else {
          // 旧版主进程无增量回执：退回整页加载保持状态一致。
          await this.loadLocal();
          if (generation !== this.#generation) return;
          if (this.selectedConversationId !== null) {
            await this.loadCurrentMessages(undefined, { preserveJumpWindow: true });
            if (generation !== this.#generation) return;
            await this.markSelectedRead();
            if (generation !== this.#generation) return;
          }
        }
      }
      await this.refreshUsage();
    } catch (error) {
      if (generation !== this.#generation) return;
      this.lastSyncError = this.#errorText(error);
      await this.refreshUsage();
    }
  }

  async flushPendingActions(): Promise<void> {
    const chat = this.#chat;
    if (chat === null || this.status !== 'ready') return;
    const generation = this.#generation;
    try {
      const result = await chat.flushPendingActions();
      await this.#applyPendingActionsResult(result, generation);
    } catch {
      // 离线时保留 pending_actions 等下次重试。
    }
  }

  /** 应用 pending_actions 回执：有增量消息回执时只合并改动消息，旧主进程退回整页加载。 */
  async #applyPendingActionsResult(
    result: { done: number; retried: number; dropped: number; messages?: MessageRecord[] },
    generation: number,
  ): Promise<void> {
    if (!this.#isActive(generation)) return;
    if (result.done === 0) return;
    if (Array.isArray(result.messages)) {
      this.#applyIncomingMessages(result.messages);
      return;
    }
    await this.loadLocal();
    if (!this.#isActive(generation)) return;
    if (this.selectedConversationId !== null) {
      await this.loadCurrentMessages(undefined, { preserveJumpWindow: true });
    }
  }

  /**
   * 把本次变动的消息增量合并进当前消息列表与会话摘要 / 预览：
   * 只替换对应那一条消息对象并保留其余消息引用（keyed each 只更新被改的那条），
   * 不整表重取、不重建 DOM。
   */
  #applyIncomingMessages(incoming: readonly MessageRecord[]): void {
    if (incoming.length === 0) return;
    const selectedId = this.selectedConversationId;
    if (selectedId !== null) {
      const forSelected = incoming.filter((message) => message.conversationId === selectedId);
      if (forSelected.length > 0) {
        const merged = mergeMessages(this.messages, forSelected, {
          detached: this.jumpWindowSeq !== null,
        });
        if (merged !== this.messages) {
          this.messages = merged;
          for (const message of forSelected) {
            if (message.attachment) this.#rememberAttachment(message.attachment);
          }
        }
      }
    }
    let nextConversations: ConversationRecord[] | null = null;
    for (const message of incoming) {
      const list: ConversationRecord[] =
        nextConversations === null ? this.conversations : nextConversations;
      const index = list.findIndex((item) => item.conversationId === message.conversationId);
      const previousLastSeq = index < 0 ? null : list[index]!.lastSeq;
      // 收到新消息 = 该会话从「从对话列表移除」的本地隐藏中自动恢复，回到左栏。
      this.#maybeRestoreHiddenOnIncoming(message, previousLastSeq);
      if (index < 0) continue;
      const updated = applyMessageToConversation(list[index]!, message, this.selfUserId);
      if (updated === list[index]) continue;
      if (nextConversations === null) nextConversations = [...list];
      nextConversations[index] = updated;
    }
    if (nextConversations !== null) this.conversations = nextConversations;
    // 只更新已存在会话的预览键：未知会话等会话级刷新 loadLocal 后再写，不留下孤立键。
    const previewMessages = incoming.filter((message) =>
      this.conversations.some((item) => item.conversationId === message.conversationId),
    );
    const nextPreviews = applyMessagesToPreviews(this.previews, previewMessages);
    if (nextPreviews !== this.previews) this.previews = nextPreviews;
  }

  /**
   * 收到别人的新消息时清掉该会话的本地隐藏键（「从对话列表移除」后自动回左栏）。
   * 只认真正的新入站消息：本人的消息 / 系统消息 / 撤回 / 已见过的旧 seq 均不触发，
   * 避免普通刷新或重连恢复全部隐藏条目；身份未就绪（selfUserId 为 null）或会话
   * 基线未知（列表里还没有该会话的 lastSeq）时分不清回声与旧消息，保守不恢复。
   */
  #maybeRestoreHiddenOnIncoming(
    message: MessageRecord,
    previousLastSeq: number | null,
  ): void {
    if (message.seq === null) return;
    if (message.recalledAt !== null) return;
    if (this.selfUserId === null) return;
    if (isOwnMessage(message, this.selfUserId)) return;
    if (isSystemMessage(message)) return;
    if (previousLastSeq === null || message.seq <= previousLastSeq) return;
    sidebarHidden.show(connectEntryKey(message.conversationId));
  }

  /** 原地替换单条消息（重试状态切换等），同步左栏预览，其余消息引用保持不变。 */
  #replaceMessage(updated: MessageRecord): void {
    const index = this.messages.findIndex((message) => message.localId === updated.localId);
    if (index < 0) return;
    if (sameMessageRecord(this.messages[index]!, updated)) return;
    const next = [...this.messages];
    next[index] = updated;
    this.messages = next;
    if (this.conversations.some((item) => item.conversationId === updated.conversationId)) {
      const nextPreviews = applyMessagesToPreviews(this.previews, [updated]);
      if (nextPreviews !== this.previews) this.previews = nextPreviews;
    }
  }

  /**
   * 发送成功后把本地待发消息读到界面：若当前处于搜索跳转的游离窗口，先退出游离并回到
   * 最新窗口（与旧行为一致），再并入新消息，避免消息落库发出但界面停在旧窗口看不到。
   */
  async #presentSentMessage(message: MessageRecord, generation: number): Promise<void> {
    if (this.jumpWindowSeq !== null && this.selectedConversationId === message.conversationId) {
      await this.loadCurrentMessages(undefined, { keepJumpWindowOnError: true });
      if (!this.#isActive(generation)) return;
      // 退出游离失败：保留游离窗口与高亮，不把新消息拼进旧窗口。
      if (this.jumpWindowSeq !== null) return;
    }
    this.#applyIncomingMessages([withInFlightStatus(message)]);
  }

  async sendText(text: string): Promise<void> {
    const chat = this.#chat;
    const conversationId = this.selectedConversationId;
    const generation = this.#generation;
    if (chat === null || conversationId === null)
      throw new Error(t('connectIm.selectConversationFirst'));
    this.#assertConversationWritable(conversationId);
    const trimmed = text.trim();
    if (trimmed === '') return;
    let message: MessageRecord;
    try {
      ({ message } = await chat.sendText({ conversationId, text: trimmed }));
    } catch (error) {
      throw new Error(this.#errorText(error), { cause: error });
    }
    if (!this.#isActive(generation)) return;
    // 本地待发消息落库即上屏（发送中）：只 upsert 这一条，不整表重取 / 不 loadLocal；
    // 网络发送交由 outbox 后台完成，确认或失败后按回执原地替换。
    await this.#presentSentMessage(message, generation);
    if (!this.#isActive(generation)) return;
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
    if (chat === null || conversationId === null)
      throw new Error(t('connectIm.selectConversationFirst'));
    this.#assertConversationWritable(conversationId);
    if (file.size === 0) throw new Error(t('connectIm.emptyFile'));
    if (!isSupportedAttachmentFile(file)) {
      throw new Error(t('connectIm.unsupportedFileType'));
    }
    const kind = classifyFileForAttachment(file);
    const limitError = validateMediaLimits({ kind, sizeBytes: file.size });
    if (limitError !== null) throw new Error(this.#mediaLimitMessage(limitError));
    this.sendingAttachment = true;
    const generation = this.#generation;
    try {
      const bytesBase64 = await readFileAsBase64(file);
      const { message } = await chat.sendAttachment({
        conversationId,
        fileName: file.name,
        messageType: kind,
        bytesBase64,
        ...(caption.trim() === '' ? {} : { caption: caption.trim() }),
      });
      if (!this.#isActive(generation)) return;
      await this.#presentSentMessage(message, generation);
      if (!this.#isActive(generation)) return;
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
    if (chat === null || conversationId === null)
      throw new Error(t('connectIm.selectConversationFirst'));
    this.#assertConversationWritable(conversationId);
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
    const generation = this.#generation;
    try {
      const fileName = `voice-${Date.now()}.wav`;
      const file = new File([blob], fileName, { type: 'audio/wav' });
      const bytesBase64 = await readFileAsBase64(file);
      const { message } = await chat.sendAttachment({
        conversationId,
        fileName,
        messageType: 'voice',
        bytesBase64,
        durationMs: Math.round(durationMs),
      });
      if (!this.#isActive(generation)) return;
      await this.#presentSentMessage(message, generation);
      if (!this.#isActive(generation)) return;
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
    const retryTarget = this.messages.find((message) => message.localId === localId) ?? null;
    this.#assertConversationWritable(retryTarget?.conversationId ?? null);
    const generation = this.#generation;
    const previous = this.messages.find((message) => message.localId === localId) ?? null;
    if (previous !== null && previous.status === 'failed') {
      this.#replaceMessage({ ...previous, status: 'sending', errorCode: null });
    }
    try {
      const result = await chat.retryMessage({ localId });
      if (!this.#isActive(generation)) return;
      if (!result.ok) {
        if (previous !== null) this.#replaceMessage(previous);
        return;
      }
    } catch (error) {
      if (this.#isActive(generation) && previous !== null) this.#replaceMessage(previous);
      throw new Error(this.#errorText(error), { cause: error });
    }
    if (!this.#isActive(generation)) return;
    void this.flushOutbox();
  }

  async recallMessage(message: MessageRecord): Promise<{ dropped: number; retried: number }> {
    const chat = this.#chat;
    if (chat === null || message.messageId === null) throw new Error(t('connectIm.cannotRecall'));
    const generation = this.#generation;
    try {
      await chat.queuePendingAction({
        actionType: 'recall',
        conversationId: message.conversationId,
        payload: { messageId: message.messageId },
      });
      const result = await chat.flushPendingActions();
      await this.#applyPendingActionsResult(result, generation);
      return { dropped: result.dropped, retried: result.retried };
    } catch (error) {
      throw new Error(this.#errorText(error), { cause: error });
    }
  }

  async createDirect(targetUserId: string): Promise<string> {
    const chat = this.#chat;
    if (chat === null) throw new Error(t('connectIm.notConnected'));
    const trimmed = targetUserId.trim();
    if (trimmed === '') throw new Error(t('connectIm.inputTargetUserId'));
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

  /**
   * 打开 / 创建自我会话（Saved Messages）：幂等获取或创建 type=self 会话，
   * 写回本地库并选中。已存在时复用同一个会话，不重复创建。
   */
  async openSelfConversation(): Promise<string> {
    const chat = this.#chat;
    if (chat === null) throw new Error(t('connectIm.notConnected'));
    if (typeof chat.getOrCreateSelfConversation !== 'function') {
      throw new Error(t('connectIm.featureUnavailableRestart'));
    }
    try {
      const result = await chat.getOrCreateSelfConversation();
      const conversationId = result.conversation.conversationId;
      try {
        await chat.refreshConversation({ conversationId });
      } catch {
        // 成员信息稍后同步补全。
      }
      await this.loadLocal();
      await this.selectConversation(conversationId);
      return conversationId;
    } catch (error) {
      throw new Error(this.#errorText(error), { cause: error });
    }
  }

  async createGroup(title: string, memberUserIds: string[]): Promise<string> {
    const chat = this.#chat;
    if (chat === null) throw new Error(t('connectIm.notConnected'));
    const trimmedTitle = title.trim();
    if (trimmedTitle === '') throw new Error(t('connectIm.inputGroupTitle'));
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
    if (chat === null) throw new Error(t('connectIm.notConnected'));
    if (typeof chat.searchImUsers !== 'function') {
      throw new Error(t('connectIm.featureUnavailableRestart'));
    }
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

  /**
   * 搜索本人可见真人消息内容（服务端 `searchImMessages`）：`q` trim 后 1–100 码点，
   * 返回命中片段与会话信息；超限 / 限流等错误按 `#errorText` 抛出（不静默吞掉）。
   */
  async searchMessages(
    query: string,
    options: { limit?: number; cursor?: string } = {},
  ): Promise<ImMessageSearchResult> {
    const chat = this.#chat;
    if (chat === null) throw new Error(t('connectIm.notConnected'));
    if (typeof chat.searchImMessages !== 'function') {
      throw new Error(t('connectIm.featureUnavailableRestart'));
    }
    const q = query.trim();
    if (q === '') return { items: [], nextCursor: null };
    try {
      return await chat.searchImMessages({
        q,
        limit: options.limit ?? 20,
        ...(options.cursor === undefined ? {} : { cursor: options.cursor }),
      });
    } catch (error) {
      throw new Error(this.#errorText(error), { cause: error });
    }
  }

  /** 退出搜索跳转的游离窗口并回到最新消息。 */
  async returnToLatest(): Promise<void> {
    this.jumpWindowSeq = null;
    await this.loadCurrentMessages();
  }

  /**
   * 跳转到搜索命中的指定消息：确保会话在本地（不在就拉详情写回）、加载包含 `seq`
   * 的消息窗口（`getMessagesAround`，带 joinedSeq 下界）、短暂高亮 `messageId` 并标记已读。
   * 跳转成功的窗口是游离态（`jumpWindowSeq`）：同步 / 轮询重载不覆盖它，直到回到最新或切会话。
   * 返回 `'not-found'`（目标已撤回 / 删除 / 不可见 / 在入群前）或 `'stale'`（已被切换会话 / 新跳转取代）。
   */
  async jumpToMessage(
    conversationId: string,
    messageId: string,
    seq: number,
  ): Promise<'ok' | 'not-found' | 'stale'> {
    const chat = this.#chat;
    if (chat === null) throw new Error(t('connectIm.notConnected'));
    if (typeof chat.getMessagesAround !== 'function') {
      throw new Error(t('connectIm.featureUnavailableRestart'));
    }
    // 非有限或非正 seq 直接按未找到返回（不写 jumpWindowSeq）：否则进入游离态后清理比较
    // `jumpWindowSeq === targetSeq` 对 NaN 恒为 false，游离态会卡死；0 / 负数也不能被夹到 seq=1。
    if (!Number.isFinite(seq) || seq < 1) return 'not-found';
    const generation = this.#generation;
    // 会话可能不在本地（如其它终端刚创建的新群）：先拉详情写回本地，再继续定位。
    if (!this.conversations.some((item) => item.conversationId === conversationId)) {
      try {
        await chat.refreshConversation({ conversationId });
      } catch {
        return 'not-found';
      }
      if (!this.#isActive(generation)) return 'stale';
      await this.loadLocal();
      if (!this.#isActive(generation)) return 'stale';
      if (!this.conversations.some((item) => item.conversationId === conversationId)) {
        return 'not-found';
      }
    }
    const targetSeq = Math.max(1, Math.floor(seq));
    const loadSeq = ++this.#messagesLoadSeq;
    if (this.selectedConversationId !== conversationId) {
      this.selectedConversationId = conversationId;
      this.messages = [];
      this.messagesHasMore = false;
      this.loadingMessages = false;
    }
    // 先标记游离窗口：加载期间及之后同步触发的重载都不覆盖本次跳转窗口。
    this.jumpWindowSeq = targetSeq;
    this.#clearHighlight();
    this.loadingMessages = true;
    try {
      const page = await chat.getMessagesAround({
        conversationId,
        seq: targetSeq,
        limit: MESSAGE_AROUND_LIMIT,
      });
      if (!this.#isActive(generation)) return 'stale';
      if (this.selectedConversationId !== conversationId || loadSeq !== this.#messagesLoadSeq) {
        return 'stale';
      }
      const joinedSeq = selfJoinedSeq(
        this.membersByConversation[conversationId] ?? [],
        this.selfUserId,
      );
      const visible = visibleMessagesForMember(page.items, joinedSeq);
      this.messages = visible;
      this.messagesHasMore =
        joinedSeq === null
          ? page.hasMore
          : page.hasMore && hasVisibleOlderMessages(visible, joinedSeq);
      for (const message of visible) {
        if (message.attachment) this.#rememberAttachment(message.attachment);
      }
      const target = visible.find((message) => message.messageId === messageId);
      if (target === undefined) {
        if (this.jumpWindowSeq === targetSeq) this.jumpWindowSeq = null;
        return 'not-found';
      }
      this.#setHighlight(messageId);
      void this.markSelectedRead();
      return 'ok';
    } catch (error) {
      if (!this.#isActive(generation)) return 'stale';
      if (this.selectedConversationId !== conversationId || loadSeq !== this.#messagesLoadSeq) {
        return 'stale';
      }
      if (this.jumpWindowSeq === targetSeq) this.jumpWindowSeq = null;
      throw new Error(this.#errorText(error), { cause: error });
    } finally {
      if (this.#isActive(generation) && loadSeq === this.#messagesLoadSeq) {
        this.loadingMessages = false;
      }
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
    this.#requireGroupCapability('updateConversation');
    const chat = this.#chat!;
    const body: { title?: string; announcement?: string; avatarUrl?: string } = {};
    if (patch.title !== undefined) {
      const title = patch.title.trim();
      const titleLength = Array.from(title).length;
      if (titleLength === 0 || titleLength > 64) {
        throw new Error(t('connectIm.groupTitleInvalid'));
      }
      body.title = title;
    }
    if (patch.announcement !== undefined) {
      const announcement = patch.announcement.trim();
      if (Array.from(announcement).length > 500) {
        throw new Error(t('connectIm.groupAnnouncementTooLong'));
      }
      body.announcement = announcement;
    }
    if (patch.avatarUrl !== undefined) {
      const avatarUrl = patch.avatarUrl.trim();
      if (Array.from(avatarUrl).length > 1024) {
        throw new Error(t('connectIm.groupAvatarTooLong'));
      }
      body.avatarUrl = avatarUrl;
    }
    if (Object.keys(body).length === 0) return;
    try {
      await chat.updateConversation!({ conversationId, ...body });
    } catch (error) {
      throw new Error(this.#errorText(error), { cause: error });
    }
    await this.#afterConversationMutation(conversationId);
  }

  async addGroupMembers(conversationId: string, userIds: readonly string[]): Promise<void> {
    this.#requireGroupCapability('addConversationMembers');
    const chat = this.#chat!;
    const unique: string[] = [];
    for (const raw of userIds) {
      const id = raw.trim();
      if (id !== '' && !unique.includes(id)) unique.push(id);
    }
    if (unique.length === 0) throw new Error(t('connectIm.selectMembersToInvite'));
    try {
      await chat.addConversationMembers!({ conversationId, userIds: unique });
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
    this.#requireGroupCapability('removeConversationMember');
    const chat = this.#chat!;
    try {
      await chat.removeConversationMember!({ conversationId, userId });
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
    this.#requireGroupCapability('updateConversationMemberRole');
    const chat = this.#chat!;
    try {
      await chat.updateConversationMemberRole!({ conversationId, userId, role });
    } catch (error) {
      throw new Error(this.#errorText(error), { cause: error });
    }
    await this.#afterConversationMutation(conversationId);
  }

  async transferGroupOwner(conversationId: string, userId: string): Promise<void> {
    await this.setMemberRole(conversationId, userId, 'owner');
  }

  async leaveGroup(conversationId: string): Promise<void> {
    this.#requireGroupCapability('leaveConversation');
    const chat = this.#chat!;
    try {
      await chat.leaveConversation!({ conversationId });
    } catch (error) {
      throw new Error(this.#errorText(error), { cause: error });
    }
    if (this.selectedConversationId === conversationId) {
      this.selectedConversationId = null;
      this.jumpWindowSeq = null;
      this.#messagesLoadSeq += 1;
      this.messages = [];
      this.messagesHasMore = false;
      this.loadingMessages = false;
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
    const index = this.messages.findIndex(
      (message) => message.attachment?.attachmentId === attachment.attachmentId,
    );
    if (index < 0) return;
    const next = [...this.messages];
    next[index] = { ...this.messages[index]!, attachment };
    this.messages = next;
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
          info.code === 'CHAT_ATTACHMENT_UNAVAILABLE'
            ? t('connectIm.attachmentUnavailable')
            : this.#errorText(error),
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
    if (chat === null) throw new Error(t('connectIm.notConnected'));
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
}

export const connectIm = new ConnectImState();
