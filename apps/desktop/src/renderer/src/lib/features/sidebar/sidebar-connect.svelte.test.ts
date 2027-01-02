import { afterEach, describe, expect, test, vi } from 'vitest';
import type { SidebarConnectItem } from '@kepcup/shared';
import type {
  ConversationRecord,
  ImContact,
  MemberRecord,
  MessageRecord,
} from '@kepcup/chat-store';
import {
  CONNECT_SIDEBAR_SYNC_DEBOUNCE_MS,
  CONNECT_UNREAD_BADGE_CAP,
  MAX_CONNECT_SIDEBAR_SYNC_ITEMS,
  buildConnectSidebarViews,
  connectUnreadBadgeText,
  connectUnreadCountFor,
  connectViewingConversationId,
  connectItemKindOf,
  connectKindLabelKey,
  connectSidebarSyncItems,
  createConnectSidebarSyncScheduler,
  layoutMixedSidebarSections,
  localConversationItemKind,
  officialMessagesTargetOf,
  officialNotificationOf,
  sidebarListConnectViews,
  type ConnectSidebarView,
} from './sidebar-connect';
import {
  UNASSIGNED_SECTION_ID as UNASSIGNED,
  assignConnectConversation,
  createSection,
  emptySidebarSections,
  normalizeSidebarSections,
  toggleSectionCollapsed,
} from './sidebar-sections';
import type { SidebarSectionsState } from './sidebar-sections';
import { connectEntryKey } from './sidebar-hidden';

function convo(
  conversationId: string,
  overrides: Partial<ConversationRecord> = {},
): ConversationRecord {
  return {
    conversationId,
    type: 'direct',
    title: '',
    avatarUrl: null,
    ownerUserId: null,
    announcement: null,
    status: 'active',
    lastSeq: 4,
    lastMessageAt: 5_000,
    lastMessageId: null,
    lastReadSeq: 0,
    unreadCount: 0,
    mutedUntil: null,
    syncedSeq: 4,
    createdAt: 1_000,
    updatedAt: 4_000,
    ...overrides,
  };
}

function member(conversationId: string, userId: string): MemberRecord {
  return {
    conversationId,
    userId,
    role: 'member',
    status: 'active',
    displayName: `成员-${userId}`,
    avatarUrl: null,
    lastReadSeq: 0,
    joinedAt: 1_000,
  };
}

function message(conversationId: string, body: string): MessageRecord {
  return {
    localId: `m_${conversationId}`,
    messageId: `srv_${conversationId}`,
    clientMessageId: null,
    conversationId,
    seq: 1,
    senderType: 'user',
    senderUserId: 'u_peer',
    senderOfficialAccountId: null,
    messageType: 'text',
    body,
    payloadJson: null,
    durationMs: null,
    replyToId: null,
    attachmentId: null,
    status: 'sent',
    errorCode: null,
    createdAtClient: 5_000,
    createdAtServer: 5_000,
    recalledAt: null,
    deletedAt: null,
    updatedAt: 5_000,
  };
}

function stateWithConnect(items: SidebarConnectItem[]): SidebarSectionsState {
  return normalizeSidebarSections({
    ...emptySidebarSections(),
    sections: [{ id: 'ssc_friends', name: '朋友' }],
    order: ['ssc_friends', UNASSIGNED],
    connectItems: items,
  });
}

describe('Connect 左栏视图', () => {
  const conversations = [
    convo('c_human', { type: 'direct', lastMessageAt: 6_000, unreadCount: 2 }),
    convo('c_official', {
      type: 'official',
      title: '官方通知',
      lastMessageAt: 7_000,
    }),
    convo('c_group', { type: 'group', title: '家庭群', lastMessageAt: 4_000 }),
  ];
  const members = { c_human: [member('c_human', 'u_peer'), member('c_human', 'u_self')] };
  const previews = {
    c_human: message('c_human', '你好呀'),
    c_official: null,
    c_group: null,
  };

  test('未读红点纯函数：正在查看的会话清零、负数收敛、>99 显示 99+', () => {
    expect(connectUnreadCountFor({ conversationId: 'c1', unreadCount: 3 }, null)).toBe(3);
    expect(connectUnreadCountFor({ conversationId: 'c1', unreadCount: 3 }, 'c2')).toBe(3);
    // 当前正在查看的会话不计未读。
    expect(connectUnreadCountFor({ conversationId: 'c1', unreadCount: 3 }, 'c1')).toBe(0);
    expect(connectUnreadCountFor({ conversationId: 'c1', unreadCount: -5 }, null)).toBe(0);
    expect(connectUnreadCountFor({ conversationId: 'c1', unreadCount: Number.NaN }, null)).toBe(0);
    expect(connectUnreadBadgeText(0)).toBeNull();
    expect(connectUnreadBadgeText(-2)).toBeNull();
    expect(connectUnreadBadgeText(1)).toBe('1');
    expect(connectUnreadBadgeText(CONNECT_UNREAD_BADGE_CAP)).toBe('99');
    expect(connectUnreadBadgeText(CONNECT_UNREAD_BADGE_CAP + 1)).toBe('99+');
    expect(connectUnreadBadgeText(1_200)).toBe('99+');
    expect(connectViewingConversationId(false, 'c1')).toBeNull();
    expect(connectViewingConversationId(true, null)).toBeNull();
    expect(connectViewingConversationId(true, 'c1')).toBe('c1');
  });

  test('buildConnectSidebarViews：正在查看的会话 unreadCount 归零，其余条目保留累加未读', () => {
    const views = buildConnectSidebarViews(
      stateWithConnect([]),
      conversations,
      previews,
      members,
      'u_self',
      null,
      null,
      'c_human',
    );
    expect(views.find((v) => v.conversationId === 'c_human')?.unreadCount).toBe(0);
    expect(views.find((v) => v.conversationId === 'c_official')?.unreadCount).toBe(0);
    // 未在查看的会话保留原未读数（此处再构造一个带未读的群聊验证）。
    const withUnread = buildConnectSidebarViews(
      stateWithConnect([]),
      [convo('c_group', { type: 'group', title: '家庭群', unreadCount: 7 })],
      {},
      {},
      'u_self',
      null,
      null,
      'c_human',
    );
    expect(withUnread[0]?.unreadCount).toBe(7);
  });

  test('类型判定：official 会话 → official，普通会话 → human', () => {
    expect(connectItemKindOf({ type: 'official' })).toBe('official');
    expect(connectItemKindOf({ type: 'group' })).toBe('human');
    expect(connectItemKindOf({ type: 'bot' })).toBe('bot');
    expect(connectKindLabelKey('official')).toBe('sidebar.connectKindOfficial');
    expect(connectKindLabelKey('bot')).toBe('sidebar.connectKindBot');
    expect(connectKindLabelKey('human')).toBe('sidebar.connectKindHuman');
  });

  test('构造视图：标题 / 摘要 / 未读 / 活跃时间与分组归属来自本地数据与映射表', () => {
    const state = stateWithConnect([
      {
        conversationId: 'c_human',
        sectionId: 'ssc_friends',
        itemKind: 'human',
        title: '旧标题',
        lastPreview: '旧摘要',
        unreadCount: 0,
        lastActiveAt: 1,
      },
    ]);
    const views = buildConnectSidebarViews(state, conversations, previews, members, 'u_self');
    expect(views).toHaveLength(3);
    const human = views.find((v) => v.conversationId === 'c_human')!;
    expect(human).toMatchObject({
      id: 'c_human',
      sectionId: 'ssc_friends',
      itemKind: 'human',
      title: '成员-u_peer',
      preview: '你好呀',
      unreadCount: 2,
      lastActiveAt: 6_000,
    });
    const official = views.find((v) => v.conversationId === 'c_official')!;
    expect(official).toMatchObject({
      sectionId: UNASSIGNED,
      itemKind: 'official',
      title: '官方通知',
      lastActiveAt: 7_000,
    });
    // 映射表里有、本地不存在的会话不展示（旧账号 / 已清理的残留映射保留在库里）
    expect(views.some((v) => v.conversationId === 'c_missing')).toBe(false);
  });

  test('自我会话（type=self）左栏条目直接显示自己的用户名，而不是「我自己」占位标题', () => {
    const state = stateWithConnect([]);
    const selfConvo = convo('c_self', { type: 'self', title: '', lastMessageAt: 9_000 });
    const selfMembers = {
      c_self: [{ ...member('c_self', 'u_self'), displayName: '彭飞' }],
    };
    const views = buildConnectSidebarViews(state, [selfConvo], {}, selfMembers, 'u_self');
    expect(views).toHaveLength(1);
    expect(views[0]).toMatchObject({
      conversationId: 'c_self',
      conversationType: 'self',
      title: '彭飞',
      itemKind: 'human',
    });
    // 成员表缺显示名时回落到当前账号显示名。
    const noMemberViews = buildConnectSidebarViews(state, [selfConvo], {}, {}, 'u_self', '账号名');
    expect(noMemberViews[0]?.title).toBe('账号名');
  });

  test('头像回填：单聊取对端成员 avatarUrl，群聊取会话 avatarUrl，自我会话取自己的头像', () => {
    const state = stateWithConnect([]);
    const convos = [
      convo('c_dm', { type: 'direct' }),
      convo('c_grp', {
        type: 'group',
        title: '家庭群',
        avatarUrl: 'https://example.com/group.png',
      }),
      convo('c_me', { type: 'self' }),
    ];
    const memberMap = {
      c_dm: [
        { ...member('c_dm', 'u_me'), avatarUrl: 'https://example.com/me.png' },
        { ...member('c_dm', 'u_peer'), avatarUrl: 'https://example.com/peer.png' },
      ],
      c_grp: [{ ...member('c_grp', 'u_me'), avatarUrl: 'https://example.com/me.png' }],
      c_me: [
        {
          ...member('c_me', 'u_me'),
          displayName: '彭飞',
          avatarUrl: 'https://example.com/me-member.png',
        },
      ],
    };
    const views = buildConnectSidebarViews(
      state,
      convos,
      {},
      memberMap,
      'u_me',
      '彭飞',
      'https://example.com/me-account.png',
    );
    expect(views.find((v) => v.conversationId === 'c_dm')?.avatarUrl).toBe(
      'https://example.com/peer.png',
    );
    expect(views.find((v) => v.conversationId === 'c_grp')?.avatarUrl).toBe(
      'https://example.com/group.png',
    );
    // 自我会话：成员表里自己的头像优先于账号头像。
    expect(views.find((v) => v.conversationId === 'c_me')?.avatarUrl).toBe(
      'https://example.com/me-member.png',
    );
  });

  test('标题：单聊对端有备注名时左栏标题用备注名，无备注 / 自己条目回落原名', () => {
    const state = stateWithConnect([]);
    const convos = [convo('c_dm', { type: 'direct' }), convo('c_me', { type: 'self' })];
    const memberMap = {
      c_dm: [member('c_dm', 'u_me'), { ...member('c_dm', 'u_peer'), displayName: '张三' }],
      c_me: [{ ...member('c_me', 'u_me'), displayName: '我' }],
    };
    const base = {
      displayName: '张三',
      avatarUrl: null,
      remark: '',
      remarkAvatar: null,
      tags: [],
      blocked: false,
      isSelf: false,
      updatedAt: null,
    };
    const contacts: ImContact[] = [
      { ...base, userId: 'u_peer', remark: '老张' },
      { ...base, userId: 'u_me', displayName: '我', remark: '自己备注不生效', isSelf: true },
    ];
    const views = buildConnectSidebarViews(
      state,
      convos,
      {},
      memberMap,
      'u_me',
      '我',
      null,
      null,
      contacts,
    );
    expect(views.find((v) => v.conversationId === 'c_dm')?.title).toBe('老张');
    expect(views.find((v) => v.conversationId === 'c_me')?.title).toBe('我');
    // 未带通讯录（旧调用）或空备注时回落对端原始显示名。
    const plain = buildConnectSidebarViews(state, [convos[0]!], {}, memberMap, 'u_me');
    expect(plain[0]?.title).toBe('张三');
    const blankRemark = buildConnectSidebarViews(
      state,
      [convos[0]!],
      {},
      memberMap,
      'u_me',
      null,
      null,
      null,
      [{ ...contacts[0]!, remark: '  ' }],
    );
    expect(blankRemark[0]?.title).toBe('张三');
  });

  test('头像回填：单聊对端有备注头像时优先用备注头像，无则回落公开头像；自我会话忽略备注头像', () => {
    const remarkAvatar = 'data:image/png;base64,YQ==';
    const state = stateWithConnect([]);
    const convos = [convo('c_dm', { type: 'direct' }), convo('c_me', { type: 'self' })];
    const memberMap = {
      c_dm: [
        member('c_dm', 'u_me'),
        { ...member('c_dm', 'u_peer'), avatarUrl: 'https://example.com/peer.png' },
      ],
      c_me: [{ ...member('c_me', 'u_me'), avatarUrl: 'https://example.com/me.png' }],
    };
    const baseContact = {
      displayName: '张三',
      avatarUrl: 'https://example.com/peer.png',
      remark: '',
      remarkAvatar: null as string | null,
      tags: [],
      blocked: false,
      isSelf: false,
      updatedAt: null,
    };
    const contacts: ImContact[] = [
      { ...baseContact, userId: 'u_peer', remark: '老张', remarkAvatar },
      {
        ...baseContact,
        userId: 'u_me',
        displayName: '我',
        avatarUrl: null,
        remarkAvatar,
        isSelf: true,
      },
    ];
    const views = buildConnectSidebarViews(
      state,
      convos,
      {},
      memberMap,
      'u_me',
      '我',
      null,
      null,
      contacts,
    );
    expect(views.find((v) => v.conversationId === 'c_dm')?.avatarUrl).toBe(remarkAvatar);
    // 自我会话：即使联系人条目里带了 remarkAvatar，也只用自己公开头像 / 成员快照。
    expect(views.find((v) => v.conversationId === 'c_me')?.avatarUrl).toBe(
      'https://example.com/me.png',
    );
    // 没有备注头像时回落对端公开头像。
    const withoutRemark = buildConnectSidebarViews(
      state,
      [convos[0]!],
      {},
      memberMap,
      'u_me',
      null,
      null,
      null,
      [{ ...contacts[0]!, remarkAvatar: null }],
    );
    expect(withoutRemark[0]?.avatarUrl).toBe('https://example.com/peer.png');
  });

  test('自我会话头像回退：成员表无头像时取账号头像，都没有时为 null（左栏用 icon 占位）', () => {
    const state = stateWithConnect([]);
    const selfConvo = convo('c_me', { type: 'self' });
    const memberMap = {
      c_me: [{ ...member('c_me', 'u_me'), displayName: '彭飞' }],
    };
    const withAccountAvatar = buildConnectSidebarViews(
      state,
      [selfConvo],
      {},
      memberMap,
      'u_me',
      '彭飞',
      'https://example.com/me-account.png',
    );
    expect(withAccountAvatar[0]?.avatarUrl).toBe('https://example.com/me-account.png');

    const trimmedAccountAvatar = buildConnectSidebarViews(
      state,
      [selfConvo],
      {},
      memberMap,
      'u_me',
      '彭飞',
      '  ',
    );
    expect(trimmedAccountAvatar[0]?.avatarUrl).toBeNull();

    const noAvatar = buildConnectSidebarViews(state, [selfConvo], {}, {}, 'u_me', '彭飞');
    expect(noAvatar[0]?.avatarUrl).toBeNull();
  });

  test('sync 载荷按会话 id 排序、文本截断', () => {
    const state = stateWithConnect([]);
    const longTitle = '长'.repeat(600);
    const views = buildConnectSidebarViews(
      state,
      [convo('c_b', { title: longTitle }), convo('c_a', { title: 'A' })],
      {},
      {},
      'u_self',
    );
    const items = connectSidebarSyncItems(views);
    expect(items.map((item) => item.conversationId)).toEqual(['c_a', 'c_b']);
    expect([...(items[1]?.title ?? '')].length).toBe(500);
    expect(items[1]).toMatchObject({ unreadCount: 0, itemKind: 'human' });
  });

  test('混排：按分组归属 + 置顶 + 活跃时间排序，本地对话与 Connect 交错', () => {
    const state = assignConnectConversation(
      stateWithConnect([
        {
          conversationId: 'c_human',
          sectionId: UNASSIGNED,
          itemKind: 'human',
          title: '张三',
          lastPreview: '你好',
          unreadCount: 0,
          lastActiveAt: 5_500,
        },
      ]),
      'c_human',
      'ssc_friends',
    );
    const local = [
      { id: 'conv_early', lastMessageAt: 1_000 },
      { id: 'conv_late', lastMessageAt: 8_000 },
    ];
    const views = buildConnectSidebarViews(state, conversations, previews, members, 'u_self');
    const layout = layoutMixedSidebarSections(local, views, state, (c) => c.lastMessageAt ?? 0);
    expect(layout.showHeaders).toBe(true);
    const friends = layout.groups.find((g) => g.id === 'ssc_friends')!;
    // 同组内既可能有本地对话（若也归入）也可能只有 connect；这里 c_human 在 friends
    expect(friends.rows.map((row) => row.id)).toEqual(['c_human']);
    const unassigned = layout.groups.find((g) => g.id === UNASSIGNED)!;
    // 未指定组：本地按活跃时间排，Connect 会话按 lastActiveAt 混排
    const order = unassigned.rows.map((row) => `${row.kind}:${row.id}`);
    expect(order[0]).toContain('conv_late');
    // 官方账号会话不进左栏列表（由底部圆形通知按钮承载），混排结果里不出现。
    expect(order).not.toContain('connect:c_official');
    expect(order).toContain('connect:c_group');
    expect(unassigned.count).toBe(3);
  });

  test('左栏列表视图排除官方账号会话：其它会话与官方数据本身保留', () => {
    const state = stateWithConnect([]);
    const officialUnread = [
      convo('c_official', { type: 'official', title: '官方通知', unreadCount: 5 }),
      convo('c_human', { type: 'direct', unreadCount: 2 }),
      convo('c_group', { type: 'group', title: '家庭群' }),
    ];
    const views = buildConnectSidebarViews(state, officialUnread, {}, members, 'u_self');
    // 视图数据仍包含官方会话（同步上报 / 未读判定不受影响）。
    expect(views.map((v) => v.conversationId)).toEqual(['c_official', 'c_human', 'c_group']);
    // 左栏列表只渲染非官方会话。
    const listed = sidebarListConnectViews(views);
    expect(listed.map((v) => v.conversationId)).toEqual(['c_human', 'c_group']);
    // 传入 layout 时同样排除官方会话。
    const layout = layoutMixedSidebarSections([], views, state, () => 0);
    const unassigned = layout.groups.find((g) => g.id === UNASSIGNED)!;
    expect(unassigned.rows.map((row) => row.id)).toEqual(['c_human', 'c_group']);
  });

  test('「从对话列表移除」的 Connect 会话不进左栏列表：数据与官方通知不受影响，其它会话照常显示', () => {
    const state = stateWithConnect([]);
    const views = buildConnectSidebarViews(
      state,
      [
        convo('c_official', { type: 'official', title: '官方通知', unreadCount: 3 }),
        convo('c_hidden', { type: 'direct', unreadCount: 4 }),
        convo('c_self', { type: 'self' }),
        convo('c_group', { type: 'group', title: '家庭群' }),
      ],
      {},
      members,
      'u_self',
    );
    const hidden = new Set([connectEntryKey('c_hidden')]);
    const listed = sidebarListConnectViews(views, (key) => hidden.has(key));
    expect(listed.map((v) => v.conversationId)).toEqual(['c_self', 'c_group']);
    // 完整视图仍包含被移除的会话（同步上报 / 未读判定口径不变）。
    expect(views.map((v) => v.conversationId)).toEqual([
      'c_official',
      'c_hidden',
      'c_self',
      'c_group',
    ]);
    // 官方通知只统计官方会话，不受移除影响。
    expect(officialNotificationOf(views)).toEqual({
      conversationId: 'c_official',
      unreadCount: 3,
    });
  });

  test('底部官方通知数据：有未读才返回（徽标计数），未读归零 / 正在查看官方会话时为 null', () => {
    const state = stateWithConnect([]);
    const makeViews = (unread: number, viewing: string | null = null) =>
      buildConnectSidebarViews(
        state,
        [
          convo('c_official', { type: 'official', title: '官方通知', unreadCount: unread }),
          convo('c_human', { type: 'direct', unreadCount: 8 }),
        ],
        {},
        members,
        'u_self',
        null,
        null,
        viewing,
      );
    // 官方会话无未读（其它真人会话未读不计入）→ null（按钮不显示）。
    expect(officialNotificationOf(makeViews(0))).toBeNull();
    // 有未读 → 计数 + 目标会话 id。
    expect(officialNotificationOf(makeViews(3))).toEqual({
      conversationId: 'c_official',
      unreadCount: 3,
    });
    // 正在查看官方会话（未读归零）→ null。
    expect(officialNotificationOf(makeViews(3, 'c_official'))).toBeNull();
    // 多个官方会话：未读合计，目标取第一个有未读的官方会话。
    const multi = officialNotificationOf([
      syncView('c_off_read', { itemKind: 'official', unreadCount: 0 }),
      syncView('c_off_a', { itemKind: 'official', unreadCount: 2 }),
      syncView('c_off_b', { itemKind: 'official', unreadCount: 4 }),
      syncView('c_human', { unreadCount: 9 }),
    ]);
    expect(multi).toEqual({ conversationId: 'c_off_a', unreadCount: 6 });
    // 非有限 / 负数未读收敛，不触发按钮。
    expect(
      officialNotificationOf([
        syncView('c_off_bad', { itemKind: 'official', unreadCount: Number.NaN }),
      ]),
    ).toBeNull();
  });

  test('头像菜单「系统消息」目标：无未读（通知圆钮隐藏）仍返回官方会话，无官方会话为 null', () => {
    const state = stateWithConnect([]);
    const makeViews = (unread: number, viewing: string | null = null) =>
      buildConnectSidebarViews(
        state,
        [
          convo('c_official', {
            type: 'official',
            title: '官方通知',
            unreadCount: unread,
            lastMessageAt: 5_000,
          }),
          convo('c_human', { type: 'direct', unreadCount: 8 }),
        ],
        {},
        members,
        'u_self',
        null,
        null,
        viewing,
      );
    // 有未读：与通知圆钮同目标（会话 id）。
    expect(officialMessagesTargetOf(makeViews(3))).toEqual({ conversationId: 'c_official' });
    // 未读归零（已看完 / 正在查看官方会话）：通知圆钮为 null，但菜单入口仍可定位官方会话。
    expect(officialNotificationOf(makeViews(0))).toBeNull();
    expect(officialMessagesTargetOf(makeViews(0))).toEqual({ conversationId: 'c_official' });
    expect(officialMessagesTargetOf(makeViews(3, 'c_official'))).toEqual({
      conversationId: 'c_official',
    });
    // 没有官方账号会话（即使有真人未读）→ null（不渲染菜单条目，避免死入口）。
    expect(
      officialMessagesTargetOf([
        syncView('c_human', { unreadCount: 9 }),
        syncView('c_bot', { itemKind: 'bot' }),
      ]),
    ).toBeNull();
    // 多个官方会话且都已读：取最近活跃的；有未读时仍优先通知圆钮目标（第一个有未读的）。
    const allRead = [
      syncView('c_off_old', { itemKind: 'official', unreadCount: 0, lastActiveAt: 100 }),
      syncView('c_off_new', { itemKind: 'official', unreadCount: 0, lastActiveAt: 900 }),
      syncView('c_off_mid', { itemKind: 'official', unreadCount: 0, lastActiveAt: 500 }),
    ];
    expect(officialMessagesTargetOf(allRead)).toEqual({ conversationId: 'c_off_new' });
    expect(
      officialMessagesTargetOf([
        ...allRead,
        syncView('c_off_unread', {
          itemKind: 'official',
          unreadCount: 2,
          lastActiveAt: 50,
        }),
      ]),
    ).toEqual({ conversationId: 'c_off_unread' });
    // 边界：多个官方会话且 lastActiveAt 相等或均为 null → 取视图顺序第一个。
    expect(
      officialMessagesTargetOf([
        syncView('c_off_tie_a', { itemKind: 'official', lastActiveAt: 700 }),
        syncView('c_off_tie_b', { itemKind: 'official', lastActiveAt: 700 }),
      ]),
    ).toEqual({ conversationId: 'c_off_tie_a' });
    expect(
      officialMessagesTargetOf([
        syncView('c_off_null_a', { itemKind: 'official', lastActiveAt: null }),
        syncView('c_off_null_b', { itemKind: 'official', lastActiveAt: null }),
      ]),
    ).toEqual({ conversationId: 'c_off_null_a' });
  });

  test('置顶本地对话始终排在同组 Connect 会话之前；折叠隐藏集合透传', () => {
    let state = stateWithConnect([]);
    state = createSection(state, '工作', 'ssc_work')!.state;
    state = assignConnectConversation(state, 'c_human', 'ssc_work');
    // 折叠：只把 Connect 会话 c_human 归入隐藏集合（隐藏集合可同时含本地会话与 Connect）
    state = toggleSectionCollapsed(state, 'ssc_work', ['c_human']);
    const views = buildConnectSidebarViews(state, conversations, previews, members, 'u_self');
    const layout = layoutMixedSidebarSections(
      [{ id: 'conv_work', lastMessageAt: 100 }],
      views,
      {
        ...state,
        assignments: { conv_work: 'ssc_work' },
        pinned: { conv_work: true },
      },
      (c) => c.lastMessageAt ?? 0,
    );
    const work = layout.groups.find((g) => g.id === 'ssc_work')!;
    expect(work.collapsed).toBe(true);
    expect(work.hiddenIds).toEqual(['c_human']);
    // rows 保持全量（图标态忽略折叠）；隐藏条目由布局使用方按 hiddenIds 过滤
    expect(work.rows.map((row) => row.kind)).toEqual(['conversation', 'connect']);
    expect(work.count).toBe(2);
    // 隐藏 id 不在本组时不计入 hiddenIds（已删除 / 已移走）
    const stale = layoutMixedSidebarSections(
      [{ id: 'conv_work', lastMessageAt: 100 }],
      views,
      { ...state, hiddenEntries: { ssc_work: ['c_human', 'ghost'] } },
      (c) => c.lastMessageAt ?? 0,
    ).groups.find((g) => g.id === 'ssc_work')!;
    expect(stale.hiddenIds).toEqual(['c_human']);
  });
});

describe('connectItems 归一与乐观归类', () => {
  test('丢弃非法条目、未知分组回落未指定、重复取第一条', () => {
    const state = normalizeSidebarSections({
      ...emptySidebarSections(),
      sections: [{ id: 'ssc_a', name: '甲' }],
      order: ['ssc_a', UNASSIGNED],
      connectItems: [
        {
          conversationId: 'c1',
          sectionId: 'ssc_a',
          itemKind: 'official',
          title: 't',
          lastPreview: null,
          unreadCount: 3,
          lastActiveAt: 10,
        },
        {
          conversationId: 'c1',
          sectionId: UNASSIGNED,
          itemKind: 'human',
          title: 'dup',
          lastPreview: null,
          unreadCount: 0,
          lastActiveAt: null,
        },
        { conversationId: '', sectionId: 'ssc_a', itemKind: 'human' },
        { conversationId: 'c2', sectionId: 'ssc_a', itemKind: 'alien' },
        {
          conversationId: 'c3',
          sectionId: 'ssc_gone',
          itemKind: 'human',
          title: null,
          lastPreview: null,
          unreadCount: -5,
          lastActiveAt: 'bad',
        },
      ],
    });
    expect(state.connectItems).toEqual([
      {
        conversationId: 'c1',
        sectionId: 'ssc_a',
        itemKind: 'official',
        title: 't',
        lastPreview: null,
        unreadCount: 3,
        lastActiveAt: 10,
      },
      {
        conversationId: 'c3',
        sectionId: UNASSIGNED,
        itemKind: 'human',
        title: null,
        lastPreview: null,
        unreadCount: 0,
        lastActiveAt: null,
      },
    ]);
  });

  test('assignConnectConversation：目标不存在回落未指定；折叠组展开；缺条目补默认人类标记', () => {
    let state = createSection(emptySidebarSections(), '甲', 'ssc_a')!.state;
    state = toggleSectionCollapsed(state, 'ssc_a');
    const moved = assignConnectConversation(state, 'c1', 'ssc_a');
    expect(moved.connectItems[0]).toMatchObject({
      conversationId: 'c1',
      sectionId: 'ssc_a',
      itemKind: 'human',
    });
    expect(moved.collapsed.ssc_a).toBeUndefined();
    const fallback = assignConnectConversation(state, 'c2', 'missing');
    expect(fallback.connectItems[0]?.sectionId).toBe(UNASSIGNED);
  });
});

function syncView(
  conversationId: string,
  overrides: Partial<ConnectSidebarView> = {},
): ConnectSidebarView {
  return {
    id: conversationId,
    conversationId,
    sectionId: UNASSIGNED,
    itemKind: 'human',
    title: conversationId,
    preview: '',
    unreadCount: 0,
    lastActiveAt: null,
    conversationType: 'direct',
    avatarUrl: null,
    ...overrides,
  };
}

describe('sidebar.connect.sync 载荷与调度', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  test('标题 / 摘要按 UTF-16 长度截断（emoji 不会超过 zod 500 上限）', () => {
    const views = [syncView('c_emoji', { title: '😀'.repeat(300), preview: 'x'.repeat(600) })];
    const [item] = connectSidebarSyncItems(views);
    expect(item?.title?.length).toBeLessThanOrEqual(500);
    expect([...(item?.title ?? '')].length).toBe(250);
    expect(item?.lastPreview?.length).toBe(500);
  });

  test('超过上限时只保留最近活跃的会话（再按 id 稳定排序）', () => {
    const views = Array.from({ length: MAX_CONNECT_SIDEBAR_SYNC_ITEMS + 5 }, (_, index) =>
      syncView(`c_${String(index).padStart(3, '0')}`, { lastActiveAt: index }),
    );
    const items = connectSidebarSyncItems(views);
    expect(items).toHaveLength(MAX_CONNECT_SIDEBAR_SYNC_ITEMS);
    expect(items[0]?.conversationId).toBe('c_005');
    expect(items.at(-1)?.conversationId).toBe(
      `c_${String(MAX_CONNECT_SIDEBAR_SYNC_ITEMS + 4).padStart(3, '0')}`,
    );
  });

  test('调度器防抖：窗口内多次变化只发最新一份载荷；相同载荷不重置计时', () => {
    vi.useFakeTimers();
    const flushed: unknown[][] = [];
    const scheduler = createConnectSidebarSyncScheduler((items) => flushed.push(items));
    const a = connectSidebarSyncItems([syncView('c_a', { title: '甲' })]);
    const b = connectSidebarSyncItems([syncView('c_b', { title: '乙' })]);

    scheduler.schedule(a);
    vi.advanceTimersByTime(CONNECT_SIDEBAR_SYNC_DEBOUNCE_MS / 2);
    scheduler.schedule(b);
    vi.advanceTimersByTime(CONNECT_SIDEBAR_SYNC_DEBOUNCE_MS - 1);
    expect(flushed).toHaveLength(0);
    vi.advanceTimersByTime(1);
    expect(flushed).toEqual([b]);

    // 同一份载荷重复调度不再重置计时。
    scheduler.schedule(b);
    vi.advanceTimersByTime(CONNECT_SIDEBAR_SYNC_DEBOUNCE_MS / 2);
    scheduler.schedule(b);
    vi.advanceTimersByTime(CONNECT_SIDEBAR_SYNC_DEBOUNCE_MS / 2);
    expect(flushed).toEqual([b, b]);

    scheduler.flushNow();
    expect(flushed).toEqual([b, b]);
    scheduler.schedule(a);
    scheduler.flushNow();
    expect(flushed).toEqual([b, b, a]);

    scheduler.schedule(a);
    scheduler.dispose();
    vi.advanceTimersByTime(CONNECT_SIDEBAR_SYNC_DEBOUNCE_MS * 2);
    expect(flushed).toEqual([b, b, a]);
  });

  test('离开就绪态丢弃待发载荷；回到就绪后重新调度会发送最新载荷', () => {
    vi.useFakeTimers();
    const flushed: unknown[][] = [];
    const scheduler = createConnectSidebarSyncScheduler((items) => flushed.push(items));
    const a = connectSidebarSyncItems([syncView('c_a', { title: '甲' })]);
    const b = connectSidebarSyncItems([syncView('c_b', { title: '乙' })]);

    scheduler.schedule(a);
    vi.advanceTimersByTime(CONNECT_SIDEBAR_SYNC_DEBOUNCE_MS / 2);
    scheduler.dispose();
    vi.advanceTimersByTime(CONNECT_SIDEBAR_SYNC_DEBOUNCE_MS * 2);
    expect(flushed).toEqual([]);

    scheduler.schedule(b);
    vi.advanceTimersByTime(CONNECT_SIDEBAR_SYNC_DEBOUNCE_MS);
    expect(flushed).toEqual([b]);
  });

  test('超过 500 条时较旧会话不上报（不新建映射行），界面仍落在未指定分组', () => {
    const total = MAX_CONNECT_SIDEBAR_SYNC_ITEMS + 5;
    const conversations = Array.from({ length: total }, (_, index) =>
      convo(`c_${String(index).padStart(3, '0')}`, {
        lastMessageAt: index,
        updatedAt: index,
      }),
    );
    const views = buildConnectSidebarViews(emptySidebarSections(), conversations, {}, {}, 'u_self');
    const items = connectSidebarSyncItems(views);
    expect(items).toHaveLength(MAX_CONNECT_SIDEBAR_SYNC_ITEMS);
    const synced = new Set(items.map((item) => item.conversationId));
    for (let index = 0; index < 5; index += 1) {
      expect(synced.has(`c_${String(index).padStart(3, '0')}`)).toBe(false);
    }
    expect(views.find((view) => view.conversationId === 'c_000')?.sectionId).toBe(UNASSIGNED);
  });
});

describe('本地对话行类型标记', () => {
  test('按会话类型归类为 bot / user / group', () => {
    expect(localConversationItemKind({ type: 'direct' })).toBe('bot');
    expect(localConversationItemKind({ type: 'bot_direct' })).toBe('bot');
    expect(localConversationItemKind({ type: 'card' })).toBe('bot');
    expect(localConversationItemKind({ type: 'remote_delegation' })).toBe('bot');
    expect(localConversationItemKind({ type: 'dm' })).toBe('user');
    expect(localConversationItemKind({ type: 'project' })).toBe('group');
  });
});
