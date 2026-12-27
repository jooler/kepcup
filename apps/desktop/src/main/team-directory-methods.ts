import type { TEAM_DIRECTORY_RPC_METHODS, RpcMethodSpec } from '@kepcup/shared';
import {
  AppError,
  okOutputSchema,
  teamDirectoryCancelInputSchema,
  teamDirectoryDelegateInputSchema,
  teamDirectoryDelegateOutputSchema,
  teamDirectoryListBotsOutputSchema,
  teamDirectoryStatusInputSchema,
  teamDirectoryStatusOutputSchema,
  voidInputSchema,
} from '@kepcup/shared';
import type { TeamServers } from './team-servers';

/**
 * Port B server side（跨实例 Bot 发现 / 正向委派）：core 的 `list_bots` 经
 * `teamDirectory.listBots` 向主进程要「已连接团队服务器当前成员可见」的 Bot 名片；
 * 正向委派（本地 Bot → 团队 Bot）经 `teamDirectory.delegate /
 * cancelDelegation / delegationStatus` 由主进程用团队连接 token 调成员 RPC。
 * 返回类型按 shared 的 TEAM_DIRECTORY_RPC_METHODS 键控：漏写或拼错即编译失败。
 */
export function teamDirectoryMethodSpecs(
  servers: Pick<TeamServers, 'listVisibleBots'>,
): Record<(typeof TEAM_DIRECTORY_RPC_METHODS)[number], RpcMethodSpec> {
  const pending = (method: string): never => {
    throw new AppError('NOT_IMPLEMENTED', `${method} 待主进程桥接接入`);
  };
  return {
    'teamDirectory.listBots': {
      input: voidInputSchema,
      output: teamDirectoryListBotsOutputSchema,
      handle: async () => ({ bots: await servers.listVisibleBots() }),
    },
    'teamDirectory.delegate': {
      input: teamDirectoryDelegateInputSchema,
      output: teamDirectoryDelegateOutputSchema,
      handle: async () => pending('teamDirectory.delegate'),
    },
    'teamDirectory.cancelDelegation': {
      input: teamDirectoryCancelInputSchema,
      output: okOutputSchema,
      handle: async () => pending('teamDirectory.cancelDelegation'),
    },
    'teamDirectory.delegationStatus': {
      input: teamDirectoryStatusInputSchema,
      output: teamDirectoryStatusOutputSchema,
      handle: async () => pending('teamDirectory.delegationStatus'),
    },
  };
}
