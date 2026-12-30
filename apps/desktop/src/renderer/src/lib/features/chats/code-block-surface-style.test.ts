import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ACCENT_COLORS, type AccentColor } from '../../avatars/presets';
import type { MentionChipSurface } from './mention-chip-pill';
import {
  DARK_SURFACE_SHIKI_THEME,
  INVERTED_SHIKI_THEME,
  resolveMarkdownShikiTheme,
} from './code-block-theme';

/**
 * 用户气泡 / Bot↔Bot 发起方气泡里的代码块（streamdown code-block）：
 *
 * - 包默认代码块底色 / 边框 / 动作按钮 / 行号用页面主题语义 token，shiki 主题也
 *   只跟页面明暗走。用户气泡底色可以是强调色（亮色主题下黑白气泡是深底浅字），
 *   与页面表面相反：无语言 / 不支持语言的代码走 plaintext token（无内联 color，
 *   继承气泡前景色），压在页面浅色卡片上就是浅底浅字。暗色主题的黑白气泡
 *   （浅底深字）是同一个问题的镜像。
 * - 修法：代码块 chrome 按容器当前前景色 currentColor 混色，token 主题对由
 *   resolveMarkdownShikiTheme 按气泡表面选择（黑白 / 项目组反转、固定强调色
 *   恒用深色主题），页面表面宿主（Bot 气泡等）保持 streamdown 默认。
 *
 * 这里没有 DOM / CSS 引擎，沿用 markdown-table-surface-style.test.ts 的做法：
 * 纯函数行为测试 + 对 app.css 规则与组件接线的静态断言。
 */

function read(name: string): string {
  return readFileSync(new URL(name, import.meta.url), 'utf8');
}

function accent(id: AccentColor['id']): AccentColor {
  const found = ACCENT_COLORS.find((color) => color.id === id);
  if (found === undefined) throw new Error(`未知强调色 ${id}`);
  return found;
}

function bubble(surfaceAccent: AccentColor | null): MentionChipSurface {
  return { accent: surfaceAccent, isUserBubble: true };
}

describe('resolveMarkdownShikiTheme（按气泡表面选择 shiki 主题对）', () => {
  it('不传 surface 或非用户气泡时返回 undefined：Bot 气泡等页面表面沿用默认对', () => {
    expect(resolveMarkdownShikiTheme({})).toBeUndefined();
    expect(resolveMarkdownShikiTheme({ invertTheme: false, surface: null })).toBeUndefined();
    expect(
      resolveMarkdownShikiTheme({
        surface: { accent: accent('red'), isUserBubble: false },
      }),
    ).toBeUndefined();
  });

  it('提问卡 invertTheme 返回反转主题对（页面亮用 github-dark，页面暗用 github-light）', () => {
    expect(resolveMarkdownShikiTheme({ invertTheme: true, surface: null })).toEqual([
      'github-dark',
      'github-light',
    ]);
    expect(resolveMarkdownShikiTheme({ invertTheme: true, surface: bubble(accent('red')) })).toBe(
      INVERTED_SHIKI_THEME,
    );
  });

  it('黑白（mono）与项目组（accent=null）气泡底色随主题取反 → 反转主题对', () => {
    expect(resolveMarkdownShikiTheme({ surface: bubble(accent('mono')) })).toEqual([
      'github-dark',
      'github-light',
    ]);
    expect(resolveMarkdownShikiTheme({ surface: bubble(null) })).toEqual([
      'github-dark',
      'github-light',
    ]);
  });

  it('固定强调色气泡（白字）亮 / 暗页面都配深色 token 主题', () => {
    const fixed = ACCENT_COLORS.filter((color) => color.id !== 'mono');
    expect(fixed.length).toBeGreaterThan(0);
    for (const color of fixed) {
      expect(resolveMarkdownShikiTheme({ surface: bubble(color) }), color.id).toEqual([
        'github-dark',
        'github-dark',
      ]);
    }
  });

  it('亮色页面下用户气泡一律用 github-dark token；暗色页面只有固定色气泡仍用 github-dark', () => {
    // 主题对下标 0 = 页面亮色、1 = 页面暗色（streamdown 按 html.dark 取）。
    expect(INVERTED_SHIKI_THEME).toEqual(['github-dark', 'github-light']);
    expect(DARK_SURFACE_SHIKI_THEME).toEqual(['github-dark', 'github-dark']);
  });
});

const CSS = read('../../../app.css');
const RULES_CSS = CSS.replace(/\/\*[\s\S]*?\*\//g, '');

/** 按选择器列表精确匹配一条规则，返回声明块（同选择器多条规则合并）。 */
function declarations(scope: string, target: string): string {
  const wanted = `${scope} ${target}`.replace(/\s+/g, ' ');
  const bodies: string[] = [];
  for (const match of RULES_CSS.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selectors = match[1]!.split(',').map((selector) => selector.trim().replace(/\s+/g, ' '));
    if (selectors.includes(wanted)) bodies.push(match[2]!);
  }
  if (bodies.length === 0) throw new Error(`app.css 缺少规则：${wanted}`);
  return bodies.join('\n');
}

/** 去掉所有 @layer … { … } 块（按花括号配对），剩下的就是 unlayered 顶层规则。 */
function stripAtLayerBlocks(css: string): string {
  let out = '';
  let i = 0;
  while (i < css.length) {
    if (css.startsWith('@layer', i)) {
      const open = css.indexOf('{', i);
      if (open === -1) break;
      let depth = 0;
      let j = open;
      for (; j < css.length; j++) {
        if (css[j] === '{') depth += 1;
        else if (css[j] === '}') {
          depth -= 1;
          if (depth === 0) break;
        }
      }
      i = j + 1;
      continue;
    }
    out += css[i];
    i += 1;
  }
  return out;
}

const USER_SCOPE = '[data-user-markdown]';
/** 页面主题语义 token：出现在用户气泡代码块 chrome 上就会跟随页面明暗、与气泡表面撞色。 */
const PAGE_SURFACE_TOKENS = [
  'var(--background)',
  'var(--sidebar)',
  'var(--muted)',
  'var(--border)',
  'var(--foreground)',
  'var(--card)',
];

describe('用户气泡代码块样式跟随气泡表面（currentColor 混色）', () => {
  it('代码块卡片底色 / 边框按容器前景色混色，正文与 pre 透明让底色透出', () => {
    const card = declarations(USER_SCOPE, "[data-streamdown='code-block']");
    expect(card).toContain('background: color-mix(in oklab, currentColor 8%, transparent)');
    expect(card).toContain('border-color: color-mix(in oklab, currentColor 20%, transparent)');

    const body = declarations(
      USER_SCOPE,
      "[data-streamdown='code-block'] [data-streamdown='code-block-body']",
    );
    expect(body).toContain('background: transparent');
    const pre = declarations(USER_SCOPE, "[data-streamdown='code-block'] pre");
    expect(pre).toContain('background: transparent');
  });

  it('行号与横向滚动条按容器前景色混色（亮底深字 / 暗底浅字都清楚）', () => {
    const lineNumbers = declarations(
      USER_SCOPE,
      "[data-streamdown='code-block'] .sd-line-numbers > .sd-code-line::before",
    );
    expect(lineNumbers).toContain('color: color-mix(in oklab, currentColor 55%, transparent)');
    const skeleton = declarations(
      USER_SCOPE,
      "[data-streamdown='code-block'] .sd-code-line.text-transparent",
    );
    expect(skeleton).toContain('color: inherit');
    expect(skeleton).toContain('-webkit-text-fill-color: transparent');
    expect(skeleton).toContain('background: color-mix(in oklab, currentColor 14%, transparent)');

    const thumb = declarations(
      USER_SCOPE,
      "[data-streamdown='code-block'] [data-streamdown='code-block-body']::-webkit-scrollbar-thumb",
    );
    expect(thumb).toContain('background: color-mix(in oklab, currentColor 35%, transparent)');
    const thumbHover = declarations(
      USER_SCOPE,
      "[data-streamdown='code-block'] [data-streamdown='code-block-body']::-webkit-scrollbar-thumb:hover",
    );
    expect(thumbHover).toContain('background: color-mix(in oklab, currentColor 55%, transparent)');
    // Firefox 等不支持 ::-webkit-scrollbar 的引擎走标准属性兜底。
    expect(RULES_CSS).toContain(
      `@supports not selector(::-webkit-scrollbar) {\n  ${USER_SCOPE} [data-streamdown='code-block'] [data-streamdown='code-block-body'] {\n    scrollbar-width: thin;\n    scrollbar-color: color-mix(in oklab, currentColor 35%, transparent) transparent;`,
    );
  });

  it('复制 / 下载操作按钮与代码块底色匹配：继承前景色、悬停用 currentColor 混色', () => {
    const actions = declarations(
      USER_SCOPE,
      "[data-streamdown='code-block'] [data-streamdown='code-block-actions']",
    );
    expect(actions).toContain('border-color: color-mix(in oklab, currentColor 20%, transparent)');
    expect(actions).toContain('background: color-mix(in oklab, currentColor 12%, transparent)');
    expect(actions).toContain('backdrop-filter: blur(8px)');

    const button = declarations(
      USER_SCOPE,
      "[data-streamdown='code-block'] [data-streamdown='code-block-actions'] button",
    );
    expect(button).toContain('color: inherit');
    const hover = declarations(
      USER_SCOPE,
      "[data-streamdown='code-block'] [data-streamdown='code-block-actions'] button:hover",
    );
    expect(hover).toContain('color: inherit');
    expect(hover).toContain('background: color-mix(in oklab, currentColor 16%, transparent)');
    const disabled = declarations(
      USER_SCOPE,
      "[data-streamdown='code-block'] [data-streamdown='code-block-actions'] button:disabled",
    );
    expect(disabled).toContain('opacity: 0.4');
  });

  it('这些代码块规则只用 currentColor / transparent，不引用页面主题 token，也不用 !important', () => {
    const targets = [
      "[data-streamdown='code-block']",
      "[data-streamdown='code-block'] [data-streamdown='code-block-body']",
      "[data-streamdown='code-block'] pre",
      "[data-streamdown='code-block'] .sd-line-numbers > .sd-code-line::before",
      "[data-streamdown='code-block'] .sd-code-line.text-transparent",
      "[data-streamdown='code-block'] [data-streamdown='code-block-body']::-webkit-scrollbar-thumb",
      "[data-streamdown='code-block'] [data-streamdown='code-block-body']::-webkit-scrollbar-thumb:hover",
      "[data-streamdown='code-block'] [data-streamdown='code-block-actions']",
      "[data-streamdown='code-block'] [data-streamdown='code-block-actions'] button",
      "[data-streamdown='code-block'] [data-streamdown='code-block-actions'] button:hover",
      "[data-streamdown='code-block'] [data-streamdown='code-block-actions'] button:disabled",
    ];
    for (const target of targets) {
      const body = declarations(USER_SCOPE, target);
      for (const token of PAGE_SURFACE_TOKENS) expect(body, target).not.toContain(token);
      expect(body, target).not.toContain('!important');
    }
  });

  it('规则位于 unlayered 顶层：streamdown theme 的类在 @layer utilities 里，移进任何 @layer 会被反压', () => {
    const withoutLayers = stripAtLayerBlocks(RULES_CSS);
    expect(withoutLayers).toContain(
      `${USER_SCOPE} [data-streamdown='code-block'] {\n  background: color-mix(in oklab, currentColor 8%, transparent);`,
    );
    expect(withoutLayers.length).toBeLessThan(RULES_CSS.length);
  });

  it('不误伤用户气泡里的 Mermaid（复用 code-block-body / actions 节点标记）：子节点规则都限定在 code-block 子树内', () => {
    expect(RULES_CSS).not.toContain(`${USER_SCOPE} [data-streamdown='code-block-body']`);
    expect(RULES_CSS).not.toContain(`${USER_SCOPE} [data-streamdown='code-block-actions']`);
    for (const match of RULES_CSS.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      const selectors = match[1]!
        .split(',')
        .map((selector) => selector.trim().replace(/\s+/g, ' '));
      for (const selector of selectors) {
        if (!selector.startsWith(`${USER_SCOPE} `)) continue;
        for (const child of [
          "[data-streamdown='code-block-body']",
          "[data-streamdown='code-block-actions']",
        ]) {
          if (!selector.includes(child)) continue;
          expect(selector, selector).toContain("[data-streamdown='code-block']");
        }
      }
    }
  });

  it('只作用于用户气泡与既有提问卡，Bot 气泡等页面表面的代码块规则不被改动', () => {
    for (const match of RULES_CSS.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      const body = match[2]!;
      if (!/(^|[;\s])(background|border-color)\s*:/.test(body)) continue;
      const selectors = match[1]!
        .split(',')
        .map((selector) => selector.trim().replace(/\s+/g, ' '));
      for (const selector of selectors) {
        if (!selector.includes("[data-streamdown='code-block']")) continue;
        expect(
          selector.startsWith(`${USER_SCOPE} `) || selector.startsWith('[data-question-markdown] '),
          selector,
        ).toBe(true);
      }
    }
  });
});

describe('代码块主题接线', () => {
  it('Markdown 把气泡 surface / invertTheme 交给 resolveMarkdownShikiTheme 并传给 streamdown', () => {
    const markdown = read('Markdown.svelte');
    expect(markdown).toContain("import { resolveMarkdownShikiTheme } from './code-block-theme'");
    expect(markdown).toContain(
      'const shikiTheme = $derived(resolveMarkdownShikiTheme({ invertTheme, surface }));',
    );
    expect(markdown).toMatch(/\n\s*\{shikiTheme\}\n/);
  });

  it('MessageTextBubble 用户气泡（含 Bot↔Bot 交换会话发起方）带 data-user-markdown 且传入 surface；Bot 气泡不传', () => {
    const bubble = read('MessageTextBubble.svelte');
    const userBranchStart = bubble.indexOf("{#if tone === 'user'}");
    const botBranchStart = bubble.indexOf('{:else}', userBranchStart);
    expect(userBranchStart).toBeGreaterThan(-1);
    expect(botBranchStart).toBeGreaterThan(userBranchStart);
    const userBranch = bubble.slice(userBranchStart, botBranchStart);
    expect(userBranch).toContain('data-user-markdown');
    expect(userBranch).toContain('<Markdown');
    expect(userBranch).toContain('surface={{ accent, isUserBubble: true }}');
    const botBranch = bubble.slice(botBranchStart);
    expect(botBranch).not.toContain('data-user-markdown');
    expect(botBranch).not.toContain('surface=');
    // 数字员工对话经 MessageBody 走同一个气泡组件：用户侧透传强调色、Bot 侧不传。
    const body = read('MessageBody.svelte');
    expect(body).toContain("message.senderType === 'user' || userStyle");
    expect(body).toContain('accent={userBubbleAccent}');
    expect(body).toContain('<MessageTextBubble content={botText} tone="bot" {merge}');
    // Bot↔Bot 交换会话的发起方以用户气泡形态渲染（ChatMessageRow 传 userStyle）。
    expect(read('ChatMessageRow.svelte')).toContain(
      "<MessageBody {message} {merge} userStyle={exchangeShape?.side === 'issuer'} />",
    );
  });

  it('消息全屏查看 / 表格全屏查看走在页面背景上，不挂用户气泡表面（沿用页面主题对）', () => {
    for (const name of ['MessageViewer.svelte', 'TableViewer.svelte']) {
      const source = read(name);
      expect(source, name).not.toContain('surface=');
      expect(source, name).not.toContain('data-user-markdown');
    }
  });
});
