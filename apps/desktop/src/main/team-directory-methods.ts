import type { TEAM_DIRECTORY_RPC_METHODS, RpcMethodSpec } from '@kepcup/shared';
import {
  AppError,
  okOutputSchema,
  teamDirectoryCancelInputSchema,
  teamDirectoryDelegateInputSchema,
  teamDirectoryDelegateOutputSchema,
  teamDirectoryListBotsOutputSchema,
  teamDirectoryMessageBotInputSchema,
  teamDirectoryMessageBotOutputSchema,
  teamDirectoryStatusInputSchema,
  teamDirectoryStatusOutputSchema,
  voidInputSchema,
  type TeamDirectoryCancelInput,
  type TeamDirectoryDelegateInput,
  type TeamDirectoryMessageBotInput,
  type TeamDirectoryStatusInput,
} from '@kepcup/shared';
import type { TeamServers } from './team-servers';

/**
 * Port B server side（跨实例 Bot 发现 / 双向委派）：core 的 `list_bots` 经
 * `teamDirectory.listBots` 向主进程要「已连接团队服务器当前成员可见」的 Bot 名片；
 * 正向委派（本地 Bot → 团队 Bot）经 `teamDirectory.delegate /
 * cancelDelegation / delegationStatus` 由主进程用团队连接 token 调成员 RPC
 *（`team.bots.remoteDelegate / remoteDelegateCancel / remoteDelegateStatus`）。
 * 返回类型按 shared 的 TEAM_DIRECTORY_RPC_METHODS 键控：漏写或拼错即编译失败。
 */

/**
 * TeamServers 的队内错误约定是「message 为 JSON 载荷」（渲染层 IPC 解析用）；
 * 端口 B 走结构化 AppError 信封，这里把前者还原成 AppError（code 透传）。
 */
function toPortBError(error: unknown): AppError {
  if (error instanceof AppError) return error;
  const raw = error instanceof Error ? error.message : String(error);
  try {
    const parsed = JSON.parse(raw) as { code?: unknown; message?: unknown };
    if (typeof parsed.code === 'string' && typeof parsed.message === 'string') {
      return new AppError(parsed.code, parsed.message);
    }
  } catch {
    /* 不是 teamRpcError 的 JSON 载荷：按通用错误包装。 */
  }
  return new AppError('INTERNAL', raw);
}

export type TeamDirectoryMethodServers = Pick<
  TeamServers,
  | 'listVisibleBots'
  | 'remoteDelegate'
  | 'cancelRemoteDelegation'
  | 'remoteDelegateStatus'
  | 'remoteMessageBot'
>;

export function teamDirectoryMethodSpecs(
  servers: TeamDirectoryMethodServers,
): Record<(typeof TEAM_DIRECTORY_RPC_METHODS)[number], RpcMethodSpec> {
  return {
    'teamDirectory.listBots': {
      input: voidInputSchema,
      output: teamDirectoryListBotsOutputSchema,
      handle: async () => ({ bots: await servers.listVisibleBots() }),
    },
    'teamDirectory.delegate': {
      input: teamDirectoryDelegateInputSchema,
      output: teamDirectoryDelegateOutputSchema,
      handle: async (input) => {
        try {
          return await servers.remoteDelegate(input as TeamDirectoryDelegateInput);
        } catch (error) {
          throw toPortBError(error);
        }
      },
    },
    'teamDirectory.cancelDelegation': {
      input: teamDirectoryCancelInputSchema,
      output: okOutputSchema,
      handle: async (input) => {
        try {
          await servers.cancelRemoteDelegation(input as TeamDirectoryCancelInput);
        } catch (error) {
          throw toPortBError(error);
        }
        return { ok: true as const };
      },
    },
    'teamDirectory.delegationStatus': {
      input: teamDirectoryStatusInputSchema,
      output: teamDirectoryStatusOutputSchema,
      handle: async (input) => {
        try {
          return await servers.remoteDelegateStatus(input as TeamDirectoryStatusInput);
        } catch (error) {
          throw toPortBError(error);
        }
      },
    },
    'teamDirectory.messageBot': {
      input: teamDirectoryMessageBotInputSchema,
      output: teamDirectoryMessageBotOutputSchema,
      handle: async (input) => {
        try {
          return await servers.remoteMessageBot(input as TeamDirectoryMessageBotInput);
        } catch (error) {
          throw toPortBError(error);
        }
      },
    },
  };
}
