import {
  AppError,
  okOutputSchema,
  normalizeBotGroupName,
  teamDirectoryCancelInputSchema,
  teamDirectoryDelegateInputSchema,
  teamDirectoryDelegateOutputSchema,
  teamDirectoryListBotsOutputSchema,
  teamDirectoryMessageBotInputSchema,
  teamDirectoryMessageBotOutputSchema,
  teamDirectoryStatusInputSchema,
  teamDirectoryStatusOutputSchema,
  type TeamDirectoryCancelInput,
  type TeamDirectoryDelegateInput,
  type TeamDirectoryDelegateOutput,
  type TeamDirectoryMessageBotInput,
  type TeamDirectoryMessageBotOutput,
  type TeamDirectoryStatusInput,
  type TeamDirectoryStatusOutput,
} from '@kepcup/shared';
import type { BotCardLine } from '../tools/butler-tools.js';

/**
 * 团队目录的端口 B 客户端门面（跨实例 Bot 发现）：桌面主进程在端口 B 提供
 * `teamDirectory.listBots`（遍历已启用的团队连接、按当前成员调服务端 `bots.list`），
 * core 的 `list_bots` 把它作为额外 Bot 来源合并进本地通讯录。
 *
 * 未绑定（远程端点 / 无主进程宿主 / 测试宿主）时返回空列表——不报错、不改变现状；
 * 已绑定时调用失败抛错，由 `list_bots` 宿主降级为只返回本地名片并记日志。
 */

export interface TeamDirectoryRpcClient {
  call(method: string, input?: unknown): Promise<unknown>;
  rejectPending(reason: string): void;
}

export interface TeamDirectoryHostRpc {
  /** 额外 Bot 名片（已带来源服务器标注）；无来源 / 未绑定 = []。 */
  listBots(): Promise<BotCardLine[]>;
  /** 正向跨实例委派（省略 = 该宿主不支持，远程委派不可用）。 */
  delegate?(input: TeamDirectoryDelegateInput): Promise<TeamDirectoryDelegateOutput>;
  /** 取消正向跨实例委派。 */
  cancelDelegation?(input: TeamDirectoryCancelInput): Promise<void>;
  /** 正向委派状态对账。 */
  delegationStatus?(input: TeamDirectoryStatusInput): Promise<TeamDirectoryStatusOutput>;
  /** 跨实例自由对话（本地 Bot → 团队 Bot）。 */
  messageBot?(input: TeamDirectoryMessageBotInput): Promise<TeamDirectoryMessageBotOutput>;
}

export interface DeferredTeamDirectoryHostRpc extends TeamDirectoryHostRpc {
  bind(client: TeamDirectoryRpcClient | null): void;
  bindFacade(facade: TeamDirectoryHostRpc | null): void;
}

const HOST_DISCONNECTED = 'team directory host disconnected';

class DeferredTeamDirectoryRpc implements DeferredTeamDirectoryHostRpc {
  #client: TeamDirectoryRpcClient | null = null;
  #facade: TeamDirectoryHostRpc | null = null;

  bind(client: TeamDirectoryRpcClient | null): void {
    this.#client?.rejectPending(HOST_DISCONNECTED);
    this.#client = client;
  }

  bindFacade(facade: TeamDirectoryHostRpc | null): void {
    this.#facade = facade;
  }

  async listBots(): Promise<BotCardLine[]> {
    if (this.#facade !== null) return await this.#facade.listBots();
    if (this.#client === null) return [];
    let raw: unknown;
    try {
      raw = await this.#client.call('teamDirectory.listBots', undefined);
    } catch (error) {
      if (error instanceof AppError) throw error;
      const message = error instanceof Error ? error.message : String(error);
      if (message === HOST_DISCONNECTED) {
        throw new AppError('TEAM_DIRECTORY_UNAVAILABLE', '团队目录宿主已断开。');
      }
      throw new AppError('TEAM_DIRECTORY_ERROR', message);
    }
    const parsed = teamDirectoryListBotsOutputSchema.safeParse(raw);
    if (!parsed.success) {
      throw new AppError('TEAM_DIRECTORY_ERROR', '团队目录宿主返回了无效结果。');
    }
    return parsed.data.bots.map((bot) => {
      const group = normalizeBotGroupName(bot.group);
      return {
        id: bot.id,
        name: bot.name,
        bio: bot.bio,
        expertise: bot.expertise,
        responsibilities: bot.responsibilities,
        butler: bot.butler,
        ...(group !== null ? { group } : {}),
        source: bot.source,
        server: bot.server,
      };
    });
  }

  async #callHost<T>(method: string, input: unknown, parse: (raw: unknown) => T): Promise<T> {
    const client = this.#client;
    if (client === null) {
      throw new AppError('TEAM_DIRECTORY_UNAVAILABLE', `${method}：团队目录宿主未连接。`);
    }
    let raw: unknown;
    try {
      raw = await client.call(method, input);
    } catch (error) {
      if (error instanceof AppError) throw error;
      const message = error instanceof Error ? error.message : String(error);
      if (message === HOST_DISCONNECTED) {
        throw new AppError('TEAM_DIRECTORY_UNAVAILABLE', '团队目录宿主已断开。');
      }
      throw new AppError('TEAM_DIRECTORY_ERROR', message);
    }
    return parse(raw);
  }

  async delegate(input: TeamDirectoryDelegateInput): Promise<TeamDirectoryDelegateOutput> {
    const parsedInput = teamDirectoryDelegateInputSchema.parse(input);
    if (this.#facade !== null) {
      if (this.#facade.delegate === undefined) {
        throw new AppError('TEAM_DIRECTORY_UNAVAILABLE', '团队目录宿主不支持跨实例委派。');
      }
      return await this.#facade.delegate(parsedInput);
    }
    return await this.#callHost('teamDirectory.delegate', parsedInput, (raw) => {
      const parsed = teamDirectoryDelegateOutputSchema.safeParse(raw);
      if (!parsed.success) {
        throw new AppError('TEAM_DIRECTORY_ERROR', '团队目录宿主返回了无效的委派结果。');
      }
      return parsed.data;
    });
  }

  async cancelDelegation(input: TeamDirectoryCancelInput): Promise<void> {
    const parsedInput = teamDirectoryCancelInputSchema.parse(input);
    if (this.#facade !== null) {
      if (this.#facade.cancelDelegation === undefined) {
        throw new AppError('TEAM_DIRECTORY_UNAVAILABLE', '团队目录宿主不支持取消跨实例委派。');
      }
      await this.#facade.cancelDelegation(parsedInput);
      return;
    }
    await this.#callHost('teamDirectory.cancelDelegation', parsedInput, (raw) => {
      if (!okOutputSchema.safeParse(raw).success) {
        throw new AppError('TEAM_DIRECTORY_ERROR', '团队目录宿主返回了无效的取消结果。');
      }
    });
  }

  async delegationStatus(input: TeamDirectoryStatusInput): Promise<TeamDirectoryStatusOutput> {
    const parsedInput = teamDirectoryStatusInputSchema.parse(input);
    if (this.#facade !== null) {
      if (this.#facade.delegationStatus === undefined) {
        throw new AppError('TEAM_DIRECTORY_UNAVAILABLE', '团队目录宿主不支持跨实例委派状态查询。');
      }
      return await this.#facade.delegationStatus(parsedInput);
    }
    return await this.#callHost('teamDirectory.delegationStatus', parsedInput, (raw) => {
      const parsed = teamDirectoryStatusOutputSchema.safeParse(raw);
      if (!parsed.success) {
        throw new AppError('TEAM_DIRECTORY_ERROR', '团队目录宿主返回了无效的委派状态。');
      }
      return parsed.data;
    });
  }

  async messageBot(input: TeamDirectoryMessageBotInput): Promise<TeamDirectoryMessageBotOutput> {
    const parsedInput = teamDirectoryMessageBotInputSchema.parse(input);
    if (this.#facade !== null) {
      if (this.#facade.messageBot === undefined) {
        throw new AppError('TEAM_DIRECTORY_UNAVAILABLE', '团队目录宿主不支持跨实例消息。');
      }
      return await this.#facade.messageBot(parsedInput);
    }
    return await this.#callHost('teamDirectory.messageBot', parsedInput, (raw) => {
      const parsed = teamDirectoryMessageBotOutputSchema.safeParse(raw);
      if (!parsed.success) {
        throw new AppError('TEAM_DIRECTORY_ERROR', '团队目录宿主返回了无效的消息结果。');
      }
      return parsed.data;
    });
  }
}

export function createTeamDirectoryHostRpc(): DeferredTeamDirectoryHostRpc {
  return new DeferredTeamDirectoryRpc();
}
