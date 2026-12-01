import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';

const CSS = readFileSync(new URL('../../../app.css', import.meta.url), 'utf8');

/**
 * 用户气泡的 markdown 文字色：streamdown 的 theme 给 p / h* / ul / ol /
 * strong（实际输出为 span[data-streamdown-strong]）/ 行内代码等挂了
 * text-foreground。默认「黑白」强调色的气泡底色恰好就是 --foreground，没收回
 * currentColor 时这些节点会和背景同色，正文只剩选中才看得见。
 *
 * 列表在真实界面里的计算样式由 composer-draft.spec.ts 的列表用例兜底；这里
 * 断言 CSS 选择器覆盖了 streamdown 的各处词色节点，防止改样式时漏掉某一类。
 */
describe('用户气泡 markdown 文字色', () => {
  test('链接（<a> 与链接安全确认的 button）继承气泡文字色', () => {
    // 绝对链接被 streamdown 的链接安全确认渲染成 <button data-streamdown="link">，
    // 带 text-primary；只写 `a` 选择器会漏掉它，黑白强调色下与气泡底色同色。
    const base = /\[data-user-markdown\]\s*:is\(a,\s*\[data-streamdown='link'\]\)\s*\{([^}]*)\}/.exec(
      CSS,
    );
    expect(base).not.toBeNull();
    expect(base![1]).toContain('color: inherit');
    expect(base![1]).toContain('text-decoration: underline');

    // hover 变体（theme.link.base 带 hover:text-primary/80）也得被盖掉。
    const hover =
      /\[data-user-markdown\]\s*:is\(a,\s*\[data-streamdown='link'\]\):hover\s*\{([^}]*)\}/
        .exec(CSS);
    expect(hover).not.toBeNull();
    expect(hover![1]).toContain('color: inherit');
  });

  test('列表 / 加粗 / 行内代码等 streamdown 词色节点继承气泡文字色', () => {
    const match = /\[data-user-markdown\]\s*:is\(([\s\S]*?)\)\s*\{([^}]*)\}/.exec(CSS);
    expect(match).not.toBeNull();
    const [, selectors, declarations] = match!;
    expect(declarations).toContain('color: inherit');
    for (const selector of [
      'ul',
      'ol',
      'li',
      'strong',
      '[data-streamdown-strong]',
      '[data-streamdown-codespan]',
      '[data-streamdown-inline-math]',
      '[data-streamdown-block-math]',
      '[data-streamdown-block-math] > div > div',
    ]) {
      expect(selectors).toContain(selector);
    }
  });
});
