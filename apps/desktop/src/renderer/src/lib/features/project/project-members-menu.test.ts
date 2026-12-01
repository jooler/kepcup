import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';

/**
 * 顶栏成员头像堆叠的几何约束（模板级静态断言）：组件是纯展示，没有 DOM 单测链路，
 * 用源码断言守住「只显示前 3 个、26px、重叠随尺寸等比缩小」，以及弹层名册行
 * 仍用 size-7（弹层行内对齐不受顶栏改动影响）。
 */
const SOURCE = readFileSync(new URL('./ProjectMembersMenu.svelte', import.meta.url), 'utf8');

/** 取标记前 window 个字符（属性顺序里 class 在 data-testid 之前）。 */
function before(marker: string, window = 500): string {
  const at = SOURCE.indexOf(marker);
  expect(at).toBeGreaterThan(-1);
  return SOURCE.slice(Math.max(0, at - window), at);
}

/** 取 [from, to) 之间的片段，to 缺省到文件末尾。 */
function between(from: string, to?: string): string {
  const start = SOURCE.indexOf(from);
  expect(start).toBeGreaterThan(-1);
  const end = to === undefined ? SOURCE.length : SOURCE.indexOf(to, start + from.length);
  expect(end).toBeGreaterThan(start);
  return SOURCE.slice(start, end);
}

describe('顶栏成员头像堆叠', () => {
  test('最多显示 3 个，溢出仍用 +N 圆标', () => {
    expect(SOURCE).toContain('const STACK_MAX = 3;');
    expect(SOURCE).toContain('const shown = $derived(members.slice(0, STACK_MAX));');
    expect(SOURCE).toContain('const overflow = $derived(Math.max(0, members.length - STACK_MAX));');
    expect(SOURCE).toContain('+{overflow}');
  });

  test('头像与 +N 圆标 26px，重叠 -15px（28px 配 -16px 的等比缩法）', () => {
    const trigger = before('data-testid="project-members-trigger"');
    expect(trigger).toContain('-space-x-[15px]');
    expect(trigger).not.toContain('-space-x-4');

    const stack = between('{#each shown as member', '{/each}');
    expect(stack).toContain('class="size-[26px]"');
    expect(stack).not.toContain('size-7');

    const badge = between('{#if overflow > 0}', '+{overflow}');
    expect(badge).toContain('size-[26px]');
    // 溢出圆标与头像之间的白环保留，缩小后仍要盖住重叠边缘。
    expect(badge).toContain('ring-2 ring-background');
  });

  test('弹层暗色下用 bg-popover 提亮一级，亮色维持 bg-background', () => {
    const popover = before('data-testid="project-members-menu"', 300);
    const classAttr = popover.slice(popover.lastIndexOf('class="') + 'class="'.length);
    const tokens = classAttr.slice(0, classAttr.indexOf('"')).split(/\s+/);
    expect(tokens).toContain('dark:bg-popover');
    // 亮色保持原样：底座仍是 bg-background（0.975），dark: 只覆盖暗色。
    expect(tokens).toContain('bg-background');
    // 别处用 bg-popover 不带 dark: 的写法会让亮色也变白，这里不允许。
    expect(tokens).not.toContain('bg-popover');
  });

  test('弹层名册与「管理成员…」行仍是 size-7（顶栏改动不外溢）', () => {
    const menu = between('data-testid="project-members-menu"');
    expect(menu).toContain('class="size-7 shrink-0"');
    expect(menu).toContain('class="flex size-7 shrink-0 items-center justify-center"');
    expect(menu).not.toContain('size-[26px]');
  });
});
