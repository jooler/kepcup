import type { OkrGoal, OkrGoalStatus, OkrKeyResult } from '@kepcup/shared';
import { newId } from '@kepcup/shared';
import type { Database } from '../data/types.js';
import type { Clock } from '../infra/clock.js';

interface OkrGoalRow {
  id: string;
  bot_id: string;
  conversation_id: string | null;
  title: string;
  status: OkrGoalStatus;
  created_at: number;
  updated_at: number;
  completed_at: number | null;
  owner_principal_id: string | null;
  last_reminded_at: number | null;
}

interface OkrKeyResultRow {
  id: string;
  goal_id: string;
  title: string;
  done: number;
  done_at: number | null;
  created_at: number;
  updated_at: number;
  owner_principal_id: string | null;
}

/**
 * A key result row plus the ownership column that stays out of the shared RPC
 * shape: the owning human principal. Absent / null = single-user status quo.
 */
export interface StoredOkrKeyResult extends OkrKeyResult {
  ownerPrincipalId?: string | null;
}

/**
 * A goal row with its key results inlined and the internal reminder marker
 * (`lastRemindedAt`): the time this goal was last named by an idle reminder.
 * Non-null = don't remind again until the goal / a key result changes or the
 * bot has new task activity.
 */
export interface StoredOkrGoal extends OkrGoal {
  conversationId: string | null;
  lastRemindedAt: number | null;
  ownerPrincipalId?: string | null;
}

function rowToKeyResult(row: OkrKeyResultRow): StoredOkrKeyResult {
  return {
    id: row.id,
    goalId: row.goal_id,
    title: row.title,
    done: row.done !== 0,
    doneAt: row.done_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.owner_principal_id !== null ? { ownerPrincipalId: row.owner_principal_id } : {}),
  };
}

function rowToGoal(row: OkrGoalRow, keyResults: StoredOkrKeyResult[]): StoredOkrGoal {
  return {
    id: row.id,
    botId: row.bot_id,
    title: row.title,
    status: row.status,
    completedAt: row.completed_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    keyResults,
    conversationId: row.conversation_id,
    lastRemindedAt: row.last_reminded_at,
    ...(row.owner_principal_id !== null ? { ownerPrincipalId: row.owner_principal_id } : {}),
  };
}

/** Strip the internal fields so the shared schema shape is what RPC / tools see. */
export function toOkrGoal(goal: StoredOkrGoal): OkrGoal {
  return {
    id: goal.id,
    botId: goal.botId,
    title: goal.title,
    status: goal.status,
    completedAt: goal.completedAt,
    createdAt: goal.createdAt,
    updatedAt: goal.updatedAt,
    keyResults: goal.keyResults.map((kr) => ({
      id: kr.id,
      goalId: kr.goalId,
      title: kr.title,
      done: kr.done,
      doneAt: kr.doneAt,
      createdAt: kr.createdAt,
      updatedAt: kr.updatedAt,
    })),
  };
}

export type OkrListScope = 'all' | 'active' | 'done';

export interface ListOkrGoalsFilter {
  botId: string;
  /** all（缺省）= 全部目标；active / done 只看对应状态。 */
  scope?: OkrListScope | undefined;
  /** 62.11 C13：传入时只返回该主体拥有的行；缺省 = 不过滤（单用户现状）。 */
  ownerPrincipalId?: string | undefined;
}

export interface InsertOkrGoalInput {
  botId: string;
  conversationId?: string | null | undefined;
  title: string;
  ownerPrincipalId?: string | null | undefined;
}

export interface InsertOkrKeyResultInput {
  goalId: string;
  title: string;
  ownerPrincipalId?: string | null | undefined;
}

export interface UpdateOkrKeyResultPatch {
  title?: string | undefined;
  done?: boolean | undefined;
}

/**
 * Data access for the OKR tables (main.db): `okr_goals` + `okr_key_results`.
 * Pure persistence — length limits, status derivation, events and reminder
 * marker semantics live in OkrService.
 *
 * Ordering: active goals first, newest created first (`status asc, created_at
 * desc, id desc` — 'active' sorts before 'completed'), matching okr_goals_order.
 * Key results keep creation order (`created_at asc, id asc`).
 */
export class OkrStore {
  constructor(
    private readonly db: Database,
    private readonly clock: Clock,
  ) {}

  async insertGoal(input: InsertOkrGoalInput): Promise<StoredOkrGoal> {
    const id = newId('okr');
    const now = this.clock.now();
    await this.db
      .prepare(
        `insert into okr_goals (id, bot_id, conversation_id, title, status, created_at, updated_at, completed_at, owner_principal_id, last_reminded_at)
         values (?, ?, ?, ?, 'active', ?, ?, null, ?, null)`,
      )
      .run(
        id,
        input.botId,
        input.conversationId ?? null,
        input.title,
        now,
        now,
        input.ownerPrincipalId ?? null,
      );
    const goal = await this.getGoal(id);
    if (goal === null) throw new Error(`okr goal ${id} disappeared after insert`);
    return goal;
  }

  async insertKeyResult(input: InsertOkrKeyResultInput): Promise<StoredOkrKeyResult> {
    const id = newId('okrk');
    const now = this.clock.now();
    await this.db
      .prepare(
        `insert into okr_key_results (id, goal_id, title, done, done_at, created_at, updated_at, owner_principal_id)
         values (?, ?, ?, 0, null, ?, ?, ?)`,
      )
      .run(id, input.goalId, input.title, now, now, input.ownerPrincipalId ?? null);
    const kr = await this.getKeyResult(id);
    if (kr === null) throw new Error(`okr key result ${id} disappeared after insert`);
    return kr;
  }

  async getGoal(id: string): Promise<StoredOkrGoal | null> {
    const row = (await this.db.prepare('select * from okr_goals where id = ?').get(id)) as
      OkrGoalRow | undefined;
    if (row === undefined) return null;
    return rowToGoal(row, await this.listKeyResults(id));
  }

  async getKeyResult(id: string): Promise<StoredOkrKeyResult | null> {
    const row = (await this.db.prepare('select * from okr_key_results where id = ?').get(id)) as
      OkrKeyResultRow | undefined;
    return row === undefined ? null : rowToKeyResult(row);
  }

  async listKeyResults(goalId: string): Promise<StoredOkrKeyResult[]> {
    const rows = (await this.db
      .prepare('select * from okr_key_results where goal_id = ? order by created_at asc, id asc')
      .all(goalId)) as OkrKeyResultRow[];
    return rows.map(rowToKeyResult);
  }

  async countKeyResults(goalId: string): Promise<number> {
    const row = (await this.db
      .prepare('select count(*) as n from okr_key_results where goal_id = ?')
      .get(goalId)) as { n: number } | undefined;
    return Number(row?.n ?? 0);
  }

  async listGoals(filter: ListOkrGoalsFilter): Promise<StoredOkrGoal[]> {
    const where: string[] = ['bot_id = ?'];
    const params: Array<string | number> = [filter.botId];
    if (filter.scope === 'active') where.push("status = 'active'");
    else if (filter.scope === 'done') where.push("status = 'completed'");
    if (filter.ownerPrincipalId !== undefined) {
      where.push('owner_principal_id = ?');
      params.push(filter.ownerPrincipalId);
    }
    const rows = (await this.db
      .prepare(
        `select * from okr_goals where ${where.join(' and ')} order by status asc, created_at desc, id desc`,
      )
      .all(...params)) as OkrGoalRow[];
    if (rows.length === 0) return [];
    const keyResultsByGoal = await this.#keyResultsOf(rows.map((row) => row.id));
    return rows.map((row) => rowToGoal(row, keyResultsByGoal.get(row.id) ?? []));
  }

  /** Lightweight COUNT of goals for one bot (doneCount / active count). */
  async countGoals(
    botId: string,
    status: 'all' | 'active' | 'done' = 'all',
    ownerPrincipalId?: string,
  ): Promise<number> {
    const where: string[] = ['bot_id = ?'];
    const params: Array<string | number> = [botId];
    if (status === 'active') where.push("status = 'active'");
    else if (status === 'done') where.push("status = 'completed'");
    if (ownerPrincipalId !== undefined) {
      where.push('owner_principal_id = ?');
      params.push(ownerPrincipalId);
    }
    const row = (await this.db
      .prepare(`select count(*) as n from okr_goals where ${where.join(' and ')}`)
      .get(...params)) as { n: number } | undefined;
    return Number(row?.n ?? 0);
  }

  async updateGoalTitle(id: string, title: string): Promise<void> {
    const now = this.clock.now();
    await this.db
      .prepare('update okr_goals set title = ?, updated_at = ? where id = ?')
      .run(title, now, id);
  }

  /**
   * Status derivation write: sets status / completed_at / updated_at. The
   * reminder marker (`last_reminded_at`) is cleared only when
   * `clearReminderMark` is true (key-result add / delete / done flip or a
   * derived status flip) — title-only edits keep it.
   */
  async setGoalStatus(
    id: string,
    status: OkrGoalStatus,
    completedAt: number | null,
    clearReminderMark: boolean,
  ): Promise<void> {
    const now = this.clock.now();
    const reminderSql = clearReminderMark ? ', last_reminded_at = null' : '';
    await this.db
      .prepare(
        `update okr_goals set status = ?, completed_at = ?, updated_at = ?${reminderSql} where id = ?`,
      )
      .run(status, completedAt, now, id);
  }

  async updateKeyResult(id: string, patch: UpdateOkrKeyResultPatch): Promise<void> {
    const current = await this.getKeyResult(id);
    if (current === null) return;
    const now = this.clock.now();
    const nextTitle = patch.title ?? current.title;
    const nextDone = patch.done ?? current.done;
    const doneChanged = nextDone !== current.done;
    const doneAt = nextDone ? (doneChanged ? now : current.doneAt) : null;
    await this.db
      .prepare(
        'update okr_key_results set title = ?, done = ?, done_at = ?, updated_at = ? where id = ?',
      )
      .run(nextTitle, nextDone ? 1 : 0, doneAt, now, id);
  }

  async deleteKeyResult(id: string): Promise<boolean> {
    return (await this.db.prepare('delete from okr_key_results where id = ?').run(id)).changes > 0;
  }

  /** Hard delete a goal together with all of its key results. */
  async deleteGoal(id: string): Promise<boolean> {
    await this.db.prepare('delete from okr_key_results where goal_id = ?').run(id);
    return (await this.db.prepare('delete from okr_goals where id = ?').run(id)).changes > 0;
  }

  /** Clear the reminder markers of every goal of one bot (new task activity). */
  async clearReminderMarksForBot(botId: string): Promise<void> {
    await this.db
      .prepare(
        'update okr_goals set last_reminded_at = null where bot_id = ? and last_reminded_at is not null',
      )
      .run(botId);
  }

  /** Hard delete every OKR row of one bot (bot deletion cascade). */
  async deleteByBot(botId: string): Promise<void> {
    await this.db
      .prepare(
        'delete from okr_key_results where goal_id in (select id from okr_goals where bot_id = ?)',
      )
      .run(botId);
    await this.db.prepare('delete from okr_goals where bot_id = ?').run(botId);
  }

  /** Record that these goals were named by an idle reminder. */
  async markReminded(goalIds: readonly string[], at: number): Promise<void> {
    if (goalIds.length === 0) return;
    const placeholders = goalIds.map(() => '?').join(', ');
    await this.db
      .prepare(`update okr_goals set last_reminded_at = ? where id in (${placeholders})`)
      .run(at, ...goalIds);
  }

  /**
   * Active goals that have never been reminded (or whose mark was cleared) and
   * still have at least one undone key result. Goals without any key result are
   * excluded: there is nothing to check off, so no reminder. Optionally
   * narrowed to one bot.
   */
  async listRemindableGoals(botId?: string): Promise<StoredOkrGoal[]> {
    const clauses = [
      "g.status = 'active'",
      'g.last_reminded_at is null',
      'exists (select 1 from okr_key_results k where k.goal_id = g.id and k.done = 0)',
    ];
    const params: string[] = [];
    if (botId !== undefined) {
      clauses.push('g.bot_id = ?');
      params.push(botId);
    }
    const rows = (await this.db
      .prepare(
        `select g.* from okr_goals g where ${clauses.join(' and ')} order by g.created_at asc, g.id asc`,
      )
      .all(...params)) as OkrGoalRow[];
    if (rows.length === 0) return [];
    const keyResultsByGoal = await this.#keyResultsOf(rows.map((row) => row.id));
    return rows.map((row) => rowToGoal(row, keyResultsByGoal.get(row.id) ?? []));
  }

  async #keyResultsOf(goalIds: readonly string[]): Promise<Map<string, StoredOkrKeyResult[]>> {
    const map = new Map<string, StoredOkrKeyResult[]>();
    if (goalIds.length === 0) return map;
    const placeholders = goalIds.map(() => '?').join(', ');
    const rows = (await this.db
      .prepare(
        `select * from okr_key_results where goal_id in (${placeholders}) order by created_at asc, id asc`,
      )
      .all(...goalIds)) as OkrKeyResultRow[];
    for (const row of rows) {
      const kr = rowToKeyResult(row);
      const list = map.get(kr.goalId);
      if (list === undefined) map.set(kr.goalId, [kr]);
      else list.push(kr);
    }
    return map;
  }
}
