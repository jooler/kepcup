import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';

/**
 * @提及胶囊的行内布局（用户气泡里胶囊比正文高、单行气泡顶部留白的问题）：
 * 容器必须是 inline——inline-flex 的基线取第一个 flex item（Bot 头像是 svg，
 * 没有文字基线），胶囊整体被抬高；flex 盒又被内部 line-height 撑高，导致所在
 * 行盒变高、药丸气泡顶部多出一截留白。这里守住这两条底线。
 */
const CSS = readFileSync(new URL('../../../app.css', import.meta.url), 'utf8');
const CHIP = readFileSync(new URL('./MentionChip.svelte', import.meta.url), 'utf8');

/** 取 app.css 里某个选择器（含多行选择器）的那组声明。 */
function declarations(selector: string): string {
  const head = `${selector} {`;
  const start = CSS.indexOf(head);
  if (start === -1) throw new Error(`app.css 里找不到 ${selector}`);
  const end = CSS.indexOf('}', start);
  return CSS.slice(start + head.length, end);
}

describe('@提及胶囊：行内布局与基线', () => {
  test('容器用 inline，不参与行高计算，也不靠 gap 拉间距', () => {
    const chip = declarations('.mention-chip');
    expect(chip).toContain('display: inline');
    expect(chip).not.toContain('inline-flex');
    // 有 gap 就说明还是 flex 容器（inline 布局下 gap 无效）。
    expect(chip).not.toMatch(/\bgap\s*:/);
    // 行高跟正文一致：胶囊自己的 line-height 大于正文会顶高行盒。
    expect(chip).toContain('line-height: inherit');
    // 只有横向内边距：纵向留白会把底色撑出字体的 content area。
    expect(chip).toContain('padding: 0 2px');
    // inline 之后头像与名称是两个行内盒，不加 nowrap 会在胶囊中间断行。
    expect(chip).toContain('white-space: nowrap');
  });

  test('名称是 inline-block（保住 ellipsis）且压回正文基线', () => {
    const label = declarations('.mention-chip-label');
    expect(label).toContain('display: inline-block');
    expect(label).toContain('overflow: hidden');
    expect(label).toContain('text-overflow: ellipsis');
    expect(label).toContain('white-space: nowrap');
    // overflow 非 visible 的 inline-block 基线是下外边距：必须靠
    // line-height: normal + vertical-align: text-bottom 把盒内文字基线拉回正文
    // 基线（只用 vertical-align: baseline 会让名称高 5px、整行撑高 5px）。
    expect(label).toContain('line-height: normal');
    expect(label).toContain('vertical-align: text-bottom');
    expect(label).not.toContain('vertical-align: baseline');
  });

  test('头像按 emoji 的墨迹中心上移，间距由 margin 提供', () => {
    const avatar = declarations('.mention-chip-avatar');
    expect(avatar).toContain('display: inline-flex');
    // middle 把盒中心放在 x-height 中线上；正文 emoji 的墨迹中心更高，用
    // position/top 做纯视觉上移（不参与行盒计算，也不受首字母占位头像的内部
    // 文字基线影响——实测长度类 vertical-align 会把它整体下沉并撑高行盒 1px）。
    expect(avatar).toContain('vertical-align: middle');
    expect(avatar).toContain('position: relative');
    expect(avatar).toMatch(/top:\s*-0\.24em/);
    expect(avatar).toContain('margin-inline-end: 4px');
    expect(avatar).not.toMatch(/vertical-align:\s*(-?[\d.]+px|-?[\d.]+em|text-bottom)/);
  });

  test('项目组 / 成员 / 路径图标保持文字中线对齐，不跟着头像上移', () => {
    const icon = declarations('.mention-chip-icon');
    expect(icon).toContain('display: inline-flex');
    expect(icon).toContain('vertical-align: middle');
    expect(icon).not.toContain('position: relative');
    expect(icon).not.toContain('top:');
    expect(icon).toContain('margin-inline-end: 4px');
  });

  test('组件模板里名称紧跟 {/if}，不留会被渲染成空格的空白', () => {
    expect(CHIP).toContain('class="{avatarClass} mention-chip-avatar"');
    expect(CHIP).toContain('{/if}<span class="mention-chip-label">{label}</span>');
  });
});
