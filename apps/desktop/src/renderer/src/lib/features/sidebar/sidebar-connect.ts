/**
 * 左栏 Connect（真人即时通讯）会话混排的纯逻辑：从本地聊天库的会话列表构造左栏
 * 展示视图、生成 `sidebar.connect.sync` 最小元数据载荷，以及与本地对话按同一套
 * 分组顺序 / 折叠 / 置顶规则混排。
 *
 * 本模块不碰 DOM、不直接调 RPC，可在 node 环境单测；真实交互接线在 AppSidebar
 * 与 `sidebar-sections.svelte.ts`。
 */
import type { SidebarConnectItemKind } from '@kepcup/shared';
import type {
  ConversationRecord,
  ImContact,
  MemberRecord,
  MessageRecord,
} from '@kepcup/chat-store';
import { conversationTitle, messageSummary } from '../connect-im/connect-im-format';
import { contactAvatarUrl } from '../contacts/contact-edit';
import { connectEntryKey, type HiddenEntryLookup } from './sidebar-hidden';
import {
  UNASSIGNED_SECTION_ID,
  conversationActivityOf,
  isConversationPinned,
  layoutSidebarSections,
  normalizeSidebarSections,
  type SidebarSectionsState,
} from './sidebar-sections';

/** 左栏展示一条 Connect 会话所需的最小视图（与本地对话行区分但同层渲染）。 */
export interface ConnectSidebarView {
  /** 与 conversationId 相同，作为分组内排序 / key 的稳定 id。 */
  id: string;
  conversationId: string;
  sectionId: string;
  itemKind: SidebarConnectItemKind;
  title: string;
  preview: string;
  unreadCount: number;
  lastActiveAt: number | null;
  conversationType: string;
  avatarUrl: string | null;
}

export type MixedSidebarRow<TConversation> =
  | {
      kind: 'conversation';
      id: string;
      conversation: TConversation;
      pinned: boolean;
      activity: number;
    }
  | {
      kind: 'connect';
      id: string;
      view: ConnectSidebarView;
      pinned: false;
      activity: number;
    };

export interface MixedSidebarGroup<TConversation> {
  id: string;
  rows: MixedSidebarRow<TConversation>[];
  conversations: TConversation[];
  connects: ConnectSidebarView[];
  /** 分组处于折叠（按条折叠）状态。 */
  collapsed: boolean;
  /** 当前被隐藏的条目 id（group 内实际存在的，交集）；标题右侧数字统计它。 */
  hiddenIds: string[];
  count: number;
}

export interface MixedSidebarLayout<TConversation> {
  showHeaders: boolean;
  groups: MixedSidebarGroup<TConversation>[];
}

const PREVIEW_MAX = 200;
const SYNC_TEXT_MAX = 500;
/** `sidebar.connect.sync` 载荷最多上报的会话数（schema 上限 2000，取更保守的 500）。 */
export const MAX_CONNECT_SIDEBAR_SYNC_ITEMS = 500;
/** 同步上报防抖窗口（ms）：活跃会话频繁变化时合并为最新一份载荷。 */
export const CONNECT_SIDEBAR_SYNC_DEBOUNCE_MS = 300;

/** 会话类型 → 左栏条目类型标记（官方账号会话 / 未来的 Bot 会话 / 默认真人）。 */
export function connectItemKindOf(
  conversation: Pick<ConversationRecord, 'type'>,
): SidebarConnectItemKind {
  if (conversation.type === 'official') return 'official';
  if (conversation.type === 'bot') return 'bot';
  return 'human';
}

export type ConnectKindLabelKey =
  'sidebar.connectKindHuman' | 'sidebar.connectKindBot' | 'sidebar.connectKindOfficial';

/** 标记在界面上的文案 key（zh-CN / en-US 同 key）。 */
export function connectKindLabelKey(kind: SidebarConnectItemKind): ConnectKindLabelKey {
  switch (kind) {
    case 'official':
      return 'sidebar.connectKindOfficial';
    case 'bot':
      return 'sidebar.connectKindBot';
    default:
      return 'sidebar.connectKindHuman';
  }
}

function sectionIdFor(state: SidebarSectionsState, raw: string | undefined): string {
  if (raw === undefined || raw === UNASSIGNED_SECTION_ID) return UNASSIGNED_SECTION_ID;
  return state.sections.some((section) => section.id === raw) ? raw : UNASSIGNED_SECTION_ID;
}

function nonEmpty(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

function truncate(value: string, max: number): string {
  const chars = [...value];
  return chars.length <= max ? value : chars.slice(0, max).join('');
}

/** 按 UTF-16 码元截断（与 zod `.max()` 的 `.length` 口径一致，避免 emoji 超限整批被拒）。 */
function truncateUtf16(value: string, max: number): string {
  if (value.length <= max) return value;
  let out = '';
  for (const ch of value) {
    if (out.length + ch.length > max) break;
    out += ch;
  }
  return out;
}

/** 未读红点最大显示数：超过 99 显示 `99+`（与左栏好友请求角标同口径）。 */
export const CONNECT_UNREAD_BADGE_CAP = 99;

/**
 * 纯函数：左栏真人会话条目的未读条数。
 *
 * - 基准取本地库 `conversations.unreadCount`（chat-store 以 `lastSeq - lastReadSeq`
 *   维护：收到别人消息递增、本人消息推进 lastReadSeq 不计未读、服务端会话快照 /
 *   `conversation.read` 事件同步其它端已读）；
 * - 当前正在查看的会话（`viewingConversationId`）强制 0：切换 / 打开会话的已读上报
 *   在途时左栏也不应闪出未读；
 * - 负数 / 非有限值收敛为 0。
 */
export function connectUnreadCountFor(
  conversation: Pick<ConversationRecord, 'conversationId' | 'unreadCount'>,
  viewingConversationId: string | null = null,
): number {
  if (conversation.conversationId === viewingConversationId) return 0;
  const raw = conversation.unreadCount;
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return 0;
  return Math.max(0, Math.trunc(raw));
}

/** 纯函数：未读角标文案（1–99 原样数字，>99 显示 `99+`，0 返回 null 不渲染）。 */
export function connectUnreadBadgeText(count: number): string | null {
  if (typeof count !== 'number' || !Number.isFinite(count)) return null;
  const n = Math.max(0, Math.trunc(count));
  if (n <= 0) return null;
  return n > CONNECT_UNREAD_BADGE_CAP ? `${CONNECT_UNREAD_BADGE_CAP}+` : String(n);
}

/**
 * 左栏列表实际渲染的 Connect 会话视图：官方账号会话（`itemKind === 'official'`）
 * 不进左栏列表，改由底部圆形通知按钮承载；会话数据与未读判定仍保留在原始视图里。
 * 「从对话列表移除」的会话（`isHidden(connectEntryKey(id))`）同样不进列表——
 * 纯隐藏，数据与映射表归属都保留，打开该会话时清掉隐藏键即回到列表。
 */
export function sidebarListConnectViews(
  views: readonly ConnectSidebarView[],
  isHidden: HiddenEntryLookup = () => false,
): ConnectSidebarView[] {
  return views.filter(
    (view) => view.itemKind !== 'official' && !isHidden(connectEntryKey(view.conversationId)),
  );
}

export interface OfficialNotificationEntry {
  /** 点击通知按钮要打开的官方会话：优先第一个有未读的官方会话。 */
  conversationId: string;
  /** 官方账号会话未读总数（>0 才返回，0 时调用方不渲染按钮）。 */
  unreadCount: number;
}

/**
 * 底部「官方通知」圆形按钮的数据：汇总官方账号会话的未读数；全部为 0 返回 null
 * （按钮不渲染）。未读基准来自 `buildConnectSidebarViews`（正在查看官方会话时
 * 该会话未读已归零，按钮随之隐藏）。
 */
export function officialNotificationOf(
  views: readonly ConnectSidebarView[],
): OfficialNotificationEntry | null {
  let total = 0;
  let first: ConnectSidebarView | null = null;
  let firstUnread: ConnectSidebarView | null = null;
  for (const view of views) {
    if (view.itemKind !== 'official') continue;
    first ??= view;
    const raw = view.unreadCount;
    const count =
      typeof raw === 'number' && Number.isFinite(raw) ? Math.max(0, Math.trunc(raw)) : 0;
    if (count > 0 && firstUnread === null) firstUnread = view;
    total += count;
  }
  if (total <= 0) return null;
  const target = firstUnread ?? first;
  return target === null ? null : { conversationId: target.conversationId, unreadCount: total };
}

/** 头像菜单「系统消息」条目的目标：要打开的官方账号会话（条目不显示角标，不携带未读数）。 */
export type OfficialMessagesTarget = Pick<OfficialNotificationEntry, 'conversationId'>;

/**
 * 头像菜单「系统消息」条目的数据：官方账号会话不进左栏列表，底部通知圆钮又只在
 * 有未读时渲染（看完即隐藏），导致事后想翻历史消息没有入口。这里不看「是否有未读」，
 * 只要存在官方账号会话就返回目标：有未读时与通知圆钮同目标（第一个有未读的官方
 * 会话）；全部已读时取最近活跃（lastActiveAt 最大）的官方会话，并列时取视图顺序第一个。
 * 没有任何官方账号会话时返回 null（调用方不渲染该条目，避免死入口）。
 */
export function officialMessagesTargetOf(
  views: readonly ConnectSidebarView[],
): OfficialMessagesTarget | null {
  const notification = officialNotificationOf(views);
  if (notification !== null) return { conversationId: notification.conversationId };
  let target: ConnectSidebarView | null = null;
  for (const view of views) {
    if (view.itemKind !== 'official') continue;
    if (target === null) {
      target = view;
      continue;
    }
    const activity = view.lastActiveAt ?? Number.NEGATIVE_INFINITY;
    const targetActivity = target.lastActiveAt ?? Number.NEGATIVE_INFINITY;
    if (activity > targetActivity) target = view;
  }
  return target === null ? null : { conversationId: target.conversationId };
}

/** 正在查看的 Connect 会话 id：聊天页未挂载（未打开 / 在设置页等）时为 null。 */
export function connectViewingConversationId(
  viewActive: boolean,
  selectedConversationId: string | null,
): string | null {
  return viewActive && selectedConversationId !== null ? selectedConversationId : null;
}

/**
 * 从本地聊天库的会话状态构造左栏视图。只展示当前账号本地实际存在的会话
 * （映射表里遗留的旧条目不在界面上出现，但分组归属仍保留在库里）。
 * 标题 / 摘要 / 未读数 / 活跃时间优先取本地实时数据，取不到时回落到映射表快照。
 */
export function buildConnectSidebarViews(
  state: SidebarSectionsState,
  conversations: readonly ConversationRecord[],
  previews: Readonly<Record<string, MessageRecord | null | undefined>>,
  membersByConversation: Readonly<Record<string, readonly MemberRecord[] | undefined>>,
  selfUserId: string | null,
  selfDisplayName: string | null = null,
  selfAvatarUrl: string | null = null,
  viewingConversationId: string | null = null,
  contacts: readonly ImContact[] = [],
): ConnectSidebarView[] {
  const normalized = normalizeSidebarSections(state);
  const stored = new Map(
    normalized.connectItems.map((item) => [item.conversationId, item] as const),
  );
  const views: ConnectSidebarView[] = [];
  for (const conversation of conversations) {
    const item = stored.get(conversation.conversationId);
    const derivedKind = connectItemKindOf(conversation);
    const itemKind: SidebarConnectItemKind =
      derivedKind !== 'human' ? derivedKind : (item?.itemKind ?? 'human');
    const memberList = membersByConversation[conversation.conversationId] ?? [];
    const rawTitle = conversationTitle(
      conversation,
      memberList,
      selfUserId,
      selfDisplayName,
      contacts,
    ).trim();
    const title =
      rawTitle !== '' ? rawTitle : (item?.title ?? conversation.conversationId.slice(0, 8));
    const previewSource = previews[conversation.conversationId];
    const rawPreview =
      previewSource === undefined ? (item?.lastPreview ?? '') : messageSummary(previewSource);
    const preview = truncate(rawPreview.trim(), PREVIEW_MAX);
    const unreadCount = connectUnreadCountFor(conversation, viewingConversationId);
    const lastActiveAt =
      conversation.lastMessageAt ?? conversation.updatedAt ?? item?.lastActiveAt ?? null;
    // 头像：群聊 / 官方账号用会话头像；单聊取对端成员的头像（会话本身无头像）；
    // 自我会话取成员表里自己的头像，缺失时回退当前账号头像。
    let avatarUrl: string | null = conversation.avatarUrl ?? null;
    if (conversation.type === 'self') {
      const selfMember =
        memberList.find((member) => member.userId === selfUserId) ??
        (memberList.length === 1 ? memberList[0] : undefined);
      avatarUrl = nonEmpty(selfMember?.avatarUrl) ?? nonEmpty(selfAvatarUrl);
    } else if (conversation.type === 'direct') {
      const peer =
        memberList.find((member) => member.userId !== selfUserId && member.status === 'active') ??
        memberList.find((member) => member.userId !== selfUserId);
      // 对端：备注头像（仅当前用户可见）优先，其次公开头像（联系人或会话成员快照）。
      const contact =
        peer === undefined
          ? undefined
          : contacts.find((item) => item.userId === peer.userId && !item.isSelf);
      avatarUrl = contactAvatarUrl(contact, peer?.avatarUrl ?? null);
    }
    views.push({
      id: conversation.conversationId,
      conversationId: conversation.conversationId,
      sectionId: sectionIdFor(normalized, item?.sectionId),
      itemKind,
      title,
      preview,
      unreadCount,
      lastActiveAt,
      conversationType: conversation.type,
      avatarUrl,
    });
  }
  return views;
}

export interface ConnectSidebarSyncItem {
  conversationId: string;
  itemKind: SidebarConnectItemKind;
  title: string | null;
  lastPreview: string | null;
  unreadCount: number;
  lastActiveAt: number | null;
}

/** 生成 `sidebar.connect.sync` 的载荷（按会话 id 排序，限制文本长度）。 */
export function connectSidebarSyncItems(
  views: readonly ConnectSidebarView[],
): ConnectSidebarSyncItem[] {
  const sorted = [...views].sort((a, b) => a.conversationId.localeCompare(b.conversationId));
  // 超过上限时保留最近活跃的会话，再按 id 排序（签名稳定）。
  const limited =
    sorted.length <= MAX_CONNECT_SIDEBAR_SYNC_ITEMS
      ? sorted
      : [...sorted]
          .sort(
            (a, b) =>
              (b.lastActiveAt ?? 0) - (a.lastActiveAt ?? 0) ||
              a.conversationId.localeCompare(b.conversationId),
          )
          .slice(0, MAX_CONNECT_SIDEBAR_SYNC_ITEMS)
          .sort((a, b) => a.conversationId.localeCompare(b.conversationId));
  return limited.map((view) => ({
    conversationId: view.conversationId,
    itemKind: view.itemKind,
    title: truncateUtf16(view.title, SYNC_TEXT_MAX),
    lastPreview: truncateUtf16(view.preview, SYNC_TEXT_MAX),
    unreadCount: view.unreadCount,
    lastActiveAt: view.lastActiveAt,
  }));
}

export interface ConnectSidebarSyncScheduler {
  /** 安排一次同步：窗口内多次调用只保留最新一份载荷（相同载荷不重置计时）。 */
  schedule(items: readonly ConnectSidebarSyncItem[]): void;
  /** 立即发出待发载荷（测试 / 卸载前收口用）。 */
  flushNow(): void;
  /** 取消待发载荷（离开就绪状态 / 组件销毁时调用）。 */
  dispose(): void;
}

/**
 * `sidebar.connect.sync` 的防抖调度器：活跃群聊每条新消息都会改预览 / 未读数，
 * 直接整表上报会频繁触发布局查询与广播。这里合并成窗口内最新一份载荷。
 */
export function createConnectSidebarSyncScheduler(
  flush: (items: ConnectSidebarSyncItem[]) => void,
  delayMs: number = CONNECT_SIDEBAR_SYNC_DEBOUNCE_MS,
): ConnectSidebarSyncScheduler {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let pending: ConnectSidebarSyncItem[] | null = null;
  let pendingSignature = '';
  const cancel = (): void => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };
  const emit = (): void => {
    cancel();
    const next = pending;
    pending = null;
    pendingSignature = '';
    if (next !== null) flush(next);
  };
  return {
    schedule(items) {
      const signature = JSON.stringify(items);
      if (pending !== null && signature === pendingSignature) return;
      pending = [...items];
      pendingSignature = signature;
      cancel();
      timer = setTimeout(emit, delayMs);
    },
    flushNow() {
      if (pending === null) return;
      emit();
    },
    dispose() {
      cancel();
      pending = null;
      pendingSignature = '';
    },
  };
}

/** 本地对话行的类型标记：用户（dm）/ 项目组群聊（project）/ 其余 Bot 对话。 */
export type SidebarLocalItemKind = 'bot' | 'user' | 'group';

export function localConversationItemKind(conversation: { type: string }): SidebarLocalItemKind {
  if (conversation.type === 'dm') return 'user';
  if (conversation.type === 'project') return 'group';
  return 'bot';
}

/**
 * 混排投影：本地对话仍按 `layoutSidebarSections` 的分组 / 置顶 / 活跃时间排序，
 * Connect 会话按映射表的 `sectionId` 归入同一批分组，与本地对话按
 * 「置顶优先，其次最后活跃时间倒序」混排（同一时刻本地对话在前，保持稳定）。
 * 官方账号会话（`itemKind === 'official'`）不进左栏列表，这里一律排除。
 */
export function layoutMixedSidebarSections<TConversation extends { id: string }>(
  conversations: readonly TConversation[],
  connects: readonly ConnectSidebarView[],
  state: SidebarSectionsState,
  activityOf: (item: TConversation) => number = (item) => conversationActivityOf(item),
): MixedSidebarLayout<TConversation> {
  const normalized = normalizeSidebarSections(state);
  const localLayout = layoutSidebarSections(conversations, normalized, activityOf);
  const connectsBySection = new Map<string, ConnectSidebarView[]>();
  for (const view of sidebarListConnectViews(connects)) {
    const sectionId = sectionIdFor(normalized, view.sectionId);
    const bucket = connectsBySection.get(sectionId) ?? [];
    bucket.push(view);
    connectsBySection.set(sectionId, bucket);
  }
  for (const bucket of connectsBySection.values()) {
    bucket.sort((a, b) => (b.lastActiveAt ?? 0) - (a.lastActiveAt ?? 0));
  }

  const groups: MixedSidebarGroup<TConversation>[] = localLayout.groups.map((group) => {
    const groupConnects = connectsBySection.get(group.id) ?? [];
    const localRows: MixedSidebarRow<TConversation>[] = group.conversations.map((conversation) => ({
      kind: 'conversation',
      id: conversation.id,
      conversation,
      pinned: isConversationPinned(normalized, conversation.id),
      activity: activityOf(conversation),
    }));
    const connectRows: MixedSidebarRow<TConversation>[] = groupConnects.map((view) => ({
      kind: 'connect',
      id: view.id,
      view,
      pinned: false,
      activity: view.lastActiveAt ?? 0,
    }));
    // 本地行在前、Connect 行在后，依赖 Array.prototype.sort 的稳定性让时间相同时
    // 本地对话排在前；置顶的本地对话始终最先。
    const rows = [...localRows, ...connectRows].sort(
      (a, b) => Number(b.pinned) - Number(a.pinned) || b.activity - a.activity,
    );
    const rowIds = new Set(rows.map((row) => row.id));
    // 隐藏集合按分组（本地会话与 Connect 会话共用同一分组、同一隐藏集合），
    // 只算组内实际存在的条目：已删除 / 已移走的旧 id 不计入标题数字。
    // 已知边界（S-4）：Connect 未就绪时 connects 为空，隐藏集合里的 Connect id 暂时
    // 不在 rows 中，交集会少算（甚至暂时判为未折叠）；重连后 Connect 行回来即恢复。
    const hiddenIds = (normalized.hiddenEntries[group.id] ?? []).filter((entryId) =>
      rowIds.has(entryId),
    );
    return {
      id: group.id,
      rows,
      conversations: group.conversations,
      connects: groupConnects,
      collapsed: hiddenIds.length > 0,
      hiddenIds,
      count: rows.length,
    };
  });

  return { showHeaders: localLayout.showHeaders, groups };
}
