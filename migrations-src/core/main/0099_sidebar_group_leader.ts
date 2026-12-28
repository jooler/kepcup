/**
 * 分组负责人（分组大管家）挂在左栏命名分组上：main 0099。
 *
 * - `sidebar_sections` 追加 `leader_bot_id`（可空）+ 部分唯一索引
 *   `sidebar_sections_leader`（`leader_bot_id IS NOT NULL` 按负责人唯一）：
 *   一个 Bot 至多负责一个分组；命名分组至多一个负责人由更新时替换保证。
 * - 重建 `approvals`：kind CHECK 追加 `group_leader_action`（分组负责人跨 Bot 写操作的确认卡）。
 *
 * 注意：「分组」是左栏对话分组（sidebar_sections / conversation_sidebar），不是
 * `bots.kind` 领域分类（两者独立）。应用未分发，不需要旧数据迁移。
 *
 * 不可变快照：TableDef 全部内联（不引用 model.ts）。SQLite 侧 rebuild 需要
 * FOREIGN KEYS OFF；PostgreSQL 用显式 ALTER 换 CHECK 约束。
 */
import type { MigrationSpec } from '@kepcup/schema';

export const spec: MigrationSpec = {
  name: 'sidebar_group_leader',
  store: 'main',
  versions: { sqlite: 99, postgres: 11 },
  requiresForeignKeysOff: true,
  operations: [
    {
      kind: 'addColumn',
      table: 'sidebar_sections',
      column: { name: 'leader_bot_id', type: 'text' },
    },
    {
      kind: 'createIndex',
      table: 'sidebar_sections',
      index: {
        name: 'sidebar_sections_leader',
        columns: ['leader_bot_id'],
        unique: true,
        where: 'leader_bot_id IS NOT NULL',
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
