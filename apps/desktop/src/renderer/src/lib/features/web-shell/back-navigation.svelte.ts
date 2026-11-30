import { chat } from '$lib/stores/chat.svelte';
import { shell } from '$lib/stores/shell.svelte';
import { narrowLayout } from '$lib/features/shell/narrow-layout.svelte';
import { NATIVE_SHELL } from './shell';
import { isEdgeSwipeBack, EDGE_SWIPE_START_PX } from './edge-swipe';

/**
 * web（PWA）+ 窄屏的横滑返回（D96 WP5，design 46 §5.5）：把「层」（会话详情 /
 * 窄屏设置覆盖层 / Bot 详情覆盖层 / 全局搜索层）的打开映射成一条 history 记录，
 * 手势 / 系统返回触发 popstate 时执行与 UI 返回按钮相同的动作。集中在这里处理，
 * 不改窄屏组件本身。
 *
 * 覆盖范围（P0 按层全开，动作都取自各层已有的收口函数）：
 *  - 全局搜索层（shell.closeSearch）
 *  - Bot 详情覆盖层（narrowLayout.closeBotDetail）
 *  - 窄屏设置覆盖层（shell.narrowSettingsOpen = false）
 *  - 会话详情层（chat.leaveCurrent，含「新建项目」占位层）
 *
 * 实现注记：只维护一条「有层打开」的历史记录（不逐层入栈）——返回一次关掉最上
 * 层后，若仍有层开着，effect 会补推一条新记录，手势连续返回因此逐层生效。
 *
 * 原生壳额外接管左缘右滑（D122）：WKWebView 默认不提供网页级返回手势，
 * 手机端从屏幕左缘右滑 = 与系统返回 / UI 返回按钮同一条 closeTopLayer——
 * Bot 详情覆盖层先收起，其次会话详情回到底部四 tab 主界面。
 */
export function bindWebBackNavigation(): () => void {
  let pushed = false;
  /** 正在由 UI 收层驱动 history.back()：忽略随之而来的那次 popstate。 */
  let syncing = false;
  /** 原生壳左缘滑动：起点只在屏幕左缘内才记账。 */
  let edgeSwipeStart: { x: number; y: number } | null = null;

  const anyLayerOpen = (): boolean =>
    narrowLayout.narrow &&
    (shell.searchOpen ||
      narrowLayout.botDetailOpen ||
      shell.narrowSettingsOpen ||
      chat.currentId !== null ||
      chat.composingProject);

  const disposeRoot = $effect.root(() => {
    $effect(() => {
      if (anyLayerOpen()) {
        if (!pushed && !syncing) {
          history.pushState({ kepcupWebLayer: true }, '');
          pushed = true;
        }
      } else if (pushed && !syncing) {
        // 用户点了 UI 返回按钮关掉层：同步弹出我们的历史记录，栈保持干净。
        syncing = true;
        history.back();
      }
    });
  });

  const onPopstate = (): void => {
    if (syncing) {
      syncing = false;
      pushed = false;
      return;
    }
    if (!pushed) return;
    pushed = false;
    closeTopLayer();
  };
  window.addEventListener('popstate', onPopstate);

  // 左缘右滑：只在原生壳、且有层可收时跟踪。输入框内起手不抢（误触光标/选区）。
  const onTouchStart = (event: TouchEvent): void => {
    edgeSwipeStart = null;
    if (!NATIVE_SHELL || event.touches.length !== 1 || !anyLayerOpen()) return;
    const target = event.target;
    if (
      target instanceof Element &&
      target.closest('input, textarea, select, [contenteditable="true"]') !== null
    ) {
      return;
    }
    const touch = event.touches[0];
    if (touch === undefined || touch.clientX > EDGE_SWIPE_START_PX) return;
    edgeSwipeStart = { x: touch.clientX, y: touch.clientY };
  };
  const onTouchMove = (event: TouchEvent): void => {
    if (edgeSwipeStart === null || event.touches.length !== 1) return;
    const touch = event.touches[0];
    if (touch === undefined) return;
    const dx = touch.clientX - edgeSwipeStart.x;
    const dy = touch.clientY - edgeSwipeStart.y;
    // 水平意图明确后接管，避免左缘竖向滚动被 preventDefault 卡住。
    if (dx > 8 && dx > Math.abs(dy)) event.preventDefault();
  };
  const onTouchEnd = (event: TouchEvent): void => {
    const start = edgeSwipeStart;
    edgeSwipeStart = null;
    if (start === null) return;
    const touch = event.changedTouches[0];
    if (touch === undefined) return;
    if (isEdgeSwipeBack(start, { x: touch.clientX, y: touch.clientY })) closeTopLayer();
  };
  const onTouchCancel = (): void => {
    edgeSwipeStart = null;
  };
  window.addEventListener('touchstart', onTouchStart, { passive: true });
  window.addEventListener('touchmove', onTouchMove, { passive: false });
  window.addEventListener('touchend', onTouchEnd, { passive: true });
  window.addEventListener('touchcancel', onTouchCancel, { passive: true });

  return () => {
    window.removeEventListener('popstate', onPopstate);
    window.removeEventListener('touchstart', onTouchStart);
    window.removeEventListener('touchmove', onTouchMove);
    window.removeEventListener('touchend', onTouchEnd);
    window.removeEventListener('touchcancel', onTouchCancel);
    disposeRoot();
  };
}

/** 关掉最上层的覆盖层（与各层 UI 返回按钮同一动作）。 */
function closeTopLayer(): void {
  if (shell.searchOpen) {
    shell.closeSearch();
    return;
  }
  if (narrowLayout.botDetailOpen) {
    narrowLayout.closeBotDetail();
    return;
  }
  if (shell.narrowSettingsOpen) {
    shell.narrowSettingsOpen = false;
    return;
  }
  if (chat.currentId !== null || chat.composingProject) chat.leaveCurrent();
}
