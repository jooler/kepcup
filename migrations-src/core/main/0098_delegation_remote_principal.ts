/**
 * 入站远程委派的执行归属主体（main 0098）：`delegations` 追加可空的
 * `remote_principal_id`（本地委派 / outbound 行为 NULL）。
 *
 * 团队端正向委派（本地 Bot → 团队 Bot）在团队端内嵌 core 里生成 inbound 行：
 * 该行代表发起成员名下的一次子运行，必须把成员身份落库，投递时据此设置 run
 * 主体（`runs.principal_id`）、home 私聊 owner（成员与该团队 Bot 的正常私聊）
 * 与记忆来源主体——否则 run 主体为空，反思 / remember 会落成全成员共享记忆，
 * `list_bots` 可见性也按空主体 fail-closed。
 */
import type { MigrationSpec } from '@kepcup/schema';

export const spec: MigrationSpec = {
  name: 'delegation_remote_principal',
  store: 'main',
  versions: { sqlite: 98, postgres: 10 },
  requiresForeignKeysOff: false,
  operations: [
    {
      kind: 'addColumn',
      table: 'delegations',
      column: { name: 'remote_principal_id', type: 'text' },
    },
  ],
};
