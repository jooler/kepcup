/**
 * 左栏宽度布局的纯逻辑（rune store 在 sidebar-layout.svelte.ts，本文件可在
 * node 环境单测）：宽度的夹取、图标模式吸附与 localStorage 编解码。
 *
 * 最小宽度对齐 macOS 红绿灯的占位宽（hiddenInset 默认内嵌，侧栏头部 pl-20
 * 同值）——收窄到最小即「图标模式」：只显示头像/图标，名称走 hover 提示。
 */

export const SIDEBAR_MIN_WIDTH = 80;
export const SIDEBAR_MAX_WIDTH = 420;
/** 默认宽度与 UI 套件的 SIDEBAR_WIDTH（17.5rem）一致。 */
export const SIDEBAR_DEFAULT_WIDTH = 280;
/** 释放时低于该值吸附为最小宽（图标模式），避免停在挤塞的中间宽度。 */
export const SIDEBAR_ICON_SNAP_WIDTH = 160;
/**
 * 宽屏布局的聊天区最小可用宽度（px）：窗口最小宽已放宽到手机宽度（main/window.ts
 * 375），窄屏断点（640 进入 / 680 退出）与旧的 960 下限之间多出一段「宽屏三栏」可达
 * 区间——侧栏按窗口宽度夹取、右栏放不下时让位，都以这条为底线。
 */
export const WIDE_CHAT_MIN_WIDTH = 360;
/** 宽屏右栏（Bot 详情）内容的最小可用宽度（px）；覆盖抽屉的固定宽按它加留白。 */
export const WIDE_RIGHT_PANEL_MIN_WIDTH = 300;
/**
 * 并排形态下右栏的默认占比（0.41）：默认宽度先按群组宽的 41% 取，超过
 * WIDE_RIGHT_PANEL_DEFAULT_MAX_WIDTH 时封顶（见 wideRightPanelDefaultWidth）。
 * 单一事实来源：ChatsArea 与并排判定都从下面的纯函数取默认宽度。
 */
export const WIDE_RIGHT_PANEL_DEFAULT_SHARE = 0.41;
/**
 * 并排形态下右栏默认宽度的封顶值（px）：41% 已超过它时取 430px，否则取 41%。
 * 只作用于默认宽度；拖拽的 minSize / maxSize 不受影响。
 */
export const WIDE_RIGHT_PANEL_DEFAULT_MAX_WIDTH = 430;
/** 右栏 pane 的 minSize（%，拖拽下界与持久化 / 默认占比夹取共用）。 */
export const WIDE_RIGHT_PANEL_MIN_SIZE_PERCENT = 20;
/** 覆盖抽屉（中窄窗口的右栏形态）的固定宽（px）：内容 300 可用 + 留白。 */
export const PANEL_DRAWER_WIDTH = 420;
/**
 * 并排形态下对话区的舒适宽线（px）：低于它右栏展开会把对话挤得不舒适，切覆盖抽屉。
 * 推算：对话可用宽 = 群组宽 − 右栏默认宽度（min(群组宽 × 41%, 430px)）；默认侧栏
 * 280 下对应窗口 ~1390px（封顶生效：窗口 1390 − 侧栏 280 = 群组 1110，扣 430 得
 * 对话 680），退出并排线 700 对应窗口 ~1410px。
 */
export const PANEL_DRAWER_CHAT_ENTER_WIDTH = 680;
/**
 * 退出抽屉回到并排的宽线（px，含）：与进入线构成 20px 滞回缓冲——判定轴是
 * 对话可用宽，断点附近拖拽不抖动，且侧栏拖宽/收窄同样受这条线保护（右栏宽度
 * 是按窗口比例切的，侧栏挤占同样伤对话区）。
 */
export const PANEL_DRAWER_CHAT_EXIT_WIDTH = 700;
export const SIDEBAR_WIDTH_STORAGE_KEY = 'kepcup.sidebar.width';
/**
 * 并排形态下右栏宽度（paneforge 百分比，相对 pane group 宽）的持久化键：记录用户
 * 拖拽后的右栏宽度，重启 / 重载 / 重挂载时优先取记录值，无记录才回落默认宽度。
 */
export const RIGHT_PANEL_SIZE_STORAGE_KEY = 'kepcup.rightPanel.size';

/** localStorage 的最小结构面（node 单测用替身注入）。 */
export type WidthStorage = Pick<Storage, 'getItem' | 'setItem'>;

/** 取全局 localStorage：存储被禁用 / 不可用时访问属性本身会抛异常，统一兜底为 null。 */
export function resolveWidthStorage(): WidthStorage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

/** 任意输入夹取到 [最小, 最大] 的整数像素；非法值回退默认宽。 */
export function clampSidebarWidth(width: number): number {
  if (!Number.isFinite(width)) return SIDEBAR_DEFAULT_WIDTH;
  return Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, Math.round(width)));
}

/**
 * 该窗口宽度下侧栏的宽度上限：给聊天区留出 WIDE_CHAT_MIN_WIDTH，且不超过全局上限、
 * 不低于最小宽。非法窗口宽度不夹取（回退全局上限）。
 */
export function maxSidebarWidthFor(windowWidth: number): number {
  if (!Number.isFinite(windowWidth)) return SIDEBAR_MAX_WIDTH;
  return Math.min(
    SIDEBAR_MAX_WIDTH,
    Math.max(SIDEBAR_MIN_WIDTH, Math.floor(windowWidth - WIDE_CHAT_MIN_WIDTH)),
  );
}

/**
 * 实际渲染宽度：持久化的偏好宽度再按窗口夹取（偏好本身不改写，窗口拉回去就恢复）。
 */
export function effectiveSidebarWidth(storedWidth: number, windowWidth: number): number {
  return Math.min(clampSidebarWidth(storedWidth), maxSidebarWidthFor(windowWidth));
}

/**
 * 并排形态下右栏的默认宽度（px）：群组宽 × 41%，但 41% 超过 430px 时取 430px
 * （即 min(群组宽 × 0.41, 430)）。非法或非正群组宽没有可用宽度，回退 0（判定按
 * 抽屉形态处理，与旧实现一致）。
 *
 * 注意：默认宽度换算成 paneforge 的 resize 百分比时受右栏 pane 的 minSize（20%）
 * 兜底（见 wideRightPanelDefaultResizePercent）——超宽屏下实际默认宽 = 20% 群组宽。
 */
export function wideRightPanelDefaultWidth(groupWidth: number): number {
  if (!Number.isFinite(groupWidth) || groupWidth <= 0) return 0;
  return Math.min(groupWidth * WIDE_RIGHT_PANEL_DEFAULT_SHARE, WIDE_RIGHT_PANEL_DEFAULT_MAX_WIDTH);
}

/**
 * 把右栏默认宽度换算成 paneforge 的百分比（paneforge 的 size 是相对群组宽的占比：
 * 目标 px / 群组宽 × 100，即 min(41, 430 / 群组宽 × 100)）。非法或非正群组宽无法
 * 换算成 px，回退不设上限的 41%（与旧行为一致：按占比摆放，由 paneforge 按约束夹取）。
 * 这里不夹 paneforge minSize——调用 pane.resize 时用 wideRightPanelDefaultResizePercent。
 */
export function wideRightPanelDefaultPercent(groupWidth: number): number {
  if (!Number.isFinite(groupWidth) || groupWidth <= 0) {
    return WIDE_RIGHT_PANEL_DEFAULT_SHARE * 100;
  }
  return (wideRightPanelDefaultWidth(groupWidth) / groupWidth) * 100;
}

/**
 * 实际传给 paneforge `pane.resize()` 的默认占比（%）：在 wideRightPanelDefaultPercent
 * 基础上夹到 [右栏 pane minSize 20, 100]。超宽屏（群组宽 > 2150px，默认侧栏 280 下
 * 窗口 ≥ 2430px）时 430px 封顶换算出的百分比会低于 minSize，不夹住的话 paneforge
 * 会把尺寸钳回 20%（低于 minSize/2 时甚至直接吸附成收起）；不改变拖拽 minSize 配置，
 * 此时实际默认宽 = 20% 群组宽。
 */
export function wideRightPanelDefaultResizePercent(groupWidth: number): number {
  return Math.min(
    100,
    Math.max(WIDE_RIGHT_PANEL_MIN_SIZE_PERCENT, wideRightPanelDefaultPercent(groupWidth)),
  );
}

/**
 * 并排形态下对话区的默认可用宽（px）：pane group 宽（窗口 − 有效侧栏）扣除右栏
 * 默认宽度（min(41%, 430px)）后的份额，保证抽屉判定与实际默认宽度一致。
 * 阈值按默认宽度计算，不含用户持久化的右栏宽度（用户拖宽后抽屉判定不变）。
 * 非法宽度回退 0（判定视为抽屉形态）。
 */
export function sideBySideChatWidth(windowWidth: number, sidebarWidth: number): number {
  if (!Number.isFinite(windowWidth)) return 0;
  const groupWidth = windowWidth - sidebarWidth;
  if (!Number.isFinite(groupWidth) || groupWidth <= 0) return 0;
  return Math.round(groupWidth - wideRightPanelDefaultWidth(groupWidth));
}

/**
 * 带滞回的「右栏覆盖抽屉」判定：已在抽屉则对话可用宽 ≥ 700 才回并排，未在抽屉则
 * < 680 才进入（见 PANEL_DRAWER_CHAT_ENTER_WIDTH 的推算；按默认宽度计算，不含
 * 用户持久化宽度）。宽屏下窗口中窄时右栏不再并排挤压对话区，改固定宽浮层抽屉；
 * 窗口 / 侧栏宽度任一变化都可能翻转。非法窗口宽度一律按并排处理（与旧
 * rightPanelFits 一致）。
 */
export function nextPanelDrawer(
  previouslyDrawer: boolean,
  windowWidth: number,
  sidebarWidth: number,
): boolean {
  if (!Number.isFinite(windowWidth)) return false;
  const chatWidth = sideBySideChatWidth(windowWidth, sidebarWidth);
  return (
    chatWidth < (previouslyDrawer ? PANEL_DRAWER_CHAT_EXIT_WIDTH : PANEL_DRAWER_CHAT_ENTER_WIDTH)
  );
}

/** 拖拽释放时的落点：低于吸附阈值收成图标模式（最小宽），其余原样夹取。 */
export function settleSidebarWidth(width: number): number {
  const clamped = clampSidebarWidth(width);
  return clamped < SIDEBAR_ICON_SNAP_WIDTH ? SIDEBAR_MIN_WIDTH : clamped;
}

/** 是否处于图标模式（最小宽）：侧栏只显示图标/头像。 */
export function isSidebarCollapsed(width: number): boolean {
  return clampSidebarWidth(width) <= SIDEBAR_MIN_WIDTH;
}

export function loadSidebarWidth(storage: WidthStorage | null): number {
  let raw: string | null;
  try {
    raw = storage?.getItem(SIDEBAR_WIDTH_STORAGE_KEY) ?? null;
  } catch {
    return SIDEBAR_DEFAULT_WIDTH;
  }
  const parsed = raw === null ? Number.NaN : Number(raw);
  return clampSidebarWidth(parsed);
}

export function saveSidebarWidth(storage: WidthStorage | null, width: number): void {
  try {
    storage?.setItem(SIDEBAR_WIDTH_STORAGE_KEY, String(clampSidebarWidth(width)));
  } catch {
    // 持久化失败只影响下次启动的默认宽度
  }
}

/**
 * 解析并夹取持久化的右栏宽度（百分比）：非法 / 空 / 非正数视为无记录（null），
 * 越界夹到 pane 允许的 [WIDE_RIGHT_PANEL_MIN_SIZE_PERCENT, 100]（对话 pane 的
 * minSize=40 约束由 paneforge 在布局时再夹取）。
 */
export function clampRightPanelSize(raw: string | null): number | null {
  if (raw === null || raw.trim() === '') return null;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return Math.min(100, Math.max(WIDE_RIGHT_PANEL_MIN_SIZE_PERCENT, parsed));
}

/**
 * 读取用户拖拽记下的右栏宽度（百分比）：缺 key / 坏值 / 存储异常 / 无 storage
 * 一律回退 null（调用方回落到 min(41%, 430px) 默认宽度）。
 */
export function loadRightPanelSize(storage: WidthStorage | null): number | null {
  let raw: string | null;
  try {
    raw = storage?.getItem(RIGHT_PANEL_SIZE_STORAGE_KEY) ?? null;
  } catch {
    return null;
  }
  return clampRightPanelSize(raw);
}

/** 保存右栏宽度（百分比，保留两位小数）；非法 / 非正输入不写（收起态 0 不记），存储异常静默跳过。 */
export function saveRightPanelSize(storage: WidthStorage | null, percent: number): void {
  if (!Number.isFinite(percent) || percent <= 0) return;
  const clamped = Math.min(100, Math.max(WIDE_RIGHT_PANEL_MIN_SIZE_PERCENT, percent));
  try {
    storage?.setItem(RIGHT_PANEL_SIZE_STORAGE_KEY, String(Number(clamped.toFixed(2))));
  } catch {
    // 持久化失败只影响下次挂载 / 重启的右栏宽度
  }
}
