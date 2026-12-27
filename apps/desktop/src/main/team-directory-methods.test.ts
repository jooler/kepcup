import { describe, expect, it, vi } from 'vitest';
import { AppError, type TeamDirectoryDelegateInput } from '@kepcup/shared';
import {
  teamDirectoryMethodSpecs,
  type TeamDirectoryMethodServers,
} from './team-directory-methods';

const CARD = {
  id: 'bot_team_1',
  name: '团队甲',
  bio: '简介',
  expertise: '写作',
  responsibilities: '起草',
  butler: false,
  source: '团队A',
  server: 'srv_a',
};

const DELEGATE_INPUT: TeamDirectoryDelegateInput = {
  server: 'srv_a',
  botId: 'b1',
  task: '整理周报',
  intent: 'request',
  from: { botId: 'a1', name: '本机甲', conversationId: 'c1' },
  requestId: 'dlg_1',
};

function stubServers(
  overrides: Partial<TeamDirectoryMethodServers> = {},
): TeamDirectoryMethodServers {
  return {
    listVisibleBots: async () => [],
    remoteDelegate: async (input) => ({
      delegationId: input.requestId,
      status: 'working',
      botName: '团队甲',
    }),
    cancelRemoteDelegation: async () => undefined,
    remoteDelegateStatus: async () => ({ delegations: [] }),
    remoteMessageBot: async () => ({ botName: '团队甲' }),
    ...overrides,
  };
}

/** TeamServers 的 JSON 错误约定（渲染层 IPC 解析用）：端口 B 需还原成 AppError。 */
function jsonRpcError(code: string, message: string): Error {
  return new Error(JSON.stringify({ code, message }));
}

describe('teamDirectory port B methods', () => {
  it('is keyed by the shared registry and delegates to TeamServers.listVisibleBots', async () => {
    const listVisibleBots = vi.fn(async () => [CARD]);
    const specs = teamDirectoryMethodSpecs(stubServers({ listVisibleBots }));
    expect(Object.keys(specs)).toEqual([
      'teamDirectory.listBots',
      'teamDirectory.delegate',
      'teamDirectory.cancelDelegation',
      'teamDirectory.delegationStatus',
      'teamDirectory.messageBot',
    ]);
    const spec = specs['teamDirectory.listBots'];
    await expect(spec.handle(undefined)).resolves.toEqual({ bots: [CARD] });
    expect(listVisibleBots).toHaveBeenCalledTimes(1);
  });

  it('delegate maps to remoteDelegate and returns its output', async () => {
    const remoteDelegate = vi.fn(async () => ({
      delegationId: 'dlg_1',
      status: 'working' as const,
      botName: '团队甲',
    }));
    const specs = teamDirectoryMethodSpecs(stubServers({ remoteDelegate }));
    const spec = specs['teamDirectory.delegate'];
    await expect(spec.handle(DELEGATE_INPUT)).resolves.toEqual({
      delegationId: 'dlg_1',
      status: 'working',
      botName: '团队甲',
    });
    expect(remoteDelegate).toHaveBeenCalledWith(DELEGATE_INPUT);
  });

  it('cancelDelegation maps to cancelRemoteDelegation and returns ok', async () => {
    const cancelRemoteDelegation = vi.fn(async () => undefined);
    const specs = teamDirectoryMethodSpecs(stubServers({ cancelRemoteDelegation }));
    const spec = specs['teamDirectory.cancelDelegation'];
    await expect(spec.handle({ server: 'srv_a', delegationId: 'd1' })).resolves.toEqual({
      ok: true,
    });
    expect(cancelRemoteDelegation).toHaveBeenCalledWith({ server: 'srv_a', delegationId: 'd1' });
  });

  it('delegationStatus maps to remoteDelegateStatus and returns delegations', async () => {
    const delegations = [
      { delegationId: 'd1', status: 'completed' as const, resultExcerpt: '结果' },
    ];
    const remoteDelegateStatus = vi.fn(async () => ({ delegations }));
    const specs = teamDirectoryMethodSpecs(stubServers({ remoteDelegateStatus }));
    const spec = specs['teamDirectory.delegationStatus'];
    await expect(spec.handle({ server: 'srv_a', delegationIds: ['d1'] })).resolves.toEqual({
      delegations,
    });
    expect(remoteDelegateStatus).toHaveBeenCalledWith({ server: 'srv_a', delegationIds: ['d1'] });
  });

  it('messageBot maps to remoteMessageBot and returns botName', async () => {
    const remoteMessageBot = vi.fn(async () => ({ botName: '团队甲' }));
    const specs = teamDirectoryMethodSpecs(stubServers({ remoteMessageBot }));
    const spec = specs['teamDirectory.messageBot'];
    const input = {
      server: 'srv_a',
      botId: 'b1',
      message: '对齐一下',
      from: { botId: 'a1', name: '本机甲' },
    };
    await expect(spec.handle(input)).resolves.toEqual({ botName: '团队甲' });
    expect(remoteMessageBot).toHaveBeenCalledWith(input);
  });

  it('converts TeamServers JSON errors to AppError (code preserved)', async () => {
    const specs = teamDirectoryMethodSpecs(
      stubServers({
        remoteDelegate: async () => {
          throw jsonRpcError('NOT_FOUND', '未登记的团队服务器');
        },
        cancelRemoteDelegation: async () => {
          throw jsonRpcError('FORBIDDEN', '团队服务器未启用');
        },
        remoteDelegateStatus: async () => {
          throw new Error('plain failure');
        },
      }),
    );
    await expect(specs['teamDirectory.delegate'].handle(DELEGATE_INPUT)).rejects.toMatchObject({
      name: 'AppError',
      code: 'NOT_FOUND',
      message: '未登记的团队服务器',
    });
    await expect(
      specs['teamDirectory.cancelDelegation'].handle({ server: 'srv_a', delegationId: 'd1' }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', message: '团队服务器未启用' });
    await expect(
      specs['teamDirectory.delegationStatus'].handle({ server: 'srv_a', delegationIds: ['d1'] }),
    ).rejects.toMatchObject({ code: 'INTERNAL', message: 'plain failure' });
  });

  it('passes through AppError instances untouched', async () => {
    const original = new AppError('TIMEOUT', 'team rpc timed out');
    const specs = teamDirectoryMethodSpecs(
      stubServers({
        remoteDelegate: async () => {
          throw original;
        },
      }),
    );
    await expect(specs['teamDirectory.delegate'].handle(DELEGATE_INPUT)).rejects.toBe(original);
  });

  it('validates the output shape (invalid card fails the output schema)', async () => {
    const specs = teamDirectoryMethodSpecs(
      stubServers({ listVisibleBots: async () => [{ id: 'x' }] as never }),
    );
    const spec = specs['teamDirectory.listBots'];
    const result = await spec.handle(undefined);
    expect(spec.output.safeParse(result).success).toBe(false);
  });
});
