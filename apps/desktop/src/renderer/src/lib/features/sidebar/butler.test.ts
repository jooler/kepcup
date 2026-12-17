import { describe, expect, test } from 'vitest';
import type { ConversationView } from '$lib/stores/chat.svelte';
import {
  hasNonButlerBot,
  isButlerConversation,
  partitionSidebarConversations,
  showButlerSetting,
} from './butler';
import {
  UNASSIGNED_SECTION_ID,
  createSection,
  emptySidebarSections,
  layoutSidebarSections,
  visibleSectionGroups,
} from './sidebar-sections';

function conversation(
  id: string,
  options: { type?: ConversationView['type']; systemRole?: 'butler' | null } = {},
): ConversationView {
  return {
    id,
    type: options.type ?? 'direct',
    bot: { systemRole: options.systemRole ?? null },
  } as unknown as ConversationView;
}

describe('butler conversation helpers', () => {
  test('isButlerConversation only matches direct chats with the butler bot', () => {
    expect(isButlerConversation(conversation('c1', { systemRole: 'butler' }))).toBe(true);
    expect(isButlerConversation(conversation('c2'))).toBe(false);
    // 项目组等非直聊即使带管家 Bot 也不算管家私聊。
    expect(
      isButlerConversation(conversation('p1', { type: 'project', systemRole: 'butler' })),
    ).toBe(false);
    expect(isButlerConversation(undefined)).toBe(false);
  });

  test('showButlerSetting defaults to true for legacy settings without the field', () => {
    expect(showButlerSetting(null)).toBe(true);
    expect(showButlerSetting(undefined)).toBe(true);
    expect(showButlerSetting({})).toBe(true);
    expect(showButlerSetting({ showButler: undefined })).toBe(true);
    expect(showButlerSetting({ showButler: true })).toBe(true);
    expect(showButlerSetting({ showButler: false })).toBe(false);
  });

  test('hasNonButlerBot requires at least one non-butler bot', () => {
    expect(hasNonButlerBot([])).toBe(false);
    expect(hasNonButlerBot(null)).toBe(false);
    expect(hasNonButlerBot(undefined)).toBe(false);
    expect(hasNonButlerBot([{ systemRole: 'butler' }])).toBe(false);
    expect(hasNonButlerBot([{ systemRole: 'butler' }, { systemRole: null }])).toBe(true);
    expect(hasNonButlerBot([{ systemRole: 'butler' }, {}])).toBe(true);
    expect(hasNonButlerBot([{ systemRole: undefined }])).toBe(true);
  });

  test('partitionSidebarConversations keeps butler separate when shown (pinned / merged positions stay data-driven)', () => {
    const butler = conversation('butler', { systemRole: 'butler' });
    const a = conversation('a');
    const project = conversation('p', { type: 'project' });
    const { butler: butlers, others } = partitionSidebarConversations([butler, project, a], true);
    expect(butlers.map((c) => c.id)).toEqual(['butler']);
    expect(others.map((c) => c.id)).toEqual(['p', 'a']);
  });

  test('partitionSidebarConversations hides butler entries when showButler is off without dropping data', () => {
    const all = [
      conversation('butler', { systemRole: 'butler' }),
      conversation('a'),
      conversation('b', { type: 'project' }),
    ];
    const snapshot = JSON.stringify(all);
    const { butler, others } = partitionSidebarConversations(all, false);
    expect(butler).toEqual([]);
    expect(others.map((c) => c.id)).toEqual(['a', 'b']);
    // 只影响视图拆分，原数组数据不变；重新开启立即恢复。
    expect(JSON.stringify(all)).toBe(snapshot);
    expect(partitionSidebarConversations(all, true).butler.map((c) => c.id)).toEqual(['butler']);
  });

  test('only-butler list yields an empty visible set when hidden', () => {
    const all = [conversation('butler', { systemRole: 'butler' })];
    const hidden = partitionSidebarConversations(all, false);
    expect(hidden.butler).toHaveLength(0);
    expect(hidden.others).toHaveLength(0);
    const shown = partitionSidebarConversations(all, true);
    expect(shown.butler.map((c) => c.id)).toEqual(['butler']);
    expect(shown.others).toHaveLength(0);
  });

  test('hidden butler leaves no empty groups or separators behind in sidebar layout', () => {
    // 只有管家 + 关闭显示：分区后没有任何可见对话，空组被剔除，不会残留组名 / 分隔线。
    const all = [conversation('butler', { systemRole: 'butler' })];
    const hidden = partitionSidebarConversations(all, false);
    const layout = layoutSidebarSections(hidden.others, emptySidebarSections());
    expect(visibleSectionGroups(layout.groups)).toEqual([]);

    // 有自定义分组时同样不留空组；其它对话照常进入各自分组。
    const withOther = [conversation('butler', { systemRole: 'butler' }), conversation('a')];
    const partition = partitionSidebarConversations(withOther, false);
    const custom = createSection(emptySidebarSections(), '项目', 'sec_projects')!;
    const customLayout = layoutSidebarSections(partition.others, custom.state);
    expect(visibleSectionGroups(customLayout.groups).map((group) => group.id)).toEqual([
      UNASSIGNED_SECTION_ID,
    ]);
    expect(
      visibleSectionGroups(customLayout.groups).flatMap((group) =>
        group.conversations.map((c) => c.id),
      ),
    ).toEqual(['a']);
  });
});
