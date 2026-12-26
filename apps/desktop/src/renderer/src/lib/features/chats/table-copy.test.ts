import { describe, expect, it } from 'vitest';
import {
  escapeCsvCell,
  escapeTsvCell,
  readTableData,
  tableToDelimited,
  toDelimited,
  type TableNode,
} from './table-copy';

/** 极简 DOM 替身：querySelectorAll 按选择器返回带 textContent 的单元格 / 行。 */
function fakeTable(data: { headers: string[]; rows: string[][] }): TableNode {
  const cells = (values: string[]): Array<{ textContent: string | null }> =>
    values.map((textContent) => ({ textContent }));
  const rows = data.rows.map((row) => ({
    querySelectorAll(selector: string): Iterable<{ textContent: string | null }> {
      return selector === 'td' ? cells(row) : [];
    },
  }));
  return {
    querySelectorAll(selector: string): Iterable<unknown> {
      if (selector === 'thead th') return cells(data.headers);
      if (selector === 'tbody tr') return rows;
      return [];
    },
  } as TableNode;
}

describe('escapeCsvCell', () => {
  it('普通文本原样输出', () => {
    expect(escapeCsvCell('苹果')).toBe('苹果');
    expect(escapeCsvCell(' 3 ')).toBe(' 3 ');
  });

  it('含逗号 / 换行 / 引号的单元格加引号，内部引号翻倍', () => {
    expect(escapeCsvCell('a,b')).toBe('"a,b"');
    expect(escapeCsvCell('第一行\n第二行')).toBe('"第一行\n第二行"');
    expect(escapeCsvCell('他说"好"')).toBe('"他说""好"""');
    expect(escapeCsvCell('a,"b"')).toBe('"a,""b"""');
  });
});

describe('escapeTsvCell', () => {
  it('制表符 / 回车 / 换行转成可见转义，不破坏列与行', () => {
    expect(escapeTsvCell('普通')).toBe('普通');
    expect(escapeTsvCell('a\tb')).toBe('a\\tb');
    expect(escapeTsvCell('a\nb')).toBe('a\\nb');
    expect(escapeTsvCell('a\r\nb')).toBe('a\\r\\nb');
  });
});

describe('toDelimited', () => {
  it('有表头时先输出表头行，再逐行拼接', () => {
    expect(
      toDelimited(
        ['名称', '数量'],
        [
          ['苹果', '3'],
          ['香蕉', '5'],
        ],
        ',',
        escapeCsvCell,
      ),
    ).toBe('名称,数量\n苹果,3\n香蕉,5');
  });

  it('没有表头时不输出表头行；TSV 用制表符分隔', () => {
    expect(toDelimited([], [['a', 'b']], '\t', escapeTsvCell)).toBe('a\tb');
  });

  it('空数据返回空字符串', () => {
    expect(toDelimited([], [], ',', escapeCsvCell)).toBe('');
  });
});

describe('readTableData', () => {
  it('从表格 DOM 读表头（thead th）与正文行（tbody tr td），文本去首尾空白', () => {
    const table = fakeTable({
      headers: [' 名称 ', '数量'],
      rows: [
        ['苹果', ' 3 '],
        ['香蕉', '5'],
      ],
    });
    expect(readTableData(table)).toEqual({
      headers: ['名称', '数量'],
      rows: [
        ['苹果', '3'],
        ['香蕉', '5'],
      ],
    });
  });

  it('没有表格元素时返回 null', () => {
    expect(readTableData(null)).toBeNull();
    expect(readTableData(undefined)).toBeNull();
  });
});

describe('tableToDelimited', () => {
  const table = fakeTable({
    headers: ['名称', '备注'],
    rows: [
      ['苹果', '红,甜'],
      ['香蕉', '第一行\n第二行'],
    ],
  });

  it('csv：按 CSV 口径转义（逗号 / 换行加引号）', () => {
    expect(tableToDelimited(table, 'csv')).toBe('名称,备注\n苹果,"红,甜"\n香蕉,"第一行\n第二行"');
  });

  it('tsv：按 TSV 口径转义（制表符 / 换行转成可见转义）', () => {
    expect(tableToDelimited(table, 'tsv')).toBe('名称\t备注\n苹果\t红,甜\n香蕉\t第一行\\n第二行');
  });

  it('没有表格时返回 null', () => {
    expect(tableToDelimited(null, 'csv')).toBeNull();
  });
});
