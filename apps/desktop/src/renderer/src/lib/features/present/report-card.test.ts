import { describe, expect, it } from 'vitest';
import type { Message } from '@kepcup/shared';
import {
  formatReportCardText,
  isReportCardMessage,
  reportCardActionAvailability,
  reportCardOfMessage,
  reportCardPresenterBotId,
  reportCardTextOfMessage,
  type ReportCardReport,
  type ReportCardTextLabels,
} from './report-card';
import {
  quotePreviewText,
  quoteSenderLabel,
  quoteSourceOfMessage,
} from '../chats/message-quote-text';

const LABELS: ReportCardTextLabels = { untitled: '展示', conclusion: '结论' };
const REPORT_TEXT_FOR_TEST = [
  'Q4 复盘',
  '整体交付按期完成',
  '1. 进展\n完成 3 个里程碑',
  '2. 风险\n供应商延期',
  '结论\n保持当前节奏',
].join('\n\n');

function cardMessage(
  present: unknown,
  overrides: Partial<Message> = {},
  contentOverrides: Record<string, unknown> = {},
): Message {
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
    ...(Object.keys(contentOverrides).length > 0
      ? { content: { cardType: 'present', present, ...contentOverrides } as Message['content'] }
      : {}),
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

function reportMessage(overrides: Partial<Message> = {}, present: unknown = REPORT): Message {
  return cardMessage(present, overrides);
}

describe('report-card 纯逻辑', () => {
  it('识别 report 展示卡并解析校验过的报告数据', () => {
    const message = reportMessage();
    expect(isReportCardMessage(message)).toBe(true);
    expect(reportCardPresenterBotId(message)).toBe('bot_1');
    const report = reportCardOfMessage(message);
    expect(report).toEqual({
      title: 'Q4 复盘',
      summary: '整体交付按期完成',
      sections: [
        { heading: '进展', body: '完成 3 个里程碑' },
        { heading: '风险', body: '供应商延期' },
      ],
      conclusion: '保持当前节奏',
      presenterBotId: 'bot_1',
    });
  });

  it('非 report 卡 / 文本消息 / 数据损坏不当作可用的报告卡', () => {
    const tableCard = cardMessage({
      kind: 'table',
      title: '表格',
      data: { columns: ['A'], rows: [['1']] },
    });
    expect(isReportCardMessage(tableCard)).toBe(false);
    expect(reportCardOfMessage(tableCard)).toBeNull();
    expect(reportCardTextOfMessage(tableCard, LABELS)).toBeNull();

    const broken = reportMessage({}, { kind: 'report', title: '坏卡', data: { summary: 1 } });
    expect(isReportCardMessage(broken)).toBe(true);
    expect(reportCardOfMessage(broken)).toBeNull();
    expect(reportCardTextOfMessage(broken, LABELS)).toBeNull();
    // 发卡 Bot 从原始字段读，不因数据损坏丢失引用发送者。
    expect(reportCardPresenterBotId(broken)).toBeNull();

    const text = reportMessage({
      kind: 'text',
      content: { text: '普通回复' } as Message['content'],
    });
    expect(isReportCardMessage(text)).toBe(false);
    expect(reportCardOfMessage(text)).toBeNull();
  });

  it('标题缺省回落未命名、无结论时省略结论段、空白被清理', () => {
    const message = reportMessage(
      {},
      {
        kind: 'report',
        title: '  ',
        data: {
          summary: '  只有摘要  ',
          sections: [{ heading: ' 小节 ', body: ' 正文 ' }],
        },
      },
    );
    expect(reportCardTextOfMessage(message, LABELS)).toBe(
      ['展示', '只有摘要', '1. 小节\n正文'].join('\n\n'),
    );
  });

  it('正文格式：标题 / 摘要 / 编号分节 / 结论，段落间空行分隔', () => {
    const report: ReportCardReport = {
      title: '标题',
      summary: '摘要',
      sections: [
        { heading: '一', body: '内容一' },
        { heading: '二', body: '' },
      ],
      conclusion: '最后',
      presenterBotId: 'bot_1',
    };
    expect(formatReportCardText(report, LABELS)).toBe(
      ['标题', '摘要', '1. 一\n内容一', '2. 二', '结论\n最后'].join('\n\n'),
    );
  });

  it('引用口径：普通消息保持正文与 senderBotId，报告卡取卡片文本与发卡 Bot', () => {
    const normal = {
      id: 'msg_text',
      conversationId: 'conv_1',
      seq: 1,
      senderType: 'bot',
      senderBotId: 'bot_2',
      kind: 'text',
      content: { text: '普通正文 **粗体**' },
      replyTo: null,
      mentions: [],
      batchId: null,
      runId: null,
      status: 'normal',
      editedAt: null,
      createdAt: 1,
      attachments: [],
      ownerBotId: null,
      taskId: null,
    } as Message;
    expect(quoteSourceOfMessage(normal, LABELS)).toEqual({
      text: '普通正文 **粗体**',
      senderBotId: 'bot_2',
    });

    const card = reportMessage();
    const quote = quoteSourceOfMessage(card, LABELS);
    expect(quote.senderBotId).toBe('bot_1');
    expect(quote.text).toBe(
      [
        'Q4 复盘',
        '整体交付按期完成',
        '1. 进展\n完成 3 个里程碑',
        '2. 风险\n供应商延期',
        '结论\n保持当前节奏',
      ].join('\n\n'),
    );

    const brokenCard = reportMessage(
      {},
      { kind: 'report', title: '坏卡', botId: 'bot_9', data: {} },
    );
    expect(quoteSourceOfMessage(brokenCard, LABELS)).toEqual({ text: '', senderBotId: 'bot_9' });
  });

  it('旧卡缺 botId：senderBotId 为 null，引用发送者回落「报告」', () => {
    const legacy = reportMessage(
      {
        // 存量的 report 卡没有 present.botId。
      },
      { ...REPORT, botId: undefined },
    );
    const quote = quoteSourceOfMessage(legacy, LABELS);
    expect(quote.senderBotId).toBeNull();
    expect(quote.text).toBe(REPORT_TEXT_FOR_TEST);
    expect(
      quoteSenderLabel({
        senderBotId: quote.senderBotId,
        isReportCard: isReportCardMessage(legacy),
        botName: () => '不应该被调到',
        reportLabel: '报告',
      }),
    ).toBe('报告');
    // 非 report 的 system 消息不误显示「报告」。
    const table = cardMessage({
      kind: 'table',
      title: '表格',
      data: { columns: ['A'], rows: [['1']] },
    });
    expect(
      quoteSenderLabel({
        senderBotId: quoteSourceOfMessage(table, LABELS).senderBotId,
        isReportCard: isReportCardMessage(table),
        botName: () => '不应该被调到',
        reportLabel: '报告',
      }),
    ).toBe('');
  });

  it('长摘要边界：1000 字摘要通过校验并完整进入引用文本，引用预览截断到 60 字', () => {
    const summary = '长'.repeat(1000);
    const long = reportMessage({}, { ...REPORT, data: { ...REPORT.data, summary } });
    const text = reportCardTextOfMessage(long, LABELS);
    expect(text).toContain(summary);
    const quote = quoteSourceOfMessage(long, LABELS);
    expect(quote.text).toContain(summary);
    expect(quotePreviewText(quote.text)).toHaveLength(60);
    expect(quote.text.slice(0, 60)).toBe(quotePreviewText(quote.text));
    expect(quotePreviewText('a'.repeat(59))).toHaveLength(59);
    expect(quotePreviewText('a'.repeat(60))).toHaveLength(60);
    expect(quotePreviewText('a'.repeat(61))).toHaveLength(60);

    // 摘要超过 schema 上限（1000）时整张卡被判为数据损坏。
    const tooLong = reportMessage(
      {},
      { ...REPORT, data: { ...REPORT.data, summary: '长'.repeat(1001) } },
    );
    expect(reportCardOfMessage(tooLong)).toBeNull();
  });

  it('引用预览：历史消息里 URL 的转义下划线先还原再截断', () => {
    const legacy = '看 https://mp.weixin.qq.com/s/XyUHuedQMISG1GG\\_kDLVVA 这个链接';
    expect(quotePreviewText(legacy)).toBe(
      '看 https://mp.weixin.qq.com/s/XyUHuedQMISG1GG_kDLVVA 这个链接',
    );
  });
});

describe('report-card 动作可用性', () => {
  const report = reportCardOfMessage(reportMessage());
  const text = reportCardTextOfMessage(reportMessage(), LABELS);

  it('正常报告卡：引用 / 复制 / 全屏查看 / 固定全部可用', () => {
    expect(
      reportCardActionAvailability({
        status: 'normal',
        exchange: false,
        report,
        reportText: text,
      }),
    ).toEqual({ visible: true, quote: true, copy: true, fullscreen: true, pin: true });
  });

  it('交换会话不提供引用（没有输入框），其余保留', () => {
    expect(
      reportCardActionAvailability({
        status: 'normal',
        exchange: true,
        report,
        reportText: text,
      }),
    ).toEqual({ visible: true, quote: false, copy: true, fullscreen: true, pin: true });
  });

  it('数据损坏 / 撤回时按可用数据收敛，不渲染空动作', () => {
    expect(
      reportCardActionAvailability({
        status: 'normal',
        exchange: false,
        report: null,
        reportText: null,
      }),
    ).toEqual({ visible: true, quote: true, copy: false, fullscreen: false, pin: false });
    expect(
      reportCardActionAvailability({
        status: 'recalled',
        exchange: false,
        report,
        reportText: text,
      }),
    ).toEqual({ visible: false, quote: false, copy: false, fullscreen: false, pin: false });
  });
});
