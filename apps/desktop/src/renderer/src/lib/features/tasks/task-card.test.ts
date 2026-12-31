import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { twMerge } from 'tailwind-merge';

/**
 * 任务卡进度行的悬停 tooltip 接线（docs/design/30-supervisor-and-tasks.md §6.3）：
 * 卡面仍是 120 字截断的两行（line-clamp-2），只要有进度行就始终挂 tooltip，悬停 /
 * 聚焦用 bits-ui Tooltip 展示完整文本（model.progressFull），不判断原文是否被
 * 截断。trigger 不渲染成 button，点击进度行仍按卡面点击打开任务详情。tooltip
 * 内容区要能容纳长文：block 顶掉 Tooltip.Content 基类的 inline-flex（否则
 * items-center 让超出 max-h 的正文顶部滚不到），wrap-anywhere 让长 URL / token
 * 折行而不横向撑出。
 */
const TASK_CARD = readFileSync(new URL('./TaskCard.svelte', import.meta.url), 'utf8');
const TOOLTIP_CONTENT = readFileSync(
  new URL('../../components/ui/tooltip/tooltip-content.svelte', import.meta.url),
  'utf8',
);

/** 从 `{#if ...}` 开始截到与之配对的 `{/if}`（支持嵌套 `{#if}`）。 */
function ifBlockAt(text: string, start: number): string {
  let depth = 0;
  let index = start;
  while (index < text.length) {
    const nextIf = text.indexOf('{#if ', index);
    const nextEnd = text.indexOf('{/if}', index);
    if (nextEnd === -1) break;
    if (nextIf !== -1 && nextIf < nextEnd) {
      depth += 1;
      index = nextIf + 5;
    } else {
      depth -= 1;
      index = nextEnd + 5;
      if (depth === 0) return text.slice(start, index);
    }
  }
  throw new Error('unterminated {#if} block');
}

function progressBlock(): string {
  const start = TASK_CARD.indexOf('{#if model.progress !== null}');
  expect(start, 'missing progress block').toBeGreaterThan(-1);
  return ifBlockAt(TASK_CARD, start);
}

function progressLineSnippet(): string {
  const start = TASK_CARD.indexOf('{#snippet progressLine(');
  expect(start, 'missing progressLine snippet').toBeGreaterThan(-1);
  const end = TASK_CARD.indexOf('{/snippet}', start);
  expect(end, 'unterminated progressLine snippet').toBeGreaterThan(start);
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

function classAttrOf(tag: string): string {
  const value = tag.match(/class="([^"]+)"/)?.[1];
  expect(value, 'missing class attribute').toBeDefined();
  return value ?? '';
}

describe('TaskCard progress tooltip', () => {
  it('imports the shared Tooltip primitive', () => {
    expect(TASK_CARD).toMatch(
      /import \* as Tooltip from '\$lib\/components\/ui\/tooltip\/index\.js';/,
    );
  });

  it('always mounts the Tooltip whenever a progress line exists', () => {
    const block = progressBlock();
    // 不再按是否截断门控：有进度行就套 Tooltip.Root，没有 `{:else}` 裸行分支。
    expect(block).not.toContain('progressTooltip');
    expect(block).not.toContain('{:else}');
    expect(block).toContain('<Tooltip.Root>');
    expect(block).toContain('</Tooltip.Root>');
    expect(block).toMatch(/\{#snippet child\(\{ props \}\)\}/);
    expect(block).toContain('<Tooltip.Content');
    expect(block).toContain('{@render progressLine(props)}');
    expect(block).not.toContain('{@render progressLine({})}');
    // trigger 用 p（child snippet）而不是 button：保住卡面点击打开详情与拖选文字。
    expect(block).not.toContain('<button');
    // tooltip 文本取完整文本，旧 core 缺失时回退卡面进度行。
    expect(block).toContain('{model.progressFull ?? model.progress}');
  });

  it('keeps the card line clamped to two lines and exposes the full text on the trigger', () => {
    const snippet = progressLineSnippet();
    const pTag = openingTagAt(snippet, 'data-testid="task-progress"');
    expect(pTag).toContain('<p');
    expect(pTag).toContain('{...triggerProps}');
    expect(pTag).toContain('line-clamp-2');
    expect(pTag).toContain('data-shimmer={model?.progressShimmer');
    // 不用原生 title 替代 tooltip。
    expect(pTag).not.toContain('title=');
    expect(snippet).toContain('{model?.progress}');
  });

  it('shows the full progress text in a block scrollable tooltip with anywhere wrapping', () => {
    const block = progressBlock();
    const contentTag = openingTagAt(block, '<Tooltip.Content');
    const contentClass = classAttrOf(contentTag);
    expect(contentClass).toContain('block');
    expect(contentClass).toContain('max-h-64');
    expect(contentClass).toContain('max-w-md');
    expect(contentClass).toContain('overflow-y-auto');
    expect(contentClass).toContain('wrap-anywhere');
    expect(contentClass).toContain('whitespace-normal');
    // break-words 不参与 min-content 计算，长 token 会在 flex 子项里横向撑出。
    expect(contentClass).not.toContain('break-words');
    expect(contentClass).not.toContain('inline-flex');
    expect(contentClass).not.toContain('items-center');
    expect(block).toContain('{model.progressFull ?? model.progress}');
  });

  it('lets the content class override the primitive inline-flex / items-center via twMerge', () => {
    const cnStart = TOOLTIP_CONTENT.indexOf('class={cn(');
    expect(cnStart, 'missing cn() base class').toBeGreaterThan(-1);
    const quoteStart = TOOLTIP_CONTENT.indexOf("'", cnStart);
    const quoteEnd = TOOLTIP_CONTENT.indexOf("'", quoteStart + 1);
    const base = TOOLTIP_CONTENT.slice(quoteStart + 1, quoteEnd);
    expect(base).toContain('inline-flex');
    expect(base).toContain('items-center');
    const contentTag = openingTagAt(progressBlock(), '<Tooltip.Content');
    const merged = twMerge(base, classAttrOf(contentTag));
    // block 覆盖基类的 inline-flex（display 组），items-center 对块容器文本不再生效。
    expect(merged).not.toContain('inline-flex');
    expect(merged).toContain('block');
    // max-w-md 覆盖基类 max-w-xs。
    expect(merged).not.toContain('max-w-xs');
    expect(merged).toContain('max-w-md');
    expect(merged).toContain('wrap-anywhere');
    expect(merged).toContain('overflow-y-auto');
  });
});
