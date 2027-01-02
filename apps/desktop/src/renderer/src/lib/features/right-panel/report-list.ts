import type { PresentReportListItem } from '@kepcup/shared';
import type { OpenReportDocument, ReportPayload } from '$lib/features/present/report-viewer.svelte';

/**
 * 右栏「产物 → 报告」的纯逻辑（不依赖 DOM / RPC，便于 node 单测）：
 * - 列表条目的展示标题（卡片标题为空时回退到占位文案，与对话里的报告封面卡一致）；
 * - 把列表条目转成右栏报告阅读浮层的文档（host='panel'、不绑定会话，复用对话里同一个
 *   ReportViewer 组件；宽屏由 ChatsArea 覆盖对话 pane、不盖右栏）；
 * - 翻页游标（当前列表最后一条的 (createdAt, messageId)）。
 */

/** 报告列表项的展示标题：卡片标题去空白后为空则回退到占位文案。 */
export function reportListTitle(
  item: Pick<PresentReportListItem, 'report'>,
  untitled: string,
): string {
  return item.report.title.trim() === '' ? untitled : item.report.title;
}

/** 把列表条目转成右栏报告阅读浮层的文档（host 'panel'、session null → 不绑定当前会话）。 */
export function panelReportDocument(
  item: PresentReportListItem,
  untitled: string,
): OpenReportDocument {
  const report: ReportPayload = {
    title: reportListTitle(item, untitled),
    summary: item.report.summary,
    sections: item.report.sections.map((section) => ({ ...section })),
    ...(item.report.conclusion !== undefined ? { conclusion: item.report.conclusion } : {}),
  };
  return {
    messageId: item.messageId,
    messageSeq: item.messageSeq,
    conversationId: item.conversationId,
    session: null,
    host: 'panel',
    report,
  };
}

/** 下一页游标：当前列表最后一条的 (createdAt, messageId)；空列表为 null。 */
export function nextReportCursor(
  reports: readonly PresentReportListItem[],
): { createdAt: number; messageId: string } | null {
  const last = reports[reports.length - 1];
  return last === undefined ? null : { createdAt: last.createdAt, messageId: last.messageId };
}
