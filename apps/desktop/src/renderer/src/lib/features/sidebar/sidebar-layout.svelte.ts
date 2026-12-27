import { untrack } from 'svelte';
import { narrowLayout } from '$lib/features/shell/narrow-layout.svelte';
import {
  clampSidebarWidth,
  effectiveSidebarWidth,
  maxSidebarWidthFor,
  nextPanelDrawer,
  isSidebarCollapsed,
  loadSidebarWidth,
  saveSidebarWidth,
  settleSidebarWidth,
  SIDEBAR_DEFAULT_WIDTH,
} from './sidebar-layout';

/**
 * 左栏宽度布局状态（响应式状态必须在 .svelte.ts 中，$state 才会被编译）：
 * 右缘拖拽手柄调宽（pointer capture 逐帧跟手），释放低于吸附阈值收成
 * 图标模式（最小宽 = macOS 红绿灯占位），宽度落 localStorage。
 */
class SidebarLayoutState {
  width = $state(loadSidebarWidth(globalThis.localStorage ?? null));
  /**
   * 独立对话窗口没有左栏（BotChatWindowApp 启动时置起）：effectiveWidth 归零，
   * 文件 / 组件查看器的 left 偏移铺满整窗。每个渲染窗口各一份 store 实例，
   * 主窗口不受影响。
   */
  withoutSidebar = $state(false);
  /** 拖拽进行中：宽度不加过渡动画（逐帧跟手）。 */
  dragging = $state(false);

  setWithoutSidebar(): void {
    this.withoutSidebar = true;
  }

  /** 按窗口宽度夹取后的实际宽度（偏好宽度 width 不被改写，窗口拉回去就恢复）。 */
  effectiveWidth = $derived(
    this.withoutSidebar ? 0 : effectiveSidebarWidth(this.width, narrowLayout.windowWidth),
  );

  /**
   * 宽屏内右栏是否走覆盖抽屉（中窄窗口）：并排会把对话区挤到舒适宽以下（右栏按
   * 比例切宽，见 nextPanelDrawer）。带滞回（530 进 / 570 出，对话可用宽轴）——历史
   * 状态是滞回的一部分，不能用 $derived；初始值按当前窗口算一次，后续由 effect
   * 维护（单例构造不在组件上下文，$effect.root 包裹才能在模块加载时建立）。窗口 /
   * 侧栏宽度任一变化都可能翻转；窄屏下无意义（整树换 NarrowShell），消费点都在
   * 宽屏分支。
   */
  panelAsDrawer = $state(
    nextPanelDrawer(
      false,
      narrowLayout.windowWidth,
      effectiveSidebarWidth(this.width, narrowLayout.windowWidth),
    ),
  );

  /**
   * Bot 详情是否走全屏覆盖层：仅窄屏（33-narrow-layout）。宽屏一栏：窗口够宽并排、
   * 中窄覆盖抽屉（panelAsDrawer），不再有「宽屏放不下跳全屏层」的第三条分叉。
   */
  panelAsOverlay = $derived(narrowLayout.narrow);

  /**
   * 维护 panelAsDrawer 的滞回（历史状态是滞回的一部分，不能用 $derived）。单例
   * 构造不在组件上下文，$effect.root 包裹才能在模块加载时建立；单例不销毁，无需 dispose。
   */
  constructor() {
    $effect.root(() => {
      $effect(() => {
        const windowWidth = narrowLayout.windowWidth;
        const sidebarWidth = this.effectiveWidth;
        const next = nextPanelDrawer(
          untrack(() => this.panelAsDrawer),
          windowWidth,
          sidebarWidth,
        );
        if (next !== untrack(() => this.panelAsDrawer)) this.panelAsDrawer = next;
      });
    });
  }

  /** 最小宽即图标模式。 */
  collapsed = $derived(isSidebarCollapsed(this.width));

  /** 注入 Sidebar.Provider 的 wrapper 变量（覆盖套件默认值，全树继承）。 */
  widthStyle = $derived(`--sidebar-width: ${this.effectiveWidth}px;`);

  /** 拖拽中不加过渡（跟手）；松手吸附与双击复位才有平滑动画。 */
  transitionClass = $derived(this.dragging ? '' : 'transition-[width] duration-200 ease-linear');

  setWidth(width: number): void {
    this.width = clampSidebarWidth(width);
    saveSidebarWidth(globalThis.localStorage ?? null, this.width);
  }

  /** 双击手柄复位默认宽。 */
  resetWidth(): void {
    this.setWidth(SIDEBAR_DEFAULT_WIDTH);
  }

  /**
   * 右缘手柄按下：pointer capture 持续跟手调宽。clientX 以窗口内容左缘为
   * 零点（侧栏贴左），减去 wrapper 偏移兜底未来布局变化。
   */
  startResize(event: PointerEvent): void {
    if (event.button !== 0) return;
    const handle = event.currentTarget;
    if (!(handle instanceof HTMLElement)) return;
    event.preventDefault();
    handle.setPointerCapture(event.pointerId);
    this.dragging = true;
    // capture 后事件固定回手柄，但光标/选区仍按命中元素走，全局接管更稳。
    const body = document.body;
    const prevCursor = body.style.cursor;
    const prevUserSelect = body.style.userSelect;
    body.style.cursor = 'col-resize';
    body.style.userSelect = 'none';
    const originLeft =
      document.querySelector('[data-slot="sidebar-wrapper"]')?.getBoundingClientRect().left ?? 0;

    const onMove = (move: PointerEvent): void => {
      this.width = Math.min(
        clampSidebarWidth(move.clientX - originLeft),
        maxSidebarWidthFor(narrowLayout.windowWidth),
      );
    };
    const onUp = (): void => {
      handle.removeEventListener('pointermove', onMove);
      handle.removeEventListener('pointerup', onUp);
      handle.removeEventListener('pointercancel', onUp);
      // 先落吸附宽、再复位 dragging：复位后 width 过渡类恢复，吸附有动画。
      this.width = settleSidebarWidth(this.width);
      this.dragging = false;
      body.style.cursor = prevCursor;
      body.style.userSelect = prevUserSelect;
      saveSidebarWidth(globalThis.localStorage ?? null, this.width);
    };
    handle.addEventListener('pointermove', onMove);
    handle.addEventListener('pointerup', onUp);
    handle.addEventListener('pointercancel', onUp);
  }
}

export const sidebarLayout = new SidebarLayoutState();
