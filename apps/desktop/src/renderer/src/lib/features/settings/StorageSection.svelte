<script lang="ts">
  import {
    AppError,
    STORAGE_OLD_RUNS_PRUNE_DEFAULT_DAYS,
    type StorageActionId,
    type StorageCleanupAction,
    type StorageCleanupOutput,
    type StorageCleanupResultItem,
    type StorageUsageOutput,
  } from '@kepcup/shared';
  import { LoaderCircle } from '@lucide/svelte';
  import { toast } from 'svelte-sonner';
  import { SvelteSet } from 'svelte/reactivity';
  import { t } from '$lib/i18n';
  import { core } from '$lib/rpc/client.svelte';
  import { Button } from '$lib/components/ui/button';
  import { Badge } from '$lib/components/ui/badge';
  import { Checkbox } from '$lib/components/ui/checkbox';
  import { Input } from '$lib/components/ui/input';
  import { formatBytes } from './mcpb-install';
  import {
    STORAGE_ACTION_META,
    STORAGE_CATEGORY_LABEL_KEYS,
    buildCleanupActions,
    initialStorageParamValues,
  } from './storage-section';

  /**
   * 设置页「存储」分区：只读展示应用数据目录占用（`storage.usage`，按分类给出
   * 大小 / 文件数 / 安全级别），用户勾选可清理动作与参数、行内二次确认后调用
   * `storage.cleanup`（core 侧白名单 action、路径只从 AppPaths 推导、不跟随符号
   * 链接；受保护分类只展示不给操作）。清理完成后用返回的 usage 刷新页面并列出
   * 每项结果（失败项保留勾选以便重试；同一时刻 core 只允许一个清理在跑）。
   */

  let usage = $state<StorageUsageOutput | null>(null);
  let loading = $state(false);
  let loadError = $state<string | null>(null);
  let running = $state(false);
  let cleanupError = $state<string | null>(null);
  let confirming = $state(false);
  let results = $state<StorageCleanupResultItem[] | null>(null);
  const selected = new SvelteSet<StorageActionId>();
  let paramValues = $state<Record<StorageActionId, string>>(initialStorageParamValues());

  const selectedIds = $derived([...selected]);
  const cleanupPlan = $derived(buildCleanupActions(selectedIds, paramValues));

  $effect(() => {
    void refresh();
  });

  function errorReason(error: unknown): string {
    if (error instanceof AppError) return error.code;
    return String((error as Error).message ?? error);
  }

  function cleanupErrorMessage(error: unknown): string {
    const code = error instanceof AppError ? error.code : null;
    if (code === 'STORAGE_CLEANUP_BUSY') return t('storage.errorBusy');
    if (code === 'INVALID_INPUT') return t('storage.errorInvalid');
    if (code === 'NOT_IMPLEMENTED') return t('storage.errorUnavailable');
    return t('storage.cleanupFailed', { reason: code ?? errorReason(error) });
  }

  function loadErrorMessage(error: unknown): string {
    if (error instanceof AppError && error.code === 'NOT_IMPLEMENTED') {
      return t('storage.errorUnavailable');
    }
    return t('storage.loadFailed', { reason: errorReason(error) });
  }

  async function refresh(): Promise<void> {
    loading = true;
    loadError = null;
    try {
      usage = (await core.call('storage.usage')) as StorageUsageOutput;
    } catch (error) {
      loadError = loadErrorMessage(error);
    } finally {
      loading = false;
    }
  }

  function toggleAction(id: StorageActionId, checked: boolean | 'indeterminate'): void {
    if (checked === true) selected.add(id);
    else selected.delete(id);
    confirming = false;
    cleanupError = null;
  }

  function categoryLabel(id: string): string {
    const key = STORAGE_CATEGORY_LABEL_KEYS[id];
    return key === undefined ? id : t(key);
  }

  function actionSummary(action: StorageCleanupAction): string {
    const meta = STORAGE_ACTION_META[action.id];
    if (
      action.id === 'prune-old-requests' ||
      action.id === 'compress-old-requests' ||
      action.id === 'purge-old-runs'
    ) {
      return t('storage.actionWithDays', {
        label: t(meta.labelKey),
        days: action.params?.olderThanDays ?? meta.defaultValue ?? '',
      });
    }
    if (action.id === 'prune-backups') {
      return t('storage.actionWithKeep', {
        label: t(meta.labelKey),
        keep: action.params?.keep ?? meta.defaultValue ?? '',
      });
    }
    return t(meta.labelKey);
  }

  function dateText(ms: number): string {
    return new Date(ms).toLocaleString();
  }

  /** 只回收空间、不删除文件/记录的动作（VACUUM、git gc）用单独的文案。 */
  const FREED_ONLY_ACTIONS: ReadonlySet<StorageActionId> = new Set([
    'vacuum-dbs',
    'gc-workdir-checkpoints',
  ]);

  function resultFreedOnly(result: StorageCleanupResultItem): boolean {
    return FREED_ONLY_ACTIONS.has(result.id) && result.freedBytes > 0;
  }

  function resultDeleted(result: StorageCleanupResultItem): boolean {
    if (FREED_ONLY_ACTIONS.has(result.id)) return false;
    return result.freedBytes > 0 || result.deletedFiles > 0 || result.deletedRows > 0;
  }

  function resultCompressed(result: StorageCleanupResultItem): boolean {
    return result.compressedFiles > 0 || result.compressionSavedBytes > 0;
  }

  async function runCleanup(): Promise<void> {
    if (running) return;
    const plan = buildCleanupActions([...selected], paramValues);
    if (plan.actions.length === 0 || plan.invalid.length > 0) return;
    running = true;
    cleanupError = null;
    try {
      const out = (await core.call('storage.cleanup', {
        actions: plan.actions,
        confirm: true,
      })) as StorageCleanupOutput;
      results = out.results;
      usage = out.usage;
      const failed = new Set(
        out.results.filter((result) => result.failures.length > 0).map((result) => result.id),
      );
      for (const action of plan.actions) {
        if (!failed.has(action.id)) selected.delete(action.id);
      }
      if (failed.size === 0) {
        const freed = out.results.reduce((sum, result) => sum + result.freedBytes, 0);
        const saved = out.results.reduce(
          (sum, result) => sum + result.compressionSavedBytes,
          0,
        );
        if (freed > 0 && saved > 0) {
          toast.success(
            t('storage.successCombined', {
              freed: formatBytes(freed),
              saved: formatBytes(saved),
            }),
          );
        } else if (saved > 0) {
          toast.success(t('storage.successCompressed', { size: formatBytes(saved) }));
        } else if (freed > 0) {
          toast.success(t('storage.success', { size: formatBytes(freed) }));
        } else {
          const changed = out.results.some(
            (result) =>
              result.deletedFiles > 0 ||
              result.deletedRows > 0 ||
              result.compressedFiles > 0,
          );
          toast.success(t(changed ? 'storage.successDone' : 'storage.resultNoChanges'));
        }
      }
      confirming = false;
    } catch (error) {
      cleanupError = cleanupErrorMessage(error);
      confirming = false;
    } finally {
      running = false;
    }
  }
</script>

<section class="space-y-4" data-testid="settings-storage">
  <div class="flex items-start justify-between gap-3">
    <div class="min-w-0">
      <h3 class="text-sm font-medium">{t('storage.title')}</h3>
      <p class="mt-0.5 text-xs text-muted-foreground">{t('storage.intro')}</p>
    </div>
    <Button
      size="sm"
      variant="outline"
      disabled={loading || running}
      onclick={() => void refresh()}
      data-testid="storage-refresh"
    >
      {t('storage.refresh')}
    </Button>
  </div>

  {#if usage === null}
    {#if loading}
      <p
        class="flex items-center gap-2 text-sm text-muted-foreground"
        data-testid="storage-loading"
      >
        <LoaderCircle class="size-4 animate-spin" aria-hidden="true" />
        {t('storage.loading')}
      </p>
    {:else if loadError !== null}
      <div
        class="rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-sm"
        role="alert"
        data-testid="storage-load-error"
      >
        <p class="text-destructive">{loadError}</p>
        <Button class="mt-2" size="sm" variant="outline" onclick={() => void refresh()}>
          {t('storage.refresh')}
        </Button>
      </div>
    {/if}
  {:else}
    <div class="grid gap-2 sm:grid-cols-3" data-testid="storage-overview">
      <div class="rounded-md border px-3 py-2">
        <div class="text-xs text-muted-foreground">{t('storage.total')}</div>
        <div class="mt-0.5 text-base font-medium tabular-nums" data-testid="storage-total">
          {formatBytes(usage.totalBytes)}
        </div>
      </div>
      <div class="rounded-md border px-3 py-2">
        <div class="text-xs text-muted-foreground">{t('storage.cleanable')}</div>
        <div class="mt-0.5 text-base font-medium tabular-nums" data-testid="storage-cleanable">
          {formatBytes(usage.cleanableBytes)}
        </div>
        <div class="mt-0.5 text-[11px] text-muted-foreground">
          {t('storage.cleanableDetail', {
            auto: formatBytes(usage.autoSafeBytes),
            confirm: formatBytes(usage.confirmBytes),
          })}
        </div>
      </div>
      <div class="rounded-md border px-3 py-2">
        <div class="text-xs text-muted-foreground">{t('storage.protected')}</div>
        <div class="mt-0.5 text-base font-medium tabular-nums" data-testid="storage-protected">
          {formatBytes(usage.protectedBytes)}
        </div>
      </div>
    </div>

    <div class="space-y-2" data-testid="storage-categories">
      {#each usage.categories as category (category.id)}
        <div class="rounded-md border px-3 py-2" data-testid={`storage-category-${category.id}`}>
          <div class="flex flex-wrap items-center gap-2">
            <span class="text-sm font-medium">{categoryLabel(category.id)}</span>
            <Badge variant={category.safety === 'protected' ? 'outline' : 'secondary'}>
              {category.safety === 'protected'
                ? t('storage.safetyProtected')
                : category.safety === 'confirm'
                  ? t('storage.safetyConfirm')
                  : t('storage.safetyAutoSafe')}
            </Badge>
            {#if category.truncated}
              <Badge variant="outline">{t('storage.truncated')}</Badge>
            {/if}
            <span class="ml-auto text-sm tabular-nums">{formatBytes(category.bytes)}</span>
            <span class="text-xs text-muted-foreground"
              >{t('storage.fileCount', { count: category.files })}</span
            >
          </div>
          {#if category.reclaimableBytes !== undefined && category.reclaimableBytes > 0}
            <div class="mt-0.5 text-xs text-muted-foreground" data-testid="storage-reclaimable-{category.id}">
              {t('storage.reclaimable', { size: formatBytes(category.reclaimableBytes) })}
            </div>
          {/if}

          <div class="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
            {#if category.oldestMtime != null}
              <span>{t('storage.oldest', { date: dateText(category.oldestMtime) })}</span>
            {/if}
            {#if category.orphanBytes !== undefined && category.orphanFiles !== undefined && (category.orphanBytes > 0 || category.orphanFiles > 0)}
              <span
                >{t('storage.orphan', {
                  size: formatBytes(category.orphanBytes),
                  files: category.orphanFiles,
                })}</span
              >
            {/if}
            {#if category.referencedBytes !== undefined}
              <span>{t('storage.referenced', { size: formatBytes(category.referencedBytes) })}</span>
            {/if}
            {#if category.olderThanRetentionBytes !== undefined && category.olderThanRetentionFiles !== undefined}
              <span
                >{t('storage.olderThanRetention', {
                  size: formatBytes(category.olderThanRetentionBytes),
                  files: category.olderThanRetentionFiles,
                })}</span
              >
            {/if}
            {#if category.legacyJsonFiles !== undefined && category.legacyJsonBytes !== undefined}
              <span
                >{t('storage.legacyJson', {
                  files: category.legacyJsonFiles,
                  size: formatBytes(category.legacyJsonBytes),
                })}</span
              >
            {/if}
            {#if category.compressibleJsonFiles !== undefined && category.compressibleJsonBytes !== undefined}
              <span
                >{t('storage.compressibleJson', {
                  files: category.compressibleJsonFiles,
                  size: formatBytes(category.compressibleJsonBytes),
                })}</span
              >
            {/if}
            {#if category.deletableRuns !== undefined}
              <span
                >{t('storage.deletableRuns', {
                  days: STORAGE_OLD_RUNS_PRUNE_DEFAULT_DAYS,
                  count: category.deletableRuns,
                })}</span
              >
            {/if}
            {#if category.mainBytes !== undefined}
              <span>{t('storage.dbMain', { size: formatBytes(category.mainBytes) })}</span>
            {/if}
            {#if category.walBytes !== undefined}
              <span>{t('storage.dbWal', { size: formatBytes(category.walBytes) })}</span>
            {/if}
            {#if category.shmBytes !== undefined}
              <span>{t('storage.dbShm', { size: formatBytes(category.shmBytes) })}</span>
            {/if}
          </div>

          {#if category.breakdown !== undefined && category.breakdown.length > 0}
            <details class="mt-1.5 text-xs">
              <summary class="cursor-pointer text-muted-foreground"
                >{t('storage.breakdownSummary', { count: category.breakdown.length })}</summary
              >
              <ul class="mt-1 space-y-0.5 pl-2">
                {#each category.breakdown as entry (entry.id)}
                  <li class="flex items-center gap-2">
                    <span class="min-w-0 flex-1 truncate font-mono" title={entry.id}
                      >{entry.id}</span
                    >
                    <span class="tabular-nums text-muted-foreground"
                      >{formatBytes(entry.bytes)}</span
                    >
                    <span class="w-24 text-right text-muted-foreground"
                      >{t('storage.fileCount', { count: entry.files })}</span
                    >
                  </li>
                {/each}
              </ul>
            </details>
          {/if}

          {#if category.safety === 'protected'}
            <p class="mt-1.5 text-xs text-muted-foreground">{t('storage.protectedNote')}</p>
          {:else if category.availableActions.length > 0}
            <div class="mt-2 space-y-1.5">
              {#each category.availableActions as actionId (actionId)}
                {@const meta = STORAGE_ACTION_META[actionId]}
                <div class="rounded-md border border-border/60 px-2.5 py-2">
                  <div class="flex flex-wrap items-start gap-2">
                    <label class="flex min-w-0 flex-1 cursor-pointer items-start gap-2">
                      <Checkbox
                        checked={selected.has(actionId)}
                        disabled={running}
                        onCheckedChange={(checked) => toggleAction(actionId, checked)}
                        data-testid={`storage-action-${actionId}`}
                      />
                      <span class="min-w-0 flex-1">
                        <span class="block text-sm">{t(meta.labelKey)}</span>
                        <span class="block text-xs text-muted-foreground"
                          >{t(meta.descriptionKey)}</span
                        >
                      </span>
                    </label>
                    {#if meta.param !== 'none'}
                      <div class="flex shrink-0 items-center gap-1.5">
                        <Input
                          type="number"
                          min={meta.min}
                          max={meta.max}
                          step={1}
                          class="h-7 w-20 text-right text-sm"
                          disabled={running}
                          aria-label={t(meta.labelKey)}
                          bind:value={paramValues[actionId]}
                          oninput={() => {
                            confirming = false;
                            cleanupError = null;
                          }}
                          data-testid={`storage-param-${actionId}`}
                        />
                        {#if meta.unitKey !== undefined}
                          <span class="text-xs text-muted-foreground">{t(meta.unitKey)}</span>
                        {/if}
                      </div>
                    {/if}
                  </div>
                  {#if meta.param !== 'none' && selected.has(actionId) && cleanupPlan.invalid.includes(actionId)}
                    <p class="mt-1 text-xs text-destructive" role="alert">
                      {t('storage.paramInvalid', { min: meta.min ?? 0, max: meta.max ?? 0 })}
                    </p>
                  {/if}
                </div>
              {/each}
            </div>
          {/if}
        </div>
      {/each}
    </div>

    <div class="space-y-2 rounded-md border px-3 py-2" data-testid="storage-cleanup-bar">
      <div class="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          variant="destructive"
          disabled={running || selectedIds.length === 0 || cleanupPlan.invalid.length > 0}
          onclick={() => {
            confirming = true;
            cleanupError = null;
          }}
          data-testid="storage-cleanup-open"
        >
          {t('storage.cleanup', { count: selectedIds.length })}
        </Button>
        {#if running}
          <span class="flex items-center gap-1.5 text-xs text-muted-foreground" data-testid="storage-running">
            <LoaderCircle class="size-3.5 animate-spin" aria-hidden="true" />
            {t('storage.running')}
          </span>
        {/if}
      </div>

      {#if confirming && cleanupPlan.actions.length > 0 && !running}
        <div
          class="space-y-2 rounded-md border border-destructive/40 bg-destructive/5 p-2"
          role="alertdialog"
          aria-label={t('storage.confirmTitle')}
          data-testid="storage-confirm-box"
        >
          <p class="text-sm font-medium">{t('storage.confirmTitle')}</p>
          <p class="text-xs text-muted-foreground">{t('storage.confirmIrreversible')}</p>
          <ul class="list-disc space-y-0.5 pl-4 text-xs">
            {#each cleanupPlan.actions as action (action.id)}
              <li>{actionSummary(action)}</li>
            {/each}
          </ul>
          <div class="flex gap-2">
            <Button
              size="sm"
              variant="outline"
              onclick={() => (confirming = false)}
              data-testid="storage-confirm-cancel"
            >
              {t('storage.confirmCancel')}
            </Button>
            <Button
              size="sm"
              variant="destructive"
              disabled={running}
              onclick={() => void runCleanup()}
              data-testid="storage-confirm-run"
            >
              {t('storage.confirmRun')}
            </Button>
          </div>
        </div>
      {/if}

      {#if cleanupError !== null}
        <p class="text-xs text-destructive" role="alert" data-testid="storage-cleanup-error">
          {cleanupError}
        </p>
      {/if}
    </div>

    {#if results !== null}
      <div class="space-y-2 rounded-md border px-3 py-2" data-testid="storage-results">
        <h4 class="text-sm font-medium">{t('storage.resultsTitle')}</h4>
        <ul class="space-y-1.5 text-xs">
          {#each results as result, resultIndex (`${result.id}-${resultIndex}`)}
            <li class="space-y-0.5" data-testid={`storage-result-${result.id}`}>
              <div class="flex flex-wrap items-center gap-2">
                <span class="text-sm">{t(STORAGE_ACTION_META[result.id].labelKey)}</span>
                {#if resultDeleted(result)}
                  <span class="text-muted-foreground"
                    >{t('storage.resultDeleted', {
                      files: result.deletedFiles,
                      rows: result.deletedRows,
                      size: formatBytes(result.freedBytes),
                    })}</span
                  >
                {/if}
                {#if resultFreedOnly(result)}
                  <span class="text-muted-foreground"
                    >{t('storage.success', { size: formatBytes(result.freedBytes) })}</span
                  >
                {/if}
                {#if resultCompressed(result)}
                  <span class="text-muted-foreground"
                    >{t('storage.resultCompressed', {
                      files: result.compressedFiles,
                      size: formatBytes(result.compressionSavedBytes),
                    })}</span
                  >
                {/if}
                {#if result.skippedFiles > 0}
                  <span class="text-muted-foreground"
                    >{t('storage.resultSkipped', { count: result.skippedFiles })}</span
                  >
                {/if}
                {#if !resultDeleted(result) && !resultFreedOnly(result) && !resultCompressed(result) && result.skippedFiles === 0 && result.failures.length === 0}
                  <span class="text-muted-foreground">{t('storage.resultNoChanges')}</span>
                {/if}
                {#if result.failures.length > 0}
                  <span class="text-destructive"
                    >{t('storage.resultFailures', { count: result.failures.length })}</span
                  >
                {/if}
              </div>
              {#if result.failures.length > 0}
                <ul class="list-disc space-y-0.5 pl-4 text-[11px] text-destructive">
                  {#each result.failures as failure, index (index)}
                    <li class="break-all">{failure}</li>
                  {/each}
                </ul>
              {/if}
            </li>
          {/each}
        </ul>
      </div>
    {/if}
  {/if}
</section>
