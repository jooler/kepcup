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

describe('@提及胶囊的兜底浅底', () => {
  test('用户气泡 + 固定色胶囊：一律纯白（同色与不同色都补底）', () => {
    // 同一固定色（在 A 的私聊里 @A）：名称与气泡底色完全一致。
    expect(mentionChipPillBackground(accent('red'), userBubble(accent('red')))).toBe('#ffffff');
    expect(mentionChipPillBackground(accent('blue'), userBubble(accent('blue')))).toBe('#ffffff');
    // 不同固定色：红气泡上的橙色名称实测几乎不可见（用户截图场景），同样补白底。
    expect(mentionChipPillBackground(accent('red'), userBubble(accent('blue')))).toBe('#ffffff');
    expect(mentionChipPillBackground(accent('orange'), userBubble(accent('red')))).toBe('#ffffff');
    expect(mentionChipPillBackground(accent('amber'), userBubble(accent('green')))).toBe('#ffffff');
  });

  test('用户气泡 + 「黑白」胶囊：取反色 var(--avatar-mono-contrast)，亮/暗主题各自可读', () => {
    // mono 的 hex 是 var(--avatar-mono)，不能像固定色那样用白底（暗色下是白底黑字，
    // 白底会让名称变成白字）。气泡是什么强调色不影响这条。
    expect(mentionChipPillBackground(accent('mono'), userBubble(accent('mono')))).toBe(
      'var(--avatar-mono-contrast)',
    );
    expect(mentionChipPillBackground(accent('mono'), userBubble(accent('amber')))).toBe(
      'var(--avatar-mono-contrast)',
    );
    expect(mentionChipPillBackground(accent('mono'), userBubble(accent('red')))).toBe(
      'var(--avatar-mono-contrast)',
    );
  });

  test('项目组用户气泡（无单一强调色，bg-primary）+ 黑白胶囊：取 primary 反色', () => {
    expect(mentionChipPillBackground(accent('mono'), userBubble(null))).toBe(
      'var(--primary-foreground)',
    );
  });

  test('项目组用户气泡 + 固定色胶囊：不动（固定色在 primary 上可见，未扩大范围）', () => {
    expect(mentionChipPillBackground(accent('red'), userBubble(null))).toBeNull();
    expect(mentionChipPillBackground(accent('amber'), userBubble(null))).toBeNull();
  });

  test('非用户气泡 / 无表面 / 非 Bot 胶囊（accent 为 null）：不加底色', () => {
    expect(mentionChipPillBackground(accent('red'), null)).toBeNull();
    expect(
      mentionChipPillBackground(accent('red'), { accent: accent('red'), isUserBubble: false }),
    ).toBeNull();
    // Project 组 / 团队成员 / 本地路径胶囊没有强调色，名称跟随气泡文字色。
    expect(mentionChipPillBackground(null, userBubble(accent('mono')))).toBeNull();
  });
});

describe('.mention-chip-pill 样式', () => {
  const CSS = readFileSync(new URL('../../../app.css', import.meta.url), 'utf8');

  test('最小圆角 + 下发的浅底，内边距不改变正文排版', () => {
    const block = /\.mention-chip-pill\s*\{([^}]*)\}/.exec(CSS);
    expect(block).not.toBeNull();
    const declarations = block![1]!;
    // 圆角与底色在同一条规则里：任何补底（固定色白底 / 自动色反色底）都不会
    // 出现直角色块；4px 是最小档位（2px 观感像直角，用户要求调到 4px）。
    expect(declarations).toContain('border-radius: 4px');
    expect(declarations).toContain('background: var(--mention-chip-bg)');
    // 左右各 4px 内边距、-2px margin 抵消：净占位与 .mention-chip 的 2px 一致。
    expect(declarations).toContain('padding: 0 4px');
    expect(declarations).toContain('margin: 0 -2px');
  });

  test('组件对任何非 null 的补底色都挂 .mention-chip-pill（圆角不会漏挂）', () => {
    const SOURCE = readFileSync(new URL('./MentionChip.svelte', import.meta.url), 'utf8');
    // 白底与反色底走的是同一个 pillBackground，类与背景变量同时下发。
    expect(SOURCE).toContain('class:mention-chip-pill={pillBackground !== null}');
    expect(SOURCE).toContain('style:--mention-chip-bg={pillBackground ?? undefined}');
  });
});
