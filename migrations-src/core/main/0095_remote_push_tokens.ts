/**
 * 远程推送登记（main 0095）：手机端拿到 APNs device token 后经配对密文 RPC
 * 上报给 anchor，anchor 按配对设备 id 本地持久化（token / platform /
 * environment / updated_at）；授权请求时 anchor 据此经中转发 `push.request`。
 *
 * - 一台配对设备至多一条登记（`device_id` 主键，重报 upsert 覆盖）；
 * - 外键指向 `remote_devices`（设备行撤销时保留，token 由应用层在撤销 / 解绑时
 *   显式删行）；
 * - token 是 bearer 凭证：只落本机数据库，不经中转持久化、不进日志。
 */
import type { MigrationSpec } from '@kepcup/schema';

export const spec: MigrationSpec = {
  name: 'remote_push_tokens',
  store: 'main',
  versions: { sqlite: 95, postgres: 7 },
  requiresForeignKeysOff: false,
  operations: [
    {
      kind: 'createTable',
      table: {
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
    },
  ],
};
