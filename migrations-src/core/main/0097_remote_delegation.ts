/**
 * 跨实例委派（本地 Bot ↔ 团队服务端 Bot）数据底座，main 0097。
 *
 * - `conversations.type` 追加 `'remote_delegation'`：团队端执行侧使用的隐藏
 *   委派会话（不进用户可见列表）。SQLite 只能重建表来改 CHECK；PostgreSQL 用
 *   显式 ALTER 换 `conversations_type_check` 约束。
 * - `delegations` 追加 5 个远程列 + 唯一部分索引 `delegations_remote_ref`
 *   （(remote_server_id, remote_direction, remote_delegation_id)，仅远程行参与），
 *   发起侧本地委派行借此绑定远程对端 id，幂等防重。
 * - 新表 `remote_delegations`：团队端跨实例账本（正反向共用；桌面端库中空置），
 *   id = 发起侧 requestId，记录任务文本、状态、取消标记与终端 ack。
 *
 * 不可变快照：conversations 的完整 TableDef 内联（与它当前模型一致，含 0096 的
 * pair_key、全部 CHECK 与索引）。SQLite 重建需要 FOREIGN KEYS OFF（多处子表
 * 引用 conversations(id)）。
 */
import type { MigrationSpec } from '@kepcup/schema';

export const spec: MigrationSpec = {
  name: 'remote_delegation',
  store: 'main',
  versions: { sqlite: 97, postgres: 9 },
  requiresForeignKeysOff: true,
  operations: [
    // 1) conversations：type CHECK 追加 'remote_delegation'（其余列 / CHECK / 索引不变）。
    {
      kind: 'rebuildTable',
      table: {
        name: 'conversations',
        columns: [
          { name: 'id', type: 'text', primaryKey: true },
          {
            name: 'type',
            type: 'text',
            notNull: true,
            check: "type IN ('direct', 'dm', 'project', 'card', 'bot_direct', 'remote_delegation')",
          },
          { name: 'title', type: 'text' },
          { name: 'goal', type: 'text' },
          { name: 'direct_bot_id', type: 'text', references: { table: 'bots', columns: ['id'] } },
          { name: 'lead_bot_id', type: 'text', references: { table: 'bots', columns: ['id'] } },
          { name: 'workdir_id', type: 'text' },
          {
            name: 'read_only',
            type: 'bool01',
            notNull: true,
            default: { kind: 'literal', value: 0 },
          },
          { name: 'summary', type: 'text' },
          {
            name: 'summary_upto_seq',
            type: 'bigint',
            notNull: true,
            default: { kind: 'literal', value: 0 },
          },
          {
            name: 'last_seq',
            type: 'bigint',
            notNull: true,
            default: { kind: 'literal', value: 0 },
          },
          {
            name: 'last_read_seq',
            type: 'bigint',
            notNull: true,
            default: { kind: 'literal', value: 0 },
          },
          { name: 'last_message_at', type: 'timestampMs' },
          { name: 'created_at', type: 'timestampMs', notNull: true },
          { name: 'archived_at', type: 'timestampMs' },
          {
            name: 'parent_project_id',
            type: 'text',
            references: { table: 'conversations', columns: ['id'], onDelete: 'cascade' },
          },
          { name: 'card_todo_id', type: 'text' },
          { name: 'from_bot_id', type: 'text', references: { table: 'bots', columns: ['id'] } },
          { name: 'to_bot_id', type: 'text', references: { table: 'bots', columns: ['id'] } },
          { name: 'owner_principal_id', type: 'text' },
          {
            name: 'pair_key',
            type: 'text',
          },
        ],
        checks: [
          { expression: "(type = 'project') = (lead_bot_id IS NOT NULL)" },
          {
            expression:
              "(type = 'card') = (parent_project_id IS NOT NULL AND card_todo_id IS NOT NULL AND direct_bot_id IS NOT NULL)",
          },
          {
            expression: "(type = 'card') OR (parent_project_id IS NULL AND card_todo_id IS NULL)",
          },
          {
            expression:
              "(type = 'bot_direct') = (from_bot_id IS NOT NULL AND to_bot_id IS NOT NULL)",
          },
          { expression: "(type = 'bot_direct') OR (from_bot_id IS NULL AND to_bot_id IS NULL)" },
        ],
        indexes: [
          {
            name: 'conversations_archived',
            columns: ['archived_at'],
            where: 'archived_at IS NOT NULL',
          },
          {
            name: 'conversations_one_direct_per_bot',
            expressions: [
              'direct_bot_id',
              {
                sqlite: "ifnull(owner_principal_id, '')",
                postgres: "coalesce(owner_principal_id, '')",
              },
            ],
            unique: true,
            where: "type = 'direct' AND read_only = 0",
          },
          {
            name: 'conversations_one_open_per_card',
            columns: ['card_todo_id'],
            unique: true,
            where: "type = 'card' AND read_only = 0",
          },
          {
            name: 'conversations_one_pair_per_bots',
            columns: ['pair_key'],
            unique: true,
            where: "type = 'bot_direct' AND pair_key IS NOT NULL",
          },
        ],
      },
      postgres: [
        {
          kind: 'raw',
          dialect: 'postgres',
          sql: 'ALTER TABLE conversations DROP CONSTRAINT conversations_type_check;',
        },
        {
          kind: 'raw',
          dialect: 'postgres',
          sql: "ALTER TABLE conversations ADD CONSTRAINT conversations_type_check CHECK (type IN ('direct', 'dm', 'project', 'card', 'bot_direct', 'remote_delegation'));",
        },
      ],
    },
    // 2) delegations：远程委派绑定列（全部可空，本地行保持 NULL）。
    {
      kind: 'addColumn',
      table: 'delegations',
      column: { name: 'remote_direction', type: 'text' },
    },
    {
      kind: 'addColumn',
      table: 'delegations',
      column: { name: 'remote_server_id', type: 'text' },
    },
    {
      kind: 'addColumn',
      table: 'delegations',
      column: { name: 'remote_server_name', type: 'text' },
    },
    {
      kind: 'addColumn',
      table: 'delegations',
      column: { name: 'remote_peer_name', type: 'text' },
    },
    {
      kind: 'addColumn',
      table: 'delegations',
      column: { name: 'remote_delegation_id', type: 'text' },
    },
    // 3) 远程委派幂等索引：同一服务端 + 方向 + 远程 id 至多一行。
    {
      kind: 'createIndex',
      table: 'delegations',
      index: {
        name: 'delegations_remote_ref',
        columns: ['remote_server_id', 'remote_direction', 'remote_delegation_id'],
        unique: true,
        where: 'remote_delegation_id IS NOT NULL',
      },
    },
    // 4) remote_delegations：团队端跨实例账本。
    {
      kind: 'createTable',
      table: {
        name: 'remote_delegations',
        columns: [
          { name: 'id', type: 'text', primaryKey: true },
          { name: 'direction', type: 'text', notNull: true },
          { name: 'principal_id', type: 'text', notNull: true },
          { name: 'from_bot_id', type: 'text', notNull: true },
          { name: 'from_bot_name', type: 'text', notNull: true },
          { name: 'from_conversation_id', type: 'text' },
          { name: 'to_bot_id', type: 'text', notNull: true },
          { name: 'to_bot_name', type: 'text', notNull: true },
          { name: 'task_text', type: 'text', notNull: true },
          {
            name: 'intent',
            type: 'text',
            notNull: true,
            default: { kind: 'literal', value: 'request' },
          },
          { name: 'status', type: 'text', notNull: true },
          { name: 'conversation_id', type: 'text' },
          { name: 'run_id', type: 'text' },
          { name: 'task_ids_json', type: 'text' },
          { name: 'result_excerpt', type: 'text' },
          { name: 'error_text', type: 'text' },
          {
            name: 'cancel_requested',
            type: 'bool01',
            notNull: true,
            default: { kind: 'literal', value: 0 },
          },
          {
            name: 'local_terminal_ack',
            type: 'bool01',
            notNull: true,
            default: { kind: 'literal', value: 0 },
          },
          { name: 'local_delegation_id', type: 'text' },
          { name: 'target_connection_id', type: 'text' },
          { name: 'created_at', type: 'timestampMs', notNull: true },
          { name: 'updated_at', type: 'timestampMs', notNull: true },
        ],
        indexes: [
          {
            name: 'remote_delegations_by_principal',
            columns: ['principal_id', 'direction', 'status'],
          },
          { name: 'remote_delegations_by_status', columns: ['direction', 'status'] },
        ],
      },
    },
  ],
};
