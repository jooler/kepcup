/**
 * 渲染前禁用 setext 标题语法（`文字\n---` / `文字\n===`）。
 *
 * 用户消息里「一段正文 + 下一行单独一行 `---`」，本意通常是一条分隔线；但消息
 * 气泡走 CommonMark（streamdown → marked 的 `lheading` 规则），会把 `---` 上方
 * 那行（或多行）段落解析成 setext 标题：`---` 是二级标题、`===` 是一级标题，
 * 于是整段正文变成巨型标题。
 *
 * 这里只在**渲染层**做一层文本预处理（发送与落库的原文不动）：在 setext 下划线
 * 行前补一个空行，把它从「标题下划线」降级为普通块——
 * - `文字\n---` → `文字\n\n---`：段落 + 分隔线（hr）；
 * - `文字\n===` → `文字\n\n===`：段落 + 普通文本 `===`（`===` 本身不是分隔线）。
 *
 * 只拦截真正会被 marked 当成 setext 标题的行，按块级状态扫描（单次遍历）：
 * - 围栏代码块（``` / ~~~）按围栏字符、长度与所在引用/列表容器跟踪，容器结束即
 *   关闭；行内三反引号（`` ```inline``` ``，信息串含反引号）不算围栏开启；列表项
 *   里缩进不足的行按 marked 列表项口径处理（空行后或新块起始行才结束，其余是
 *   惰性续行，仍属代码内容）；
 * - 块级数学 `$$` 成对出现时才按数学块跳过（闭合 `$$` 须在行尾，对齐 marked-math，
 *   不限制 `$$` 前的字符，`> $$` 同样闭合；列表最后一项的闭合行尾随空白会被
 *   markedList 的 `trimEnd()` 抹掉；引用块首层内的 `$$` 不算数学块），未闭合的
 *   不吞后续内容；
 * - HTML 块（注释 / 声明 / script 等原始块 / 块级标签 / 独占一行的完整标签）
 *   内部不处理，行首内联标签（`<span>…</span>`、`<kbd>…`）仍按段落处理；
 * - 表格表头行 + 合法分隔行（含单列表格 `| 列 |\n---`）里的 `---` 是表格分隔行；
 * - 表格分隔行（`|---|---|`）、ATX 标题（`# 标题`）、单独的 `---` / `***`、
 *   列表后紧跟的未缩进 `---`（marked 本就把它们当 hr）都原样保留；
 * - 支持引用块内（`> 文字\n> ---` → 补一行 `>` 空行）与列表项内缩进的
 *   下划线（含深层缩进：`- 文字\n    ---` → 补一个空行，变成段落 + hr）；
 *
 * 已知行为（流式）：前缀 `常规文字\n` → `常规文字\n-` 会先输出 `\-`，下一 tick
 * 补成 `--` / `---` 时字符会变一次；过程中不会生成标题，也不改写代码块。
 *
 * 不写成 marked 扩展：streamdown 自带的 alert/blockquote 扩展会把子块用「只取
 * 第一个 token」的方式重新 lex，扩展吐出的多个 token 会被吞掉；预处理放在
 * streamdown 之前，所有渲染入口（消息气泡、提问卡、Wiki、任务详情等）统一生效。
 */

/** 行首引用块前缀（支持嵌套 `> > `），capture 前缀便于回填空行。 */
const QUOTE_PREFIX = /^(?: {0,3}>[ \t]?)*/;

/** setext 下划线：`=` 或 `-` 若干，两侧最多 3 个前导空格、行尾可带空白。 */
const SETEXT_UNDERLINE = /^ {0,3}(?:=+|-+)[ \t]*$/;

/** 分隔线行（`---` / `___` / `***`，允许行内空格）；不是列表项。 */
const HR_LINE = /^ {0,3}(?:(?:-[ \t]*){3,}|(?:_[ \t]*){3,}|(?:\*[ \t]*){3,})$/;

/**
 * 转义后的单横线行（上一轮预处理把 `-` setext 下划线改成的 `\-`）；
 * 与原始的 `-` 一样按块起始处理，保证二次预处理幂等。
 */
const ESCAPED_DASH_LINE = /^ {0,3}\\-[ \t]*$/;

/**
 * 列表标记的罗马数字片段（沿用 streamdown markedList 的 `romanUpper` / `romanLower`，
 * 覆盖多字母罗马数字 `II.` / `iv.` / `iii)` 等；注意它们与 marked 一样不含 `D`/`M`）。
 */
const ROMAN_UPPER = 'C|XC|L?X{0,3}(?:IX|IV|V?I{0,3})';
const ROMAN_LOWER = 'c|xc|l?x{0,3}(?:ix|iv|v?i{0,3})';

/** 有序列表标记正文（数字 / 单字母 / 罗马数字），对齐 markedList 的 `bulletPattern`。 */
const ORDERED_BULLET_BODY = `\\d{1,9}|[a-zA-Z]|${ROMAN_UPPER}|${ROMAN_LOWER}`;

/** 列表项行：capture 缩进、标记（无序 / 数字 / 单字母 / 罗马数字）、标记后空白与正文。 */
const LIST_MARKER = new RegExp(`^( {0,3})([*+-]|(?:${ORDERED_BULLET_BODY})[.)])([ \\t]+)(.*)$`);

/** 行首有序列表标记（后接空白或行尾）：capture 标记正文与标点。 */
const ORDERED_MARKER_AT_START = new RegExp(`^(${ORDERED_BULLET_BODY})([.)])(?:[ \\t]|$)`);

/** 罗马数字正文全串判定（按 markedList 的识别顺序：罗马数字优先于单字母）。 */
const ROMAN_UPPER_FULL = new RegExp(`^(?:${ROMAN_UPPER})$`);
const ROMAN_LOWER_FULL = new RegExp(`^(?:${ROMAN_LOWER})$`);

/** 围栏代码块起始（去掉列表标记后的行）：capture 前导空格、围栏串与信息串。 */
const FENCE_OPEN_TAIL = /^( {0,3})(`{3,}|~{3,})(.*)$/;

/** 围栏代码块闭合：只含同种围栏字符（长度 ≥ 开启串）。 */
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;

/** 不会构成段落正文的行（marked `lheading` 的前导排除项同一口径）。 */
const NON_PARAGRAPH_START =
  /^(?: {4,}|\t| {0,3}(?:#{1,6}(?=[ \t]|$)|`{3,}|~{3,}|(?:[-_*][ \t]*){3,}$|(?:[*+-]|\d{1,9}[.)])(?:[ \t]|$)|\[[^\]]+\]:))/;

/** 表格分隔行（marked-table：允许首尾可选管道、对齐冒号与 `-`）。 */
const TABLE_DELIMITER = /^ {0,3}(?:\| *)?(:?-+:? *(?:\| *:?-+:? *)*)(?:\| *)?$/;

/** HTML 块级标签（CommonMark 6 类标签集合）。 */
const HTML_BLOCK_TAGS = new Set([
  'address',
  'article',
  'aside',
  'base',
  'basefont',
  'blockquote',
  'body',
  'caption',
  'center',
  'col',
  'colgroup',
  'dd',
  'details',
  'dialog',
  'dir',
  'div',
  'dl',
  'dt',
  'fieldset',
  'figcaption',
  'figure',
  'footer',
  'form',
  'frame',
  'frameset',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'head',
  'header',
  'hr',
  'html',
  'iframe',
  'legend',
  'li',
  'link',
  'main',
  'menu',
  'menuitem',
  'meta',
  'nav',
  'noframes',
  'ol',
  'optgroup',
  'option',
  'p',
  'param',
  'section',
  'source',
  'summary',
  'table',
  'tbody',
  'td',
  'tfoot',
  'th',
  'thead',
  'title',
  'tr',
  'track',
  'ul',
]);

const HTML_TYPE1_START = /^ {0,3}<(?:script|pre|style|textarea)(?:[ \t>]|$)/i;
const HTML_TYPE1_END = /<\/(?:script|pre|style|textarea)>/i;
const HTML_BLOCK_TAG_START = /^ {0,3}<\/?([a-z][a-z0-9-]*)(?:[ \t]|\/?>|$)/i;
const HTML_OPEN_TAG_LINE =
  /^ {0,3}<[A-Za-z][A-Za-z0-9-]*(?:[ \t]+[A-Za-z_:][A-Za-z0-9_.:-]*(?:[ \t]*=[ \t]*(?:[^ \t"'=<>`]+|'[^']*'|"[^"]*"))?)*[ \t]*\/?>[ \t]*$/;
const HTML_CLOSE_TAG_LINE = /^ {0,3}<\/[A-Za-z][A-Za-z0-9-]*[ \t]*>[ \t]*$/;

interface QuoteSplit {
  /** 引用块前缀（`> ` 重复），不含正文。 */
  prefix: string;
  /** 去掉引用块前缀后的正文。 */
  rest: string;
  /** 引用块嵌套深度。 */
  quoteDepth: number;
}

function splitQuotePrefix(line: string): QuoteSplit {
  const prefix = QUOTE_PREFIX.exec(line)?.[0] ?? '';
  let quoteDepth = 0;
  for (const char of prefix) if (char === '>') quoteDepth += 1;
  return { prefix, rest: line.slice(prefix.length), quoteDepth };
}

/** 回填空行：只保留引用块标记（`>` / `> >`），不带尾随空格。 */
function blankLineFor(prefix: string): string {
  return prefix.replace(/[ \t]+$/g, '');
}

function leadingSpaces(text: string): number {
  let count = 0;
  while (text[count] === ' ') count += 1;
  return count;
}

interface SourceLine {
  content: string;
  eol: string;
}

/** 按 \r\n / \r / \n 切行并保留每行原换行符（marked 词法前会把三种换行统一成 \n）。 */
function splitSourceLines(markdown: string): SourceLine[] {
  const lines: SourceLine[] = [];
  let start = 0;
  for (let index = 0; index < markdown.length; index += 1) {
    const char = markdown[index];
    if (char === '\n') {
      lines.push({ content: markdown.slice(start, index), eol: '\n' });
      start = index + 1;
    } else if (char === '\r') {
      if (markdown[index + 1] === '\n') {
        lines.push({ content: markdown.slice(start, index), eol: '\r\n' });
        index += 1;
      } else {
        lines.push({ content: markdown.slice(start, index), eol: '\r' });
      }
      start = index + 1;
    }
  }
  lines.push({ content: markdown.slice(start), eol: '' });
  return lines;
}

interface ExactContainer {
  quoteDepth: number;
  containerIndent: number;
}

/**
 * 只剥掉正好 `quoteDepth` 层引用前缀（不剥多余 `>`、也不处理列表缩进）。
 * 引用深度不够返回 null。
 */
function stripQuoteMarkers(line: string, quoteDepth: number): string | null {
  let index = 0;
  for (let depth = 0; depth < quoteDepth; depth += 1) {
    let spaces = 0;
    while (spaces < 3 && line[index + spaces] === ' ') spaces += 1;
    if (line[index + spaces] !== '>') return null;
    index += spaces + 1;
    if (line[index] === ' ' || line[index] === '\t') index += 1;
  }
  return line.slice(index);
}

/**
 * 按精确容器口径剥离引用/列表前缀（供围栏、数学块这类「容器内原样内容」使用）：
 * 只剥离正好 quoteDepth 个引用标记，再剥掉列表容器所需缩进，不再贪婪吞掉容器
 * 内容里的 `>`（如列表围栏里的 `  > ``` ` 是代码内容而非引用嵌套）。
 * 容器不匹配（引用不够深 / 非空行缩进不足）返回 null；空行视为仍在容器内。
 */
function stripExactContainer(line: string, container: ExactContainer): string | null {
  const quoted = stripQuoteMarkers(line, container.quoteDepth);
  if (quoted === null) return null;
  if (container.containerIndent <= 0) return quoted;
  if (quoted.trim() === '') return '';
  let spaces = 0;
  while (quoted[spaces] === ' ') spaces += 1;
  if (spaces < container.containerIndent) return null;
  return quoted.slice(container.containerIndent);
}

/** 该行是否仍在列表容器内（空行留在容器里，非空行必须缩进到位）。 */
function insideListContainer(rest: string, containerIndent: number): boolean {
  if (containerIndent <= 0) return true;
  if (rest.trim() === '') return true;
  return leadingSpaces(rest) >= containerIndent;
}

interface FenceOpen {
  /** 围栏字符（反引号或波浪号）。 */
  char: string;
  /** 围栏长度（≥ 3）。 */
  length: number;
  /** 列表容器所需缩进（顶层围栏为 0）。 */
  containerIndent: number;
}

function parseFenceOpen(rest: string): FenceOpen | null {
  let content = rest;
  let containerIndent = 0;
  const list = LIST_MARKER.exec(rest);
  if (list !== null) {
    containerIndent = (list[1]?.length ?? 0) + (list[2]?.length ?? 0) + (list[3]?.length ?? 0);
    content = list[4] ?? '';
  }
  const match = FENCE_OPEN_TAIL.exec(content);
  const fence = match?.[2];
  if (fence === undefined) return null;
  const info = match?.[3] ?? '';
  // 反引号围栏的信息串里不能再有反引号：`` ```inline``` `` 只是行内代码，不是围栏。
  if (fence[0] === '`' && info.includes('`')) return null;
  return {
    char: fence[0] ?? '`',
    length: fence.length,
    // 顶层围栏自身的前导空格不构成容器缩进要求（续行可以顶格）。
    containerIndent,
  };
}

interface FenceState extends FenceOpen {
  quoteDepth: number;
}

function isFenceClose(content: string, fence: FenceState): boolean {
  const match = FENCE_CLOSE.exec(content);
  const marker = match?.[1];
  return marker !== undefined && marker[0] === fence.char && marker.length >= fence.length;
}

interface HtmlState {
  /** `until`：遇到结束标记关块；`blank`：空行关块（块级标签 / 独占标签）。 */
  mode: 'until' | 'blank';
  end: RegExp | null;
  quoteDepth: number;
  containerIndent: number;
}

function isParagraphText(rest: string): boolean {
  const text = rest.replace(/[ \t]+$/, '');
  if (text.length === 0) return false;
  if (NON_PARAGRAPH_START.test(text)) return false;
  if (LIST_MARKER.test(text)) return false;
  return true;
}

/**
 * 上一行能否作为 setext 标题正文（此时下划线行才需要补空行）：
 * - 引用深度与下划线行一致；
 * - 普通段落正文行（非空、不以块级语法开头）；
 * - 或列表项正文后、且下划线行带缩进（进入列表项内部，否则是列表后的 hr）。
 */
function canBeSetextText(
  prev: QuoteSplit,
  underlinePrefix: string,
  underlineRest: string,
  insideList: boolean,
): boolean {
  if (prev.quoteDepth !== splitQuotePrefix(underlinePrefix).quoteDepth) return false;
  const prevText = prev.rest.replace(/[ \t]+$/, '');
  if (prevText.length === 0) return false;
  if (!NON_PARAGRAPH_START.test(prevText)) return true;
  const item = LIST_MARKER.exec(prevText);
  if (item === null) return false;
  const itemText = (item[4] ?? '').trim();
  if (itemText.length === 0 || NON_PARAGRAPH_START.test(itemText)) return false;
  // 下划线行在列表项容器内（含嵌套列表的深层缩进）才成立；列表项外的 `---` 是 hr。
  return insideList || /^[ \t]/.test(underlineRest);
}

/** 按 marked-table 的 `splitRow` 口径拆表格单元格（转义管道与行内代码内的不算）。 */
function splitTableCells(line: string): string[] {
  const cells: string[] = [];
  let buf = '';
  let inCode = false;
  let fence = 0;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index] ?? '';
    if (char === '\\') {
      buf += char;
      if (index + 1 < line.length) {
        buf += line[index + 1] ?? '';
        index += 1;
      }
      continue;
    }
    if (char === '`') {
      let run = 1;
      while (line[index + run] === '`') run += 1;
      if (!inCode) {
        inCode = true;
        fence = run;
      } else if (run >= fence) {
        inCode = false;
        fence = 0;
      }
      buf += line.slice(index, index + run);
      index += run - 1;
      continue;
    }
    if (char === '|' && !inCode) {
      cells.push(buf.trim());
      buf = '';
      continue;
    }
    buf += char;
  }
  cells.push(buf.trim());
  if (cells.length > 0 && !cells[0]) cells.shift();
  if (cells.length > 0 && !cells[cells.length - 1]) cells.pop();
  return cells;
}

/**
 * 下划线行是否是上一行表格表头的分隔行（true 时不能当 setext 下划线处理）。
 * 口径对齐 marked-table：表头行必须是段落首行（`a | b\n| c |\n---` 的 `| c |` 是
 * 段落续行，不构成表格表头）、行首不是空白且含 `|`，分隔行按 `|` 拆出的列数
 * 不少于表头非空单元格数（单列表格 `| 列 |\n---` 是表格，`| a | b |\n---` 不是）。
 */
function isTableDelimiterFor(
  prevRest: string,
  underlineRest: string,
  prevStartsParagraph: boolean,
): boolean {
  if (!prevStartsParagraph) return false;
  if (!TABLE_DELIMITER.test(underlineRest)) return false;
  if (prevRest.length === 0 || /^\s/.test(prevRest)) return false;
  if (!prevRest.includes('|')) return false;
  const headerCells = splitTableCells(prevRest).filter((cell) => cell.length > 0).length;
  if (headerCells === 0) return false;
  const alignRow = underlineRest.replace(/^ *\| *| *\| *$/g, '');
  const columnCount = alignRow.split(/ *\| */).length;
  return columnCount >= headerCells;
}

function detectHtmlStart(
  rest: string,
  afterParagraph: boolean,
): Omit<HtmlState, 'quoteDepth'> | null {
  if (/^ {0,3}<!--/.test(rest)) {
    return { mode: 'until', end: /-->/, containerIndent: 0 };
  }
  if (/^ {0,3}<\?/.test(rest)) {
    return { mode: 'until', end: /\?>/, containerIndent: 0 };
  }
  if (/^ {0,3}<!\[CDATA\[/i.test(rest)) {
    return { mode: 'until', end: /\]\]>/, containerIndent: 0 };
  }
  if (/^ {0,3}<![A-Za-z]/.test(rest)) {
    return { mode: 'until', end: />/, containerIndent: 0 };
  }
  if (HTML_TYPE1_START.test(rest)) {
    return { mode: 'until', end: HTML_TYPE1_END, containerIndent: 0 };
  }
  const blockTag = HTML_BLOCK_TAG_START.exec(rest);
  if (blockTag?.[1] !== undefined && HTML_BLOCK_TAGS.has(blockTag[1].toLowerCase())) {
    return { mode: 'blank', end: null, containerIndent: 0 };
  }
  // 7 类（独占一行的完整标签）不能打断段落；行首内联标签（`<span>文字</span>`）本来也不是。
  if (!afterParagraph && (HTML_OPEN_TAG_LINE.test(rest) || HTML_CLOSE_TAG_LINE.test(rest))) {
    return { mode: 'blank', end: null, containerIndent: 0 };
  }
  return null;
}

/**
 * 列表标记「家族」（对齐 markedList 的列表类型 + 标记标点）：无序 / 数字 / 单字母 /
 * 罗马数字，各自再分 `.` 与 `)`。markedList 的 itemRegex 只把与首项同类型同标点的
 * 标记当作同一列表的后续项，因此末项 trimEnd 判定必须按此细分（`1.` 与 `a.` 不是
 * 同一列表、`i.` 属小写罗马数字而不是小写字母）。
 */
type ListFamily =
  | 'unordered'
  | 'decimal-dot'
  | 'decimal-paren'
  | 'lower-alpha-dot'
  | 'lower-alpha-paren'
  | 'upper-alpha-dot'
  | 'upper-alpha-paren'
  | 'lower-roman-dot'
  | 'lower-roman-paren'
  | 'upper-roman-dot'
  | 'upper-roman-paren';

function orderedListFamily(body: string, punct: string): ListFamily {
  const suffix = punct === '.' ? 'dot' : 'paren';
  if (ROMAN_UPPER_FULL.test(body)) return `upper-roman-${suffix}`;
  if (ROMAN_LOWER_FULL.test(body)) return `lower-roman-${suffix}`;
  if (/^[a-z]$/.test(body)) return `lower-alpha-${suffix}`;
  if (/^[A-Z]$/.test(body)) return `upper-alpha-${suffix}`;
  return `decimal-${suffix}`;
}

function listFamilyOfMarker(marker: string): ListFamily {
  if (marker === '-' || marker === '+' || marker === '*') return 'unordered';
  return orderedListFamily(marker.slice(0, -1), marker.slice(-1));
}

function bulletFamilyOf(text: string): ListFamily | null {
  if (/^[*+-](?:[ \t]|$)/.test(text)) return 'unordered';
  const ordered = ORDERED_MARKER_AT_START.exec(text);
  if (ordered === null) return null;
  return orderedListFamily(ordered[1] ?? '', ordered[2] ?? '');
}

interface ListMathContainer {
  /** 外层容器的内容缩进（顶层列表为 0）；用于区分同级后续项与更外层列表项。 */
  parentIndent: number;
  family: ListFamily;
}

interface MathOpen {
  /** 列表容器所需缩进（顶层数学块为 0）。 */
  containerIndent: number;
  /** 列表项容器信息；顶层数学块为 null。 */
  list: ListMathContainer | null;
}

/**
 * 数学块起始行：顶层 `$$`，或列表项里紧跟标记的 `$$`（`- $$` / `1. $$`）。
 * 引用块首层（没有列表容器）内 marked 的 blockquote 内层不挂 math 扩展，`> $$` 仍走
 * setext 标题，所以这里只在顶层或列表项容器内（`containerIndent > 0`）认作数学块。
 */
function parseMathOpen(
  rest: string,
  quoteDepth: number,
  parentListIndent: number,
): MathOpen | null {
  if (rest === '$$') return quoteDepth === 0 ? { containerIndent: 0, list: null } : null;
  const list = LIST_MARKER.exec(rest);
  if (list !== null && (list[4] ?? '') === '$$') {
    const markerIndent = list[1]?.length ?? 0;
    const marker = list[2] ?? '';
    return {
      containerIndent: markerIndent + marker.length + (list[3]?.length ?? 0),
      list: {
        parentIndent: Math.min(parentListIndent, markerIndent),
        family: listFamilyOfMarker(marker),
      },
    };
  }
  return null;
}

/**
 * 该行是否结束列表项内容（markedList 项内容循环的中断条件：围栏 / 标题 / HTML /
 * 脚注定义 / 列表标记 / 分隔线）。已剥掉缩进与引用前缀，`text` 以非空白开头。
 */
function breaksListItem(text: string): boolean {
  if (/^(?:`{3,}|~{3,})/.test(text)) return true;
  if (text.startsWith('#')) return true;
  if (/^<[a-z].*>/i.test(text)) return true;
  if (/^\[\^[^\]\n]+\]:(?:[ \t]+|$)/.test(text)) return true;
  // 列表标记含数字 / 单字母 / 多字母罗马数字（`bulletFamilyOf` 已按 markedList 口径覆盖）。
  if (bulletFamilyOf(text) !== null) return true;
  const trimmed = text.replace(/[ \t]+$/, '');
  if (/^(?:-[ ]*){3,}$/.test(trimmed)) return true;
  if (/^(?:_[ ]*){3,}$/.test(trimmed)) return true;
  if (/^(?:\*[ ]*){3,}$/.test(trimmed)) return true;
  return false;
}

/**
 * 候选闭合行是否正好是列表「最后一个项」的内容末尾（其后只有空行/空白，且列表到此结束）。
 * markedList 的 `finalizeList` 只对最后一个项的 text 做 `trimEnd()`，因此只有这种
 * 情形下闭合行尾随空白（`$$ ` / `$$  ` / `$$\t`）会被抹掉并被 marked-math 认作闭合；
 * 后续还有同列表后续项（同类型同标点，如 `- next` / `2. next` / `IV. next`；
 * `1.` 与 `a.` 分属不同列表，不同列表首项照常结束本列表）或项内还有内容时，尾随空白不闭合。
 * 已知边界（既有，不改写内容）：嵌套列表里「非末项」的 `$$ ` 仍漏修
 * （`- a\n  - $$\n    x\n    ---\n    $$ \n  - next` 原样输出、标题仍在），
 * 内层列表项内容列 4 空格被 `NON_PARAGRAPH_START` 判作缩进代码。
 */
function isEndOfLastListItem(
  lines: SourceLine[],
  closingIndex: number,
  quoteDepth: number,
  containerIndent: number,
  list: ListMathContainer,
): boolean {
  const maxBreakIndent = Math.min(3, Math.max(0, containerIndent - 1));
  let sawBlank = false;
  for (let index = closingIndex + 1; index < lines.length; index += 1) {
    const raw = lines[index]?.content ?? '';
    const quoted = stripQuoteMarkers(raw, quoteDepth);
    if (quoted === null) return true;
    if (quoted.trim() === '') {
      sawBlank = true;
      continue;
    }
    const expanded = quoted.replace(/\t/g, '    ');
    const indent = leadingSpaces(expanded);
    if (indent >= containerIndent) return false;
    const text = expanded.slice(indent);
    if (indent <= maxBreakIndent) {
      const family = bulletFamilyOf(text);
      if (
        family === list.family &&
        indent >= list.parentIndent &&
        indent <= list.parentIndent + 3
      ) {
        return false;
      }
      if (breaksListItem(text)) return true;
    }
    if (sawBlank) return true;
    return false;
  }
  return true;
}

/**
 * 找块级数学 `$$` 的闭合行：剥掉容器前缀后以 `$$` 结尾的行。
 * 口径对齐 streamdown 的 marked-math `blockRule`（闭合 `$$` 后必须紧跟行尾或换行，
 * 行尾多空格 / `$$ tail` 都不算闭合，不能拿 `includes('$$')` 放宽）；`$$` 前可以是任意
 * 字符（`> $$` / `> text $$` / `  > $$` 都算闭合，不能再加引用深度限制）。
 * 例外是列表最后一项：markedList 会对末项 text 做 `trimEnd()`，末项里的 `$$  ` 等
 * 尾随空白闭合行同样闭合（仅 `containerIndent > 0` 且该行是末项内容末尾，见
 * `isEndOfLastListItem`；顶层 `$$  ` 不闭合）。
 * 列表项容器内缩进不足的行与围栏一样按 marked 口径处理：空行后或新块起始行
 * 结束列表项（返回 -1），其余是惰性续行，仍算数学块内容（行尾 `$$` 照样闭合）。
 * 已知边界：不跟踪多行表头表格 / 独占行 HTML 块，块内的 `$$` / `- $$` 会被当作
 * 数学块起始（属既有容器跟踪局限）。
 */
function findMathClosingLine(
  lines: SourceLine[],
  from: number,
  quoteDepth: number,
  mathOpen: MathOpen,
): number {
  const { containerIndent, list } = mathOpen;
  const closes = (content: string, index: number): boolean => {
    if (content.endsWith('$$')) return true;
    if (list === null) return false;
    if (!content.replace(/[ \t]+$/, '').endsWith('$$')) return false;
    return isEndOfLastListItem(lines, index, quoteDepth, containerIndent, list);
  };
  let sawBlank = false;
  for (let index = from; index < lines.length; index += 1) {
    const raw = lines[index]?.content ?? '';
    const content = stripExactContainer(raw, { quoteDepth, containerIndent });
    if (content === null) {
      const quoted = stripQuoteMarkers(raw, quoteDepth);
      if (quoted === null) return -1;
      if (sawBlank || startsOuterBlock(quoted, containerIndent)) return -1;
      sawBlank = false;
      if (closes(quoted, index)) return index;
      continue;
    }
    if (content.trim() === '') {
      sawBlank = true;
      continue;
    }
    sawBlank = false;
    if (closes(content, index)) return index;
  }
  return -1;
}

/**
 * 列表项里的围栏代码块遇到缩进不足的行：按 marked 列表项口径，遇到新块起始行
 * （列表 / 围栏 / 标题 / HTML / 分隔线，且缩进在 `min(3, containerIndent - 1)` 内）
 * 就结束列表项与围栏；其余行是惰性续行，仍属围栏内容。
 */
function startsOuterBlock(rest: string, containerIndent: number): boolean {
  const maxIndent = Math.min(3, Math.max(0, containerIndent - 1));
  const indent = leadingSpaces(rest);
  if (indent > maxIndent) return false;
  const text = rest.slice(indent);
  if (text.trim() === '') return false;
  if (/^(?:`{3,}|~{3,})/.test(text)) return true;
  if (text.startsWith('#')) return true;
  if (/^<(?:[a-z].*>|!--)/i.test(text)) return true;
  if (HR_LINE.test(rest)) return true;
  if (bulletFamilyOf(text) !== null) return true;
  return false;
}

/**
 * 中和 markdown 里的 setext 标题（`文字\n---` / `文字\n===`）：在下划线行前补
 * 空行。返回渲染用的 markdown 源码；不改写调用方/store 里的原文。
 */
export function suppressSetextHeadings(markdown: string): string {
  if (!/[\r\n]/.test(markdown)) return markdown;
  const lines = splitSourceLines(markdown);
  const out: string[] = [];
  let fence: FenceState | null = null;
  /** 围栏内（列表项里的围栏）是否遇过空行：空行后再出现缩进不足的行即结束列表项。 */
  let fenceSawBlank = false;
  let html: HtmlState | null = null;
  /** 当前活跃列表项的容器缩进（内容列）；0 表示不在列表内。 */
  let listIndent = 0;
  let listQuoteDepth = 0;
  /** 列表项里是否遇过空行（空行后的非缩进行结束列表，不再算惰性续行）。 */
  let listSawBlank = false;
  /** 上一条普通行的信息；块（围栏/数学/HTML）内与空行后为 null。 */
  let prev: QuoteSplit | null = null;
  /** 上一条普通行是否是（新）段落的起始行（用于表格表头判定）。 */
  let prevStartsParagraph = false;

  for (let index = 0; index < lines.length; index += 1) {
    const source = lines[index] ?? { content: '', eol: '' };
    const line = source.content;
    const split = splitQuotePrefix(line);
    const depth = split.quoteDepth;

    if (fence !== null) {
      const content = stripExactContainer(line, fence);
      if (content !== null) {
        out.push(line + source.eol);
        if (content.trim() === '') {
          fenceSawBlank = true;
        } else {
          fenceSawBlank = false;
          if (isFenceClose(content, fence)) fence = null;
        }
        prev = null;
        prevStartsParagraph = false;
        continue;
      }
      // 容器不匹配：引用块结束则围栏随之结束；列表项围栏遇到缩进不足的行时按
      // marked 列表项口径处理——空行后或新块起始行才结束列表项与围栏，其余是
      // 惰性续行，仍算围栏内容（原样输出，不能改写代码内容）。判断新块起始要
      // 用只剥引用前缀后的行，不能把内容里的 `> - $$` 当成外层列表项。
      const quoted = stripQuoteMarkers(line, fence.quoteDepth);
      if (quoted !== null && !fenceSawBlank && !startsOuterBlock(quoted, fence.containerIndent)) {
        fenceSawBlank = false;
        out.push(line + source.eol);
        prev = null;
        prevStartsParagraph = false;
        continue;
      }
      fence = null;
      fenceSawBlank = false;
      prev = null;
      prevStartsParagraph = false;
      // 容器结束：当前行按块外语法继续处理。
    }

    if (html !== null) {
      const containerEnded =
        depth < html.quoteDepth || !insideListContainer(split.rest, html.containerIndent);
      if (containerEnded) {
        html = null;
        prev = null;
        prevStartsParagraph = false;
      } else if (split.rest.trim() === '' && html.mode === 'blank') {
        html = null;
        out.push(line + source.eol);
        prev = null;
        prevStartsParagraph = false;
        continue;
      } else {
        out.push(line + source.eol);
        if (
          html.mode === 'until' &&
          html.end !== null &&
          depth === html.quoteDepth &&
          html.end.test(split.rest)
        ) {
          html = null;
        }
        prev = null;
        prevStartsParagraph = false;
        continue;
      }
    }

    if (split.rest.trim() === '') {
      out.push(line + source.eol);
      prev = null;
      prevStartsParagraph = false;
      listSawBlank = listIndent > 0;
      continue;
    }

    const afterParagraph = prev !== null && prev.quoteDepth === depth && isParagraphText(prev.rest);
    /** 本行处理前的列表容器缩进（外层列表项内容列），供列表数学块判断末项是否结束。 */
    const listIndentBefore = depth === listQuoteDepth ? listIndent : 0;

    // 跟踪当前列表项的容器缩进：下划线行要剥掉容器缩进再判断（与 marked 截取
    // 列表项内容后的视角一致），也用来区分顶层 `---`（hr）与列表项内下划线。
    {
      const rest = split.rest;
      const lineIndent = leadingSpaces(rest);
      if (depth !== listQuoteDepth) {
        listIndent = 0;
        listQuoteDepth = depth;
        listSawBlank = false;
      }
      const listMarker = HR_LINE.test(rest) ? null : LIST_MARKER.exec(rest);
      if (listMarker !== null) {
        listIndent =
          (listMarker[1]?.length ?? 0) +
          (listMarker[2]?.length ?? 0) +
          (listMarker[3]?.length ?? 0);
        listSawBlank = false;
      } else if (listIndent > 0) {
        if (lineIndent >= listIndent) {
          listSawBlank = false;
        } else if (
          listSawBlank ||
          NON_PARAGRAPH_START.test(rest.replace(/[ \t]+$/, '')) ||
          ESCAPED_DASH_LINE.test(rest)
        ) {
          listIndent = 0;
          listSawBlank = false;
        } else {
          // 懒续行（未缩进也算同一列表项内容，如 `- a\nb`）。
          listSawBlank = false;
        }
      }
    }

    const fenceOpen = parseFenceOpen(split.rest);
    if (fenceOpen !== null) {
      fence = { ...fenceOpen, quoteDepth: depth };
      fenceSawBlank = false;
      out.push(line + source.eol);
      prev = null;
      prevStartsParagraph = false;
      continue;
    }

    // 列表项里的 `- $$` 是列表项起始，段落可被列表打断，撞到就按数学块处理。
    const mathOpen = parseMathOpen(split.rest, depth, listIndentBefore);
    if (mathOpen !== null) {
      const closingIndex = findMathClosingLine(lines, index + 1, depth, mathOpen);
      if (closingIndex !== -1) {
        for (let cursor = index; cursor <= closingIndex; cursor += 1) {
          const entry = lines[cursor] ?? { content: '', eol: '' };
          out.push(entry.content + entry.eol);
        }
        index = closingIndex;
        prev = null;
        prevStartsParagraph = false;
        continue;
      }
    }

    const htmlStart = detectHtmlStart(split.rest, afterParagraph);
    if (htmlStart !== null) {
      out.push(line + source.eol);
      prev = null;
      prevStartsParagraph = false;
      if (!(
        htmlStart.mode === 'until' &&
        htmlStart.end !== null &&
        htmlStart.end.test(split.rest)
      )) {
        html = { ...htmlStart, quoteDepth: depth };
      }
      continue;
    }

    // 下划线行若在列表项容器内（含 `- 文字\n    ---`、嵌套列表 `- a\n  - b\n    ---`），
    // 按容器缩进剥掉前缀再匹配（marked 把列表项内容截回相对列后再按 setext 解析）。
    const lineIndent = leadingSpaces(split.rest);
    const inListContainer = listIndent > 0 && lineIndent >= listIndent;
    const underlineRest = inListContainer ? split.rest.slice(listIndent) : split.rest;
    if (
      SETEXT_UNDERLINE.test(underlineRest) &&
      prev !== null &&
      !isTableDelimiterFor(prev.rest, underlineRest, prevStartsParagraph) &&
      canBeSetextText(prev, split.prefix, underlineRest, inListContainer)
    ) {
      if (underlineRest.trim() === '-') {
        // 单横线：补空行后会被解析成空列表项（自身是列表标记），改成转义后的普通文本。
        // 转义后的行按「段落正文行」记入 prev：后面的 `---` 仍需补空行，否则 `\-`
        // 会和 `---` 一起被当成 setext 标题正文（且函数不再幂等）。
        const dashAt = line.lastIndexOf('-');
        const escapedLine = `${line.slice(0, dashAt)}\\-${line.slice(dashAt + 1)}`;
        out.push(escapedLine + source.eol);
        prev = {
          prefix: split.prefix,
          rest: escapedLine.slice(split.prefix.length),
          quoteDepth: depth,
        };
        prevStartsParagraph = true;
        continue;
      }
      // B3 已知边界：`文字\n<span>\n---` 原词法是 paragraph(文字) + html(<span>\n---)（无
      // setext 标题），补空行后变成 paragraph(文字\n<span>) + hr：仍无标题，块类型
      // 由 html 变段落（marked 对独占一行完整标签的断段口径与 CommonMark 有出入）。
      // 复现成本高于收益，这里固化现行行为（见测试 B3）。
      // 补空行的换行符优先跟上一行（CRLF 文档里不混入 LF），末行无 EOL 时拿不到就退回本行 EOL。
      const blankEol = lines[index - 1]?.eol || source.eol || '\n';
      out.push(`${blankLineFor(split.prefix)}${blankEol}`);
    }

    const continuedParagraph =
      prev !== null &&
      prev.quoteDepth === depth &&
      isParagraphText(prev.rest) &&
      isParagraphText(split.rest);
    out.push(line + source.eol);
    prev = split;
    prevStartsParagraph = !continuedParagraph;
  }

  return out.join('');
}
