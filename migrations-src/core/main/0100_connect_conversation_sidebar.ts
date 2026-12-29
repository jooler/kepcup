/**
 * Connect 真人会话的左栏映射（main 0100）：Connect 会话不在本机 `conversations` 表里
 * （本地聊天数据在加密的 chat-store SQLite），因此另建 `connect_conversation_sidebar`
 * 保存左栏分组归属、条目类型标记（真人 / 数字员工 Bot / 官方来源）与最小展示元数据，
 * 不改动 `conversation_sidebar` 的外键，也不把 Connect 会话投影进 `conversations`。
 *
 * - `connect_conversation_id` 主键（对应 chat-store 的 `conversation_id`）。
 * - `section_id` 引用 `sidebar_sections(id)`，删分组时 `ON DELETE SET DEFAULT` 回落到
 *   内置「未指定」（与 `conversation_sidebar` 同语义）。
 * - `item_kind` 供左栏区分标记：`human` / `bot` / `official`。
 * - `title` / `last_preview` / `unread_count` / `last_active_at` 是渲染层从本地聊天库
 *   同步来的最小展示元数据（可取到则填，取不到为 NULL / 0）；后续继续由 `sidebar.connect.sync`
 *   刷新，映射表本身不依赖 Connect 账号在线。
 */
import type { MigrationSpec } from '@kepcup/schema';

export const spec: MigrationSpec = {
  name: 'connect_conversation_sidebar',
  store: 'main',
  versions: { sqlite: 100, postgres: 12 },
  requiresForeignKeysOff: false,
  operations: [
    {
      kind: 'createTable',
      table: {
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
        indexes: [
          {
            name: 'connect_conversation_sidebar_section',
            columns: ['section_id'],
          },
        ],
      },
    },
    // PostgreSQL 的基线 0001_init.sql 由 schema 模型生成，不带 SQLite 0065 里的
    // `unassigned` 内置分组种子行；这里在 PG 侧补一次（幂等），否则新表默认值
    // `section_id='unassigned'` 与 assignConnect(null) 会撞外键。
    {
      kind: 'raw',
      dialect: 'postgres',
      sql: 'INSERT INTO "sidebar_sections" ("id", "name", "position", "collapsed", "created_at", "updated_at") VALUES (\'unassigned\', NULL, 1024, 0, 0, 0) ON CONFLICT ("id") DO NOTHING;',
    },
  ],
};
