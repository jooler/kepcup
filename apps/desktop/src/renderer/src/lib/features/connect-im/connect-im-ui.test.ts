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
// 消息气泡外壳 + Markdown 正文：数字员工对话与 Connect 真人对话共用。
const textBubbleSource = readFileSync(
  new URL('../chats/MessageTextBubble.svelte', import.meta.url),
  'utf8',
);
const rightPanel = read('ConnectRightPanel.svelte');
const contactPanel = read('ConnectContactPanel.svelte');

/**
 * 从 `{#if …}` 起始取出完整分支（按嵌套 `{#if}` / `{/if}` 配平），避免
 * `indexOf('{/if}')` 遇到嵌套分支时切错边界。
 */
function extractIfBranch(source: string, startToken: string): string {
  const start = source.indexOf(startToken);
  expect(start, startToken).toBeGreaterThan(-1);
  const token = /\{#if\b|\{:else[^}]*\}|\{\/if\}/g;
  token.lastIndex = start;
  let depth = 0;
  let match: RegExpExecArray | null;
  while ((match = token.exec(source)) !== null) {
    const text = match[0];
    if (text.startsWith('{#if')) {
      depth += 1;
    } else if (text === '{/if}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, token.lastIndex);
    }
  }
  throw new Error(`未闭合的分支：${startToken}`);
}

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

  it('输入区复用数字员工 Composer（connect 模式）：标准两态布局，单行 / 沉底按内容切换，两侧按钮都渲染且不重复', () => {
    // 不再另写一套 textarea 输入区；底部发送区整块由 Composer 渲染。
    expect(chatWindow).toContain("import Composer from '../chats/Composer.svelte'");
    expect(chatWindow).toContain('connect={composerAdapter}');
    expect(chatWindow).toContain('{#snippet leadingTools()}');
    expect(chatWindow).not.toContain('<textarea');
    // Composer 的 connect 模式：与数字员工对话同一条 stacked 判定（不再恒真），
    // 内容换行才沉底；measureMultiline 不再对 connect 短路（单行↔沉底按内容自动切换）。
    expect(composerSource).toContain('const connectMode = $derived(');
    expect(composerSource).toContain(
      'const stacked = $derived(multiline || pendingUploads.length > 0);',
    );
    expect(composerSource).not.toContain('connectMode || multiline');
    expect(composerSource).not.toContain('stacked = $derived(connectMode');
    const measureStart = composerSource.indexOf('function measureMultiline(): void {');
    expect(measureStart).toBeGreaterThan(-1);
    const measureEnd = composerSource.indexOf('\n  }', measureStart);
    expect(measureEnd).toBeGreaterThan(measureStart);
    expect(composerSource.slice(measureStart, measureEnd)).not.toContain('connectMode');
    // 左侧工具组只有附件键；宿主经 leadingTools 传入的发语音键在右侧组最前，
    // 单行 / 沉底两种布局经两个互斥分支各渲染一次同一份 snippet。
    const leftToolsSnippetStart = composerSource.indexOf('{#snippet leftTools()}');
    expect(leftToolsSnippetStart).toBeGreaterThan(-1);
    const leftToolsSnippetEnd = composerSource.indexOf('{/snippet}', leftToolsSnippetStart);
    const leftToolsSnippet = composerSource.slice(leftToolsSnippetStart, leftToolsSnippetEnd);
    expect(leftToolsSnippet).toContain('{@render attachButton()}');
    expect(leftToolsSnippet).not.toContain('leadingTools');
    // 附件键与 leadingTools 只经 snippet 渲染一次（不会在单行 / 沉底两边各写一遍）。
    expect(composerSource.split('{@render attachButton()}').length - 1).toBe(1);
    expect(composerSource.split('{@render leadingTools?.()}').length - 1).toBe(1);
    expect(composerSource.split('{@render leftTools()}').length - 1).toBe(2);
    const singleBranchStart = composerSource.indexOf('{#if !stacked}');
    expect(singleBranchStart).toBeGreaterThan(-1);
    const singleBranch = extractIfBranch(composerSource, '{#if !stacked}');
    const singleBranchEnd = singleBranchStart + singleBranch.length;
    expect(singleBranch).toContain('{@render leftTools()}');
    // 切片内不能有多余的 {#if}（花括号配平切出来的才是单个分支）。
    expect(singleBranch.match(/\{#if\b/g)?.length).toBe(1);
    const stackedBranchStart = composerSource.indexOf('{#if stacked}', singleBranchEnd);
    expect(stackedBranchStart).toBeGreaterThan(singleBranchEnd);
    const stackedBranch = extractIfBranch(composerSource, '{#if stacked}');
    const stackedBranchEnd = stackedBranchStart + stackedBranch.length;
    expect(stackedBranch).toContain('{@render leftTools()}');
    expect(stackedBranch.match(/\{#if\b/g)?.length).toBe(1);
    // 单行时左侧工具组在输入框之前；右侧（宿主发语音键 / 语音对话入口 / 语音输入 /
    // 录音胶囊 / 发送）在输入框之后、两态共用同一份标准右侧渲染（没有 connect 专属
    // 分支，各 testid 的 connect 变体只在三元里出现一次）。
    const editorHostIdx = composerSource.indexOf('bind:this={editorHostEl}');
    expect(singleBranchEnd).toBeLessThan(editorHostIdx);
    expect(composerSource.indexOf("'connect-im-voice-input-button'")).toBeGreaterThan(
      stackedBranchEnd,
    );
    // leadingTools（发语音）渲染在右侧组最前：输入区之后、语音对话入口 / 语音输入键 / 发送键之前。
    const leadingToolsRenderIdx = composerSource.indexOf('{@render leadingTools?.()}');
    const voiceModeEntryRenderIdx = composerSource.indexOf('{@render voiceModeEntry()}');
    const sendButtonRenderIdx = composerSource.indexOf('{@render sendButton()}');
    expect(leadingToolsRenderIdx).toBeGreaterThan(editorHostIdx);
    expect(leadingToolsRenderIdx).toBeLessThan(voiceModeEntryRenderIdx);
    expect(voiceModeEntryRenderIdx).toBeLessThan(sendButtonRenderIdx);
    // 「发语音」键与 Composer 语音对话入口同款（Speech 幽灵描边圆，不再用 AudioLines）。
    expect(chatWindow).not.toContain('<AudioLines');
    expect(chatWindow).toContain('<Speech class="size-4" aria-hidden="true" />');
    expect(chatWindow).toContain(
      "'size-8 shrink-0 rounded-full border-border text-muted-foreground hover:text-foreground'",
    );
    expect(composerSource.split("'connect-im-voice-input-button'").length - 1).toBe(1);
    expect(composerSource.split("'connect-im-voice-recording'").length - 1).toBe(1);
    expect(composerSource.split("'connect-im-send'").length - 1).toBe(1);
    // 右侧走数字员工对话同一份标准渲染（发送键经 sendButton snippet，只有一个）。
    expect(composerSource.split('{@render sendButton()}').length - 1).toBe(1);
    expect(composerSource.split('{@render voiceModeEntry()}').length - 1).toBe(1);
    // 三处 data-testid 的 connectMode 三元保持完整（connect / 非 connect 两支都在）。
    const normalizedComposer = composerSource.replace(/\s+/g, ' ');
    expect(normalizedComposer).toContain(
      "data-testid={connectMode ? 'connect-im-voice-input-button' : 'composer-voice-start'}",
    );
    expect(normalizedComposer).toContain(
      "data-testid={connectMode ? 'connect-im-voice-recording' : 'composer-recording'}",
    );
    expect(normalizedComposer).toContain(
      "data-testid={connectMode ? 'connect-im-send' : 'composer-send'}",
    );
    // 语音键禁用态有视觉反馈（裸 button 不再经 Button 基类拿 disabled 样式）。
    expect(normalizedComposer).toContain(
      "rounded-full transition-opacity hover:opacity-90 disabled:pointer-events-none disabled:cursor-default disabled:opacity-50 {botAccentPaint ? '' : 'bg-foreground text-background'}",
    );
    // connect 发送在途占住发送键位：hasContent 计入 connectSendBusy、发送键条件兜底
    // （录音中 rightAction 让位给胶囊时也不会把在途转圈挤掉）。
    expect(composerSource).toContain('hasContent: hasContent || (connectMode && connectSendBusy)');
    expect(composerSource).toContain('{#if connectMode && connectSendBusy}');
    expect(normalizedComposer).toContain(
      "{#if composerButtons.send.visible && (hasContent || rightAction === 'send' || (connectMode && connectSendBusy))}",
    );
    // 发送键 tooltip 回落到通用文案（connectIm.send 死 key 已删）。
    expect(normalizedComposer).toContain("title={composerButtons.send.hint ?? t('composer.send')}");
    expect(composerSource).not.toContain("t('connectIm.send')");
    expect('connectIm.send' in zhCN).toBe(false);
    expect('connectIm.send' in enUS).toBe(false);
    expect(composerSource).not.toContain('<Mic');
    expect(composerSource).toContain("connectMode ? 'connect-im-send' : 'composer-send'");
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

  it('Connect 两路录音互斥（M4 + 异步启动窗口）：发语音状态传给 Composer 禁用语音输入键，语音输入占用禁用发语音', () => {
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

  it('消息容器与数字员工对话对齐、输入区上方无分割线、气泡复用共用组件', () => {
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
    // 消息组件复用：气泡外壳 + Markdown 正文走与数字员工对话共用的 MessageTextBubble
    // （MessageBody 同样使用它），不再自绘气泡 / 纯文本 <p>。
    expect(messageItem).toContain(
      "import MessageTextBubble from '../chats/MessageTextBubble.svelte'",
    );
    expect(messageItem).toContain(
      "import { composerTextToMarkdown } from '../chats/user-markdown'",
    );
    expect(messageItem).toContain('<MessageTextBubble');
    expect(messageItem).toContain('composerTextToMarkdown(message.body, [])');
    expect(messageItem).toContain('tableFullscreen="app"');
    // 文本气泡保留旧 testid（connect-im-message-text），避免定位断言漂移。
    expect(messageItem.match(/testId="connect-im-message-text"/g)?.length).toBe(2);
    expect(messageItem).not.toContain("from '$lib/uiConfig'");
    expect(messageItem).not.toContain('messageBubbleStyle(');
    expect(messageItem).not.toContain('whitespace-pre-wrap');
    // 共用的 MessageTextBubble：uiConfig.messageBubble + messageBubbleStyle，用户 / 对方气泡。
    expect(textBubbleSource).toContain(
      "import { messageBubbleStyle, uiConfig } from '$lib/uiConfig'",
    );
    expect(textBubbleSource).toContain('messageBubbleStyle(uiConfig.messageBubble.user, merge,');
    expect(textBubbleSource).toContain('messageBubbleStyle(uiConfig.messageBubble.bot, merge,');
    expect(textBubbleSource).toContain('bg-primary text-primary-foreground');
    expect(textBubbleSource).toContain('data-user-markdown');
    expect(textBubbleSource).toContain("import Markdown from './Markdown.svelte'");
    expect(textBubbleSource).toContain('lazyMarkdown.start()');
    // 数字员工对话（MessageBody）也用同一个组件（单一事实来源，不各自一套）。
    const messageBody = readFileSync(
      new URL('../chats/MessageBody.svelte', import.meta.url),
      'utf8',
    );
    expect(messageBody).toContain("import MessageTextBubble from './MessageTextBubble.svelte'");
    expect(messageBody).toContain('<MessageTextBubble');
    expect(messageBody).not.toContain('<Markdown');
    // 行布局与数字员工对话同构：gap-2、chat-flow-width、手机形态 max-w-[calc(100%-48px)]。
    // 双方头像复用 MemberAvatar（己方右侧 / 对方左侧，单聊与群聊都显示）。
    expect(messageItem).toContain('flex w-full gap-2');
    // 行容器补回 py-0.5（与 ChatMessageRow 外层同款），消息之间保留 4px 间距
    // （去掉时间行后不能变成 0 间距）。
    expect(messageItem).toContain("'flex w-full gap-2 py-0.5'");
    expect(messageItem).toContain("'chat-flow-width'");
    expect(messageItem).toContain('max-w-[calc(100%-48px)]');
    expect(messageItem).toContain("import MemberAvatar from '../team/MemberAvatar.svelte'");
    expect(messageItem).toContain('<MemberAvatar');
    // 附件在气泡上方（与数字员工对话 MessageAttachments 同位），不再塞进气泡里。
    expect(messageItem).toContain('data-testid="connect-im-attachments"');
    expect(messageItem).not.toContain('rounded-2xl');
    expect(messageItem).not.toContain('border-primary/20');
    // 已撤回 / 未知类型与数字员工对话一样用灰色斜体小字（text-muted-foreground italic）。
    expect(messageItem).toContain('text-xs text-muted-foreground italic');
    expect(chatWindow).toContain('merge = {');
    // 已撤回的文本消息不参与连排（与数字员工 MessageList 口径一致）。
    expect(chatWindow).toContain(
      "if (message.messageType !== 'text' || message.recalledAt !== null) return null;",
    );
  });

  it('真人对话消息不显示时间，双方消息都显示头像', () => {
    // 时间：不再渲染消息时间（formatClock / visibleAt 已移除），状态行只保留 Connect 特有状态。
    expect(messageItem).not.toContain('formatClock');
    expect(messageItem).not.toContain('visibleAt');
    expect(messageItem).not.toContain('createdAtServer ?? message.createdAtClient');
    for (const id of [
      'connect-im-message-status',
      'connect-im-message-failed',
      'connect-im-message-read',
      'connect-im-recall',
    ]) {
      expect(messageItem, id).toContain(`data-testid="${id}"`);
    }
    // 头像：不再限定 `showSender && !own`（仅群聊对方）——自己 / 对方两侧都渲染 MemberAvatar，
    // 己方走账号资料（回落成员快照），对方走联系人资料（回落会话成员快照）。
    expect(messageItem).toContain(
      "testId={own ? 'connect-im-self-avatar' : 'connect-im-sender-avatar'}",
    );
    // 头像在消息行外层无条件渲染（不再挂在 `showSender && !own` 分支里）。
    expect(messageItem.indexOf('<MemberAvatar')).toBeLessThan(
      messageItem.indexOf('{#if showSender && !own && !merge.above}'),
    );
    expect(messageItem).toContain(
      "import { connectContacts } from '../contacts/connect-contacts.svelte'",
    );
    expect(messageItem).toContain('connectContacts.contactOf(message.senderUserId)');
    expect(messageItem).toContain('connectIm.account?.avatarUrl');
    expect(messageItem).toContain('selfMember?.avatarUrl');
    expect(messageItem).toContain('contactAvatarUrl(peerContact, senderMember?.avatarUrl ?? null)');
    // 群聊发送者名仍只在对方消息上方显示（showSender && !own，连排后续条不重复）。
    expect(messageItem).toContain('{#if showSender && !own && !merge.above}');
    // 连排（merge.above）不重复渲染头像，给等宽占位与首条对齐（与 ChatMessageRow 一致）。
    expect(messageItem).toContain('{#if merge.above}');
    expect(messageItem).toContain('mt-0.5 size-7 shrink-0');
  });

  it('顶栏拖拽 + 真人名称药丸：app-drag、按钮 no-drag、药丸开合右栏', () => {
    // 顶部工具栏挂 app-drag（整条可拖窗口），交互元素 app-no-drag 不吞点击。
    expect(chatWindow).toMatch(/<header[^>]*class="app-drag /);
    expect(chatWindow).toContain('data-testid="connect-im-chat-header"');
    expect(chatWindow).toContain('app-no-drag flex shrink-0 items-center gap-1');
    // 1:1 / 自我会话显示真人名称药丸（与 ChatView dm-header 同款 Button 样式）：
    // 对端 / 自己头像 + 显示名（1:1 优先备注名），点击 toggleRightPanel。
    expect(chatWindow).toContain('data-testid="connect-im-contact-pill"');
    expect(chatWindow).toContain('shell.toggleRightPanel()');
    expect(chatWindow).toContain('aria-expanded={!panelCollapsed}');
    expect(chatWindow).toContain('showContactPill');
    expect(chatWindow).toContain('pillContact');
    expect(chatWindow).toContain('contactAvatarUrl(pillContact, directPeer?.avatarUrl ?? null)');
    expect(chatWindow).toContain('connectContacts.contactOf(');
    expect(chatWindow).toContain('MemberAvatar');
    // 群聊 / 官方 / 无会话仍显示标题文字（不变更原有群聊入口）。
    expect(chatWindow).toContain("{t('connectIm.title')}");
    // 药丸内标题沿用原 testid，避免现有定位失效。
    expect(chatWindow).toContain('data-testid="connect-im-chat-title"');
    // 1:1 对端解析走共用程度函数。
    expect(chatWindow).toContain('directPeerOf(');
  });

  it('真人对话右栏：与数字员工对话同一套并排 / 抽屉 / 宽度持久化，内容按会话类型分派', () => {
    // ConnectImView 承载右栏布局（与 ChatsArea 同一套 pane 机制，状态共用 shell.rightPanelCollapsed）。
    expect(view).toContain("import ConnectRightPanel from './ConnectRightPanel.svelte'");
    expect(view).toContain('<Resizable.PaneGroup');
    expect(view).toContain('<Resizable.Handle');
    expect(view).toContain('shell.rightPanelCollapsed');
    expect(view).toContain('sidebarLayout.panelAsDrawer');
    expect(view).toContain('loadRightPanelSize(');
    expect(view).toContain('saveRightPanelSize(');
    expect(view).toContain('wideRightPanelDefaultResizePercent(');
    expect(view).toContain('WIDE_RIGHT_PANEL_MIN_SIZE_PERCENT');
    expect(view).toContain('PANEL_DRAWER_WIDTH');
    expect(view).toContain('registerEscapeLayer');
    expect(view).toContain('data-testid="connect-right-panel-backdrop"');
    // 群聊 / 官方 / 无会话没有右栏内容（群聊沿用聊天窗内的群管理面板）。
    expect(view).toContain('panelSupported');
    expect(view).toContain("conversation.type === 'direct' || conversation.type === 'self'");
    // 右栏外壳：关闭按钮走 shell.rightPanelCollapsed = true（与 RightPanel 同款拖拽区顶栏）。
    expect(rightPanel).toContain('data-testid="connect-right-panel"');
    expect(rightPanel).toContain('data-testid="connect-right-panel-hide"');
    expect(rightPanel).toContain('shell.rightPanelCollapsed = true');
    expect(rightPanel).toContain('<ConnectContactPanel');
    // win/linux 的 caption 三键让位：顶栏挂 wco-inset-end（与 ProjectHeader 同款），
    // 右栏关闭钮在非 mac 移到左侧（与 RightPanel 同款 isMac 分支）。
    expect(chatWindow).toContain('app-drag wco-inset-end flex h-12');
    expect(rightPanel).toContain('IS_MAC_DESKTOP');
    expect(rightPanel).toMatch(/isMac\s*\?\s*'justify-end'\s*:\s*'justify-start'/);
    // 内容：1:1 → 联系人资料与备注编辑（connectContacts.saveMeta，走现有 Connect 通讯录 API）；
    // 自我会话 → 复用设置里的 ConnectAccountPanel（KepCup Connect 账号资料，非 KepCup 个人资料）。
    // 自我会话展示自己在 KepCup Connect 上的账号资料（不是 KepCup 应用的 ProfileSection）。
    expect(contactPanel).not.toContain('ProfileSection');
    expect(contactPanel).toContain(
      "import ConnectAccountPanel from '$lib/features/settings/ConnectAccountPanel.svelte'",
    );
    expect(contactPanel).toContain("conversation.type === 'self'");
    expect(contactPanel).toContain('<ConnectAccountPanel />');
    expect(contactPanel).toContain('connectContacts.saveMeta(');
    expect(contactPanel).toContain('connectContacts.load(');
    expect(contactPanel).toContain('parseContactRemarkInput(');
    expect(contactPanel).toContain('resolveContactTagsDraft(');
    expect(contactPanel).toContain('data-testid="connect-contact-remark-input"');
    expect(contactPanel).toContain('data-testid="connect-contact-tags-input"');
    expect(contactPanel).toContain('data-testid="connect-contact-save"');
    expect(contactPanel).toContain('data-testid="connect-contact-self-profile"');
    // 备注头像（remarkAvatar）：展示优先于公开头像；点头像复用公用 AvatarEditButton（裁切 + 128 KiB 压缩），
    // 保存走 saveRemarkAvatar（PUT 全量替换带 remarkAvatar），可移除（传 null）。
    expect(contactPanel).toContain(
      "import AvatarEditButton from '$lib/avatars/AvatarEditButton.svelte'",
    );
    expect(contactPanel).toContain('<AvatarEditButton');
    expect(contactPanel).not.toContain('AvatarCropper');
    expect(contactPanel).toContain('contactAvatarUrl(contact, peer?.avatarUrl ?? null)');
    expect(contactPanel).toContain('maxBytes={CONTACT_REMARK_AVATAR_MAX_BYTES}');
    expect(contactPanel).toContain('connectContacts.saveRemarkAvatar(id, dataUrl)');
    expect(contactPanel).toContain('connectContacts.saveRemarkAvatar(id, null)');
    expect(contactPanel).toContain('remarkAvatar: contact?.remarkAvatar ?? null');
    expect(contactPanel).toContain('data-testid="connect-contact-remark-avatar-remove"');
    expect(contactPanel).toContain("t('contacts.remarkAvatarHint')");
    // 边界态：未登录显示提示 + 去设置入口；canAct 不成立时不弹残留 lastError。
    expect(contactPanel).toContain('data-testid="connect-contact-unauthenticated"');
    expect(contactPanel).toContain("connectContacts.status === 'unauthenticated'");
    expect(contactPanel).toContain('connectContacts.canAct(id)');
    expect(contactPanel).toContain("shell.openSettings('connect')");
    // 不直连 Connect API（全部走 chat-store IPC / connectContacts）。
    expect(contactPanel).not.toMatch(/fetch\(/);
    expect(rightPanel).not.toMatch(/fetch\(/);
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
    // 输入框 / 附件 / 语音输入 / 发送按钮由复用的 Composer（connect 模式）渲染；
    // connect-im-voice-input-button / connect-im-send 经 connectMode 三元切换 testid。
    for (const id of [
      'composer-attach',
      'composer-file-input',
      'composer-plus-menu',
      'composer-pick-file',
      'composer-emoji-row',
      'composer-emoji-more',
      'composer-emoji-picker',
    ]) {
      expect(composerSource + composerEmojiPickerSource, id).toContain(`data-testid="${id}"`);
    }
    for (const id of [
      'connect-im-voice-input-button',
      'connect-im-voice-recording',
      'connect-im-send',
    ]) {
      expect(composerSource, id).toContain(`'${id}'`);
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

  it('官方会话只读：消息输入组件整块隐藏（不留空占位），发送入口与重试在状态层拒绝', () => {
    expect(chatWindow).toContain(
      "const officialReadOnly = $derived(conversation !== null && conversation.type === 'official')",
    );
    const guardBranch = extractIfBranch(chatWindow, '{#if !officialReadOnly}');
    expect(guardBranch).toContain('data-testid="connect-im-composer"');
    expect(guardBranch).toContain('<Composer');
    expect(guardBranch).toContain('connect-im-voice-send-button');
    expect(guardBranch.match(/<footer/g)?.length).toBe(1);
    // 1:1 / 群聊 / 自我会话仍渲染输入区（分条件只在 official 上隐藏）。
    expect(chatWindow).toContain('{#if !officialReadOnly}');
    expect(state).toContain('#assertConversationWritable');
    expect(state).toContain("if (conversation.type === 'official')");
    expect(state).toContain("t('connectIm.officialReadOnly')");
    // 无法确认可写性（会话找不到）同样 fail-closed 拒绝。
    expect(state).toContain("t('connectIm.errConversationNotFound')");
    // 官方会话的历史失败消息也不显示重试入口（判定在 canRetryMessage 纯函数，单测见 format）。
    expect(messageItem).toContain('canRetryMessage(message, conversation)');
    expect(messageItem).toContain('{#if retryable}');
  });

  it('未登录「去设置登录」在窄屏也能直达 Connect 分区（窄屏不再隐藏 connect）', () => {
    expect(view).toContain("shell.openSettings('connect')");
    expect(contactPanel).toContain("shell.openSettings('connect')");
    const narrowLayoutSource = readFileSync(
      new URL('../shell/narrow-layout.ts', import.meta.url),
      'utf8',
    );
    const hiddenStart = narrowLayoutSource.indexOf('NARROW_HIDDEN_SETTINGS_SECTIONS');
    expect(hiddenStart).toBeGreaterThan(-1);
    const hiddenBlock = narrowLayoutSource.slice(
      hiddenStart,
      narrowLayoutSource.indexOf(']);', hiddenStart),
    );
    expect(hiddenBlock).not.toContain("'connect'");
    expect(hiddenBlock).toContain("'contacts'");
    expect(hiddenBlock).toContain("'profile'");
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
