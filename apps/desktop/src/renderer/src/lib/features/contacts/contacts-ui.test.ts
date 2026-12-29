import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { enUS } from '../../i18n/locales/en-US';
import { zhCN } from '../../i18n/locales/zh-CN';

const read = (name: string): string => readFileSync(new URL(`./${name}`, import.meta.url), 'utf8');

const section = read('ContactsSection.svelte');
const letterNav = read('ContactsLetterNav.svelte');
const editView = read('ContactEditView.svelte');
const indexSource = read('contacts-index.ts');
const letterNavModel = read('contacts-letter-nav.ts');
const controller = read('connect-contacts.svelte.ts');
const selfChat = read('connect-self-chat.svelte.ts');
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
    expect(editView).toContain('contact-edit-delete');
    expect(editView).toContain('contact-edit-block');
    expect(editView).toContain('contact-edit-unblock');
    expect(editView).toContain('contact-edit-self-message');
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
    // 团队 Bot 条目点进编辑界面：打开会话后展开右栏详情（复用 RightPanel）。
    expect(section).toContain("shell.openBotPanel('detail', undefined, chat.currentId)");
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
      'connectIm.selfChatEntry',
      'connectIm.selfChatNotReady',
    ] as const;
    for (const key of keys) {
      expect(zhCN[key], `zh-CN 缺 ${key}`).toBeTruthy();
      expect(enUS[key], `en-US 缺 ${key}`).toBeTruthy();
    }
  });
});
