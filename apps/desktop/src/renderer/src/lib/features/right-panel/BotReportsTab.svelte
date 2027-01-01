<script lang="ts">
  /**
   * 右栏「产物 → 报告」（2027-01-01）：按时间倒序列出该 Bot 在对话里用 present 发出的
   * report 展示卡（`present.listReports`，新在前；键集分页「加载更多」）——标题 / 摘要 /
   * 时间 / 来源会话。点击任一条打开报告阅读浮层：与在对话里点报告卡看到的是同一个
   * ReportViewer（同一套排版与关闭方式），文档不绑定当前会话（host 'panel'）。
   * 浮层覆盖范围只限对话组件、不盖右栏：宽屏并排 / 抽屉形态都由 ChatsArea 在对话
   * pane 内渲染（对话组件常驻底层，关闭瞬间恢复、不重建）；只有窄屏例外——右栏
   * 本身是全屏覆盖层（BotDetailOverlay z-40），本组件在其上以 Portal 挂同一浮层，
   * 右栏列表置 inert。关闭（Esc / 关闭按钮）、离开报告分类、换 Bot / 换会话 / 收起
   * 面板时浮层随之收起。
   *
   * 状态与行为在 `bot-reports-tab.svelte.ts`（BotReportsTabController，node 可测）；
   * 本组件只做渲染。
   */
  import { onDestroy } from 'svelte';
  import { Portal } from 'bits-ui';
  import { ChartColumn, Loader2 } from '@lucide/svelte';
  import type { PresentReportListItem } from '@kepcup/shared';
  import { t } from '$lib/i18n';
  import type { SourceId } from '$lib/rpc/connections.svelte';
  import { narrowLayout } from '$lib/features/shell/narrow-layout.svelte';
  import { reportViewer } from '$lib/features/present/report-viewer.svelte';
  import ReportViewer from '$lib/features/present/ReportViewer.svelte';
  import { Button } from '$lib/components/ui/button';
  import DetailHeader from './DetailHeader.svelte';
  import { BotReportsTabController } from './bot-reports-tab.svelte';
  import { reportListTitle } from './report-list';

  let {
    botId,
    conversationId = undefined,
    source = 'local',
    onBack,
    testid = 'bot-reports-tab',
  }: {
    botId: string;
    /** 当前会话：切换会话时收起右栏打开的报告独立浮层。 */
    conversationId?: string | undefined;
    source?: SourceId;
    /** 返回「产物」首页。 */
    onBack: () => void;
    testid?: string;
  } = $props();

  const tab = new BotReportsTabController({
    botId: () => botId,
    conversationId: () => conversationId,
    source: () => source,
  });

  $effect(() => tab.sync());
  $effect(() => tab.syncOwner());
  onDestroy(() => tab.closePanelReport());

  function openReport(item: PresentReportListItem): void {
    tab.openReport(item);
  }

  function formatTime(ts: number): string {
    return new Date(ts).toLocaleString();
  }

  const panelReportOpen = $derived(reportViewer.open && reportViewer.current?.host === 'panel');
</script>

<div class="flex min-h-0 flex-1 flex-col" data-testid={testid}>
  <!-- 宽屏 / 抽屉形态下列表保持可点（浮层在 ChatsArea 的对话 pane 里，不盖右栏，点另一条即切换报告）；
       只有窄屏浮层盖在右栏之上（Portal），列表才置 inert，焦点不落到被盖住的条目上。 -->
  <div class="flex min-h-0 flex-1 flex-col gap-3" inert={narrowLayout.narrow && panelReportOpen}>
    <DetailHeader title={t('rightPanel.artifactReports')} {onBack} testid="artifact-back-home" />
    {#if tab.loading && !tab.loaded}
      <p class="text-sm text-muted-foreground" data-testid={`${testid}-loading`}>…</p>
    {:else if tab.loadError !== null && tab.reports.length === 0}
      <div
        class="flex flex-col items-start gap-2 text-sm text-muted-foreground"
        data-testid={`${testid}-load-error`}
      >
        <p>{tab.loadError}</p>
        <Button
          variant="outline"
          size="sm"
          onclick={() => void tab.loadFirstPage()}
          data-testid={`${testid}-retry`}
        >
          {t('reportsTab.retry')}
        </Button>
      </div>
    {:else if tab.reports.length === 0}
      <p class="text-sm text-muted-foreground" data-testid={`${testid}-empty`}>
        {t('reportsTab.empty')}
      </p>
    {:else}
      <div class="min-h-0 flex-1 space-y-2 overflow-y-auto pr-1" data-testid={`${testid}-list`}>
        {#each tab.reports as entry (entry.messageId)}
          {@const title = reportListTitle(entry, t('present.untitled'))}
          <button
            type="button"
            class="block w-full rounded-xl border p-3 text-left text-sm transition-colors hover:bg-accent/40 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
            onclick={() => openReport(entry)}
            aria-label={t('reportsTab.open', { title })}
            data-testid={`report-card-${entry.messageId}`}
          >
            <div class="flex min-w-0 items-center gap-2">
              <ChartColumn class="size-4 shrink-0 text-primary" aria-hidden="true" />
              <span
                class="min-w-0 flex-1 truncate font-medium"
                data-testid={`report-title-${entry.messageId}`}
              >
                {title}
              </span>
            </div>
            {#if entry.report.summary.trim() !== ''}
              <p
                class="mt-2 line-clamp-3 text-xs whitespace-pre-line text-muted-foreground"
                data-testid={`report-summary-${entry.messageId}`}
              >
                {entry.report.summary}
              </p>
            {/if}
            <p
              class="mt-2 text-xs text-muted-foreground"
              data-testid={`report-meta-${entry.messageId}`}
            >
              {formatTime(entry.createdAt)}{#if entry.conversationTitle !== ''}
                · {t('reportsTab.source', { title: entry.conversationTitle })}{/if}
            </p>
          </button>
        {/each}
        {#if tab.hasMore}
          <div class="flex justify-center pt-1">
            <Button
              variant="outline"
              size="sm"
              disabled={tab.loadingMore}
              onclick={() => void tab.loadMore()}
              data-testid={`${testid}-load-more`}
            >
              {#if tab.loadingMore}
                <Loader2 class="mr-1 size-3.5 animate-spin" aria-hidden="true" />
              {/if}
              {t('reportsTab.loadMore')}
            </Button>
          </div>
        {/if}
      </div>
    {/if}
  </div>

  {#if narrowLayout.narrow && panelReportOpen}
    <!-- 窄屏：右栏（BotDetailOverlay z-40）本身盖满整窗，浮层盖在其上；宽屏并排 / 抽屉形态
         由 ChatsArea 在对话 pane 内渲染（只盖对话、不盖右栏）。 -->
    <Portal>
      <div
        class="app-no-drag native-safe-area fixed inset-0 z-50 flex flex-col bg-background"
        data-testid="report-panel-overlay"
      >
        <ReportViewer />
      </div>
    </Portal>
  {/if}
</div>
