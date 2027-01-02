import { describe, expect, it } from 'vitest';
import type { Message, PresentReportListItem } from '@kepcup/shared';
import {
  quotePreviewText,
  quoteSourceOfMessage,
  quotedSnapshotLine,
} from '../chats/message-quote-text';
import { reportQuoteReply, reportQuoteState } from './report-quote';
import type { ReportCardTextLabels } from './report-card';

/**
 * 右栏报告卡片「引用」的纯逻辑（2027-01-02）：可用性判定与引用快照构造。
 * 重点是快照与对话内对 report 卡调 startReply 得到的快照逐字段一致（同一格式化函数）。
 */

const LABELS: ReportCardTextLabels = { untitled: '展示', conclusion: '结论' };

function listItem(overrides: Partial<PresentReportListItem> = {}): PresentReportListItem {
  return {
    messageId: 'msg_report',
    messageSeq: 3,
    conversationId: 'c1',
    conversationTitle: '周报会话',
    createdAt: 1000,
    report: {
      title: '周报',
      summary: '本周完成 A',
      sections: [{ heading: '进展', body: '交付 B' }],
      conclusion: '继续推进',
    },
    ...overrides,
  };
}

function reportCardMessage(item: PresentReportListItem, botId: string): Message {
  return {
    id: item.messageId,
    conversationId: item.conversationId,
    seq: item.messageSeq,
    senderType: 'system',
    senderBotId: null,
    kind: 'card',
    status: 'normal',
    runId: null,
    replyTo: null,
    attachments: [],
    createdAt: item.createdAt,
    content: {
      cardType: 'present',
      present: {
        kind: 'report',
        title: item.report.title,
        botId,
        data: {
          summary: item.report.summary,
          sections: item.report.sections,
          ...(item.report.conclusion !== undefined ? { conclusion: item.report.conclusion } : {}),
        },
      },
    } as unknown as Message['content'],
  } as unknown as Message;
}

describe('reportQuoteState', () => {
  it('当前会话与报告同会话时可引用', () => {
    expect(
      reportQuoteState({
        activeConversationId: 'c1',
        exchange: false,
        reportConversationId: 'c1',
      }),
    ).toBe('ready');
  });

  it('报告来自其它会话 → other-conversation（core 跨会话引用只留 id，不带正文）', () => {
    expect(
      reportQuoteState({
        activeConversationId: 'c2',
        exchange: false,
        reportConversationId: 'c1',
      }),
    ).toBe('other-conversation');
  });

  it('没有打开的会话 → no-conversation（空串同口径）', () => {
    for (const active of [null, undefined, '']) {
      expect(
        reportQuoteState({
          activeConversationId: active,
          exchange: false,
          reportConversationId: 'c1',
        }),
      ).toBe('no-conversation');
    }
  });

  it('交换会话（bot_direct）同对话内口径不提供引用 → hidden', () => {
    expect(
      reportQuoteState({
        activeConversationId: 'c1',
        exchange: true,
        reportConversationId: 'c1',
      }),
    ).toBe('hidden');
    // 没有会话时仍先判无会话（按钮禁用并提示，而不是不渲染）。
    expect(
      reportQuoteState({
        activeConversationId: null,
        exchange: true,
        reportConversationId: 'c1',
      }),
    ).toBe('no-conversation');
  });
});

describe('reportQuoteReply', () => {
  it('与对话内引用 report 报告卡的快照逐字段一致（同一格式化函数）', () => {
    const item = listItem();
    const fromPanel = reportQuoteReply({ item, botId: 'bot_1', source: 'local', labels: LABELS });
    const message = reportCardMessage(item, 'bot_1');
    const fromChat = quoteSourceOfMessage(message, LABELS);

    expect(fromPanel).toEqual({
      id: 'msg_report',
      senderType: 'system',
      senderBotId: 'bot_1',
      text: fromChat.text,
      source: 'local',
    });
    expect(fromPanel.text).toBe('周报\n\n本周完成 A\n\n1. 进展\n交付 B\n\n结论\n继续推进');
    // 预览截断同一口径（前 60 字）。
    expect(quotePreviewText(fromPanel.text)).toBe(quotePreviewText(fromChat.text));
  });

  it('标题空白回退占位文案、没有结论不追加结论段（与报告卡可读文本一致）', () => {
    const item = listItem({
      report: {
        title: '   ',
        summary: '',
        sections: [
          { heading: '一', body: '' },
          { heading: '二', body: '正文' },
        ],
      },
    });
    const reply = reportQuoteReply({ item, botId: 'bot_1', source: 'local', labels: LABELS });
    expect(reply.text).toBe('展示\n\n1. 一\n\n2. 二\n正文');
    expect(reply.text).toBe(quoteSourceOfMessage(reportCardMessage(item, 'bot_1'), LABELS).text);
  });

  it('保留来源（团队 / 本机），发送者取发卡 Bot', () => {
    const reply = reportQuoteReply({
      item: listItem(),
      botId: 'bot_7',
      source: 'team:abc',
      labels: LABELS,
    });
    expect(reply.senderBotId).toBe('bot_7');
    expect(reply.source).toBe('team:abc');
  });
});

describe('quotedSnapshotLine（右栏引用的报告早于消息窗口时的引用行回退）', () => {
  const deps = {
    userDisplayName: '我',
    botName: (botId: string) => `Bot ${botId}`,
    reportLabel: '报告',
  };

  it('report 引用快照 → 发卡 Bot 名 + 同一截断口径的预览文本', () => {
    const reply = reportQuoteReply({
      item: listItem(),
      botId: 'bot_1',
      source: 'local',
      labels: LABELS,
    });
    expect(quotedSnapshotLine(reply, deps)).toEqual({
      name: 'Bot bot_1',
      text: quotePreviewText(reply.text),
    });
  });

  it('旧报告卡缺 botId → 回落「报告」；用户引用 → 用户显示名', () => {
    const legacy = {
      id: 'msg_old',
      senderType: 'system' as const,
      senderBotId: null,
      text: '旧报告',
      source: 'local' as const,
    };
    expect(quotedSnapshotLine(legacy, deps)?.name).toBe('报告');
    expect(
      quotedSnapshotLine(
        {
          id: 'm1',
          senderType: 'user',
          senderBotId: null,
          text: '用户原话',
          source: 'local',
        },
        deps,
      ),
    ).toEqual({ name: '我', text: '用户原话' });
  });

  it('没有快照（重启后 / 别端发送）返回 null，由消息行退化为占位提示', () => {
    expect(quotedSnapshotLine(null, deps)).toBeNull();
  });
});
