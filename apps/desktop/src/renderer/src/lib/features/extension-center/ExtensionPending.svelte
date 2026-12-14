<script lang="ts">
  import { Loader2 } from '@lucide/svelte';
  import { t } from '$lib/i18n';
  import { plugins } from '../plugins/plugins.svelte';
  import PluginIcon from '../plugins/PluginIcon.svelte';
  import PluginInstallDialog from '../plugins/PluginInstallDialog.svelte';
  import { Button } from '$lib/components/ui/button';
  import { Badge } from '$lib/components/ui/badge';
  import { formatBytes } from '../settings/mcpb-install';
  import type { PendingPluginInstall } from '../plugins/pending-installs';

  /**
   * 扩展中心 →「待安装」（2026-12）：市场包已下载完成、但用户还没确认安装的插件。
   *
   * 这些包是用户安装时中途关闭弹框留下的：下载在后台继续，完成后由 `plugins` store
   * 落到 `pending`（落 localStorage，重启后仍在）；侧栏扩展中心按钮显示数量角标。
   * 点「安装」重新走同一个安装弹框（包已缓存，检视不再下载），用户看到权限 / 配置后
   * 再确认；「移除」只丢掉待安装记录，不删 core 的包缓存。
   *
   * 顶部同时展示仍在下载的条目（`plugins.preparing`），关闭弹框后也能看到进度；
   * 角标只统计已下载完成的（待安装）数量。
   *
   * `bleed` 同其它分组：宽屏设置页里滚动区铺满整行，留白由滚动容器内边距提供。
   */

  let { bleed = false }: { bleed?: boolean } = $props();

  $effect(() => {
    plugins.start();
    // 图标 / 名称来自市场索引；已安装清单用于角标对账（store 里已去重，这里补首屏）。
    void plugins.loadMarket();
    void plugins.load();
  });

  let installOpen = $state(false);
  let installTarget = $state<{ id: string; version?: string } | undefined>(undefined);

  const ready = $derived(
    [...plugins.pending].sort((left, right) => right.preparedAt - left.preparedAt),
  );

  function iconOf(id: string): string | null {
    return plugins.market.find((entry) => entry.id === id)?.iconDataUri ?? null;
  }

  function openInstall(item: PendingPluginInstall): void {
    installTarget = { id: item.id, version: item.version };
    installOpen = true;
  }

  function remove(item: PendingPluginInstall): void {
    plugins.removePending(item.id, item.version);
  }
</script>

<div
  class="min-h-0 flex-1 overflow-x-hidden overflow-y-auto pt-3 {bleed
    ? 'px-6 pb-4 sm:px-16 sm:pb-6'
    : 'pr-0.5'}"
  data-testid="extension-pending"
>
  <div class="mb-3 flex items-start justify-between gap-2 px-0.5">
    <div class="min-w-0">
      <h2 class="text-sm font-medium">{t('plugins.pending.title')}</h2>
      <p class="mt-0.5 text-xs text-muted-foreground">{t('plugins.pending.hint')}</p>
    </div>
    {#if ready.length > 0}
      <Badge variant="secondary" class="shrink-0" data-testid="plugins-pending-count">
        {ready.length}
      </Badge>
    {/if}
  </div>

  {#if plugins.preparing.length > 0}
    <section class="mb-3 flex flex-col gap-2" data-testid="plugins-pending-downloading">
      <h3 class="text-xs font-medium text-muted-foreground">
        {t('plugins.pending.downloading')}
      </h3>
      {#each plugins.preparing as prep (prep.key)}
        {@const percent =
          prep.total !== null && prep.total > 0
            ? Math.min(100, Math.floor((prep.received / prep.total) * 100))
            : null}
        <div
          class="rounded-lg border bg-card p-3"
          data-testid={`plugins-pending-preparing-${prep.id}`}
        >
          <div class="flex items-center gap-2 text-sm">
            <Loader2 class="size-4 shrink-0 animate-spin" aria-hidden="true" />
            <span class="min-w-0 flex-1 truncate">
              {prep.name}{prep.version !== null ? ` v${prep.version}` : ''}
            </span>
            {#if prep.total !== null && prep.received > 0}
              <span class="shrink-0 text-xs text-muted-foreground">
                {t('plugins.pending.downloadingProgress', {
                  received: formatBytes(prep.received),
                  total: formatBytes(prep.total),
                  percent: percent ?? 0,
                })}
              </span>
            {/if}
          </div>
          {#if percent !== null}
            <div class="mt-2 h-1 overflow-hidden rounded-full bg-muted">
              <div
                class="h-full bg-primary transition-[width] duration-150"
                style={`width: ${percent}%`}
              ></div>
            </div>
          {/if}
        </div>
      {/each}
    </section>
  {/if}

  {#if ready.length === 0 && plugins.preparing.length === 0}
    <p class="px-0.5 text-xs text-muted-foreground" data-testid="plugins-pending-empty">
      {t('plugins.pending.empty')}
    </p>
  {:else if ready.length > 0}
    <div class="market-cards">
      {#each ready as item (item.id + '@' + item.version)}
        <div
          class="flex min-w-0 flex-col gap-2 rounded-lg border bg-card p-3"
          data-testid={`plugins-pending-card-${item.id}`}
        >
          <div class="flex items-start gap-2.5">
            <PluginIcon src={iconOf(item.id)} label={item.name} class="size-9" />
            <div class="min-w-0 flex-1">
              <div class="flex min-w-0 items-baseline gap-1.5">
                <span class="truncate text-sm font-medium" title={item.name}>{item.name}</span>
                <span class="shrink-0 text-xs text-muted-foreground">v{item.version}</span>
              </div>
              <p class="text-xs text-muted-foreground">
                {item.updating ? t('plugins.pending.updateReady') : t('plugins.pending.ready')}
              </p>
            </div>
            <span class="shrink-0 text-xs text-muted-foreground">
              {formatBytes(item.sizeBytes)}
            </span>
          </div>
          <div class="mt-auto flex items-center justify-end gap-2 pt-0.5">
            <Button
              size="sm"
              variant="ghost"
              onclick={() => remove(item)}
              data-testid={`plugins-pending-remove-${item.id}`}
            >
              {t('plugins.pending.remove')}
            </Button>
            <Button
              size="sm"
              variant="secondary"
              onclick={() => openInstall(item)}
              data-testid={`plugins-pending-install-${item.id}`}
            >
              {item.updating ? t('plugins.pending.update') : t('plugins.pending.install')}
            </Button>
          </div>
        </div>
      {/each}
    </div>
  {/if}
</div>

<PluginInstallDialog bind:open={installOpen} mode="marketplace" marketplace={installTarget} />

<style>
  /* 与市场分组同一套自适应列数（见 ExtensionMarket.svelte）。 */
  .market-cards {
    display: grid;
    gap: 0.5rem;
    grid-template-columns: repeat(auto-fill, minmax(min(17rem, 100%), 1fr));
  }
</style>
