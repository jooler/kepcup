/**
 * Bot OKR（main 0106）：新增 `okr_goals`（目标）与 `okr_key_results`（关键结果）两张表。
 *
 * 多阶段任务跟踪（docs/design/75-bot-okr.md）：一个目标拆成若干可勾选的关键结果；
 * 关键结果全部完成时目标自动转 `completed`（`completed_at` 落时间），取消勾选 /
 * 新增未完成的关键结果时回到 `active`（`completed_at` 清空）。没有关键结果的目标
 * 保持 `active`（视为未完成，但不会触发空闲提醒）。
 *
 * `last_reminded_at`：该目标最近一次被「空闲 30 秒提醒」点名的时刻（可空）——非空时
 * 同一轮空闲不再重复提醒；目标 / 关键结果发生任何变更或该 Bot 有新任务活动时清空
 * （重新允许提醒），进程重启后也据此不重复刷提醒。
 *
 * 归属与 checklist_items / memos 同口径：`owner_principal_id` 可空（单用户现状 = NULL）。
 * 排序：进行中在前、新建在前（`status asc, created_at desc, id desc`：'active' < 'completed'）。
 */
import type { MigrationSpec } from '@kepcup/schema';

export const spec: MigrationSpec = {
  name: 'okr',
  store: 'main',
  versions: { sqlite: 106, postgres: 18 },
  requiresForeignKeysOff: false,
  operations: [
    {
      kind: 'createTable',
      table: {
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
    },
    {
      kind: 'createTable',
      table: {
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
    },
  ],
};
