/**
 * report 卡正文的轻量文本解析（纯函数，无 DOM / Svelte 依赖）。
 *
 * Bot 给的 sections.body / conclusion 是纯文本，不保证是 Markdown，也绝不能当
 * HTML 注入。这里按约定识别最小语法子集：
 * - 空行分段，段内单换行保留为独立行（渲染为换行）；
 * - 无序列表：`- ` / `* ` / `• ` / `· ` 开头；有序列表：`1. ` / `1) ` / `1、` 开头；
 * - 内联 `**粗体**` 与 `` `行内代码` ``；配不上对的标记按原文显示。
 */
export type InlineToken =
  | { type: 'text'; value: string }
  | { type: 'bold'; value: string }
  | { type: 'code'; value: string };

export type ReportBlock =
  | { type: 'paragraph'; lines: InlineToken[][] }
  | { type: 'list'; ordered: boolean; items: InlineToken[][] };

const UNORDERED_ITEM = /^\s*[-*•·]\s+(.*)$/;
const ORDERED_ITEM = /^\s*(\d+)(?:[.)]\s+|、\s*)(.*)$/;

/** 解析一段纯文本里的轻量内联标记；不配对时原样保留。 */
export function parseInline(text: string): InlineToken[] {
  const tokens: InlineToken[] = [];
  let buffer = '';
  const flush = (): void => {
    if (buffer !== '') {
      tokens.push({ type: 'text', value: buffer });
      buffer = '';
    }
  };

  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '`') {
      const end = text.indexOf('`', i + 1);
      if (end > i + 1) {
        flush();
        tokens.push({ type: 'code', value: text.slice(i + 1, end) });
        i = end + 1;
        continue;
      }
    } else if (ch === '*' && text[i + 1] === '*') {
      const end = text.indexOf('**', i + 2);
      if (end > i + 2) {
        flush();
        tokens.push({ type: 'bold', value: text.slice(i + 2, end) });
        i = end + 2;
        continue;
      }
    }
    buffer += ch;
    i += 1;
  }
  flush();
  return tokens;
}

/** 把纯文本正文解析成段落与列表块，保留段内单换行。 */
export function parseReportBody(body: string): ReportBlock[] {
  const lines = body.replace(/\r\n?/g, '\n').split('\n');
  const blocks: ReportBlock[] = [];
  let paragraph: string[] | null = null;
  let list: { ordered: boolean; items: string[] } | null = null;

  const flushParagraph = (): void => {
    if (paragraph !== null && paragraph.length > 0) {
      blocks.push({ type: 'paragraph', lines: paragraph.map(parseInline) });
    }
    paragraph = null;
  };
  const flushList = (): void => {
    if (list !== null && list.items.length > 0) {
      blocks.push({ type: 'list', ordered: list.ordered, items: list.items.map(parseInline) });
    }
    list = null;
  };

  for (const rawLine of lines) {
    const line = rawLine.replace(/\s+$/, '');
    if (line.trim() === '') {
      flushParagraph();
      flushList();
      continue;
    }

    const unordered = UNORDERED_ITEM.exec(line);
    if (unordered !== null) {
      flushParagraph();
      if (list === null || list.ordered) {
        flushList();
        list = { ordered: false, items: [] };
      }
      list.items.push(unordered[1] ?? '');
      continue;
    }

    const ordered = ORDERED_ITEM.exec(line);
    if (ordered !== null) {
      flushParagraph();
      if (list === null || !list.ordered) {
        flushList();
        list = { ordered: true, items: [] };
      }
      list.items.push(ordered[2] ?? '');
      continue;
    }

    flushList();
    if (paragraph === null) paragraph = [];
    paragraph.push(line.trim());
  }
  flushParagraph();
  flushList();
  return blocks;
}
