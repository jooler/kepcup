/**
 * 分组负责人（分组大管家）：main 0099。
 *
 * - `bots` 追加 `group_leader`（bool01，默认 0）+ 部分唯一索引
 *   `bots_one_active_group_leader`（`group_leader = 1 AND status = 'active'` 按 `kind` 唯一）：
 *   一个分组（`bot.kind`）至多一个 active 负责人。
 * - 重建 `approvals`：kind CHECK 追加 `group_leader_action`（分组负责人跨 Bot 写操作的确认卡）。
 *
 * 不可变快照：TableDef 全部内联（不引用 model.ts）。SQLite 侧 rebuild 需要
 * FOREIGN KEYS OFF；PostgreSQL 用显式 ALTER 换 CHECK 约束。
 */
import type { MigrationSpec } from '@kepcup/schema';

export const spec: MigrationSpec = {
  name: 'bot_group_leader',
  store: 'main',
  versions: { sqlite: 99, postgres: 11 },
  requiresForeignKeysOff: true,
  operations: [
    {
      kind: 'addColumn',
      table: 'bots',
      column: {
        name: 'group_leader',
        type: 'bool01',
        notNull: true,
        default: { kind: 'literal', value: 0 },
      },
    },
    {
      kind: 'createIndex',
      table: 'bots',
      index: {
        name: 'bots_one_active_group_leader',
        columns: ['kind'],
        unique: true,
        where: "group_leader = 1 AND status = 'active'",
      },
    },
    {
      kind: 'rebuildTable',
      table: {
        name: 'approvals',
        columns: [
          { name: 'id', type: 'text', primaryKey: true },
          {
            name: 'kind',
            type: 'text',
            notNull: true,
            check:
              "kind IN ('access', 'unsandboxed', 'command', 'git_remote', 'environment', 'skill_import', 'profile_change', 'skill_preset', 'mcp_tool', 'butler_proposal', 'agent_tool', 'egress', 'mail_send', 'bot_handover', 'computer_control', 'worktree_apply', 'ssh_exec', 'ssh_sftp', 'group_leader_action')",
          },
          { name: 'bot_id', type: 'text' },
          { name: 'conversation_id', type: 'text' },
          { name: 'run_id', type: 'text' },
          { name: 'payload_json', type: 'json', notNull: true },
          {
            name: 'status',
            type: 'text',
            notNull: true,
            check: "status IN ('pending', 'approved', 'denied', 'cancelled', 'failed')",
          },
          { name: 'decision_json', type: 'json' },
          {
            name: 'auto_approved',
            type: 'bool01',
            notNull: true,
            default: { kind: 'literal', value: 0 },
          },
          { name: 'message_id', type: 'text' },
          { name: 'created_at', type: 'timestampMs', notNull: true },
          { name: 'decided_at', type: 'timestampMs' },
        ],
        indexes: [{ name: 'approvals_pending', columns: ['status', 'conversation_id'] }],
      },
      postgres: [
        {
          kind: 'raw',
          dialect: 'postgres',
          sql: 'ALTER TABLE approvals DROP CONSTRAINT approvals_kind_check;',
        },
        {
          kind: 'raw',
          dialect: 'postgres',
          sql: "ALTER TABLE approvals ADD CONSTRAINT approvals_kind_check CHECK (kind IN ('access', 'unsandboxed', 'command', 'git_remote', 'environment', 'skill_import', 'profile_change', 'skill_preset', 'mcp_tool', 'butler_proposal', 'agent_tool', 'egress', 'mail_send', 'bot_handover', 'computer_control', 'worktree_apply', 'ssh_exec', 'ssh_sftp', 'group_leader_action'));",
        },
      ],
    },
  ],
};
