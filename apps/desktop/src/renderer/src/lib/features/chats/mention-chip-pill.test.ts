import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import { ACCENT_COLORS, type AccentColor } from '../../avatars/presets';
import { mentionChipAppearance, type MentionChipSurface } from './mention-chip-pill';

function accent(id: AccentColor['id']): AccentColor {
  const found = ACCENT_COLORS.find((color) => color.id === id);
  if (found === undefined) throw new Error(`未知强调色 ${id}`);
  return found;
}

/** 单聊/交换会话的用户气泡：底色就是当前会话 Bot 的强调色。 */
function userBubble(surfaceAccent: AccentColor | null): MentionChipSurface {
  return { accent: surfaceAccent, isUserBubble: true };
}

const NONE = { background: null, foreground: null };

describe('@提及胶囊外观：按当前 Bot 与目标的强调色关系决定', () => {
  test('两个固定色相同：补白底，前景不覆盖（目标原色压回白底可见）', () => {
    expect(mentionChipAppearance(accent('red'), userBubble(accent('red')))).toEqual({
      background: '#ffffff',
      foreground: null,
    });
    expect(mentionChipAppearance(accent('blue'), userBubble(accent('blue')))).toEqual({
      background: '#ffffff',
      foreground: null,
    });
  });

  test('两个固定色不同：不补底、不覆盖（尽量不添加背景色）', () => {
    expect(mentionChipAppearance(accent('red'), userBubble(accent('blue')))).toEqual(NONE);
    expect(mentionChipAppearance(accent('orange'), userBubble(accent('red')))).toEqual(NONE);
    expect(mentionChipAppearance(accent('amber'), userBubble(accent('green')))).toEqual(NONE);
  });

  test('两者都是自动「黑白」：不补底，目标头像+名称取反色', () => {
    expect(mentionChipAppearance(accent('mono'), userBubble(accent('mono')))).toEqual({
      background: null,
      foreground: 'var(--avatar-mono-contrast)',
    });
  });

  test('当前 Bot 非自动、目标自动：不补底，目标一律白色（不随主题变黑）', () => {
    for (const id of ['red', 'orange', 'amber', 'blue', 'purple', 'gray'] as const) {
      expect(mentionChipAppearance(accent('mono'), userBubble(accent(id)))).toEqual({
        background: null,
        foreground: '#ffffff',
      });
    }
  });

  test('当前 Bot 自动、目标固定色：直接显示（固定色在 mono 气泡上可见）', () => {
    expect(mentionChipAppearance(accent('red'), userBubble(accent('mono')))).toEqual(NONE);
    expect(mentionChipAppearance(accent('amber'), userBubble(accent('mono')))).toEqual(NONE);
  });

  test('项目组 primary 气泡：仅自动「黑白」目标补 primary 反色底', () => {
    expect(mentionChipAppearance(accent('mono'), userBubble(null))).toEqual({
      background: 'var(--primary-foreground)',
      foreground: null,
    });
    expect(mentionChipAppearance(accent('red'), userBubble(null))).toEqual(NONE);
    expect(mentionChipAppearance(accent('amber'), userBubble(null))).toEqual(NONE);
  });

  test('非用户气泡 / 无表面 / 非 Bot 胶囊：DOM 与不补底时一致', () => {
    expect(mentionChipAppearance(accent('red'), null)).toEqual(NONE);
    expect(
      mentionChipAppearance(accent('red'), { accent: accent('red'), isUserBubble: false }),
    ).toEqual(NONE);
    // Project 组 / 团队成员 / 本地路径胶囊没有强调色，名称跟随气泡文字色。
    expect(mentionChipAppearance(null, userBubble(accent('mono')))).toEqual(NONE);
    expect(mentionChipAppearance(null, userBubble(null))).toEqual(NONE);
  });
});

describe('.mention-chip-pill 样式', () => {
  const CSS = readFileSync(new URL('../../../app.css', import.meta.url), 'utf8');

  test('有底色时统一 4px 圆角 + 下发的底色，内边距不改变正文排版', () => {
    const block = /\.mention-chip-pill\s*\{([^}]*)\}/.exec(CSS);
    expect(block).not.toBeNull();
    const declarations = block![1]!;
    // 圆角与底色在同一条规则里：任何补底（同色白底 / primary 反色底）都不会
    // 出现直角色块；4px 是最小档位（2px 观感像直角，用户要求调到 4px）。
    expect(declarations).toContain('border-radius: 4px');
    expect(declarations).toContain('background: var(--mention-chip-bg)');
    // 左右各 4px 内边距、-2px margin 抵消：净占位不变；上下 0.12em 只把底色
    // 补回 1.45em 的观感（行内元素的上下的 padding 不参与行高计算）。
    expect(declarations).toContain('padding: 0.12em 4px');
    expect(declarations).toContain('margin: 0 -2px');
  });

  test('组件把外观接到名字、底色与头像上（不会漏挂圆角或只改一半）', () => {
    const CHIP = readFileSync(new URL('./MentionChip.svelte', import.meta.url), 'utf8');
    expect(CHIP).toContain('mentionChipAppearance(accent, surface)');
    // 有底色才挂 pill 类，类与背景变量同时下发。
    expect(CHIP).toContain('class:mention-chip-pill={pillBackground !== null}');
    expect(CHIP).toContain('style:--mention-chip-bg={pillBackground ?? undefined}');
    // 前景覆盖同时作用于名称与头像（fillOverride），眼睛取气泡底色。
    expect(CHIP).toContain('style:--mention-accent={foreground ?? accent?.hex}');
    expect(CHIP).toContain('fillOverride={foreground}');
    expect(CHIP).toContain('{eyeOverride}');
  });

  test('头像的覆盖色由 BotAvatar 透传到预置头像（优先于强调色）', () => {
    const AVATAR = readFileSync(new URL('../../avatars/BotAvatar.svelte', import.meta.url), 'utf8');
    expect(AVATAR).toContain('fillOverride?: string | null;');
    expect(AVATAR).toContain('eyeOverride?: string | null;');
    expect(AVATAR).toMatch(/<BotPresetAvatar[\s\S]*?\{fillOverride\}[\s\S]*?\{eyeOverride\}/);

    const PRESET = readFileSync(
      new URL('../../avatars/BotPresetAvatar.svelte', import.meta.url),
      'utf8',
    );
    expect(PRESET).toContain('fillOverride ?? parsed.color.hex');
    expect(PRESET).toContain('eyeOverride ?? avatarOnFillForeground(parsed.color)');
  });
});
