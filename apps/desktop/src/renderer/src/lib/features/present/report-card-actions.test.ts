import { describe, expect, it, vi } from 'vitest';
import type { Message } from '@kepcup/shared';
import {
  buildReportCardModel,
  clampReportCardMenuPosition,
  runReportCardAction,
  type ReportCardActionContext,
  type ReportCardActionRuntime,
} from './report-card-actions';
import type { OpenReportDocument, ReportViewerSession } from './report-viewer.svelte';

const LABELS = { untitled: '展示', conclusion: '结论' };

function cardMessage(present: unknown, overrides: Partial<Message> = {}): Message {
  return {
    id: 'msg_report',
    conversationId: 'conv_1',
    seq: 3,
    senderType: 'system',
    senderBotId: null,
    kind: 'card',
    content: { cardType: 'present', present } as Message['content'],
    replyTo: null,
    mentions: [],
    batchId: null,
    runId: 'run_1',
    status: 'normal',
    editedAt: null,
    createdAt: 1_700_000_000_000,
    attachments: [],
    ...overrides,
  } as Message;
}

const REPORT = {
  kind: 'report',
  title: 'Q4 复盘',
  botId: 'bot_1',
  data: {
    summary: '整体交付按期完成',
    sections: [
      { heading: '进展', body: '完成 3 个里程碑' },
      { heading: '风险', body: '供应商延期' },
    ],
    conclusion: '保持当前节奏',
  },
};

function makeRuntime(overrides: Partial<ReportCardActionRuntime> = {}): ReportCardActionRuntime {
  return {
    startReply: vi.fn(),
    writeClipboard: vi.fn(async () => undefined),
    pin: vi.fn(),
    showReport: vi.fn(),
    onCopied: vi.fn(),
    onCopyFailed: vi.fn(),
    ...overrides,
  };
}

const session: ReportViewerSession = { conversationId: 'conv_1', view: { messages: [] } };

function context(
  message: Message,
  runtime: ReportCardActionRuntime,
  options: { exchange?: boolean; pinConversationId?: string | null } = {},
): ReportCardActionContext {
  return {
    message,
    model: buildReportCardModel({
      message,
      exchange: options.exchange ?? false,
      labels: LABELS,
    }),
    viewerConversationId: message.conversationId,
    pinConversationId:
      options.pinConversationId === undefined ? 'conv_1' : options.pinConversationId,
    session,
    host: 'chats',
    untitled: '展示',
    runtime,
  };
}

const REPORT_TEXT = [
  'Q4 复盘',
  '整体交付按期完成',
  '1. 进展\n完成 3 个里程碑',
  '2. 风险\n供应商延期',
  '结论\n保持当前节奏',
].join('\n\n');

describe('buildReportCardModel', () => {
  it('构建报告、完整文本与可用动作', () => {
    const model = buildReportCardModel({
      message: cardMessage(REPORT),
      exchange: false,
      labels: LABELS,
    });
    expect(model.report?.title).toBe('Q4 复盘');
    expect(model.reportText).toBe(REPORT_TEXT);
    expect(model.actions).toEqual({
      visible: true,
      quote: true,
      copy: true,
      fullscreen: true,
      pin: true,
    });
  });

  it('交换会话去掉引用；数据损坏时只剩引用入口；撤回时全部不可用', () => {
    const message = cardMessage(REPORT);
    expect(buildReportCardModel({ message, exchange: true, labels: LABELS }).actions).toEqual({
      visible: true,
      quote: false,
      copy: true,
      fullscreen: true,
      pin: true,
    });

    const broken = cardMessage({ kind: 'report', title: '坏卡', botId: 'bot_1', data: {} });
    expect(buildReportCardModel({ message: broken, exchange: false, labels: LABELS })).toEqual({
      report: null,
      reportText: null,
      actions: { visible: true, quote: true, copy: false, fullscreen: false, pin: false },
    });

    const recalled = cardMessage(REPORT, { status: 'recalled' });
    expect(
      buildReportCardModel({ message: recalled, exchange: false, labels: LABELS }).actions,
    ).toEqual({ visible: false, quote: false, copy: false, fullscreen: false, pin: false });
  });

  it('长摘要完整保留在报告文本里（引用预览截断由 quotePreviewText 负责）', () => {
    const summary = '长'.repeat(1000);
    const model = buildReportCardModel({
      message: cardMessage({ ...REPORT, data: { ...REPORT.data, summary } }),
      exchange: false,
      labels: LABELS,
    });
    expect(model.reportText).toContain(summary);
    expect(model.reportText?.length).toBeGreaterThan(1000);
  });
});

describe('runReportCardAction', () => {
  it('quote 调用 startReply（原消息）', async () => {
    const runtime = makeRuntime();
    const message = cardMessage(REPORT);
    await runReportCardAction('quote', context(message, runtime));
    expect(runtime.startReply).toHaveBeenCalledTimes(1);
    expect(runtime.startReply).toHaveBeenCalledWith(message);
    expect(runtime.writeClipboard).not.toHaveBeenCalled();
    expect(runtime.showReport).not.toHaveBeenCalled();
    expect(runtime.pin).not.toHaveBeenCalled();
  });

  it('copy 写入报告全文并提示成功；失败时提示失败且不提示成功', async () => {
    const runtime = makeRuntime();
    const message = cardMessage(REPORT);
    await runReportCardAction('copy', context(message, runtime));
    expect(runtime.writeClipboard).toHaveBeenCalledWith(REPORT_TEXT);
    expect(runtime.onCopied).toHaveBeenCalledTimes(1);
    expect(runtime.onCopyFailed).not.toHaveBeenCalled();

    const failed = makeRuntime({
      writeClipboard: vi.fn(async () => {
        throw new Error('denied');
      }),
    });
    await runReportCardAction('copy', context(message, failed));
    expect(failed.onCopyFailed).toHaveBeenCalledTimes(1);
    expect(failed.onCopied).not.toHaveBeenCalled();
  });

  it('fullscreen 用报告快照打开浮层（分节复制、标题缺省回落）', async () => {
    const runtime = makeRuntime();
    const message = cardMessage({ ...REPORT, title: '' });
    await runReportCardAction('fullscreen', context(message, runtime));
    expect(runtime.showReport).toHaveBeenCalledTimes(1);
    const doc = (runtime.showReport as unknown as ReturnType<typeof vi.fn>).mock
      .calls[0]![0] as OpenReportDocument;
    expect(doc).toEqual({
      messageId: 'msg_report',
      messageSeq: 3,
      conversationId: 'conv_1',
      session,
      host: 'chats',
      report: {
        title: '展示',
        summary: '整体交付按期完成',
        sections: [
          { heading: '进展', body: '完成 3 个里程碑' },
          { heading: '风险', body: '供应商延期' },
        ],
        conclusion: '保持当前节奏',
      },
    });
    // 快照不共享分节引用。
    expect(doc.report.sections[0]).not.toBe(REPORT.data.sections[0] as unknown);
  });

  it('pin 以报告全文固定到当前会话（会话未就绪不调用）', async () => {
    const runtime = makeRuntime();
    const message = cardMessage(REPORT);
    await runReportCardAction('pin', context(message, runtime, { pinConversationId: 'conv_pin' }));
    expect(runtime.pin).toHaveBeenCalledWith(REPORT_TEXT, 'conv_pin');

    const noConversation = makeRuntime();
    await runReportCardAction('pin', context(message, noConversation, { pinConversationId: null }));
    expect(noConversation.pin).not.toHaveBeenCalled();
  });

  it('动作不可用时静默 no-op（交换会话引用 / 损坏卡复制 / 撤回消息）', async () => {
    const runtime = makeRuntime();
    const message = cardMessage(REPORT);
    await runReportCardAction('quote', context(message, runtime, { exchange: true }));
    expect(runtime.startReply).not.toHaveBeenCalled();

    const broken = cardMessage({ kind: 'report', title: '坏卡', botId: 'bot_1', data: {} });
    await runReportCardAction('copy', context(broken, runtime));
    await runReportCardAction('fullscreen', context(broken, runtime));
    await runReportCardAction('pin', context(broken, runtime));
    expect(runtime.writeClipboard).not.toHaveBeenCalled();
    expect(runtime.showReport).not.toHaveBeenCalled();
    expect(runtime.pin).not.toHaveBeenCalled();

    // 坏卡仍可引用（菜单只留引用项）。
    await runReportCardAction('quote', context(broken, runtime));
    expect(runtime.startReply).toHaveBeenCalledWith(broken);

    const recalled = cardMessage(REPORT, { status: 'recalled' });
    const recalledRuntime = makeRuntime();
    await runReportCardAction('quote', context(recalled, recalledRuntime));
    await runReportCardAction('copy', context(recalled, recalledRuntime));
    await runReportCardAction('fullscreen', context(recalled, recalledRuntime));
    await runReportCardAction('pin', context(recalled, recalledRuntime));
    expect(recalledRuntime.startReply).not.toHaveBeenCalled();
    expect(recalledRuntime.writeClipboard).not.toHaveBeenCalled();
    expect(recalledRuntime.showReport).not.toHaveBeenCalled();
    expect(recalledRuntime.pin).not.toHaveBeenCalled();
  });
});

describe('clampReportCardMenuPosition', () => {
  it('菜单在视口内时原样放置，超出右下边界时收敛', () => {
    expect(clampReportCardMenuPosition(100, 200, 1200, 800)).toEqual({ x: 100, y: 200 });
    expect(clampReportCardMenuPosition(1150, 790, 1200, 800)).toEqual({ x: 1030, y: 610 });
    expect(clampReportCardMenuPosition(-20, -10, 1200, 800)).toEqual({ x: 0, y: 0 });
  });
});
