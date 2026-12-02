import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import { ACCENT_COLORS, type AccentColor } from '../../avatars/presets';
import { mentionChipPillBackground, type MentionChipSurface } from './mention-chip-pill';

function accent(id: AccentColor['id']): AccentColor {
  const found = ACCENT_COLORS.find((color) => color.id === id);
  if (found === undefined) throw new Error(`未知强调色 ${id}`);
  return found;
}

/** 单聊/交换会话的用户气泡：底色就是当前会话 Bot 的强调色。 */
function userBubble(surfaceAccent: AccentColor | null): MentionChipSurface {
  return { accent: surfaceAccent, isUserBubble: true };
}

describe('@提及胶囊的同色兜底浅底', () => {
  test('用户气泡与胶囊同一固定色：纯白（固定色气泡上的文字是白色，同色名称在白底上可见）', () => {
    expect(mentionChipPillBackground(accent('red'), userBubble(accent('red')))).toBe('#ffffff');
    expect(mentionChipPillBackground(accent('blue'), userBubble(accent('blue')))).toBe('#ffffff');
  });

  test('两边都是「黑白」：取反色 var(--avatar-mono-contrast)，亮/暗主题各自可读', () => {
    // mono 的 hex 是 var(--avatar-mono)，不能像固定色那样用白底（暗色下是白底黑字，
    // 白底会让名称变成白字）。
    expect(mentionChipPillBackground(accent('mono'), userBubble(accent('mono')))).toBe(
      'var(--avatar-mono-contrast)',
    );
  });

  test('不同强调色：不加底色（df006714 的去底色保持）', () => {
    expect(mentionChipPillBackground(accent('blue'), userBubble(accent('red')))).toBeNull();
    expect(mentionChipPillBackground(accent('mono'), userBubble(accent('amber')))).toBeNull();
    expect(mentionChipPillBackground(accent('red'), userBubble(accent('mono')))).toBeNull();
  });

  test('项目组用户气泡（无单一强调色，bg-primary）+ 黑白胶囊：取 primary 反色', () => {
    expect(mentionChipPillBackground(accent('mono'), userBubble(null))).toBe(
      'var(--primary-foreground)',
    );
  });

  test('项目组用户气泡 + 固定色胶囊：不动（固定色在 primary 上可见）', () => {
    expect(mentionChipPillBackground(accent('red'), userBubble(null))).toBeNull();
    expect(mentionChipPillBackground(accent('amber'), userBubble(null))).toBeNull();
  });

  test('非用户气泡 / 无表面 / 非 Bot 胶囊（accent 为 null）：不加底色', () => {
    expect(mentionChipPillBackground(accent('red'), null)).toBeNull();
    expect(
      mentionChipPillBackground(accent('red'), { accent: accent('red'), isUserBubble: false }),
    ).toBeNull();
    // 项目组 / 团队成员 / 本地路径胶囊没有强调色，名称跟随气泡文字色。
    expect(mentionChipPillBackground(null, userBubble(accent('mono')))).toBeNull();
  });
});

describe('.mention-chip-pill 样式', () => {
  const CSS = readFileSync(new URL('../../../app.css', import.meta.url), 'utf8');

  test('最小圆角 + 下发的浅底，内边距不改变正文排版', () => {
    const block = /\.mention-chip-pill\s*\{([^}]*)\}/.exec(CSS);
    expect(block).not.toBeNull();
    const declarations = block![1]!;
    expect(declarations).toContain('border-radius: 2px');
    expect(declarations).toContain('background: var(--mention-chip-bg)');
    // 左右各 4px 内边距、-2px margin 抵消：净占位与 .mention-chip 的 2px 一致。
    expect(declarations).toContain('padding: 0 4px');
    expect(declarations).toContain('margin: 0 -2px');
  });
});
