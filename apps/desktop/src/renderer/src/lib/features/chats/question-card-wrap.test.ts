import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * 提问卡文本不被截断：对话提问卡、任务提问卡与初始化访谈提问卡的候选选项 /
 * 自定义条目 / 已答内容都必须完整换行显示，不能回到 `truncate` 单行省略。
 * 这里在源码层钉住这三张卡的对应 span，避免后续顺手加回截断类。
 */
function source(name: string): string {
  return readFileSync(new URL(name, import.meta.url), 'utf8');
}

const cards: Array<{ name: string; file: string; fields: string[] }> = [
  {
    name: '对话提问卡',
    file: './ConversationQuestionCard.svelte',
    fields: ['answeredText', 'option', 'custom'],
  },
  {
    name: '任务提问卡',
    file: '../tasks/TaskQuestionCard.svelte',
    fields: ['answer', 'option', 'custom'],
  },
  {
    name: '初始化访谈提问卡',
    file: './SetupQuestionCard.svelte',
    fields: ['answeredText', 'option', 'custom'],
  },
  {
    name: '初始化访谈路径卡',
    file: './SetupPathCard.svelte',
    fields: ['answeredText'],
  },
];

describe('提问卡选项与答案完整换行显示', () => {
  for (const card of cards) {
    it(`${card.name} 的选项 / 自定义条目 / 已答内容不再截断`, () => {
      const code = source(card.file);
      for (const field of card.fields) {
        const matches = [
          ...code.matchAll(
            new RegExp(`<span[^>]*class="([^"]*)"[^>]*>\\s*\\{${field}\\}\\s*</span\\s*>`, 'g'),
          ),
        ];
        expect(matches.length, `${card.name} 缺少渲染 {${field}} 的 span`).toBeGreaterThan(0);
        for (const match of matches) {
          const className = match[1] ?? '';
          expect(className, `${card.name} {${field}} 不应省略截断`).not.toContain('truncate');
          expect(className).not.toContain('line-clamp');
          expect(className).not.toContain('whitespace-nowrap');
          expect(className).toContain('whitespace-normal');
          expect(className).toContain('wrap-anywhere');
          expect(className).toContain('min-w-0');
        }
      }
      // 选项按钮自身不能有固定单行高度或 nowrap（多行时随内容撑高）。
      expect(code).not.toMatch(
        /class="[^"]*whitespace-nowrap[^"]*"[^>]*data-testid=\{`[^`]*-option-/,
      );
    });
  }
});
