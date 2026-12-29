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
const newFormState = read('connect-im-new-form.svelte.ts');
const escapeLayers = read('connect-im-escape.ts');
// 输入区复用数字员工对话的 Composer（connect 模式）：相关接线在 Composer.svelte 里。
const composerSource = readFileSync(new URL('../chats/Composer.svelte', import.meta.url), 'utf8');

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
      newFormState,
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
    expect(chatWindow).toContain('BASIC_EMOJIS');
    expect(chatWindow).toContain('composer?.insertText(emoji)');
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
    expect(composerSource).toContain('disabled={readOnly || !hasContent || connectSendBusy}');
  });

  it('Connect 两路录音互斥（M4）：发语音状态传给 Composer 禁 Mic，语音输入占用禁用发语音', () => {
    expect(chatWindow).toContain('connectHostVoiceBusy={recording || recordingBusy}');
    expect(chatWindow).toContain('onConnectVoiceInputBusyChange={setVoiceInputBusy}');
    expect(chatWindow).toContain(
      'canStartVoiceMessage({ recording, recordingBusy, voiceInputBusy })',
    );
    expect(chatWindow).toContain('connectVoiceMessageButtonDisabled({');
    expect(composerSource).toContain('connectHostVoiceBusy');
    expect(composerSource).toContain('onConnectVoiceInputBusyChange');
    expect(composerSource).toContain('canStartVoiceInput({');
    expect(composerSource).toContain('connectVoiceInputDisabled({');
  });

  it('Connect 模式不渲染协作在线条；新建表单与清除确认浮层互斥（S5 / S6）', () => {
    expect(composerSource).toContain(
      '{#if !connectMode && !oneOnOneDm && otherClients.length > 0}',
    );
    expect(view).toContain('function openNewForm(mode:');
    const openNewFormIdx = view.indexOf('function openNewForm(mode:');
    const openNewForm = view.slice(
      openNewFormIdx,
      view.indexOf('function toggleClearConfirm', openNewFormIdx),
    );
    expect(openNewForm).toContain('confirmClear = false;');
    expect(openNewForm).toContain('form.open(mode);');
    const toggleIdx = view.indexOf('function toggleClearConfirm');
    const toggle = view.slice(toggleIdx, view.indexOf('</script>', toggleIdx));
    expect(toggle).toContain('if (next) form.close();');
    expect(toggle).toContain('confirmClear = next;');
    expect(view).toContain("onclick={() => openNewForm('direct')}");
    expect(view).toContain("onclick={() => openNewForm('group')}");
    expect(view).toContain('onclick={toggleClearConfirm}');
  });

  it('会话列表、聊天窗口、发送/重试/撤回/附件/占位渲染所需元素齐全', () => {
    for (const id of [
      'connect-im-view',
      'connect-im-self-chat',
      'connect-im-new-direct',
      'connect-im-new-group',
      'connect-im-direct-self',
      'connect-im-clear-local',
      'connect-im-clear-confirm',
      'connect-im-go-settings',
      'connect-im-new-form',
      'connect-im-direct-manual-toggle',
      'connect-im-direct-user-id',
      'connect-im-group-title',
      'connect-im-group-selected',
      'connect-im-group-manual-toggle',
      'connect-im-group-manual-members',
      'connect-im-create-submit',
      'connect-im-direct-profile',
      'connect-im-direct-profile-loading',
      'connect-im-direct-profile-error',
      'connect-im-search-unavailable',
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
      'connect-im-chat-title',
      'connect-im-realtime-status',
      'connect-im-offline-banner',
      'connect-im-reconnecting-banner',
      'connect-im-sync-error',
      'connect-im-pending-banner',
      'connect-im-messages',
      'connect-im-load-older',
      'connect-im-composer',
      'connect-im-empty-chat',
      'connect-im-emoji-button',
      'connect-im-emoji-panel',
      'connect-im-emoji-item',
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
      'connect-im-voice-input-button',
      'connect-im-send',
    ]) {
      expect(composerSource, id).toContain(`data-testid="${id}"`);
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
    expect(state).toContain('getImUserProfile');
    expect(state).toContain('updateConversation');
    expect(state).toContain('addConversationMembers');
    expect(state).toContain('removeConversationMember');
    expect(state).toContain('updateConversationMemberRole');
    expect(state).toContain('leaveConversation');
    expect(state).toContain('getOrCreateSelfConversation');
    expect(state).toContain('openSelfConversation');
    expect(state).toContain('selfConversationAvailable');
    expect(view).toContain('openSelfChat');
    expect(view).toContain('connectIm.openSelfConversation');
    expect(view).toContain('connect-im-self-chat');
    expect(view).toContain('connect-im-direct-self');
    expect(view).toContain('connectIm.selfUserId');
    // 能力探测为 false（旧 preload）时两处入口都不渲染；点选自己的兜底也先断言能力。
    const gates = view.match(/\{#if connectIm\.selfConversationAvailable\}/g) ?? [];
    expect(gates).toHaveLength(2);
    const firstGate = view.indexOf('{#if connectIm.selfConversationAvailable}');
    const secondGate = view.indexOf('{#if connectIm.selfConversationAvailable}', firstGate + 1);
    const selfButton = view.indexOf('data-testid="connect-im-self-chat"');
    const directSelf = view.indexOf('data-testid="connect-im-direct-self"');
    expect(firstGate).toBeGreaterThan(-1);
    expect(selfButton).toBeGreaterThan(firstGate);
    expect(secondGate).toBeGreaterThan(selfButton);
    expect(directSelf).toBeGreaterThan(secondGate);
    expect(view).toContain('if (!connectIm.selfConversationAvailable)');
    expect(view).toContain("t('connectIm.featureUnavailableRestart')");
    expect(view).toContain('ConnectUserSearch');
    expect(view).toContain('NewConversationForm');
    expect(view).toContain('UserProfileLookup');
    expect(view).toContain('connect-im-direct-user-search');
    expect(view).toContain('connect-im-group-member-search');
    expect(userSearch).toContain('UserSearchController');
    expect(userSearch).toContain('connectIm.searchUsers');
    expect(userSearch).toContain('controller.loadMore');
    expect(userSearch).toContain('controller.retry');
    expect(userSearch).toContain('preventSearchSubmitOnEnter');
    expect(userSearchState).toContain('USER_SEARCH_DEBOUNCE_MS');
    expect(userSearchState).toContain('UserProfileLookup');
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

  it('群成员列表与手动输入 textarea 的 data-testid 不重复', () => {
    expect(groupPanel).toContain('data-testid="connect-im-group-members"');
    expect(groupPanel).not.toContain('data-testid="connect-im-group-manual-members"');
    expect(view).toContain('data-testid="connect-im-group-manual-members"');
    expect(view).not.toContain('data-testid="connect-im-group-members"');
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
      newFormState,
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
