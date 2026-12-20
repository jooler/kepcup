import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  MENTION_OPTION_BADGE_CLASS,
  MENTION_OPTION_BADGE_SELECTED_CLASS,
  MENTION_OPTION_BASE_CLASS,
  MENTION_OPTION_HOVER_CLASS,
  MENTION_OPTION_NAME_CLASS,
  MENTION_OPTION_SELECTED_CLASS,
  MENTION_OPTION_SELECTED_TOKENS,
  applyMentionOptionSelection,
  mentionOptionBadgeClass,
  mentionOptionClass,
} from './mention-option-style';

/**
 * @ 提及候选行的选中高亮契约：亮色下旧实现用 `bg-accent`（L 0.97）与弹层
 * 底色 `--background`（L 0.975）几乎同值，键盘选中行完全看不出来。这里钉住
 * 两处（主对话 Composer 弹层 / 项目组 ProjectComposeBar）共用的一组分档
 * token、选中态组合样式与切换函数，防止只改一处或回退到 accent。
 *
 * 现行定稿：选中行按主题亮度反差取反——亮色纯黑底 + 浅色前景，暗色纯白底 +
 * 深色前景，均无左侧指示条；hover 仍是贴近弹层的浅/深灰，与选中底色明显区分。
 */
function source(name: string): string {
  return readFileSync(new URL(name, import.meta.url), 'utf8');
}

const composer = source('./Composer.svelte');
const projectComposeBar = source('./ProjectComposeBar.svelte');
const appCss = readFileSync(new URL('../../../app.css', import.meta.url), 'utf8');

function blockFor(css: string, selector: string): string {
  const start = css.indexOf(selector);
  expect(start).toBeGreaterThanOrEqual(0);
  const end = css.indexOf('}', start);
  return css.slice(start, end);
}

function varValue(block: string, name: string): string {
  const match = new RegExp(`--${name}:\\s*([^;]+);`).exec(block);
  expect(match, `missing --${name}`).not.toBeNull();
  return (match?.[1] ?? '').trim();
}

function lightness(value: string): number {
  const match = /oklch\(\s*([\d.]+)/.exec(value);
  expect(match, `not an oklch color: ${value}`).not.toBeNull();
  return Number(match?.[1]);
}

/** oklch(L 0 0) 中性灰的线性亮度：OKLab 中性轴下线性 RGB 三通道均为 L^3。 */
function neutralLinearLuminance(lightnessValue: number): number {
  return lightnessValue ** 3;
}

function linearToSrgb(value: number): number {
  return value <= 0.0031308 ? 12.92 * value : 1.055 * value ** (1 / 2.4) - 0.055;
}

function srgbToLinear(value: number): number {
  return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}

function contrastRatio(linearA: number, linearB: number): number {
  const hi = Math.max(linearA, linearB);
  const lo = Math.min(linearA, linearB);
  return (hi + 0.05) / (lo + 0.05);
}

/** 半透明前景叠在实色底上后，按 sRGB 空间合成再算与底色的对比度。 */
function compositedContrast(fgLightness: number, alpha: number, bgLightness: number): number {
  const fgSrgb = linearToSrgb(neutralLinearLuminance(fgLightness));
  const bgSrgb = linearToSrgb(neutralLinearLuminance(bgLightness));
  const blended = srgbToLinear(alpha * fgSrgb + (1 - alpha) * bgSrgb);
  return contrastRatio(blended, neutralLinearLuminance(bgLightness));
}

class FakeClassList {
  tokens = new Set<string>();

  constructor(initial: string) {
    for (const token of initial.split(/\s+/).filter((item) => item.length > 0)) {
      this.tokens.add(token);
    }
  }

  toggle(token: string, force?: boolean): boolean {
    const next = force === undefined ? !this.tokens.has(token) : force;
    if (next) this.tokens.add(token);
    else this.tokens.delete(token);
    return next;
  }
}

function fakeOption(initial: string): { classList: FakeClassList } {
  return { classList: new FakeClassList(initial) };
}

describe('mention 候选行选中态样式 token', () => {
  it('亮色与暗色下 hover / selected 相对弹层底色都有可见明度差，选中底色按主题取反（亮色纯黑 / 暗色纯白）', () => {
    const base = blockFor(appCss, ':root {');
    const dark = blockFor(appCss, '.dark {');

    const baseBg = lightness(varValue(base, 'background'));
    const baseHover = lightness(varValue(base, 'list-hover'));
    const baseSelected = lightness(varValue(base, 'list-selected'));
    // 亮色：选中底色纯黑，明显深于弹层；hover 比弹层略深，但高于选中黑底。
    expect(baseSelected).toBe(0);
    expect(baseSelected).toBeLessThanOrEqual(baseBg - 0.04);
    expect(baseHover).toBeLessThan(baseBg);
    expect(baseHover).toBeGreaterThan(baseSelected);

    const darkBg = lightness(varValue(dark, 'background'));
    const darkHover = lightness(varValue(dark, 'list-hover'));
    const darkSelected = lightness(varValue(dark, 'list-selected'));
    // 暗色：选中底色取反为纯白（明显亮于弹层），hover 仍是略亮于弹层的深灰，与白底反差明显。
    expect(darkSelected).toBe(1);
    expect(darkSelected).toBeGreaterThanOrEqual(darkBg + 0.5);
    expect(darkHover).toBeGreaterThan(darkBg);
    expect(darkHover).toBeLessThan(darkSelected);
    expect(darkSelected - darkHover).toBeGreaterThan(0.5);
  });

  it('选中行前景按主题与底色取反：亮色浅字 / 暗色深字，与选中底色形成高对比', () => {
    const base = blockFor(appCss, ':root {');
    const dark = blockFor(appCss, '.dark {');
    const baseSelected = lightness(varValue(base, 'list-selected'));
    const darkSelected = lightness(varValue(dark, 'list-selected'));
    const baseFg = lightness(varValue(base, 'list-selected-foreground'));
    const darkFg = lightness(varValue(dark, 'list-selected-foreground'));
    expect(baseSelected).toBe(0);
    expect(darkSelected).toBe(1);
    expect(baseFg).toBeGreaterThanOrEqual(0.9);
    expect(baseFg).toBeGreaterThan(baseSelected);
    expect(darkFg).toBeLessThanOrEqual(0.25);
    expect(darkFg).toBeLessThan(darkSelected);
  });

  it('选中行前景 / 行内图标 / 80% 透明徽标在两套主题下都达到正文级对比度（≥ 4.5:1）', () => {
    const base = blockFor(appCss, ':root {');
    const dark = blockFor(appCss, '.dark {');
    const baseSelected = lightness(varValue(base, 'list-selected'));
    const darkSelected = lightness(varValue(dark, 'list-selected'));
    const baseFg = lightness(varValue(base, 'list-selected-foreground'));
    const darkFg = lightness(varValue(dark, 'list-selected-foreground'));
    // 行文字与图标直接使用选中前景。
    expect(
      contrastRatio(neutralLinearLuminance(baseFg), neutralLinearLuminance(baseSelected)),
    ).toBeGreaterThanOrEqual(4.5);
    expect(
      contrastRatio(neutralLinearLuminance(darkFg), neutralLinearLuminance(darkSelected)),
    ).toBeGreaterThanOrEqual(4.5);
    // 徽标用 text-list-selected-foreground/80，按 80% 透明度与选中底合成后再算对比度。
    expect(compositedContrast(baseFg, 0.8, baseSelected)).toBeGreaterThanOrEqual(4.5);
    expect(compositedContrast(darkFg, 0.8, darkSelected)).toBeGreaterThanOrEqual(4.5);
    // 明暗方向确实取反：亮色浅字压黑底，暗色深字压白底。
    expect(baseFg).toBeGreaterThan(baseSelected);
    expect(darkFg).toBeLessThan(darkSelected);
  });

  it('列表 token 暴露给 Tailwind，选中态只用语义底色与字重、无左侧指示条，不写死具体色值', () => {
    const theme = blockFor(appCss, '@theme inline {');
    expect(theme).toContain('--color-list-hover: var(--list-hover);');
    expect(theme).toContain('--color-list-selected: var(--list-selected);');
    expect(theme).toContain('--color-list-selected-foreground: var(--list-selected-foreground);');

    expect(MENTION_OPTION_HOVER_CLASS).toBe('hover:bg-list-hover');
    expect(MENTION_OPTION_SELECTED_CLASS).toContain('mention-option-selected');
    expect(MENTION_OPTION_SELECTED_CLASS).toContain('bg-list-selected');
    expect(MENTION_OPTION_SELECTED_CLASS).toContain('font-medium');
    // 明暗两套主题都不再有左侧指示条/border（不保留无条件 shadow，也不挂 dark 变体）。
    expect(MENTION_OPTION_SELECTED_CLASS).not.toContain('shadow-[');
    expect(MENTION_OPTION_SELECTED_CLASS).not.toContain('dark:');
    expect(MENTION_OPTION_SELECTED_CLASS).not.toMatch(/border/);
    expect(appCss).not.toContain('inset_3px');
    expect(appCss).not.toContain('inset 3px');
    expect(`${MENTION_OPTION_BASE_CLASS} ${MENTION_OPTION_SELECTED_CLASS}`).not.toMatch(
      /border-primary|border-transparent/,
    );
    // 不允许在候选行样式里写死亮/暗色值。
    expect(`${MENTION_OPTION_BASE_CLASS} ${MENTION_OPTION_SELECTED_CLASS}`).not.toMatch(
      /oklch|#[0-9a-f]{3,6}/i,
    );
  });

  it('选中行文字（含 Bot 彩色名）统一改用选中前景，彩色名按主题混合方向压亮或压暗', () => {
    // 行本身：选中态文字切到选中前景（普通候选名称透传继承）。
    const selectedRow = blockFor(appCss, '.mention-option-selected {');
    expect(selectedRow).toContain('color: var(--list-selected-foreground);');
    // 图标宿主固定写了 text-muted-foreground，选中底上同样换成选中前景。
    const selectedMuted = blockFor(appCss, '.mention-option-selected .text-muted-foreground {');
    expect(selectedMuted).toContain('color: var(--list-selected-foreground);');

    // Bot 彩色名：混合目标随主题取反（亮色向白提亮 / 暗色向黑压暗），且暗色白底保留更高原色比例。
    const selectedName = blockFor(appCss, '.mention-option-selected .mention-option-name {');
    expect(selectedName).toContain(
      'color: color-mix(in oklab, var(--mention-name-color) 45%, var(--list-selected-name-mix));',
    );
    const darkSelectedName = blockFor(
      appCss,
      '.dark .mention-option-selected .mention-option-name {',
    );
    expect(darkSelectedName).toContain(
      'color: color-mix(in oklab, var(--mention-name-color) 55%, var(--list-selected-name-mix));',
    );
    const base = blockFor(appCss, ':root {');
    const dark = blockFor(appCss, '.dark {');
    const baseMix = lightness(varValue(base, 'list-selected-name-mix'));
    const darkMix = lightness(varValue(dark, 'list-selected-name-mix'));
    // 亮色选中底为黑（L 0），名称向白（L 1）提亮；暗色选中底为白（L 1），名称向黑（L 0）压暗。
    expect(baseMix).toBe(1);
    expect(darkMix).toBe(0);
    expect(baseMix).toBeGreaterThan(lightness(varValue(base, 'list-selected')));
    expect(darkMix).toBeLessThan(lightness(varValue(dark, 'list-selected')));
    expect(MENTION_OPTION_NAME_CLASS).toBe('mention-option-name');
  });

  it('hover 与选中态互斥：选中行不保留 hover 底色，避免鼠标悬停盖掉选中态', () => {
    const unselected = mentionOptionClass(false);
    const selected = mentionOptionClass(true);
    expect(unselected).toContain(MENTION_OPTION_HOVER_CLASS);
    expect(unselected).not.toContain('bg-list-selected');
    expect(selected).toContain('bg-list-selected');
    expect(selected).not.toContain(MENTION_OPTION_HOVER_CLASS);
    // hover 类仅在未选中分支出现，选中分支不挂任何 hover 底色覆盖。
    expect(selected).not.toMatch(/hover:bg-/);
  });

  it('右侧类型/快捷键徽标在选中行切换为选中前景（亮色浅字 / 暗色深字）', () => {
    expect(MENTION_OPTION_BADGE_CLASS).toContain('text-muted-foreground');
    expect(MENTION_OPTION_BADGE_SELECTED_CLASS).toBe('text-list-selected-foreground/80');
    expect(mentionOptionBadgeClass(false)).toContain('text-muted-foreground');
    expect(mentionOptionBadgeClass(true)).toContain('text-list-selected-foreground/80');
    expect(mentionOptionBadgeClass(true)).not.toContain('text-muted-foreground');
  });
});

describe('applyMentionOptionSelection（纯 DOM 弹层逐行切换）', () => {
  it('选中：移除 hover、加上选中组合类，并同步徽标文字色；取消后原样还原', () => {
    const option = fakeOption(`${MENTION_OPTION_BASE_CLASS} ${MENTION_OPTION_HOVER_CLASS}`);
    const badge = fakeOption(MENTION_OPTION_BADGE_CLASS);

    applyMentionOptionSelection(option, badge, true);
    expect(option.classList.tokens.has(MENTION_OPTION_HOVER_CLASS)).toBe(false);
    for (const token of MENTION_OPTION_SELECTED_TOKENS) {
      expect(option.classList.tokens.has(token)).toBe(true);
    }
    expect(option.classList.tokens.has('bg-list-selected')).toBe(true);
    expect(badge.classList.tokens.has(MENTION_OPTION_BADGE_SELECTED_CLASS)).toBe(true);
    expect(badge.classList.tokens.has('text-muted-foreground')).toBe(false);

    // 重复选中保持幂等（方向键在同一项上重绘）。
    applyMentionOptionSelection(option, badge, true);
    expect(option.classList.tokens.has(MENTION_OPTION_HOVER_CLASS)).toBe(false);
    expect(option.classList.tokens.has('bg-list-selected')).toBe(true);

    applyMentionOptionSelection(option, badge, false);
    expect(option.classList.tokens.has(MENTION_OPTION_HOVER_CLASS)).toBe(true);
    for (const token of MENTION_OPTION_SELECTED_TOKENS) {
      expect(option.classList.tokens.has(token)).toBe(false);
    }
    expect(badge.classList.tokens.has(MENTION_OPTION_BADGE_SELECTED_CLASS)).toBe(false);
    expect(badge.classList.tokens.has('text-muted-foreground')).toBe(true);
  });

  it('缺少徽标（文件选择 / 动作项）时不报错，仅切换行样式', () => {
    const option = fakeOption(`${MENTION_OPTION_BASE_CLASS} ${MENTION_OPTION_HOVER_CLASS}`);
    applyMentionOptionSelection(option, null, true);
    expect(option.classList.tokens.has('bg-list-selected')).toBe(true);
    expect(option.classList.tokens.has(MENTION_OPTION_HOVER_CLASS)).toBe(false);
    applyMentionOptionSelection(null, null, false);
  });
});

describe('两处候选列表接线', () => {
  it('Composer 弹层的 paintSelection 走共用切换函数，不再切换 bg-accent', () => {
    const start = composer.indexOf('const paintSelection = (): void => {');
    expect(start).toBeGreaterThanOrEqual(0);
    const paint = composer.slice(start, composer.indexOf('const renderList', start));
    expect(paint).toContain('applyMentionOptionSelection(');
    expect(paint).not.toContain("toggle('bg-accent'");
    expect(composer).toContain('mentionOptionClass(false)');
    expect(composer).toContain('MENTION_OPTION_BADGE_CLASS');
    expect(composer).not.toContain('px-2 py-1.5 text-left text-sm hover:bg-accent');
    // Bot 彩色名不再内联 style.color，而是经 CSS 变量由选中态规则统一加深。
    expect(composer).not.toContain('name.style.color =');
    expect(composer).toMatch(/name\.style\.setProperty\(\s*'--mention-name-color',/);
    expect(composer).toContain('MENTION_OPTION_NAME_CLASS');
  });

  it('Composer 的 itemBadges 与 itemEls 同步重置并一一入列（分隔线不入列）', () => {
    const start = composer.indexOf('const renderList = (): void => {');
    expect(start).toBeGreaterThanOrEqual(0);
    const render = composer.slice(start, composer.indexOf('return {', start));
    expect(render.match(/itemEls\.push\(li\)/g) ?? []).toHaveLength(1);
    expect(render.match(/itemBadges\.push\(badgeEl\)/g) ?? []).toHaveLength(1);
    expect(render).toContain('itemBadges = [];');
    expect(render.indexOf('itemEls.push(li)')).toBeLessThan(
      render.indexOf('itemBadges.push(badgeEl)'),
    );
    // 分隔线只 append 到 popup，不进入 itemEls/itemBadges。
    expect(render.match(/itemEls\.push/g) ?? []).toHaveLength(1);
  });

  it('ProjectComposeBar 候选行同样使用共用样式（无 bg-accent 残留）', () => {
    expect(projectComposeBar).toContain('mentionOptionClass(index === highlight)');
    expect(projectComposeBar).toContain('mentionOptionBadgeClass(index === highlight)');
    expect(projectComposeBar).not.toContain('bg-accent');
    // 默认无高亮项（highlight=-1）仍走未选中 hover 分支。
    expect(projectComposeBar).toContain('let highlight = $state(-1)');
  });
});
