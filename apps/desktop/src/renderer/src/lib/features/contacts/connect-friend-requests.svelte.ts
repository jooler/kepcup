import type {
  ImFriendRequest,
  ImFriendRequestListResult,
  ImFriendRequestUser,
} from '@kepcup/chat-store';
import { t, type MessageKey } from '$lib/i18n';
import { connectIm } from '$lib/features/connect-im/connect-im.svelte';
import {
  getPlatformChatApi,
  parseChatError,
  type PlatformChatApi,
} from '$lib/features/connect-im/platform-chat';
import { waitForConnectImReady } from './connect-contacts.svelte';

/**
 * 通讯录「真人联系人」tab 的好友请求状态（Connect `/api/v1/im/friend-requests`，
 * 经 `platform.chat.*` IPC 访问）：
 * - `load()` 拉取待处理请求（received / sent / pendingCount），带请求序号丢弃过期响应；
 * - `sendRequest` / `acceptRequest` / `rejectRequest` 成功后原地更新并静默重拉；
 * - 未看过角标：`seen` 持久化在本地 localStorage（服务端暂无已读端点），新请求 id
 *   不在集合里 → `unseenCount > 0` 亮起；`markSeen()` 记录当前收到的请求并隐藏角标，
 *   列表尚未加载时挂起，等加载完成后补记。
 */

export type ConnectFriendRequestsStatus =
  'idle' | 'loading' | 'ready' | 'unauthenticated' | 'unavailable' | 'error';

export type ConnectFriendAction = 'accept' | 'reject' | 'send';

export const FRIEND_REQUEST_SEEN_STORAGE_KEY = 'kepcup.connect.friendRequests.seen.v1';
const MAX_SEEN_STORED = 200;

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface ConnectFriendRequestsDeps {
  api(): PlatformChatApi | null;
  /** 确保 Connect 聊天库可用；未登录 / 不支持不算错误。 */
  prepare(): Promise<'ready' | 'unauthenticated' | 'unavailable'>;
  storage?(): StorageLike | null;
}

function defaultStorage(): StorageLike | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

function normalizeUser(raw: unknown): ImFriendRequestUser {
  const obj =
    raw !== null && typeof raw === 'object'
      ? (raw as Record<string, unknown>)
      : ({} as Record<string, unknown>);
  return {
    userId: typeof obj.userId === 'string' ? obj.userId : '',
    displayName: typeof obj.displayName === 'string' ? obj.displayName : '',
    avatarUrl: typeof obj.avatarUrl === 'string' ? obj.avatarUrl : null,
  };
}

function normalizeRequest(raw: unknown): ImFriendRequest | null {
  if (raw === null || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.id !== 'string' || obj.id === '') return null;
  const status = obj.status === 'accepted' || obj.status === 'rejected' ? obj.status : 'pending';
  return {
    id: obj.id,
    requester: normalizeUser(obj.requester),
    addressee: normalizeUser(obj.addressee),
    message: typeof obj.message === 'string' ? obj.message : '',
    status,
    createdAt: typeof obj.createdAt === 'string' ? obj.createdAt : '',
    updatedAt: typeof obj.updatedAt === 'string' ? obj.updatedAt : '',
    respondedAt: typeof obj.respondedAt === 'string' ? obj.respondedAt : null,
  };
}

function normalizeRequests(raw: unknown): ImFriendRequest[] {
  if (!Array.isArray(raw)) return [];
  const out: ImFriendRequest[] = [];
  for (const item of raw) {
    const normalized = normalizeRequest(item);
    if (normalized !== null) out.push(normalized);
  }
  return out;
}

export function friendRequestErrorText(error: unknown, fallbackKey: MessageKey): string {
  const info = parseChatError(error);
  switch (info.code) {
    case 'ALREADY_CONTACTS':
      return t('contacts.errAlreadyContacts');
    case 'CONTACT_BLOCKED':
      return t('contacts.errRequestBlocked');
    case 'TARGET_RESTRICTED':
      return t('contacts.errTargetRestricted');
    case 'USER_NOT_FOUND':
      return t('contacts.errUserNotFound');
    case 'IM_BANNED':
      return t('contacts.errImBanned');
    case 'IM_MUTED':
      return t('contacts.errImMuted');
    case 'IM_DISABLED':
      return t('contacts.errImDisabled');
    case 'NOT_FRIEND_REQUEST_ADDRESSEE':
      return t('contacts.errRequestNotAddressee');
    case 'FRIEND_REQUEST_NOT_FOUND':
      return t('contacts.errRequestNotFound');
    case 'FRIEND_REQUEST_ALREADY_HANDLED':
      return t('contacts.errRequestHandled');
    case 'CHAT_NO_API':
    case 'CHAT_NOT_OPEN':
      return t('contacts.errNotConnected');
    case 'UNAUTHORIZED':
      return t('contacts.errUnauthorized');
    case 'CHAT_INVALID_INPUT':
    case 'INVALID_REQUEST':
      return t('contacts.errInvalidInput');
    default:
      return t(fallbackKey);
  }
}

export class ConnectFriendRequestsState {
  status = $state<ConnectFriendRequestsStatus>('idle');
  received = $state<ImFriendRequest[]>([]);
  sent = $state<ImFriendRequest[]>([]);
  pendingCount = $state(0);
  error = $state<string | null>(null);
  /** 最近一次动作失败的可读提示（视图用它弹 toast）。 */
  lastError = $state<string | null>(null);
  /** 按请求 id（发送时按目标 userId）的在途动作：按钮 loading / 防重复点击。 */
  pending = $state<Record<string, ConnectFriendAction | null>>({});
  /** 已被用户看过的请求 id（本地持久化）。 */
  seen = $state<Record<string, true>>({});

  readonly #deps: ConnectFriendRequestsDeps;
  #loadSeq = 0;
  #markSeenOnLoad = false;

  constructor(deps?: ConnectFriendRequestsDeps) {
    this.#deps = deps ?? defaultConnectFriendRequestsDeps();
    this.seen = this.#readSeen();
  }

  /** 未看过的收到请求数（左栏头像按钮 / 通讯录条目角标）。 */
  get unseenCount(): number {
    return this.received.filter((request) => this.seen[request.id] !== true).length;
  }

  /** 是否有一个在途操作（不传 action 时任意动作都算）。 */
  isPending(id: string, action?: ConnectFriendAction): boolean {
    const current = this.pending[id] ?? null;
    if (current === null) return false;
    return action === undefined ? true : current === action;
  }

  #setPending(id: string, action: ConnectFriendAction | null): void {
    this.pending = { ...this.pending, [id]: action };
  }

  #invalidateInflightLoad(): void {
    this.#loadSeq += 1;
    if (this.status === 'loading') {
      this.status = 'ready';
      this.error = null;
    }
  }

  #readSeen(): Record<string, true> {
    const storage = this.#deps.storage?.() ?? null;
    if (storage === null) return {};
    try {
      const raw = storage.getItem(FRIEND_REQUEST_SEEN_STORAGE_KEY);
      if (raw === null || raw === '') return {};
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) return {};
      const next: Record<string, true> = {};
      for (const item of parsed) {
        if (typeof item === 'string' && item !== '') next[item] = true;
      }
      return next;
    } catch {
      return {};
    }
  }

  #writeSeen(seen: Record<string, true>): void {
    const storage = this.#deps.storage?.() ?? null;
    if (storage === null) return;
    try {
      const ids = Object.keys(seen).slice(-MAX_SEEN_STORED);
      storage.setItem(FRIEND_REQUEST_SEEN_STORAGE_KEY, JSON.stringify(ids));
    } catch {
      // 本地存储不可写时仅失去持久化，本次会话内角标仍按内存状态工作。
    }
  }

  #applyList(result: ImFriendRequestListResult | null | undefined): void {
    const received = normalizeRequests(result?.received);
    this.received = received;
    this.sent = normalizeRequests(result?.sent);
    this.pendingCount =
      typeof result?.pendingCount === 'number' && Number.isFinite(result.pendingCount)
        ? result.pendingCount
        : received.length;
  }

  #clearLists(): void {
    this.received = [];
    this.sent = [];
    this.pendingCount = 0;
  }

  /**
   * 拉取待处理好友请求。`silent` 重拉（已就绪时刷新）保持列表与状态不变、失败只记
   * lastError；首次 / 重试走完整状态机。
   */
  async load(options: { silent?: boolean } = {}): Promise<void> {
    const api = this.#deps.api();
    const seq = ++this.#loadSeq;
    if (api === null || typeof api.listImFriendRequests !== 'function') {
      this.status = 'unavailable';
      this.#clearLists();
      return;
    }
    const silent = options.silent === true && this.status === 'ready';
    if (!silent) {
      this.status = 'loading';
      this.error = null;
    }
    try {
      const outcome = await this.#deps.prepare();
      if (seq !== this.#loadSeq) return;
      if (outcome === 'unauthenticated') {
        this.status = 'unauthenticated';
        this.#clearLists();
        return;
      }
      if (outcome === 'unavailable') {
        this.status = 'unavailable';
        this.#clearLists();
        return;
      }
      const result = await api.listImFriendRequests();
      if (seq !== this.#loadSeq) return;
      this.#applyList(result);
      this.status = 'ready';
      this.error = null;
      if (this.#markSeenOnLoad) {
        this.#markSeenOnLoad = false;
        this.markSeen();
      }
    } catch (error) {
      if (seq !== this.#loadSeq) return;
      const info = parseChatError(error);
      if (info.code === 'CHAT_NOT_OPEN' || info.code === 'UNAUTHORIZED' || info.status === 401) {
        this.status = 'unauthenticated';
        this.#clearLists();
        return;
      }
      if (info.code === 'CHAT_NO_API') {
        this.status = 'unavailable';
        this.#clearLists();
        return;
      }
      const message = friendRequestErrorText(error, 'contacts.friendRequestLoadFailed');
      if (silent) {
        this.lastError = message;
        return;
      }
      this.status = 'error';
      this.error = message;
      this.#clearLists();
    }
  }

  /** 刷新：已就绪时静默重拉，保留旧列表与状态。 */
  async refresh(): Promise<void> {
    await this.load({ silent: this.status === 'ready' });
  }

  /**
   * 标记当前收到的待处理请求为已看过（角标隐藏，持久化到本地）。
   * 列表尚未加载时挂起，加载完成后补记。
   */
  markSeen(): void {
    if (this.status !== 'ready') {
      this.#markSeenOnLoad = true;
      return;
    }
    this.#markSeenOnLoad = false;
    const next: Record<string, true> = {};
    for (const request of this.received) next[request.id] = true;
    this.seen = next;
    this.#writeSeen(next);
  }

  /** 发送好友请求（可选验证消息 ≤200 字）。返回服务端响应（status=accepted 表示互发自动同意）。 */
  async sendRequest(targetUserId: string, message?: string): Promise<ImFriendRequest | null> {
    const api = this.#deps.api();
    if (api === null || typeof api.createImFriendRequest !== 'function') return null;
    if (this.isPending(targetUserId)) return null;
    const trimmed = (message ?? '').trim();
    if (Array.from(trimmed).length > 200) {
      this.lastError = t('contacts.errInvalidInput');
      return null;
    }
    this.#setPending(targetUserId, 'send');
    this.lastError = null;
    try {
      const created = await api.createImFriendRequest({
        targetUserId,
        ...(trimmed === '' ? {} : { message: trimmed }),
      });
      this.#invalidateInflightLoad();
      await this.refresh();
      return normalizeRequest(created) ?? created;
    } catch (error) {
      this.lastError = friendRequestErrorText(error, 'contacts.errFriendRequestFailed');
      return null;
    } finally {
      this.#setPending(targetUserId, null);
    }
  }

  /** 同意收到的好友请求（成功后双向建立联系人关系）。 */
  async acceptRequest(requestId: string): Promise<boolean> {
    const api = this.#deps.api();
    if (api === null || typeof api.acceptImFriendRequest !== 'function') return false;
    if (this.isPending(requestId)) return false;
    this.#setPending(requestId, 'accept');
    this.lastError = null;
    try {
      await api.acceptImFriendRequest({ requestId });
      this.#invalidateInflightLoad();
      this.received = this.received.filter((request) => request.id !== requestId);
      this.pendingCount = this.received.length;
      await this.refresh();
      return true;
    } catch (error) {
      this.lastError = friendRequestErrorText(error, 'contacts.errFriendRequestFailed');
      return false;
    } finally {
      this.#setPending(requestId, null);
    }
  }

  /** 拒绝收到的好友请求（不建立联系人，发起方可重新发送）。 */
  async rejectRequest(requestId: string): Promise<boolean> {
    const api = this.#deps.api();
    if (api === null || typeof api.rejectImFriendRequest !== 'function') return false;
    if (this.isPending(requestId)) return false;
    this.#setPending(requestId, 'reject');
    this.lastError = null;
    try {
      await api.rejectImFriendRequest({ requestId });
      this.#invalidateInflightLoad();
      this.received = this.received.filter((request) => request.id !== requestId);
      this.pendingCount = this.received.length;
      await this.refresh();
      return true;
    } catch (error) {
      this.lastError = friendRequestErrorText(error, 'contacts.errFriendRequestFailed');
      return false;
    } finally {
      this.#setPending(requestId, null);
    }
  }
}

/** 默认依赖：平台 preload 的 platform.chat + Connect 状态初始化（connectIm.init 幂等）。 */
export function defaultConnectFriendRequestsDeps(): ConnectFriendRequestsDeps {
  return {
    api: () => getPlatformChatApi(),
    storage: defaultStorage,
    prepare: async () => {
      const api = getPlatformChatApi();
      if (api === null || typeof api.listImFriendRequests !== 'function') return 'unavailable';
      if (connectIm.status !== 'ready') await connectIm.init();
      await waitForConnectImReady();
      if (connectIm.status === 'unauthenticated') return 'unauthenticated';
      if (connectIm.status === 'ready') return 'ready';
      if (connectIm.status === 'error') {
        throw new Error(connectIm.error ?? t('contacts.friendRequestLoadFailed'));
      }
      return 'unavailable';
    },
  };
}

export const connectFriendRequests = new ConnectFriendRequestsState();
