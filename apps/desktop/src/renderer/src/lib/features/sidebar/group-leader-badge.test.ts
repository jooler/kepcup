import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { SidebarLayout } from '@kepcup/shared';
import { groupLeaderBadgePlacement, isConversationGroupLeader } from './group-leader-badge';

function layout(overrides: Partial<SidebarLayout> = {}): SidebarLayout {
  return {
    sections: [{ id: 'sec_a', name: '研发' }],
    order: ['sec_a', 'unassigned'],
    assignments: { conv_a: 'sec_a' },
    collapsed: {},
    pinned: {},
    leaders: { sec_a: 'bot_a' },
    connectItems: [],
    ...overrides,
  };
}

const direct = {
  id: 'conv_a',
  type: 'direct',
  readOnly: false,
  directBotId: 'bot_a',
  bot: { id: 'bot_a', status: 'active' },
};

describe('group leader sidebar badge', () => {
  it('shows only when the bot leads its direct conversation’s named sidebar group', () => {
    expect(isConversationGroupLeader(layout(), direct)).toBe(true);
    // 同组负责人换成别的 Bot → 当前 Bot 不显示。
    expect(isConversationGroupLeader(layout({ leaders: { sec_a: 'bot_other' } }), direct)).toBe(
      false,
    );
    // 「未指定」分组不显示负责人。
    expect(isConversationGroupLeader(layout({ assignments: {} }), direct)).toBe(false);
    expect(isConversationGroupLeader(layout({ leaders: {} }), direct)).toBe(false);
  });

  it('ignores deleted bots, non-direct conversations and read-only conversations', () => {
    expect(
      isConversationGroupLeader(layout(), {
        ...direct,
        bot: { id: 'bot_a', status: 'deleted' },
      }),
    ).toBe(false);
    expect(isConversationGroupLeader(layout(), { ...direct, bot: null })).toBe(false);
    // 附带 Bot 与对话的 directBotId 不匹配时不显示徽标。
    expect(isConversationGroupLeader(layout(), { ...direct, directBotId: 'bot_other' })).toBe(
      false,
    );
    expect(isConversationGroupLeader(layout(), { ...direct, directBotId: null })).toBe(false);
    expect(isConversationGroupLeader(layout(), { ...direct, type: 'project' })).toBe(false);
    expect(isConversationGroupLeader(layout(), { ...direct, type: 'bot_direct' })).toBe(false);
    expect(isConversationGroupLeader(layout(), { ...direct, readOnly: true })).toBe(false);
    expect(isConversationGroupLeader(null, direct)).toBe(false);
    expect(isConversationGroupLeader(layout(), null)).toBe(false);
  });

  it('tolerates layouts missing leaders / assignments / sections (old core payloads)', () => {
    const noLeaders = {
      sections: [{ id: 'sec_a', name: '研发' }],
      assignments: { conv_a: 'sec_a' },
    } as unknown as SidebarLayout;
    expect(isConversationGroupLeader(noLeaders, direct)).toBe(false);
    const noFields = {} as unknown as SidebarLayout;
    expect(isConversationGroupLeader(noFields, direct)).toBe(false);
  });

  it('hides placement when the bot is not a leader', () => {
    expect(
      groupLeaderBadgePlacement({ expanded: true, hasPendingCard: false, groupLeader: false }),
    ).toEqual({
      visible: false,
      variant: 'inline',
      positionClass: '',
    });
  });

  it('places the badge inline left of the name (not on the avatar corner) in expanded mode', () => {
    expect(
      groupLeaderBadgePlacement({ expanded: true, hasPendingCard: false, groupLeader: true }),
    ).toEqual({ visible: true, variant: 'inline', positionClass: '' });
    // 展开态徽标已不在头像角上，不再与待确认权限卡片抢角，形态保持一致。
    expect(
      groupLeaderBadgePlacement({ expanded: true, hasPendingCard: true, groupLeader: true }),
    ).toEqual({ visible: true, variant: 'inline', positionClass: '' });
  });

  it('keeps the avatar corner badge in collapsed icon mode', () => {
    expect(
      groupLeaderBadgePlacement({ expanded: false, hasPendingCard: false, groupLeader: true }),
    ).toEqual({ visible: true, variant: 'corner', positionClass: '-top-0.5 -right-0.5' });
  });

  it('shifts the collapsed corner badge left of the pending permission card', () => {
    const icon = groupLeaderBadgePlacement({
      expanded: false,
      hasPendingCard: true,
      groupLeader: true,
    });
    expect(icon.visible).toBe(true);
    expect(icon.variant).toBe('corner');
    expect(icon.positionClass).not.toBe('-top-0.5 -right-0.5');
    expect(icon.positionClass).toMatch(/right-/);
  });

  it('renders the expanded badge left of the conversation name, not inside the avatar container', () => {
    const source = readFileSync(new URL('./AppSidebar.svelte', import.meta.url), 'utf8');
    // 展开态：徽标在名字文字左侧、与名字同一行的 flex 容器里。
    const nameRow =
      /<span class="flex min-w-0 flex-1 items-center gap-1">\s*\{#if leaderBadge\.visible\}\s*\{@render groupLeaderBadgeInline\(\)\}\s*\{\/if\}\s*<span class="min-w-0 truncate text-sm" data-testid="conversation-name">/;
    expect(source).toMatch(nameRow);
    // 头像容器：只有待确认权限卡片，不再叠放负责人徽标。
    const avatarBlock = /<span class="relative inline-flex shrink-0">([\s\S]*?)<\/span>/.exec(
      source,
    );
    expect(avatarBlock).not.toBeNull();
    expect(avatarBlock?.[1]).not.toContain('groupLeaderBadge');
    // 图标态（折叠侧栏）保留头像右上角角标。
    expect(source).toContain('{@render groupLeaderBadgeCorner(leaderBadge.positionClass)}');
    // 徽标不再带圆形/底色背景或阴影，只显示证件卡 icon（IdCard）本身。
    for (const [snippet, sizeClass] of [
      ['groupLeaderBadgeInline', 'size-3.5!'],
      ['groupLeaderBadgeCorner', 'size-3!'],
    ] as const) {
      const block = new RegExp(`\\{#snippet ${snippet}[^}]*\\}([\\s\\S]*?)\\{\\/snippet\\}`).exec(
        source,
      )?.[1];
      expect(block).toBeTruthy();
      const classAttr = /class="([^"]+)"/.exec(block ?? '')?.[1];
      expect(classAttr).toBeTruthy();
      expect(classAttr).not.toMatch(/(?:^|\s)(?:rounded-full|bg-|shadow|ring-)/);
      expect(block).toContain('<IdCard');
      expect(block).not.toContain('<Crown');
      // 徽标 icon 尺寸显式固定（MenuButton 的 [&_svg]:size-auto 会盖过 width/height 属性）。
      expect(block).toContain(sizeClass);
    }
  });
});
