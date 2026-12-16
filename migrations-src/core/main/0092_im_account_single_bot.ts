/**
 * 微信账号「同步消息到此微信」独占绑定（main 0092）。
 *
 * 一个微信账号最多归属一个 Bot：`im_account_bots` 主键从
 * `(account_id, bot_id)` 收敛为 `(account_id)`。历史数据中同一账号绑定多个
 * Bot 的行在重建表前按确定性规则收敛：优先保留 `forward_enabled = 1`（用户
 * 指定的同步目标），其次保留最近更新（`coalesce(forward_updated_at, created_at)`），
 * 最后按 `bot_id` 升序取最小，其余行删除。
 *
 * SQLite 需要重建表（PK 变更）；PostgreSQL 用显式 ALTER 换主键约束，保留全部
 * 其余列 / 索引。
 */
import type { MigrationSpec } from '@kepcup/schema';

export const spec: MigrationSpec = {
  name: 'im_account_single_bot',
  store: 'main',
  versions: { sqlite: 92, postgres: 4 },
  requiresForeignKeysOff: true,
  operations: [
    // 1) 先去重：同一账号保留一行（策略见文件头）。
    {
      kind: 'raw',
      dialect: 'sqlite',
      sql: `DELETE FROM im_account_bots
WHERE rowid NOT IN (
  SELECT rowid FROM (
    SELECT rowid, ROW_NUMBER() OVER (
      PARTITION BY account_id
      ORDER BY forward_enabled DESC, COALESCE(forward_updated_at, created_at) DESC, bot_id ASC
    ) AS rn
    FROM im_account_bots
  ) WHERE rn = 1
);`,
    },
    {
      kind: 'raw',
      dialect: 'postgres',
      sql: `DELETE FROM im_account_bots AS stale
USING (
  SELECT account_id, bot_id, ROW_NUMBER() OVER (
    PARTITION BY account_id
    ORDER BY forward_enabled DESC, COALESCE(forward_updated_at, created_at) DESC, bot_id ASC
  ) AS rn
  FROM im_account_bots
) AS ranked
WHERE stale.account_id = ranked.account_id
  AND stale.bot_id = ranked.bot_id
  AND ranked.rn > 1;`,
    },
    // 2) 主键改为 (account_id)：数据模型表达「账号 → Bot 唯一持有」。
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
        primaryKey: ['account_id'],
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
          sql: 'ALTER TABLE im_account_bots ADD PRIMARY KEY (account_id);',
        },
      ],
    },
  ],
};
