import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { enUS } from '../../i18n/locales/en-US';
import { zhCN } from '../../i18n/locales/zh-CN';

const read = (name: string): string => readFileSync(new URL(`./${name}`, import.meta.url), 'utf8');

const section = read('ContactsSection.svelte');
const letterNav = read('ContactsLetterNav.svelte');
const editView = read('ContactEditView.svelte');
const botDetail = read('BotContactDetail.svelte');
const projectDetail = read('ProjectContactDetail.svelte');
const projectSettingsContent = read('../project/ProjectSettingsContent.svelte');
const projectSettingsPlugins = read('../project/ProjectSettingsPlugins.svelte');
const botMenu = read('../right-panel/BotMenu.svelte');
const indexSource = read('contacts-index.ts');
const letterNavModel = read('contacts-letter-nav.ts');
const controller = read('connect-contacts.svelte.ts');
const friendRequestsController = read('connect-friend-requests.svelte.ts');
const friendsController = read('connect-friends.svelte.ts');
const friendsSection = read('ConnectFriendsSection.svelte');
const appSidebar = read('../sidebar/AppSidebar.svelte');
const narrowTabBar = read('../shell/NarrowTabBar.svelte');
const connectImState = read('../connect-im/connect-im.svelte.ts');
const accountResetRegistry = read('../connect-im/connect-account-reset.ts');
const selfChat = read('connect-self-chat.svelte.ts');
const tabsSource = read('contacts-tabs.ts');
const actionsSource = read('contacts-actions.ts');
const avatarEditButton = readFileSync(
  new URL('../../avatars/AvatarEditButton.svelte', import.meta.url),
  'utf8',
);

describe('通讯录改造（静态守卫）', () => {
  it('条目点击只打开「联系人详情」（不直接进会话）：Bot / 项目组 / 真人各有对应详情页', () => {
    expect(section).not.toContain('chatAction');
    expect(section).not.toContain('MessagesSquare');
    expect(section).not.toContain('contacts.openChat');
    expect(section).not.toContain("t('contacts.openChat')");
    // 点击条目 → 原地详情：Bot 详情（含 team-server 端）/ 项目组详情（含 team-server 端）。
    expect(section).toContain("openBotDetail(bot, 'local', teamActive)");
    expect(section).toContain("openProjectDetail(project, 'local')");
    expect(section).toContain('openBotDetail(bot, source, true)');
    expect(section).toContain('openProjectDetail(project, source)');
    expect(section).toContain('<BotContactDetail');
    expect(section).toContain('<ProjectContactDetail');
    // 点击条目不再直接 openDirect / select 进会话（进会话只属于详情页顶部卡片的「发送消息」图标）。
    expect(section).not.toContain('openBotContactEditor');
    expect(section).not.toContain('openProjectContactEditor');
    expect(section).not.toContain('openTeamBotCard');
    expect(section).not.toContain('openTeamProjectCard');
    // 数字员工详情复用右栏「配置 → 详情」同一份内容：BotMenu view='details'（同一组件，不自造副本）。
    expect(botDetail).toContain("import BotMenu from '$lib/features/right-panel/BotMenu.svelte'");
    expect(botDetail).toContain('view="details"');
    expect(botDetail).toContain('hideDetailsHeader');
    expect(botDetail).toContain('<BotMenu');
    expect(botDetail).toContain('bot-detail-send-message');
    expect(botDetail).toContain('onOpenSection');
    expect(botDetail).toContain('onOpenDetail');
    expect(botDetail).toContain('onRemove');
    expect(botMenu).toContain('hideDetailsHeader = false');
    expect(botMenu).toContain('{#if !hideDetailsHeader}');
    // BotMenu 详情页的「移除员工」行就是详情页里的删除功能（条目上的删除按钮已移除）。
    expect(botMenu).toContain('onRemoveBot');
    // 项目组详情复用项目组设置组件内容（ProjectSettingsContent 与 ProjectSettingsPage 共用）。
    expect(projectDetail).toContain(
      "import ProjectSettingsContent from '$lib/features/project/ProjectSettingsContent.svelte'",
    );
    expect(projectDetail).toContain('<ProjectSettingsContent');
    expect(projectDetail).toContain('project-detail-send-message');
    expect(projectSettingsContent).toContain('project-settings-section-overview');
    expect(projectSettingsContent).toContain('project-settings-section-danger');
    // 不复制 RightPanel / 项目组设置页实现：通讯录只调用现成组件与入口。
    expect(section).not.toContain("from '$lib/features/right-panel/RightPanel.svelte'");
    expect(section).not.toContain('ProjectSettingsPage');
    // 「发送消息」图标 = 原点击条目的进会话行为（contacts-actions 纯函数）。
    expect(actionsSource).toContain('export async function sendBotMessage');
    expect(actionsSource).toContain('export async function sendProjectMessage');
    expect(actionsSource).toContain('export async function jumpToBotDetailRow');
    expect(section).toContain('sendBotMessage(');
    expect(section).toContain('sendProjectMessage(');
    expect(section).toContain('jumpToBotDetailRow(');
  });

  it('数字员工与项目组列表条目的删除 / 归档按钮已移除；项目组行只保留发送消息图标', () => {
    // Bot 行不再有 Trash2 删除按钮 / bot-delete- testid；恢复与团队编辑 pencil 保留。
    expect(section).not.toContain('`bot-delete-${bot.id}`');
    expect(section).not.toContain('Trash2');
    expect(section).toContain('bot-restore-');
    expect(section).toContain('bot-team-edit-');
    // 项目组行的「从对话列表移除」/ 恢复按钮移除，只保留发消息图标（已归档先恢复）。
    expect(section).not.toContain('project-remove-');
    expect(section).not.toContain('project-restore-');
    expect(section).toContain('project-send-');
    expect(section).toContain('team-project-send-');
    expect(section).not.toContain('contacts.removeFromList');
    // 详情里的移除入口：本机走既有 bot-delete-dialog 确认；团队走 bot-team-delete-dialog。
    expect(section).toContain('bot-delete-dialog');
    expect(section).toContain('bot-team-delete-dialog');
    expect(section).toContain('teamBots.deleteBot');
  });

  it('详情顶部卡片右侧发送消息图标（无文字），旧底部按钮已移除；真人非自己条目同样有', () => {
    // Bot / 项目组卡片右侧图标按钮：图标 + aria-label / title，不含可见文字。
    const botButton = botDetail.slice(
      botDetail.indexOf('data-testid="bot-detail-send-message"') - 320,
      botDetail.indexOf('data-testid="bot-detail-send-message"') + 40,
    );
    expect(botButton).toContain('onclick={onSendMessage}');
    expect(botButton).toContain("aria-label={t('contacts.sendMessage')}");
    expect(botButton).toContain("title={t('contacts.sendMessage')}");
    // 底部发送消息区块已移除（只剩卡片里那一个按钮）。
    expect(botDetail).not.toContain('border-t pt-3');
    expect(projectDetail).not.toContain('border-t pt-3');
    expect(projectDetail).toContain('project-contact-name');
    expect(projectDetail).toContain('ProjectAvatarStack');
    // 真人联系人详情：顶部卡片右侧有纯 icon 发送消息按钮（非自己 → 1:1；自己 → 自我会话）。
    expect(editView).toContain('data-testid="contact-edit-send-message"');
    expect(editView).toContain('showSendMessage');
    expect(editView).toContain(
      'isSelf ? onSelfMessage !== undefined : onSendMessage !== undefined',
    );
    expect(editView).toContain('if (isSelf) onSelfMessage?.();');
    expect(editView).toContain('onSendMessage?.()');
    expect(section).toContain('new ConnectContactChatOpener()');
    expect(section).toContain(
      'onSendMessage={() => void contactChatOpener.open(editingContact.userId)}',
    );
    expect(selfChat).toContain('export class ConnectContactChatOpener');
    expect(selfChat).toContain('openDirect: (userId) => connectIm.createDirect(userId)');
  });

  it('复审修复：团队来源写控件禁用 + 提示、授权传 source、点 tab 回列表、团队管家不可删、Bot 详情授权数不串用', () => {
    expect(projectSettingsContent).toContain("source = 'local'");
    expect(projectSettingsContent).toContain("const readOnlyWrites = $derived(source !== 'local')");
    expect(projectSettingsContent).toContain('data-testid="project-settings-readonly-hint"');
    expect(projectSettingsContent).toContain('readOnly={readOnlyWrites}');
    expect(projectSettingsContent).toContain(
      '<ProjectSettingsGrants {members} {conversationId} {source} />',
    );
    expect(projectSettingsContent).toContain(
      '<ProjectSettingsSchedules {conversationId} {source} />',
    );
    // 成员人面板在团队来源下仍渲染（传 source 走团队连接）。
    expect(projectSettingsContent).toContain('{source}\n          readOnly={readOnlyWrites}');
    // 点当前 tab 也回列表：清详情状态在 if (sameTab) return 之前。
    const clearAt = section.indexOf('editingBot = null;');
    const sameTabReturn = section.indexOf('if (sameTab) return;');
    expect(clearAt).toBeGreaterThan(-1);
    expect(sameTabReturn).toBeGreaterThan(clearAt);
    // 团队 Bot 可删判定补管家拦截。
    expect(section).toContain("if (bot.systemRole === 'butler') return false;");
    // Bot 详情「安全与授权」传 accessCount={null} 显示「—」，不读别的会话镜像。
    expect(botDetail).toContain('accessCount={null}');
    expect(botMenu).toContain('accessCount?: number | null;');
    expect(botMenu).toContain('accessSummary');
    // 项目组详情成员加载错误态 + 重试 + 请求序号保护。
    expect(projectDetail).toContain('membersSeq');
    expect(projectDetail).toContain('if (seq !== membersSeq) return;');
    expect(projectDetail).toContain('project-contact-members-error');
    expect(projectDetail).toContain('project-contact-members-retry');
    expect(projectDetail).toContain('contacts.membersLoadFailed');
    // 分组负责人接线抽成共享 controller，RightPanel 与 BotContactDetail 都用。
    expect(botDetail).toContain('BotGroupLeaderController');
    expect(section).not.toContain('BotGroupLoader');
    // `contacts.delete` 死 key 已从两份词典移除（断言词典本身，不拿 BotMenu 源码充数）。
    expect(Object.keys(zhCN)).not.toContain('contacts.delete');
    expect(Object.keys(enUS)).not.toContain('contacts.delete');
  });

  it('项目插件分区团队只读收口：开关 / 连接禁用、全局配置隐藏、只读提示与 loadError 并存', () => {
    expect(projectSettingsPlugins).toContain('disabled={saving || readOnly}');
    expect(projectSettingsPlugins).toContain('disabled={!enabled || busy || readOnly}');
    // 全局插件配置可写本地配置，团队只读下不渲染。
    expect(projectSettingsPlugins).toContain('{#if hasConfig && !readOnly}');
    // 只读提示与 loadError 各自独立显示，不让只读分支把 loadError 吞掉。
    const readonlyHint = projectSettingsPlugins.indexOf(
      'data-testid="project-plugins-readonly-hint"',
    );
    const errorBranch = projectSettingsPlugins.indexOf('{#if plugins.loadError !== null}');
    expect(readonlyHint).toBeGreaterThan(-1);
    expect(errorBranch).toBeGreaterThan(readonlyHint);
    expect(projectSettingsPlugins.slice(readonlyHint, errorBranch)).not.toContain(
      '{:else if plugins.loadError',
    );
    // 只读下仍展示插件列表（只读查看授权），不再整块替换成提示。
    const listStart = projectSettingsPlugins.indexOf('data-testid="project-plugins"');
    expect(listStart).toBeGreaterThan(errorBranch);
    // 去市场 / 扩展中心入口在只读下隐藏（两处入口都包在 `{#if !readOnly}` 里）。
    const readonlyGuards = projectSettingsPlugins.match(/\{#if !readOnly\}/g) ?? [];
    expect(readonlyGuards).toHaveLength(2);
    // openStore 入口也做只读防御（不只靠隐藏按钮）。
    const openStore = projectSettingsPlugins.slice(
      projectSettingsPlugins.indexOf('function openStore(): void {'),
      projectSettingsPlugins.indexOf(
        'shell.openExtensionCenter(',
        projectSettingsPlugins.indexOf('function openStore(): void {'),
      ),
    );
    expect(openStore).toContain('if (readOnly) return;');
  });

  it('真人联系人 tab：顶部右侧圆形「+」打开搜索注册用户对话框、结果行加好友、好友请求条目、连接事件刷新与角标', () => {
    // 列表顶部右侧圆形「+」按钮：打开搜索注册用户对话框（用户名 / 手机号）。
    expect(friendsSection).toContain('connect-friends-toolbar');
    expect(friendsSection).toContain('connect-friends-search-open');
    expect(friendsSection).toContain('rounded-full');
    expect(friendsSection).toContain('controller.openSearch()');
    expect(friendsSection).toContain("t('friends.addFriend')");
    // 搜索界面在对话框里（不再是常驻内联搜索框），打开状态由控制器管理。
    expect(friendsController).toContain('searchOpen = $state(false)');
    expect(friendsController).toContain('get searchDialogOpen()');
    expect(friendsController).toContain('openSearch()');
    expect(friendsController).toContain('closeSearch()');
    expect(friendsSection).toContain('open={controller.searchDialogOpen}');
    expect(friendsSection).toContain('connect-friends-search-dialog');
    expect(friendsSection).toContain('controller.closeSearch()');
    // 搜索输入 / 结果都在搜索对话框之后。
    const searchDialogAt = friendsSection.indexOf('connect-friends-search-dialog');
    expect(searchDialogAt).toBeGreaterThan(-1);
    expect(searchDialogAt).toBeLessThan(friendsSection.indexOf('connect-friends-search-input'));
    expect(friendsSection).toContain('connect-friends-search');
    expect(friendsSection).toContain('ConnectFriendsController');
    expect(friendsController).toContain('UserSearchController');
    expect(friendsController).toContain('connectIm.searchUsers');
    expect(friendsController).toContain('excludedIds');
    expect(friendsSection).toContain('connect-friends-search-input');
    expect(friendsSection).toContain('connect-friends-search-results');
    expect(friendsSection).toContain('connect-friend-add-');
    expect(friendsSection).toContain('connect-friend-request-dialog');
    expect(friendsSection).toContain('connect-friend-request-message');
    expect(friendsSection).toContain('connect-friend-request-send');
    // 搜索框提示按用户要求为「输入用户名或手机号搜索注册用户」（中英同步）。
    expect(zhCN['contacts.friendSearchPlaceholder']).toContain('用户名或手机号');
    expect(enUS['contacts.friendSearchPlaceholder']).toContain('username or phone number');
    // 好友请求条目放在列表顶部：收到的（同意 / 拒绝）与已发出的（无取消端点，只展示）。
    expect(friendsSection).toContain('connect-friend-requests');
    expect(friendsSection).toContain('connect-friend-request-accept-');
    expect(friendsSection).toContain('connect-friend-request-reject-');
    expect(friendsSection).toContain('connect-friend-request-sent-');
    expect(friendsSection).not.toContain('connect-friend-request-cancel-request');
    // 互发自动同意（返回 accepted）按已同意处理并刷新联系人列表。
    expect(friendsController).toContain("created.status === 'accepted'");
    expect(friendsController).toContain('contacts.load({ silent: true })');
    // 默认两栏输入区：验证消息 ≤200 字。
    expect(friendsSection).toContain('addMessageTooLong');
    expect(friendsController).toContain('FRIEND_REQUEST_MESSAGE_MAX_LENGTH');
    // 状态层：请求序号、未看过角标持久化、活动类型动作防重。
    expect(friendRequestsController).toContain('#loadSeq');
    expect(friendRequestsController).toContain('FRIEND_REQUEST_SEEN_STORAGE_KEY');
    expect(friendRequestsController).toContain('markSeen');
    expect(friendRequestsController).toContain('unseenCount');
    expect(friendRequestsController).toContain('listImFriendRequests');
    expect(friendRequestsController).toContain('createImFriendRequest');
    expect(friendRequestsController).toContain('acceptImFriendRequest');
    expect(friendRequestsController).toContain('rejectImFriendRequest');
    expect(friendRequestsController).toContain('ALREADY_CONTACTS');
    expect(friendRequestsController).toContain('FRIEND_REQUEST_ALREADY_HANDLED');
    // 联系人 tab 顶部渲染搜索 / 请求区（通讯录未就绪分支也渲染，单独失败时好友请求仍在），
    // 进入页面即标记已看（角标隐藏）。
    expect(section).toContain('<ConnectFriendsSection />');
    expect((section.match(/<ConnectFriendsSection \/>/g) ?? []).length).toBe(2);
    expect(section).toContain('connectFriendRequests.markSeen()');
    expect(section).toContain("activeTab?.kind === 'people'");
    // 同步后列表变化才静默刷新通讯录（我方已发出条目消失 → 新联系人立即出现）。
    expect(section).toContain(
      'refreshFriendRequestsAndContacts(connectFriendRequests, connectContacts)',
    );
    expect(friendRequestsController).toContain('listsRevision');
    expect(friendRequestsController).toContain(
      'export async function refreshFriendRequestsAndContacts',
    );
    expect(friendRequestsController).toContain('export function mergeSeenRequestIds');
    expect(friendRequestsController).toContain('#refreshInflight');
    expect(friendRequestsController).toContain("t('contacts.errAcceptBlocked')");
    // 好友请求首次加载有轻量占位；组件逻辑抽到可测控制器。
    expect(friendsSection).toContain('connect-friends-loading');
    expect(friendsSection).toContain('ConnectFriendsController');
    expect(friendsController).toContain('export class ConnectFriendsController');
    // 左栏头像按钮 / 通讯录条目（设置导航 + 菜单 + 窄屏 tab）显示同一份未看计数，点击隐藏。
    expect(appSidebar).toContain('user-menu-friend-request-badge');
    expect(appSidebar).toContain('settings-nav-contacts-friend-badge');
    expect(appSidebar).toContain('menu-contacts-friend-badge');
    expect(appSidebar).toContain('connectFriendRequests.markSeen()');
    // 设置页左栏「通讯录」条目点击也直接 markSeen（已停留在通讯录分区时再点也能隐藏角标）。
    expect(appSidebar).toContain("if (id === 'contacts') connectFriendRequests.markSeen();");
    expect(appSidebar).toContain('connectFriendRequests.refresh()');
    expect(narrowTabBar).toContain('narrow-tab-friend-request-badge');
    expect(connectImState).toContain('syncRevision');
  });

  it('顶级 tab 分组：一个类别一个 tab，团队服务器一个端点一个 tab', () => {
    expect(section).toContain('buildContactTabs(');
    expect(section).toContain('data-testid="contacts-tabs"');
    expect(section).toContain('contacts-tab-');
    expect(section).toContain('contacts-tab-count-');
    expect(section).toContain('contactTabCount(');
    expect(section).toContain('contactTabCount(contacts.botsLoaded, contacts.bots.length)');
    expect(section).toContain('people: contactTabCount(');
    expect(section).toContain("connectContacts.status === 'ready'");
    expect(section).toContain('projects: contactTabCount(contacts.rosterLoaded, projects.length)');
    expect(section).toContain('role="tab"');
    expect(tabsSource).toContain('id: CONTACT_TAB_BOTS');
    expect(tabsSource).toContain('id: CONTACT_TAB_PEOPLE');
    expect(tabsSource).toContain('id: CONTACT_TAB_PROJECTS');
    expect(tabsSource).toContain('team:');
    expect(tabsSource).toContain('teamActiveLabel');
  });

  it('通讯录各分组启动预载：真人联系人与好友请求在启动 / Connect 就绪后预载，计数未就绪时不显示 0', () => {
    const app = readFileSync(new URL('../../../App.svelte', import.meta.url), 'utf8');
    const preloadSource = read('contacts-preload.ts');
    expect(app).toContain(
      "import { preloadContactGroups } from '$lib/features/contacts/contacts-preload'",
    );
    expect(app).toContain("if (ENDPOINT_KIND === 'desktop') void preloadContactGroups()");
    expect(app).toContain("if (connectIm.status !== 'ready') return");
    expect(app).toContain('void untrack(() => preloadContactGroups())');
    expect(preloadSource).toContain('export async function preloadContactGroups');
    expect(preloadSource).toContain("new Set(['idle', 'unauthenticated'])");
    expect(preloadSource).toContain('Promise.allSettled(jobs)');
    expect(preloadSource).toContain('export function contactGroupNeedsPreload');
    // 计数按「已就绪」门控（加载中 / 失败 / 未登录不显示数字，避免误导性的 0）。
    expect(tabsSource).toContain('export function contactTabCount');
    expect(tabsSource).toContain('return ready ? count : undefined');
    // 员工 / 项目组名册也有 loaded 标志，未拉取前不显示 0。
    const contactsStore = readFileSync(
      new URL('../../stores/contacts.svelte.ts', import.meta.url),
      'utf8',
    );
    expect(contactsStore).toContain('botsLoaded = $state(false)');
    expect(contactsStore).toContain('this.botsLoaded = true');
    expect(contactsStore).toContain('rosterLoaded = $state(false)');
    // 切号 / 登出：restart() 统一复位通讯录与好友请求（避免旧账号 ready 缓存被当新账号数据）。
    expect(connectImState).toContain('resetConnectAccountScopedState()');
    expect(accountResetRegistry).toContain('export function resetConnectAccountScopedState');
    expect(controller).toContain('reset(): void');
    expect(controller).toContain('registerConnectAccountReset(() => connectContacts.reset())');
    expect(friendRequestsController).toContain('reset(): void');
    expect(friendRequestsController).toContain(
      'registerConnectAccountReset(() => connectFriendRequests.reset())',
    );
  });

  it('列表右侧字母导航：A–Z + #、按下即选中（pointerdown）、拖动与键盘触发、当前分组高亮', () => {
    expect(section).toContain('ContactsLetterNav');
    expect(section).toContain('data-contact-letter={group.letter}');
    expect(section).toContain('onpick={jumpToLetter}');
    expect(section).toContain('contactLetterRail(');
    expect(section).toContain('presentContactLetters(');
    // 分组内同名按 key 兜底排序；高亮 effect 依赖分组集合（切 tab / 删末条不残留）。
    expect(section).toContain('(entry) => entry.key');
    expect(section).toContain('const letters = presentLetters');
    expect(letterNav).toContain('data-testid="contacts-letter-nav"');
    expect(letterNav).toContain('onpointerdown={onPointerDown}');
    expect(letterNav).toContain('onpointermove={onPointerMove}');
    expect(letterNav).toContain('setPointerCapture');
    // 按下即选中：pointerdown 直接交给交互状态机（不依赖会被 pointer capture 吞掉的 onclick）；
    // 按钮 onclick 只处理键盘 / 辅助技术触发（event.detail === 0）。
    expect(letterNav).toContain('nav.pointerDown({');
    expect(letterNav).toContain('nav.pointerMove(event.clientY)');
    expect(letterNav).toContain('nav.click(event.detail, entry.letter)');
    expect(letterNav).not.toContain('onpick(entry.letter)');
    expect(letterNav).toContain('activeLetter ===');
    expect(letterNav).toContain('disabled={entry.disabled}');
    expect(letterNavModel).toContain('pointerDown(');
    expect(letterNavModel).toContain('if (input.button !== 0) return false');
    expect(letterNavModel).toContain('if (letter !== null) this.#host.onpick(letter)');
    expect(letterNavModel).toContain('if (detail !== 0) return');
    expect(indexSource).toContain('GB2312_BOUNDARIES');
    expect(indexSource).toContain('contactLetterRank');
  });

  it('真人联系人 tab：Connect 通讯录（含自己）、已拉黑徽标、备注 / 标签 / 删除 / 拉黑编辑页', () => {
    expect(section).toContain('connectContacts.load()');
    expect(section).toContain('contacts-people-unauthenticated');
    expect(section).toContain('contacts-people-empty');
    expect(section).toContain('contact-self-badge');
    expect(section).toContain('contact-blocked-badge');
    expect(section).toContain('contacts.blockedBadge');
    expect(section).toContain('ContactEditView');
    expect(editView).toContain('contact-edit-remark-input');
    expect(editView).toContain('contact-edit-tags-input');
    expect(editView).toContain('contact-edit-save-meta');
    expect(editView).toContain('contact-edit-block');
    expect(editView).toContain('contact-edit-unblock');
    // 删除联系人收进右上角「更多」下拉菜单（bits-ui DropdownMenu：键盘可操作，Esc / 外点关闭）。
    expect(editView).toContain("import * as DropdownMenu from '$lib/components/ui/dropdown-menu'");
    expect(editView).toContain('contact-edit-more');
    expect(editView).toContain('contact-edit-send-message');
    expect(editView).toContain('<DropdownMenu.Root>');
    expect(editView).toContain('<DropdownMenu.Trigger');
    expect(editView).toContain('<DropdownMenu.Content');
    expect(editView).toContain('<DropdownMenu.Item');
    expect(editView).toContain('contact-edit-delete');
    expect(editView).toContain("onSelect={() => (confirmAction = 'delete')}");
    // 原页面上的删除按钮已移除：动作区（contact-edit-actions）只剩拉黑 / 解除拉黑。
    const actionsStart = editView.indexOf('data-testid="contact-edit-actions"');
    const actionsBlock = editView.slice(actionsStart, editView.indexOf('</section>', actionsStart));
    expect(actionsBlock).toContain('contact-edit-block');
    expect(actionsBlock).toContain('contact-edit-unblock');
    expect(actionsBlock).not.toContain('contact-edit-delete');
    expect(actionsBlock).not.toContain('Trash2');
    expect(editView).not.toContain('contact-edit-self-message');
    expect(editView).toContain('onSelfMessage');
    expect(editView).toContain('selfMessagePending');
    expect(section).toContain('ConnectSelfChatOpener');
    expect(section).toContain('selfChatOpener.pending');
    // 旧 preload 缺自我会话方法时隐藏入口（能力探测 false 不渲染按钮）。
    expect(section).toContain('connectIm.selfConversationAvailable');
    expect(section).toContain('? () => void selfChatOpener.open()');
    expect(section).toContain(': undefined}');
    expect(section).not.toContain('openConnectSelfChat');
    expect(selfChat).toContain('connectIm.openSelfConversation');
    expect(selfChat).toContain('waitForConnectImReady');
    expect(selfChat).toContain('if (this.pending) return');
    expect(editView).toContain('connectContacts.saveMeta');
    expect(editView).toContain('connectContacts.deleteContact');
    expect(editView).toContain('connectContacts.blockContact');
    expect(editView).toContain('connectContacts.unblockContact');
    // 删除 / 拉黑都要二次确认（Dialog）。
    expect(editView).toContain('confirmAction');
    expect(editView).toContain('contact-confirm-dialog');
    // 备注按码点校验（去掉 UTF-16 maxlength）；标签草稿未改时保留原标签；保存在途禁用输入。
    expect(editView).not.toContain('maxlength=');
    expect(editView).toContain('parseContactRemarkInput');
    expect(editView).toContain('resolveContactTagsDraft');
    expect(editView).toContain('disabled={busy}');
    // 未登录态给重试按钮；切回 tab 时未就绪会重新拉取。
    const unauth = section.indexOf('contacts-people-unauthenticated');
    const unauthBlock = section.slice(unauth, section.indexOf('{:else', unauth));
    expect(unauthBlock).toContain('contacts-people-retry');
    expect(section).toContain(
      "else if (connectContacts.status !== 'loading') void connectContacts.load()",
    );
    // 请求时序保护：load 序号 + 写操作成功使在途 load 失效；自保兜底 selfUserId。
    expect(controller).toContain('#loadSeq');
    expect(controller).toContain('if (seq !== this.#loadSeq) return');
    expect(controller).toContain('#invalidateInflightLoad');
    expect(controller).toContain('selfUserId');
    // 团队 Bot / 项目组条目点击走同样的「联系人详情」（打开详情，不直接进会话）。
    expect(section).toContain('openBotDetail(bot, source, true)');
    expect(section).toContain('openProjectDetail(project, source)');
  });

  it('自己的联系人条目：没有备注 / 标签 / 删除 / 拉黑入口（isSelf 分支只展示资料与提示）', () => {
    const hint = editView.indexOf('contact-edit-self-hint');
    // 顶部资料卡里也有一个 `{#if isSelf}`（自己条目静态头像 / 其他条目可点备注头像），
    // 这里取提示块之前的那个分支作为「自己条目只展示提示」块。
    const selfBranch = editView.lastIndexOf('{#if isSelf}', hint);
    const elseBranch = editView.indexOf('{:else}', hint);
    const meta = editView.indexOf('data-testid="contact-edit-meta"');
    const actions = editView.indexOf('data-testid="contact-edit-actions"');
    const block = editView.indexOf('data-testid="contact-edit-block"');
    expect(selfBranch).toBeGreaterThan(-1);
    expect(hint).toBeGreaterThan(selfBranch);
    expect(elseBranch).toBeGreaterThan(hint);
    // 备注 / 拉黑只在非自己的 {:else} 分支里出现。
    for (const position of [meta, actions, block]) {
      expect(position).toBeGreaterThan(elseBranch);
    }
    // 右上角「更多」菜单（含删除联系人）整块被 `{#if !isSelf}` 守着自己条目不渲染。
    const moreGuard = editView.indexOf('{#if !isSelf}');
    const more = editView.indexOf('data-testid="contact-edit-more"');
    const del = editView.indexOf('data-testid="contact-edit-delete"');
    expect(moreGuard).toBeGreaterThan(-1);
    expect(more).toBeGreaterThan(moreGuard);
    expect(del).toBeGreaterThan(more);
    expect(editView.slice(moreGuard, editView.indexOf('{/if}', moreGuard))).toContain(
      'contact-edit-delete',
    );
    // 控制器层再加一道闸：自己的条目 canAct 为 false（不会误删 / 误拉黑自己）。
    expect(controller).toContain('contact.isSelf');
    expect(controller).toContain('canAct');
  });

  it('列表卸载后 listRoot 为 null 不再抛错：Svelte 5 把 bind:this 置 null，判空必须按 null', () => {
    // 回归：切 tab / 进详情让 <ul bind:this={listRoot}> 卸载后，Svelte 5 把 listRoot 写成 null（不是 undefined）。
    // 旧代码只判 `=== undefined`，$effect 与 selectTab 的 tick 回调会在 scrollParentOf 里读 null.parentElement 抛错。
    expect(section).toContain('let listRoot = $state<HTMLUListElement | null>(null);');
    expect(section).not.toContain('HTMLUListElement | undefined');
    expect(section).not.toContain('listRoot === undefined');
    expect(section).not.toContain('listRoot !== undefined');
    expect(section).toContain('bind:this={listRoot}');

    // scrollParentOf 接受 null，并在 null 时直接返回 null（不读 parentElement）。
    const scrollStart = section.indexOf('function scrollParentOf(');
    const jumpStart = section.indexOf('function jumpToLetter(');
    expect(scrollStart).toBeGreaterThan(-1);
    expect(jumpStart).toBeGreaterThan(scrollStart);
    const scrollFn = section.slice(scrollStart, jumpStart);
    expect(scrollFn).toContain(
      'function scrollParentOf(element: HTMLElement | null): HTMLElement | null',
    );
    expect(scrollFn).toContain('element === null ? null : element.parentElement');

    // jumpToLetter：null 时早退，不读 querySelector / parentElement。
    const jumpFn = section.slice(jumpStart, section.indexOf('$effect(', jumpStart));
    expect(jumpFn).toContain('const root = listRoot;');
    expect(jumpFn).toContain('if (root === null) return;');
    expect(jumpFn.indexOf('if (root === null) return;')).toBeLessThan(
      jumpFn.indexOf('scrollParentOf(root)'),
    );

    // $effect：null 时直接 return，不调用 scrollParentOf、不添加滚动监听。
    const effectStart = section.indexOf(
      'const root = listRoot;\n    const letters = presentLetters;',
    );
    expect(effectStart).toBeGreaterThan(-1);
    const effectSlice = section.slice(effectStart, effectStart + 400);
    expect(effectSlice).toContain('if (root === null) return;');
    expect(effectSlice.indexOf('if (root === null) return;')).toBeLessThan(
      effectSlice.indexOf('scrollParentOf(root)'),
    );

    // selectTab 的 tick 回调直接调用 scrollParentOf(listRoot)（内部兜底 null）。
    const tickStart = section.indexOf('void tick().then(() => {');
    expect(tickStart).toBeGreaterThan(-1);
    const tickSlice = section.slice(tickStart, tickStart + 200);
    expect(tickSlice).toContain('const scroller = scrollParentOf(listRoot);');
    expect(tickSlice).toContain('scroller?.scrollTo({ top: 0 });');
  });

  it('文案 key 中英齐备', () => {
    const keys = [
      'contacts.peopleTitle',
      'contacts.peopleEmpty',
      'contacts.peopleLoading',
      'contacts.peopleUnauthenticated',
      'contacts.peopleUnavailable',
      'contacts.peopleLoadFailed',
      'contacts.peopleRetry',
      'contacts.selfBadge',
      'contacts.blockedBadge',
      'contacts.letterNav',
      'contacts.editContactTitle',
      'contacts.botDetailTitle',
      'contacts.projectDetailTitle',
      'contacts.moreActions',
      'contacts.sendMessage',
      'contacts.back',
      'contacts.remarkLabel',
      'contacts.tagsLabel',
      'contacts.tagsHint',
      'contacts.save',
      'contacts.saved',
      'contacts.tagsTooLong',
      'contacts.tagsTooMany',
      'contacts.remarkTooLong',
      'contacts.errUnauthorized',
      'contacts.selfContactHint',
      'contacts.deleteContact',
      'contacts.deleteContactTitle',
      'contacts.deleteContactBody',
      'contacts.deleted',
      'contacts.blockContact',
      'contacts.unblockContact',
      'contacts.blockContactTitle',
      'contacts.blockContactBody',
      'contacts.unblockContactTitle',
      'contacts.unblockContactBody',
      'contacts.blockContactConfirm',
      'contacts.unblockContactConfirm',
      'contacts.blocked',
      'contacts.unblocked',
      'contacts.working',
      'contacts.errSaveMetaFailed',
      'contacts.errDeleteFailed',
      'contacts.errBlockFailed',
      'contacts.errUnblockFailed',
      'contacts.errContactBlocked',
      'contacts.errContactNotFound',
      'contacts.errUserNotFound',
      'contacts.errImDisabled',
      'contacts.errNotConnected',
      'contacts.errInvalidInput',
      'contacts.friendSearchLabel',
      'contacts.friendSearchPlaceholder',
      'contacts.friendSearchEmpty',
      'contacts.friendRequestOutgoing',
      'contacts.friendRequestPending',
      'contacts.friendRequestSentTo',
      'contacts.friendRequestAccepted',
      'contacts.friendRequestRejected',
      'contacts.friendRequestDialogTitle',
      'contacts.friendRequestAlreadySent',
      'contacts.friendRequestLoadFailed',
      'contacts.friendRequestsLoading',
      'contacts.friendRequestsBadge',
      'contacts.errFriendRequestFailed',
      'contacts.errAlreadyContacts',
      'contacts.errRequestBlocked',
      'contacts.errAcceptBlocked',
      'contacts.errTargetRestricted',
      'contacts.errImBanned',
      'contacts.errImMuted',
      'contacts.errRequestNotAddressee',
      'contacts.errRequestNotFound',
      'contacts.errRequestHandled',
      'connectIm.selfChatNotReady',
    ] as const;
    for (const key of keys) {
      expect(zhCN[key], `zh-CN 缺 ${key}`).toBeTruthy();
      expect(enUS[key], `en-US 缺 ${key}`).toBeTruthy();
    }
    // 底部全宽「给自己发消息」按钮移除后，其专属文案 key 一并清理（中英同步）。
    expect('connectIm.selfChatEntry' in zhCN).toBe(false);
    expect('connectIm.selfChatEntry' in enUS).toBe(false);
  });

  it('真人联系人自己条目：发送消息改为顶部卡片右侧纯 icon 按钮，底部全宽按钮已移除', () => {
    const card = editView.indexOf('flex items-center gap-3 rounded-xl border p-4');
    const hint = editView.indexOf('data-testid="contact-edit-self-hint"');
    const send = editView.indexOf('data-testid="contact-edit-send-message"');
    expect(card).toBeGreaterThan(-1);
    expect(hint).toBeGreaterThan(card);
    // 发送按钮位于顶部资料卡片内（提示块之前），不再是底部全宽按钮。
    expect(send).toBeGreaterThan(card);
    expect(send).toBeLessThan(hint);
    const cardBlock = editView.slice(card, hint);
    expect(cardBlock).toContain('data-testid="contact-edit-send-message"');
    expect(cardBlock).toContain('size="icon"');
    expect(cardBlock).toContain("aria-label={t('contacts.sendMessage')}");
    expect(cardBlock).toContain("title={t('contacts.sendMessage')}");
    expect(cardBlock).toContain('<MessageSquareText');
    // 卡片内按钮只有 icon，不含可见文字（「给自己发消息」文案不再出现）。
    expect(cardBlock).not.toContain('selfChatEntry');
    // 自己 / 非自己共用同一按钮与 testid：自己走 onSelfMessage + selfMessagePending。
    expect(editView).toContain(
      'isSelf ? onSelfMessage !== undefined : onSendMessage !== undefined',
    );
    expect(editView).toContain('isSelf ? selfMessagePending : sendMessagePending');
    expect(editView).toContain('if (isSelf) onSelfMessage?.();');
    expect(editView).toContain('disabled={sendMessageBusy}');
    // 自己分支（提示块到 {:else}）只剩提示，不再有全宽按钮。
    const selfBranch = editView.slice(hint, editView.indexOf('{:else}', hint));
    expect(selfBranch).not.toContain('<Button');
    expect(selfBranch).not.toContain('contact-edit-self-message');
    expect(selfBranch).not.toContain('selfChatEntry');
    // 父组件仅在自己条目且能力可用时传 onSelfMessage（旧 preload 隐藏按钮），在途禁用防连点。
    expect(section).toContain('onSelfMessage={connectIm.selfConversationAvailable');
    expect(section).toContain('selfMessagePending={selfChatOpener.pending}');
  });

  it('账号资料更新（profileRevision）后通讯录静默重拉；connectIm 提供 applyAccountProfile 回写本地成员快照', () => {
    expect(connectImState).toContain('profileRevision = $state(0)');
    expect(connectImState).toContain('applyAccountProfile(user: ConnectAccountUser)');
    expect(connectImState).toContain('updateSelfProfile');
    expect(section).toContain('connectIm.profileRevision');
    expect(section).toContain('connectContacts.load({ silent: true })');
  });

  it('联系人备注头像：编辑页复用 AvatarEditButton（点头像选图 → 裁切 → 128 KiB 内上传），列表优先展示备注头像', () => {
    // 不再在编辑页重写选图 / 裁切：统一复用公用 AvatarEditButton（内部用 AvatarCropper）。
    expect(editView).toContain(
      "import AvatarEditButton from '$lib/avatars/AvatarEditButton.svelte'",
    );
    expect(editView).toContain('<AvatarEditButton');
    expect(editView).not.toContain('AvatarCropper');
    expect(editView).not.toContain('type="file"');
    expect(editView).toContain('contactAvatarUrl(contact)');
    expect(editView).toContain('maxBytes={CONTACT_REMARK_AVATAR_MAX_BYTES}');
    expect(editView).toContain('connectContacts.saveRemarkAvatar(contact.userId, dataUrl)');
    expect(editView).toContain('connectContacts.saveRemarkAvatar(contact.userId, null)');
    expect(editView).toContain('remarkAvatar: contact.remarkAvatar ?? null');
    expect(editView).toContain('data-testid="contact-edit-remark-avatar-remove"');
    expect(editView).toContain("t('contacts.remarkAvatarHint')");
    // 列表条目：备注头像优先（contactAvatarUrl 内含公开头像回落），无头像时仍首字母占位。
    expect(section).toContain('contactAvatarUrl(contact)');
    expect(section).toContain('data-testid="contact-card-avatar"');
    // 公用组件承担选图 / 校验 / 裁切弹框 / 保存回调，并透传 maxBytes 给 AvatarCropper。
    expect(avatarEditButton).toContain("import AvatarCropper from './AvatarCropper.svelte'");
    // 悬停 / 聚焦遮罩：外层必须是未命名 group，内部 group-hover / group-focus-within 才生效。
    expect(avatarEditButton).toMatch(/class="group relative shrink-0/);
    expect(avatarEditButton).toContain('group-focus-within:opacity-100 group-hover:opacity-100');
    expect(avatarEditButton).toContain('{maxBytes}');
    expect(avatarEditButton).toContain('onsaved');
    expect(avatarEditButton).toContain("toast.error(t('avatars.edit.notImage'))");
    // 控制器：PUT 全量替换必须带 remarkAvatar（省略时保留已存值），非法 data URL 本地拦下。
    expect(controller).toContain('saveRemarkAvatar');
    expect(controller).toContain('isValidRemarkAvatarDataUrl');
    expect(controller).toContain('remarkAvatar,');
    // 文案中英同步。
    for (const key of [
      'contacts.remarkAvatarHint',
      'contacts.remarkAvatarChange',
      'contacts.remarkAvatarRemove',
      'contacts.remarkAvatarSaved',
      'contacts.remarkAvatarRemoved',
      'contacts.errRemarkAvatarInvalid',
      'avatars.crop.encodeFailed',
      'avatars.edit.notImage',
    ] as const) {
      expect(key in zhCN, key).toBe(true);
      expect(key in enUS, key).toBe(true);
    }
  });
});
