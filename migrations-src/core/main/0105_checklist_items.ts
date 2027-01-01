/**
 * 工作台待办清单（main 0105）：新增 `checklist_items` 表——工作台左侧「待办」tab 的
 * 待办条目（用户自己记的待办 + Bot 留给用户跟进 / 确认的事务）。
 *
 * 与事项 `todos` 完全独立：事项是「派给执行者去办、按时间派发」的流程，待办只是用户
 * 自己的勾选清单（标题 + 可选说明 + 完成态，创建者 user / bot + botId）。
 * 按 `done, created_at DESC, id DESC` 排序（未完成在前，新建的在前）。
 */
import type { MigrationSpec } from '@kepcup/schema';

export const spec: MigrationSpec = {
  name: 'checklist_items',
  store: 'main',
  versions: { sqlite: 105, postgres: 17 },
  requiresForeignKeysOff: false,
  operations: [
    {
      kind: 'createTable',
      table: {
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
    },
  ],
};
