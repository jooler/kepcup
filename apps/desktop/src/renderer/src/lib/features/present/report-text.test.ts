import { describe, expect, it } from 'vitest';
import { parseInline, parseReportBody } from './report-text';

/**
 * report 卡正文的纯文本解析：分段 / 保留单换行 / 有序无序列表 / 轻量内联
 * 标记（加粗、行内代码）；配不上对的标记按原文显示，绝不解析 HTML。
 */
describe('parseInline', () => {
  it('普通文本原样返回为单个 text token', () => {
    expect(parseInline('普通文本，无标记')).toEqual([{ type: 'text', value: '普通文本，无标记' }]);
  });

  it('识别 **粗体** 与 `行内代码`，并拆出前后文本', () => {
    expect(parseInline('前 **重点** 中 `code` 后')).toEqual([
      { type: 'text', value: '前 ' },
      { type: 'bold', value: '重点' },
      { type: 'text', value: ' 中 ' },
      { type: 'code', value: 'code' },
      { type: 'text', value: ' 后' },
    ]);
  });

  it('不配对的标记按原文显示，不吞字符', () => {
    expect(parseInline('**未闭合')).toEqual([{ type: 'text', value: '**未闭合' }]);
    expect(parseInline('`未闭合')).toEqual([{ type: 'text', value: '`未闭合' }]);
    expect(parseInline('****')).toEqual([{ type: 'text', value: '****' }]);
    expect(parseInline('``')).toEqual([{ type: 'text', value: '``' }]);
  });

  it('不把 HTML 当标记特判（尖括号原样保留）', () => {
    expect(parseInline('<script>alert(1)</script>')).toEqual([
      { type: 'text', value: '<script>alert(1)</script>' },
    ]);
  });
});

describe('parseReportBody', () => {
  it('空行分段，段内单换行保留为同一段的多个行', () => {
    const blocks = parseReportBody('第一段第一行\n第一段第二行\n\n第二段');
    expect(blocks).toEqual([
      {
        type: 'paragraph',
        lines: [
          [{ type: 'text', value: '第一段第一行' }],
          [{ type: 'text', value: '第一段第二行' }],
        ],
      },
      { type: 'paragraph', lines: [[{ type: 'text', value: '第二段' }]] },
    ]);
  });

  it('识别无序列表（- / * / • / ·）并合并连续项', () => {
    const blocks = parseReportBody('- 甲\n* 乙\n• 丙\n· 丁');
    expect(blocks).toEqual([
      {
        type: 'list',
        ordered: false,
        items: [
          [{ type: 'text', value: '甲' }],
          [{ type: 'text', value: '乙' }],
          [{ type: 'text', value: '丙' }],
          [{ type: 'text', value: '丁' }],
        ],
      },
    ]);
  });

  it('识别有序列表（1. / 1) / 1、），不把小数当列表', () => {
    const ordered = parseReportBody('1. 第一步\n2) 第二步\n3、第三步');
    expect(ordered).toEqual([
      {
        type: 'list',
        ordered: true,
        items: [
          [{ type: 'text', value: '第一步' }],
          [{ type: 'text', value: '第二步' }],
          [{ type: 'text', value: '第三步' }],
        ],
      },
    ]);
    expect(parseReportBody('1.5 倍增长')).toEqual([
      { type: 'paragraph', lines: [[{ type: 'text', value: '1.5 倍增长' }]] },
    ]);
  });

  it('列表项支持内联标记，列表前后段落与列表类型切换各自成块', () => {
    const blocks = parseReportBody('前言\n- **重点** 项\n- 普通项\n\n1. 甲\n2. 乙\n尾段');
    expect(blocks.map((block) => block.type)).toEqual(['paragraph', 'list', 'list', 'paragraph']);
    expect(blocks[1]).toEqual({
      type: 'list',
      ordered: false,
      items: [
        [
          { type: 'bold', value: '重点' },
          { type: 'text', value: ' 项' },
        ],
        [{ type: 'text', value: '普通项' }],
      ],
    });
    expect(blocks[2]).toMatchObject({ type: 'list', ordered: true });
  });

  it('空正文、全空白行与 CRLF 换行都不产生空块', () => {
    expect(parseReportBody('')).toEqual([]);
    expect(parseReportBody('\n\n  \n')).toEqual([]);
    expect(parseReportBody('甲\r\n乙')).toEqual([
      {
        type: 'paragraph',
        lines: [[{ type: 'text', value: '甲' }], [{ type: 'text', value: '乙' }]],
      },
    ]);
  });
});
