import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { enUS } from '../../i18n/locales/en-US';
import { zhCN } from '../../i18n/locales/zh-CN';

const read = (rel: string): string => readFileSync(new URL(rel, import.meta.url), 'utf8');
const sidebar = read('./AppSidebar.svelte');
const connectView = read('../connect-im/ConnectImView.svelte');
const accountPanel = read('../settings/ConnectAccountPanel.svelte');
const connectState = read('../connect-im/connect-im.svelte.ts');

describe('左栏 Connect 混排与标记（静态守卫）', () => {
  it('左栏无 Connect 入口项，有 Connect 混排会话行、类型标记与右键移动到分组', () => {
    expect(sidebar).not.toContain('connect-im-nav');
    expect(sidebar).toContain('connectRow');
    expect(sidebar).toContain('data-testid={`connect-row-${view.conversationId}`}');
    expect(sidebar).toContain('data-testid="connect-kind-badge"');
    expect(sidebar).toContain('data-connect-kind={view.itemKind}');
    expect(sidebar).toContain('openConnectContextMenu');
    expect(sidebar).toContain('data-testid="connect-context-move-to"');
    expect(sidebar).toContain('sidebarSections.assignConnect');
    expect(sidebar).toContain('sidebarSections.createAndAssignConnect');
    expect(sidebar).toContain('layoutMixedSidebarSections');
    expect(sidebar).toContain('sidebarSections.syncConnect');
    expect(sidebar).toContain('shell.openConnectIm(conversationId)');
    // Connect 右键菜单：Esc 层登记、首项聚焦与方向键、与本地行一致的 data-item-kind。
    expect(sidebar).toContain('hasOpenSidebarMenu');
    expect(sidebar).toContain('bind:this={connectMenuEl}');
    expect(sidebar).toContain('onkeydown={onMenuKeydown}');
    expect(sidebar).toContain('data-item-kind={localConversationItemKind(conversation)}');
    // 同步上报走防抖调度（活跃会话频繁变化合并为最新一份载荷）。
    expect(sidebar).toContain('createConnectSidebarSyncScheduler');
    expect(sidebar).toContain('connectSyncScheduler.schedule');
    // 不再使用旧的本地会话分组函数（Connect 会话也走混排）
    expect(sidebar).not.toContain('conversationsInGroup');
  });

  it('Connect 状态跨页面常驻：聊天页不再销毁，点击左栏条目一次性选中会话；登录/退出后重建', () => {
    expect(connectView).not.toContain('connectIm.dispose()');
    expect(connectView).toContain('takeConnectImConversation');
    expect(accountPanel).toContain('connectIm.restart()');
    expect(connectState).toContain('async restart(): Promise<void>');
    expect(connectState).toContain('#generation');
    expect(connectState).not.toContain('dispose(): void');
  });

  it('真人会话在桌面端始终进左栏（不再受开发环境开关限制）；自我会话条目显示自己的用户名与头像、不显示类型徽标', () => {
    expect(sidebar).not.toContain('connectEntryVisible');
    expect(sidebar).toContain("const connectImVisible = $derived(ENDPOINT_KIND === 'desktop');");
    expect(sidebar).toContain('connectIm.account?.displayName ?? null');
    expect(sidebar).toContain('connectIm.account?.avatarUrl ?? null');
    expect(sidebar).toContain('data-connect-self');
    // 展开态：自我会话与其它条目一样走 connectAvatar（有头像显示头像，无头像 icon 占位），
    // 仅类型徽标仍对自我会话隐藏。
    const connectRow = sidebar.slice(
      sidebar.indexOf('{#snippet connectRow'),
      sidebar.indexOf('{#snippet conversationRow'),
    );
    const avatarIndex = connectRow.indexOf('{@render connectAvatar(view)}');
    const badgeGuardIndex = connectRow.indexOf('{#if !selfEntry}');
    expect(avatarIndex).toBeGreaterThan(-1);
    // 类型徽标的 !selfEntry 门只在头像之后（头像渲染不被 selfEntry 包裹）。
    expect(badgeGuardIndex).toBeGreaterThan(avatarIndex);
    expect(connectRow).toContain('{@render connectKindBadge(view.itemKind)}');
    // 折叠 / 图标态：自我会话同样走 connectAvatar，不再显示用户名首字。
    expect(sidebar).not.toContain('Array.from(view.title.trim())[0]');
    expect(sidebar).toContain("{#if view.conversationType !== 'self'}");
  });

  it('左栏 Connect 真人无头像占位：圆形反色背景（随明暗自动反色），群聊 / 官方 / Bot 保持 bg-muted', () => {
    const snippet = sidebar.slice(
      sidebar.indexOf('{#snippet connectAvatar'),
      sidebar.indexOf('{#snippet connectRow'),
    );
    // 真人对端（1:1）与自我会话的占位：亮色深底浅图标、暗色浅底深图标。
    expect(snippet).toContain('bg-foreground text-background');
    expect(snippet).toContain('rounded-full');
    // 群聊 / 官方 / 数字员工占位不属于真人好友头像，保持原 bg-muted 样式。
    expect(snippet).toContain("'bg-muted text-muted-foreground'");
    expect(snippet).toContain("view.conversationType !== 'group'");
    expect(snippet).toContain("view.itemKind !== 'official'");
    expect(snippet).toContain("view.itemKind !== 'bot'");
    // 真人好友（1:1）无头像：用备注名优先的显示名首字符占位；自我会话仍 User 图标。
    expect(snippet).toContain("view.conversationType === 'direct'");
    expect(snippet).toContain('{contactInitial(view.title)}');
    expect(snippet).toContain('<User class="size-5! shrink-0" />');
    expect(sidebar).toContain(
      "import { contactInitial } from '$lib/features/contacts/contact-edit'",
    );
  });

  it('左栏 Connect 真人头像内缩 4px：外层保持 48px（size-12，行高不变），内层 40px 圆形对齐 Bot 视觉大小；官方 / 数字员工保持 48px 满框', () => {
    const snippet = sidebar.slice(
      sidebar.indexOf('{#snippet connectAvatar'),
      sidebar.indexOf('{#snippet connectRow'),
    );
    // 真人侧（1:1 好友 / 自我会话 / 真人群聊）= itemKind 不是 official / bot；realPerson 由其派生。
    expect(snippet).toContain(
      "const insetAvatar = view.itemKind !== 'official' && view.itemKind !== 'bot'",
    );
    expect(snippet).toContain("insetAvatar && view.conversationType !== 'group'");
    // class 按词元集合检查，不锚定 class 顺序（格式化重排不会误报）。
    const classTokens = [...snippet.matchAll(/class="([^"]*)"/g)].map((m) =>
      (m[1] ?? '').split(/\s+/),
    );
    // 外层固定 48px 尺寸不缩（不随内缩变小），只靠 p-1（4px）内缩；内层 size-full 撑满内容盒 = 40px。
    const outer = classTokens.filter((c) => c.includes('size-12'));
    expect(outer).toHaveLength(1);
    expect(outer[0]).toEqual(
      expect.arrayContaining(['flex', 'shrink-0', 'items-center', 'justify-center']),
    );
    expect(snippet).toContain("{insetAvatar ? 'p-1' : ''}");
    // 有头像与无头像占位的内层都是圆形 size-full（内层不得再写 size-12，否则无视 padding 撑回 48px）。
    const innerRound = classTokens.filter(
      (c) => c.includes('size-full') && c.includes('rounded-full'),
    );
    expect(innerRound).toHaveLength(2);
    expect(classTokens.some((c) => c.includes('size-12') && c.includes('rounded-full'))).toBe(
      false,
    );
  });

  it('左栏 Connect 官方条目占位头像：金色 BadgeCheck 放大到 size-10（约 2 倍），其它占位分支保持 size-5', () => {
    const snippet = sidebar.slice(
      sidebar.indexOf('{#snippet connectAvatar'),
      sidebar.indexOf('{#snippet connectRow'),
    );
    const official = snippet.slice(
      snippet.indexOf("{:else if view.itemKind === 'official'}"),
      snippet.indexOf("{:else if view.itemKind === 'bot'}"),
    );
    expect(official).toContain(
      '<BadgeCheck class="size-10! shrink-0 text-amber-500 dark:text-amber-400" />',
    );
    // 群聊 / 数字员工 / 真人（自我会话 User 图标）占位图标大小与颜色不动。
    expect(snippet).toContain('<Users class="size-5! shrink-0" />');
    expect(snippet).toContain('<Bot class="size-5! shrink-0" />');
    expect(snippet).toContain('<User class="size-5! shrink-0" />');
    // 其它地方的类型小徽标仍是 14px 绿色，不受占位放大影响。
    expect(sidebar).toContain('class="size-3.5! shrink-0 text-emerald-600 dark:text-emerald-400"');
  });

  it('左栏选中态互斥：Connect 条目与普通条目 / 工作台 / 设置共用同一份 sidebar-selection 判定', () => {
    // 回归：真人条目高亮来自 imOpen + connectIm.selectedConversationId，普通条目高亮来自
    // chat.activeId；各自拼条件会在点真人条目时两个同时高亮。所有选中态必须从统一判定派生。
    expect(sidebar).toContain('resolveSidebarSelection');
    expect(sidebar).toContain('conversationRowActiveId(sidebarSelection)');
    expect(sidebar).toContain('isWorkbenchNavActive(sidebarSelection)');
    expect(sidebar).toContain('isConnectRowActive(sidebarSelection, view.conversationId)');
    expect(sidebar).not.toContain('shell.imOpen && connectIm.selectedConversationId');
    expect(sidebar).not.toContain('shell.workbenchShown ? null : chat.activeId');
    // 团队会话行与 Bot 配对行同样受 Connect / 设置页占用主区约束。
    const team = readFileSync(
      new URL('../team/TeamConversationsGroup.svelte', import.meta.url),
      'utf8',
    );
    expect(team).toContain('resolveSidebarSelection');
    expect(team).not.toContain('if (shell.workbenchShown || chat.activeId === null) return null;');
    const botPairs = readFileSync(
      new URL('../bot-pairs/BotPairsSection.svelte', import.meta.url),
      'utf8',
    );
    expect(botPairs).toContain('shell.workbenchShown || shell.imOpen || shell.settingsOpen');
    expect(botPairs).not.toContain(
      'const activeId = $derived(shell.workbenchShown ? null : botPairs.openConversationId);',
    );
  });

  it('左栏真人条目未读红点：数字角标红底、>99 显示 99+、正在查看的会话不计未读', () => {
    const connectRow = sidebar.slice(
      sidebar.indexOf('{#snippet connectRow'),
      sidebar.indexOf('{#snippet conversationRow'),
    );
    expect(connectRow).toContain('data-testid="connect-unread"');
    expect(connectRow).toContain('connectUnreadBadgeText(view.unreadCount)');
    expect(connectRow).toContain('bg-destructive');
    // 正在查看的会话不计未读：视图构造传入 viewingConversationId（聊天页挂载 + 选中 + 文档可见 + 窗口聚焦）。
    expect(sidebar).toContain('connectIm.viewingConversationId');
    expect(sidebar).toContain('connectViewingId,');
    expect(connectState).toContain('get viewingConversationId(): string | null');
    expect(connectState).toContain('windowFocused');
    expect(connectState).toContain('documentVisible');
    // 已读上报只在真正查看时发生：状态层有视图挂载标记，ConnectImView 挂载 / 卸载时切换。
    expect(connectState).toContain('setViewActive(');
    expect(connectState).toContain('isViewingConversation(');
    expect(connectView).toContain('connectIm.setViewActive(true)');
    expect(connectView).toContain('connectIm.setViewActive(false)');
    expect(connectView).toContain('connectIm.resumeViewing()');
  });

  it('左栏顶部「收到好友请求」入口：只显示一个条目、按待处理请求数显示与计数、点击打开叠加卡片弹框', () => {
    expect(sidebar).toContain(
      "import ConnectFriendRequestCardsDialog from '$lib/features/contacts/ConnectFriendRequestCardsDialog.svelte'",
    );
    expect(sidebar).toContain('friendRequestEntryCount(connectFriendRequests.received)');
    expect(sidebar).toContain('pendingFriendRequestCount > 0');
    expect(sidebar).toContain('data-testid="sidebar-friend-requests"');
    expect(sidebar).toContain('data-testid="sidebar-friend-requests-count"');
    expect(sidebar).toContain("t('contacts.friendRequestsEntry')");
    expect(sidebar).toContain('openFriendRequests');
    expect(sidebar).toContain('connectFriendRequests.markSeen()');
    expect(sidebar).toContain('<ConnectFriendRequestCardsDialog bind:open={friendRequestsOpen} />');
    // 显示条件只看待处理请求数（不依赖 markSeen 的未看角标）：入口应在处理完请求才消失。
    expect(sidebar).toContain('{#if pendingFriendRequestCount > 0}');
    // 弹框的交互行为（处理一张换下一张 / 自动关闭 / 失败保留可重试 / 在途禁用）由
    // connect-friend-request-stack.test.ts 与 connect-friend-requests.svelte.test.ts 覆盖。
  });

  it('左栏官方账号会话条目移除，改由底部圆形通知按钮（扩展中心按钮右侧）承载：有未读才显示、徽标计数、点击打开官方会话', () => {
    // 列表侧：官方会话不进左栏混排（数据 / 未读判定仍保留在完整视图里）；
    // 「从对话列表移除」的会话（sidebarHidden 纯隐藏）同样不进列表。
    expect(sidebar).toContain(
      'sidebarListConnectViews(connectSidebarViews, (key) => sidebarHidden.isHidden(key))',
    );
    expect(sidebar).toContain('officialNotificationOf(connectSidebarViews)');
    expect(sidebar).toContain('}) || sidebarConnectViews.length > 0,');
    const layoutCall = sidebar.slice(
      sidebar.indexOf('layoutMixedSidebarSections('),
      sidebar.indexOf(');', sidebar.indexOf('layoutMixedSidebarSections(')),
    );
    expect(layoutCall).toContain('sidebarConnectViews');
    // 底部 footer：图标模式与展开模式各有一个圆形通知按钮。
    const footer = sidebar.slice(
      sidebar.indexOf('<Sidebar.Footer>'),
      sidebar.indexOf('</Sidebar.Footer>'),
    );
    const modes = footer.split('<SidebarUpdateButton />');
    expect(modes).toHaveLength(3);
    for (const mode of modes.slice(0, 2)) {
      const extIndex = mode.indexOf('data-testid="extension-center-button"');
      const officialIndex = mode.indexOf('data-testid="sidebar-official-notifications"');
      const updateIndex = mode.indexOf('<SidebarUpdateButton');
      // 位于扩展中心按钮右侧（同一行：扩展中心 → 官方通知 → 更新圆钮）。
      expect(extIndex).toBeGreaterThan(-1);
      expect(officialIndex).toBeGreaterThan(extIndex);
      expect(updateIndex).toBe(-1);
      // 有未读才渲染（officialNotification 为 null 时整个按钮不出现）。
      expect(mode).toContain('{#if officialNotification !== null}');
      expect(mode).toContain('openConnectConversation(official.conversationId)');
      expect(mode).toContain('<Bell class="size-5" aria-hidden="true" />');
      expect(mode).toContain('data-testid="sidebar-official-notifications-badge"');
      expect(mode).toContain('{connectUnreadBadgeText(official.unreadCount)}');
      expect(mode).toContain('bg-destructive');
      expect(mode).toContain(
        "aria-label={t('sidebar.officialNotifications', { count: official.unreadCount })}",
      );
      expect(mode).toContain(
        "title={t('sidebar.officialNotifications', { count: official.unreadCount })}",
      );
      // 圆形按钮。
      const button = mode.slice(mode.lastIndexOf('<button', officialIndex));
      expect(button.slice(0, button.indexOf('>'))).toContain('rounded-full');
    }
    // i18n 中英文同位置都有 key。
    expect(zhCN['sidebar.officialNotifications']).toContain('{count}');
    expect(enUS['sidebar.officialNotifications']).toContain('{count}');
  });

  it('类型标记文案中英文齐全', () => {
    for (const key of [
      'sidebar.connectKindHuman',
      'sidebar.connectKindBot',
      'sidebar.connectKindOfficial',
    ] as const) {
      expect(zhCN, key).toHaveProperty(key);
      expect(enUS, key).toHaveProperty(key);
    }
  });
});

describe('左栏「从对话列表移除」：本地 / Connect / team-server 全部纯隐藏', () => {
  const teamGroup = readFileSync(
    new URL('../team/TeamConversationsGroup.svelte', import.meta.url),
    'utf8',
  );
  const dialogs = readFileSync(new URL('./SidebarDialogs.svelte', import.meta.url), 'utf8');
  const app = readFileSync(new URL('../../../App.svelte', import.meta.url), 'utf8');

  it('本地对话（含管家）统一走归档，不再有删数据的「删除对话」分支', () => {
    expect(sidebar).toContain('chat.archiveConversation(conversationId)');
    expect(sidebar).toContain("'context-remove-conversation'");
    // 管家聊天不再特殊走物理删除：右键菜单不再有删除对话项，SidebarDialogs 不再有删除确认框。
    expect(sidebar).not.toContain('context-delete-conversation');
    expect(sidebar).not.toContain('deleteFromContext');
    expect(sidebar).not.toContain('askDelete');
    expect(sidebar).not.toContain('chats.deleteConversation');
    expect(dialogs).not.toContain('conversation-delete-dialog');
    expect(dialogs).not.toContain('deleteTargetId');
  });

  it('Connect 真人条目：右键菜单加「从对话列表移除」→ 纯隐藏，选中时收起聊天页', () => {
    expect(sidebar).toContain("'connect-context-remove-conversation'");
    expect(sidebar).toContain('sidebarHidden.hide(connectEntryKey(conversationId))');
    expect(sidebar).toContain('connectIm.clearSelectedConversation(conversationId)');
    expect(sidebar).toContain('shell.closeConnectIm()');
    // 打开会话 = 恢复：选中会话时清掉隐藏键。
    expect(connectState).toContain('sidebarHidden.show(connectEntryKey(conversationId))');
    expect(connectState).toContain('clearSelectedConversation(conversationId?: string)');
  });

  it('team-server 条目：会话行（Bot / 真人）与名册行都可右键移除；打开会话时恢复', () => {
    expect(sidebar).toContain('onRowContextMenu={openTeamContextMenu}');
    expect(sidebar).toContain("'team-context-remove-conversation'");
    expect(sidebar).toContain('sidebarHidden.hide(teamSidebarMenuEntryKey(target))');
    expect(teamGroup).toContain('visibleTeamConversations');
    expect(teamGroup).toContain('visibleTeamRosterEntries');
    expect(teamGroup).toContain('openConversationMenu');
    expect(teamGroup).toContain('openRosterMenu');
    // 名册去重仍以全部会话（含已隐藏）为准，隐藏的会话不会以名册行复活。
    expect(teamGroup).toContain('allRows.map((entry) => entry.row)');
    const chatStore = readFileSync(new URL('../../stores/chat.svelte.ts', import.meta.url), 'utf8');
    expect(chatStore).toContain('teamEntryKeysToRestore(serverHash, conversation)');
    expect(chatStore).toContain('sidebarHidden.show(key)');
  });

  it('隐藏键在启动渲染左栏前载入（IndexedDB）', () => {
    expect(app).toContain('sidebarHidden.ready()');
  });
});
