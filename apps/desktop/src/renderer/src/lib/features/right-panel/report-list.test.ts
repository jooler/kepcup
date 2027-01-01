import { describe, expect, it } from 'vitest';
import type { PresentReportListItem } from '@kepcup/shared';
import { nextReportCursor, panelReportDocument, reportListTitle } from './report-list';

/** 右栏「产物 → 报告」的纯逻辑：标题回退、右栏浮层文档转换、翻页游标。 */
function item(patch: Partial<PresentReportListItem> = {}): PresentReportListItem {
  return {
    messageId: 'msg_1',
    messageSeq: 7,
    conversationId: 'conv_1',
    conversationTitle: '发布组',
    createdAt: 1_700_000_000_000,
    report: {
      title: '季度复盘',
      summary: '一句话摘要',
      sections: [{ heading: '背景', body: '正文' }],
      conclusion: '结论',
    },
    ...patch,
  };
}

describe('reportListTitle', () => {
  it('有标题用原标题；标题为空 / 全空白时回退占位文案', () => {
    expect(reportListTitle(item(), '展示')).toBe('季度复盘');
    expect(reportListTitle(item({ report: { ...item().report, title: '  ' } }), '展示')).toBe(
      '展示',
    );
    expect(reportListTitle(item({ report: { ...item().report, title: '' } }), '未命名')).toBe(
      '未命名',
    );
  });
});

describe('panelReportDocument', () => {
  it('转成右栏独立文档：host=panel、session=null，报告内容深拷贝', () => {
    const entry = item();
    const doc = panelReportDocument(entry, '展示');
    expect(doc).toMatchObject({
      messageId: 'msg_1',
      messageSeq: 7,
      conversationId: 'conv_1',
      session: null,
      host: 'panel',
      report: {
        title: '季度复盘',
        summary: '一句话摘要',
        sections: [{ heading: '背景', body: '正文' }],
        conclusion: '结论',
      },
    });
    // 快照：改条目不影响文档（ReportViewer 自己会再复制一层，此处保证入口即解耦）。
    entry.report.sections[0]!.body = '被改';
    expect(doc.report.sections[0]!.body).toBe('正文');
  });

  it('没有结论时不带 conclusion 字段；空标题用占位文案', () => {
    const { conclusion: _drop, ...rest } = item().report;
    const doc = panelReportDocument(item({ report: { ...rest, title: '' } }), '展示');
    expect(doc.report.title).toBe('展示');
    expect('conclusion' in doc.report).toBe(false);
  });
});

describe('nextReportCursor', () => {
  it('取最后一条的 (createdAt, messageId)；空列表返回 null', () => {
    expect(nextReportCursor([])).toBeNull();
    const first = item({ messageId: 'msg_a', createdAt: 300 });
    const second = item({ messageId: 'msg_b', createdAt: 200 });
    expect(nextReportCursor([first, second])).toEqual({ createdAt: 200, messageId: 'msg_b' });
  });
});
