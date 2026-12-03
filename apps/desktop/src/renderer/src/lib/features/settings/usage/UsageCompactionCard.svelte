<script lang="ts">
  import type { UsageCompactionOutput } from '@kepcup/shared';
  import { i18n, t } from '$lib/i18n';
  import { formatCompact, formatDayLabel, localDateKeyOf } from './usage-format';

  /**
   * 设置 → 用量里的只读「对话压缩」块（D151 P4）：最近压缩记录（输入 / 输出
   * token、压缩前后上下文占用）与窗口内对话主循环逐日缓存命中率。数据来自
   * `usage.compaction`，全部本地聚合，不上传。
   */
  let { telemetry }: { telemetry: UsageCompactionOutput | null } = $props();

  const locale = $derived(i18n.locale);
  const recent = $derived(telemetry?.recent ?? []);
  const daily = $derived(telemetry?.daily ?? []);
  /** 命中率窗口天数以 core 返回的快照为准（`usage.compaction` 的 `days`），不写死。 */
  const days = $derived(telemetry?.days ?? 7);
  const hasDailyUsage = $derived(daily.some((point) => point.calls > 0));

  function tokens(value: number | null): string {
    return value === null ? '—' : formatCompact(value, locale);
  }

  function ratePercent(rate: number | null): string {
    return rate === null ? '—' : `${Math.round(rate * 100)}%`;
  }
</script>

<section class="space-y-2 rounded-lg border bg-card p-3" data-testid="usage-compaction">
  <div class="flex flex-wrap items-baseline gap-x-2">
    <h3 class="text-sm font-medium">{t('settings.usageCompaction')}</h3>
    <span class="text-xs text-muted-foreground">{t('settings.usageCompactionHint')}</span>
  </div>

  {#if recent.length === 0}
    <p class="text-xs text-muted-foreground" data-testid="usage-compaction-empty">
      {t('settings.usageCompactionEmpty')}
    </p>
  {:else}
    <ul class="divide-y rounded-md border text-xs" data-testid="usage-compaction-recent">
      {#each recent as entry (entry.id)}
        <li class="grid gap-1 px-3 py-2">
          <div class="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span class="font-medium">
              {t('settings.usageCompactionSeq', { seq: entry.seq })}
            </span>
            <span
              class="rounded px-1.5 py-0.5 text-[11px] {entry.status === 'ok'
                ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-400'
                : 'bg-amber-500/10 text-amber-700 dark:text-amber-400'}"
            >
              {entry.status === 'ok'
                ? t('settings.usageCompactionStatusOk')
                : t('settings.usageCompactionStatusPartial')}
            </span>
            <span class="text-muted-foreground">
              {t('settings.usageCompactionRounds', { n: entry.rounds })}
            </span>
            <span class="ml-auto text-muted-foreground">
              {formatDayLabel(localDateKeyOf(entry.createdAt), locale)}
            </span>
          </div>
          <div class="flex flex-wrap gap-x-4 gap-y-0.5 text-muted-foreground">
            <span class="font-mono" title={entry.conversationId}>
              {entry.conversationId.slice(0, 12)}
            </span>
            <span>
              {t('settings.usageCompactionTokens', {
                input: tokens(entry.inputTokens),
                output: tokens(entry.outputTokens),
              })}
            </span>
            <span>
              {t('settings.usageCompactionContext', {
                before: tokens(entry.contextBefore),
                after: tokens(entry.contextAfter),
              })}
            </span>
          </div>
        </li>
      {/each}
    </ul>
  {/if}

  <div class="pt-1">
    <p class="text-xs font-medium">{t('settings.usageCompactionHitRate', { days })}</p>
    {#if !hasDailyUsage}
      <p class="mt-1 text-xs text-muted-foreground" data-testid="usage-compaction-hit-empty">
        {t('settings.usageCompactionHitRateEmpty')}
      </p>
    {:else}
      <ul class="mt-1 grid gap-1" data-testid="usage-compaction-hit-rate">
        {#each daily as point (point.date)}
          <li class="flex items-center gap-2 text-xs">
            <span class="w-16 shrink-0 text-muted-foreground">
              {formatDayLabel(point.date, locale)}
            </span>
            <span class="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-muted">
              <span
                class="block h-full rounded-full bg-emerald-500/70"
                style:width={`${Math.round((point.cacheHitRate ?? 0) * 100)}%`}
              ></span>
            </span>
            <span class="w-10 shrink-0 text-right tabular-nums">
              {ratePercent(point.cacheHitRate)}
            </span>
            <span class="w-24 shrink-0 text-right text-muted-foreground">
              {t('settings.usageCompactionHitRateCalls', {
                n: point.calls,
                tokens: formatCompact(point.promptTokens, locale),
              })}
            </span>
          </li>
        {/each}
      </ul>
    {/if}
    <p class="mt-1 text-[11px] text-muted-foreground">
      {t('settings.usageCompactionSource')}
    </p>
  </div>
</section>
