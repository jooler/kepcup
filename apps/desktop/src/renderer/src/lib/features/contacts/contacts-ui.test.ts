import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { enUS } from '../../i18n/locales/en-US';
import { zhCN } from '../../i18n/locales/zh-CN';

const read = (name: string): string => readFileSync(new URL(`./${name}`, import.meta.url), 'utf8');

const section = read('ContactsSection.svelte');
const letterNav = read('ContactsLetterNav.svelte');
const editView = read('ContactEditView.svelte');
const indexSource = read('contacts-index.ts');
const tabsSource = read('contacts-tabs.ts');
const actionsSource = read('contacts-actions.ts');

describe('通讯录改造（静态守卫）', () => {
  it('卡片「发消息」按钮已移除：无 chatAction / MessagesSquare / openChat / openProject 直接打开对话', () => {
    expect(section).not.toContain('chatAction');
    expect(section).not.toContain('MessagesSquare');
    expect(section).not.toContain('contacts.openChat');
    expect(section).not.toContain("t('contacts.openChat')");
    // 点击条目进入编辑界面：Bot → 右栏详情；项目组 → 项目组设置页。
    expect(section).toContain('openBotContactEditor');
    expect(section).toContain('openProjectContactEditor');
    expect(actionsSource).toContain("openBotPanel('detail'");
    expect(actionsSource).toContain('openProjectSettings()');
    // 不复制 RightPanel / 项目组设置页实现：通讯录只调用现成入口。
    expect(section).not.toContain("from '$lib/features/right-panel/RightPanel.svelte'");
    expect(section).not.toContain('ProjectSettingsPage');
  });

  it('顶级 tab 分组：一个类别一个 tab，团队服务器一个端点一个 tab', () => {
    expect(section).toContain('buildContactTabs(');
    expect(section).toContain('data-testid="contacts-tabs"');
    expect(section).toContain('contacts-tab-');
    expect(section).toContain('contacts-tab-count-');
    expect(section).toContain('people: connectContacts.contacts.length');
    expect(section).toContain('role="tab"');
    expect(tabsSource).toContain('id: CONTACT_TAB_BOTS');
    expect(tabsSource).toContain('id: CONTACT_TAB_PEOPLE');
    expect(tabsSource).toContain('id: CONTACT_TAB_PROJECTS');
    expect(tabsSource).toContain('team:');
    expect(tabsSource).toContain('teamActiveLabel');
  });

  it('列表右侧字母导航：A–Z + #、点击与拖动跳转、当前分组高亮', () => {
    expect(section).toContain('ContactsLetterNav');
    expect(section).toContain('data-contact-letter={group.letter}');
    expect(section).toContain('onpick={jumpToLetter}');
    expect(section).toContain('contactLetterRail(');
    expect(section).toContain('presentContactLetters(');
    expect(letterNav).toContain('data-testid="contacts-letter-nav"');
    expect(letterNav).toContain('onpointerdown={onPointerDown}');
    expect(letterNav).toContain('onpointermove={onPointerMove}');
    expect(letterNav).toContain('setPointerCapture');
    expect(letterNav).toContain('activeLetter ===');
    expect(letterNav).toContain('disabled={entry.disabled}');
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
    expect(editView).toContain('contact-edit-delete');
    expect(editView).toContain('contact-edit-block');
    expect(editView).toContain('contact-edit-unblock');
    expect(editView).toContain('contact-edit-self-message');
    expect(editView).toContain('onSelfMessage');
    expect(section).toContain('openConnectSelfChat');
    expect(section).toContain('connectIm.openSelfConversation');
    expect(editView).toContain('connectContacts.saveMeta');
    expect(editView).toContain('connectContacts.deleteContact');
    expect(editView).toContain('connectContacts.blockContact');
    expect(editView).toContain('connectContacts.unblockContact');
    // 删除 / 拉黑都要二次确认（Dialog）。
    expect(editView).toContain('confirmAction');
    expect(editView).toContain('contact-confirm-dialog');
  });

  it('自己的联系人条目：没有备注 / 标签 / 删除 / 拉黑入口（isSelf 分支只展示资料与提示）', () => {
    const selfBranch = editView.indexOf('{#if isSelf}');
    const hint = editView.indexOf('contact-edit-self-hint');
    const elseBranch = editView.indexOf('{:else}', selfBranch);
    const meta = editView.indexOf('data-testid="contact-edit-meta"');
    const actions = editView.indexOf('data-testid="contact-edit-actions"');
    const del = editView.indexOf('data-testid="contact-edit-delete"');
    const block = editView.indexOf('data-testid="contact-edit-block"');
    expect(selfBranch).toBeGreaterThan(-1);
    expect(hint).toBeGreaterThan(selfBranch);
    expect(elseBranch).toBeGreaterThan(hint);
    // 备注 / 删除 / 拉黑只在非自己的 {:else} 分支里出现。
    for (const position of [meta, actions, del, block]) {
      expect(position).toBeGreaterThan(elseBranch);
    }
    // 控制器层再加一道闸：自己的条目 canAct 为 false（不会误删 / 误拉黑自己）。
    const controller = read('connect-contacts.svelte.ts');
    expect(controller).toContain('contact.isSelf');
    expect(controller).toContain('canAct');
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
      'contacts.back',
      'contacts.remarkLabel',
      'contacts.tagsLabel',
      'contacts.tagsHint',
      'contacts.save',
      'contacts.saved',
      'contacts.tagsTooLong',
      'contacts.tagsTooMany',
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
      'connectIm.selfChatEntry',
    ] as const;
    for (const key of keys) {
      expect(zhCN[key], `zh-CN 缺 ${key}`).toBeTruthy();
      expect(enUS[key], `en-US 缺 ${key}`).toBeTruthy();
    }
  });
});
