import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * 右栏「产物 → 报告」接线守卫（2027-01-01）——只守行为测试覆盖不到的「模板 / 样式接线」：
 * - BotArtifactsTab 为 reports 分类渲染 BotReportsTab；
 * - BotReportsTab 用控制器（BotReportsTabController）的状态渲染，浮层在右栏内以 Portal 挂
 *   同一个 ReportViewer（z-50，宽屏左边界 = 左栏宽度，窄屏盖满整窗），浮层开着时列表 inert。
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

  it('由 Portal 固定覆盖层挂同一个 ReportViewer，浮层开着时列表 inert', () => {
    const source = read('./BotReportsTab.svelte');
    expect(source).toContain(
      "import ReportViewer from '$lib/features/present/ReportViewer.svelte';",
    );
    expect(source).toContain("import { Portal } from 'bits-ui';");
    expect(source).toContain("reportViewer.open && reportViewer.current?.host === 'panel'");
    expect(source).toContain('class="flex min-h-0 flex-1 flex-col gap-3" inert={panelReportOpen}');
    expect(source).toContain(
      'class="app-no-drag native-safe-area fixed inset-y-0 right-0 z-50 flex flex-col bg-background"',
    );
    expect(source).toContain('style:left={overlayLeft}');
    expect(source).toContain('<ReportViewer />');
    expect(source).toContain("narrowLayout.narrow ? '0px' : `${sidebarLayout.effectiveWidth}px`");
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

  it('report-list 生成 host panel / session null 的独立文档', () => {
    const list = read('./report-list.ts');
    expect(list).toContain("host: 'panel',");
    expect(list).toContain('session: null,');
    expect(list).toContain('export function nextReportCursor(');
  });
});
