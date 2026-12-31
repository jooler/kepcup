/**
 * 委派结果 follow-up outbox（main 0101）：结算通知（`#notifyA`）不再只 best-effort
 * ——委派终态转换与 outbox 行在同一事务里写入，投递失败（会话缺失 / 只读、Bot 非
 * active 等）保留 pending 行，按退避由 `delegation_followup` job 重试；启动恢复
 * （`DelegationHost.recover`）重放全部 pending 行。
 *
 * - `(delegation_id, event)` 唯一：同一委派同一事件只排一次（幂等）。
 * - `status` pending / delivered / failed；`attempts` 与 `next_attempt_at` 控制退避。
 */
import type { MigrationSpec } from '@kepcup/schema';

export const spec: MigrationSpec = {
  name: 'delegation_followups',
  store: 'main',
  versions: { sqlite: 101, postgres: 13 },
  requiresForeignKeysOff: false,
  operations: [
    {
      kind: 'createTable',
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
            check: "status IN ('pending', 'delivered', 'failed')",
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
    },
  ],
};
