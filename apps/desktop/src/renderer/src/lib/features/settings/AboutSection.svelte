<script lang="ts">
  import { t } from '$lib/i18n';
  import { toast } from 'svelte-sonner';
  import { core } from '$lib/rpc/client.svelte';
  import { updateStore } from '$lib/stores/update.svelte';
  import { endpointSupports } from '$lib/features/web-shell/endpoint';
  import { Button } from '$lib/components/ui/button';
  import {
    CircleArrowUp,
    CircleCheck,
    Download,
    Globe,
    LoaderCircle,
    RefreshCw,
    ScrollText,
    Sparkles,
    Star,
    TriangleAlert,
    X,
  } from '@lucide/svelte';
  import appIconUrl from '../../../../../../resources/icons/256x256.png?url';
  import githubIconUrl from '@lobehub/icons-static-svg/icons/github.svg?url';
  import { externalUpdateChannelLabelKey } from '../update/external-update';
  import {
    dismissStarBanner,
    isStarBannerDismissed,
    openAboutLink,
    type AboutLinkKey,
  } from './about-links';
  import { aboutUpdateView } from './about-view';

  /**
   * 设置「关于」页：应用图标 / 名称 / 版本、更新状态与操作（从原「通用」分区
   * 迁入，相位与门控语义保持不变）、官网 / 更新日志 / 近期更新三个外链，以及
   * GitHub Star 引导横幅（关闭状态仅当前应用实例内存态，应用重启后重新出现）。
   *
   * 不提供「自动下载更新」开关：更新流程目前始终在查到新版本后自动下载（取消
   * 即跳过该版本，见 updater.ts），仓库没有对应的可持久化设置，不凭空造一个
   * 不工作的开关。外链复用对话外链同一条打开链路（桌面 IPC / web window.open）。
   */

  const updateStatus = $derived(updateStore.status);
  const updateView = $derived(aboutUpdateView(core.platform?.updateChannel, updateStatus));
  /** 右上角主按钮文案（相位 → key 由 aboutUpdateView 决定；无按钮时为空串）。 */
  const actionLabel = $derived(updateView.labelKey === null ? '' : t(updateView.labelKey));
  const canInstallUpdate = $derived(endpointSupports('install-update'));
  const managedStoreText = $derived(
    updateView.managed === null
      ? ''
      : t('update.managedByStore', {
          store: t(externalUpdateChannelLabelKey(updateView.managed)),
        }),
  );
  /** awaiting-user：执行未在预算内排空，中断必须二次确认（BR-P13-005 红线）。 */
  const awaitingRuns = $derived(updateView.activeRuns ?? 0);
  let confirmInterrupt = $state(false);

  // 门控离开 awaiting-user（继续等待后排空成功 / 安装中）→ 确认条随之收起。
  $effect(() => {
    if (updateView.phase !== 'awaiting-user') confirmInterrupt = false;
  });

  // 关闭状态仅本应用实例内存态（见 about-links.ts）；旧持久化键在那里初始化时清理。
  // `$state` 副本负责本组件内的响应式，模块变量不需具备响应性。
  let starDismissed = $state(isStarBannerDismissed());

  function dismissStar(): void {
    dismissStarBanner();
    starDismissed = true;
  }

  async function openLink(key: AboutLinkKey): Promise<void> {
    try {
      await openAboutLink(key, {
        desktop: window.kepcup?.isWeb !== true,
        openExternal: window.kepcup?.openExternal,
        openWindow: (target, name, features) => window.open(target, name, features),
      });
    } catch {
      toast.error(t('about.openLinkFailed'));
    }
  }

  async function checkUpdate(): Promise<void> {
    await updateStore.checkInteractive();
  }

  /** awaiting-user 的二次确认通过：才允许中断在途执行并安装。 */
  function confirmedInterruptInstall(): void {
    confirmInterrupt = false;
    void updateStore.applyWithFeedback();
  }

  /** 「继续等待」：收起确认条并重臂门控的排空轮询（不中断任何执行）。 */
  function keepWaiting(): void {
    confirmInterrupt = false;
    void updateStore.keepWaiting();
  }
</script>

<section class="space-y-3" data-testid="settings-about">
  <div class="overflow-hidden rounded-xl border bg-card text-card-foreground">
    <!-- 应用信息：图标 + 名称 + 当前版本；右侧随更新相位给出主操作。 -->
    <div class="flex flex-wrap items-center gap-4 p-5">
      <img src={appIconUrl} alt="" class="size-14 shrink-0 rounded-xl" aria-hidden="true" />
      <div class="min-w-0 flex-1">
        <div class="truncate text-base font-semibold">KepCup</div>
        <div class="mt-0.5 text-sm text-muted-foreground" data-testid="about-version">
          {t('about.version', { version: core.platform?.version ?? '—' })}
        </div>
      </div>
      {#if updateView.show && updateView.managed === null}
        {#if updateView.action === 'restart'}
          <!-- ready-to-install：更新包已下载完成，主按钮就是「重启并应用更新」。 -->
          <Button
            size="sm"
            class={canInstallUpdate ? '' : 'opacity-50'}
            disabled={!canInstallUpdate}
            title={canInstallUpdate ? undefined : t('settings.desktopOnly')}
            onclick={() => void updateStore.applyWithFeedback()}
            data-testid="settings-update-apply"
          >
            <RefreshCw class="size-4" aria-hidden="true" />
            {actionLabel}
          </Button>
        {:else if updateView.action === 'interrupt'}
          <Button
            size="sm"
            variant="destructive"
            class={canInstallUpdate ? '' : 'opacity-50'}
            disabled={!canInstallUpdate}
            title={canInstallUpdate
              ? t('update.awaitingUser', { count: awaitingRuns })
              : t('settings.desktopOnly')}
            onclick={() => (confirmInterrupt = true)}
            data-testid="settings-update-apply"
          >
            <TriangleAlert class="size-4" aria-hidden="true" />
            {actionLabel}
          </Button>
        {:else if updateView.action === 'download-skipped'}
          <Button
            size="sm"
            variant="outline"
            class={canInstallUpdate ? '' : 'opacity-50'}
            disabled={!canInstallUpdate}
            title={canInstallUpdate ? undefined : t('settings.desktopOnly')}
            onclick={() => void updateStore.downloadSkippedInteractive()}
            data-testid="settings-update-download-skipped"
          >
            <Download class="size-4" aria-hidden="true" />
            {actionLabel}
          </Button>
        {:else if updateView.action === 'check'}
          <Button
            size="sm"
            variant="outline"
            class={canInstallUpdate ? '' : 'opacity-50'}
            disabled={updateView.checking || !canInstallUpdate}
            title={canInstallUpdate ? undefined : t('settings.desktopOnly')}
            onclick={() => void checkUpdate()}
            data-testid="settings-check-update"
          >
            {#if updateView.checking}
              <LoaderCircle class="size-4 animate-spin" aria-hidden="true" />
            {/if}
            {actionLabel}
          </Button>
        {/if}
      {/if}
    </div>

    <!-- 更新状态区：商店渠道只显示归属说明；应用内更新按真实相位展示。 -->
    {#if updateView.show}
      <div class="border-t px-5 py-4 text-sm" data-testid="settings-update-row">
        {#if updateView.managed !== null}
          <p class="text-muted-foreground" data-testid="settings-update-managed">
            {managedStoreText}
          </p>
        {:else if updateView.phase === 'downloading'}
          {#if updateView.version !== null}
            <p class="font-medium">
              {t('about.newVersion', { version: updateView.version })}
            </p>
          {/if}
          <p
            class="mt-1.5 flex items-center gap-2 text-muted-foreground"
            data-testid="settings-update-downloading"
          >
            <LoaderCircle class="size-4 shrink-0 animate-spin" aria-hidden="true" />
            {updateView.percent === null
              ? t('about.downloadingBackground')
              : t('update.downloadingProgress', {
                  version: updateView.version ?? '',
                  percent: Math.round(updateView.percent),
                })}
          </p>
        {:else if updateView.phase === 'waiting-runs'}
          {#if updateView.version !== null}
            <p class="font-medium">
              {t('about.newVersion', { version: updateView.version })}
            </p>
          {/if}
          <p
            class="mt-1.5 flex items-center gap-2 text-muted-foreground"
            data-testid="settings-update-waiting"
          >
            <LoaderCircle class="size-4 shrink-0 animate-spin" aria-hidden="true" />
            {t('update.downloadedWaiting', { version: updateView.version ?? '' })}
          </p>
        {:else if updateView.phase === 'ready-to-install'}
          <p
            class="flex items-start gap-2 text-muted-foreground"
            data-testid="settings-update-ready"
          >
            <CircleCheck class="mt-0.5 size-4 shrink-0 text-primary" aria-hidden="true" />
            <span>{t('update.cardReady', { version: updateView.version ?? '' })}</span>
          </p>
        {:else if updateView.phase === 'awaiting-user'}
          {#if updateView.version !== null}
            <p class="font-medium">
              {t('about.newVersion', { version: updateView.version })}
            </p>
          {/if}
          {#if !confirmInterrupt}
            <p class="mt-1.5 flex items-start gap-2 text-muted-foreground">
              <TriangleAlert class="mt-0.5 size-4 shrink-0 text-destructive" aria-hidden="true" />
              <span>{t('update.awaitingUser', { count: awaitingRuns })}</span>
            </p>
          {:else}
            <div
              class="mt-2 flex min-w-0 flex-1 flex-wrap items-center gap-2 rounded-md border
                border-destructive/40 bg-destructive/5 p-2"
              role="alertdialog"
              aria-label={t('update.installAnyway')}
              data-testid="settings-update-confirm-box"
            >
              <span class="min-w-0 flex-1 text-xs text-muted-foreground">
                {t('update.awaitingUser', { count: awaitingRuns })}
              </span>
              <div class="flex gap-2">
                <Button variant="outline" size="sm" onclick={() => (confirmInterrupt = false)}>
                  {t('common.cancel')}
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  onclick={keepWaiting}
                  data-testid="settings-update-keep-waiting"
                >
                  {t('update.keepWaiting')}
                </Button>
                <Button
                  variant="destructive"
                  size="sm"
                  onclick={confirmedInterruptInstall}
                  data-testid="settings-update-install-anyway"
                >
                  {t('update.installAnyway')}
                </Button>
              </div>
            </div>
          {/if}
        {:else if updateView.phase === 'available-skipped'}
          <p
            class="flex items-start gap-2 text-muted-foreground"
            data-testid="settings-update-skipped"
          >
            <CircleArrowUp class="mt-0.5 size-4 shrink-0" aria-hidden="true" />
            <span>{t('update.availableSkipped', { version: updateView.version ?? '' })}</span>
          </p>
        {:else if updateView.phase === 'checking'}
          <p class="flex items-center gap-2 text-muted-foreground">
            <LoaderCircle class="size-4 shrink-0 animate-spin" aria-hidden="true" />
            {t('update.checking')}
          </p>
        {:else if updateView.phase === 'installing'}
          <p class="flex items-center gap-2 text-muted-foreground">
            <LoaderCircle class="size-4 shrink-0 animate-spin" aria-hidden="true" />
            {t('about.installing')}
          </p>
        {:else if updateView.phase === 'error'}
          <p class="flex items-start gap-2 text-destructive" data-testid="settings-update-error">
            <TriangleAlert class="mt-0.5 size-4 shrink-0" aria-hidden="true" />
            <span>{t('update.checkFailed', { reason: updateView.message ?? '' })}</span>
          </p>
        {:else}
          <p class="text-muted-foreground">{t('about.idleStatus')}</p>
        {/if}
      </div>
    {/if}

    <!-- 外链：官方网站 / 更新日志 / 近期更新（暂无使用教程，不放）。 -->
    <div class="flex flex-wrap items-center gap-2 border-t px-5 py-4">
      <Button
        variant="outline"
        size="sm"
        onclick={() => void openLink('website')}
        data-testid="about-link-website"
      >
        <Globe class="size-4" aria-hidden="true" />
        {t('about.website')}
      </Button>
      <Button
        variant="outline"
        size="sm"
        onclick={() => void openLink('changelog')}
        data-testid="about-link-changelog"
      >
        <ScrollText class="size-4" aria-hidden="true" />
        {t('about.changelog')}
      </Button>
      <Button
        variant="outline"
        size="sm"
        onclick={() => void openLink('recentUpdates')}
        data-testid="about-link-recent"
      >
        <Sparkles class="size-4" aria-hidden="true" />
        {t('about.recentUpdates')}
      </Button>
    </div>

    <!-- GitHub Star 引导：关闭后仅本应用实例内隐藏，应用重启后再次出现。 -->
    {#if !starDismissed}
      <div
        class="flex flex-wrap items-center gap-3 border-t bg-primary/5 px-5 py-3.5"
        data-testid="about-star-banner"
      >
        <Star class="size-5 shrink-0 fill-primary text-primary" aria-hidden="true" />
        <p class="min-w-0 flex-1 text-sm">{t('about.starPrompt')}</p>
        <Button
          variant="outline"
          size="sm"
          onclick={() => void openLink('github')}
          data-testid="about-star-action"
        >
          <span
            class="size-4 shrink-0 bg-current"
            style={`-webkit-mask: url("${githubIconUrl}") center / contain no-repeat; mask: url("${githubIconUrl}") center / contain no-repeat;`}
            aria-hidden="true"
          ></span>
          {t('about.starAction')}
        </Button>
        <Button
          variant="ghost"
          size="icon-sm"
          onclick={dismissStar}
          aria-label={t('about.dismissStar')}
          title={t('about.dismissStar')}
          data-testid="about-star-dismiss"
        >
          <X class="size-4" aria-hidden="true" />
        </Button>
      </div>
    {/if}
  </div>
</section>
