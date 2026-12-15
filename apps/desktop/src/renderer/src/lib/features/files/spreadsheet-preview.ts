import * as XLSX from 'xlsx';
import { checkZipSafety, OfficeLimitError } from './zip-safety';

export const MAX_SHEETS = 20;
export const MAX_SHEET_ROWS = 500;
export const MAX_SHEET_COLUMNS = 100;

const DEFAULT_COLUMN_WIDTH_PX = 120;
const MIN_COLUMN_WIDTH_PX = 64;
const MAX_COLUMN_WIDTH_PX = 420;

export interface SheetCellView {
  text: string;
  rowSpan: number;
  colSpan: number;
  /** 被合并单元格覆盖（不渲染 td，由左上角 cell 的 rowSpan/colSpan 占位）。 */
  covered: boolean;
  isHeader: boolean;
}

export interface SheetView {
  name: string;
  rows: SheetCellView[][];
  columnWidthsPx: number[];
  displayedRows: number;
  displayedColumns: number;
  totalRows: number;
  totalColumns: number;
  truncatedRows: boolean;
  truncatedColumns: boolean;
  empty: boolean;
}

export interface SpreadsheetWorkbookView {
  sheets: SheetView[];
  totalSheets: number;
  truncatedSheets: boolean;
}

interface CellRange {
  s: { r: number; c: number };
  e: { r: number; c: number };
}

function columnLettersToIndex(letters: string): number {
  let value = 0;
  const upper = letters.toUpperCase();
  for (let i = 0; i < upper.length; i += 1) {
    value = value * 26 + (upper.charCodeAt(i) - 64);
  }
  return value - 1;
}

export function parseRangeRef(ref: string | undefined): CellRange | null {
  if (typeof ref !== 'string') return null;
  const match = /^\s*\$?([A-Za-z]+)\$?(\d+)(?::\$?([A-Za-z]+)\$?(\d+))?\s*$/.exec(ref);
  if (match === null) return null;
  const startCol = columnLettersToIndex(match[1] ?? '');
  const startRow = Number.parseInt(match[2] ?? '', 10) - 1;
  const endCol = match[3] === undefined ? startCol : columnLettersToIndex(match[3]);
  const endRow = match[4] === undefined ? startRow : Number.parseInt(match[4], 10) - 1;
  if (
    !Number.isFinite(startCol) ||
    !Number.isFinite(startRow) ||
    !Number.isFinite(endCol) ||
    !Number.isFinite(endRow) ||
    startCol < 0 ||
    startRow < 0 ||
    endCol < startCol ||
    endRow < startRow
  ) {
    return null;
  }
  return { s: { r: startRow, c: startCol }, e: { r: endRow, c: endCol } };
}

function sheetDimensions(sheet: XLSX.WorkSheet): { rows: number; cols: number } {
  const ref = typeof sheet['!ref'] === 'string' ? sheet['!ref'] : undefined;
  const parsed = parseRangeRef(ref);
  if (parsed !== null) {
    return { rows: parsed.e.r + 1, cols: parsed.e.c + 1 };
  }
  let maxRow = -1;
  let maxCol = -1;
  for (const key of Object.keys(sheet)) {
    if (key.startsWith('!')) continue;
    try {
      const cell = XLSX.utils.decode_cell(key);
      if (Number.isFinite(cell.r) && Number.isFinite(cell.c)) {
        if (cell.r > maxRow) maxRow = cell.r;
        if (cell.c > maxCol) maxCol = cell.c;
      }
    } catch {
      // 非单元格键忽略。
    }
  }
  return { rows: maxRow + 1, cols: maxCol + 1 };
}

function textOfCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return String(value);
}

function columnWidthOf(col: unknown): number {
  if (col === null || typeof col !== 'object') return DEFAULT_COLUMN_WIDTH_PX;
  const record = col as { wpx?: unknown; wch?: unknown; width?: unknown };
  let px = DEFAULT_COLUMN_WIDTH_PX;
  if (typeof record.wpx === 'number' && Number.isFinite(record.wpx) && record.wpx > 0) {
    px = record.wpx;
  } else if (typeof record.wch === 'number' && Number.isFinite(record.wch) && record.wch > 0) {
    px = record.wch * 8 + 12;
  } else if (
    typeof record.width === 'number' &&
    Number.isFinite(record.width) &&
    record.width > 0
  ) {
    px = record.width * 8 + 12;
  }
  return Math.min(MAX_COLUMN_WIDTH_PX, Math.max(MIN_COLUMN_WIDTH_PX, Math.round(px)));
}

function emptySheetView(name: string): SheetView {
  return {
    name,
    rows: [],
    columnWidthsPx: [],
    displayedRows: 0,
    displayedColumns: 0,
    totalRows: 0,
    totalColumns: 0,
    truncatedRows: false,
    truncatedColumns: false,
    empty: true,
  };
}

export function buildSheetView(name: string, sheet: XLSX.WorkSheet): SheetView {
  const { rows: totalRows, cols: totalColumns } = sheetDimensions(sheet);
  if (totalRows === 0 || totalColumns === 0) return emptySheetView(name);

  const displayedRows = Math.min(totalRows, MAX_SHEET_ROWS);
  const displayedColumns = Math.min(totalColumns, MAX_SHEET_COLUMNS);
  const rawRows = XLSX.utils.sheet_to_json<unknown[]>(sheet, {
    header: 1,
    raw: false,
    defval: '',
    blankrows: true,
    range: {
      s: { r: 0, c: 0 },
      e: { r: displayedRows - 1, c: displayedColumns - 1 },
    },
  } as XLSX.Sheet2JSONOpts);

  const rows: SheetCellView[][] = [];
  for (let r = 0; r < displayedRows; r += 1) {
    const source = rawRows[r] ?? [];
    const row: SheetCellView[] = [];
    for (let c = 0; c < displayedColumns; c += 1) {
      row.push({
        text: textOfCell(source[c]),
        rowSpan: 1,
        colSpan: 1,
        covered: false,
        isHeader: r === 0,
      });
    }
    rows.push(row);
  }

  const merges = Array.isArray(sheet['!merges']) ? sheet['!merges'] : [];
  for (const merge of merges) {
    const start = merge?.s;
    const end = merge?.e;
    if (start === undefined || end === undefined) continue;
    const sr = Math.trunc(start.r);
    const sc = Math.trunc(start.c);
    const er = Math.trunc(end.r);
    const ec = Math.trunc(end.c);
    if (![sr, sc, er, ec].every(Number.isFinite)) continue;
    if (sr < 0 || sc < 0 || sr >= displayedRows || sc >= displayedColumns) continue;
    const clampedEndRow = Math.min(er, displayedRows - 1);
    const clampedEndCol = Math.min(ec, displayedColumns - 1);
    if (clampedEndRow < sr || clampedEndCol < sc) continue;
    const rowSpan = clampedEndRow - sr + 1;
    const colSpan = clampedEndCol - sc + 1;
    if (rowSpan <= 1 && colSpan <= 1) continue;
    const origin = rows[sr]?.[sc];
    if (origin === undefined || origin.covered) continue;
    origin.rowSpan = rowSpan;
    origin.colSpan = colSpan;
    for (let r = sr; r <= clampedEndRow; r += 1) {
      for (let c = sc; c <= clampedEndCol; c += 1) {
        if (r === sr && c === sc) continue;
        const cell = rows[r]?.[c];
        if (cell !== undefined) cell.covered = true;
      }
    }
  }

  const cols = Array.isArray(sheet['!cols']) ? sheet['!cols'] : [];
  const columnWidthsPx = Array.from({ length: displayedColumns }, (_, c) => columnWidthOf(cols[c]));

  return {
    name,
    rows,
    columnWidthsPx,
    displayedRows,
    displayedColumns,
    totalRows,
    totalColumns,
    truncatedRows: totalRows > MAX_SHEET_ROWS,
    truncatedColumns: totalColumns > MAX_SHEET_COLUMNS,
    empty: false,
  };
}

function viewsFromWorkbook(workbook: XLSX.WorkBook): SpreadsheetWorkbookView {
  const names = workbook.SheetNames;
  const shown = names.slice(0, MAX_SHEETS);
  const sheets = shown.map((name) => {
    const sheet = workbook.Sheets[name];
    return buildSheetView(name, sheet ?? ({} as XLSX.WorkSheet));
  });
  return {
    sheets,
    totalSheets: names.length,
    truncatedSheets: names.length > MAX_SHEETS,
  };
}

/** xlsx / xls / ods：SheetJS 解析后转表格视图模型（合并单元格、列宽、截断信息）。 */
export function buildSpreadsheetWorkbookView(bytes: Uint8Array): SpreadsheetWorkbookView {
  const safety = checkZipSafety(bytes);
  if (!safety.ok) throw new OfficeLimitError(safety.reason);
  const workbook = XLSX.read(bytes, { type: 'array', cellStyles: true });
  return viewsFromWorkbook(workbook);
}

/** CSV：SheetJS 解析成真正的表格（引号 / 分隔符 / BOM 由解析器处理）。 */
export function buildCsvWorkbookView(text: string): SpreadsheetWorkbookView {
  const workbook = XLSX.read(text, { type: 'string', raw: true });
  return viewsFromWorkbook(workbook);
}
