import type { Message } from '@kepcup/shared';
import type { MessageViewerHost } from '../chats/message-viewer-scope';
import type { OpenReportDocument, ReportViewerSession } from './report-viewer.svelte';
import {
  formatReportCardText,
  reportCardActionAvailability,
  reportCardOfMessage,
  type ReportCardActionAvailability,
  type ReportCardReport,
  type ReportCardTextLabels,
} from './report-card';

/**
 * report 报告卡操作的行为逻辑（无 DOM / Svelte 依赖，组件与本文件测试共用）：
 * - 从消息构建报告 / 文本 / 可用动作（与 ChatMessageRow 消息行同口径）；
 * - 四种操作（引用 / 复制 / 全屏查看 / 固定整条消息）的执行与副作用边界；
 * - 右键 / 「更多」菜单的视口边界收敛。
 *
 * 组件只做反应式接线与 UI 渲染，动作是否可用、调用哪个副作用都在这里判定，
 * 便于在无 DOM 的测试环境用注入的 runtime 验证「点选菜单项触发哪条链路」。
 */

export interface ReportCardModel {
  report: ReportCardReport | null;
  reportText: string | null;
  actions: ReportCardActionAvailability;
}

export function buildReportCardModel(input: {
  message: Message;
  exchange: boolean;
  labels: ReportCardTextLabels;
}): ReportCardModel {
  const report = reportCardOfMessage(input.message);
  const reportText = report === null ? null : formatReportCardText(report, input.labels);
  return {
    report,
    reportText,
    actions: reportCardActionAvailability({
      status: input.message.status,
      exchange: input.exchange,
      report,
      reportText,
    }),
  };
}

export type ReportCardActionId = 'quote' | 'copy' | 'fullscreen' | 'pin';

/** 动作落到宿主侧的副作用（组件用真实 session / clipboard / stickies / reportViewer 实现）。 */
export interface ReportCardActionRuntime {
  startReply(message: Message): void;
  writeClipboard(text: string): Promise<void>;
  pin(text: string, conversationId: string): void;
  showReport(document: OpenReportDocument): void;
  onCopied(): void;
  onCopyFailed(): void;
}

export interface ReportCardActionContext {
  message: Message;
  model: ReportCardModel;
  /** 全屏报告浮层挂靠的会话 id（消息自身所属会话）。 */
  viewerConversationId: string;
  /** 固定整条消息（便签）归属的当前会话 id；会话未就绪时为 null。 */
  pinConversationId: string | null;
  session: ReportViewerSession;
  host: MessageViewerHost;
  untitled: string;
  runtime: ReportCardActionRuntime;
}

/** 全屏查看的报告快照文档（与 PresentCard 点击封面同一形状，分节数组复制）。 */
export function reportCardViewerDocument(input: {
  message: Message;
  report: ReportCardReport;
  conversationId: string;
  session: ReportViewerSession;
  host: MessageViewerHost;
  untitled: string;
}): OpenReportDocument {
  const { report } = input;
  return {
    messageId: input.message.id,
    messageSeq: input.message.seq,
    conversationId: input.conversationId,
    session: input.session,
    host: input.host,
    report: {
      title: report.title !== '' ? report.title : input.untitled,
      summary: report.summary,
      sections: report.sections.map((section) => ({ ...section })),
      ...(report.conclusion !== undefined ? { conclusion: report.conclusion } : {}),
    },
  };
}

/**
 * 执行一个报告卡操作：动作不可用时静默 no-op（与工具栏 / 菜单项不渲染一致）；
 * 复制失败走 onCopyFailed，成功才走 onCopied。
 */
export async function runReportCardAction(
  action: ReportCardActionId,
  context: ReportCardActionContext,
): Promise<void> {
  const { model, runtime } = context;
  switch (action) {
    case 'quote':
      if (!model.actions.quote) return;
      runtime.startReply(context.message);
      return;
    case 'copy': {
      if (!model.actions.copy || model.reportText === null) return;
      try {
        await runtime.writeClipboard(model.reportText);
      } catch {
        runtime.onCopyFailed();
        return;
      }
      runtime.onCopied();
      return;
    }
    case 'fullscreen':
      if (!model.actions.fullscreen || model.report === null) return;
      runtime.showReport(
        reportCardViewerDocument({
          message: context.message,
          report: model.report,
          conversationId: context.viewerConversationId,
          session: context.session,
          host: context.host,
          untitled: context.untitled,
        }),
      );
      return;
    case 'pin':
      if (!model.actions.pin || model.reportText === null || model.reportText.length === 0) return;
      if (context.pinConversationId === null) return;
      runtime.pin(model.reportText, context.pinConversationId);
      return;
  }
}

export interface ReportCardMenuPosition {
  x: number;
  y: number;
}

/** 右键 / 更多菜单的视口边界收敛（菜单宽 160 / 高约 190，与消息行同样留位）。 */
export function clampReportCardMenuPosition(
  x: number,
  y: number,
  viewportWidth: number,
  viewportHeight: number,
): ReportCardMenuPosition {
  return {
    x: Math.max(0, Math.min(x, viewportWidth - 170)),
    y: Math.max(0, Math.min(y, viewportHeight - 190)),
  };
}
