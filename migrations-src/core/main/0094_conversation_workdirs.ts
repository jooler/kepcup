/**
 * 对话多工作目录绑定（main 0094）：一个对话可绑定多个工作目录，其中恰好一个为
 * 主工作目录（默认 cwd / 相对路径基准 / 上下文注入基准），其余为附加工作目录。
 *
 * - `conversation_workdirs`：绑定明细（主/附加、绑定时间）；部分唯一索引保证同一
 *   对话最多一个 `is_primary = 1`，应用层在同一事务内保证「有绑定 ⟺ 恰好一个主」。
 * - 回填：存量 `conversations.workdir_id`（旧单目录绑定）迁为对应对话的主工作目录；
 *   `conversations.workdir_id` 继续作为主目录的兼容镜像（旧读路径可用）。
 *
 * 只回填指向现存 workdirs 记录的行（旧列无外键，悬空引用不能进新表外键）。
 */
import type { MigrationSpec } from '@kepcup/schema';

export const spec: MigrationSpec = {
  name: 'conversation_workdirs',
  store: 'main',
  versions: { sqlite: 94, postgres: 6 },
  requiresForeignKeysOff: false,
  operations: [
    {
      kind: 'createTable',
      table: {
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
    },
    {
      kind: 'raw',
      dialect: 'sqlite',
      sql: `INSERT INTO conversation_workdirs (conversation_id, workdir_id, is_primary, created_at)
SELECT c.id, c.workdir_id, 1, c.created_at
FROM conversations c
JOIN workdirs w ON w.id = c.workdir_id
WHERE c.workdir_id IS NOT NULL;`,
    },
    {
      kind: 'raw',
      dialect: 'postgres',
      sql: `INSERT INTO conversation_workdirs (conversation_id, workdir_id, is_primary, created_at)
SELECT c.id, c.workdir_id, 1, c.created_at
FROM conversations c
JOIN workdirs w ON w.id = c.workdir_id
WHERE c.workdir_id IS NOT NULL;`,
    },
  ],
};
