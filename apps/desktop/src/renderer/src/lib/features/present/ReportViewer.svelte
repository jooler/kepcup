<script lang="ts">
  import { ChartColumn, X } from '@lucide/svelte';
  import { t } from '$lib/i18n';
  import { narrowLayout } from '$lib/features/shell/narrow-layout.svelte';
  import { ESCAPE_PRIORITY, registerEscapeLayer } from '$lib/features/shell/escape-layers';
  import { IS_MAC_DESKTOP } from '$lib/features/web-shell/endpoint';
  import { reportViewer, reportViewerRequestStale } from './report-viewer.svelte';
  import { parseReportBody, type InlineToken } from './report-text';

  /**
   * 报告阅读浮层：像消息全屏查看 / 任务详情一样，是宿主 pane 内的覆盖层
   * （ChatsArea 对话区 / CardChat 对话列），只覆盖对话 pane，右栏保持可见。
   * 内部按正式报告文档重新排版：封面式头部、导语摘要、编号分节正文、结论
   * callout；正文是 Bot 给的纯文本，经 report-text 轻量解析后以 Svelte 文本
   * 表达式渲染（不走原始 HTML 注入）。
   */
  const current = $derived(reportViewer.current);
  // 窄屏时本浮层在会话详情层内占满整窗，mac 红绿灯叠在 header 左上角，
  // 关闭按钮要右移让位（与消息全屏查看 / 任务详情同口径）。
  const isMac = IS_MAC_DESKTOP;

  let closeButton = $state<HTMLButtonElement | null>(null);

  // 切换会话、临时会话被释放、或该消息在远程同步中被删除时自动关闭。
  $effect(() => {
    if (reportViewerRequestStale(reportViewer.current)) reportViewer.close();
  });

  // 打开时记下打开前持有焦点的元素，关闭时还给原来的元素。只依赖 open：
  // 切换到另一条报告（current 变、open 保持 true）不重跑，不把焦点还回去。
  $effect(() => {
    if (!reportViewer.open) return;
    const previous = document.activeElement as HTMLElement | null;
    return () => previous?.focus?.();
  });

  // 打开或切换到另一条报告时都把焦点移到关闭按钮。切换报告时 open 保持 true，
  // 而 show() 已先 blur 列表按钮，不依赖 current 重设焦点会落到 body。
  $effect(() => {
    const openDocument = reportViewer.current;
    if (openDocument === null) return;
    queueMicrotask(() => closeButton?.focus());
  });

  $effect(() => {
    if (!reportViewer.open) return;
    return registerEscapeLayer({
      priority: ESCAPE_PRIORITY.overlay,
      onEscape: () => reportViewer.close(),
    });
  });

  function close(event?: MouseEvent): void {
    event?.stopPropagation();
    reportViewer.close();
  }
</script>

{#snippet inlineTokens(tokens: readonly InlineToken[])}
  {#each tokens as token, i (i)}
    {#if token.type === 'bold'}
      <strong class="font-semibold text-foreground">{token.value}</strong>
    {:else if token.type === 'code'}
      <code
        class="rounded bg-muted px-1.5 py-0.5 font-mono text-[0.875em] break-all text-foreground"
        >{token.value}</code
      >
    {:else}
      {token.value}
    {/if}
  {/each}
{/snippet}

{#snippet reportBody(body: string)}
  {#each parseReportBody(body) as block, i (i)}
    {#if block.type === 'paragraph'}
      <p class="text-[15px] leading-7 text-pretty break-words text-foreground/90">
        {#each block.lines as line, li (li)}
          {#if li > 0}<br />{/if}
          {@render inlineTokens(line)}
        {/each}
      </p>
    {:else if block.ordered}
      <ol class="list-decimal space-y-1.5 pl-5 marker:text-[13px] marker:text-muted-foreground">
        {#each block.items as item, ii (ii)}
          <li class="pl-1 text-[15px] leading-7 break-words text-foreground/90">
            {@render inlineTokens(item)}
          </li>
        {/each}
      </ol>
    {:else}
      <ul class="list-disc space-y-1.5 pl-5 marker:text-muted-foreground">
        {#each block.items as item, ii (ii)}
          <li class="pl-1 text-[15px] leading-7 break-words text-foreground/90">
            {@render inlineTokens(item)}
          </li>
        {/each}
      </ul>
    {/if}
  {/each}
{/snippet}

{#if current !== null}
  <div
    class="relative flex h-full min-h-0 min-w-0 flex-1 flex-col bg-background"
    role="dialog"
    aria-label={current.report.title}
    data-testid="report-viewer"
  >
    <!-- 顶部即工具栏高度：header 自身是拖拽区，空白处拖窗口；文本与按钮挂
         app-no-drag 不被拖拽占用（与消息全屏查看 / 任务详情同口径）。 -->
    <header
      class="app-drag relative flex h-14 shrink-0 items-center justify-center border-b bg-background px-20"
    >
      <button
        bind:this={closeButton}
        type="button"
        class="app-no-drag absolute top-1/2 flex size-9 -translate-y-1/2 items-center justify-center rounded-full border border-border bg-background text-muted-foreground shadow-none transition-colors hover:text-foreground
          {narrowLayout.narrow && isMac ? 'left-20' : 'left-4'}"
        onclick={close}
        aria-label={t('files.close')}
        title={t('files.close')}
        data-testid="report-viewer-close"
      >
        <X class="size-5" aria-hidden="true" />
      </button>
      <div class="app-no-drag min-w-0 px-24 text-center">
        <div class="truncate text-sm font-medium" data-testid="report-viewer-title">
          {current.report.title}
        </div>
        <div class="truncate text-[11px] text-muted-foreground">
          {t('present.report.subtitle')}
        </div>
      </div>
    </header>

    <div class="relative min-h-0 flex-1 overflow-hidden">
      <div class="h-full overflow-auto" data-testid="report-viewer-content">
        <article
          class="mx-auto w-full max-w-3xl {narrowLayout.narrow ? 'px-5 py-8' : 'px-8 py-12'}"
          data-testid="report-document"
        >
          <header class="border-b border-border pb-8">
            <div class="flex items-center gap-3">
              <span
                class="flex size-9 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary"
              >
                <ChartColumn class="size-[18px]" aria-hidden="true" />
              </span>
              <h1
                class="min-w-0 flex-1 text-3xl leading-tight font-semibold tracking-tight break-words text-foreground"
                data-testid="report-document-title"
              >
                {current.report.title}
              </h1>
            </div>
          </header>

          {#if current.report.summary.trim() !== ''}
            <section class="mt-8 border-l-2 border-primary pl-5" data-testid="report-summary">
              <div class="text-[11px] font-semibold tracking-[0.14em] text-primary uppercase">
                {t('present.report.summary')}
              </div>
              <p
                class="mt-2 text-base leading-7 text-pretty whitespace-pre-line text-foreground/90"
              >
                {current.report.summary}
              </p>
            </section>
          {/if}

          {#if current.report.sections.length > 0}
            <div class="mt-12 space-y-10">
              {#each current.report.sections as section, i (i)}
                <section data-testid="report-section">
                  <h2
                    class="flex items-baseline gap-2.5 text-lg font-semibold tracking-tight text-foreground"
                  >
                    <span class="shrink-0 text-sm font-semibold text-primary tabular-nums"
                      >{String(i + 1).padStart(2, '0')}</span
                    >
                    <span class="min-w-0 break-words">{section.heading}</span>
                  </h2>
                  <div class="mt-3.5 space-y-4">
                    {@render reportBody(section.body)}
                  </div>
                </section>
              {/each}
            </div>
          {/if}

          {#if current.report.conclusion !== undefined && current.report.conclusion.trim() !== ''}
            <section
              class="mt-12 rounded-xl border border-primary/25 bg-primary/5 px-5 py-4"
              data-testid="report-conclusion"
            >
              <h2 class="text-[11px] font-semibold tracking-[0.14em] text-primary uppercase">
                {t('present.report.conclusion')}
              </h2>
              <div class="mt-2.5 space-y-4">
                {@render reportBody(current.report.conclusion)}
              </div>
            </section>
          {/if}
        </article>
      </div>
    </div>
  </div>
{/if}
