<script lang="ts">
  import type { Component } from 'svelte';
  import {
    AlarmClock,
    CircleAlert,
    ClipboardList,
    Copy,
    Eye,
    EyeClosed,
    EyeOff,
    Expand,
    MoreHorizontal,
    Pin,
    Reply,
    RotateCw,
    ShieldAlert,
    Undo2,
    type LucideIcon,
  } from '@lucide/svelte';
  import * as Tooltip from '$lib/components/ui/tooltip/index.js';
  import * as DropdownMenu from '$lib/components/ui/dropdown-menu/index.js';
  import { toast } from 'svelte-sonner';
  import { errorText, t } from '$lib/i18n';
  import { chat } from '$lib/stores/chat.svelte';
  import { delegations } from '$lib/stores/delegations.svelte';
  import { getChatSession } from './chat-session-context';
  import { settingsStore } from '$lib/stores/settings.svelte';
  import { contacts } from '$lib/stores/contacts.svelte';
  import { shell } from '$lib/stores/shell.svelte';
  import { narrowLayout } from '$lib/features/shell/narrow-layout.svelte';
  import { NATIVE_SHELL } from '$lib/features/web-shell/shell';
  import BotAvatar from '$lib/avatars/BotAvatar.svelte';
  import MemberAvatar from '$lib/features/team/MemberAvatar.svelte';
  import { connections } from '$lib/rpc/connections.svelte';
  import { teamContext } from '$lib/features/team/team-context.svelte';
  import MessageBody from './MessageBody.svelte';
  import { canViewMessageFullscreen, messageViewer } from './message-viewer.svelte';
  import { getMessageViewerHost } from './message-viewer-scope';
  import { reportViewer } from '$lib/features/present/report-viewer.svelte';
  import MessageReactionBar from './MessageReactionBar.svelte';
  import MessageReactionChips from './MessageReactionChips.svelte';
  import { messageReactions, REPORT_EMOJI } from './message-reactions.svelte';
  import { reactionTargetOf } from './message-reaction-target';
  import {
    avatarOriginBotName,
    EXCHANGE_AVATAR_SIZE_CLASS,
    EXCHANGE_AVATAR_SPACER_CLASS,
    EXCHANGE_ROW_GAP_CLASS,
    exchangeMessageShape,
    exchangeRemotePeerOf,
    isExchangeConversation,
    teamMessageSide,
  } from './exchange-message';
  import { COMPACT_AVATAR_SIZE_CLASS, COMPACT_AVATAR_SPACER_CLASS } from './message-avatar-column';
  import { teamDirectChatOf, teamDirectCollabSemanticsOf } from './team-direct-chat';
  import { teamBotModeOf } from '$lib/features/team/team-bots.svelte';
  import MessageAttachments from './MessageAttachments.svelte';
  import {
    quotePreviewText,
    quoteSenderLabel,
    quoteSourceOfMessage,
    quotedSnapshotLine,
  } from './message-quote-text';
  import { isReportCardMessage } from '$lib/features/present/report-card';
  import QuotedMedia from './QuotedMedia.svelte';
  import FileArtifacts from '$lib/features/files/FileArtifacts.svelte';
  import {
    collectTaskArtifactCoverage,
    taskProgressIdOf,
    visibleTaskAttachments,
  } from './task-attachments';
  import { workbench } from '$lib/features/workbench/workbench.svelte';
  import { stickies } from './stickies.svelte';
  import { voiceRecordingOf } from './voice-message';
  import { isCompactArtifactsOnly, scheduleSourceTitleOf, todoSourceOf } from './empty-message';
  import { clientIdentity } from '$lib/features/collab/client-identity';
  import { messageVisibility, type DisplayMessage } from '$lib/stores/message-visibility.svelte';

  /**
   * Message row layout and interactions: user-side reversal, project avatars,
   * quoted previews, hover reaction/copy/recall/More actions, the context menu,
   * and evidence highlighting. Hidden Bot rows render only the accessible
   * placeholder. MessageBody and MessageAttachments own bubble content.
   */
  let {
    message,
    isLast = false,
    merge = { above: false, below: false },
  }: {
    message: DisplayMessage;
    isLast?: boolean;
    merge?: { above: boolean; below: boolean };
  } = $props();

  const isUser = $derived(message.senderType === 'user');
  /** 乐观发送的待发条目（仅列表末尾占位条目有；已落库消息 undefined）。 */
  const pending = $derived(message.pending ?? null);
  const pendingFailed = $derived(pending?.state === 'failed');
  // 失效附件被摘掉且无正文时已无可发送内容，不再提供重试（避免无限同因失败）。
  const pendingRetryable = $derived(
    pendingFailed &&
      (('text' in message.content && message.content.text.trim().length > 0) ||
        message.attachments.length > 0),
  );
  const pendingErrorTitle = $derived(
    !pendingFailed
      ? ''
      : pending?.errorCode != null && pending.errorCode.length > 0
        ? t('chats.pending.failed', {
            reason: errorText(pending.errorCode, t('chats.pending.sendFailed')),
          })
        : t('chats.pending.sendFailed'),
  );
  function retryPending(): void {
    if (pending === null) return;
    session.retryPending(pending.localId);
  }
  function withdrawPending(): void {
    if (pending === null) return;
    session.requestPendingWithdraw(pending.localId);
  }
  /**
   * 手机形态：窄屏或原生壳。原生壳即使横屏也走单栏（narrowLayout 恒窄），
   * 消息行统一按「100% - 一个头像宽」限宽，不按桌面百分比。
   */
  const compact = $derived(narrowLayout.narrow || NATIVE_SHELL);
  /** D71：另一个 Bot 代用户转交的消息（B 的私聊）——标注来源，不可撤回。 */
  const delegatedBy = $derived(
    message.senderType === 'user' &&
      'origin' in message.content &&
      message.content.origin === 'delegation'
      ? (message.content.delegatedBy ?? '')
      : null,
  );
  /** D80：定时触发的对话轮发出的回复——气泡下方「⏰ 标题」，点开定时任务列表。 */
  const scheduleTitle = $derived(scheduleSourceTitleOf(message));
  /**
   * D94：系统分享导入的用户消息——气泡下方一个只读标签「通过系统分享导入」。
   * 不生成用户口吻的默认文案，正文只有用户自己写的附言（可能为空）。
   */
  const isShareImport = $derived(
    isUser &&
      message.kind === 'text' &&
      'shareIntakeId' in message.content &&
      typeof message.content.shareIntakeId === 'string' &&
      message.content.shareIntakeId.length > 0,
  );
  /** D121：这条用户消息来自另一台客户端（设备）时标注「来自 X」。 */
  const clientSource = $derived.by(() => {
    if (!isUser || message.kind !== 'text') return null;
    const content = message.content as { client?: { id: string; name: string } };
    return content.client ?? null;
  });
  const clientSourceLabel = $derived(
    clientSource !== null && clientSource.id !== clientIdentity.id
      ? t('collab.messageFrom', { name: clientSource.name })
      : null,
  );
  /** D90：工作台事项派发引出的回复——气泡下方「📋 标题」，点开工作台该事项。 */
  const todoSource = $derived(todoSourceOf(message));
  // 头像：项目组里非用户消息带头像（头像即发送者身份，不渲染名字/时间行）；
  // v2.3 交换会话双侧都是 Bot——两边都带头像，同一 Bot 连续消息只有第一条
  // 带（merge.above 为真时留同尺寸占位，保持对齐不塌）。
  const session = getChatSession();
  /** 消息行所在宿主的浮层 scope（主会话 pane / 看板卡片对话）。 */
  const messageViewerHost = getMessageViewerHost();
  const isHidden = $derived(
    message.senderType === 'bot' &&
      messageVisibility.isHidden(session.source, message.conversationId, message.id),
  );
  const isProjectChat = $derived(session.view?.conversation.type === 'project');
  /**
   * v2.3 交换会话形态：发起方 A 相当于这条对话里的「用户」——消息居右、
   * 用户样式气泡（userStyle 传给 MessageBody）；B 居左 Bot 样式。普通对话
   * shape 为 null，isUser 保持按 senderType。
   */
  const exchangeShape = $derived(exchangeMessageShape(session.view?.conversation, message));
  const exchangeChat = $derived(isExchangeConversation(session.view?.conversation));
  /**
   * 反向跨实例委派的隐藏配对会话：远端发起 Bot 不在本地通讯录（id 可能撞本地
   * 同 id Bot）——名字用委派行 remotePeerName，头像回退通用占位不借用本地记录。
   */
  const exchangeRemote = $derived(
    exchangeChat
      ? exchangeRemotePeerOf(Object.values(delegations.byId), session.view?.conversation.id ?? '')
      : null,
  );
  const senderIsRemote = $derived(
    exchangeRemote !== null && message.senderBotId === exchangeRemote.botId,
  );
  /**
   * 团队上下文的用户消息分侧（T5）：按 senderPrincipalId 判左右（自己在右）。
   * 非团队上下文恒 null——userSide 保持既有 senderType 判定，行为不变。
   * T7 桌面融合视图：团队来源会话用该来源的活跃成员判自己。
   */
  const teamSelf = $derived.by(() => {
    if (session.source !== 'local') return connections.get(session.source).memberId;
    return teamContext.member?.id ?? null;
  });
  const teamActive = $derived(teamContext.active || session.source !== 'local');
  const teamSide = $derived(teamMessageSide(teamActive, teamSelf, message));
  /** T8 离线只读：团队来源断线时写操作（撤回等）置灰（缓存只读镜像）。 */
  const teamOffline = $derived(
    session.source !== 'local' && connections.get(session.source).status !== 'connected',
  );
  /** 布局用的「用户侧」（行方向 / 对齐 / 操作钮位置）：交换会话的发起方也算。 */
  const userSide = $derived(
    exchangeShape?.side === 'issuer' || (teamSide === null && isUser) || teamSide?.side === 'self',
  );
  /** 团队对端成员消息：左侧显示发送人名（快照优先，回落名册 / 主体 id）。 */
  const teamPeer = $derived(teamSide?.side === 'peer' ? teamSide : null);
  const teamPeerMember = $derived(
    teamPeer === null || teamPeer.principalId === null
      ? null
      : session.source === 'local'
        ? teamContext.memberById(teamPeer.principalId)
        : contacts.teamMemberById(session.source, teamPeer.principalId),
  );
  const teamPeerName = $derived(
    teamPeer === null
      ? ''
      : teamPeer.senderName || teamPeerMember?.displayName || teamPeer.principalId || '',
  );
  /**
   * 团队公共 Bot 直聊的用户消息发送者（2026-11）：公共 Bot（public /
   * restricted）团队成员都能与它对话，用户消息右侧带发送者头像做来源标记
   * （发送者 = 自己；私有 Bot 严格一对一，与 Composer presence 行同一开关，
   * 两者都不渲染）。null = 非团队直聊 / 私有 Bot / 档位未知（成员面清单未
   * 加载，降级保现状——不渲染头像）。
   */
  const teamDirectSelfSenderId = $derived.by(() => {
    const direct = teamDirectChatOf(session.view?.conversation);
    if (direct === null || teamSide?.side !== 'self') return null;
    const { showSenderAvatar } = teamDirectCollabSemanticsOf(
      teamBotModeOf(session.source, direct.botId),
    );
    return showSenderAvatar ? (teamSide.principalId ?? teamSelf ?? null) : null;
  });
  const teamDirectSelfMember = $derived(
    teamDirectSelfSenderId === null
      ? null
      : session.source === 'local'
        ? teamContext.memberById(teamDirectSelfSenderId)
        : contacts.teamMemberById(session.source, teamDirectSelfSenderId),
  );
  const teamDirectSelfName = $derived(
    teamDirectSelfMember?.displayName ?? settingsStore.userDisplayName,
  );
  /**
   * 消息行的头像槽位（占位）类：与模板里实际渲染头像的分支一一对应——交换
   * 会话两侧 40px（size-10），团队对端成员 / 公共 Bot 直聊的自己 / 项目组 Bot
   * 28px（size-7）。隐藏消息占位与提示行镜像共用它，列宽不会塌。
   */
  const rowAvatarSpacerClass = $derived(
    exchangeChat
      ? EXCHANGE_AVATAR_SPACER_CLASS
      : teamPeer !== null || teamDirectSelfSenderId !== null || (!isUser && isProjectChat)
        ? COMPACT_AVATAR_SPACER_CLASS
        : null,
  );
  /**
   * 提示行镜像消息行的头像槽位：带头像的消息（交换会话 / 团队对端成员 /
   * 公共 Bot 直聊的自己 / 项目组 Bot）在提示行留同尺寸占位，使「来自 X」等
   * 提示与气泡列左右对齐保持一致（提示行列宽与气泡列同为 chat-flow-width /
   * 窄屏 calc(100%-32px)）。
   */
  const hintsAvatarClass = $derived(
    exchangeChat
      ? EXCHANGE_AVATAR_SIZE_CLASS
      : rowAvatarSpacerClass !== null
        ? COMPACT_AVATAR_SIZE_CLASS
        : null,
  );
  /** T10 预留：分身代回（origin='avatar'）的气泡徽标数据；非分身消息为 null。 */
  const avatarBadgeName = $derived(avatarOriginBotName(message));
  /** D149：另一个 Bot 代用户发给本对话的消息——底部标「由 A 代发」。 */
  const relayedBy = $derived.by(() => {
    if (!isUser || message.kind !== 'text' || !('relay' in message.content)) return null;
    const relay = message.content.relay;
    return relay !== undefined && relay.fromBotName.length > 0 ? relay.fromBotName : null;
  });
  /** Sender's stored avatar (preset / upload), falling back to initials. */
  const senderBot = $derived(
    message.senderBotId === null || senderIsRemote
      ? null
      : (session.view?.members.find((m) => m.bot.id === message.senderBotId)?.bot ??
          contacts.bots.find((b) => b.id === message.senderBotId) ??
          null),
  );
  const name = $derived(
    isUser || message.senderBotId === null
      ? ''
      : senderIsRemote
        ? (exchangeRemote?.name ?? '')
        : chat.botName(message.senderBotId),
  );
  /** 交换会话气泡两侧的头像名（A 的行 isUser 已翻转，不能用 name）。 */
  const avatarName = $derived(
    message.senderBotId === null
      ? ''
      : senderIsRemote
        ? (exchangeRemote?.name ?? '')
        : chat.botName(message.senderBotId),
  );
  /** Quoted message preview (引用回复): resolved from the loaded window. */
  const quoted = $derived(
    message.replyTo !== null
      ? (session.view?.messages.find((m) => m.id === message.replyTo) ?? null)
      : null,
  );
  const quotedHidden = $derived(
    quoted !== null &&
      quoted.senderType === 'bot' &&
      messageVisibility.isHidden(session.source, quoted.conversationId, quoted.id),
  );
  const quotedSource = $derived.by(() =>
    quoted === null
      ? null
      : quoteSourceOfMessage(quoted, {
          untitled: t('present.untitled'),
          conclusion: t('present.report.conclusion'),
        }),
  );
  const quotedName = $derived.by(() => {
    if (quoted === null) return '';
    if (quoted.senderType === 'user') {
      // 团队上下文（T5）：被引用的用户消息来自其他成员时显示成员名，否则保持「我」。
      const side = teamMessageSide(teamContext.active, teamContext.member?.id ?? null, quoted);
      if (side?.side === 'peer') {
        return (
          side.senderName ||
          (side.principalId !== null
            ? (teamContext.memberById(side.principalId)?.displayName ?? side.principalId)
            : '') ||
          settingsStore.userDisplayName
        );
      }
      return settingsStore.userDisplayName;
    }
    return quoteSenderLabel({
      senderBotId: quotedSource?.senderBotId ?? null,
      isReportCard: isReportCardMessage(quoted),
      botName: (botId) => chat.botName(botId),
      reportLabel: t('present.report.subtitle'),
    });
  });
  /** 引用块预览文本：普通消息取正文、report 报告卡取卡片可读文本（同引用口径）。 */
  const quotedPreviewText = $derived(
    quotedSource === null ? '' : quotePreviewText(quotedSource.text),
  );
  /** 引用块里的被引用附件（图片缩略图 / 文件 chip）：映射成 QuotedMedia 的轻量形状。 */
  const quotedAttachments = $derived(
    quoted === null
      ? []
      : quoted.attachments.map((a) => ({
          attachmentId: a.id,
          fileName: a.fileName,
          mime: a.mime,
          size: a.size,
        })),
  );
  /**
   * 被引用目标不在当前加载窗口（PAGE_SIZE=60）时，用引用时留下的快照渲染引用行
   * （右栏「产物 → 报告」可以引用早于窗口的报告）；快照也没有（重启后 / 别端发送）
   * 退化为占位提示，而不是整条引用行消失。
   */
  const quotedFallback = $derived(
    quoted === null && message.replyTo !== null ? session.quoteSnapshotOf(message.replyTo) : null,
  );
  const quotedFallbackLine = $derived(
    quotedSnapshotLine(quotedFallback, {
      userDisplayName: settingsStore.userDisplayName,
      botName: (botId) => chat.botName(botId),
      reportLabel: t('present.report.subtitle'),
    }),
  );

  let menuPos = $state<{ x: number; y: number } | null>(null);

  // hover 操作钮的垂直锚点：只对「消息体」（气泡 / 语音 / 撤回文案）居中，纯附件
  // 消息退回到附件行（附件行即消息体，见 MessageBody）。外层消息行里还有引用块、
  // 附件、reaction chips 等上下内容，它们的总高度不能作为居中基准，否则发图片时
  // 操作钮会落在「图片 + 气泡」的中心，看起来比气泡偏上一大截。
  // 用 JS 量高度而不是把操作钮塞进气泡行：操作钮仍在行内占位（常驻 invisible），
  // 宽度不挤压气泡，横向位置也与既有布局一致。
  let rowEl = $state<HTMLDivElement | null>(null);
  let bodyEl = $state<HTMLDivElement | null>(null);
  let attachmentsEl = $state<HTMLDivElement | null>(null);
  let actionsEl = $state<HTMLDivElement | null>(null);
  let actionsOffset = $state(0);

  $effect(() => {
    const row = rowEl;
    const actions = actionsEl;
    if (row === null || actions === null) return;
    const body = bodyEl;
    const attachments = attachmentsEl;

    const update = (): void => {
      // 锚点取消息体的实际内容元素：外层 wrapper 高度可能含子元素的外边距
      // （如附件行的 mb-1），直接量 wrapper 会让按钮比图片视觉中心低半格。
      const anchorOf = (root: HTMLElement | null): HTMLElement | null => {
        if (root === null) return null;
        const child = root.firstElementChild;
        if (child instanceof HTMLElement && child.getBoundingClientRect().height > 0) return child;
        return root.getBoundingClientRect().height > 0 ? root : null;
      };
      const anchor = anchorOf(body) ?? anchorOf(attachments);
      if (anchor === null) {
        actionsOffset = 0;
        return;
      }
      const rowRect = row.getBoundingClientRect();
      const anchorRect = anchor.getBoundingClientRect();
      const offset = anchorRect.top - rowRect.top + (anchorRect.height - actions.offsetHeight) / 2;
      actionsOffset = Math.max(0, Math.round(offset));
    };

    update();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(update);
    observer.observe(row);
    observer.observe(actions);
    if (body !== null) observer.observe(body);
    if (attachments !== null) observer.observe(attachments);
    return () => observer.disconnect();
  });

  // hover / 右键共用的操作集合：引用对所有消息可用；待发消息只提供失败态的重试 / 撤回。
  const canAct = $derived(message.status !== 'recalled' && pending === null);
  const canHide = $derived(!isHidden && message.senderType === 'bot' && canAct);
  /**
   * 可反应 / 可举报的消息（AI 内容举报 §3.1 / §4.1）：Bot 发出的 text / card
   * 且未撤回。交换会话两侧都是 Bot——B 侧消息同样可举报；团队对端成员消息
   * senderType 非 bot，天然不出入口。
   */
  const canReact = $derived(
    !isHidden &&
      message.senderType === 'bot' &&
      (message.kind === 'text' || message.kind === 'card') &&
      message.status !== 'recalled',
  );
  /** 一次 reaction / 举报点击所需的全部输入（Bar 与右键菜单共用同一构造）。 */
  const reactionTarget = $derived(canReact ? reactionTargetOf(session, message) : null);
  // 进入会话时预取整个 conversation 的 reaction 聚合（幂等，store 内部去重；
  // core 无 reaction 事件，靠打开时一次拉取）。挂在消息行上而非会话 store，
  // 是为了不改既有 store 的行为。
  $effect(() => {
    void messageReactions.prefetch(session.source, message.conversationId);
  });
  /** 举报不当内容（§4.5）：与 👎 完全同流程——记 👎 reaction + reports.submit，无确认。 */
  function reportMessage(): void {
    if (reactionTarget === null) return;
    messageReactions.handleReact(reactionTarget, REPORT_EMOJI);
  }

  /** 可复制的纯文本：仅文本消息（卡片、任务事件等结构化内容不提供复制）。 */
  const messageText = $derived('text' in message.content ? message.content.text : '');
  const hasText = $derived(messageText.length > 0);
  /** Bot file cards carried by this reply (files.preview is scoped by conversation). */
  const artifacts = $derived(
    message.senderType === 'bot' && 'artifacts' in message.content
      ? (message.content.artifacts ?? [])
      : [],
  );
  const canCopy = $derived(!isHidden && canAct && hasText);
  /** 整条钉为便签：便签是纯文本，只对有正文的消息提供（与复制同一门槛）。 */
  const canPin = $derived(!isHidden && canAct && hasText);
  /** 全屏查看：仅可渲染为 markdown 的文本消息（撤回 / 语音 / 卡片 / 系统事件不提供）。 */
  const canViewFullscreen = $derived(!isHidden && canAct && canViewMessageFullscreen(message));
  /** 与 MessageBody 同口径：交换会话的发起方按用户消息渲染（@ 提及 / 硬换行）。 */
  const rendersAsUser = $derived(isUser || exchangeShape?.side === 'issuer');
  /** 全屏查看标题：与消息行 aria-label / 显示名同来源（对端成员 > 交换会话 > 用户侧 > Bot 名）。 */
  const viewerTitle = $derived.by(() => {
    if (teamPeer !== null) return teamPeerName;
    if (exchangeChat) return name || avatarName || settingsStore.userDisplayName;
    if (userSide) return teamDirectSelfName || settingsStore.userDisplayName;
    return name || avatarName;
  });
  /**
   * 撤回（design/02 §撤回与编辑）：只挂在本会话记录最后一条用户消息上（转交消息
   * 除外）。团队上下文（T5）只挂在自己的消息上——对端成员的消息不可撤回。
   */
  const canRecall = $derived(
    canAct &&
      isLast &&
      message.senderType === 'user' &&
      delegatedBy === null &&
      !teamOffline &&
      (teamSide === null || teamSide.side === 'self'),
  );
  /**
   * 语音消息的原始录音附件由语音气泡自己播放（53 号修订 v3）：附件行不再重复
   * 渲染它（撤回的语音消息同样过滤——不再露出可播放的录音）；其它附件（异常
   * 数据）照常显示。Bot 语音消息没有附件。
   */
  const voiceAttachment = $derived(voiceRecordingOf(message));
  /**
   * 任务进度消息（origin='task'）的附件只是投递副本。任务产出的文件统一进
   * 回答末尾的文件清单（核心把附件路径记为任务文件并打 `sourceTaskId`），
   * 只有**同一任务、更晚且可见**的文件卡才算替代；同名文件来自别的任务 /
   * 更早轮次、或回答被用户隐藏时，附件行保留（历史数据也没有来源标记）。
   * 内联媒体（图片 / 视频 / 音频）不折叠，避免播放器随消息消失。
   */
  function artifactMessageVisible(candidate: DisplayMessage): boolean {
    if (candidate.status === 'recalled') return false;
    return !(
      candidate.senderType === 'bot' &&
      messageVisibility.isHidden(session.source, candidate.conversationId, candidate.id)
    );
  }
  const taskArtifactCoverage = $derived.by(() => {
    const taskId = taskProgressIdOf(message);
    if (taskId === null || message.attachments.length === 0) return undefined;
    return collectTaskArtifactCoverage(session.view?.messages ?? [], artifactMessageVisible).get(
      taskId,
    );
  });
  const shownAttachments = $derived.by(() => {
    const attachments = visibleTaskAttachments(message, taskArtifactCoverage);
    if (voiceAttachment === null) return attachments;
    return attachments.filter((attachment) => attachment.id !== voiceAttachment.id);
  });
  /**
   * 气泡下方提示行是否有内容。整行按需挂载：提示行会为带头像的消息留一个
   * 同尺寸占位（交换会话 size-10），无条件挂载会在无任何提示时留下一条
   * 40px 高的空行，把连续气泡撑出大片空白。
   */
  const hasHints = $derived(
    avatarBadgeName !== null ||
      relayedBy !== null ||
      clientSourceLabel !== null ||
      artifacts.length > 0 ||
      isShareImport ||
      scheduleTitle !== null ||
      todoSource !== null,
  );
  /**
   * 只有附注区可渲染的 Bot 消息（2026-12 空消息空行修复）：例如正文为空、只带
   * 文件卡的纯文件卡回答。MessageBody 不渲染任何气泡，历史实现仍渲染整行（头像 +
   * 空气泡列 + 常驻 invisible 操作栏占位），把空消息撑成一条空白行。这类消息只
   * 渲染附注区（文件卡 / 来源提示），不再渲染空气泡行、头像与操作栏占位；外层
   * `message-<id>` 锚点保留（搜索跳转与高亮依赖）。带附件 / 引用 / 成员名 /
   * 转交标注的消息、以及项目组对话（头像即发送者身份）仍走常规消息行；
   * 紧凑分支无附注且无 reaction 时整行留空（判定见 `empty-message.ts`）。
   */
  const compactArtifactsOnly = $derived(
    isCompactArtifactsOnly(message, {
      rendersAsUser,
      hasShownAttachments: shownAttachments.length > 0,
      // 引用行现在在有 replyTo 时总会渲染（窗口内 / 快照回退 / 占位），都算有引用了。
      hasQuoted: quoted !== null || quotedHidden || message.replyTo !== null,
      isTeamPeer: teamPeer !== null,
      isDelegatedBy: delegatedBy !== null,
      isProjectChat,
    }),
  );
  /** 紧凑分支可渲染的附注（提示行 / reaction / 交换会话发送者名）；都无时整行留空。 */
  const compactReactionSummaries = $derived(
    messageReactions.summariesOf(session.source, message.conversationId, message.id),
  );
  const compactHasContent = $derived(
    hasHints ||
      compactReactionSummaries.length > 0 ||
      (exchangeChat && !merge.above && avatarName.length > 0),
  );
  const compactBlank = $derived(compactArtifactsOnly && !compactHasContent);

  /** 撤回最后一条用户消息：正文交回输入框，改写后可重发；失败 toast 不回填。 */
  async function recallMessage(): Promise<void> {
    const text = messageText;
    if (await chat.recall(message.id)) session.requestComposerInsert(text);
  }

  function quote(): void {
    if (isHidden) return;
    session.startReply(message);
  }

  function setHidden(hidden: boolean): void {
    if (hidden && !canHide) return;
    if (!hidden && !isHidden) return;
    session.setMessageHidden(message.id, hidden);
  }

  async function copyText(): Promise<void> {
    if (isHidden) return;
    try {
      await navigator.clipboard.writeText(messageText);
    } catch {
      // 剪贴板写入会因权限 / 失焦被拒（NotAllowedError）：给出明确失败提示，
      // 不让它变成未处理的 promise rejection，也不能假装「已复制」。
      toast.error(t('messages.copyFailed'));
      return;
    }
    toast.success(t('messages.copied'));
  }

  /** 在独立浮层里以 Markdown 渲染当前消息（窄气泡里的表格等富内容可全宽阅读）。 */
  function openFullscreen(): void {
    if (!canViewFullscreen) return;
    reportViewer.close();
    messageViewer.show({
      messageId: message.id,
      conversationId: message.conversationId,
      session,
      host: messageViewerHost,
      title: viewerTitle,
      role: rendersAsUser ? 'user' : 'bot',
      content: messageText,
      mentions: message.mentions,
    });
  }

  /** 整条消息钉成便签（与选中文本钉便签同一入口，作用域在便签卡片上切换）。 */
  function pinMessage(): void {
    if (isHidden) return;
    const conversationId = session.view?.conversation.id;
    if (conversationId === undefined) return;
    stickies.pin(messageText, conversationId, 'conversation');
  }

  function openMenuAt(x: number, y: number): void {
    // 右键菜单最多 7 项（引用 / 复制 / 全屏查看 / 固定 / 举报 / 隐藏），
    // 高度约 240px；按整组上限给底部留位，避免新增项后末项被窗口裁掉。
    menuPos = {
      x: Math.max(0, Math.min(x, window.innerWidth - 170)),
      y: Math.max(0, Math.min(y, window.innerHeight - 240)),
    };
  }

  function openMenu(event: MouseEvent): void {
    if (!canAct && !isHidden) return;
    event.preventDefault();
    openMenuAt(event.clientX, event.clientY);
  }

  /** 紧凑附注区的「更多」按钮：键盘 / 指针点击都按按钮位置展开同一操作菜单。 */
  function openMenuFromControl(event: MouseEvent): void {
    if (!canAct && !isHidden) return;
    event.preventDefault();
    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
    openMenuAt(rect.left, rect.bottom);
  }

  function openMenuFromKeyboard(event: KeyboardEvent): void {
    if (
      event.key !== 'Enter' &&
      event.key !== ' ' &&
      event.key !== 'ContextMenu' &&
      !(event.shiftKey && event.key === 'F10')
    ) {
      return;
    }
    event.preventDefault();
    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
    openMenuAt(rect.left, rect.bottom);
  }
</script>

{#snippet menuRow(icon: LucideIcon, label: string, onclick: () => void, testid: string)}
  {@const Icon = icon as unknown as Component<{ class?: string }>}
  <button
    type="button"
    class="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-sm transition-colors hover:bg-accent"
    {onclick}
    data-testid={testid}
  >
    <Icon class="size-3.5" />
    {label}
  </button>
{/snippet}

{#snippet extrasColumn()}
  {#if avatarBadgeName !== null}
    <!-- 分身代回徽标（T10 预留，本阶段只渲染；62.06）。 -->
    <span class="mt-0.5 text-[11px] text-muted-foreground" data-testid="avatar-origin-badge">
      {t('chats.avatarOriginBadge', { name: avatarBadgeName })}
    </span>
  {/if}

  {#if clientSourceLabel !== null}
    <span class="mt-0.5 text-[11px] text-muted-foreground" data-testid="message-client-source"
      >{clientSourceLabel}</span
    >
  {/if}

  {#if relayedBy !== null}
    <span class="mt-0.5 text-[11px] text-muted-foreground" data-testid="relay-source"
      >{t('relay.sentBy', { name: relayedBy })}</span
    >
  {/if}

  {#if artifacts.length > 0}
    <FileArtifacts {artifacts} conversationId={message.conversationId} />
  {/if}

  {#if isShareImport}
    <span class="mt-0.5 text-[11px] text-muted-foreground" data-testid="share-source"
      >{t('share.imported')}</span
    >
  {/if}

  {#if scheduleTitle !== null}
    <button
      type="button"
      class="mt-0.5 inline-flex max-w-full items-start gap-1 text-left text-[11px] text-muted-foreground hover:text-foreground"
      title={t('schedules.sourceHint')}
      onclick={() => shell.openSchedules()}
      data-testid="schedule-source"
    >
      <AlarmClock class="mt-0.5 size-3 shrink-0" aria-hidden="true" />{scheduleTitle}
    </button>
  {/if}

  {#if todoSource !== null}
    <!-- 窄屏暂无工作台入口（P1）：标签只读。 -->
    {#if narrowLayout.narrow}
      <span
        class="mt-0.5 inline-flex max-w-full items-start gap-1 text-left text-[11px] text-muted-foreground"
        data-testid="todo-source"
      >
        <ClipboardList class="mt-0.5 size-3 shrink-0" aria-hidden="true" />{todoSource.title}
      </span>
    {:else}
      <button
        type="button"
        class="mt-0.5 inline-flex max-w-full items-start gap-1 text-left text-[11px] text-muted-foreground hover:text-foreground"
        title={t('workbench.todoSource.hint')}
        onclick={() => workbench.focusTodo(todoSource.id)}
        data-testid="todo-source"
      >
        <ClipboardList class="mt-0.5 size-3 shrink-0" aria-hidden="true" />{todoSource.title}
      </button>
    {/if}
  {/if}
{/snippet}

<div
  class={isHidden || compactBlank
    ? 'w-full'
    : `group w-full rounded-md py-0.5 ${
        session.highlightMessageId === message.id
          ? 'bg-accent/60 ring-1 ring-accent transition-colors'
          : ''
      }`}
  role="group"
  aria-label={isHidden
    ? t('messages.hidden')
    : exchangeShape !== null
      ? avatarName
      : teamPeer !== null
        ? teamPeerName
        : isUser
          ? settingsStore.userDisplayName
          : name}
  data-testid={`message-${message.id}`}
  data-message-status={message.status}
  data-highlighted={session.highlightMessageId === message.id ? 'true' : 'false'}
  oncontextmenu={openMenu}
>
  {#if isHidden}
    <div class="flex w-full {EXCHANGE_ROW_GAP_CLASS} {userSide ? 'flex-row-reverse' : 'flex-row'}">
      {#if rowAvatarSpacerClass !== null}
        <div class={rowAvatarSpacerClass} aria-hidden="true"></div>
      {/if}
      <div
        class="w-full rounded-sm py-1 text-left opacity-50 focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none"
        data-testid="hidden-message"
        data-message-id={message.id}
        role="button"
        tabindex="0"
        aria-haspopup="menu"
        aria-label={t('messages.hidden')}
        onkeydown={openMenuFromKeyboard}
      >
        <span class="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
          <EyeClosed class="size-3.5 shrink-0" aria-hidden="true" />
          {t('messages.hidden')}
        </span>
      </div>
    </div>
  {:else if compactArtifactsOnly}
    <!-- 正文为空的 Bot 文本消息（如只带文件卡的纯文件卡回答）：不渲染空气泡行、
         头像与 hover 操作栏占位（它们会把空消息撑成一条空白行），只渲染附注区
         （文件卡 / 来源提示）。外层 message-<id> 锚点保留，搜索跳转与高亮照常定位；
         项目组对话不走本分支（头像即发送者身份，常规消息行见下）。紧凑附注区保留
         轻量「更多」按钮供键盘 / 指针打开与右键相同的操作菜单。 -->
    {#if compactHasContent}
      <div
        class="flex w-full {EXCHANGE_ROW_GAP_CLASS} {userSide ? 'flex-row-reverse' : 'flex-row'}"
      >
        {#if hintsAvatarClass !== null}
          <div class="{hintsAvatarClass} shrink-0" aria-hidden="true"></div>
        {/if}
        <div
          class="flex min-w-0 flex-col {compact
            ? 'max-w-[calc(100%-48px)]'
            : 'chat-flow-width'} {userSide ? 'items-end' : 'items-start'}"
        >
          {#if exchangeChat && !merge.above && avatarName.length > 0}
            <span
              class="mb-0.5 text-[11px] text-muted-foreground"
              data-testid="exchange-sender-name"
            >
              {avatarName}
            </span>
          {/if}
          {@render extrasColumn()}
          <MessageReactionChips {message} />
        </div>
        <!-- 去掉常驻操作栏占位后键盘用户仍需入口：紧凑附注区保留一个轻量「更多」按钮
             （可 Tab 聚焦），点击 / Enter / 空格展开与右键相同的操作菜单。 -->
        <button
          type="button"
          class="ml-1 size-7 shrink-0 self-start rounded-full p-1.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none"
          aria-label={t('messages.more')}
          aria-haspopup="menu"
          data-testid="message-more"
          onclick={openMenuFromControl}
        >
          <MoreHorizontal class="size-3.5" aria-hidden="true" />
        </button>
      </div>
    {/if}
  {:else}
    <!-- 消息行：头像 + 气泡列 + hover 操作钮。操作钮的垂直位置由上面的
       actionsOffset 对准消息体本身（气泡 / 语音 / 撤回文案；纯附件消息对准
       附件行）——引用块、附件、reaction chips 等上下内容都不参与对齐，
       气泡下方的「来自 X」等元数据提示行也在行外（见下方）。 -->
    <div
      class="flex w-full {EXCHANGE_ROW_GAP_CLASS} {userSide ? 'flex-row-reverse' : 'flex-row'}"
      bind:this={rowEl}
    >
      {#if exchangeChat}
        <!-- v2.3 交换会话：双侧 Bot 头像（连排时只有第一条带，其余留占位对齐）。 -->
        {#if merge.above}
          <div class="mt-0.5 {EXCHANGE_AVATAR_SPACER_CLASS}" aria-hidden="true"></div>
        {:else}
          <BotAvatar
            botId={message.senderBotId ?? ''}
            name={avatarName}
            avatar={senderBot?.avatar ?? null}
            accentColor={senderBot?.accentColor ?? null}
            mask={senderBot?.avatarMask ?? null}
            padding={senderBot?.avatarPadding ?? null}
            class="mt-0.5 {EXCHANGE_AVATAR_SPACER_CLASS}"
            fallbackClass="text-[20px]"
            animated={false}
            testId="bot-avatar"
          />
        {/if}
      {:else if teamPeer !== null}
        <!-- 团队对端成员消息（T5）：左侧成员头像（连排只有第一条带，其余留占位对齐）。 -->
        {#if merge.above}
          <div class="mt-0.5 {COMPACT_AVATAR_SPACER_CLASS}" aria-hidden="true"></div>
        {:else}
          <MemberAvatar
            name={teamPeerName}
            avatar={teamPeerMember?.avatar ?? null}
            state={teamPeerMember?.state ?? null}
            class="mt-0.5 {COMPACT_AVATAR_SIZE_CLASS}"
            testId="member-avatar"
          />
        {/if}
      {:else if teamDirectSelfSenderId !== null}
        <!-- 团队公共 Bot 直聊的用户消息（2026-11）：右侧发送者（= 自己）头像
             做来源标记；连排只有第一条带，其余留占位对齐（与对端成员一致）。 -->
        {#if merge.above}
          <div class="mt-0.5 {COMPACT_AVATAR_SPACER_CLASS}" aria-hidden="true"></div>
        {:else}
          <MemberAvatar
            name={teamDirectSelfName}
            avatar={teamDirectSelfMember?.avatar ?? null}
            state={teamDirectSelfMember?.state ?? null}
            class="mt-0.5 {COMPACT_AVATAR_SIZE_CLASS}"
            testId="member-avatar-self"
          />
        {/if}
      {:else if !isUser && isProjectChat}
        <BotAvatar
          botId={message.senderBotId ?? ''}
          {name}
          avatar={senderBot?.avatar ?? null}
          accentColor={senderBot?.accentColor ?? null}
          mask={senderBot?.avatarMask ?? null}
          padding={senderBot?.avatarPadding ?? null}
          class="mt-0.5 {COMPACT_AVATAR_SPACER_CLASS}"
          animated={false}
          testId="bot-avatar"
        />
      {/if}
      <!-- 气泡列宽：宽屏 chat-flow-width；手机形态（窄屏 / 原生壳）改 100% - 48px——
         一个 Bot 头像（40px）加行内 gap（8px）。消息行不再按百分比留白，
         hover 操作钮在手机形态整组不渲染（见下），留白只用来对齐头像。 -->
      <div
        class="flex min-w-0 flex-col {compact
          ? 'max-w-[calc(100%-48px)]'
          : 'chat-flow-width'} {userSide ? 'items-end' : 'items-start'}"
      >
        {#if teamPeer !== null}
          <!-- 团队对端成员消息：发送人名（sender_name 快照，禁用 / 删除后仍可辨）。 -->
          <span class="mb-0.5 text-[11px] text-muted-foreground" data-testid="member-sender-name">
            {teamPeerName}
          </span>
        {/if}
        {#if exchangeChat && !merge.above && avatarName.length > 0}
          <!-- Bot↔Bot 会话（D157）：两侧各自标出发送 Bot 名称（连排只在首条显示）。 -->
          <span class="mb-0.5 text-[11px] text-muted-foreground" data-testid="exchange-sender-name">
            {avatarName}
          </span>
        {/if}
        {#if delegatedBy !== null}
          <span class="mb-0.5 text-[11px] text-muted-foreground" data-testid="delegation-origin">
            {t('delegation.proxiedBy', { name: delegatedBy ? chat.botName(delegatedBy) : '' })}
          </span>
        {/if}
        {#if quotedHidden}
          <div
            class="mt-0.5 flex max-w-full items-center rounded-md border-l-2 border-muted-foreground/40 bg-muted/40 px-2 py-0.5 text-[11px] text-muted-foreground"
            data-testid="quoted-line"
            data-quoted-hidden="true"
          >
            {t('messages.hiddenQuote')}
          </div>
        {:else if quoted !== null}
          <!-- 引用块：文本 + 被引用附件（图片缩略图可点开大图）。外层用 div——
             内嵌缩略图按钮，不能再是 button（按钮不可嵌套）。 -->
          <div
            class="mt-0.5 flex max-w-full items-center gap-1 rounded-md border-l-2 border-muted-foreground/40 bg-muted/40 px-2 py-0.5 text-[11px] text-muted-foreground"
            data-testid="quoted-line"
          >
            <span class="min-w-0 truncate">
              {quoted.status === 'recalled'
                ? t('messages.quotedDeleted')
                : t('messages.quotedLine', {
                    name: quotedName,
                    text: quotedPreviewText,
                  })}
            </span>
            {#if quoted.status !== 'recalled' && quotedAttachments.length > 0}
              <QuotedMedia attachments={quotedAttachments} />
            {/if}
          </div>
        {:else if quotedFallbackLine !== null}
          <div
            class="mt-0.5 flex max-w-full items-center gap-1 rounded-md border-l-2 border-muted-foreground/40 bg-muted/40 px-2 py-0.5 text-[11px] text-muted-foreground"
            data-testid="quoted-line"
            data-quoted-fallback="true"
          >
            <span class="min-w-0 truncate">
              {t('messages.quotedLine', {
                name: quotedFallbackLine.name,
                text: quotedFallbackLine.text,
              })}
            </span>
          </div>
        {:else if message.replyTo !== null}
          <div
            class="mt-0.5 flex max-w-full items-center rounded-md border-l-2 border-muted-foreground/40 bg-muted/40 px-2 py-0.5 text-[11px] text-muted-foreground"
            data-testid="quoted-line"
            data-quoted-earlier="true"
          >
            <span class="min-w-0 truncate">{t('messages.quotedEarlier')}</span>
          </div>
        {/if}

        {#if shownAttachments.length > 0}
          <div class="max-w-full" bind:this={attachmentsEl}>
            <MessageAttachments
              attachments={shownAttachments}
              previewUrls={pending?.previewUrls ?? {}}
            />
          </div>
        {/if}

        <div class="max-w-full min-w-0" bind:this={bodyEl}>
          <MessageBody {message} {merge} userStyle={exchangeShape?.side === 'issuer'} />
        </div>

        <!-- reaction chips（§4.4）：紧跟正文、独立一行，不参与 merge 圆角计算；
           无 reaction 时整行不渲染。 -->
        <MessageReactionChips {message} />
      </div>

      {#if pendingFailed}
        <!-- 乐观发送失败：气泡左侧垂直居中常驻红色感叹号，hover 消息容器时再显示
             重试 / 撤回。与桌面 hover 操作组同一锚点（actionsEl / actionsOffset），
             位置对准消息体（气泡 / 附件行）而非整行。 -->
        <div
          bind:this={actionsEl}
          class="relative flex shrink-0 items-center gap-0.5 self-start {userSide
            ? 'mr-1'
            : 'ml-1'}"
          style:top="{actionsOffset}px"
          data-testid="pending-send-actions"
        >
          <span
            class="flex size-7 items-center justify-center text-destructive"
            role="img"
            aria-label={pendingErrorTitle}
            title={pendingErrorTitle}
            data-testid="pending-send-failed-icon"
          >
            <CircleAlert class="size-4" aria-hidden="true" />
          </span>
          <div
            class="flex items-center gap-0.5 {compact
              ? ''
              : 'invisible group-focus-within:visible group-hover:visible'}"
          >
            {#if pendingRetryable}
              <Tooltip.Root>
                <Tooltip.Trigger
                  class="flex size-7 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                  onclick={retryPending}
                  aria-label={t('chats.pending.retry')}
                  data-testid="pending-send-retry"
                >
                  <RotateCw class="size-3.5" aria-hidden="true" />
                </Tooltip.Trigger>
                <Tooltip.Content>{t('chats.pending.retry')}</Tooltip.Content>
              </Tooltip.Root>
            {/if}
            <Tooltip.Root>
              <Tooltip.Trigger
                class="flex size-7 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                onclick={withdrawPending}
                aria-label={t('chats.pending.withdraw')}
                data-testid="pending-send-withdraw"
              >
                <Undo2 class="size-3.5" aria-hidden="true" />
              </Tooltip.Trigger>
              <Tooltip.Content>{t('chats.pending.withdraw')}</Tooltip.Content>
            </Tooltip.Root>
          </div>
        </div>
      {:else if canAct && !compact}
        <!-- hover 操作：只服务桌面宽屏。手机形态（窄屏 / 原生壳）没有 hover，
             整组不渲染，复制 / 撤回 / 引用等操作只保留右键（oncontextmenu）菜单。
           常驻占位（invisible↔visible）而非 hidden↔flex：出现/消失会挤压气泡横移，
           鼠标停在窄元素（如小图缩略图）上时形成「悬停→位移→移出→收起」的布局
           死循环，渲染层被 relayout 打满（P17 观察到的冻结）。
           下拉 / reaction 弹层打开期间保持可见（group-has + data-state）：弹层内容
           portal 在 .group 之外，指针移入弹层后 group-hover / group-focus-within
           都已失效，靠 bits-ui trigger 的 data-state="open" 兜底（纯 CSS，无 JS 状态）。
           用户侧行内顺序镜像（flex-row-reverse）：右对齐消息以贴气泡的右侧为排序
           高位，镜像后「更多」（Bot 侧末位）落在行首，与 Bot 侧视觉对称。
           窄屏（33-narrow-layout）整组不渲染——按钮组占掉大量宽度，操作只留右键菜单。 -->
        <div
          bind:this={actionsEl}
          class="invisible relative flex shrink-0 items-center gap-0.5 self-start {userSide
            ? 'mr-1 flex-row-reverse'
            : 'ml-1'} group-focus-within:visible group-hover:visible group-has-[[data-state=open]]:visible"
          style:top="{actionsOffset}px"
          data-testid="message-actions"
        >
          {#if reactionTarget !== null}
            <!-- Reaction/report stays outside More; copy and recall remain direct actions. -->
            <MessageReactionBar {reactionTarget} />
          {/if}
          {#if canCopy}
            <Tooltip.Root>
              <Tooltip.Trigger
                class="flex size-7 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                onclick={() => void copyText()}
                aria-label={t('messages.copy')}
                data-testid="message-copy"
              >
                <Copy class="size-3.5" aria-hidden="true" />
              </Tooltip.Trigger>
              <Tooltip.Content>{t('messages.copy')}</Tooltip.Content>
            </Tooltip.Root>
          {/if}
          {#if canRecall}
            <Tooltip.Root>
              <Tooltip.Trigger
                class="flex size-7 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                onclick={() => void recallMessage()}
                aria-label={t('chats.recall')}
                data-testid="message-recall"
              >
                <Undo2 class="size-3.5" aria-hidden="true" />
              </Tooltip.Trigger>
              <Tooltip.Content>{t('chats.recall')}</Tooltip.Content>
            </Tooltip.Root>
          {/if}
          <!-- Exchange chats omit Quote because they have no composer. -->
          <DropdownMenu.Root>
            <DropdownMenu.Trigger
              class="flex size-7 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
              aria-label={t('messages.more')}
              title={t('messages.more')}
              data-testid="message-more"
            >
              <MoreHorizontal class="size-3.5" aria-hidden="true" />
            </DropdownMenu.Trigger>
            <DropdownMenu.Content align="start" class="w-44" data-testid="message-more-menu">
              {#if !exchangeChat}
                <DropdownMenu.Item onSelect={quote} data-testid="more-message-quote">
                  <Reply class="size-3.5" aria-hidden="true" />
                  {t('messages.quote')}
                </DropdownMenu.Item>
              {/if}
              {#if canViewFullscreen}
                <DropdownMenu.Item onSelect={openFullscreen} data-testid="more-message-fullscreen">
                  <Expand class="size-3.5" aria-hidden="true" />
                  {t('messages.viewFullscreen')}
                </DropdownMenu.Item>
              {/if}
              {#if canPin}
                <DropdownMenu.Item onSelect={pinMessage} data-testid="more-message-pin">
                  <Pin class="size-3.5" aria-hidden="true" />
                  {t('messages.pinMessage')}
                </DropdownMenu.Item>
              {/if}
              {#if canHide}
                <DropdownMenu.Item onSelect={() => setHidden(true)} data-testid="more-message-hide">
                  <EyeOff class="size-3.5" aria-hidden="true" />
                  {t('messages.moreHide')}
                </DropdownMenu.Item>
              {/if}
            </DropdownMenu.Content>
          </DropdownMenu.Root>
        </div>
      {/if}
    </div>

    <!-- 气泡下方的元数据提示行（「来自 X」/ 分身代回 / 定时与事项来源 / 分享
       导入标注）：渲染在消息行之外——它们不属于消息体，不参与 hover 操作钮
       的垂直对齐，也不会被算进消息行高度。布局镜像消息行（头像占位 + 同宽列），
       提示行与气泡列的左右对齐保持不变。无提示内容时整行不挂载——否则头像
       占位会留下一条空行，把连续气泡撑开。 -->
    {#if hasHints}
      <div
        class="flex w-full {EXCHANGE_ROW_GAP_CLASS} {userSide ? 'flex-row-reverse' : 'flex-row'}"
      >
        {#if hintsAvatarClass !== null}
          <div class="{hintsAvatarClass} shrink-0" aria-hidden="true"></div>
        {/if}
        <div
          class="flex min-w-0 flex-col {compact
            ? 'max-w-[calc(100%-48px)]'
            : 'chat-flow-width'} {userSide ? 'items-end' : 'items-start'}"
        >
          {@render extrasColumn()}
        </div>
      </div>
    {/if}
  {/if}
</div>

{#if menuPos}
  <!-- Context menu: hidden rows only Show; normal rows include message actions and Hide. -->
  <button
    type="button"
    class="fixed inset-0 z-40 cursor-default"
    aria-label={t('common.close')}
    data-testid="message-context-backdrop"
    onclick={() => (menuPos = null)}
    oncontextmenu={(event) => {
      event.preventDefault();
      menuPos = null;
    }}
  ></button>
  <div
    class="fixed z-50 w-40 rounded-xl border bg-popover p-1 shadow-xl"
    style="left: {menuPos.x}px; top: {menuPos.y}px;"
    data-testid="message-context-menu"
  >
    {#if isHidden}
      {@render menuRow(
        Eye,
        t('messages.show'),
        () => {
          menuPos = null;
          setHidden(false);
        },
        'context-message-show',
      )}
    {:else}
      {#if !exchangeChat}
        {@render menuRow(
          Reply,
          t('messages.quote'),
          () => {
            menuPos = null;
            quote();
          },
          'context-message-quote',
        )}
      {/if}
      {#if canCopy}
        {@render menuRow(
          Copy,
          t('messages.copy'),
          () => {
            menuPos = null;
            void copyText();
          },
          'context-message-copy',
        )}
      {/if}
      {#if canViewFullscreen}
        {@render menuRow(
          Expand,
          t('messages.viewFullscreen'),
          () => {
            menuPos = null;
            openFullscreen();
          },
          'context-message-fullscreen',
        )}
      {/if}
      {#if canPin}
        {@render menuRow(
          Pin,
          t('messages.pinMessage'),
          () => {
            menuPos = null;
            pinMessage();
          },
          'context-message-pin',
        )}
      {/if}
      {#if reactionTarget !== null}
        <!-- 举报不当内容（§4.5）：与 👎 同流程（记 👎 + reports.submit），无确认；
           窄屏 / 键盘用户从这里举报。 -->
        {@render menuRow(
          ShieldAlert,
          t('messages.reactions.report'),
          () => {
            menuPos = null;
            reportMessage();
          },
          'context-message-report',
        )}
      {/if}
      {#if canHide}
        {@render menuRow(
          EyeOff,
          t('messages.hide'),
          () => {
            menuPos = null;
            setHidden(true);
          },
          'context-message-hide',
        )}
      {/if}
    {/if}
  </div>
{/if}
