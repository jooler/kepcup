import {
  newId,
  watchConditionSchema,
  watchSourceSchema,
  type Watch,
  type WatchCondition,
  type WatchSource,
  type WatchStatus,
} from '@kepcup/shared';
import type { Database } from '../data/types.js';
import type { Clock } from '../infra/clock.js';

interface WatchRow {
  id: string;
  bot_id: string;
  conversation_id: string;
  source_json: string;
  condition_json: string;
  interval_sec: number;
  status: WatchStatus;
  last_hash: string | null;
  last_quiet_hash: string | null;
  last_text: string | null;
  last_matched: number;
  alert_seq: number;
  alert_times_json: string;
  failures: number;
  last_error: string | null;
  last_checked_at: number | null;
  next_check_at: number;
  version: number;
  created_at: number;
  updated_at: number;
  owner_principal_id: string | null;
}

/**
 * A watch row plus what stays out of the RPC shape: the previous page lines
 * (diff base) and the alert times of the last 24 hours (alert cap).
 */
export interface StoredWatch extends Watch {
  lastText: string | null;
  alertTimes: number[];
  /**
   * 62.11 C13：归属主体（创建调用者），缺省 / null = 单用户现状（无归属的
   * 行不带该键，映射形状不变）。提醒唤醒的 run 主体与 watch.updated 载荷的
   * ownerPrincipalId 都取自它。
   */
  ownerPrincipalId?: string | null;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function parseAlertTimes(text: string): number[] {
  const value = parseJson(text);
  return Array.isArray(value)
    ? value.filter((n): n is number => typeof n === 'number' && Number.isFinite(n))
    : [];
}

/** The row as a watch, or an error message when its JSON columns do not parse. */
function rowToWatch(row: WatchRow): StoredWatch | string {
  const source = watchSourceSchema.safeParse(parseJson(row.source_json));
  if (!source.success) return `source_json: ${source.error.issues[0]?.message ?? 'invalid'}`;
  const condition = watchConditionSchema.safeParse(parseJson(row.condition_json));
  if (!condition.success) {
    return `condition_json: ${condition.error.issues[0]?.message ?? 'invalid'}`;
  }
  return {
    id: row.id,
    botId: row.bot_id,
    conversationId: row.conversation_id,
    source: source.data,
    condition: condition.data,
    intervalSec: row.interval_sec,
    status: row.status,
    lastHash: row.last_hash,
    lastQuietHash: row.last_quiet_hash,
    lastText: row.last_text,
    lastMatched: row.last_matched !== 0,
    alertSeq: row.alert_seq,
    alertTimes: parseAlertTimes(row.alert_times_json),
    failures: row.failures,
    lastError: row.last_error,
    lastCheckedAt: row.last_checked_at,
    nextCheckAt: row.next_check_at,
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.owner_principal_id !== null ? { ownerPrincipalId: row.owner_principal_id } : {}),
  };
}

/** Public shape (no stored page text). */
export function publicWatch(watch: StoredWatch): Watch {
  const { lastText: _omitText, alertTimes: _omitTimes, ...rest } = watch;
  return rest;
}

export interface InsertWatchInput {
  botId: string;
  conversationId: string;
  source: WatchSource;
  condition: WatchCondition;
  intervalSec: number;
  nextCheckAt: number;
  /** 62.11 C13：归属主体（创建调用者）。缺省 / null = 单用户现状（NULL 行）。 */
  ownerPrincipalId?: string | null;
}

/** Fields a CAS write may change (`version` and `updated_at` are bumped by the store). */
export interface WatchPatch {
  status?: WatchStatus;
  lastHash?: string | null;
  lastQuietHash?: string | null;
  lastText?: string | null;
  lastMatched?: boolean;
  alertSeq?: number;
  alertTimes?: number[];
  failures?: number;
  lastError?: string | null;
  lastCheckedAt?: number | null;
  nextCheckAt?: number;
}

const PATCH_COLUMNS: Record<keyof WatchPatch, string> = {
  status: 'status',
  lastHash: 'last_hash',
  lastQuietHash: 'last_quiet_hash',
  lastText: 'last_text',
  lastMatched: 'last_matched',
  alertSeq: 'alert_seq',
  alertTimes: 'alert_times_json',
  failures: 'failures',
  lastError: 'last_error',
  lastCheckedAt: 'last_checked_at',
  nextCheckAt: 'next_check_at',
};

/**
 * Data access for main.db `watches` (docs/dev/03-data-model.md「watches」).
 * Every write is a compare-and-set on `version`: a check that ran while the
 * user paused / resumed / stopped the watch finds the version moved and
 * drops its result instead of overwriting the user's action.
 */
export class WatchesStore {
  constructor(
    private readonly db: Database,
    private readonly clock: Clock,
    /** A row whose JSON columns do not parse (skipped by every read). */
    private readonly onBadRow: (id: string, error: string) => void = () => {},
  ) {}

  /** Parses rows, skipping (and reporting) the ones that do not parse. */
  #rows(rows: WatchRow[]): StoredWatch[] {
    const out: StoredWatch[] = [];
    for (const row of rows) {
      const watch = rowToWatch(row);
      if (typeof watch === 'string') this.onBadRow(row.id, watch);
      else out.push(watch);
    }
    return out;
  }

  async insert(input: InsertWatchInput): Promise<StoredWatch> {
    const id = newId('wat');
    const now = this.clock.now();
    await this.db
      .prepare(
        `insert into watches
           (id, bot_id, conversation_id, source_json, condition_json, interval_sec, status,
            next_check_at, version, created_at, updated_at, owner_principal_id)
         values (?, ?, ?, ?, ?, ?, 'active', ?, 0, ?, ?, ?)`,
      )
      .run(
        id,
        input.botId,
        input.conversationId,
        JSON.stringify(input.source),
        JSON.stringify(input.condition),
        input.intervalSec,
        input.nextCheckAt,
        now,
        now,
        input.ownerPrincipalId ?? null,
      );
    const row = await this.get(id);
    if (row === null) throw new Error(`watch ${id} disappeared after insert`);
    return row;
  }

  async get(id: string, db: Database = this.db): Promise<StoredWatch | null> {
    const row = (await db.prepare('select * from watches where id = ?').get(id)) as
      WatchRow | undefined;
    return row ? (this.#rows([row])[0] ?? null) : null;
  }

  /**
   * Compare-and-set: applies `patch` only when the row is still at
   * `expectedVersion`. Returns the updated row, or null on a conflict (or a
   * vanished row).
   */
  async cas(
    id: string,
    expectedVersion: number,
    patch: WatchPatch,
    db: Database = this.db,
  ): Promise<StoredWatch | null> {
    const sets: string[] = [];
    const values: unknown[] = [];
    for (const [key, column] of Object.entries(PATCH_COLUMNS) as Array<
      [keyof WatchPatch, string]
    >) {
      if (!(key in patch)) continue;
      const value = patch[key];
      sets.push(`${column} = ?`);
      values.push(
        typeof value === 'boolean'
          ? value
            ? 1
            : 0
          : Array.isArray(value)
            ? JSON.stringify(value)
            : (value ?? null),
      );
    }
    sets.push('version = version + 1', 'updated_at = ?');
    values.push(this.clock.now());
    const changes = (
      await db
        .prepare(`update watches set ${sets.join(', ')} where id = ? and version = ?`)
        .run(...values, id, expectedVersion)
    ).changes;
    return changes === 1 ? await this.get(id, db) : null;
  }

  /**
   * D88 移交：把监看改到另一个 Bot / 对话名下（CAS on `version`）。其余列——last_hash /
   * last_quiet_hash / last_text / last_matched / alert_seq——原样保留，所以接手方不会把
   * 已经提醒过的状态再提醒一次；`resetBaseline` 时清掉两个哈希（浏览器资料不同）。
   * Returns the updated row, or null on a conflict.
   */
  async reassign(
    id: string,
    expectedVersion: number,
    target: { botId: string; conversationId: string },
    options: { resetBaseline?: boolean } = {},
    db: Database = this.db,
  ): Promise<StoredWatch | null> {
    // resetBaseline：两边浏览器资料不同——接手方第一次检查重新建基线（last_matched 保留）。
    const reset =
      options.resetBaseline === true ? ', last_hash = null, last_quiet_hash = null' : '';
    const changes = (
      await db
        .prepare(
          `update watches set bot_id = ?, conversation_id = ?, version = version + 1, updated_at = ?${reset}
         where id = ? and version = ?`,
        )
        .run(target.botId, target.conversationId, this.clock.now(), id, expectedVersion)
    ).changes;
    return changes === 1 ? await this.get(id, db) : null;
  }

  /**
   * Active watches due at `now`, oldest deadline first. A row that does not
   * parse is paused with an error (it could never be checked, and left
   * active it would stay due forever and spin the worker).
   */
  async due(now: number, limit = 20): Promise<StoredWatch[]> {
    const rows = (await this.db
      .prepare(
        `select * from watches where status = 'active' and next_check_at <= ?
         order by next_check_at limit ?`,
      )
      .all(now, limit)) as WatchRow[];
    const out: StoredWatch[] = [];
    for (const row of rows) {
      const watch = rowToWatch(row);
      if (typeof watch !== 'string') {
        out.push(watch);
        continue;
      }
      this.onBadRow(row.id, watch);
      await this.db
        .prepare(
          `update watches set status = 'paused', last_error = ?, version = version + 1, updated_at = ?
           where id = ? and version = ?`,
        )
        .run('监看记录损坏，无法检查（请停止后重新创建）', this.clock.now(), row.id, row.version);
    }
    return out;
  }

  /** The nearest deadline among active watches (timer arming). */
  async earliestActive(): Promise<number | null> {
    const row = (await this.db
      .prepare("select min(next_check_at) as at from watches where status = 'active'")
      .get()) as { at: number | null };
    return row.at;
  }

  /** Watches that are not stopped (active + paused), optionally of one bot. */
  async countLive(botId?: string): Promise<number> {
    const row = (
      botId === undefined
        ? await this.db.prepare("select count(*) as n from watches where status != 'stopped'").get()
        : await this.db
            .prepare("select count(*) as n from watches where status != 'stopped' and bot_id = ?")
            .get(botId)
    ) as { n: number };
    return row.n;
  }

  /**
   * Live (not stopped) watches, optionally of one conversation, newest first.
   * 62.11 C13：`ownerPrincipalId` 传入时只返回该主体拥有的行；缺省 = 不过滤
   * （单用户现状）。
   */
  async listLive(conversationId?: string, ownerPrincipalId?: string): Promise<StoredWatch[]> {
    const where = ["status != 'stopped'"];
    const params: string[] = [];
    if (conversationId !== undefined) {
      where.push('conversation_id = ?');
      params.push(conversationId);
    }
    if (ownerPrincipalId !== undefined) {
      where.push('owner_principal_id = ?');
      params.push(ownerPrincipalId);
    }
    const rows = await this.db
      .prepare(`select * from watches where ${where.join(' and ')} order by created_at desc`)
      .all(...params);
    return this.#rows(rows as WatchRow[]);
  }

  async listLiveForBotInConversation(
    botId: string,
    conversationId: string,
  ): Promise<StoredWatch[]> {
    return this.#rows(
      (await this.db
        .prepare(
          "select * from watches where status != 'stopped' and bot_id = ? and conversation_id = ? order by created_at",
        )
        .all(botId, conversationId)) as WatchRow[],
    );
  }

  async listForConversation(conversationId: string): Promise<StoredWatch[]> {
    return this.#rows(
      (await this.db
        .prepare('select * from watches where conversation_id = ?')
        .all(conversationId)) as WatchRow[],
    );
  }

  async listForBot(botId: string, conversationId?: string): Promise<StoredWatch[]> {
    const rows =
      conversationId === undefined
        ? await this.db.prepare('select * from watches where bot_id = ?').all(botId)
        : await this.db
            .prepare('select * from watches where bot_id = ? and conversation_id = ?')
            .all(botId, conversationId);
    return this.#rows(rows as WatchRow[]);
  }

  async delete(id: string): Promise<boolean> {
    return (await this.db.prepare('delete from watches where id = ?').run(id)).changes > 0;
  }

  /**
   * Deletion cascades: drops whatever is left of a bot's (or a bot's in one
   * conversation, or a conversation's) watches — rows that did not parse
   * were skipped by the list the cascade walked.
   */
  async deleteRemaining(scope: { botId?: string; conversationId?: string }): Promise<number> {
    const where: string[] = [];
    const values: string[] = [];
    if (scope.botId !== undefined) {
      where.push('bot_id = ?');
      values.push(scope.botId);
    }
    if (scope.conversationId !== undefined) {
      where.push('conversation_id = ?');
      values.push(scope.conversationId);
    }
    if (where.length === 0) return 0;
    return (
      await this.db.prepare(`delete from watches where ${where.join(' and ')}`).run(...values)
    ).changes;
  }
}
