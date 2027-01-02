<script lang="ts">
  import { t } from '$lib/i18n';
  import { SETTING_CARD_RESOLVED_EVENT } from '@kepcup/shared';
  import { permissions } from '$lib/stores/permissions.svelte';
  import ApprovalCard from '$lib/features/approvals/ApprovalCard.svelte';
  import DelegationCard from '$lib/features/delegations/DelegationCard.svelte';
  import RouteCard from '$lib/features/delegations/RouteCard.svelte';
  import ScheduleCard from '$lib/features/schedules/ScheduleCard.svelte';
  import DispatchCard from '$lib/features/workbench/DispatchCard.svelte';
  import HandoverNoteCard from '$lib/features/handover/HandoverNoteCard.svelte';
  import SettingCard from '$lib/features/settings-card/SettingCard.svelte';
  import { settingCardOf } from '$lib/features/settings-card/setting-card-model';
  import TaskCard from '$lib/features/tasks/TaskCard.svelte';
  import WatchCard from '$lib/features/watches/WatchCard.svelte';
  import TriggerCard from '$lib/features/triggers/TriggerCard.svelte';
  import MailCard from '$lib/features/mail/MailCard.svelte';
  import ImCard from '$lib/features/extension-center/ImCard.svelte';
  import McpAppCard from '$lib/features/apps-ui/McpAppCard.svelte';
  import BotWidgetCard from '$lib/features/widgets/BotWidgetCard.svelte';
  import PresentCard from '$lib/features/present/PresentCard.svelte';
  import ReportCardActions from '$lib/features/present/ReportCardActions.svelte';
  import { isReportCardMessage, reportCardOfMessage } from '$lib/features/present/report-card';
  import {
    clampReportCardMenuPosition,
    type ReportCardMenuPosition,
  } from '$lib/features/present/report-card-actions';
  import TaskQuestionCard from '$lib/features/tasks/TaskQuestionCard.svelte';
  import ResolutionCard from '$lib/features/team/ResolutionCard.svelte';
  import SetupQuestionCard from './SetupQuestionCard.svelte';
  import ConversationQuestionCard from './ConversationQuestionCard.svelte';
  import SetupPathCard from './SetupPathCard.svelte';
  import ChatMessageRow from './ChatMessageRow.svelte';
  import EpisodePausedCard from './EpisodePausedCard.svelte';
  import { getChatSession } from './chat-session-context';
  import {
    EXCHANGE_AVATAR_SPACER_CLASS,
    EXCHANGE_ROW_GAP_CLASS,
    exchangeBotSide,
    exchangeCardOwnerBotId,
    exchangeCardRowClass,
    isExchangeConversation,
  } from './exchange-message';
  import { tasks } from '$lib/stores/tasks.svelte';
  import { delegations } from '$lib/stores/delegations.svelte';
  import { watches } from '$lib/stores/watches.svelte';
  import { triggers } from '$lib/stores/triggers.svelte';
  import { leftAvatarSpacerClass } from './message-avatar-column';
  import { messageVisibility, type DisplayMessage } from '$lib/stores/message-visibility.svelte';

  /**
   * 消息渲染调度层：按消息种类分发——改动摘要卡 / 审批卡 / 初始化访谈
   * 问题卡 / 系统事件各自成形态；普通用户与 Bot 消息交给 ChatMessageRow
   * （布局交互）→ MessageAttachments（附件，在上）+ MessageBody（气泡
   * 正文，在下）。
   * merge 是连排信息（列表里上/下相邻条目是否同一发送者，由 MessageList
   * 计算），气泡与问题卡据此缩小对齐侧圆角。后续追加内容形态时：卡片类
   * 在调度层加分支；气泡内新内容（多模态等）扩展 MessageBody /
   * MessageAttachments，互不影响。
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

  const session = getChatSession();
  /** Bot↔Bot 会话：右侧头像列只属于交换会话（右对齐的 IM 卡 / 派发卡镜像用）。 */
  const exchangeChat = $derived(isExchangeConversation(session.view?.conversation));
  /**
   * Bot↔Bot 配对会话的卡片对齐（「谁拉起的就靠哪边」）：解析卡片的发起方 Bot
   * （写入时固化的 `content.ownerBotId` 快照优先；旧卡再回退任务所属 Bot / 展示卡
   * 发卡 Bot / 审批、委派、监看、触发器、提问、设置、定时、移交的发起方），在
   * fromBotId 侧（右）时镜像消息行右对齐；在 toBotId 侧（左）或判定不了时保持
   * 原有左对齐。普通会话 side 恒为 null，样式不变。
   */
  const exchangeCardOwner = $derived(
    exchangeChat
      ? exchangeCardOwnerBotId(message, {
          taskBotId: (taskId) => tasks.viewOf(taskId, session.viewSource)?.botId ?? null,
          approvalBotId: (approvalId) => permissions.approvals[approvalId]?.botId ?? null,
          delegationParties: (delegationId) => {
            const row = delegations.byId[delegationId];
            return row === undefined ? null : { fromBotId: row.fromBotId, toBotId: row.toBotId };
          },
          watchBotId: (watchId) => watches.get(watchId, session.viewSource)?.botId ?? null,
          triggerBotId: (triggerId) => triggers.get(triggerId, session.viewSource)?.botId ?? null,
        })
      : null,
  );
  const exchangeCardSide = $derived(exchangeBotSide(session.view?.conversation, exchangeCardOwner));
  /** 卡片行容器类：左对齐 / 无法判定保持原类，fromBotId 侧镜像到右。 */
  const exchangeCardRow = $derived(exchangeCardRowClass(exchangeCardSide));
  /** 原带 w-full 的分支（提问 / 定时 / 移交 / 设置卡）用同口径的 full 变体。 */
  const exchangeCardRowFull = $derived(exchangeCardRowClass(exchangeCardSide, { full: true }));
  /** 发起方在 fromBotId 侧（右）：报告卡工具栏等需要镜像边距 / 顺序。 */
  const exchangeCardRight = $derived(exchangeCardSide === 'issuer');
  /**
   * 非消息行元素左侧要用的头像占位类（与 ChatMessageRow 同一 flex 结构 +
   * gap-2）：Bot↔Bot 40px（size-10）、项目组 28px（size-7）；单聊 / 卡片为 null。
   */
  const avatarSpacerClass = $derived(leftAvatarSpacerClass(session.view?.conversation));
  const hiddenBot = $derived(
    message.senderType === 'bot' &&
      messageVisibility.isHidden(session.source, message.conversationId, message.id),
  );
  const isCard = $derived(message.kind === 'card');
  const isChangesCard = $derived(
    isCard && 'cardType' in message.content && message.content.cardType === 'run_changes',
  );
  // 跨 Bot 委派卡（D71 v2）：发出药丸 / 接收药丸 / 存量结果卡，按委派行实时重绘。
  const delegationCard = $derived(
    isCard &&
      'cardType' in message.content &&
      (message.content.cardType === 'delegation_sent' ||
        message.content.cardType === 'delegation_received' ||
        message.content.cardType === 'delegation_result')
      ? {
          cardType: message.content.cardType,
          delegationId: String(message.content.delegationId ?? ''),
        }
      : null,
  );
  // D75 任务卡（design 30 §4.3）：start_task 时出现，随 task.updated 重绘。
  const taskCardId = $derived(
    isCard && 'cardType' in message.content && message.content.cardType === 'task'
      ? String(('runId' in message.content ? message.content.runId : null) ?? message.taskId ?? '')
      : null,
  );
  // W7 监看卡（created / alert / paused），按监看行实时重绘。
  const watchCard = $derived(
    isCard && 'cardType' in message.content && message.content.cardType === 'watch'
      ? {
          watchId: String(message.content.watchId ?? ''),
          watchEvent: String(message.content.watchEvent ?? 'created'),
          watchSeq: message.content.watchSeq,
          watchSummary: message.content.watchSummary,
        }
      : null,
  );
  const mailCard = $derived(
    isCard && 'cardType' in message.content && message.content.cardType === 'mail'
      ? {
          accountId: String(message.content.mailAccountId ?? ''),
          summary: message.content.mailSummary,
          from: message.content.mailFrom,
          subject: message.content.mailSubject,
        }
      : null,
  );
  // D109（54 号文档）：IM 入站卡（微信消息；摘要不自动展开全文）。
  const imCard = $derived(
    isCard && 'cardType' in message.content && message.content.cardType === 'im'
      ? {
          accountId: String(message.content.imAccountId ?? ''),
          summary: message.content.imSummary,
          channel: message.content.imChannel,
        }
      : null,
  );
  // D73 P3 MCP Apps 界面卡片（cardType `mcp_app`）：iframe 沙箱渲染，见 features/apps-ui。
  const appUiCard = $derived(
    isCard &&
      'cardType' in message.content &&
      message.content.cardType === 'mcp_app' &&
      'appUi' in message.content &&
      message.content.appUi !== undefined
      ? { messageId: message.id, card: message.content.appUi }
      : null,
  );
  // D81 Bot 自制交互组件卡（cardType `bot_widget`）：审查态 + iframe 沙箱渲染。
  const widgetCard = $derived(
    isCard &&
      'cardType' in message.content &&
      message.content.cardType === 'bot_widget' &&
      'widget' in message.content &&
      message.content.widget !== undefined
      ? { messageId: message.id, card: message.content.widget }
      : null,
  );
  // D87 P4 L1 声明式展示卡：数据就在卡片里，宿主组件渲染（无代码、无需确认）。
  const presentCard = $derived(
    isCard &&
      'cardType' in message.content &&
      message.content.cardType === 'present' &&
      'present' in message.content &&
      message.content.present !== undefined
      ? message.content.present
      : null,
  );
  /** report 报告卡：hover 工具栏、右键菜单与无障碍分组（与消息行 role="group" 对齐）。 */
  const isReportCard = $derived(isReportCardMessage(message));
  const reportCardAriaLabel = $derived(
    isReportCard
      ? reportCardOfMessage(message)?.title.trim() || t('present.report.subtitle')
      : undefined,
  );
  let reportMenuPos = $state<ReportCardMenuPosition | null>(null);
  function openReportMenu(event: MouseEvent): void {
    if (!isReportCard || message.status === 'recalled') return;
    event.preventDefault();
    reportMenuPos = clampReportCardMenuPosition(
      event.clientX,
      event.clientY,
      window.innerWidth,
      window.innerHeight,
    );
  }
  // T9 决议卡（62.09）：宿主卡消息（hostCard.data 载荷，ResolutionCard 渲染）。
  const isResolutionCard = $derived(
    isCard && 'cardType' in message.content && message.content.cardType === 'resolution',
  );
  // D146 触发器卡（cardType `trigger`）：创建 / 触发 / 状态变更，按触发器行实时重绘。
  const isTriggerCard = $derived(
    isCard && 'cardType' in message.content && message.content.cardType === 'trigger',
  );
  const cardApproval = $derived(
    isCard &&
      !isChangesCard &&
      delegationCard === null &&
      taskCardId === null &&
      watchCard === null &&
      !isTriggerCard &&
      appUiCard === null &&
      widgetCard === null &&
      presentCard === null &&
      !isResolutionCard &&
      'approvalId' in message.content
      ? (permissions.approvals[message.content.approvalId] ?? null)
      : null,
  );
  const isSystem = $derived(message.senderType === 'system');
  // 初始化访谈的问题卡片（bot_setup_question + 候选答案）：独立于灰色 pill 的专用交互卡。
  const isSetupQuestion = $derived(
    isSystem &&
      message.kind === 'system_event' &&
      'event' in message.content &&
      message.content.event === 'bot_setup_question' &&
      'options' in message.content &&
      (message.content.options?.length ?? 0) > 0,
  );
  // 访谈的工作目录卡（19/D59）：core 确定性插入，选择目录 / 暂不设置。
  const isSetupPath = $derived(
    isSystem &&
      message.kind === 'system_event' &&
      'event' in message.content &&
      message.content.event === 'bot_setup_path_question',
  );
  // D75 任务提问卡（design 30 §2.4.6）：绑定任务，点选直注任务。
  const isTaskQuestion = $derived(
    message.kind === 'system_event' &&
      'event' in message.content &&
      message.content.event === 'task_question',
  );
  // 对话提问卡（ask_user 的对话轮形态）：用户作答后唤醒发问的 Bot。
  const isConversationQuestion = $derived(
    isSystem &&
      message.kind === 'system_event' &&
      'event' in message.content &&
      message.content.event === 'conversation_question',
  );

  // 管家路由卡（D70 §2.4）：建议去哪，一键跳转 / 交给管家转交。
  const isRouteCard = $derived(
    isSystem &&
      message.kind === 'system_event' &&
      'event' in message.content &&
      message.content.event === 'route_suggestion',
  );

  // D80 定时任务卡：回执卡（schedule_created）与提议卡（schedule_offer）。
  const isScheduleCard = $derived(
    isSystem &&
      message.kind === 'system_event' &&
      'event' in message.content &&
      (message.content.event === 'schedule_created' || message.content.event === 'schedule_offer'),
  );

  // D88 交接记录：接手方的「从 A 接手了」与移交方的「已移交给 B」。
  const isHandoverNote = $derived(
    isSystem &&
      message.kind === 'system_event' &&
      'event' in message.content &&
      (message.content.event === 'bot_handover' || message.content.event === 'bot_handed_over'),
  );

  // D90 工作台派发卡：工作台代用户发出的事项派发消息（origin = 'workbench' 的 user 文本消息）。
  const isWorkbenchDispatch = $derived(
    message.senderType === 'user' &&
      message.kind === 'text' &&
      'origin' in message.content &&
      message.content.origin === 'workbench',
  );

  // 对话内设置卡（todo/conversational-app-setup.md §六）：消息流里的卡，同一对话可并存多张。
  const isSettingCard = $derived(isSystem && settingCardOf(message) !== null);
  // 设置卡落定后唤醒 Bot 的一次性内部事件：给 Bot 看的，不在消息流里显示。
  const isSettingResolved = $derived(
    isSystem &&
      message.kind === 'system_event' &&
      'event' in message.content &&
      message.content.event === SETTING_CARD_RESOLVED_EVENT,
  );

  // 协作暂停卡（D92 T1a WP8）：熔断暂停的回合，带「继续 / 停止」的交互卡。
  const isEpisodePaused = $derived(
    isSystem &&
      message.kind === 'system_event' &&
      'event' in message.content &&
      message.content.event === 'episode_paused',
  );
</script>

{#snippet avatarSpacer()}
  {#if avatarSpacerClass !== null}
    <div class={avatarSpacerClass} aria-hidden="true"></div>
  {/if}
{/snippet}

{#snippet exchangeAvatarSpacer()}
  {#if exchangeChat}
    <div class={EXCHANGE_AVATAR_SPACER_CLASS} aria-hidden="true"></div>
  {/if}
{/snippet}

{#if hiddenBot}
  <ChatMessageRow {message} {isLast} {merge} />
{:else if isChangesCard}
  <!-- Retired: change summary / diff / revert card is no longer shown. -->
{:else if delegationCard !== null}
  <!-- 跨 Bot 委派卡（D71 v2）：点击「查看详情」打开交换会话详情。存量结果卡（v1）
       是宽卡。对齐按发起方：bot_direct 配对会话里谁拉起的就靠哪边（exchangeCardRow），
       普通会话保持左对齐。 -->
  <div class={exchangeCardRow} data-testid="card-message">
    {@render avatarSpacer()}
    <DelegationCard cardType={delegationCard.cardType} delegationId={delegationCard.delegationId} />
  </div>
{:else if appUiCard !== null}
  <!-- D73 P3 MCP Apps 界面卡片：居中信息卡，内含沙箱 iframe -->
  <div class={exchangeCardRow} data-testid="card-message">
    {@render avatarSpacer()}
    <McpAppCard messageId={appUiCard.messageId} card={appUiCard.card} />
  </div>
{:else if widgetCard !== null}
  <!-- D81 Bot 自制交互组件卡：居中信息卡，审查态 + 沙箱 iframe -->
  <div class={exchangeCardRow} data-testid="card-message">
    {@render avatarSpacer()}
    <BotWidgetCard messageId={widgetCard.messageId} card={widgetCard.card} />
  </div>
{:else if presentCard !== null}
  <!-- D87 P4 L1 声明式展示卡：表格 / 图表 / 指标 / 步骤 / 时间线 / 对比。
       report 报告卡行带与消息行同款的 hover 操作工具栏（复制 / 更多 → 引用、
       全屏查看、固定整条消息）；其余展示卡仍只渲染卡片本体。 -->
  <div
    class="{exchangeCardRow} {isReportCard ? 'group w-full rounded-md' : ''}"
    role={isReportCard ? 'group' : undefined}
    aria-label={reportCardAriaLabel}
    data-testid="card-message"
    oncontextmenu={isReportCard ? openReportMenu : undefined}
  >
    {@render avatarSpacer()}
    <PresentCard
      card={presentCard}
      messageId={message.id}
      messageSeq={message.seq}
      conversationId={message.conversationId}
    />
    {#if isReportCard}
      <ReportCardActions {message} alignEnd={exchangeCardRight} bind:menuPos={reportMenuPos} />
    {/if}
  </div>
{:else if watchCard !== null}
  <!-- W7 监看卡：信息卡；提醒卡带变化摘要 -->
  <div class={exchangeCardRow} data-testid="card-message">
    {@render avatarSpacer()}
    <WatchCard
      watchId={watchCard.watchId}
      watchEvent={watchCard.watchEvent}
      watchSeq={watchCard.watchSeq}
      watchSummary={watchCard.watchSummary}
      conversationId={message.conversationId}
    />
  </div>
{:else if mailCard !== null}
  <div class="flex {EXCHANGE_ROW_GAP_CLASS} py-1" data-testid="card-message">
    {@render avatarSpacer()}
    <MailCard
      accountId={mailCard.accountId}
      summary={mailCard.summary}
      from={mailCard.from}
      subject={mailCard.subject}
    />
  </div>
{:else if imCard !== null}
  <!-- D109 IM 入站：按正常用户消息形态渲染（ImCard 内右对齐气泡 + 「来自微信」caption）；
       testid 用 message-<id>，证据跳转 / 高亮定位对 IM 消息同样生效。 -->
  <div
    class="flex w-full flex-row-reverse {EXCHANGE_ROW_GAP_CLASS} py-1"
    data-testid={`message-${message.id}`}
  >
    {@render exchangeAvatarSpacer()}
    <ImCard accountId={imCard.accountId} summary={imCard.summary} channel={imCard.channel} />
  </div>
{:else if taskCardId !== null}
  <!-- D75 任务卡：信息卡，按发起方对齐（bot_direct 里谁拉起的就靠哪边）；进行中可取消，
       失败可重试，取消后附改动摘要 -->
  <div class={exchangeCardRow} data-testid="card-message">
    {@render avatarSpacer()}
    <TaskCard taskId={taskCardId} />
  </div>
{:else if isResolutionCard}
  <!-- T9 决议卡（62.09）：宿主卡消息，宽卡；签署按钮按调用者身份显隐 -->
  <div class="flex {EXCHANGE_ROW_GAP_CLASS} py-1" data-testid="card-message">
    {@render avatarSpacer()}
    <ResolutionCard {message} />
  </div>
{:else if isCard}
  <!-- 留在消息流里的审批卡（导入、安装、移交等）。中途权限弹窗只在 dock。 -->
  <div class={exchangeCardRow} data-testid="card-message">
    {@render avatarSpacer()}
    {#if cardApproval}
      <div class="chat-flow-width w-full">
        <ApprovalCard approval={cardApproval} variant="folded" />
      </div>
    {:else}
      <span class="chat-flow-width rounded-full bg-muted px-3 py-0.5 text-xs text-muted-foreground"
        >{t('chats.approvalMessage')}</span
      >
    {/if}
  </div>
{:else if isSetupQuestion}
  <!-- 初始化访谈问题卡：与 bot 消息同一左缘（单聊无头像列） -->
  <div class="flex w-full {EXCHANGE_ROW_GAP_CLASS} py-1">
    {@render avatarSpacer()}
    <SetupQuestionCard {message} {merge} />
  </div>
{:else if isSetupPath}
  <!-- 访谈工作目录卡（19/D59）：与访谈卡同形同左缘 -->
  <div class="flex w-full {EXCHANGE_ROW_GAP_CLASS} py-1">
    {@render avatarSpacer()}
    <SetupPathCard {message} />
  </div>
{:else if isTaskQuestion}
  <div class={exchangeCardRowFull}>
    {@render avatarSpacer()}
    <TaskQuestionCard {message} />
  </div>
{:else if isConversationQuestion}
  <!-- 对话提问：消息列表里的 Bot 侧条目（与初始化访谈卡同形，不是弹层） -->
  <div class={exchangeCardRowFull}>
    {@render avatarSpacer()}
    <ConversationQuestionCard {message} {merge} />
  </div>
{:else if isRouteCard}
  <div class="flex w-full {EXCHANGE_ROW_GAP_CLASS} py-1">
    {@render avatarSpacer()}
    <RouteCard {message} />
  </div>
{:else if isTriggerCard}
  <!-- D146 触发器卡（cardType `trigger`）：信息卡，按触发器行实时重绘 -->
  <div class={exchangeCardRow} data-testid="card-message">
    {@render avatarSpacer()}
    <TriggerCard {message} />
  </div>
{:else if isScheduleCard}
  <div class={exchangeCardRowFull}>
    {@render avatarSpacer()}
    <ScheduleCard {message} />
  </div>
{:else if isWorkbenchDispatch}
  <!-- message-<id>：证据 / 结果跳转（jumpToMessage）按它定位并滚动。 -->
  <div
    class="flex w-full flex-row-reverse {EXCHANGE_ROW_GAP_CLASS} py-1"
    data-testid={`message-${message.id}`}
  >
    {@render exchangeAvatarSpacer()}
    <DispatchCard {message} />
  </div>
{:else if isHandoverNote}
  <div class={exchangeCardRowFull}>
    {@render avatarSpacer()}
    <HandoverNoteCard {message} />
  </div>
{:else if isSettingCard}
  <div class={exchangeCardRowFull}>
    {@render avatarSpacer()}
    <SettingCard {message} />
  </div>
{:else if isEpisodePaused}
  <!-- 协作暂停卡：系统信息卡，与 Bot 消息同列左对齐，按钮在组件内 -->
  <div class="flex w-full {EXCHANGE_ROW_GAP_CLASS} py-1">
    {@render avatarSpacer()}
    <EpisodePausedCard {message} />
  </div>
{:else if isSettingResolved}
  <!-- setting_card_resolved：唤醒 Bot 的内部事件，不显示 -->
{:else if isSystem}
  <div class="flex w-full items-start {EXCHANGE_ROW_GAP_CLASS} py-1" data-testid="system-message">
    {@render avatarSpacer()}
    <span class="chat-flow-width rounded-full bg-muted px-3 py-0.5 text-xs text-muted-foreground">
      {'text' in message.content ? message.content.text : ''}
    </span>
  </div>
{:else}
  <ChatMessageRow {message} {isLast} {merge} />
{/if}
