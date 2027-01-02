<script lang="ts">
  import {
    ArrowUp,
    AudioLines,
    ChevronRight,
    Loader2,
    Paperclip,
    Plus,
    Reply,
    Scissors,
    Smile,
    Speech,
    X,
  } from '@lucide/svelte';
  import { Editor } from '@tiptap/core';
  import type { JSONContent, NodeViewRendererProps } from '@tiptap/core';
  import { Markdown } from '@tiptap/markdown';
  import { CharacterCount, Placeholder } from '@tiptap/extensions';
  import type { SuggestionKeyDownProps, SuggestionProps } from '@tiptap/suggestion';
  import type { EditorView } from '@tiptap/pm/view';
  import {
    TASK_INSTRUCTION_MAX_CHARS,
    fileMentionToken,
    folderMentionToken,
    parseLocalPathMentionToken,
  } from '@kepcup/shared';
  import { mount, tick, unmount, untrack, type Snippet } from 'svelte';
  import { errorText, t, listSeparator } from '$lib/i18n';
  import { toast } from 'svelte-sonner';
  import { Button, buttonVariants } from '$lib/components/ui/button';
  import {
    Dialog,
    DialogContent,
    DialogFooter,
    DialogHeader,
    DialogTitle,
  } from '$lib/components/ui/dialog';
  import { cn } from '$lib/utils.js';
  import { core } from '$lib/rpc/client.svelte';
  import type { SourceId } from '$lib/rpc/connections.svelte';
  import { chat } from '$lib/stores/chat.svelte';
  import { tasks } from '$lib/stores/tasks.svelte';
  import { getChatSession } from './chat-session-context';
  import {
    composerRightAction,
    injectAttachAction,
    injectContentState,
    taskDraftKey,
  } from './composer-inject';
  import { contacts } from '$lib/stores/contacts.svelte';
  import { teamContext } from '$lib/features/team/team-context.svelte';
  import { settingsStore } from '$lib/stores/settings.svelte';
  import { endpointSupports } from '$lib/features/web-shell/endpoint';
  import { resolveComposerAction } from './key-handling';
  import {
    buildComposerMentionInput,
    buildMentionTargets,
    createPickFileTarget,
    localPathName,
    type MentionTarget,
  } from './composer-text';
  import { createSendGuard, type AttachmentIssue } from './composer-send';
  import { pendingSends, type PendingSendPayload } from './pending-sends.svelte';
  import {
    clearComposerContent,
    composerUndoRedo,
    insertComposerContentQuietly,
    replaceComposerContent,
  } from './composer-history';
  import {
    decideSharedSnapshot,
    shouldProtectEditorFromEmptySnapshot,
  } from './composer-shared-snapshot';
  import { insertSelectionIntoComposer } from './selection-insert';
  import {
    MENTION_OPTION_BADGE_CLASS,
    MENTION_OPTION_NAME_CLASS,
    applyMentionOptionSelection,
    mentionOptionClass,
  } from './mention-option-style';
  import {
    collectMentionTokens,
    composerMention,
    composerDocToMarkdown,
    composerNodes,
    mergeMentionTokens,
  } from './composer-editor';
  import {
    countPlainTextPastedNodes,
    countSliceNodes,
    createPastedMarkdownFile,
    effectivePastedNodeCount,
    exceedsPasteAttachmentThreshold,
    pastePlainTextAsSingleNode,
    pickPastedTextForMarkdown,
  } from './composer-paste';
  import { findComposerSuggestionMatch } from './composer-suggestion';
  import BotAvatar from '$lib/avatars/BotAvatar.svelte';
  import { avatarOnFillForeground, resolveAccentColor } from '$lib/avatars/presets';
  import MentionChip from './MentionChip.svelte';
  import QuotedMedia from './QuotedMedia.svelte';
  import { mediaViewer, type LocalMedia } from './media-viewer.svelte';
  import { composerDrafts, MAX_UPLOAD_BYTES, type PendingUpload } from './composer-drafts.svelte';
  import {
    EMPTY_COMPOSER_DOC,
    isComposerDocEmpty,
    shouldDeferDraftHydration,
  } from './composer-draft-persist';
  import {
    COMPOSER_SINGLE_LINE_MAX_PX,
    nextMultiline,
    singleLineWidth,
  } from './composer-multiline';
  import {
    MAX_RECORDING_MS,
    MIN_RECORDING_MS,
    formatRecordingDuration,
    levelToHeight,
    startVoiceRecording,
    type ActiveRecording,
    type VoiceRecording,
  } from './voice-recorder';
  import { sensors } from '$lib/sensors/sensors.svelte';
  import { SensorDisabledError } from '$lib/sensors/types';
  import { shell } from '$lib/stores/shell.svelte';
  import { permissions } from '$lib/stores/permissions.svelte';
  import { ESCAPE_PRIORITY, registerEscapeLayer } from '$lib/features/shell/escape-layers';
  import VoiceModeBar from './VoiceModeBar.svelte';
  import {
    collectAnnounceEntries,
    narrationAnnounceEntry,
    createAutoSendCountdown,
    escapeActionForVoiceMode,
    micIntentFor,
    voiceMode,
    type AnnounceDeps,
  } from './voice-mode.svelte';
  import { speechAudio, type SpeechAudioDeps } from './speech-audio.svelte';
  import { isCapabilityError, sendVoiceRecording, type VoiceSendDeps } from './voice-send';
  import { SPEECH_TEXT_LIMIT } from './extractSpeechText';
  import { createBargeInMonitor, type BargeInSession } from './voice-barge-in';
  import { presence } from '$lib/features/collab/presence.svelte';
  import { createSharedDraftStore } from '$lib/features/collab/shared-draft.svelte';
  import { clientIdentity } from '$lib/features/collab/client-identity';
  import ComposerPresenceList from './ComposerPresenceList.svelte';
  import { RemoteCaretExtension, setRemoteCaret } from './remote-caret';
  import { remoteCaretFrom, shouldReportRemoteSelection } from './remote-caret-model';
  import { messageVisibility } from '$lib/stores/message-visibility.svelte';
  import { isReportCardMessage } from '$lib/features/present/report-card';
  import { quotePreviewText, quoteSenderLabel } from './message-quote-text';
  import { applyMessageSpeechVisibility } from './message-speech-visibility';
  import {
    canStartVoiceInput,
    connectVoiceInputDisabled,
    isConnectSendBusy,
    isConnectTargetCurrent,
    sendConnectAttachmentBatch,
    shouldRestoreConnectDraft,
    type ConnectComposerAdapter,
  } from './composer-connect';
  import ComposerEmojiPicker from './ComposerEmojiPicker.svelte';
  import { QUICK_EMOJIS } from './emoji-data';
  import {
    resolveComposerButtons,
    resolveComposerScene,
    type ComposerButtonsOverride,
    type ComposerScene,
  } from './composer-config';
  import {
    CLOSED_PLUS_MENU,
    closePlusMenu,
    escapePlusMenu,
    pickEmojiFromPlusMenu,
    pickFileFromPlusMenu,
    pickScreenshotFromPlusMenu,
    shouldKeepPlusMenuOpen,
    toggleEmojiPicker,
    togglePlusMenu,
    type PlusMenuState,
  } from './composer-plus-menu';
  import {
    screenshotDataUrlToFile,
    screenshotErrorNotice,
  } from '$lib/features/screenshot/screenshot-attach';

  /** D119：本输入框实例的在线状态来源标识（多输入框共存时只有当前实例生效）。 */
  const presenceSource = Symbol('composer-presence');
  /** D120：每个 Composer 自己的共享草稿会话（主对话 / 看板卡片可同时挂载）。 */
  const sharedDraft = createSharedDraftStore();
  /** 输入区上方的多端状态列表（不含本终端自身）。 */
  const otherClients = $derived(
    presence.entries.filter((entry) => entry.clientId !== presence.selfClientId),
  );
  /** 应用远端草稿时抑制本地 update → 共享草稿上传的回声。 */
  let applyingRemote = false;
  /**
   * 发送时程序化清空输入框：这次 update 不是用户输入，不报「正在输入」，
   * 否则发完消息还要在对方列表里挂 3 分钟 typing。
   */
  let clearingAfterSend = false;

  let {
    readOnly = false,
    centered = false,
    readOnlyHint,
    placeholderText = undefined,
    injectTaskId = null,
    injectConversationId = null,
    injectModelRef = null,
    injectSource = 'local',
    onRequestAttachSetup,
    connect = null,
    leadingTools,
    connectHostVoiceBusy = false,
    onConnectVoiceInputBusyChange,
    scene = undefined,
    buttons = undefined,
  }: {
    readOnly?: boolean;
    centered?: boolean;
    readOnlyHint?: string;
    /** Replaces the default placeholder. A card dialog names the assignee. */
    placeholderText?: string;
    /**
     * 任务直注模式（D115）：传任务 id 时本输入坑不再接对话会话，发送改走
     * `tasks.inject`；会话草稿 / 引用 / 协作 presence / @ 提及 / 语音对话
     * 全部让位（任务详情里没有那些上下文）。同一实例内不得改变（编辑器
     * 扩展集在挂载时确定）；调用方应按 taskId 重新挂载。
     */
    injectTaskId?: string | null;
    /** 任务所属连接（团队任务直注必须走团队 connection）。 */
    injectSource?: SourceId;
    /**
     * D115 附件直注：任务所在会话 id（附件上传 / 状态校验的归属）。null =
     * 附件不可用（按钮禁用，沿用「暂不支持附件」的说法）。
     */
    injectConversationId?: string | null;
    /**
     * D115 附件直注：任务执行器模型 ref（外部 Agent 任务为 null）。附件键的
     * 预检据此判图像输入——执行模型不支持视觉且未配看图模型时，点 +
     * 交由 `onRequestAttachSetup` 弹「看图模型」配置卡。
     */
    injectModelRef?: string | null;
    /** D115 附件直注：预检未过（无视觉能力）时的承接——宿主弹能力配置卡。 */
    onRequestAttachSetup?: () => void;
    /**
     * Connect IM 输入坞适配器：传入即进入 connect 模式（真人 IM 复用同一输入
     * 组件）——与数字员工对话同一套标准两态布局：单行＝附件键（+）｜输入｜右侧
     * （宿主经 leadingTools 传入的发语音键 + 语音对话入口 + 语音输入/发送）同行；
     * 内容换行时沉底＝输入占满整宽，附件键落左下，右侧按钮组沉底右下。不碰
     * 对话会话 / 草稿 / 协作 / 语音对话，发送走 adapter 回调。
     */
    connect?: ConnectComposerAdapter | null;
    /** connect 模式右侧附加按钮（发语音），渲染在右侧按钮组最前（语音对话入口 / 语音输入键 / 发送键左侧）；单行与沉底两种布局都渲染。 */
    leadingTools?: Snippet;
    /** Connect 宿主「发语音」录音 / 发送在途：禁用语音输入键（AudioLines）（两路录音互斥）。 */
    connectHostVoiceBusy?: boolean;
    /** Connect 语音输入（录音 / 转写）占用变化：宿主据此禁用发语音按钮。 */
    onConnectVoiceInputBusyChange?: (busy: boolean) => void;
    /**
     * 公用输入组件的场景（按场景默认决定哪些按钮出现）；缺省按
     * inject / connect / 会话类型与来源自动推导（resolveComposerScene）。
     */
    scene?: ComposerScene;
    /** 按场景覆盖按钮可见 / 禁用 / 提示（见 composer-config.ts 的合成规则）。 */
    buttons?: ComposerButtonsOverride;
  } = $props();

  /** 任务直注模式：所有需要和对话会话隔离的分支都看它。 */
  const injectMode = $derived(injectTaskId !== null);
  /** Connect IM 模式：输入坞复用给真人 IM（不接对话会话，发送走 adapter）。 */
  const connectMode = $derived(connect !== null && connect !== undefined);

  /**
   * 输入区是 TipTap 编辑器（contenteditable）：列表（`- `/`1. ` 输入规则自动
   * 转换、回车续行、空项回车退出）与 @ 提及（mention 节点 + suggestion 弹层）
   * 都是 ProseMirror 原生节点行为。中间过程保持编辑器原生 JSON（草稿缓存、
   * 提及收集都以它为准）；markdown 只在发送入队时经 composerDocToMarkdown 转换一次。
   * 编辑器内容只在草稿水合时反向写入（setContent）。
   */
  let docJson = $state<JSONContent>(EMPTY_COMPOSER_DOC);
  /** 当前内容的结构化提及 token（文档 mention 节点；发送时再并入手打名称）。 */
  let mentionTokens: string[] = $state([]);
  let editorHostEl: HTMLDivElement | null = $state(null);
  let editor = $state<Editor | null>(null);
  /** 药丸两态（参考 Grok Bot）：内容换行或有待发送附件时输入占满整行。 */
  let multiline = $state(false);
  /**
   * 单行布局下药丸外壳宽度与编辑区文字可用宽度之差（附件键、发送键、间距）。
   * 每次在单行布局里测量时更新；沉底时用「药丸宽度 − 它」推算单行可用宽度，
   * 判定回不回单行（composer-multiline.ts）。null = 还没在单行布局里测过。
   */
  let singleLineChromePx: number | null = null;
  /** 药丸外壳（宽度不随单行↔沉底切换），供 ResizeObserver 判定真·宽度变化。 */
  let composerPillEl: HTMLDivElement | null = $state(null);
  let lastPillWidth = 0;
  let remasureAfterCollapse: number | null = null;
  /** IME 组合中（handleKeyDown 的 Enter 拦截要避开候选确认）。 */
  let composing = false;
  /**
   * 组合结束的计数（响应式）：组合期间被推后的「应用服务端草稿快照」靠它重跑
   * （重建编辑器状态会打断候选词，只能等组合结束）。
   */
  let compositionEpoch = $state(0);
  /**
   * 已处理的共享草稿 revision（非响应式）：组合结束的重跑只是补应用组合期间
   * 到达的新快照。没有新版本时 store.doc 还是旧快照（如发送后的空文档），
   * 拿它和刚上屏的拼音比较会判定不同，把输入框整段清掉。
   */
  let seenSharedDraftRevision = 0;
  /**
   * suggestion 弹层存活状态（非响应式，给 handleKeyDown 判断用）：打开且
   * 有候选时 Enter 是「确认提及目标」，不得截走为入队。
   */
  const suggestionState = { active: false, count: 0 };
  let fileInputEl: HTMLInputElement | null = $state(null);
  let dragOver = $state(false);

  // --- 语音输入（docs/design/26-voice-input.md）-------------------------------
  // 点击式录音（非长按）：输入框为空时右侧是语音键（点击开始录音），录音中
  // 原位变成「停止 + 计时 + 点点」胶囊（点击停止并转写填入输入框）。未配置
  // ASR 时点击置起对话内设置卡（isCapabilityReady 预检，core 错误码兜底）。
  // 语音对话模式（docs/design/53-voice-conversation.md，D106）：左下工具行的
  // Speech 键进入，输入坞原位切语音条（VoiceModeBar），说话停止后按 26 号
  // 「语音消息语义」转文字 + 音频附件发送；编排见下方语音对话分段。
  /** null = 未在录音。 */
  let recording = $state<{ level: number; startedAt: number } | null>(null);
  let recordingElapsed = $state(0);
  /** 识别进行中（停止后的异步尾巴，期间禁用再次开始）。 */
  let voiceBusy = $state(false);
  /** 录音启动中（等 TCC 授权 / 开流）：互斥标志，防另一路录音入口同窗口进入。 */
  let voiceStarting = $state(false);
  // 录音会话号：finish 使 in-flight 的 start（getUserMedia 授权等待期）失效。
  let recordingSession = 0;
  // 普通变量（刻意非响应式）：录音句柄，没有界面从它派生。
  let activeRecording: ActiveRecording | null = null;
  let maxRecordingTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * 待发送 2s 自动发送倒计时（修订 v2 V2-4）：send-ready 信号武装（电平静音
   * 3s 判定后），重新开口 / 全部收尾路径撤销；到期与用户点击绿键同走
   * stopVoiceModeRecording（有 spoken 的录音必然 >500ms，下限检查不受影响）。
   */
  const autoSendCountdown = createAutoSendCountdown({
    schedule: (handler, delayMs) => setTimeout(handler, delayMs),
    cancel: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    fire: () => void stopVoiceModeRecording(),
  });

  /** Connect 语音输入占用（录音 / 启动中 / 转写）变化通知宿主：发语音按钮据此互斥禁用。 */
  $effect(() => {
    if (!connectMode) return;
    onConnectVoiceInputBusyChange?.(recording !== null || voiceBusy || voiceStarting);
  });
  /** 卸载 / 退出 connect 模式时释放宿主侧占用，避免发语音按钮永久禁用。 */
  $effect(() => {
    if (!connectMode) return;
    return () => onConnectVoiceInputBusyChange?.(false);
  });

  const chatSession = getChatSession();
  const isProject = $derived(
    !injectMode && !connectMode && chatSession.view?.conversation.type === 'project',
  );
  // 一对一真人 DM：多端状态列表是「这台 Bot 对话有哪些终端连着」的协作提示，
  // 双人私聊里没有多端信息量——整块不渲染（2026-11）。Bot 直聊（含团队私有
  // Bot）与项目组保留：同一 Bot 可能被多个客户端同时打开。
  const oneOnOneDm = $derived(
    !injectMode && !connectMode && chatSession.view?.conversation.type === 'dm',
  );
  const activeReply = $derived(connectMode || injectMode ? null : chatSession.replyTo);
  const replyTo = $derived.by(() => {
    const reply = activeReply;
    if (reply === null) return null;
    const conversationId = chatSession.view?.conversation.id ?? null;
    return conversationId !== null &&
      messageVisibility.isHidden(chatSession.source, conversationId, reply.id)
      ? null
      : reply;
  });
  $effect(() => {
    const reply = activeReply;
    if (reply === null || injectMode) return;
    const conversationId = chatSession.view?.conversation.id ?? null;
    if (
      conversationId !== null &&
      messageVisibility.isHidden(chatSession.source, conversationId, reply.id)
    ) {
      chatSession.replyTo = null;
      composerDrafts.clearReply(conversationId, reply.id);
    }
  });
  const replyToIsReportCard = $derived.by(() => {
    const reply = replyTo;
    if (reply === null) return false;
    const target = chatSession.view?.messages.find((item) => item.id === reply.id);
    return target !== undefined && isReportCardMessage(target);
  });
  const replyToName = $derived(
    replyTo === null
      ? ''
      : replyTo.senderType === 'user'
        ? settingsStore.userDisplayName
        : quoteSenderLabel({
            senderBotId: replyTo.senderBotId,
            isReportCard: replyToIsReportCard,
            botName: (botId) => chat.botName(botId),
            reportLabel: t('present.report.subtitle'),
          }),
  );
  /** 引用预览去掉常见强调标记（**），其余 Markdown 原样截断。 */
  const replyToText = $derived(
    replyTo === null ? '' : quotePreviewText(replyTo.text).replace(/\*\*/g, ''),
  );

  /**
   * 待发送附件（docs/design/20-conversation-media.md）：选中即上传，随下一
   * 条草稿发出。数据源在 composerDrafts（按会话缓存），组件只持视图——
   * 切换会话/重启应用后按会话重载，不再切换即丢弃。任务直注（D115 附件
   * 直注）读 `task:<id>` 键的上传队列，附件经 tasks.inject 直发。
   */
  const pendingUploads = $derived(
    injectMode
      ? composerDrafts.uploadsOf(injectTaskId === null ? '' : taskDraftKey(injectTaskId))
      : connectMode
        ? []
        : composerDrafts.uploadsOf(chatSession.view?.conversation.id ?? ''),
  );

  const composerEmpty = $derived(isComposerDocEmpty(docJson));
  const hasContent = $derived(!composerEmpty || pendingUploads.length > 0);

  /**
   * 任务直注时右侧语音键的可见性（用户原话）：没配语音识别就不显示语音输入键，
   * 直接给发送键（空输入时禁用）。对话模式保持原行为（点击时置设置卡）。
   */
  const voiceKeyVisible = $derived(!injectMode || settingsStore.isCapabilityReady('asr'));

  /**
   * 沉底两态的开关：内容换行（multiline）或有待发送图片/文件时，输入占满
   * 整行、附件键与发送键沉到底部两角（参考 Grok 的图 2/图 3 形态）。
   * Connect IM 走同一套两态布局（按内容自动单行↔沉底；附件直发不攒待发送
   * 队列，pendingUploads 恒为空，只看 multiline）。
   */
  const stacked = $derived(multiline || pendingUploads.length > 0);

  const placeholder = $derived(
    placeholderText ?? (isProject ? t('composer.mentionPlaceholder') : t('composer.placeholder')),
  );

  /**
   * @ 提及注册表（suggestion 弹层候选与发送解析共用）。项目组只列本项目成员
   * （其余活跃 Bot / 其他项目组 / 团队在册成员不进候选）；单聊等保持全量候选
   * ——提及非成员 Bot / 项目组是「引用」，不参与路由。当前会话自己不作候选；
   * 非团队上下文 members 为空数组——候选与现状一致（休眠铁律）。
   */
  const mentionTargets = $derived.by(() =>
    // 任务直注模式 / Connect IM：@ 提及（含「选择文件」动作项）整体降级为纯文本。
    injectMode || connectMode
      ? []
      : buildMentionTargets(
          buildComposerMentionInput({
            isProject,
            memberBots: (chatSession.view?.members ?? []).map((m) => m.bot),
            allBots: contacts.bots,
            projects: chat.conversations
              .filter((c) => c.type === 'project')
              .map((c) => ({ id: c.id, title: c.title })),
            // 团队在册成员（T5）：@ 人 = 通知；排除自己（@ 自己没有意义）。消息
            // 气泡的渲染注册表（MessageBody）不过滤——别人的消息 @ 到我的名字
            // 也要能着色。
            members: contacts.members.filter((m) => m.id !== teamContext.member?.id),
            currentConversationId: chatSession.view?.conversation.id ?? null,
            // 单聊里排除当前对话的 Bot 自己（@ 自己没有意义）；项目组的成员是
            // 主力候选，不排除。
            excludeBotIds:
              isProject || chatSession.view?.conversation.directBotId == null
                ? []
                : [chatSession.view.conversation.directBotId],
          }),
        ),
  );

  /** @ 菜单末尾的「选择文件或文件夹」动作项（不进入 mention 注册表，避免被当成员解析）。 */
  const pickFileTarget = $derived(createPickFileTarget(t('composer.mentionPickFile')));

  /**
   * 当前会话 Bot 的强调色（单聊取 direct Bot；项目组无单一 Bot 时为 null）。
   * 它是 Bot 的「腔调色」，与头像形状、是否上传头像无关；@ 文字色、发送键、
   * 语音键与用户气泡同源（MessageBody）。hex 可能是 var()（黑白随主题），
   * 必须经 style 下发。
   */
  const botAccent = $derived(
    // 任务直注 / Connect IM 没有「当前 Bot」可言：强调色 / @ 文字色都不取会话的。
    !injectMode && !connectMode && chatSession.view?.conversation.bot
      ? resolveAccentColor(
          chatSession.view.conversation.bot.accentColor,
          chatSession.view.conversation.bot.avatar,
        )
      : null,
  );
  /**
   * 两键的填色。null 时不覆盖：发送键留主题 primary，语音键留前景色。
   * 图标色与用户气泡文字同一规则（avatarOnFillForeground）：黑白随主题取反，
   * 其余强调色一律白。
   */
  const botAccentPaint = $derived(
    botAccent
      ? {
          background: botAccent.hex,
          color: avatarOnFillForeground(botAccent),
        }
      : null,
  );

  // --- 本地文件/文件夹提及 -----------------------------------------------------
  // 只把绝对路径写进消息（正文 @路径 + mentions token），不上传文件字节。
  // 图标走内联 SVG：TipTap 的 renderHTML 与 suggestion 弹层都是纯 DOM，不能挂
  // Svelte 组件；沿用 lucide 的路径数据保持视觉一致。

  const SVG_NS = 'http://www.w3.org/2000/svg';
  const MENTION_ICON_PATHS: Record<
    'file' | 'folder' | 'pick-file' | 'project' | 'member',
    readonly string[]
  > = {
    file: ['M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z', 'M14 2v4a2 2 0 0 0 2 2h4'],
    folder: [
      'M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z',
    ],
    'pick-file': [
      'm6 14 1.5-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.54 6a2 2 0 0 1-1.95 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2',
    ],
    // lucide `users`：项目组在头像位显示，避免一大块空白。
    project: [
      'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2',
      'M13 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0Z',
      'M22 21v-2a4 4 0 0 0-3-3.87',
      'M16 3.13a4 4 0 0 1 0 7.75',
    ],
    // lucide `user`：团队成员候选（T5）在头像位显示。
    member: ['M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2', 'M16 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0Z'],
  };

  function createMentionIcon(
    kind: 'file' | 'folder' | 'pick-file' | 'project' | 'member',
    className = 'composer-mention-icon',
  ): SVGSVGElement {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('class', className);
    for (const d of MENTION_ICON_PATHS[kind]) {
      const path = document.createElementNS(SVG_NS, 'path');
      path.setAttribute('d', d);
      svg.append(path);
    }
    return svg;
  }

  /**
   * @ 提及节点的 node view：把 mention 渲染成和消息正文同一个胶囊（目标 Bot 的
   * 头像 + 名称 + 该 Bot 的强调色）。头像可能是上传图片（dataURL 异步取回），
   * 所以 DOM 交给 Svelte 组件管理；mention 是 atom 节点没有内容，ProseMirror 只
   * 保留位置与选中语义。解析不到目标（注册表还没加载 / 本地路径）时按 kind
   * 回退：Bot 显示名称 + 首字母占位头像，文件/文件夹显示图标。
   */
  function composerMentionNodeView({ node }: NodeViewRendererProps) {
    const host = document.createElement('span');
    host.className = 'composer-mention-host';
    let mounted: ReturnType<typeof mount> | null = null;
    let renderedKey = '';
    const render = (current: NodeViewRendererProps['node']): void => {
      const token = String(current.attrs.id ?? '');
      const label = String(current.attrs.label ?? token);
      const key = `${token}\u0000${label}`;
      if (mounted !== null && key === renderedKey) return;
      renderedKey = key;
      if (mounted !== null) {
        void unmount(mounted);
        mounted = null;
      }
      host.textContent = '';
      const local = parseLocalPathMentionToken(token);
      // 注册表在编辑器构造 effect 里读取会变成它的依赖（联系人变化会重建编辑器），
      // 这里必须 untrack——胶囊只需要当下的值。
      const target =
        local === null
          ? untrack(() => mentionTargets.find((item) => item.token === token))
          : undefined;
      mounted = mount(MentionChip, {
        target: host,
        props: {
          kind: local?.kind ?? target?.kind ?? 'bot',
          token,
          name: local === null ? (target?.name ?? label) : label,
          avatar: target?.avatar ?? null,
          accentColor: target?.accentColor ?? null,
          path: local?.path ?? null,
          testId: 'composer-mention',
        },
      });
    };
    render(node);
    return {
      dom: host,
      update: (updated: NodeViewRendererProps['node']) => {
        render(updated);
        return true;
      },
      // 胶囊 DOM 完全由 Svelte 管，ProseMirror 不需要跟踪这里的 DOM 变更。
      ignoreMutation: () => true,
      destroy: () => {
        if (mounted !== null) void unmount(mounted);
        mounted = null;
      },
    };
  }

  /**
   * @ 菜单「选择文件或文件夹」：先删掉触发中的 @query 关闭弹层，再拉起原生
   * 面板；选中后把文件/文件夹 mention 节点插回原位置（取消则什么都不留）。
   */
  async function insertLocalPathMention(
    ed: Editor,
    range: { from: number; to: number },
  ): Promise<void> {
    const insertAt = range.from;
    ed.chain().focus().deleteRange(range).run();
    let picked: { path: string; kind: 'file' | 'folder' } | null;
    try {
      picked = (await window.kepcup?.platform?.selectLocalPath?.()) ?? null;
    } catch {
      picked = null;
    }
    if (ed.isDestroyed || picked === null) return;
    const token =
      picked.kind === 'folder' ? folderMentionToken(picked.path) : fileMentionToken(picked.path);
    const at = Math.min(insertAt, ed.state.doc.content.size);
    ed.chain()
      .focus()
      .insertContentAt(at, [
        { type: 'mention', attrs: { id: token, label: localPathName(picked.path) } },
        { type: 'text', text: ' ' },
      ])
      .run();
  }

  // --- TipTap 编辑器 -----------------------------------------------------------

  /** 元素内容区宽度（clientWidth 去掉左右内边距）。 */
  function contentBoxWidth(el: HTMLElement): number {
    const style = getComputedStyle(el);
    return (
      el.clientWidth -
      (Number.parseFloat(style.paddingLeft) || 0) -
      (Number.parseFloat(style.paddingRight) || 0)
    );
  }

  /**
   * 测量单行 / 多行：始终按「单行布局下放不放得下」判定（composer-multiline.ts）。
   * 从多行塌回单行后 rAF 再测一次，让软换行能在收窄后立刻重新进入，无需等下一键。
   */
  function measureMultiline(): void {
    const host = editorHostEl;
    const pill = composerPillEl;
    if (host === null) return;
    // 用已缓存的派生空态，不再每次 update 都 getText() 复制整份正文（大文本
    // 粘贴后每次击键都会走到这里）。
    const empty = composerEmpty;
    const wraps = host.scrollHeight > COMPOSER_SINGLE_LINE_MAX_PX;
    // 以已渲染的布局为准（状态可能已改、DOM 尚未刷新）。
    const layout = pill?.dataset.multiline === 'true' ? 'stacked' : 'single';
    const pillWidth = pill?.getBoundingClientRect().width ?? null;
    const prose = host.querySelector<HTMLElement>('.ProseMirror');
    const widths = singleLineWidth({
      layout,
      pillWidthPx: pillWidth,
      editorWidthPx: prose !== null ? contentBoxWidth(prose) : null,
      chromePx: singleLineChromePx,
    });
    singleLineChromePx = widths.chromePx;
    const singleLineWidthPx = widths.singleLineWidthPx;
    let contentWidthPx: number | null = null;
    if (!wraps && prose !== null) {
      // 只量第一个文本块的内联内容：选中整个块会把块级盒（满宽）算进去。
      const range = document.createRange();
      range.selectNodeContents(prose.querySelector('p') ?? prose);
      contentWidthPx = range.getBoundingClientRect().width;
    }
    const wasMultiline = multiline;
    multiline = nextMultiline({
      multiline,
      layout,
      empty,
      wraps,
      contentWidthPx,
      singleLineWidthPx,
    });
    if (wasMultiline && !multiline) {
      if (remasureAfterCollapse !== null) cancelAnimationFrame(remasureAfterCollapse);
      remasureAfterCollapse = requestAnimationFrame(() => {
        remasureAfterCollapse = null;
        measureMultiline();
      });
    }
  }

  /**
   * 编辑器原生 JSON → docJson/mentionTokens 单向同步 + 多行形态测量。
   * 返回同一份快照给 update 监听器复用于共享草稿上报，避免每次 update
   * 重复 getJSON / 遍历整份文档。
   */
  function syncFromEditor(ed: Editor): { doc: JSONContent; tokens: string[] } {
    // 先在普通对象上收集 token，再写入 $state（避免走深代理读整棵树）。
    const doc = ed.getJSON();
    const tokens = collectMentionTokens(doc);
    docJson = doc;
    mentionTokens = tokens;
    queueMicrotask(() => {
      measureMultiline();
    });
    return { doc, tokens };
  }

  /**
   * 本地编辑 → 共享草稿。持有时防抖上传；只读 / 空闲端由 store 先自动抢
   * 编辑权再推（2026-12 取消显式接管）。防抖在 store 内。
   */
  function noteSharedDraftChange(
    ed: Editor,
    synced?: { doc: JSONContent; tokens: string[] },
  ): void {
    const conversationId = chatSession.view?.conversation.id ?? null;
    if (conversationId === null) return;
    const doc = synced?.doc ?? ed.getJSON();
    sharedDraft.noteLocalChange({
      doc,
      mentions: synced?.tokens ?? collectMentionTokens(doc),
      replyTo: replyTo?.id ?? null,
      attachments: composerDrafts.attachmentsMetadata(conversationId),
    });
  }

  /** suggestion 弹层：纯 DOM 渲染（插件负责定位/外点关闭），键盘导航在此。 */
  function suggestionRender(): {
    onStart: (props: SuggestionProps) => void;
    onUpdate: (props: SuggestionProps) => void;
    onKeyDown: (props: SuggestionKeyDownProps) => boolean;
    onExit: () => void;
  } {
    let popup: HTMLUListElement | null = null;
    let unmountPopup: (() => void) | null = null;
    let items: MentionTarget[] = [];
    let selectedIndex = 0;
    let currentCommand: ((target: MentionTarget) => void) | null = null;
    /** 与 items 一一对应的行元素（分隔线不入列），用于切换高亮与滚动。 */
    let itemEls: HTMLLIElement[] = [];
    /** 与 items 一一对应的右侧类型徽标；选中时同步加深文字。 */
    let itemBadges: Array<HTMLSpanElement | null> = [];
    /** 纯 DOM 弹层里挂载的 Bot 头像；列表重建/关闭前统一卸载。 */
    let mountedAvatars: Array<ReturnType<typeof mount>> = [];
    const clearAvatars = (): void => {
      for (const avatar of mountedAvatars) void unmount(avatar);
      mountedAvatars = [];
    };

    /** 只把选中的行滚进弹层视口，避免 scrollIntoView 连带滚动页面/编辑器。 */
    const scrollItemIntoView = (li: HTMLLIElement): void => {
      if (popup === null) return;
      const viewport = popup.getBoundingClientRect();
      const item = li.getBoundingClientRect();
      if (item.top < viewport.top) {
        popup.scrollTop -= viewport.top - item.top;
      } else if (item.bottom > viewport.bottom) {
        popup.scrollTop += item.bottom - viewport.bottom;
      }
    };

    /** 只更新高亮 + 滚动，不重建列表（重建会把滚动位置重置到顶部）。 */
    const paintSelection = (): void => {
      itemEls.forEach((li, index) => {
        const selected = index === selectedIndex;
        applyMentionOptionSelection(
          li.firstElementChild as HTMLElement | null,
          itemBadges[index] ?? null,
          selected,
        );
      });
      const selected = itemEls[selectedIndex];
      if (selected !== undefined) scrollItemIntoView(selected);
    };

    const renderList = (): void => {
      if (popup === null) return;
      clearAvatars();
      popup.textContent = '';
      itemEls = [];
      itemBadges = [];
      if (items.length === 0) {
        popup.style.display = 'none';
        return;
      }
      popup.style.display = '';
      items.forEach((target, index) => {
        const isPickFile = target.kind === 'pick-file';
        // 文件选择是动作项，与 @ 成员/项目组之间用分隔线隔开。
        if (isPickFile && index > 0) {
          const divider = document.createElement('li');
          divider.setAttribute('aria-hidden', 'true');
          divider.className = 'mx-2 my-1 border-t border-border';
          popup?.append(divider);
        }
        const li = document.createElement('li');
        const button = document.createElement('button');
        button.type = 'button';
        button.className = `${mentionOptionClass(false)} py-1.5`;
        button.dataset.testid = isPickFile
          ? 'mention-candidate-pick-file'
          : `mention-candidate-${target.token}`;
        button.onclick = () => currentCommand?.(target);
        if (isPickFile) {
          // 与 Bot 头像同宽的头像位，名称列保持对齐。
          const iconHost = document.createElement('span');
          iconHost.className = 'flex size-5 shrink-0 items-center justify-center';
          iconHost.append(createMentionIcon('pick-file', 'size-4'));
          button.append(iconHost);
        }
        if (target.kind === 'bot') {
          const avatarHost = document.createElement('span');
          avatarHost.className = 'flex shrink-0 items-center';
          button.append(avatarHost);
          mountedAvatars.push(
            mount(BotAvatar, {
              target: avatarHost,
              props: {
                botId: target.token,
                name: target.name,
                avatar: target.avatar ?? null,
                // 与胶囊/消息正文同口径：预置头像的填充色取 Bot 的强调色
                // （缺省时 BotAvatar 自己回退到预置串内嵌色）。
                accentColor: target.accentColor ?? null,
                class: 'size-5',
                animated: false,
              },
            }),
          );
        } else if (target.kind === 'member') {
          // 团队成员候选（T5）：头像位放成员图标（无成员头像体系，与项目组同口径）。
          const iconHost = document.createElement('span');
          iconHost.className =
            'flex size-5 shrink-0 items-center justify-center text-muted-foreground';
          iconHost.append(createMentionIcon('member', 'size-4'));
          button.append(iconHost);
        } else if (target.kind === 'project') {
          // 项目组没有头像：头像位放群组图标，名称仍与 Bot 名称对齐。
          const iconHost = document.createElement('span');
          iconHost.className =
            'flex size-5 shrink-0 items-center justify-center text-muted-foreground';
          iconHost.append(createMentionIcon('project', 'size-4'));
          button.append(iconHost);
        }
        const name = document.createElement('span');
        name.className = 'min-w-0 flex-1 truncate pr-8';
        name.textContent = target.name;
        // Bot 名称用它的强调色（与头像形状 / 是否上传无关）；项目组等无强调色时保持默认前景。
        if (target.kind === 'bot') {
          name.classList.add(MENTION_OPTION_NAME_CLASS);
          name.style.setProperty(
            '--mention-name-color',
            resolveAccentColor(target.accentColor, target.avatar).hex,
          );
        }
        button.append(name);
        // 最右侧固定显示类型；Bot 简介不再展示（弹层保持紧凑固定宽度）。
        const kindLabel =
          target.kind === 'bot'
            ? t('composer.mentionKindBot')
            : target.kind === 'project'
              ? t('composer.mentionKindProject')
              : target.kind === 'member'
                ? t('composer.mentionKindMember')
                : null;
        let badgeEl: HTMLSpanElement | null = null;
        if (kindLabel !== null) {
          const badge = document.createElement('span');
          badge.className = MENTION_OPTION_BADGE_CLASS;
          badge.textContent = kindLabel;
          button.append(badge);
          badgeEl = badge;
        }
        li.append(button);
        popup?.append(li);
        itemEls.push(li);
        itemBadges.push(badgeEl);
        // 管家是特殊成员：行下加分隔线与普通候选分区（列表末尾不加）。
        if (target.butler === true && index < items.length - 1) {
          const divider = document.createElement('li');
          divider.setAttribute('aria-hidden', 'true');
          divider.className = 'mx-2 border-t border-border';
          popup?.append(divider);
        }
      });
      paintSelection();
    };

    return {
      onStart: (props) => {
        popup = document.createElement('ul');
        popup.className =
          'absolute z-50 max-h-64 overflow-x-hidden overflow-y-auto rounded-md border bg-background p-1 shadow-md';
        popup.style.zIndex = '50';
        // 浮层定位脚本会把宽度撑成 max-content（长简介把弹层拉满屏），固定
        // 宽度 + 文本截断（inline style 压过定位脚本写入的样式）。
        popup.style.width = '22rem';
        popup.dataset.testid = 'mention-popup';
        items = props.items as MentionTarget[];
        selectedIndex = 0;
        currentCommand = props.command as (target: MentionTarget) => void;
        suggestionState.active = true;
        suggestionState.count = items.length;
        renderList();
        unmountPopup = props.mount(popup);
      },
      onUpdate: (props) => {
        items = props.items as MentionTarget[];
        selectedIndex = 0;
        currentCommand = props.command as (target: MentionTarget) => void;
        suggestionState.count = items.length;
        renderList();
      },
      onKeyDown: (props) => {
        if (popup === null || items.length === 0) return false;
        // IME 组合中的按键（含候选确认的 Enter）不参与提及选择。
        if (props.event.isComposing || props.event.keyCode === 229) return false;
        if (props.event.key === 'ArrowDown') {
          // 默认选中首项；向下按列表循环。
          selectedIndex = (selectedIndex + 1) % items.length;
          paintSelection();
          return true;
        }
        if (props.event.key === 'ArrowUp') {
          // 首项再向上绕到末项。
          selectedIndex = (selectedIndex - 1 + items.length) % items.length;
          paintSelection();
          return true;
        }
        if (props.event.key === 'Enter' || props.event.key === 'Tab') {
          const target = items[selectedIndex];
          if (target) currentCommand?.(target);
          return true;
        }
        if (props.event.key === 'Escape') {
          // Esc 关闭弹层并交还 Enter 语义（此后 Enter 恢复入队/发送）。
          suggestionState.active = false;
          suggestionState.count = 0;
          popup.style.display = 'none';
          return true;
        }
        return false;
      },
      onExit: () => {
        suggestionState.active = false;
        suggestionState.count = 0;
        clearAvatars();
        unmountPopup?.();
        unmountPopup = null;
        popup?.remove();
        popup = null;
      },
    };
  }

  /** 创建守卫用普通变量（非响应式）：effect 里读写响应式 editor 会自触发。 */
  let editorInstance: Editor | null = null;
  $effect(() => {
    const host = editorHostEl;
    if (host === null || editorInstance !== null) return;
    // 构造期间 Placeholder 等扩展的闭包会同步读取组件状态（placeholder /
    // mentionTargets），必须 untrack——否则 effect 隐式依赖这些响应式值，
    // 它们一变就销毁重建编辑器（in-flight 的 clearContent 直接踩空）。
    const inInjectMode = untrack(() => injectMode);
    // Connect IM 模式不注册 @ 提及 / 指令上限：输入就是纯消息正文。
    const skipMention = untrack(() => injectMode || connectMode);
    const ed = untrack(
      () =>
        new Editor({
          element: host,
          extensions: [
            // undo / redo（Mod-z / Shift-Mod-z / Mod-y）：深度与分组见
            // composer-history.ts；清空与程序化换内容都在那里避开历史。
            composerUndoRedo,
            Markdown.configure({ markedOptions: { breaks: true, gfm: true } }),
            Placeholder.configure({ placeholder: () => placeholder }),
            // 任务直注模式 / Connect IM 不注册 @ 提及：弹层与「选择文件」动作项都不出现，
            // 输入 @ 就是普通文字（任务指令 / 真人消息里没有可提及的对象）。
            ...(skipMention
              ? []
              : [
                  composerMention.extend({ addNodeView: () => composerMentionNodeView }).configure({
                    // 退格删除提及节点时保留触发符 @（扩展内建行为）：删除后的
                    // insertText('@') 事务会让 suggestion 插件立刻重开弹层（空查询
                    // = 全部候选），可直接继续选目标。一次 Backspace 仍删掉整个
                    // mention 节点，不会逐字删除。
                    deleteTriggerWithBackspace: false,
                    renderText: ({ node }) => `@${node.attrs.label ?? node.attrs.id}`,
                    renderHTML: ({ node, options }) => {
                      const token = String(node.attrs.id ?? '');
                      const local = parseLocalPathMentionToken(token);
                      const label = String(node.attrs.label ?? node.attrs.id ?? '');
                      // 本地文件/文件夹：icon + 名称，替换掉常规的 `@名字` 文本。
                      if (local !== null) {
                        return [
                          'span',
                          {
                            ...options.HTMLAttributes,
                            'data-type': 'mention',
                            class: 'composer-mention composer-mention-path',
                            'data-testid': 'composer-mention',
                            'data-kind': local.kind,
                            title: local.path,
                          },
                          createMentionIcon(local.kind),
                          ['span', { class: 'composer-mention-label' }, label],
                        ];
                      }
                      return [
                        'span',
                        {
                          ...options.HTMLAttributes,
                          'data-type': 'mention',
                          class: 'composer-mention',
                          'data-testid': 'composer-mention',
                        },
                        `@${label}`,
                      ];
                    },
                    suggestion: {
                      char: '@',
                      placement: 'top-start',
                      // 大文本单节点粘贴后仍能快速定位候选：只回看光标前有限窗口，
                      // 避免默认实现每次击键对整段大文本跑 matchAll 并生成全部匹配。
                      allowedPrefixes: [' ', '\n'],
                      findSuggestionMatch: findComposerSuggestionMatch,
                      items: ({ query }) => {
                        const q = query.trim().toLowerCase();
                        const matched = mentionTargets.filter(
                          (target) =>
                            q.length === 0 ||
                            target.name.toLowerCase().includes(q) ||
                            target.token.toLowerCase().includes(q),
                        );
                        // 文件/文件夹选择是固定动作项：不过滤，始终在列表末尾。
                        return [...matched, pickFileTarget];
                      },
                      render: suggestionRender,
                      command: ({ editor: targetEditor, range, props }) => {
                        // suggestion 的选中项泛型默认是节点 attrs；我们的选中项是
                        // MentionTarget（token + name），在边界收窄一次。
                        const target = props as unknown as MentionTarget;
                        if (target.kind === 'pick-file') {
                          void insertLocalPathMention(targetEditor, range);
                          return;
                        }
                        targetEditor
                          .chain()
                          .focus()
                          .insertContentAt(range, [
                            { type: 'mention', attrs: { id: target.token, label: target.name } },
                            { type: 'text', text: ' ' },
                          ])
                          .run();
                      },
                    },
                  }),
                ]),
            ...composerNodes,
            // 单条指令上限（与旧 Textarea 的 maxlength 同语义）：注入模式下
            // 编辑器拒绝超限事务，粘贴超长内容也会被截到上限。
            ...(inInjectMode
              ? [CharacterCount.configure({ limit: TASK_INSTRUCTION_MAX_CHARS })]
              : []),
            RemoteCaretExtension,
          ],
          editorProps: {
            attributes: {
              class:
                'composer-editor max-h-40 min-h-10 w-full overflow-y-auto px-2 py-2.5 text-sm outline-none [&_p]:my-0 [&_ul]:my-1 [&_ol]:my-1 [&_ul]:list-disc [&_ol]:list-decimal [&_ul]:pl-6 [&_ol]:pl-6 [&_li]:my-0',
              'data-testid': 'composer-input',
              role: 'textbox',
              'aria-multiline': 'true',
            },
            handleDOMEvents: {
              compositionstart: () => {
                composing = true;
                sharedDraft.setComposing(true);
                return false;
              },
              compositionend: () => {
                composing = false;
                compositionEpoch += 1;
                sharedDraft.setComposing(false);
                return false;
              },
              // 粘贴闸门放在 ProseMirror 默认粘贴处理（解析剪贴板 → 插入文档 →
              // update / 草稿同步 / @ 扫描）之前：纯文本且无 HTML 时按与
              // parseFromClipboard 相同的拆段口径预判节点数，超过阈值直接拦下
              // 转存 .md 附件，超大文本不再被解析成成千上万个节点。
              paste: (view, event) => {
                if (view.composing || !view.editable) return false;
                const clipboard = event.clipboardData;
                if (clipboard === null) return false;
                const files = clipboard.files;
                if (files !== undefined && files.length > 0) return false;
                const html = clipboard.getData('text/html');
                // 带 HTML 的粘贴（以及 shift 纯文本粘贴）交给 ProseMirror 解析后
                // 的实际切片在 handlePaste 里按真实节点数判定，口径与插入完全一致。
                if (html.length > 0) return false;
                const text = clipboard.getData('text/plain');
                if (text.length === 0) return false;
                const inCode = view.state.selection.$from.parent.type.spec.code === true;
                const nodeCount = effectivePastedNodeCount({
                  text,
                  fallbackCount: countPlainTextPastedNodes(text, { code: inCode }),
                });
                if (!exceedsPasteAttachmentThreshold(nodeCount)) return false;
                event.preventDefault();
                handleOversizedPaste(view, text);
                return true;
              },
            },
            handleKeyDown: (view, event) => {
              if (composing || event.isComposing || event.keyCode === 229) return false;
              if (event.key !== 'Enter') return false;
              // @ 弹层打开且有候选：Enter 是确认提及目标，放行给 suggestion
              // 插件。directProps 的按键处理先于插件，不在这里让路会被发送
              // 截走（弹层选不上、消息直接发了出去）。
              if (
                !event.shiftKey &&
                !(event.metaKey || event.ctrlKey) &&
                suggestionState.active &&
                suggestionState.count > 0
              ) {
                return false;
              }
              // 列表项内回车交给 ProseMirror：续行（有序自动 +1）/ 空项退出列表。
              if (
                !event.shiftKey &&
                !(event.metaKey || event.ctrlKey) &&
                editor !== null &&
                editor.isActive('listItem')
              ) {
                return false;
              }
              const action = resolveComposerAction({
                key: event.key,
                meta: event.metaKey || event.ctrlKey,
                shift: event.shiftKey,
                isComposing: false,
                hasText: !composerEmpty,
                hasAttachments: pendingUploads.length > 0,
              });
              // Connect IM：Enter 发送、Shift+Enter 换行；空内容时 Enter 不产生空行。
              if (connectMode) {
                if (action === 'send') void sendCurrent();
                return action !== 'newline';
              }
              if (action === 'none' || action === 'newline') return false;
              if (action === 'send') void sendCurrent();
              return true;
            },
            // 带 HTML 的粘贴由 ProseMirror 先按编辑器规则转成切片，这里按实际
            // 转换结果统计节点数（含段落 / 文本等所有节点）：超过阈值就不插入
            // 文档，把粘贴文本存成 .md 附件附加到当前草稿；≤ 20 节点走默认
            // 插入逻辑，行为不变。
            handlePaste: (view, event, slice) => {
              const clipboard = event.clipboardData;
              if (clipboard === null) return false;
              const files = clipboard.files;
              if (files !== undefined && files.length > 0) return false;
              const clipboardText = clipboard.getData('text/plain');
              const nodeCount = effectivePastedNodeCount({
                text: clipboardText,
                html: clipboard.getData('text/html'),
                fallbackCount: countSliceNodes(slice),
              });
              if (!exceedsPasteAttachmentThreshold(nodeCount)) return false;
              const text = pickPastedTextForMarkdown({ text: clipboardText, slice });
              if (text === null) return false;
              event.preventDefault();
              handleOversizedPaste(view, text);
              return true;
            },
          },
          // 初次挂载 docJson 还是空文档（会话草稿由水合 effect 写入）；语音模式
          // 切换会卸载/重建编辑器，用当前 docJson 重建 = 文字草稿原样保留（53 号）。
          // 整个构造在 untrack 内，这里不会把 docJson 变成 effect 依赖。
          content: docJson,
        }),
    );
    ed.on('update', () => {
      const synced = syncFromEditor(ed);
      // 任务直注 / Connect IM 没有协作上下文：不报「正在输入」，也不同步共享草稿。
      if (injectMode || connectMode) return;
      // 用户输入（含粘贴 / 拖入）立即转 typing；远端快照回填 / 发送清空不算。
      if (!applyingRemote && !clearingAfterSend) presence.noteTyping();
      if (!applyingRemote) noteSharedDraftChange(ed, synced);
    });
    ed.on('selectionUpdate', () => {
      if (injectMode || connectMode || applyingRemote || !ed.isFocused) return;
      // 光标在输入框里移动也算「正在输入」的活动信号（3 分钟窗口随之顺延）。
      presence.noteTyping();
      // TipTap 先发 selectionUpdate、后发 update：同一事务里光标位移和文档
      // 变更属于同一个版本。等一个微任务，让 update 先标出 pending，再决定
      // 能否上报——IME 组合期 / 本地未推送内容时，位置属于「未来的文档」，
      // 查看者拿它对照旧版本会把光标画到文末甚至下一行。
      queueMicrotask(() => {
        if (injectMode || connectMode || applyingRemote || ed.isDestroyed || !ed.isFocused) return;
        if (
          !shouldReportRemoteSelection({
            owner: sharedDraft.state === 'owner',
            composing,
            hasPendingChanges: sharedDraft.hasPendingChanges,
          })
        ) {
          return;
        }
        const { from, to } = ed.state.selection;
        presence.noteSelection(from, to, sharedDraft.version);
      });
    });
    ed.on('focus', () => {
      if (injectMode || connectMode) return;
      presence.noteTyping();
      if (sharedDraft.state === 'no-owner') void sharedDraft.claimIfFree();
    });
    ed.on('blur', () => {
      if (injectMode || connectMode) return;
      presence.clearSelection();
      // 失焦后：输入框为空，或本端只是在看别人的镜像（没有本机 pending），
      // 都立刻回到「正在查看」；有本机内容的持有者保留 typing，交给 3 分钟窗口。
      const mirrorOnly = sharedDraft.state === 'reader' && !sharedDraft.hasPendingChanges;
      const empty = isComposerDocEmpty(ed.getJSON()) && pendingUploads.length === 0;
      if (empty || mirrorOnly) presence.noteViewing();
    });
    editorInstance = ed;
    editor = ed;
    return () => {
      ed.destroy();
      editorInstance = null;
      editor = null;
    };
  });

  /**
   * 渲染出的布局或按键变了就在新布局里重测：附件出现 / 清空（stacked 跟着变，
   * 不经编辑器事务）、发送键与语音键互换（hasContent，改变单行可用宽度）、引用条
   * 出现 / 消失。$effect 在 DOM 更新后运行；重测改 multiline 会让本 effect 再跑
   * 一次，判定有滞回，第二次结果不变即停（composer-multiline.test「settle」）。
   */
  $effect(() => {
    void stacked;
    void hasContent;
    void (replyTo !== null);
    untrack(() => measureMultiline());
  });

  /** 输入坞宽度变化（拖窗口等）时重测：单行可用宽度随药丸宽度变。 */
  $effect(() => {
    const pill = composerPillEl;
    if (pill === null) return;
    const ro = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width ?? pill.getBoundingClientRect().width;
      if (lastPillWidth === 0) {
        lastPillWidth = width;
        return;
      }
      if (Math.abs(width - lastPillWidth) < 0.5) return;
      lastPillWidth = width;
      measureMultiline();
    });
    ro.observe(pill);
    return () => {
      ro.disconnect();
      if (remasureAfterCollapse !== null) {
        cancelAnimationFrame(remasureAfterCollapse);
        remasureAfterCollapse = null;
      }
    };
  });

  /** 会话草稿的按会话缓存：水合（JSON → 编辑器）与保存（编辑器 → JSON）。 */
  let activeDraftKey: string | null = null;
  /** 本 Composer 的共享草稿会话（事件订阅 / 定时器随组件挂载生命周期）。 */
  $effect(() => {
    // 任务直注 / Connect IM 模式完全不进协作：不订阅远端草稿事件，也不上报在线。
    if (injectMode || connectMode) return;
    sharedDraft.start();
    return () => sharedDraft.stop();
  });
  /** 组件卸载时清掉本输入框的在线状态 / 释放草稿租约（切换视图 / 关闭看板对话）。 */
  $effect(() => () => {
    if (injectMode || connectMode) return;
    presence.leave(presenceSource);
    sharedDraft.leave(presenceSource);
  });
  $effect(() => {
    // Connect IM 模式不复用对话草稿管道：不碰 composerDrafts / presence / sharedDraft。
    if (connectMode) return;
    // 草稿键：对话按会话 id，任务直注用 `task:<id>`（同库不同键，互不串台）。
    // T7 融合视图：草稿键保持会话 id（shared-draft 的 RPC 需要真实 id；
    // composerDrafts 的协作身份 / 附件 RPC 经 setRpcSource 按来源路由）。
    const conversationSource = chatSession.source;
    const draftsKey = injectMode
      ? injectTaskId === null
        ? null
        : taskDraftKey(injectTaskId)
      : (chatSession.view?.conversation.id ?? null);
    const ed = editor;
    const currentDoc = docJson;
    const currentMentionTokens = mentionTokens;
    const currentReply = replyTo;
    if (!injectMode) {
      composerDrafts.setRpcSource(conversationSource);
      // D119：进入 / 切换会话即上报在线状态（同一会话重复调用幂等）。
      presence.enter(draftsKey, presenceSource, conversationSource);
      // D120：加载共享草稿并 claim（被占用则转只读镜像）。
      void sharedDraft.enter(draftsKey, presenceSource, conversationSource);
    }
    if (draftsKey !== activeDraftKey) {
      // 编辑器还没挂上时不能占住 activeDraftKey：否则编辑器出现后会走
      // saveComposerDoc 空文档分支，把 enter()/IDB 恢复的本地草稿盖掉。
      if (shouldDeferDraftHydration({ draftsKey, activeDraftKey, hasEditor: ed !== null })) {
        return;
      }
      activeDraftKey = draftsKey;
      if (draftsKey === null || ed === null) return;
      untrack(() => {
        composerDrafts.hydrate(draftsKey);
        const saved = composerDrafts.loadDraft(draftsKey);
        // 换会话（换任务）时回单行，按新草稿重新测量。
        multiline = false;
        if (remasureAfterCollapse !== null) {
          cancelAnimationFrame(remasureAfterCollapse);
          remasureAfterCollapse = null;
        }
        // 草稿缓存是编辑器原生 JSON：mention/列表节点原样回位，无需任何转换。
        // 换会话 = 换一段独立历史：不写历史、旧记录一起丢掉（不能撤销回上一段草稿）。
        // 水合是程序化回填（不是用户输入）：抑制共享草稿的 pending / 抢编辑权，
        // 否则每次进入会话都会把本地缓存当成脏内容覆盖服务端快照。
        applyingRemote = true;
        try {
          replaceComposerContent(ed, saved.doc);
        } finally {
          applyingRemote = false;
        }
        syncFromEditor(ed);
        // 引用回复是会话状态，任务直注没有它。
        if (!injectMode) chatSession.replyTo = saved.reply;
      });
      return;
    }
    if (draftsKey === null || ed === null) return;
    composerDrafts.saveComposerDoc(draftsKey, currentDoc, currentMentionTokens, currentReply);
  });

  /** 失去编辑权（自动交接 / 租约过期 / 发送后）时不再广播自己的光标。 */
  $effect(() => {
    if (sharedDraft.state !== 'owner') presence.clearSelection();
  });

  /**
   * 版本推进后重发一次光标，避免读端因 docVersion 落后而长期隐藏。只在本地
   * 没有未推送修改时发：pending 还在时选择位置属于尚未同步的文档（IME 组合期
   * 尤其明显），发给读端会画到错误行。
   */
  $effect(() => {
    const version = sharedDraft.version;
    const ed = editor;
    if (ed === null || !ed.isFocused) return;
    // IME 组合期 / pending 未清时，选择位置可能属于尚未同步的文档，不上报。
    if (
      !shouldReportRemoteSelection({
        owner: sharedDraft.state === 'owner',
        composing,
        hasPendingChanges: sharedDraft.hasPendingChanges,
      })
    ) {
      return;
    }
    const { from, to } = ed.state.selection;
    presence.noteSelection(from, to, version);
  });

  /** 服务端草稿被应用时切换编辑器内容（初载 / 读端镜像 / 发送后清空）。 */
  $effect(() => {
    if (connectMode) return;
    const revision = sharedDraft.revision;
    const ed = editor;
    // 组合结束计数只作依赖：IME 组合中被挡下的快照靠它重跑一次。
    void compositionEpoch;
    // 会话 id 只取当前值、不进依赖：Bot 消息到达会经 markRead /
    // conversation.updated 整体替换 view.conversation，追踪它会让本效果随
    // 每条新消息重跑（把正在键入的草稿清掉）。会话切换由 enter() 重置
    // loaded/doc 与后续 revision 推进驱动，这里不需要自己盯着会话。
    const conversationId = untrack(() => chatSession.view?.conversation.id ?? null);
    // 组合结束的重跑不等于有新快照：没有新 revision 时绝不碰编辑器（否则会
    // 拿发送清空后的旧快照覆盖刚上屏的拼音）。判定与回归场景见
    // composer-shared-snapshot.ts。
    const decision = decideSharedSnapshot({
      revision,
      seenRevision: seenSharedDraftRevision,
      composing,
      injectMode,
      hasEditor: ed !== null,
      loaded: sharedDraft.loaded,
      docConversationId: sharedDraft.docConversationId,
      conversationId,
      dirty: conversationId !== null && untrack(() => composerDrafts.isDirty(conversationId)),
    });
    seenSharedDraftRevision = decision.seenRevision;
    // conversationId 已由判定保证非空；再判一次只为给下面的闭包收窄类型。
    if (!decision.apply || ed === null || conversationId === null) return;
    const doc = sharedDraft.doc;
    if (doc === null) return;
    // 逐字节比较之外补空文档等价：两端空（含 content:[] 与空段落两种形状）
    // 时不动编辑器，避免服务端清空快照反复 setContent。
    const current = ed.getJSON();
    if (
      JSON.stringify(current) === JSON.stringify(doc) ||
      (isComposerDocEmpty(current) && isComposerDocEmpty(doc))
    ) {
      return;
    }
    // 空服务端快照不要盖掉编辑器里已恢复的本地正文。不能依赖 hasContent：
    // #apply → applyServerDraft 会先把 runtime 清成空，再推 revision，届时
    // hasContent 已是 false，旧守卫形同虚设。但发送 / 远端发送清空是权威空：
    // 即使编辑器被迟到快照回填过也必须清掉（否则已发送正文残留在输入框）。
    if (
      shouldProtectEditorFromEmptySnapshot({
        docEmpty: isComposerDocEmpty(doc),
        editorEmpty: isComposerDocEmpty(current),
        authoritativeClear:
          sharedDraft.clearedRevision === revision &&
          sharedDraft.clearedConversationId === conversationId,
      })
    ) {
      return;
    }
    untrack(() => {
      applyingRemote = true;
      try {
        // 服务端快照同样是程序化换内容：不进撤销栈，也不留旧历史。
        replaceComposerContent(ed, doc);
        syncFromEditor(ed);
        // 重建状态会把远端光标（插件 state）清成 null，替换后补画一次。
        paintRemoteCaret(ed);
        chatSession.replyTo = composerDrafts.loadDraft(conversationId).reply;
        composerDrafts.setSyncState(conversationId, {
          version: sharedDraft.version,
          dirty: false,
        });
      } finally {
        applyingRemote = false;
      }
    });
  });

  /** 回复 / 附件变化不走编辑器 update，单独同步到共享草稿。 */
  $effect(() => {
    const ed = editor;
    const conversationId = chatSession.view?.conversation.id ?? null;
    void replyTo;
    void pendingUploads;
    if (
      injectMode ||
      ed === null ||
      conversationId === null ||
      applyingRemote ||
      sharedDraft.state !== 'owner'
    ) {
      return;
    }
    noteSharedDraftChange(ed);
  });

  /** 空闲租约（上一位编辑者离开 / 刚清空）时，聚焦中的输入框自动接管。 */
  $effect(() => {
    if (sharedDraft.state !== 'no-owner') return;
    const ed = editor;
    if (ed !== null && ed.isFocused) void sharedDraft.claimIfFree();
  });

  /**
   * 读端绘制租约持有者的远端光标（docVersion 必须匹配）。远端光标是插件 state，
   * 内容被程序化替换（重建状态清历史）后会回到 null，所以替换之后也要补画一次。
   */
  function paintRemoteCaret(ed: Editor): void {
    const owner = sharedDraft.owner;
    if (sharedDraft.state !== 'reader' || owner === null) {
      setRemoteCaret(ed, null);
      return;
    }
    setRemoteCaret(ed, remoteCaretFrom(presence.entries, owner.id, sharedDraft.version));
  }

  $effect(() => {
    const ed = editor;
    if (ed === null) return;
    paintRemoteCaret(ed);
  });

  /**
   * 输入框回填（两条会话行为，任务直注没有这条通路）：
   * - at='end'：撤回回填（ChatMessageRow 经 session.requestComposerInsert 请求），
   *   把撤回消息的正文交回输入框，语义与语音转写回填一致——已有内容则空格
   *   追加，焦点落到结尾；
   * - at='cursor'：消息选区「插入到输入框」（SelectionPinToolbar 经
   *   session.requestComposerInsertAtCursor 请求），插到输入框光标处（聚焦且
   *   有选区时替换选区，失焦时忽略陈旧选区折叠到末尾），插入后焦点回到输入
   *   框（见 selection-insert.ts）。
   * 消费即清引用；nonce 让同文本的两次请求也会各触发一次。编辑器不可用
   * （语音模式卸载编辑器等）时 cursor 请求也要消费掉并提示，不能挂起等编辑器
   * 重建后突然插入或跨会话残留；end 回填仍等编辑器就绪。
   */
  $effect(() => {
    const insertion = chatSession.composerInsertion;
    const ed = editor;
    if (connectMode) return;
    if (injectMode || insertion === null) return;
    if (ed === null) {
      if (insertion.at === 'cursor') {
        chatSession.composerInsertion = null;
        toast.error(t('messages.selectionInsertUnavailable'));
      }
      return;
    }
    chatSession.composerInsertion = null;
    if (insertion.at === 'cursor') {
      insertSelectionIntoComposer(ed, insertion.text);
      return;
    }
    ed.commands.insertContent(!composerEmpty ? ` ${insertion.text}` : insertion.text);
    ed.commands.focus('end');
  });

  /**
   * 防重入（按会话分闸）：同一会话上传未完成时连按两次 Enter / 点发送，第二次直接
   * 忽略；会话 A 还在等上传时切到 B，B 的发送不受 A 影响。
   */
  const sendGuard = createSendGuard();

  /**
   * 附件失效提示（INVALID_INPUT 判因后）：摘 chip + 按因给说法。文字直发与语音
   * 消息发送（performComposerSend 的 onAttachmentIssue）共用，不复制两份。
   */
  function attachmentIssueReporter(conversationId: string): (issue: AttachmentIssue) => void {
    return (issue) => {
      const nameOf = (id: string): string =>
        composerDrafts.uploadsOf(conversationId).find((upload) => upload.attachmentId === id)
          ?.fileName ?? id;
      composerDrafts.discardAttachments(conversationId, issue);
      if (issue.sent.length > 0) {
        toast.error(
          t('composer.attachmentIssueSent', {
            names: issue.sent.map(nameOf).join(listSeparator()),
          }),
        );
      }
      if (issue.missing.length > 0) {
        toast.error(
          t('composer.attachmentIssueMissing', {
            names: issue.missing.map(nameOf).join(listSeparator()),
          }),
        );
      }
    };
  }

  /**
   * 直发当前内容（docs/design/01-conversation.md 输入与发送）。markdown/提及/
   * 引用在进 await 前捕获，编辑器同步清空——对齐原 textarea 的键入语义：
   * 清空放在异步发送之后会把用户接着键入的新内容抹掉。缺设置门禁拦下时不清空、
   * 不上传：内容原样留在输入框，设置完成后用户再按一次发送。
   *
   * 编排见 composer-send.ts：等上传落定后重新判空；附件 chip 发送成功才摘，
   * 失败则回填文本（chip 本就没动）；整个过程由 sendGuard 防重入。
   */
  // --- Connect IM 模式（connect 适配器）：文本 / 附件发送走宿主回调 -----------

  /** Connect 文本发送在途（防重入）。 */
  let connectSending = $state(false);
  /** Connect 附件发送在途（+ 键 / 粘贴 / 拖入）。 */
  let connectAttaching = $state(false);
  /** Connect 发送闸：文本发送与附件发送共用（附件发送在途按 Enter 不会再发一遍 caption）。 */
  const connectSendBusy = $derived(
    isConnectSendBusy({ sending: connectSending, attaching: connectAttaching }),
  );

  /**
   * 右侧按钮位：录音胶囊 > 空输入的语音键 > 发送键（纯逻辑在 composer-inject.ts）。
   * Connect 发送在途时占住发送键位（禁用 + 转圈），不让位给空输入的语音键。
   */
  const rightAction = $derived(
    composerRightAction({
      recording: recording !== null || voiceBusy,
      hasContent: hasContent || (connectMode && connectSendBusy),
      voiceKeyVisible,
    }),
  );

  /** Connect 发送失败回填：把发送前清掉的内容放回编辑器。 */
  function restoreConnectContent(ed: Editor, doc: JSONContent): void {
    if (editor !== ed || ed.isDestroyed) return;
    if (ed.isEmpty) {
      replaceComposerContent(ed, doc);
    } else if (doc.content !== undefined && doc.content.length > 0) {
      insertComposerContentQuietly(ed, doc.content);
    }
    syncFromEditor(ed);
  }

  /**
   * Connect IM 文本发送：取编辑器纯文本（真人聊天是纯文本，不做 markdown 转换）；
   * 内容进 await 前捕获并同步清空，失败回填并 toast 错误信息。
   */
  async function sendConnectText(): Promise<void> {
    const ed = editor;
    const adapter = connect;
    if (ed === null || adapter === undefined || adapter === null || connectSendBusy) return;
    // 切会话后的残留调用直接丢弃，不把内容发进别的会话。
    if (!isConnectTargetCurrent(adapter)) return;
    const sendConversationId = adapter.conversationId;
    const text = ed.getText({ blockSeparator: '\n' });
    if (text.trim().length === 0) return;
    const docSnapshot = ed.getJSON();
    clearingAfterSend = true;
    try {
      clearComposerContent(ed);
    } finally {
      clearingAfterSend = false;
    }
    connectSending = true;
    try {
      await adapter.sendText(text);
    } catch (error) {
      // 失败回填只在仍停留在发起会话时执行：切到别的会话后丢弃，避免旧文本落进新会话输入框。
      if (shouldRestoreConnectDraft(sendConversationId, connect?.conversationId ?? null)) {
        restoreConnectContent(ed, docSnapshot);
      }
      toast.error(
        error instanceof Error && error.message ? error.message : t('common.actionFailed'),
      );
    } finally {
      connectSending = false;
    }
  }

  /**
   * Connect IM 附件发送（+ 键 / 粘贴 / 拖入）：输入框当前文本作为图片 / 视频说明
   * （caption），发出成功后清空；与 Connect 原附件发送一致。
   */
  async function sendConnectFiles(files: File[]): Promise<void> {
    const adapter = connect;
    const ed = editor;
    if (adapter === undefined || adapter === null || files.length === 0) return;
    if (connectSendBusy) return;
    if (!isConnectTargetCurrent(adapter)) return;
    const sendConversationId = adapter.conversationId;
    const caption = ed === null || ed.isDestroyed ? '' : ed.getText({ blockSeparator: '\n' });
    connectAttaching = true;
    try {
      const result = await sendConnectAttachmentBatch(files, {
        target: adapter,
        caption,
        send: (file, fileCaption) => adapter.sendAttachment(file, fileCaption),
      });
      if (result.aborted) {
        // 发送途中切了会话：剩余文件丢弃并提示，已发出的保留。
        toast.error(t('connectIm.sendFailed'));
      }
      const liveEditor = ed !== null && !ed.isDestroyed ? ed : null;
      // 多文件批次途中切会话中止时（caption 已随首条发出）：仅当编辑器内容仍等于
      // 发出时的快照才清空，避免把残留文本误发到切换后的新会话。
      const editorMatchesCaption =
        liveEditor !== null && liveEditor.getText({ blockSeparator: '\n' }) === caption;
      const shouldClearCaption =
        result.sent > 0 &&
        caption.trim() !== '' &&
        liveEditor !== null &&
        (result.aborted
          ? editorMatchesCaption
          : shouldRestoreConnectDraft(sendConversationId, connect?.conversationId ?? null));
      if (shouldClearCaption && liveEditor !== null) {
        clearingAfterSend = true;
        try {
          clearComposerContent(liveEditor);
        } finally {
          clearingAfterSend = false;
        }
      }
    } catch (error) {
      toast.error(
        error instanceof Error && error.message ? error.message : t('common.actionFailed'),
      );
    } finally {
      connectAttaching = false;
    }
  }

  /** 发送框里是否已经出现「下一条草稿」（清空后新键入或新加附件）。 */
  function hasNextComposerDraft(ed: Editor, conversationId: string): boolean {
    if (chatSession.view?.conversation.id !== conversationId) return false;
    if (!ed.isDestroyed && !isComposerDocEmpty(ed.getJSON())) return true;
    return composerDrafts.uploadsOf(conversationId).length > 0;
  }

  /**
   * 乐观发送（docs/design/01-conversation.md「输入与发送」）：按下发送后
   * 待发消息立刻上屏（按成功样式渲染），输入框 / 附件 chips / 引用当场清空，
   * 后台继续上传与投递；失败时消息留在列表里显示失败提示（重试 / 撤回）。
   * 附件 chips 连同在途上传任务一起交给待发消息（composerDrafts.takeUploadsForSend）。
   */
  async function sendCurrent(): Promise<void> {
    if (connectMode) return sendConnectText();
    if (injectMode) return sendInjected();
    const ed = editor;
    const conversationId = chatSession.view?.conversation.id;
    if (ed === null || !conversationId) return;
    if (sendGuard.isBusy(conversationId)) return;
    /** 每次 await 之后复检：用户可能已经切走 / 编辑器被重建。 */
    const stillCurrent = (): boolean =>
      editor === ed && !ed.isDestroyed && chatSession.view?.conversation.id === conversationId;
    // 等共享草稿的 get + claim 落定，避免在 loading 窗口里读到旧版本。
    await sharedDraft.whenReady();
    if (!stillCurrent()) return;
    // 自动交接：只读 / 空闲端发送前先拿编辑权（无「接管」按钮）。断线时保持
    // 旧行为直接发消息，不挡住用户。
    if (sharedDraft.state !== 'owner') {
      const claimed = await sharedDraft.claimForEdit();
      if (!claimed && sharedDraft.state !== 'offline') {
        toast.error(t('collab.sendClaimFailed'));
        return;
      }
      // claim 可能应用了比本地镜像更新的服务端快照：等编辑器落定再取正文。
      if (claimed) await tick();
      if (!stillCurrent()) return;
    }
    const viaCollab = sharedDraft.state === 'owner';
    const markdown = composerDocToMarkdown(ed.getJSON());
    const trimmed = markdown.trim();
    if (trimmed.length === 0 && pendingUploads.length === 0) return;
    if (chatSession.gateForSend()) return;
    const tokens = mergeMentionTokens(ed.getJSON(), markdown, mentionTargets);
    const replyToId = replyTo?.id ?? null;
    const replyRef = replyTo;
    const docSnapshot = ed.getJSON();
    const source = chatSession.viewSource;
    await sendGuard.run(conversationId, async () => {
      if (!stillCurrent()) return;
      // 附件 chips 从输入框草稿摘下，连同在途上传任务交给待发消息（乐观上屏时
      // 按成功样式展示本地预览，后台等上传落定后继续发送）。
      const uploads = composerDrafts.takeUploadsForSend(conversationId);
      // 清空且丢掉历史：已发送的内容不留在撤销栈里（否则 Cmd+Z 会先吃掉
      // 一段属于「上一段内容」的空撤销）。清空是程序化操作，不算「正在输入」。
      clearingAfterSend = true;
      try {
        clearComposerContent(ed);
      } finally {
        clearingAfterSend = false;
      }
      presence.noteViewing();
      // 只清「这次发送的」引用：与下一条草稿的引用互不影响。
      if (replyToId !== null) {
        if (chatSession.replyTo?.id === replyToId) chatSession.replyTo = null;
        composerDrafts.clearReply(conversationId, replyToId);
      }
      // 首次投递优先走共享草稿通道（与发送原子清草稿 / 释放租约）；通道不可用
      // （切会话 / 草稿被接管 / 过期）时由待发队列退回 messages.send 直发。
      const draftSend = viaCollab
        ? (payload: PendingSendPayload) =>
            sharedDraft.send(
              {
                conversationId: payload.conversationId,
                text: payload.text,
                ...(payload.mentions !== undefined ? { mentions: payload.mentions } : {}),
                ...(payload.replyTo !== undefined ? { replyTo: payload.replyTo } : {}),
                ...(payload.attachmentIds !== undefined
                  ? { attachmentIds: payload.attachmentIds }
                  : {}),
                ...(payload.voiceMode === true ? { voiceMode: true } : {}),
                ...(payload.messageId !== undefined ? { messageId: payload.messageId } : {}),
                ...(payload.precedingMessages !== undefined
                  ? { precedingMessages: payload.precedingMessages }
                  : {}),
              },
              { keepLocalDraft: hasNextComposerDraft(ed, conversationId) },
            )
        : null;
      chatSession.enqueueOptimisticSend({
        source,
        conversationId,
        text: trimmed,
        mentions: tokens,
        replyTo: replyToId,
        client: { id: clientIdentity.id, name: clientIdentity.name },
        uploads,
        restore: { doc: docSnapshot, mentions: tokens, reply: replyRef },
        draftSend,
        // INVALID_INPUT 且带附件时复用草稿的 attachments.status 判因（按发送时的来源）。
        inspectAttachments: (attachmentIds) =>
          composerDrafts.inspectAttachments(conversationId, attachmentIds, conversationId, source),
        // 共享草稿通道不可用退回直发成功后，尽力清掉服务端残留草稿行。
        onDirectFallback: viaCollab
          ? () => sharedDraft.clearAfterDirectSend(conversationId, source)
          : null,
      });
    });
  }

  /**
   * 撤回失败待发消息（ChatMessageRow 的撤回 icon → ChatSession.requestPendingWithdraw
   * → 这里消费）：输入框已有内容时先弹覆盖确认框；确认后把消息内容（文本 /
   * 附件 chips / 引用）覆盖回输入框，同时把待发消息从列表移除。
   */
  let pendingWithdrawConfirm = $state<{ localId: string } | null>(null);

  function performWithdrawPending(localId: string): void {
    const ed = editor;
    const conversationId = chatSession.view?.conversation.id ?? null;
    if (ed === null || ed.isDestroyed || conversationId === null) return;
    const withdrawn = chatSession.withdrawPending(localId);
    if (withdrawn === null) return;
    const { pending, files } = withdrawn;
    // 覆盖：先清掉输入框里现有的附件 chips（摘掉并 detach，不留孤儿）。
    for (const upload of composerDrafts.uploadsOf(conversationId)) {
      void composerDrafts.removeUpload(conversationId, upload.key);
    }
    const restoredChips: PendingUpload[] = [];
    const reuploadFiles: File[] = [];
    for (const attachment of pending.attachments) {
      const file = files.get(attachment.key) ?? null;
      if (attachment.attachmentId !== null) {
        restoredChips.push({
          key: `att_${attachment.attachmentId}`,
          fileName: attachment.fileName,
          mime: attachment.mime,
          size: attachment.size,
          state: 'ready',
          attachmentId: attachment.attachmentId,
          previewUrl: attachment.previewUrl,
          ownsPreviewUrl: attachment.ownsPreviewUrl,
          file,
        });
        continue;
      }
      if (file !== null) {
        if (attachment.ownsPreviewUrl && attachment.previewUrl !== null) {
          URL.revokeObjectURL(attachment.previewUrl);
        }
        reuploadFiles.push(file);
        continue;
      }
      restoredChips.push({
        key: `att_error_${attachment.key}`,
        fileName: attachment.fileName,
        mime: attachment.mime,
        size: attachment.size,
        state: 'error',
        attachmentId: null,
        previewUrl: attachment.previewUrl,
        ownsPreviewUrl: attachment.ownsPreviewUrl,
      });
    }
    composerDrafts.restoreUploads(conversationId, restoredChips);
    if (reuploadFiles.length > 0) composerDrafts.uploadFiles(conversationId, reuploadFiles);
    applyingRemote = true;
    try {
      replaceComposerContent(ed, pending.restore.doc);
      syncFromEditor(ed);
    } finally {
      applyingRemote = false;
    }
    chatSession.replyTo = pending.restore.reply;
    composerDrafts.saveComposerDoc(
      conversationId,
      pending.restore.doc,
      pending.restore.mentions,
      pending.restore.reply,
    );
    noteSharedDraftChange(ed, { doc: pending.restore.doc, tokens: pending.restore.mentions });
    ed.commands.focus('end');
  }

  // 消费撤回请求：输入框有内容先确认覆盖（用户同意才撤回），空输入框直接撤回。
  $effect(() => {
    const request = chatSession.pendingWithdrawRequest;
    if (request === null || connectMode) return;
    chatSession.pendingWithdrawRequest = null;
    if (injectMode) return;
    const ed = editor;
    const conversationId = chatSession.view?.conversation.id ?? null;
    if (ed === null || ed.isDestroyed || conversationId === null) return;
    const pending = untrack(() => pendingSends.get(request.localId));
    if (
      pending === null ||
      pending.state !== 'failed' ||
      pending.conversationId !== conversationId ||
      pending.source !== chatSession.viewSource
    ) {
      return;
    }
    const hasExisting = untrack(
      () => !isComposerDocEmpty(ed.getJSON()) || pendingUploads.length > 0,
    );
    if (hasExisting) {
      pendingWithdrawConfirm = { localId: pending.localId };
      return;
    }
    performWithdrawPending(pending.localId);
  });

  async function onSendClick(): Promise<void> {
    if (readOnly) return;
    await sendCurrent();
  }

  // --- 任务直注（D115）：复用同一输入坞，发送走 tasks.inject ------------------

  /** 注入发送进行中（一个输入坞只对应一个任务，不必按会话分闸）。 */
  let injectSending = $state(false);

  /**
   * 任务直注发送：内容进 await 前捕获并同步清空编辑器（与对话发送同语义，
   * 不会抹掉用户接着键入的内容）；失败回填，成功按 delivered / queued 给
   * 与旧输入坞一致的 toast。指令上限由 CharacterCount 在编辑器层拦住。
   * D115 附件直注：先等在途上传落定，附件 id 随注入直发——纯附件（无文本）
   * 也允许；成功后摘 chip，INVALID_INPUT 时按 attachments.status 判因。
   */
  async function sendInjected(): Promise<void> {
    const ed = editor;
    const taskId = injectTaskId;
    if (ed === null || taskId === null) return;
    if (readOnly || injectSending) return;
    const content = injectContentState(composerDocToMarkdown(ed.getJSON()));
    if (content.overLimit) return;
    const docSnapshot = ed.getJSON();
    const draftsKey = taskDraftKey(taskId);
    const reportAttachmentIssue = attachmentIssueReporter(draftsKey);
    // 空内容（无文本、无附件 chip）不发送——编辑器不动。
    if (!content.sendable && composerDrafts.uploadsOf(draftsKey).length === 0) return;
    injectSending = true;
    clearComposerContent(ed);
    try {
      // 等在途上传落定（就绪 chip 不摘，发送成功才 commitSent）。
      const attachmentIds = await composerDrafts.settle(draftsKey);
      if (!content.sendable && attachmentIds.length === 0) {
        // 上传全部失败且没有文本：恢复编辑器内容（错误 chip 留给用户手动移除）。
        restoreInjectedContent(ed, docSnapshot, draftsKey);
        return;
      }
      const delivery = await tasks.inject(taskId, content.text, attachmentIds, injectSource);
      composerDrafts.commitSent(draftsKey, attachmentIds);
      if (delivery === 'queued') {
        // queued 有两种成因（外部智能体拒绝 steer / 任务已在收尾），条目只存
        // 二值 delivery，渲染端区分不了——用中性文案，两种成因下都准确。
        toast.warning(t('task.run.injectQueued'));
      } else {
        toast.success(t('task.run.injectSent'));
      }
    } catch (error) {
      restoreInjectedContent(ed, docSnapshot, draftsKey);
      const code = (error as { code?: string } | undefined)?.code;
      if (code === 'INVALID_INPUT') {
        // 与直发同款判因：归属 / 占用问题摘掉失效 chip 并按因提示（只查有
        // attachmentId 的 chip——上传失败的 chip 没有 id，别让空串进 missing）。
        const ids = composerDrafts
          .uploadsOf(draftsKey)
          .flatMap((upload) => (upload.attachmentId !== null ? [upload.attachmentId] : []));
        const issue = await composerDrafts.inspectAttachments(draftsKey, ids).catch(() => null);
        if (issue !== null && (issue.missing.length > 0 || issue.sent.length > 0)) {
          reportAttachmentIssue(issue);
        }
      }
      toast.error(errorText(code, t('task.run.injectFailed')));
    } finally {
      injectSending = false;
    }
  }

  /**
   * 注入失败：把发送前清掉的内容放回。用户等待期间已键入新内容时旧内容插到
   * 最前面；编辑器已不在了（视图已销毁）就写回任务草稿键，回来仍可见。
   */
  function restoreInjectedContent(ed: Editor, doc: JSONContent, draftsKey: string): void {
    if (editor !== ed || ed.isDestroyed) {
      const cached = composerDrafts.loadDraft(draftsKey);
      if (isComposerDocEmpty(cached.doc)) {
        composerDrafts.saveComposerDoc(draftsKey, doc, collectMentionTokens(doc), cached.reply);
      }
      return;
    }
    if (ed.isEmpty) {
      replaceComposerContent(ed, doc);
    } else if (doc.content !== undefined && doc.content.length > 0) {
      insertComposerContentQuietly(ed, doc.content);
    }
    syncFromEditor(ed);
  }

  // --- 语音输入（docs/design/26-voice-input.md）-------------------------------

  $effect(() => {
    if (recording === null) return;
    const startedAt = recording.startedAt;
    const timer = setInterval(() => {
      recordingElapsed = Date.now() - startedAt;
    }, 200);
    return () => clearInterval(timer);
  });

  // 录音中 Esc 取消（走仲裁器，优先级在所有覆盖层之下：有层开着时 Esc 先关那一层，
  // 不会一次 Esc 既取消录音又关掉层）；组件卸载（切会话/关窗）丢弃录音并释放麦克风。
  $effect(() => {
    if (recording === null) return;
    return registerEscapeLayer({
      priority: ESCAPE_PRIORITY.inline,
      onEscape: () => void finishRecording(false),
    });
  });
  // 语音模式 Esc 分档（53 号）：recording 中 = 取消录音丢弃，其余态 = 退出语音
  // 模式。同样走 inline 档——覆盖层开着时 Esc 先关那层（两态互斥，不会同时注册）。
  $effect(() => {
    if (!voiceModeOwned) return;
    return registerEscapeLayer({
      priority: ESCAPE_PRIORITY.inline,
      onEscape: () => {
        if (escapeActionForVoiceMode(voiceMode.phase) === 'cancel-recording') {
          cancelVoiceModeRecording();
        } else {
          exitVoiceMode();
        }
      },
    });
  });
  $effect(() => () => {
    recordingSession += 1;
    clearVoiceModeRecordingTimers();
    activeRecording?.cancel();
    activeRecording = null;
    // 语音模式随组件卸载退出（状态复位即可，录音资源上面已释放）；非归属
    // 实例卸载不得关掉别人的语音模式。core 的即时态一并清（卸载后不会再有人
    // 发退出同步）。
    //
    // 归属判定不能用 view 派生：CardChat / chat.close / leaveCurrent 会在组件
    // 卸载前先 session.clear()（view=null），此时 voiceModeOwned 已是 false，
    // 会漏掉退出与 core 同步（审查 P2）。用进入时登记的会话 id + 当前 owner
    // 双重核对：别的实例后来抢了归属（owner 不同）就不动它。
    const ownedConversationId =
      enteredVoiceModeConversationId !== null &&
      voiceMode.active &&
      voiceMode.ownerConversationId === enteredVoiceModeConversationId
        ? enteredVoiceModeConversationId
        : null;
    if (ownedConversationId !== null) {
      voiceMode.exit();
      speechAudio.stop(); // 在播 / 在途取源一并收场（不随组件销毁后突然出声）
      syncCoreVoiceMode(ownedConversationId, false);
    }
  });
  // 切换会话 = 退出语音模式（会话内即时态，不跨会话，53 号 D106）：停录音、
  // 释放流；文字草稿按会话缓存原样保留。
  let voiceModeConversationId: string | null = null;
  /**
   * 本实例进入语音模式时登记的会话（53 号修订 v3 审查 P2）：卸载清理不能
   * 依赖 view 派生（session.clear 会先置空 view），用这个值 + 当前 owner 核对。
   */
  let enteredVoiceModeConversationId: string | null = null;
  /**
   * 自动播报的列表水位（53 号修订 v3）：进入语音模式时记下当前最大 seq，之后
   * 只播消息列表里新增的可见 bot 文本——不补播历史，也不依赖 message.created
   * 事件是否及时到达（审查：自动播放失败时以列表为源的兜底）。
   */
  let voiceAnnounceSinceSeq = 0;
  $effect(() => {
    const conversationId = chatSession.view?.conversation.id ?? null;
    const previous = voiceModeConversationId;
    voiceModeConversationId = conversationId;
    // 归属门禁：只有本实例曾是本次语音模式的归属会话才退出——否则隐藏的
    // 项目会话 Composer 一切会话就会把卡片对话的语音模式关掉（P2 同源）。
    const ownedBefore = voiceMode.active && voiceMode.ownerConversationId === previous;
    if (ownedBefore && previous !== null && conversationId !== previous) exitVoiceMode();
  });
  // readOnly 动态翻转（卡片会话可在打开中被置 readOnly/blocked，ChatView /
  // CardChat 直接下传 prop）：{#if readOnly} 分支会顶掉语音条——没有关闭键可
  // 点，状态机却仍 active。在这里主动退出（含停录音释放流），与切换会话同语义。
  $effect(() => {
    if (readOnly && voiceModeOwned) exitVoiceMode();
  });

  // 录音中麦克风被停用（设置页取消勾选）：立即取消，hub 同时已切断轨道（D76-5）。
  $effect(() => {
    if (sensors.state.microphone.enabled) return;
    if (recording !== null) void finishRecording(false);
    if (voiceModeOwned && voiceMode.phase === 'recording') cancelVoiceModeRecording();
  });

  function openHardwareSettings(): void {
    shell.openSettings('hardware');
  }

  /**
   * 传感器链路（26 号 §录音管道 / 31 号传感器层；文字语音输入与语音对话模式
   * 共用的同一条链路，勿复制粘贴）：隐私总闸 → TCC 授权门 → sensors.open
   * ('microphone') → startVoiceRecording。失败 toast、设备回退提示、会话号
   * 失效检查都在这里；拿到录音写入模块级 activeRecording（组件卸载 cleanup
   * 统一释放）。返回 false = 没开始录音（原因已提示，或已被后续会话作废）。
   */
  async function acquireRecording(
    session: number,
    onLevel: (level: number) => void,
  ): Promise<boolean> {
    // 启用开关是隐私总闸（D76-5）：停用时不采集，提示去「设置 → 硬件」启用。
    if (!sensors.state.microphone.enabled) {
      toast.error(t('composer.micDisabled'), {
        action: { label: t('composer.micOpenHardware'), onClick: openHardwareSettings },
      });
      return false;
    }
    // TCC 授权门：not-determined 时在这里拉起系统授权弹框；被拒后系统永远
    // 不会再弹，只能 toast + 深链系统设置（docs/design/26-voice-input.md）。
    let access: Awaited<ReturnType<typeof sensors.ensureAccess>>;
    try {
      access = await sensors.ensureAccess('microphone');
    } catch {
      toast.error(t('composer.voiceMicUnavailable'));
      return false;
    }
    if (access !== 'granted') {
      if (access === 'denied') {
        toast.error(t('composer.micDenied'), {
          action: {
            label: t('composer.micOpenSettings'),
            onClick: () => sensors.openSettings('microphone'),
          },
        });
      } else {
        toast.error(t('composer.voiceMicUnavailable'));
      }
      return false;
    }
    let fellBack: boolean;
    let acquired: ActiveRecording;
    try {
      // 每次按录取当前设备偏好（设置页「硬件」分区可换设备；空 = 系统默认）。
      const opened = await sensors.open('microphone');
      // 拿到流即统一停播（修订 v2 V2-3 P2-1）：播报队列与手动朗读共用
      // speech-audio 唯一声道，录音开采时扬声器必须让位（否则麦克风采到的
      // 是自己 TTS 的回声）——idle 态的播报正卡在「playing 但 phase=idle」
      //（手动朗读），interruptSpeech 对它 no-op，只能在这里停。stop() 把在播
      // 请求以「被抢占」收场（ended resolve 不挂起、不误报失败，onPreempted
      // 的 epoch 守卫保证与 interruptSpeech 双触发只作废一次）；语音模式
      // speaking 的清队收尾仍由 startVoiceModeRecording 的 interruptSpeech
      // 负责（队列语义与裸停音频正交）。TCC 等待期（open 之前）不打断。
      speechAudio.stop();
      try {
        acquired = await startVoiceRecording(opened.stream, onLevel);
      } catch (error) {
        for (const track of opened.stream.getTracks()) track.stop();
        throw error;
      }
      fellBack = opened.fellBack;
    } catch (error) {
      if (error instanceof SensorDisabledError) {
        toast.error(t('composer.micDisabled'), {
          action: { label: t('composer.micOpenHardware'), onClick: openHardwareSettings },
        });
        return false;
      }
      // 失败原因透传（getUserMedia / addModule 的底层异常），定位设备问题用。
      toast.error(
        t('composer.voiceMicFailed', {
          reason: error instanceof Error ? error.message : String(error),
        }),
      );
      return false;
    }
    if (session !== recordingSession) {
      // 授权弹框期间已有后续会话（finish / 退出语音模式 / 再次按录）：立即释放
      // 刚拿到的麦克风。
      acquired.cancel();
      return false;
    }
    activeRecording = acquired;
    // 所选设备不可用已回退系统默认：显式告知，不静默（D76）。
    if (fellBack) toast.warning(t('composer.micFellBack'));
    return true;
  }

  async function startRecording(): Promise<void> {
    if (
      !canStartVoiceInput({
        readOnly,
        recording: recording !== null,
        voiceBusy,
        hostVoiceBusy: connectHostVoiceBusy,
        starting: voiceStarting,
      })
    )
      return;
    if (!settingsStore.isCapabilityReady('asr')) {
      requestAsrSetup();
      return;
    }
    const session = ++recordingSession;
    // 进入 await（权限弹窗 + 开流）前先占「启动中」互斥位，宿主发语音据此禁用 / 拒绝。
    voiceStarting = true;
    try {
      const started = await acquireRecording(session, (level) => {
        if (recording !== null) recording.level = level;
      });
      if (!started) return;
      recording = { level: 0, startedAt: Date.now() };
      recordingElapsed = 0;
      // 60s 上限从真正开始采集起算（授权弹框期间不占时长）。
      maxRecordingTimer = setTimeout(() => void finishRecording(true), MAX_RECORDING_MS);
    } finally {
      voiceStarting = false;
    }
  }

  /**
   * ASR 未就绪：对话里置起设置卡（与语音模式入口同一口径）。任务直注没有设置卡
   * 入口，也不该碰会话，只提示（正常路径下语音键此时已不渲染，这里是快照
   * 中途失效的兜底）。
   */
  function requestAsrSetup(): void {
    if (connectMode) {
      connect?.onAsrUnavailable();
      return;
    }
    if (injectMode) {
      toast.error(t('task.run.injectVoiceUnavailable'));
      return;
    }
    chatSession.requestCapabilitySetup('asr');
  }

  /** 点击胶囊/到时限=停止并转写（send）；Esc/组件卸载=取消丢弃。 */
  async function finishRecording(send: boolean): Promise<void> {
    recordingSession += 1;
    const current = recording;
    recording = null;
    if (maxRecordingTimer !== null) {
      clearTimeout(maxRecordingTimer);
      maxRecordingTimer = null;
    }
    const active = activeRecording;
    activeRecording = null;
    if (current === null || active === null) return;
    if (!send) {
      active.cancel();
      return;
    }
    voiceBusy = true;
    try {
      const result = await active.stop();
      if (result.durationMs < MIN_RECORDING_MS) {
        toast.error(t('composer.voiceTooShort'));
        return;
      }
      // 转写及其错误处理都在 transcribeIntoComposer 内；这里只兜停采/编码的失败。
      await transcribeIntoComposer(result);
    } catch (error) {
      toast.error(
        t('composer.voiceRecordFailed', {
          reason: error instanceof Error ? error.message : String(error),
        }),
      );
    } finally {
      voiceBusy = false;
    }
  }

  /** mic 键路径：转写结果填入输入框（已有文本则追加）。 */
  async function transcribeIntoComposer(rec: VoiceRecording): Promise<void> {
    try {
      const result = (await core.call('media.transcribeSpeech', {
        audioBase64: rec.base64,
        audioMime: 'audio/wav',
      })) as { text: string };
      const transcript = result.text.trim();
      if (transcript.length === 0) {
        toast.error(t('composer.voiceNoSpeech'));
        return;
      }
      const ed = editor;
      if (ed !== null) {
        ed.commands.insertContent(!composerEmpty ? ` ${transcript}` : transcript);
        ed.commands.focus('end');
      }
    } catch (error) {
      if (isCapabilityError(error)) {
        requestAsrSetup();
        return;
      }
      toast.error(
        errorText(
          (error as { code?: string } | undefined)?.code,
          t('composer.voiceTranscribeFailed'),
        ),
      );
    }
  }

  // --- 语音对话模式（docs/design/53-voice-conversation.md，D106）------------
  // 输入坞原位切语音条（VoiceModeBar），说话停止后按 26 号「语音消息语义」
  // 发送：转写文本作消息正文 + WAV 音频附件。UI 状态在 voice-mode.svelte.ts
  //（四态状态机），录音传感器链路复用 acquireRecording，发送编排在
  // voice-send.ts（复用 performComposerSend / sendGuard）；Bot 播报（speaking
  // 态）见下方「Bot 播报」分段（队列在 voice-mode，依赖在此注入）。
  // 静音自动发送（修订 v2 V2-4）：端点检测状态机在 voice-mode（feedLevel 纯
  // 函数），本文件只接信号——待发送武装 2s 自动发送倒计时、5s 未说话自动取消。

  /** 入口可见性：仅私聊（direct / card）且非项目组；任务直注不需要语音对话。 */
  const voiceModeEntryVisible = $derived(!isProject && !injectMode);
  /** 录音中禁用入口（文字语音输入进行时不得切入语音模式）。 */
  const voiceModeEntryDisabled = $derived(recording !== null || voiceBusy);
  /**
   * 本实例是否接管语音模式（修订 v2 V2-5 审查 P2）：voiceMode 是模块单例，而
   * 主聊天与卡片对话两个 Composer 可同时挂载（项目会话的 ProjectView 只 CSS
   * 隐藏聊天体）——语音条渲染、播报入队、barge-in 武装与全部收尾路径都只归
   * 归属会话那个实例，否则隐藏实例会抢先把录音写进自己的会话。
   */
  const voiceModeOwned = $derived(
    !injectMode && !connectMode && voiceMode.owns(chatSession.view?.conversation.id ?? null),
  );

  /**
   * 语音模式即时态同步给 core（53 号修订 v3）：core 据此给对话轮注入
   * `<voice_conversation>` 回复规则、把 Bot 回复标记 origin:'voice'。失败只留
   * 痕（下一条语音消息发送时 core 会再次置真；模式本身不受影响）。
   */
  function syncCoreVoiceMode(conversationId: string, active: boolean): void {
    void core.call('conversations.setVoiceMode', { conversationId, active }).catch((error) => {
      console.warn('[kepcup] voice mode sync failed', { conversationId, active, error });
    });
  }

  /**
   * 连接（重）建立后重新声明当前语音模式：core 在本客户端的连接断开 / 被替换时
   * 会释放它持有的语音状态归属（避免 reload / 断线 / 页面被系统回收后残留的
   * 语音模式继续把该会话后续回合标成语音回复）；仍在语音模式里的页面在重连后
   * 重新置真，模式不因网络闪断丢失。
   */
  $effect(() =>
    core.onConnected(() => {
      if (!voiceMode.active) return;
      const owned = voiceMode.ownerConversationId;
      if (owned !== null) syncCoreVoiceMode(owned, true);
    }),
  );

  /**
   * 入口键：预检 asr 与 tts（缺哪个置哪张能力卡、不进入；快照未加载时放行，
   * 由 core 错误码兜底）。都 ready 才进入——语音模式内部不再处理缺能力。
   */
  function enterVoiceMode(): void {
    if (recording !== null || voiceBusy) return;
    const conversationId = chatSession.view?.conversation.id ?? null;
    if (conversationId === null) return; // 视图未载入：无归属会话，不进入
    if (!settingsStore.isCapabilityReady('asr')) {
      chatSession.requestCapabilitySetup('asr');
      return;
    }
    if (!settingsStore.isCapabilityReady('tts')) {
      chatSession.requestCapabilitySetup('tts');
      return;
    }
    // 刷新麦克风权限快照（修订 v2 V2-5 审查 P3）：barge-in 监听只在
    // permission === 'granted' 时武装（不在播报中弹 TCC），hub 启动时不查权限，
    // 不刷新会让本轮播报静默失去语音打断。
    void sensors.refresh('microphone');
    // 同一时刻只有一个语音模式会话（声音单例）：从别的会话进入时先释放旧
    // 归属，否则 core / 语音条会残留上一个会话（审查 P2）。
    const previousOwner = voiceMode.active ? voiceMode.ownerConversationId : null;
    if (previousOwner !== null && previousOwner !== conversationId) {
      syncCoreVoiceMode(previousOwner, false);
    }
    // 播报水位 = 进入时的最后一条：只自动播进入之后的新消息（不补播历史）。
    const messages = chatSession.view?.messages ?? [];
    voiceAnnounceSinceSeq = messages.reduce((max, message) => Math.max(max, message.seq), 0);
    voiceMode.enter(conversationId);
    enteredVoiceModeConversationId = conversationId;
    syncCoreVoiceMode(conversationId, true);
  }

  /**
   * 语音模式的录音一次性计时器统一清撤：60s 上限 + 待发送 2s 自动发送
   * （修订 v2 V2-4）。stop / cancel / exit / 卸载四类收尾路径都必须经过这里
   * ——待发送倒计时漏撤会在退出后误发一条语音消息。
   */
  function clearVoiceModeRecordingTimers(): void {
    if (maxRecordingTimer !== null) {
      clearTimeout(maxRecordingTimer);
      maxRecordingTimer = null;
    }
    autoSendCountdown.disarm();
  }

  /**
   * 退出语音模式：使在途 start 失效、停录音释放流，停掉在播 / 在途取源的音频，
   * 回文字输入（草稿保留），并同步 core（后续任务结果回合不再按语音模式回复）。
   */
  function exitVoiceMode(): void {
    if (!voiceMode.active) return;
    const conversationId = voiceMode.ownerConversationId;
    recordingSession += 1;
    clearVoiceModeRecordingTimers();
    activeRecording?.cancel();
    activeRecording = null;
    speechAudio.stop(); // 退出即静音：在途 TTS / 附件拉取一并作废
    voiceMode.exit();
    enteredVoiceModeConversationId = null;
    if (conversationId !== null) syncCoreVoiceMode(conversationId, false);
  }

  /** 语音条麦克风键（idle = 开始录音 / recording = 停止并转写发送 / speaking = 打断并录音）。 */
  function onVoiceModeMicClick(): void {
    const intent = micIntentFor(voiceMode.phase);
    if (intent === 'start' || intent === 'interrupt') void startVoiceModeRecording();
    else if (intent === 'stop-send') void stopVoiceModeRecording();
    // transcribing 禁用（识别在途）。
  }

  /**
   * 语音条录音：与文字语音输入同一条传感器链路（acquireRecording）。speaking
   * 态点麦克风也走这里——**拿到流之后**才打断播报（53 号风险 #1：TCC 授权弹框
   * 等待期播报继续，不在用户还没开口时白打断）。拿到流后的收尾分两层：
   * acquireRecording 里 speechAudio.stop() 停掉在响的音频（播报 / 语音气泡点击
   * 通吃，并作废在途取源；idle 态的手动播放只能靠它）；这里的 interruptSpeech
   * 再清播报队列（epoch 作废、phase 复位——queue 语义，裸停音频不覆盖；idle
   * 态 no-op）。
   */
  async function startVoiceModeRecording(): Promise<void> {
    if (!voiceModeOwned) return;
    if (voiceMode.phase !== 'idle' && voiceMode.phase !== 'speaking') return;
    const session = ++recordingSession;
    const started = await acquireRecording(session, (level) => {
      voiceMode.level = level;
      onVoiceModeLevel(level);
    });
    if (!started) return;
    // 拿到流才打断：停当前音频 + 清空未播队列（插话作废），随即进 recording。
    voiceMode.interruptSpeech();
    voiceMode.dispatch('record-started');
    // 60s 到点自动停止并转写发送；上限从真正开始采集起算（与文字语音输入一致）。
    maxRecordingTimer = setTimeout(() => void stopVoiceModeRecording(), MAX_RECORDING_MS);
  }

  /**
   * 录音电平 → 端点检测接线（修订 v2 V2-4）：映射电平喂状态机（feedLevel 内部
   * 只在 recording 相位生效），按一次性信号接自动收尾——待发送武装 2s 自动发送
   * 倒计时、重新开口撤销、5s 未说话自动取消（不干等 60s 上限）。
   */
  function onVoiceModeLevel(level: number): void {
    const signal = voiceMode.feedLevel(level, Date.now());
    if (signal === 'send-ready') autoSendCountdown.arm();
    else if (signal === 'speech-resumed') autoSendCountdown.disarm();
    else if (signal === 'no-speech') autoCancelNoSpeechRecording();
  }

  /** 全程未说话满 5s（修订 v2 V2-4）：自动取消录音并提示（复用「未识别到语音」）。 */
  function autoCancelNoSpeechRecording(): void {
    if (voiceMode.phase !== 'recording' || voiceMode.hasSpoken) return;
    cancelVoiceModeRecording();
    toast.error(t('composer.voiceNoSpeech'));
  }

  /** 取消录音（丢弃）：Esc（recording 档）、麦克风被停用、退出语音模式。 */
  function cancelVoiceModeRecording(): void {
    if (voiceMode.phase !== 'recording') return;
    recordingSession += 1;
    clearVoiceModeRecordingTimers();
    activeRecording?.cancel();
    activeRecording = null;
    voiceMode.dispatch('settled');
  }

  /**
   * 停止录音并转写发送（麦克风键 / 60s 到点 / 待发送绿键与 2s 到点）：停止采集
   * → 转写 → 附件管道发送，收尾回 idle——发送不等 Bot 回复，立即可再录
   * （53 号半双工）。所有触发都汇入这里，相位守卫保证不会双重收尾。
   */
  async function stopVoiceModeRecording(): Promise<void> {
    if (voiceMode.phase !== 'recording') return;
    recordingSession += 1;
    clearVoiceModeRecordingTimers();
    const active = activeRecording;
    activeRecording = null;
    voiceMode.dispatch('stop-requested');
    if (active === null) {
      voiceMode.dispatch('settled');
      return;
    }
    // 显式只发往发起录音时的会话（转写/上传期间用户可能已切走；切走会退出
    // 语音模式，但这条已说出口的消息仍应落到原会话）。
    const conversationId = chatSession.view?.conversation.id;
    try {
      const result = await active.stop();
      if (result.durationMs < MIN_RECORDING_MS) {
        toast.error(t('composer.voiceTooShort'));
        return;
      }
      if (conversationId !== undefined) {
        await sendVoiceRecording(result, conversationId, voiceSendDeps(conversationId));
      }
    } catch (error) {
      toast.error(
        t('composer.voiceRecordFailed', {
          reason: error instanceof Error ? error.message : String(error),
        }),
      );
    } finally {
      voiceMode.dispatch('settled');
    }
  }

  /**
   * 语音消息发送（26 号「语音消息语义」）的接线：分支编排在 voice-send.ts
   * （空识别不发送 / 缺设置置卡 / 非缺设置空文本 + 附件照发 / guard 忙时排队
   * 串行——不静默丢转写文本），这里只注入转写 RPC、toast、置卡与附件管道。
   */
  function voiceSendDeps(conversationId: string): VoiceSendDeps {
    return {
      transcribe: async (audioBase64) => {
        const result = (await core.call('media.transcribeSpeech', {
          audioBase64,
          audioMime: 'audio/wav',
        })) as { text: string };
        // trim 与空判在 voice-send 编排侧（「没说话」语义集中在被测模块）。
        return result.text;
      },
      onNoSpeech: () => toast.error(t('composer.voiceNoSpeech')),
      onCapabilityMissing: () => chatSession.requestCapabilitySetup('asr'),
      onTranscribeFailed: (error) =>
        toast.error(
          errorText(
            (error as { code?: string } | undefined)?.code,
            t('composer.voiceTranscribeFailed'),
          ),
        ),
      uploadVoiceRecording: (file) => composerDrafts.uploadFiles(conversationId, [file]),
      // 与文字直发共用同一 sendGuard（按会话分闸）：语音侧在 guard 忙时等待
      // 前一条完成后再发（voice-send.ts 头注释，P2-1）。
      guard: sendGuard,
      // 转写落定、进入上传/排队/发送：语音条文案「识别中…」→「发送中…」。
      onSending: () => {
        voiceMode.sending = true;
      },
      composerSend: {
        settle: () => composerDrafts.settle(conversationId),
        // 显式只发往发起录音时的会话：转写/上传/排队期间用户可能已切走。
        // voiceMode 由 voice-send 编排传入（53 号修订 v2 V2-1）：core 记
        // origin:'voice'，Bot 收到纯文本语义；文字直发不带。
        send: (body, attachmentIds, opts) =>
          chatSession.send(conversationId, body, {
            ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
            ...(opts?.voiceMode === true ? { voiceMode: true } : {}),
            client: { id: clientIdentity.id, name: clientIdentity.name },
          }),
        commit: (attachmentIds) => composerDrafts.commitSent(conversationId, attachmentIds),
        // 语音内容不进输入框，无草稿可回填：发送失败时附件 chip 原样留在
        // composerDrafts，退回文字模式可见可删（53 号「无静默孤儿」）。
        restore: () => undefined,
        inspectAttachments: (attachmentIds) =>
          composerDrafts.inspectAttachments(conversationId, attachmentIds),
        onAttachmentIssue: attachmentIssueReporter(conversationId),
        reportFailure: (code) => chat.reportSendFailure(code),
      },
    };
  }

  // --- Bot 播报（docs/design/53-voice-conversation.md「Bot 语音播报链路」，WP3）
  // 队列与状态机在 voice-mode.svelte.ts（可注入纯逻辑，单测在那边）；音频统一
  // 走 speech-audio.svelte.ts（缓存 + 播放仲裁，修订 v2 V2-3）——这里注入真实
  // 依赖（合成 RPC / objectURL / Audio 元素 / 失败 toast）并订阅消息事件。
  // 播报音频不落附件——文字已在列表，落附件会拖慢落库且污染上下文附件行（53 号）。

  /** atob 手动解码（CSP 同 attachments.svelte.ts：connect-src 不含 data:）。 */
  function base64ToBytes(base64: string): Uint8Array {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }

  /**
   * speech-audio 依赖（53 号修订 v2 V2-3）：Bot 语音音频缓存 + 播放仲裁的真实
   * 接线——合成 RPC / objectURL / 唯一 Audio 元素 / 失败 toast（手动朗读失败
   * 与播报失败同款提示）。播报队列与朗读键共用。
   */
  function speechAudioDeps(): SpeechAudioDeps {
    return {
      synthesize: async (text) => {
        const result = (await core.call('media.synthesizeSpeech', {
          text,
          format: 'mp3',
        })) as { audioBase64: string; mimeType: string };
        return {
          blob: new Blob([base64ToBytes(result.audioBase64)], { type: result.mimeType }),
          mimeType: result.mimeType,
        };
      },
      createObjectUrl: (blob) => URL.createObjectURL(blob),
      revokeObjectUrl: (url) => URL.revokeObjectURL(url),
      createElement: () => new Audio(),
      onToggleFailure: (error) => {
        toast.error(
          errorText((error as { code?: string } | undefined)?.code, t('voiceMode.speakFailed')),
          {
            action: {
              label: t('voiceMode.openSettings'),
              onClick: () => shell.openSettings('models'),
            },
          },
        );
      },
      // 用户手动点了语音气泡（53 号修订 v3）：停当前 + 清空未播队列，并让本轮
      // 后续新音频只留在列表里由用户自己点（下一段用户语音开始时恢复自动播报）。
      onManualPlayStart: () => voiceMode.takeManualControl(),
      isHidden: (message) =>
        messageVisibility.isHidden(chatSession.source, message.conversationId, message.id),
    };
  }

  /** 播报队列依赖：音频经 speech-audio（缓存 + 仲裁）；第一条失败停队 + toast。 */
  function announceDeps(): AnnounceDeps {
    return {
      resolveAudio: (messageId, text) => speechAudio.ensureUrl(messageId, text),
      play: (input) => speechAudio.play(input),
      onFirstFailure: (error) => {
        toast.error(
          errorText((error as { code?: string } | undefined)?.code, t('voiceMode.speakFailed')),
          {
            action: {
              label: t('voiceMode.openSettings'),
              onClick: () => shell.openSettings('models'),
            },
          },
        );
      },
    };
  }

  // 挂载即注入（无响应式依赖，只跑一次）；重复挂载（主聊天 + 卡片对话）时后者
  // 替换前者（attachAnnouncer 先清理旧实例；speech-audio 缓存不清——全局会话级）。
  // 卸载清理走既有的 voiceMode.exit()。
  $effect(() => {
    speechAudio.configure(speechAudioDeps());
    // 播报器归属（P2 同源）：两个 Composer 都挂载时只有归属实例注入队列依赖，
    // 否则后挂载的隐藏实例会顶掉 owner 的 toast / 合成接线。
    if (!voiceModeOwned) return;
    voiceMode.attachAnnouncer(announceDeps());
  });

  // 入队（53 号修订 v3）：以**消息列表**为源扫描进入语音模式之后的新消息，
  // 入队条件与朗读文本提取复用 announceEntryFor（可见性口径 = 消息列表）。
  // 不再依赖 message.created 订阅口：列表更新一定会触发本效果，事件漏投 /
  // 订阅晚挂载都不会漏播；水位保证不补播历史。任务消息（origin:'task'）由
  // announceEntryFor 排除，仍不自动播报。
  $effect(() => {
    // Visibility cancellation must also run while voice mode is inactive, when
    // `voiceModeOwned` is necessarily false. Task-inject composers stay isolated.
    if (injectMode) return;
    const view = chatSession.view;
    if (view === null) return;
    const source = chatSession.source;
    const messages = applyMessageSpeechVisibility(source, view.conversation.id, view.messages);
    if (!voiceMode.active || !voiceModeOwned) return;
    const { entries, lastSeq } = collectAnnounceEntries(messages, voiceAnnounceSinceSeq, {
      conversationId: view.conversation.id,
      active: true,
      approvals: permissions.approvals,
      isHidden: (message) => messageVisibility.isHidden(source, message.conversationId, message.id),
    });
    voiceAnnounceSinceSeq = lastSeq;
    for (const entry of entries) {
      const enqueued = voiceMode.announce(entry);
      if (enqueued && entry.truncated) {
        // {limit} 占位符：locales.test.ts 的占位符一致性校验兜住 zh/en 同步。
        toast.info(t('voiceMode.truncated', { limit: SPEECH_TEXT_LIMIT }));
      }
    }
  });

  // 对话轮状态句（D148）：不落库，直接进同一条播报队列。任务轮不发这个口。
  // 同一文字由 narrationAnnounceEntry 的 id 去重；打断 / 退出沿用队列既有行为。
  $effect(() => {
    if (injectMode) return;
    const session = chatSession;
    return session.onNarration((event) => {
      if (!voiceMode.owns(event.conversationId)) return;
      if (session.view?.conversation.id !== event.conversationId) return;
      const entry = narrationAnnounceEntry(event);
      if (entry === null) return;
      const enqueued = voiceMode.announce(entry);
      if (enqueued && entry.truncated) {
        toast.info(t('voiceMode.truncated', { limit: SPEECH_TEXT_LIMIT }));
      }
    });
  });

  // --- 停止播放键 + 播报中语音打断（barge-in，docs/design/53 修订 v2 V2-5）----
  // 停止播放键（■，VoiceModeBar）：只停播清队回 idle，不开始录音——走既有语义
  // 组合（interruptSpeech 清队 + speechAudio.stop 兜底静音），不新造停止语义。
  // 语音触发打断：纯逻辑状态机在 voice-barge-in.ts（武装 / 拆除 / 一次性触发，
  // 零 DOM import），本文件持有依赖注入（传感器层开流 + AnalyserNode 电平 /
  // clock / 计时器）并挂武装窗口；监听电平只喂 barge-in 判定，不进 feedLevel
  // （端点检测仅 recording 相位生效，互不干扰）。

  /**
   * 停止播放键（修订 v2 V2-5）：speaking 相位停当前音频 + 清播报队列（含合成
   * 中的条目，epoch 作废），相位回 idle，**不开始录音**。interruptSpeech 的
   * 当前播放 stop 经 speech-audio 句柄落为仲裁抢占；speechAudio.stop() 兜底
   * 静音唯一声道（缓存条目保留，可回放）。
   */
  function stopVoiceModePlayback(): void {
    if (!voiceModeOwned || voiceMode.phase !== 'speaking') return;
    voiceMode.interruptSpeech();
    speechAudio.stop();
  }

  /**
   * barge-in 监听会话（DOM 实现，注入给 createBargeInMonitor）：复用传感器层
   * 开一路麦克风流（隐私总闸关闭时 hub 会统一停流；不弹 TCC——监听失败静默
   * 降级，点麦克风打断始终可用）→ AudioContext + AnalyserNode 读 RMS →
   * levelToHeight 映射（与 SPEECH_LEVEL_THRESHOLD / 录音电平同一口径）。
   */
  async function openBargeInSession(): Promise<BargeInSession> {
    const opened = await sensors.open('microphone');
    let context: AudioContext | null = null;
    try {
      context = new AudioContext();
      void context.resume().catch(() => {}); // 挂起态防御（sticky 激活下通常已在运行）
      const source = context.createMediaStreamSource(opened.stream);
      const analyser = context.createAnalyser();
      analyser.fftSize = 1024;
      source.connect(analyser);
      // 零增益落地（voice-recorder 同款）：不接目的地不会被 graph 拉动。
      const mute = context.createGain();
      mute.gain.value = 0;
      analyser.connect(mute);
      mute.connect(context.destination);
      const buffer = new Float32Array(analyser.fftSize);
      return {
        readLevel: () => {
          analyser.getFloatTimeDomainData(buffer);
          let sum = 0;
          for (let i = 0; i < buffer.length; i += 1) {
            const sample = buffer[i] ?? 0;
            sum += sample * sample;
          }
          return levelToHeight(Math.sqrt(sum / buffer.length));
        },
        close: () => {
          source.disconnect();
          analyser.disconnect();
          mute.disconnect();
          for (const track of opened.stream.getTracks()) track.stop();
          void context?.close().catch(() => {});
        },
      };
    } catch (error) {
      for (const track of opened.stream.getTracks()) track.stop();
      void context?.close().catch(() => {});
      throw error;
    }
  }

  const bargeInMonitor = createBargeInMonitor({
    timers: {
      timeout: (delayMs, handler) => {
        const handle = setTimeout(handler, delayMs);
        return () => clearTimeout(handle);
      },
      interval: (intervalMs, handler) => {
        const handle = setInterval(handler, intervalMs);
        return () => clearInterval(handle);
      },
    },
    now: () => Date.now(),
    open: () => openBargeInSession(),
    onTrigger: () => void onBargeInTriggered(),
  });

  /**
   * barge-in 触发（监听判定用户开口，监听已在状态机内自拆）：先停播——TCC
   * 等待期不回播（打断时机绑定「触发即停播、录音拿到流才开始」，53 号风险 #1
   * 同语义）；再走与点麦克风同一条 startVoiceModeRecording 链路（acquireRecording
   * 内含隐私总闸 / TCC 门 / sensors.open 全部守卫）。manual 播放（点击语音气泡
   * 重播）同样可被打断：相位 idle 时清队是 no-op，停播由 speechAudio.stop 完成。
   */
  function onBargeInTriggered(): void {
    // 两个 Composer（主聊天 + 卡片对话）并存时各挂一份监听，同拍触发会走两次
    // 本回调：先到者已把相位翻出 speaking / 停掉音频，后到者在此放弃——只起
    // 一条录音链路。
    if (!voiceModeOwned) return;
    if (voiceMode.phase !== 'idle' && voiceMode.phase !== 'speaking') return;
    voiceMode.interruptSpeech();
    speechAudio.stop();
    void startVoiceModeRecording();
  }

  /**
   * 武装窗口（语音模式下任何音频在播：播报队列 playing、手动点语音气泡重播、
   * 用户语音消息回放）。合成中无声音不监听。active / 播放态 / 麦克风总闸任一
   * 变化都会重跑：条件不再成立（播完 / 打断 / 停止 / 退出模式 / 切会话 / 组件
   * 卸载）即走 cleanup 拆除（含取消未到点的武装定时器与在途 open）。主聊天与
   * 卡片对话两个 Composer 并存时会各挂一份监听——触发后先到者停播，effects
   * cleanup 同拍拆除另一份，不会双重起录音。
   */
  $effect(() => {
    if (!voiceModeOwned) return;
    if (!voiceMode.active || !speechAudio.isPlaying) return;
    // 只在 idle / speaking 监听：recording / transcribing 时麦克风已被占用，
    // 触发回调也不会起录音；此时再开一路监听纯属浪费（且会白拆一次）。
    if (voiceMode.phase !== 'idle' && voiceMode.phase !== 'speaking') return;
    if (!sensors.state.microphone.enabled) return; // 隐私总闸：不开监听
    // 权限门：只对已授权设备开监听流——未授权 / 未查询时空 `sensors.open` 会在
    // 播报中弹 TCC 授权框（用户只是在听回复），违背「监听失败静默降级」。用户
    // 经由本模式录过一次音即授权，之后监听自然可用。
    if (sensors.state.microphone.permission !== 'granted') return;
    bargeInMonitor.arm();
    return () => bargeInMonitor.disarm();
  });

  // --- 附件上传（docs/design/20-conversation-media.md） ----------------------
  // 上传管道在 composerDrafts（按会话缓存）；这里只负责收集文件与视图操作。

  // D96 远程端点（web 构建）：附件上传按 desktop-only 能力裁剪（设计 §3.2「本地
  // 文件选择对话框」；手机相册上行是 P1）——按钮置灰、title 提示，不隐藏入口。
  const canAttachFiles = $derived(endpointSupports('local-file-dialog'));

  /**
   * D115 附件直注：任务直注的附件开关。需要任务所在会话（上传归属）；
   * 缺省（会话上下文拿不到）沿用「暂不支持附件」的禁用兜底。
   */
  const canInjectAttach = $derived(injectMode && injectConversationId !== null);

  /**
   * 执行模型的图像输入（D115 附件直注预检）：run.model ref → ProviderInfo
   * 的 model.input。ref 解析不出已配置厂商（外部 Agent 任务 / agent 引擎）→
   * `executorKnownBuiltin` false——不预检：附件降级为文本行（物化路径），
   * 预检只拦「内置引擎任务：执行模型不支持视觉 且 未配看图模型」。
   */
  const executorAcceptsImages = $derived.by(() => {
    const ref = injectModelRef;
    if (ref === null) return false;
    const slash = ref.indexOf('/');
    if (slash <= 0) return false;
    const provider = settingsStore.providers.find(
      (candidate) => candidate.id === ref.slice(0, slash),
    );
    const model = provider?.models.find((candidate) => candidate.id === ref.slice(slash + 1));
    return model?.input?.includes('image') === true;
  });

  const executorKnownBuiltin = $derived.by(() => {
    const ref = injectModelRef;
    if (ref === null) return false;
    const slash = ref.indexOf('/');
    if (slash <= 0) return false;
    return settingsStore.providers.some((candidate) => candidate.id === ref.slice(0, slash));
  });

  // --- 公用输入组件：场景配置与「+」下拉菜单 / emoji 选择 ---------------------
  // 场景预设 + 运行时硬状态 + 调用方 overrides 合成按钮可见 / 禁用 / 提示；控制栏
  // 按钮（附件 / 表情 / 语音输入 / 语音对话 / 发送）都走这一份配置，各场景只
  // 传差异项，不复制输入框实现。
  const resolvedScene = $derived(
    scene ??
      resolveComposerScene({
        injectMode,
        connectMode,
        conversationType:
          connectMode || injectMode ? null : (chatSession.view?.conversation.type ?? null),
        source: connectMode || injectMode ? null : chatSession.source,
      }),
  );
  /** Connect 语音输入的宿主互斥 / 在途禁用（接入运行时状态，override 不能解除）。 */
  const connectVoiceInputBlocked = $derived(
    connectMode &&
      connectVoiceInputDisabled({
        readOnly: false,
        voiceBusy,
        hostVoiceBusy: connectHostVoiceBusy,
        starting: voiceStarting,
      }),
  );
  const composerButtons = $derived.by(() => {
    const attachDisabled = !canAttachFiles || (injectMode && !canInjectAttach);
    const attachHint = !canAttachFiles
      ? t('settings.desktopOnly')
      : injectMode && !canInjectAttach
        ? t('task.run.injectAttachUnsupported')
        : null;
    return resolveComposerButtons(
      resolvedScene,
      {
        attach: { disabled: attachDisabled, hint: attachHint },
        emoji: { disabled: false },
        voiceInput: { visible: voiceKeyVisible, disabled: connectVoiceInputBlocked },
        voiceChat: { visible: voiceModeEntryVisible, disabled: voiceModeEntryDisabled },
        send: {
          disabled:
            readOnly ||
            !hasContent ||
            (connectMode ? connectSendBusy : injectMode ? injectSending : false),
        },
      },
      buttons ?? {},
    );
  });
  const plusTriggerDisabled = $derived(
    (!composerButtons.attach.visible || composerButtons.attach.disabled) &&
      (!composerButtons.emoji.visible || composerButtons.emoji.disabled),
  );
  const showPlusButton = $derived(composerButtons.attach.visible || composerButtons.emoji.visible);

  let plusMenu = $state<PlusMenuState>(CLOSED_PLUS_MENU);
  let plusPopoverEl = $state<HTMLDivElement | null>(null);
  let plusTriggerEl = $state<HTMLButtonElement | null>(null);
  let pickFileBtnEl = $state<HTMLButtonElement | null>(null);
  let emojiMoreBtnEl = $state<HTMLButtonElement | null>(null);
  /** 「+ → 截图」截屏 / 框选在途（防重复触发；框选期间菜单已关闭）。 */
  let screenshotBusy = $state(false);
  /** emoji 下级面板实际展开：菜单标记 + 当前场景允许 emoji（与隐藏文件项的判定共用）。 */
  const emojiPanelOpen = $derived(plusMenu.emojiPickerOpen && composerButtons.emoji.visible);

  /** 点「+」：开 / 关下拉菜单；打开后把焦点放到第一项可用入口（键盘可达）。 */
  function togglePlusMenuOpen(): void {
    plusMenu = togglePlusMenu(plusMenu);
    if (!plusMenu.menuOpen) return;
    void tick().then(() => {
      if (!plusMenu.menuOpen) return;
      if (composerButtons.attach.visible && !composerButtons.attach.disabled) {
        pickFileBtnEl?.focus();
      } else if (composerButtons.emoji.visible && !composerButtons.emoji.disabled) {
        emojiMoreBtnEl?.focus();
      }
    });
  }

  /** 菜单第一项：关闭菜单并走原有本地文件选择流程（含任务直注预检 / Connect 附件）。 */
  function selectLocalFile(): void {
    plusMenu = pickFileFromPlusMenu();
    pickFiles();
  }

  /**
   * 「+ → 截图」：关闭菜单 → 主进程截屏并弹全屏框选 overlay → 取消静默返回，
   * 失败按错误码 toast（macOS 屏幕录制权限缺失给「打开系统设置」动作）。
   * 裁剪出的 PNG 走与「选择本地文件」/ 粘贴相同的 `uploadFiles` 附件路径：
   * 对话 / 任务直注进待发送附件，Connect 走其附件直发链路；不改动已有草稿与光标。
   */
  async function selectScreenshot(): Promise<void> {
    plusMenu = pickScreenshotFromPlusMenu();
    if (screenshotBusy || readOnly) return;
    if (!canAttachFiles) return;
    if (!connectMode) {
      const action = injectAttachAction({
        injectMode,
        conversationId: injectConversationId,
        executorKnownBuiltin,
        executorAcceptsImages,
        multimodalReady: settingsStore.isCapabilityReady('multimodal'),
      });
      if (action === 'setup') {
        onRequestAttachSetup?.();
        return;
      }
      if (action === 'blocked') return;
    }
    const capture = window.kepcup?.captureScreenshot;
    if (typeof capture !== 'function') {
      toast.error(t('composer.screenshotUnavailable'));
      return;
    }
    screenshotBusy = true;
    try {
      const result = await capture();
      if (!result.ok) {
        if (result.canceled) return;
        const notice = screenshotErrorNotice(result.errorCode, result.message);
        if (notice.kind === 'permission-denied') {
          toast.error(t(notice.messageKey), {
            action: {
              label: t(notice.actionKey),
              onClick: () => {
                void window.kepcup?.computerPermissionOpen?.('screen-recording')?.catch(() => {});
              },
            },
          });
        } else if (notice.kind === 'failed') {
          toast.error(
            t(notice.messageKey, {
              reason: notice.reason.length > 0 ? notice.reason : t('common.actionFailed'),
            }),
          );
        } else {
          toast.error(t(notice.messageKey));
        }
        return;
      }
      const file = screenshotDataUrlToFile(result.dataUrl);
      if (file === null) {
        toast.error(t('composer.screenshotFailed', { reason: t('common.actionFailed') }));
        return;
      }
      uploadFiles([file]);
    } catch (error) {
      toast.error(
        t('composer.screenshotFailed', {
          reason:
            error instanceof Error && error.message ? error.message : t('common.actionFailed'),
        }),
      );
    } finally {
      screenshotBusy = false;
    }
  }

  /**
   * 「+」菜单 / 内嵌 emoji 面板点击 emoji：插入光标位置并收起菜单；
   * 按住 Cmd/Ctrl 点击时保留菜单（含内嵌面板）打开，可连续插入多个 emoji。
   */
  function insertEmoji(emoji: string, event?: MouseEvent): void {
    const keepOpen = shouldKeepPlusMenuOpen(event);
    if (keepOpen) event?.preventDefault();
    plusMenu = pickEmojiFromPlusMenu(plusMenu, { keepOpen });
    insertText(emoji);
  }

  // Esc 分层（走全局仲裁器）：先关 emoji 下级容器，再关菜单；都关完才轮到上层。
  $effect(() => {
    if (!plusMenu.menuOpen) return;
    return registerEscapeLayer({
      priority: ESCAPE_PRIORITY.popover,
      onEscape: () => {
        const result = escapePlusMenu(plusMenu);
        plusMenu = result.state;
        if (result.focus === 'emoji-more') {
          emojiMoreBtnEl?.focus();
        } else if (result.focus === 'trigger') {
          plusTriggerEl?.focus();
        }
      },
    });
  });

  // 点击 / 点按菜单与触发键之外的任意位置收起（含 emoji 下级容器）。
  $effect(() => {
    if (!plusMenu.menuOpen) return;
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (plusPopoverEl?.contains(target) || plusTriggerEl?.contains(target)) return;
      plusMenu = closePlusMenu();
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    return () => window.removeEventListener('pointerdown', onPointerDown, true);
  });

  // 进入只读 / 语音模式时收起菜单。
  $effect(() => {
    if ((readOnly || voiceModeOwned) && plusMenu.menuOpen) plusMenu = CLOSED_PLUS_MENU;
  });

  // 切换会话（Bot / Connect / 任务直注）时收起菜单，避免浮层挂在别的会话上；
  // 撤回覆盖确认框同理（不关的话会冒到新会话上，确认也静默无效）。
  let plusMenuConversationKey = '';
  $effect(() => {
    const key = connectMode
      ? `connect:${connect?.conversationId ?? ''}`
      : injectMode
        ? `inject:${injectTaskId ?? ''}`
        : `chat:${chatSession.source}:${chatSession.view?.conversation.id ?? ''}`;
    if (plusMenuConversationKey !== '' && plusMenuConversationKey !== key) {
      if (plusMenu.menuOpen) plusMenu = CLOSED_PLUS_MENU;
      if (pendingWithdrawConfirm !== null) pendingWithdrawConfirm = null;
    }
    plusMenuConversationKey = key;
  });

  // 覆盖确认框只在对应的失败待发消息仍存在时有效（对账 / 撤回 / 重试后自动收起）。
  $effect(() => {
    const confirm = pendingWithdrawConfirm;
    if (confirm === null) return;
    const pending = pendingSends.get(confirm.localId);
    if (pending === null || pending.state !== 'failed') pendingWithdrawConfirm = null;
  });

  /** 注入坞点 +：预检（纯函数在 composer-inject.ts）决定弹文件框还是配置卡。 */
  function pickFiles(): void {
    // Connect IM：附件直接走 connectIm.sendAttachment（发出即一条消息），不走对话附件上传管道。
    if (connectMode) {
      if (canAttachFiles) fileInputEl?.click();
      return;
    }
    if (!canAttachFiles) return;
    const action = injectAttachAction({
      injectMode,
      conversationId: injectConversationId,
      executorKnownBuiltin,
      executorAcceptsImages,
      multimodalReady: settingsStore.isCapabilityReady('multimodal'),
    });
    if (action === 'setup') {
      onRequestAttachSetup?.();
      return;
    }
    if (action === 'blocked') return;
    fileInputEl?.click();
  }

  function onPickedFiles(event: Event): void {
    const input = event.currentTarget as HTMLInputElement;
    uploadFiles(input.files ?? []);
    input.value = '';
  }

  function onPaste(event: ClipboardEvent): void {
    const files = event.clipboardData?.files;
    if (files !== undefined && files.length > 0) {
      event.preventDefault();
      uploadFiles(files);
    }
  }

  function onDrop(event: DragEvent): void {
    dragOver = false;
    const files = event.dataTransfer?.files;
    if (files !== undefined && files.length > 0) {
      event.preventDefault();
      uploadFiles(files);
    }
  }

  function uploadFiles(files: FileList | File[]): void {
    if (connectMode) {
      void sendConnectFiles(Array.from(files));
      return;
    }
    // D115 附件直注：粘贴 / 拖入同样上传到任务所在会话（归属会话由 composerDrafts
    // 记住）；会话上下文缺失时保持「不收附件」的兜底。
    if (injectMode) {
      if (injectConversationId === null) return;
      composerDrafts.uploadFiles(taskDraftKey(injectTaskId ?? ''), files, injectConversationId);
      return;
    }
    const conversationId = chatSession.view?.conversation.id;
    if (!conversationId) return;
    composerDrafts.uploadFiles(conversationId, files);
  }

  /**
   * 粘贴内容超过节点阈值：不插入文档，存成 .md 附件并附加到当前草稿。
   * 附件走既有上传管道（文件落到 core 的会话附件目录并随草稿快照持久化，
   * 上传中 / 失败 chip 与手动选文件一致）。当前没有可归属的会话或超出附件
   * 体积上限时返回 false，由调用方回退到单文本节点插入，避免丢内容。
   */
  function attachPastedText(text: string): boolean {
    // Connect IM：大段文本按普通文本节点插入（不转 .md 附件）。
    if (connectMode) return false;
    const file = createPastedMarkdownFile(text);
    if (file === null) return false;
    if (file.size > MAX_UPLOAD_BYTES) {
      toast.error(t('composer.attachmentTooLarge', { name: file.name }));
      return false;
    }
    if (injectMode) {
      if (injectConversationId === null || injectTaskId === null) return false;
    } else if (!chatSession.view?.conversation.id) {
      return false;
    }
    uploadFiles([file]);
    return true;
  }

  /** 超过节点阈值的粘贴：优先 .md 附件；无法附件化时退回单文本节点插入。 */
  function handleOversizedPaste(view: EditorView, text: string): void {
    if (attachPastedText(text)) return;
    pastePlainTextAsSingleNode(view, text);
  }

  function removePendingUpload(key: string): void {
    if (injectMode) {
      void composerDrafts.removeUpload(taskDraftKey(injectTaskId ?? ''), key);
      return;
    }
    const conversationId = chatSession.view?.conversation.id;
    if (!conversationId) return;
    void composerDrafts.removeUpload(conversationId, key);
  }

  /** 待发送图片缩略图 → 灯箱：直接喂本地 objectURL，上传未完成也可预览。 */
  function openPendingPreview(upload: PendingUpload): void {
    const items: LocalMedia[] = [];
    for (const entry of pendingUploads) {
      if (entry.previewUrl !== null) {
        items.push({
          local: true,
          id: entry.key,
          fileName: entry.fileName,
          mime: entry.mime,
          url: entry.previewUrl,
        });
      }
    }
    if (items.length === 0) return;
    const index = items.findIndex((item) => item.id === upload.key);
    mediaViewer.show(items, Math.max(0, index));
  }

  /** 在输入框光标处插入纯文本（Connect IM 表情面板经组件实例调用；不触发发送）。 */
  export function insertText(text: string): void {
    const ed = editor;
    if (ed === null || ed.isDestroyed || text.length === 0) return;
    ed.chain().focus().insertContent({ type: 'text', text }).run();
  }
</script>

<div
  class="{centered ? 'pt-3' : ''} {connectMode ? 'px-0 pb-0' : 'px-4 pb-3'}"
  data-testid="composer"
>
  {#if readOnly}
    <div class="chat-column-width mx-auto w-full">
      <div
        class="rounded-3xl border border-dashed bg-muted/40 px-3 py-3 text-center text-sm text-muted-foreground"
        data-testid="composer-readonly"
      >
        {readOnlyHint ?? t('composer.readOnly')}
      </div>
    </div>
  {:else}
    <div class="chat-column-width mx-auto w-full">
      {#if !connectMode && !oneOnOneDm && otherClients.length > 0}
        <ComposerPresenceList entries={otherClients} source={chatSession.source} />
      {/if}
      <div class="relative flex flex-col">
        {#if voiceModeOwned}
          <!-- 语音对话条（53 号 D106）：语音模式占输入坞原位（同层替换，不走
               fixed/Portal，不接 data-window-overlay），消息列表始终可见可滚动；
               待发送附件 chips / 引用条不在此渲染（草稿仍共用 composerDrafts）。 -->
          <VoiceModeBar
            onMicClick={onVoiceModeMicClick}
            onStopClick={stopVoiceModePlayback}
            onClose={exitVoiceMode}
          />
        {:else}
          <!-- 输入坞（参考 Grok）：引用条 / 待发送附件内嵌在圆角容器里；
             输入区垫底；单行＝输入与按钮同行，多行＝输入占满整宽、按钮沉底。
             背景用 surface-raised（比背景亮一级）；粘贴/拖拽文件即上传附件 -->
          <div
            class="relative flex flex-col gap-1 rounded-3xl border bg-surface-raised px-1.5 py-0.5 transition-colors focus-within:border-ring/40 {dragOver
              ? 'border-ring/60'
              : ''}"
            bind:this={composerPillEl}
            data-testid="composer-pill"
            data-multiline={stacked ? 'true' : 'false'}
            role="group"
            onpaste={onPaste}
            ondragover={(event) => {
              event.preventDefault();
              dragOver = true;
            }}
            ondragleave={() => (dragOver = false)}
            ondrop={onDrop}
          >
            <input
              type="file"
              multiple
              class="hidden"
              bind:this={fileInputEl}
              onchange={onPickedFiles}
              data-testid="composer-file-input"
            />
            {#if pendingUploads.length > 0}
              <div
                class="flex flex-wrap items-center gap-1.5 px-1 pt-2"
                data-testid="composer-pending-attachments"
              >
                {#each pendingUploads as upload (upload.key)}
                  {#if upload.mime.startsWith('image/')}
                    <!-- 图片：缩略图形态（点击灯箱预览，不等上传完成），悬浮露出移除键。
                       重启水合的条目预览字节异步重建，就绪前显示加载态 -->
                    <div class="group relative" data-testid={`pending-attachment-${upload.state}`}>
                      <button
                        type="button"
                        class="block size-18 overflow-hidden rounded-xl border border-border/50 {upload.state ===
                        'error'
                          ? 'border-destructive'
                          : ''}"
                        onclick={() => openPendingPreview(upload)}
                        aria-label={t('attachments.openPreview', { name: upload.fileName })}
                        data-testid="pending-attachment-image"
                      >
                        {#if upload.previewUrl !== null}
                          <img
                            src={upload.previewUrl}
                            alt={upload.fileName}
                            class="size-full object-cover"
                            draggable="false"
                          />
                        {:else}
                          <Loader2
                            class="mx-auto size-4 animate-spin text-muted-foreground"
                            aria-hidden="true"
                          />
                        {/if}
                      </button>
                      {#if upload.state === 'uploading'}
                        <div
                          class="absolute inset-0 flex items-center justify-center rounded-xl bg-black/40"
                        >
                          <Loader2 class="size-4 animate-spin text-white" aria-hidden="true" />
                        </div>
                      {/if}
                      <button
                        type="button"
                        class="absolute -top-1.5 -right-1.5 rounded-full bg-foreground/70 p-0.5 text-background opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100"
                        onclick={() => removePendingUpload(upload.key)}
                        aria-label={t('composer.attachmentRemove')}
                        data-testid="pending-attachment-image-remove"
                      >
                        <X class="size-3" />
                      </button>
                    </div>
                  {:else}
                    <span
                      class="flex items-center gap-1 rounded-full border bg-background/80 py-1 pr-1 pl-2.5 text-xs text-muted-foreground
                      {upload.state === 'error' ? 'border-destructive/50 text-destructive' : ''}"
                      data-testid={`pending-attachment-${upload.state}`}
                    >
                      {#if upload.state === 'uploading'}
                        <Loader2 class="size-3 animate-spin" aria-hidden="true" />
                      {:else}
                        <Paperclip class="size-3" aria-hidden="true" />
                      {/if}
                      <span class="max-w-40 truncate">{upload.fileName}</span>
                      <button
                        type="button"
                        class="shrink-0 rounded-full p-0.5 hover:bg-accent"
                        onclick={() => removePendingUpload(upload.key)}
                        aria-label={t('composer.attachmentRemove')}
                      >
                        <X class="size-3" />
                      </button>
                    </span>
                  {/if}
                {/each}
              </div>
            {/if}
            {#if replyTo}
              <div
                class="mt-2 flex items-center gap-2 rounded-full border bg-background/80 py-1.5 pr-1 pl-2.5 text-xs text-muted-foreground"
                data-testid="reply-preview"
              >
                <Reply class="size-3.5 shrink-0" aria-hidden="true" />
                <span class="min-w-0 flex-1 truncate">
                  {t('composer.replying', { name: replyToName, text: replyToText })}
                </span>
                {#if (replyTo.attachments ?? []).length > 0}
                  <!-- 被引用的图片等附件（图片消息没有正文文字，空文本块靠它可辨） -->
                  <QuotedMedia attachments={replyTo.attachments ?? []} />
                {/if}
                <button
                  type="button"
                  class="shrink-0 rounded-full p-1 hover:bg-accent"
                  onclick={() => (chatSession.replyTo = null)}
                  data-testid="reply-cancel"
                  aria-label={t('composer.replyCancel')}
                >
                  <X class="size-3" />
                </button>
              </div>
            {/if}
            {#snippet attachButton()}
              <!-- 「+」入口：点击打开下拉菜单（选择本地文件 / 截图 / emoji），不再直接弹
                 文件框。任务直注的文件预检、Connect 的附件直发仍走原 pickFiles；
                 按钮可见 / 禁用 / 提示由场景配置合成（composer-config.ts）。 -->
              {#if showPlusButton}
                <Button
                  bind:ref={plusTriggerEl}
                  variant="ghost"
                  size="icon"
                  class="size-8 shrink-0 rounded-full border-border text-muted-foreground hover:text-foreground {plusTriggerDisabled
                    ? 'opacity-50'
                    : ''}"
                  onclick={togglePlusMenuOpen}
                  disabled={readOnly || plusTriggerDisabled}
                  aria-haspopup="menu"
                  aria-expanded={plusMenu.menuOpen}
                  title={plusTriggerDisabled
                    ? (composerButtons.attach.hint ??
                      composerButtons.emoji.hint ??
                      t('composer.plusMenu'))
                    : t('composer.plusMenu')}
                  aria-label={t('composer.plusMenu')}
                  data-testid="composer-attach"
                >
                  <Plus class="size-4" />
                </Button>
              {/if}
            {/snippet}
            {#snippet leftTools()}
              <!-- 左侧工具组：附件键（+）。单行 / 沉底两种布局只在各自的分支里渲染一次（不会重复）。 -->
              {@render attachButton()}
            {/snippet}
            {#snippet voiceModeEntry()}
              {#if composerButtons.voiceChat.visible}
                <!-- 语音对话入口（53 号 D106）：发送键左侧；录音中禁用，点击预检
                   asr + tts（缺哪个置哪张能力卡，不进入）。 -->
                <Button
                  variant="ghost"
                  size="icon"
                  class="size-8 shrink-0 rounded-full border-border text-muted-foreground hover:text-foreground"
                  onclick={enterVoiceMode}
                  disabled={composerButtons.voiceChat.disabled}
                  title={composerButtons.voiceChat.hint ?? t('voiceMode.entry')}
                  aria-label={t('voiceMode.entry')}
                  data-testid="composer-voice-mode-entry"
                >
                  <Speech class="size-4" />
                </Button>
              {/if}
            {/snippet}
            {#snippet sendButton()}
              <!-- 原生 button 才能吃 style:（Button 组件不转发该指令）。
                 取到预置色时内联盖住 primary；悬停改透明度，避免 hover 主色盖回来。 -->
              <button
                type="button"
                class={cn(
                  buttonVariants({ size: 'icon' }),
                  'shrink-0 rounded-full',
                  botAccentPaint ? 'hover:opacity-90' : '',
                )}
                style:background={botAccentPaint?.background}
                style:color={botAccentPaint?.color}
                onclick={onSendClick}
                disabled={composerButtons.send.disabled}
                title={composerButtons.send.hint ?? t('composer.send')}
                data-testid={connectMode ? 'connect-im-send' : 'composer-send'}
                aria-label={t('composer.send')}
              >
                {#if connectMode && connectSendBusy}
                  <Loader2 class="size-4 animate-spin" aria-hidden="true" />
                {:else}
                  <ArrowUp class="size-4" />
                {/if}
              </button>
            {/snippet}
            <!-- 两态布局（参考 Grok）：单行＝附件键｜输入｜[connect 宿主发语音键 +] 语音对话键 + 语音输入/发送键；
               沉底＝输入占满整行，附件键落左下，右侧按钮组沉底右下。Connect
               走同一套两态、同一份标准右侧渲染，只是右侧组最前多一个发语音键（leadingTools）；
               @ 文字色与发送/语音键取当前 Bot 的强调色（Connect 无 Bot 强调色）；mention 经 --mention-color 下发。 -->
            <div class="flex {stacked ? 'flex-col' : 'flex-row items-center'}">
              {#if !stacked}
                <!-- 单行左侧工具组（附件键）。语音对话键
                   （53 号 D106）在右侧发送键左边。 -->
                <div class="flex shrink-0 items-center gap-1">
                  {@render leftTools()}
                </div>
              {/if}
              <div
                class={stacked ? 'w-full' : 'w-auto min-w-0 flex-1'}
                style:--mention-color={botAccent?.hex ?? ''}
              >
                <div bind:this={editorHostEl}></div>
              </div>
              <div
                class="flex items-center {stacked
                  ? 'w-full justify-between pt-0.5 pb-1'
                  : 'pr-0.5'}"
              >
                {#if stacked}
                  <div class="flex items-center gap-1">
                    {@render leftTools()}
                  </div>
                {/if}
                <div class="flex items-center gap-1">
                  <!-- 标准右侧（Bot / 团队 DM / 项目组 / Connect 真人对话共用，无专属分支）：
                       [connect 宿主附加按钮（发语音）→] 语音对话入口 → 录音胶囊 → 空输入的语音键 → 发送键。
                       Connect 的语音对话预设关闭（不渲染 Speech 键），无 Bot 强调色时
                       语音键走前景色填色；data-testid 在 Connect 下保留 connect-im-* 前缀。 -->
                  {#if connectMode}{@render leadingTools?.()}{/if}
                  {@render voiceModeEntry()}
                  {#if recording !== null || voiceBusy}
                    <!-- 录音胶囊（点击式录音，参考 Grok）：点击停止并转写填入输入框；
                     Esc 取消。识别中（voiceBusy）原位显示加载态。 -->
                    <button
                      type="button"
                      class="flex h-8 shrink-0 {voiceBusy
                        ? 'cursor-default'
                        : 'cursor-pointer'} items-center gap-2 rounded-full bg-foreground/10 pr-3 pl-2.5"
                      onclick={() => void finishRecording(true)}
                      disabled={voiceBusy}
                      aria-label={t('composer.recordingStop')}
                      data-testid={connectMode
                        ? 'connect-im-voice-recording'
                        : 'composer-recording'}
                    >
                      {#if voiceBusy}
                        <Loader2 class="size-3.5 animate-spin text-foreground" aria-hidden="true" />
                      {:else}
                        <span class="size-2.5 rounded-[3px] bg-foreground" aria-hidden="true"
                        ></span>
                      {/if}
                      <span class="text-xs text-foreground tabular-nums">
                        {formatRecordingDuration(recordingElapsed)}
                      </span>
                      <span class="flex items-center gap-0.5" aria-hidden="true">
                        {#each [0, 1, 2, 3] as dot (dot)}
                          <span
                            class="voice-dot size-1 rounded-full bg-foreground/70"
                            style="animation-delay: {dot * 0.18}s"
                          ></span>
                        {/each}
                      </span>
                    </button>
                  {:else if rightAction === 'voice' && composerButtons.voiceInput.visible}
                    <!-- 语音键：点击开始录音（录音中原位变胶囊）；有内容时
                     此位让给发送键。语音对话模式的入口在右侧发送键左边（Speech 键）。 -->
                    <button
                      type="button"
                      class="flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-full transition-opacity hover:opacity-90 disabled:pointer-events-none disabled:cursor-default disabled:opacity-50 {botAccentPaint
                        ? ''
                        : 'bg-foreground text-background'}"
                      style:background={botAccentPaint?.background}
                      style:color={botAccentPaint?.color}
                      onclick={() => void startRecording()}
                      disabled={composerButtons.voiceInput.disabled}
                      aria-label={t('composer.voiceStart')}
                      title={composerButtons.voiceInput.hint ?? t('composer.voiceStart')}
                      data-testid={connectMode
                        ? 'connect-im-voice-input-button'
                        : 'composer-voice-start'}
                    >
                      <AudioLines class="size-4" />
                    </button>
                  {/if}
                  <!-- Connect 发送在途时内容已清空、hasContent 变 false；录音中 rightAction 让位给胶囊，
                       这里补 connectSendBusy 让发送键（转圈）不被挤掉。 -->
                  {#if composerButtons.send.visible && (hasContent || rightAction === 'send' || (connectMode && connectSendBusy))}
                    {@render sendButton()}
                  {/if}
                </div>
              </div>
            </div>
            {#if plusMenu.menuOpen}
              <div
                class="absolute bottom-full left-1 z-40 mb-2 max-w-[calc(100vw-1rem)]"
                bind:this={plusPopoverEl}
                data-testid="composer-plus-popover"
              >
                <div
                  class="flex max-h-[calc(100vh-8rem)] w-72 max-w-[calc(100vw-2rem)] flex-col overflow-y-auto rounded-xl border bg-popover p-1 shadow-lg"
                  data-testid="composer-plus-menu"
                >
                  <div class="flex flex-col" role="menu" aria-label={t('composer.plusMenu')}>
                    {#if composerButtons.attach.visible && !emojiPanelOpen}
                      <button
                        bind:this={pickFileBtnEl}
                        type="button"
                        role="menuitem"
                        class="flex w-full cursor-pointer items-center gap-2 rounded-md py-1.5 pr-2 pl-2.5 text-left text-sm hover:bg-accent disabled:pointer-events-none disabled:opacity-50"
                        onclick={selectLocalFile}
                        disabled={readOnly || composerButtons.attach.disabled}
                        title={composerButtons.attach.hint ?? undefined}
                        data-testid="composer-pick-file"
                      >
                        <Paperclip class="size-4 shrink-0" aria-hidden="true" />
                        <span class="truncate">{t('composer.pickLocalFile')}</span>
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        class="flex w-full cursor-pointer items-center gap-2 rounded-md py-1.5 pr-2 pl-2.5 text-left text-sm hover:bg-accent disabled:pointer-events-none disabled:opacity-50"
                        onclick={() => void selectScreenshot()}
                        disabled={readOnly || composerButtons.attach.disabled || screenshotBusy}
                        title={composerButtons.attach.hint ?? undefined}
                        data-testid="composer-pick-screenshot"
                      >
                        {#if screenshotBusy}
                          <Loader2 class="size-4 shrink-0 animate-spin" aria-hidden="true" />
                        {:else}
                          <Scissors class="size-4 shrink-0" aria-hidden="true" />
                        {/if}
                        <span class="truncate">{t('composer.pickScreenshot')}</span>
                      </button>
                    {/if}
                    {#if composerButtons.emoji.visible}
                      <div
                        class="flex items-center gap-1 rounded-md px-1.5 py-1"
                        role="group"
                        aria-label={t('composer.emojiInsert')}
                        data-testid="composer-emoji-row"
                      >
                        <Smile class="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                        <div class="flex min-w-0 flex-1 items-center gap-0.5 overflow-hidden">
                          {#each QUICK_EMOJIS as quick (quick)}
                            <button
                              type="button"
                              class="flex size-7 shrink-0 cursor-pointer items-center justify-center rounded text-base hover:bg-accent disabled:pointer-events-none disabled:opacity-50"
                              role="menuitem"
                              onpointerdown={(event) => event.preventDefault()}
                              onclick={(event) => insertEmoji(quick, event)}
                              disabled={composerButtons.emoji.disabled}
                              data-testid="composer-emoji-quick-item"
                            >
                              {quick}
                            </button>
                          {/each}
                        </div>
                        <button
                          bind:this={emojiMoreBtnEl}
                          type="button"
                          role="menuitem"
                          class="flex size-7 shrink-0 cursor-pointer items-center justify-center rounded hover:bg-accent disabled:pointer-events-none disabled:opacity-50"
                          onclick={() => (plusMenu = toggleEmojiPicker(plusMenu))}
                          disabled={composerButtons.emoji.disabled}
                          aria-label={t('composer.moreEmojis')}
                          title={composerButtons.emoji.hint ?? t('composer.moreEmojis')}
                          aria-haspopup="dialog"
                          aria-expanded={plusMenu.emojiPickerOpen}
                          data-testid="composer-emoji-more"
                        >
                          <ChevronRight class="size-4" aria-hidden="true" />
                        </button>
                      </div>
                    {/if}
                  </div>
                  {#if emojiPanelOpen}
                    <ComposerEmojiPicker onpick={insertEmoji} embedded />
                  {/if}
                </div>
              </div>
            {/if}
          </div>
        {/if}
      </div>
    </div>
  {/if}

  <!-- 撤回失败待发消息前的覆盖确认：输入框已有内容时确认后才覆盖。 -->
  <Dialog
    open={pendingWithdrawConfirm !== null}
    onOpenChange={(open) => (pendingWithdrawConfirm = open ? pendingWithdrawConfirm : null)}
  >
    <DialogContent class="max-w-md" data-testid="pending-withdraw-confirm-dialog">
      <DialogHeader>
        <DialogTitle>{t('chats.pendingWithdrawConfirmTitle')}</DialogTitle>
      </DialogHeader>
      <p class="text-sm text-muted-foreground" data-testid="pending-withdraw-confirm-body">
        {t('chats.pendingWithdrawConfirmBody')}
      </p>
      <DialogFooter>
        <Button
          variant="outline"
          onclick={() => (pendingWithdrawConfirm = null)}
          data-testid="pending-withdraw-cancel"
        >
          {t('common.cancel')}
        </Button>
        <Button
          onclick={() => {
            const current = pendingWithdrawConfirm;
            pendingWithdrawConfirm = null;
            if (current !== null) performWithdrawPending(current.localId);
          }}
          data-testid="pending-withdraw-confirm-submit"
        >
          {t('chats.pendingWithdrawConfirmAction')}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</div>
