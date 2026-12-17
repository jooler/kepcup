/**
 * 微信多 Bot 绑定 + 双向历史 + 后台路由（main 0093，D156）。
 *
 * - `im_account_bots` 主键从 `(account_id)` 放开为 `(account_id, bot_id)`：同一微信
 *   账号可以同时指定给多个 Bot（出站带前缀、入站由后台路由 Agent 决策）。
 *   0092 收敛时留下的每一行原样保留（同步开关 / 告警状态 / 时间均不动）。
 * - `im_accounts` 加 `history_seq`：账号内历史序号分配（先例 `conversations.last_seq`）。
 * - `im_history`：通道视角的双向消息历史（入站全文 + 出站实际发送串），供后台
 *   路由 Agent 读取与审计；唯一键 `(account_id, seq)` 与
 *   `(account_id, direction, ref_id)` 防重。
 *
 * SQLite 需要重建 `im_account_bots`（PK 变更）→ FOREIGN KEYS OFF；PostgreSQL 用
 * 显式 ALTER 换主键约束，其余操作为通用 DDL。
 */
import type { MigrationSpec } from '@kepcup/schema';

export const spec: MigrationSpec = {
  name: 'im_multi_bot_routing',
  store: 'main',
  versions: { sqlite: 93, postgres: 5 },
  requiresForeignKeysOff: true,
  operations: [
    // 1) im_accounts：账号内历史序号分配器。
    {
      kind: 'addColumn',
      table: 'im_accounts',
      column: {
        name: 'history_seq',
        type: 'bigint',
        notNull: true,
        default: { kind: 'literal', value: 0 },
      },
    },
    // 2) im_account_bots：主键放开回 (account_id, bot_id)，保留所有行。
    {
      kind: 'rebuildTable',
      table: {
        name: 'im_account_bots',
        columns: [
          {
            name: 'account_id',
            type: 'text',
            notNull: true,
            references: { table: 'im_accounts', columns: ['id'], onDelete: 'cascade' },
          },
          { name: 'bot_id', type: 'text', notNull: true },
          {
            name: 'forward_enabled',
            type: 'bool01',
            notNull: true,
            default: { kind: 'literal', value: 0 },
            check: 'forward_enabled IN (0,1)',
          },
          { name: 'forward_updated_at', type: 'timestampMs' },
          {
            name: 'alerts_paused',
            type: 'bool01',
            notNull: true,
            default: { kind: 'literal', value: 0 },
            check: 'alerts_paused IN (0,1)',
          },
          {
            name: 'alert_times_json',
            type: 'json',
            notNull: true,
            default: { kind: 'literal', value: '[]' },
          },
          { name: 'created_at', type: 'timestampMs', notNull: true },
        ],
        primaryKey: ['account_id', 'bot_id'],
        indexes: [{ name: 'im_account_bots_bot', columns: ['bot_id'] }],
      },
      postgres: [
        {
          kind: 'raw',
          dialect: 'postgres',
          sql: 'ALTER TABLE im_account_bots DROP CONSTRAINT im_account_bots_pkey;',
        },
        {
          kind: 'raw',
          dialect: 'postgres',
          sql: 'ALTER TABLE im_account_bots ADD PRIMARY KEY (account_id, bot_id);',
        },
      ],
    },
    // 3) im_history：通道视角双向历史。
    {
      kind: 'createTable',
      table: {
        name: 'im_history',
        columns: [
          { name: 'id', type: 'text', primaryKey: true },
          {
            name: 'account_id',
            type: 'text',
            notNull: true,
            references: { table: 'im_accounts', columns: ['id'], onDelete: 'cascade' },
          },
          { name: 'seq', type: 'bigint', notNull: true },
          {
            name: 'direction',
            type: 'text',
            notNull: true,
            check: "direction IN ('in','out')",
          },
          { name: 'bot_id', type: 'text' },
          { name: 'ref_id', type: 'text', notNull: true },
          { name: 'text', type: 'text', notNull: true },
          { name: 'routed_bot_id', type: 'text' },
          { name: 'created_at', type: 'timestampMs', notNull: true },
        ],
        unique: [
          ['account_id', 'seq'],
          ['account_id', 'direction', 'ref_id'],
        ],
        indexes: [{ name: 'im_history_account_seq', columns: ['account_id', 'seq'] }],
      },
    },
  ],
};
