import { fly, type FlyParams, type TransitionConfig } from 'svelte/transition';

/**
 * 窄屏全屏层 / 覆盖层的退出过渡协调（跟手返回手势用）：手势完成时已经手写
 * 动画把当前层滑出整屏，随后调用 closeTopLayer()。若该层的 `out:fly` 再播
 * 一遍，元素会先闪回原位再滑一次——因此关闭前先标记该节点，退出过渡直接以
 * duration 0 结束（动画由手势自己负责）。
 */
const dismissedBySwipe = new WeakSet<Element>();

/** 标记该节点已由跟手手势滑出，下一次退出过渡直接结束。 */
export function markSwipeDismissed(element: Element): void {
  dismissedBySwipe.add(element);
}

/** 清掉未被消费的标记（节点没走退出过渡时兜底）。 */
export function clearSwipeDismissed(element: Element): void {
  dismissedBySwipe.delete(element);
}

/** `out:` 用的 fly：命中跟手手势标记时 duration 0，否则照常播放。 */
export function swipeAwareFlyOut(node: Element, params: FlyParams): TransitionConfig {
  if (dismissedBySwipe.delete(node)) {
    // 不调 fly：避免它读取当前（已在屏外）的 computed transform 再写关键帧，
    // 直接以 duration 0 结束过渡（保持元素已在的屏外位置直到移除）。
    return { duration: 0 };
  }
  return fly(node, params);
}
