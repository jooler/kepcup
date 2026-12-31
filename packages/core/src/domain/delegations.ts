import {
  AppError,
  newId,
  truncateWithEllipsis,
  type Delegation,
  type DelegationIntent,
  type DelegationRemoteDirection,
  type DelegationStatus,
} from '@kepcup/shared';
import type { Database } from '../data/types.js';
import type { Clock } from '../infra/clock.js';

/**
 * 跨 Bot 委派行（D71，docs/design/27-butler-and-delegation.md §3）。状态流转
 * 的唯一入口：`submitted`（未投递，只发生在免打扰 parked）→ `working`（A 的
 * 任务消息已落交换会话、B 的 run 已起）→ [`awaiting_tasks`（W6：B 的委派轮派
 * 了任务，等任务结算）] → `completed` | `failed` | `cancelled`。终态不可再改。
 * v2（D113）：`exchange_conversation_id` 指向每次委托新建的 `bot_direct` 交换
 * 会话；`to_conversation_id` 是 B 的用户私聊（任务 / 审批卡归属地）。
 */

interface DelegationRow {
  id: string;
  from_bot_id: string;
  to_bot_id: string;
  from_conversation_id: string;
  to_conversation_id: string | null;
  exchange_conversation_id: string | null;
  task_text: string;
  status: DelegationStatus;
  depth: number;
  from_run_id: string | null;
  sent_message_id: string | null;
  to_message_id: string | null;
  run_id: string | null;
  result_excerpt: string | null;
  result_message_id: string | null;
  result_card_id: string | null;
  error_text: string | null;
  intent: string;
  task_ids_json: string;
  attachments_json: string;
  remote_direction: string | null;
  remote_server_id: string | null;
  remote_server_name: string | null;
  remote_peer_name: string | null;
  remote_delegation_id: string | null;
  remote_principal_id: string | null;
  created_at: number;
  updated_at: number;
}

function parseIntent(value: string): DelegationIntent {
  return value === 'question' || value === 'fyi' ? value : 'request';
}

function parseRemoteDirection(value: string | null): DelegationRemoteDirection | null {
  return value === 'outbound' || value === 'inbound' ? value : null;
}

function parseTaskIds(json: string): string[] {
  try {
    const parsed: unknown = JSON.parse(json);
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

function rowToDelegation(row: DelegationRow): Delegation {
  return {
    id: row.id,
    fromBotId: row.from_bot_id,
    toBotId: row.to_bot_id,
    fromConversationId: row.from_conversation_id,
    toConversationId: row.to_conversation_id,
    exchangeConversationId: row.exchange_conversation_id,
    taskText: row.task_text,
    status: row.status,
    depth: row.depth,
    fromRunId: row.from_run_id,
    sentMessageId: row.sent_message_id,
    toMessageId: row.to_message_id,
    runId: row.run_id,
    resultExcerpt: row.result_excerpt,
    resultMessageId: row.result_message_id,
    resultCardId: row.result_card_id,
    errorText: row.error_text,
    intent: parseIntent(row.intent),
    taskIds: parseTaskIds(row.task_ids_json),
    attachmentIds: parseTaskIds(row.attachments_json ?? '[]'),
    remoteDirection: parseRemoteDirection(row.remote_direction),
    remoteServerId: row.remote_server_id,
    remoteServerName: row.remote_server_name,
    remotePeerName: row.remote_peer_name,
    remoteDelegationId: row.remote_delegation_id,
    remotePrincipalId: row.remote_principal_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

const TERMINAL: ReadonlySet<DelegationStatus> = new Set(['completed', 'failed', 'cancelled']);

export function isTerminalDelegation(status: DelegationStatus): boolean {
  return TERMINAL.has(status);
}

/** Columns a transition / patch may set (camelCase → column). */
const PATCH_COLUMNS = {
  toConversationId: 'to_conversation_id',
  exchangeConversationId: 'exchange_conversation_id',
  sentMessageId: 'sent_message_id',
  toMessageId: 'to_message_id',
  runId: 'run_id',
  resultExcerpt: 'result_excerpt',
  resultMessageId: 'result_message_id',
  resultCardId: 'result_card_id',
  errorText: 'error_text',
  taskText: 'task_text',
  remoteDirection: 'remote_direction',
  remoteServerId: 'remote_server_id',
  remoteServerName: 'remote_server_name',
  remotePeerName: 'remote_peer_name',
  remoteDelegationId: 'remote_delegation_id',
  remotePrincipalId: 'remote_principal_id',
} as const;

export type DelegationPatch = Partial<Record<keyof typeof PATCH_COLUMNS, string | null>> & {
  /** W6: the followed task ids (stored as JSON). */
  taskIds?: string[];
  /** Copied source attachments bound to the delivered task message (stored as JSON). */
  attachmentIds?: string[];
};

/** Non-terminal statuses (lifecycle, duplicate guard, recovery). */
const ACTIVE_SQL = "('submitted', 'working', 'awaiting_tasks')";

/** 委派结果 follow-up outbox 行（main 0101 delegation_followups）。 */
export interface DelegationFollowup {
  id: string;
  delegationId: string;
  botId: string;
  conversationId: string;
  event: string;
  text: string;
  status: 'pending' | 'delivering' | 'delivered' | 'failed';
  attempts: number;
  nextAttemptAt: number;
  lastError: string | null;
  createdAt: number;
  deliveredAt: number | null;
}

interface DelegationFollowupRow {
  id: string;
  delegation_id: string;
  bot_id: string;
  conversation_id: string;
  event: string;
  text: string;
  status: 'pending' | 'delivering' | 'delivered' | 'failed';
  attempts: number;
  next_attempt_at: number;
  last_error: string | null;
  created_at: number;
  delivered_at: number | null;
}

function rowToDelegationFollowup(row: DelegationFollowupRow): DelegationFollowup {
  return {
    id: row.id,
    delegationId: row.delegation_id,
    botId: row.bot_id,
    conversationId: row.conversation_id,
    event: row.event,
    text: row.text,
    status: row.status,
    attempts: row.attempts,
    nextAttemptAt: row.next_attempt_at,
    lastError: row.last_error,
    createdAt: row.created_at,
    deliveredAt: row.delivered_at,
  };
}

export class DelegationsService {
  /** Observer of every successful transition / patch (D73 P2: taint travels with a handoff). */
  #onMoved: ((delegation: Delegation) => void) | null = null;

  /** Registers the (single) transition observer; its errors never fail a transition. */
  onMoved(listener: (delegation: Delegation) => void): void {
    this.#onMoved = listener;
  }

  constructor(
    private readonly db: Database,
    private readonly clock: Clock,
  ) {}

  async create(
    input: {
      fromBotId: string;
      toBotId: string;
      fromConversationId: string;
      taskText: string;
      depth: number;
      fromRunId: string | null;
      intent?: DelegationIntent;
      /** 跨实例委派绑定字段（main 0097）；本地委派省略。 */
      remoteDirection?: DelegationRemoteDirection | null;
      remoteServerId?: string | null;
      remoteServerName?: string | null;
      remotePeerName?: string | null;
      remoteDelegationId?: string | null;
      /** 入站远程执行的归属主体（main 0098）；本地 / outbound 省略。 */
      remotePrincipalId?: string | null;
    },
    db: Database = this.db,
  ): Promise<Delegation> {
    const id = newId('dlg');
    const now = this.clock.now();
    await db
      .prepare(
        "insert into delegations (id, from_bot_id, to_bot_id, from_conversation_id, task_text, status, depth, from_run_id, intent, remote_direction, remote_server_id, remote_server_name, remote_peer_name, remote_delegation_id, remote_principal_id, created_at, updated_at) values (?, ?, ?, ?, ?, 'submitted', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        id,
        input.fromBotId,
        input.toBotId,
        input.fromConversationId,
        input.taskText,
        input.depth,
        input.fromRunId,
        input.intent ?? 'request',
        input.remoteDirection ?? null,
        input.remoteServerId ?? null,
        input.remoteServerName ?? null,
        input.remotePeerName ?? null,
        input.remoteDelegationId ?? null,
        input.remotePrincipalId ?? null,
        now,
        now,
      );
    return await this.getOrThrow(id);
  }

  async get(id: string, db: Database = this.db): Promise<Delegation | null> {
    const row = (await db.prepare('select * from delegations where id = ?').get(id)) as
      DelegationRow | undefined;
    return row ? rowToDelegation(row) : null;
  }

  async getOrThrow(id: string, db: Database = this.db): Promise<Delegation> {
    const delegation = await this.get(id, db);
    if (!delegation) throw new AppError('NOT_FOUND', `委派 ${id} 不存在`);
    return delegation;
  }

  /**
   * Legacy lookup: the newest delegation pointing at a `bot_direct`
   * conversation. D157 made `bot_direct` a persistent pair conversation shared
   * by many delegations, so a conversation no longer identifies one
   * delegation — callers resolve through the run / task instead
   * (`anyByRun` / `byTaskId`). Kept only as a fallback for legacy rows and
   * tests.
   */
  async byExchange(conversationId: string, db: Database = this.db): Promise<Delegation | null> {
    const row = (await db
      .prepare(
        'select * from delegations where exchange_conversation_id = ? order by created_at desc, id desc limit 1',
      )
      .get(conversationId)) as DelegationRow | undefined;
    return row ? rowToDelegation(row) : null;
  }

  /** Every delegation pointing at a `bot_direct` (pair) conversation, oldest first. */
  async allByExchange(conversationId: string, db: Database = this.db): Promise<Delegation[]> {
    const rows = (await db
      .prepare(
        'select * from delegations where exchange_conversation_id = ? order by created_at, id',
      )
      .all(conversationId)) as DelegationRow[];
    return rows.map(rowToDelegation);
  }

  /** D157: the delegation whose followed tasks include `taskId` (pair tasks). */
  async byTaskId(taskId: string, db: Database = this.db): Promise<Delegation | null> {
    const row = (await db
      .prepare(
        'select * from delegations where task_ids_json like ? order by created_at desc, id desc limit 1',
      )
      .get(`%"${taskId}"%`)) as DelegationRow | undefined;
    return row ? rowToDelegation(row) : null;
  }

  /**
   * D157: a delivery attempt found the pair mailbox busy after the transaction
   * wrote the trigger message — put the row back to `submitted` (the message
   * stays in the pair conversation and is reused on the FIFO retry).
   */
  async revertToSubmitted(id: string, db: Database = this.db): Promise<Delegation | null> {
    await db
      .prepare(
        "update delegations set status = 'submitted', run_id = null, updated_at = ? where id = ? and status = 'working'",
      )
      .run(this.clock.now(), id);
    return await this.get(id, db);
  }

  /** The `working` delegation B's run `runId` is executing (single-hop guard + settle hook). */
  async workingByRun(runId: string, db: Database = this.db): Promise<Delegation | null> {
    const row = (await db
      .prepare("select * from delegations where run_id = ? and status = 'working'")
      .get(runId)) as DelegationRow | undefined;
    return row ? rowToDelegation(row) : null;
  }

  /**
   * The delegation whose delegated run `runId` is, in any status (single-hop
   * guard: a delegated turn stays delegated after an fyi settled on delivery).
   */
  async anyByRun(runId: string, db: Database = this.db): Promise<Delegation | null> {
    const row = (await db
      .prepare('select * from delegations where run_id = ? order by created_at limit 1')
      .get(runId)) as DelegationRow | undefined;
    return row ? rowToDelegation(row) : null;
  }

  /** W6: delegations waiting for B's tasks, optionally only those to one bot. */
  async listAwaitingTasks(toBotId?: string, db: Database = this.db): Promise<Delegation[]> {
    const rows =
      toBotId === undefined
        ? await db
            .prepare(
              "select * from delegations where status = 'awaiting_tasks' order by created_at, id",
            )
            .all()
        : await db
            .prepare(
              "select * from delegations where status = 'awaiting_tasks' and to_bot_id = ? order by created_at, id",
            )
            .all(toBotId);
    return (rows as DelegationRow[]).map(rowToDelegation);
  }

  /** Undelivered delegations to one bot, oldest first (FIFO delivery). */
  async submittedFor(toBotId: string, db: Database = this.db): Promise<Delegation[]> {
    return (
      (await db
        .prepare(
          "select * from delegations where to_bot_id = ? and status = 'submitted' order by created_at, id",
        )
        .all(toBotId)) as DelegationRow[]
    ).map(rowToDelegation);
  }

  /**
   * Delivered-but-never-triggered delegations to one bot (`working` without a
   * run id — the crash hit between the append+working transaction and the
   * run-id backfill). Recovery re-delivers their existing message.
   */
  async stalledFor(toBotId: string, db: Database = this.db): Promise<Delegation[]> {
    return (
      (await db
        .prepare(
          "select * from delegations where to_bot_id = ? and status = 'working' and run_id is null order by created_at, id",
        )
        .all(toBotId)) as DelegationRow[]
    ).map(rowToDelegation);
  }

  /** Every non-terminal delegation (startup recovery). */
  async listActive(db: Database = this.db): Promise<Delegation[]> {
    return (
      (await db
        .prepare(`select * from delegations where status in ${ACTIVE_SQL} order by created_at, id`)
        .all()) as DelegationRow[]
    ).map(rowToDelegation);
  }

  /**
   * D114: the newest delegations where the bot is the sender or the receiver
   * (the `list_delegations` tool's data source), newest first. `status` and
   * `peerBotId` filter in SQL so the limit window never hides matching rows.
   */
  async listByBot(
    botId: string,
    options: { status?: 'active' | 'done' | 'all'; peerBotId?: string; limit?: number } = {},
    db: Database = this.db,
  ): Promise<Delegation[]> {
    const clauses = ['(from_bot_id = ? or to_bot_id = ?)'];
    const params: unknown[] = [botId, botId];
    if (options.peerBotId !== undefined) {
      clauses.push('(from_bot_id = ? or to_bot_id = ?)');
      params.push(options.peerBotId, options.peerBotId);
    }
    if (options.status === 'active') clauses.push(`status in ${ACTIVE_SQL}`);
    else if (options.status === 'done') clauses.push(`status not in ${ACTIVE_SQL}`);
    params.push(options.limit ?? 20);
    return (
      (await db
        .prepare(
          `select * from delegations where ${clauses.join(' and ')} order by created_at desc, id desc limit ?`,
        )
        .all(...params)) as DelegationRow[]
    ).map(rowToDelegation);
  }

  /**
   * 跨实例委派：按服务端 + 远程 id 找本地 inbound 行（同一 requestId 只建一行、
   * 只跑一次，重连对账的幂等依据）。
   */
  async findRemoteInbound(
    serverId: string,
    requestId: string,
    db: Database = this.db,
  ): Promise<Delegation | null> {
    const row = (await db
      .prepare(
        "select * from delegations where remote_direction = 'inbound' and remote_server_id = ? and remote_delegation_id = ? limit 1",
      )
      .get(serverId, requestId)) as DelegationRow | undefined;
    return row ? rowToDelegation(row) : null;
  }

  /** 跨实例委派：仍活跃的本地 outbound 行（重连对账；可按服务端过滤）。 */
  async listActiveRemoteOutbound(serverId?: string, db: Database = this.db): Promise<Delegation[]> {
    const rows =
      serverId === undefined
        ? await db
            .prepare(
              `select * from delegations where remote_direction = 'outbound' and status in ${ACTIVE_SQL} order by created_at, id`,
            )
            .all()
        : await db
            .prepare(
              `select * from delegations where remote_direction = 'outbound' and remote_server_id = ? and status in ${ACTIVE_SQL} order by created_at, id`,
            )
            .all(serverId);
    return (rows as DelegationRow[]).map(rowToDelegation);
  }

  /**
   * 某个主体发起的活跃远程 outbound 行（按源会话 owner_principal_id 归属过滤）：
   * 多客户端 / 团队端对账时只处理当前成员自己的远程委派，单用户（owner=NULL）不命中。
   */
  async listActiveRemoteOutboundForPrincipal(
    principalId: string,
    db: Database = this.db,
  ): Promise<Delegation[]> {
    const rows = (await db
      .prepare(
        `select d.* from delegations d
           join conversations c on c.id = d.from_conversation_id
          where d.remote_direction = 'outbound' and d.status in ${ACTIVE_SQL}
            and c.owner_principal_id = ?
          order by d.created_at, d.id`,
      )
      .all(principalId)) as DelegationRow[];
    return rows.map(rowToDelegation);
  }

  /** Non-terminal delegations touching a conversation on either side (lifecycle). */
  async listActiveForConversation(
    conversationId: string,
    db: Database = this.db,
  ): Promise<Delegation[]> {
    return (
      (await db
        .prepare(
          `select * from delegations where status in ${ACTIVE_SQL} and (from_conversation_id = ? or to_conversation_id = ? or exchange_conversation_id = ?)`,
        )
        .all(conversationId, conversationId, conversationId)) as DelegationRow[]
    ).map(rowToDelegation);
  }

  /** Non-terminal delegations where the bot is A or B (lifecycle). */
  async listActiveForBot(botId: string, db: Database = this.db): Promise<Delegation[]> {
    return (
      (await db
        .prepare(
          `select * from delegations where status in ${ACTIVE_SQL} and (from_bot_id = ? or to_bot_id = ?)`,
        )
        .all(botId, botId)) as DelegationRow[]
    ).map(rowToDelegation);
  }

  /** Non-terminal delegation from one A conversation to one B (duplicate guard). */
  async activeBetween(
    fromConversationId: string,
    toBotId: string,
    db: Database = this.db,
  ): Promise<Delegation | null> {
    // W6: a queued fyi (still `submitted` while B is busy) waits for no result
    // and does not block a request / question to the same bot.
    const row = (await db
      .prepare(
        `select * from delegations where status in ${ACTIVE_SQL} and intent <> 'fyi' and from_conversation_id = ? and to_bot_id = ? limit 1`,
      )
      .get(fromConversationId, toBotId)) as DelegationRow | undefined;
    return row ? rowToDelegation(row) : null;
  }

  /** W6 fyi throttle: a still-queued fyi from `fromBotId` to `toBotId` with the same text. */
  async queuedFyiWithText(
    fromBotId: string,
    toBotId: string,
    taskText: string,
    db: Database = this.db,
  ): Promise<Delegation | null> {
    const row = (await db
      .prepare(
        "select * from delegations where status = 'submitted' and intent = 'fyi' and from_bot_id = ? and to_bot_id = ? and task_text = ? limit 1",
      )
      .get(fromBotId, toBotId, taskText)) as DelegationRow | undefined;
    return row ? rowToDelegation(row) : null;
  }

  /** W6 fyi throttle: how many fyi one run of A has sent to `toBotId` (any status). */
  async countFyiFromRun(
    fromRunId: string,
    toBotId: string,
    db: Database = this.db,
  ): Promise<number> {
    const row = (await db
      .prepare(
        "select count(*) as n from delegations where intent = 'fyi' and from_run_id = ? and to_bot_id = ?",
      )
      .get(fromRunId, toBotId)) as { n: number };
    return row.n;
  }

  /** Whether a run created at least one delegation (`from_run_id`). */
  async hasFromRun(fromRunId: string, db: Database = this.db): Promise<boolean> {
    const row = await db
      .prepare('select 1 as found from delegations where from_run_id = ? limit 1')
      .get(fromRunId);
    return row !== undefined;
  }

  /**
   * Moves a delegation to `status` (and applies `patch`) iff it is currently in
   * one of `from`. Returns the updated row, or null when the row was already
   * elsewhere — callers racing the same delegation (cancel vs settle) lose
   * quietly instead of overwriting a terminal state.
   *
   * @param db Handle to run on; pass the transaction's tx to join it.
   */
  async transition(
    id: string,
    from: DelegationStatus[],
    status: DelegationStatus,
    patch: DelegationPatch = {},
    db: Database = this.db,
  ): Promise<Delegation | null> {
    const current = await this.get(id, db);
    if (current === null || !from.includes(current.status)) return null;
    const sets = ['status = ?', 'updated_at = ?'];
    const params: unknown[] = [status, this.clock.now()];
    for (const [key, column] of Object.entries(PATCH_COLUMNS)) {
      const value = patch[key as keyof typeof PATCH_COLUMNS];
      if (value !== undefined) {
        sets.push(`${column} = ?`);
        params.push(value);
      }
    }
    if (patch.taskIds !== undefined) {
      sets.push('task_ids_json = ?');
      params.push(JSON.stringify(patch.taskIds));
    }
    if (patch.attachmentIds !== undefined) {
      sets.push('attachments_json = ?');
      params.push(JSON.stringify(patch.attachmentIds));
    }
    const placeholders = from.map(() => '?').join(', ');
    const result = await db
      .prepare(
        `update delegations set ${sets.join(', ')} where id = ? and status in (${placeholders})`,
      )
      .run(...params, id, ...from);
    if (result.changes === 0) return null;
    const updated = await this.getOrThrow(id, db);
    try {
      this.#onMoved?.(updated);
    } catch {
      // an observer must never break the transition
    }
    return updated;
  }

  /** Patches bookkeeping columns without a status change (e.g. the sent card id). */
  async patch(id: string, patch: DelegationPatch, db: Database = this.db): Promise<Delegation> {
    const current = await this.getOrThrow(id, db);
    return (
      (await this.transition(id, [current.status], current.status, patch, db)) ??
      (await this.getOrThrow(id, db))
    );
  }

  // --- 委派结果 follow-up outbox（main 0101） ---------------------------------

  /**
   * 登记一条委派结果 follow-up（幂等：同一 `(delegation_id, event)` 只保留一行）。
   * 传事务句柄 `db` 可与状态转换同事务提交——转换成功与通知入队原子落盘，崩溃
   * 不会只落其中一半。
   */
  async enqueueFollowup(
    input: {
      delegationId: string;
      botId: string;
      conversationId: string;
      event: string;
      text: string;
    },
    db: Database = this.db,
  ): Promise<DelegationFollowup> {
    const now = this.clock.now();
    await db
      .prepare(
        "insert into delegation_followups (id, delegation_id, bot_id, conversation_id, event, text, status, attempts, next_attempt_at, created_at) values (?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?) on conflict(delegation_id, event) do nothing",
      )
      .run(
        newId('dlgf'),
        input.delegationId,
        input.botId,
        input.conversationId,
        input.event,
        input.text,
        now,
        now,
      );
    const row = (await db
      .prepare('select * from delegation_followups where delegation_id = ? and event = ? limit 1')
      .get(input.delegationId, input.event)) as DelegationFollowupRow;
    return rowToDelegationFollowup(row);
  }

  async getFollowup(id: string, db: Database = this.db): Promise<DelegationFollowup | null> {
    const row = (await db.prepare('select * from delegation_followups where id = ?').get(id)) as
      DelegationFollowupRow | undefined;
    return row === undefined ? null : rowToDelegationFollowup(row);
  }

  /** 所有仍待投递的 follow-up（含处理中的 delivering；查询 / 测试用）。 */
  async listPendingFollowups(db: Database = this.db): Promise<DelegationFollowup[]> {
    const rows = (await db
      .prepare(
        "select * from delegation_followups where status in ('pending', 'delivering') order by created_at, id",
      )
      .all()) as DelegationFollowupRow[];
    return rows.map(rowToDelegationFollowup);
  }

  /** 启动恢复可重放的到点 pending 行（遵守 next_attempt_at 退避）。 */
  async listDueFollowups(now: number, db: Database = this.db): Promise<DelegationFollowup[]> {
    const rows = (await db
      .prepare(
        "select * from delegation_followups where status = 'pending' and next_attempt_at <= ? order by created_at, id",
      )
      .all(now)) as DelegationFollowupRow[];
    return rows.map(rowToDelegationFollowup);
  }

  /** 启动恢复：上次进程崩溃遗留的 delivering 行退回 pending 后重放。 */
  async resetDeliveringFollowups(db: Database = this.db): Promise<void> {
    await db
      .prepare("update delegation_followups set status = 'pending' where status = 'delivering'")
      .run();
  }

  /**
   * 原子认领一条 pending 行（`pending` → `delivering`）：并发调用只有一个成功，
   * 失败返回 null 由调用方直接跳过，避免重复投递同一通知。
   */
  async claimFollowup(id: string, db: Database = this.db): Promise<DelegationFollowup | null> {
    const result = await db
      .prepare(
        "update delegation_followups set status = 'delivering' where id = ? and status = 'pending'",
      )
      .run(id);
    if (result.changes === 0) return null;
    return await this.getFollowup(id, db);
  }

  async markFollowupDelivered(id: string, db: Database = this.db): Promise<void> {
    await db
      .prepare(
        "update delegation_followups set status = 'delivered', delivered_at = ?, last_error = null where id = ? and status in ('pending', 'delivering')",
      )
      .run(this.clock.now(), id);
  }

  /** 记一次投递失败并推进退避时间；状态回到 pending（启动恢复仍会重放）。 */
  async recordFollowupFailure(
    id: string,
    input: { error: string; nextAttemptAt: number },
    db: Database = this.db,
  ): Promise<void> {
    await db
      .prepare(
        "update delegation_followups set status = 'pending', attempts = attempts + 1, last_error = ?, next_attempt_at = ? where id = ? and status in ('pending', 'delivering')",
      )
      .run(truncateWithEllipsis(input.error, 2000), input.nextAttemptAt, id);
  }
}
