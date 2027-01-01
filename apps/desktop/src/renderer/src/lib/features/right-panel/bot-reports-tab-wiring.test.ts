import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * 右栏「产物 → 报告」接线守卫（2027-01-01）——只守行为测试覆盖不到的「模板 / 样式接线」：
 * - BotArtifactsTab 为 reports 分类渲染 BotReportsTab；
 * - BotReportsTab 用控制器（BotReportsTabController）的状态渲染；宽屏 / 抽屉形态下浮层归
 *   ChatsArea（只盖对话 pane、不盖右栏，列表保持可点），只有窄屏（右栏本身是全屏层）才在
 *   BotReportsTab 里用 Portal 盖满整窗并把列表置 inert。
 *
 * 加载 / 翻页 / 打开浮层 / 收起浮层等行为见 `bot-reports-tab.svelte.test.ts`。
 */
const read = (relative: string): string => readFileSync(new URL(relative, import.meta.url), 'utf8');

describe('产物 tab 的「报告」分类（模板接线）', () => {
  it('BotArtifactsTab 渲染 BotReportsTab，团队来源下不渲染报告 / 工作流二级页', () => {
    const tab = read('./BotArtifactsTab.svelte');
    expect(tab).toContain("import BotReportsTab from './BotReportsTab.svelte';");
    expect(tab).toContain("import { Blocks, ChartColumn, Workflow } from '@lucide/svelte';");
    expect(tab).toContain('reports: ChartColumn,');
    expect(tab).toContain("{:else if tab.view.kind === 'reports' && !teamMode}");
    expect(tab).toContain(
      '<BotReportsTab {botId} {conversationId} {source} onBack={() => tab.backHome()} />',
    );
  });

  it('BotReportsTab 用控制器状态渲染列表与「加载更多」', () => {
    const source = read('./BotReportsTab.svelte');
    expect(source).toContain("import { BotReportsTabController } from './bot-reports-tab.svelte';");
    expect(source).toContain('const tab = new BotReportsTabController({');
    expect(source).toContain('$effect(() => tab.sync());');
    expect(source).toContain('$effect(() => tab.syncOwner());');
    expect(source).toContain('onDestroy(() => tab.closePanelReport());');
    expect(source).toContain('{#each tab.reports as entry (entry.messageId)}');
    expect(source).toContain('onclick={() => openReport(entry)}');
    expect(source).toContain('onclick={() => void tab.loadMore()}');
    expect(source).toContain("t('reportsTab.empty')");
    expect(source).toContain("t('reportsTab.loadMore')");
    expect(source).toContain("t('reportsTab.retry')");
  });

  it('只有窄屏才用 Portal 盖满整窗并把列表 inert（宽屏不再盖右栏、不 inert 列表）', () => {
    const source = read('./BotReportsTab.svelte');
    expect(source).toContain(
      "import ReportViewer from '$lib/features/present/ReportViewer.svelte';",
    );
    expect(source).toContain("import { Portal } from 'bits-ui';");
    expect(source).toContain(
      "import { narrowLayout } from '$lib/features/shell/narrow-layout.svelte';",
    );
    expect(source).not.toContain('sidebarLayout');
    expect(source).not.toContain('overlayLeft');
    expect(source).toContain("reportViewer.open && reportViewer.current?.host === 'panel'");
    expect(source).toContain(
      'class="flex min-h-0 flex-1 flex-col gap-3" inert={narrowLayout.narrow && panelReportOpen}',
    );
    expect(source).toContain('{#if narrowLayout.narrow && panelReportOpen}');
    expect(source).toContain(
      'class="app-no-drag native-safe-area fixed inset-0 z-50 flex flex-col bg-background"',
    );
    expect(source).not.toContain('fixed inset-y-0 right-0');
    expect(source).toContain('<ReportViewer />');
  });

  it('控制器走 present.listReports 与 panelReportDocument 打开 host panel 文档', () => {
    const controller = read('./bot-reports-tab.svelte.ts');
    expect(controller).toContain("'present.listReports'");
    expect(controller).toContain('PRESENT_REPORTS_DEFAULT_LIMIT');
    expect(controller).toContain('before: cursor');
    expect(controller).toContain(
      "reportViewer.show(panelReportDocument(item, t('present.untitled')))",
    );
    expect(controller).toContain("reportViewer.current?.host === 'panel'");
  });

  it('报告卡片有「引用」按钮：注入 chat.startReportQuote，按可用性启用 / 禁用 / 交换会话不渲染', () => {
    const source = read('./BotReportsTab.svelte');
    expect(source).toContain("import { chat } from '$lib/stores/chat.svelte';");
    expect(source).toContain(
      "import { isExchangeConversation } from '$lib/features/chats/exchange-message';",
    );
    expect(source).toContain('exchange: () => isExchangeConversation(chat.current?.conversation),');
    expect(source).toContain('if (chat.startReportQuote(item, botId)) return true;');
    expect(source).toContain("toast.error(t('reportsTab.quoteFailed'));");
    expect(source).toContain('return false;');
    expect(source).toContain('{@const quoteState = tab.quoteStateOf(entry)}');
    expect(source).toContain('data-testid={`report-quote-${entry.messageId}`}');
    expect(source).toContain("disabled={quoteState !== 'ready'}");
    expect(source).toContain('onclick={() => tab.quote(entry)}');
    expect(source).toContain("{#if quoteState !== 'hidden'}");
    expect(source).toContain("t('reportsTab.quoteOtherConversation')");
    expect(source).toContain("t('reportsTab.quoteNoConversation')");
    // 只保留内层按钮的 focus-visible 焦点环，避免与外层 focus-within 叠成双层。
    expect(source).not.toContain('focus-within:ring-2');
    expect(source).toContain('focus-visible:ring-2');
    const controller = read('./bot-reports-tab.svelte.ts');
    expect(controller).toContain('reportQuoteState');
    expect(controller).toContain('quoteStateOf(item: PresentReportListItem)');
    expect(controller).toContain('quote(item: PresentReportListItem): boolean');
    // 回调拒绝（会话在点击瞬间切走）时不收浮层。
    expect(controller).toContain('if (!quote(item)) return false;');
  });

  it('report-list 生成 host panel / session null 的独立文档', () => {
    const list = read('./report-list.ts');
    expect(list).toContain("host: 'panel',");
    expect(list).toContain('session: null,');
    expect(list).toContain('export function nextReportCursor(');
  });
});
