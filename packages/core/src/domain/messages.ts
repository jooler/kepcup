import {
  AppError,
  EPHEMERAL_APPROVAL_CARD_TYPES,
  INTERNAL_SYSTEM_EVENTS,
  isEphemeralApprovalCardType,
  messagePreviewText,
  TERMINAL_TASK_EVENT_PHASES,
  newId,
  taskEventContentSchema,
  type AppUiCard,
  type Message,
  type MessageArtifact,
  type MessageKind,
  type MessageStatus,
  type RunStatus,
  type ScheduleOfferContent,
  type HandoverEventContent,
  type SettingCardContent,
  type SettingCardResolved,
  type ScheduleReceiptSnapshot,
  type TaskEventContent,
  type TaskEventPhase,
  type AskUserField,
  type AskUserMode,
  type CollabClientRef,
  type ConversationCompaction,
  PRESENT_DATA_SCHEMAS,
  PRESENT_REPORTS_DEFAULT_LIMIT,
  PRESENT_REPORTS_MAX_LIMIT,
  presentCardSchema,
  type PresentCard,
  type PresentReportPayload,
  type WidgetCard,
} from '@kepcup/shared';
import { segmentForFts, segmentTerms } from '../infra/text-segment.js';
import type { Database, SqlDialect } from '../data/types.js';
import type { DatabaseIndexFactory, SearchIndex } from '../data/search.js';
import { resolveSearchIndex } from '../data/search-index.js';
import {
  emptyBotTextExcludeFilter,
  forwardedResultExcludeFilter,
  userVisibleFilter,
  viewerFilter,
} from '../data/message-search-filters.js';
import type { Clock } from '../infra/clock.js';
import { sqlJsonFlag, sqlJsonText, sqlMax, sqlStrPos, sqlTrimAsciiWhitespace } from './dialect.js';
import { isUniqueViolation } from '../data/sql-errors.js';

interface MessageRow {
  id: string;
  conversation_id: string;
  seq: number;
  sender_type: 'user' | 'bot' | 'system';
  sender_bot_id: string | null;
  kind: MessageKind;
  content_json: string;
  reply_to: string | null;
  mentions_json: string;
  batch_id: string | null;
  run_id: string | null;
  status: MessageStatus;
  edited_at: number | null;
  created_at: number;
  owner_bot_id: string | null;
  task_id: string | null;
  sender_principal_id: string | null;
  sender_name: string | null;
  updated_at: number | null;
}

export interface AppendMessageInput {
  /**
   * 调用方预生成的消息 id（乐观发送：渲染层生成 `msg_` + ULID，发送 RPC 用
   * 同一个 id 落库以便对账 `message.created`）。缺省由 core 生成。
   */
  id?: string | undefined;
  conversationId: string;
  /**
   * Bot-generated attachments (already uploaded, unbound) to attach to the new
   * message **in the same transaction** as the insert: either the message and
   * its attachments both land, or neither does (no attachment-less shell
   * message when binding fails). Each id must exist; otherwise the whole
   * append rolls back with INVALID_INPUT.
   */
  attachmentIds?: readonly string[] | undefined;
  senderType: 'user' | 'bot' | 'system';
  senderBotId?: string | null;
  kind: MessageKind;
  text?: string | undefined;
  /** text messages only: setup-interview answer (hidden bubble in the UI). */
  setupAnswer?: boolean | undefined;
  /** text messages only: conversation-question answer (hidden bubble in the UI). */
  questionAnswer?: boolean | undefined;
  /**
   * text messages only (62.06 / 62.04 §3): sent on behalf of the principal by
   * their local avatar bot over the principal's own connection — content
   * records `origin: 'avatar'` + the avatar bot's display name. `origin`
   * without an `avatar` object is valid (the bare badge-less marker); the
   * schema and pass-through land with the messages.send seam and the write
   * path is dormant until then.
   */
  origin?: 'avatar' | undefined;
  avatar?: { botName: string } | undefined;
  /**
   * text messages only (53 号修订 v2 V2-1 / v3): produced in voice-conversation
   * mode — content records `origin: 'voice'`. 用户消息 = 正文即语音转写、音频附件
   * 仅为原始录音存档；Bot 消息 = 语音对话轮的可朗读回复（UI 渲染语音气泡、客户端
   * 自动播报）。任务消息用 taskOrigin，不会走这里。
   */
  voiceMode?: boolean | undefined;
  /**
   * text messages only (D71 v2 / D113): A's message in a `bot_direct` exchange
   * conversation — `origin: 'delegation'` + the delegation row + A's id.
   * `update: true` (D114) marks a follow-up supplement to an in-flight
   * delegation (the delegation host delivers pending ones to B).
   */
  delegation?: { delegationId: string; delegatedBy: string; update?: boolean } | undefined;
  /**
   * text messages only (D157): a free-form bot-to-bot message (`message_bot`)
   * in the persistent pair conversation — marks the wake as `bot_chat`.
   */
  botChat?: boolean | undefined;
  /**
   * text messages only (D157 follow-up): where the sender was when it invoked
   * `message_bot` — the origin conversation (user chat) and the message that
   * triggered that turn. The receiver's reply is delivered back there as a
   * `bot_reply` event instead of only waking in the pair chat.
   */
  botChatOrigin?: { conversationId: string; messageId?: string | null } | undefined;
  /**
   * text messages only (D149): another bot relays a user instruction into this
   * chat — `origin: 'relay'` + the sending bot's id / name snapshot (and the
   * sending run id for host-side rate limiting and dedupe).
   */
  relay?: { fromBotId: string; fromBotName: string; fromRunId?: string } | undefined;
  /**
   * text messages only (D75): a visible message attributed to a task —
   * `origin: 'task'` + the task's run id (rendered as 「你（任务 t_x）」).
   * `interim: true` marks auto-delivered progress (UI only; not model context).
   */
  taskOrigin?: { taskId: string; interim?: boolean } | undefined;
  /** text messages only (D87 P4 L3): a user message sent from a widget card (confirmed). */
  widgetOrigin?: { widgetId: string; version: number } | undefined;
  /** 多客户端协作（D121）：发这条用户消息的客户端；纯展示元数据。 */
  client?: CollabClientRef | undefined;
  /**
   * task_event messages only (D75 §2.4.1): the entry payload; required for
   * kind 'task_event'. Prefer `appendTaskEvent` (idempotent terminal phases).
   */
  taskEvent?: TaskEventContent | undefined;
  /**
   * Private-row owner (D75 §2.4.2): only this bot sees the row; null/omitted =
   * shared with the conversation. Used for task_event only.
   */
  ownerBotId?: string | null | undefined;
  /** task_id column (task_event only); defaults to `taskEvent.taskId`. */
  taskId?: string | null | undefined;
  event?: string | undefined;
  /**
   * system_event extras：协作暂停卡指向的回合（episode_paused，D92 T1a），
   * 界面上的继续 / 停止按它调用 episodes.resume / episodes.stop。
   */
  episodeId?: string | undefined;
  /** system_event extras: clickable bot candidates / related batch (P05). */
  botIds?: string[] | undefined;
  /**
   * Bot-internal affair (wiki ingest, env install, skill import, schedule
   * trigger — INTERNAL_SYSTEM_EVENTS): the row still feeds the bot's context
   * and triggers, but user-visible read paths filter it out.
   */
  internal?: boolean | undefined;
  relatedBatchId?: string | undefined;
  /** system_event extras: setup-question candidate answers (bot_setup_question). */
  options?: string[] | undefined;
  /** system_event extras: the bot whose task asks (task_question, D75 审查 H1). */
  taskBotId?: string | undefined;
  /** system_event extras: the bot asking a conversation question (conversation_question). */
  questionBotId?: string | undefined;
  /** system_event extras (task_question, D87 P4 L2): multi / form question cards. */
  questionMode?: AskUserMode | undefined;
  questionFields?: AskUserField[] | undefined;
  /** system_event extras: butler route card target (route_suggestion, D70). */
  route?:
    | {
        kind: 'bot' | 'project' | 'delegate';
        botId?: string | undefined;
        conversationId?: string | undefined;
        task?: string | undefined;
      }
    | undefined;
  /** system_event extras: schedule receipt snapshot (schedule_created, D80). */
  schedule?: ScheduleReceiptSnapshot | undefined;
  /** system_event extras: schedule offer card (schedule_offer, D80). */
  offer?: ScheduleOfferContent | undefined;
  /** system_event extras: asset handover notes (bot_handover / bot_handed_over, D88). */
  handover?: HandoverEventContent | undefined;
  /** system_event extras: 对话内设置卡（setting_card，含回执卡）。 */
  setting?: SettingCardContent | undefined;
  /** system_event extras: 设置卡落定后唤醒 Bot 的内部事件（setting_card_resolved）的结构化部分。 */
  settingResolved?: SettingCardResolved | undefined;
  /**
   * text messages only (D80): sent by a scheduled turn — the schedule and its
   * title snapshot (「⏰ 标题」 tag under the bubble).
   */
  scheduleSource?: { scheduleId: string; scheduleTitle: string } | undefined;
  /**
   * text messages only (D90): a user message the workbench dispatched on the user's behalf —
   * `origin: 'workbench'` + the todo and its run (rendered as a dispatch card).
   */
  workbench?:
    | {
        todoId: string;
        todoRunId: string;
        viaButler?: boolean | undefined;
        butlerDrafted?: boolean | undefined;
        /** A text update of an in-flight dispatch (`todoUpdate: true`), not a dispatch. */
        update?: boolean | undefined;
      }
    | undefined;
  /**
   * text messages only (D90 §4.5): a reply of a turn that belongs to a dispatched todo — the
   * todo, its run and a title snapshot (「📋 标题」 tag under the bubble).
   */
  todoSource?: { todoId: string; todoRunId: string; todoTitle: string } | undefined;
  /** Card messages only: the approval the card belongs to. */
  cardType?: string | undefined;
  /**
   * Card messages only: issuer snapshot written into `content.ownerBotId`
   * (task / watch / trigger / delegation / approval cards).
   */
  cardOwnerBotId?: string | undefined;
  approvalId?: string | undefined;
  /**
   * Mid-turn permission cards only: keep a folded transcript record (auto-decided,
   * egress or taint-flagged; shared `isApprovalRecordCard`).
   */
  cardRecord?: boolean | undefined;
  /** Run-changes cards only: the run whose changes the card summarizes. */
  cardRunId?: string | undefined;
  /** Delegation cards only (D71): the delegation the card renders. */
  cardDelegationId?: string | undefined;
  /** MCP Apps cards only (D73 P3, cardType `mcp_app`): the descriptor (no HTML, no tokens). */
  cardAppUi?: AppUiCard | undefined;
  /** Bot 自制交互组件卡片（D81，cardType `bot_widget`）：描述符（不含 HTML）。 */
  cardWidget?: WidgetCard | undefined;
  /** 声明式展示卡（D87 P4 L1，cardType `present`）。 */
  cardPresent?: PresentCard | undefined;
  /** Watch cards only (W7, cardType `watch`). */
  cardWatch?:
    | {
        watchId: string;
        watchEvent: 'created' | 'alert';
        watchSeq?: number | undefined;
        watchKey?: string | undefined;
        watchSummary?: string | undefined;
      }
    | undefined;
  /** Trigger cards only (D146, cardType `trigger`): the trigger and the moment. */
  cardTrigger?:
    | {
        triggerId: string;
        triggerEvent: 'created' | 'fired' | 'status';
      }
    | undefined;
  /** Mail cards only (D84, cardType `mail`). */
  cardMail?:
    | {
        mailEvent: 'arrived';
        mailAccountId: string;
        mailKey: string;
        mailUid?: number | undefined;
        mailFrom?: string | undefined;
        mailSubject?: string | undefined;
        mailDate?: string | undefined;
        mailSummary?: string | undefined;
      }
    | undefined;
  /** IM cards only (D109, cardType `im`, 54 号文档 §5). */
  cardIm?:
    | {
        imEvent: 'arrived';
        imAccountId: string;
        imKey: string;
        imChannel?: string | undefined;
        imFrom?: string | undefined;
        imSummary?: string | undefined;
      }
    | undefined;
  replyTo?: string | null;
  mentions?: string[];
  batchId?: string | null;
  runId?: string | null;
  /**
   * text messages only (D94)：这条消息来自 macOS Share Extension 的系统分享，
   * 值是分享批次 id（`shr_`）。带这个标记的消息，其附件在上下文里额外带
   * 当前查看 Bot 的 workspace 副本路径（按 Bot 物化，不落 DB、不进消息正文）。
   */
  shareIntakeId?: string | undefined;
  /**
   * text messages only: local files the bot created / modified in this reply.
   * Carried in the message content so the UI can render file cards after a
   * reload; the bytes are read on demand through `files.preview`.
   */
  artifacts?: MessageArtifact[] | undefined;
  /**
   * 62.11 C4: the human principal sending this user message (from the caller
   * context), snapshotted on the row. Null / omitted = single-user status quo
   * (column stays NULL).
   */
  senderPrincipalId?: string | null | undefined;
  /**
   * 62.11 C4: display-name snapshot of the sending principal (D18 / D19 —
   * names stay readable after the principal is disabled or removed).
   * `senderPrincipalId` without a name is fine; a name without an id is not
   * persisted (the column pairs with the principal).
   */
  senderName?: string | null | undefined;
  /** Overrides the creation time (defaults to the clock). */
  at?: number | undefined;
}

/**
 * 状态类邮件 / 监看卡已改为 `app.notice`，schema 只保留有效信息卡。库里的旧行
 * （`mailEvent` 为 error / paused，`watchEvent` 为 paused）原样读出会让
 * `messages.list` 整页校验失败、对话打不开。读出时改写成一条系统提示，不改库。
 */
function legacyStatusNotice(content: unknown): { event: string; text: string } | null {
  if (content === null || typeof content !== 'object') return null;
  const card = content as {
    cardType?: unknown;
    mailEvent?: unknown;
    mailSummary?: unknown;
    watchEvent?: unknown;
    watchSummary?: unknown;
  };
  if (card.cardType === 'mail' && (card.mailEvent === 'error' || card.mailEvent === 'paused')) {
    const summary = typeof card.mailSummary === 'string' ? card.mailSummary.trim() : '';
    return {
      event: 'mail_status',
      text: summary || (card.mailEvent === 'paused' ? '新邮件提醒已暂停' : '邮箱连接失败'),
    };
  }
  if (card.cardType === 'watch' && card.watchEvent === 'paused') {
    const summary = typeof card.watchSummary === 'string' ? card.watchSummary.trim() : '';
    return { event: 'watch_status', text: summary || '监看已暂停' };
  }
  return null;
}

export function messageRowToMessage(row: MessageRow): Message {
  const stored = JSON.parse(row.content_json) as Message['content'];
  const notice = legacyStatusNotice(stored);
  const content = notice ?? stored;
  return {
    id: row.id,
    conversationId: row.conversation_id,
    seq: row.seq,
    senderType: row.sender_type,
    senderBotId: row.sender_bot_id,
    kind: notice !== null ? 'system_event' : row.kind,
    content,
    replyTo: row.reply_to,
    mentions: JSON.parse(row.mentions_json) as string[],
    batchId: row.batch_id,
    runId: row.run_id,
    status: row.status,
    editedAt: row.edited_at,
    createdAt: row.created_at,
    attachments: [],
    ownerBotId: row.owner_bot_id,
    taskId: row.task_id,
    // 62.11 C4 / C6: omitted when null so dormant message payloads stay
    // byte-identical (schema fields are nullable-optional).
    ...(row.sender_principal_id !== null ? { senderPrincipalId: row.sender_principal_id } : {}),
    ...(row.sender_name !== null ? { senderName: row.sender_name } : {}),
    ...(row.updated_at !== null ? { updatedAt: row.updated_at } : {}),
  };
}

interface CompactionRow {
  id: string;
  conversation_id: string;
  seq: number;
  summary: string;
  start_seq: number;
  end_seq: number;
  start_message_id: string | null;
  end_message_id: string | null;
  rounds: number;
  token_estimate: number;
  provider: string | null;
  model: string | null;
  run_id: string | null;
  status: 'ok' | 'partial';
  created_at: number;
}

export function compactionRowToCompaction(row: CompactionRow): ConversationCompaction {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    seq: row.seq,
    summary: row.summary,
    startSeq: row.start_seq,
    endSeq: row.end_seq,
    startMessageId: row.start_message_id,
    endMessageId: row.end_message_id,
    rounds: row.rounds,
    tokenEstimate: row.token_estimate,
    provider: row.provider,
    model: row.model,
    runId: row.run_id,
    status: row.status,
    createdAt: row.created_at,
  };
}

/** Input of `MessagesService.setCompaction` (D151 P0). */
export interface SetCompactionInput {
  conversationId: string;
  /** 对话内压缩序号（从 1 递增；重复 seq 由唯一索引拒绝）。 */
  seq: number;
  /** 重新汇总后的完整滚动摘要（覆盖 `[1, endSeq]`）。 */
  summary: string;
  startSeq: number;
  /** 本次压缩的覆盖终点，同时成为新的 `conversations.summary_upto_seq`。 */
  endSeq: number;
  startMessageId: string | null;
  endMessageId: string | null;
  rounds: number;
  tokenEstimate: number;
  provider: string | null;
  model: string | null;
  runId: string | null;
  /** 只落 `ok` / `partial`；失败不落库、不推进标记位。 */
  status: 'ok' | 'partial';
}

/** Input of `MessagesService.appendTaskEvent` (D75 §2.4.1). */
export interface AppendTaskEventInput {
  conversationId: string;
  ownerBotId: string;
  taskId: string;
  phase: TaskEventPhase;
  text: string;
  sourceMessageIds?: string[] | undefined;
  status?: RunStatus | undefined;
  error?: string | undefined;
  /** W3: machine-readable failure reason (e.g. `permission_revoked`). */
  errorReason?: string | undefined;
  delivery?: 'delivered' | 'queued' | undefined;
  questionMessageId?: string | undefined;
  title?: string | undefined;
  writes?: boolean | undefined;
  continuesTaskId?: string | undefined;
  /** D91: brief — the external capability ids the task declared. */
  capabilities?: string[] | undefined;
  /** D123: peer_message — the sending task's id / title. */
  fromTaskId?: string | undefined;
  fromTitle?: string | undefined;
  /** Terminal entries: files the task created / modified. */
  artifacts?: MessageArtifact[] | undefined;
  /** Terminal entries: file names the task already sent into the conversation as attachments. */
  shownAttachments?: string[] | undefined;
  /** Terminal entries (P0-A): provenance metadata rendered as `<task_origin>`. */
  chainRootId?: string | undefined;
  originRunId?: string | undefined;
  originSourceText?: string | undefined;
  originRunDigest?: string | undefined;
  /** Overrides the creation time (defaults to the clock). */
  at?: number | undefined;
}

const TERMINAL_PHASES_SQL = [...TERMINAL_TASK_EVENT_PHASES].map((p) => `'${p}'`).join(', ');

/**
 * Bot 上下文排除：中途权限卡（含 record 折叠记录）只是当前会话界面的内存态
 * 提示，从不属于进入模型的对话内容——读取路径与旧版本留下的存量行都不受影响。
 */
function ephemeralCardExcludeFilter(
  dialect: SqlDialect,
  alias = '',
): { sql: string; params: string[] } {
  const ephemeralCards = [...EPHEMERAL_APPROVAL_CARD_TYPES];
  const cardType = sqlJsonText(dialect, `${alias}content_json`, '$.cardType');
  return {
    sql: `not (${alias}kind = 'card' and coalesce(${cardType}, '') in (${ephemeralCards.map(() => '?').join(', ')}))`,
    params: [...ephemeralCards],
  };
}

/** 连接多个行过滤：SQL 顺序与 params 顺序保持一致。 */
function composeFilter(...parts: Array<{ sql: string; params: string[] }>): {
  sql: string;
  params: string[];
} {
  return {
    sql: parts.map((p) => `(${p.sql})`).join(' and '),
    params: parts.flatMap((p) => p.params),
  };
}

/**
 * `countSystemEvents` / `systemEventSeq` 的事件匹配条件与对应参数。
 *
 * SQLite 保留历史上的整文档子串匹配（`instr(content_json, ?) > 0`，needle
 * 形如 `"event":"x"`）：`messages.append` 写入的是紧凑 JSON，SQLite 的
 * `json_set` 也保持紧凑，所以对该方言安全。
 *
 * PostgreSQL 不能沿用子串匹配：`jsonb_set` 会把回写后的 `content_json`
 * 规范化为 `"event": "x"`（冒号后带空格），任何经 JSON 回写过的卡都会漏
 * 匹配。这里按 JSON 成员等值比较（`#>> '{event}' = ?`），语义同样精确到
 * 该事件名，且不受文本格式影响。
 */
function systemEventFilter(dialect: SqlDialect, event: string): { sql: string; needle: string } {
  return dialect === 'postgres'
    ? { sql: `${sqlJsonText(dialect, 'content_json', '$.event')} = ?`, needle: event }
    : { sql: `${sqlStrPos(dialect, 'content_json', '?')} > 0`, needle: `"event":"${event}"` };
}

/**
 * 用户可见性（docs/design/01-conversation.md 消息原则）：Bot 的内部事务——
 * wiki 入库、环境安装、技能导入、调度触发、凭据处理——不是对话内容。带
 * `internal` 标记或属于 INTERNAL_SYSTEM_EVENTS（历史存量行没有标记）的
 * system_event 只进 Bot 的上下文与触发，不进用户可见的消息流；其余消息
 * （用户/Bot 发言、移交进度卡、访谈卡、项目组认领提示、执行中断等）都可见。
 * 中途权限弹窗（访问、命令、MCP 等）只在输入区上方弹出，不进用户可见流；
 * 自动决定 / 外发 / 污点相关的折叠记录也是只发到当前会话的内存态提示
 * （从不落库），全部排除。技能导入、环境安装、移交等卡片留在对话里，
 * 失败与进度靠折叠记录。
 */
export function isVisibleToUser(message: Message): boolean {
  // D75 §2.4.3: task_event rows and bot-owned private rows never reach the user.
  if (message.kind === 'task_event' || (message.ownerBotId ?? null) !== null) return false;
  // Task interim progress is a single status overlay — not a chat bubble.
  if (message.kind === 'text') {
    const content = message.content as { interim?: unknown };
    if (content.interim === true) return false;
  }
  if (message.kind === 'card') {
    const content = message.content as { cardType?: unknown };
    if (typeof content.cardType === 'string' && isEphemeralApprovalCardType(content.cardType)) {
      return false;
    }
  }
  if (message.senderType !== 'system' || message.kind !== 'system_event') return true;
  const content = message.content as { internal?: boolean; event?: string };
  if (content.internal === true) return false;
  return !INTERNAL_SYSTEM_EVENTS.has(content.event ?? '');
}

export interface MessagesServiceHooks {
  /**
   * 一条新的可见消息把已归档（从对话列表移除）的会话自动恢复进列表后调用。
   * 调用方据此补发 `conversation.updated`，让左栏无需刷新即重新出现该条目。
   */
  onConversationRestored?: (conversationId: string) => void;
}

/**
 * 这条新消息是否应当把已归档会话自动恢复进左栏：只认联系人（Bot）发来的
 * 用户可见消息（非私有 / 非中途权限卡 / 非任务中间进度 / 非空文本），并且
 * 不是已退役的改动摘要卡。系统来源（邮件 / watch / 触发器 / 任务回执等后台
 * 卡片）、用户自己的消息，以及系统事件 / 私有 task_event 都不触发恢复——
 * 归档的降噪保证仍然成立。
 */
function restoresArchivedConversation(
  input: AppendMessageInput,
  ownerBotId: string | null,
): boolean {
  if (ownerBotId !== null) return false;
  if (input.senderType === 'system' || input.senderType === 'user') return false;
  if (input.kind === 'text') {
    if (input.taskOrigin?.interim === true) return false;
    const text = (input.text ?? '').trim();
    return text.length > 0 || (input.attachmentIds?.length ?? 0) > 0;
  }
  if (input.kind === 'card') {
    const cardType = input.cardType ?? '';
    return cardType !== 'run_changes' && !isEphemeralApprovalCardType(cardType);
  }
  return false;
}

/**
 * Message storage. `seq` is monotonic per conversation (assigned inside the
 * insert transaction); every text write keeps the search index in sync
 * (`SearchIndex`: SQLite FTS5, PostgreSQL `messages_search`; a dialect without
 * an index skips the index writes instead of failing).
 */
export class MessagesService {
  readonly #search: SearchIndex;
  readonly #hooks: MessagesServiceHooks | undefined;

  constructor(
    private readonly db: Database,
    private readonly clock: Clock,
    indexes?: DatabaseIndexFactory,
    hooks?: MessagesServiceHooks,
  ) {
    this.#search = resolveSearchIndex(db, indexes);
    this.#hooks = hooks;
  }

  /**
   * Joined a caller's transaction (through `db`), the insert runs as a
   * savepoint of it and commits or rolls back with it.
   *
   * @param db Handle to run on; pass the transaction's tx to join it.
   */
  async append(input: AppendMessageInput, db: Database = this.db): Promise<Message> {
    const now = input.at ?? this.clock.now();
    const id = input.id ?? newId('msg');
    if (input.kind === 'task_event' && input.taskEvent === undefined) {
      throw new AppError('INVALID_INPUT', 'task_event messages require a taskEvent payload');
    }
    const ownerBotId = input.ownerBotId ?? null;
    const taskId = input.taskId ?? input.taskEvent?.taskId ?? null;
    const contentJson =
      input.kind === 'task_event'
        ? JSON.stringify(taskEventContentSchema.parse(input.taskEvent))
        : input.kind === 'text'
          ? JSON.stringify({
              text: input.text ?? '',
              ...(input.setupAnswer ? { setupAnswer: true } : {}),
              ...(input.questionAnswer ? { questionAnswer: true } : {}),
              ...(input.voiceMode === true ? { origin: 'voice' } : {}),
              ...(input.origin === 'avatar' || input.avatar !== undefined
                ? {
                    origin: 'avatar',
                    ...(input.avatar !== undefined ? { avatar: input.avatar } : {}),
                  }
                : {}),
              ...(input.relay !== undefined
                ? {
                    origin: 'relay',
                    relay: input.relay,
                  }
                : {}),
              ...(input.delegation !== undefined
                ? {
                    origin: 'delegation',
                    delegationId: input.delegation.delegationId,
                    delegatedBy: input.delegation.delegatedBy,
                    ...(input.delegation.update === true ? { delegationUpdate: true } : {}),
                  }
                : {}),
              ...(input.botChat === true ? { botChat: true } : {}),
              ...(input.botChatOrigin !== undefined
                ? {
                    botChatOrigin: {
                      conversationId: input.botChatOrigin.conversationId,
                      messageId: input.botChatOrigin.messageId ?? null,
                    },
                  }
                : {}),
              ...(input.taskOrigin !== undefined
                ? {
                    origin: 'task',
                    taskId: input.taskOrigin.taskId,
                    ...(input.taskOrigin.interim === true ? { interim: true } : {}),
                  }
                : {}),
              ...(input.widgetOrigin !== undefined
                ? {
                    origin: 'widget',
                    widgetId: input.widgetOrigin.widgetId,
                    widgetVersion: input.widgetOrigin.version,
                  }
                : {}),
              ...(input.workbench !== undefined
                ? {
                    origin: 'workbench',
                    todoId: input.workbench.todoId,
                    todoRunId: input.workbench.todoRunId,
                    ...(input.workbench.viaButler === true ? { viaButler: true } : {}),
                    ...(input.workbench.butlerDrafted === true ? { butlerDrafted: true } : {}),
                    ...(input.workbench.update === true ? { todoUpdate: true } : {}),
                  }
                : {}),
              ...(input.scheduleSource !== undefined
                ? {
                    scheduleId: input.scheduleSource.scheduleId,
                    scheduleTitle: input.scheduleSource.scheduleTitle,
                  }
                : {}),
              ...(input.todoSource !== undefined
                ? {
                    todoId: input.todoSource.todoId,
                    todoRunId: input.todoSource.todoRunId,
                    todoTitle: input.todoSource.todoTitle,
                  }
                : {}),
              ...(input.shareIntakeId !== undefined ? { shareIntakeId: input.shareIntakeId } : {}),
              ...(input.client !== undefined ? { client: input.client } : {}),
              ...(input.artifacts !== undefined && input.artifacts.length > 0
                ? { artifacts: input.artifacts }
                : {}),
            })
          : input.kind === 'card'
            ? JSON.stringify({
                cardType: input.cardType ?? '',
                ...(input.cardOwnerBotId !== undefined ? { ownerBotId: input.cardOwnerBotId } : {}),
                approvalId: input.approvalId ?? '',
                ...(input.cardRecord === true ? { record: true } : {}),
                ...(input.cardRunId !== undefined ? { runId: input.cardRunId } : {}),
                ...(input.cardDelegationId !== undefined
                  ? { delegationId: input.cardDelegationId }
                  : {}),
                ...(input.cardAppUi !== undefined ? { appUi: input.cardAppUi } : {}),
                ...(input.cardWidget !== undefined ? { widget: input.cardWidget } : {}),
                ...(input.cardPresent !== undefined ? { present: input.cardPresent } : {}),
                ...(input.cardWatch !== undefined
                  ? {
                      watchId: input.cardWatch.watchId,
                      watchEvent: input.cardWatch.watchEvent,
                      ...(input.cardWatch.watchSeq !== undefined
                        ? { watchSeq: input.cardWatch.watchSeq }
                        : {}),
                      ...(input.cardWatch.watchKey !== undefined
                        ? { watchKey: input.cardWatch.watchKey }
                        : {}),
                      ...(input.cardWatch.watchSummary !== undefined
                        ? { watchSummary: input.cardWatch.watchSummary }
                        : {}),
                    }
                  : {}),
                ...(input.cardTrigger !== undefined
                  ? {
                      triggerId: input.cardTrigger.triggerId,
                      triggerEvent: input.cardTrigger.triggerEvent,
                    }
                  : {}),
                ...(input.cardMail !== undefined
                  ? {
                      mailAccountId: input.cardMail.mailAccountId,
                      mailEvent: input.cardMail.mailEvent,
                      mailKey: input.cardMail.mailKey,
                      ...(input.cardMail.mailUid !== undefined
                        ? { mailUid: input.cardMail.mailUid }
                        : {}),
                      ...(input.cardMail.mailFrom !== undefined
                        ? { mailFrom: input.cardMail.mailFrom }
                        : {}),
                      ...(input.cardMail.mailSubject !== undefined
                        ? { mailSubject: input.cardMail.mailSubject }
                        : {}),
                      ...(input.cardMail.mailDate !== undefined
                        ? { mailDate: input.cardMail.mailDate }
                        : {}),
                      ...(input.cardMail.mailSummary !== undefined
                        ? { mailSummary: input.cardMail.mailSummary }
                        : {}),
                    }
                  : {}),
                ...(input.cardIm !== undefined
                  ? {
                      imAccountId: input.cardIm.imAccountId,
                      imEvent: input.cardIm.imEvent,
                      imKey: input.cardIm.imKey,
                      ...(input.cardIm.imChannel !== undefined
                        ? { imChannel: input.cardIm.imChannel }
                        : {}),
                      ...(input.cardIm.imFrom !== undefined ? { imFrom: input.cardIm.imFrom } : {}),
                      ...(input.cardIm.imSummary !== undefined
                        ? { imSummary: input.cardIm.imSummary }
                        : {}),
                    }
                  : {}),
              })
            : JSON.stringify({
                event: input.event ?? '',
                text: input.text ?? '',
                ...(input.episodeId !== undefined ? { episodeId: input.episodeId } : {}),
                ...(input.botIds !== undefined ? { botIds: input.botIds } : {}),
                ...(input.internal ? { internal: true } : {}),
                ...(input.relatedBatchId !== undefined ? { batchId: input.relatedBatchId } : {}),
                ...(input.options !== undefined ? { options: input.options } : {}),
                ...(input.questionMode !== undefined && input.questionMode !== 'single'
                  ? { questionMode: input.questionMode }
                  : {}),
                ...(input.questionFields !== undefined
                  ? { questionFields: input.questionFields }
                  : {}),
                ...(input.taskBotId !== undefined ? { taskBotId: input.taskBotId } : {}),
                ...(input.questionBotId !== undefined
                  ? { questionBotId: input.questionBotId }
                  : {}),
                ...(input.route !== undefined ? { route: input.route } : {}),
                ...(input.schedule !== undefined ? { schedule: input.schedule } : {}),
                ...(input.offer !== undefined ? { offer: input.offer } : {}),
                ...(input.handover !== undefined ? { handover: input.handover } : {}),
                ...(input.setting !== undefined ? { setting: input.setting } : {}),
                ...(input.settingResolved !== undefined
                  ? { settingResolved: input.settingResolved }
                  : {}),
              });
    const mentions = input.mentions ?? [];
    const restoresConversation = restoresArchivedConversation(input, ownerBotId);
    let restoredArchived = false;
    const message = await db.transaction(
      async (tx): Promise<Message> => {
        const row = (await tx
          .prepare('select last_seq, archived_at from conversations where id = ?')
          .get(input.conversationId)) as
          { last_seq: number; archived_at: number | null | undefined } | undefined;
        if (!row)
          throw new AppError('NOT_FOUND', `Conversation ${input.conversationId} does not exist`);
        const seq = row.last_seq + 1;
        // 62.11 C4: the sender principal rides on user rows only; a name without
        // an id is not persisted.
        const senderPrincipalId =
          input.senderType === 'user' ? (input.senderPrincipalId ?? null) : null;
        const senderName = senderPrincipalId !== null ? (input.senderName ?? null) : null;
        await tx
          .prepare(
            'insert into messages (id, conversation_id, seq, sender_type, sender_bot_id, kind, content_json, reply_to, mentions_json, batch_id, run_id, status, created_at, owner_bot_id, task_id, sender_principal_id, sender_name) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          )
          .run(
            id,
            input.conversationId,
            seq,
            input.senderType,
            input.senderBotId ?? null,
            input.kind,
            contentJson,
            input.replyTo ?? null,
            JSON.stringify(mentions),
            input.batchId ?? null,
            input.runId ?? null,
            'normal',
            now,
            ownerBotId,
            taskId,
            senderPrincipalId,
            senderName,
          );
        // Mid-turn permission cards are not conversation content: advance seq
        // (the row still feeds the bot) but do not move the user's preview time.
        const bumpsPreview =
          ownerBotId === null &&
          !(input.kind === 'card' && isEphemeralApprovalCardType(input.cardType ?? ''));
        if (bumpsPreview) {
          // 归档（从对话列表移除）的会话收到一条新的可见消息：自动恢复进列表。
          const restoreArchived =
            restoresConversation && row.archived_at !== null && row.archived_at !== undefined;
          if (restoreArchived) restoredArchived = true;
          await tx
            .prepare(
              `update conversations set last_seq = ?, last_message_at = ${sqlMax(tx.dialect, 'coalesce(last_message_at, 0)', '?')}${restoreArchived ? ', archived_at = null' : ''} where id = ?`,
            )
            .run(seq, now, input.conversationId);
        } else {
          // Private rows (D75 §2.4.3) and mid-turn permission cards advance
          // seq but not last_message_at: the user's conversation order must not
          // move for a row the user never sees.
          await tx
            .prepare('update conversations set last_seq = ? where id = ?')
            .run(seq, input.conversationId);
        }
        for (const attachmentId of input.attachmentIds ?? []) {
          const bound = await tx
            .prepare('update attachments set message_id = ? where id = ?')
            .run(id, attachmentId);
          if (bound.changes !== 1) {
            throw new AppError('INVALID_INPUT', `Attachment ${attachmentId} does not exist`);
          }
        }
        // task_event text is indexed too; per-bot filtering of search results
        // joins messages.owner_bot_id at query time (D75 §2.4.3, W1-B).
        const ftsText =
          input.kind === 'text'
            ? (input.text ?? '')
            : input.kind === 'task_event'
              ? (input.taskEvent?.text ?? '')
              : '';
        if (ftsText.length > 0) {
          await this.#search.upsertMessages(
            [
              {
                messageId: id,
                conversationId: input.conversationId,
                segmentedText: segmentForFts(ftsText),
              },
            ],
            tx,
          );
        }
        return {
          id,
          conversationId: input.conversationId,
          seq,
          senderType: input.senderType,
          senderBotId: input.senderBotId ?? null,
          kind: input.kind,
          content: JSON.parse(contentJson) as Message['content'],
          replyTo: input.replyTo ?? null,
          mentions,
          batchId: input.batchId ?? null,
          runId: input.runId ?? null,
          status: 'normal',
          editedAt: null,
          createdAt: now,
          attachments: [],
          ownerBotId,
          taskId,
          ...(senderPrincipalId !== null ? { senderPrincipalId } : {}),
          ...(senderName !== null ? { senderName } : {}),
        };
      },
      { mode: 'immediate' },
    );
    if (restoredArchived) {
      try {
        this.#hooks?.onConversationRestored?.(input.conversationId);
      } catch {
        // 通知失败不影响消息已落库（会话已恢复，下一次列表刷新即出现）。
      }
    }
    if ((input.attachmentIds?.length ?? 0) > 0) {
      message.attachments = await this.attachmentsFor(id, db);
    }
    return message;
  }

  /**
   * 中途权限卡的内存态通知（改自消息原则的修订）：不写 messages /
   * messages_fts，唯一落库动作是推进 `conversations.last_seq`——让这张卡在
   * 当前会话里带着真实 seq 出现在它到达的位置。消息只随 `message.created`
   * 事件到达打开的界面；用户切换对话或重启应用重新加载消息后自然消失，
   * Bot 的读取路径（listForBot / listShared / around）也不包含它。
   * 仅权限弹窗类卡（access / command / MCP / egress …）使用。
   */
  async appendEphemeralCard(input: AppendMessageInput, db: Database = this.db): Promise<Message> {
    if (input.kind !== 'card') {
      throw new AppError('INVALID_INPUT', 'appendEphemeralCard expects a card message');
    }
    const now = input.at ?? this.clock.now();
    const id = newId('msg');
    const content = {
      cardType: input.cardType ?? '',
      ...(input.cardOwnerBotId !== undefined ? { ownerBotId: input.cardOwnerBotId } : {}),
      approvalId: input.approvalId ?? '',
      ...(input.cardRecord === true ? { record: true } : {}),
    } as Message['content'];
    const message = await db.transaction(
      async (tx): Promise<Message> => {
        const row = (await tx
          .prepare('select last_seq from conversations where id = ?')
          .get(input.conversationId)) as { last_seq: number } | undefined;
        if (!row)
          throw new AppError('NOT_FOUND', `Conversation ${input.conversationId} does not exist`);
        const seq = row.last_seq + 1;
        // 只推进 last_seq：内存态卡不移动用户的预览时间。
        await tx
          .prepare('update conversations set last_seq = ? where id = ?')
          .run(seq, input.conversationId);
        return {
          id,
          conversationId: input.conversationId,
          seq,
          senderType: input.senderType,
          senderBotId: input.senderBotId ?? null,
          kind: 'card',
          content,
          replyTo: input.replyTo ?? null,
          mentions: input.mentions ?? [],
          batchId: input.batchId ?? null,
          runId: input.runId ?? null,
          status: 'normal',
          editedAt: null,
          createdAt: now,
          attachments: [],
          ownerBotId: input.ownerBotId ?? null,
          taskId: input.taskId ?? input.taskEvent?.taskId ?? null,
        };
      },
      { mode: 'immediate' },
    );
    return message;
  }

  /**
   * Writes one private task_event entry (D75 §2.4.1, `sender_type='system'`,
   * owned by the task's bot). Terminal phases (result / failure) are
   * idempotent per task (§3.2, unique index messages_task_terminal): a second
   * terminal write does not throw and returns the existing entry with
   * `created: false`.
   *
   * @param db Handle to run on; pass the transaction's tx to join it.
   */
  async appendTaskEvent(
    input: AppendTaskEventInput,
    db: Database = this.db,
  ): Promise<{ message: Message; created: boolean }> {
    const terminal = TERMINAL_TASK_EVENT_PHASES.has(input.phase);
    const taskEvent: TaskEventContent = {
      taskId: input.taskId,
      phase: input.phase,
      text: input.text,
      ...(input.sourceMessageIds !== undefined ? { sourceMessageIds: input.sourceMessageIds } : {}),
      ...(input.status !== undefined ? { status: input.status } : {}),
      ...(input.error !== undefined ? { error: input.error } : {}),
      ...(input.errorReason !== undefined ? { errorReason: input.errorReason } : {}),
      ...(input.delivery !== undefined ? { delivery: input.delivery } : {}),
      ...(input.questionMessageId !== undefined
        ? { questionMessageId: input.questionMessageId }
        : {}),
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(input.writes !== undefined ? { writes: input.writes } : {}),
      ...(input.continuesTaskId !== undefined ? { continuesTaskId: input.continuesTaskId } : {}),
      ...(input.capabilities !== undefined && input.capabilities.length > 0
        ? { capabilities: input.capabilities }
        : {}),
      ...(input.fromTaskId !== undefined ? { fromTaskId: input.fromTaskId } : {}),
      ...(input.fromTitle !== undefined ? { fromTitle: input.fromTitle } : {}),
      ...(input.artifacts !== undefined && input.artifacts.length > 0
        ? { artifacts: input.artifacts }
        : {}),
      ...(input.shownAttachments !== undefined && input.shownAttachments.length > 0
        ? { shownAttachments: input.shownAttachments }
        : {}),
      ...(input.chainRootId !== undefined ? { chainRootId: input.chainRootId } : {}),
      ...(input.originRunId !== undefined ? { originRunId: input.originRunId } : {}),
      ...(input.originSourceText !== undefined ? { originSourceText: input.originSourceText } : {}),
      ...(input.originRunDigest !== undefined ? { originRunDigest: input.originRunDigest } : {}),
    };
    try {
      return await db.transaction(
        async (tx): Promise<{ message: Message; created: boolean }> => {
          if (terminal) {
            const existing = await this.terminalTaskEvent(input.taskId, tx);
            if (existing) return { message: existing, created: false };
          }
          const message = await this.append(
            {
              conversationId: input.conversationId,
              senderType: 'system',
              kind: 'task_event',
              ownerBotId: input.ownerBotId,
              taskId: input.taskId,
              taskEvent,
              at: input.at,
            },
            tx,
          );
          return { message, created: true };
        },
        { mode: 'immediate' },
      );
    } catch (error) {
      // Backstop for a writer outside this transaction (another connection):
      // the unique index still guarantees a single terminal entry.
      if (terminal && isUniqueViolation(error, db.dialect)) {
        const existing = await this.terminalTaskEvent(input.taskId, db);
        if (existing) return { message: existing, created: false };
      }
      throw error;
    }
  }

  /** The task's terminal entry (result / failure), or null (D75 §3.2 recovery). */
  /** @param db Handle to run on; pass the transaction's tx to join it. */
  async terminalTaskEvent(taskId: string, db: Database = this.db): Promise<Message | null> {
    const row = (await db
      .prepare(
        `select * from messages where task_id = ? and kind = 'task_event' and ${sqlJsonText(db.dialect, 'content_json', '$.phase')} in (${TERMINAL_PHASES_SQL}) limit 1`,
      )
      .get(taskId)) as MessageRow | undefined;
    return row ? messageRowToMessage(row) : null;
  }

  /** All task_event entries of one task, in seq order. */
  async taskEvents(taskId: string, db: Database = this.db): Promise<Message[]> {
    const rows = (await db
      .prepare("select * from messages where task_id = ? and kind = 'task_event' order by seq")
      .all(taskId)) as MessageRow[];
    return rows.map(messageRowToMessage);
  }

  /** @param db Handle to run on; pass the transaction's tx to join it. */
  async getById(id: string, db: Database = this.db): Promise<Message | null> {
    const row = (await db.prepare('select * from messages where id = ?').get(id)) as
      MessageRow | undefined;
    if (!row) return null;
    const message = messageRowToMessage(row);
    message.attachments = await this.attachmentsFor(message.id, db);
    return message;
  }

  /**
   * Unanswered conversation question cards of a conversation, latest first.
   * `limit` is normally 2: callers only need to know whether exactly one is
   * open (auto-associate free text) or several (the user must pick a card).
   */
  async unansweredConversationQuestions(
    conversationId: string,
    limit = 2,
    db: Database = this.db,
  ): Promise<Message[]> {
    const rows = (await db
      .prepare(
        "select * from messages where conversation_id = ? and kind = 'system_event' " +
          `and ${sqlJsonText(db.dialect, 'content_json', '$.event')} = 'conversation_question' ` +
          `and ${sqlJsonText(db.dialect, 'content_json', '$.answer')} is null order by seq desc limit ?`,
      )
      .all(conversationId, Math.max(1, limit))) as MessageRow[];
    return rows.map(messageRowToMessage);
  }

  /**
   * Whether the run posted a visible system event of `event` (e.g. a
   * conversation question card). Used by project-round accounting: a turn that
   * only asked the user has no bot text output, but it did reply visibly and
   * must not trigger the lead fallback.
   */
  async hasSystemEventFromRun(
    runId: string,
    event: string,
    db: Database = this.db,
  ): Promise<boolean> {
    const row = (await db
      .prepare(
        `select 1 as hit from messages where run_id = ? and kind = 'system_event' and ${sqlJsonText(db.dialect, 'content_json', '$.event')} = ? limit 1`,
      )
      .get(runId, event)) as { hit: number } | undefined;
    return row !== undefined;
  }

  /**
   * Writes a question card's `answer` (task / conversation question answered or
   * voided) and returns the refreshed row. The card stays in place; renderers
   * turn the interactive options into a single answered line.
   *
   * @param db Handle to run on; pass the transaction's tx to join it.
   */
  async setSystemEventAnswer(
    id: string,
    answer: string,
    db: Database = this.db,
  ): Promise<Message | null> {
    const sql =
      db.dialect === 'postgres'
        ? "update messages set content_json = jsonb_set(content_json::jsonb, '{answer}', to_jsonb(?::text))::text where id = ? and kind = 'system_event'"
        : "update messages set content_json = json_set(content_json, '$.answer', ?) where id = ? and kind = 'system_event'";
    await db.prepare(sql).run(answer, id);
    return await this.getById(id, db);
  }

  /**
   * True when this conversation has a bot file card for `path`. The file
   * preview RPC uses it as one of its read scopes: only files the conversation
   * actually surfaced may be read by the renderer.
   */
  async hasArtifactPath(
    conversationId: string,
    path: string,
    db: Database = this.db,
  ): Promise<boolean> {
    // `durablePath` 是附件库副本（源文件被清理后 FileViewer 的回退读取）。
    // 两者都算「本对话文件卡登记过的路径」，否则回退副本无法预览。
    const sql =
      db.dialect === 'postgres'
        ? `select 1 as hit from messages
             where conversation_id = ?
               and exists (
                 select 1 from jsonb_array_elements(content_json::jsonb -> 'artifacts') artifact
                  where artifact ->> 'path' = ? or artifact ->> 'durablePath' = ?
               ) limit 1`
        : "select 1 as hit from messages, json_each(json_extract(content_json, '$.artifacts')) " +
          "where conversation_id = ? and (json_extract(value, '$.path') = ? or json_extract(value, '$.durablePath') = ?) limit 1";
    const row = (await db.prepare(sql).get(conversationId, path, path)) as
      { hit: number } | undefined;
    return row !== undefined;
  }

  /**
   * Rewrites file-card paths in place (D95 / D140-4): after a task's isolated
   * worktree is applied it is removed, so cards that still point into the tree
   * would open / reveal / download a path that no longer exists — they follow
   * the files into the workdir instead.
   *
   * `remap` receives the whole artifact and returns the new absolute path, or
   * null to leave it alone (outside the tree, not carried by the apply, target
   * missing); a `deleted` card can be remapped without an existence check. Only
   * `path` moves: `durablePath` is the attachment-library copy, and `name`
   * (the basename) does not change with a prefix rewrite.
   *
   * The read-modify-write runs in one transaction (row-locked on PostgreSQL).
   * Returns the messages whose content changed — re-read with attachments
   * inside the transaction — so the caller can publish `message.updated`.
   */
  async remapArtifactPaths(
    conversationId: string,
    remap: (artifact: MessageArtifact) => string | null,
    db: Database = this.db,
  ): Promise<Message[]> {
    // The SELECT runs inside the write transaction (with a row lock on
    // PostgreSQL): the whole content document is rewritten, so a concurrent
    // json_set on the same row (task delivery state, a question answer) or
    // another apply's remap must not be clobbered by a stale snapshot.
    return await db.transaction(async (tx): Promise<Message[]> => {
      const select =
        db.dialect === 'postgres'
          ? "select * from messages where conversation_id = ? and jsonb_typeof(content_json::jsonb -> 'artifacts') = 'array' for update"
          : "select * from messages where conversation_id = ? and json_type(content_json, '$.artifacts') = 'array'";
      const rows = (await tx.prepare(select).all(conversationId)) as MessageRow[];
      const rewritten: string[] = [];
      for (const row of rows) {
        const content = JSON.parse(row.content_json) as Message['content'];
        if (!('artifacts' in content) || !Array.isArray(content.artifacts)) continue;
        let changed = false;
        const artifacts = content.artifacts.map((artifact) => {
          // Rows are app-written and schema-checked; a malformed element still
          // must not abort the remap of every other message.
          if (
            artifact === null ||
            typeof artifact !== 'object' ||
            typeof artifact.path !== 'string'
          ) {
            return artifact;
          }
          const mapped = remap(artifact);
          if (mapped === null || mapped === artifact.path) return artifact;
          changed = true;
          return { ...artifact, path: mapped };
        });
        if (!changed) continue;
        await tx
          .prepare('update messages set content_json = ? where id = ?')
          .run(JSON.stringify({ ...content, artifacts }), row.id);
        rewritten.push(row.id);
      }
      const updated: Message[] = [];
      for (const id of rewritten) {
        // Re-read inside the transaction: the payload carries the
        // trigger-maintained `updated_at` and the attachments the renderer
        // replaces the whole message with (`message.updated`).
        const row = (await tx.prepare('select * from messages where id = ?').get(id)) as
          MessageRow | undefined;
        if (row === undefined) continue;
        const message = messageRowToMessage(row);
        message.attachments = await this.attachmentsFor(row.id, tx);
        updated.push(message);
      }
      return updated;
    });
  }

  /**
   * Latest visible (shared, non-recalled) bot-side message: routing's
   * "last replier" (D92 T1a). Private task_event-style rows are excluded by the
   * shared filter; a task's interim progress text (`origin:'task'`) counts —
   * it means the bot is working for the user. A conversation question card
   * counts too: the Bot just asked, so an unmentioned reply in a project group
   * should continue with that Bot (free-text answers are common). Null when the
   * conversation has no bot-side message.
   */
  async lastVisibleBotMessage(
    conversationId: string,
    db: Database = this.db,
  ): Promise<Message | null> {
    const row = (await db
      .prepare(
        "select * from messages where conversation_id = ? and owner_bot_id is null and status != 'recalled' " +
          "and ((sender_type = 'bot' and kind = 'text') or " +
          `(kind = 'system_event' and sender_bot_id is not null and ${sqlJsonText(db.dialect, 'content_json', '$.event')} = 'conversation_question' and ${sqlJsonText(db.dialect, 'content_json', '$.answer')} is null)) ` +
          'order by seq desc limit 1',
      )
      .get(conversationId)) as MessageRow | undefined;
    if (!row) return null;
    const message = messageRowToMessage(row);
    message.attachments = await this.attachmentsFor(message.id, db);
    return message;
  }

  async getOrThrow(id: string, db: Database = this.db): Promise<Message> {
    const message = await this.getById(id, db);
    if (!message) throw new AppError('NOT_FOUND', `Message ${id} does not exist`);
    return message;
  }

  /**
   * Every row of the conversation regardless of viewer, private task_event
   * rows of all bots included (D75). Host-internal / test use only: anything
   * that feeds a bot reads `listForBot` / `listShared` (which also exclude
   * forwarded task results), the user UI reads `listVisible` (design 30 §2.4.3).
   */
  async list(
    conversationId: string,
    options: { beforeSeq?: number; limit?: number } = {},
    db: Database = this.db,
  ): Promise<Message[]> {
    return await this.#listWhere(conversationId, { sql: '1 = 1', params: [] }, options, db);
  }

  /**
   * What bot `botId` sees of the conversation (D75 design 30 §2.4.3): shared
   * rows plus its own private rows, by seq; forwarded task results are
   * user-only and excluded (D75 §6.1). Filtered in SQL so a page holds
   * `limit` rows the bot may see (same paging as `list`).
   *
   * `afterSeq` turns the read into an ascending incremental pull (D151 P2
   * full-tail paging: exclusive cursor, oldest first). `beforeSeq` still
   * bounds the page from above, so a paged caller can freeze a snapshot.
   */
  async listForBot(
    conversationId: string,
    botId: string,
    options: { beforeSeq?: number; afterSeq?: number; limit?: number } = {},
    db: Database = this.db,
  ): Promise<Message[]> {
    return await this.#listWhere(
      conversationId,
      composeFilter(
        viewerFilter(botId),
        ephemeralCardExcludeFilter(db.dialect),
        forwardedResultExcludeFilter(db.dialect),
      ),
      options,
      db,
    );
  }

  /**
   * Shared rows only (`owner_bot_id IS NULL`): what every member may see — a
   * task's conversation layer, the rolling summary, cross-conversation reads;
   * forwarded task results are user-only and excluded (D75 §6.1).
   *
   * `afterSeq` / `beforeSeq` follow {@link listForBot}: an ascending paged
   * pull with a frozen upper bound.
   */
  async listShared(
    conversationId: string,
    options: { beforeSeq?: number; afterSeq?: number; limit?: number } = {},
    db: Database = this.db,
  ): Promise<Message[]> {
    return await this.#listWhere(
      conversationId,
      composeFilter(
        viewerFilter(null),
        ephemeralCardExcludeFilter(db.dialect),
        forwardedResultExcludeFilter(db.dialect),
      ),
      options,
      db,
    );
  }

  async #listWhere(
    conversationId: string,
    filter: { sql: string; params: string[] },
    options: { beforeSeq?: number; afterSeq?: number; changedSince?: number; limit?: number },
    db: Database = this.db,
  ): Promise<Message[]> {
    const limit = options.limit ?? 60;
    const params: Array<string | number> = [conversationId, ...filter.params];
    let where = `conversation_id = ? and ${filter.sql}`;
    let ascending = false;
    if (options.beforeSeq !== undefined) {
      where += ' and seq < ?';
      params.push(options.beforeSeq);
    }
    if (options.afterSeq !== undefined) {
      // 62.11 C6 incremental pull: everything after the cursor, oldest first.
      where += ' and seq > ?';
      params.push(options.afterSeq);
      ascending = true;
    }
    if (options.changedSince !== undefined) {
      // 62.11 C6 change-feed pull: rows rewritten after `changedSince` (the
      // messages_touch_updated_at trigger maintains updated_at; rows never
      // rewritten fall back to created_at), capped at the conversation's
      // current lastSeq so rows written after the query starts are left for
      // the next pull. Recalled rows are included (the renderer shows the
      // placeholder); visibility filtering is the caller's (userVisibleFilter).
      where +=
        ' and coalesce(updated_at, created_at) > ? and seq <= (select last_seq from conversations where id = messages.conversation_id)';
      params.push(options.changedSince);
      ascending = true;
    }
    params.push(limit);
    const rows = (await db
      .prepare(
        `select * from messages where ${where} order by seq ${ascending ? 'asc' : 'desc'} limit ?`,
      )
      .all(...params)) as MessageRow[];
    // The descending (beforeSeq) page reads oldest-last and is flipped to
    // chronological order; ascending pulls come out in order already.
    const chronological = ascending ? rows : [...rows].reverse();
    return await this.#withAttachments(chronological, db);
  }

  /**
   * 用户可见消息列表（messages.list RPC 的数据源）：`isVisibleToUser` 的 SQL
   * 镜像——内部事务事件在存储层就被排除，一页取满 limit 条**可见**消息。
   * 若像旧实现那样先取原始行再在 RPC 层过滤，密集的内部事件会把页压缩成
   * 短页，桌面端「不足一页 = 没有更早消息」的判断会截断历史。Bot 侧读
   * 上下文仍走 list（含内部事件）。
   *
   * 62.11 C6: `afterSeq` / `changedSince` turn this into an incremental pull
   * (ascending); the exclusive-cursor check lives in the binding layer's zod
   * schema. The dedicated {@link listIncremental} adds the change-time cursor.
   */
  async listVisible(
    conversationId: string,
    options: { beforeSeq?: number; afterSeq?: number; changedSince?: number; limit?: number } = {},
    db: Database = this.db,
  ): Promise<Message[]> {
    return await this.#listWhere(conversationId, userVisibleFilter(db.dialect), options, db);
  }

  /**
   * Incremental catch-up (62.11 C6): `afterSeq` = visible messages with
   * `seq > afterSeq` in ascending order; `changedSince` (UTC ms) = visible
   * messages whose coalesce(updatedAt, createdAt) exceeds it, including
   * edited / recalled rows (edits and recalls rewrite updated_at via the
   * trigger). The `cursor` is the batch's max coalesce(updatedAt, createdAt) —
   * feed it back as the next `changedSince`; absent on an empty batch.
   */
  async listIncremental(
    conversationId: string,
    query: { afterSeq?: number; changedSince?: number },
    limit: number,
    db: Database = this.db,
  ): Promise<{ messages: Message[]; cursor?: number }> {
    const options =
      query.changedSince !== undefined
        ? { changedSince: query.changedSince, limit }
        : { afterSeq: query.afterSeq, limit };
    const messages = await this.listVisible(conversationId, options, db);
    if (messages.length === 0) return { messages };
    const cursor = Math.max(...messages.map((m) => m.updatedAt ?? m.createdAt));
    return { messages, cursor };
  }

  /**
   * Unread count for the user (D75 §2.4.3): user-visible messages after
   * `afterSeq` (the conversation's last_read_seq). `last_seq - last_read_seq`
   * would count private task_event rows and internal events the user never
   * sees — the renderer marks read up to the last VISIBLE message.
   */
  async countVisibleAfter(
    conversationId: string,
    afterSeq: number,
    db: Database = this.db,
  ): Promise<number> {
    const filter = userVisibleFilter(db.dialect);
    const empty = emptyBotTextExcludeFilter(db.dialect);
    const row = (await db
      .prepare(
        `select count(*) as n from messages where conversation_id = ? and seq > ? and ${filter.sql} and ${empty.sql} and ` +
          // D90: the receipt card of a workbench schedule is the user's own action (or the butler's,
          // explained in its chat): visible, but not "unread".
          `not (kind = 'system_event' and coalesce(${sqlJsonText(db.dialect, 'content_json', '$.event')}, '') = 'schedule_created' ` +
          `and coalesce(${sqlJsonText(db.dialect, 'content_json', '$.schedule.origin')}, '') = 'workbench')`,
      )
      .get(conversationId, afterSeq, ...filter.params)) as { n: number };
    return row.n;
  }

  /**
   * Deletes every auto interim status bubble of a task (legacy stacked D54
   * rows). Status now lives on `runs.last_progress` as a single overlay.
   * Returns deleted message ids (caller may push UI removals).
   */
  async purgeTaskInterim(taskId: string, db: Database = this.db): Promise<string[]> {
    const rows = (await db
      .prepare(
        `select id from messages where kind = 'text' and ${sqlJsonText(db.dialect, 'content_json', '$.origin')} = 'task' and ${sqlJsonText(db.dialect, 'content_json', '$.taskId')} = ? and coalesce(${sqlJsonFlag(db.dialect, 'content_json', '$.interim')}, 0) = 1`,
      )
      .all(taskId)) as Array<{ id: string }>;
    if (rows.length === 0) return [];
    const ids = rows.map((row) => row.id);
    const placeholders = ids.map(() => '?').join(', ');
    await this.#search.deleteMessages(ids, db);
    await db.prepare(`delete from messages where id in (${placeholders})`).run(...ids);
    return ids;
  }

  /**
   * 流式改写 Bot 文本气泡（InkCop 同机桥 SSE chunk）：只动 content.text + FTS，
   * 不改 status（不标 edited）。仅允许 bot + kind=text。
   */
  async updateStreamingText(id: string, text: string, db: Database = this.db): Promise<Message> {
    const message = await this.getOrThrow(id, db);
    if (message.senderType !== 'bot' || message.kind !== 'text') {
      throw new AppError('INVALID_INPUT', 'Only bot text messages can be stream-updated');
    }
    if (message.status === 'recalled') {
      throw new AppError('MESSAGE_NOT_RECALLABLE', 'A recalled message cannot be updated');
    }
    const content = { ...(message.content as Record<string, unknown>), text };
    await db
      .prepare('update messages set content_json = ? where id = ?')
      .run(JSON.stringify(content), id);
    await this.#search.deleteMessages([id], db);
    await this.#search.upsertMessages(
      [
        {
          messageId: id,
          conversationId: message.conversationId,
          segmentedText: segmentForFts(text),
        },
      ],
      db,
    );
    return await this.getOrThrow(id, db);
  }

  /**
   * Edit a user message: content replaced, marked `edited`, FTS updated.
   * `opts.principalId` (62.11 C4): when a caller principal is given, the row's
   * `sender_principal_id` must match — anyone else (including the NULL rows of
   * other senders) gets NOT_FOUND so existence is not leaked. Omitted = the
   * single-user check exactly as before.
   */
  async edit(
    id: string,
    text: string,
    opts?: { principalId?: string | null } | undefined,
    db: Database = this.db,
  ): Promise<Message> {
    const message = await this.getOrThrow(id, db);
    if (message.senderType !== 'user') {
      throw new AppError('MESSAGE_NOT_RECALLABLE', 'Only user messages can be edited');
    }
    if (message.status === 'recalled') {
      throw new AppError('MESSAGE_NOT_RECALLABLE', 'A recalled message cannot be edited');
    }
    if (opts?.principalId != null && message.senderPrincipalId !== opts.principalId) {
      throw new AppError('NOT_FOUND', `Message ${id} does not exist`);
    }
    const now = this.clock.now();
    // 保留 content 里的语义标记（origin:'voice' / delegation / widget / workbench /
    // shareIntakeId 等）：只替换正文，否则编辑一条语音消息会把它变成普通文本。
    const content = { ...(message.content as Record<string, unknown>), text };
    await db
      .prepare(
        "update messages set content_json = ?, status = 'edited', edited_at = ? where id = ?",
      )
      .run(JSON.stringify(content), now, id);
    await this.#search.deleteMessages([id], db);
    await this.#search.upsertMessages(
      [
        {
          messageId: id,
          conversationId: message.conversationId,
          segmentedText: segmentForFts(text),
        },
      ],
      db,
    );
    return await this.getOrThrow(id, db);
  }

  /**
   * Recall a user message (docs/design/02-execution.md 撤回与编辑): marked
   * `recalled`, dropped from every visible-history query (search, context,
   * memory evidence), FTS row removed. The row and its content stay — the
   * renderer shows a「已撤回」placeholder, and buffered trigger batches
   * re-read at turn start drop it.
   */
  async recall(
    id: string,
    opts?: { principalId?: string | null } | undefined,
    db: Database = this.db,
  ): Promise<Message> {
    const message = await this.getOrThrow(id, db);
    if (message.senderType !== 'user') {
      throw new AppError('MESSAGE_NOT_RECALLABLE', 'Only user messages can be recalled');
    }
    if (message.status === 'recalled') {
      throw new AppError('MESSAGE_NOT_RECALLABLE', 'The message was already recalled');
    }
    if (opts?.principalId != null && message.senderPrincipalId !== opts.principalId) {
      throw new AppError('NOT_FOUND', `Message ${id} does not exist`);
    }
    await db.prepare("update messages set status = 'recalled' where id = ?").run(id);
    await this.#search.deleteMessages([id], db);
    return await this.getOrThrow(id, db);
  }

  /** Drops every search-index row of one conversation (deletion cascade). */
  async clearConversationSearchIndex(
    conversationId: string,
    db: Database = this.db,
  ): Promise<void> {
    await this.#search.deleteMessagesInConversation(conversationId, db);
  }

  /**
   * Full-text search inside one conversation, as seen by `viewerBotId` (D75
   * §2.4.3: shared rows + the viewer's own private rows; null = shared only).
   * Forwarded task results are user-only and excluded (D75 §6.1) — the same
   * text stays reachable through the owner's private result entry.
   * Task-event text is indexed too, so the owner filter joins `messages` at
   * query time; that join, the recalled-status filter, the viewer /
   * forwarded-result filters, `order by seq` and the limit all live in the
   * search index, so the limit is applied after the filters. Hits are
   * hydrated back into rows here.
   */
  async search(
    conversationId: string,
    query: string,
    options: { viewerBotId: string | null; limit?: number },
    db: Database = this.db,
  ): Promise<Message[]> {
    const limit = options.limit ?? 20;
    const hits = await this.#search.search(
      {
        kind: 'messages',
        text: query,
        terms: segmentTerms(query),
        mode: 'and',
        limit,
        conversationId,
        viewerBotId: options.viewerBotId,
      },
      db,
    );
    if (hits.length === 0) return [];
    const placeholders = hits.map(() => '?').join(', ');
    const rows = (await db
      .prepare(`select * from messages where id in (${placeholders})`)
      .all(...hits.map((hit) => hit.id))) as MessageRow[];
    const byId = new Map(rows.map((row) => [row.id, row]));
    const ordered: MessageRow[] = [];
    // Hits keep the index order (seq ascending); a row that vanished between
    // the two statements is simply skipped.
    for (const hit of hits) {
      const row = byId.get(hit.id);
      if (row !== undefined) ordered.push(row);
    }
    return ordered.map(messageRowToMessage);
  }

  /**
   * Cross-conversation search for the user-facing global search (left sidebar):
   * hits are user-visible text messages from the given accessible conversations,
   * newest first, capped at `limit` after every filter. The conversation set is
   * resolved by the caller (single-user: visible + pair conversations; team
   * deployment: the caller principal's accessible conversations). Chinese and
   * punctuation queries that the word-segmented FTS misses fall back to a
   * case-insensitive substring match (LIKE with escaped wildcards), so a
   * partial Chinese phrase still finds the message.
   */
  async searchAcrossConversations(
    query: string,
    options: { conversationIds: readonly string[]; limit?: number },
    db: Database = this.db,
  ): Promise<Message[]> {
    const text = query.trim();
    if (text.length === 0 || options.conversationIds.length === 0) return [];
    const limit = Math.max(1, Math.min(50, options.limit ?? 20));
    const hits = await this.#search.search(
      {
        kind: 'messages',
        text,
        terms: segmentTerms(text),
        mode: 'and',
        limit,
        conversationIds: options.conversationIds,
        viewerBotId: null,
        userVisibleOnly: true,
      },
      db,
    );
    if (hits.length > 0) {
      return await this.#hydrateByIds(
        hits.map((hit) => hit.id),
        db,
      );
    }
    return await this.#searchAcrossConversationsLike(text, options.conversationIds, limit, db);
  }

  /**
   * Chinese substring fallback: FTS matches whole segmented words, so a query
   * like「优化方」can miss「优化方案」. Only runs when FTS found nothing, with
   * `%` / `_` / the escape character itself escaped (`ESCAPE '!'`), so user
   * input can neither widen the match nor change the SQL.
   */
  async #searchAcrossConversationsLike(
    text: string,
    conversationIds: readonly string[],
    limit: number,
    db: Database,
  ): Promise<Message[]> {
    const visible = userVisibleFilter(db.dialect);
    const forwarded = forwardedResultExcludeFilter(db.dialect);
    const placeholders = conversationIds.map(() => '?').join(', ');
    const textColumn = sqlJsonText(db.dialect, 'content_json', '$.text');
    const pattern = `%${text.replace(/[!%_]/g, '!$&')}%`;
    const rows = (await db
      .prepare(
        `select * from messages where kind = 'text' and conversation_id in (${placeholders}) ` +
          `and status != 'recalled' and ${visible.sql} and ${forwarded.sql} ` +
          `and lower(${textColumn}) like lower(?) escape '!' ` +
          'order by coalesce(created_at, 0) desc, seq desc, conversation_id desc, id desc limit ?',
      )
      .all(
        ...conversationIds,
        ...visible.params,
        ...forwarded.params,
        pattern,
        limit,
      )) as MessageRow[];
    return await this.#withAttachments(rows, db);
  }

  /** Hydrates message rows by id, preserving the index hit order. */
  async #hydrateByIds(ids: readonly string[], db: Database): Promise<Message[]> {
    if (ids.length === 0) return [];
    const placeholders = ids.map(() => '?').join(', ');
    const rows = (await db
      .prepare(`select * from messages where id in (${placeholders})`)
      .all(...ids)) as MessageRow[];
    const byId = new Map(rows.map((row) => [row.id, row]));
    const ordered: MessageRow[] = [];
    for (const id of ids) {
      const row = byId.get(id);
      if (row !== undefined) ordered.push(row);
    }
    return await this.#withAttachments(ordered, db);
  }

  /** Messages of one flush batch, in seq order (group re-dispatch, P05). */
  async listByBatch(batchId: string, db: Database = this.db): Promise<Message[]> {
    const rows = (await db
      .prepare('select * from messages where batch_id = ? order by seq')
      .all(batchId)) as MessageRow[];
    return await this.#withAttachments(rows, db);
  }

  /**
   * 每个会话最后一条可预览的消息（conversations.list 随列表一并下发，左栏
   * 启动即有「最后一条消息」预览，不必逐个打开会话）。文本消息取正文；卡片
   * 消息由 `messagePreviewText` 整理成「icon + 标题 + 摘要」单行。可见性口径
   * 与渲染端 #noteLastMessage 对齐：未撤回、非私有、非中途权限卡；空白文本
   * 与内部事务事件不算预览，落到更早的一条。Returns the exact row sequence
   * alongside its text so renderer-local masks can be reconciled safely.
   */
  async latestPreviewByConversation(
    db: Database = this.db,
  ): Promise<Record<string, { text: string; seq: number }>> {
    const ephemeral = [...EPHEMERAL_APPROVAL_CARD_TYPES];
    const text = sqlJsonText(db.dialect, 'content_json', '$.text');
    const cardType = sqlJsonText(db.dialect, 'content_json', '$.cardType');
    const interim = sqlJsonFlag(db.dialect, 'content_json', '$.interim');
    const candidate = [
      'owner_bot_id is null',
      "status != 'recalled'",
      "kind in ('text', 'card')",
      // trim 的字符集对齐 JS 的 String#trim（ASCII 部分）：纯空白不算预览。
      `not (kind = 'text' and coalesce(${sqlTrimAsciiWhitespace(db.dialect, text)}, '') = '')`,
      // 任务中间进度只是状态浮层，不是对话气泡（与 userVisibleFilter 同口径）。
      `not (kind = 'text' and coalesce(${interim}, 0) = 1)`,
      `not (kind = 'card' and coalesce(${cardType}, '') in (${ephemeral.map(() => '?').join(', ')}))`,
      // 改动摘要卡已退役、对话里不再显示，也不该占侧栏预览。
      `not (kind = 'card' and coalesce(${cardType}, '') = 'run_changes')`,
    ].join(' and ');
    const rows = (await db
      .prepare(
        `select m.* from messages m join (` +
          `select conversation_id, max(seq) as seq from messages where ${candidate} group by conversation_id` +
          `) latest on latest.conversation_id = m.conversation_id and latest.seq = m.seq`,
      )
      .all(...ephemeral)) as MessageRow[];
    const result: Record<string, { text: string; seq: number }> = {};
    for (const row of rows) {
      const preview = messagePreviewText(messageRowToMessage(row));
      if (preview !== null) result[row.conversation_id] = { text: preview, seq: row.seq };
    }
    return result;
  }

  /**
   * User messages strictly after `seq`, in order (19/D59 目录闸门放行：访谈
   * 首答与期间自由输入的消息在目录卡作答后一起作为触发批投递)。
   */
  async userMessagesAfter(
    conversationId: string,
    seq: number,
    db: Database = this.db,
  ): Promise<Message[]> {
    const rows = (await db
      .prepare(
        "select * from messages where conversation_id = ? and seq > ? and sender_type = 'user' and status != 'recalled' order by seq",
      )
      .all(conversationId, seq)) as MessageRow[];
    return await this.#withAttachments(rows, db);
  }

  /**
   * Messages around an anchor as seen by `viewerBotId` (D75 §2.4.3; null =
   * shared only): up to N viewer-visible, non-recalled rows before, the
   * anchor itself (when visible to the viewer), and up to N after, by seq.
   * Forwarded task results are user-only and excluded (D75 §6.1). Rows
   * hidden from the viewer neither appear nor use up the N.
   */
  async around(
    conversationId: string,
    seq: number,
    n: number,
    viewerBotId: string | null,
    db: Database = this.db,
  ): Promise<Message[]> {
    const viewer = composeFilter(
      viewerFilter(viewerBotId),
      ephemeralCardExcludeFilter(db.dialect),
      forwardedResultExcludeFilter(db.dialect),
    );
    const base = `conversation_id = ? and status != 'recalled' and ${viewer.sql}`;
    const before = (await db
      .prepare(`select * from messages where ${base} and seq < ? order by seq desc limit ?`)
      .all(conversationId, ...viewer.params, seq, n)) as MessageRow[];
    const fromAnchor = (await db
      .prepare(`select * from messages where ${base} and seq >= ? order by seq limit ?`)
      .all(conversationId, ...viewer.params, seq, n + 1)) as MessageRow[];
    const anchorAndAfter = fromAnchor[0]?.seq === seq ? fromAnchor : fromAnchor.slice(0, n);
    return [...before.reverse(), ...anchorAndAfter].map(messageRowToMessage);
  }

  async setSummary(
    conversationId: string,
    summary: string,
    uptoSeq: number,
    db: Database = this.db,
  ): Promise<void> {
    await db
      .prepare('update conversations set summary = ?, summary_upto_seq = ? where id = ?')
      .run(summary, uptoSeq, conversationId);
  }

  /** 最新一条压缩记录（对话内有效的滚动摘要），没有则为 null（D151）。 */
  async latestCompaction(
    conversationId: string,
    db: Database = this.db,
  ): Promise<ConversationCompaction | null> {
    const row = (await db
      .prepare(
        'select * from conversation_compactions where conversation_id = ? order by seq desc limit 1',
      )
      .get(conversationId)) as CompactionRow | undefined;
    return row ? compactionRowToCompaction(row) : null;
  }

  /** 压缩记录，按 seq 倒序（最新在前）；`limit` 省略时返回全部。 */
  async listCompactions(
    conversationId: string,
    limit?: number,
    db: Database = this.db,
  ): Promise<ConversationCompaction[]> {
    const sql =
      'select * from conversation_compactions where conversation_id = ? order by seq desc' +
      (limit !== undefined ? ' limit ?' : '');
    const rows = (
      limit !== undefined
        ? await db.prepare(sql).all(conversationId, limit)
        : await db.prepare(sql).all(conversationId)
    ) as CompactionRow[];
    return rows.map(compactionRowToCompaction);
  }

  /**
   * `seq > afterSeq` 的用户轮次数（D151 阈值口径）：一条 `sender_type='user'`
   * 消息（含代发 / 委派转交 / 工作台 / 组件 / 分身来源）且其**前一条**消息
   * （按 seq）不是 user 消息 = 新的一轮；没有前一条也算一轮。
   *
   * 只看**共享行**，与 {@linkcode unsummarized} / 压缩 loop 的输入同口径：
   * `owner_bot_id is null`，排除转发的任务结果全文。私有 `task_event` 夹在两条
   * 用户消息之间时既不算新轮也不打散（否则触发轮数会比压缩段实际轮数多）。
   * 已撤回消息既不构成轮次，也不参与「前一条」判定（被整行跳过）。
   */
  async countRoundsSince(
    conversationId: string,
    afterSeq: number,
    db: Database = this.db,
  ): Promise<number> {
    const exclude = forwardedResultExcludeFilter(db.dialect);
    // 只扫 marker 之后的行（外加 marker 前的那一条作为「前一条」边界）：
    // 全表窗口函数在长会话里每次结算都要扫全部历史（20 万行约 150 ms），
    // 而结算每个 turn / task 都会走一次。
    const row = (await db
      .prepare(
        `select count(*) as n from (
           select seq,
                  sender_type,
                  lag(sender_type) over (order by seq) as prev_sender_type
             from (
               select seq, sender_type
                 from (
                   select seq, sender_type
                     from messages
                    where conversation_id = ? and status != 'recalled'
                      and owner_bot_id is null
                      and ${exclude.sql}
                      and seq <= ?
                    order by seq desc
                    limit 1
                 )
               union all
               select seq, sender_type
                 from messages
                where conversation_id = ? and status != 'recalled'
                  and owner_bot_id is null
                  and ${exclude.sql}
                  and seq > ?
             )
         )
         where seq > ? and sender_type = 'user'
           and (prev_sender_type is null or prev_sender_type != 'user')`,
      )
      .get(
        conversationId,
        ...exclude.params,
        afterSeq,
        conversationId,
        ...exclude.params,
        afterSeq,
        afterSeq,
      )) as { n: number };
    return row.n;
  }

  /**
   * 落一条压缩记录并推进标记位（D151）：insert `conversation_compactions` 与
   * `update conversations set summary / summary_upto_seq` 在**同一事务**内完成，
   * 任一步失败整体回滚（不会出现摘要已写、边界没推进，或边界推进、镜像未更新）。
   *
   * 写前读当前 marker：`endSeq <= marker`（并发 / 重复 job 已压过该段）返回
   * false，不写任何东西。重复 `(conversation_id, seq)` 由唯一索引拒绝并回滚。
   */
  async setCompaction(input: SetCompactionInput, db: Database = this.db): Promise<boolean> {
    // immediate：读 marker 与两处写入在同一个写事务里串行化，避免并发压缩交错。
    return await db.transaction(
      async (tx): Promise<boolean> => {
        const current = (await tx
          .prepare('select summary_upto_seq from conversations where id = ?')
          .get(input.conversationId)) as { summary_upto_seq: number } | undefined;
        if (!current) {
          throw new AppError('NOT_FOUND', `Conversation ${input.conversationId} does not exist`);
        }
        // 已有更新的压缩先落库：本次结果作废，连镜像也不碰。
        if (input.endSeq <= current.summary_upto_seq) return false;
        await tx
          .prepare(
            'insert into conversation_compactions (id, conversation_id, seq, summary, start_seq, end_seq, start_message_id, end_message_id, rounds, token_estimate, provider, model, run_id, status, created_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          )
          .run(
            newId('cc'),
            input.conversationId,
            input.seq,
            input.summary,
            input.startSeq,
            input.endSeq,
            input.startMessageId,
            input.endMessageId,
            input.rounds,
            input.tokenEstimate,
            input.provider,
            input.model,
            input.runId,
            input.status,
            this.clock.now(),
          );
        await tx
          .prepare('update conversations set summary = ?, summary_upto_seq = ? where id = ?')
          .run(input.summary, input.endSeq, input.conversationId);
        return true;
      },
      { mode: 'immediate' },
    );
  }

  /**
   * Loads unsummarized messages (between summary_upto_seq and beforeSeq).
   * Shared rows only (D75 §2.4.3): the rolling summary is one per
   * conversation, read by every member bot — summarizing a private row would
   * leak it. Forwarded task results are user-only and excluded too (D75
   * §6.1): the turn's own summary reply (with the key results) is what gets
   * summarized, not the verbatim report.
   */
  async unsummarized(
    conversationId: string,
    beforeSeq: number,
    db: Database = this.db,
  ): Promise<Message[]> {
    const rows = (await db
      .prepare(
        `select * from messages where conversation_id = ? and seq > ? and seq <= ? and status != 'recalled' and owner_bot_id is null and ${forwardedResultExcludeFilter(db.dialect).sql} order by seq`,
      )
      .all(conversationId, 0, beforeSeq)) as MessageRow[];
    const conv = (await db
      .prepare('select summary_upto_seq from conversations where id = ?')
      .get(conversationId)) as { summary_upto_seq: number };
    return rows.filter((r) => r.seq > conv.summary_upto_seq).map(messageRowToMessage);
  }

  async countByConversation(conversationId: string, db: Database = this.db): Promise<number> {
    return (
      (await db
        .prepare('select count(*) as n from messages where conversation_id = ?')
        .get(conversationId)) as { n: number }
    ).n;
  }

  /**
   * Number of system events of one kind in the conversation (content JSON
   * event match; used for the setup question cap).
   */
  async countSystemEvents(
    conversationId: string,
    event: string,
    db: Database = this.db,
  ): Promise<number> {
    const match = systemEventFilter(db.dialect, event);
    const row = (await db
      .prepare(
        `select count(*) as n from messages where conversation_id = ? and kind = 'system_event' and ${match.sql}`,
      )
      .get(conversationId, match.needle)) as { n: number };
    return row.n;
  }

  /**
   * Seq of the FIRST/LAST system event of one kind (same event match as
   * countSystemEvents). 19/D59 目录闸门用：闸门关闭判定（目录卡之后有无用户
   * 消息）与缓冲投递范围（首问卡之后全部用户消息）都以 seq 为基准。
   */
  async systemEventSeq(
    conversationId: string,
    event: string,
    which: 'first' | 'last',
    db: Database = this.db,
  ): Promise<number | null> {
    const match = systemEventFilter(db.dialect, event);
    const row = (await db
      .prepare(
        `select seq from messages where conversation_id = ? and kind = 'system_event' and ${match.sql} order by seq ${which === 'first' ? 'asc' : 'desc'} limit 1`,
      )
      .get(conversationId, match.needle)) as { seq: number } | undefined;
    return row?.seq ?? null;
  }

  async countByBot(botId: string, db: Database = this.db): Promise<number> {
    return (
      (await db
        .prepare('select count(*) as n from messages where sender_bot_id = ?')
        .get(botId)) as {
        n: number;
      }
    ).n;
  }

  /**
   * 右栏「产物 → 报告」：按发卡 Bot（`present.botId`）列出对话里的 report 展示卡，
   * 时间倒序（新在前），键集分页（created_at desc, id desc）。被撤回的卡不算；
   * 数据损坏 / 不是合法 report 的卡从 `reports` 跳过（`total` 是 SQL 候选卡计数，
   * 极端损坏时可能比列表多）。`conversationIds` 非 null 时只统计 / 返回这些会话
   * （团队部署按调用主体可见范围过滤）。
   */
  async listPresentReports(
    botId: string,
    options: ListPresentReportsOptions = {},
    db: Database = this.db,
  ): Promise<{ reports: PresentReportRecord[]; total: number; hasMore: boolean }> {
    const limit = Math.max(
      1,
      Math.min(PRESENT_REPORTS_MAX_LIMIT, options.limit ?? PRESENT_REPORTS_DEFAULT_LIMIT),
    );
    const dialect = db.dialect;
    const base: string[] = [
      `m.kind = 'card'`,
      `m.status != 'recalled'`,
      `${sqlJsonText(dialect, 'm.content_json', '$.cardType')} = 'present'`,
      `${sqlJsonText(dialect, 'm.content_json', '$.present.kind')} = 'report'`,
      `${sqlJsonText(dialect, 'm.content_json', '$.present.botId')} = ?`,
    ];
    const baseParams: unknown[] = [botId];
    if (options.conversationIds !== undefined && options.conversationIds !== null) {
      if (options.conversationIds.length === 0) return { reports: [], total: 0, hasMore: false };
      base.push(`m.conversation_id in (${options.conversationIds.map(() => '?').join(', ')})`);
      baseParams.push(...options.conversationIds);
    }
    const totalRow = (await db
      .prepare(`select count(*) as n from messages m where ${base.join(' and ')}`)
      .get(...baseParams)) as { n: number } | undefined;
    const total = Number(totalRow?.n ?? 0);

    const selectRows = async (
      before: { createdAt: number; messageId: string } | undefined,
      batch: number,
    ): Promise<
      Array<{
        message_id: string;
        conversation_id: string;
        seq: number;
        created_at: number;
        content_json: string;
        conversation_title: string | null;
      }>
    > => {
      const where = [...base];
      const params = [...baseParams];
      if (before !== undefined) {
        where.push('(m.created_at < ? or (m.created_at = ? and m.id < ?))');
        params.push(before.createdAt, before.createdAt, before.messageId);
      }
      return (await db
        .prepare(
          `select m.id as message_id, m.conversation_id as conversation_id, m.seq as seq, ` +
            `m.created_at as created_at, m.content_json as content_json, c.title as conversation_title ` +
            `from messages m left join conversations c on c.id = m.conversation_id ` +
            `where ${where.join(' and ')} order by m.created_at desc, m.id desc limit ?`,
        )
        .all(...params, batch)) as Array<{
        message_id: string;
        conversation_id: string;
        seq: number;
        created_at: number;
        content_json: string;
        conversation_title: string | null;
      }>;
    };

    // 数据损坏的卡在 JS 层校验时跳过：按原始行分扫描直到凑满一页或确认没有更多，
    // 避免整页都是损坏卡时「加载更多」拿不到游标 / 游标停滞。
    const reports: PresentReportRecord[] = [];
    let hasMore = false;
    let scanBefore = options.before;
    const batch = Math.max(limit + 1, 50);
    for (;;) {
      const rows = await selectRows(scanBefore, batch);
      if (rows.length === 0) break;
      for (const row of rows) {
        const report = reportPayloadFromCardJson(row.content_json);
        if (report === null) continue;
        if (reports.length >= limit) {
          hasMore = true;
          break;
        }
        reports.push({
          messageId: row.message_id,
          messageSeq: row.seq,
          conversationId: row.conversation_id,
          conversationTitle: row.conversation_title ?? '',
          createdAt: row.created_at,
          report,
        });
      }
      if (hasMore || rows.length < batch) break;
      const last = rows[rows.length - 1]!;
      scanBefore = { createdAt: last.created_at, messageId: last.message_id };
    }
    return { reports, total, hasMore };
  }

  /** Maps rows and loads each message's attachments; read-only, so the loads run in parallel. */
  async #withAttachments(rows: readonly MessageRow[], db: Database): Promise<Message[]> {
    return await Promise.all(
      rows.map(async (row) => ({
        ...messageRowToMessage(row),
        attachments: await this.attachmentsFor(row.id, db),
      })),
    );
  }

  /** @param db Handle to run on; pass the transaction's tx to join it. */
  async attachmentsFor(messageId: string, db: Database = this.db): Promise<Message['attachments']> {
    const rows = (await db
      .prepare('select * from attachments where message_id = ?')
      .all(messageId)) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: r['id'] as string,
      conversationId: r['conversation_id'] as string,
      messageId: r['message_id'] as string | null,
      fileName: r['file_name'] as string,
      mime: r['mime'] as string,
      size: r['size'] as number,
      sha256: r['sha256'] as string,
      relPath: r['rel_path'] as string,
      createdAt: r['created_at'] as number,
    }));
  }
}

/** 「产物 → 报告」列表条目（与 shared `presentReportListItemSchema` 同形）。 */
export interface PresentReportRecord {
  messageId: string;
  messageSeq: number;
  conversationId: string;
  conversationTitle: string;
  createdAt: number;
  report: PresentReportPayload;
}

export interface ListPresentReportsOptions {
  limit?: number;
  before?: { createdAt: number; messageId: string };
  /** 可访问会话白名单；null / 缺省 = 不限制（本机单用户）。 */
  conversationIds?: readonly string[] | null;
}

/** 从 present 卡消息的 content_json 抽出可读报告；不是合法 report 卡返回 null。 */
function reportPayloadFromCardJson(contentJson: string): PresentReportPayload | null {
  let content: unknown;
  try {
    content = JSON.parse(contentJson);
  } catch {
    return null;
  }
  if (content === null || typeof content !== 'object') return null;
  const present = (content as { present?: unknown }).present;
  if (present === undefined) return null;
  const card = presentCardSchema.safeParse(present);
  if (!card.success || card.data.kind !== 'report') return null;
  const parsed = PRESENT_DATA_SCHEMAS.report.safeParse(card.data.data);
  if (!parsed.success) return null;
  const data = parsed.data;
  return {
    title: card.data.title,
    summary: data.summary,
    sections: data.sections.map((section) => ({ heading: section.heading, body: section.body })),
    ...(data.conclusion !== undefined ? { conclusion: data.conclusion } : {}),
  };
}
