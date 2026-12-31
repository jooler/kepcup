/**
 * 全局搜索「真人对话（Connect IM）」匹配的纯逻辑与服务端搜索控制器。
 *
 * 覆盖：
 * - 真人成员：本地会话成员表（含自己，按 displayName 匹配）+ 服务端 searchImUsers
 *   远程结果（≥2 字符才触发，失败静默丢弃）；
 * - 群聊名称：本地 Connect 群聊会话标题匹配；
 * - 消息内容：服务端 `searchImMessages`（1–100 码点，防抖 + 代次丢弃，错误按可读提示暴露，
 *   不静默吞掉；见 docs/design/71-connect.md §11.24）。
 *
 * 本模块不碰 DOM、不直接调 RPC，可在 node 环境单测。
 */
import type {
  ConversationRecord,
  ImContact,
  ImMessageSearchHit,
  ImMessageSearchResult,
  ImUserSummary,
  MemberRecord,
} from '@kepcup/chat-store';
import type { ConnectImStatus } from '../connect-im/connect-im.svelte';
import { conversationTitle } from '../connect-im/connect-im-format';
import {
  contactAvatarUrl,
  contactDisplayNameForUser,
  contactRemarkNameForUser,
} from '../contacts/contact-edit';
import { MAX_USER_SEARCH_LENGTH, MIN_USER_SEARCH_LENGTH } from '../connect-im/connect-im-users';

/** 远程用户搜索防抖窗口（ms）。 */
export const CONNECT_USER_SEARCH_DEBOUNCE_MS = 250;
/** 服务端 searchImUsers 要求的最小查询长度（trim 后 2 个 Unicode 码点）。 */
export const CONNECT_USER_SEARCH_MIN_LENGTH = MIN_USER_SEARCH_LENGTH;
/** 服务端 searchImUsers 允许的最大查询长度（trim 后 32 个 Unicode 码点）。 */
export const CONNECT_USER_SEARCH_MAX_LENGTH = MAX_USER_SEARCH_LENGTH;

/** 查询长度按 Unicode 码点计（与 Go rune 数 / 服务端校验一致；emoji 记 1 而不是 UTF-16 的 2）。 */
export function connectSearchQueryLength(query: string): number {
  return Array.from(query.trim()).length;
}
/** 真人成员结果上限（本地 + 远程合并后）。 */
export const CONNECT_MEMBER_CAP = 6;
/** 真人群聊结果上限。 */
export const CONNECT_GROUP_CAP = 6;

/** 真人消息内容搜索防抖窗口（ms）。 */
export const CONNECT_MESSAGE_SEARCH_DEBOUNCE_MS = 250;
/** 服务端 searchImMessages 要求的最小长度（trim 后 1 个 Unicode 码点）。 */
export const CONNECT_MESSAGE_SEARCH_MIN_LENGTH = 1;
/** 服务端 searchImMessages 允许的最大长度（trim 后 100 个 Unicode 码点）。 */
export const CONNECT_MESSAGE_SEARCH_MAX_LENGTH = 100;
/** 单次请求的命中条数上限（服务端 limit 1–50，与本地消息搜索一致取 20）。 */
export const CONNECT_MESSAGE_SEARCH_LIMIT = 20;
/** 搜索结果行渲染上限。 */
export const CONNECT_MESSAGE_SEARCH_CAP = 20;

export interface ConnectMemberHit {
  userId: string;
  displayName: string;
  avatarUrl: string | null;
  /** 已有 1:1（或自我）会话 id；null = 点开时再 createDirect。 */
  conversationId: string | null;
  /** 是否当前用户自己（点击打开自我会话）。 */
  isSelf: boolean;
}

export interface ConnectGroupHit {
  conversationId: string;
  title: string;
  avatarUrl: string | null;
}

export interface ConnectLocalSearchInput {
  conversations: readonly ConversationRecord[];
  membersByConversation: Readonly<Record<string, readonly MemberRecord[] | undefined>>;
  selfUserId: string | null;
  selfDisplayName: string | null;
  selfAvatarUrl?: string | null;
  /** 通讯录（用于备注名 / 备注头像优先展示与匹配）。 */
  contacts?: readonly ImContact[];
  query: string;
}

export interface ConnectLocalSearchResult {
  members: ConnectMemberHit[];
  groups: ConnectGroupHit[];
}

/** 1:1 对端用户 id → 已有单聊会话 id 的映射（用于成员命中回填 conversationId）。 */
export function buildDirectConversationMap(
  conversations: readonly ConversationRecord[],
  membersByConversation: Readonly<Record<string, readonly MemberRecord[] | undefined>>,
  selfUserId: string | null,
): Map<string, string> {
  const map = new Map<string, string>();
  for (const conversation of conversations) {
    if (conversation.type !== 'direct') continue;
    const list = membersByConversation[conversation.conversationId] ?? [];
    const peerId = directPeerUserId(conversation, list, selfUserId);
    if (peerId !== null) map.set(peerId, conversation.conversationId);
  }
  return map;
}

/** 1:1 会话的对端用户 id（优先 active 成员）。 */
export function directPeerUserId(
  conversation: Pick<ConversationRecord, 'type'>,
  members: readonly MemberRecord[],
  selfUserId: string | null,
): string | null {
  if (conversation.type !== 'direct') return null;
  const peer =
    members.find((member) => member.userId !== selfUserId && member.status === 'active') ??
    members.find((member) => member.userId !== selfUserId);
  return peer?.userId ?? null;
}

/**
 * 本地匹配：真人成员（所有会话成员表去重 + 当前用户自己）+ 真人群聊名称。
 * 大小写不敏感子串匹配；query 为空返回空结果。
 */
export function matchConnectLocals(input: ConnectLocalSearchInput): ConnectLocalSearchResult {
  const q = input.query.trim().toLowerCase();
  if (q.length === 0) return { members: [], groups: [] };

  const directByUser = buildDirectConversationMap(
    input.conversations,
    input.membersByConversation,
    input.selfUserId,
  );
  const selfConversation =
    input.conversations.find((conversation) => conversation.type === 'self') ?? null;
  const selfConversationId = selfConversation?.conversationId ?? null;

  const members = new Map<string, ConnectMemberHit>();

  // 当前用户自己：成员表里的本人 displayName 优先，其次账号 displayName。
  if (input.selfUserId !== null) {
    const selfMemberName =
      selfConversationId === null
        ? ''
        : (
            (input.membersByConversation[selfConversationId] ?? []).find(
              (member) => member.userId === input.selfUserId,
            )?.displayName ?? ''
          ).trim();
    const ownName = selfMemberName !== '' ? selfMemberName : (input.selfDisplayName ?? '').trim();
    if (ownName !== '' && ownName.toLowerCase().includes(q)) {
      members.set(input.selfUserId, {
        userId: input.selfUserId,
        displayName: ownName,
        avatarUrl: input.selfAvatarUrl ?? null,
        conversationId: selfConversationId,
        isSelf: true,
      });
    }
  }

  // 其余成员：来自所有会话的成员表（跳过自己，已单独处理），按 userId 去重。
  // 展示名与头像：通讯录备注名 / 备注头像优先；备注名和原始 displayName 都参与匹配。
  const contacts = input.contacts ?? [];
  for (const conversation of input.conversations) {
    const list = input.membersByConversation[conversation.conversationId] ?? [];
    for (const member of list) {
      if (member.userId === input.selfUserId) continue;
      const originalName = (member.displayName ?? '').trim();
      // 成员快照显示名为空但有备注名时仍参与搜索（备注名优先展示与匹配）。
      if (
        originalName === '' &&
        contactRemarkNameForUser(contacts, member.userId, input.selfUserId) === null
      ) {
        continue;
      }
      const displayName = contactDisplayNameForUser(
        contacts,
        member.userId,
        originalName,
        input.selfUserId,
      );
      const matchedName =
        originalName.toLowerCase().includes(q) || displayName.toLowerCase().includes(q);
      if (!matchedName) continue;
      if (members.has(member.userId)) continue;
      const contact = contacts.find((item) => item.userId === member.userId);
      members.set(member.userId, {
        userId: member.userId,
        displayName,
        avatarUrl: contactAvatarUrl(contact, member.avatarUrl ?? null),
        conversationId: directByUser.get(member.userId) ?? null,
        isSelf: false,
      });
    }
  }

  const groups: ConnectGroupHit[] = [];
  for (const conversation of input.conversations) {
    if (conversation.type !== 'group') continue;
    const list = input.membersByConversation[conversation.conversationId] ?? [];
    const title = conversationTitle(
      conversation,
      list,
      input.selfUserId,
      input.selfDisplayName,
      contacts,
    ).trim();
    if (title === '' || !title.toLowerCase().includes(q)) continue;
    groups.push({
      conversationId: conversation.conversationId,
      title,
      avatarUrl: conversation.avatarUrl ?? null,
    });
  }

  return {
    members: [...members.values()].slice(0, CONNECT_MEMBER_CAP),
    groups: groups.slice(0, CONNECT_GROUP_CAP),
  };
}

/**
 * 合并服务端用户搜索结果（按 userId 去重，本地结果在前，封顶 CONNECT_MEMBER_CAP）。
 * directByUser 提供时，远程命中若已有 1:1 会话也回填 conversationId（点开直接复用，不重复建聊）。
 */
export function mergeConnectUserHits(
  local: readonly ConnectMemberHit[],
  users: readonly ImUserSummary[],
  directByUser?: ReadonlyMap<string, string> | null,
  contacts: readonly ImContact[] = [],
  selfUserId: string | null = null,
): ConnectMemberHit[] {
  const out = [...local];
  const seen = new Set(local.map((member) => member.userId));
  for (const user of users) {
    if (seen.has(user.userId)) continue;
    seen.add(user.userId);
    const contact = contacts.find((item) => item.userId === user.userId);
    out.push({
      userId: user.userId,
      displayName: contactDisplayNameForUser(contacts, user.userId, user.displayName, selfUserId),
      avatarUrl: contactAvatarUrl(contact, user.avatarUrl ?? null),
      conversationId: directByUser?.get(user.userId) ?? null,
      isSelf: false,
    });
  }
  return out.slice(0, CONNECT_MEMBER_CAP);
}

export interface ConnectUserSearchResult {
  query: string;
  users: ImUserSummary[];
}

export interface ConnectUserSearchControllerDeps {
  search: (query: string) => Promise<ImUserSummary[]>;
  onResult: (result: ConnectUserSearchResult) => void;
  onPendingChange?: (pending: boolean) => void;
  debounceMs?: number;
}

/**
 * 远程用户搜索控制器：防抖 + 代次丢弃（慢请求晚回来不覆盖新查询结果）；
 * 查询短于服务端最小长度（2）直接清空、不发请求。
 */
export class ConnectUserSearchController {
  readonly #deps: ConnectUserSearchControllerDeps;
  readonly #debounceMs: number;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #generation = 0;
  #pending = false;

  constructor(deps: ConnectUserSearchControllerDeps) {
    this.#deps = deps;
    this.#debounceMs = deps.debounceMs ?? CONNECT_USER_SEARCH_DEBOUNCE_MS;
  }

  update(rawQuery: string): void {
    const query = rawQuery.trim();
    const generation = (this.#generation += 1);
    if (this.#timer !== null) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
    const length = connectSearchQueryLength(query);
    if (length < CONNECT_USER_SEARCH_MIN_LENGTH || length > CONNECT_USER_SEARCH_MAX_LENGTH) {
      this.#setPending(false);
      this.#deps.onResult({ query: '', users: [] });
      return;
    }
    this.#setPending(true);
    this.#timer = setTimeout(() => {
      this.#timer = null;
      void this.#run(query, generation);
    }, this.#debounceMs);
  }

  dispose(): void {
    this.#generation += 1;
    if (this.#timer !== null) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
    this.#pending = false;
  }

  async #run(query: string, generation: number): Promise<void> {
    let users: ImUserSummary[];
    try {
      users = await this.#deps.search(query);
    } catch {
      users = [];
    }
    if (generation !== this.#generation) return;
    this.#setPending(false);
    this.#deps.onResult({ query, users: users.slice(0, CONNECT_MEMBER_CAP) });
  }

  #setPending(pending: boolean): void {
    if (this.#pending === pending) return;
    this.#pending = pending;
    this.#deps.onPendingChange?.(pending);
  }
}

/** 真人消息搜索的可读错误类型（由组件映射到 i18n 文案）。 */
export type ConnectMessageSearchError = 'too-long' | 'rate-limited' | 'unavailable' | 'failed';

export interface ConnectMessageSearchResultState {
  query: string;
  hits: ImMessageSearchHit[];
  nextCursor: string | null;
  error: ConnectMessageSearchError | null;
}

export interface ConnectMessageSearchControllerDeps {
  search: (query: string, limit: number) => Promise<ImMessageSearchResult>;
  onResult: (result: ConnectMessageSearchResultState) => void;
  onPendingChange?: (pending: boolean) => void;
  debounceMs?: number;
  limit?: number;
}

/** 从错误（含 cause 链 / IPC JSON 错误载荷）提取 Connect / ChatStore 错误码。 */
export function connectErrorCode(error: unknown): string | null {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current !== null && current !== undefined; depth += 1) {
    if (typeof current !== 'object') break;
    const candidate = current as { code?: unknown; message?: unknown; cause?: unknown };
    if (typeof candidate.code === 'string' && candidate.code !== '') return candidate.code;
    if (typeof candidate.message === 'string') {
      try {
        const parsed: unknown = JSON.parse(candidate.message);
        if (parsed !== null && typeof parsed === 'object') {
          const code = (parsed as { code?: unknown }).code;
          if (typeof code === 'string' && code !== '') return code;
        }
      } catch {
        // 非 JSON 错误消息：继续沿 cause 查找。
      }
    }
    current = candidate.cause;
  }
  return null;
}

/** 按错误码归类真人消息搜索错误（429 → rate-limited；能力缺失 / 未登录 → unavailable）。 */
export function classifyConnectMessageSearchError(error: unknown): ConnectMessageSearchError {
  const code = connectErrorCode(error);
  if (code === 'IM_RATE_LIMITED') return 'rate-limited';
  if (code === 'IM_DISABLED' || code === 'CHAT_NO_API' || code === 'CHAT_NOT_OPEN') {
    return 'unavailable';
  }
  return 'failed';
}

/** 真人消息搜索可用性门控：skip = 未就绪静默为空；unavailable = 旧 preload 缺能力；search = 发起请求。 */
export type ConnectMessageSearchGate = 'skip' | 'unavailable' | 'search';

/**
 * 真人消息搜索的可用性门控（与成员远程搜索一致，未就绪不报错）：
 * - Connect 未就绪（idle / loading / unauthenticated / error）→ `'skip'`：静默为空，
 *   不请求也不显示错误条（未登录不是「版本不支持」）；
 * - 已就绪但 preload 缺少 `searchImMessages` → `'unavailable'`：提示重启应用；
 * - 其余 → `'search'`：正常调用服务端消息搜索。
 */
export function connectMessageSearchGate(
  status: ConnectImStatus,
  searchMessagesAvailable: boolean,
): ConnectMessageSearchGate {
  if (status !== 'ready') return 'skip';
  if (!searchMessagesAvailable) return 'unavailable';
  return 'search';
}

export interface ConnectMessageSearchRequestDeps {
  status: ConnectImStatus;
  searchMessagesAvailable: boolean;
  searchMessages: (query: string, limit: number) => Promise<ImMessageSearchResult>;
}

/**
 * 真人消息搜索回调（`ConnectMessageSearchController` 的 `search`）：
 * 每次调用读取当前 Connect 状态过门控——未就绪静默返回空结果、不调用 `searchMessages`；
 * ready 但旧 preload 缺 `searchImMessages` 抛 `CHAT_NO_API` 提示重启；否则调用服务端搜索。
 * 组件与单测共用本函数，测试不再复刻门控分支。
 */
export function connectMessageSearchRequest(
  deps: () => ConnectMessageSearchRequestDeps,
): (query: string, limit: number) => Promise<ImMessageSearchResult> {
  return async (query, limit) => {
    const { status, searchMessagesAvailable, searchMessages } = deps();
    const gate = connectMessageSearchGate(status, searchMessagesAvailable);
    if (gate === 'skip') return { items: [], nextCursor: null };
    if (gate === 'unavailable') {
      throw Object.assign(new Error('unavailable'), { code: 'CHAT_NO_API' });
    }
    return searchMessages(query, limit);
  };
}

/**
 * 服务端真人消息搜索控制器：250ms 防抖 + 代次丢弃；trim 后按 Unicode 码点校验长度，
 * 空查询立即清空，超长（>100 码点）直接给 `too-long` 错误不发请求（`+` 前缀原样保留）。
 */
export class ConnectMessageSearchController {
  readonly #deps: ConnectMessageSearchControllerDeps;
  readonly #debounceMs: number;
  readonly #limit: number;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #generation = 0;
  #pending = false;

  constructor(deps: ConnectMessageSearchControllerDeps) {
    this.#deps = deps;
    this.#debounceMs = deps.debounceMs ?? CONNECT_MESSAGE_SEARCH_DEBOUNCE_MS;
    this.#limit = deps.limit ?? CONNECT_MESSAGE_SEARCH_LIMIT;
  }

  update(rawQuery: string): void {
    const query = rawQuery.trim();
    const generation = (this.#generation += 1);
    if (this.#timer !== null) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
    const length = connectSearchQueryLength(query);
    if (length === 0) {
      this.#setPending(false);
      this.#deps.onResult({ query: '', hits: [], nextCursor: null, error: null });
      return;
    }
    if (length > CONNECT_MESSAGE_SEARCH_MAX_LENGTH) {
      this.#setPending(false);
      this.#deps.onResult({ query, hits: [], nextCursor: null, error: 'too-long' });
      return;
    }
    this.#setPending(true);
    this.#timer = setTimeout(() => {
      this.#timer = null;
      void this.#run(query, generation);
    }, this.#debounceMs);
  }

  dispose(): void {
    this.#generation += 1;
    if (this.#timer !== null) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
    this.#pending = false;
  }

  async #run(query: string, generation: number): Promise<void> {
    let state: ConnectMessageSearchResultState;
    try {
      const result = await this.#deps.search(query, this.#limit);
      state = {
        query,
        hits: result.items.slice(0, CONNECT_MESSAGE_SEARCH_CAP),
        nextCursor: result.nextCursor ?? null,
        error: null,
      };
    } catch (error) {
      state = {
        query,
        hits: [],
        nextCursor: null,
        error: classifyConnectMessageSearchError(error),
      };
    }
    if (generation !== this.#generation) return;
    this.#setPending(false);
    this.#deps.onResult(state);
  }

  #setPending(pending: boolean): void {
    if (this.#pending === pending) return;
    this.#pending = pending;
    this.#deps.onPendingChange?.(pending);
  }
}

/** 命中行的会话标题：优先服务端解析的 conversationTitle，空串时回退本地会话标题。 */
export function connectMessageHitTitle(
  hit: Pick<ImMessageSearchHit, 'conversationTitle'>,
  fallbackTitle: string | null | undefined,
): string {
  const remote = hit.conversationTitle.trim();
  if (remote !== '') return remote;
  return (fallbackTitle ?? '').trim();
}
