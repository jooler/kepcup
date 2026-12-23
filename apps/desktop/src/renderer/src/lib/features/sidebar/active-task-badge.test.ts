import { describe, expect, it } from 'vitest';
import {
  ACCENT_COLORS,
  AVATAR_FOREGROUND_LIGHT,
  DEFAULT_ACCENT_COLOR,
} from '../../avatars/presets';
import { activeTaskBadgePaint } from './active-task-badge';

describe('activeTaskBadgePaint', () => {
  it('uses the resolved accent as background and inverts mono (auto) via contrast', () => {
    expect(activeTaskBadgePaint('mono', null)).toEqual({
      background: DEFAULT_ACCENT_COLOR.hex,
      foreground: DEFAULT_ACCENT_COLOR.contrast,
    });
    // 黑白强调色必须有随主题取反的对比前景，而不是白色。
    const mono = activeTaskBadgePaint(DEFAULT_ACCENT_COLOR.id, 'upload:avatar.png');
    expect(mono.foreground).toBe(DEFAULT_ACCENT_COLOR.contrast);
    expect(mono.foreground).not.toBe(AVATAR_FOREGROUND_LIGHT);
  });

  it('keeps every non-auto accent chip foreground white', () => {
    for (const color of ACCENT_COLORS.filter((entry) => entry.id !== 'mono')) {
      expect(activeTaskBadgePaint(color.id, null)).toEqual({
        background: color.hex,
        foreground: AVATAR_FOREGROUND_LIGHT,
      });
    }
  });

  it('falls back to the preset avatar colour, then mono, like the avatar', () => {
    expect(activeTaskBadgePaint(null, 'preset:orb:teal')).toEqual({
      background: '#2fa89e',
      foreground: AVATAR_FOREGROUND_LIGHT,
    });
    expect(activeTaskBadgePaint(undefined, 'upload:avatar.png')).toEqual({
      background: DEFAULT_ACCENT_COLOR.hex,
      foreground: DEFAULT_ACCENT_COLOR.contrast,
    });
  });
});
