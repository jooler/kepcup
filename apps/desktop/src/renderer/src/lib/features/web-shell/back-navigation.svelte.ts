import { chat } from '$lib/stores/chat.svelte';
import { shell } from '$lib/stores/shell.svelte';
import { tasks } from '$lib/stores/tasks.svelte';
import { delegations } from '$lib/stores/delegations.svelte';
import { gitDiff } from '$lib/stores/git-diff.svelte';
import { narrowLayout } from '$lib/features/shell/narrow-layout.svelte';
import { motionMs } from '$lib/motion';
import { NATIVE_SHELL } from './shell';
import { clearSwipeDismissed, markSwipeDismissed } from './layer-transition';
import {
  closeActionFor,
  topSwipeLayerKind,
  swipeUnderlayKind,
  type LayerKind,
  type LayerFlags,
} from './layer-stack';
import {
  classifySwipeAxis,
  EDGE_SWIPE_START_PX,
  pushSwipeSample,
  shouldCompleteSwipeBack,
  SWIPE_SETTLE_MS,
  SWIPE_UNDERLAY_PARALLAX,
  swipeLayerTranslatePx,
  swipeProgress,
  swipeUnderlayTranslatePx,
  swipeVelocity,
  type SwipeSample,
} from './edge-swipe';

/**
 * web（PWA）+ 窄屏的返回导航（D96 WP5，design 46 §5.5）：把「层」（会话详情 /
 * 窄屏设置覆盖层 / Bot 详情覆盖层 / 全局搜索层）的打开映射成一条 history 记录，
 * 系统返回触发 popstate 时执行与 UI 返回按钮相同的动作。
 *
 * 覆盖范围（动作都取自各层已有的收口函数，顺序见 layer-stack.ts）：
 *  - 全局搜索层（shell.closeSearch）
 *  - 窄屏设置覆盖层（shell.closeNarrowSettings）
 *  - Bot 详情覆盖层（narrowLayout.closeBotDetail）
 *  - 会话详情层：层内二级页（Git diff / 任务详情 / 委派详情 → 各自的关闭
 *    函数，与左上角返回按钮一致）关闭后再关会话详情（含「新建项目」/ 团队
 *    服务器选择占位层 → chat.leaveCurrent / cancelProjectCompose /
 *    cancelTeamBotCreate）
 *
 * 实现注记：只维护一条「有层打开」的历史记录（不逐层入栈）——返回一次关掉最上
 * 层后，若仍有层开着，effect 会补推一条新记录，手势 / 系统返回因此逐层生效。
 *
 * 原生壳左缘跟手返回（D122）：WKWebView 默认不提供网页级返回手势，这里接管
 * 左缘右滑——拖动期间把最上层整页 1:1 向右平移、底层做 30% 视差（像 iOS
 * 原生 push/pop），松手按位移是否过半 / 快速轻扫决定滑出关闭还是回弹。
 * 会话内二级页（任务详情等）盖在对话内容之上（ChatsArea 的覆盖层），拖动
 * 二级页时露出的是下层对话 / 委派详情，关闭后与左上角返回落点一致。
 * 只在 NATIVE_SHELL 生效，桌面 Electron 端点零行为变化。
 */
export function bindWebBackNavigation(): () => void {
  let pushed = false;
  /** 正在由 UI 收层驱动 history.back()：忽略随之而来的那次 popstate。 */
  let syncing = false;

  const anyLayerOpen = (): boolean => topSwipeLayerKind(currentLayerFlags()) !== null;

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

    // 手势进行中若层被外部收掉 / 换层（例如事件触发其它路由）：立即回收平移与临时 class。
    $effect(() => {
      void currentLayerFlags();
      if (gesture === null && settling === null) return;
      const current = resolveSwipeLayer();
      const activeTarget = gesture?.layer.target ?? settling?.target;
      if (current === null || current.target !== activeTarget) abortGesture();
    });
  });

  const onPopstate = (): void => {
    abortGesture();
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

  // --- 左缘跟手返回 ---------------------------------------------------------

  const LAYER_SELECTORS = {
    search: '[data-testid="global-search-layer"]',
    settings: '[data-testid="narrow-settings-page"]',
    botDetail: '[data-testid="narrow-bot-detail"]',
    gitDiff: '[data-testid="git-diff-view"]',
    taskDetail: '[data-testid="task-run-view"]',
    delegationDetail: '[data-testid="delegation-detail-view"]',
    chatDetail: '[data-testid="narrow-detail-layer"]',
    chat: '[data-testid="chat-view"]',
    chatList: '[data-testid="narrow-list-layer"]',
    narrowShell: '[data-testid="narrow-shell"]',
  } as const;

  interface LayerTarget {
    kind: LayerKind;
    target: HTMLElement;
    underlay: HTMLElement | null;
  }
  interface SwipeGesture {
    startX: number;
    startY: number;
    width: number;
    layer: LayerTarget;
    phase: 'pending' | 'dragging';
    lastDx: number;
    pendingDx: number | null;
    rafId: number;
    samples: SwipeSample[];
  }
  interface SwipeSettle {
    target: HTMLElement;
    underlay: HTMLElement | null;
    complete: boolean;
    timer: number;
  }

  let gesture: SwipeGesture | null = null;
  let settling: SwipeSettle | null = null;
  /** 完成后等节点卸载再清内联样式，避免移除前闪回原位（按元素独立回收）。 */
  const removalCleanups: { target: HTMLElement; timer: number }[] = [];
  const SWIPING_CLASS = 'kepcup-swipe-back-active';
  const EDITABLE_SELECTOR =
    'input, textarea, select, [contenteditable], [contenteditable="true"], [role="textbox"]';

  function queryElement(selector: string): HTMLElement | null {
    const el = document.querySelector(selector);
    return el instanceof HTMLElement ? el : null;
  }

  /**
   * 解析当前最上层（与 closeTopLayer 的关闭顺序 / 视觉叠放一致，见 layer-stack.ts）：
   * 搜索层 → 设置层 → Bot 详情 → 会话内二级页（Git diff / 任务详情 / 委派详情）
   * → 会话详情层。
   */
  function resolveSwipeLayer(): LayerTarget | null {
    const flags = currentLayerFlags();
    const kind = topSwipeLayerKind(flags);
    if (kind === null) return null;
    const narrowShell = queryElement(LAYER_SELECTORS.narrowShell);
    const settingsEl = shell.narrowSettingsOpen ? queryElement(LAYER_SELECTORS.settings) : null;
    const botDetailEl = narrowLayout.botDetailOpen ? queryElement(LAYER_SELECTORS.botDetail) : null;
    // 底层视差取视觉上紧贴在下的一层（搜索之上可能还叠着设置 / Bot 详情）。
    if (kind === 'search') {
      const target = queryElement(LAYER_SELECTORS.search);
      if (target === null) return null;
      return {
        kind,
        target,
        underlay: settingsEl ?? botDetailEl ?? narrowShell,
      };
    }
    if (kind === 'settings') {
      if (settingsEl === null) return null;
      return { kind, target: settingsEl, underlay: botDetailEl ?? narrowShell };
    }
    if (kind === 'botDetail') {
      if (botDetailEl === null) return null;
      return { kind, target: botDetailEl, underlay: narrowShell };
    }
    // 会话详情层及其内部二级页：只在详情层内查目标 / 下一层，避免命中看板等
    // 对话框里的同名视图。
    const detailRoot = queryElement(LAYER_SELECTORS.chatDetail);
    if (detailRoot === null) return null;
    const target = detailRoot.querySelector<HTMLElement>(LAYER_SELECTORS[kind]);
    if (target === null) return null;
    const underlayKind = swipeUnderlayKind(kind, flags);
    let underlay: HTMLElement | null = null;
    if (underlayKind === 'chatList') {
      underlay = queryElement(LAYER_SELECTORS.chatList);
    } else if (underlayKind !== null) {
      underlay = detailRoot.querySelector<HTMLElement>(LAYER_SELECTORS[underlayKind]);
    }
    return { kind, target, underlay };
  }

  function setSwiping(active: boolean): void {
    document.documentElement.classList.toggle(SWIPING_CLASS, active);
  }

  function clearMotion(el: HTMLElement | null): void {
    if (el === null) return;
    el.style.transition = '';
    el.style.transform = '';
    el.style.willChange = '';
  }

  function cancelRemovalCleanups(): void {
    for (const entry of removalCleanups) {
      clearTimeout(entry.timer);
      clearMotion(entry.target);
      clearSwipeDismissed(entry.target);
    }
    removalCleanups.length = 0;
  }

  function scheduleRemovalCleanup(target: HTMLElement): void {
    for (let i = removalCleanups.length - 1; i >= 0; i -= 1) {
      const existing = removalCleanups[i];
      if (existing?.target === target) {
        clearTimeout(existing.timer);
        removalCleanups.splice(i, 1);
      }
    }
    const entry = { target, timer: 0 };
    removalCleanups.push(entry);
    let attempts = 0;
    const tick = (): void => {
      if (!target.isConnected || attempts >= 30) {
        clearMotion(target);
        clearSwipeDismissed(target);
        const index = removalCleanups.indexOf(entry);
        if (index >= 0) removalCleanups.splice(index, 1);
        return;
      }
      attempts += 1;
      entry.timer = window.setTimeout(tick, 16);
    };
    entry.timer = window.setTimeout(tick, 0);
  }

  /** 中止进行中的拖拽 / 收尾动画并恢复样式（dispose、popstate、resize）。 */
  function abortGesture(): void {
    if (gesture !== null) {
      if (gesture.rafId !== 0) cancelAnimationFrame(gesture.rafId);
      clearMotion(gesture.layer.target);
      clearMotion(gesture.layer.underlay);
      gesture = null;
    }
    if (settling !== null) {
      clearTimeout(settling.timer);
      clearMotion(settling.target);
      clearMotion(settling.underlay);
      clearSwipeDismissed(settling.target);
      settling = null;
    }
    setSwiping(false);
  }

  function paintGesture(g: SwipeGesture, dx: number): void {
    const progress = swipeProgress(dx, g.width);
    const targetX = swipeLayerTranslatePx(progress, g.width);
    const underlayX = swipeUnderlayTranslatePx(progress, g.width);
    g.layer.target.style.transform = `translate3d(${targetX}px, 0, 0)`;
    if (g.layer.underlay !== null) {
      g.layer.underlay.style.transform = `translate3d(${underlayX}px, 0, 0)`;
    }
  }

  function lockGesture(g: SwipeGesture, dx: number): void {
    // 起手后层可能已被别的操作关掉 / 换层：放弃本次手势。
    if (!g.layer.target.isConnected || resolveSwipeLayer()?.target !== g.layer.target) {
      gesture = null;
      return;
    }
    // 若层还在播进入过渡，先停掉 WAAPI 动画，避免和手写 transform 抢。
    if (typeof g.layer.target.getAnimations === 'function') {
      for (const animation of g.layer.target.getAnimations()) animation.cancel();
    }
    g.phase = 'dragging';
    g.layer.target.style.willChange = 'transform';
    g.layer.target.style.transition = 'none';
    if (g.layer.underlay !== null) {
      g.layer.underlay.style.willChange = 'transform';
      g.layer.underlay.style.transition = 'none';
    }
    setSwiping(true);
    paintGesture(g, dx);
  }

  function startSettle(g: SwipeGesture, complete: boolean, dx: number): void {
    gesture = null;
    const { target, underlay } = g.layer;
    if (!target.isConnected) {
      clearMotion(target);
      clearMotion(underlay);
      setSwiping(false);
      return;
    }
    const width = g.width;
    // 把当前位置钉到松手时的 dx（最后几帧可能还没 rAF 落笔）。
    const progress = swipeProgress(dx, width);
    target.style.transition = 'none';
    target.style.transform = `translate3d(${swipeLayerTranslatePx(progress, width)}px, 0, 0)`;
    if (underlay !== null) {
      underlay.style.transition = 'none';
      underlay.style.transform = `translate3d(${swipeUnderlayTranslatePx(progress, width)}px, 0, 0)`;
    }
    // 强制结算当前样式，下一步的 transition 才会从当前位置起步。
    void target.offsetWidth;

    const duration = motionMs(SWIPE_SETTLE_MS);
    const transition =
      duration > 0 ? `transform ${duration}ms cubic-bezier(0.22, 0.61, 0.36, 1)` : 'none';
    target.style.transition = transition;
    target.style.transform = `translate3d(${complete ? width : 0}px, 0, 0)`;
    if (underlay !== null) {
      underlay.style.transition = transition;
      underlay.style.transform = `translate3d(${
        complete ? 0 : -width * SWIPE_UNDERLAY_PARALLAX
      }px, 0, 0)`;
    }
    const settle: SwipeSettle = { target, underlay, complete, timer: 0 };
    settling = settle;
    settle.timer = window.setTimeout(() => finishSettle(settle), duration > 0 ? duration + 20 : 0);
  }

  function finishSettle(settle: SwipeSettle): void {
    if (settling !== settle) return;
    settling = null;
    setSwiping(false);
    const { target, underlay, complete } = settle;
    if (complete) {
      const layer = resolveSwipeLayer();
      if (layer !== null && layer.target === target && target.isConnected) {
        // 已滑出整屏：标记让 out 过渡直接结束，再走与 UI 返回相同的收口。
        markSwipeDismissed(target);
        closeTopLayer();
        // 底层已停在 0，与无 transform 等效，立即清理。
        clearMotion(underlay);
        scheduleRemovalCleanup(target);
        return;
      }
    }
    clearMotion(target);
    clearMotion(underlay);
  }

  function onTouchStart(event: TouchEvent): void {
    if (!NATIVE_SHELL || event.touches.length !== 1) return;
    if (gesture !== null || settling !== null) return;
    const touch = event.touches[0];
    if (touch === undefined || touch.clientX > EDGE_SWIPE_START_PX) return;
    const target = event.target;
    if (!(target instanceof Element)) return;
    if (target.closest(EDITABLE_SELECTOR) !== null) return;
    const layer = resolveSwipeLayer();
    if (layer === null) return;
    // 横向可滚动区域（代码块 / 表格等）起手不抢：保留它自己的横滑。
    if (isInsideHorizontalScroller(target, layer.target)) return;
    const width = window.innerWidth;
    if (!Number.isFinite(width) || width <= 0) return;
    const now = performance.now();
    gesture = {
      startX: touch.clientX,
      startY: touch.clientY,
      width,
      layer,
      phase: 'pending',
      lastDx: 0,
      pendingDx: null,
      rafId: 0,
      samples: [{ x: touch.clientX, t: now }],
    };
  }

  function onTouchMove(event: TouchEvent): void {
    const g = gesture;
    if (g === null) return;
    if (!g.layer.target.isConnected) {
      abortGesture();
      return;
    }
    if (event.touches.length !== 1) {
      // 第二根手指落下：已在拖动则回弹；尚未锁定的直接放弃本次手势。
      if (g.phase === 'dragging') startSettle(g, false, g.lastDx);
      else gesture = null;
      return;
    }
    const touch = event.touches[0];
    if (touch === undefined) return;
    const dx = touch.clientX - g.startX;
    const dy = touch.clientY - g.startY;
    if (g.phase === 'pending') {
      const intent = classifySwipeAxis(dx, dy);
      if (intent === 'reject') {
        gesture = null;
        return;
      }
      if (intent === 'pending') return;
      lockGesture(g, dx);
      if (gesture === null) return;
      event.preventDefault();
      pushSwipeSample(g.samples, { x: touch.clientX, t: performance.now() });
      g.lastDx = dx;
      g.pendingDx = dx;
      return;
    }
    // 水平意图明确后才 preventDefault，避免扼杀竖向滚动。
    event.preventDefault();
    g.lastDx = dx;
    g.pendingDx = dx;
    pushSwipeSample(g.samples, { x: touch.clientX, t: performance.now() });
    if (g.rafId === 0) {
      g.rafId = requestAnimationFrame(() => {
        g.rafId = 0;
        if (gesture === g && g.phase === 'dragging') {
          paintGesture(g, g.pendingDx ?? g.lastDx);
        }
      });
    }
  }

  function endGesture(event: TouchEvent): void {
    const g = gesture;
    if (g === null) return;
    gesture = null;
    if (g.rafId !== 0) cancelAnimationFrame(g.rafId);
    if (!g.layer.target.isConnected) {
      clearMotion(g.layer.target);
      clearMotion(g.layer.underlay);
      setSwiping(false);
      return;
    }
    if (g.phase !== 'dragging') {
      setSwiping(false);
      return;
    }
    const touch = event.changedTouches[0];
    if (touch === undefined) {
      startSettle(g, false, g.lastDx);
      return;
    }
    const dx = touch.clientX - g.startX;
    pushSwipeSample(g.samples, { x: touch.clientX, t: performance.now() });
    const velocityX = swipeVelocity(g.samples);
    const complete = shouldCompleteSwipeBack({ dx, width: g.width, velocityX });
    startSettle(g, complete, dx);
  }

  function cancelGesture(): void {
    const g = gesture;
    if (g === null) return;
    gesture = null;
    if (g.rafId !== 0) cancelAnimationFrame(g.rafId);
    if (g.phase === 'dragging') startSettle(g, false, g.lastDx);
    else setSwiping(false);
  }

  function onResize(): void {
    // 仅中止还在跟手的拖拽（屏宽过期）；已开始的收尾动画用固定像素，不打断。
    if (gesture !== null) {
      if (gesture.rafId !== 0) cancelAnimationFrame(gesture.rafId);
      clearMotion(gesture.layer.target);
      clearMotion(gesture.layer.underlay);
      gesture = null;
      setSwiping(false);
    }
  }

  function onVisibilityChange(): void {
    // 切后台 / 锁屏：若手势进行到一半，复位平移与临时类，避免回来时页面卡在偏移态。
    if (document.visibilityState === 'hidden') abortGesture();
  }

  window.addEventListener('touchstart', onTouchStart, { passive: true });
  window.addEventListener('touchmove', onTouchMove, { passive: false });
  window.addEventListener('touchend', endGesture, { passive: true });
  window.addEventListener('touchcancel', cancelGesture, { passive: true });
  window.addEventListener('resize', onResize);
  window.addEventListener('orientationchange', onResize);
  document.addEventListener('visibilitychange', onVisibilityChange);

  return () => {
    window.removeEventListener('popstate', onPopstate);
    window.removeEventListener('touchstart', onTouchStart);
    window.removeEventListener('touchmove', onTouchMove);
    window.removeEventListener('touchend', endGesture);
    window.removeEventListener('touchcancel', cancelGesture);
    window.removeEventListener('resize', onResize);
    window.removeEventListener('orientationchange', onResize);
    document.removeEventListener('visibilitychange', onVisibilityChange);
    abortGesture();
    cancelRemovalCleanups();
    disposeRoot();
  };
}

/** 横向可滚动祖先检查：命中后左缘起手让给该区域自己横滚。 */
function isInsideHorizontalScroller(target: Element, boundary: HTMLElement): boolean {
  let el: Element | null = target;
  while (el !== null) {
    const overflowX = getComputedStyle(el).overflowX;
    if ((overflowX === 'auto' || overflowX === 'scroll') && el.scrollWidth > el.clientWidth + 2) {
      return true;
    }
    if (el === boundary) break;
    el = el.parentElement;
  }
  return false;
}

/**
 * 关掉最上面一层（与各层 UI 返回按钮 / Esc 同一动作）。
 * 顺序对齐视觉叠放：搜索（z-50，DOM 最后）→ 设置页（z-50）→ Bot 详情（z-40）→ 会话详情。
 */
/** 当前各层打开状态快照（层栈判定与拖动目标解析共用）。 */
function currentLayerFlags(): LayerFlags {
  return {
    narrow: narrowLayout.narrow,
    searchOpen: shell.searchOpen,
    narrowSettingsOpen: shell.narrowSettingsOpen,
    botDetailOpen: narrowLayout.botDetailOpen,
    detailLayerOpen: chat.currentId !== null || chat.mainAreaOccupied,
    gitDiffOpen: gitDiff.target !== null,
    taskDetailOpen: tasks.openTaskId !== null,
    delegationDetailOpen: delegations.openDetailId !== null,
    composingProject: chat.composingProject,
    teamBotCreate: chat.teamBotCreate !== null,
    hasCurrentConversation: chat.currentId !== null,
  };
}

/**
 * 关掉最上面一层（与各层 UI 返回按钮 / Esc 同一动作，顺序见 layer-stack.ts）：
 * 搜索层 → 设置页 → Bot 详情 → 会话内二级页（与左上角返回同一收口）→ 会话详情。
 */
function closeTopLayer(): void {
  const action = closeActionFor(currentLayerFlags());
  switch (action) {
    case 'search':
      shell.closeSearch();
      return;
    case 'settings':
      shell.closeNarrowSettings();
      return;
    case 'botDetail':
      narrowLayout.closeBotDetail();
      return;
    case 'gitDiff':
      gitDiff.close({ restoreFocus: true });
      return;
    case 'taskDetail':
      tasks.closeDetail({ restoreFocus: true });
      return;
    case 'delegationDetail':
      delegations.closeDetail();
      return;
    case 'cancelProjectCompose':
      chat.cancelProjectCompose();
      if (chat.currentId === null) return;
      chat.leaveCurrent();
      return;
    case 'cancelTeamBotCreate':
      chat.cancelTeamBotCreate();
      if (chat.currentId === null) return;
      chat.leaveCurrent();
      return;
    case 'leaveConversation':
      chat.leaveCurrent();
      return;
    case null:
      return;
  }
}
