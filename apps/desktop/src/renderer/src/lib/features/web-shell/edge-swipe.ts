/**
 * 原生壳（手机 Capacitor）左缘跟手返回手势的纯逻辑（D122 移动端手势）：
 * 从屏幕左缘 24px 内起手，拖动阶段按水平位移把当前层逐帧平移、底层做 30%
 * 视差；松手按位移是否过半（或快速轻扫）决定完成返回 / 回弹。DOM 平移与
 * 关闭动作由 back-navigation.svelte.ts 执行。
 *
 * 所有函数不碰 DOM，可在 node 环境单测。
 */
export interface SwipePoint {
  x: number;
  y: number;
}

export interface SwipeSample {
  x: number;
  /** 采样时刻（ms，performance.now() 同源）。 */
  t: number;
}

/** 左缘判定：touchstart 的 clientX 不超过该值才可能触发跟手返回。 */
export const EDGE_SWIPE_START_PX = 24;
/** 兼容旧的一次性判定阈值（isEdgeSwipeBack）：横向至少 60px 才返回。 */
export const EDGE_SWIPE_DISTANCE_PX = 60;
/** 水平意图锁定位移：dx 达此值且明显以水平为主才接管拖拽并 preventDefault。 */
export const SWIPE_LOCK_PX = 8;
/** 松手完成阈值：横向位移达到屏宽一半。 */
export const SWIPE_COMPLETE_FRACTION = 0.5;
/** 快速轻扫完成：速度 ≥ 0.5 px/ms 且已拖出最小距离。 */
export const SWIPE_FLICK_VELOCITY = 0.5;
/** 快速轻扫所需的最小位移（避免原地抖动误触发）。 */
export const SWIPE_FLICK_MIN_PX = 24;
/** 松手落点预测时长（ms）：位移 + 速度 × 时长，用于中途松手时判断趋势。 */
export const SWIPE_PROJECTION_MS = 120;
/** 底层页面的视差幅度（占屏宽比例）：进度 0 时在 -30%，完成时回到 0。 */
export const SWIPE_UNDERLAY_PARALLAX = 0.3;
/** 松手收尾（完成 / 回弹）动画时长（ms）。 */
export const SWIPE_SETTLE_MS = 220;
/** 估算松手速度时回看的时间窗口（ms）。 */
export const SWIPE_VELOCITY_WINDOW_MS = 100;

export type SwipeAxisIntent = 'pending' | 'horizontal' | 'reject';

/**
 * 手势意图分流：
 * - 'horizontal'：明确向右横滑（dx ≥ lockPx 且横向占优）→ 接管跟手平移；
 * - 'reject'：竖向滚动 / 向左滑 → 放掉本次手势，不 preventDefault；
 * - 'pending'：位移还小，继续观察。
 *
 * 竖向判定用 `absY > absX` 而不是倍数，保证斜向滚动尽早交给浏览器原生滚动。
 */
export function classifySwipeAxis(
  dx: number,
  dy: number,
  lockPx: number = SWIPE_LOCK_PX,
): SwipeAxisIntent {
  const absX = Math.abs(dx);
  const absY = Math.abs(dy);
  if (dx >= lockPx && dx > absY * 1.2) return 'horizontal';
  if (absY >= lockPx && absY >= absX) return 'reject';
  if (dx <= -lockPx && absX > absY) return 'reject';
  return 'pending';
}

/** 手势进度：横向位移 / 屏宽，夹在 [0, 1]。 */
export function swipeProgress(dx: number, width: number): number {
  if (!Number.isFinite(width) || width <= 0 || !Number.isFinite(dx)) return 0;
  return Math.min(1, Math.max(0, dx / width));
}

/** 当前层平移距离（px）：1:1 跟手，最大一屏宽。 */
export function swipeLayerTranslatePx(progress: number, width: number): number {
  if (!Number.isFinite(width) || width <= 0 || !Number.isFinite(progress)) return 0;
  return Math.min(1, Math.max(0, progress)) * width;
}

/** 底层视差位移（px）：进度 0 → -30% 屏宽，进度 1 → 0。 */
export function swipeUnderlayTranslatePx(
  progress: number,
  width: number,
  parallax: number = SWIPE_UNDERLAY_PARALLAX,
): number {
  if (!Number.isFinite(width) || width <= 0 || !Number.isFinite(progress)) return 0;
  const p = Math.min(1, Math.max(0, progress));
  return width * parallax * (p - 1);
}

/**
 * 按（已过滤到最近窗口的）采样点估算水平速度（px/ms）：首尾差分。
 * 少于两个点或时间未前进返回 0。
 */
export function swipeVelocity(
  samples: readonly SwipeSample[],
  windowMs: number = SWIPE_VELOCITY_WINDOW_MS,
): number {
  if (samples.length < 2) return 0;
  const last = samples[samples.length - 1];
  if (last === undefined) return 0;
  let firstIndex = samples.length - 2;
  for (let i = samples.length - 1; i >= 0; i -= 1) {
    const sample = samples[i];
    if (sample !== undefined && last.t - sample.t <= windowMs) firstIndex = i;
    else break;
  }
  const first = samples[Math.min(firstIndex, samples.length - 2)];
  if (first === undefined) return 0;
  const dt = last.t - first.t;
  if (dt <= 0) return 0;
  return (last.x - first.x) / dt;
}

/** 追加一个采样点并修剪掉速度窗口之外的旧点（原地修改，供逐帧调用）。 */
export function pushSwipeSample(
  samples: SwipeSample[],
  sample: SwipeSample,
  windowMs: number = SWIPE_VELOCITY_WINDOW_MS,
): void {
  samples.push(sample);
  // 保留窗口外的最后一个点作基线：若 samples[1] 也已出窗，丢掉 samples[0]。
  while (samples.length > 2) {
    const baseline = samples[0];
    const next = samples[1];
    if (baseline === undefined || next === undefined) break;
    if (sample.t - baseline.t > windowMs && sample.t - next.t > windowMs) {
      samples.shift();
      continue;
    }
    break;
  }
}

export interface SwipeReleaseInput {
  /** 松手时的横向位移（px，相对起点，可负可超过屏宽）。 */
  dx: number;
  /** 屏宽（px）。 */
  width: number;
  /** 松手时的横向速度（px/ms，向右为正）。 */
  velocityX: number;
}

/**
 * 松手判定：像 iOS 原生那样「过半即完成」，并允许快速轻扫（速度 ≥ 0.5px/ms
 * 且已拖出 24px）直接完成；中途朝左急收（速度为负）会按外推落点回弹。
 */
export function shouldCompleteSwipeBack({ dx, width, velocityX }: SwipeReleaseInput): boolean {
  if (!Number.isFinite(width) || width <= 0 || !Number.isFinite(dx) || dx <= 0) return false;
  // 最小位移门槛同时约束轻扫与速度外推：原地微小抖动再快也不触发。
  if (dx < SWIPE_FLICK_MIN_PX) return false;
  const velocity = Number.isFinite(velocityX) ? velocityX : 0;
  if (velocity >= SWIPE_FLICK_VELOCITY && dx >= SWIPE_FLICK_MIN_PX) return true;
  const projected = swipeProgress(dx + velocity * SWIPE_PROJECTION_MS, width);
  return projected >= SWIPE_COMPLETE_FRACTION;
}

/**
 * 兼容旧的一次性判定（D122 P0 行为，保留导出与旧单测）：左缘起手、水平右滑
 * 至少 distancePx 且横向占优。跟手控制器改用 classifySwipeAxis + 松手判定。
 */
export function isEdgeSwipeBack(
  start: SwipePoint,
  end: SwipePoint,
  edgePx: number = EDGE_SWIPE_START_PX,
  distancePx: number = EDGE_SWIPE_DISTANCE_PX,
): boolean {
  if (start.x > edgePx) return false;
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  if (dx < distancePx) return false;
  // 竖向位移过大（列表滚动 / 斜滑）不算返回；1.2 给手指抖动留余量。
  return dx > Math.abs(dy) * 1.2;
}
