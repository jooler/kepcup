import type {
  Todo,
  TodoAssignee,
  TodoRun,
  TodoRunStatus,
  TodoSource,
  TodoStatus,
} from '@kepcup/shared';
import { WORKBENCH_POSITION_STEP, newId } from '@kepcup/shared';
import type { Database } from '../data/types.js';
import { sqlLikeInsensitive } from '../domain/dialect.js';
import type { Clock } from '../infra/clock.js';

interface TodoRow {
  id: string;
  title: string;
  notes: string;
  assignee_bot_id: string | null;
  assignee_project_id: string | null;
  status: TodoStatus;
  source: TodoSource;
  memo_id: string | null;
  blocked_reason: string | null;
  pending_when: string | null;
  created_at: number;
  updated_at: number;
  closed_at: number | null;
  position: number;
  owner_principal_id: string | null;
}

interface TodoRunRow {
  id: string;
  todo_id: string;
  conversation_id: string;
  message_id: string | null;
  status: TodoRunStatus;
  result_message_id: string | null;
  dispatched_at: number;
  settled_at: number | null;
}

/**
 * Executor encoding (docs/design/39-workbench.md §4.1; D92 T1a renamed the column): a
 * project assignee has `assignee_project_id` set (`assignee_bot_id` = optional lead
 * override); a bot assignee has only `assignee_bot_id`; both empty = unassigned.
 */
function assigneeFromRow(row: TodoRow): TodoAssignee | null {
  if (row.assignee_project_id !== null) {
    return {
      kind: 'project',
      projectId: row.assignee_project_id,
      leadBotId: row.assignee_bot_id,
    };
  }
  if (row.assignee_bot_id !== null) return { kind: 'bot', botId: row.assignee_bot_id };
  return null;
}

function assigneeToColumns(assignee: TodoAssignee | null): {
  botId: string | null;
  projectId: string | null;
} {
  if (assignee === null) return { botId: null, projectId: null };
  if (assignee.kind === 'bot') return { botId: assignee.botId, projectId: null };
  return { botId: assignee.leadBotId, projectId: assignee.projectId };
}

/**
 * A todo row plus the ownership column that stays out of the shared RPC shape
 * (62.11 C13): the owning human principal. Absent / null = the single-user
 * status quo (ownerless rows carry no key, so the mapped shape is unchanged).
 */
export interface StoredTodo extends Todo {
  ownerPrincipalId?: string | null;
}

export function rowToTodo(row: TodoRow): StoredTodo {
  return {
    id: row.id,
    title: row.title,
    notes: row.notes,
    assignee: assigneeFromRow(row),
    status: row.status,
    source: row.source,
    memoId: row.memo_id,
    blockedReason: row.blocked_reason,
    pendingWhen: row.pending_when,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    closedAt: row.closed_at,
    position: row.position,
    ...(row.owner_principal_id !== null ? { ownerPrincipalId: row.owner_principal_id } : {}),
  };
}

export function rowToTodoRun(row: TodoRunRow): TodoRun {
  return {
    id: row.id,
    todoId: row.todo_id,
    conversationId: row.conversation_id,
    messageId: row.message_id,
    status: row.status,
    resultMessageId: row.result_message_id,
    dispatchedAt: row.dispatched_at,
    settledAt: row.settled_at,
  };
}

export interface InsertTodoInput {
  title: string;
  notes?: string | undefined;
  assignee?: TodoAssignee | null | undefined;
  /** Defaults to 'draft'. */
  status?: TodoStatus | undefined;
  source: TodoSource;
  memoId?: string | null | undefined;
  blockedReason?: string | null | undefined;
  /**
   * 62.11 C13：归属主体（调用者）。缺省 / null = 单用户现状（NULL 行）。
   */
  ownerPrincipalId?: string | null | undefined;
}

export interface UpdateTodoPatch {
  title?: string;
  notes?: string;
  /** null = unassigned. */
  assignee?: TodoAssignee | null;
  status?: TodoStatus;
  /** Set to 'butler' once the butler rewrote the title / notes (content provenance, see TodoSource). */
  source?: TodoSource;
  blockedReason?: string | null;
  /** Time set before an executor exists; null clears it (see Todo.pendingWhen). */
  pendingWhen?: string | null;
  /** Explicit done / cancelled time; omitted = derived from `status` (set / cleared by the store). */
  closedAt?: number | null;
}

export interface ListTodosFilter {
  statuses?: readonly TodoStatus[] | undefined;
  /** Substring match on title and notes (LIKE; P0 volumes are in the low thousands). */
  query?: string | undefined;
  /**
   * Hide done / cancelled todos closed before this time (UTC ms); omit to list
   * closed todos of any age.
   */
  closedAfter?: number | undefined;
  /**
   * Hide todos that have a board_cards row. TodoService.list sets this so the
   * workbench RPC and the butler never see cards. Reconcile does not.
   */
  excludeBoardCards?: boolean | undefined;
  /**
   * 62.11 C13：传入时只返回该主体拥有的行（owner_principal_id = ?）；
   * 缺省 = 不过滤（单用户现状）。
   */
  ownerPrincipalId?: string | undefined;
}

export interface InsertTodoRunInput {
  todoId: string;
  conversationId: string;
  messageId?: string | null | undefined;
  /** Defaults to 'dispatched'. */
  status?: TodoRunStatus | undefined;
}

export interface UpdateTodoRunPatch {
  messageId?: string | null;
  status?: TodoRunStatus;
  resultMessageId?: string | null;
  settledAt?: number | null;
}

export const CLOSED_TODO_STATUSES: readonly TodoStatus[] = ['done', 'cancelled'];

/** Escapes LIKE wildcards so user queries match literally (paired with `escape '\\'`). */
export function likePattern(query: string): string {
  return `%${query.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
}

/**
 * Data access for the todos / todo_runs tables (main.db, docs/dev/03-data-model.md
 * "todos"). Pure persistence — the state machine, validation, scheduling and
 * dispatch live in TodoService.
 */
export class TodoStore {
  constructor(
    private readonly db: Database,
    private readonly clock: Clock,
  ) {}

  async insert(input: InsertTodoInput, db: Database = this.db): Promise<StoredTodo> {
    const id = newId('todo');
    const now = this.clock.now();
    const status = input.status ?? 'draft';
    const { botId, projectId } = assigneeToColumns(input.assignee ?? null);
    await db
      .prepare(
        `insert into todos
           (id, title, notes, assignee_bot_id, assignee_project_id, status, source,
            memo_id, blocked_reason, pending_when, created_at, updated_at, closed_at, position,
            owner_principal_id)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.title,
        input.notes ?? '',
        botId,
        projectId,
        status,
        input.source,
        input.memoId ?? null,
        input.blockedReason ?? null,
        null,
        now,
        now,
        CLOSED_TODO_STATUSES.includes(status) ? now : null,
        await this.#nextLanePosition(input.assignee ?? null, db),
        input.ownerPrincipalId ?? null,
      );
    return await this.#getOrThrow(id, db);
  }

  async get(id: string, db: Database = this.db): Promise<StoredTodo | null> {
    const row = (await db.prepare('select * from todos where id = ?').get(id)) as
      TodoRow | undefined;
    return row ? rowToTodo(row) : null;
  }

  async #getOrThrow(id: string, db: Database = this.db): Promise<StoredTodo> {
    const todo = await this.get(id, db);
    if (todo === null) throw new Error(`todo ${id} disappeared after insert`);
    return todo;
  }

  /** Partial update; bumps `updated_at`. Returns null when the todo does not exist. */
  async update(
    id: string,
    patch: UpdateTodoPatch,
    db: Database = this.db,
  ): Promise<StoredTodo | null> {
    const current = await this.get(id, db);
    if (current === null) return null;
    const assignee = patch.assignee !== undefined ? patch.assignee : current.assignee;
    const { botId, projectId } = assigneeToColumns(assignee);
    // closed_at follows the status: set on entering done / cancelled, cleared on leaving them
    // (an explicit patch value wins).
    const nextStatus = patch.status ?? current.status;
    const now = this.clock.now();
    const derivedClosedAt = !CLOSED_TODO_STATUSES.includes(nextStatus)
      ? null
      : CLOSED_TODO_STATUSES.includes(current.status)
        ? current.closedAt
        : now;
    const closedAt = patch.closedAt !== undefined ? patch.closedAt : derivedClosedAt;
    await db
      .prepare(
        `update todos set title = ?, notes = ?, assignee_bot_id = ?, assignee_project_id = ?,
           status = ?, source = ?, blocked_reason = ?, pending_when = ?, closed_at = ?, updated_at = ?
         where id = ?`,
      )
      .run(
        patch.title ?? current.title,
        patch.notes ?? current.notes,
        botId,
        projectId,
        nextStatus,
        patch.source ?? current.source,
        patch.blockedReason !== undefined ? patch.blockedReason : current.blockedReason,
        patch.pendingWhen !== undefined ? patch.pendingWhen : current.pendingWhen,
        closedAt,
        now,
        id,
      );
    return await this.get(id, db);
  }

  /**
   * Who last set the todo's schedule ('user' | 'butler'); null = never scheduled. Kept out of the
   * shared `Todo` — it only decides how a due dispatch is attributed. Does not bump `updated_at`.
   */
  async scheduledBy(id: string, db: Database = this.db): Promise<TodoSource | null> {
    const row = (await db.prepare('select scheduled_by from todos where id = ?').get(id)) as
      { scheduled_by: TodoSource | null } | undefined;
    return row?.scheduled_by ?? null;
  }

  async setScheduledBy(
    id: string,
    actor: TodoSource | null,
    db: Database = this.db,
  ): Promise<void> {
    await db.prepare('update todos set scheduled_by = ? where id = ?').run(actor, id);
  }

  /** Hard delete (cascades todo_runs; schedules.todo_id is set null). Tools never call it. */
  async delete(id: string, db: Database = this.db): Promise<boolean> {
    return (await db.prepare('delete from todos where id = ?').run(id)).changes > 0;
  }

  /** Most recently updated first. */
  async list(filter: ListTodosFilter = {}, db: Database = this.db): Promise<StoredTodo[]> {
    const where: string[] = [];
    const params: Array<string | number> = [];
    if (filter.statuses !== undefined) {
      if (filter.statuses.length === 0) return [];
      where.push(`status in (${filter.statuses.map(() => '?').join(', ')})`);
      params.push(...filter.statuses);
    }
    if (filter.query !== undefined && filter.query.trim() !== '') {
      where.push(
        `(${sqlLikeInsensitive(db.dialect, 'title')} ? escape '\\' or ${sqlLikeInsensitive(db.dialect, 'notes')} ? escape '\\')`,
      );
      const pattern = likePattern(filter.query.trim());
      params.push(pattern, pattern);
    }
    if (filter.closedAfter !== undefined) {
      where.push("(status not in ('done', 'cancelled') or coalesce(closed_at, updated_at) >= ?)");
      params.push(filter.closedAfter);
    }
    if (filter.excludeBoardCards === true) {
      where.push('id not in (select todo_id from board_cards)');
    }
    if (filter.ownerPrincipalId !== undefined) {
      where.push('owner_principal_id = ?');
      params.push(filter.ownerPrincipalId);
    }
    const clause = where.length > 0 ? `where ${where.join(' and ')}` : '';
    return (
      (await db
        .prepare(`select * from todos ${clause} order by updated_at desc, id desc`)
        .all(...params)) as TodoRow[]
    ).map(rowToTodo);
  }

  // --- 工作台拖拽排序（D90 §5.2） ----------------------------------------------

  /** SQL 谓词：该执行者的道（未指派 / Bot / 项目组；Bot 道不含项目组覆盖行）。 */
  #laneWhere(assignee: TodoAssignee | null): { where: string; params: string[] } {
    if (assignee === null) {
      return { where: 'assignee_bot_id is null and assignee_project_id is null', params: [] };
    }
    if (assignee.kind === 'bot') {
      return {
        where: 'assignee_bot_id = ? and assignee_project_id is null',
        params: [assignee.botId],
      };
    }
    return { where: 'assignee_project_id = ?', params: [assignee.projectId] };
  }

  /**
   * One lane's open todos as the workbench shows them (no board cards), ordered
   * by the manual drag key ascending (backfilled from the status order).
   */
  async listLaneOpen(assignee: TodoAssignee | null, db: Database = this.db): Promise<StoredTodo[]> {
    const lane = this.#laneWhere(assignee);
    return (
      (await db
        .prepare(
          `select * from todos where ${lane.where}
             and status not in ('done', 'cancelled')
             and id not in (select todo_id from board_cards)
           order by position asc, id desc`,
        )
        .all(...lane.params)) as TodoRow[]
    ).map(rowToTodo);
  }

  /** Persist a whole renumbered (or partially recomputed) position list. */
  async updatePositions(
    pairs: ReadonlyArray<{ id: string; position: number }>,
    db: Database = this.db,
  ): Promise<void> {
    await db.transaction(async (tx) => {
      const stmt = tx.prepare('update todos set position = ? where id = ?');
      for (const pair of pairs) await stmt.run(pair.position, pair.id);
    });
  }

  /** 新事项插到道顶：取道内最小 position 之前（道空则从步长起步）。 */
  async #nextLanePosition(assignee: TodoAssignee | null, db: Database = this.db): Promise<number> {
    const lane = this.#laneWhere(assignee);
    const row = (await db
      .prepare(
        `select min(position) as m from todos
         where ${lane.where}
           and status not in ('done', 'cancelled')
           and id not in (select todo_id from board_cards)`,
      )
      .get(...lane.params)) as { m: number | null };
    return row.m === null ? WORKBENCH_POSITION_STEP : row.m - WORKBENCH_POSITION_STEP;
  }

  /** Todos whose executor is this bot (bot assignee or project lead override). */
  async listByAssigneeBot(botId: string, db: Database = this.db): Promise<StoredTodo[]> {
    return (
      (await db
        .prepare('select * from todos where assignee_bot_id = ? order by updated_at desc, id desc')
        .all(botId)) as TodoRow[]
    ).map(rowToTodo);
  }

  /** Todos assigned to this project conversation. */
  async listByAssigneeProject(projectId: string, db: Database = this.db): Promise<StoredTodo[]> {
    return (
      (await db
        .prepare(
          'select * from todos where assignee_project_id = ? order by updated_at desc, id desc',
        )
        .all(projectId)) as TodoRow[]
    ).map(rowToTodo);
  }

  /**
   * D88 handover: move every open todo of `fromBotId` (bot executor or lead override) to `toBotId`.
   * Closed (done / cancelled) todos keep their historical executor.
   */
  async reassignBot(fromBotId: string, toBotId: string, db: Database = this.db): Promise<number> {
    return (
      await db
        .prepare(
          `update todos set assignee_bot_id = ?, updated_at = ?
         where assignee_bot_id = ? and status not in ('done', 'cancelled')`,
        )
        .run(toBotId, this.clock.now(), fromBotId)
    ).changes;
  }

  // --- todo_runs -------------------------------------------------------------

  async insertRun(input: InsertTodoRunInput, db: Database = this.db): Promise<TodoRun> {
    const id = newId('tdr');
    await db
      .prepare(
        `insert into todo_runs
           (id, todo_id, conversation_id, message_id, status, result_message_id,
            dispatched_at, settled_at)
         values (?, ?, ?, ?, ?, null, ?, null)`,
      )
      .run(
        id,
        input.todoId,
        input.conversationId,
        input.messageId ?? null,
        input.status ?? 'dispatched',
        this.clock.now(),
      );
    const run = await this.getRun(id, db);
    if (run === null) throw new Error(`todo run ${id} disappeared after insert`);
    return run;
  }

  async getRun(id: string, db: Database = this.db): Promise<TodoRun | null> {
    const row = (await db.prepare('select * from todo_runs where id = ?').get(id)) as
      TodoRunRow | undefined;
    return row ? rowToTodoRun(row) : null;
  }

  async updateRun(
    id: string,
    patch: UpdateTodoRunPatch,
    db: Database = this.db,
  ): Promise<TodoRun | null> {
    const current = await this.getRun(id, db);
    if (current === null) return null;
    // settled_at follows the status: stamped when the run first leaves `dispatched`, cleared
    // if it goes back (an explicit patch value wins).
    const nextStatus = patch.status ?? current.status;
    let settledAt = current.settledAt;
    if (nextStatus === 'dispatched') settledAt = null;
    else if (settledAt === null) settledAt = this.clock.now();
    if (patch.settledAt !== undefined) settledAt = patch.settledAt;
    await db
      .prepare(
        `update todo_runs set message_id = ?, status = ?, result_message_id = ?, settled_at = ?
         where id = ?`,
      )
      .run(
        patch.messageId !== undefined ? patch.messageId : current.messageId,
        nextStatus,
        patch.resultMessageId !== undefined ? patch.resultMessageId : current.resultMessageId,
        settledAt,
        id,
      );
    return await this.getRun(id, db);
  }

  /** Every run of a todo, newest dispatch first. */
  async listRuns(todoId: string, db: Database = this.db): Promise<TodoRun[]> {
    return (
      (await db
        .prepare('select * from todo_runs where todo_id = ? order by dispatched_at desc, id desc')
        .all(todoId)) as TodoRunRow[]
    ).map(rowToTodoRun);
  }

  async lastRun(todoId: string, db: Database = this.db): Promise<TodoRun | null> {
    const row = (await db
      .prepare(
        'select * from todo_runs where todo_id = ? order by dispatched_at desc, id desc limit 1',
      )
      .get(todoId)) as TodoRunRow | undefined;
    return row ? rowToTodoRun(row) : null;
  }

  /** Runs dispatched into one conversation that are not settled yet (delivery tracking). */
  async listOpenRunsForConversation(
    conversationId: string,
    db: Database = this.db,
  ): Promise<TodoRun[]> {
    return (
      (await db
        .prepare(
          "select * from todo_runs where conversation_id = ? and status = 'dispatched' order by dispatched_at, id",
        )
        .all(conversationId)) as TodoRunRow[]
    ).map(rowToTodoRun);
  }
}
