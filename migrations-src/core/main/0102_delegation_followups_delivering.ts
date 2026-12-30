/**
 * 委派结果 follow-up outbox：投递认领状态 `delivering`（main 0102）。
 *
 * `#deliverFollowup` 的读行 → 投递 → 更新原先没有原子认领，结算与重试 job /
 * 启动重放并发时可能重复投递同一条通知。`status` CHECK 追加 `delivering`：
 * 认领用单条条件 UPDATE（`pending` → `delivering`），成功转 `delivered`，失败
 * 转回 `pending` 并推进退避；启动恢复先重置遗留的 `delivering` 行。
 *
 * 仅重建表（SQLite）/ 显式换 CHECK 约束（PostgreSQL）；表 / 索引数量不变。
 */
import type { MigrationSpec } from '@kepcup/schema';

export const spec: MigrationSpec = {
  name: 'delegation_followups_delivering',
  store: 'main',
  versions: { sqlite: 102, postgres: 14 },
  requiresForeignKeysOff: true,
  operations: [
    {
      kind: 'rebuildTable',
      table: {
        name: 'delegation_followups',
        columns: [
          { name: 'id', type: 'text', primaryKey: true },
          { name: 'delegation_id', type: 'text', notNull: true },
          { name: 'bot_id', type: 'text', notNull: true },
          { name: 'conversation_id', type: 'text', notNull: true },
          { name: 'event', type: 'text', notNull: true },
          { name: 'text', type: 'text', notNull: true },
          {
            name: 'status',
            type: 'text',
            notNull: true,
            default: { kind: 'literal', value: 'pending' },
            check: "status IN ('pending', 'delivering', 'delivered', 'failed')",
          },
          {
            name: 'attempts',
            type: 'int',
            notNull: true,
            default: { kind: 'literal', value: 0 },
          },
          { name: 'next_attempt_at', type: 'timestampMs', notNull: true },
          { name: 'last_error', type: 'text' },
          { name: 'created_at', type: 'timestampMs', notNull: true },
          { name: 'delivered_at', type: 'timestampMs' },
        ],
        indexes: [
          {
            name: 'delegation_followups_delegation_event',
            columns: ['delegation_id', 'event'],
            unique: true,
          },
          {
            name: 'delegation_followups_due',
            columns: ['status', 'next_attempt_at'],
          },
        ],
      },
      postgres: [
        {
          kind: 'raw',
          dialect: 'postgres',
          sql: 'ALTER TABLE "delegation_followups" DROP CONSTRAINT "delegation_followups_status_check";',
        },
        {
          kind: 'raw',
          dialect: 'postgres',
          sql: "ALTER TABLE \"delegation_followups\" ADD CONSTRAINT \"delegation_followups_status_check\" CHECK (status IN ('pending', 'delivering', 'delivered', 'failed'));",
        },
      ],
    },
  ],
};
