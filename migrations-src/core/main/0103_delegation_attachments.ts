/**
 * 委派消息附件（main 0103）：`delegations` 追加 `attachments_json`（默认 `'[]'`）。
 *
 * 跨员工转述原始内容（`source_message_ids`）时，宿主把源消息附件复制到配对会话，
 * 新附件 id 落在委派行上，投递（`#tryDeliver`）时随任务消息一起绑定；延迟投递
 * （免打扰 / 邮箱忙）与崩溃重投不再丢失附件。
 */
import type { MigrationSpec } from '@kepcup/schema';

export const spec: MigrationSpec = {
  name: 'delegation_attachments',
  store: 'main',
  versions: { sqlite: 103, postgres: 15 },
  requiresForeignKeysOff: false,
  operations: [
    {
      kind: 'addColumn',
      table: 'delegations',
      column: {
        name: 'attachments_json',
        type: 'json',
        notNull: true,
        default: { kind: 'literal', value: '[]' },
      },
    },
  ],
};
