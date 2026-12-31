import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  ACCENT_COLORS,
  AVATAR_FOREGROUND_LIGHT,
  DEFAULT_ACCENT_COLOR,
} from '../../avatars/presets';
import { activeTaskBadgePaint, activeTaskBotIdOf } from './active-task-badge';

const sidebar = readFileSync(new URL('./AppSidebar.svelte', import.meta.url), 'utf8');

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

describe('activeTaskBotIdOf', () => {
  it('uses the Bot id on single-chat rows, falling back to directBotId', () => {
    expect(activeTaskBotIdOf({ type: 'direct', bot: { id: 'bot_a' }, directBotId: 'bot_a' })).toBe(
      'bot_a',
    );
    expect(activeTaskBotIdOf({ type: 'direct', directBotId: 'bot_b' })).toBe('bot_b');
    expect(activeTaskBotIdOf({ type: 'direct' })).toBeNull();
  });

  it('hides the badge on dm / project rows (no single-bot task semantics)', () => {
    expect(activeTaskBotIdOf({ type: 'dm', bot: { id: 'bot_a' } })).toBeNull();
    expect(activeTaskBotIdOf({ type: 'project', directBotId: 'bot_a' })).toBeNull();
  });
});

describe('collapsed icon-mode task badge wiring', () => {
  const iconStart = sidebar.indexOf('{#each iconGroups as group');
  const iconEnd = sidebar.indexOf('<BotPairsSection collapsed />', iconStart);
  const iconMode = sidebar.slice(iconStart, iconEnd);

  it('renders the running-task count badge inside the icon-mode avatar corner cluster', () => {
    expect(iconStart).toBeGreaterThan(-1);
    expect(iconEnd).toBeGreaterThan(iconStart);
    // 图标态按同一规则取任务 Bot id 并读进行中任务数。
    expect(iconMode).toContain('activeTaskBotIdOf(conversation)');
    expect(iconMode).toContain('botActiveTasks.countFor(taskBotId)');
    // 角标簇绝对定位在头像右上角（留在 Group p-1 内，不被滚动容器裁剪）。
    expect(iconMode).toContain('data-testid="conversation-corner-badges"');
    expect(iconMode).toContain('absolute -top-0.5 -right-0.5 z-10 flex items-center gap-0.5');
    // 任务徽标在簇内、与宽态同配色，只放数字（紧凑圆形）。
    expect(iconMode).toContain('data-testid="bot-task-badge"');
    expect(iconMode).toContain(
      'style="background: {badgePaint.background}; color: {badgePaint.foreground};"',
    );
    expect(iconMode).toContain('pendingPermissionCard(pendingCount, null)');
    // 任务徽标排在未读/提及之后（flex 行内最右 = 头像右上角）。
    const unreadAt = iconMode.indexOf('data-testid="unread-badge"');
    const taskAt = iconMode.indexOf('data-testid="bot-task-badge"');
    expect(unreadAt).toBeGreaterThan(-1);
    expect(taskAt).toBeGreaterThan(unreadAt);
    // 图标态角标不再是三层各自绝对定位（待确认/提及/未读收进簇内流式排布）。
    expect(iconMode).not.toContain("pendingPermissionCard(pendingCount, '-top-0.5 -right-0.5')");
  });

  it('keeps the expanded row chip at the row top-right unchanged', () => {
    const expandedStart = sidebar.indexOf('{#snippet conversationRow');
    const expandedEnd = sidebar.indexOf('{#snippet userMenu', expandedStart);
    const expanded = sidebar.slice(expandedStart, expandedEnd);
    expect(expandedStart).toBeGreaterThan(-1);
    expect(expanded).toContain('absolute top-1 right-2 flex h-4');
    expect(expanded).toContain('data-testid="bot-task-badge"');
    expect(expanded).toContain('activeTaskBotIdOf(conversation)');
    expect(expanded).not.toContain('conversation-corner-badges');
  });
});
