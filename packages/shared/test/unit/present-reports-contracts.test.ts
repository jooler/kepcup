import { describe, expect, it } from 'vitest';
import {
  APP_METHODS,
  PRESENT_REPORTS_DEFAULT_LIMIT,
  PRESENT_REPORTS_MAX_LIMIT,
  presentListReportsInputSchema,
  presentListReportsOutputSchema,
  presentReportListItemSchema,
  presentReportPayloadSchema,
  rpcMethodSchemas,
} from '../../src/index.js';

/** 右栏「产物 → 报告」RPC 契约（2027-01-01）：present.listReports。 */
describe('右栏产物 → 报告 RPC 契约', () => {
  it('present.listReports 进入 APP_METHODS 并注册 schema', () => {
    expect(APP_METHODS).toContain('present.listReports');
    expect(rpcMethodSchemas['present.listReports']).toBeDefined();
    expect(PRESENT_REPORTS_DEFAULT_LIMIT).toBe(30);
    expect(PRESENT_REPORTS_DEFAULT_LIMIT).toBeLessThanOrEqual(PRESENT_REPORTS_MAX_LIMIT);
  });

  it('输入校验：botId 必填、limit 1..上限、before 游标需带 messageId', () => {
    expect(presentListReportsInputSchema.safeParse({ botId: 'bot_1' }).success).toBe(true);
    expect(presentListReportsInputSchema.safeParse({ botId: '' }).success).toBe(false);
    expect(presentListReportsInputSchema.safeParse({ botId: 'b', limit: 1 }).success).toBe(true);
    expect(
      presentListReportsInputSchema.safeParse({ botId: 'b', limit: PRESENT_REPORTS_MAX_LIMIT })
        .success,
    ).toBe(true);
    expect(presentListReportsInputSchema.safeParse({ botId: 'b', limit: 0 }).success).toBe(false);
    expect(
      presentListReportsInputSchema.safeParse({ botId: 'b', limit: PRESENT_REPORTS_MAX_LIMIT + 1 })
        .success,
    ).toBe(false);
    expect(presentListReportsInputSchema.safeParse({ botId: 'b', limit: 1.5 }).success).toBe(false);
    expect(
      presentListReportsInputSchema.safeParse({
        botId: 'b',
        before: { createdAt: 100, messageId: 'msg_1' },
      }).success,
    ).toBe(true);
    expect(
      presentListReportsInputSchema.safeParse({ botId: 'b', before: { createdAt: 100 } }).success,
    ).toBe(false);
    expect(
      presentListReportsInputSchema.safeParse({
        botId: 'b',
        before: { createdAt: 100, messageId: '' },
      }).success,
    ).toBe(false);
  });

  it('输出：条目含来源会话与完整报告；conclusion 可缺省', () => {
    const base = {
      messageId: 'msg_1',
      messageSeq: 3,
      conversationId: 'conv_1',
      conversationTitle: '发布组',
      createdAt: 1_700_000_000_000,
      report: {
        title: '季度复盘',
        summary: '摘要',
        sections: [{ heading: '背景', body: '正文' }],
      },
    };
    expect(presentReportListItemSchema.safeParse(base).success).toBe(true);
    expect(
      presentReportListItemSchema.safeParse({
        ...base,
        report: { ...base.report, conclusion: '结论' },
      }).success,
    ).toBe(true);
    expect(
      presentListReportsOutputSchema.safeParse({ reports: [base], total: 1, hasMore: false })
        .success,
    ).toBe(true);
    expect(
      presentListReportsOutputSchema.safeParse({ reports: [], total: 0, hasMore: true }).success,
    ).toBe(true);
    // 非法：缺标题、total 为负、缺 hasMore、section 结构不对。
    expect(presentReportPayloadSchema.safeParse({ summary: 's', sections: [] }).success).toBe(
      false,
    );
    expect(
      presentListReportsOutputSchema.safeParse({ reports: [], total: -1, hasMore: false }).success,
    ).toBe(false);
    expect(presentListReportsOutputSchema.safeParse({ reports: [], total: 0 }).success).toBe(false);
    expect(
      presentReportListItemSchema.safeParse({
        ...base,
        report: { ...base.report, sections: [{ heading: 'h' }] },
      }).success,
    ).toBe(false);
  });
});
