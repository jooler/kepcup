import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * 任务卡进度行的悬停 tooltip 接线（docs/design/30-supervisor-and-tasks.md §6.3）：
 * 卡面仍是 120 字截断的两行（line-clamp-2），悬停 / 聚焦时用 bits-ui Tooltip
 * 展示完整文本（model.progressFull），限宽并允许换行；trigger 不渲染成 button，
 * 点击进度行仍按卡面点击打开任务详情。
 */
const TASK_CARD = readFileSync(new URL('./TaskCard.svelte', import.meta.url), 'utf8');

function progressBlock(): string {
  const start = TASK_CARD.indexOf('{#if model.progress !== null}');
  expect(start, 'missing progress block').toBeGreaterThan(-1);
  const end = TASK_CARD.indexOf('{/if}', start);
  expect(end, 'unterminated progress block').toBeGreaterThan(start);
  return TASK_CARD.slice(start, end);
}

function openingTagAt(text: string, needle: string): string {
  const index = text.indexOf(needle);
  expect(index, `missing ${needle}`).toBeGreaterThan(-1);
  const start = text.lastIndexOf('<', index);
  expect(start).toBeGreaterThan(-1);
  const end = text.indexOf('>', index);
  expect(end).toBeGreaterThan(index);
  return text.slice(start, end + 1);
}

describe('TaskCard progress tooltip', () => {
  it('imports the shared Tooltip primitive', () => {
    expect(TASK_CARD).toMatch(
      /import \* as Tooltip from '\$lib\/components\/ui\/tooltip\/index\.js';/,
    );
  });

  it('wraps the progress line in a Tooltip.Root / Trigger / Content', () => {
    const block = progressBlock();
    expect(block).toContain('<Tooltip.Root>');
    expect(block).toContain('</Tooltip.Root>');
    expect(block).toMatch(/\{#snippet child\(\{ props \}\)\}/);
    expect(block).toContain('<Tooltip.Content');
    // trigger 用 p（child snippet）而不是 button：保住卡面点击打开详情与拖选文字。
    expect(block).not.toContain('<button');
  });

  it('keeps the card line clamped to two lines and exposes the full text on the trigger', () => {
    const block = progressBlock();
    const pTag = openingTagAt(block, 'data-testid="task-progress"');
    expect(pTag).toContain('<p');
    expect(pTag).toContain('{...props}');
    expect(pTag).toContain('line-clamp-2');
    expect(pTag).toContain('data-shimmer={model.progressShimmer');
    // 不用原生 title 替代 tooltip。
    expect(pTag).not.toContain('title=');
    expect(block).toContain('{model.progress}');
  });

  it('shows the full progress text in the tooltip with a bounded width and wrapping', () => {
    const block = progressBlock();
    const contentTag = openingTagAt(block, '<Tooltip.Content');
    expect(contentTag).toContain('max-w-md');
    expect(contentTag).toContain('whitespace-normal');
    expect(contentTag).toContain('break-words');
    expect(block).toContain('{model.progressFull ?? model.progress}');
  });
});
