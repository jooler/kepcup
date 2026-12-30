/**
 * 对话消息列表「滚到顶自动加载更早消息」的纯逻辑（MessageList 用）。
 *
 * 触发判定、锚点补偿、前插判定与续拉决策都与 DOM 分开，便于在 node 环境下
 * 直接覆盖（含加载在途期间用户滚动的时序）：
 * - shouldAutoLoadEarlier：只在有更早消息、未在途、未失败、未贴底（可滚动且
 *   已滚到底）、且滚动位置距顶部不超过阈值时触发；失败后需显式重试，
 *   不自动循环。
 * - firstVisibleRowIndex：取列内第一条与滚动视口相交的行作为锚点。
 * - contentTopFromViewport / compensatedScrollTop：锚点位置用「视口偏移 +
 *   scrollTop」换算成滚动内容坐标；前插后按内容坐标的位移补偿 scrollTop，
 *   在途期间用户的滚动量因此被保留（不会拉回加载开始时的位置）。
 * - isEarlierPrepend / hasVisibleEarlierProgress：区分前插与尾部新消息，
 *   并判断一页是否带来了新的可见消息。
 * - isShortEarlierScroll / shortListPinnedScrollTop：内容不足一屏时前插不走
 *   锚点补偿（会被 clamp 到底部并误判贴底停止续拉），改为保持贴底语义。
 * - shouldContinueEarlierAutoLoad：隐藏页（无可见新增）设连续页数上限，
 *   避免一次滚顶连续拉取大量空页。
 * - shouldRenderEarlierSlot / shouldHoldEarlierSlot / isEarlierSlotHeld：顶部
 *   槽位的渲染判定（含发起加载时先按稳定会话键保留槽位、applied 后保留、
 *   非 applied 回滚，避免末页隐藏或 flush 期间卸载槽位造成 36px 位移）。
 * - beginEarlierSlotHold / settleEarlierSlotHold：加载发起与结算时的槽位保留
 *   生命周期（发起即按会话键计数持有，applied 永久保留；非 applied 仅在无其它
 *   在飞持有且此前未 applied 时撤销）。
 * - trackEarlierLoad：在途加载标记的生命周期（跨越 DOM 更新 / tick 期间，
 *   供 $effect 识别「之前无可见消息」的前插）。
 */
export const EARLIER_AUTO_LOAD_THRESHOLD_PX = 200;
/** 与 MessageList 的贴底阈值（distance < 40）保持一致。 */
export const EARLIER_BOTTOM_EPSILON_PX = 40;
/** 连续「无可见新增」的隐藏页上限：防止一次滚顶连续拉取大量空页。 */
export const MAX_CONSECUTIVE_EMPTY_EARLIER_PAGES = 5;

export interface EarlierAutoLoadInput {
  scrollTop: number;
  hasEarlier: boolean;
  loadingEarlier: boolean;
  failed: boolean;
  loadingThisView: boolean;
  /** 可滚动且已经贴底（停在最新消息处）时不自动拉更早页。 */
  atBottom?: boolean;
  threshold?: number;
}

export function shouldAutoLoadEarlier(input: EarlierAutoLoadInput): boolean {
  if (!input.hasEarlier || input.loadingEarlier || input.failed || input.loadingThisView) {
    return false;
  }
  if (input.atBottom === true) return false;
  const threshold = input.threshold ?? EARLIER_AUTO_LOAD_THRESHOLD_PX;
  if (!Number.isFinite(input.scrollTop) || !Number.isFinite(threshold)) return false;
  return input.scrollTop <= threshold;
}

/**
 * 「贴底」只指可滚动（scrollTop > 0）且已经滚到底；内容不足一屏时停在顶部
 * （scrollTop === 0）不算贴底，仍需自动拉更早一页把列表填满。
 */
export function isAtBottomForEarlierAutoLoad(input: {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  epsilon?: number;
}): boolean {
  if (
    !Number.isFinite(input.scrollTop) ||
    !Number.isFinite(input.scrollHeight) ||
    !Number.isFinite(input.clientHeight)
  ) {
    return false;
  }
  if (input.scrollTop <= 0) return false;
  const epsilon = input.epsilon ?? EARLIER_BOTTOM_EPSILON_PX;
  return input.scrollHeight - input.scrollTop - input.clientHeight < epsilon;
}

export interface RowRect {
  top: number;
  bottom: number;
}

/** 返回列内第一条与视口（视口顶部 y = viewportTop）相交的行下标；没有则返回 null。 */
export function firstVisibleRowIndex(rows: readonly RowRect[], viewportTop: number): number | null {
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    if (row !== undefined && row.bottom > viewportTop) return index;
  }
  return null;
}

/** 视口坐标 top 换算为滚动内容坐标：scrollTop + viewportTop。 */
export function contentTopFromViewport(viewportTop: number, scrollTop: number): number {
  return viewportTop + scrollTop;
}

export interface AnchorCapture {
  /** 锚点 DOM 节点（交给宿主重新测量，纯逻辑测试里可以是任意句柄）。 */
  node: unknown;
  /** 捕获时锚点在滚动内容坐标系中的位置。 */
  contentTop: number;
}

export interface AnchorMeasurement {
  connected: boolean;
  /** DOM 更新后锚点在滚动内容坐标系中的位置。 */
  contentTop: number;
  /** 测量时的当前 scrollTop（已包含加载在途期间用户的滚动量）。 */
  scrollTop: number;
}

/**
 * 按锚点位移补偿后的 scrollTop：使用更新后的当前 scrollTop 作为基数，兼容
 * 浏览器原生滚动锚定已经预先补偿一部分的情况（调用方须显式关闭
 * overflow-anchor，避免与本补偿叠加）。
 */
export function anchoredScrollTop(currentScrollTop: number, shift: number): number {
  if (!Number.isFinite(currentScrollTop)) return 0;
  if (!Number.isFinite(shift) || shift === 0) return Math.max(0, currentScrollTop);
  return Math.max(0, currentScrollTop + shift);
}

/**
 * 前插完成后的 scrollTop：锚点内容坐标的差值就是上方新增内容的高度；
 * 基数用测量时的当前 scrollTop（S0 + 在途滚动 u），结果即 S0 + u + H，
 * 不会把用户加载在途期间的滚动抵消掉。
 */
export function compensatedScrollTop(
  anchorContentTop: number,
  measurement: AnchorMeasurement,
): number {
  if (!Number.isFinite(anchorContentTop)) {
    return anchoredScrollTop(measurement.scrollTop, 0);
  }
  const shift = measurement.contentTop - anchorContentTop;
  return anchoredScrollTop(measurement.scrollTop, shift);
}

export interface ScrollMetrics {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
}

/**
 * 前插前内容不足一屏（不可滚动且 scrollTop 为 0）：此时按内容坐标补偿会让
 * scrollTop 变成新增内容高度 H，超过 maxScroll 被浏览器 clamp 到底部——
 * 原消息被顶到底部附近，并因「贴底」停止继续补页。
 */
export function isShortEarlierScroll(metrics: ScrollMetrics | null | undefined): boolean {
  if (metrics === null || metrics === undefined) return false;
  if (
    !Number.isFinite(metrics.scrollTop) ||
    !Number.isFinite(metrics.scrollHeight) ||
    !Number.isFinite(metrics.clientHeight)
  ) {
    return false;
  }
  return metrics.scrollTop === 0 && metrics.scrollHeight <= metrics.clientHeight;
}

/**
 * 短列表前插后的贴底位置：仍不足一屏返回 null（不滚动，scrollTop 保持 0 继续
 * 补页直到填满或 hasEarlier 变假）；已经可滚动则返回 maxScroll（滚到底部，
 * 由贴底判定停止续拉）。
 */
export function shortListPinnedScrollTop(metrics: ScrollMetrics | null | undefined): number | null {
  if (metrics === null || metrics === undefined) return null;
  if (!Number.isFinite(metrics.scrollHeight) || !Number.isFinite(metrics.clientHeight)) {
    return null;
  }
  const maxScroll = metrics.scrollHeight - metrics.clientHeight;
  return maxScroll > 0 ? maxScroll : null;
}

export interface TranscriptSnapshot {
  key: string;
  headId: string | null;
  tailId: string | null;
  count: number;
}

/**
 * 是否是「前插更早消息」导致的变化（不是尾部新消息）：
 * 一般情况尾部不变、头部变化；特别地，之前没有任何可见消息（tailId 为 null）
 * 时，前插出第一条可见消息会改变 tailId，需要靠加载在途标记识别。
 */
export function isEarlierPrepend(
  previous: TranscriptSnapshot,
  next: TranscriptSnapshot,
  options: { earlierLoadInFlight?: boolean } = {},
): boolean {
  if (previous.key !== next.key) return false;
  if (next.count <= previous.count) return false;
  if (previous.headId !== next.headId && previous.tailId === next.tailId) return true;
  return (
    previous.count === 0 &&
    previous.headId === null &&
    options.earlierLoadInFlight === true &&
    (next.headId !== null || next.tailId !== null)
  );
}

/** 这次加载是否带来了新的可见消息（隐藏页过滤后数量与头部都没变则没有）。 */
export function hasVisibleEarlierProgress(
  before: TranscriptSnapshot,
  after: TranscriptSnapshot,
): boolean {
  if (before.key !== after.key) return false;
  if (after.count <= before.count) return false;
  return after.headId !== before.headId || before.count === 0;
}

export type EarlierLoadStatus = 'applied' | 'failed' | 'stale' | 'anchor-lost';

export interface EarlierLoadOutcome {
  status: EarlierLoadStatus;
  visibleProgress: boolean;
  compensated: boolean;
}

export interface EarlierPageHost {
  /** 视图与滚动容器是否仍是发起加载时的那一个。 */
  isSameView(): boolean;
  windowGeneration(): number;
  visibleSnapshot(): TranscriptSnapshot;
  captureAnchor(): AnchorCapture | null;
  measureAnchor(node: unknown): AnchorMeasurement | null;
  loadEarlier(): Promise<void>;
  afterDomUpdate(): Promise<void>;
  scrollTo(scrollTop: number): void;
  /** 可选：滚动容器几何；用于识别不足一屏的短列表并跳过锚点补偿。 */
  scrollMetrics?(): ScrollMetrics | undefined;
}

/**
 * 执行一次「加载更早消息」并做锚点补偿的完整时序：捕获前快照/锚点 → 拉取 →
 * 等 DOM 更新 → 校验视图与窗口代际 → 按内容坐标补偿 scrollTop。纯逻辑宿主
 * 注入，可在无 DOM 测试里验证在途滚动、失败、代次竞态与隐藏页。
 */
export async function runEarlierPage(
  host: EarlierPageHost,
  generationBefore: number,
): Promise<EarlierLoadOutcome> {
  const metricsBefore = host.scrollMetrics?.();
  const before = host.visibleSnapshot();
  const anchor = host.captureAnchor();
  let failed = false;
  try {
    await host.loadEarlier();
  } catch {
    failed = true;
  }
  await host.afterDomUpdate();
  // loadEarlier 自己会使代际号 +1；被 revealMessage / 回最新页等窗口操作
  // 接管时代际号会继续变化，此时不补偿、不续拉，避免干扰新的窗口定位。
  if (!host.isSameView() || host.windowGeneration() !== generationBefore + 1) {
    return { status: 'stale', visibleProgress: false, compensated: false };
  }
  const after = host.visibleSnapshot();
  const visibleProgress = hasVisibleEarlierProgress(before, after);
  if (failed) {
    return { status: 'failed', visibleProgress, compensated: false };
  }
  // 短列表（不足一屏）：锚点补偿会被 clamp 到底部并误判贴底停止续拉，跳过补偿、
  // 保持贴底语义——仍不足一屏不滚动（继续补页），已可滚动则滚到底部。
  if (isShortEarlierScroll(metricsBefore)) {
    const pinned = shortListPinnedScrollTop(host.scrollMetrics?.());
    if (pinned !== null) host.scrollTo(pinned);
    return { status: 'applied', visibleProgress, compensated: false };
  }
  let compensated = false;
  if (anchor !== null) {
    const measured = host.measureAnchor(anchor.node);
    if (measured === null || !measured.connected) {
      return { status: 'anchor-lost', visibleProgress, compensated: false };
    }
    const nextScrollTop = compensatedScrollTop(anchor.contentTop, measured);
    if (nextScrollTop !== measured.scrollTop) {
      host.scrollTo(nextScrollTop);
      compensated = true;
    }
  }
  return { status: 'applied', visibleProgress, compensated };
}

/** 应用一次加载结果后，连续「无可见新增」的隐藏页计数。 */
export function nextEmptyEarlierPageStreak(
  previous: number,
  outcome: Pick<EarlierLoadOutcome, 'status' | 'visibleProgress'>,
): number {
  if (outcome.status !== 'applied') return 0;
  if (outcome.visibleProgress) return 0;
  return Math.max(0, previous) + 1;
}

/**
 * 一次加载完成后是否继续自动拉下一页：失败 / 代次过期 / 隐藏页达到上限 /
 * 已贴底 / hasEarlier 变假时都停止；短列表（仍在顶部附近）且有可见新增时续拉。
 */
export function shouldContinueEarlierAutoLoad(
  outcome: Pick<EarlierLoadOutcome, 'status' | 'visibleProgress'>,
  input: EarlierAutoLoadInput,
  emptyStreak = 0,
): boolean {
  if (outcome.status !== 'applied') return false;
  if (!outcome.visibleProgress && emptyStreak >= MAX_CONSECUTIVE_EMPTY_EARLIER_PAGES) {
    return false;
  }
  return shouldAutoLoadEarlier(input);
}

export interface EarlierSlotInput {
  hasView: boolean;
  hasEarlier: boolean;
  loadingEarlier: boolean;
  failed: boolean;
  /** 该会话槽位是否保留：发起加载时先置位（覆盖 flush 期间），applied 后
   *  按会话键保持；非 applied 且此前未保留则撤销。 */
  held: boolean;
}

/**
 * 顶部固定高度槽位是否渲染：发起加载时 held=true（flush 期间也不卸载），
 * 该页 applied 后按会话键保留，末页隐藏（hasEarlier 变 false）也不卸载。
 *
 * 取舍：加载过更早消息的会话顶部会一直保留这段固定高度（有意保留，避免
 * 末页隐藏时卸载槽位让可见内容上移约 36px，而 scrollTop=0 时锚点补偿无法
 * 抵消这段位移）。按会话稳定键记录，切到别的会话不误留。
 */
export function shouldRenderEarlierSlot(input: EarlierSlotInput): boolean {
  if (!input.hasView) return false;
  return input.hasEarlier || input.loadingEarlier || input.failed || input.held;
}

/** 顶部槽位保留的稳定会话键：视图对象重建 / 切走再切回都不丢失。 */
export function earlierViewKey(source: string, conversationId: string): string {
  return `${source}:${conversationId}`;
}

/**
 * 加载结果是否应把该会话记为「保留顶部槽位」：只有确认 applied 才保留，
 * stale（被其它窗口操作接管）/ failed / anchor-lost 回滚，避免留下空槽位。
 */
export function shouldHoldEarlierSlot(outcome: Pick<EarlierLoadOutcome, 'status'>): boolean {
  return outcome.status === 'applied';
}

/** 当前视图是否处于「保留顶部槽位」状态（按稳定会话键判断）。 */
export function isEarlierSlotHeld(
  heldKeys: { has(key: string): boolean },
  viewKey: string,
): boolean {
  return viewKey.length > 0 && heldKeys.has(viewKey);
}

/** 槽位保留集合的最小接口（兼容 Set 与 SvelteSet）。 */
export interface EarlierSlotHeldKeys {
  has(key: string): boolean;
  add(key: string): void;
  delete(key: string): void;
}

/** 顶部槽位保留状态：渲染集合 + 已 applied 键 + 在飞加载计数。 */
export interface EarlierSlotHoldState {
  /** 渲染用集合（MessageList 传 SvelteSet）。 */
  held: EarlierSlotHeldKeys;
  /** 已 applied 过的会话键（此后永久保留槽位）。 */
  applied: Set<string>;
  /** 在飞加载持有计数（同会话并发 / 重试时计数，避免误删）。 */
  inflight: Map<string, number>;
}

export function createEarlierSlotHoldState(
  held: EarlierSlotHeldKeys,
  applied: Set<string> = new Set(),
  inflight: Map<string, number> = new Map(),
): EarlierSlotHoldState {
  return { held, applied, inflight };
}

/**
 * 发起更早消息加载时先保留该会话的顶部槽位（按会话键计数持有）。
 * 必须在 loadEarlier 发起前调用：加载返回末页时 hasEarlier / loadingEarlier
 * 在同一批次变小，若等到结算才置位，flush 期间槽位会被卸载，锚点测量少 36px。
 */
export function beginEarlierSlotHold(state: EarlierSlotHoldState, viewKey: string): void {
  if (viewKey.length === 0) return;
  state.inflight.set(viewKey, (state.inflight.get(viewKey) ?? 0) + 1);
  state.held.add(viewKey);
}

/**
 * 加载结算时收口槽位保留：applied 记为永久保留；stale / failed / anchor-lost
 * 释放本次在飞持有，仅当该键没有其它在飞加载且此前未 applied 过才撤销，
 * 避免并发交错时把别的在飞加载所依赖的槽位删掉。
 */
export function settleEarlierSlotHold(
  state: EarlierSlotHoldState,
  viewKey: string,
  outcome: Pick<EarlierLoadOutcome, 'status'>,
): void {
  if (viewKey.length === 0) return;
  const remaining = (state.inflight.get(viewKey) ?? 0) - 1;
  if (remaining > 0) state.inflight.set(viewKey, remaining);
  else state.inflight.delete(viewKey);
  if (shouldHoldEarlierSlot(outcome)) {
    state.applied.add(viewKey);
    state.held.add(viewKey);
    return;
  }
  if (remaining > 0) return;
  if (state.applied.has(viewKey)) return;
  state.held.delete(viewKey);
}

export interface EarlierLoadTracker {
  /** 正在加载更早消息的会话键；null = 无在途加载。 */
  key: string | null;
}

/**
 * 加载在途标记的生命周期：从发起加载到 runEarlierPage 结束（含 tick 期间的
 * DOM 更新）一直保持，finally 才清除。MessageList 的 transcript $effect
 * 在 tick 里运行，据此识别「之前无可见消息（count=0）」时前插出的首批可见消息。
 */
export async function trackEarlierLoad<T>(
  tracker: EarlierLoadTracker,
  key: string,
  task: () => Promise<T>,
): Promise<T> {
  tracker.key = key;
  try {
    return await task();
  } finally {
    if (tracker.key === key) tracker.key = null;
  }
}
