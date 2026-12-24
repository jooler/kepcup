/**
 * 移动端（窄屏）返回导航的层栈判定（纯逻辑，node 环境可单测）。
 *
 * 右缘跟手返回手势、系统返回（popstate）与各层 UI 返回按钮必须走同一套
 * 「最上层是谁 / 返回后关掉谁」的顺序，否则会话内打开的二级页（任务详情 /
 * 委派详情 / Git diff）会被当成整层会话详情直接关闭，落回 Bots 列表。
 *
 * 视觉叠放（上 → 下）：
 * 搜索层 → 窄屏设置页 → Bot 详情覆盖层 → 会话内二级页（Git diff → 任务详情
 * → 委派详情）→ 会话详情层 → 对话列表。
 */
export type InnerLayerKind = 'gitDiff' | 'taskDetail' | 'delegationDetail';

export type LayerKind = 'search' | 'settings' | 'botDetail' | InnerLayerKind | 'chatDetail';

export type CloseAction =
  LayerKind | 'cancelProjectCompose' | 'cancelTeamBotCreate' | 'leaveConversation';

/** 手势底层（露出的一层）：二级页下面是 chat，会话详情下面是对话列表。 */
export type SwipeUnderlayKind = InnerLayerKind | 'chat' | 'chatList' | null;

export interface LayerFlags {
  narrow: boolean;
  searchOpen: boolean;
  narrowSettingsOpen: boolean;
  botDetailOpen: boolean;
  /** 会话详情层可见（打开会话，或新建项目 / 团队 Bot 选择占位）。 */
  detailLayerOpen: boolean;
  gitDiffOpen: boolean;
  taskDetailOpen: boolean;
  delegationDetailOpen: boolean;
  composingProject: boolean;
  teamBotCreate: boolean;
  hasCurrentConversation: boolean;
}

/** 会话详情层内叠放的二级页（上 → 下）。 */
function topInnerLayer(flags: LayerFlags): InnerLayerKind | null {
  if (flags.gitDiffOpen) return 'gitDiff';
  if (flags.taskDetailOpen) return 'taskDetail';
  if (flags.delegationDetailOpen) return 'delegationDetail';
  return null;
}

/** 跟手返回手势当前要拖动的层；不在窄屏或无层打开时为 null。 */
export function topSwipeLayerKind(flags: LayerFlags): LayerKind | null {
  if (!flags.narrow) return null;
  if (flags.searchOpen) return 'search';
  if (flags.narrowSettingsOpen) return 'settings';
  if (flags.botDetailOpen) return 'botDetail';
  if (!flags.detailLayerOpen) return null;
  return topInnerLayer(flags) ?? 'chatDetail';
}

/** 手势拖动 kind 时视觉上紧贴在下的那一层。 */
export function swipeUnderlayKind(kind: LayerKind, flags: LayerFlags): SwipeUnderlayKind {
  switch (kind) {
    case 'gitDiff':
      if (flags.taskDetailOpen) return 'taskDetail';
      if (flags.delegationDetailOpen) return 'delegationDetail';
      return 'chat';
    case 'taskDetail':
      return flags.delegationDetailOpen ? 'delegationDetail' : 'chat';
    case 'delegationDetail':
      return 'chat';
    case 'chatDetail':
      return 'chatList';
    default:
      return null;
  }
}

/**
 * 关掉最上层对应的动作（与各层 UI 返回按钮同一动作）。
 * 顺序与视觉叠放一致；任务详情等二级页必须先于整层会话详情关闭。
 */
export function closeActionFor(flags: LayerFlags): CloseAction | null {
  if (flags.searchOpen) return 'search';
  if (flags.narrowSettingsOpen) return 'settings';
  if (flags.botDetailOpen) return 'botDetail';
  const inner = topInnerLayer(flags);
  if (inner !== null) return inner;
  if (flags.composingProject) return 'cancelProjectCompose';
  if (flags.teamBotCreate) return 'cancelTeamBotCreate';
  if (flags.hasCurrentConversation) return 'leaveConversation';
  return null;
}
