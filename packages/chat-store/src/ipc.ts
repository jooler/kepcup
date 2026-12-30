import { ChatAccountManager, ChatStoreOpenRequiredError } from './account-manager.js';
import { asApiError, ChatStoreError, isChatStoreError } from './errors.js';
import type { ChatStore, ChatStoreOptions } from './store.js';
import { buildChatMediaUrl } from './media-url.js';
import type {
  AttachmentVariant,
  ChatApi,
  CreateConversationInput,
  CreateImFriendRequestInput,
  ImContact,
  ImContactListResult,
  ImFriendRequest,
  ImFriendRequestListResult,
  ImMessageSearchResult,
  ImUserSearchResult,
  ImUserSummary,
  ProcessActionsChangesResult,
  SendOutboxChangesResult,
  ServerConversation,
  SyncOnceChangesResult,
  UpdateImContactMetaInput,
} from './types.js';
import type { ChatKeyStore } from './key-store.js';

/** ipcMain.handle 的最小结构面（桌面主进程注入）。 */
export type IpcRegistrar = (
  channel: string,
  handler: (event: unknown, input: unknown) => unknown,
) => void;

export interface ChatIpcHostDeps {
  /** `<appData>/kepcup-chat`。 */
  baseDir(): string;
  keyStore: ChatKeyStore;
  /**
   * 当前登录 Connect 账号 userId（主进程 ConnectAccount 持有）；未登录返回 null。
   * `open` / `clearLocalData` 用它把 renderer 传入的 accountId 绑定到当前登录账号，
   * 拒绝跨账号读写本地聊天库与密钥。
   */
  currentAccountId(): string | null | Promise<string | null>;
  /**
   * 当前登录账号的 IM API（主进程持有令牌构造 ConnectClient）；未登录 / 无网络适配器时返回 null。
   * 调用时才会用到（聊天页面打开后才会触发同步 / 发送）。
   */
  createApi(accountId: string): ChatApi | null | Promise<ChatApi | null>;
  fetch?: typeof fetch;
  now?: () => number;
  randomBytes?: ChatStoreOptions['randomBytes'];
  attachmentLimitBytes?: number;
  log?(message: string, error?: unknown): void;
}

function invalidInput(message = '参数不合法'): ChatStoreError {
  return new ChatStoreError('CHAT_INVALID_INPUT', message);
}

function expectObject(input: unknown): Record<string, unknown> {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw invalidInput();
  }
  return input as Record<string, unknown>;
}

function expectString(obj: Record<string, unknown>, key: string, optional = false): string | null {
  const value = obj[key];
  if (value === undefined || value === null) {
    if (optional) return null;
    throw invalidInput(`${key} 不能为空`);
  }
  if (typeof value !== 'string') throw invalidInput(`${key} 必须是字符串`);
  return value;
}

function requireString(obj: Record<string, unknown>, key: string): string {
  const value = expectString(obj, key);
  if (value === null || value === '') throw invalidInput(`${key} 不能为空`);
  return value;
}

function optionalNumber(obj: Record<string, unknown>, key: string): number | undefined {
  const value = obj[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw invalidInput(`${key} 必须是数字`);
  }
  return value;
}

function requireNumber(obj: Record<string, unknown>, key: string): number {
  const value = optionalNumber(obj, key);
  if (value === undefined) throw invalidInput(`${key} 不能为空`);
  return value;
}

function requireStringArray(obj: Record<string, unknown>, key: string): string[] {
  const value = obj[key];
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    !value.every((item): item is string => typeof item === 'string' && item.trim() !== '')
  ) {
    throw invalidInput(`${key} 必须是非空字符串数组`);
  }
  return value;
}

function optionalVariant(
  obj: Record<string, unknown>,
  key = 'variant',
): AttachmentVariant | undefined {
  const value = obj[key];
  if (value === undefined || value === null) return undefined;
  if (value === 'thumb' || value === 'preview' || value === 'original') return value;
  throw invalidInput('variant 必须是 thumb / preview / original');
}

/** IPC reject 错误约定：Error.message 是 JSON 载荷（同 connectAccount / teamCache）。 */
export function chatIpcError(error: unknown): Error {
  if (isChatStoreError(error)) {
    return new Error(
      JSON.stringify({
        code: error.code,
        message: error.message,
        ...(error.status === undefined ? {} : { status: error.status }),
        ...(error.details === undefined ? {} : { details: error.details }),
      }),
    );
  }
  if (error instanceof ChatStoreOpenRequiredError) {
    return new Error(JSON.stringify({ code: error.code, message: error.message }));
  }
  const apiError = asApiError(error);
  if (apiError !== null) {
    return new Error(
      JSON.stringify({
        code: apiError.code ?? 'CONNECT_API_ERROR',
        message: apiError.message ?? 'Connect 请求失败',
        ...(apiError.status === undefined ? {} : { status: apiError.status }),
        ...(apiError.details === undefined ? {} : { details: apiError.details }),
      }),
    );
  }
  const message = error instanceof Error ? error.message : String(error ?? 'unknown error');
  return new Error(JSON.stringify({ code: 'CHAT_INTERNAL_ERROR', message }));
}

/**
 * 桌面主进程 `platform:chat:*` IPC 入口：独占加密 SQLite 与附件读写，renderer 只能经此调用。
 */
export class ChatIpcHost {
  readonly #deps: ChatIpcHostDeps;
  readonly #manager: ChatAccountManager;
  #accountId: string | null = null;

  constructor(deps: ChatIpcHostDeps) {
    this.#deps = deps;
    this.#manager = new ChatAccountManager({
      baseDir: deps.baseDir(),
      keyStore: deps.keyStore,
      ...(deps.now === undefined ? {} : { now: deps.now }),
      ...(deps.randomBytes === undefined ? {} : { randomBytes: deps.randomBytes }),
      ...(deps.attachmentLimitBytes === undefined
        ? {}
        : { attachmentLimitBytes: deps.attachmentLimitBytes }),
      log: (message, error) => this.#deps.log?.(message, error),
    });
  }

  /** 注册 ipcMain handlers（channel：`platform:chat:<verb>`）。 */
  registerIpc(register: IpcRegistrar): void {
    const wrap =
      (handler: (input: unknown) => unknown) =>
      (_event: unknown, input: unknown): unknown => {
        try {
          const result = handler(input);
          if (result instanceof Promise) {
            return result.catch((error: unknown) => {
              throw chatIpcError(error);
            });
          }
          return result;
        } catch (error) {
          throw chatIpcError(error);
        }
      };
    register(
      'platform:chat:open',
      wrap((input) => this.open(input)),
    );
    register(
      'platform:chat:logout',
      wrap(() => this.logout()),
    );
    register(
      'platform:chat:clearLocalData',
      wrap((input) => this.clearLocalData(input)),
    );
    register(
      'platform:chat:getConversations',
      wrap(() => this.getConversations()),
    );
    register(
      'platform:chat:getConversation',
      wrap((input) => this.getConversation(input)),
    );
    register(
      'platform:chat:refreshConversation',
      wrap((input) => this.refreshConversation(input)),
    );
    register(
      'platform:chat:updateSelfProfile',
      wrap((input) => this.updateSelfProfile(input)),
    );
    register(
      'platform:chat:pruneMessages',
      wrap((input) => this.pruneMessages(input)),
    );
    register(
      'platform:chat:createConversation',
      wrap((input) => this.createConversation(input)),
    );
    register(
      'platform:chat:getOrCreateSelfConversation',
      wrap(() => this.getOrCreateSelfConversation()),
    );
    register(
      'platform:chat:searchImUsers',
      wrap((input) => this.searchImUsers(input)),
    );
    register(
      'platform:chat:searchImMessages',
      wrap((input) => this.searchImMessages(input)),
    );
    register(
      'platform:chat:getImUserProfile',
      wrap((input) => this.getImUserProfile(input)),
    );
    register(
      'platform:chat:listImContacts',
      wrap(() => this.listImContacts()),
    );
    register(
      'platform:chat:updateImContactMeta',
      wrap((input) => this.updateImContactMeta(input)),
    );
    register(
      'platform:chat:clearImContactMeta',
      wrap((input) => this.clearImContactMeta(input)),
    );
    register(
      'platform:chat:deleteImContact',
      wrap((input) => this.deleteImContact(input)),
    );
    register(
      'platform:chat:blockImContact',
      wrap((input) => this.blockImContact(input)),
    );
    register(
      'platform:chat:unblockImContact',
      wrap((input) => this.unblockImContact(input)),
    );
    register(
      'platform:chat:listImFriendRequests',
      wrap(() => this.listImFriendRequests()),
    );
    register(
      'platform:chat:createImFriendRequest',
      wrap((input) => this.createImFriendRequest(input)),
    );
    register(
      'platform:chat:acceptImFriendRequest',
      wrap((input) => this.acceptImFriendRequest(input)),
    );
    register(
      'platform:chat:rejectImFriendRequest',
      wrap((input) => this.rejectImFriendRequest(input)),
    );
    register(
      'platform:chat:updateConversation',
      wrap((input) => this.updateConversation(input)),
    );
    register(
      'platform:chat:addConversationMembers',
      wrap((input) => this.addConversationMembers(input)),
    );
    register(
      'platform:chat:removeConversationMember',
      wrap((input) => this.removeConversationMember(input)),
    );
    register(
      'platform:chat:updateConversationMemberRole',
      wrap((input) => this.updateConversationMemberRole(input)),
    );
    register(
      'platform:chat:leaveConversation',
      wrap((input) => this.leaveConversation(input)),
    );
    register(
      'platform:chat:getAttachment',
      wrap((input) => this.getAttachment(input)),
    );
    register(
      'platform:chat:readAttachment',
      wrap((input) => this.readAttachment(input)),
    );
    register(
      'platform:chat:getMessages',
      wrap((input) => this.getMessages(input)),
    );
    register(
      'platform:chat:getMessagesAround',
      wrap((input) => this.getMessagesAround(input)),
    );
    register(
      'platform:chat:sendText',
      wrap((input) => this.sendText(input)),
    );
    register(
      'platform:chat:sendAttachment',
      wrap((input) => this.sendAttachment(input)),
    );
    register(
      'platform:chat:retryMessage',
      wrap((input) => this.retryMessage(input)),
    );
    register(
      'platform:chat:flushOutbox',
      wrap(() => this.flushOutbox()),
    );
    register(
      'platform:chat:sync',
      wrap(() => this.sync()),
    );
    register(
      'platform:chat:loadOlderMessages',
      wrap((input) => this.loadOlderMessages(input)),
    );
    register(
      'platform:chat:syncConversation',
      wrap((input) => this.syncConversation(input)),
    );
    register(
      'platform:chat:downloadAttachment',
      wrap((input) => this.downloadAttachment(input)),
    );
    register(
      'platform:chat:getAttachmentLocalPath',
      wrap((input) => this.getAttachmentLocalPath(input)),
    );
    register(
      'platform:chat:getAttachmentUrl',
      wrap((input) => this.getAttachmentUrl(input)),
    );
    register(
      'platform:chat:markRead',
      wrap((input) => this.markRead(input)),
    );
    register(
      'platform:chat:queuePendingAction',
      wrap((input) => this.queuePendingAction(input)),
    );
    register(
      'platform:chat:flushPendingActions',
      wrap(() => this.flushPendingActions()),
    );
    register(
      'platform:chat:clearConversation',
      wrap((input) => this.clearConversation(input)),
    );
    register(
      'platform:chat:setAttachmentLimit',
      wrap((input) => this.setAttachmentLimit(input)),
    );
    register(
      'platform:chat:usage',
      wrap(() => this.usage()),
    );
  }

  async close(): Promise<void> {
    this.#manager.close();
    this.#accountId = null;
  }

  /** 取当前打开的 store，并校验它与当前登录 Connect 账号一致（所有本地读取路径统一走这里）。 */
  async #store(): Promise<ChatStore> {
    const store = this.#manager.requireCurrent();
    const current = await this.#deps.currentAccountId();
    if (current === null || current !== store.accountId) {
      throw new ChatStoreError('CHAT_ACCOUNT_MISMATCH', '当前登录账号已变化，请重新打开聊天');
    }
    return store;
  }

  async #apiForCurrent(): Promise<ChatApi> {
    const accountId = this.#accountId ?? this.#manager.currentAccountId;
    if (accountId === null) throw new ChatStoreError('CHAT_NOT_OPEN', '尚未打开聊天账号');
    const current = await this.#deps.currentAccountId();
    if (current === null || current !== accountId) {
      throw new ChatStoreError('CHAT_ACCOUNT_MISMATCH', '当前登录账号已变化，请重新打开聊天');
    }
    const api = await this.#deps.createApi(accountId);
    if (api === null) throw new ChatStoreError('CHAT_NO_API', '当前未连接 Connect 账号');
    return api;
  }

  async #requireCurrentAccount(): Promise<string> {
    const current = await this.#deps.currentAccountId();
    if (current === null || current === '') {
      throw new ChatStoreError('CHAT_NO_API', '当前未登录 Connect 账号');
    }
    return current;
  }

  async open(input: unknown): Promise<{ accountId: string }> {
    const obj = expectObject(input);
    const accountId = requireString(obj, 'accountId');
    // 账号绑定：只允许打开当前登录 Connect 账号自己的本地聊天库（防止跨账号读取 / 越权）。
    const current = await this.#requireCurrentAccount();
    if (accountId !== current) {
      throw new ChatStoreError('CHAT_ACCOUNT_MISMATCH', '只能访问当前登录账号的本地聊天库');
    }
    const store = await this.#manager.openAccount(accountId);
    this.#accountId = store.accountId;
    return { accountId: store.accountId };
  }

  async logout(): Promise<{ ok: true }> {
    this.#manager.logout();
    this.#accountId = null;
    return { ok: true };
  }

  async clearLocalData(input: unknown): Promise<{ ok: true }> {
    const obj = input === undefined ? {} : expectObject(input);
    const requested = expectString(obj, 'accountId', true) ?? this.#accountId;
    if (requested === null || requested === '') throw invalidInput('缺少 accountId');
    // 只允许清理当前登录账号的本地缓存（绝不删其它账号的库与密钥）。
    const current = await this.#requireCurrentAccount();
    if (requested !== current) {
      throw new ChatStoreError('CHAT_ACCOUNT_MISMATCH', '只能清理当前登录账号的本地聊天数据');
    }
    await this.#manager.clearAccount(requested);
    if (this.#accountId === requested) this.#accountId = null;
    return { ok: true };
  }

  async getConversations(): Promise<{ conversations: unknown[] }> {
    return { conversations: (await this.#store()).getConversations() };
  }

  async getConversation(input: unknown): Promise<{ conversation: unknown; members: unknown[] }> {
    const obj = expectObject(input);
    const conversationId = requireString(obj, 'conversationId');
    const store = await this.#store();
    return {
      conversation: store.getConversation(conversationId),
      members: store.getMembers(conversationId),
    };
  }

  async refreshConversation(
    input: unknown,
  ): Promise<{ conversation: unknown; members: unknown[] }> {
    const obj = expectObject(input);
    const conversationId = requireString(obj, 'conversationId');
    const result = await (
      await this.#store()
    ).refreshConversation(await this.#apiForCurrent(), conversationId);
    return { conversation: result.conversation, members: result.members };
  }

  /** 更新本地成员快照中本人显示名 / 头像（资料修改后与 init 校准用）。 */
  async updateSelfProfile(input: unknown): Promise<{ updated: number }> {
    const obj = expectObject(input);
    const rawDisplayName = obj.displayName;
    let displayName: string | undefined;
    if (rawDisplayName !== undefined && rawDisplayName !== null) {
      if (typeof rawDisplayName !== 'string' || rawDisplayName.trim() === '') {
        throw invalidInput('displayName 不能为空');
      }
      displayName = rawDisplayName.trim();
    }
    const rawAvatarUrl = obj.avatarUrl;
    if (rawAvatarUrl !== undefined && rawAvatarUrl !== null && typeof rawAvatarUrl !== 'string') {
      throw invalidInput('avatarUrl 必须是字符串或 null');
    }
    if (displayName === undefined && rawAvatarUrl === undefined) {
      throw invalidInput('缺少需要更新的资料');
    }
    const avatarUrl =
      rawAvatarUrl === undefined
        ? undefined
        : rawAvatarUrl === null || rawAvatarUrl.trim() === ''
          ? null
          : rawAvatarUrl;
    const store = await this.#store();
    const updated = store.updateSelfProfile({
      ...(displayName === undefined ? {} : { displayName }),
      ...(avatarUrl === undefined ? {} : { avatarUrl }),
    });
    return { updated };
  }

  /** 按会话 + seq 下界裁剪本地缓存（入群历史隔离清理旧缓存与附件引用）。 */
  async pruneMessages(
    input: unknown,
  ): Promise<{ removedMessages: number; removedAttachments: number }> {
    const obj = expectObject(input);
    const conversationId = requireString(obj, 'conversationId');
    const maxSeq = requireNumber(obj, 'maxSeq');
    if (maxSeq < 0) throw invalidInput('maxSeq 必须是非负数字');
    const store = await this.#store();
    // 下界夹到当前账号在该会话的入群水位：只允许清理入群前历史（seq <= joinedSeq）。
    const clamped = Math.min(maxSeq, store.selfJoinedSeq(conversationId));
    return store.pruneMessagesUpToSeq(conversationId, clamped);
  }

  async createConversation(input: unknown): Promise<{ created: boolean; conversation: unknown }> {
    const obj = expectObject(input);
    const type = requireString(obj, 'type');
    if (type !== 'direct' && type !== 'group') {
      throw invalidInput('type 必须是 direct 或 group');
    }
    const targetUserId = expectString(obj, 'targetUserId', true);
    const title = expectString(obj, 'title', true);
    const rawMemberIds = obj.memberUserIds;
    let memberUserIds: string[] | undefined;
    if (rawMemberIds !== undefined && rawMemberIds !== null) {
      if (
        !Array.isArray(rawMemberIds) ||
        !rawMemberIds.every((value): value is string => typeof value === 'string' && value !== '')
      ) {
        throw invalidInput('memberUserIds 必须是字符串数组');
      }
      memberUserIds = rawMemberIds;
    }
    const api = await this.#apiForCurrent();
    if (api.createConversation === undefined) {
      throw new ChatStoreError('CHAT_NO_API', '当前 API 不支持创建会话');
    }
    const body: CreateConversationInput = {
      type,
      ...(targetUserId === null ? {} : { targetUserId }),
      ...(title === null ? {} : { title }),
      ...(memberUserIds === undefined ? {} : { memberUserIds }),
    };
    const result = await api.createConversation(body);
    const store = await this.#store();
    store.upsertConversation(result.conversation);
    const stored = store.getConversation(result.conversation.id);
    return { created: result.created, conversation: stored ?? result.conversation };
  }

  /** 幂等获取 / 创建自我会话（type=self），写回本地库并返回最新会话记录。 */
  async getOrCreateSelfConversation(): Promise<{ conversation: unknown }> {
    const api = await this.#apiForCurrent();
    if (api.getOrCreateSelfConversation === undefined) {
      throw new ChatStoreError('CHAT_NO_API', '当前 API 不支持自我会话');
    }
    const result = await api.getOrCreateSelfConversation();
    const store = await this.#store();
    store.upsertConversation(result);
    const stored = store.getConversation(result.id);
    return { conversation: stored ?? result };
  }

  async searchImUsers(input: unknown): Promise<ImUserSearchResult> {
    const obj = expectObject(input);
    const q = requireString(obj, 'q').trim();
    // 与服务端契约一致：q 为 2–32 个 Unicode 码点，limit 为 1–50。
    const qLength = Array.from(q).length;
    if (qLength < 2 || qLength > 32) {
      throw invalidInput('q 长度需为 2–32 个字符');
    }
    const limit = optionalNumber(obj, 'limit');
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 50)) {
      throw invalidInput('limit 需为 1–50 的整数');
    }
    const cursor = expectString(obj, 'cursor', true);
    const api = await this.#apiForCurrent();
    if (api.searchImUsers === undefined) {
      throw new ChatStoreError('CHAT_NO_API', '当前 API 不支持用户搜索');
    }
    const result = await api.searchImUsers({
      q,
      ...(limit === undefined ? {} : { limit }),
      ...(cursor === null ? {} : { cursor }),
    });
    return { items: result.items, nextCursor: result.nextCursor };
  }

  /** 搜索本人可见真人消息内容（q trim 后 1–100 码点；limit 1–50；cursor 分页）。 */
  async searchImMessages(input: unknown): Promise<ImMessageSearchResult> {
    const obj = expectObject(input);
    const q = requireString(obj, 'q').trim();
    const qLength = Array.from(q).length;
    if (qLength < 1 || qLength > 100) {
      throw invalidInput('q 长度需为 1–100 个字符');
    }
    const limit = optionalNumber(obj, 'limit');
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 50)) {
      throw invalidInput('limit 需为 1–50 的整数');
    }
    const rawCursor = expectString(obj, 'cursor', true);
    // 空串视同缺省，避免向 API 发出 `cursor=`（client 只跳过 undefined / null）。
    const cursor = rawCursor === null || rawCursor === '' ? null : rawCursor;
    const api = await this.#apiForCurrent();
    if (api.searchImMessages === undefined) {
      throw new ChatStoreError('CHAT_NO_API', '当前 API 不支持消息搜索');
    }
    const result = await api.searchImMessages({
      q,
      ...(limit === undefined ? {} : { limit }),
      ...(cursor === null ? {} : { cursor }),
    });
    return {
      items: Array.isArray(result.items) ? result.items : [],
      nextCursor: result.nextCursor ?? null,
    };
  }

  async getImUserProfile(input: unknown): Promise<{ user: ImUserSummary }> {
    const obj = expectObject(input);
    const userId = requireString(obj, 'userId');
    const api = await this.#apiForCurrent();
    if (api.getImUserProfile === undefined) {
      throw new ChatStoreError('CHAT_NO_API', '当前 API 不支持用户名片查询');
    }
    return { user: await api.getImUserProfile(userId) };
  }

  /** 通讯录：第一项恒为自己（isSelf），其后为联系人（含备注 / 备注头像 / 标签 / 拉黑状态）。 */
  async listImContacts(): Promise<ImContactListResult> {
    const api = await this.#apiForCurrent();
    if (api.listImContacts === undefined) {
      throw new ChatStoreError('CHAT_NO_API', '当前 API 不支持通讯录');
    }
    const result = await api.listImContacts();
    const items = Array.isArray(result.items) ? result.items : [];
    return {
      items,
      pendingRequestCount:
        typeof result.pendingRequestCount === 'number' &&
        Number.isFinite(result.pendingRequestCount)
          ? result.pendingRequestCount
          : 0,
    };
  }

  /** 设置 / 更新联系人备注、备注头像与标签（PUT 全量替换；省略的字段视为清空）。 */
  async updateImContactMeta(input: unknown): Promise<ImContact> {
    const obj = expectObject(input);
    const userId = requireString(obj, 'userId');
    let remark: string | undefined;
    if (obj.remark !== undefined && obj.remark !== null) {
      const rawRemark = expectString(obj, 'remark');
      if (rawRemark !== null) remark = rawRemark;
    }
    let remarkAvatar: string | null | undefined;
    if (obj.remarkAvatar !== undefined) {
      if (obj.remarkAvatar === null) {
        remarkAvatar = null;
      } else {
        remarkAvatar = expectString(obj, 'remarkAvatar');
      }
    }
    let tags: string[] | undefined;
    if (obj.tags !== undefined && obj.tags !== null) {
      if (!Array.isArray(obj.tags) || !obj.tags.every((item) => typeof item === 'string')) {
        throw invalidInput('tags 必须是字符串数组');
      }
      tags = obj.tags as string[];
    }
    const api = await this.#apiForCurrent();
    if (api.updateImContactMeta === undefined) {
      throw new ChatStoreError('CHAT_NO_API', '当前 API 不支持联系人备注');
    }
    const body: UpdateImContactMetaInput = {
      ...(remark === undefined ? {} : { remark }),
      ...(remarkAvatar === undefined ? {} : { remarkAvatar }),
      ...(tags === undefined ? {} : { tags }),
    };
    return api.updateImContactMeta(userId, body);
  }

  /** 清空联系人备注、备注头像与标签（保留联系人与拉黑状态）。 */
  async clearImContactMeta(input: unknown): Promise<{ ok: true }> {
    const obj = expectObject(input);
    const userId = requireString(obj, 'userId');
    const api = await this.#apiForCurrent();
    if (api.clearImContactMeta === undefined) {
      throw new ChatStoreError('CHAT_NO_API', '当前 API 不支持清空联系人备注');
    }
    await api.clearImContactMeta(userId);
    return { ok: true };
  }

  /** 删除联系人（服务端软删；已有 1:1 会话与历史消息保留；不能删除自己）。 */
  async deleteImContact(input: unknown): Promise<{ ok: true }> {
    const obj = expectObject(input);
    const userId = requireString(obj, 'userId');
    const api = await this.#apiForCurrent();
    if (api.deleteImContact === undefined) {
      throw new ChatStoreError('CHAT_NO_API', '当前 API 不支持删除联系人');
    }
    await api.deleteImContact(userId);
    return { ok: true };
  }

  /** 拉黑联系人（返回 blocked=true 的联系人条目）。 */
  async blockImContact(input: unknown): Promise<ImContact> {
    const obj = expectObject(input);
    const userId = requireString(obj, 'userId');
    const api = await this.#apiForCurrent();
    if (api.blockImContact === undefined) {
      throw new ChatStoreError('CHAT_NO_API', '当前 API 不支持拉黑联系人');
    }
    return api.blockImContact(userId);
  }

  /** 解除拉黑联系人。 */
  async unblockImContact(input: unknown): Promise<ImContact> {
    const obj = expectObject(input);
    const userId = requireString(obj, 'userId');
    const api = await this.#apiForCurrent();
    if (api.unblockImContact === undefined) {
      throw new ChatStoreError('CHAT_NO_API', '当前 API 不支持解除拉黑联系人');
    }
    return api.unblockImContact(userId);
  }

  /** 待处理好友请求列表（仅 pending；我收到的 / 我发出的 / 收到待处理数）。 */
  async listImFriendRequests(): Promise<ImFriendRequestListResult> {
    const api = await this.#apiForCurrent();
    if (api.listImFriendRequests === undefined) {
      throw new ChatStoreError('CHAT_NO_API', '当前 API 不支持好友请求');
    }
    const result = await api.listImFriendRequests();
    const received = Array.isArray(result.received) ? result.received : [];
    const sent = Array.isArray(result.sent) ? result.sent : [];
    return {
      received,
      sent,
      pendingCount:
        typeof result.pendingCount === 'number' && Number.isFinite(result.pendingCount)
          ? result.pendingCount
          : received.length,
    };
  }

  /** 发送好友请求（targetUserId + 可选 ≤200 字验证消息）。 */
  async createImFriendRequest(input: unknown): Promise<ImFriendRequest> {
    const obj = expectObject(input);
    const targetUserId = requireString(obj, 'targetUserId');
    let message: string | undefined;
    if (obj.message !== undefined && obj.message !== null) {
      const rawMessage = expectString(obj, 'message');
      if (rawMessage !== null) message = rawMessage;
    }
    if (message !== undefined && Array.from(message.trim()).length > 200) {
      throw invalidInput('message 不能超过 200 个字符');
    }
    const api = await this.#apiForCurrent();
    if (api.createImFriendRequest === undefined) {
      throw new ChatStoreError('CHAT_NO_API', '当前 API 不支持好友请求');
    }
    const body: CreateImFriendRequestInput = {
      targetUserId,
      ...(message === undefined ? {} : { message }),
    };
    return api.createImFriendRequest(body);
  }

  /** 同意收到的好友请求（仅接收方）。 */
  async acceptImFriendRequest(input: unknown): Promise<ImFriendRequest> {
    const obj = expectObject(input);
    const requestId = requireString(obj, 'requestId');
    const api = await this.#apiForCurrent();
    if (api.acceptImFriendRequest === undefined) {
      throw new ChatStoreError('CHAT_NO_API', '当前 API 不支持好友请求');
    }
    return api.acceptImFriendRequest(requestId);
  }

  /** 拒绝收到的好友请求（仅接收方）。 */
  async rejectImFriendRequest(input: unknown): Promise<ImFriendRequest> {
    const obj = expectObject(input);
    const requestId = requireString(obj, 'requestId');
    const api = await this.#apiForCurrent();
    if (api.rejectImFriendRequest === undefined) {
      throw new ChatStoreError('CHAT_NO_API', '当前 API 不支持好友请求');
    }
    return api.rejectImFriendRequest(requestId);
  }

  async #syncConversationAfterMutation(
    api: ChatApi,
    conversationId: string,
    snapshot?: ServerConversation,
  ): Promise<{ conversation: unknown; members: unknown[] }> {
    const store = await this.#store();
    if (snapshot !== undefined) store.upsertConversation(snapshot);
    try {
      const result = await store.refreshConversation(api, conversationId);
      return { conversation: result.conversation, members: result.members };
    } catch (error) {
      // 变更已成功时，拉取详情失败不把整个操作报告为失败：返回已 upsert / 本地已有快照。
      const conversation = store.getConversation(conversationId);
      if (conversation === null) throw error;
      return { conversation, members: store.getMembers(conversationId) };
    }
  }

  async updateConversation(input: unknown): Promise<{ conversation: unknown; members: unknown[] }> {
    const obj = expectObject(input);
    const conversationId = requireString(obj, 'conversationId');
    const title = expectString(obj, 'title', true);
    const avatarUrl = expectString(obj, 'avatarUrl', true);
    const announcement = expectString(obj, 'announcement', true);
    if (title === null && avatarUrl === null && announcement === null) {
      throw invalidInput('至少提供 title / avatarUrl / announcement 之一');
    }
    const api = await this.#apiForCurrent();
    if (api.updateConversation === undefined) {
      throw new ChatStoreError('CHAT_NO_API', '当前 API 不支持修改群聊信息');
    }
    const snapshot = await api.updateConversation(conversationId, {
      ...(title === null ? {} : { title }),
      ...(avatarUrl === null ? {} : { avatarUrl }),
      ...(announcement === null ? {} : { announcement }),
    });
    return this.#syncConversationAfterMutation(api, conversationId, snapshot);
  }

  async addConversationMembers(
    input: unknown,
  ): Promise<{ conversation: unknown; members: unknown[] }> {
    const obj = expectObject(input);
    const conversationId = requireString(obj, 'conversationId');
    const userIds = requireStringArray(obj, 'userIds');
    const api = await this.#apiForCurrent();
    if (api.addConversationMembers === undefined) {
      throw new ChatStoreError('CHAT_NO_API', '当前 API 不支持邀请群成员');
    }
    const snapshot = await api.addConversationMembers(conversationId, { userIds });
    return this.#syncConversationAfterMutation(api, conversationId, snapshot);
  }

  async removeConversationMember(
    input: unknown,
  ): Promise<{ conversation: unknown | null; members: unknown[] }> {
    const obj = expectObject(input);
    const conversationId = requireString(obj, 'conversationId');
    const userId = requireString(obj, 'userId');
    const api = await this.#apiForCurrent();
    if (api.removeConversationMember === undefined) {
      throw new ChatStoreError('CHAT_NO_API', '当前 API 不支持移除群成员');
    }
    const store = await this.#store();
    await api.removeConversationMember(conversationId, userId);
    if (userId === store.accountId) {
      // 自己被移出 / 自行移除：本地标记 left，不再拉取详情（已非成员会被拒绝）。
      // 返回的成员列表只保留 active 成员：本人已置 left，不再属于该群。
      store.markConversationLeft(conversationId, userId);
      return {
        conversation: null,
        members: store.getMembers(conversationId).filter((member) => member.status === 'active'),
      };
    }
    return this.#syncConversationAfterMutation(api, conversationId);
  }

  async updateConversationMemberRole(
    input: unknown,
  ): Promise<{ conversation: unknown; members: unknown[] }> {
    const obj = expectObject(input);
    const conversationId = requireString(obj, 'conversationId');
    const userId = requireString(obj, 'userId');
    const role = requireString(obj, 'role');
    if (role !== 'owner' && role !== 'admin' && role !== 'member') {
      throw invalidInput('role 必须是 owner / admin / member');
    }
    const api = await this.#apiForCurrent();
    if (api.updateConversationMemberRole === undefined) {
      throw new ChatStoreError('CHAT_NO_API', '当前 API 不支持调整成员角色');
    }
    const snapshot = await api.updateConversationMemberRole(conversationId, userId, { role });
    return this.#syncConversationAfterMutation(api, conversationId, snapshot);
  }

  async leaveConversation(input: unknown): Promise<{ ok: true }> {
    const obj = expectObject(input);
    const conversationId = requireString(obj, 'conversationId');
    const api = await this.#apiForCurrent();
    if (api.leaveConversation === undefined) {
      throw new ChatStoreError('CHAT_NO_API', '当前 API 不支持退出群聊');
    }
    const store = await this.#store();
    await api.leaveConversation(conversationId);
    store.markConversationLeft(conversationId);
    return { ok: true };
  }

  async getAttachment(input: unknown): Promise<{ attachment: unknown }> {
    const obj = expectObject(input);
    const attachmentId = requireString(obj, 'attachmentId');
    return { attachment: (await this.#store()).getAttachment(attachmentId) };
  }

  async readAttachment(input: unknown): Promise<unknown> {
    const obj = expectObject(input);
    const attachmentId = requireString(obj, 'attachmentId');
    const maxBytes = optionalNumber(obj, 'maxBytes');
    const variant = optionalVariant(obj);
    return (await this.#store()).readLocalAttachment(attachmentId, {
      ...(maxBytes === undefined ? {} : { maxBytes }),
      ...(variant === undefined ? {} : { variant }),
    });
  }

  async getMessages(input: unknown): Promise<{ items: unknown[]; hasMore: boolean }> {
    const obj = expectObject(input);
    const conversationId = requireString(obj, 'conversationId');
    const limit = optionalNumber(obj, 'limit');
    const beforeSeq = optionalNumber(obj, 'beforeSeq');
    const afterSeq = optionalNumber(obj, 'afterSeq');
    const result = (await this.#store()).listMessages(conversationId, {
      ...(limit === undefined ? {} : { limit }),
      ...(beforeSeq === undefined ? {} : { beforeSeq }),
      ...(afterSeq === undefined ? {} : { afterSeq }),
    });
    return { items: result.items, hasMore: result.hasMore };
  }

  /** 加载包含指定 seq 的消息窗口（搜索结果跳转到本地未缓存消息）。 */
  async getMessagesAround(input: unknown): Promise<{ items: unknown[]; hasMore: boolean }> {
    const obj = expectObject(input);
    const conversationId = requireString(obj, 'conversationId');
    const seq = requireNumber(obj, 'seq');
    if (!Number.isInteger(seq) || seq <= 0) throw invalidInput('seq 必须是正整数');
    const limit = optionalNumber(obj, 'limit');
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 50)) {
      throw invalidInput('limit 需为 1–50 的整数');
    }
    const api = await this.#apiForCurrent();
    return (await this.#store()).loadMessagesAround(api, conversationId, seq, {
      ...(limit === undefined ? {} : { limit }),
    });
  }

  async sendText(input: unknown): Promise<{ message: unknown }> {
    const obj = expectObject(input);
    const conversationId = requireString(obj, 'conversationId');
    const text = expectString(obj, 'text');
    if (text === null) throw invalidInput('text 不能为空');
    const replyToId = expectString(obj, 'replyToId', true);
    const clientMessageId = expectString(obj, 'clientMessageId', true);
    return {
      message: (await this.#store()).sendTextMessage(conversationId, {
        text,
        ...(replyToId === null ? {} : { replyToId }),
        ...(clientMessageId === null ? {} : { clientMessageId }),
      }),
    };
  }

  async sendAttachment(input: unknown): Promise<{ message: unknown; attachment: unknown }> {
    const obj = expectObject(input);
    const conversationId = requireString(obj, 'conversationId');
    const fileName = requireString(obj, 'fileName');
    const messageType = requireString(obj, 'messageType');
    if (
      messageType !== 'image' &&
      messageType !== 'video' &&
      messageType !== 'voice' &&
      messageType !== 'file'
    ) {
      throw invalidInput('messageType 必须是 image / video / voice / file');
    }
    const caption = expectString(obj, 'caption', true);
    const replyToId = expectString(obj, 'replyToId', true);
    const clientMessageId = expectString(obj, 'clientMessageId', true);
    const durationMs = optionalNumber(obj, 'durationMs');
    const bytesBase64 = expectString(obj, 'bytesBase64', true);
    if (bytesBase64 === null) {
      // 只接受 renderer 传来的字节内容；不接受任意本机路径（sourcePath 会突破「渲染层不直连文件系统」边界）。
      throw invalidInput('缺少附件内容');
    }
    const result = (await this.#store()).sendAttachmentMessage(conversationId, {
      fileName,
      messageType,
      bytes: new Uint8Array(Buffer.from(bytesBase64, 'base64')),
      ...(caption === null ? {} : { caption }),
      ...(durationMs === undefined ? {} : { durationMs }),
      ...(replyToId === null ? {} : { replyToId }),
      ...(clientMessageId === null ? {} : { clientMessageId }),
    });
    return { message: result.message, attachment: result.attachment };
  }

  async retryMessage(input: unknown): Promise<{ ok: boolean }> {
    const obj = expectObject(input);
    const localId = requireString(obj, 'localId');
    return { ok: (await this.#store()).retryFailedMessage(localId) };
  }

  async flushOutbox(): Promise<SendOutboxChangesResult> {
    return (await this.#store()).flushOutboxWithChanges(await this.#apiForCurrent());
  }

  async sync(): Promise<SyncOnceChangesResult> {
    return (await this.#store()).syncOnceWithChanges(await this.#apiForCurrent());
  }

  async loadOlderMessages(input: unknown): Promise<{ items: unknown[]; hasMore: boolean }> {
    const obj = expectObject(input);
    const conversationId = requireString(obj, 'conversationId');
    const limit = optionalNumber(obj, 'limit');
    const beforeSeq = optionalNumber(obj, 'beforeSeq');
    return (await this.#store()).loadOlderMessages(await this.#apiForCurrent(), conversationId, {
      ...(limit === undefined ? {} : { limit }),
      ...(beforeSeq === undefined ? {} : { beforeSeq }),
    });
  }

  async syncConversation(input: unknown): Promise<{ fetched: number }> {
    const obj = expectObject(input);
    const conversationId = requireString(obj, 'conversationId');
    return (await this.#store()).fillConversationGap(await this.#apiForCurrent(), conversationId);
  }

  async downloadAttachment(input: unknown): Promise<unknown> {
    const obj = expectObject(input);
    const attachmentId = requireString(obj, 'attachmentId');
    const variant = optionalVariant(obj);
    return (await this.#store()).downloadAttachment(await this.#apiForCurrent(), attachmentId, {
      ...(this.#deps.fetch === undefined ? {} : { fetch: this.#deps.fetch }),
      ...(variant === undefined ? {} : { variant }),
    });
  }

  async getAttachmentLocalPath(input: unknown): Promise<unknown> {
    const obj = expectObject(input);
    const attachmentId = requireString(obj, 'attachmentId');
    const variant = optionalVariant(obj);
    return (await this.#store()).getLocalAttachmentPath(attachmentId, {
      ...(variant === undefined ? {} : { variant }),
    });
  }

  async getAttachmentUrl(input: unknown): Promise<unknown> {
    const obj = expectObject(input);
    const attachmentId = requireString(obj, 'attachmentId');
    const variant = optionalVariant(obj);
    const result = await (
      await this.#store()
    ).getAttachmentUrl(await this.#apiForCurrent(), attachmentId, {
      ...(variant === undefined ? {} : { variant }),
    });
    // 渲染层只拿主进程媒体代理协议 URL，不下发预签名远程 URL（也不带入 variants 里的签名 URL）。
    const variants: typeof result.variants = {};
    for (const key of ['thumb', 'preview', 'original'] as const) {
      const item = result.variants[key];
      if (item === undefined) continue;
      const itemVariant = item.variant ?? key;
      variants[itemVariant] = {
        ...item,
        variant: itemVariant,
        url: buildChatMediaUrl(attachmentId, itemVariant),
      };
    }
    return {
      ...result,
      url: buildChatMediaUrl(attachmentId, result.resolvedVariant),
      variants,
    };
  }

  /**
   * 主进程媒体代理专用（不注册到 IPC）：换取上游预签名地址与元数据给 `kepcup-chat:`
   * 协议处理器转发取流。与其它入口一样校验当前登录账号与当前打开库一致。
   */
  async resolveAttachmentMedia(input: unknown): Promise<{
    url: string;
    expiresAt: string;
    fileName: string;
    mime: string;
    sizeBytes: number;
    sha256: string;
    resolvedVariant: AttachmentVariant;
    state: 'full' | 'placeholder';
  }> {
    const obj = expectObject(input);
    const attachmentId = requireString(obj, 'attachmentId');
    const variant = optionalVariant(obj) ?? 'original';
    const resolved = await (
      await this.#store()
    ).getAttachmentUrl(await this.#apiForCurrent(), attachmentId, { variant });
    return {
      url: resolved.url,
      expiresAt: resolved.expiresAt,
      fileName: resolved.fileName,
      mime: resolved.mime,
      sizeBytes: resolved.sizeBytes,
      sha256: resolved.sha256,
      resolvedVariant: resolved.resolvedVariant,
      state: resolved.state,
    };
  }

  async markRead(input: unknown): Promise<{ lastReadSeq: number }> {
    const obj = expectObject(input);
    const conversationId = requireString(obj, 'conversationId');
    const seq = requireNumber(obj, 'seq');
    return { lastReadSeq: (await this.#store()).markReadLocal(conversationId, seq) };
  }

  async queuePendingAction(input: unknown): Promise<{ id: string }> {
    const obj = expectObject(input);
    const actionType = requireString(obj, 'actionType');
    if (actionType !== 'read' && actionType !== 'recall' && actionType !== 'report') {
      throw invalidInput('actionType 不合法');
    }
    const conversationId = expectString(obj, 'conversationId', true);
    const payload = asRecordOrThrow(obj.payload);
    return {
      id: (await this.#store()).queuePendingAction(actionType, conversationId, payload),
    };
  }

  async flushPendingActions(): Promise<ProcessActionsChangesResult> {
    return (await this.#store()).processPendingActionsWithChanges(await this.#apiForCurrent());
  }

  async clearConversation(
    input: unknown,
  ): Promise<{ removedMessages: number; removedAttachments: number }> {
    const obj = expectObject(input);
    const conversationId = requireString(obj, 'conversationId');
    return (await this.#store()).clearConversation(conversationId);
  }

  async setAttachmentLimit(input: unknown): Promise<{ evicted: string[]; freedBytes: number }> {
    const obj = expectObject(input);
    const limitBytes = requireNumber(obj, 'limitBytes');
    return (await this.#store()).setAttachmentLimit(limitBytes);
  }

  async usage(): Promise<unknown> {
    return (await this.#store()).getUsage();
  }
}

function asRecordOrThrow(value: unknown): Record<string, unknown> {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) throw invalidInput('payload 不合法');
  return value as Record<string, unknown>;
}
