/**
 * 左栏全局搜索的「搜索范围」设置（纯逻辑，可在 node 环境单测）：
 * 按「对话 / 联系人」六类过滤搜索结果——只看条目的语义类型，与数据来自
 * 本机 / team-server / Connect 端无关。
 *
 * - 对话：与数字员工的对话（direct）、项目组对话（project）、与真人的对话
 *   （team dm、Connect direct / group / self）、数字员工间的对话（bot_direct 配对会话）；
 * - 联系人：数字员工（各端 Bot）、真人联系人（Connect 通讯录 / 成员、team-server 好友）。
 *
 * 勾选状态是本机渲染层的 UI 偏好，按既有本机偏好惯例存 localStorage（同侧栏宽度 /
 * 待安装记录），不进 core 设置目录；localStorage 不可用或数据损坏时回退全选。
 */

import type { ImMessageSearchConversationType } from '@kepcup/chat-store';
import type { ConversationType } from '@kepcup/shared';

export const SEARCH_SCOPE_STORAGE_KEY = 'kepcup.search.scope.v1';
/** 存储载荷版本号（结构变化时递增；版本不符回退默认全选）。 */
export const SEARCH_SCOPE_STORAGE_VERSION = 1;

/** 「对话」范围选项，顺序即设置面板展示顺序。 */
export const CONVERSATION_SCOPE_KINDS = [
  'botConversation',
  'projectConversation',
  'humanConversation',
  'botPairConversation',
] as const;

/** 「联系人」范围选项，顺序即设置面板展示顺序。 */
export const CONTACT_SCOPE_KINDS = ['botContact', 'humanContact'] as const;

export type ConversationScopeKind = (typeof CONVERSATION_SCOPE_KINDS)[number];
export type ContactScopeKind = (typeof CONTACT_SCOPE_KINDS)[number];
export type SearchScopeKind = ConversationScopeKind | ContactScopeKind;

export interface SearchScopeState {
  botConversation: boolean;
  projectConversation: boolean;
  humanConversation: boolean;
  botPairConversation: boolean;
  botContact: boolean;
  humanContact: boolean;
}

export const SEARCH_SCOPE_KINDS: readonly SearchScopeKind[] = [
  ...CONVERSATION_SCOPE_KINDS,
  ...CONTACT_SCOPE_KINDS,
];

/** localStorage 的最小结构面（node 单测用替身注入）。 */
export type SearchScopeStorage = Pick<Storage, 'getItem' | 'setItem'>;

export function defaultSearchScope(): SearchScopeState {
  return {
    botConversation: true,
    projectConversation: true,
    humanConversation: true,
    botPairConversation: true,
    botContact: true,
    humanContact: true,
  };
}

/** 取全局 localStorage：存储被禁用 / 不可用时访问属性本身会抛异常，统一兜底为 null。 */
export function resolveSearchScopeStorage(): SearchScopeStorage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

/**
 * 读取搜索范围偏好：无记录、版本不符或 JSON 损坏时回退默认全选；
 * 缺字段 / 非布尔值的项按默认（全选）处理，只收明确的布尔值。
 */
export function loadSearchScope(
  storage: SearchScopeStorage | null = resolveSearchScopeStorage(),
): SearchScopeState {
  const fallback = defaultSearchScope();
  if (storage === null) return fallback;
  try {
    const raw = storage.getItem(SEARCH_SCOPE_STORAGE_KEY);
    if (raw === null) return fallback;
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) return fallback;
    const { version, scope } = parsed as { version?: unknown; scope?: unknown };
    if (version !== SEARCH_SCOPE_STORAGE_VERSION) return fallback;
    if (typeof scope !== 'object' || scope === null) return fallback;
    const record = scope as Record<string, unknown>;
    const out = fallback;
    for (const kind of SEARCH_SCOPE_KINDS) {
      if (typeof record[kind] === 'boolean') out[kind] = record[kind];
    }
    return out;
  } catch {
    return fallback;
  }
}

/** 写入搜索范围偏好；localStorage 不可用 / 配额满时静默（本次会话仍生效）。 */
export function saveSearchScope(
  scope: SearchScopeState,
  storage: SearchScopeStorage | null = resolveSearchScopeStorage(),
): void {
  if (storage === null) return;
  try {
    const payload = {
      version: SEARCH_SCOPE_STORAGE_VERSION,
      scope: {
        botConversation: scope.botConversation,
        projectConversation: scope.projectConversation,
        humanConversation: scope.humanConversation,
        botPairConversation: scope.botPairConversation,
        botContact: scope.botContact,
        humanContact: scope.humanContact,
      },
    };
    storage.setItem(SEARCH_SCOPE_STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // 存储不可用：只影响跨会话记忆，当次仍生效。
  }
}

/** 切换单个范围选项，返回新状态（不改原对象）。 */
export function toggleSearchScope(
  scope: SearchScopeState,
  kind: SearchScopeKind,
): SearchScopeState {
  return { ...scope, [kind]: !scope[kind] };
}

/**
 * 某类型的条目是否允许展示：未归类（null / undefined，如设置条目）不受范围限制；
 * 其余按勾选状态判断（缺省视为勾选）。
 */
export function scopeAllows(
  scope: SearchScopeState,
  kind: SearchScopeKind | null | undefined,
): boolean {
  if (kind === null || kind === undefined) return true;
  return scope[kind] !== false;
}

/** 是否还启用了至少一项「对话」范围。 */
export function hasEnabledConversationScope(scope: SearchScopeState): boolean {
  return CONVERSATION_SCOPE_KINDS.some((kind) => scope[kind] !== false);
}

/** 是否还启用了至少一项「联系人」范围。 */
export function hasEnabledContactScope(scope: SearchScopeState): boolean {
  return CONTACT_SCOPE_KINDS.some((kind) => scope[kind] !== false);
}

/**
 * 会话类型 → 对话范围分类（本机、team-server 同一口径：type 的语义与来源端无关）。
 * `Record<ConversationType, ...>` 让新增会话类型在编译期就必须显式归类
 * （null = 不参与范围过滤的不可搜索类型，如 card / remote_delegation）。
 */
const CONVERSATION_SCOPE_BY_TYPE: Readonly<Record<ConversationType, ConversationScopeKind | null>> =
  {
    direct: 'botConversation',
    project: 'projectConversation',
    dm: 'humanConversation',
    bot_direct: 'botPairConversation',
    card: null,
    remote_delegation: null,
  };

/**
 * 会话类型 → 对话范围分类；无法归类的类型（card / remote_delegation / 未知值）返回 null
 * （不参与范围过滤，保持既有可见性）。
 */
export function conversationScopeOfType(
  type: string | null | undefined,
): ConversationScopeKind | null {
  if (typeof type !== 'string') return null;
  if (!Object.prototype.hasOwnProperty.call(CONVERSATION_SCOPE_BY_TYPE, type)) return null;
  return CONVERSATION_SCOPE_BY_TYPE[type as ConversationType];
}

/**
 * Connect 端会话类型 → 对话范围分类：真人 1:1 / 群聊 / 自我会话归「与真人的对话」；
 * 官方账号（official）归「与数字员工的对话」。
 * `Record<ImMessageSearchConversationType, ...>` 让服务端新增会话类型时必须显式归类；
 * 联合外的未知值按真人对话兜底（不把未知条目隐藏掉）。
 */
const CONNECT_SCOPE_BY_TYPE: Readonly<
  Record<ImMessageSearchConversationType, ConversationScopeKind>
> = {
  direct: 'humanConversation',
  group: 'humanConversation',
  self: 'humanConversation',
  official: 'botConversation',
};

export function connectConversationScopeOfType(
  type: string | null | undefined,
): ConversationScopeKind {
  if (typeof type !== 'string') return 'humanConversation';
  if (!Object.prototype.hasOwnProperty.call(CONNECT_SCOPE_BY_TYPE, type)) {
    return 'humanConversation';
  }
  return CONNECT_SCOPE_BY_TYPE[type as ImMessageSearchConversationType];
}

/** 按当前范围，各远程 / 派生检索是否应发起。 */
export interface SearchScopeGates {
  /** 本机 + team-server 消息内容检索（`messages.search`）：任一「对话」范围开启。 */
  readonly messages: boolean;
  /** Connect 用户远程搜索（`searchImUsers`）：「联系人 · 真人联系人」。 */
  readonly connectUsers: boolean;
  /** Connect 消息内容检索（`searchImMessages`）：「与真人的对话」或「与数字员工的对话」。 */
  readonly connectMessages: boolean;
  /** 数字员工间的对话（`conversations.listPairs`）：「数字员工间的对话」。 */
  readonly botPairs: boolean;
}

export function searchScopeGates(scope: SearchScopeState): SearchScopeGates {
  return {
    messages: hasEnabledConversationScope(scope),
    connectUsers: scope.humanContact !== false,
    connectMessages: scope.humanConversation !== false || scope.botConversation !== false,
    botPairs: scope.botPairConversation !== false,
  };
}

/** 有效查询：对应范围关闭时返回空串（控制器清空旧结果并取消在途，不发请求）。 */
export function scopedMessagesQuery(scope: SearchScopeState, query: string): string {
  return searchScopeGates(scope).messages ? query : '';
}

export function scopedConnectUserQuery(scope: SearchScopeState, query: string): string {
  return searchScopeGates(scope).connectUsers ? query : '';
}

export function scopedConnectMessageQuery(scope: SearchScopeState, query: string): string {
  return searchScopeGates(scope).connectMessages ? query : '';
}

export interface ScopedSearchPending {
  readonly messages: boolean;
  readonly connectUsers: boolean;
  readonly connectMessages: boolean;
}

/** 是否应显示「搜索中」加载态：被关闭范围的在途请求不算。 */
export function anyScopedSearchPending(
  scope: SearchScopeState,
  pending: ScopedSearchPending,
): boolean {
  const gates = searchScopeGates(scope);
  return (
    (gates.messages && pending.messages) ||
    (gates.connectUsers && pending.connectUsers) ||
    (gates.connectMessages && pending.connectMessages)
  );
}

/** 搜索结果行的范围归类（纯数据描述；设置条目不受范围限制）。 */
export type ScopedRowClass =
  | { readonly kind: 'bot' }
  | { readonly kind: 'bot-pair' }
  | { readonly kind: 'conversation'; readonly conversationType: string | null | undefined }
  | { readonly kind: 'connect-conversation'; readonly conversationType: string | null | undefined }
  | { readonly kind: 'connect-member' }
  | { readonly kind: 'team-member' }
  | { readonly kind: 'settings' };

/** 给定 scope + 行归类 → 是否允许展示。 */
export function scopeAllowsRow(scope: SearchScopeState, row: ScopedRowClass): boolean {
  switch (row.kind) {
    case 'bot':
      return scopeAllows(scope, 'botContact');
    case 'bot-pair':
      return scopeAllows(scope, 'botPairConversation');
    case 'conversation':
      return scopeAllows(scope, conversationScopeOfType(row.conversationType));
    case 'connect-conversation':
      return scopeAllows(scope, connectConversationScopeOfType(row.conversationType));
    case 'connect-member':
    case 'team-member':
      return scopeAllows(scope, 'humanContact');
    case 'settings':
      return true;
  }
}

/** 按当前范围过滤行（保持原顺序与原引用）。 */
export function filterScopedRows<T>(
  scope: SearchScopeState,
  rows: readonly T[],
  classify: (row: T) => ScopedRowClass,
): T[] {
  return rows.filter((row) => scopeAllowsRow(scope, classify(row)));
}

/** 范围切换 / 结果集缩短后把高亮索引夹到合法区间（空列表返回 0）。 */
export function clampActiveIndex(index: number, rowCount: number): number {
  if (rowCount <= 0) return 0;
  if (!Number.isFinite(index)) return 0;
  return Math.min(Math.max(Math.trunc(index), 0), rowCount - 1);
}

/** 六项范围是否全部关闭（设置条目不受范围影响，仍可命中）。 */
export function allSearchScopesDisabled(scope: SearchScopeState): boolean {
  return SEARCH_SCOPE_KINDS.every((kind) => scope[kind] === false);
}

/** 空结果提示原因：全部范围关闭 → 提示已关闭（而不是「没有匹配的结果」）。 */
export function emptyResultReason(scope: SearchScopeState): 'all-scope-off' | 'no-results' {
  return allSearchScopesDisabled(scope) ? 'all-scope-off' : 'no-results';
}
