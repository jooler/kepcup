/**
 * 工作台待办反馈（main 0107）：新增 `checklist_feedback` 表——待办清单条目的反馈，
 * 用户与任何 Bot 都可以对任意条目写反馈（不要求是创建者）；`author_source` +
 * `author_bot_id` 记反馈作者。硬删：随条目一起删除。
 *
 * 归属口径同 `checklist_items` / `okr_key_results`：`owner_principal_id` 可空
 * （单用户现状 = NULL），由所属待办带下来。
 * 排序：按时间正序（`created_at asc, id asc`），一条待办下形成阅读顺序自然的反馈流。
 */
import type { MigrationSpec } from '@kepcup/schema';

export const spec: MigrationSpec = {
  name: 'checklist_feedback',
  store: 'main',
  versions: { sqlite: 107, postgres: 19 },
  requiresForeignKeysOff: false,
  operations: [
    {
      kind: 'createTable',
      table: {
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
    },
  ],
};
