import { newId, type AuditEntry } from '@kepcup/shared';
import type { Database } from '../data/types.js';
import type { Clock } from '../infra/clock.js';
import type { RunIdentity } from '../agent/types.js';
import { sqlJsonFlag, sqlJsonText } from './dialect.js';
import { currentRemoteSource } from '../remote/audit.js';

interface AuditRow {
  id: string;
  run_id: string | null;
  bot_id: string | null;
  conversation_id: string | null;
  action: string;
  detail_json: string;
  created_at: number;
}

function rowToEntry(row: AuditRow): AuditEntry {
  return {
    id: row.id,
    runId: row.run_id,
    botId: row.bot_id,
    conversationId: row.conversation_id,
    action: row.action,
    detail: JSON.parse(row.detail_json) as Record<string, unknown>,
    createdAt: row.created_at,
  };
}

/**
 * Append-only audit trail for gateway side effects (exec / fs_write).
 * Detail payloads must already be redacted by the caller.
 */
export class AuditService {
  readonly #db: Database;
  readonly #clock: Clock;

  constructor(deps: { db: Database; clock: Clock }) {
    this.#db = deps.db;
    this.#clock = deps.clock;
  }

  async record(
    identity: RunIdentity,
    action: string,
    detail: Record<string, unknown>,
  ): Promise<AuditEntry> {
    const id = newId('aud');
    const now = this.#clock.now();
    // D96：远程端点发起的动作带 `source: remote:{deviceId}`（remote/audit.ts 的调用链上下文）。
    const remoteSource = currentRemoteSource();
    const detailWithSource = remoteSource === null ? detail : { ...detail, source: remoteSource };
    await this.#db
      .prepare(
        'insert into audit_log (id, run_id, bot_id, conversation_id, action, detail_json, created_at) values (?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        id,
        identity.runId,
        identity.botId,
        identity.conversationId,
        action,
        JSON.stringify(detailWithSource),
        now,
      );
    return {
      id,
      runId: identity.runId,
      botId: identity.botId,
      conversationId: identity.conversationId,
      action,
      detail: detailWithSource,
      createdAt: now,
    };
  }

  /** Audit entry with no run context (user-initiated, e.g. connected-app connect / disconnect). */
  async recordSystem(action: string, detail: Record<string, unknown>): Promise<AuditEntry> {
    const id = newId('aud');
    const now = this.#clock.now();
    // 同 record：远程端点的动作（remote.* 的撤销 / 配置等）带来源标记。
    const remoteSource = currentRemoteSource();
    const detailWithSource = remoteSource === null ? detail : { ...detail, source: remoteSource };
    await this.#db
      .prepare(
        'insert into audit_log (id, run_id, bot_id, conversation_id, action, detail_json, created_at) values (?, null, null, null, ?, ?, ?)',
      )
      .run(id, action, JSON.stringify(detailWithSource), now);
    return {
      id,
      runId: null,
      botId: null,
      conversationId: null,
      action,
      detail: detailWithSource,
      createdAt: now,
    };
  }

  /**
   * Only the rows `egressTainted` owns are counted / listed / cleared: automatic decisions made
   * by the unattended-mode setting (`detail.via === 'unattended'`), plus legacy rows written
   * before permission-level `via` existed (no `via` member — only unattended could
   * auto-approve outbound actions then). Rows auto-approved by the `auto` / `bypass`
   * permission levels stay in `audit_log` as audit trail but never enter the Bot-detail summary;
   * any other / unknown `via` value is excluded too (only an explicit `'unattended'` or a
   * missing `via` member counts).
   */
  #unattendedEgressPredicate(): string {
    const via = sqlJsonText(this.#db.dialect, 'detail_json', '$.via');
    return `coalesce(${via}, 'unattended') = 'unattended'`;
  }

  /**
   * D73 P2: the `egress_tainted` audits of one Bot (unattended auto-approvals of outbound actions
   * while tainted by connected-app data) — total count and the most recent entries. Counts and
   * recent entries share one predicate (see `#unattendedEgressPredicate`).
   */
  async egressTainted(
    botId: string,
    limit = 10,
  ): Promise<{ total: number; refused: number; recent: AuditEntry[] }> {
    // `total` counts what was let through; `refused` the unattended floor's refusals
    // (`approved: false`, e.g. a tainted command that touches the data directory).
    const approved = sqlJsonFlag(this.#db.dialect, 'detail_json', '$.approved');
    const unattended = this.#unattendedEgressPredicate();
    const counts = (await this.#db
      .prepare(
        `select
           coalesce(sum(case when ${approved} = 0 then 0 else 1 end), 0) as total,
           coalesce(sum(case when ${approved} = 0 then 1 else 0 end), 0) as refused
         from audit_log where bot_id = ? and action = 'egress_tainted' and ${unattended}`,
      )
      .get(botId)) as { total: number; refused: number };
    const rows = (await this.#db
      .prepare(
        `select * from audit_log where bot_id = ? and action = 'egress_tainted' and ${unattended} order by created_at desc limit ?`,
      )
      .all(botId, limit)) as AuditRow[];
    return { total: counts.total, refused: counts.refused, recent: rows.map(rowToEntry) };
  }

  /**
   * 用户在 Bot 详情关闭「污点外发」汇总 = 删除该 Bot 计入汇总的 `egress_tainted` 审计行
   * （与 `egressTainted` 同一口径：无人值守来源与无 `via` 的旧行；`auto` / `bypass` 行
   * 保留用于审计。这是唯一的非追加写路径；删除即"标记已读"）。返回删除条数。
   */
  async clearEgressTainted(botId: string): Promise<number> {
    const unattended = this.#unattendedEgressPredicate();
    const result = await this.#db
      .prepare(
        `delete from audit_log where bot_id = ? and action = 'egress_tainted' and ${unattended}`,
      )
      .run(botId);
    return Number(result.changes);
  }

  async listByConversation(conversationId: string, limit = 100): Promise<AuditEntry[]> {
    const rows = (await this.#db
      .prepare('select * from audit_log where conversation_id = ? order by created_at desc limit ?')
      .all(conversationId, limit)) as AuditRow[];
    return rows.map(rowToEntry);
  }
}
