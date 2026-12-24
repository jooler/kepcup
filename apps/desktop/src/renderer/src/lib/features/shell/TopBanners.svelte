<script lang="ts">
  import { core } from '$lib/rpc/client.svelte';
  import ReconnectBanner from './ReconnectBanner.svelte';
  import NoModelBanner from '$lib/features/onboarding/NoModelBanner.svelte';
  import UnattendedBanner from '$lib/features/approvals/UnattendedBanner.svelte';
  import { narrowLayout } from './narrow-layout.svelte';
  import { permissions } from '$lib/stores/permissions.svelte';
  import { ENDPOINT_KIND } from '$lib/features/web-shell/endpoint';

  /**
   * 全局顶部浮层通知（重连 / 无模型 / 无人值守）：固定定位、不参与主布局高度，
   * 避免把 h-screen 的应用撑出滚动条。三条同时成立时纵向堆叠，不互相遮挡。
   *
   * 「无模型」只在核心真正可用时提示：锁屏 / 核心错误页 / 断连重连期间
   * 设置快照可能仍是旧值，药丸浮在全屏状态页之上只会误导（这些页面自身
   * 已说明发生了什么）。窄屏下仍只出现在「对话」tab（其它 tab 不依赖模型），
   * 与原先挂在 NarrowShell 对话页时的可见范围一致。
   */
  const coreUsable = $derived(
    core.connection === 'connected' && core.coreStatus?.status === 'ready',
  );
  const showNoModel = $derived(
    coreUsable && (!narrowLayout.narrow || narrowLayout.tab === 'chats'),
  );
  const hasBanner = $derived(
    core.connection === 'reconnecting' || showNoModel || permissions.unattended.enabled,
  );
</script>

<!-- web / 原生壳（移动端）：通知条按普通流排在应用顶部（order-first），不悬浮在
     状态栏 / 顶栏上方遮挡搜索、新增与返回按钮；桌面 Electron 保持原固定浮层。 -->
<div
  class="pointer-events-none z-40 flex flex-col items-center gap-2 px-4 {ENDPOINT_KIND ===
    'remote' && narrowLayout.narrow
    ? `relative order-first w-full shrink-0 py-1 ${hasBanner ? '' : 'hidden'}`
    : 'fixed inset-x-0 top-3'}"
  data-testid="top-banners"
>
  {#if core.connection === 'reconnecting'}
    <ReconnectBanner />
  {/if}
  {#if showNoModel}
    <NoModelBanner />
  {/if}
  <UnattendedBanner />
</div>
