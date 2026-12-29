/**
 * 对话消息列表「滚到顶自动加载更早消息」的纯逻辑（MessageList 用）。
 *
 * 触发判定与滚动锚定分开，便于在没有 DOM 的 vitest 环境里直接覆盖：
 * - shouldAutoLoadEarlier：只在有更早消息、未在途、未失败、且滚动位置距顶部
 *   不超过阈值时触发；失败后需显式重试，不自动循环。
 * - firstVisibleRowIndex：取列内第一条与滚动视口相交的行作为锚点。
 * - anchoredScrollTop：前插完成后按锚点元素的位移补偿 scrollTop，让它停在
 *   原来位置（不跳动、不闪烁）；位移为 0（浏览器滚动锚定已补偿）时不动。
 */
export const EARLIER_AUTO_LOAD_THRESHOLD_PX = 200;

export interface EarlierAutoLoadInput {
  scrollTop: number;
  hasEarlier: boolean;
  loadingEarlier: boolean;
  failed: boolean;
  loadingThisView: boolean;
  threshold?: number;
}

export function shouldAutoLoadEarlier(input: EarlierAutoLoadInput): boolean {
  if (!input.hasEarlier || input.loadingEarlier || input.failed || input.loadingThisView) {
    return false;
  }
  const threshold = input.threshold ?? EARLIER_AUTO_LOAD_THRESHOLD_PX;
  if (!Number.isFinite(input.scrollTop) || !Number.isFinite(threshold)) return false;
  return input.scrollTop <= threshold;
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

/**
 * 按锚点位移补偿后的 scrollTop：使用更新后的当前 scrollTop 作为基数，兼容
 * 浏览器原生滚动锚定已经预先补偿一部分的情况。
 */
export function anchoredScrollTop(currentScrollTop: number, shift: number): number {
  if (!Number.isFinite(currentScrollTop)) return 0;
  if (!Number.isFinite(shift) || shift === 0) return Math.max(0, currentScrollTop);
  return Math.max(0, currentScrollTop + shift);
}
