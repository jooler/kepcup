import { describe, expect, it } from 'vitest';
import type { BotCardLine } from '../../src/tools/butler-tools.js';
import {
  createDesktopRemoteDelegationSeam,
  createTeamRemoteDelegationSeam,
  type TeamRemoteDelegationHooks,
} from '../../src/principal/remote-delegation.js';
import type {
  RemoteDelegationCancelInput,
  RemoteDelegationOutcomeInput,
  RemoteDelegationSubmitInput,
} from '../../src/principal/types.js';

const card = (overrides: Partial<BotCardLine> & Pick<BotCardLine, 'id'>): BotCardLine => ({
  name: overrides.id,
  bio: '',
  expertise: '',
  responsibilities: '',
  butler: false,
  ...overrides,
});

const query = {
  selfBotId: 'bot_self',
  principalId: 'mbr_1',
};

describe('createDesktopRemoteDelegationSeam', () => {
  type DelegateInput = Parameters<
    NonNullable<Parameters<typeof createDesktopRemoteDelegationSeam>[0]['directory']['delegate']>
  >[0];
  type Outcome = Parameters<
    NonNullable<Parameters<typeof createDesktopRemoteDelegationSeam>[0]['onOutcome']>
  >[0];
  type CancelInput = Parameters<
    NonNullable<
      Parameters<typeof createDesktopRemoteDelegationSeam>[0]['directory']['cancelDelegation']
    >
  >[0];
  const listBots = async () => [
    card({ id: 'bot_x', name: '团队甲', source: '团队A', server: 'srv_a' }),
    card({ id: 'bot_x', name: '团队乙', source: '团队B', server: 'srv_b' }),
    card({ id: 'bot_y', name: '团队丙', source: '团队A', server: 'srv_a' }),
    card({ id: 'bot_y', name: '团队丙', source: '团队A', server: 'srv_a' }),
  ];
  let delegateCalls: DelegateInput[] = [];
  let cancelCalls: Array<{ server: string; delegationId: string }> = [];
  let outcomes: Outcome[] = [];
  let messageCalls: Array<{
    server: string;
    botId: string;
    message: string;
    from: { botId: string; name: string };
  }> = [];

  const make = () => {
    delegateCalls = [];
    cancelCalls = [];
    outcomes = [];
    messageCalls = [];
    return createDesktopRemoteDelegationSeam({
      directory: {
        listBots,
        delegate: async (input) => {
          delegateCalls.push(input);
          return {
            delegationId: input.requestId,
            status: 'working' as const,
            botName: '团队甲',
          };
        },
        cancelDelegation: async (input) => {
          cancelCalls.push(input);
        },
        messageBot: async (input) => {
          messageCalls.push(input);
          return { botName: '团队甲' };
        },
      },
      onOutcome: (payload) => outcomes.push(payload),
    });
  };

  it('解析规则：本地优先 / 显式 server / local / 歧义 / 不存在 / 目录失败', async () => {
    const seam = make();
    await expect(
      seam.resolveTarget({ ...query, botId: 'bot_x', localAvailable: true }),
    ).resolves.toEqual({ kind: 'local' });
    await expect(
      seam.resolveTarget({ ...query, botId: 'bot_x', localAvailable: false }),
    ).resolves.toEqual({
      kind: 'ambiguous',
      peers: [
        { server: 'srv_a', serverName: '团队A', botId: 'bot_x', name: '团队甲' },
        { server: 'srv_b', serverName: '团队B', botId: 'bot_x', name: '团队乙' },
      ],
    });
    await expect(
      seam.resolveTarget({ ...query, botId: 'bot_x', server: 'srv_b', localAvailable: true }),
    ).resolves.toEqual({
      kind: 'remote',
      peer: { server: 'srv_b', serverName: '团队B', botId: 'bot_x', name: '团队乙' },
    });
    await expect(
      seam.resolveTarget({ ...query, botId: 'bot_x', server: 'local', localAvailable: true }),
    ).resolves.toEqual({ kind: 'local' });
    await expect(
      seam.resolveTarget({ ...query, botId: 'bot_x', server: 'local', localAvailable: false }),
    ).resolves.toEqual({ kind: 'not_found' });
    await expect(
      seam.resolveTarget({ ...query, botId: 'bot_y', localAvailable: false }),
    ).resolves.toEqual({
      kind: 'remote',
      peer: { server: 'srv_a', serverName: '团队A', botId: 'bot_y', name: '团队丙' },
    });
    await expect(
      seam.resolveTarget({ ...query, botId: 'missing', localAvailable: false }),
    ).resolves.toEqual({ kind: 'not_found' });

    const broken = createDesktopRemoteDelegationSeam({
      directory: {
        listBots: async () => {
          throw new Error('offline');
        },
      },
    });
    const failed = await broken.resolveTarget({ ...query, botId: 'bot_x', localAvailable: false });
    expect(failed.kind).toBe('error');
  });

  it('submit / cancel / reportOutcome 映射到端口 B 门面与平台事件', async () => {
    const seam = make();
    const submitInput: RemoteDelegationSubmitInput = {
      peer: { server: 'srv_a', serverName: '团队A', botId: 'bot_x', name: '团队甲' },
      requestId: 'dlg_1',
      from: { botId: 'bot_a', name: '甲', conversationId: 'conv_a' },
      task: '帮我看一下',
      intent: 'request',
    };
    await expect(seam.submit(submitInput)).resolves.toEqual({
      delegationId: 'dlg_1',
      status: 'working',
      botName: '团队甲',
    });
    expect(delegateCalls).toEqual([
      {
        server: 'srv_a',
        botId: 'bot_x',
        task: '帮我看一下',
        intent: 'request',
        from: { botId: 'bot_a', name: '甲', conversationId: 'conv_a' },
        requestId: 'dlg_1',
      },
    ]);

    const cancelInput: RemoteDelegationCancelInput = {
      server: 'srv_a',
      requestId: 'dlg_1',
      remoteDelegationId: 'remote_1',
    };
    await seam.cancel(cancelInput);
    expect(cancelCalls).toEqual([{ server: 'srv_a', delegationId: 'remote_1' }]);

    const outcome: RemoteDelegationOutcomeInput = {
      server: 'srv_a',
      requestId: 'req_in',
      status: 'completed',
      localDelegationId: 'dlg_in',
      resultExcerpt: '结果',
    };
    await seam.reportOutcome(outcome);
    expect(outcomes).toEqual([
      {
        serverHash: 'srv_a',
        requestId: 'req_in',
        status: 'completed',
        localDelegationId: 'dlg_in',
        resultExcerpt: '结果',
      },
    ]);

    const messaged = await seam.message!({
      peer: { server: 'srv_a', serverName: '团队A', botId: 'bot_x', name: '团队甲' },
      from: { botId: 'bot_a', name: '甲' },
      message: '对齐一下',
      principalId: null,
    });
    expect(messaged).toEqual({ botName: '团队甲' });
    expect(messageCalls).toEqual([
      {
        server: 'srv_a',
        botId: 'bot_x',
        message: '对齐一下',
        from: { botId: 'bot_a', name: '甲' },
      },
    ]);
  });

  it('submit / cancel 以成员调用保留 this（类实例私有字段依赖）', async () => {
    // 必须用类实例而不是对象字面量：真实注入的是 DeferredTeamDirectoryRpc 类实例，
    // 方法体访问 this.#facade。此前 seam 把 directory.delegate / cancelDelegation
    // 解构成裸函数调用，this 变 undefined，直接抛
    // 「Cannot read properties of undefined (reading '#facade')」；
    // 对象字面量桩不依赖 this，测不出这个回归。
    const calls: Array<['delegate', DelegateInput] | ['cancel', CancelInput]> = [];
    class PrivateFieldDirectory {
      #facade = { calls };

      async listBots(): Promise<BotCardLine[]> {
        return [];
      }

      async delegate(input: DelegateInput) {
        this.#facade.calls.push(['delegate', input]);
        return {
          delegationId: input.requestId,
          status: 'working' as const,
          botName: '团队甲',
        };
      }

      async cancelDelegation(input: CancelInput) {
        this.#facade.calls.push(['cancel', input]);
      }
    }
    const seam = createDesktopRemoteDelegationSeam({ directory: new PrivateFieldDirectory() });
    const submitInput: RemoteDelegationSubmitInput = {
      peer: { server: 'srv_a', serverName: '团队A', botId: 'bot_x', name: '团队甲' },
      requestId: 'dlg_1',
      from: { botId: 'bot_a', name: '甲', conversationId: 'conv_a' },
      task: '帮我看一下',
      intent: 'request',
    };
    await expect(seam.submit(submitInput)).resolves.toEqual({
      delegationId: 'dlg_1',
      status: 'working',
      botName: '团队甲',
    });
    await seam.cancel({
      server: 'srv_a',
      requestId: 'dlg_1',
      remoteDelegationId: 'remote_1',
    });
    expect(calls).toEqual([
      [
        'delegate',
        {
          server: 'srv_a',
          botId: 'bot_x',
          task: '帮我看一下',
          intent: 'request',
          from: { botId: 'bot_a', name: '甲', conversationId: 'conv_a' },
          requestId: 'dlg_1',
        },
      ],
      ['cancel', { server: 'srv_a', delegationId: 'remote_1' }],
    ]);
  });

  it('宿主未绑定 delegate / cancelDelegation 时抛 TEAM_DIRECTORY_UNAVAILABLE', async () => {
    const seam = createDesktopRemoteDelegationSeam({
      directory: { listBots: async () => [] },
    });
    await expect(
      seam.submit({
        peer: { server: 'srv_a', serverName: '团队A', botId: 'bot_x', name: 'X' },
        requestId: 'r',
        from: { botId: 'a', name: 'A', conversationId: 'c' },
        task: 't',
        intent: 'request',
      }),
    ).rejects.toMatchObject({ code: 'TEAM_DIRECTORY_UNAVAILABLE' });
    await expect(seam.cancel({ server: 'srv_a', requestId: 'r' })).rejects.toMatchObject({
      code: 'TEAM_DIRECTORY_UNAVAILABLE',
    });
    await expect(
      seam.message!({
        peer: { server: 'srv_a', serverName: '团队A', botId: 'bot_x', name: 'X' },
        from: { botId: 'a', name: 'A' },
        message: 'm',
        principalId: null,
      }),
    ).rejects.toMatchObject({ code: 'TEAM_DIRECTORY_UNAVAILABLE' });
  });
});

describe('createTeamRemoteDelegationSeam', () => {
  const makeHooks = (): { hooks: TeamRemoteDelegationHooks; calls: unknown[] } => {
    const calls: unknown[] = [];
    return {
      calls,
      hooks: {
        submit: async (input) => {
          calls.push(['submit', input]);
          return { delegationId: input.requestId, status: 'working' };
        },
        cancel: async (input) => {
          calls.push(['cancel', input]);
        },
        reportOutcome: async (input) => {
          calls.push(['reportOutcome', input]);
        },
        message: async (input) => {
          calls.push(['message', input]);
          return { botName: '成员本机甲' };
        },
      },
    };
  };

  it('解析规则：本地优先 / server=local 只看名册 / 非 local 报错', async () => {
    const { hooks } = makeHooks();
    const seam = createTeamRemoteDelegationSeam({
      roster: () => [
        card({ id: 'bot_member', name: '成员本机甲', source: '本机', server: 'local' }),
        card({ id: 'bot_member', name: '成员本机甲', source: '本机', server: 'local' }),
      ],
      hooks,
    });
    await expect(
      seam.resolveTarget({ ...query, botId: 'bot_member', localAvailable: true }),
    ).resolves.toEqual({ kind: 'local' });
    await expect(
      seam.resolveTarget({ ...query, botId: 'bot_member', localAvailable: false }),
    ).resolves.toEqual({
      kind: 'remote',
      peer: { server: 'local', serverName: '本机', botId: 'bot_member', name: '成员本机甲' },
    });
    await expect(
      seam.resolveTarget({
        ...query,
        botId: 'bot_member',
        server: 'local',
        localAvailable: true,
      }),
    ).resolves.toEqual({
      kind: 'remote',
      peer: { server: 'local', serverName: '本机', botId: 'bot_member', name: '成员本机甲' },
    });
    const unsupported = await seam.resolveTarget({
      ...query,
      botId: 'bot_member',
      server: 'srv_a',
      localAvailable: false,
    });
    expect(unsupported.kind).toBe('error');
    await expect(
      seam.resolveTarget({ ...query, botId: 'missing', localAvailable: false }),
    ).resolves.toEqual({ kind: 'not_found' });

    const broken = createTeamRemoteDelegationSeam({
      roster: () => {
        throw new Error('roster offline');
      },
      hooks,
    });
    expect(
      (await broken.resolveTarget({ ...query, botId: 'bot_member', localAvailable: false })).kind,
    ).toBe('error');
  });

  it('submit / cancel / reportOutcome 透传团队注入钩子', async () => {
    const { hooks, calls } = makeHooks();
    const seam = createTeamRemoteDelegationSeam({ roster: () => [], hooks });
    const submitInput: RemoteDelegationSubmitInput = {
      peer: { server: 'local', serverName: '本机', botId: 'bot_member', name: '成员本机甲' },
      requestId: 'req_1',
      from: { botId: 'bot_team', name: '团队乙', conversationId: 'conv_team' },
      task: '去本机查一下',
      intent: 'question',
    };
    await expect(seam.submit(submitInput)).resolves.toEqual({
      delegationId: 'req_1',
      status: 'working',
    });
    await seam.cancel({ server: 'local', requestId: 'req_1' });
    await seam.reportOutcome({
      server: 'local',
      requestId: 'req_1',
      status: 'failed',
      errorText: '本机 Bot 不存在',
    });
    expect(calls).toEqual([
      ['submit', submitInput],
      ['cancel', { server: 'local', requestId: 'req_1' }],
      [
        'reportOutcome',
        { server: 'local', requestId: 'req_1', status: 'failed', errorText: '本机 Bot 不存在' },
      ],
    ]);
    const messageInput = {
      peer: { server: 'local', serverName: '本机', botId: 'bot_member', name: '成员本机甲' },
      from: { botId: 'bot_team', name: '团队乙' },
      message: '对齐一下',
      principalId: 'mbr_1',
    };
    await expect(seam.message!(messageInput)).resolves.toEqual({ botName: '成员本机甲' });
    expect(calls.at(-1)).toEqual(['message', messageInput]);
  });
});
