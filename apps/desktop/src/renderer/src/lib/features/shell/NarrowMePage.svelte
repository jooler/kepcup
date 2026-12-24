<script lang="ts">
  import { ChevronRight, LogOut, MonitorSmartphone, Settings2 } from '@lucide/svelte';
  import { t } from '$lib/i18n';
  import { shell } from '$lib/stores/shell.svelte';
  import { settingsStore } from '$lib/stores/settings.svelte';
  import UserAvatar from '$lib/avatars/UserAvatar.svelte';
  import ProfileSection from '$lib/features/settings/ProfileSection.svelte';
  import { clientIdentity } from '$lib/features/collab/client-identity';
  import { clientNameDialog } from '$lib/features/collab/client-name-dialog.svelte';
  import NarrowPage from './NarrowPage.svelte';
  import {
    CAN_DISCONNECT_TO_HOME,
    disconnectToShellHome,
  } from '$lib/features/web-shell/shell-disconnect';

  /**
   * 窄屏「我」tab 页（33-narrow-layout）：用户卡（头像与名称来自「个人资料」，
   * 未设置时回退本地用户占位）+ 设置入口 + 个人资料分区（复用设置分区，窄屏
   * 设置页里没有这一项）。设置入口不带分区参——shell.openSettings() 在窄屏落
   * 到设置分组列表页（NarrowSettings），再进各分组详情。顶部只有红绿灯拖拽带
   * （不渲染标题，见 NarrowPage）。
   */
  const userName = $derived(settingsStore.userDisplayName);
</script>

<NarrowPage testid="narrow-me-page">
  <div class="space-y-4 p-4 pb-8">
    <div class="flex items-center gap-3">
      <UserAvatar class="size-14" testId="narrow-me-avatar" />
      <div class="min-w-0">
        <p class="truncate text-base font-medium" data-testid="narrow-me-name">{userName}</p>
        <p class="truncate text-xs text-muted-foreground">{t('sidebar.userEmail')}</p>
      </div>
    </div>

    <button
      type="button"
      class="flex w-full cursor-pointer items-center gap-2.5 rounded-xl border p-3 text-left
        text-sm transition-colors hover:bg-accent/40"
      onclick={() => shell.openSettings()}
      data-testid="narrow-me-settings"
    >
      <Settings2 class="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
      <span class="flex-1">{t('menu.settings')}</span>
      <ChevronRight class="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
    </button>

    <button
      type="button"
      class="flex w-full cursor-pointer items-center gap-2.5 rounded-xl border p-3 text-left
        text-sm transition-colors hover:bg-accent/40"
      onclick={() => clientNameDialog.openDialog()}
      data-testid="narrow-me-device-name"
    >
      <MonitorSmartphone class="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
      <span class="flex-1">{t('menu.deviceName')}</span>
      <span class="max-w-32 truncate text-xs text-muted-foreground">{clientIdentity.name}</span>
      <ChevronRight class="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
    </button>

    <!-- 原生壳的断开出口（D122）：原来悬浮在右上角，命中区小且遮挡顶栏；移到
         「我 · 设备名称」条目下方做成整行 48px 按钮，断开回 App 原生首页。 -->
    {#if CAN_DISCONNECT_TO_HOME}
      <button
        type="button"
        class="flex min-h-12 w-full cursor-pointer items-center justify-center gap-2 rounded-xl border
          border-border px-4 py-3 text-sm font-medium text-muted-foreground transition-colors
          hover:bg-accent/40 active:bg-accent/60"
        title={t('web.shell.disconnectHint')}
        onclick={disconnectToShellHome}
        data-testid="narrow-me-disconnect"
      >
        <LogOut class="size-4 shrink-0" aria-hidden="true" />
        {t('web.shell.disconnect')}
      </button>
    {/if}

    <ProfileSection />
  </div>
</NarrowPage>
