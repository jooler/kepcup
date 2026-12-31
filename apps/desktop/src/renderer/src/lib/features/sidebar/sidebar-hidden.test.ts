import { describe, expect, it } from 'vitest';
import {
  connectEntryKey,
  teamConversationEntryKey,
  teamEntryKeysToRestore,
  teamRosterEntryKey,
  teamSidebarMenuEntryKey,
  visibleTeamConversations,
  visibleTeamRosterEntries,
} from './sidebar-hidden';

describe('左栏隐藏键（sidebar-hidden 纯逻辑）', () => {
  it('Connect / team-server 键格式稳定且互不冲突', () => {
    expect(connectEntryKey('c1')).toBe('connect:c1');
    expect(teamConversationEntryKey('h1', 'conv1')).toBe('team:h1:conversation:conv1');
    expect(teamRosterEntryKey('h1', 'bot', 'bot1')).toBe('team:h1:bot:bot1');
    expect(teamRosterEntryKey('h1', 'member', 'm1')).toBe('team:h1:member:m1');
    expect(
      teamSidebarMenuEntryKey({ kind: 'conversation', serverHash: 'h1', conversationId: 'conv1' }),
    ).toBe('team:h1:conversation:conv1');
    expect(teamSidebarMenuEntryKey({ kind: 'bot', serverHash: 'h1', botId: 'bot1' })).toBe(
      'team:h1:bot:bot1',
    );
    expect(teamSidebarMenuEntryKey({ kind: 'member', serverHash: 'h1', memberId: 'm1' })).toBe(
      'team:h1:member:m1',
    );
  });

  it('打开团队会话时要恢复的键：会话行 + 对应 Bot / 真人名册键', () => {
    expect(
      teamEntryKeysToRestore('h1', { id: 'conv_bot', type: 'direct', directBotId: 'bot1' }),
    ).toEqual(['team:h1:conversation:conv_bot', 'team:h1:bot:bot1']);
    expect(
      teamEntryKeysToRestore('h1', {
        id: 'conv_dm',
        type: 'dm',
        peerPrincipalIds: ['me', 'peer1'],
      }),
    ).toEqual(['team:h1:conversation:conv_dm', 'team:h1:member:me', 'team:h1:member:peer1']);
    // 其它类型（项目组等）只清会话行键本身。
    expect(teamEntryKeysToRestore('h1', { id: 'proj1', type: 'project' })).toEqual([
      'team:h1:conversation:proj1',
    ]);
  });

  it('team-server 会话行与名册行按隐藏键过滤', () => {
    const hidden = new Set([
      teamConversationEntryKey('h1', 'conv_hidden'),
      teamRosterEntryKey('h1', 'bot', 'bot_hidden'),
      teamRosterEntryKey('h1', 'member', 'm_hidden'),
    ]);
    const isHidden = (key: string): boolean => hidden.has(key);
    const rows = [{ id: 'conv_hidden' }, { id: 'conv_visible' }];
    expect(visibleTeamConversations('h1', rows, isHidden).map((row) => row.id)).toEqual([
      'conv_visible',
    ]);
    // 同 id 在另一台服务器上不受影响。
    expect(visibleTeamConversations('h2', rows, isHidden).map((row) => row.id)).toEqual([
      'conv_hidden',
      'conv_visible',
    ]);
    expect(
      visibleTeamRosterEntries(
        'h1',
        'bot',
        [{ id: 'bot_hidden' }, { id: 'bot_visible' }],
        isHidden,
      ).map((entry) => entry.id),
    ).toEqual(['bot_visible']);
    expect(
      visibleTeamRosterEntries(
        'h1',
        'member',
        [{ id: 'm_hidden' }, { id: 'm_visible' }],
        isHidden,
      ).map((entry) => entry.id),
    ).toEqual(['m_visible']);
  });
});
