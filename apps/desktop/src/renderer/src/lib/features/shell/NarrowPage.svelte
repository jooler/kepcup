<script lang="ts">
  import type { Snippet } from 'svelte';
  import { ENDPOINT_KIND } from '$lib/features/web-shell/endpoint';

  /**
   * 窄屏 tab 页骨架（33-narrow-layout）：顶部是一条与 macOS 红绿灯等高的空白
   * 拖拽带（不渲染标题——红绿灯压在标题文字上；高度保留，否则下方元素上移后
   * 仍被红绿灯盖住）+ 独立滚动的内容区。显式铺不透明背景——macOS 毛玻璃下
   * html/body 透明，只有侧栏（列表页）透出材质，内容页自己铺满背景色。
   * 内容区横向不滚动（复用的分区内容里个别元素可能超宽，纵向滚动即可）。
   */
  let {
    testid,
    scroll = true,
    children,
  }: {
    testid: string;
    /** false：内容区不滚动，由页面内容自管（如扩展中心各分组的内部滚动）。 */
    scroll?: boolean;
    children: Snippet;
  } = $props();
</script>

<div class="flex min-h-0 flex-1 flex-col bg-background" data-testid={testid}>
  <!-- 顶部留白只为桌面 Electron 窄窗让出 macOS 红绿灯；移动 web / 原生壳没有
       原生标题栏，去掉这条 56px 空白带。 -->
  {#if ENDPOINT_KIND === 'desktop'}
    <div class="app-drag h-14 shrink-0"></div>
  {/if}
  <div
    class={scroll
      ? 'min-h-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-contain'
      : 'flex min-h-0 flex-1 flex-col overflow-x-hidden'}
  >
    <!-- iPad 宽屏：单栏内容限制在舒适阅读宽度内居中，不把设置/画像条目拉满全宽。 -->
    <div class="mx-auto flex min-h-0 w-full max-w-3xl flex-1 flex-col">{@render children()}</div>
  </div>
</div>
