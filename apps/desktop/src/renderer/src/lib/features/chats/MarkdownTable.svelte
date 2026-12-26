<script lang="ts">
  import type { Snippet } from 'svelte';
  import { Copy, Maximize2 } from '@lucide/svelte';
  import type { StreamdownContextType, StreamdownControlsConfig } from 'streamdown-svelte';
  import { toast } from 'svelte-sonner';
  import { t } from '$lib/i18n';
  import * as DropdownMenu from '$lib/components/ui/dropdown-menu/index.js';
  import type { TableSnippetProps } from './markdown-lazy.svelte';
  import type { MessageViewerHost } from './message-viewer-scope';
  import type { TableViewerSession } from './table-viewer.svelte';
  import { tableViewer } from './table-viewer.svelte';

  /**
   * 对话 pane 内的 Markdown 表格块（替代 streamdown-svelte 自带的 Table）：
   *
   * - 外观与依赖包 Table 完全同构：同一套 theme 类（wrapper / toolbar / container /
   *   table）、工具条保留「复制（Markdown / CSV / TSV）」与「全屏查看」两个按钮，
   *   表格行仍由 streamdown 的 children 片段渲染（行内格式、外链确认都不变）。
   * - 唯一的差别是全屏：不再打开依赖包那个整窗 fixed 浮层（连左栏 / 右栏
   *   一起盖住），而是把表格原始 markdown（token.raw）交给会话内
   *   TableViewer，只覆盖对话 pane——与消息全屏查看 / 报告阅读同一范式。
   */
  const FALLBACK_TABLE_THEME = {
    base: '',
    wrapper: 'my-4 flex flex-col gap-2 rounded-xl border border-border bg-background p-2 shadow-sm',
    toolbar:
      'ml-auto flex w-fit items-center justify-end gap-1 rounded-md border border-border bg-muted/80 px-1.5 py-1',
    container: 'max-w-full overflow-x-auto rounded-md border border-border bg-background',
    table: 'w-full border-collapse min-w-full',
  };
  const FALLBACK_BUTTON_CLASS =
    'h-6 w-6 rounded p-1 text-muted-foreground transition-all hover:bg-muted hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50';

  let {
    token,
    children,
    runtime = undefined,
    session,
    host,
    userMessage = false,
    controls = undefined,
  }: {
    token: TableSnippetProps['token'];
    children?: Snippet;
    /** streamdown 运行时上下文（Markdown.svelte 通过 bind:streamdown 取回）。 */
    runtime?: StreamdownContextType;
    /** 表格所属会话（全屏浮层的归属守卫）。 */
    session: TableViewerSession;
    /** 渲染全屏浮层的宿主 scope（主会话 pane / 看板卡片对话）。 */
    host: MessageViewerHost;
    userMessage?: boolean;
    controls?: StreamdownControlsConfig;
  } = $props();

  const id = $props.id();
  let tableHost = $state<HTMLDivElement | null>(null);

  const tableTheme = $derived(runtime?.theme?.table ?? FALLBACK_TABLE_THEME);
  const buttonClass = $derived(runtime?.theme?.components?.button ?? FALLBACK_BUTTON_CLASS);

  const tableControls = $derived.by(() => {
    const tableConfig = typeof controls === 'boolean' ? controls : (controls?.table ?? true);
    if (tableConfig === false) return { showCopy: false, showFullscreen: false };
    if (tableConfig === true) return { showCopy: true, showFullscreen: true };
    return {
      showCopy: tableConfig.copy !== false,
      showFullscreen: tableConfig.fullscreen !== false,
    };
  });

  /** 从已渲染的表格 DOM 读出表头 / 行文本（CSV / TSV 复制用，与依赖包自带复制同口径）。 */
  function readTableData(): { headers: string[]; rows: string[][] } | null {
    const table = tableHost?.querySelector('table');
    if (!table) return null;
    const headers = Array.from(table.querySelectorAll('thead th')).map(
      (cell) => cell.textContent?.trim() ?? '',
    );
    const rows = Array.from(table.querySelectorAll('tbody tr')).map((row) =>
      Array.from(row.querySelectorAll('td')).map((cell) => cell.textContent?.trim() ?? ''),
    );
    return { headers, rows };
  }

  function escapeCsvCell(value: string): string {
    return /[",\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
  }

  function escapeTsvCell(value: string): string {
    return value.replace(/\t/g, '\\t').replace(/\r/g, '\\r').replace(/\n/g, '\\n');
  }

  function toDelimited(
    headers: string[],
    rows: string[][],
    delimiter: string,
    escape: (value: string) => string,
  ): string {
    const lines: string[] = [];
    if (headers.length > 0) lines.push(headers.map(escape).join(delimiter));
    for (const row of rows) lines.push(row.map(escape).join(delimiter));
    return lines.join('\n');
  }

  async function copyTable(format: 'markdown' | 'csv' | 'tsv'): Promise<void> {
    let text: string;
    if (format === 'markdown') {
      text = token.raw.trim();
    } else {
      const data = readTableData();
      if (!data) return;
      text =
        format === 'csv'
          ? toDelimited(data.headers, data.rows, ',', escapeCsvCell)
          : toDelimited(data.headers, data.rows, '\t', escapeTsvCell);
    }
    if (text.length === 0) return;
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      toast.error(t('messages.copyFailed'));
      return;
    }
    toast.success(t('messages.copied'));
  }

  /** 打开对话 pane 内的表格全屏浮层（只盖对话组件，左栏 / 右栏保持可见）。 */
  function openFullscreen(): void {
    const conversationId = session.conversationId;
    const markdown = token.raw.trim();
    if (conversationId === null || markdown.length === 0) return;
    tableViewer.show({ conversationId, session, host, markdown, userMessage });
  }
</script>

<div class={tableTheme.wrapper} data-streamdown="table-wrapper">
  {#if tableControls.showCopy || tableControls.showFullscreen}
    <div class={tableTheme.toolbar} data-streamdown="table-toolbar">
      {#if tableControls.showCopy}
        <DropdownMenu.Root>
          <DropdownMenu.Trigger
            class={buttonClass}
            title={t('table.copy')}
            aria-label={t('table.copy')}
            data-testid="table-copy"
          >
            <Copy class="size-4" aria-hidden="true" />
          </DropdownMenu.Trigger>
          <DropdownMenu.Content align="end" class="w-48" data-testid="table-copy-menu">
            <DropdownMenu.Item
              onSelect={() => void copyTable('markdown')}
              data-testid="table-copy-markdown"
            >
              {t('table.copyMarkdown')}
            </DropdownMenu.Item>
            <DropdownMenu.Item onSelect={() => void copyTable('csv')} data-testid="table-copy-csv">
              {t('table.copyCsv')}
            </DropdownMenu.Item>
            <DropdownMenu.Item onSelect={() => void copyTable('tsv')} data-testid="table-copy-tsv">
              {t('table.copyTsv')}
            </DropdownMenu.Item>
          </DropdownMenu.Content>
        </DropdownMenu.Root>
      {/if}
      {#if tableControls.showFullscreen}
        <button
          class={buttonClass}
          title={t('table.viewFullscreen')}
          aria-label={t('table.viewFullscreen')}
          type="button"
          disabled={runtime?.isAnimating ?? false}
          onclick={openFullscreen}
          data-testid="table-fullscreen"
        >
          <Maximize2 class="size-4" aria-hidden="true" />
        </button>
      {/if}
    </div>
  {/if}

  <div
    bind:this={tableHost}
    data-streamdown-table={id}
    class="{tableTheme.base} {tableTheme.container} group"
    style:overscroll-behavior-x="none"
  >
    <table data-streamdown="table" class={tableTheme.table}>
      {@render children?.()}
    </table>
  </div>
</div>
