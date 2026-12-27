import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * 对话提问卡的「明暗取反」样式契约：任务提问卡与对话提问卡都从应用主题取反
 * （亮色主题下一张深色卡、暗色主题下一张浅色卡），而新建 Bot 初始化访谈用的
 * SetupQuestionCard 必须保持原样——两者共用元素形态，容易在后续改动里被一起
 * 改掉，所以这里把「谁被取反、取反怎么实现、两份样式不许漂移」钉住。
 */
function source(name: string): string {
  return readFileSync(new URL(name, import.meta.url), 'utf8');
}

const taskCard = source('../tasks/TaskQuestionCard.svelte');
const conversationCard = source('./ConversationQuestionCard.svelte');
const setupCard = source('./SetupQuestionCard.svelte');

/** 取卡片组件里的 `<style>` 块并压掉缩进/空行，用于比对两份实现是否一致。 */
function styleBlock(sourceCode: string): string {
  const match = /<style>([\s\S]*?)<\/style>/.exec(sourceCode);
  expect(match).not.toBeNull();
  return (match?.[1] ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join('\n');
}

/** 取某个选择器块里声明的变量值，用于断言取反方向（亮 ↔ 暗）。 */
function varValue(block: string, name: string): string {
  // 只取第一处声明（按 selector 顺序，基础块在前、.dark 覆盖在后）。
  const match = new RegExp(`--${name}:\\s*([^;]+);`).exec(block);
  return (match?.[1] ?? '').trim();
}

function blockFor(style: string, selector: string): string {
  const start = style.indexOf(selector);
  expect(start).toBeGreaterThanOrEqual(0);
  const end = style.indexOf('}', start);
  return style.slice(start, end);
}

describe('提问卡明暗取反样式', () => {
  it('任务提问卡与对话提问卡都挂上取反类，初始化访谈卡不挂', () => {
    for (const code of [taskCard, conversationCard]) {
      expect(code).toContain('question-card-inverted');
      expect(code).toContain('text-foreground');
    }
    // 初始化访谈（新建 Bot 的连续问答）视觉维持现状：不引用取反类。
    expect(setupCard).not.toContain('question-card-inverted');
    expect(setupCard).toContain('data-testid="setup-question-card"');
  });

  it('亮色主题下卡片是深色底，暗色主题下卡片是浅色底（方向反了就不叫取反）', () => {
    const style = styleBlock(conversationCard);
    const base = blockFor(style, '.question-card-inverted {');
    const dark = blockFor(style, ':global(.dark) .question-card-inverted');

    // oklch(L …) 的 L：越小越暗。基础（应用亮色主题）配深底 + 浅字。
    const baseBg = Number(/oklch\(\s*([\d.]+)/.exec(varValue(base, 'background'))?.[1]);
    const baseFg = Number(/oklch\(\s*([\d.]+)/.exec(varValue(base, 'foreground'))?.[1]);
    const darkBg = Number(/oklch\(\s*([\d.]+)/.exec(varValue(dark, 'background'))?.[1]);
    const darkFg = Number(/oklch\(\s*([\d.]+)/.exec(varValue(dark, 'foreground'))?.[1]);

    expect(baseBg).toBeLessThan(0.4);
    expect(baseFg).toBeGreaterThan(baseBg + 0.5);
    expect(darkBg).toBeGreaterThan(0.9);
    expect(darkFg).toBeLessThan(darkBg - 0.5);

    // 卡片里交互色跟着反转：基础块的主色是浅色（深底上的按钮），暗色块是深色。
    expect(varValue(base, 'primary')).toMatch(/^oklch\(0\.9/);
    expect(varValue(dark, 'primary')).toMatch(/^oklch\(0\.2/);
    // 原生控件（多选框 / 下拉 / 卡内滚动条）跟随卡片自身明暗，而不是应用主题。
    expect(base).toContain('color-scheme: dark');
    expect(dark).toContain('color-scheme: light');

    // --muted 同样取反：streamdown 的表格 thead / 行悬停 / 工具条等用 bg-muted，
    // 不随卡片翻转的话，亮色主题的深底卡上表头会落回页面主题的白色底（浅字看不清）。
    const baseMuted = Number(/oklch\(\s*([\d.]+)/.exec(varValue(base, 'muted'))?.[1]);
    const darkMuted = Number(/oklch\(\s*([\d.]+)/.exec(varValue(dark, 'muted'))?.[1]);
    expect(baseMuted).toBeLessThan(0.4);
    expect(darkMuted).toBeGreaterThan(0.9);
  });

  it('两张卡的取反样式逐字一致（防止只改一处导致主/对话卡观感漂移）', () => {
    expect(styleBlock(taskCard)).toBe(styleBlock(conversationCard));
  });
});
