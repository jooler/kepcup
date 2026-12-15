import { describe, expect, it } from 'vitest';
import {
  decodeCssEscapes,
  isSafeCssUrl,
  isSafeMediaUrl,
  PREVIEW_PURIFY_CONFIG,
  sanitizeCssText,
  sanitizeDocxStyleSheet,
  sanitizePreviewHtml,
  sanitizeRenderedDom,
  type SanitizableElement,
} from './preview-sanitize';

function fakeElement(
  tagName: string,
  attrs: Record<string, string> = {},
  children: FakeNode[] = [],
  textContent: string | null = null,
): FakeNode {
  const attributeMap = new Map(Object.entries(attrs));
  const node = {
    tagName,
    children,
    textContent,
    removed: false,
    getAttributeNames: () => [...attributeMap.keys()],
    getAttribute: (name: string) => attributeMap.get(name) ?? null,
    removeAttribute: (name: string) => {
      attributeMap.delete(name);
    },
    setAttribute: (name: string, value: string) => {
      attributeMap.set(name, value);
    },
    remove: () => {
      node.removed = true;
    },
    attrs: attributeMap,
  };
  return node;
}

interface FakeNode extends SanitizableElement {
  removed: boolean;
  attrs: Map<string, string>;
}

describe('URL / CSS 消毒', () => {
  it('媒体 URL 只放行 data: image/video/audio、blob 与本地锚点', () => {
    expect(isSafeMediaUrl('data:image/png;base64,AAAA')).toBe(true);
    expect(isSafeMediaUrl('blob:http://localhost/abc')).toBe(true);
    expect(isSafeMediaUrl('#slide1')).toBe(true);
    expect(isSafeMediaUrl('https://evil.example/x.png')).toBe(false);
    expect(isSafeMediaUrl('javascript:alert(1)')).toBe(false);
    expect(isSafeMediaUrl('java\tscript:alert(1)')).toBe(false);
    expect(isSafeMediaUrl('data:text/html,<script>alert(1)</script>')).toBe(false);
  });

  it('拒绝 data:image/svg+xml（可内嵌脚本 / 外链），光栅图片与音视频放行', () => {
    expect(isSafeMediaUrl('data:image/svg+xml;base64,AAAA')).toBe(false);
    expect(isSafeMediaUrl('data:image/svg+xml,<svg onload=alert(1)>')).toBe(false);
    expect(isSafeCssUrl('data:image/svg+xml;base64,AAAA')).toBe(false);
    expect(isSafeMediaUrl('data:video/mp4;base64,AAAA')).toBe(true);
    expect(isSafeMediaUrl('data:image/webp;base64,AAAA')).toBe(true);
    // 空 MIME / 缺 MIME 的 data URL 一律不放行
    expect(isSafeMediaUrl('data:;base64,AAAA')).toBe(false);
    expect(isSafeMediaUrl('data:,hello')).toBe(false);
  });

  it('CSS URL 只放行图片 / 字体 data、blob 与锚点', () => {
    expect(isSafeCssUrl('data:image/png;base64,AAAA')).toBe(true);
    expect(isSafeCssUrl('data:font/woff2;base64,AAAA')).toBe(true);
    expect(isSafeCssUrl('https://evil.example/font.woff2')).toBe(false);
    expect(isSafeCssUrl('javascript:alert(1)')).toBe(false);
  });

  it('decodeCssEscapes 还原十六进制 / 字符转义，保留字符串内转义，并循环解到不动点', () => {
    expect(decodeCssEscapes('u\\72 l(x) @\\69 mport')).toBe('url(x) @import');
    expect(decodeCssEscapes('content: "\\9"')).toBe('content: "\\9"');
    expect(decodeCssEscapes('\\\\75 rl(x)')).toBe('url(x)');
  });

  it('sanitizeCssText 去掉 @import、外部 url、expression 与 behavior', () => {
    const css = [
      '@import url("https://evil.example/a.css");',
      '.a { background: url(https://evil.example/x.png); }',
      '.b { background: url("data:image/png;base64,AAAA"); }',
      '.c { width: expression(alert(1)); behavior: url(x.htc); }',
      '.d { background: url(javascript:alert(1)); }',
    ].join('\n');
    const cleaned = sanitizeCssText(css);
    expect(cleaned).not.toContain('@import');
    expect(cleaned).not.toContain('evil.example');
    expect(cleaned).not.toContain('expression(');
    expect(cleaned).not.toContain('javascript:');
    expect(cleaned).toContain('data:image/png;base64,AAAA');
  });

  it('sanitizeCssText 拦住 CSS 转义与 image-set / src() 绕过', () => {
    const css = [
      'u\\72 l(https://evil.example/a.png)',
      '@\\69 mport "https://evil.example/b.css";',
      '.a { background-image: image-set(url(https://evil.example/c.png) 1x); }',
      '.b { src: url(https://evil.example/d.woff2); }',
      '.c { background: -webkit-image-set(url(https://evil.example/e.png) 1x); }',
      '@font-face { font-family: Evil; src: url(https://evil.example/f.woff2); }',
      '.d { background: url(data:image/svg+xml;base64,AAAA); }',
      '.e { position: fixed; inset: 0; }',
      '.f { background: linear-gradient(red, url(https://evil.example/nested.png)); }',
      '.g { background: \\75 rl(https://evil.example/double.png); }',
      '.h { background: \\\\\\75 rl(https://evil.example/triple.png); }',
      `.i { background: ${'\\'.repeat(256)}75 rl(https://evil.example/many.png); }`,
    ].join('\n');
    const cleaned = sanitizeCssText(css);
    expect(cleaned).not.toContain('evil.example');
    expect(cleaned).not.toContain('image-set');
    expect(cleaned).not.toContain('src(');
    expect(cleaned).not.toContain('@font-face');
    expect(cleaned).not.toContain('svg+xml');
    expect(cleaned).not.toContain('position: fixed');
  });
});

describe('sanitizeDocxStyleSheet（docx 样式作用域隔离）', () => {
  it('合法 docx 样式保留并统一加 .docx-preview-body 作用域前缀', () => {
    const css = [
      '.docx-wrapper { background: gray; padding: 30px; }',
      '.docx-wrapper>section.docx { background: white; }',
      '.docx table td, .docx table th { vertical-align: top; }',
      'p.docx_list:before { content: "\\9"; display: inline-block; }',
      '.docx { --docx-primary-color: #1f4e79; color: #1f4e79; }',
    ].join('\n');
    const cleaned = sanitizeDocxStyleSheet(css);
    expect(cleaned).toContain(
      '.docx-preview-body .docx-wrapper { background: gray; padding: 30px }',
    );
    expect(cleaned).toContain('.docx-preview-body .docx-wrapper>section.docx');
    expect(cleaned).toContain(
      '.docx-preview-body .docx table td, .docx-preview-body .docx table th',
    );
    expect(cleaned).toContain('.docx-preview-body p.docx_list:before');
    expect(cleaned).toContain('--docx-primary-color: #1f4e79');
    // 每一条输出的规则都必须带作用域前缀
    for (const line of cleaned.split('\n')) {
      if (line.trim() === '') continue;
      expect(line.startsWith('.docx-preview-body ')).toBe(true);
    }
  });

  it('通过 styleId / 颜色值拼出的选择器无法越出预览容器', () => {
    const css = [
      'body { display: none; }',
      '* { color: red; }',
      '.docx p.docx_evil{color:red} body { display: none; }',
      '.docx p.docx_x} html { background: black; }',
      '.docx span { color: red; } .docx span { color: blue; }',
    ].join('\n');
    const cleaned = sanitizeDocxStyleSheet(css);
    const lines = cleaned.split('\n').filter((line) => line.trim() !== '');
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      const selectorPart = line.slice(0, line.indexOf('{'));
      for (const selector of selectorPart.split(',')) {
        expect(selector.trim().startsWith('.docx-preview-body ')).toBe(true);
      }
    }
    // 原始 body / html 规则不能以未加作用域的选择器出现（要么被前缀束缚在预览内）
    expect(cleaned).not.toMatch(/(^|\n)\s*(?:body|html|\*)\s*\{/);
  });

  it('丢弃 at-rule、危险函数、外链 URL 与 fixed/sticky 定位声明', () => {
    const css = [
      '@font-face { font-family: Evil; src: url(https://evil.example/f.woff2); }',
      '@page { size: A4; }',
      '@media screen { .docx { color: red; } }',
      '.docx { background: url(https://evil.example/x.png); color: blue; }',
      '.docx2 { background: url(u\\72 l(https://evil.example/y.png)); }',
      '.docx3 { background-image: image-set(url(https://evil.example/z.png) 1x); width: 10px; }',
      '.docx4 { position: fixed; color: green; }',
      '.docx5 { color: red; } /* comment */',
    ].join('\n');
    const cleaned = sanitizeDocxStyleSheet(css);
    expect(cleaned).not.toContain('@font-face');
    expect(cleaned).not.toContain('@page');
    expect(cleaned).not.toContain('@media');
    expect(cleaned).not.toContain('evil.example');
    expect(cleaned).not.toContain('image-set');
    expect(cleaned).not.toContain('position');
    expect(cleaned).toContain('color: blue');
    expect(cleaned).toContain('width: 10px');
    expect(cleaned).toContain('color: green');
    expect(cleaned).toContain('color: red');
  });

  it('非法选择器（含括号 / 引号 / 分号 / 反斜杠）整条丢弃', () => {
    const css = [
      '.docx:not(body) { color: red; }',
      'a[href] { color: red; }',
      '.docx; { color: red; }',
      '.docx \\7b color: red } { color: red; }',
      '.docx_ok { color: green; }',
    ].join('\n');
    const cleaned = sanitizeDocxStyleSheet(css);
    expect(cleaned).not.toContain('a[href]');
    expect(cleaned).not.toContain(':not');
    expect(cleaned).toContain('.docx-preview-body .docx_ok');
  });
});

describe('sanitizeRenderedDom', () => {
  it('移除危险标签、事件属性与危险 URL，保留安全节点', () => {
    const script = fakeElement('SCRIPT', { src: 'https://evil.example/x.js' });
    const anchor = fakeElement('a', { href: 'https://evil.example' }, [], 'link');
    const img = fakeElement('img', {
      src: 'data:image/png;base64,AAAA',
      onerror: 'alert(1)',
      srcset: 'https://evil.example/x.png 2x',
      alt: 'pic',
    });
    const evilImg = fakeElement('img', { src: 'https://evil.example/x.png' });
    const style = fakeElement(
      'style',
      {},
      [],
      '@import url(https://evil.example/a.css); .x{color:red}',
    );
    const styledDiv = fakeElement('div', {
      style: 'background:url(https://evil.example/bg.png); color: red;',
      class: 'keep',
    });
    const use = fakeElement('use', { 'xlink:href': 'https://evil.example/sprite.svg#a' });
    const localUse = fakeElement('use', { 'xlink:href': '#local' });
    const iframe = fakeElement('iframe', { src: 'https://evil.example' });
    const root = {
      children: [script, anchor, img, evilImg, style, styledDiv, use, localUse, iframe],
    };

    sanitizeRenderedDom(root);

    expect(script.removed).toBe(true);
    expect(iframe.removed).toBe(true);
    expect(anchor.attrs.has('href')).toBe(false);
    expect(img.attrs.get('src')).toBe('data:image/png;base64,AAAA');
    expect(img.attrs.has('onerror')).toBe(false);
    expect(img.attrs.has('srcset')).toBe(false);
    expect(img.attrs.get('alt')).toBe('pic');
    expect(evilImg.attrs.has('src')).toBe(false);
    expect(style.textContent).not.toContain('@import');
    expect(styledDiv.attrs.get('style')).not.toContain('evil.example');
    expect(styledDiv.attrs.get('style')).toContain('color: red');
    expect(styledDiv.attrs.get('class')).toBe('keep');
    expect(use.attrs.has('xlink:href')).toBe(false);
    expect(localUse.attrs.get('xlink:href')).toBe('#local');
  });

  it('递归清掉嵌套的危险节点', () => {
    const nestedScript = fakeElement('script');
    const wrapper = fakeElement('div', {}, [nestedScript]);
    sanitizeRenderedDom({ children: [wrapper] });
    expect(nestedScript.removed).toBe(true);
  });
});

describe('sanitizePreviewHtml', () => {
  it('用给定 purifier 并传入收紧后的配置', async () => {
    const calls: Array<{ html: string; config: Record<string, unknown> | undefined }> = [];
    const result = await sanitizePreviewHtml('<p>raw</p>', {
      sanitize: (html, config) => {
        calls.push({ html, config });
        return '<p>clean</p>';
      },
    });
    expect(result).toBe('<p>clean</p>');
    expect(calls[0]?.html).toBe('<p>raw</p>');
    expect(calls[0]?.config).toBe(PREVIEW_PURIFY_CONFIG);
    expect((PREVIEW_PURIFY_CONFIG.FORBID_TAGS as string[]).includes('script')).toBe(true);
  });

  it('没有可用 purifier 时抛错而不是放行原始 HTML', async () => {
    await expect(sanitizePreviewHtml('<p>x</p>', {} as never)).rejects.toThrow(
      'HTML sanitizer unavailable',
    );
  });
});
