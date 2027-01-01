import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { composerDocToMarkdown } from './composer-editor';
import { composerTextToMarkdown } from './user-markdown';

/**
 * 用户消息里的链接 URL 回归：含下划线（以及 `-` `.` `~` `%` `&` 等合法字符）
 * 的地址经「Composer 文档 → 发送 markdown → 渲染前预处理 → streamdown 词法」
 * 后，链接 href 与链接文字必须保持原文。
 *
 * 旧版发送链路（TipTap `getMarkdown()`）会把 `_` 转义成 `\_`：链接文字带出
 * 反斜杠，href 经 `new URL()` 时 `\` 被当作路径分隔符变成 `/_`，链接打不开。
 */

interface LexToken {
  type: string;
  raw?: string;
  text?: string;
  href?: string;
  tokens?: LexToken[];
}
type LexFn = (markdown: string) => LexToken[];

let cachedLex: Promise<LexFn> | null = null;

function loadLex(): Promise<LexFn> {
  cachedLex ??= (async () => {
    // package exports 不含 `.`，走已导出的子路径拿到 dist 目录再取 marked/index.js。
    const remendUrl = import.meta.resolve('streamdown-svelte/remend');
    const mod = (await import(new URL('./marked/index.js', remendUrl).href)) as { lex: LexFn };
    if (typeof mod.lex !== 'function') {
      throw new Error(
        'streamdown-svelte 内部布局变了：marked/index.js 不再导出 lex，请更新测试加载器',
      );
    }
    return mod.lex;
  })();
  return cachedLex;
}

type RenderHtmlToken = (token: LexToken, options: { renderHtml: boolean }) => string;
let cachedRenderHtmlToken: Promise<RenderHtmlToken> | null = null;

function loadRenderHtmlToken(): Promise<RenderHtmlToken> {
  cachedRenderHtmlToken ??= (async () => {
    const remendUrl = import.meta.resolve('streamdown-svelte/remend');
    const mod = (await import(new URL('./security/html.js', remendUrl).href)) as {
      renderHtmlToken: RenderHtmlToken;
    };
    if (typeof mod.renderHtmlToken !== 'function') {
      throw new Error('streamdown-svelte 内部布局变了：security/html.js 不再导出 renderHtmlToken');
    }
    return mod.renderHtmlToken;
  })();
  return cachedRenderHtmlToken;
}

function findLinks(tokens: readonly LexToken[]): LexToken[] {
  const links: LexToken[] = [];
  for (const token of tokens) {
    if (token.type === 'link') links.push(token);
    if (token.tokens !== undefined) links.push(...findLinks(token.tokens));
  }
  return links;
}

/** 按发送链路拿到用户消息 markdown，再取 streamdown 词法里的第一个链接。 */
async function renderedLink(text: string, fromComposerDoc = true): Promise<LexToken> {
  const markdown = fromComposerDoc
    ? composerDocToMarkdown({
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
      })
    : text;
  const messageMarkdown = composerTextToMarkdown(markdown, []);
  const lex = await loadLex();
  const links = findLinks(lex(messageMarkdown));
  expect(links).toHaveLength(1);
  return links[0]!;
}

/** 链接 token 的可见文字（首个子 text token 的 text）。 */
function linkText(link: LexToken): string {
  const child = link.tokens?.[0];
  return child?.text ?? '';
}

describe('消息链接 URL：下划线等合法字符原样显示、href 不变', () => {
  it('微信文章链接里的下划线不会被插斜杠', async () => {
    const url = 'https://mp.weixin.qq.com/s/XyUHuedQMISG1GG_kDLVVA';
    const link = await renderedLink(url);
    expect(link.href).toBe(url);
    expect(linkText(link)).toBe(url);
    expect(new URL(link.href ?? '').href).toBe(url);
  });

  it('下划线在中间 / 开头 / 连续出现，以及 - . ~ % & ? # 都保留', async () => {
    const urls = [
      'https://example.com/a_b_c',
      'https://example.com/_leading',
      'https://example.com/a__b',
      'https://example.com/a-b_c.d~e%20f?x=1&y=2#z',
    ];
    for (const url of urls) {
      const link = await renderedLink(url);
      expect(link.href).toBe(url);
      expect(linkText(link)).toBe(url);
      expect(new URL(link.href ?? '').href).toBe(url);
    }
  });

  it('URL 结尾的下划线：原文保留，渲染不含 `/_`（GFM 按尾随标点排除）', async () => {
    const url = 'https://example.com/ends_with_';
    const link = await renderedLink(url);
    expect(link.href).toBe('https://example.com/ends_with');
    expect(link.href).not.toContain('/_');
    expect(composerTextToMarkdown(url, [])).toBe(url);
  });

  it('历史消息里的 `\\_` 转义形态经预处理后 href 与文字恢复原文', async () => {
    const url = 'https://mp.weixin.qq.com/s/XyUHuedQMISG1GG_kDLVVA';
    const escaped = 'https://mp.weixin.qq.com/s/XyUHuedQMISG1GG\\_kDLVVA';
    // 直接交给 streamdown 就是旧 bug 的形态：词法把 `\_` 留在 href 里，链接组件
    // 再经 `new URL()` 解析（WHATWG URL 对 https 把 `\` 当路径分隔符）变成 `/_`。
    const lex = await loadLex();
    const broken = findLinks(lex(escaped))[0]!;
    expect(broken.href).toBe('https://mp.weixin.qq.com/s/XyUHuedQMISG1GG\\_kDLVVA');
    expect(new URL(broken.href ?? '').href).toBe(
      'https://mp.weixin.qq.com/s/XyUHuedQMISG1GG/_kDLVVA',
    );

    const link = await renderedLink(escaped, false);
    expect(link.href).toBe(url);
    expect(linkText(link)).toBe(url);
  });
});

/** 把一段文本按 Composer 文档 → 发送 markdown 的正式链路转成发送内容。 */
function sentMarkdown(text: string): string {
  return composerDocToMarkdown({
    type: 'doc',
    content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
  });
}

/** 展平词法树（含嵌套 token）。 */
function flatten(tokens: readonly LexToken[]): LexToken[] {
  const out: LexToken[] = [];
  for (const token of tokens) {
    out.push(token);
    if (token.tokens !== undefined) out.push(...flatten(token.tokens));
  }
  return out;
}

describe('用户消息的文本按字面显示（仅 URL 片段原样输出）', () => {
  it('行内强调 / 代码 / 删除线不生效，字符以转义节点保留', async () => {
    const lex = await loadLex();
    for (const text of ['2*3*4', '**粗体**', '`x`', '~~x~~']) {
      const tokens = flatten(lex(composerTextToMarkdown(sentMarkdown(text), [])));
      const types = tokens.map((token) => token.type);
      expect(types, text).not.toContain('em');
      expect(types, text).not.toContain('strong');
      expect(types, text).not.toContain('codespan');
      expect(types, text).not.toContain('del');
      expect(
        tokens.some((token) => token.type === 'escape'),
        text,
      ).toBe(true);
    }
  });

  it('链接 / 图片语法不生效：不产生链接文字与图片', async () => {
    const lex = await loadLex();
    const linkTokens = flatten(
      lex(composerTextToMarkdown(sentMarkdown('[文字](https://example.com)'), [])),
    );
    expect(
      linkTokens.some((token) => token.type === 'link' && (token.text ?? '').includes('文字')),
    ).toBe(false);
    const imageTokens = flatten(
      lex(composerTextToMarkdown(sentMarkdown('![图](https://example.com/x.png)'), [])),
    );
    expect(imageTokens.some((token) => token.type === 'image')).toBe(false);
  });

  it('尖括号文本（<path> / <sha> / <String>）发送侧转义，不会成为 HTML token', async () => {
    const lex = await loadLex();
    const cases: Array<[string, string]> = [
      ['把 <path> 换成 <你的路径>', '&lt;path&gt;'],
      ['git log <sha> ^<sha>', '&lt;sha&gt;'],
      ['返回 List<String> 就行', '&lt;String&gt;'],
    ];
    for (const [text, escaped] of cases) {
      const tokens = flatten(lex(composerTextToMarkdown(sentMarkdown(text), [])));
      expect(
        tokens.some((token) => token.type === 'html' || token.type === 'tag'),
        text,
      ).toBe(false);
      expect(tokens.map((token) => token.text ?? '').join(''), text).toContain(escaped);
    }
  });

  it('未转义的尖括号文本在用户气泡里 renderHtml=false 按字面输出（不丢字）', async () => {
    const lex = await loadLex();
    const renderHtmlToken = await loadRenderHtmlToken();
    const tokens = flatten(lex('把 <path> 换成 <你的路径>')).filter(
      (token) => token.tokens === undefined,
    );
    const htmlTokens = tokens.filter((token) => token.type === 'html');
    expect(htmlTokens.length).toBeGreaterThan(0);
    for (const token of htmlTokens) {
      expect(renderHtmlToken(token, { renderHtml: false })).toContain('&lt;');
    }
    const visible = tokens
      .map((token) =>
        token.type === 'html' ? renderHtmlToken(token, { renderHtml: false }) : (token.text ?? ''),
      )
      .join('');
    expect(visible).toBe('把 &lt;path&gt; 换成 <你的路径>');
  });

  it('Markdown 组件：用户气泡关闭 raw HTML 渲染，Bot 消息默认不变', () => {
    const source = readFileSync(new URL('./Markdown.svelte', import.meta.url), 'utf8');
    expect(source).toContain('renderHtml={userMessage ? false : undefined}');
  });
});
