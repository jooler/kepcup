import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * 左栏禁止选中与拖拽：整栏（文本 / 图片）不能高亮选中、复制或拖拽，输入控件是唯一例外。
 * 做法是在 Sidebar.Root 根元素挂 .sidebar-no-select，靠 user-select 的继承覆盖整棵子树；
 * 渲染在 Sidebar.Root 之外的左栏浮层逐个挂同一个类：
 *   - 模板内 fixed 定位的内容型浮层（右键菜单 / 移动子菜单 /「+」面板 / 窄屏新增页）；
 *   - 走组件 portal 渲染到 body 的 DropdownMenu.Content 与 Tooltip.Content（吃不到根类继承）。
 * 模态对话框刻意不覆盖（见 AppSidebar<样式里注释），这里也不断言。
 * 这里守接线与 CSS 规则，真实选中 / 拖拽行为需真机确认。
 */
const read = (rel: string): string => readFileSync(new URL(rel, import.meta.url), 'utf8');
const sidebar = read('./AppSidebar.svelte');
const styleStart = sidebar.indexOf('<style>');
const template = sidebar.slice(0, styleStart);
const style = sidebar.slice(styleStart);

/** 去掉注释后的 CSS 规则体：按选择器取声明块。 */
const styleRules = style.replace(/\/\*[\s\S]*?\*\//g, '');

function ruleText(selector: string): string {
  const idx = styleRules.indexOf(selector);
  expect(idx, `找不到规则 ${selector}`).toBeGreaterThan(-1);
  const open = styleRules.indexOf('{', idx);
  const close = styleRules.indexOf('}', open);
  return styleRules.slice(idx, close + 1);
}

function ruleBody(selector: string): string {
  const rule = ruleText(selector);
  const open = rule.indexOf('{');
  return rule.slice(open + 1, rule.length - 1);
}

describe('左栏禁止选中：接线', () => {
  it('Sidebar.Root 根元素挂 sidebar-no-select（继承覆盖整棵左栏子树）', () => {
    const rootStart = template.indexOf('<Sidebar.Root');
    expect(rootStart).toBeGreaterThan(-1);
    const rootTag = template.slice(rootStart, template.indexOf('\n>', rootStart) + 2);
    expect(rootTag).toContain('sidebar-no-select');
  });

  it('渲染在 Sidebar.Root 之外的左栏浮层（右键菜单 / 移动子菜单 / + 面板 / 窄屏新增页）同样挂类', () => {
    // 内容型浮层：fixed 定位 + 弹层底色（bg-popover / 窄屏新增页的 bg-background）。
    // 全屏 backdrop 是空按钮，无内容，不在断言范围。
    const overlays = [
      ...template.matchAll(/class="[^"]*\bfixed\b[^"]*(?:bg-popover|bg-background)[^"]*"/g),
    ].map((m) => m[0]);
    // moveSubmenu + 会话 / connect / 分组右键菜单 + 宽屏 + 面板 + 窄屏新增页（6 处）；
    // 同文件里别组新增的浮层（如团队右键菜单）也会被扫到，所以用下限而不是精确计数，
    // 避免提交树与工作树的浮层数不一致时误报。
    expect(overlays.length).toBeGreaterThanOrEqual(6);
    for (const cls of overlays) expect(cls).toContain('sidebar-no-select');
  });

  it('Bot 对话分组的悬停提示（BotPairsSection 的 Tooltip.Content）也挂类', () => {
    const botPairs = read('../bot-pairs/BotPairsSection.svelte');
    const tooltipTags = [...botPairs.matchAll(/<Tooltip\.Content\b[\s\S]*?>/g)].map((m) => m[0]);
    expect(tooltipTags.length).toBeGreaterThan(0);
    for (const tag of tooltipTags) {
      expect(tag, `Bot 对话分组悬停提示未挂 sidebar-no-select：${tag}`).toContain('sidebar-no-select');
    }
  });

  it('组件 portal 浮层（DropdownMenu.Content / Tooltip.Content）逐个挂类', () => {
    // 这两类浮层走 portal 渲染到 body，根类的 user-select 继承够不到，只能逐个挂类。
    const tags = [
      ...template.matchAll(/<(?:DropdownMenu|Tooltip)\.Content\b[\s\S]*?>/g),
    ].map((m) => m[0]);
    const dropdownTags = tags.filter((tag) => tag.startsWith('<DropdownMenu.Content'));
    const tooltipTags = tags.filter((tag) => tag.startsWith('<Tooltip.Content'));
    expect(dropdownTags.length).toBeGreaterThan(0);
    expect(tooltipTags.length).toBeGreaterThan(0);
    for (const tag of tags) {
      expect(tag, `portal 浮层未挂 sidebar-no-select：${tag}`).toContain('sidebar-no-select');
    }
  });
});

describe('左栏禁止选中：CSS 规则', () => {
  it('根类同时写 unprefixed 与 -webkit- 的 user-select: none', () => {
    const body = ruleBody(':global(.sidebar-no-select) {');
    expect(body).toContain('user-select: none;');
    expect(body).toContain('-webkit-user-select: none;');
    // 不靠 !important：类不带 Tailwind 工具类冲突，靠非层叠规则直接生效。
    expect(body).not.toContain('!important');
  });

  it('图片不可拖拽（user-select 不阻止 img 原生拖拽）', () => {
    const body = ruleBody(':global(.sidebar-no-select img) {');
    expect(body).toContain('-webkit-user-drag: none;');
  });

  it('输入控件是唯一例外：只有文本类 input / textarea / contenteditable 放开选字', () => {
    const rule = ruleText(':global(.sidebar-no-select input:not(');
    // 非文本控件（checkbox / radio / range / file / color）保持不可选，对齐 app.css 写法。
    expect(rule).toContain(":not([type='checkbox'])");
    expect(rule).toContain(":not([type='radio'])");
    expect(rule).toContain(":not([type='range'])");
    expect(rule).toContain(":not([type='file'])");
    expect(rule).toContain(":not([type='color'])");
    expect(rule).toContain(':global(.sidebar-no-select textarea),');
    expect(rule).toContain(
      ":global(.sidebar-no-select [contenteditable]:not([contenteditable='false']))",
    );
    expect(rule).toContain('user-select: text;');
    expect(rule).toContain('-webkit-user-select: text;');
    expect(rule).not.toContain('button');
    expect(rule).not.toContain('*');
  });

  it('分组拖拽副本（挂在 body 下、吃不到根类继承）同样禁止选中', () => {
    const body = ruleBody(':global(#dnd-action-dragged-el[data-sidebar-section]) {');
    expect(body).toContain('user-select: none;');
  });
});
