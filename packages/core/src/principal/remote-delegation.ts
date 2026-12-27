import {
  AppError,
  type PlatformTeamDelegationPayload,
  type TeamDirectoryCancelInput,
  type TeamDirectoryDelegateInput,
  type TeamDirectoryDelegateOutput,
  type TeamDirectoryMessageBotInput,
  type TeamDirectoryMessageBotOutput,
} from '@kepcup/shared';
import type {
  ExtraBotsProvider,
  RemoteDelegationCancelInput,
  RemoteDelegationOutcomeInput,
  RemoteDelegationPeer,
  RemoteDelegationSeam,
  RemoteDelegationSubmitInput,
  RemoteDelegationSubmitResult,
  RemoteMessageInput,
  RemoteMessageResult,
  RemoteTargetQuery,
  RemoteTargetResolution,
} from './types.js';
import type { TeamDirectoryHostRpc } from '../team-directory/facade.js';
import type { BotCardLine } from '../tools/butler-tools.js';

/**
 * 跨实例委派缝的两个内置实现：
 *
 * - 桌面端：`teamDirectory.listBots` / `delegate` / `cancelDelegation` 走端口 B
 *   团队目录门面（token 只在主进程），inbound 结果经 `platform.teamDelegation`
 *   事件交主进程回传成员 RPC。
 * - 团队端：目标解析读 `extraBots`（成员本机 Bot 名册，server 统一为 `local`），
 *   提交 / 取消 / 结果回传由团队层注入的钩子写入团队账本并推事件。
 */

export interface DesktopRemoteDelegationSeamDeps {
  directory: Pick<TeamDirectoryHostRpc, 'listBots'> &
    Partial<Pick<TeamDirectoryHostRpc, 'delegate' | 'cancelDelegation' | 'messageBot'>>;
  /** inbound 状态 / 终态的平台事件出口（`platform.teamDelegation`）。 */
  onOutcome?: (payload: PlatformTeamDelegationPayload) => void;
}

function cardToPeer(
  card: BotCardLine,
  fallbackServer: string,
  fallbackServerName: string,
): RemoteDelegationPeer {
  const server = card.server !== undefined && card.server.length > 0 ? card.server : fallbackServer;
  const serverName =
    card.source !== undefined && card.source.length > 0 ? card.source : fallbackServerName;
  return { server, serverName, botId: card.id, name: card.name };
}

function dedupePeers(peers: RemoteDelegationPeer[]): RemoteDelegationPeer[] {
  const seen = new Set<string>();
  const unique: RemoteDelegationPeer[] = [];
  for (const peer of peers) {
    const key = `${peer.server}\u0000${peer.botId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(peer);
  }
  return unique;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function createDesktopRemoteDelegationSeam(
  deps: DesktopRemoteDelegationSeamDeps,
): RemoteDelegationSeam {
  return {
    async resolveTarget(query: RemoteTargetQuery): Promise<RemoteTargetResolution> {
      if (query.server === 'local') {
        return query.localAvailable ? { kind: 'local' } : { kind: 'not_found' };
      }
      let cards: BotCardLine[];
      try {
        cards = await deps.directory.listBots();
      } catch (error) {
        return {
          kind: 'error',
          message: `暂时无法读取团队服务器上的员工：${errorMessage(error)}`,
        };
      }
      const candidates = dedupePeers(
        cards
          .filter((card) => card.id === query.botId)
          .map((card) => cardToPeer(card, '', '团队服务器')),
      );
      if (query.server !== undefined) {
        const peer = candidates.find((candidate) => candidate.server === query.server);
        return peer === undefined ? { kind: 'not_found' } : { kind: 'remote', peer };
      }
      if (query.localAvailable) return { kind: 'local' };
      if (candidates.length === 0) return { kind: 'not_found' };
      if (candidates.length === 1) return { kind: 'remote', peer: candidates[0]! };
      return { kind: 'ambiguous', peers: candidates };
    },

    async submit(input: RemoteDelegationSubmitInput): Promise<RemoteDelegationSubmitResult> {
      // 必须成员调用：directory 可能是依赖 this（私有字段）的类实例，解构方法后裸调会丢 this。
      const directory = deps.directory;
      if (directory.delegate === undefined) {
        throw new AppError('TEAM_DIRECTORY_UNAVAILABLE', '团队目录宿主不支持跨实例委派。');
      }
      const request: TeamDirectoryDelegateInput = {
        server: input.peer.server,
        botId: input.peer.botId,
        task: input.task,
        intent: input.intent,
        from: input.from,
        requestId: input.requestId,
      };
      const result: TeamDirectoryDelegateOutput = await directory.delegate(request);
      return {
        delegationId: result.delegationId,
        status: result.status,
        ...(result.botName.length > 0 ? { botName: result.botName } : {}),
      };
    },

    async cancel(input: RemoteDelegationCancelInput): Promise<void> {
      // 同 submit：成员调用保留 this。
      const directory = deps.directory;
      if (directory.cancelDelegation === undefined) {
        throw new AppError('TEAM_DIRECTORY_UNAVAILABLE', '团队目录宿主不支持取消跨实例委派。');
      }
      const request: TeamDirectoryCancelInput = {
        server: input.server,
        delegationId: input.remoteDelegationId ?? input.requestId,
      };
      await directory.cancelDelegation(request);
    },

    async reportOutcome(input: RemoteDelegationOutcomeInput): Promise<void> {
      const payload: PlatformTeamDelegationPayload = {
        serverHash: input.server,
        requestId: input.requestId,
        status: input.status,
        ...(input.localDelegationId !== undefined
          ? { localDelegationId: input.localDelegationId }
          : {}),
        ...(input.resultExcerpt !== undefined ? { resultExcerpt: input.resultExcerpt } : {}),
        ...(input.errorText !== undefined ? { errorText: input.errorText } : {}),
      };
      deps.onOutcome?.(payload);
    },

    async message(input: RemoteMessageInput): Promise<RemoteMessageResult> {
      // 成员调用保留 this（同 submit）。
      const directory = deps.directory;
      if (directory.messageBot === undefined) {
        throw new AppError('TEAM_DIRECTORY_UNAVAILABLE', '团队目录宿主不支持跨实例消息。');
      }
      const request: TeamDirectoryMessageBotInput = {
        server: input.peer.server,
        botId: input.peer.botId,
        message: input.message,
        from: input.from,
      };
      const result: TeamDirectoryMessageBotOutput = await directory.messageBot(request);
      return result.botName.length > 0 ? { botName: result.botName } : {};
    },
  };
}

/** 团队端跨实例委派钩子（账本写入 / 事件下行由团队层实现）。 */
export interface TeamRemoteDelegationHooks {
  submit(input: RemoteDelegationSubmitInput): Promise<RemoteDelegationSubmitResult>;
  cancel(input: RemoteDelegationCancelInput): Promise<void>;
  reportOutcome(input: RemoteDelegationOutcomeInput): Promise<void>;
  /** 跨实例自由对话（团队 Bot → 成员本机 Bot 的定向下行）。 */
  message?(input: RemoteMessageInput): Promise<RemoteMessageResult>;
}

export interface TeamRemoteDelegationSeamDeps {
  /** 成员本机 Bot 名册（`extraBots` 同源；deps 已按当前成员过滤）。 */
  roster: ExtraBotsProvider;
  hooks: TeamRemoteDelegationHooks;
}

export function createTeamRemoteDelegationSeam(
  deps: TeamRemoteDelegationSeamDeps,
): RemoteDelegationSeam {
  const resolveRoster = async (query: RemoteTargetQuery): Promise<RemoteTargetResolution> => {
    let cards: BotCardLine[];
    try {
      cards = await deps.roster({
        selfBotId: query.selfBotId,
        principalId: query.principalId,
      });
    } catch (error) {
      return { kind: 'error', message: `无法读取成员本机员工名册：${errorMessage(error)}` };
    }
    const candidates = dedupePeers(
      cards
        .filter((card) => card.id === query.botId)
        .map((card) => cardToPeer(card, 'local', '本机')),
    );
    if (candidates.length === 0) return { kind: 'not_found' };
    if (candidates.length === 1) return { kind: 'remote', peer: candidates[0]! };
    return { kind: 'ambiguous', peers: candidates };
  };
  return {
    async resolveTarget(query: RemoteTargetQuery): Promise<RemoteTargetResolution> {
      if (query.server !== undefined && query.server !== 'local') {
        return {
          kind: 'error',
          message: `团队端只支持委派成员本机员工（server=local），不能指定 server=${query.server}`,
        };
      }
      if (query.server === 'local') return await resolveRoster(query);
      if (query.localAvailable) return { kind: 'local' };
      return await resolveRoster(query);
    },
    submit: (input) => deps.hooks.submit(input),
    cancel: (input) => deps.hooks.cancel(input),
    reportOutcome: (input) => deps.hooks.reportOutcome(input),
    message: async (input) => {
      const message = deps.hooks.message;
      if (message === undefined) {
        throw new AppError('TEAM_DIRECTORY_UNAVAILABLE', '跨实例消息宿主尚未就绪');
      }
      return await message(input);
    },
  };
}
