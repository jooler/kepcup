/**
 * D152 SSH 运维（design 65 §4 / §4.6 / §4.7）：main 0091。
 *
 * - 5 张新表：ssh_hosts（主机库存）、ssh_host_jumps（跳板链）、ssh_host_bots（按 Bot
 *   绑定）、ssh_known_hosts（host key pin）、ssh_host_grants（命令级持续授权）。
 * - 重建 approvals：kind CHECK 追加 'ssh_exec' / 'ssh_sftp'（后者 P1 才产生卡，
 *   现在预留，避免 P1 再重建一次）。
 * - 重建 plugin_instances：kind CHECK 追加 'ssh-host'。plugin_items 不动。
 *
 * 不可变快照：TableDef 全部内联（不引用 model.ts）。SQLite 侧两次 rebuild 需要
 * FOREIGN KEYS OFF；PostgreSQL 没有重建语义，用显式 ALTER 换 CHECK 约束（PG 自动
 * 约束名 `<table>_<column>_check`）。
 */
import type { MigrationSpec } from '@kepcup/schema';

export const spec: MigrationSpec = {
  name: 'ssh_ops',
  store: 'main',
  versions: { sqlite: 91, postgres: 3 },
  requiresForeignKeysOff: true,
  operations: [
    // 1) approvals：kind CHECK 追加 ssh_exec / ssh_sftp（其余列与索引不变）。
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
              "kind IN ('access', 'unsandboxed', 'command', 'git_remote', 'environment', 'skill_import', 'profile_change', 'skill_preset', 'mcp_tool', 'butler_proposal', 'agent_tool', 'egress', 'mail_send', 'bot_handover', 'computer_control', 'worktree_apply', 'ssh_exec', 'ssh_sftp')",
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
          sql: "ALTER TABLE approvals ADD CONSTRAINT approvals_kind_check CHECK (kind IN ('access', 'unsandboxed', 'command', 'git_remote', 'environment', 'skill_import', 'profile_change', 'skill_preset', 'mcp_tool', 'butler_proposal', 'agent_tool', 'egress', 'mail_send', 'bot_handover', 'computer_control', 'worktree_apply', 'ssh_exec', 'ssh_sftp'));",
        },
      ],
    },
    // 2) plugin_instances：kind CHECK 追加 ssh-host（其余列不变）。
    {
      kind: 'rebuildTable',
      table: {
        name: 'plugin_instances',
        columns: [
          { name: 'id', type: 'text', primaryKey: true },
          {
            name: 'plugin_id',
            type: 'text',
            notNull: true,
            references: { table: 'plugins', columns: ['id'], onDelete: 'cascade' },
          },
          {
            name: 'kind',
            type: 'text',
            notNull: true,
            check: "kind IN ('mail','mcp','im','capability-model','ssh-host')",
          },
          { name: 'title', type: 'text', notNull: true },
          {
            name: 'config_json',
            type: 'json',
            notNull: true,
            default: { kind: 'literal', value: '{}' },
          },
          { name: 'created_at', type: 'timestampMs', notNull: true },
          { name: 'updated_at', type: 'timestampMs', notNull: true },
        ],
      },
      postgres: [
        {
          kind: 'raw',
          dialect: 'postgres',
          sql: 'ALTER TABLE plugin_instances DROP CONSTRAINT plugin_instances_kind_check;',
        },
        {
          kind: 'raw',
          dialect: 'postgres',
          sql: "ALTER TABLE plugin_instances ADD CONSTRAINT plugin_instances_kind_check CHECK (kind IN ('mail','mcp','im','capability-model','ssh-host'));",
        },
      ],
    },
    // 3) ssh_hosts：主机库存（1:1 指向插件实例，插件卸载时置 NULL 并软删）。
    {
      kind: 'createTable',
      table: {
        name: 'ssh_hosts',
        columns: [
          { name: 'id', type: 'text', primaryKey: true },
          {
            name: 'instance_id',
            type: 'text',
            references: { table: 'plugin_instances', columns: ['id'], onDelete: 'set null' },
          },
          { name: 'label', type: 'text', notNull: true },
          { name: 'host', type: 'text', notNull: true },
          {
            name: 'port',
            type: 'int',
            notNull: true,
            default: { kind: 'literal', value: 22 },
            check: 'port BETWEEN 1 AND 65535',
          },
          { name: 'username', type: 'text', notNull: true },
          {
            name: 'auth_method',
            type: 'text',
            notNull: true,
            check: "auth_method IN ('private_key','password')",
          },
          { name: 'default_shell', type: 'text' },
          { name: 'tags', type: 'text', notNull: true, default: { kind: 'literal', value: '' } },
          { name: 'notes', type: 'text', notNull: true, default: { kind: 'literal', value: '' } },
          { name: 'verified_at', type: 'timestampMs' },
          { name: 'created_at', type: 'timestampMs', notNull: true },
          { name: 'updated_at', type: 'timestampMs', notNull: true },
          { name: 'deleted_at', type: 'timestampMs' },
        ],
        indexes: [
          {
            name: 'ssh_hosts_instance',
            columns: ['instance_id'],
            where: 'instance_id IS NOT NULL',
          },
          { name: 'ssh_hosts_live', columns: ['deleted_at'] },
        ],
      },
    },
    // 4) ssh_host_jumps：跳板链（P1 使用；自环 / 重复位置由约束拒绝）。
    {
      kind: 'createTable',
      table: {
        name: 'ssh_host_jumps',
        columns: [
          {
            name: 'host_id',
            type: 'text',
            notNull: true,
            references: { table: 'ssh_hosts', columns: ['id'], onDelete: 'cascade' },
          },
          {
            name: 'jump_host_id',
            type: 'text',
            notNull: true,
            references: { table: 'ssh_hosts', columns: ['id'], onDelete: 'restrict' },
          },
          { name: 'position', type: 'int', notNull: true, check: 'position >= 0' },
        ],
        primaryKey: ['host_id', 'position'],
        unique: [['host_id', 'jump_host_id']],
        checks: [{ expression: 'host_id <> jump_host_id' }],
        indexes: [{ name: 'ssh_host_jumps_by_jump', columns: ['jump_host_id'] }],
      },
    },
    // 5) ssh_host_bots：按 Bot 授权（bot_id 不建 FK：Bot 是软删，服务层清理）。
    {
      kind: 'createTable',
      table: {
        name: 'ssh_host_bots',
        columns: [
          {
            name: 'host_id',
            type: 'text',
            notNull: true,
            references: { table: 'ssh_hosts', columns: ['id'], onDelete: 'cascade' },
          },
          { name: 'bot_id', type: 'text', notNull: true },
          { name: 'created_at', type: 'timestampMs', notNull: true },
        ],
        primaryKey: ['host_id', 'bot_id'],
        indexes: [{ name: 'ssh_host_bots_bot', columns: ['bot_id'] }],
      },
    },
    // 6) ssh_known_hosts：首次 pin / 用户显式替换的 host key（多 key type）。
    {
      kind: 'createTable',
      table: {
        name: 'ssh_known_hosts',
        columns: [
          {
            name: 'host_id',
            type: 'text',
            notNull: true,
            references: { table: 'ssh_hosts', columns: ['id'], onDelete: 'cascade' },
          },
          { name: 'host_port_key', type: 'text', notNull: true },
          { name: 'key_type', type: 'text', notNull: true },
          { name: 'fingerprint_sha256', type: 'text', notNull: true },
          { name: 'public_key', type: 'text', notNull: true },
          {
            name: 'source',
            type: 'text',
            notNull: true,
            check: "source IN ('user_pin','user_replaced')",
          },
          { name: 'created_at', type: 'timestampMs', notNull: true },
          { name: 'updated_at', type: 'timestampMs', notNull: true },
        ],
        primaryKey: ['host_id', 'host_port_key', 'key_type'],
        indexes: [{ name: 'ssh_known_hosts_port', columns: ['host_port_key'] }],
      },
    },
    // 7) ssh_host_grants：命令级持续授权（7 天过期；撤销写 revoked_at 保留行）。
    {
      kind: 'createTable',
      table: {
        name: 'ssh_host_grants',
        columns: [
          { name: 'id', type: 'text', primaryKey: true },
          { name: 'bot_id', type: 'text', notNull: true },
          {
            name: 'host_id',
            type: 'text',
            notNull: true,
            references: { table: 'ssh_hosts', columns: ['id'], onDelete: 'cascade' },
          },
          {
            name: 'conversation_id',
            type: 'text',
            references: { table: 'conversations', columns: ['id'], onDelete: 'cascade' },
          },
          {
            name: 'verb',
            type: 'text',
            notNull: true,
            check: "verb IN ('exec','sftp_read','sftp_write')",
          },
          { name: 'action_hash', type: 'text', notNull: true },
          { name: 'action_preview', type: 'text', notNull: true },
          { name: 'approval_id', type: 'text' },
          { name: 'created_at', type: 'timestampMs', notNull: true },
          { name: 'expires_at', type: 'timestampMs', notNull: true },
          { name: 'last_used_at', type: 'timestampMs' },
          { name: 'revoked_at', type: 'timestampMs' },
        ],
        indexes: [
          {
            name: 'ssh_host_grants_live',
            columns: ['bot_id', 'host_id', 'verb', 'action_hash'],
            where: 'revoked_at IS NULL',
          },
          {
            name: 'ssh_host_grants_conversation',
            columns: ['conversation_id'],
            where: 'conversation_id IS NOT NULL',
          },
          {
            name: 'ssh_host_grants_expiry',
            columns: ['expires_at'],
            where: 'revoked_at IS NULL',
          },
        ],
      },
    },
  ],
};
