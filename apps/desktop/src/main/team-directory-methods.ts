import type { TEAM_DIRECTORY_RPC_METHODS, RpcMethodSpec } from '@kepcup/shared';
import { teamDirectoryListBotsOutputSchema, voidInputSchema } from '@kepcup/shared';
import type { TeamServers } from './team-servers';

/**
 * Port B server side（跨实例 Bot 发现）：core 的 `list_bots` 经
 * `teamDirectory.listBots` 向主进程要「已连接团队服务器当前成员可见」的 Bot 名片。
 * 返回类型按 shared 的 TEAM_DIRECTORY_RPC_METHODS 键控：漏写或拼错即编译失败。
 */
export function teamDirectoryMethodSpecs(
  servers: Pick<TeamServers, 'listVisibleBots'>,
): Record<(typeof TEAM_DIRECTORY_RPC_METHODS)[number], RpcMethodSpec> {
  return {
    'teamDirectory.listBots': {
      input: voidInputSchema,
      output: teamDirectoryListBotsOutputSchema,
      handle: async () => ({ bots: await servers.listVisibleBots() }),
    },
  };
}
