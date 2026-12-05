import {
  newId,
  triggerSourceSchema,
  type Trigger,
  type TriggerKind,
  type TriggerStatus,
} from '@kepcup/shared';
import type { Database } from '../data/types.js';
import type { Clock } from '../infra/clock.js';

interface TriggerRow {
  id: string;
  bot_id: string;
  conversation_id: string;
  kind: TriggerKind;
  source_json: string;
  title: string;
  note: string;
  once: number;
  expires_at: number | null;
  status: TriggerStatus;
  fire_count: number;
  last_fired_at: number | null;
  next_eligible_at: number | null;
  last_matched: number | null;
  failures: number;
  last_error: string | null;
  owner_principal_id: string | null;
  created_at: number;
  updated_at: number;
}

/** A trigger row plus the ownership column that stays out of the shared RPC shape (62.11 C13). */
export interface StoredTrigger extends Trigger {
  ownerPrincipalId?: string | null;
}

function rowToTrigger(row: TriggerRow): StoredTrigger | null {
  let source: unknown;
  try {
    source = JSON.parse(row.source_json);
  } catch {
    return null;
  }
  const parsed = triggerSourceSchema.safeParse(source);
  if (!parsed.success) return null;
  return {
    id: row.id,
    botId: row.bot_id,
    conversationId: row.conversation_id,
    kind: row.kind,
    source: parsed.data,
    title: row.title,
    note: row.note,
    once: row.once !== 0,
    expiresAt: row.expires_at,
    status: row.status,
    fireCount: row.fire_count,
    lastFiredAt: row.last_fired_at,
    nextEligibleAt: row.next_eligible_at,
    failures: row.failures,
    lastError: row.last_error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.owner_principal_id !== null ? { ownerPrincipalId: row.owner_principal_id } : {}),
  };
}

export interface InsertTriggerInput {
  botId: string;
  conversationId: string;
  kind: TriggerKind;
  sourceJson: string;
  title?: string;
  note: string;
  once: boolean;
  expiresAt?: number | null;
  /** 62.11 C13：归属主体（创建调用者）。缺省 / null = 单用户现状。 */
  ownerPrincipalId?: string | null;
}

export interface UpdateTriggerPatch {
  status?: TriggerStatus;
  nextEligibleAt?: number | null;
  lastFiredAt?: number | null;
  fireCount?: number;
  failures?: number;
  lastError?: string | null;
  lastMatched?: number | null;
}

const PATCH_COLUMNS: Record<keyof UpdateTriggerPatch, string> = {
  status: 'status',
  nextEligibleAt: 'next_eligible_at',
  lastFiredAt: 'last_fired_at',
  fireCount: 'fire_count',
  failures: 'failures',
  lastError: 'last_error',
  lastMatched: 'last_matched',
};

/**
 * Data access for main.db `triggers` / `host_boots` (D146，todo/bot-triggers.md §4).
 * Pure persistence — evaluation, guardrails, storm suppression and delivery live in
 * TriggerService.
 *
 * There is no `due()` here on purpose: triggers are not time-driven (app_start only in
 * the MVP). P2/P3 sources evaluate from events / their own timer.
 */
export class TriggersStore {
  constructor(
    private readonly db: Database,
    private readonly clock: Clock,
  ) {}

  async insert(input: InsertTriggerInput): Promise<StoredTrigger> {
    const id = newId('trg');
    const now = this.clock.now();
    await this.db
      .prepare(
        `insert into triggers
           (id, bot_id, conversation_id, kind, source_json, title, note, once,
            expires_at, status, fire_count, last_fired_at, next_eligible_at, last_matched,
            failures, last_error, owner_principal_id, created_at, updated_at)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', 0, null, null, null, 0, null, ?, ?, ?)`,
      )
      .run(
        id,
        input.botId,
        input.conversationId,
        input.kind,
        input.sourceJson,
        input.title ?? '',
        input.note,
        input.once ? 1 : 0,
        input.expiresAt ?? null,
        input.ownerPrincipalId ?? null,
        now,
        now,
      );
    const row = await this.get(id);
    if (row === null) throw new Error(`trigger ${id} disappeared after insert`);
    return row;
  }

  async get(id: string): Promise<StoredTrigger | null> {
    const row = (await this.db.prepare('select * from triggers where id = ?').get(id)) as
      TriggerRow | undefined;
    return row ? rowToTrigger(row) : null;
  }

  async update(id: string, patch: UpdateTriggerPatch): Promise<StoredTrigger | null> {
    const sets: string[] = [];
    const values: unknown[] = [];
    for (const [key, column] of Object.entries(PATCH_COLUMNS) as Array<
      [keyof UpdateTriggerPatch, string]
    >) {
      if (!(key in patch)) continue;
      sets.push(`${column} = ?`);
      values.push(patch[key] ?? null);
    }
    if (sets.length === 0) return await this.get(id);
    sets.push('updated_at = ?');
    values.push(this.clock.now(), id);
    const changes = (
      await this.db.prepare(`update triggers set ${sets.join(', ')} where id = ?`).run(...values)
    ).changes;
    return changes === 0 ? null : await this.get(id);
  }

  /** Every active row of one kind (app_start evaluation). */
  async listActiveByKind(kind: TriggerKind): Promise<StoredTrigger[]> {
    return await this.#rows(
      "select * from triggers where status = 'active' and kind = ? order by created_at",
      kind,
    );
  }

  /** Live (active + paused) triggers of one bot in one conversation (list tool / context). */
  async listLiveForBotInConversation(
    botId: string,
    conversationId: string,
  ): Promise<StoredTrigger[]> {
    return await this.#rows(
      "select * from triggers where status in ('active','paused') and bot_id = ? and conversation_id = ? order by created_at",
      botId,
      conversationId,
    );
  }

  /** Live triggers of one bot across its conversations (D88 handover inventory). */
  async listLiveForBot(botId: string): Promise<StoredTrigger[]> {
    return await this.#rows(
      "select * from triggers where status in ('active','paused') and bot_id = ? order by created_at",
      botId,
    );
  }

  /**
   * Live triggers, optionally of one conversation. 62.11 C13：传入主体时只返回该主体
   * 拥有的行；缺省 = 不过滤（单用户现状）。
   */
  async listLive(conversationId?: string, ownerPrincipalId?: string): Promise<StoredTrigger[]> {
    const where = ["status in ('active','paused')"];
    const params: string[] = [];
    if (conversationId !== undefined) {
      where.push('conversation_id = ?');
      params.push(conversationId);
    }
    if (ownerPrincipalId !== undefined) {
      where.push('owner_principal_id = ?');
      params.push(ownerPrincipalId);
    }
    return await this.#rows(
      `select * from triggers where ${where.join(' and ')} order by created_at desc`,
      ...params,
    );
  }

  /** Live (active + paused) count of one bot (settings card / handover cap). */
  async countLiveForBot(botId: string): Promise<number> {
    const row = (await this.db
      .prepare(
        "select count(*) as n from triggers where status in ('active','paused') and bot_id = ?",
      )
      .get(botId)) as { n: number };
    return row.n;
  }

  /**
   * D88 移交：把触发器改到另一个 Bot / 对话名下。统计列（fire_count / last_fired_at）
   * 原样保留，接手方不会把已经触发过的一次再触发一遍。
   */
  async reassign(
    id: string,
    target: { botId: string; conversationId: string },
  ): Promise<StoredTrigger | null> {
    const changes = (
      await this.db
        .prepare('update triggers set bot_id = ?, conversation_id = ?, updated_at = ? where id = ?')
        .run(target.botId, target.conversationId, this.clock.now(), id)
    ).changes;
    return changes === 0 ? null : await this.get(id);
  }

  /** 删除对话：该对话的触发器删除（FK 亦级联，双保险）。 */
  async deleteForConversation(conversationId: string): Promise<number> {
    return (
      await this.db.prepare('delete from triggers where conversation_id = ?').run(conversationId)
    ).changes;
  }

  /** 删除 Bot：触发器删除（03-data-model 删除级联）。 */
  async deleteForBot(botId: string): Promise<number> {
    return (await this.db.prepare('delete from triggers where bot_id = ?').run(botId)).changes;
  }

  /** 移出项目组：该 Bot 在此对话的触发器取消。 */
  async cancelForBotInConversation(botId: string, conversationId: string): Promise<number> {
    return (
      await this.db
        .prepare(
          "update triggers set status = 'cancelled', updated_at = ? where bot_id = ? and conversation_id = ? and status in ('active','paused')",
        )
        .run(this.clock.now(), botId, conversationId)
    ).changes;
  }

  async #rows(sql: string, ...params: string[]): Promise<StoredTrigger[]> {
    const out: StoredTrigger[] = [];
    for (const row of (await this.db.prepare(sql).all(...params)) as TriggerRow[]) {
      const trigger = rowToTrigger(row);
      if (trigger !== null) out.push(trigger);
    }
    return out;
  }
}

/** One process start (D146 §3.1 storm suppression). */
export interface HostBoot {
  id: string;
  startedAt: number;
  version: string | null;
  cleanExit: boolean;
}

interface HostBootRow {
  id: string;
  started_at: number;
  version: string | null;
  clean_exit: number;
}

function rowToBoot(row: HostBootRow): HostBoot {
  return {
    id: row.id,
    startedAt: row.started_at,
    version: row.version,
    cleanExit: row.clean_exit !== 0,
  };
}

/** Data access for main.db `host_boots`: one row per process start. */
export class HostBootsStore {
  constructor(
    private readonly db: Database,
    private readonly clock: Clock,
  ) {}

  /** Records this start and returns its boot id (`boot_...`). */
  async record(version: string | null): Promise<HostBoot> {
    const id = newId('boot');
    const now = this.clock.now();
    await this.db
      .prepare('insert into host_boots (id, started_at, version, clean_exit) values (?, ?, ?, 0)')
      .run(id, now, version);
    return { id, startedAt: now, version, cleanExit: false };
  }

  async get(id: string): Promise<HostBoot | null> {
    const row = (await this.db.prepare('select * from host_boots where id = ?').get(id)) as
      HostBootRow | undefined;
    return row ? rowToBoot(row) : null;
  }

  /** Starts at or after `since`, oldest first (storm suppression window). */
  async since(at: number): Promise<HostBoot[]> {
    return (
      (await this.db
        .prepare('select * from host_boots where started_at >= ? order by started_at')
        .all(at)) as HostBootRow[]
    ).map(rowToBoot);
  }

  async markCleanExit(id: string): Promise<void> {
    await this.db.prepare('update host_boots set clean_exit = 1 where id = ?').run(id);
  }

  /** Drops boot rows older than `before` (best-effort housekeeping at startup). */
  async pruneBefore(before: number): Promise<number> {
    return (await this.db.prepare('delete from host_boots where started_at < ?').run(before))
      .changes;
  }
}
