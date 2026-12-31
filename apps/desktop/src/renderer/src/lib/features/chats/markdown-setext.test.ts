import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { suppressSetextHeadings } from './markdown-setext';
import { composerTextToMarkdown } from './user-markdown';

/**
 * 消息渲染禁用 setext 标题（`文字\n---` / `文字\n===`）的预处理：
 *
 * - 消息里「正文 + 下一行单行 `---`」的意图是分隔线，CommonMark 却把上一行解析成
 *   setext 标题（`---` → h2，`===` → h1），整段正文变巨型标题。
 * - 渲染前在下划线行前补一个空行：`---` 变段落 + hr，`===` 变两段普通文本。
 * - 不改写原文/存储内容，也不误伤代码块、ATX 标题、表格、列表后 hr 等既有语法。
 */

function markdownSource(): string {
  return readFileSync(new URL('./Markdown.svelte', import.meta.url), 'utf8');
}

/** streamdown 实际使用的 marked 词法器：用来验证预处理前后的 token 类型。 */
interface LexToken {
  type: string;
  text?: string;
  tokens?: LexToken[];
  items?: Array<{ tokens?: LexToken[] }>;
}
type LexFn = (markdown: string) => LexToken[];
let cachedLex: Promise<LexFn> | null = null;

function loadLex(): Promise<LexFn> {
  cachedLex ??= (async () => {
    // package exports 不含 `.`，走已导出的子路径拿到 dist 目录再取 marked/index.js。
    const remendUrl = import.meta.resolve('streamdown-svelte/remend');
    const mod = (await import(new URL('./marked/index.js', remendUrl).href)) as { lex: LexFn };
    return mod.lex;
  })();
  return cachedLex;
}

async function tokenTypes(markdown: string): Promise<string[]> {
  const lex = await loadLex();
  return lex(markdown).map((token) => token.type);
}

function walkTokens(tokens: LexToken[] | undefined, visit: (token: LexToken) => boolean): boolean {
  for (const token of tokens ?? []) {
    if (visit(token)) return true;
    if (walkTokens(token.tokens, visit)) return true;
    if ((token.items ?? []).some((item) => walkTokens(item.tokens, visit))) return true;
  }
  return false;
}

/** 任意层级（引用/列表内）是否有某类 token。 */
async function hasTokenType(markdown: string, type: string): Promise<boolean> {
  const lex = await loadLex();
  return walkTokens(lex(markdown), (token) => token.type === type);
}

/** 任意层级的 code / math token 文本（用于确认内容不被改写）。 */
async function tokenTexts(markdown: string, type: string): Promise<string[]> {
  const lex = await loadLex();
  const texts: string[] = [];
  walkTokens(lex(markdown), (token) => {
    if (token.type === type) texts.push(token.text ?? '');
    return false;
  });
  return texts;
}

describe('suppressSetextHeadings', () => {
  it('正文下一行单独 ---：补空行，--- 不再是上方文字的 setext 标题', () => {
    expect(suppressSetextHeadings('常规文字\n---')).toBe('常规文字\n\n---');
    expect(suppressSetextHeadings('第一行\n第二行\n---')).toBe('第一行\n第二行\n\n---');
    // 行尾空白、两格/一格横线也都是合法 setext 下划线。
    expect(suppressSetextHeadings('常规文字\n---   ')).toBe('常规文字\n\n---   ');
    expect(suppressSetextHeadings('常规文字\n--')).toBe('常规文字\n\n--');
    expect(suppressSetextHeadings('行尾两空格  \n---')).toBe('行尾两空格  \n\n---');
  });

  it('正文下一行单独 ===：同样补空行，退化成普通文本而非一级标题', () => {
    expect(suppressSetextHeadings('常规文字\n===')).toBe('常规文字\n\n===');
    expect(suppressSetextHeadings('常规文字\n=')).toBe('常规文字\n\n=');
  });

  it('单横线 setext 下划线转义为普通文本（既不成标题也不变空列表项）', () => {
    expect(suppressSetextHeadings('文字\n-')).toBe('文字\n\\-');
  });

  it('只处理紧随正文的下划线：原本就是分隔线的 ---、空行后的 --- 都不动', () => {
    expect(suppressSetextHeadings('---')).toBe('---');
    expect(suppressSetextHeadings('文字\n\n---')).toBe('文字\n\n---');
    expect(suppressSetextHeadings('第一段\n\n第二段\n')).toBe('第一段\n\n第二段\n');
    expect(suppressSetextHeadings('文字\n***')).toBe('文字\n***');
    expect(suppressSetextHeadings('文字\n- - -')).toBe('文字\n- - -');
  });

  it('ATX 标题（# 标题）与普通标题语法不受影响', () => {
    expect(suppressSetextHeadings('# 标题')).toBe('# 标题');
    expect(suppressSetextHeadings('## 标题\n正文')).toBe('## 标题\n正文');
    expect(suppressSetextHeadings('文字\n# 标题')).toBe('文字\n# 标题');
    expect(suppressSetextHeadings('文字\n# 标题\n---')).toBe('文字\n# 标题\n---');
  });

  it('表格（含分隔行）原样保留；表格行后的 --- 补空行不影响表格解析（仍是表格 + hr）', () => {
    const table = '| a | b |\n|---|---|\n| 1 | 2 |';
    expect(suppressSetextHeadings(table)).toBe(table);
    // 分隔行 `|---|---|` 不是 setext 下划线，不动；表格末行后的 `---` 补空行后
    // marked 仍解析成「表格 + hr」（表格在空行处收尾）。
    expect(suppressSetextHeadings('| a | b |\n|---|---|\n| 1 | 2 |\n---')).toBe(
      '| a | b |\n|---|---|\n| 1 | 2 |\n\n---',
    );
    // 只有表头行 + --- 这种残缺写法原本会被当 setext 标题，补空行后是段落 + hr。
    expect(suppressSetextHeadings('| a | b |\n---')).toBe('| a | b |\n\n---');
  });

  it('列表后的 --- 原本就是 hr，不补空行；列表项内缩进的下划线才补', () => {
    expect(suppressSetextHeadings('- 项一\n- 项二\n---')).toBe('- 项一\n- 项二\n---');
    expect(suppressSetextHeadings('1. a\n2. b\n---')).toBe('1. a\n2. b\n---');
    expect(suppressSetextHeadings('- 文字\n  ---')).toBe('- 文字\n\n  ---');
    expect(suppressSetextHeadings('1. 文字\n   ===')).toBe('1. 文字\n\n   ===');
  });

  it('围栏代码块内部不处理（``` 与 ~~~）', () => {
    expect(suppressSetextHeadings('```\n文字\n---\n```')).toBe('```\n文字\n---\n```');
    expect(suppressSetextHeadings('~~~\n文字\n===\n~~~')).toBe('~~~\n文字\n===\n~~~');
    // 代码块结束后的正文仍会被处理。
    expect(suppressSetextHeadings('```\n代码\n```\n文字\n---')).toBe('```\n代码\n```\n文字\n\n---');
  });

  it('引用块内：同一引用深度才补空行（补引用标记的空行）', () => {
    expect(suppressSetextHeadings('> 文字\n> ---')).toBe('> 文字\n>\n> ---');
    expect(suppressSetextHeadings('> 文字\n> ===')).toBe('> 文字\n>\n> ===');
    expect(suppressSetextHeadings('> > 文字\n> > ---')).toBe('> > 文字\n> >\n> > ---');
    // 引用后紧跟未缩进的 --- 本就是 hr，不补。
    expect(suppressSetextHeadings('> 引用\n---')).toBe('> 引用\n---');
  });

  it('引用块里的列表项内下划线：补引用空行', () => {
    expect(suppressSetextHeadings('> - 文字\n>   ---')).toBe('> - 文字\n>\n>   ---');
  });

  it('多个连续 ---：只补在第一处与正文相邻的下划线行前', () => {
    expect(suppressSetextHeadings('文字\n---\n---')).toBe('文字\n\n---\n---');
    expect(suppressSetextHeadings('文字\n---\n后续\n===')).toBe('文字\n\n---\n后续\n\n===');
  });

  it('单行 / 空字符串直接返回', () => {
    expect(suppressSetextHeadings('')).toBe('');
    expect(suppressSetextHeadings('普通文字')).toBe('普通文字');
    expect(suppressSetextHeadings('---')).toBe('---');
  });

  it('链接定义行不当作正文（不补空行）', () => {
    expect(suppressSetextHeadings('[a]: https://example.com\n---')).toBe(
      '[a]: https://example.com\n---',
    );
  });
});

describe('用户消息渲染链路（composerTextToMarkdown → suppressSetextHeadings）', () => {
  it('正文 + 单行 --- 的原文不被改写，只在渲染前补空行', () => {
    const source = '常规文字\n---';
    expect(composerTextToMarkdown(source, [])).toBe(source);
    expect(suppressSetextHeadings(composerTextToMarkdown(source, []))).toBe('常规文字\n\n---');
  });

  it('多行正文 + ---：硬换行照旧，--- 仍在独立行前补空行', () => {
    const rendered = suppressSetextHeadings(composerTextToMarkdown('第一行\n第二行\n---', []));
    expect(rendered).toBe('第一行  \n第二行\n\n---');
  });
});

describe('suppressSetextHeadings 块级边界（误伤与漏判回归）', () => {
  it('C6 顶层围栏里的 `> ``` ` 不会提前闭合围栏：内容原样、仍是一个 code token', async () => {
    const source = '```\n> ```\n文字\n---\n```';
    expect(suppressSetextHeadings(source)).toBe(source);
    expect(await tokenTypes(suppressSetextHeadings(source))).toEqual(['code']);
  });

  it('C4 块级数学 `$$` 内容原样、仍是 math token', async () => {
    const source = '$$\n文字\n---\n$$';
    expect(suppressSetextHeadings(source)).toBe(source);
    expect(await tokenTypes(suppressSetextHeadings(source))).toEqual(['math']);
    // 数学块结束后，后续正文的 `---` 仍按 setext 处理。
    const trailing = '$$\nx\n---\n$$\n后续\n---';
    const fixed = suppressSetextHeadings(trailing);
    expect(fixed).toBe('$$\nx\n---\n$$\n后续\n\n---');
    expect(await tokenTypes(trailing)).toEqual(['math', 'heading']);
    expect(await tokenTypes(fixed)).toEqual(['math', 'paragraph', 'hr']);
  });

  it('C5 HTML 注释内容原样；注释闭合后的正文仍会被修复', async () => {
    const comment = '<!--\n文字\n---\n-->';
    expect(suppressSetextHeadings(comment)).toBe(comment);
    expect(await tokenTypes(suppressSetextHeadings(comment))).toEqual(['html']);

    const trailing = '<!--\n文字\n---\n-->\n后续\n---';
    const fixed = suppressSetextHeadings(trailing);
    expect(fixed).toBe('<!--\n文字\n---\n-->\n后续\n\n---');
    expect(await tokenTypes(trailing)).toEqual(['html', 'heading']);
    expect(await tokenTypes(fixed)).toEqual(['html', 'paragraph', 'hr']);
  });

  it('E8 块级 HTML（<div>…</div>）整块原样、仍是 html token', async () => {
    const source = '<div>\n文字\n---\n</div>';
    expect(suppressSetextHeadings(source)).toBe(source);
    expect(await tokenTypes(suppressSetextHeadings(source))).toEqual(['html']);
    // 块级 HTML 到空行才结束：同一块内后续行与 `---` 都不动。
    const loose = '<div>\n文字\n---\n</div>\n后续\n---';
    expect(suppressSetextHeadings(loose)).toBe(loose);
  });

  it('C1 单列表格 `| 列 |\n---` 是合法表格分隔行，不补空行', async () => {
    const source = '| 列 |\n---';
    expect(suppressSetextHeadings(source)).toBe(source);
    expect(await tokenTypes(suppressSetextHeadings(source))).toEqual(['table']);
    expect(suppressSetextHeadings('| a |\n---')).toBe('| a |\n---');
  });

  it('C2 多列表头 + 单列 `---` 不是表格分隔行，仍修成段落 + hr', async () => {
    const source = '| a | b |\n---';
    const fixed = suppressSetextHeadings(source);
    expect(fixed).toBe('| a | b |\n\n---');
    expect(await tokenTypes(source)).toEqual(['heading']);
    expect(await tokenTypes(fixed)).toEqual(['paragraph', 'hr']);
    // 无首尾管道的两列表头同理（marked 也不当表格）。
    expect(suppressSetextHeadings('a | b\n---')).toBe('a | b\n\n---');
  });

  it('A7 CRLF 行尾：插入的空行也带 \\r，不混入 LF', () => {
    expect(suppressSetextHeadings('常规文字\r\n---\r\n')).toBe('常规文字\r\n\r\n---\r\n');
  });

  it('B1/B3 行首内联标签（<span> / <kbd>）是段落正文，后跟 --- 会被修复', async () => {
    for (const source of ['<span>常规文字</span>\n---', '<kbd>Ctrl</kbd> + C\n---']) {
      const fixed = suppressSetextHeadings(source);
      expect(fixed).toBe(source.replace(/\n---$/, '\n\n---'));
      expect(await tokenTypes(source)).toEqual(['heading']);
      expect(await tokenTypes(fixed)).toEqual(['paragraph', 'hr']);
    }
    // 行首内联标签后接下一行段落 + --- 也按段落处理。
    const multi = '<span>text</span>  \n文字\n---';
    expect(suppressSetextHeadings(multi)).toBe('<span>text</span>  \n文字\n\n---');
    expect(await tokenTypes(multi)).toEqual(['heading']);
    expect(await tokenTypes(suppressSetextHeadings(multi))).toEqual(['paragraph', 'hr']);
  });

  it('独占一行的完整标签仍是 HTML 块（<span>\n文字\n--- 原样）', async () => {
    for (const source of ['<span>\n文字\n---', '<br>\n文字\n---']) {
      expect(suppressSetextHeadings(source)).toBe(source);
      expect(await tokenTypes(suppressSetextHeadings(source))).toEqual(['html']);
    }
  });

  it('B4 引用块里的围栏不会泄漏到块外：块外正文后跟 --- 仍被修复', async () => {
    const source = '> ```\n文字\n---';
    const fixed = suppressSetextHeadings(source);
    expect(fixed).toBe('> ```\n文字\n\n---');
    expect(await tokenTypes(source)).toEqual(['blockquote', 'heading']);
    expect(await tokenTypes(fixed)).toEqual(['blockquote', 'paragraph', 'hr']);

    // 引用内围栏正常闭合，引用内下划线不处理，块外正文仍处理。
    const closed = '> ```\n> 文字\n> ---\n> ```\n文字\n---';
    const closedFixed = suppressSetextHeadings(closed);
    expect(closedFixed).toBe('> ```\n> 文字\n> ---\n> ```\n文字\n\n---');
    expect(await tokenTypes(closed)).toEqual(['blockquote', 'heading']);
    expect(await tokenTypes(closedFixed)).toEqual(['blockquote', 'paragraph', 'hr']);
  });

  it('E1 行内三反引号（```inline```）不算围栏开启，后续 --- 仍被修复', async () => {
    const source = '```inline```\n文字\n---';
    const fixed = suppressSetextHeadings(source);
    expect(fixed).toBe('```inline```\n文字\n\n---');
    expect(fixed.split('\n')[0]).toBe(source.split('\n')[0]);
    expect(await tokenTypes(source)).toEqual(['paragraph', 'heading']);
    expect(await tokenTypes(fixed)).toEqual(['paragraph', 'hr']);
  });

  it('列表项里的围栏按容器缩进闭合；顶层围栏的前导空格不要求续行缩进', async () => {
    const inList = '- ```\n  code\n  ---\n  ```\n文字\n---';
    const fixedInList = suppressSetextHeadings(inList);
    expect(fixedInList).toBe('- ```\n  code\n  ---\n  ```\n文字\n\n---');
    expect(await tokenTypes(inList)).toEqual(['list', 'hr']);
    expect(await tokenTypes(fixedInList)).toEqual(['list', 'hr']);

    const indented = '  ```\ncode\n---\n  ```\n文字\n---';
    const fixedIndented = suppressSetextHeadings(indented);
    expect(fixedIndented).toBe('  ```\ncode\n---\n  ```\n文字\n\n---');
    expect(await tokenTypes(indented)).toEqual(['code', 'heading']);
    expect(await tokenTypes(fixedIndented)).toEqual(['code', 'paragraph', 'hr']);
  });

  it('未闭合的 `$$` 不吞后续内容（仍按普通段落修复 ---）', async () => {
    const source = '$$\nx\n---';
    const fixed = suppressSetextHeadings(source);
    expect(fixed).toBe('$$\nx\n\n---');
    expect(await tokenTypes(source)).toEqual(['heading']);
    expect(await tokenTypes(fixed)).toEqual(['paragraph', 'hr']);
  });
});

describe('suppressSetextHeadings 第三轮复审修复（数学块闭合/引用块数学/列表围栏）', () => {
  it('重要-1 数学块闭合要求行尾 `$$`：内容里的 `a $$ b` 不会提前闭合、不插空行', async () => {
    const source = '$$\na $$ b\n---\nc\n---\n$$';
    expect(suppressSetextHeadings(source)).toBe(source);
    expect(await tokenTypes(source)).toEqual(['math']);
    expect(await tokenTexts(suppressSetextHeadings(source), 'math')).toEqual([
      'a $$ b\n---\nc\n---',
    ]);

    const inList = '- $$\n  a $$ b\n  ---\n  c\n  ---\n  $$';
    const fixedInList = suppressSetextHeadings(inList);
    expect(fixedInList).toBe(inList);
    expect(await tokenTexts(fixedInList, 'math')).toEqual(['a $$ b\n---\nc\n---']);
  });

  it('重要-1 行尾带空格或后缀的 `$$` 不是数学闭合：仍按 setext 修复无标题', async () => {
    for (const [source, fixed] of [
      ['$$\nx\n---\n$$  ', '$$\nx\n\n---\n$$  '],
      ['$$\nx\n---\n$$ tail', '$$\nx\n\n---\n$$ tail'],
      ['$$\nx\n---\n$$  \n文字\n---', '$$\nx\n\n---\n$$  \n文字\n\n---'],
    ] as const) {
      expect(suppressSetextHeadings(source)).toBe(fixed);
      expect(await hasTokenType(source, 'heading'), source).toBe(true);
      expect(await hasTokenType(fixed, 'heading'), source).toBe(false);
      expect(suppressSetextHeadings(fixed), source).toBe(fixed);
    }
    // 完全合法的闭合（行尾紧贴 `$$`）仍按数学块跳过。
    for (const source of ['$$\nx\n$$', '$$\nx\n  $$', '$$\nx\na $$']) {
      expect(suppressSetextHeadings(source), source).toBe(source);
      expect(await tokenTypes(source), source).toEqual(['math']);
    }
  });

  it('重要-1/3 列表项数学块遇到缩进不足的续行按 marked 列表项口径处理', async () => {
    // 缩进不足的闭合 `$$` 仍属列表项内容（marked 把行懒续进项内，数学块照常闭合）。
    const unindentedClose = '- $$\n  x\n  ---\n$$';
    expect(suppressSetextHeadings(unindentedClose)).toBe(unindentedClose);
    expect(await tokenTexts(suppressSetextHeadings(unindentedClose), 'math')).toEqual(['x\n---']);

    // 空行后的惰性续行仍算数学内容；行尾带空格的 `$$ ` 不闭合，最终在行尾 `$$` 闭合。
    const blankThenLazy = '- $$\n  x\n$$  \n文字\n  ---\n$$';
    expect(suppressSetextHeadings(blankThenLazy)).toBe(blankThenLazy);
    expect(await tokenTexts(suppressSetextHeadings(blankThenLazy), 'math')).toEqual([
      'x\n$$  \n文字\n---',
    ]);

    // 顶层 `---` 结束列表项，未闭合的数学块不吞内容。
    const hrEndsItem = '- $$\nx\n---\n$$';
    expect(suppressSetextHeadings(hrEndsItem)).toBe('- $$\nx\n\n---\n$$');
  });

  it('重要-2 引用块首层的 $$ 不是数学块（marked 把 --- 当 setext 标题），仍会修复', async () => {
    for (const [source, fixed] of [
      ['> $$\n> x\n> ---\n> $$', '> $$\n> x\n>\n> ---\n> $$'],
      ['> > $$\n> > x\n> > ---\n> > $$', '> > $$\n> > x\n> >\n> > ---\n> > $$'],
    ] as const) {
      expect(suppressSetextHeadings(source)).toBe(fixed);
      expect(await hasTokenType(source, 'heading'), source).toBe(true);
      expect(await hasTokenType(fixed, 'heading'), source).toBe(false);
      expect(await hasTokenType(fixed, 'math'), source).toBe(false);
      expect(suppressSetextHeadings(fixed), source).toBe(fixed);
    }
    // 引用块里的列表项数学块仍按数学块跳过（marked 在列表项内挂 math 扩展）。
    const quotedListMath = '> - $$\n>   x\n>   ---\n>   $$';
    expect(suppressSetextHeadings(quotedListMath)).toBe(quotedListMath);
    expect(await tokenTexts(suppressSetextHeadings(quotedListMath), 'math')).toEqual(['x\n---']);
  });

  it('重要-3 列表项围栏里缩进不足的续行不提前关围栏、不改写代码内容', async () => {
    const cases = [
      '- ```\ncode\n===\n  ```',
      '- ```\ncode\n---\n  ```',
      '- ```\n|---|---|\n===',
      '1. ```\ncode\n===\n   ```',
      '- $$\n- ```\n===\n  ---',
      '- ```\ncode\n===\n```',
    ];
    for (const source of cases) {
      expect(suppressSetextHeadings(source), source).toBe(source);
      const before = await tokenTexts(source, 'code');
      const after = await tokenTexts(suppressSetextHeadings(source), 'code');
      expect(after, source).toEqual(before);
    }
    // 代码内容里包含 `===` 且仍是一个 code token。
    const listFence = '- ```\ncode\n===\n  ```';
    expect(await tokenTexts(suppressSetextHeadings(listFence), 'code')).toEqual(['code\n===']);
    expect(await hasTokenType(suppressSetextHeadings(listFence), 'heading')).toBe(false);
  });

  it('重要-3 空行后的缩进行仍留在列表项围栏内，后续未缩进行按 marked 惰性续行', async () => {
    const source = '+ ```\n    code\n\n  > ```\n文字\n    ---\n  x';
    expect(suppressSetextHeadings(source)).toBe(source);
    expect(await tokenTexts(suppressSetextHeadings(source), 'code')).toEqual([
      '  code\n\n> ```\n文字\n  ---\nx',
    ]);
  });

  it('建议-1 深层列表项缩进的下划线也能修复（按容器缩进剥前缀再判断）', async () => {
    for (const [source, fixed] of [
      ['- 文字\n    ---', '- 文字\n\n    ---'],
      ['1. 文字\n    ---', '1. 文字\n\n    ---'],
      ['- a\n  - b\n    ---', '- a\n  - b\n\n    ---'],
      ['> - 文字\n>     ---', '> - 文字\n>\n>     ---'],
    ] as const) {
      expect(suppressSetextHeadings(source)).toBe(fixed);
      expect(await hasTokenType(source, 'heading'), source).toBe(true);
      expect(await hasTokenType(fixed, 'heading'), source).toBe(false);
      expect(suppressSetextHeadings(fixed), source).toBe(fixed);
    }
    // 顶层缩进代码行不是列表项，不处理。
    expect(suppressSetextHeadings('文字\n    ---')).toBe('文字\n    ---');
  });

  it('建议-2 补空行的换行符优先沿用上一行（混用换行时不把 LF 插入 CRLF 文档）', () => {
    expect(suppressSetextHeadings('文字\r\n---\n后续\n---')).toBe('文字\r\n\r\n---\n后续\n\n---');
    // 单行 CRLF 仍正确。
    expect(suppressSetextHeadings('文字\r\n---')).toBe('文字\r\n\r\n---');
  });
});

describe('suppressSetextHeadings 第二轮复审边界（列表数学/围栏、漏判、换行）', () => {
  it('B7 列表项里的 $$ 数学块整体跳过，不在内容里插空行', async () => {
    const source = '- $$\n  x\n  ---\n  $$';
    expect(suppressSetextHeadings(source)).toBe(source);
    expect(await tokenTypes(suppressSetextHeadings(source))).toEqual(['list']);
  });

  it('B12 列表围栏里的 `  > ``` ` 是代码内容，不提前闭合围栏、不改写代码块', async () => {
    const source = '- ```\n  > ```\n  文字\n  ---\n  ```\n文字\n---';
    const fixed = suppressSetextHeadings(source);
    expect(fixed).toBe('- ```\n  > ```\n  文字\n  ---\n  ```\n文字\n\n---');
    expect(await tokenTypes(source)).toEqual(['list', 'hr']);
    expect(await tokenTypes(fixed)).toEqual(['list', 'hr']);
    // 代码块内容（含 `> ``` ` 与 `---`）保持原样。
    expect(fixed).toContain('- ```\n  > ```\n  文字\n  ---\n  ```');
  });

  it('B20a 单横线转义后，其后的 --- 仍补空行（修复漏判并保持幂等）', async () => {
    const source = '文字\n-\n---';
    const fixed = suppressSetextHeadings(source);
    expect(fixed).toBe('文字\n\\-\n\n---');
    expect(suppressSetextHeadings(fixed)).toBe(fixed);
    expect(await tokenTypes(source)).toEqual(['heading', 'hr']);
    expect(await tokenTypes(fixed)).toEqual(['paragraph', 'hr']);
  });

  it('B9 段落续行上的单列管道不是表格表头：`| c |` 后的 --- 仍被修复', async () => {
    const source = 'a | b\n| c |\n---';
    const fixed = suppressSetextHeadings(source);
    expect(fixed).toBe('a | b\n| c |\n\n---');
    expect(await tokenTypes(source)).toEqual(['heading']);
    expect(await tokenTypes(fixed)).toEqual(['paragraph', 'hr']);
    // 真正的表头（段落首行）仍保持单列表格。
    expect(suppressSetextHeadings('| c |\n---')).toBe('| c |\n---');
  });

  it('B19a 孤立 CR 换行同样识别 setext 下划线', async () => {
    const source = '文字\r---';
    const fixed = suppressSetextHeadings(source);
    expect(fixed).toBe('文字\r\r---');
    expect(await tokenTypes(source)).toEqual(['heading']);
    expect(await tokenTypes(fixed)).toEqual(['paragraph', 'hr']);
    expect(suppressSetextHeadings(fixed)).toBe(fixed);
  });

  it('B19b CRLF 文档补的空行沿用前一行换行符（补 \\r\\n）', () => {
    expect(suppressSetextHeadings('文字\r\n---')).toBe('文字\r\n\r\n---');
    expect(suppressSetextHeadings('文字\r\n---\r\n后续\r\n===')).toBe(
      '文字\r\n\r\n---\r\n后续\r\n\r\n===',
    );
  });

  it('B3 已知边界：`文字\\n<span>\\n---` 维持现行行为（无标题，块类型由 html 变段落 + hr）', async () => {
    const source = '文字\n<span>\n---';
    const fixed = suppressSetextHeadings(source);
    expect(fixed).toBe('文字\n<span>\n\n---');
    expect(suppressSetextHeadings(fixed)).toBe(fixed);
    expect(await tokenTypes(source)).toEqual(['paragraph', 'html']);
    expect(await tokenTypes(fixed)).toEqual(['paragraph', 'hr']);
  });
});

describe('suppressSetextHeadings 第四轮复审修复（marked-math 闭合口径 / 列表末项 trimEnd）', () => {
  it('重要-1 闭合不限制 `$$` 前的字符：`> $$` / `> text $$` 同样闭合，math 内容不被插空行', async () => {
    const cases = [
      '$$\nx\n---\n> $$',
      '$$\nx\n---\n  > $$',
      '$$\nx\n---\n> > $$',
      '$$\nx\n---\n> text $$',
      '- $$\n  x\n  ---\n> $$',
      '- $$\n  x\n  ---\n  > $$',
    ];
    for (const source of cases) {
      expect(suppressSetextHeadings(source), source).toBe(source);
      expect(await hasTokenType(source, 'math'), source).toBe(true);
      expect(await hasTokenType(suppressSetextHeadings(source), 'heading'), source).toBe(false);
    }
    // math text 原样（含 `>` 前缀行），不插空行。
    expect(await tokenTexts('$$\nx\n---\n> $$', 'math')).toEqual(['x\n---\n>']);
    expect(await tokenTexts('- $$\n  x\n  ---\n> $$', 'math')).toEqual(['x\n---\n>']);
  });

  it('重要-2 列表最后一项的闭合行带尾随空白：markedList trimEnd 后照常闭合，math 内容不被改写', async () => {
    const cases = [
      '- $$\n  x\n  ---\n$$ ',
      '- $$\n  x\n  ---\n$$ \n',
      '- $$\n  x\n  ---\n$$  ',
      '- $$\n  x\n  ---\n$$  \n',
      '1. $$\n   x\n   ---\n   $$ ',
      '> - $$\n>   x\n>   ---\n>   $$ ',
      '  - $$\ra $$ b\r  > 文字\ra $$ b\r>   ---\r===\r===\r$$ \r',
    ];
    for (const source of cases) {
      expect(suppressSetextHeadings(source), source).toBe(source);
      expect(await hasTokenType(source, 'math'), source).toBe(true);
      expect(await hasTokenType(suppressSetextHeadings(source), 'heading'), source).toBe(false);
    }
    expect(await tokenTexts(suppressSetextHeadings('- $$\n  x\n  ---\n$$ '), 'math')).toEqual([
      'x\n---',
    ]);
    // 末项后空行再跟其它块：仍是末项，trimEnd 生效（后面正常段落仍修）。
    expect(suppressSetextHeadings('- $$\n  x\n  ---\n$$  \n\n文字\n---')).toBe(
      '- $$\n  x\n  ---\n$$  \n\n文字\n\n---',
    );
    // 后续换成另一列表家族（有序）或另一列表：本列表到此结束，末项仍被 trimEnd。
    for (const source of [
      '- $$\n  x\n  ---\n$$  \n1. next',
      '1. $$\n   x\n   ---\n   $$  \n2) next',
    ]) {
      expect(suppressSetextHeadings(source), source).toBe(source);
      expect(await hasTokenType(source, 'math'), source).toBe(true);
    }
  });

  it('重要-2 非末项或项内还有内容时尾随空白不闭合：仍按 setext 修复', async () => {
    for (const [source, fixed] of [
      ['- $$\n  x\n  ---\n  $$  \n- next', '- $$\n  x\n\n  ---\n  $$  \n- next'],
      ['- $$\n  x\n  ---\n  $$  \n* next', '- $$\n  x\n\n  ---\n  $$  \n* next'],
      ['- $$\n  x\n  ---\n$$  \nfollow', '- $$\n  x\n\n  ---\n$$  \nfollow'],
      ['- $$\n  x\n  ---\n$$  \n\n  follow', '- $$\n  x\n\n  ---\n$$  \n\n  follow'],
      ['1. $$\n   x\n   ---\n   $$  \n2. next', '1. $$\n   x\n\n   ---\n   $$  \n2. next'],
    ] as const) {
      expect(suppressSetextHeadings(source), source).toBe(fixed);
      expect(await hasTokenType(fixed, 'heading'), source).toBe(false);
      expect(suppressSetextHeadings(fixed), source).toBe(fixed);
    }
  });

  it('嵌套列表：内层末项 trimEnd 生效', async () => {
    const lastInner = '- outer\n  - $$\n    x\n    ---\n    $$  ';
    expect(suppressSetextHeadings(lastInner)).toBe(lastInner);
    expect(await tokenTexts(lastInner, 'math')).toEqual(['x\n---']);

    const nestedLast = '- outer\n  - $$\n    x\n    ---\n    $$  \n- next';
    expect(suppressSetextHeadings(nestedLast)).toBe(nestedLast);
    expect(await tokenTexts(nestedLast, 'math')).toEqual(['x\n---']);
  });
});

describe('suppressSetextHeadings 第五轮复审修复（多字母罗马数字列表标记）', () => {
  it('重要-1 列表末项后跟多字母罗马数字列表项：末项照常 trimEnd 闭合，math 内容不改写', async () => {
    const cases = [
      '- $$\n  x\n  ---\n  $$  \nII. next',
      '- $$\n  x\n  ---\n  $$  \nIV. next',
      '- $$\n  x\n  ---\n  $$  \nii. next',
      '- $$\n  x\n  ---\n  $$ \niii) next',
      // 单字母 / 不同列表类型同样是后续列表首项，末项闭合。
      '- $$\n  x\n  ---\n  $$  \na. next',
      '- $$\n  x\n  ---\n  $$  \nA. next',
      'a. $$\n   x\n   ---\n   $$  \nII. next',
    ];
    for (const source of cases) {
      expect(suppressSetextHeadings(source), source).toBe(source);
      expect(await tokenTexts(source, 'math'), source).toEqual(['x\n---']);
      expect(suppressSetextHeadings(suppressSetextHeadings(source)), source).toBe(source);
    }
  });

  it('重要-1 对照：同类型同标点的列表后续项（b. / II.）不是末项，不闭合、仍按 setext 修复', async () => {
    for (const [source, fixed] of [
      ['a. $$\n   x\n   ---\n   $$  \nb. next', 'a. $$\n   x\n\n   ---\n   $$  \nb. next'],
      ['I. $$\n   x\n   ---\n   $$  \nII. next', 'I. $$\n   x\n\n   ---\n   $$  \nII. next'],
    ] as const) {
      expect(suppressSetextHeadings(source), source).toBe(fixed);
      expect(await hasTokenType(fixed, 'heading'), source).toBe(false);
      expect(suppressSetextHeadings(fixed), source).toBe(fixed);
    }
  });

  it('建议-1 字母 / 罗马数字列表项里的数学块与围栏同样按容器跳过，不插空行', async () => {
    for (const source of [
      'a. $$\n   x\n   ---\n   $$',
      'A. $$\n   x\n   ---\n   $$',
      'II. $$\n    x\n    ---\n    $$',
      'iv) $$\n    x\n    ---\n    $$',
    ]) {
      expect(suppressSetextHeadings(source), source).toBe(source);
      expect(await tokenTexts(source, 'math'), source).toEqual(['x\n---']);
      expect(await hasTokenType(suppressSetextHeadings(source), 'heading'), source).toBe(false);
    }
    for (const source of [
      'a. ```\n   code\n   ---\n   ```',
      'II. ```\n    code\n    ---\n    ```',
    ]) {
      expect(suppressSetextHeadings(source), source).toBe(source);
      expect(await tokenTexts(suppressSetextHeadings(source), 'code'), source).toEqual([
        'code\n---',
      ]);
      expect(await hasTokenType(suppressSetextHeadings(source), 'heading'), source).toBe(false);
    }
  });

  it('建议-3 无序 * / + 与 1) / 字母 / 罗马数字列表本身的末项尾随空白闭合', async () => {
    const cases = [
      '* $$\n  x\n  ---\n$$ ',
      '+ $$\n  x\n  ---\n$$  ',
      '1) $$\n   x\n   ---\n   $$ ',
      '1) $$\n   x\n   ---\n   $$  ',
      'a. $$\n   x\n   ---\n   $$  ',
      'I. $$\n   x\n   ---\n   $$  ',
      'II. $$\n    x\n    ---\n    $$ ',
      // 标点不同属另一列表，末项照常结束（`1)` 与 `2.` 不混作同一列表）。
      '1) $$\n   x\n   ---\n   $$  \n2. next',
    ];
    for (const source of cases) {
      expect(suppressSetextHeadings(source), source).toBe(source);
      expect(await tokenTexts(source, 'math'), source).toEqual(['x\n---']);
    }
  });
});

describe('suppressSetextHeadings 幂等性（A1–A32 / B1–B22 / C1–C10 / D1–D13 矩阵）', () => {
  const matrix: Array<[string, string]> = [
    ['A1', '常规文字\n---'],
    ['A2', '常规文字\n==='],
    ['A3a', '常规文字\n-'],
    ['A3b', '常规文字\n--'],
    ['A4', '第一行\n第二行\n---'],
    ['A5', '常规文字\r\n---\r\n'],
    ['A6', '| 列 |\n---'],
    ['A7', '| a | b |\n---'],
    ['A8', '| a | b |\n|---|---|\n| 1 | 2 |\n---'],
    ['A9', '$$\n文字\n---\n$$'],
    ['A10', '$$\nx\n---\n$$\n后续\n---'],
    ['A11', '$$\nx\n---'],
    ['A12', '<!--\n文字\n---\n-->'],
    ['A13', '<!--\n文字\n---\n-->\n后续\n---'],
    ['A14', '<div>\n文字\n---\n</div>'],
    ['A15', '<div>\n文字\n---\n</div>\n后续\n---'],
    ['A16', '<span>常规文字</span>\n---'],
    ['A17', '<kbd>Ctrl</kbd> + C\n---'],
    ['A18a', '<span>\n文字\n---'],
    ['A18b', '<br>\n文字\n---'],
    ['A19', '```inline```\n文字\n---'],
    ['A20', '```\n> ```\n文字\n---\n```'],
    ['A21', '> ```\n文字\n---'],
    ['A22', '> ```\n> 文字\n> ---\n> ```\n文字\n---'],
    ['A23', '- ```\n  code\n  ---\n  ```\n文字\n---'],
    ['A24', '  ```\ncode\n---\n  ```\n文字\n---'],
    ['A25a', '- 项一\n- 项二\n---'],
    ['A25b', '1. a\n2. b\n---'],
    ['A25c', '- 文字\n  ---'],
    ['A25d', '1. 文字\n   ==='],
    ['A25e', '> - 文字\n>   ---'],
    ['A26a', '> 文字\n> ---'],
    ['A26b', '> > 文字\n> > ---'],
    ['A26c', '> 引用\n---'],
    ['A27', '[a]: https://example.com\n---'],
    ['A28', '文字\n# 标题\n---'],
    ['A29', '~~~\n文字\n===\n~~~'],
    ['A30a', '文字\n    ---'],
    ['A30b', '文字\n\t---'],
    ['A31a', '文字\n- - -'],
    ['A31b', '文字\n***'],
    ['A31c', '文字\n\n---'],
    ['A31d', '---'],
    ['A32a', '文字\n---\n---'],
    ['A32b', '文字\n---\n后续\n==='],
    ['B1', '- 项\n  ```\n  code\n文字\n---'],
    ['B2', '- ```\n  代码\n文字\n---'],
    ['B3', '文字\n<span>\n---'],
    ['B4', '> 文字\n<span>\n---'],
    ['B5a', '<search>\n文字\n---'],
    ['B5b', '<search class="x">\n文字\n---'],
    ['B6', '$$ \n文字\n---\n$$'],
    ['B7', '- $$\n  x\n  ---\n  $$'],
    ['B8', '$$x$$\n---'],
    ['B9', 'a | b\n| c |\n---'],
    ['B10', '| 列 |\n| --- |\n| 1 |\n---'],
    ['B11', '> > ```\n> > 文字\n> > ---\n> > ```\n文字\n---'],
    ['B12', '- ```\n  > ```\n  文字\n  ---\n  ```\n文字\n---'],
    ['B13', '文字\n<span>  \n---'],
    ['B14', '<a href="x">文字</a>\n---'],
    ['B15', '<img src="x.png">\n文字\n---'],
    ['B16a', '文字 <!-- c -->\n---'],
    ['B16b', '文字\n<!-- c -->\n---'],
    ['B17a', '<script>\nx\n---\n</script>'],
    ['B17b', '<script>x</script>\n文字\n---'],
    ['B18a', '<?php\n文字\n---\n?>'],
    ['B18b', '<!DOCTYPE html>\n文字\n---'],
    ['B18c', '<![CDATA[\n文字\n---\n]]>'],
    ['B19a', '文字\r---'],
    ['B19b', '文字\r\n---'],
    ['B20a', '文字\n-\n---'],
    ['B20b', '文字\n--\n---'],
    ['B20c', '文字\n===\n---'],
    ['B20d', '- 文字\n    ---'],
    ['B20e', '1. 文字\n    ---'],
    ['B20f', '- a\n  - b\n    ---'],
    ['B20g', '> - 文字\n>     ---'],
    ['B21', '```\n文字\n---\n```~'],
    ['B22', '> 文字\n>---'],
    ['C1', '$$\na $$ b\n---\nc\n---\n$$'],
    ['C2', '$$\nx\n---\n$$  '],
    ['C3', '> $$\n> x\n> ---\n> $$'],
    ['C4', '> - $$\n>   x\n>   ---\n>   $$'],
    ['C5', '- ```\ncode\n===\n  ```'],
    ['C6', '- $$\n- ```\n===\n  ---'],
    ['C7', '- $$\n  x\n  ---\n$$'],
    ['C8', '- $$\n  x\n$$  \n文字\n  ---\n$$'],
    ['C9', '+ ```\n    code\n\n  > ```\n文字\n    ---\n  x'],
    ['C10', '文字\r\n---\n后续\n---'],
    ['D1', '$$\nx\n---\n> $$'],
    ['D2', '$$\nx\n---\n> text $$'],
    ['D3', '- $$\n  x\n  ---\n> $$'],
    ['D4', '- $$\n  x\n  ---\n$$ '],
    ['D5', '- $$\n  x\n  ---\n$$  '],
    ['D6', '- $$\n  x\n  ---\n$$  \n\n文字\n---'],
    ['D7', '- $$\n  x\n  ---\n  $$  \n- next'],
    ['D8', '1. $$\n   x\n   ---\n   $$ '],
    ['D9', '> - $$\n>   x\n>   ---\n>   $$ '],
    ['D10', '  - $$\ra $$ b\r  > 文字\ra $$ b\r>   ---\r===\r===\r$$ \r'],
    ['D11', '- outer\n  - $$\n    x\n    ---\n    $$  '],
    ['D12', '- outer\n  - $$\n    x\n    ---\n    $$  \n- next'],
    ['D13', '- outer\n  - $$\n    x\n    ---\n    $$  \n  - next'],
  ];

  it('所有矩阵输入都满足 f(f(x)) === f(x)', () => {
    for (const [name, source] of matrix) {
      const once = suppressSetextHeadings(source);
      expect(suppressSetextHeadings(once), name).toBe(once);
    }
  });
});

describe('Markdown.svelte 接入', () => {
  it('传给 streamdown 的内容经 suppressSetextHeadings 预处理，fallback 仍是原文', () => {
    const markdown = markdownSource();
    expect(markdown).toContain("import { suppressSetextHeadings } from './markdown-setext'");
    expect(markdown).toContain('const renderContent = $derived(suppressSetextHeadings(content));');
    expect(markdown).toContain('content={renderContent}');
  });
});
