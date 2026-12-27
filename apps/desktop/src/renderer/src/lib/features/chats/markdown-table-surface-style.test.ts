import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const CSS = readFileSync(new URL('../../../app.css', import.meta.url), 'utf8');
/** 去掉注释再解析规则：注释里也有 `[data-...]` 字样，不能混进选择器。 */
const RULES_CSS = CSS.replace(/\/\*[\s\S]*?\*\//g, '');

/**
 * 自定义底色 markdown 容器里的表格 chrome（MarkdownTable / streamdown 自带的表格
 * 元素）：[data-user-markdown]（用户气泡 / Bot↔Bot 交换会话发起方气泡，底色是
 * 强调色、文字是对比色）与 [data-question-markdown]（明暗取反的提问卡，卡内
 * --muted 仍是页面主题值）。
 *
 * streamdown 的 table theme 用页面主题语义 token（bg-background / bg-muted /
 * border-border / text-muted-foreground）画卡片、表头、行悬停与工具条；在这两处
 * 会与继承来的容器前景色撞色——亮色主题「黑白」强调色的用户气泡是深底浅字，
 * 表格卡片却是浅色 bg-background，浅字压在浅底上几乎看不清。
 *
 * 修法是按容器前景色 currentColor 混出表格 chrome（边框 / 表头 / 悬停 / 工具条）。
 * 这里没有 DOM / CSS 引擎，沿用 user-bubble-style.test.ts 的做法静态钉住规则：
 * 两处容器的表格 chrome 都必须覆盖、且不得再引用页面主题语义 token。
 */

/** 按选择器列表精确匹配一条顶层规则，返回声明块。 */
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

const SCOPES = ['[data-user-markdown]', '[data-question-markdown]'] as const;

/** 去掉所有 `@layer … { … }` 块（按花括号配对），剩下的就是 unlayered 顶层规则。 */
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

/** 页面主题语义 token：出现在这两处容器的表格 chrome 上就会跟着页面明暗走、与容器底色撞色。 */
const PAGE_SURFACE_TOKENS = [
  'var(--background)',
  'var(--muted)',
  'var(--border)',
  'var(--foreground)',
];

describe('自定义底色容器里的表格 chrome 跟随容器前景色', () => {
  for (const scope of SCOPES) {
    describe(scope, () => {
      it('表格卡片 / 容器背景透明、边框取 currentColor 混色（不再铺页面主题的 bg-background）', () => {
        const wrapper = declarations(scope, "[data-streamdown='table-wrapper']");
        expect(wrapper).toContain('background: transparent');
        expect(wrapper).toContain(
          'border-color: color-mix(in oklab, currentColor 22%, transparent)',
        );

        const container = declarations(scope, '[data-streamdown-table]');
        expect(container).toContain('background: transparent');
        expect(container).toContain(
          'border-color: color-mix(in oklab, currentColor 22%, transparent)',
        );
      });

      it('表头 / 行分隔线 / 行悬停按 currentColor 混色（不再读页面主题 --muted 的浅底）', () => {
        const thead = declarations(scope, '[data-streamdown-table] thead');
        expect(thead).toContain('background: color-mix(in oklab, currentColor 8%, transparent)');

        const row = declarations(scope, '[data-streamdown-table] tr');
        expect(row).toContain('border-color: color-mix(in oklab, currentColor 16%, transparent)');

        const rowHover = declarations(scope, '[data-streamdown-table] tbody tr:hover');
        expect(rowHover).toContain('background: color-mix(in oklab, currentColor 6%, transparent)');
      });

      it('工具条与按钮继承容器前景色（深底浅字时按钮不再落到浅底 / 灰字上）', () => {
        const toolbar = declarations(scope, "[data-streamdown='table-toolbar']");
        expect(toolbar).toContain('background: color-mix(in oklab, currentColor 7%, transparent)');
        expect(toolbar).toContain(
          'border-color: color-mix(in oklab, currentColor 20%, transparent)',
        );

        const button = declarations(scope, "[data-streamdown='table-toolbar'] button");
        expect(button).toContain('color: inherit');

        const buttonHover = declarations(scope, "[data-streamdown='table-toolbar'] button:hover");
        expect(buttonHover).toContain('color: inherit');
        expect(buttonHover).toContain(
          'background: color-mix(in oklab, currentColor 14%, transparent)',
        );
      });

      it('这些规则只用 currentColor / transparent，不引用页面主题语义 token，也不用 !important', () => {
        const targets = [
          "[data-streamdown='table-wrapper']",
          '[data-streamdown-table]',
          '[data-streamdown-table] thead',
          '[data-streamdown-table] tr',
          '[data-streamdown-table] tbody tr:hover',
          "[data-streamdown='table-toolbar']",
          "[data-streamdown='table-toolbar'] button",
          "[data-streamdown='table-toolbar'] button:hover",
          "[data-streamdown='table-toolbar'] button:disabled",
        ];
        for (const target of targets) {
          const body = declarations(scope, target);
          for (const token of PAGE_SURFACE_TOKENS) expect(body, target).not.toContain(token);
          expect(body, target).not.toContain('!important');
        }
      });
    });
  }

  it('规则块位于 unlayered 顶层：streamdown theme 的工具类在 @layer utilities 里，移进任何 @layer 都会被工具类反压', () => {
    const withoutLayers = stripAtLayerBlocks(RULES_CSS);
    expect(withoutLayers).toContain("[data-user-markdown] [data-streamdown='table-wrapper'],");
    expect(withoutLayers).toContain("[data-question-markdown] [data-streamdown='table-wrapper'] {");
    // 反向确认 @layer 剥离逻辑真的剥到了东西（app.css 里现有 @layer base）。
    expect(withoutLayers.length).toBeLessThan(RULES_CSS.length);
  });

  it('覆盖范围只限这两处自定义底色容器，不影响普通 Bot 气泡等页面主题上的表格', () => {
    for (const match of RULES_CSS.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      const body = match[2]!;
      // 只看画表格底面 / 边框的规则（背景、边框色）。
      if (!/(^|[;\s])(background|border-color)\s*:/.test(body)) continue;
      const selectors = match[1]!
        .split(',')
        .map((selector) => selector.trim().replace(/\s+/g, ' '));
      for (const selector of selectors) {
        const isTableChrome =
          selector.includes("[data-streamdown='table-wrapper']") ||
          selector.includes('[data-streamdown-table]') ||
          selector.includes("[data-streamdown='table-toolbar']");
        if (!isTableChrome) continue;
        expect(
          SCOPES.some((scope) => selector.startsWith(`${scope} `)),
          selector,
        ).toBe(true);
      }
    }
  });
});
