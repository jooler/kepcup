/**
 * 左栏分组「按条折叠」（main 0104）：`sidebar_sections` 追加 `hidden_entries`（可空 json）。
 *
 * 分组折叠从「整组收起」改为「只隐藏没有未读 / 没有执行中任务 / 不是当前打开的条目」，
 * 折叠时被隐藏的条目 id（本地会话 / Connect 会话的 conversationId）以 JSON 数组落在
 * 这一列；`collapsed` 与它同置同清（折叠 = collapsed 1 + 非空数组，展开 = 0 + NULL）。
 *
 * 旧版 `collapsed = 1` 的整组折叠无法无损映射为按条隐藏：迁移时清零，升级后这些分组
 * 按展开显示，用户下次点折叠时再按新规则计算隐藏集合。
 */
import type { MigrationSpec } from '@kepcup/schema';

export const spec: MigrationSpec = {
  name: 'sidebar_hidden_entries',
  store: 'main',
  versions: { sqlite: 104, postgres: 16 },
  requiresForeignKeysOff: false,
  operations: [
    {
      kind: 'addColumn',
      table: 'sidebar_sections',
      column: { name: 'hidden_entries', type: 'json' },
    },
    {
      kind: 'raw',
      dialect: 'both',
      sql: 'UPDATE "sidebar_sections" SET "collapsed" = 0 WHERE "collapsed" = 1;',
    },
  ],
};
