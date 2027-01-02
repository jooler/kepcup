import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { zhCN } from '../../i18n/locales/zh-CN';
import { enUS } from '../../i18n/locales/en-US';

const SOURCE = readFileSync(new URL('./GlobalSearchDialog.svelte', import.meta.url), 'utf8');
/** 折行归一化后的源码：断言跨行对象字面量不受 prettier 折行影响。 */
const FLAT = SOURCE.replace(/\s+/g, ' ');

describe('GlobalSearchDialog 搜索范围设置面板', () => {
  it('搜索框后方提供搜索设置按钮，点击展开范围面板', () => {
    expect(SOURCE).toContain('data-testid="global-search-scope-button"');
    expect(SOURCE).toContain("t('search.scopeSettings')");
    expect(SOURCE).toContain('aria-expanded={scopeOpen}');
    expect(SOURCE).toContain('onclick={() => (scopeOpen = !scopeOpen)}');
    expect(SOURCE).toContain('data-testid="global-search-scope-panel"');
    expect(SOURCE).toContain('{#if scopeOpen}');
    // 窄屏全屏层里按钮在 drag 区内必须自带 app-no-drag。
    const narrowBlock = SOURCE.slice(SOURCE.indexOf('{#if narrow && open}'));
    const buttonIndex = narrowBlock.indexOf('data-testid="global-search-scope-button"');
    expect(buttonIndex).toBeGreaterThanOrEqual(0);
    const buttonTag = narrowBlock.slice(
      narrowBlock.lastIndexOf('<Button', buttonIndex),
      buttonIndex,
    );
    expect(buttonTag).toContain('app-no-drag');
  });

  it('设置候选含 KepCup Connect（按平台能力门控，section=connect）', () => {
    expect(SOURCE).toContain('getConnectAccountApi() !== null');
    expect(SOURCE).toContain("id: 'nav-connect'");
    expect(SOURCE).toContain("section: 'connect'");
    expect(SOURCE).toContain("t('settings.navConnect')");
  });

  it('面板内分「对话」「联系人」两组、共六个范围选项', () => {
    expect(SOURCE).toContain("t('search.scopeConversations')");
    expect(SOURCE).toContain("t('search.scopeContacts')");
    expect(SOURCE).toContain('global-search-scope-${option.kind}');
    for (const kind of [
      'botConversation',
      'projectConversation',
      'humanConversation',
      'botPairConversation',
      'botContact',
      'humanContact',
    ]) {
      expect(SOURCE).toContain(`kind: '${kind}'`);
    }
    for (const key of [
      'search.scopeBotConversation',
      'search.scopeProjectConversation',
      'search.scopeHumanConversation',
      'search.scopeBotPairConversation',
      'search.scopeBotContact',
      'search.scopeHumanContact',
    ] as const) {
      expect(SOURCE).toContain(`labelKey: '${key}'`);
      expect(zhCN[key]).not.toBe('');
      expect(enUS[key]).not.toBe('');
    }
  });

  it('再次点击 / Esc / 点外部都能收起面板；Esc 不会顺手关掉搜索层', () => {
    // 点外部用冒泡 click 收起（不用 pointerdown，避免布局提前塌陷吞掉结果行的首击）。
    expect(SOURCE).toContain('onclick={onScopeClick}');
    expect(SOURCE).not.toContain('onScopePointerDown');
    expect(SOURCE).toContain("target.closest('[data-search-scope-root]')");
    expect(SOURCE).toContain('data-search-scope-root');
    expect(SOURCE).toContain('<svelte:document onkeydowncapture={onScopeKeydownCapture} />');
    const capture = SOURCE.slice(SOURCE.indexOf('function onScopeKeydownCapture'));
    expect(capture).toContain("event.key !== 'Escape'");
    expect(capture).toContain('event.preventDefault()');
    expect(capture).toContain('event.stopPropagation()');
    expect(capture).toContain('scopeOpen = false');
  });

  it('面板与分组带可访问性语义（aria-controls / role=group / aria-labelledby）', () => {
    expect(SOURCE).toContain('id="global-search-scope-panel"');
    expect(SOURCE.match(/aria-controls="global-search-scope-panel"/g)?.length).toBe(2);
    expect(SOURCE).toContain('role="group"');
    expect(SOURCE).toContain('aria-labelledby="global-search-scope-conversations-label"');
    expect(SOURCE).toContain('aria-labelledby="global-search-scope-contacts-label"');
    expect(SOURCE).toContain('id="global-search-scope-conversations-label"');
    expect(SOURCE).toContain('id="global-search-scope-contacts-label"');
  });

  it('勾选状态经 search-scope 的加载 / 保存 / 切换函数持久化', () => {
    expect(SOURCE).toContain('loadSearchScope()');
    expect(SOURCE).toContain('saveSearchScope(scope)');
    expect(SOURCE).toContain('scope = toggleSearchScope(scope, kind)');
    expect(SOURCE).toContain('checked={scope[option.kind]}');
    expect(SOURCE).toContain('onchange={() => toggleScope(option.kind)}');
  });

  it('按范围过滤各类结果：行归类统一走 scopeAllowsRow（不区分来源端）', () => {
    expect(FLAT).toContain("scopeAllowsRow(scope, { kind: 'bot' })");
    expect(FLAT).toContain("kind: 'conversation', conversationType");
    expect(FLAT).toContain("kind: 'connect-conversation'");
    expect(FLAT).toContain("kind: 'connect-member'");
    expect(FLAT).toContain("kind: 'team-member'");
    expect(FLAT).toContain("kind: 'bot-pair'");
    // 本地直聊 / team 会话都先过对应范围再参与匹配。
    expect(FLAT).toContain(
      "scopeAllowsRow(scope, { kind: 'conversation', conversationType: conversation.type })",
    );
  });

  it('关闭的范围不发远程检索、不显示加载态与错误条', () => {
    expect(FLAT).toContain('messageSearch.update(scopedMessagesQuery(scope, query))');
    expect(FLAT).toContain('connectUserSearch.update(scopedConnectUserQuery(scope, query))');
    expect(FLAT).toContain('connectMessageSearch.update(scopedConnectMessageQuery(scope, query))');
    expect(FLAT).toContain('anyScopedSearchPending(scope');
    expect(FLAT).toContain("if (!scopeGates.connectMessages) return '';");
    // 加载态统一走 searchPending（不再直接看三个 pending 原始值）。
    expect(FLAT).not.toContain('messageSearchPending || connectSearchPending');
    // 配对会话范围关闭时不拉 conversations.listPairs。
    expect(FLAT).toContain('if (!open || !botPairsScopeOn) return;');
  });

  it('范围切换后高亮索引重置 / 夹取；六项全关有空态提示', () => {
    expect(SOURCE).toContain('void scope;');
    expect(SOURCE).toContain('clampActiveIndex(activeIndex, rows.length)');
    expect(SOURCE).toContain('allSearchScopesDisabled(scope)');
    expect(SOURCE).toContain('emptyResultReason(scope)');
    expect(SOURCE).toContain('data-testid="global-search-scope-all-off"');
    expect(SOURCE).toContain("t('search.scopeAllOff')");
    expect(zhCN['search.scopeAllOff']).toBe('已关闭全部搜索范围');
    expect(enUS['search.scopeAllOff']).not.toBe('');
  });

  it('快捷 Bot 列表用 allBots（含 team-server），受「数字员工」范围控制', () => {
    const quick = SOURCE.slice(
      SOURCE.indexOf('const quickBotRows'),
      SOURCE.indexOf('const quickSettingRows'),
    );
    expect(quick).toContain('allBots.slice(0, QUICK_BOT_CAP)');
    expect(quick).toContain("scopeAllowsRow(scope, { kind: 'bot' })");
    expect(quick).toContain('source');
  });

  it('打开 team 联系人失败时给可读提示（local 分支也有 try/catch）', () => {
    const activate = SOURCE.slice(
      SOURCE.indexOf('async function activateTeamMember'),
      SOURCE.indexOf('function activate(row: Row)'),
    );
    expect(activate).toContain('try {');
    expect(activate).toContain('catch (error)');
    expect(activate).toContain('toast.error(error instanceof Error ? error.message');
  });

  it('搜索不区分本机 / team-server / Connect：跨端数据源统一进范围过滤', () => {
    expect(SOURCE).toContain('contacts.teamSources');
    expect(SOURCE).toContain('chat.team.slices');
    expect(SOURCE).toContain('friends.slices');
    expect(SOURCE).toContain('botPairs.refresh(true)');
    expect(SOURCE).toContain('contacts.dmPeerViewOf(');
    expect(SOURCE).toContain('openTeamBotChat(');
    expect(SOURCE).toContain('openTeamMemberChat(');
    expect(SOURCE).toContain('botPairs.open(row.conversation.id)');
    // 本机与 team-server 的对话 / 机器人行共用同一份 scope 判定，没有按端开关。
  });

  it('新增的数字员工间对话 / team 真人联系人 / 跨端会话都有结果行渲染分支', () => {
    expect(SOURCE).toContain("row.kind === 'bot-pair'");
    expect(SOURCE).toContain("row.kind === 'team-member'");
    expect(SOURCE).toContain("t('search.groupBotPairs')");
    expect(SOURCE).toContain("t('search.scopeHumanContact')");
  });
});
