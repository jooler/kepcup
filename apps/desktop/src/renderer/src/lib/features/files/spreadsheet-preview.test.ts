import * as XLSX from 'xlsx';
import { describe, expect, it } from 'vitest';
import {
  buildCsvWorkbookView,
  buildSheetView,
  buildSpreadsheetWorkbookView,
  MAX_SHEET_COLUMNS,
  MAX_SHEET_ROWS,
  MAX_SHEETS,
  parseRangeRef,
} from './spreadsheet-preview';

describe('parseRangeRef', () => {
  it('解析单格与区域，支持大小写与绝对引用', () => {
    expect(parseRangeRef('B3')).toEqual({ s: { r: 2, c: 1 }, e: { r: 2, c: 1 } });
    expect(parseRangeRef('$A$1:$C$10')).toEqual({ s: { r: 0, c: 0 }, e: { r: 9, c: 2 } });
    expect(parseRangeRef('AA2')).toEqual({ s: { r: 1, c: 26 }, e: { r: 1, c: 26 } });
    expect(parseRangeRef('bad')).toBeNull();
    expect(parseRangeRef('C3:A1')).toBeNull();
    expect(parseRangeRef(undefined)).toBeNull();
  });
});

describe('buildSheetView', () => {
  it('合并单元格转为 rowSpan / colspan 并标记 covered', () => {
    const sheet = XLSX.utils.aoa_to_sheet([
      ['Title', '', 'Total'],
      ['a', 'b', 'c'],
    ]);
    sheet['!merges'] = [{ s: { r: 0, c: 0 }, e: { r: 0, c: 1 } }];
    const view = buildSheetView('S1', sheet);
    expect(view.totalRows).toBe(2);
    expect(view.totalColumns).toBe(3);
    expect(view.rows[0]?.[0]).toMatchObject({
      text: 'Title',
      rowSpan: 1,
      colSpan: 2,
      covered: false,
      isHeader: true,
    });
    expect(view.rows[0]?.[1]?.covered).toBe(true);
    expect(view.rows[0]?.[2]).toMatchObject({ text: 'Total', rowSpan: 1, colSpan: 1 });
    expect(view.rows[1]?.[0]).toMatchObject({ text: 'a', isHeader: false });
    expect(view.empty).toBe(false);
  });

  it('列宽取 !cols 并夹到有界范围', () => {
    const sheet = XLSX.utils.aoa_to_sheet([['a', 'b', 'c', 'd']]);
    sheet['!cols'] = [{ wch: 10 }, { wpx: 300 }, { wch: 200 }, {}];
    const view = buildSheetView('S1', sheet);
    expect(view.columnWidthsPx).toEqual([92, 300, 420, 120]);
  });

  it('超过行 / 列上限时截断并记录总数与截断标记', () => {
    const sheet = XLSX.utils.aoa_to_sheet([['a', 'b']]);
    sheet['!ref'] =
      `A1:${XLSX.utils.encode_cell({ r: MAX_SHEET_ROWS + 1, c: MAX_SHEET_COLUMNS + 1 })}`;
    // 跨截断边界的合并按显示范围裁剪；完全在显示范围外的合并不生效。
    sheet['!merges'] = [
      {
        s: { r: MAX_SHEET_ROWS - 2, c: MAX_SHEET_COLUMNS - 2 },
        e: { r: MAX_SHEET_ROWS + 1, c: MAX_SHEET_COLUMNS + 1 },
      },
      { s: { r: MAX_SHEET_ROWS + 1, c: 0 }, e: { r: MAX_SHEET_ROWS + 2, c: 1 } },
    ];
    const view = buildSheetView('Big', sheet);
    expect(view.totalRows).toBe(MAX_SHEET_ROWS + 2);
    expect(view.totalColumns).toBe(MAX_SHEET_COLUMNS + 2);
    expect(view.displayedRows).toBe(MAX_SHEET_ROWS);
    expect(view.displayedColumns).toBe(MAX_SHEET_COLUMNS);
    expect(view.truncatedRows).toBe(true);
    expect(view.truncatedColumns).toBe(true);
    expect(view.rows).toHaveLength(MAX_SHEET_ROWS);
    expect(view.rows[0]).toHaveLength(MAX_SHEET_COLUMNS);
    const origin = view.rows[MAX_SHEET_ROWS - 2]?.[MAX_SHEET_COLUMNS - 2];
    expect(origin?.rowSpan).toBe(2);
    expect(origin?.colSpan).toBe(2);
    expect(view.rows[MAX_SHEET_ROWS - 1]?.[MAX_SHEET_COLUMNS - 1]?.covered).toBe(true);
  });

  it('空工作表返回 empty 视图', () => {
    const view = buildSheetView('Empty', {});
    expect(view.empty).toBe(true);
    expect(view.rows).toEqual([]);
    expect(view.columnWidthsPx).toEqual([]);
  });
});

describe('buildCsvWorkbookView', () => {
  it('CSV 解析为真正表格：引号、逗号、空行与保留前导零', () => {
    const view = buildCsvWorkbookView('name,qty\n"Apple, Inc",001\n\nPear,2\n');
    expect(view.totalSheets).toBe(1);
    const sheet = view.sheets[0];
    expect(sheet?.rows[0]?.map((cell) => cell.text)).toEqual(['name', 'qty']);
    expect(sheet?.rows[1]?.map((cell) => cell.text)).toEqual(['Apple, Inc', '001']);
    expect(sheet?.rows[2]?.map((cell) => cell.text)).toEqual(['', '']);
    expect(sheet?.rows[3]?.map((cell) => cell.text)).toEqual(['Pear', '2']);
  });
});

describe('buildSpreadsheetWorkbookView', () => {
  it('读取 xlsx 的合并单元格与列宽', async () => {
    const sheet = XLSX.utils.aoa_to_sheet([
      ['A', 'B', 'C'],
      [1, 2, 3],
    ]);
    sheet['!merges'] = [{ s: { r: 0, c: 0 }, e: { r: 1, c: 0 } }];
    sheet['!cols'] = [{ wpx: 200 }, { wpx: 80 }, { wpx: 240 }];
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, sheet, 'Data');
    const bytes = new Uint8Array(
      XLSX.write(workbook, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer,
    );
    const view = buildSpreadsheetWorkbookView(bytes);
    expect(view.totalSheets).toBe(1);
    expect(view.sheets[0]?.name).toBe('Data');
    expect(view.sheets[0]?.rows[0]?.[0]?.rowSpan).toBe(2);
    expect(view.sheets[0]?.rows[1]?.[0]?.covered).toBe(true);
    expect(view.sheets[0]?.columnWidthsPx[0]).toBeGreaterThan(120);
  });

  it('工作表数量超限时截断并记录总数', () => {
    const workbook = XLSX.utils.book_new();
    for (let i = 0; i < MAX_SHEETS + 2; i += 1) {
      XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([[i]]), `S${i}`);
    }
    const bytes = new Uint8Array(
      XLSX.write(workbook, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer,
    );
    const view = buildSpreadsheetWorkbookView(bytes);
    expect(view.sheets).toHaveLength(MAX_SHEETS);
    expect(view.totalSheets).toBe(MAX_SHEETS + 2);
    expect(view.truncatedSheets).toBe(true);
  });
});
