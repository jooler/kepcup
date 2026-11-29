/**
 * 原生壳左缘右滑返回的纯判定（D122 移动端手势）：从屏幕左缘 24px 内起手，
 * 水平向右至少 60px、且明显以水平为主，才算「返回上一层」。实际动作由
 * back-navigation 的 closeTopLayer 执行（Bot 详情覆盖层 → 会话详情 → 底部
 * 四 tab 主界面），与 UI 返回按钮 / Android 硬件返回同一收口。
 */
export interface SwipePoint {
  x: number;
  y: number;
}

export const EDGE_SWIPE_START_PX = 24;
export const EDGE_SWIPE_DISTANCE_PX = 60;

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
