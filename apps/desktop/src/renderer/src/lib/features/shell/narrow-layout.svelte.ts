/**
 * 窄屏布局状态（响应式状态必须在 .svelte.ts 中，$state 才会被编译）：窗口宽度断点、
 * 底部 tab、Bot 详情覆盖层。
 *
 * 宽度经 App.svelte 的 `<svelte:window bind:innerWidth>` 回填——resize 即时更新
 * （不使用 matchMedia：其 change 监听在部分环境拖拽窗口时不触发，导致切换
 * 滞后到刷新）。窄屏 / 宽屏是同一窗口的两种形态，不持久化；判定带滞回（640 进入、
 * 680 退出，见 nextNarrow），避免断点附近抖动导致整树反复重挂载。
 *
 * 切 tab 离开对话详情层时覆盖层一并收起；宽 / 窄切换时覆盖层状态由
 * shell.resetForLayoutChange 统一复位（宽屏的右栏开合归 shell.rightPanelCollapsed）。
 */
import { isNarrowWidth, nextNarrow, resolveNarrowTab, type NarrowTab } from './narrow-layout';
import { NATIVE_SHELL } from '$lib/features/web-shell/shell';

/**
 * 团队服务器模式判定（NarrowShell 绑定为 `() => teamContext.endpointIsTeam`）。
 * 不直接 import teamContext：team-context → friends → shell store → 本模块存在
 * 循环依赖，且这里只需要一个同步判定入口。未绑定（单测 / 窄屏未挂载）恒 false，
 * 个人版行为不变。
 */
let isTeamMode: () => boolean = () => false;

export function bindNarrowTeamMode(resolver: () => boolean): void {
  isTeamMode = resolver;
}

class NarrowLayoutState {
  #windowWidth = $state(typeof window !== 'undefined' ? window.innerWidth : 1280);
  /**
   * 窗口处于窄屏模式（带滞回，见 nextNarrow）。原生壳（D122）恒窄屏：
   * Capacitor 手机 / iPad 横竖屏都用单栏 + 底部 tab，不进入桌面三栏形态；
   * 普通浏览器 / PWA 仍按窗口宽度判定。
   */
  narrow = $state(NATIVE_SHELL || isNarrowWidth(typeof window !== 'undefined' ? window.innerWidth : 1280));
  /** 底部全局 tab（第一层导航）。 */
  tab = $state<NarrowTab>('chats');
  /** 会话详情顶部的 Bot 药丸打开的全屏覆盖层（右栏内容）。 */
  botDetailOpen = $state(false);

  /** 窗口内容宽（svelte:window bind:innerWidth 回填；写入同时按滞回更新 narrow）。 */
  get windowWidth(): number {
    return this.#windowWidth;
  }

  set windowWidth(width: number) {
    this.#windowWidth = width;
    const narrow = NATIVE_SHELL ? true : nextNarrow(this.narrow, width);
    if (narrow !== this.narrow) this.narrow = narrow;
  }

  selectTab(tab: NarrowTab): void {
    // 团队模式下「扩展」不可达：选中 / 深链试图切过去时回落到合法 tab。
    this.tab = resolveNarrowTab(tab, isTeamMode());
    // 切 tab = 离开对话详情层，覆盖层随之收起。
    this.botDetailOpen = false;
  }

  openBotDetail(): void {
    this.botDetailOpen = true;
  }

  closeBotDetail(): void {
    this.botDetailOpen = false;
  }
}

export const narrowLayout = new NarrowLayoutState();
