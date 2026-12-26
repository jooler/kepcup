/**
 * 移动端（窄屏）返回导航的层栈判定（纯逻辑，node 环境可单测）。
 *
 * 右缘跟手返回手势、系统返回（popstate）与各层 UI 返回按钮必须走同一套
 * 「最上层是谁 / 返回后关掉谁」的顺序，否则会话内打开的二级页（任务详情 /
 * 委派详情 / Git diff）会被当成整层会话详情直接关闭，落回 Bots 列表。
 *
 * 视觉叠放（上 → 下）：
 * 搜索层 → 窄屏设置页 → Bot 详情覆盖层 → 会话内二级页（表格全屏查看 → Git diff
 * → 任务详情 → 消息全屏查看 → 委派详情）→ 会话详情层 → 对话列表。
 */
export type InnerLayerKind =
  | 'tableViewer'
  | 'gitDiff'
  | 'taskDetail'
  | 'messageViewer'
  | 'reportViewer'
  | 'delegationDetail'
  | 'botPair';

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
  /** 消息全屏查看覆盖层（会话内二级页：只盖对话 pane，右栏仍可见）。 */
  messageViewerOpen: boolean;
  /** 报告阅读覆盖层（与消息全屏查看同级：只盖对话 pane，右栏仍可见）。 */
  reportViewerOpen: boolean;
  /** 表格全屏查看覆盖层（对话消息里的表格）：会话内二级页，层级最高（对话 pane 内）。 */
  tableViewerOpen: boolean;
  delegationDetailOpen: boolean;
  /** Bot↔Bot 持久配对会话的只读详情覆盖层（D157）。 */
  botPairOpen: boolean;
  composingProject: boolean;
  teamBotCreate: boolean;
  hasCurrentConversation: boolean;
}

/** 会话详情层内叠放的二级页（上 → 下）。 */
function topInnerLayer(flags: LayerFlags): InnerLayerKind | null {
  if (flags.tableViewerOpen) return 'tableViewer';
  if (flags.gitDiffOpen) return 'gitDiff';
  if (flags.taskDetailOpen) return 'taskDetail';
  if (flags.messageViewerOpen) return 'messageViewer';
  if (flags.reportViewerOpen) return 'reportViewer';
  if (flags.delegationDetailOpen) return 'delegationDetail';
  if (flags.botPairOpen) return 'botPair';
  return null;
}

/** 会话内二级页的底层：委派详情与 Bot 配对详情（互斥）之下是对话内容，否则露出该详情。 */
function detailUnderlay(flags: LayerFlags): InnerLayerKind | 'chat' {
  if (flags.delegationDetailOpen) return 'delegationDetail';
  if (flags.botPairOpen) return 'botPair';
  return 'chat';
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
    case 'tableViewer':
      // 表格全屏叠在当前最上层的二级页之上（消息全屏 / 任务详情 / Git diff 等）。
      if (flags.gitDiffOpen) return 'gitDiff';
      if (flags.taskDetailOpen) return 'taskDetail';
      if (flags.messageViewerOpen) return 'messageViewer';
      if (flags.reportViewerOpen) return 'reportViewer';
      if (flags.delegationDetailOpen || flags.botPairOpen) return detailUnderlay(flags);
      return 'chat';
    case 'gitDiff':
      if (flags.taskDetailOpen) return 'taskDetail';
      if (flags.delegationDetailOpen || flags.botPairOpen) return detailUnderlay(flags);
      return 'chat';
    case 'taskDetail':
      return flags.delegationDetailOpen || flags.botPairOpen ? detailUnderlay(flags) : 'chat';
    case 'messageViewer':
    case 'reportViewer':
      return flags.delegationDetailOpen || flags.botPairOpen ? detailUnderlay(flags) : 'chat';
    case 'delegationDetail':
      return 'chat';
    case 'botPair':
      return 'chat';
    case 'chatDetail':
      return 'chatList';
    default:
      return null;
  }
}

/**
 * 各层在 DOM 里的 data-testid 选择器（返回手势按层栈解析拖动目标用）。
 */
export const LAYER_SELECTORS = {
  search: '[data-testid="global-search-layer"]',
  settings: '[data-testid="narrow-settings-page"]',
  botDetail: '[data-testid="narrow-bot-detail"]',
  gitDiff: '[data-testid="git-diff-view"]',
  taskDetail: '[data-testid="task-run-view"]',
  messageViewer: '[data-testid="message-viewer"]',
  reportViewer: '[data-testid="report-viewer"]',
  tableViewer: '[data-testid="table-viewer"]',
  delegationDetail: '[data-testid="delegation-detail-view"]',
  botPair: '[data-testid="bot-pair-view"]',
  chatDetail: '[data-testid="narrow-detail-layer"]',
  chat: '[data-testid="chat-view"]',
  chatList: '[data-testid="narrow-list-layer"]',
  narrowShell: '[data-testid="narrow-shell"]',
} as const;

export interface SwipeLayerElement<E> {
  querySelector(selector: string): E | null;
}

export interface ResolvedSwipeLayer<E> {
  kind: LayerKind;
  target: E;
  underlay: E | null;
}

/**
 * 解析返回手势要拖动的最上层元素与其下层视差元素（与 topSwipeLayerKind / closeActionFor
 * 同一层栈顺序）。会话详情层本身就是目标（不能在自己的后代里再查自己）；会话内的
 * 二级页（Git diff / 任务详情 / 委派详情）只在会话详情层内部查找，避免命中看板等
 * 对话框里的同名视图。
 */
export function resolveSwipeLayerElements<E extends SwipeLayerElement<E>>(
  flags: LayerFlags,
  find: (selector: string) => E | null,
): ResolvedSwipeLayer<E> | null {
  const kind = topSwipeLayerKind(flags);
  if (kind === null) return null;
  const narrowShell = find(LAYER_SELECTORS.narrowShell);
  const settingsEl = flags.narrowSettingsOpen ? find(LAYER_SELECTORS.settings) : null;
  const botDetailEl = flags.botDetailOpen ? find(LAYER_SELECTORS.botDetail) : null;
  // 底层视差取视觉上紧贴在下的一层（搜索之上可能还叠着设置 / Bot 详情）。
  if (kind === 'search') {
    const target = find(LAYER_SELECTORS.search);
    if (target === null) return null;
    return { kind, target, underlay: settingsEl ?? botDetailEl ?? narrowShell };
  }
  if (kind === 'settings') {
    if (settingsEl === null) return null;
    return { kind, target: settingsEl, underlay: botDetailEl ?? narrowShell };
  }
  if (kind === 'botDetail') {
    if (botDetailEl === null) return null;
    return { kind, target: botDetailEl, underlay: narrowShell };
  }
  // 会话详情层及其内部二级页：只在详情层内查目标 / 下一层。
  const detailRoot = find(LAYER_SELECTORS.chatDetail);
  if (detailRoot === null) return null;
  const target =
    kind === 'chatDetail' ? detailRoot : detailRoot.querySelector(LAYER_SELECTORS[kind]);
  if (target === null) return null;
  const underlayKind = swipeUnderlayKind(kind, flags);
  let underlay: E | null = null;
  if (underlayKind === 'chatList') {
    underlay = find(LAYER_SELECTORS.chatList);
  } else if (underlayKind !== null) {
    underlay = detailRoot.querySelector(LAYER_SELECTORS[underlayKind]);
  }
  return { kind, target, underlay };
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
