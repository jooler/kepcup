/**
 * 左栏 Connect（真人即时通讯）会话混排的纯逻辑：从本地聊天库的会话列表构造左栏
 * 展示视图、生成 `sidebar.connect.sync` 最小元数据载荷，以及与本地对话按同一套
 * 分组顺序 / 折叠 / 置顶规则混排。
 *
 * 本模块不碰 DOM、不直接调 RPC，可在 node 环境单测；真实交互接线在 AppSidebar
 * 与 `sidebar-sections.svelte.ts`。
 */
import type { SidebarConnectItemKind } from '@kepcup/shared';
import type { ConversationRecord, MemberRecord, MessageRecord } from '@kepcup/chat-store';
import { conversationTitle, messageSummary } from '../connect-im/connect-im-format';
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
  collapsed: boolean;
  count: number;
}

export interface MixedSidebarLayout<TConversation> {
  showHeaders: boolean;
  groups: MixedSidebarGroup<TConversation>[];
}

const PREVIEW_MAX = 200;
const SYNC_TEXT_MAX = 500;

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

function truncate(value: string, max: number): string {
  const chars = [...value];
  return chars.length <= max ? value : chars.slice(0, max).join('');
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
    const rawTitle = conversationTitle(conversation, memberList, selfUserId).trim();
    const title =
      rawTitle !== '' ? rawTitle : (item?.title ?? conversation.conversationId.slice(0, 8));
    const previewSource = previews[conversation.conversationId];
    const rawPreview =
      previewSource === undefined ? (item?.lastPreview ?? '') : messageSummary(previewSource);
    const preview = truncate(rawPreview.trim(), PREVIEW_MAX);
    const unreadCount = Math.max(0, Math.trunc(conversation.unreadCount ?? 0));
    const lastActiveAt =
      conversation.lastMessageAt ?? conversation.updatedAt ?? item?.lastActiveAt ?? null;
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
      avatarUrl: conversation.avatarUrl ?? null,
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
  return [...views]
    .sort((a, b) => a.conversationId.localeCompare(b.conversationId))
    .map((view) => ({
      conversationId: view.conversationId,
      itemKind: view.itemKind,
      title: truncate(view.title, SYNC_TEXT_MAX),
      lastPreview: truncate(view.preview, SYNC_TEXT_MAX),
      unreadCount: view.unreadCount,
      lastActiveAt: view.lastActiveAt,
    }));
}

/**
 * 混排投影：本地对话仍按 `layoutSidebarSections` 的分组 / 置顶 / 活跃时间排序，
 * Connect 会话按映射表的 `sectionId` 归入同一批分组，与本地对话按
 * 「置顶优先，其次最后活跃时间倒序」混排（同一时刻本地对话在前，保持稳定）。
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
  for (const view of connects) {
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
    return {
      id: group.id,
      rows,
      conversations: group.conversations,
      connects: groupConnects,
      collapsed: group.collapsed,
      count: rows.length,
    };
  });

  return { showHeaders: localLayout.showHeaders, groups };
}
