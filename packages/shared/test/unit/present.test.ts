import { describe, expect, it } from 'vitest';

import {
  PRESENT_CONTEXT_MAX_CHARS,
  PRESENT_DATA_MAX_BYTES,
  presentContextText,
  presentFullText,
  validatePresent,
} from '../../src/domain/present.js';

/** 声明式展示卡（D87 P4 L1）：每种 kind 的最小 schema、可行动的报错、体积上限、紧凑回放。 */
describe('present', () => {
  it('accepts a minimal valid payload for every kind', () => {
    const samples: Array<[string, unknown]> = [
      [
        'table',
        {
          columns: ['名称', '金额'],
          rows: [
            ['午餐', 32],
            ['打车', null],
          ],
        },
      ],
      [
        'bar',
        { categories: ['一月', '二月'], series: [{ name: '支出', values: [10, 20] }], unit: '元' },
      ],
      ['line', { categories: ['a', 'b', 'c'], series: [{ name: 's', values: [1, 2, 3] }] }],
      [
        'pie',
        {
          slices: [
            { label: '餐饮', value: 3 },
            { label: '交通', value: 1 },
          ],
        },
      ],
      ['kpi', { items: [{ label: '收入', value: 1200, unit: '元', change: -5 }] }],
      [
        'steps',
        {
          steps: [
            { title: '下单', status: 'done' },
            { title: '发货', status: 'current' },
          ],
        },
      ],
      ['timeline', { events: [{ time: '10:00', title: '开会' }] }],
      [
        'compare',
        { options: ['A', 'B'], criteria: [{ name: '价格', values: [10, 12] }], recommended: 'A' },
      ],
      [
        'report',
        {
          summary: '已完成三份文件的翻译',
          sections: [{ heading: '做了什么', body: '逐份翻译并校对\n输出到 output/' }],
          conclusion: '可以继续下一批',
        },
      ],
    ];
    for (const [kind, data] of samples) {
      expect(validatePresent(kind, data)).toMatchObject({ ok: true, kind });
    }
  });

  it('rejects with an actionable message naming the field', () => {
    expect(validatePresent('radar', {})).toMatchObject({ ok: false });
    const mismatch = validatePresent('bar', {
      categories: ['a', 'b'],
      series: [{ name: 's', values: [1] }],
    });
    expect(mismatch.ok).toBe(false);
    if (!mismatch.ok) expect(mismatch.message).toContain('categories 的数量');
    const ragged = validatePresent('table', { columns: ['a', 'b'], rows: [['x']] });
    if (!ragged.ok) expect(ragged.message).toContain('data.rows');
    const badRecommend = validatePresent('compare', {
      options: ['A', 'B'],
      criteria: [{ name: 'x', values: [1, 2] }],
      recommended: 'C',
    });
    expect(badRecommend.ok).toBe(false);
    expect(validatePresent('pie', { slices: [{ label: 'x', value: -1 }] }).ok).toBe(false);
    expect(validatePresent('table', { columns: ['a'], rows: [['x']], extra: 1 }).ok).toBe(false);
    // report：缺 sections、未知字段、超长 body 都要报可行动的错
    expect(validatePresent('report', { summary: '只有摘要' }).ok).toBe(false);
    expect(validatePresent('report', { summary: 's', sections: [], extra: 1 }).ok).toBe(false);
    const longBody = validatePresent('report', {
      summary: 's',
      sections: [{ heading: 'h', body: 'x'.repeat(2_001) }],
    });
    expect(longBody.ok).toBe(false);
    if (!longBody.ok) expect(longBody.message).toContain('data.sections');
  });

  it('caps the data size', () => {
    const rows = Array.from({ length: 400 }, () => ['x'.repeat(200)]);
    const result = validatePresent('table', { columns: ['a'], rows });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toContain(String(PRESENT_DATA_MAX_BYTES));
  });

  it('replays compactly and truncates', () => {
    expect(
      presentContextText({
        kind: 'bar',
        title: '月度支出',
        data: {
          categories: ['一月', '二月'],
          series: [{ name: '支出', values: [10, 20] }],
          unit: '元',
        },
      }),
    ).toBe('[展示卡·bar] 月度支出\n支出：一月=10元，二月=20元');
    expect(
      presentContextText({
        kind: 'report',
        title: '翻译任务报告',
        data: {
          summary: '已完成三份文件的翻译',
          sections: [{ heading: '做了什么', body: '逐份翻译并校对' }],
          conclusion: '可以继续下一批',
        },
      }),
    ).toBe(
      '[展示卡·report] 翻译任务报告\n已完成三份文件的翻译\n做了什么：逐份翻译并校对\n结论：可以继续下一批',
    );
    const big = presentContextText({
      kind: 'table',
      title: '',
      data: { columns: ['a'], rows: Array.from({ length: 300 }, (_, i) => [`第 ${i} 行的内容`]) },
    });
    expect(big.length).toBeLessThanOrEqual(PRESENT_CONTEXT_MAX_CHARS);
    expect(big.endsWith('（已截断）')).toBe(true);
    expect(presentContextText({ kind: 'kpi', title: '', data: { items: 'nope' } })).toContain(
      '数据已损坏',
    );
  });

  it('replays in full for message tools while the context cut stays intact', () => {
    // report schema 限 sections ≤10：用 10 节长文把全文撑过 1200 字截断线。
    const sections = Array.from({ length: 10 }, (_, i) => ({
      heading: `第 ${i + 1} 节`,
      body: `第 ${i + 1} 节的正文内容，写足一些字数以撑过上下文截断上限。${'内容填充。'.repeat(40)}`,
    }));
    const card = {
      kind: 'report' as const,
      title: '超长报告',
      data: { summary: '总结要点', sections, conclusion: '结论放在最后一段' },
    };
    // 消息工具（get_messages_around / search_messages，D75 §2.4.5）取全文：所有 section
    // 都在，尾部不缺，无截断标记。
    const full = presentFullText(card);
    expect(full.length).toBeGreaterThan(PRESENT_CONTEXT_MAX_CHARS);
    expect(full).toContain('第 1 节的正文内容');
    expect(full).toContain('第 10 节的正文内容');
    expect(full).toContain('结论放在最后一段');
    expect(full).not.toContain('（已截断）');
    // 上下文回放（设计 32 §12.1 预算保护）不受影响：仍截到 1200 带标记。
    const compact = presentContextText(card);
    expect(compact.length).toBeLessThanOrEqual(PRESENT_CONTEXT_MAX_CHARS);
    expect(compact.endsWith('（已截断）')).toBe(true);
    expect(compact).not.toContain('第 10 节的正文内容');
  });
});
