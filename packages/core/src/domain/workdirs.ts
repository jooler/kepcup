import { existsSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { rmSync } from '../infra/fs-rm.js';
import path from 'node:path';
import {
  AppError,
  newId,
  WORKDIR_DEFAULT_PROTECT_RULES,
  WORKDIRS_RECENT_LIMIT,
  type Workdir,
  type WorkdirProtectRules,
  type RunChange,
} from '@kepcup/shared';
import { canonicalPath } from '../infra/paths.js';
import type { Database } from '../data/types.js';
import type { Clock } from '../infra/clock.js';

interface WorkdirRow {
  id: string;
  path: string;
  name: string;
  protect_rules_json: string;
  allowed_ports_json: string | null;
  status: 'available' | 'missing';
  created_at: number;
  last_used_at: number;
}

export interface ConversationWorkdirRow {
  workdirId: string;
  isPrimary: boolean;
  boundAt: number;
}

export type BindWorkdirOutcome =
  | 'confirmed-primary'
  | 'confirmed-additional'
  | 'bound-primary'
  | 'replaced-primary'
  | 'promoted-primary'
  | 'added-additional';

interface RunChangeRow {
  run_id: string;
  workdir_id: string;
  conversation_id: string | null;
  before_oid: string;
  after_oid: string | null;
  files_json: string | null;
  reverted_at: number | null;
  created_at: number;
}

function parseProtectRules(raw: string): WorkdirProtectRules {
  // On-disk JSON written only through this service; fall closed to defaults.
  try {
    const parsed = JSON.parse(raw) as Partial<WorkdirProtectRules>;
    return {
      denyRead: Array.isArray(parsed.denyRead)
        ? parsed.denyRead
        : [...WORKDIR_DEFAULT_PROTECT_RULES.denyRead],
      denyWrite: Array.isArray(parsed.denyWrite) ? parsed.denyWrite : [],
    };
  } catch {
    return { denyRead: [...WORKDIR_DEFAULT_PROTECT_RULES.denyRead], denyWrite: [] };
  }
}

function rowToWorkdir(row: WorkdirRow): Workdir {
  return {
    id: row.id,
    path: row.path,
    name: row.name,
    protectRules: parseProtectRules(row.protect_rules_json),
    allowedPorts: row.allowed_ports_json
      ? (JSON.parse(row.allowed_ports_json) as Workdir['allowedPorts'])
      : null,
    status: row.status,
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
  };
}

/**
 * Workdirs (docs/design/08-workdir.md "实体"): local directories bound to
 * conversations. One row per realpath; the selector lists recent ones.
 */
export class WorkdirsService {
  readonly #db: Database;
  readonly #clock: Clock;

  constructor(deps: { db: Database; clock: Clock }) {
    this.#db = deps.db;
    this.#clock = deps.clock;
  }

  /**
   * Finds the record for `dir` (realpath'd) or creates it. Status reflects
   * the current disk state. The directory must exist and must not live
   * inside the application data directory.
   */
  async ensureByPath(dir: string, dataHome: string): Promise<Workdir> {
    const resolved = canonicalPath(dir);
    let stats;
    try {
      stats = statSync(resolved);
    } catch {
      throw new AppError('WORKDIR_MISSING', `目录不存在或不可访问：${dir}`);
    }
    if (!stats.isDirectory()) {
      throw new AppError('INVALID_INPUT', 'workdir 必须是一个目录');
    }
    if (
      resolved === dataHome ||
      resolved.startsWith(dataHome.endsWith('/') ? dataHome : `${dataHome}/`)
    ) {
      throw new AppError('PATH_OUT_OF_SCOPE', '应用数据目录不能作为 workdir');
    }

    const now = this.#clock.now();
    const existing = (await this.#db
      .prepare('select * from workdirs where path = ?')
      .get(resolved)) as WorkdirRow | undefined;
    if (existing) {
      if (existing.status !== 'available') {
        await this.#db
          .prepare("update workdirs set status = 'available' where id = ?")
          .run(existing.id);
      }
      await this.#db
        .prepare('update workdirs set last_used_at = ? where id = ?')
        .run(now, existing.id);
      // 名称固定为文件夹名（不再可改）：把改名功能时期留下的自定义名一并矫正。
      if (existing.name !== path.basename(resolved)) {
        await this.#db
          .prepare('update workdirs set name = ? where id = ?')
          .run(path.basename(resolved), existing.id);
      }
      return await this.getOrThrow(existing.id);
    }
    const id = newId('wkd');
    await this.#db
      .prepare(
        'insert into workdirs (id, path, name, protect_rules_json, allowed_ports_json, status, created_at, last_used_at) values (?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        id,
        resolved,
        path.basename(resolved),
        JSON.stringify(WORKDIR_DEFAULT_PROTECT_RULES),
        null,
        'available',
        now,
        now,
      );
    return await this.getOrThrow(id);
  }

  async get(id: string): Promise<Workdir | null> {
    const row = (await this.#db.prepare('select * from workdirs where id = ?').get(id)) as
      WorkdirRow | undefined;
    return row ? rowToWorkdir(row) : null;
  }

  async getOrThrow(id: string): Promise<Workdir> {
    const workdir = await this.get(id);
    if (!workdir) throw new AppError('NOT_FOUND', `Workdir ${id} does not exist`);
    return workdir;
  }

  /** Most recently used workdirs (selector). */
  async listRecent(limit: number = WORKDIRS_RECENT_LIMIT): Promise<Workdir[]> {
    const rows = (await this.#db
      .prepare('select * from workdirs order by last_used_at desc limit ?')
      .all(limit)) as WorkdirRow[];
    return rows.map(rowToWorkdir);
  }

  /** Every registered workdir (D140-4: the worktree reaper scans their homes). */
  async listAll(): Promise<Workdir[]> {
    const rows = (await this.#db.prepare('select * from workdirs').all()) as WorkdirRow[];
    return rows.map(rowToWorkdir);
  }

  /** Refreshes `status` from disk; returns the updated record. */
  async refreshStatus(id: string): Promise<Workdir> {
    const workdir = await this.getOrThrow(id);
    const available = existsSync(workdir.path) && statSync(workdir.path).isDirectory();
    if (
      (available && workdir.status !== 'available') ||
      (!available && workdir.status !== 'missing')
    ) {
      await this.#db
        .prepare('update workdirs set status = ? where id = ?')
        .run(available ? 'available' : 'missing', id);
      return await this.getOrThrow(id);
    }
    return workdir;
  }

  // 名称不可改：固定为所选文件夹的名字（ensureByPath 写入 basename）。
  async update(
    id: string,
    patch: { protectRules?: WorkdirProtectRules; allowedPorts?: Workdir['allowedPorts'] },
  ): Promise<Workdir> {
    await this.getOrThrow(id);
    if (patch.protectRules !== undefined) {
      await this.#db
        .prepare('update workdirs set protect_rules_json = ? where id = ?')
        .run(JSON.stringify(patch.protectRules), id);
    }
    if (patch.allowedPorts !== undefined) {
      await this.#db
        .prepare('update workdirs set allowed_ports_json = ? where id = ?')
        .run(patch.allowedPorts === null ? null : JSON.stringify(patch.allowedPorts), id);
    }
    return await this.getOrThrow(id);
  }

  /** Removes the record (run_changes cascade via FK; files untouched). */
  async remove(id: string): Promise<void> {
    await this.getOrThrow(id);
    await this.#db.prepare('delete from workdirs where id = ?').run(id);
  }

  // --- conversation bindings (多工作目录，main 0094) -------------------------

  /** All workdir bindings of a conversation, primary first then binding order. */
  async listBindings(conversationId: string): Promise<ConversationWorkdirRow[]> {
    const rows = (await this.#db
      .prepare(
        'select workdir_id, is_primary, created_at from conversation_workdirs where conversation_id = ? order by is_primary desc, created_at asc, workdir_id asc',
      )
      .all(conversationId)) as Array<{
      workdir_id: string;
      is_primary: 0 | 1;
      created_at: number;
    }>;
    return rows.map((row) => ({
      workdirId: row.workdir_id,
      isPrimary: row.is_primary === 1,
      boundAt: row.created_at,
    }));
  }

  /**
   * Binds `workdirId` to `conversationId` and keeps the invariant
   * "bindings exist ⟺ exactly one primary" plus the legacy
   * `conversations.workdir_id` mirror (always the primary).
   *
   * `asPrimary` false: the directory becomes an additional workdir (or the
   * primary when the conversation has no binding yet). `asPrimary` true:
   * already bound → promote in place; new → replace the current primary
   * (additional bindings stay).
   */
  async bindWorkdir(
    conversationId: string,
    workdirId: string,
    asPrimary: boolean,
  ): Promise<{ outcome: BindWorkdirOutcome; previousPrimaryId: string | null }> {
    const now = this.#clock.now();
    let result: { outcome: BindWorkdirOutcome; previousPrimaryId: string | null } = {
      outcome: 'confirmed-primary',
      previousPrimaryId: null,
    };
    await this.#db.transaction(
      async (tx) => {
        const rows = (await tx
          .prepare(
            'select workdir_id, is_primary, created_at from conversation_workdirs where conversation_id = ? order by created_at asc, workdir_id asc',
          )
          .all(conversationId)) as Array<{
          workdir_id: string;
          is_primary: 0 | 1;
          created_at: number;
        }>;
        const existing = rows.find((row) => row.workdir_id === workdirId);
        const primary = rows.find((row) => row.is_primary === 1) ?? null;
        const previousPrimaryId = primary?.workdir_id ?? null;
        if (!asPrimary) {
          if (existing !== undefined) {
            result = {
              outcome: existing.is_primary === 1 ? 'confirmed-primary' : 'confirmed-additional',
              previousPrimaryId,
            };
            return;
          }
          if (primary === null) {
            await tx
              .prepare(
                'insert into conversation_workdirs (conversation_id, workdir_id, is_primary, created_at) values (?, ?, 1, ?)',
              )
              .run(conversationId, workdirId, now);
            await tx
              .prepare('update conversations set workdir_id = ? where id = ?')
              .run(workdirId, conversationId);
            result = { outcome: 'bound-primary', previousPrimaryId: null };
            return;
          }
          await tx
            .prepare(
              'insert into conversation_workdirs (conversation_id, workdir_id, is_primary, created_at) values (?, ?, 0, ?)',
            )
            .run(conversationId, workdirId, now);
          result = { outcome: 'added-additional', previousPrimaryId };
          return;
        }
        if (existing !== undefined) {
          if (existing.is_primary === 1) {
            result = { outcome: 'confirmed-primary', previousPrimaryId };
            return;
          }
          if (primary !== null) {
            await tx
              .prepare(
                'update conversation_workdirs set is_primary = 0 where conversation_id = ? and workdir_id = ?',
              )
              .run(conversationId, primary.workdir_id);
          }
          await tx
            .prepare(
              'update conversation_workdirs set is_primary = 1 where conversation_id = ? and workdir_id = ?',
            )
            .run(conversationId, workdirId);
          await tx
            .prepare('update conversations set workdir_id = ? where id = ?')
            .run(workdirId, conversationId);
          result = { outcome: 'promoted-primary', previousPrimaryId };
          return;
        }
        if (primary === null) {
          await tx
            .prepare(
              'insert into conversation_workdirs (conversation_id, workdir_id, is_primary, created_at) values (?, ?, 1, ?)',
            )
            .run(conversationId, workdirId, now);
          await tx
            .prepare('update conversations set workdir_id = ? where id = ?')
            .run(workdirId, conversationId);
          result = { outcome: 'bound-primary', previousPrimaryId: null };
          return;
        }
        await tx
          .prepare('delete from conversation_workdirs where conversation_id = ? and is_primary = 1')
          .run(conversationId);
        await tx
          .prepare(
            'insert into conversation_workdirs (conversation_id, workdir_id, is_primary, created_at) values (?, ?, 1, ?)',
          )
          .run(conversationId, workdirId, now);
        await tx
          .prepare('update conversations set workdir_id = ? where id = ?')
          .run(workdirId, conversationId);
        result = { outcome: 'replaced-primary', previousPrimaryId };
      },
      { mode: 'immediate' },
    );
    return result;
  }

  /**
   * Removes one binding (`workdirId` given) or every binding (omitted).
   * Removing the primary promotes the earliest-bound remaining workdir
   * (created_at asc, workdir_id asc); when none remains the conversation
   * becomes unbound. Keeps the legacy `conversations.workdir_id` mirror.
   */
  async removeBinding(
    conversationId: string,
    workdirId?: string,
  ): Promise<{
    removedIds: string[];
    promotedId: string | null;
    previousPrimaryId: string | null;
  }> {
    let result: {
      removedIds: string[];
      promotedId: string | null;
      previousPrimaryId: string | null;
    } = { removedIds: [], promotedId: null, previousPrimaryId: null };
    await this.#db.transaction(
      async (tx) => {
        const rows = (await tx
          .prepare(
            'select workdir_id, is_primary, created_at from conversation_workdirs where conversation_id = ? order by created_at asc, workdir_id asc',
          )
          .all(conversationId)) as Array<{
          workdir_id: string;
          is_primary: 0 | 1;
          created_at: number;
        }>;
        if (rows.length === 0) {
          // Legacy fallback: a conversation written through the old
          // `conversations.workdir_id` column only (pre-backfill / direct DB).
          const legacy = (await tx
            .prepare('select workdir_id, created_at from conversations where id = ?')
            .get(conversationId)) as { workdir_id: string | null; created_at: number } | undefined;
          if (legacy?.workdir_id != null) {
            rows.push({
              workdir_id: legacy.workdir_id,
              is_primary: 1,
              created_at: legacy.created_at,
            });
          }
        }
        const primary = rows.find((row) => row.is_primary === 1) ?? null;
        const previousPrimaryId = primary?.workdir_id ?? null;
        if (workdirId === undefined) {
          if (rows.length === 0) return;
          await tx
            .prepare('delete from conversation_workdirs where conversation_id = ?')
            .run(conversationId);
          await tx
            .prepare('update conversations set workdir_id = null where id = ?')
            .run(conversationId);
          result = {
            removedIds: rows.map((row) => row.workdir_id),
            promotedId: null,
            previousPrimaryId,
          };
          return;
        }
        const target = rows.find((row) => row.workdir_id === workdirId);
        if (target === undefined) {
          result = { removedIds: [], promotedId: null, previousPrimaryId };
          return;
        }
        await tx
          .prepare('delete from conversation_workdirs where conversation_id = ? and workdir_id = ?')
          .run(conversationId, workdirId);
        let promotedId: string | null = null;
        if (target.is_primary === 1) {
          const remaining = rows.filter((row) => row.workdir_id !== workdirId);
          const next = remaining[0] ?? null;
          if (next !== null) {
            await tx
              .prepare(
                'update conversation_workdirs set is_primary = 1 where conversation_id = ? and workdir_id = ?',
              )
              .run(conversationId, next.workdir_id);
            promotedId = next.workdir_id;
          }
          await tx
            .prepare('update conversations set workdir_id = ? where id = ?')
            .run(promotedId, conversationId);
        }
        result = { removedIds: [workdirId], promotedId, previousPrimaryId };
      },
      { mode: 'immediate' },
    );
    return result;
  }

  /** Every workdir path bound to at least one conversation (新表 ∪ 旧列镜像)。 */
  async allBoundPaths(): Promise<string[]> {
    const rows = (await this.#db
      .prepare(
        'select distinct w.path as path from conversation_workdirs cw join workdirs w on w.id = cw.workdir_id union select distinct w.path as path from conversations c join workdirs w on w.id = c.workdir_id where c.workdir_id is not null',
      )
      .all()) as Array<{ path: string }>;
    return rows.map((row) => row.path);
  }

  /** Ids of conversations still bound to this workdir (unbind on remove). */
  async conversationsBound(id: string): Promise<string[]> {
    const rows = (await this.#db
      .prepare(
        'select conversation_id as id from conversation_workdirs where workdir_id = ? union select id from conversations where workdir_id = ?',
      )
      .all(id, id)) as Array<{ id: string }>;
    return rows.map((r) => r.id);
  }

  // --- run changes ----------------------------------------------------------

  async recordChange(change: {
    runId: string;
    workdirId: string;
    conversationId: string | null;
    beforeOid: string;
    afterOid: string | null;
    files: Array<{ path: string; change: 'added' | 'modified' | 'deleted' }>;
  }): Promise<RunChange> {
    await this.#db
      .prepare(
        'insert into run_changes (run_id, workdir_id, conversation_id, before_oid, after_oid, files_json, created_at) values (?, ?, ?, ?, ?, ?, ?) on conflict(run_id) do update set workdir_id = excluded.workdir_id, conversation_id = excluded.conversation_id, before_oid = excluded.before_oid, after_oid = excluded.after_oid, files_json = excluded.files_json, reverted_at = null',
      )
      .run(
        change.runId,
        change.workdirId,
        change.conversationId,
        change.beforeOid,
        change.afterOid,
        JSON.stringify(change.files),
        this.#clock.now(),
      );
    return await this.getChangeOrThrow(change.runId);
  }

  async markReverted(runId: string): Promise<void> {
    await this.#db
      .prepare('update run_changes set reverted_at = ? where run_id = ?')
      .run(this.#clock.now(), runId);
  }

  async getChange(runId: string): Promise<RunChange | null> {
    const row = (await this.#db
      .prepare('select * from run_changes where run_id = ?')
      .get(runId)) as RunChangeRow | undefined;
    if (!row) return null;
    return {
      runId: row.run_id,
      workdirId: row.workdir_id,
      conversationId: row.conversation_id,
      beforeOid: row.before_oid,
      afterOid: row.after_oid,
      files: row.files_json ? (JSON.parse(row.files_json) as RunChange['files']) : [],
      revertedAt: row.reverted_at,
      createdAt: row.created_at,
    };
  }

  async getChangeOrThrow(runId: string): Promise<RunChange> {
    const change = await this.getChange(runId);
    if (!change) throw new AppError('NOT_FOUND', `没有 ${runId} 的改动记录`);
    return change;
  }

  async deleteChangesForConversation(conversationId: string): Promise<void> {
    await this.#db.prepare('delete from run_changes where conversation_id = ?').run(conversationId);
  }
}

/** Creates the parent directory of a checkpoint repo (data-dir side only). */
export function ensureCheckpointsParent(checkpointsPath: string): void {
  const parent = path.dirname(checkpointsPath);
  if (!existsSync(parent)) mkdirSync(parent, { recursive: true });
}

/** Lists top-level names of a directory (context injection helper). */
export function topLevelEntries(dir: string, limit: number): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .slice(0, limit)
      .map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name));
  } catch {
    return [];
  }
}

/** Removes a directory tree if it exists (checkpoint cleanup). */
export function removeTree(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}
