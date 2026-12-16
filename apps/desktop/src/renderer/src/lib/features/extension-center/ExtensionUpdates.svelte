<script lang="ts">
  import type { PluginSummary } from '@kepcup/shared';
  import { t } from '$lib/i18n';
  import { Button } from '$lib/components/ui/button';
  import { Badge } from '$lib/components/ui/badge';
  import { plugins } from '../plugins/plugins.svelte';
  import PluginIcon from '../plugins/PluginIcon.svelte';
  import PluginInstallDialog from '../plugins/PluginInstallDialog.svelte';
  import { pluginUpdateActions } from './update-actions.svelte';
  import { updatablePlugins } from './updates-view';

  /**
   * 扩展中心 →「更新」页签（2026-12）：聚合所有已安装且有新版本（`updateAvailable`）的
   * 插件——卡片展示当前版本 → 可更新版本，点「更新」打开与市场 / 已安装同一套
   * `PluginInstallDialog`（检视、权限扩大确认、必填配置仍走原流程，不绕过）。
   *
   * 顶部右侧提供「检查更新」与「全部更新」：全部更新复用 `plugins.updateAll()`（仅直接
   * 更新无需确认的插件，其余跳过并在 toast 里提示逐个确认）；后台启动刷新与手动检查
   * 在 store 内共享在途 Promise，避免重复请求。
   *
   * `bleed` 同其它分组：宽屏设置页里滚动区铺满整行，留白由滚动容器内边距提供。
   */
  let { bleed = false }: { bleed?: boolean } = $props();

  $effect(() => {
    plugins.start();
    void plugins.load();
  });

  let installOpen = $state(false);
  let installTarget = $state<{ id: string; version?: string } | undefined>(undefined);

  const updates = $derived(updatablePlugins(plugins.plugins));
  const hasUpdates = $derived(updates.length > 0);

  function openUpdate(plugin: PluginSummary): void {
    // 与已安装页的更新入口同源：检视 + 确认弹框（不直接调用 plugins.update）。
    installTarget = { id: plugin.id };
    installOpen = true;
  }
</script>

<div
  class="min-h-0 flex-1 overflow-x-hidden overflow-y-auto pt-3 {bleed
    ? 'px-6 pb-4 sm:px-16 sm:pb-6'
    : 'pr-0.5'}"
  data-testid="extension-updates"
>
  <div
    class="mb-3 flex items-start justify-between gap-2 px-0.5"
    data-testid="plugins-updates-header"
  >
    <div class="min-w-0">
      <h2 class="text-sm font-medium">{t('plugins.updates.title')}</h2>
      <p class="mt-0.5 text-xs text-muted-foreground">{t('plugins.updates.hint')}</p>
    </div>
    <div class="flex shrink-0 flex-wrap items-center justify-end gap-2">
      <Button
        size="sm"
        variant="ghost"
        disabled={pluginUpdateActions.busy}
        onclick={() => void pluginUpdateActions.check()}
        data-testid="plugins-updates-check"
      >
        {pluginUpdateActions.checkingLabel
          ? t('plugins.update.checking')
          : t('plugins.update.check')}
      </Button>
      <Button
        size="sm"
        variant="secondary"
        disabled={!hasUpdates || pluginUpdateActions.busy}
        onclick={() => void pluginUpdateActions.updateAll()}
        data-testid="plugins-updates-update-all"
      >
        {pluginUpdateActions.updatingAll
          ? t('plugins.update.updatingAll')
          : t('plugins.update.all')}
      </Button>
    </div>
  </div>

  {#if plugins.loadError !== null && plugins.plugins.length === 0}
    <p class="px-0.5 text-xs text-destructive" data-testid="plugins-updates-error">
      {t('plugins.loadFailed', { reason: plugins.loadError })}
    </p>
  {:else if updates.length === 0}
    <p class="px-0.5 text-xs text-muted-foreground" data-testid="plugins-updates-empty">
      {plugins.loading ? t('plugins.updates.loading') : t('plugins.updates.empty')}
    </p>
  {:else}
    <div
      class="grid grid-cols-1 gap-3 @xl:grid-cols-2 @3xl:grid-cols-3"
      data-testid="plugins-updates-grid"
    >
      {#each updates as plugin (plugin.id)}
        {@const available = plugin.updateAvailable}
        <div
          class="relative flex flex-col gap-1.5 rounded-xl border bg-card px-4 py-3.5 text-sm"
          data-testid={`plugins-updates-card-${plugin.id}`}
          data-plugin-id={plugin.id}
        >
          <div class="flex flex-wrap items-center gap-2">
            <PluginIcon src={plugin.iconDataUri} label={plugin.name} class="size-7" />
            <span class="font-medium">{plugin.name}</span>
            <Badge variant="outline">{t(`plugins.origin.${plugin.origin}`)}</Badge>
            <Badge
              variant="outline"
              class={plugin.tier === 'developer' ? 'border-destructive text-destructive' : ''}
            >
              {t(`plugins.tier.${plugin.tier}`)}
            </Badge>
          </div>
          {#if plugin.description.length > 0}
            <p class="text-xs text-muted-foreground">{plugin.description}</p>
          {/if}
          <div
            class="flex flex-wrap items-center gap-1.5"
            data-testid={`plugins-updates-version-${plugin.id}`}
          >
            <span class="text-xs text-muted-foreground">
              {t('plugins.updates.versionTo', {
                from: plugin.version,
                to: available?.version ?? plugin.version,
              })}
            </span>
            {#if plugin.revoked !== null}
              <span class="text-xs text-destructive">
                {plugin.revoked === 'disable'
                  ? t('plugins.revoked.disable')
                  : t('plugins.revoked.warn')}
              </span>
            {/if}
          </div>
          <div class="mt-1 flex justify-end">
            <Button
              size="sm"
              variant="secondary"
              onclick={() => openUpdate(plugin)}
              data-testid={`plugins-updates-update-${plugin.id}`}
            >
              {t('plugins.update.button')}
            </Button>
          </div>
        </div>
      {/each}
    </div>
  {/if}
</div>

<PluginInstallDialog bind:open={installOpen} mode="marketplace" marketplace={installTarget} />
