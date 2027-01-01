/**
 * The core database schema as one logical model, shared by the SQLite and
 * PostgreSQL adapters.
 *
 * This file is plain data (types only from @kepcup/schema): the SQLite side of
 * core must keep working without a runtime dependency on the schema package.
 * Table order follows foreign-key dependencies (referenced tables first).
 *
 * Type overlay: SQLite DDL cannot express JSON text, millisecond timestamps or
 * 64-bit counters, so every column carries the intent recorded in the
 * PostgreSQL baseline (`bigint` / `timestampMs`, `json`, `blob`, `real`).
 */
import type { SchemaDef } from '@kepcup/schema';

// ---------------------------------------------------------------------------
// main store
// ---------------------------------------------------------------------------

const main: SchemaDef = {
  tables: [
    {
      name: 'bots',
      columns: [
        { name: 'id', type: 'text', primaryKey: true },
        { name: 'name', type: 'text', notNull: true },
        { name: 'avatar', type: 'text' },
        { name: 'bio', type: 'text', notNull: true, default: { kind: 'literal', value: '' } },
        { name: 'profile_json', type: 'json', notNull: true },
        {
          name: 'status',
          type: 'text',
          notNull: true,
          check: "status IN ('active', 'deleted')",
        },
        { name: 'created_at', type: 'timestampMs', notNull: true },
        { name: 'updated_at', type: 'timestampMs', notNull: true },
        { name: 'deleted_at', type: 'timestampMs' },
        { name: 'setup_state', type: 'text' },
        { name: 'system_role', type: 'text' },
        { name: 'kind', type: 'text' },
        { name: 'avatar_mask', type: 'text' },
        { name: 'avatar_padding', type: 'int' },
        { name: 'accent_color', type: 'text' },
      ],
      indexes: [
        {
          name: 'bots_one_active_butler',
          columns: ['system_role'],
          unique: true,
          where: "system_role = 'butler' AND status = 'active'",
        },
      ],
    },
    {
      name: 'skill_library',
      columns: [
        { name: 'id', type: 'text', primaryKey: true },
        { name: 'name', type: 'text', notNull: true },
        { name: 'source_url', type: 'text', notNull: true },
        { name: 'commit_oid', type: 'text', notNull: true },
        { name: 'content_hash', type: 'text', notNull: true },
        { name: 'rel_path', type: 'text', notNull: true },
        { name: 'scan_json', type: 'json', notNull: true },
        { name: 'imported_at', type: 'timestampMs', notNull: true },
      ],
      unique: [['name', 'content_hash']],
    },
    {
      name: 'bot_skills',
      columns: [
        { name: 'bot_id', type: 'text', notNull: true },
        { name: 'name', type: 'text', notNull: true },
        {
          name: 'kind',
          type: 'text',
          notNull: true,
          check: "kind IN ('builtin', 'imported', 'authored')",
        },
        {
          name: 'library_id',
          type: 'text',
          references: { table: 'skill_library', columns: ['id'] },
        },
        {
          name: 'status',
          type: 'text',
          notNull: true,
          check: "status IN ('draft', 'active', 'disabled', 'incompatible')",
        },
        { name: 'status_reason', type: 'text' },
        { name: 'created_at', type: 'timestampMs', notNull: true },
        { name: 'updated_at', type: 'timestampMs', notNull: true },
      ],
      primaryKey: ['bot_id', 'name'],
    },
    {
      name: 'public_skills',
      columns: [
        { name: 'name', type: 'text', primaryKey: true },
        {
          name: 'library_id',
          type: 'text',
          notNull: true,
          references: { table: 'skill_library', columns: ['id'] },
        },
        {
          name: 'status',
          type: 'text',
          notNull: true,
          check: "status IN ('active', 'disabled', 'incompatible')",
        },
        { name: 'status_reason', type: 'text' },
        { name: 'created_at', type: 'timestampMs', notNull: true },
        { name: 'updated_at', type: 'timestampMs', notNull: true },
      ],
    },
    {
      name: 'local_skills',
      columns: [
        { name: 'name', type: 'text', primaryKey: true },
        { name: 'source_path', type: 'text', notNull: true },
        { name: 'source_root', type: 'text', notNull: true },
        { name: 'content_hash', type: 'text', notNull: true },
        { name: 'library_id', type: 'text' },
        { name: 'enabled', type: 'bool01', notNull: true, default: { kind: 'literal', value: 0 } },
        { name: 'bot_ids', type: 'text', notNull: true, default: { kind: 'literal', value: '[]' } },
        { name: 'scan_json', type: 'json', notNull: true },
        { name: 'last_scanned_at', type: 'timestampMs', notNull: true },
        { name: 'created_at', type: 'timestampMs', notNull: true },
        { name: 'updated_at', type: 'timestampMs', notNull: true },
      ],
      indexes: [{ name: 'local_skills_enabled', columns: ['enabled'] }],
    },
    {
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
        { name: 'last_seq', type: 'bigint', notNull: true, default: { kind: 'literal', value: 0 } },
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
        { expression: "(type = 'card') OR (parent_project_id IS NULL AND card_todo_id IS NULL)" },
        {
          expression: "(type = 'bot_direct') = (from_bot_id IS NOT NULL AND to_bot_id IS NOT NULL)",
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
    {
      name: 'bot_chat_state',
      columns: [
        { name: 'pair_key', type: 'text', primaryKey: true },
        {
          name: 'consecutive_hops',
          type: 'int',
          notNull: true,
          default: { kind: 'literal', value: 0 },
        },
        { name: 'last_from_bot_id', type: 'text' },
        { name: 'last_at', type: 'timestampMs' },
        { name: 'paused_until', type: 'timestampMs' },
      ],
    },
    {
      name: 'conversation_members',
      columns: [
        {
          name: 'conversation_id',
          type: 'text',
          notNull: true,
          references: { table: 'conversations', columns: ['id'], onDelete: 'cascade' },
        },
        {
          name: 'bot_id',
          type: 'text',
          notNull: true,
          references: { table: 'bots', columns: ['id'] },
        },
        { name: 'joined_at', type: 'timestampMs', notNull: true },
      ],
      primaryKey: ['conversation_id', 'bot_id'],
    },
    {
      name: 'conversation_principals',
      columns: [
        {
          name: 'conversation_id',
          type: 'text',
          notNull: true,
          references: { table: 'conversations', columns: ['id'], onDelete: 'cascade' },
        },
        { name: 'principal_id', type: 'text', notNull: true },
        { name: 'role', type: 'text', notNull: true, check: "role IN ('member', 'lead')" },
        { name: 'joined_at', type: 'timestampMs', notNull: true },
        { name: 'left_at', type: 'timestampMs' },
      ],
      primaryKey: ['conversation_id', 'principal_id'],
      indexes: [{ name: 'conversation_principals_by_principal', columns: ['principal_id'] }],
    },
    {
      name: 'conversation_reads',
      columns: [
        {
          name: 'conversation_id',
          type: 'text',
          notNull: true,
          references: { table: 'conversations', columns: ['id'], onDelete: 'cascade' },
        },
        { name: 'principal_id', type: 'text', notNull: true },
        { name: 'last_read_seq', type: 'bigint', notNull: true },
      ],
      primaryKey: ['conversation_id', 'principal_id'],
    },
    {
      name: 'conversation_notes',
      columns: [
        { name: 'id', type: 'text', primaryKey: true },
        {
          name: 'conversation_id',
          type: 'text',
          notNull: true,
          references: { table: 'conversations', columns: ['id'], onDelete: 'cascade' },
        },
        { name: 'text', type: 'text', notNull: true },
        { name: 'created_at', type: 'timestampMs', notNull: true },
        { name: 'updated_at', type: 'timestampMs', notNull: true },
      ],
      indexes: [
        { name: 'conversation_notes_conversation', columns: ['conversation_id', 'created_at'] },
      ],
    },
    {
      name: 'conversation_compactions',
      columns: [
        { name: 'id', type: 'text', primaryKey: true },
        {
          name: 'conversation_id',
          type: 'text',
          notNull: true,
          references: { table: 'conversations', columns: ['id'], onDelete: 'cascade' },
        },
        { name: 'seq', type: 'bigint', notNull: true },
        { name: 'summary', type: 'text', notNull: true },
        { name: 'start_seq', type: 'bigint', notNull: true },
        { name: 'end_seq', type: 'bigint', notNull: true },
        { name: 'start_message_id', type: 'text' },
        { name: 'end_message_id', type: 'text' },
        { name: 'rounds', type: 'bigint', notNull: true, default: { kind: 'literal', value: 0 } },
        {
          name: 'token_estimate',
          type: 'bigint',
          notNull: true,
          default: { kind: 'literal', value: 0 },
        },
        { name: 'provider', type: 'text' },
        { name: 'model', type: 'text' },
        { name: 'run_id', type: 'text' },
        { name: 'status', type: 'text', notNull: true, check: "status IN ('ok', 'partial')" },
        { name: 'created_at', type: 'timestampMs', notNull: true },
        { name: 'rowid', type: 'bigint', rowidAlias: true },
      ],
      indexes: [
        { name: 'conversation_compactions_recent', expressions: ['conversation_id', 'seq DESC'] },
        { name: 'conversation_compactions_seq', columns: ['conversation_id', 'seq'], unique: true },
      ],
    },
    {
      name: 'sidebar_sections',
      columns: [
        { name: 'id', type: 'text', primaryKey: true },
        {
          name: 'name',
          type: 'text',
          check: {
            sqlite: 'name IS NULL OR (length(name) BETWEEN 1 AND 40 AND instr(name, char(0)) = 0)',
            postgres: 'name IS NULL OR (length(name) BETWEEN 1 AND 40)',
          },
        },
        { name: 'position', type: 'real', notNull: true },
        {
          name: 'collapsed',
          type: 'bool01',
          notNull: true,
          default: { kind: 'literal', value: 0 },
          check: 'collapsed IN (0, 1)',
        },
        { name: 'created_at', type: 'timestampMs', notNull: true },
        { name: 'updated_at', type: 'timestampMs', notNull: true },
        { name: 'leader_bot_id', type: 'text' },
        // 折叠（0104）：折叠状态下被隐藏的条目 id JSON 数组（NULL = 无隐藏条目；
        // 与 collapsed 同置同清）。条目 id 是本地会话 / Connect 会话的 conversationId。
        { name: 'hidden_entries', type: 'json' },
      ],
      checks: [{ expression: "(id = 'unassigned') = (name IS NULL)" }],
      indexes: [
        { name: 'sidebar_sections_order', columns: ['position'] },
        {
          name: 'sidebar_sections_leader',
          columns: ['leader_bot_id'],
          unique: true,
          where: 'leader_bot_id IS NOT NULL',
        },
      ],
    },
    {
      name: 'conversation_sidebar',
      columns: [
        {
          name: 'conversation_id',
          type: 'text',
          primaryKey: true,
          references: { table: 'conversations', columns: ['id'], onDelete: 'cascade' },
        },
        {
          name: 'section_id',
          type: 'text',
          notNull: true,
          default: { kind: 'literal', value: 'unassigned' },
          references: { table: 'sidebar_sections', columns: ['id'], onDelete: 'set default' },
        },
        {
          name: 'pinned',
          type: 'bool01',
          notNull: true,
          default: { kind: 'literal', value: 0 },
          check: 'pinned IN (0, 1)',
        },
        { name: 'created_at', type: 'timestampMs', notNull: true },
        { name: 'updated_at', type: 'timestampMs', notNull: true },
      ],
      indexes: [{ name: 'conversation_sidebar_section', columns: ['section_id'] }],
    },
    {
      name: 'connect_conversation_sidebar',
      columns: [
        { name: 'connect_conversation_id', type: 'text', primaryKey: true },
        {
          name: 'section_id',
          type: 'text',
          notNull: true,
          default: { kind: 'literal', value: 'unassigned' },
          references: { table: 'sidebar_sections', columns: ['id'], onDelete: 'set default' },
        },
        {
          name: 'item_kind',
          type: 'text',
          notNull: true,
          default: { kind: 'literal', value: 'human' },
          check: "item_kind IN ('human', 'bot', 'official')",
        },
        { name: 'title', type: 'text' },
        { name: 'last_preview', type: 'text' },
        {
          name: 'unread_count',
          type: 'int',
          notNull: true,
          default: { kind: 'literal', value: 0 },
          check: 'unread_count >= 0',
        },
        { name: 'last_active_at', type: 'timestampMs' },
        { name: 'created_at', type: 'timestampMs', notNull: true },
        { name: 'updated_at', type: 'timestampMs', notNull: true },
      ],
      indexes: [{ name: 'connect_conversation_sidebar_section', columns: ['section_id'] }],
    },
    {
      name: 'messages',
      columns: [
        { name: 'id', type: 'text', primaryKey: true },
        {
          name: 'conversation_id',
          type: 'text',
          notNull: true,
          references: { table: 'conversations', columns: ['id'], onDelete: 'cascade' },
        },
        { name: 'seq', type: 'bigint', notNull: true },
        {
          name: 'sender_type',
          type: 'text',
          notNull: true,
          check: "sender_type IN ('user', 'bot', 'system')",
        },
        { name: 'sender_bot_id', type: 'text' },
        {
          name: 'kind',
          type: 'text',
          notNull: true,
          check: "kind IN ('text', 'system_event', 'card', 'task_event')",
        },
        { name: 'content_json', type: 'json', notNull: true },
        { name: 'reply_to', type: 'text' },
        {
          name: 'mentions_json',
          type: 'json',
          notNull: true,
          default: { kind: 'literal', value: '[]' },
        },
        { name: 'batch_id', type: 'text' },
        { name: 'run_id', type: 'text' },
        {
          name: 'status',
          type: 'text',
          notNull: true,
          default: { kind: 'literal', value: 'normal' },
          check: "status IN ('normal', 'recalled', 'edited')",
        },
        { name: 'edited_at', type: 'timestampMs' },
        { name: 'created_at', type: 'timestampMs', notNull: true },
        { name: 'owner_bot_id', type: 'text' },
        { name: 'task_id', type: 'text' },
        { name: 'sender_principal_id', type: 'text' },
        { name: 'sender_name', type: 'text' },
        { name: 'updated_at', type: 'timestampMs' },
      ],
      unique: [['conversation_id', 'seq']],
      indexes: [
        { name: 'messages_conv_owner_seq', columns: ['conversation_id', 'owner_bot_id', 'seq'] },
        { name: 'messages_conv_seq', columns: ['conversation_id', 'seq'] },
        { name: 'messages_task', columns: ['task_id'] },
        {
          name: 'messages_task_terminal',
          columns: ['task_id'],
          unique: true,
          where: {
            sqlite:
              "kind = 'task_event' AND json_extract(content_json, '$.phase') IN ('result', 'failure')",
            postgres:
              "kind = 'task_event' AND content_json::jsonb ->> 'phase' IN ('result', 'failure')",
          },
        },
      ],
      // SQLite advances updated_at with an AFTER trigger; PostgreSQL uses a
      // BEFORE trigger plus a function so NEW.updated_at is set before the row
      // is written (clock_timestamp, not the transaction start time).
      raw: [
        {
          dialect: 'sqlite',
          sql: `CREATE TRIGGER messages_touch_updated_at
  AFTER UPDATE OF content_json, status, edited_at ON messages
BEGIN
  UPDATE messages
     SET updated_at = CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)
   WHERE id = OLD.id;
END;`,
        },
        {
          dialect: 'postgres',
          sql: `CREATE FUNCTION messages_touch_updated_at() RETURNS trigger AS $$
BEGIN
  NEW.updated_at := (extract(epoch from clock_timestamp()) * 1000)::bigint;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER messages_touch_updated_at
  BEFORE UPDATE OF content_json, status, edited_at ON messages
  FOR EACH ROW EXECUTE FUNCTION messages_touch_updated_at();`,
        },
      ],
    },
    {
      name: 'attachments',
      columns: [
        { name: 'id', type: 'text', primaryKey: true },
        {
          name: 'conversation_id',
          type: 'text',
          notNull: true,
          references: { table: 'conversations', columns: ['id'], onDelete: 'cascade' },
        },
        {
          name: 'message_id',
          type: 'text',
          references: { table: 'messages', columns: ['id'], onDelete: 'cascade' },
        },
        { name: 'file_name', type: 'text', notNull: true },
        { name: 'mime', type: 'text', notNull: true },
        { name: 'size', type: 'bigint', notNull: true },
        { name: 'sha256', type: 'text', notNull: true },
        { name: 'rel_path', type: 'text', notNull: true },
        { name: 'created_at', type: 'timestampMs', notNull: true },
      ],
    },
    {
      name: 'message_reactions',
      columns: [
        { name: 'scope', type: 'text', notNull: true },
        { name: 'message_id', type: 'text', notNull: true },
        { name: 'conversation_id', type: 'text', notNull: true },
        { name: 'client_id', type: 'text', notNull: true },
        { name: 'emoji', type: 'text', notNull: true },
        { name: 'created_at', type: 'timestampMs', notNull: true },
      ],
      primaryKey: ['scope', 'message_id', 'client_id'],
      indexes: [{ name: 'message_reactions_conv', columns: ['scope', 'conversation_id'] }],
    },
    {
      name: 'composer_drafts',
      columns: [
        {
          name: 'conversation_id',
          type: 'text',
          notNull: true,
          references: { table: 'conversations', columns: ['id'], onDelete: 'cascade' },
        },
        {
          name: 'principal_key',
          type: 'text',
          notNull: true,
          default: { kind: 'literal', value: '' },
        },
        { name: 'doc_json', type: 'json', notNull: true },
        {
          name: 'mentions_json',
          type: 'json',
          notNull: true,
          default: { kind: 'literal', value: '[]' },
        },
        { name: 'reply_to', type: 'text' },
        {
          name: 'attachments_json',
          type: 'json',
          notNull: true,
          default: { kind: 'literal', value: '[]' },
        },
        { name: 'version', type: 'bigint', notNull: true, default: { kind: 'literal', value: 0 } },
        { name: 'updated_at', type: 'timestampMs', notNull: true },
      ],
      primaryKey: ['conversation_id', 'principal_key'],
    },
    {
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
    {
      name: 'audit_log',
      columns: [
        { name: 'id', type: 'text', primaryKey: true },
        { name: 'run_id', type: 'text' },
        { name: 'bot_id', type: 'text' },
        { name: 'conversation_id', type: 'text' },
        { name: 'action', type: 'text', notNull: true },
        { name: 'detail_json', type: 'json', notNull: true },
        { name: 'created_at', type: 'timestampMs', notNull: true },
      ],
      indexes: [
        { name: 'audit_log_by_bot', columns: ['bot_id', 'created_at'] },
        { name: 'audit_log_by_conv', columns: ['conversation_id', 'created_at'] },
      ],
    },
    {
      name: 'delegations',
      columns: [
        { name: 'id', type: 'text', primaryKey: true },
        { name: 'from_bot_id', type: 'text', notNull: true },
        { name: 'to_bot_id', type: 'text', notNull: true },
        { name: 'from_conversation_id', type: 'text', notNull: true },
        { name: 'to_conversation_id', type: 'text' },
        { name: 'task_text', type: 'text', notNull: true },
        {
          name: 'status',
          type: 'text',
          notNull: true,
          check:
            "status IN ('submitted', 'working', 'awaiting_tasks', 'completed', 'failed', 'cancelled')",
        },
        { name: 'depth', type: 'int', notNull: true, default: { kind: 'literal', value: 1 } },
        { name: 'from_run_id', type: 'text' },
        { name: 'sent_message_id', type: 'text' },
        { name: 'to_message_id', type: 'text' },
        { name: 'run_id', type: 'text' },
        { name: 'result_excerpt', type: 'text' },
        { name: 'result_message_id', type: 'text' },
        { name: 'result_card_id', type: 'text' },
        { name: 'error_text', type: 'text' },
        { name: 'created_at', type: 'timestampMs', notNull: true },
        { name: 'updated_at', type: 'timestampMs', notNull: true },
        {
          name: 'intent',
          type: 'text',
          notNull: true,
          default: { kind: 'literal', value: 'request' },
        },
        {
          name: 'task_ids_json',
          type: 'json',
          notNull: true,
          default: { kind: 'literal', value: '[]' },
        },
        { name: 'exchange_conversation_id', type: 'text' },
        {
          name: 'attachments_json',
          type: 'json',
          notNull: true,
          default: { kind: 'literal', value: '[]' },
        },
        { name: 'remote_direction', type: 'text' },
        { name: 'remote_server_id', type: 'text' },
        { name: 'remote_server_name', type: 'text' },
        { name: 'remote_peer_name', type: 'text' },
        { name: 'remote_delegation_id', type: 'text' },
        { name: 'remote_principal_id', type: 'text' },
      ],
      indexes: [
        { name: 'delegations_from_conversation', columns: ['from_conversation_id'] },
        { name: 'delegations_run', columns: ['run_id'] },
        { name: 'delegations_status', columns: ['status'] },
        { name: 'delegations_to_bot_status', columns: ['to_bot_id', 'status'] },
        { name: 'delegations_exchange', columns: ['exchange_conversation_id'] },
        {
          name: 'delegations_remote_ref',
          columns: ['remote_server_id', 'remote_direction', 'remote_delegation_id'],
          unique: true,
          where: 'remote_delegation_id IS NOT NULL',
        },
      ],
    },
    {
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
        { name: 'attempts', type: 'int', notNull: true, default: { kind: 'literal', value: 0 } },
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
    {
      name: 'egress_allows',
      columns: [
        { name: 'conversation_id', type: 'text', notNull: true },
        { name: 'scope', type: 'text', notNull: true },
        { name: 'expires_at', type: 'timestampMs', notNull: true },
      ],
      primaryKey: ['conversation_id', 'scope'],
      indexes: [{ name: 'egress_allows_expires', columns: ['expires_at'] }],
    },
    {
      name: 'episodes',
      columns: [
        { name: 'id', type: 'text', primaryKey: true },
        {
          name: 'conversation_id',
          type: 'text',
          notNull: true,
          references: { table: 'conversations', columns: ['id'], onDelete: 'cascade' },
        },
        { name: 'root_batch_id', type: 'text', notNull: true },
        {
          name: 'status',
          type: 'text',
          notNull: true,
          default: { kind: 'literal', value: 'active' },
          check: "status IN ('active', 'paused', 'stopped')",
        },
        { name: 'hops', type: 'bigint', notNull: true, default: { kind: 'literal', value: 0 } },
        {
          name: 'pair_hops_json',
          type: 'json',
          notNull: true,
          default: { kind: 'literal', value: '{}' },
        },
        {
          name: 'pending_json',
          type: 'json',
          notNull: true,
          default: { kind: 'literal', value: '[]' },
        },
        { name: 'paused_at', type: 'timestampMs' },
        { name: 'created_at', type: 'timestampMs', notNull: true },
      ],
      indexes: [{ name: 'episodes_by_conversation', columns: ['conversation_id', 'created_at'] }],
    },
    {
      name: 'grants',
      columns: [
        { name: 'id', type: 'text', primaryKey: true },
        { name: 'bot_id', type: 'text', notNull: true },
        {
          name: 'conversation_id',
          type: 'text',
          notNull: true,
          references: { table: 'conversations', columns: ['id'], onDelete: 'cascade' },
        },
        { name: 'path', type: 'text', notNull: true },
        { name: 'access', type: 'text', notNull: true, check: "access IN ('read', 'write')" },
        {
          name: 'duration',
          type: 'text',
          notNull: true,
          check: "duration IN ('once', 'task', 'conversation')",
        },
        { name: 'run_id', type: 'text' },
        { name: 'approval_id', type: 'text' },
        { name: 'created_at', type: 'timestampMs', notNull: true },
        { name: 'revoked_at', type: 'timestampMs' },
      ],
      indexes: [
        {
          name: 'grants_active',
          columns: ['conversation_id', 'bot_id'],
          where: 'revoked_at IS NULL',
        },
      ],
    },
    {
      name: 'git_remote_grants',
      columns: [
        { name: 'id', type: 'text', primaryKey: true },
        { name: 'bot_id', type: 'text', notNull: true },
        {
          name: 'conversation_id',
          type: 'text',
          references: { table: 'conversations', columns: ['id'], onDelete: 'cascade' },
        },
        { name: 'operation', type: 'text', notNull: true },
        { name: 'remote', type: 'text', notNull: true },
        { name: 'approval_id', type: 'text' },
        { name: 'created_at', type: 'timestampMs', notNull: true },
        { name: 'revoked_at', type: 'timestampMs' },
      ],
      indexes: [
        {
          name: 'git_remote_grants_conversation',
          columns: ['conversation_id'],
          where: 'conversation_id IS NOT NULL',
        },
        {
          name: 'git_remote_grants_live',
          columns: ['bot_id', 'operation', 'remote'],
          where: 'revoked_at IS NULL',
        },
      ],
    },
    {
      name: 'host_boots',
      columns: [
        { name: 'id', type: 'text', primaryKey: true },
        { name: 'started_at', type: 'timestampMs', notNull: true },
        { name: 'version', type: 'text' },
        {
          name: 'clean_exit',
          type: 'bool01',
          notNull: true,
          default: { kind: 'literal', value: 0 },
        },
      ],
      indexes: [{ name: 'host_boots_started', columns: ['started_at'] }],
    },
    {
      name: 'jobs',
      columns: [
        { name: 'id', type: 'text', primaryKey: true },
        { name: 'type', type: 'text', notNull: true },
        { name: 'bot_id', type: 'text' },
        { name: 'conversation_id', type: 'text' },
        { name: 'payload_json', type: 'json', notNull: true },
        { name: 'priority', type: 'int', notNull: true },
        {
          name: 'status',
          type: 'text',
          notNull: true,
          check: "status IN ('pending', 'running', 'done', 'failed', 'cancelled')",
        },
        { name: 'attempts', type: 'int', notNull: true, default: { kind: 'literal', value: 0 } },
        { name: 'run_after', type: 'timestampMs', notNull: true },
        { name: 'dedupe_key', type: 'text' },
        { name: 'created_at', type: 'timestampMs', notNull: true },
        { name: 'updated_at', type: 'timestampMs', notNull: true },
        { name: 'last_error', type: 'text' },
        { name: 'rowid', type: 'bigint', rowidAlias: true },
      ],
      indexes: [
        {
          name: 'jobs_dedupe',
          columns: ['dedupe_key'],
          unique: true,
          where: "status = 'pending'",
        },
        { name: 'jobs_pending', columns: ['status', 'run_after', 'priority'] },
      ],
    },
    {
      name: 'memo_groups',
      columns: [
        { name: 'id', type: 'text', primaryKey: true },
        {
          name: 'title',
          type: 'text',
          notNull: true,
          check: {
            sqlite: 'length(title) BETWEEN 1 AND 60 AND instr(title, char(0)) = 0',
            postgres: 'length(title) BETWEEN 1 AND 60',
          },
        },
        { name: 'position', type: 'real', notNull: true },
        { name: 'created_at', type: 'timestampMs', notNull: true },
        { name: 'updated_at', type: 'timestampMs', notNull: true },
        { name: 'owner_principal_id', type: 'text' },
      ],
      indexes: [{ name: 'memo_groups_owner', columns: ['owner_principal_id'] }],
    },
    {
      name: 'memos',
      columns: [
        { name: 'id', type: 'text', primaryKey: true },
        { name: 'body', type: 'text', notNull: true },
        { name: 'pinned', type: 'bool01', notNull: true, default: { kind: 'literal', value: 0 } },
        { name: 'source', type: 'text', notNull: true, check: "source IN ('user', 'butler')" },
        { name: 'created_at', type: 'timestampMs', notNull: true },
        { name: 'updated_at', type: 'timestampMs', notNull: true },
        { name: 'deleted_at', type: 'timestampMs' },
        {
          name: 'sort_at',
          type: 'timestampMs',
          notNull: true,
          default: { kind: 'literal', value: 0 },
        },
        {
          name: 'group_id',
          type: 'text',
          references: { table: 'memo_groups', columns: ['id'], onDelete: 'set null' },
        },
        { name: 'position', type: 'real', notNull: true, default: { kind: 'literal', value: 0 } },
        { name: 'owner_principal_id', type: 'text' },
      ],
      indexes: [
        { name: 'memos_group', columns: ['group_id'] },
        { name: 'memos_live', expressions: ['deleted_at', 'pinned DESC', 'position ASC'] },
        { name: 'memos_owner', columns: ['owner_principal_id'] },
      ],
    },
    {
      name: 'checklist_items',
      columns: [
        { name: 'id', type: 'text', primaryKey: true },
        { name: 'title', type: 'text', notNull: true },
        { name: 'notes', type: 'text', notNull: true, default: { kind: 'literal', value: '' } },
        {
          name: 'done',
          type: 'bool01',
          notNull: true,
          default: { kind: 'literal', value: 0 },
        },
        { name: 'done_at', type: 'timestampMs' },
        { name: 'source', type: 'text', notNull: true, check: "source IN ('user', 'bot')" },
        { name: 'bot_id', type: 'text' },
        { name: 'created_at', type: 'timestampMs', notNull: true },
        { name: 'updated_at', type: 'timestampMs', notNull: true },
        { name: 'owner_principal_id', type: 'text' },
      ],
      indexes: [
        { name: 'checklist_items_owner', columns: ['owner_principal_id'] },
        { name: 'checklist_items_order', expressions: ['done', 'created_at DESC', 'id DESC'] },
      ],
    },
    {
      name: 'checklist_feedback',
      columns: [
        { name: 'id', type: 'text', primaryKey: true },
        { name: 'item_id', type: 'text', notNull: true },
        { name: 'content', type: 'text', notNull: true },
        {
          name: 'author_source',
          type: 'text',
          notNull: true,
          check: "author_source IN ('user', 'bot')",
        },
        { name: 'author_bot_id', type: 'text' },
        { name: 'created_at', type: 'timestampMs', notNull: true },
        { name: 'owner_principal_id', type: 'text' },
      ],
      indexes: [
        { name: 'checklist_feedback_item', columns: ['item_id', 'created_at', 'id'] },
        { name: 'checklist_feedback_owner', columns: ['owner_principal_id'] },
      ],
    },
    {
      name: 'okr_goals',
      columns: [
        { name: 'id', type: 'text', primaryKey: true },
        { name: 'bot_id', type: 'text', notNull: true },
        { name: 'conversation_id', type: 'text' },
        { name: 'title', type: 'text', notNull: true },
        {
          name: 'status',
          type: 'text',
          notNull: true,
          check: "status IN ('active', 'completed')",
        },
        { name: 'created_at', type: 'timestampMs', notNull: true },
        { name: 'updated_at', type: 'timestampMs', notNull: true },
        { name: 'completed_at', type: 'timestampMs' },
        { name: 'owner_principal_id', type: 'text' },
        { name: 'last_reminded_at', type: 'timestampMs' },
      ],
      indexes: [
        { name: 'okr_goals_bot', columns: ['bot_id'] },
        { name: 'okr_goals_owner', columns: ['owner_principal_id'] },
        { name: 'okr_goals_order', expressions: ['status', 'created_at DESC', 'id DESC'] },
      ],
    },
    {
      name: 'okr_key_results',
      columns: [
        { name: 'id', type: 'text', primaryKey: true },
        { name: 'goal_id', type: 'text', notNull: true },
        { name: 'title', type: 'text', notNull: true },
        {
          name: 'done',
          type: 'bool01',
          notNull: true,
          default: { kind: 'literal', value: 0 },
        },
        { name: 'done_at', type: 'timestampMs' },
        { name: 'created_at', type: 'timestampMs', notNull: true },
        { name: 'updated_at', type: 'timestampMs', notNull: true },
        { name: 'owner_principal_id', type: 'text' },
      ],
      indexes: [
        { name: 'okr_key_results_goal', columns: ['goal_id'] },
        { name: 'okr_key_results_owner', columns: ['owner_principal_id'] },
      ],
    },
    {
      name: 'permission_modes',
      columns: [
        {
          name: 'conversation_id',
          type: 'text',
          primaryKey: true,
          references: { table: 'conversations', columns: ['id'], onDelete: 'cascade' },
        },
        { name: 'mode', type: 'text', notNull: true, check: "mode IN ('auto','bypass')" },
        { name: 'enabled_at', type: 'timestampMs', notNull: true },
        { name: 'until', type: 'timestampMs' },
        { name: 'updated_at', type: 'timestampMs', notNull: true },
      ],
    },
    {
      name: 'plugins',
      columns: [
        { name: 'id', type: 'text', primaryKey: true },
        { name: 'version', type: 'text', notNull: true },
        {
          name: 'origin',
          type: 'text',
          notNull: true,
          check: "origin IN ('marketplace','local')",
        },
        {
          name: 'tier',
          type: 'text',
          notNull: true,
          check: "tier IN ('verified','community','developer')",
        },
        {
          name: 'state',
          type: 'text',
          notNull: true,
          check: "state IN ('installing','installed','uninstalling')",
        },
        {
          name: 'enabled',
          type: 'bool01',
          notNull: true,
          default: { kind: 'literal', value: 1 },
          check: 'enabled IN (0,1)',
        },
        { name: 'package_sha256', type: 'text', notNull: true },
        { name: 'marketplace', type: 'text' },
        { name: 'dir', type: 'text', notNull: true },
        { name: 'installed_at', type: 'timestampMs', notNull: true },
        { name: 'updated_at', type: 'timestampMs', notNull: true },
        { name: 'update_to', type: 'text' },
        { name: 'update_snapshot', type: 'text' },
        {
          name: 'config_json',
          type: 'json',
          notNull: true,
          default: { kind: 'literal', value: '{}' },
        },
      ],
      checks: [
        { expression: "(origin = 'marketplace') = (marketplace IS NOT NULL)" },
        { expression: "(origin = 'local') = (tier = 'developer')" },
      ],
    },
    {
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
    {
      name: 'plugin_items',
      columns: [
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
          check:
            "kind IN ('skill','connector','mcp','mail','im','capability-model','disabled_connection')",
        },
        { name: 'ref', type: 'text', notNull: true },
        { name: 'rowid', type: 'bigint', rowidAlias: true },
      ],
      primaryKey: ['plugin_id', 'kind', 'ref'],
      indexes: [{ name: 'plugin_items_ref', columns: ['kind', 'ref'] }],
    },
    {
      name: 'plugin_storage',
      columns: [
        { name: 'plugin_id', type: 'text', notNull: true },
        { name: 'key', type: 'text', notNull: true },
        { name: 'value_json', type: 'json', notNull: true },
        { name: 'updated_at', type: 'timestampMs', notNull: true },
      ],
      primaryKey: ['plugin_id', 'key'],
    },
    {
      name: 'im_accounts',
      columns: [
        { name: 'id', type: 'text', primaryKey: true },
        {
          name: 'instance_id',
          type: 'text',
          notNull: true,
          references: { table: 'plugin_instances', columns: ['id'], onDelete: 'cascade' },
        },
        {
          name: 'transport',
          type: 'text',
          notNull: true,
          check: "transport IN ('ilink','wecom-app','telegram-bot','webhook')",
        },
        { name: 'api_base', type: 'text', notNull: true },
        { name: 'label', type: 'text', notNull: true },
        {
          name: 'status',
          type: 'text',
          notNull: true,
          check: "status IN ('connecting','ready','paused','auth_failed','error')",
        },
        { name: 'last_error', type: 'text' },
        { name: 'last_inbound_at', type: 'timestampMs' },
        { name: 'last_outbound_at', type: 'timestampMs' },
        {
          name: 'config_json',
          type: 'json',
          notNull: true,
          default: { kind: 'literal', value: '{}' },
        },
        // D156：账号内历史序号分配器（先例 conversations.last_seq）。
        {
          name: 'history_seq',
          type: 'bigint',
          notNull: true,
          default: { kind: 'literal', value: 0 },
        },
        { name: 'created_at', type: 'timestampMs', notNull: true },
        { name: 'updated_at', type: 'timestampMs', notNull: true },
      ],
      indexes: [{ name: 'im_accounts_instance', columns: ['instance_id'] }],
    },
    {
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
      // D156：多 Bot 绑定（同一个微信账号可指定给多个 Bot）。
      primaryKey: ['account_id', 'bot_id'],
      indexes: [{ name: 'im_account_bots_bot', columns: ['bot_id'] }],
    },
    {
      // D156：通道视角双向历史（入站全文 + 出站实际发送串），供后台路由 Agent 读取。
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
    {
      name: 'mail_accounts',
      columns: [
        { name: 'id', type: 'text', primaryKey: true },
        { name: 'address', type: 'text', notNull: true },
        { name: 'label', type: 'text', notNull: true },
        { name: 'provider', type: 'text', notNull: true },
        { name: 'imap_host', type: 'text', notNull: true },
        { name: 'imap_port', type: 'int', notNull: true },
        { name: 'imap_secure', type: 'text', notNull: true },
        { name: 'smtp_host', type: 'text', notNull: true },
        { name: 'smtp_port', type: 'int', notNull: true },
        { name: 'smtp_secure', type: 'text', notNull: true },
        { name: 'username', type: 'text', notNull: true },
        {
          name: 'mode',
          type: 'text',
          notNull: true,
          default: { kind: 'literal', value: 'auto' },
          check: "mode IN ('auto', 'poll_only')",
        },
        {
          name: 'poll_interval_sec',
          type: 'int',
          notNull: true,
          default: { kind: 'literal', value: 300 },
        },
        {
          name: 'status',
          type: 'text',
          notNull: true,
          default: { kind: 'literal', value: 'idle' },
          check: "status IN ('idle', 'running', 'paused', 'error')",
        },
        { name: 'listen', type: 'text', check: "listen IN ('idle', 'poll')" },
        { name: 'last_uid', type: 'bigint' },
        { name: 'unseen_count', type: 'bigint' },
        { name: 'last_error', type: 'text' },
        { name: 'last_ok_at', type: 'timestampMs' },
        {
          name: 'failure_streak',
          type: 'int',
          notNull: true,
          default: { kind: 'literal', value: 0 },
        },
        { name: 'created_at', type: 'timestampMs', notNull: true },
        { name: 'updated_at', type: 'timestampMs', notNull: true },
        { name: 'deleted_at', type: 'timestampMs' },
        { name: 'uid_validity', type: 'bigint' },
        {
          name: 'instance_id',
          type: 'text',
          references: { table: 'plugin_instances', columns: ['id'], onDelete: 'set null' },
        },
      ],
    },
    {
      name: 'mail_account_bots',
      columns: [
        {
          name: 'account_id',
          type: 'text',
          notNull: true,
          references: { table: 'mail_accounts', columns: ['id'] },
        },
        { name: 'bot_id', type: 'text', notNull: true },
        {
          name: 'alerts_paused',
          type: 'bool01',
          notNull: true,
          default: { kind: 'literal', value: 0 },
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
      indexes: [{ name: 'mail_account_bots_bot', columns: ['bot_id'] }],
    },
    {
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
    {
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
    {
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
    {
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
    {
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
    {
      name: 'todos',
      columns: [
        { name: 'id', type: 'text', primaryKey: true },
        { name: 'title', type: 'text', notNull: true },
        { name: 'notes', type: 'text', notNull: true, default: { kind: 'literal', value: '' } },
        { name: 'assignee_bot_id', type: 'text' },
        { name: 'assignee_project_id', type: 'text' },
        {
          name: 'status',
          type: 'text',
          notNull: true,
          check:
            "status IN ('draft', 'scheduled', 'in_progress', 'delivered', 'done', 'cancelled')",
        },
        { name: 'source', type: 'text', notNull: true, check: "source IN ('user', 'butler')" },
        { name: 'memo_id', type: 'text' },
        { name: 'blocked_reason', type: 'text' },
        { name: 'created_at', type: 'timestampMs', notNull: true },
        { name: 'updated_at', type: 'timestampMs', notNull: true },
        { name: 'closed_at', type: 'timestampMs' },
        { name: 'scheduled_by', type: 'text', check: "scheduled_by IN ('user', 'butler')" },
        { name: 'pending_when', type: 'text' },
        { name: 'position', type: 'real', notNull: true, default: { kind: 'literal', value: 0 } },
        { name: 'owner_principal_id', type: 'text' },
      ],
      indexes: [
        { name: 'todos_owner', columns: ['owner_principal_id'] },
        { name: 'todos_status', expressions: ['status', 'updated_at DESC'] },
      ],
    },
    {
      name: 'board_columns',
      columns: [
        { name: 'id', type: 'text', primaryKey: true },
        {
          name: 'project_id',
          type: 'text',
          notNull: true,
          references: { table: 'conversations', columns: ['id'], onDelete: 'cascade' },
        },
        {
          name: 'title',
          type: 'text',
          notNull: true,
          check: {
            sqlite: 'length(title) BETWEEN 1 AND 60 AND instr(title, char(0)) = 0',
            postgres: 'length(title) BETWEEN 1 AND 60',
          },
        },
        { name: 'position', type: 'real', notNull: true },
        { name: 'created_at', type: 'timestampMs', notNull: true },
      ],
      indexes: [{ name: 'board_columns_project', columns: ['project_id', 'position'] }],
    },
    {
      name: 'board_cards',
      columns: [
        {
          name: 'todo_id',
          type: 'text',
          primaryKey: true,
          references: { table: 'todos', columns: ['id'], onDelete: 'cascade' },
        },
        {
          name: 'project_id',
          type: 'text',
          notNull: true,
          references: { table: 'conversations', columns: ['id'], onDelete: 'cascade' },
        },
        {
          name: 'column_id',
          type: 'text',
          notNull: true,
          references: { table: 'board_columns', columns: ['id'] },
        },
        { name: 'position', type: 'real', notNull: true },
        { name: 'created_at', type: 'timestampMs', notNull: true },
      ],
      indexes: [
        { name: 'board_cards_column', columns: ['column_id', 'position'] },
        { name: 'board_cards_project', columns: ['project_id'] },
      ],
    },
    {
      name: 'todo_runs',
      columns: [
        { name: 'id', type: 'text', primaryKey: true },
        {
          name: 'todo_id',
          type: 'text',
          notNull: true,
          references: { table: 'todos', columns: ['id'], onDelete: 'cascade' },
        },
        { name: 'conversation_id', type: 'text', notNull: true },
        { name: 'message_id', type: 'text' },
        {
          name: 'status',
          type: 'text',
          notNull: true,
          check: "status IN ('dispatched', 'delivered', 'unclaimed', 'failed')",
        },
        { name: 'result_message_id', type: 'text' },
        { name: 'dispatched_at', type: 'timestampMs', notNull: true },
        { name: 'settled_at', type: 'timestampMs' },
      ],
      indexes: [{ name: 'todo_runs_todo', expressions: ['todo_id', 'dispatched_at DESC'] }],
    },
    {
      name: 'schedules',
      columns: [
        { name: 'id', type: 'text', primaryKey: true },
        { name: 'bot_id', type: 'text' },
        {
          name: 'conversation_id',
          type: 'text',
          notNull: true,
          references: { table: 'conversations', columns: ['id'], onDelete: 'cascade' },
        },
        { name: 'kind', type: 'text', notNull: true, check: "kind IN ('once', 'cron')" },
        { name: 'run_at', type: 'timestampMs' },
        { name: 'cron', type: 'text' },
        { name: 'timezone', type: 'text', notNull: true },
        { name: 'note', type: 'text', notNull: true },
        { name: 'commitment_id', type: 'text' },
        {
          name: 'status',
          type: 'text',
          notNull: true,
          check: "status IN ('active', 'done', 'cancelled')",
        },
        { name: 'next_fire_at', type: 'timestampMs' },
        { name: 'last_fired_at', type: 'timestampMs' },
        { name: 'created_at', type: 'timestampMs', notNull: true },
        { name: 'title', type: 'text', notNull: true, default: { kind: 'literal', value: '' } },
        {
          name: 'origin',
          type: 'text',
          notNull: true,
          default: { kind: 'literal', value: 'tool' },
          check: "origin IN ('tool', 'offer', 'proposal', 'commitment', 'workbench')",
        },
        {
          name: 'todo_id',
          type: 'text',
          references: { table: 'todos', columns: ['id'], onDelete: 'set null' },
        },
        { name: 'owner_principal_id', type: 'text' },
      ],
      checks: [
        { expression: "bot_id IS NOT NULL OR origin = 'workbench'" },
        { expression: "todo_id IS NULL OR origin = 'workbench'" },
      ],
      indexes: [
        { name: 'schedules_next', columns: ['status', 'next_fire_at'] },
        { name: 'schedules_owner', columns: ['owner_principal_id'] },
        { name: 'schedules_todo', columns: ['todo_id'] },
      ],
    },
    {
      name: 'stickies',
      columns: [
        { name: 'id', type: 'text', primaryKey: true },
        {
          name: 'conversation_id',
          type: 'text',
          notNull: true,
          references: { table: 'conversations', columns: ['id'], onDelete: 'cascade' },
        },
        {
          name: 'scope',
          type: 'text',
          notNull: true,
          check: "scope IN ('conversation', 'global')",
        },
        { name: 'text', type: 'text', notNull: true },
        { name: 'pos_x', type: 'int' },
        { name: 'pos_y', type: 'int' },
        { name: 'z', type: 'int', notNull: true },
        { name: 'created_at', type: 'timestampMs', notNull: true },
        { name: 'updated_at', type: 'timestampMs', notNull: true },
        { name: 'owner_principal_id', type: 'text' },
      ],
      indexes: [
        { name: 'stickies_conversation', columns: ['conversation_id'] },
        {
          name: 'stickies_global_owner',
          columns: ['owner_principal_id'],
          where: "scope = 'global'",
        },
      ],
    },
    {
      name: 'tool_usage_ledger',
      columns: [
        { name: 'id', type: 'text', primaryKey: true },
        { name: 'run_id', type: 'text', notNull: true },
        { name: 'bot_id', type: 'text' },
        { name: 'conversation_id', type: 'text' },
        { name: 'loop_type', type: 'text', notNull: true },
        { name: 'tool_name', type: 'text', notNull: true },
        {
          name: 'call_tokens',
          type: 'bigint',
          notNull: true,
          default: { kind: 'literal', value: 0 },
        },
        {
          name: 'result_tokens',
          type: 'bigint',
          notNull: true,
          default: { kind: 'literal', value: 0 },
        },
        { name: 'calls', type: 'bigint', notNull: true, default: { kind: 'literal', value: 1 } },
        { name: 'created_at', type: 'timestampMs', notNull: true },
      ],
      indexes: [{ name: 'tool_usage_by_day', columns: ['created_at'] }],
    },
    {
      name: 'usage_ledger',
      columns: [
        { name: 'id', type: 'text', primaryKey: true },
        { name: 'run_id', type: 'text', notNull: true },
        { name: 'bot_id', type: 'text' },
        { name: 'conversation_id', type: 'text' },
        { name: 'loop_type', type: 'text', notNull: true },
        { name: 'provider', type: 'text', notNull: true },
        { name: 'model', type: 'text', notNull: true },
        { name: 'input_tokens', type: 'bigint', notNull: true },
        { name: 'output_tokens', type: 'bigint', notNull: true },
        {
          name: 'cache_read_tokens',
          type: 'bigint',
          notNull: true,
          default: { kind: 'literal', value: 0 },
        },
        {
          name: 'cache_write_tokens',
          type: 'bigint',
          notNull: true,
          default: { kind: 'literal', value: 0 },
        },
        { name: 'cost_usd', type: 'real' },
        { name: 'created_at', type: 'timestampMs', notNull: true },
        { name: 'capability', type: 'text' },
        { name: 'model_entry_id', type: 'text' },
        { name: 'principal_id', type: 'text' },
        { name: 'rowid', type: 'bigint', rowidAlias: true },
      ],
      indexes: [{ name: 'usage_by_bot_day', columns: ['bot_id', 'created_at'] }],
    },
    {
      name: 'triggers',
      columns: [
        { name: 'id', type: 'text', primaryKey: true },
        { name: 'bot_id', type: 'text', notNull: true },
        {
          name: 'conversation_id',
          type: 'text',
          notNull: true,
          references: { table: 'conversations', columns: ['id'], onDelete: 'cascade' },
        },
        {
          name: 'kind',
          type: 'text',
          notNull: true,
          check: "kind IN ('app_start','event','condition','webhook')",
        },
        { name: 'source_json', type: 'json', notNull: true },
        { name: 'title', type: 'text', notNull: true, default: { kind: 'literal', value: '' } },
        { name: 'note', type: 'text', notNull: true },
        { name: 'once', type: 'bool01', notNull: true, default: { kind: 'literal', value: 0 } },
        { name: 'expires_at', type: 'timestampMs' },
        {
          name: 'status',
          type: 'text',
          notNull: true,
          check: "status IN ('active','paused','done','cancelled')",
        },
        {
          name: 'fire_count',
          type: 'bigint',
          notNull: true,
          default: { kind: 'literal', value: 0 },
        },
        { name: 'last_fired_at', type: 'timestampMs' },
        { name: 'next_eligible_at', type: 'timestampMs' },
        { name: 'last_matched', type: 'bigint' },
        { name: 'failures', type: 'bigint', notNull: true, default: { kind: 'literal', value: 0 } },
        { name: 'last_error', type: 'text' },
        { name: 'owner_principal_id', type: 'text' },
        { name: 'created_at', type: 'timestampMs', notNull: true },
        { name: 'updated_at', type: 'timestampMs', notNull: true },
      ],
      indexes: [
        { name: 'triggers_active', columns: ['status', 'kind'] },
        { name: 'triggers_bot', columns: ['bot_id', 'conversation_id', 'status'] },
        { name: 'triggers_owner', columns: ['owner_principal_id'] },
      ],
    },
    {
      name: 'watches',
      columns: [
        { name: 'id', type: 'text', primaryKey: true },
        { name: 'bot_id', type: 'text', notNull: true },
        {
          name: 'conversation_id',
          type: 'text',
          notNull: true,
          references: { table: 'conversations', columns: ['id'], onDelete: 'cascade' },
        },
        { name: 'source_json', type: 'json', notNull: true },
        { name: 'condition_json', type: 'json', notNull: true },
        { name: 'interval_sec', type: 'int', notNull: true, check: 'interval_sec >= 300' },
        {
          name: 'status',
          type: 'text',
          notNull: true,
          check: "status IN ('active', 'paused', 'stopped')",
        },
        { name: 'last_hash', type: 'text' },
        { name: 'last_quiet_hash', type: 'text' },
        { name: 'last_text', type: 'text' },
        {
          name: 'last_matched',
          type: 'bool01',
          notNull: true,
          default: { kind: 'literal', value: 0 },
        },
        {
          name: 'alert_seq',
          type: 'bigint',
          notNull: true,
          default: { kind: 'literal', value: 0 },
        },
        {
          name: 'alert_times_json',
          type: 'json',
          notNull: true,
          default: { kind: 'literal', value: '[]' },
        },
        { name: 'failures', type: 'bigint', notNull: true, default: { kind: 'literal', value: 0 } },
        { name: 'last_error', type: 'text' },
        { name: 'last_checked_at', type: 'timestampMs' },
        { name: 'next_check_at', type: 'timestampMs', notNull: true },
        { name: 'version', type: 'int', notNull: true, default: { kind: 'literal', value: 0 } },
        { name: 'created_at', type: 'timestampMs', notNull: true },
        { name: 'updated_at', type: 'timestampMs', notNull: true },
        { name: 'owner_principal_id', type: 'text' },
      ],
      indexes: [
        { name: 'watches_bot', columns: ['bot_id', 'status'] },
        { name: 'watches_conversation', columns: ['conversation_id'] },
        { name: 'watches_due', columns: ['status', 'next_check_at'] },
        { name: 'watches_owner', columns: ['owner_principal_id'] },
      ],
    },
    {
      name: 'widgets',
      columns: [
        { name: 'id', type: 'text', primaryKey: true },
        {
          name: 'bot_id',
          type: 'text',
          notNull: true,
          references: { table: 'bots', columns: ['id'], onDelete: 'cascade' },
        },
        {
          name: 'conversation_id',
          type: 'text',
          references: { table: 'conversations', columns: ['id'], onDelete: 'cascade' },
        },
        {
          name: 'scope',
          type: 'text',
          notNull: true,
          default: { kind: 'literal', value: 'conversation' },
          check: "scope IN ('conversation', 'bot')",
        },
        { name: 'title', type: 'text', notNull: true },
        {
          name: 'description',
          type: 'text',
          notNull: true,
          default: { kind: 'literal', value: '' },
        },
        {
          name: 'latest_version',
          type: 'int',
          notNull: true,
          default: { kind: 'literal', value: 1 },
        },
        { name: 'created_at', type: 'timestampMs', notNull: true },
        { name: 'updated_at', type: 'timestampMs', notNull: true },
        { name: 'next_version', type: 'int' },
      ],
      indexes: [
        { name: 'widgets_bot', columns: ['bot_id'] },
        { name: 'widgets_conversation', columns: ['conversation_id'] },
      ],
    },
    {
      name: 'widget_docs',
      columns: [
        {
          name: 'widget_id',
          type: 'text',
          notNull: true,
          references: { table: 'widgets', columns: ['id'], onDelete: 'cascade' },
        },
        { name: 'key', type: 'text', notNull: true },
        { name: 'value_json', type: 'json', notNull: true },
        { name: 'updated_at', type: 'timestampMs', notNull: true },
      ],
      primaryKey: ['widget_id', 'key'],
    },
    {
      name: 'widget_queries',
      columns: [
        {
          name: 'widget_id',
          type: 'text',
          notNull: true,
          references: { table: 'widgets', columns: ['id'], onDelete: 'cascade' },
        },
        { name: 'version', type: 'int', notNull: true },
        { name: 'name', type: 'text', notNull: true },
        { name: 'sql', type: 'text', notNull: true },
      ],
      primaryKey: ['widget_id', 'version', 'name'],
    },
    {
      name: 'widget_versions',
      columns: [
        {
          name: 'widget_id',
          type: 'text',
          notNull: true,
          references: { table: 'widgets', columns: ['id'], onDelete: 'cascade' },
        },
        { name: 'version', type: 'int', notNull: true },
        { name: 'html', type: 'text', notNull: true },
        { name: 'sha256', type: 'text', notNull: true },
        {
          name: 'created_by_run',
          type: 'text',
          notNull: true,
          default: { kind: 'literal', value: '' },
        },
        { name: 'created_at', type: 'timestampMs', notNull: true },
        {
          name: 'queries_sha256',
          type: 'text',
          notNull: true,
          default: { kind: 'literal', value: '' },
        },
        {
          name: 'size_bytes',
          type: 'bigint',
          notNull: true,
          default: { kind: 'literal', value: 0 },
        },
        { name: 'queries_reviewed_at', type: 'timestampMs' },
        {
          name: 'check_status',
          type: 'text',
          notNull: true,
          default: { kind: 'literal', value: 'legacy' },
        },
        {
          name: 'check_summary_json',
          type: 'json',
          notNull: true,
          default: { kind: 'literal', value: '' },
        },
        { name: 'poster_png', type: 'text' },
        {
          name: 'manifest_json',
          type: 'json',
          notNull: true,
          default: { kind: 'literal', value: '' },
        },
        {
          name: 'bundle_sha256',
          type: 'text',
          notNull: true,
          default: { kind: 'literal', value: '' },
        },
        {
          name: 'permissions_json',
          type: 'json',
          notNull: true,
          default: { kind: 'literal', value: '[]' },
        },
      ],
      primaryKey: ['widget_id', 'version'],
    },
    {
      name: 'micro_app_audit',
      columns: [
        { name: 'id', type: 'bigint', primaryKey: true, autoIncrement: true },
        {
          name: 'widget_id',
          type: 'text',
          notNull: true,
          references: { table: 'widgets', columns: ['id'], onDelete: 'cascade' },
        },
        { name: 'version', type: 'int', notNull: true },
        {
          name: 'instance_id',
          type: 'text',
          notNull: true,
          default: { kind: 'literal', value: '' },
        },
        { name: 'capability', type: 'text', notNull: true },
        { name: 'outcome', type: 'text', notNull: true },
        {
          name: 'duration_ms',
          type: 'bigint',
          notNull: true,
          default: { kind: 'literal', value: 0 },
        },
        { name: 'at', type: 'timestampMs', notNull: true },
      ],
      indexes: [{ name: 'micro_app_audit_widget', columns: ['widget_id', 'at'] }],
    },
    {
      name: 'micro_app_collections',
      columns: [
        {
          name: 'widget_id',
          type: 'text',
          notNull: true,
          references: { table: 'widgets', columns: ['id'], onDelete: 'cascade' },
        },
        { name: 'name', type: 'text', notNull: true },
        { name: 'id', type: 'text', notNull: true },
        { name: 'doc_json', type: 'json', notNull: true },
        { name: 'updated_at', type: 'timestampMs', notNull: true },
      ],
      primaryKey: ['widget_id', 'name', 'id'],
    },
    {
      name: 'micro_app_context',
      columns: [
        {
          name: 'widget_id',
          type: 'text',
          primaryKey: true,
          references: { table: 'widgets', columns: ['id'], onDelete: 'cascade' },
        },
        { name: 'conversation_id', type: 'text', notNull: true },
        { name: 'version', type: 'int', notNull: true },
        { name: 'headline', type: 'text', notNull: true },
        {
          name: 'data_json',
          type: 'json',
          notNull: true,
          default: { kind: 'literal', value: '{}' },
        },
        { name: 'updated_at', type: 'timestampMs', notNull: true },
      ],
      indexes: [{ name: 'micro_app_context_conversation', columns: ['conversation_id'] }],
    },
    {
      name: 'micro_app_diag_pushes',
      columns: [
        {
          name: 'widget_id',
          type: 'text',
          notNull: true,
          references: { table: 'widgets', columns: ['id'], onDelete: 'cascade' },
        },
        { name: 'version', type: 'int', notNull: true },
        { name: 'code', type: 'text', notNull: true },
        { name: 'day', type: 'text', notNull: true },
        { name: 'pushed_at', type: 'timestampMs', notNull: true },
      ],
      primaryKey: ['widget_id', 'version', 'code', 'day'],
    },
    {
      name: 'micro_app_diagnostics',
      columns: [
        {
          name: 'widget_id',
          type: 'text',
          notNull: true,
          references: { table: 'widgets', columns: ['id'], onDelete: 'cascade' },
        },
        { name: 'version', type: 'int', notNull: true },
        { name: 'day', type: 'text', notNull: true },
        { name: 'phase', type: 'text', notNull: true },
        { name: 'code', type: 'text', notNull: true },
        { name: 'detail', type: 'text', notNull: true, default: { kind: 'literal', value: '' } },
        { name: 'count', type: 'bigint', notNull: true, default: { kind: 'literal', value: 0 } },
        { name: 'first_at', type: 'timestampMs', notNull: true },
        { name: 'last_at', type: 'timestampMs', notNull: true },
      ],
      primaryKey: ['widget_id', 'version', 'day', 'phase', 'code'],
    },
    {
      name: 'micro_app_files',
      columns: [
        {
          name: 'widget_id',
          type: 'text',
          notNull: true,
          references: { table: 'widgets', columns: ['id'], onDelete: 'cascade' },
        },
        { name: 'version', type: 'int', notNull: true },
        { name: 'path', type: 'text', notNull: true },
        { name: 'mime', type: 'text', notNull: true },
        { name: 'bytes', type: 'bigint', notNull: true },
        { name: 'content', type: 'blob', notNull: true },
      ],
      primaryKey: ['widget_id', 'version', 'path'],
    },
    {
      name: 'micro_app_usage',
      columns: [
        { name: 'widget_id', type: 'text', notNull: true },
        { name: 'day', type: 'text', notNull: true },
        { name: 'ai_calls', type: 'bigint', notNull: true, default: { kind: 'literal', value: 0 } },
        {
          name: 'ai_tokens',
          type: 'bigint',
          notNull: true,
          default: { kind: 'literal', value: 0 },
        },
        { name: 'asr_ms', type: 'bigint', notNull: true, default: { kind: 'literal', value: 0 } },
        {
          name: 'tts_chars',
          type: 'bigint',
          notNull: true,
          default: { kind: 'literal', value: 0 },
        },
      ],
      primaryKey: ['widget_id', 'day'],
    },
    {
      name: 'bot_handovers',
      columns: [
        { name: 'id', type: 'text', primaryKey: true },
        { name: 'approval_id', type: 'text' },
        { name: 'proposer_bot_id', type: 'text', notNull: true },
        {
          name: 'conversation_id',
          type: 'text',
          notNull: true,
          references: { table: 'conversations', columns: ['id'], onDelete: 'cascade' },
        },
        { name: 'from_bot_id', type: 'text', notNull: true },
        { name: 'to_bot_id', type: 'text' },
        { name: 'new_bot_json', type: 'json' },
        {
          name: 'status',
          type: 'text',
          notNull: true,
          check:
            "status IN ('proposed', 'applying', 'completed', 'partial', 'failed', 'denied', 'cancelled')",
        },
        { name: 'plan_json', type: 'json', notNull: true },
        { name: 'notified_at', type: 'timestampMs' },
        { name: 'created_at', type: 'timestampMs', notNull: true },
        { name: 'updated_at', type: 'timestampMs', notNull: true },
      ],
      indexes: [
        { name: 'bot_handovers_approval', columns: ['approval_id'] },
        { name: 'bot_handovers_status', columns: ['status'] },
      ],
    },
    {
      name: 'bot_handover_items',
      columns: [
        {
          name: 'handover_id',
          type: 'text',
          notNull: true,
          references: { table: 'bot_handovers', columns: ['id'], onDelete: 'cascade' },
        },
        { name: 'key', type: 'text', notNull: true },
        { name: 'asset_type', type: 'text', notNull: true },
        { name: 'action', type: 'text', notNull: true },
        {
          name: 'status',
          type: 'text',
          notNull: true,
          check: "status IN ('pending', 'done', 'skipped', 'failed')",
        },
        { name: 'error', type: 'text' },
        { name: 'result_json', type: 'json' },
        { name: 'updated_at', type: 'timestampMs', notNull: true },
        { name: 'rowid', type: 'bigint', rowidAlias: true },
      ],
      primaryKey: ['handover_id', 'key'],
    },
    {
      name: 'app_connections',
      columns: [
        { name: 'id', type: 'text', primaryKey: true },
        { name: 'connector_id', type: 'text', notNull: true },
        { name: 'connector_ver', type: 'text' },
        { name: 'label', type: 'text', notNull: true },
        { name: 'account_sub', type: 'text' },
        { name: 'server_url', type: 'text' },
        { name: 'issuer', type: 'text' },
        { name: 'scopes', type: 'text', notNull: true, default: { kind: 'literal', value: '' } },
        { name: 'token_expires_at', type: 'timestampMs' },
        { name: 'discovery_json', type: 'json' },
        { name: 'status', type: 'text', notNull: true },
        { name: 'created_at', type: 'timestampMs', notNull: true },
        { name: 'updated_at', type: 'timestampMs', notNull: true },
        { name: 'last_used_at', type: 'timestampMs' },
        {
          name: 'baseline_pending',
          type: 'bool01',
          notNull: true,
          default: { kind: 'literal', value: 0 },
        },
      ],
      indexes: [
        {
          name: 'app_connections_account',
          columns: ['connector_id', 'account_sub'],
          unique: true,
          where: 'account_sub IS NOT NULL',
        },
        { name: 'app_connections_connector', columns: ['connector_id'] },
      ],
    },
    {
      name: 'app_connection_tools',
      columns: [
        {
          name: 'connection_id',
          type: 'text',
          notNull: true,
          references: { table: 'app_connections', columns: ['id'], onDelete: 'cascade' },
        },
        { name: 'tool_name', type: 'text', notNull: true },
        { name: 'approved_hash', type: 'text' },
        { name: 'current_hash', type: 'text', notNull: true },
        { name: 'risk', type: 'text', notNull: true },
        { name: 'user_policy', type: 'text' },
        { name: 'definition_json', type: 'json', notNull: true },
        { name: 'approved_definition_json', type: 'json' },
      ],
      primaryKey: ['connection_id', 'tool_name'],
    },
    {
      name: 'app_taint',
      columns: [
        { name: 'bot_id', type: 'text', notNull: true },
        { name: 'conversation_id', type: 'text', notNull: true },
        { name: 'first_at', type: 'timestampMs', notNull: true },
        { name: 'expires_at', type: 'timestampMs', notNull: true },
      ],
      primaryKey: ['bot_id', 'conversation_id'],
      indexes: [{ name: 'app_taint_expires', columns: ['expires_at'] }],
    },
    {
      name: 'app_tool_grants',
      columns: [
        { name: 'id', type: 'text', primaryKey: true },
        { name: 'bot_id', type: 'text', notNull: true },
        {
          name: 'connection_id',
          type: 'text',
          notNull: true,
          references: { table: 'app_connections', columns: ['id'], onDelete: 'cascade' },
        },
        { name: 'tool_name', type: 'text', notNull: true },
        {
          name: 'conversation_id',
          type: 'text',
          references: { table: 'conversations', columns: ['id'], onDelete: 'cascade' },
        },
        { name: 'approval_id', type: 'text' },
        { name: 'created_at', type: 'timestampMs', notNull: true },
        { name: 'revoked_at', type: 'timestampMs' },
      ],
      indexes: [
        {
          name: 'app_tool_grants_conversation',
          columns: ['conversation_id'],
          where: 'conversation_id IS NOT NULL',
        },
        {
          name: 'app_tool_grants_live',
          columns: ['bot_id', 'connection_id', 'tool_name'],
          where: 'revoked_at IS NULL',
        },
      ],
    },
    {
      name: 'command_allowlist',
      columns: [
        { name: 'id', type: 'text', primaryKey: true },
        {
          name: 'platform',
          type: 'text',
          notNull: true,
          check: "platform IN ('posix', 'windows')",
        },
        { name: 'pattern', type: 'text', notNull: true },
        { name: 'builtin', type: 'bool01', notNull: true },
        { name: 'enabled', type: 'bool01', notNull: true, default: { kind: 'literal', value: 1 } },
        { name: 'created_at', type: 'timestampMs', notNull: true },
      ],
    },
    {
      name: 'env_installs',
      columns: [
        { name: 'id', type: 'text', primaryKey: true },
        { name: 'item', type: 'text', notNull: true },
        { name: 'version', type: 'text', notNull: true },
        { name: 'rel_path', type: 'text', notNull: true },
        { name: 'size_bytes', type: 'bigint' },
        {
          name: 'status',
          type: 'text',
          notNull: true,
          check: "status IN ('installing', 'installed', 'failed', 'removed')",
        },
        { name: 'requested_by', type: 'text' },
        { name: 'approval_id', type: 'text' },
        { name: 'installed_at', type: 'timestampMs' },
        { name: 'last_used_at', type: 'timestampMs' },
        { name: 'rowid', type: 'bigint', rowidAlias: true },
      ],
    },
    {
      name: 'oauth_clients',
      columns: [
        { name: 'issuer_hash', type: 'text', primaryKey: true },
        { name: 'issuer', type: 'text', notNull: true },
        { name: 'source', type: 'text', notNull: true },
        {
          name: 'redirect_uris',
          type: 'text',
          notNull: true,
          default: { kind: 'literal', value: '[]' },
        },
        { name: 'created_at', type: 'timestampMs', notNull: true },
        { name: 'updated_at', type: 'timestampMs', notNull: true },
      ],
    },
    {
      name: 'profile_card',
      columns: [
        { name: 'principal_key', type: 'text', primaryKey: true },
        { name: 'content', type: 'text', notNull: true },
        { name: 'compiled_at', type: 'timestampMs', notNull: true },
      ],
    },
    {
      name: 'profile_items',
      columns: [
        { name: 'id', type: 'text', primaryKey: true },
        {
          name: 'category',
          type: 'text',
          notNull: true,
          check:
            "category IN ('basic', 'communication', 'work', 'interests', 'boundaries', 'recent')",
        },
        { name: 'content', type: 'text', notNull: true },
        {
          name: 'source',
          type: 'text',
          notNull: true,
          check: "source IN ('explicit', 'inferred')",
        },
        { name: 'evidence_json', type: 'json', notNull: true },
        { name: 'contributed_by', type: 'text' },
        { name: 'confidence', type: 'real', notNull: true },
        { name: 'valid_until', type: 'timestampMs' },
        {
          name: 'status',
          type: 'text',
          notNull: true,
          check: "status IN ('active', 'superseded', 'retracted')",
        },
        { name: 'supersedes', type: 'text' },
        { name: 'created_at', type: 'timestampMs', notNull: true },
        { name: 'updated_at', type: 'timestampMs', notNull: true },
        {
          name: 'principal_key',
          type: 'text',
          notNull: true,
          default: { kind: 'literal', value: '' },
        },
      ],
    },
    {
      name: 'profile_proposals',
      columns: [
        { name: 'id', type: 'text', primaryKey: true },
        { name: 'bot_id', type: 'text' },
        { name: 'op', type: 'text', notNull: true, check: "op IN ('add', 'retract')" },
        { name: 'target_item_id', type: 'text' },
        { name: 'payload_json', type: 'json', notNull: true },
        {
          name: 'status',
          type: 'text',
          notNull: true,
          check: "status IN ('pending', 'applied', 'rejected')",
        },
        { name: 'result_json', type: 'json' },
        { name: 'created_at', type: 'timestampMs', notNull: true },
        { name: 'processed_at', type: 'timestampMs' },
        {
          name: 'principal_key',
          type: 'text',
          notNull: true,
          default: { kind: 'literal', value: '' },
        },
      ],
      indexes: [{ name: 'profile_proposals_pending', columns: ['status', 'created_at'] }],
    },
    {
      name: 'project_plugin_connections',
      columns: [
        {
          name: 'conversation_id',
          type: 'text',
          notNull: true,
          references: { table: 'conversations', columns: ['id'], onDelete: 'cascade' },
        },
        { name: 'plugin_id', type: 'text', notNull: true },
        {
          name: 'kind',
          type: 'text',
          notNull: true,
          check: "kind IN ('mail', 'connector', 'im', 'mcp')",
        },
        { name: 'ref_id', type: 'text', notNull: true },
        { name: 'created_at', type: 'timestampMs', notNull: true },
      ],
      primaryKey: ['conversation_id', 'plugin_id', 'kind', 'ref_id'],
      indexes: [
        { name: 'project_plugin_connections_plugin', columns: ['plugin_id', 'kind', 'ref_id'] },
      ],
    },
    {
      name: 'project_plugins',
      columns: [
        {
          name: 'conversation_id',
          type: 'text',
          notNull: true,
          references: { table: 'conversations', columns: ['id'], onDelete: 'cascade' },
        },
        { name: 'plugin_id', type: 'text', notNull: true },
      ],
      primaryKey: ['conversation_id', 'plugin_id'],
    },
    {
      // 团队端跨实例委派账本（本地 Bot ↔ 团队服务端 Bot 双向共用；桌面端库中空置）。
      // id = 发起侧 requestId；团队端 delegations 行对远程不落 awaiting_tasks，终端态
      // 以本表 status 为准。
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
    {
      name: 'remote_devices',
      columns: [
        { name: 'device_id', type: 'text', primaryKey: true },
        { name: 'name', type: 'text', notNull: true },
        { name: 'key_fingerprint', type: 'text', notNull: true },
        { name: 'psk_mode', type: 'text', notNull: true, check: "psk_mode IN ('x25519','psk')" },
        { name: 'token_hash', type: 'text' },
        { name: 'created_at', type: 'timestampMs', notNull: true },
        { name: 'last_seen_at', type: 'timestampMs' },
        { name: 'revoked_at', type: 'timestampMs' },
      ],
      indexes: [
        { name: 'remote_devices_active', expressions: ['revoked_at', 'last_seen_at DESC'] },
      ],
    },
    {
      // 远程推送登记（APNs）：手机端经配对密文 RPC 上报 device token，anchor 本地
      // 持久化；授权请求时经中转发 push.request。设备解绑 / 撤销即清（应用层删行）。
      name: 'remote_push_tokens',
      columns: [
        {
          name: 'device_id',
          type: 'text',
          primaryKey: true,
          references: { table: 'remote_devices', columns: ['device_id'], onDelete: 'cascade' },
        },
        { name: 'platform', type: 'text', notNull: true, check: "platform IN ('ios')" },
        { name: 'token', type: 'text', notNull: true },
        {
          name: 'environment',
          type: 'text',
          notNull: true,
          check: "environment IN ('production','sandbox')",
        },
        { name: 'updated_at', type: 'timestampMs', notNull: true },
      ],
    },
    {
      name: 'report_outbox',
      columns: [
        { name: 'id', type: 'text', primaryKey: true },
        { name: 'client_id', type: 'text', notNull: true },
        { name: 'message_id', type: 'text', notNull: true },
        { name: 'conversation_id', type: 'text', notNull: true },
        { name: 'content_hash', type: 'text', notNull: true },
        { name: 'content_bucket', type: 'int', notNull: true },
        { name: 'payload_hash', type: 'text', notNull: true },
        { name: 'payload_bucket', type: 'int', notNull: true },
        { name: 'payload_json', type: 'json', notNull: true },
        {
          name: 'status',
          type: 'text',
          notNull: true,
          check: "status IN ('pending','sending','sent','failed')",
        },
        { name: 'attempts', type: 'int', notNull: true, default: { kind: 'literal', value: 0 } },
        { name: 'next_attempt_at', type: 'timestampMs', notNull: true },
        { name: 'last_error', type: 'text' },
        { name: 'created_at', type: 'timestampMs', notNull: true },
        { name: 'sent_at', type: 'timestampMs' },
      ],
      indexes: [
        { name: 'report_outbox_client_due', columns: ['client_id', 'next_attempt_at'] },
        {
          name: 'report_outbox_content',
          columns: ['client_id', 'content_hash', 'content_bucket'],
          unique: true,
        },
        { name: 'report_outbox_due', columns: ['status', 'next_attempt_at'] },
        {
          name: 'report_outbox_payload',
          columns: ['client_id', 'payload_hash', 'payload_bucket'],
          unique: true,
        },
      ],
    },
    {
      name: 'workdirs',
      columns: [
        { name: 'id', type: 'text', primaryKey: true },
        { name: 'path', type: 'text', notNull: true, unique: true },
        { name: 'name', type: 'text', notNull: true },
        { name: 'protect_rules_json', type: 'json', notNull: true },
        { name: 'allowed_ports_json', type: 'json' },
        {
          name: 'status',
          type: 'text',
          notNull: true,
          check: "status IN ('available', 'missing')",
        },
        { name: 'created_at', type: 'timestampMs', notNull: true },
        { name: 'last_used_at', type: 'timestampMs', notNull: true },
      ],
    },
    {
      name: 'conversation_workdirs',
      columns: [
        {
          name: 'conversation_id',
          type: 'text',
          notNull: true,
          references: { table: 'conversations', columns: ['id'], onDelete: 'cascade' },
        },
        {
          name: 'workdir_id',
          type: 'text',
          notNull: true,
          references: { table: 'workdirs', columns: ['id'], onDelete: 'cascade' },
        },
        {
          name: 'is_primary',
          type: 'bool01',
          notNull: true,
          default: { kind: 'literal', value: 0 },
          check: 'is_primary IN (0, 1)',
        },
        { name: 'created_at', type: 'timestampMs', notNull: true },
      ],
      primaryKey: ['conversation_id', 'workdir_id'],
      indexes: [
        {
          name: 'conversation_workdirs_one_primary',
          columns: ['conversation_id'],
          unique: true,
          where: 'is_primary = 1',
        },
        { name: 'conversation_workdirs_by_workdir', columns: ['workdir_id'] },
      ],
    },
    {
      name: 'run_changes',
      columns: [
        { name: 'run_id', type: 'text', primaryKey: true },
        {
          name: 'workdir_id',
          type: 'text',
          notNull: true,
          references: { table: 'workdirs', columns: ['id'], onDelete: 'cascade' },
        },
        { name: 'conversation_id', type: 'text' },
        { name: 'before_oid', type: 'text', notNull: true },
        { name: 'after_oid', type: 'text' },
        { name: 'files_json', type: 'json' },
        { name: 'reverted_at', type: 'timestampMs' },
        { name: 'created_at', type: 'timestampMs', notNull: true },
      ],
      indexes: [{ name: 'run_changes_by_conversation', columns: ['conversation_id'] }],
    },
    {
      name: 'secrets',
      columns: [
        { name: 'id', type: 'text', primaryKey: true },
        { name: 'name', type: 'text', notNull: true, unique: true },
        { name: 'ciphertext', type: 'blob', notNull: true },
        { name: 'iv', type: 'blob', notNull: true },
        { name: 'tag', type: 'blob', notNull: true },
        { name: 'created_at', type: 'timestampMs', notNull: true },
        { name: 'updated_at', type: 'timestampMs', notNull: true },
      ],
    },
    {
      name: 'settings',
      columns: [
        { name: 'key', type: 'text', primaryKey: true },
        { name: 'value_json', type: 'json', notNull: true },
        { name: 'updated_at', type: 'timestampMs', notNull: true },
      ],
    },
    {
      name: 'share_intakes',
      columns: [
        { name: 'id', type: 'text', primaryKey: true },
        {
          name: 'state',
          type: 'text',
          notNull: true,
          check: "state IN ('received','processing','done','failed_target','failed')",
        },
        {
          name: 'target_kind',
          type: 'text',
          notNull: true,
          check: "target_kind IN ('bot','project')",
        },
        { name: 'target_id', type: 'text', notNull: true },
        {
          name: 'conversation_id',
          type: 'text',
          references: { table: 'conversations', columns: ['id'], onDelete: 'set null' },
        },
        {
          name: 'message_id',
          type: 'text',
          references: { table: 'messages', columns: ['id'], onDelete: 'set null' },
        },
        { name: 'attempts', type: 'int', notNull: true, default: { kind: 'literal', value: 0 } },
        { name: 'error_code', type: 'text' },
        { name: 'error_message', type: 'text' },
        { name: 'created_at', type: 'timestampMs', notNull: true },
        { name: 'updated_at', type: 'timestampMs', notNull: true },
      ],
      indexes: [{ name: 'share_intakes_pending', columns: ['state', 'updated_at'] }],
    },
    {
      name: 'agent_sessions',
      columns: [
        { name: 'id', type: 'text', primaryKey: true },
        { name: 'bot_id', type: 'text', notNull: true },
        { name: 'conversation_id', type: 'text', notNull: true },
        { name: 'agent_id', type: 'text', notNull: true },
        { name: 'task_id', type: 'text', notNull: true, default: { kind: 'literal', value: '' } },
        { name: 'agent_session_id', type: 'text', notNull: true },
        { name: 'fingerprint', type: 'text', notNull: true },
        { name: 'last_run_id', type: 'text' },
        { name: 'last_used_at', type: 'timestampMs', notNull: true },
        { name: 'created_at', type: 'timestampMs', notNull: true },
      ],
      indexes: [
        {
          name: 'agent_sessions_key',
          columns: ['bot_id', 'conversation_id', 'agent_id', 'task_id'],
          unique: true,
        },
      ],
    },
    // PostgreSQL-only full-text search (SQLite uses the FTS5 tables in the
    // store's raw block below).
    {
      name: 'messages_search',
      dialects: ['postgres'],
      columns: [
        { name: 'message_id', type: 'text', primaryKey: true },
        { name: 'conversation_id', type: 'text', notNull: true },
        { name: 'segmented_text', type: 'text', notNull: true },
        {
          name: 'tsv',
          type: 'text',
          sqlType: { sqlite: 'TEXT', postgres: 'TSVECTOR' },
          generated: { expression: "to_tsvector('simple'::regconfig, segmented_text)" },
        },
      ],
      indexes: [
        { name: 'messages_search_tsv', columns: ['tsv'], method: 'gin' },
        { name: 'messages_search_conversation', columns: ['conversation_id'] },
      ],
    },
    {
      name: 'profile_search',
      dialects: ['postgres'],
      columns: [
        { name: 'principal_key', type: 'text', notNull: true },
        { name: 'item_id', type: 'text', notNull: true },
        { name: 'segmented_text', type: 'text', notNull: true },
        {
          name: 'tsv',
          type: 'text',
          sqlType: { sqlite: 'TEXT', postgres: 'TSVECTOR' },
          generated: { expression: "to_tsvector('simple'::regconfig, segmented_text)" },
        },
      ],
      primaryKey: ['principal_key', 'item_id'],
      indexes: [
        { name: 'profile_search_tsv', columns: ['tsv'], method: 'gin' },
        { name: 'profile_search_principal', columns: ['principal_key'] },
      ],
    },
  ],
  raw: [
    {
      dialect: 'sqlite',
      sql: `CREATE VIRTUAL TABLE messages_fts USING fts5(
  segmented_text, message_id UNINDEXED, conversation_id UNINDEXED, tokenize = 'unicode61'
);`,
    },
    {
      dialect: 'sqlite',
      sql: `CREATE VIRTUAL TABLE profile_fts USING fts5(segmented_text, item_id UNINDEXED, tokenize = 'unicode61');`,
    },
  ],
};

// ---------------------------------------------------------------------------
// runs store
// ---------------------------------------------------------------------------

const runs: SchemaDef = {
  tables: [
    {
      name: 'runs',
      columns: [
        { name: 'id', type: 'text', primaryKey: true },
        { name: 'bot_id', type: 'text' },
        { name: 'conversation_id', type: 'text' },
        { name: 'loop_type', type: 'text', notNull: true },
        {
          name: 'status',
          type: 'text',
          notNull: true,
          check:
            "status IN ('queued', 'running', 'waiting_approval', 'waiting_lease', 'completed', 'failed', 'cancelled', 'interrupted')",
        },
        { name: 'trigger_reason', type: 'text' },
        {
          name: 'background',
          type: 'bool01',
          notNull: true,
          default: { kind: 'literal', value: 0 },
        },
        {
          name: 'trigger_message_ids_json',
          type: 'json',
          notNull: true,
          default: { kind: 'literal', value: '[]' },
        },
        { name: 'episode_id', type: 'text' },
        { name: 'episode_hop', type: 'bigint' },
        { name: 'provider', type: 'text' },
        { name: 'model', type: 'text' },
        {
          name: 'output_message_ids_json',
          type: 'json',
          notNull: true,
          default: { kind: 'literal', value: '[]' },
        },
        { name: 'summary', type: 'text' },
        { name: 'error_json', type: 'json' },
        { name: 'created_at', type: 'timestampMs', notNull: true },
        { name: 'started_at', type: 'timestampMs' },
        { name: 'ended_at', type: 'timestampMs' },
        { name: 'continued_from_run_ids_json', type: 'json' },
        { name: 'parent_run_id', type: 'text' },
        {
          name: 'engine',
          type: 'text',
          notNull: true,
          default: { kind: 'literal', value: 'builtin' },
        },
        { name: 'agent_session_id', type: 'text' },
        { name: 'task_title', type: 'text' },
        { name: 'task_writes', type: 'bool01' },
        { name: 'task_cwd', type: 'text' },
        { name: 'origin_run_id', type: 'text' },
        { name: 'result_consumed_at', type: 'timestampMs' },
        {
          name: 'awaiting_input',
          type: 'bool01',
          notNull: true,
          default: { kind: 'literal', value: 0 },
        },
        { name: 'trigger_parts_json', type: 'json' },
        { name: 'retry_of_run_id', type: 'text' },
        { name: 'last_progress', type: 'text' },
        { name: 'task_capabilities', type: 'text' },
        { name: 'task_write_domains', type: 'text' },
        {
          name: 'task_retry_attempts',
          type: 'int',
          notNull: true,
          default: { kind: 'literal', value: 0 },
        },
        { name: 'task_retry_at', type: 'timestampMs' },
        { name: 'principal_id', type: 'text' },
        { name: 'task_isolation', type: 'text' },
        { name: 'task_worktree_path', type: 'text' },
        { name: 'task_worktree_base', type: 'text' },
      ],
      indexes: [
        { name: 'runs_by_bot', columns: ['bot_id', 'created_at'] },
        { name: 'runs_by_conv', columns: ['conversation_id', 'created_at'] },
        { name: 'runs_by_conv_loop_status', columns: ['conversation_id', 'loop_type', 'status'] },
        { name: 'runs_by_parent', columns: ['parent_run_id'] },
        { name: 'runs_by_principal', columns: ['principal_id', 'created_at'] },
      ],
    },
    {
      name: 'run_steps',
      columns: [
        { name: 'id', type: 'text', primaryKey: true },
        {
          name: 'run_id',
          type: 'text',
          notNull: true,
          references: { table: 'runs', columns: ['id'], onDelete: 'cascade' },
        },
        { name: 'seq', type: 'bigint', notNull: true },
        {
          name: 'type',
          type: 'text',
          notNull: true,
          check:
            "type IN ('request', 'assistant', 'tool_call', 'tool_result', 'steer', 'progress', 'system')",
        },
        { name: 'payload_json', type: 'json', notNull: true },
        { name: 'created_at', type: 'timestampMs', notNull: true },
      ],
      unique: [['run_id', 'seq']],
    },
    {
      name: 'tool_effects',
      columns: [
        { name: 'id', type: 'text', primaryKey: true },
        {
          name: 'run_id',
          type: 'text',
          notNull: true,
          references: { table: 'runs', columns: ['id'], onDelete: 'cascade' },
        },
        { name: 'tool_call_id', type: 'text', notNull: true },
        { name: 'tool_name', type: 'text', notNull: true },
        { name: 'effect_key', type: 'text', notNull: true },
        { name: 'args_hash', type: 'text', notNull: true },
        { name: 'summary', type: 'text', notNull: true },
        { name: 'approval_id', type: 'text' },
        {
          name: 'status',
          type: 'text',
          notNull: true,
          check:
            "status IN ('intended', 'executing', 'completed', 'failed', 'uncertain', 'denied')",
        },
        { name: 'receipt_json', type: 'json' },
        { name: 'created_at', type: 'timestampMs', notNull: true },
        { name: 'settled_at', type: 'timestampMs' },
      ],
      unique: [['run_id', 'tool_call_id']],
      indexes: [
        {
          name: 'tool_effects_by_approval',
          columns: ['approval_id'],
          where: 'approval_id IS NOT NULL',
        },
        { name: 'tool_effects_by_key', columns: ['effect_key'] },
        { name: 'tool_effects_by_run', columns: ['run_id', 'created_at'] },
      ],
    },
  ],
};

// ---------------------------------------------------------------------------
// memory store
// ---------------------------------------------------------------------------

const memory: SchemaDef = {
  tables: [
    {
      name: 'memory_items',
      // Shared PostgreSQL schema: bot_id is synthesized and prefixed to the
      // key and both indexes. SQLite opens one memory.db per bot instead.
      scope: { column: 'bot_id' },
      columns: [
        { name: 'id', type: 'text', primaryKey: true },
        {
          name: 'kind',
          type: 'text',
          notNull: true,
          check:
            "kind IN ('fact', 'preference', 'commitment', 'feedback', 'episode', 'lesson', 'self_note')",
        },
        { name: 'content', type: 'text', notNull: true },
        { name: 'subject', type: 'text' },
        {
          name: 'source',
          type: 'text',
          notNull: true,
          check: "source IN ('explicit', 'inferred')",
        },
        { name: 'evidence_json', type: 'json', notNull: true },
        {
          name: 'origin',
          type: 'text',
          notNull: true,
          check: "origin IN ('private', 'project')",
        },
        { name: 'origin_conversation_id', type: 'text' },
        { name: 'confidence', type: 'real', notNull: true },
        {
          name: 'sensitivity',
          type: 'text',
          notNull: true,
          check: "sensitivity IN ('normal', 'sensitive')",
        },
        { name: 'due_at', type: 'timestampMs' },
        { name: 'valid_until', type: 'timestampMs' },
        {
          name: 'status',
          type: 'text',
          notNull: true,
          check: "status IN ('active', 'superseded', 'retracted', 'void')",
        },
        { name: 'supersedes', type: 'text' },
        { name: 'last_used_at', type: 'timestampMs' },
        { name: 'use_count', type: 'int', notNull: true, default: { kind: 'literal', value: 0 } },
        { name: 'created_at', type: 'timestampMs', notNull: true },
        { name: 'updated_at', type: 'timestampMs', notNull: true },
        { name: 'source_principal_id', type: 'text' },
      ],
      indexes: [
        { name: 'memory_active', columns: ['status', 'kind'] },
        { name: 'memory_items_updated', columns: ['updated_at', 'id'] },
      ],
    },
    {
      name: 'meta',
      scope: { column: 'bot_id' },
      names: { postgres: 'memory_meta' },
      columns: [
        { name: 'key', type: 'text', primaryKey: true },
        { name: 'value', type: 'text', notNull: true },
      ],
    },
    // PostgreSQL-only search and vector tables. SQLite uses the FTS5 tables in
    // this store's raw block; vector tables are created at runtime by
    // PgVectorIndex.ensure() once the embedding dimension is known.
    {
      name: 'memory_search',
      dialects: ['postgres'],
      columns: [
        { name: 'bot_id', type: 'text', notNull: true },
        { name: 'item_id', type: 'text', notNull: true },
        { name: 'segmented_text', type: 'text', notNull: true },
        {
          name: 'tsv',
          type: 'text',
          sqlType: { sqlite: 'TEXT', postgres: 'TSVECTOR' },
          generated: { expression: "to_tsvector('simple'::regconfig, segmented_text)" },
        },
      ],
      primaryKey: ['bot_id', 'item_id'],
      indexes: [
        { name: 'memory_search_tsv', columns: ['tsv'], method: 'gin' },
        { name: 'memory_search_bot', columns: ['bot_id'] },
      ],
      raw: [
        {
          dialect: 'postgres',
          sql: 'ALTER TABLE "memory_search" ADD FOREIGN KEY ("bot_id", "item_id") REFERENCES "memory_items" ("bot_id", "id") ON DELETE CASCADE',
        },
      ],
    },
    {
      name: 'wiki_search',
      dialects: ['postgres'],
      columns: [
        {
          name: 'owner_kind',
          type: 'text',
          notNull: true,
          check: "owner_kind IN ('bot', 'project')",
        },
        { name: 'owner_id', type: 'text', notNull: true },
        { name: 'page_path', type: 'text', notNull: true },
        { name: 'title', type: 'text', notNull: true },
        { name: 'segmented_text', type: 'text', notNull: true },
        {
          name: 'tsv',
          type: 'text',
          sqlType: { sqlite: 'TEXT', postgres: 'TSVECTOR' },
          generated: { expression: "to_tsvector('simple'::regconfig, segmented_text)" },
        },
      ],
      primaryKey: ['owner_kind', 'owner_id', 'page_path'],
      indexes: [
        { name: 'wiki_search_tsv', columns: ['tsv'], method: 'gin' },
        { name: 'wiki_search_owner', columns: ['owner_kind', 'owner_id'] },
      ],
    },
    {
      name: 'memory_vector_state',
      dialects: ['postgres'],
      columns: [
        { name: 'bot_id', type: 'text', primaryKey: true },
        { name: 'model_id', type: 'text', notNull: true },
        { name: 'dimensions', type: 'int', notNull: true },
        {
          name: 'status',
          type: 'text',
          notNull: true,
          default: { kind: 'literal', value: 'active' },
          check: "status IN ('active', 'rebuild_required')",
        },
        { name: 'updated_at', type: 'timestampMs', notNull: true },
      ],
    },
  ],
  raw: [
    {
      dialect: 'sqlite',
      sql: `CREATE VIRTUAL TABLE memory_fts USING fts5(segmented_text, item_id UNINDEXED, tokenize = 'unicode61');`,
    },
    {
      dialect: 'sqlite',
      sql: `CREATE VIRTUAL TABLE wiki_fts USING fts5(
  segmented_text, page_path UNINDEXED, title UNINDEXED, tokenize = 'unicode61'
);`,
    },
  ],
};

// ---------------------------------------------------------------------------
// project wiki store (SQLite only; PostgreSQL reuses the memory search)
// ---------------------------------------------------------------------------

const wiki: SchemaDef = {
  tables: [],
  raw: [
    {
      dialect: 'sqlite',
      // Kept byte-identical to WIKI_FTS_DDL in src/data/sqlite-schema.ts.
      sql: `CREATE VIRTUAL TABLE IF NOT EXISTS wiki_fts USING fts5(
  segmented_text, page_path UNINDEXED, title UNINDEXED, tokenize = 'unicode61'
)`,
    },
  ],
};

/** The four physical core stores. */
export interface CoreSchema {
  main: SchemaDef;
  runs: SchemaDef;
  memory: SchemaDef;
  /** Project wiki index: SQLite only (PostgreSQL reuses the memory schema). */
  wiki: SchemaDef;
}

export const CORE_SCHEMA: CoreSchema = { main, runs, memory, wiki };
