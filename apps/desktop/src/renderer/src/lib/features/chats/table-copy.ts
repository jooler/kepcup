/**
 * 对话消息表格「复制」（CSV / TSV）的纯函数：从已渲染的表格 DOM 读表头与行文本，
 * 按 streamdown-svelte 自带复制的转义口径拼接：
 * - CSV：单元格含逗号 / 引号 / 换行时加引号，内部引号翻倍（RFC 4180）；
 * - TSV：制表符 / 回车 / 换行转成可见的 `\t` / `\r` / `\n`，不破坏列与行。
 * Markdown 格式不在这里：调用方直接用表格 token 的原始源码。
 */

export interface TableData {
  headers: string[];
  rows: string[][];
}

/** 最小 DOM 面（只用到按选择器找单元格与 textContent），便于单测用替身。 */
export interface TableCellNode {
  textContent: string | null;
}

export interface TableRowNode {
  querySelectorAll(selector: string): Iterable<TableCellNode>;
}

export interface TableNode {
  querySelectorAll(selector: string): Iterable<TableCellNode | TableRowNode>;
}

/** 从已渲染的 <table> 读表头（thead th）与正文行（tbody tr td），文本去首尾空白。 */
export function readTableData(table: TableNode | null | undefined): TableData | null {
  if (table === null || table === undefined) return null;
  const headers = Array.from(table.querySelectorAll('thead th')).map(
    (cell) => (cell as TableCellNode).textContent?.trim() ?? '',
  );
  const rows = Array.from(table.querySelectorAll('tbody tr')).map((row) =>
    Array.from((row as TableRowNode).querySelectorAll('td')).map(
      (cell) => cell.textContent?.trim() ?? '',
    ),
  );
  return { headers, rows };
}

export function escapeCsvCell(value: string): string {
  return /[",\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

export function escapeTsvCell(value: string): string {
  return value.replace(/\t/g, '\\t').replace(/\r/g, '\\r').replace(/\n/g, '\\n');
}

export function toDelimited(
  headers: readonly string[],
  rows: readonly (readonly string[])[],
  delimiter: string,
  escape: (value: string) => string,
): string {
  const lines: string[] = [];
  if (headers.length > 0) lines.push(headers.map(escape).join(delimiter));
  for (const row of rows) lines.push(row.map(escape).join(delimiter));
  return lines.join('\n');
}

/** 表格 DOM → CSV / TSV 文本；没有表格时返回 null。 */
export function tableToDelimited(
  table: TableNode | null | undefined,
  format: 'csv' | 'tsv',
): string | null {
  const data = readTableData(table);
  if (data === null) return null;
  return format === 'csv'
    ? toDelimited(data.headers, data.rows, ',', escapeCsvCell)
    : toDelimited(data.headers, data.rows, '\t', escapeTsvCell);
}
