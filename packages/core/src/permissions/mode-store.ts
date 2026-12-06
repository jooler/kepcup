import type { PermissionMode } from '@kepcup/shared';
import type { Database } from '../data/types.js';

type ElevatedMode = Exclude<PermissionMode, 'manual'>;

/** One persisted level (main 0090). Keys are already resolveScope()-resolved. */
export interface PermissionModeRecord {
  conversationId: string;
  mode: ElevatedMode;
  enabledAt: number;
  until: number | null;
  updatedAt: number;
}

interface Row {
  conversation_id: string;
  mode: ElevatedMode;
  enabled_at: number;
  until: number | null;
  updated_at: number;
}

/**
 * `permission_modes`（main 0090）：对话级权限级别的持久化侧。
 *
 * 只存 auto / bypass——manual 是缺省，不留行。`PermissionModeService` 的读路径
 * 仍走内存 Map，启动时从这里载入；写入先落库再改内存。
 */
export class PermissionModeStore {
  constructor(private readonly db: Database) {}

  async list(): Promise<PermissionModeRecord[]> {
    const rows = (await this.db
      .prepare('select conversation_id, mode, enabled_at, until, updated_at from permission_modes')
      .all()) as Row[];
    return rows.map((row) => ({
      conversationId: row.conversation_id,
      mode: row.mode,
      enabledAt: row.enabled_at,
      until: row.until,
      updatedAt: row.updated_at,
    }));
  }

  async upsert(record: PermissionModeRecord): Promise<void> {
    await this.db
      .prepare(
        `insert into permission_modes (conversation_id, mode, enabled_at, until, updated_at)
         values (?, ?, ?, ?, ?)
         on conflict(conversation_id) do update set
           mode = excluded.mode,
           enabled_at = excluded.enabled_at,
           until = excluded.until,
           updated_at = excluded.updated_at`,
      )
      .run(record.conversationId, record.mode, record.enabledAt, record.until, record.updatedAt);
  }

  /** Removes the row; returns the number of rows deleted. */
  async delete(conversationId: string): Promise<number> {
    return (
      await this.db
        .prepare('delete from permission_modes where conversation_id = ?')
        .run(conversationId)
    ).changes;
  }
}
