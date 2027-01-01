import type {
  Bot,
  Conversation,
  Message,
  PresentReportListItem,
  Run,
  SetupRequirement,
} from '@kepcup/shared';
import {
  isArchivedConversation,
  projectTitleFromMemberNames,
  isSparseBotProfile,
  messagePreviewText,
} from '@kepcup/shared';
import type { ComposerReplyRef } from '../features/chats/composer-draft-persist';
import {
  ChatSession,
  type ConversationView,
  type ProjectMemberView,
  type RevealMessageResult,
} from './chat-session.svelte';
import { memberPreviewsOf, withUpdatedBot } from './member-preview';

export type { ActiveRunView, ConversationView, ProjectMemberView } from './chat-session.svelte';

export interface ProjectTurnState {
  batchId: string | null;
  phase: 'routing' | 'running' | 'idle';
  currentBotId: string | null;
  queue: string[];
  pendingBatches: number;
}
import { board } from '$lib/features/board/board.svelte';
import { errorText, t } from '$lib/i18n';
import { core } from '$lib/rpc/client.svelte';
import {
  connections,
  conversationRefOf,
  serverHashOf,
  type ConversationRef,
  type SourceId,
} from '$lib/rpc/connections.svelte';
import { contacts } from '$lib/stores/contacts.svelte';
import { gitDiff } from '$lib/stores/git-diff.svelte';
import {
  clearChatPaneViewCache,
  forgetChatPaneViewState,
  parkChatPaneViewState,
  restoreChatPaneViewState,
} from '../features/chats/conversation-view-state';
import { teamCacheSync } from '../features/team/cache-sync.svelte';
import { teamContext } from '../features/team/team-context.svelte';
import type { TeamBotCreateMode } from '../features/team/team-create-sources.svelte';
import { notifyTeamMessage } from '../features/team/team-notify';
import { TeamChatsState, type TeamConversationRow } from './chat-team.svelte';
import { resolveConversationBot } from '../features/chats/conversation-bot';
import {
  composeAddMember,
  composeBackToLead,
  composeRemoveMember,
  composeSelectLead,
  type ComposeState,
} from '../features/chats/project-compose';
import {
  clearLastConversationId,
  loadLastConversationId,
  saveLastConversationId,
} from '../features/chats/last-conversation-persist';
import { isEphemeralApprovalCard } from '../features/approvals/ephemeral-approval';
import { isSilentOnArrival, mergeUnreadCount, teamMessageArrival } from '../features/chats/unread';
import { answerSetupPath, startSetupInterview } from '../features/chats/interview-routing';
import { tasks } from '$lib/stores/tasks.svelte';
import { isInterimMessage } from '../features/chats/run-status-mute';
import { isEmptyTranscriptMessage } from '../features/chats/empty-message';
import { shell } from '$lib/stores/shell.svelte';
import { toast } from 'svelte-sonner';
import { messageVisibility } from './message-visibility.svelte';
import { sidebarHidden } from '../features/sidebar/sidebar-hidden.svelte';
import { teamEntryKeysToRestore } from '../features/sidebar/sidebar-hidden';
import { isPreviewableMessage } from '../features/chats/message-preview';

export interface SelectOptions {
  /**
   * 启动恢复落在工作台时保持主区不动：后台把会话装好，但不把 `shell.mainView`
   * 拉回对话（否则刷新时会先露出上一会话再跳到工作台）。
   */
  keepMainView?: boolean;
}

class ChatState {
  /**
   * The main conversation view. Dialogs will construct their own session;
   * this one is switched by `select`.
   */
  readonly main = new ChatSession(
    {
      // T7 融合视图：host 回调带来源——本机来源维持既有行为（写本机左栏），
      // 团队来源只写团队切片（id 碰撞隔离：同 id 本机 / 团队各一条互不干扰）。
      syncReadCursor: (source, conversationId, lastReadSeq) => {
        if (source !== 'local') {
          this.team.syncReadCursor(source, conversationId);
          return;
        }
        this.conversations = this.conversations.map((conversation) =>
          conversation.id === conversationId
            ? { ...conversation, lastReadSeq, unreadCount: 0 }
            : conversation,
        );
        // 已读即已处理提及（团队切片同口径：syncReadCursor 一并清提及角标）。
        this.#forgetMentions(conversationId);
      },
      syncMemberPreviews: (source, conversationId, members) => {
        if (source !== 'local') return;
        this.#syncMemberPreviews(conversationId, members);
      },
      noteIncoming: (source, conversationId, message) => {
        if (source !== 'local') {
          this.team.noteIncoming(source, conversationId, message);
          return;
        }
        this.#noteIncoming(conversationId, message);
      },
      applyMessageVisibility: (source, conversationId, message, hidden, latest) => {
        if (source !== 'local') {
          this.team.applyMessageVisibility(source, conversationId, message, hidden, latest);
          return;
        }
        this.#applyMessageVisibility(conversationId, message, hidden, latest);
      },
      applyMessagePreview: (source, conversationId, preview) => {
        if (source !== 'local') {
          this.team.applyMessagePreview(source, conversationId, preview);
          return;
        }
        this.#applyMessagePreview(conversationId, preview);
      },
      applyRunning: (source, run) => {
        if (source !== 'local') {
          this.team.applyRunning(source, run);
          return;
        }
        this.#applyRunning(run);
      },
      applyBot: (source, bot) => {
        if (source !== 'local') return;
        this.#applyBotToList(bot);
      },
      applyConversation: (source, conversation) => {
        if (source !== 'local') {
          this.team.upsertConversation(source, conversation);
          return true;
        }
        return this.#upsertConversation(this.#withDirectBot(conversation));
      },
    },
    { attach: false, foreground: true },
  );
  /**
   * 团队来源的会话切片（T7 步骤 3）：与 `conversations`（本机左栏）并行，
   * 侧栏合并视图读取；事件只进对应来源的切片。
   */
  readonly team = new TeamChatsState({
    isViewing: (source, conversationId) => this.isViewingRef({ source, id: conversationId }),
  });
  conversations = $state<ConversationView[]>([]);
  /**
   * New-project compose: the two-round input at the top of the main area,
   * not yet persisted. Round 1 picks the lead (single), round 2 the members
   * (multi). `composeMemberIds` does NOT include the lead; both are merged
   * only in the projects.create payload.
   */
  composingProject = $state(false);
  composePhase = $state<ComposeState['phase']>('lead');
  composeLeadId = $state<string | null>(null);
  composeMemberIds = $state<string[]>([]);
  /**
   * 「新建服务端 Bot」的服务器选择态（多团队服务器）：+ 菜单入口在连接了
   * 一台以上团队服务器时置起，ChatView 用选择页接管主区；选定服务器后才
   * 真正创建并跳进访谈会话。与 composingProject 互斥。
   */
  teamBotCreate = $state<{ mode: TeamBotCreateMode } | null>(null);
  /** Ids of bots that currently have a running loop, per conversation. */
  runningByConversation = $state<Record<string, string[]>>({});
  /**
   * 未读 @ 我提及数（按会话；DEV-146 与团队切片同口径）：web 团队上下文
   * （T5 同源模式）的团队会话经本机列表渲染，`principal:<自己>` 的提及在这
   * 里计数并提醒（62.04 §4「人类 @ = 通知」）。非团队上下文恒空记录——
   * 单用户本机行为不变。侧栏读取渲染 @ 角标；打开会话（markRead）清零。
   */
  mentionCounts = $state<Record<string, number>>({});
  /** Group turn state (P05), per conversation. */
  turnByConversation = $state<Record<string, ProjectTurnState>>({});
  /**
   * 左栏条目的「最后一条消息」单行预览：启动时由 conversations.list 一并
   * 下发（最后一条文本消息），之后经消息事件/打开会话增量维护；无文本
   * 消息的会话回退到会话 summary。
   */
  lastMessageText = $state<Record<string, string>>({});
  #lastSeqByConversation: Record<string, number> = {};
  #localRefreshGeneration = 0;
  #started = false;

  /** Stable until the next open/clear. Property updates do not replace it. */
  get current() {
    return this.main.view;
  }

  get currentId(): string | null {
    return this.main.conversationId;
  }

  /** 当前会话的来源（'local' 或 `team:<serverHash>`）。 */
  get currentSource(): SourceId {
    return this.main.source;
  }

  /** 当前**已安装视图**的来源（切换失败窗口内仍指向屏幕上的旧会话）。 */
  get currentViewSource(): SourceId {
    return this.main.viewSource;
  }

  /** 当前会话的带来源引用（路由 / 选中态的规范表示，T7 §2）。 */
  get currentRef(): ConversationRef | null {
    const id = this.main.conversationId;
    return id === null ? null : { source: this.main.source, id };
  }

  /** 团队会话此刻是否在用户眼前（工作台 / 非会话主区盖住时不算，同 isViewing）。 */
  isViewingRef(ref: ConversationRef): boolean {
    if (shell.workbenchShown || this.mainAreaOccupied) return false;
    return this.main.source === ref.source && this.currentId === ref.id;
  }

  get replyTo(): ComposerReplyRef | null {
    return this.main.replyTo;
  }

  set replyTo(value: ComposerReplyRef | null) {
    this.main.replyTo = value;
  }

  get highlightMessageId(): string | null {
    return this.main.highlightMessageId;
  }

  set highlightMessageId(value: string | null) {
    this.main.highlightMessageId = value;
  }

  /**
   * 主区被非会话流程占用（新建项目组草稿 / 多服务器新建 Bot 选择页）：当前
   * 会话保留，但屏幕上不是它。未读判定、侧栏高亮、窄屏详情层与宽窄切换恢复
   * 都按这一条统一收口。
   */
  get mainAreaOccupied(): boolean {
    return this.composingProject || this.teamBotCreate !== null;
  }

  /**
   * Conversation highlighted in the sidebar: while the project compose or the
   * team-server picker is open the main area no longer shows the currentId
   * conversation, so do not highlight it (currentId itself is kept; cancelling
   * returns to it).
   */
  get activeId(): string | null {
    return this.mainAreaOccupied ? null : this.currentId;
  }

  /**
   * 当前会话缺失的用户设置（消息列表设置卡片的数据源）：发送门禁置起的
   * pendingSetup 优先，否则取最近失败 run 携带的结构化 setup。
   */
  get setupRequirement(): SetupRequirement | null {
    return this.main.setupRequirement;
  }

  start(): void {
    if (this.#started) return;
    this.#started = true;
    // Clear list-derived state before the open session reapplies its safe preview.
    teamContext.onIdentityChanged(() => {
      // 身份切换 / 退出登录：会话内二级视图的按会话缓存一并清掉。
      clearChatPaneViewCache();
      this.#localRefreshGeneration += 1;
      this.conversations = [];
      this.lastMessageText = {};
      this.mentionCounts = {};
      // A failed list keeps the sidebar empty until the next refresh/onChanged;
      // swallow the rejection so identity churn cannot surface it as unhandled.
      if (teamContext.endpointIsTeam || teamContext.active) {
        void this.refresh().catch(() => undefined);
      }
    });
    // The session subscribes to message, run, bot, and conversation updates.
    // List-only events stay here.
    this.main.start();
    // 团队切片（T7）：注册表休眠时恒为空（未配置团队服务器 = 现状）。
    this.team.start();
    // 本地缓存同步引擎（T8，62.10）：团队来源连接建立后启动 bootstrap 对账 /
    // 事件直写 / 重连补拉；无团队来源 / platform 缺失时零副作用（休眠铁律）。
    teamCacheSync.start();
    core.onEvent('conversation.deleted', (payload) => {
      const data = payload as { id: string };
      this.conversations = this.conversations.filter((c) => c.id !== data.id);
      messageVisibility.forget('local', data.id);
      this.#forgetMentions(data.id);
      forgetChatPaneViewState(data.id);
      if (this.currentId === data.id) this.close();
    });
    core.onEvent('bot.deleted', (payload) => {
      const data = payload as { id: string };
      // 已删除 Bot 的只读直聊不再进左栏（03-data-model 数据保留不变，UI 表现
      // 删除效果）；项目组历史里它经 botName 回退为其 id。
      for (const conversation of this.conversations) {
        if (conversation.directBotId === data.id) forgetChatPaneViewState(conversation.id);
      }
      this.conversations = this.conversations.filter((c) => c.directBotId !== data.id);
      if (this.main.conversation?.directBotId === data.id) this.close();
      // It is part of an in-flight project compose: a picked lead goes back to
      // round 1 (chosen members kept), members are dropped — never build the
      // project around a deleted bot.
      if (this.composeLeadId === data.id) this.backToLeadPhase();
      if (this.composeMemberIds.includes(data.id)) this.removeComposeMember(data.id);
    });
    core.onEvent('project.turn', (payload) => {
      const data = payload as ProjectTurnState & { conversationId: string };
      this.turnByConversation[data.conversationId] = {
        batchId: data.batchId,
        phase: data.phase,
        currentBotId: data.currentBotId,
        queue: data.queue,
        pendingBatches: data.pendingBatches,
      };
    });
  }

  /**
   * Bot display name for status lines / member cards / message senders.
   * Removed-from-group members keep their name (design/01: 历史消息发送者仍显示
   * Bot 名称)；deleted bots fall through to their id (design/01: 显示其 id).
   */
  botName(botId: string): string {
    const member = this.main.members.find((m) => m.bot.id === botId);
    if (member) return member.bot.name || member.bot.id;
    const known = contacts.bots.find((bot) => bot.id === botId);
    if (known) return known.name || known.id;
    const directBot = this.main.conversation?.bot;
    if (directBot && directBot.id === botId) return directBot.name || directBot.id;
    return botId;
  }

  async refresh(): Promise<void> {
    const generation = ++this.#localRefreshGeneration;
    const result = (await core.call('conversations.list')) as { conversations: ConversationView[] };
    if (generation !== this.#localRefreshGeneration) return;
    // 已删除 Bot 的直聊（占位行 status='deleted'）不在左栏列出；启动恢复与
    // 事件驱动的增删在此统一过滤。
    this.conversations = result.conversations.filter(
      (c) => !(c.type === 'direct' && (c.bot == null || c.bot.status === 'deleted')),
    );
    // 左栏「最后一条消息」预览：conversations.list 一并下发了库里的最后一条
    // 文本消息，启动即有预览；之后仍由消息事件/打开会话增量维护（merge 保
    // 持事件侧可能更新的值）。
    const lastMessageText = { ...this.lastMessageText };
    for (const conversation of this.conversations) {
      this.runningByConversation[conversation.id] = conversation.runningBotIds ?? [];
      this.#lastSeqByConversation[conversation.id] = conversation.lastSeq;
      this.#clearStalePreviewOverride(conversation.id, conversation.lastPreviewSeq);
      if (messageVisibility.previewHidden('local', conversation.id, conversation.lastPreviewSeq)) {
        lastMessageText[conversation.id] = t('messages.hidden');
      } else if (conversation.lastMessageText !== undefined) {
        lastMessageText[conversation.id] = conversation.lastMessageText;
      }
    }
    this.lastMessageText = lastMessageText;
  }

  /** Opens (or switches to) the direct chat with a bot. */
  async openDirect(botId: string, options: SelectOptions = {}): Promise<void> {
    const result = (await core.call('conversations.openDirect', { botId })) as {
      conversation: ConversationView;
    };
    await this.select(result.conversation.id, options);
  }

  /**
   * 启动恢复：优先精确恢复上次查看的会话（私聊或项目组，localStorage 记忆，
   * last-conversation-persist）；id 已失效（会话被删/Bot 被删转只读）或从未
   * 打开过则退回「最近 lastMessageAt」启发式；从没聊过则打开第一个 Bot 的
   * 直聊；一个 Bot 都没有（跳过了初始化向导）时不打开任何会话，交由调用方
   * 进入「选择 Bot」的引导态。
   */
  async restoreLast(options: SelectOptions = {}): Promise<'conversation' | 'bot' | 'empty'> {
    const lastViewed = loadLastConversationId(globalThis.localStorage ?? null);
    if (lastViewed !== null && this.conversations.some((c) => c.id === lastViewed)) {
      await this.select(lastViewed, options);
      return 'conversation';
    }
    if (this.conversations.length > 0) {
      const latest = [...this.conversations].sort(
        (a, b) => (b.lastMessageAt ?? b.createdAt ?? 0) - (a.lastMessageAt ?? a.createdAt ?? 0),
      )[0]!;
      await this.select(latest.id, options);
      return 'conversation';
    }
    if (contacts.bots.length > 0) {
      await this.openDirect(contacts.bots[0]!.id, options);
      return 'bot';
    }
    return 'empty';
  }

  async select(target: string | ConversationRef, options: SelectOptions = {}): Promise<void> {
    const ref = conversationRefOf(target);
    const conversationId = ref.id;
    const workbenchIntent = shell.workbenchIntent;
    // 委派详情 / 配对会话详情 / Git diff / 各类会话内浮层不在这里关闭：装上新视图时由
    // ChatSession 按会话缓存（park 旧会话、restore 新会话，见 conversation-view-state）。
    // Filled when `conversations.get` (inside `open`) returns a card row.
    // Card rows are not in `this.conversations`, so the type check has to
    // happen on that fetched object. A thrown get does not fall through.
    // A box, not a `let`: the assignment sits in a callback, and control-flow
    // analysis would otherwise keep the local as `null`.
    const cardRedirect: { conversation: ConversationView | null } = { conversation: null };
    let opened: boolean;
    try {
      opened = await this.main.open(ref, {
        afterResolved: (conversation) => {
          if (conversation.type === 'card') {
            cardRedirect.conversation = conversation;
            return 'stop';
          }
          this.cancelProjectCompose();
          if (ref.source === 'local') this.#upsertConversation(conversation);
          else this.team.upsertConversation(ref.source, conversation);
        },
        onReady: async (conversation) => {
          // 打开团队会话 = 恢复它：清掉「从对话列表移除」的本地隐藏键（会话行 +
          // 对应的 Bot / 真人名册键），条目回到左栏（纯隐藏，数据一直在团队服务端）。
          if (ref.source !== 'local') {
            const serverHash = serverHashOf(ref.source);
            if (serverHash !== null) {
              for (const key of teamEntryKeysToRestore(serverHash, conversation)) {
                sidebarHidden.show(key);
              }
            }
          }
          // 工作台视图（D90 §5.1）的唯一退出点。慢 select 期间用户主动打开了工作台：
          // 尊重它，只更新当前会话。启动恢复要落在工作台时同样不动主区（keepMainView）。
          // Mark-read runs after this, so a covered conversation stays unread.
          if (!options.keepMainView && shell.workbenchIntent === workbenchIntent) shell.showChats();
          // 项目组视图（WP6 §4.11）的收口不变式：进入会话自然回到沟通 tab、详情分区回概览。
          shell.projectView = 'chat';
          shell.projectSettingsSection = 'overview';
          board.closeCard();
          // 任务执行过程页按会话记忆：这里只切到（或退出）目标会话的任务页，
          // 别的会话留下的页面不丢，切回来原地恢复。团队来源的任务页是重型
          // 面板（DEV-142），不进本机任务 store。
          if (ref.source === 'local') tasks.enterConversation(conversation.id);
          // 宽屏设置页（整页视图）开着时选会话即退出设置：通知 / 通讯录 / 搜索深链的
          // 落点要可见，不能被盖在设置页后面。
          shell.closeSettings();
          // 启动恢复记忆只记本机会话（团队会话的恢复由融合切片自身承担）。
          if (ref.source === 'local') {
            saveLastConversationId(globalThis.localStorage ?? null, conversationId);
          }
          const messages = this.main.messages;
          for (let i = messages.length - 1; i >= 0; i -= 1) {
            if (ref.source === 'local' && this.#noteLastMessage(conversationId, messages[i]!))
              break;
          }
          if (conversation.type !== 'project') {
            await this.#startSparseInterview(ref.source, conversation);
          }
        },
      });
    } finally {
      // 任何显式切会话（含卡片跳转 / 打开失败）都退出服务器选择页：选择页只是
      // 临时主区，不跟随会话切换；慢加载期间保持可见，打开结束才收口。
      this.cancelTeamBotCreate();
    }
    const redirected = cardRedirect.conversation;
    if (redirected !== null) {
      const projectId = redirected.parentProjectId;
      const cardId = redirected.cardTodoId;
      if (projectId !== null && cardId !== null) {
        await shell.openBoardCard(projectId, cardId);
      }
      return;
    }
    if (!opened) return;
  }

  /** Reloads the current group's member cards. */
  async reloadMembers(): Promise<void> {
    await this.main.reloadMembers();
  }

  /**
   * 空画像的新 Bot 第一次打开私聊时，主动发出定位提问。已经问过的不重复发。
   * 按会话来源路由（member-bots B4）：团队来源的成员访谈会话已由服务端开好，
   * 会话里已有进行中的 setup 问题时直接渲染作答、不重发 start（重复会被服务
   * 端拒 INVALID_INPUT，见 interview-routing）。
   */
  async #startSparseInterview(source: SourceId, conversation: ConversationView): Promise<void> {
    const bot = conversation.bot;
    if (!bot || bot.setupState !== 'interviewing' || !isSparseBotProfile(bot.profile)) return;
    try {
      await startSetupInterview(source, bot.id, this.main.messages);
    } catch (error) {
      console.warn('[kepcup] interview start failed', error);
    }
  }

  #syncMemberPreviews(conversationId: string, members: ProjectMemberView[]): void {
    // 与 core 下发的 memberPreviews 同一形状 / 同一上限（含头像遮罩）。
    const memberPreviews = memberPreviewsOf(members);
    this.conversations = this.conversations.map((conversation) =>
      conversation.id === conversationId ? { ...conversation, memberPreviews } : conversation,
    );
  }

  // --- project compose (D92 §11.1: two-round creation, lead first) -------------

  #composeState(): ComposeState {
    return {
      phase: this.composePhase,
      leadId: this.composeLeadId,
      memberIds: this.composeMemberIds,
    };
  }

  #setComposeState(next: ComposeState): void {
    this.composePhase = next.phase;
    this.composeLeadId = next.leadId;
    this.composeMemberIds = next.memberIds;
  }

  /**
   * New project: open the two-round compose at the top of the main area —
   * round 1 picks the lead (single), round 2 the members (multi). Pick an
   * existing bot, or press Enter on a typed name to create an empty-profile
   * bot.
   */
  beginProjectCompose(): void {
    // The compose view lives in the chats area: leave the workbench first,
    // otherwise clicking "new project" would show no reaction at all.
    shell.showChats();
    this.cancelTeamBotCreate();
    this.composingProject = true;
    this.#setComposeState({ phase: 'lead', leadId: null, memberIds: [] });
  }

  cancelProjectCompose(): void {
    this.composingProject = false;
    this.#setComposeState({ phase: 'lead', leadId: null, memberIds: [] });
  }

  /**
   * 多团队服务器（>1 台已连接）下的「新建服务端 Bot」：先把主区切到对话区的
   * 服务器选择页，不打开任何会话；用户选定服务器后才真正创建。工作台 /
   * 项目组草稿先收口（选择页与它们互斥，且都要占用主区）。
   */
  beginTeamBotCreate(mode: TeamBotCreateMode): void {
    shell.showChats();
    this.cancelProjectCompose();
    // 任务执行过程页 / 委派详情等会盖住对话区，选择页必须可见：按会话收进缓存
    // （切回该会话时恢复），空出主区给选择页。
    const conversationId = this.main.conversationId;
    if (conversationId !== null) parkChatPaneViewState(conversationId);
    else tasks.enterConversation(null);
    this.teamBotCreate = { mode };
  }

  cancelTeamBotCreate(): void {
    this.teamBotCreate = null;
    // 退出选择页（取消 / 打开失败）后回到当前会话离开时的视图；打开了别的会话时
    // ChatSession 已经恢复过，这里 take 不到缓存（无副作用）。
    if (this.main.conversationId !== null) {
      restoreChatPaneViewState(this.main.conversationId, this.main.viewSource);
    }
  }

  /** Round-1 pick: enter the members round (a bot picked from the members leaves them). */
  selectComposeLead(botId: string): void {
    this.#setComposeState(composeSelectLead(this.#composeState(), botId));
  }

  /** Back to round 1 to re-pick the lead; the chosen members are kept. */
  backToLeadPhase(): void {
    this.#setComposeState(composeBackToLead(this.#composeState()));
  }

  addComposeMember(botId: string): void {
    this.#setComposeState(composeAddMember(this.#composeState(), botId));
  }

  removeComposeMember(botId: string): void {
    this.#setComposeState(composeRemoveMember(this.#composeState(), botId));
  }

  /**
   * Empty-Enter commit: only bots still in the roster count (a deletion event
   * may land before the roster refresh); without the lead or with fewer than
   * one valid member, do not create. The title joins "lead, members…" with the
   * lead first. `memberBotIds` includes the lead.
   */
  async commitProjectCompose(): Promise<boolean> {
    const lead =
      this.composeLeadId === null
        ? undefined
        : contacts.bots.find((bot) => bot.id === this.composeLeadId);
    const members = this.composeMemberIds
      .map((id) => contacts.bots.find((bot) => bot.id === id))
      .filter((bot) => bot !== undefined);
    if (lead === undefined || members.length < 1) return false;
    const title = projectTitleFromMemberNames([lead.name, ...members.map((bot) => bot.name)]);
    try {
      const result = (await core.call('projects.create', {
        title,
        leadBotId: lead.id,
        memberBotIds: [lead.id, ...members.map((bot) => bot.id)],
      })) as { conversation: Conversation };
      this.cancelProjectCompose();
      await this.refresh();
      await this.select(result.conversation.id);
      return true;
    } catch (error) {
      toast.error(errorText(errorCode(error), t('project.createFailed')));
      return false;
    }
  }

  /**
   * 访谈目录卡作答（19/D59）：path 为 null 表示「暂不设置」；作答后缓冲的
   * 首答与目录决定一起投递给 Bot（首个响应 run 开始）。按会话来源路由
   * （member-bots B4）：团队来源经该来源连接，path 须在其选项集合内。
   */
  async answerSetupPath(conversationId: string, path: string | null): Promise<void> {
    try {
      await answerSetupPath(this.sourceOfConversation(conversationId), conversationId, path);
    } catch (error) {
      toast.error(errorText(errorCode(error), t('chats.errorCode.INTERNAL')));
    }
  }

  async renameProject(conversationId: string, title: string): Promise<boolean> {
    try {
      const result = (await core.call('projects.update', { conversationId, title })) as {
        conversation: Conversation;
      };
      this.#upsertConversation(result.conversation);
      return true;
    } catch (error) {
      toast.error(errorText(errorCode(error), t('chats.errorCode.INTERNAL')));
      return false;
    }
  }

  /**
   * Update the project goal (D92 §11.3 overview section). `goal: null` clears
   * it. The returned conversation flows into the sidebar list; the open chat
   * follows it via the same upsert (the `conversation.updated` event repeats it).
   */
  async updateProjectGoal(conversationId: string, goal: string | null): Promise<boolean> {
    try {
      const result = (await core.call('projects.update', { conversationId, goal })) as {
        conversation: Conversation;
      };
      this.#upsertConversation(result.conversation);
      return true;
    } catch (error) {
      toast.error(errorText(errorCode(error), t('chats.errorCode.INTERNAL')));
      return false;
    }
  }

  /** Hand the lead crown to another member bot (D92 §5: every project has one). */
  async setProjectLead(conversationId: string, botId: string): Promise<boolean> {
    try {
      const result = (await core.call('projects.setLead', { conversationId, botId })) as {
        conversation: Conversation;
      };
      this.#upsertConversation(result.conversation);
      // The lead badge sits on member rows; refresh them right away.
      await this.reloadMembers();
      return true;
    } catch (error) {
      toast.error(errorText(errorCode(error), t('chats.errorCode.INTERNAL')));
      return false;
    }
  }

  async addProjectMembers(conversationId: string, botIds: string[]): Promise<boolean> {
    try {
      await core.call('projects.addMembers', { conversationId, botIds });
      await this.reloadMembers();
      return true;
    } catch (error) {
      toast.error(errorText(errorCode(error), t('chats.errorCode.INTERNAL')));
      return false;
    }
  }

  async removeProjectMember(conversationId: string, botId: string): Promise<boolean> {
    try {
      await core.call('projects.removeMember', { conversationId, botId });
      await this.reloadMembers();
      return true;
    } catch (error) {
      toast.error(errorText(errorCode(error), t('chats.errorCode.INTERNAL')));
      return false;
    }
  }

  close(): void {
    const conversationId = this.main.conversationId;
    this.main.clear();
    this.cancelTeamBotCreate();
    gitDiff.close();
    // 会话消失：它的任务页记忆一并丢弃（切会话不丢，见 tasks.enterConversation）。
    if (conversationId !== null) tasks.forgetConversation(conversationId);
    tasks.enterConversation(null);
    // 会话消失（删除会话/删除 Bot/放弃建项目组）才走到这里：记忆一并清除，
    // 下次启动按启发式恢复，而不是指着一个不存在的 id。
    clearLastConversationId(globalThis.localStorage ?? null);
  }

  /**
   * 窄屏「返回列表」（33-narrow-layout）：只退出当前会话视图回到列表层；会话
   * 本身还在，与 close()（会话消失时的清理，一并放弃启动恢复记忆）不同，
   * 这里保留记忆——下次启动 / 拉回宽屏仍回到该会话。
   * 任务执行过程页同样只退出可见层、保留记忆，重新进入该会话时恢复。
   */
  leaveCurrent(): void {
    // keepPaneViews：窄屏返回列表只退出可见层，会话内视图按会话保留，重进时恢复。
    this.main.clear({ keepPaneViews: true });
    this.cancelTeamBotCreate();
    gitDiff.close();
    tasks.enterConversation(null);
    // 项目组视图同样收口（WP6 §4.11）：回到列表层后重新进入任何会话都从沟通开始。
    shell.projectView = 'chat';
    shell.projectSettingsSection = 'overview';
    board.closeCard();
  }

  /**
   * Memory evidence jump (任务书任务 13): opens the evidence conversation and
   * highlights the message. Returns false when the conversation is deleted —
   * the caller then shows 「来源对话已删除」.
   */
  async jumpToMessage(
    conversationId: string,
    messageId: string,
    options: { seq?: number; source?: SourceId } = {},
  ): Promise<boolean> {
    return (await this.jumpToMessageResult(conversationId, messageId, options)) === 'ok';
  }

  /**
   * `jumpToMessage` with the outcome distinction the search dialog needs:
   * `'stale'` means a newer jump / conversation switch superseded this one
   * (no error toast); `'not-found'` means the target is gone / hidden.
   */
  async jumpToMessageResult(
    conversationId: string,
    messageId: string,
    options: { seq?: number; source?: SourceId } = {},
  ): Promise<RevealMessageResult> {
    const source = options.source ?? 'local';
    const result = (await connections.get(source).call('conversations.get', {
      id: conversationId,
    })) as {
      conversation: ConversationView | null;
    };
    if (!result.conversation) return 'not-found';
    await this.select({ source, id: conversationId });
    if (
      this.main.source !== source ||
      this.main.conversationId !== conversationId ||
      this.main.viewSource !== source
    ) {
      return 'stale';
    }
    // 搜索命中的消息可能不在最新一页：带 seq 时先按分页窗口把目标上下文装上，再高亮定位。
    if (options.seq !== undefined) {
      const found = await this.main.revealMessage(messageId, options.seq);
      if (found !== 'ok') return found;
    }
    this.highlightMessageId = messageId;
    return 'ok';
  }

  startReply(message: Message): void {
    this.main.startReply(message);
  }

  /** 右栏「产物 → 报告」的「引用」：把报告列表条目挂到当前会话的输入框引用。 */
  startReportQuote(item: PresentReportListItem, botId: string): boolean {
    return this.main.startReportQuote(item, botId);
  }

  setMessageHidden(messageId: string, hidden: boolean): boolean {
    return this.main.setMessageHidden(messageId, hidden);
  }

  cancelReply(): void {
    this.replyTo = null;
  }

  async loadEarlier(): Promise<void> {
    await this.main.loadEarlier();
  }

  // --- send（直发，无待发送队列）---------------------------------------------

  /**
   * 发送一条用户消息（messages.send）：core 侧落库 + 投递一步完成。
   * 空文本 + 无附件由组件层拦截，不发出请求。
   *
   * `conversationId` 由调用方显式给出并**只发往它**——发送是异步的（要等上传落定，
   * 最长 60 秒），期间用户可能已切到别的会话；若按「调用时的当前会话」发，文本会误投
   * 进新会话。
   *
   * 返回 `{ ok: true }` = core 已受理；失败返回错误码，**不在这里 toast**——调用方
   * （composer-send）要先按错误码/附件状态判因再决定提示（附件失效 vs 通用错误），
   * 并据此回填输入内容（不能把用户的内容吞掉）。
   */
  async send(
    conversationId: string,
    text: string,
    options: { mentions?: string[]; replyTo?: string | null; attachmentIds?: string[] } = {},
  ): Promise<{ ok: true } | { ok: false; code: string | undefined }> {
    return this.main.send(conversationId, text, options);
  }

  /** 发送失败的通用提示（附件失效等可归因的情形由调用方另行提示）。 */
  reportSendFailure(code: string | undefined): void {
    toast.error(errorText(code, t('chats.errorCode.INTERNAL')));
  }

  // --- inline setup（对话内设置引导，docs/design/18-inline-setup.md）-----------

  /**
   * 发送门禁（send-gate.ts）：单聊 Bot 跑不起来时不发送——内置 Bot 无可用
   * 模型 → main-model 卡；外部 Agent Bot 未开实验 / 未启用 / 未安装 / 未登录
   * → Agent 设置卡（D72 P4）。置起 pendingSetup；消息内容留在输入框，设置
   * 完成后用户再按一次发送。快照未加载时放行，由 core 的结构化失败
   *（run.setup）兜底出卡片。Composer 发送前调用（true = 已拦截，不要清空）。
   */
  gateForSend(): boolean {
    return this.main.gateForSend();
  }

  /**
   * 用户关闭设置卡片：门禁撤销、失败横幅一并收起。失败 run 带结构化 setup
   * 时顺带通知 core（一次性 internal event 唤醒对话轮）：Bot 得知用户放弃了
   * 配置，给出新的反馈；main-model 缺失时 core 侧自行跳过（对话轮本就跑
   * 不起来）。
   */
  dismissSetupCard(): void {
    this.main.dismissSetupCard();
  }

  /**
   * 输入组件的语音功能（docs/design/26-voice-input.md）在缺设置时置起能力
   * 设置卡：与发送门禁同一层——卡片出现，完成设置后收卡。
   */
  requestCapabilitySetup(
    capability: Extract<SetupRequirement, { kind: 'capability-model' }>['capability'],
  ): void {
    this.main.requestCapabilitySetup(capability);
  }

  /**
   * 卡片内完成设置后的继续：core 失败路径（failedRun.setup）→ 收起横幅并
   * 自动重试原 run（原触发消息照常续跑，覆盖访谈回答 / 项目组 / 图像工具）。
   * 发送门禁路径无事可做——消息内容一直留在输入框，用户再按一次发送。
   */
  async continueAfterSetup(): Promise<void> {
    await this.main.continueAfterSetup();
  }

  // --- messages ---------------------------------------------------------------

  /**
   * 会话 id 所属来源（T7）：先查团队切片（命中即团队来源），否则本机。
   * 跨来源 id 碰撞时以「当前打开的来源」优先。
   */
  sourceOfConversation(conversationId: string): SourceId {
    if (this.currentId === conversationId) return this.currentSource;
    for (const [serverHash, slice] of Object.entries(this.team.slices)) {
      if (slice.conversations.some((row) => row.id === conversationId)) {
        return `team:${serverHash}` as SourceId;
      }
    }
    return 'local';
  }

  /**
   * 侧栏合并视图的团队行（T7 步骤 3）：各来源切片串接，带来源标记供选中
   * 路由（`select(ref)`）与「团队」徽标。本机行仍是 `conversations`——
   * 两条流分开维护（id 碰撞隔离），显示层合并。
   */
  get teamConversationRows(): Array<{ source: SourceId; row: TeamConversationRow }> {
    const rows: Array<{ source: SourceId; row: TeamConversationRow }> = [];
    for (const [serverHash, slice] of Object.entries(this.team.slices)) {
      for (const row of slice.conversations) {
        rows.push({ source: `team:${serverHash}` as SourceId, row });
      }
    }
    return rows;
  }

  /** 撤回一条用户消息（design/02 §撤回与编辑）；失败时 toast，不抛给调用方。 */
  async recall(id: string): Promise<boolean> {
    try {
      await connections.get(this.#recallSourceOf(id)).call('messages.recall', { id });
      return true;
    } catch (error) {
      toast.error(errorText(errorCode(error), t('chats.errorCode.INTERNAL')));
      return false;
    }
  }

  /** 撤回按消息所在会话路由（团队消息经团队连接）。 */
  #recallSourceOf(messageId: string): SourceId {
    if (this.main.messages.some((message) => message.id === messageId)) return this.currentSource;
    return 'local';
  }

  // --- runs --------------------------------------------------------------------

  async retryRun(runId: string): Promise<void> {
    await this.main.retryRun(runId);
  }

  /**
   * 关闭失败横幅：先在本会话收起，再把该失败标成已读。run 行保留（步骤与
   * 重试来源都还在），刷新后不再恢复。
   */
  dismissFailedRun(runId: string): void {
    this.main.dismissFailedRun(runId);
  }

  async deleteConversation(id: string): Promise<void> {
    try {
      await core.call('conversations.delete', { id });
      this.conversations = this.conversations.filter((c) => c.id !== id);
      forgetChatPaneViewState(id);
      if (this.currentId === id) this.close();
    } catch (error) {
      toast.error(errorText(errorCode(error), t('chats.errorCode.INTERNAL')));
    }
  }

  /**
   * 从对话列表移除（归档）：数据、消息、wiki 全留，会话仍在通讯录里可恢复。
   * 与「删除对话」（物理删除）不同——后者只在项目详情页危险区与管家聊天里。
   */
  async archiveConversation(id: string): Promise<void> {
    try {
      await core.call('conversations.archive', { id });
      // 已归档（从对话列表移除）：它的会话内视图缓存一并丢弃；正在显示的就是它时
      // 由随后的 conversation.updated / close() 收口。
      forgetChatPaneViewState(id, this.main.conversationId === id);
    } catch (error) {
      toast.error(errorText(errorCode(error), t('chats.errorCode.INTERNAL')));
    }
  }

  /** 恢复已归档的会话：回到对话列表。 */
  async restoreConversation(id: string): Promise<void> {
    try {
      const result = (await core.call('conversations.unarchive', { id })) as {
        conversation: ConversationView;
      };
      this.#upsertConversation(result.conversation);
    } catch (error) {
      toast.error(errorText(errorCode(error), t('chats.errorCode.INTERNAL')));
    }
  }

  async markRead(): Promise<void> {
    await this.main.markRead();
  }

  // --- internals -----------------------------------------------------------------

  /**
   * Records the sidebar's single-line「最后一条消息」preview. Text messages keep
   * their body; cards are folded into「icon + 标题 + 摘要」(same helper as
   * conversations.list, so startup and live events agree).
   */
  #noteLastMessage(conversationId: string, message: Message | null): boolean {
    if (message === null) return false;
    const hidden = messageVisibility.isHidden('local', conversationId, message.id);
    const text = hidden ? t('messages.hidden') : messagePreviewText(message);
    if (text === null || text.length === 0) return false;
    this.lastMessageText = { ...this.lastMessageText, [conversationId]: text };
    return true;
  }

  #applyMessageVisibility(
    conversationId: string,
    message: Message,
    hidden: boolean,
    latest: boolean,
  ): void {
    if (!latest) return;
    messageVisibility.setPreviewHidden('local', conversationId, hidden, message.seq, message.id);
    this.conversations = this.conversations.map((conversation) =>
      conversation.id === conversationId
        ? { ...conversation, lastPreviewSeq: message.seq }
        : conversation,
    );
    this.#noteLastMessage(conversationId, message);
  }

  /**
   * A preview override older than the server's latest preview row is stale: a
   * newer previewable message exists, so the fail-closed mask must not hide it.
   */
  #clearStalePreviewOverride(conversationId: string, lastPreviewSeq?: number): void {
    if (lastPreviewSeq === undefined) return;
    const override = messageVisibility.previewOverride('local', conversationId);
    if (override !== null && override.seq < lastPreviewSeq) {
      messageVisibility.setPreviewHidden('local', conversationId, false);
    }
  }

  #applyMessagePreview(conversationId: string, preview: Message | null): void {
    if (preview === null) {
      messageVisibility.setPreviewHidden('local', conversationId, false);
      this.lastMessageText = { ...this.lastMessageText, [conversationId]: '' };
      this.conversations = this.conversations.map((conversation) =>
        conversation.id === conversationId
          ? { ...conversation, lastPreviewSeq: undefined }
          : conversation,
      );
      return;
    }
    this.conversations = this.conversations.map((conversation) =>
      conversation.id === conversationId
        ? {
            ...conversation,
            lastPreviewSeq: preview.seq,
          }
        : conversation,
    );
    const hidden = messageVisibility.isHidden('local', conversationId, preview.id);
    messageVisibility.setPreviewHidden('local', conversationId, hidden, preview.seq, preview.id);
    this.#noteLastMessage(conversationId, preview);
  }

  /**
   * 会话此刻是否真的在用户眼前：对话视图里的当前会话。工作台（D90）或
   * 新建项目组 / 多服务器选择页盖住对话区时它仍是 `currentId`，但用户看不到
   * ——期间到达的回复要算未读，回到对话（`select`）时再补标已读。
   */
  isViewing(conversationId: string): boolean {
    return (
      !shell.workbenchShown &&
      !this.mainAreaOccupied &&
      this.currentSource === 'local' &&
      this.currentId === conversationId
    );
  }

  /** Sidebar row for a new message. The open transcript is the session's job. */
  #noteIncoming(conversationId: string, message: Message): void {
    if (
      isInterimMessage(message) ||
      isEphemeralApprovalCard(message) ||
      isEmptyTranscriptMessage(message)
    ) {
      return;
    }
    const previewable = isPreviewableMessage(message);
    const currentPreviewSeq =
      this.conversations.find((conversation) => conversation.id === conversationId)
        ?.lastPreviewSeq ?? 0;
    if (previewable && message.seq >= currentPreviewSeq) {
      const hidden = messageVisibility.isHidden('local', conversationId, message.id);
      messageVisibility.setPreviewHidden('local', conversationId, hidden, message.seq, message.id);
      this.#noteLastMessage(conversationId, message);
    }
    this.#lastSeqByConversation[conversationId] = Math.max(
      this.#lastSeqByConversation[conversationId] ?? 0,
      message.seq,
    );
    // DEV-146 统一口径：web 团队上下文（T5 同源模式经本机列表渲染团队会话，
    // 「自己是谁」取 teamContext.member）与团队切片同款——仅自己回声静默、
    // `principal:<自己>` 计提及并提醒（62.04 §4「人类 @ = 通知」）。无主体
    // 上下文（单用户本机，消息无主体字段）保持「user 一律静默」现行为不变。
    const selfMemberId = teamContext.member?.id ?? null;
    const viewing = this.isViewing(conversationId);
    const verdict = teamMessageArrival(message, selfMemberId);
    const mentioned =
      !messageVisibility.isHidden('local', conversationId, message.id) && verdict.mentioned;
    const silent = selfMemberId === null ? isSilentOnArrival(message) : verdict.silent;
    this.conversations = this.conversations.map((conversation) =>
      conversation.id === conversationId
        ? {
            ...conversation,
            lastSeq: Math.max(conversation.lastSeq, message.seq),
            lastPreviewSeq:
              previewable && message.seq >= (conversation.lastPreviewSeq ?? 0)
                ? message.seq
                : conversation.lastPreviewSeq,
            lastMessageAt: message.createdAt,
            unreadCount:
              viewing || silent
                ? (conversation.unreadCount ?? 0)
                : (conversation.unreadCount ?? 0) + 1,
          }
        : conversation,
    );
    // 提及角标与提醒（非查看、未静默时；与 chat-team.noteIncoming 同款守卫）。
    if (mentioned && !viewing && !silent) {
      this.mentionCounts = {
        ...this.mentionCounts,
        [conversationId]: (this.mentionCounts[conversationId] ?? 0) + 1,
      };
      const row = this.conversations.find((c) => c.id === conversationId) ?? null;
      notifyTeamMessage('local', row, message);
    }
  }

  /** 会话已读 / 消失：未读提及计数一并清除（团队切片 syncReadCursor 同口径）。 */
  #forgetMentions(conversationId: string): void {
    if (this.mentionCounts[conversationId] === undefined) return;
    const next = { ...this.mentionCounts };
    delete next[conversationId];
    this.mentionCounts = next;
  }

  /**
   * Insert or refresh a sidebar row. Returns true when this call owned the
   * open-view write (so the session must not replace it). Card rows are
   * ignored here; the session applies those itself.
   */
  #upsertConversation(conversation: ConversationView): boolean {
    // Card chats are hidden. A dialog session still hears the event itself.
    // v2.3: bot_direct exchange conversations too — they only surface through
    // the delegation pill's detail view (its own dialog session); the startup
    // list is already filtered core-side, this keeps the event path out.
    // 跨实例委派的隐藏会话（remote_delegation）同样不进左栏（core 列表已排除，
    // 事件路径同步过滤）。
    if (
      conversation.type === 'card' ||
      conversation.type === 'bot_direct' ||
      conversation.type === 'remote_delegation'
    ) {
      return false;
    }
    const index = this.conversations.findIndex((c) => c.id === conversation.id);
    const unread = mergeUnreadCount(conversation, this.conversations[index]);
    // A conversation first seen through an event without a count (D75: seq
    // math would count private task rows): ask the server for its count.
    if (unread.refetch) void this.#refreshUnread(conversation.id);
    const existingRow = this.conversations[index];
    const merged: ConversationView = {
      ...conversation,
      // Conversation events can omit preview metadata; keep the row's known
      // preview rather than regressing to "no preview" on every update.
      lastPreviewSeq: conversation.lastPreviewSeq ?? existingRow?.lastPreviewSeq,
      ...(conversation.lastMessageText === undefined && existingRow?.lastMessageText !== undefined
        ? { lastMessageText: existingRow.lastMessageText }
        : {}),
      unreadCount: unread.count,
      runningBotIds:
        this.runningByConversation[conversation.id] ?? conversation.runningBotIds ?? [],
    };
    // 已归档（已从对话列表移除）的会话不进左栏；数据全留，通讯录里可恢复。
    if (isArchivedConversation(conversation)) {
      this.conversations = this.conversations.filter((c) => c.id !== conversation.id);
      if (this.main.view?.conversation.id === conversation.id) this.close();
      return true;
    }
    // 已删除 Bot 的直聊不回左栏（bot.deleted 时已移除条目）；仅当它正被打开
    // （如记忆证据跳转）时同步当前会话视图。
    if (merged.type === 'direct' && (merged.bot == null || merged.bot.status === 'deleted')) {
      const view = this.main.view;
      if (view?.conversation.id === merged.id) {
        view.conversation = {
          ...merged,
          bot: merged.bot ?? view.conversation.bot,
        };
      }
      return true;
    }
    if (index >= 0) {
      const existing = this.conversations[index]!;
      this.conversations[index] = {
        ...merged,
        bot: conversation.bot ?? existing.bot,
        memberPreviews: conversation.memberPreviews ?? existing.memberPreviews,
      };
      this.conversations = [...this.conversations];
    } else {
      this.conversations = [merged, ...this.conversations];
    }
    const view = this.main.view;
    if (view?.conversation.id === conversation.id) {
      view.conversation = {
        ...merged,
        bot: conversation.bot ?? view.conversation.bot,
        memberPreviews: conversation.memberPreviews ?? view.conversation.memberPreviews,
      };
    }
    return true;
  }

  /**
   * 事件负载缺 `bot`（未经视图化的推送）时先查通讯录补齐；通讯录也没有就回源
   * conversations.get——否则活跃 Bot 的新单聊会被当作已删除而不进左栏
   * （D70 管家建团队后左栏只剩管家，刷新才出现）。显式 null 原样交给
   * #upsertConversation 按已删除处理，不回源，避免循环。
   */
  #withDirectBot(conversation: Conversation): Conversation {
    if (conversation.bot !== undefined) return conversation;
    const resolved = resolveConversationBot(conversation, contacts.bots);
    if (resolved.refetch) void this.#refetchConversation(conversation.id);
    return resolved.conversation;
  }

  async #refetchConversation(conversationId: string): Promise<void> {
    try {
      const result = (await core.call('conversations.get', { id: conversationId })) as {
        conversation: ConversationView | null;
      };
      if (result.conversation && result.conversation.bot !== undefined) {
        this.#upsertConversation(result.conversation);
      }
    } catch (error) {
      console.warn('[kepcup] conversation refetch failed', { conversationId, error });
    }
  }

  async #refreshUnread(conversationId: string): Promise<void> {
    try {
      const result = (await core.call('conversations.get', { id: conversationId })) as {
        conversation: ConversationView | null;
      };
      const count = result.conversation?.unreadCount;
      if (count === undefined) return;
      this.conversations = this.conversations.map((c) =>
        c.id === conversationId ? { ...c, unreadCount: count } : c,
      );
    } catch {
      // Keeps the provisional count.
    }
  }

  /** Sidebar running markers. The open session owns activeRuns and failedRun. */
  #applyRunning(run: Run): void {
    if (run.conversationId === null) return;
    // D153: a background transaction is silent — it must neither light the
    // sidebar dot nor (on its terminal event) clear a foreground bot's marker.
    if (run.background === true) return;
    const current = this.runningByConversation[run.conversationId] ?? [];
    let running = [...current];
    if (isActive(run.status) && run.botId && !running.includes(run.botId)) {
      running = [...running, run.botId];
    } else if (!isActive(run.status) && run.botId && this.#isLastRunOfBot(run)) {
      running = running.filter((id) => id !== run.botId);
    }
    this.runningByConversation[run.conversationId] = running;
    this.conversations = this.conversations.map((conversation) =>
      conversation.id === run.conversationId
        ? { ...conversation, runningBotIds: running }
        : conversation,
    );
  }

  #applyBotToList(bot: Bot): void {
    this.conversations = this.conversations.map((conversation) => {
      const withBot = conversation.bot?.id === bot.id ? { ...conversation, bot } : conversation;
      if (!withBot.memberPreviews?.some((member) => member.id === bot.id)) return withBot;
      return { ...withBot, memberPreviews: withUpdatedBot(withBot.memberPreviews, bot) };
    });
  }

  /** Only clears the running marker when no other active run of this bot remains. */
  #isLastRunOfBot(run: Run): boolean {
    const view = this.main.view;
    if (!view) return true;
    for (const active of view.activeRuns) {
      if (active.run.id !== run.id && active.run.botId === run.botId) return false;
    }
    return true;
  }
}

function isActive(status: Run['status']): boolean {
  return (
    status === 'queued' ||
    status === 'running' ||
    status === 'waiting_approval' ||
    status === 'waiting_lease'
  );
}

function errorCode(error: unknown): string | undefined {
  return (error as { code?: string } | undefined)?.code;
}

export const chat = new ChatState();
