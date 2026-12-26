/**
 * 隐藏覆盖层下的内容（给容器加 `inert` + `aria-hidden`）之前，先移走焦点。
 *
 * Chromium 在 `aria-hidden="true"` 的祖先里仍有后代持有焦点时会报
 * "Blocked aria-hidden on an element because its descendant retained focus"：
 * 焦点被藏在辅助技术看不到的地方。打开覆盖层（全屏消息查看 / 报告阅读 /
 * 任务详情 / Git diff / 委派与 Bot 对话详情 / 窄屏列表层）前调用
 * `releaseFocusBeforeHide`，把当前焦点元素记下来并立即 blur；浮层打开后
 * 自己把焦点移入（如关闭按钮），关闭时再用 `restoreFocusAfterOverlay`
 * 还给触发元素（若它还在 DOM 里）。
 */

/**
 * 把焦点从即将被 `inert` / `aria-hidden` 的子树里移走，返回被移走的元素。
 * 无 DOM、焦点在 `body` 上或不在给定的 `container` 内时返回 null（不动焦点）。
 */
export function releaseFocusBeforeHide(container?: Element | null): HTMLElement | null {
  if (typeof document === 'undefined' || typeof HTMLElement === 'undefined') return null;
  const active = document.activeElement;
  if (!(active instanceof HTMLElement) || active === document.body) return null;
  if (container !== undefined && container !== null && !container.contains(active)) return null;
  active.blur();
  return active;
}

/**
 * 覆盖层关闭、下层恢复可聚焦之后再归还焦点（定时器在 Svelte 恢复 DOM 之后
 * 执行，与任务详情 / Git diff 的返回焦点同一口径）。元素已不在 DOM 里时跳过。
 */
export function restoreFocusAfterOverlay(target: HTMLElement | null): void {
  if (target === null) return;
  setTimeout(() => {
    if (target.isConnected) target.focus({ preventScroll: true });
  }, 0);
}
