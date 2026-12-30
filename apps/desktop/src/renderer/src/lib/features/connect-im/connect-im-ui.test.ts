import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { enUS } from '../../i18n/locales/en-US';
import { zhCN } from '../../i18n/locales/zh-CN';

const read = (name: string): string => readFileSync(new URL(`./${name}`, import.meta.url), 'utf8');

const view = read('ConnectImView.svelte');
const chatWindow = read('ConnectChatWindow.svelte');
const messageItem = read('ConnectMessageItem.svelte');
const attachment = read('ConnectAttachment.svelte');
const state = read('connect-im.svelte.ts');
const voiceMessage = read('ConnectVoiceMessage.svelte');
const media = read('connect-im-media.ts');
const userSearch = read('ConnectUserSearch.svelte');
const userSearchState = read('connect-im-user-search.svelte.ts');
const users = read('connect-im-users.ts');
const groupPanel = read('ConnectGroupPanel.svelte');
const groupPanelState = read('connect-im-group-panel.svelte.ts');
const addDialog = read('ConnectAddMembersDialog.svelte');
const escapeLayers = read('connect-im-escape.ts');
// 输入区复用数字员工对话的 Composer（connect 模式）：相关接线在 Composer.svelte 里。
const composerSource = readFileSync(new URL('../chats/Composer.svelte', import.meta.url), 'utf8');
const composerEmojiPickerSource = readFileSync(
  new URL('../chats/ComposerEmojiPicker.svelte', import.meta.url),
  'utf8',
);

describe('Connect IM UI（静态守卫）', () => {
  it('全部经 platform.chat.* 访问仓储，不直连 SQLite / Connect API', () => {
    for (const source of [
      state,
      view,
      chatWindow,
      messageItem,
      attachment,
      voiceMessage,
      media,
      userSearch,
      userSearchState,
      users,
      groupPanel,
      groupPanelState,
      addDialog,
    ]) {
      expect(source).not.toMatch(/better-sqlite3|fetch\(|new WebSocket/);
    }
    expect(state).toContain('getPlatformChatApi');
    expect(state).toContain('platform.chat');
    expect(state).toContain('realtimeStart');
    expect(state).toContain('onSyncHint');
    expect(state).toContain('POLL_INTERVAL_MS = 30_000');
    expect(state).toContain('flushOutbox');
    expect(state).toContain("addEventListener('online'");
  });

  it('媒体变体渲染与输入工具栏接线齐全', () => {
    expect(state).toContain('ensureVariantPreview');
    expect(state).toContain('resolveAttachmentUrl');
    expect(state).toContain('getAttachmentUrl');
    expect(state).toContain('sendVoice');
    // 语音输入（转文字）与附件 / 发送由复用的 Composer（connect 模式）承担。
    expect(chatWindow).toContain('Composer');
    expect(chatWindow).toContain('startVoiceRecording');
    expect(chatWindow).toContain('connectIm.sendVoice');
    // emoji 选择统一收进公用 Composer 的「+」下拉菜单（不再由 ConnectChatWindow 自建面板）。
    expect(chatWindow).not.toContain('BASIC_EMOJIS');
    expect(chatWindow).not.toContain('connect-im-emoji-button');
    expect(composerSource).toContain('composer-emoji-row');
    expect(composerSource).toContain('media.transcribeSpeech');
    expect(attachment).toContain('ensureVariantPreview');
    expect(attachment).toContain('resolveAttachmentUrl');
    expect(messageItem).toContain('ConnectVoiceMessage');
    expect(messageItem).toContain("'video'");
    expect(messageItem).toContain("'voice'");
  });

  it('输入区复用数字员工 Composer（connect 模式）：默认两行、右侧语音输入 + 发送、左侧其它按钮', () => {
    // 不再另写一套 textarea 输入区；底部发送区整块由 Composer 渲染。
    expect(chatWindow).toContain("import Composer from '../chats/Composer.svelte'");
    expect(chatWindow).toContain('connect={composerAdapter}');
    expect(chatWindow).toContain('{#snippet leadingTools()}');
    expect(chatWindow).not.toContain('<textarea');
    // Composer 的 connect 模式：默认两行布局（stacked 恒真）；右侧语音输入 + 发送；左侧附件 + 宿主附加按钮。
    expect(composerSource).toContain('const connectMode = $derived(');
    expect(composerSource).toContain(
      'const stacked = $derived(connectMode || multiline || pendingUploads.length > 0);',
    );
    expect(composerSource).toContain('{#if connectMode}{@render leadingTools?.()}{/if}');
    expect(composerSource).toContain('data-testid="connect-im-voice-input-button"');
    expect(composerSource).toContain('data-testid="connect-im-send"');
    expect(composerSource).toContain('sendConnectText');
    expect(composerSource).toContain('sendConnectFiles');
  });

  it('Connect 发送竞态防护（M3）：固定目标会话、失败回填不串会话、附件在途拦 Enter', () => {
    // 适配器记录发起时会话 id 并提供 isCurrent；发送前校验仍是当前会话，事务性读 selectedConversationId。
    expect(chatWindow).toContain(
      'isCurrent: () => connectIm.selectedConversationId === conversationId',
    );
    expect(chatWindow).toContain('assertCurrent();');
    expect(chatWindow).toContain('if (connectIm.selectedConversationId !== conversationId)');
    // 输入坞：发送闸合并 sending / attaching；多文件走批次（切会话即中止）；失败回填校验会话。
    expect(composerSource).toContain(
      'isConnectSendBusy({ sending: connectSending, attaching: connectAttaching })',
    );
    expect(composerSource).toContain('sendConnectAttachmentBatch(files');
    expect(composerSource).toContain('isConnectTargetCurrent(adapter)');
    expect(composerSource).toContain(
      'shouldRestoreConnectDraft(sendConversationId, connect?.conversationId ?? null)',
    );
    expect(composerSource).toContain(
      '(connectMode ? connectSendBusy : injectMode ? injectSending : false)',
    );
    expect(composerSource).toContain('disabled={composerButtons.send.disabled}');
  });

  it('Connect 两路录音互斥（M4 + 异步启动窗口）：发语音状态传给 Composer 禁 Mic，语音输入占用禁用发语音', () => {
    expect(chatWindow).toContain(
      'connectHostVoiceBusy={recording || voiceStarting || recordingBusy}',
    );
    expect(chatWindow).toContain('onConnectVoiceInputBusyChange={setVoiceInputBusy}');
    expect(chatWindow).toContain('starting: voiceStarting');
    expect(chatWindow).toContain('connectVoiceMessageButtonDisabled({');
    expect(chatWindow).toContain('const conversationId = connectIm.selectedConversationId;');
    expect(composerSource).toContain('connectHostVoiceBusy');
    expect(composerSource).toContain('onConnectVoiceInputBusyChange');
    expect(composerSource).toContain('let voiceStarting = $state(false);');
    expect(composerSource).toContain('starting: voiceStarting');
    expect(composerSource).toContain('canStartVoiceInput({');
    expect(composerSource).toContain('connectVoiceInputDisabled({');
    expect(composerSource).toContain(
      'onConnectVoiceInputBusyChange?.(recording !== null || voiceBusy || voiceStarting);',
    );
  });

  it('顶部动作与连接状态已移除；不渲染协作在线条', () => {
    expect(composerSource).toContain(
      '{#if !connectMode && !oneOnOneDm && otherClients.length > 0}',
    );
    for (const removed of [
      'connect-im-self-chat',
      'connect-im-new-direct',
      'connect-im-new-group',
      'connect-im-refresh',
      'connect-im-clear-local',
      'connect-im-clear-confirm-panel',
      'connect-im-new-form',
      'connect-im-direct-self',
    ]) {
      expect(view, removed).not.toContain(removed);
    }
    expect(view).not.toContain('headerActions');
    expect(view).not.toContain('NewConversationForm');
    expect(view).not.toContain('clearLocal');
    expect(view).not.toContain('openSelfChat');
    expect(view).not.toContain('UserProfileLookup');
    expect(view).not.toContain('confirmClear');
    expect(chatWindow).not.toContain('headerActions');
    expect(chatWindow).not.toContain('connect-im-realtime-status');
    expect(chatWindow).not.toContain('realtimeLabel');
    expect(chatWindow).not.toContain('realtimeConnected');
    expect(chatWindow).not.toContain('realtimePolling');
  });

  it('消息容器与数字员工对话对齐、输入区上方无分割线、气泡复用 uiConfig', () => {
    // 消息列表容器：滚动条槽 / 滚动锚定 / 内缩与数字员工 MessageList 同款。
    expect(chatWindow).toContain('chat-column-width mx-auto flex w-full min-w-0 flex-col');
    expect(chatWindow).toContain(
      'scrollbar-gutter: stable; overflow-anchor: none; padding-inline-end: calc(1rem - var(--chat-scrollbar-width));',
    );
    // 输入区上方不再有分割线（footer 无 border-t）。
    const composerIdx = chatWindow.indexOf('data-testid="connect-im-composer"');
    expect(composerIdx).toBeGreaterThan(-1);
    const footerTag = chatWindow.slice(chatWindow.lastIndexOf('<footer', composerIdx), composerIdx);
    expect(footerTag).not.toContain('border-t');
    // 消息气泡：与数字员工对话同源（uiConfig.messageBubble + messageBubbleStyle），列宽 chat-flow-width。
    expect(messageItem).toContain("import { messageBubbleStyle, uiConfig } from '$lib/uiConfig';");
    expect(messageItem).toContain('messageBubbleStyle(metrics, merge, own ?');
    expect(messageItem).toContain("'chat-flow-width'");
    expect(messageItem).toContain('max-w-[calc(100%-48px)]');
    expect(messageItem).toContain('bg-primary text-primary-foreground');
    expect(messageItem).toContain('bg-muted text-foreground');
    expect(messageItem).toContain("own ? 'text-primary-foreground/70' : 'text-muted-foreground'");
    expect(messageItem).not.toContain('rounded-2xl');
    expect(messageItem).not.toContain('border-primary/20');
    expect(chatWindow).toContain('merge = {');
    // 已撤回的文本消息不参与连排（与数字员工 MessageList 口径一致）。
    expect(chatWindow).toContain(
      "if (message.messageType !== 'text' || message.recalledAt !== null) return null;",
    );
  });

  it('右上角「+」建群 / 拉人：按钮、选择真人对话框与处理接线齐全', () => {
    expect(chatWindow).toContain('ConnectAddMembersDialog');
    expect(chatWindow).toContain('addMembersModeFor(');
    expect(chatWindow).toContain('addMembersExcludeIds(');
    expect(chatWindow).toContain('data-testid="connect-im-add-members-button"');
    expect(chatWindow).toContain('connectIm.createGroup(defaultGroupTitle(names), memberIds)');
    expect(chatWindow).toContain('connectIm.addGroupMembers(');
    expect(chatWindow).toContain('peer.userId,');
    expect(chatWindow).toContain('defaultGroupTitle');
    expect(addDialog).toContain('ConnectUserSearch');
    expect(addDialog).toContain('excludeUserIds');
    expect(addDialog).toContain('role="dialog"');
    expect(addDialog).toContain('registerConnectOverlayEscape');
    expect(addDialog).toContain('connectIm.memberPickHint');
    for (const id of [
      'connect-im-add-members-dialog',
      'connect-im-add-members-backdrop',
      'connect-im-add-members-hint',
      'connect-im-add-members-close',
      'connect-im-add-members-confirm',
      'connect-im-add-members-selected',
      'connect-im-add-members-selected-item',
      'connect-im-add-members-selected-remove',
      'connect-im-add-members-unavailable',
    ]) {
      expect(addDialog, id).toContain(`data-testid="${id}"`);
    }
    expect(addDialog).toContain('testidPrefix="connect-im-add-members-search"');
    expect(addDialog).toContain("mode === 'create-group'");
    // 遮罩不可 Tab 聚焦 / 对读屏隐藏；头部关闭按钮在提交在途时禁用。
    // 按标签名边界定位所属开标签（避免 `<button-foo` / 同名子串误匹配）。
    const openingTagBefore = (source: string, testId: string, tag: string): string => {
      const markerIndex = source.indexOf(testId);
      expect(markerIndex).toBeGreaterThanOrEqual(0);
      const pattern = new RegExp(`<${tag}(?=[\\s>])`, 'g');
      let start = -1;
      for (let match = pattern.exec(source); match !== null; match = pattern.exec(source)) {
        if (match.index > markerIndex) break;
        start = match.index;
      }
      expect(start).toBeGreaterThanOrEqual(0);
      return source.slice(start, markerIndex);
    };
    const backdropBlock = openingTagBefore(
      addDialog,
      'data-testid="connect-im-add-members-backdrop"',
      'button',
    );
    expect(backdropBlock).toContain('tabindex="-1"');
    expect(backdropBlock).toContain('aria-hidden="true"');
    expect(backdropBlock).toContain('if (!submitting) onclose()');
    const closeBlock = openingTagBefore(
      addDialog,
      'data-testid="connect-im-add-members-close"',
      'Button',
    );
    expect(closeBlock).toContain('disabled={submitting}');
    expect(closeBlock).toContain('if (!submitting) onclose()');
  });

  it('会话列表、聊天窗口、发送/重试/撤回/附件/占位渲染所需元素齐全', () => {
    for (const id of [
      'connect-im-view',
      'connect-im-loading',
      'connect-im-unauthenticated',
      'connect-im-error',
      'connect-im-go-settings',
      'connect-im-retry-init',
    ]) {
      expect(view, id).toContain(`data-testid="${id}"`);
    }
    // 主体不再有自己的左侧会话列表栏：真人会话条目统一在应用左栏。
    expect(view).not.toContain('connect-im-conversation-list');
    expect(view).not.toContain('connect-im-conversations');
    expect(view).not.toContain('data-testid="connect-im-conversation"');
    expect(view).not.toContain('data-testid="connect-im-preview"');
    expect(view).not.toContain('data-testid="connect-im-unread"');
    for (const id of [
      'connect-im-chat',
      'connect-im-chat-header',
      'connect-im-chat-title',
      'connect-im-add-members-button',
      'connect-im-offline-banner',
      'connect-im-reconnecting-banner',
      'connect-im-sync-error',
      'connect-im-pending-banner',
      'connect-im-messages',
      'connect-im-load-older',
      'connect-im-return-latest',
      'connect-im-composer',
      'connect-im-empty-chat',
      'connect-im-voice-send-button',
      'connect-im-recording-bar',
      'connect-im-recording-cancel',
      'connect-im-recording-stop',
      'connect-im-group-manage-button',
    ]) {
      expect(chatWindow, id).toContain(`data-testid="${id}"`);
    }
    // 输入框 / 附件 / 语音输入 / 发送按钮由复用的 Composer（connect 模式）渲染。
    for (const id of [
      'composer-attach',
      'composer-file-input',
      'composer-plus-menu',
      'composer-pick-file',
      'composer-emoji-row',
      'composer-emoji-more',
      'composer-emoji-picker',
      'connect-im-voice-input-button',
      'connect-im-send',
    ]) {
      expect(composerSource + composerEmojiPickerSource, id).toContain(`data-testid="${id}"`);
    }
    expect(composerSource).toContain("'data-testid': 'composer-input'");
    for (const suffix of [
      '-input',
      '-hint',
      '-searching',
      '-error',
      '-retry',
      '-empty',
      '-results',
      '-item',
      '-load-more',
    ]) {
      expect(userSearch, suffix).toContain('${testidPrefix}' + suffix);
    }
    for (const id of [
      'connect-im-group-panel',
      'connect-im-group-close',
      'connect-im-group-info-title',
      'connect-im-group-info-announcement',
      'connect-im-group-info-save',
      'connect-im-group-members',
      'connect-im-group-member',
      'connect-im-group-member-role',
      'connect-im-group-member-role-toggle',
      'connect-im-group-member-transfer',
      'connect-im-group-member-remove',
      'connect-im-group-invite-submit',
      'connect-im-group-confirm',
      'connect-im-group-confirm-cancel',
      'connect-im-group-confirm-submit',
      'connect-im-group-leave',
    ]) {
      expect(groupPanel, id).toContain(`data-testid="${id}"`);
    }
    expect(groupPanel).toContain('testidPrefix="connect-im-group-invite-search"');
    for (const id of [
      'connect-im-message',
      'connect-im-system-message',
      'connect-im-unknown-message',
      'connect-im-recalled',
      'connect-im-message-status',
      'connect-im-message-failed',
      'connect-im-retry',
      'connect-im-recall',
      'connect-im-message-read',
    ]) {
      expect(messageItem, id).toContain(`data-testid="${id}"`);
    }
    for (const id of [
      'connect-im-image-preview',
      'connect-im-image-placeholder',
      'connect-im-image-loading',
      'connect-im-file-attachment',
      'connect-im-file-download',
      'connect-im-file-open',
      'connect-im-attachment-error',
      'connect-im-attachment-retry',
      'connect-im-video-attachment',
      'connect-im-video-loading',
      'connect-im-video-player',
      'connect-im-video-thumb',
      'connect-im-video-expired',
      'connect-im-video-expired-hint',
      'connect-im-image-expired',
      'connect-im-image-thumb',
      'connect-im-image-lightbox',
      'connect-im-image-view-original',
      'connect-im-image-expired-hint',
    ]) {
      expect(attachment, id).toContain(`data-testid="${id}"`);
    }
    for (const id of [
      'connect-im-voice-message',
      'connect-im-voice-play',
      'connect-im-voice-duration',
      'connect-im-voice-transcript',
      'connect-im-voice-error',
    ]) {
      expect(voiceMessage, id).toContain(`data-testid="${id}"`);
    }
  });

  it('阶段 C：用户搜索开聊与群管理 UI 接线齐全', () => {
    expect(state).toContain('searchImUsers');
    expect(state).toContain('updateConversation');
    expect(state).toContain('addConversationMembers');
    expect(state).toContain('removeConversationMember');
    expect(state).toContain('updateConversationMemberRole');
    expect(state).toContain('leaveConversation');
    expect(state).toContain('getOrCreateSelfConversation');
    expect(state).toContain('openSelfConversation');
    expect(state).toContain('selfConversationAvailable');
    // 搜索跳转游离窗口：同步不覆盖窗口，提供「回到最新消息」入口与游离态向前补页。
    expect(state).toContain('jumpWindowSeq');
    expect(state).toContain('preserveJumpWindow');
    expect(state).toContain('returnToLatest');
    expect(chatWindow).toContain('connectIm.messagesDetached');
    expect(chatWindow).toContain('connectIm.returnToLatest()');
    // 滚底键纳入游离态（末条不变也能在「回到最新」后滚到底）；加载中不滚底；非有限 / 非正 seq 入口即拦截。
    expect(chatWindow).toContain('connectChatBottomKey(');
    expect(chatWindow).toContain('if (connectIm.loadingMessages) return;');
    expect(state).toContain('!Number.isFinite(seq)');
    expect(state).toContain('seq < 1');
    // 自我会话入口在通讯录 / 全局搜索，不再在聊天头栏。
    expect(view).not.toContain('connect-im-self-chat');
    expect(view).not.toContain('connect-im-direct-self');
    expect(state).not.toContain('getUserProfile');
    expect(state).not.toContain('userProfileAvailable');
    expect(state).not.toContain('clearLocalData');
    expect(groupPanel).toContain('ConnectUserSearch');
    expect(view).not.toContain('ConnectUserSearch');
    expect(view).not.toContain('NewConversationForm');
    expect(view).not.toContain('connect-im-direct-user-search');
    expect(view).not.toContain('connect-im-group-member-search');
    expect(userSearch).toContain('UserSearchController');
    expect(userSearch).toContain('connectIm.searchUsers');
    expect(userSearch).toContain('controller.loadMore');
    expect(userSearch).toContain('controller.retry');
    expect(userSearch).toContain('preventSearchSubmitOnEnter');
    expect(userSearchState).toContain('USER_SEARCH_DEBOUNCE_MS');
    expect(userSearchState).not.toContain('UserProfileLookup');
    expect(chatWindow).toContain('ConnectGroupPanel');
    expect(chatWindow).toContain('connect-im-group-manage-button');
    expect(chatWindow).toContain('groupManagementAvailable');
    expect(chatWindow).toContain('connect-im-group-manage-unavailable');
    expect(chatWindow).toContain('groupManageUnavailableRestart');
    expect(chatWindow).toContain('refreshConversationDetail');
    expect(groupPanel).toContain('groupPermissions');
    expect(groupPanel).toContain('GroupPanelController');
    expect(groupPanel).toContain('role="dialog"');
    expect(groupPanel).toContain('registerConnectGroupPanelEscape');
    expect(groupPanel).not.toContain('registerEscapeLayer');
    expect(groupPanel).toContain('connect-im-group-invite-unavailable');
    expect(attachment).toContain('registerConnectLightboxEscape');
    expect(attachment).not.toContain('registerEscapeLayer');
    expect(escapeLayers).toContain('registerEscapeLayer');
    expect(escapeLayers).toContain('ESCAPE_PRIORITY.overlay');
    expect(escapeLayers).toContain('ESCAPE_PRIORITY.lightbox');
    expect(groupPanel).toContain('connectIm.updateGroupInfo');
    expect(groupPanel).toContain('connectIm.addGroupMembers');
    expect(groupPanel).toContain('connectIm.removeGroupMember');
    expect(groupPanel).toContain('connectIm.setMemberRole');
    expect(groupPanel).toContain('connectIm.transferGroupOwner');
    expect(groupPanel).toContain('connectIm.leaveGroup');
    expect(groupPanelState).toContain('actions.updateGroupInfo');
    expect(groupPanelState).toContain('actions.addGroupMembers');
    expect(groupPanelState).toContain('actions.removeGroupMember');
    expect(groupPanelState).toContain('actions.setMemberRole');
    expect(groupPanelState).toContain('actions.transferGroupOwner');
    expect(groupPanelState).toContain('actions.leaveGroup');
  });

  it('图片灯箱背板对读屏隐藏，不与关闭按钮重名；关闭按钮保留可访问名', () => {
    const backdropIndex = attachment.indexOf('data-testid="connect-im-image-lightbox-backdrop"');
    expect(backdropIndex).toBeGreaterThan(-1);
    const backdropTag = attachment.slice(
      attachment.lastIndexOf('<button', backdropIndex),
      attachment.indexOf('>', backdropIndex),
    );
    expect(backdropTag).toContain('aria-hidden="true"');
    expect(backdropTag).not.toContain('aria-label');
    const closeIndex = attachment.indexOf('data-testid="connect-im-image-lightbox-close"');
    const closeTag = attachment.slice(
      attachment.lastIndexOf('<button', closeIndex),
      attachment.indexOf('>', closeIndex),
    );
    expect(closeTag).toContain("t('connectIm.closePreview')");
  });

  it('群成员列表 testid 不重复，新建表单手动输入已移除', () => {
    expect(groupPanel).toContain('data-testid="connect-im-group-members"');
    expect(groupPanel).not.toContain('data-testid="connect-im-group-manual-members"');
    expect(view).not.toContain('connect-im-group-manual-members');
    expect(view).not.toContain('connect-im-group-members');
  });

  it('阶段 B 复审修复：媒体代理协议 URL、blob 语音与本轮 UI 修正的接线守卫', () => {
    expect(state).toContain('isSupportedAttachmentFile');
    expect(state).toContain('readLocalMediaBlobUrl');
    expect(state).not.toContain('readLocalMediaDataUrl');
    expect(voiceMessage).toContain('resolvePlaybackKind');
    expect(voiceMessage).toContain('URL.revokeObjectURL');
    expect(voiceMessage).not.toContain('data:${');
    expect(attachment).toContain('resolvePlaybackKind');
    expect(attachment).toContain('resolveConnectVideoStage');
    expect(attachment).not.toContain('data-testid="connect-im-video-play"');
    expect(attachment).not.toMatch(/\bautoplay\b/);
    expect(attachment).toContain('void startPlayback();');
    expect(attachment).toContain('lightboxEl');
    expect(attachment).toContain('bind:this={lightboxEl}');
    expect(attachment).toContain('connect-im-image-preview-error');
    expect(attachment).toContain('connect-im-image-preview-retry');
    const indexHtml = readFileSync(new URL('../../../../index.html', import.meta.url), 'utf8');
    expect(indexHtml).toContain("media-src 'self' blob: kepcup-chat:");
    expect(indexHtml).toContain("img-src 'self' data: blob:");
    expect(indexHtml).toContain('kepcup-chat:');
    expect(indexHtml).not.toMatch(/media-src[^;]*https:/);
  });

  it('组件用到的文案 key 在 zh-CN / en-US 都存在', () => {
    const keys = new Set<string>();
    for (const source of [
      view,
      chatWindow,
      messageItem,
      attachment,
      state,
      voiceMessage,
      userSearch,
      userSearchState,
      groupPanel,
      groupPanelState,
      addDialog,
    ]) {
      for (const match of source.matchAll(/\bt\('([^']+)'/g)) {
        if (match[1] !== undefined) keys.add(match[1]);
      }
    }
    expect(keys.size).toBeGreaterThan(0);
    for (const key of keys) {
      expect(zhCN, `zh-CN missing ${key}`).toHaveProperty(key);
      expect(enUS, `en-US missing ${key}`).toHaveProperty(key);
    }
  });
});
