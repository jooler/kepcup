import { z } from 'zod';

/**
 * 左栏对话分组（design/12-ui-layout.md「对话分组」）：分组目录、显示顺序、
 * 会话归属、折叠与置顶。行在 main.db `sidebar_sections` / `conversation_sidebar`
 * （data-model.md），渲染层经 `sidebar.*` RPC 读写；每台机器只有一份数据目录，
 * 开发版与发行版共享同一份，不再按 localStorage origin 隔离。
 */

/** 内置「未指定」分组的 id（不是用户建的组，不能重命名 / 删除）。 */
export const SIDEBAR_UNASSIGNED_ID = 'unassigned';

/** 分组名称长度上限（code points）。 */
export const SIDEBAR_SECTION_NAME_MAX_CHARS = 40;

/** 折叠时单个分组可隐藏的条目数上限（隐藏集合的写入校验）。 */
export const SIDEBAR_HIDDEN_ENTRIES_MAX = 2000;

/** 分组顺序键的步长（与看板 / 工作台同一套分数排序，升序）。 */
export const SIDEBAR_POSITION_STEP = 1024;

/** 相邻顺序键小于该值时整表重排，避免中点塌缩。 */
export const SIDEBAR_POSITION_MIN_GAP = 1e-3;

/**
 * 读侧归一一个分组名（跨实例名片 / 旧数据）：trim 后为空或超过上限按未分组处理。
 */
export function normalizeBotGroupName(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  const chars = [...trimmed];
  if (chars.length > SIDEBAR_SECTION_NAME_MAX_CHARS) return null;
  return chars.join('');
}

export const sidebarSectionSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1).max(SIDEBAR_SECTION_NAME_MAX_CHARS),
});
export type SidebarSection = z.infer<typeof sidebarSectionSchema>;

/**
 * Connect（真人即时通讯）会话在左栏的条目类型标记：真人会话 / 数字员工（Bot）/
 * 官方来源（official 会话）。与本地 Bot 对话混排但保留区分，后续按标记做进一步处理。
 */
export const SIDEBAR_CONNECT_ITEM_KINDS = ['human', 'bot', 'official'] as const;
export const sidebarConnectItemKindSchema = z.enum(SIDEBAR_CONNECT_ITEM_KINDS);
export type SidebarConnectItemKind = z.infer<typeof sidebarConnectItemKindSchema>;

/**
 * Connect 会话的左栏映射条目（`connect_conversation_sidebar`）：归属分组、类型标记与
 * 最小展示元数据。元数据快照由渲染层从本地聊天库同步而来；取不到时为 null / 0。
 */
export const sidebarConnectItemSchema = z.object({
  conversationId: z.string().min(1),
  /** 所属分组 id；`unassigned` = 未指定。 */
  sectionId: z.string().min(1),
  itemKind: sidebarConnectItemKindSchema,
  title: z.string().nullable(),
  /** 最后一条消息摘要（纯文本）；暂未同步或为空时为 null。 */
  lastPreview: z.string().nullable(),
  unreadCount: z.number().int().min(0),
  /** 最后活跃时间（epoch ms）；未知时为 null。 */
  lastActiveAt: z.number().nullable(),
});
export type SidebarConnectItem = z.infer<typeof sidebarConnectItemSchema>;

/**
 * 左栏分组投影（`sidebar.get` / 每次写入后的返回值）。
 * 形状与渲染层 `SidebarSectionsState` 一致：`sections` 只放用户建的分组，
 * 显示顺序看 `order`（始终包含内置「未指定」）。
 */
export const sidebarLayoutSchema = z.object({
  /** 自定义分组（顺序看 order）。 */
  sections: z.array(sidebarSectionSchema),
  /** 显示顺序；始终包含 SIDEBAR_UNASSIGNED_ID。 */
  order: z.array(z.string().min(1)),
  /** conversationId → 自定义分组 id；缺省 = 未指定。 */
  assignments: z.record(z.string(), z.string().min(1)),
  /** 值为 true 的分组处于折叠（按条折叠）；缺省 = 展开。 */
  collapsed: z.record(z.string(), z.boolean()),
  /**
   * 折叠状态下被隐藏的条目 id（sectionId → 本地会话 / Connect 会话的 conversationId）。
   * 与 `collapsed` 同置同清：折叠 = `collapsed` true 且非空，展开 / 隐藏条目全部恢复显示
   * （删除键或空数组）= `collapsed` false。缺省 `{}` 兼容旧 core / 旧载荷。
   */
  hiddenEntries: z.record(z.string(), z.array(z.string().min(1))).default({}),
  /** 置顶的 conversationId（true = 置顶）；缺省 = 未置顶。 */
  pinned: z.record(z.string(), z.boolean()),
  /**
   * 分组负责人：sectionId → leaderBotId（只含命名分组；输出恒带，空 = 无负责人）。
   * 缺省补 `{}` 容忍旧调用方（`sidebar.import` 旧数据不带该字段）。
   */
  leaders: z.record(z.string(), z.string().min(1)).default({}),
  /**
   * Connect 会话的左栏映射条目（混排在本地对话/Bot 所在分组里）。缺省补 `[]`
   * 兼容旧 core / 旧载荷；渲染层按本地聊天库中实际存在的会话做展示。
   */
  connectItems: z.array(sidebarConnectItemSchema).default([]),
});
export type SidebarLayout = z.infer<typeof sidebarLayoutSchema>;

/**
 * 某个 Bot 的左栏分组归属（`sidebar.botGroup` 出参 / 内部查询）：
 * sectionId 缺省为内置「未指定」；sectionName / leaderBotId 未指定或无负责人时为 null。
 */
export const sidebarBotGroupSchema = z.object({
  sectionId: z.string().min(1),
  sectionName: z.string().nullable(),
  leaderBotId: z.string().nullable(),
});
export type SidebarBotGroup = z.infer<typeof sidebarBotGroupSchema>;

/** 「未指定」分组的归属缺省值。 */
export function unassignedBotGroup(): SidebarBotGroup {
  return { sectionId: SIDEBAR_UNASSIGNED_ID, sectionName: null, leaderBotId: null };
}
