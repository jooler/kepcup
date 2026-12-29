import { describe, expect, it } from 'vitest';
import {
  APP_RPC_METHODS,
  PLATFORM_EVENT_NAMES,
  PLATFORM_RPC_METHODS,
  REMOTE_BOT_ID_MAX_CHARS,
  REMOTE_BOT_NAME_MAX_CHARS,
  TEAM_DIRECTORY_RPC_METHODS,
  TEAM_EVENT_NAMES,
  TEAM_RPC_METHODS,
  platformEventSchemas,
  rpcMethodSchemas,
  teamDirectoryBotCardSchema,
  teamDirectoryDelegateInputSchema,
  teamDirectoryListBotsOutputSchema,
  teamDirectoryMessageBotInputSchema,
  teamDirectoryStatusInputSchema,
  teamDirectoryStatusOutputSchema,
  teamEventSchemas,
  teamDelegationUpdateInputSchema,
  teamLocalBotsReportInputSchema,
  teamLocalDelegationReportInputSchema,
  teamMessageInboundInputSchema,
  teamRemoteMessageInputSchema,
  teamRpcMethodSchemas,
} from '../../src/index.js';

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

describe('teamDirectory contracts（跨实例 Bot 发现）', () => {
  it('名片与输出 schema：source 必填，非法形状拒绝', () => {
    expect(teamDirectoryBotCardSchema.parse(CARD)).toEqual(CARD);
    expect(teamDirectoryListBotsOutputSchema.parse({ bots: [CARD] })).toEqual({ bots: [CARD] });
    const { source: _source, ...missingSource } = CARD;
    expect(teamDirectoryBotCardSchema.safeParse(missingSource).success).toBe(false);
    const { server: _server, ...missingServer } = CARD;
    expect(teamDirectoryBotCardSchema.safeParse(missingServer).success).toBe(false);
    expect(teamDirectoryListBotsOutputSchema.safeParse({}).success).toBe(false);
    expect(teamDirectoryListBotsOutputSchema.safeParse({ bots: 'nope' }).success).toBe(false);
  });

  it('名片 group（左栏分组名）：可选透传；旧载荷（无 group）合法；trim 后 1~40 字符', () => {
    expect(teamDirectoryBotCardSchema.safeParse(CARD).success).toBe(true);
    expect(teamDirectoryBotCardSchema.safeParse({ ...CARD, group: '工作' }).success).toBe(true);
    expect(teamDirectoryBotCardSchema.safeParse({ ...CARD, group: null }).success).toBe(true);
    expect(teamDirectoryBotCardSchema.parse({ ...CARD, group: '  工作  ' }).group).toBe('工作');
    expect(teamDirectoryBotCardSchema.safeParse({ ...CARD, group: '   ' }).success).toBe(false);
    expect(teamDirectoryBotCardSchema.safeParse({ ...CARD, group: 'x'.repeat(41) }).success).toBe(
      false,
    );
  });

  it('端口 B 方法已注册：名称在 TEAM_DIRECTORY_RPC_METHODS / rpcMethodSchemas，不进渲染层 APP_METHODS', () => {
    expect(TEAM_DIRECTORY_RPC_METHODS).toEqual([
      'teamDirectory.listBots',
      'teamDirectory.delegate',
      'teamDirectory.cancelDelegation',
      'teamDirectory.delegationStatus',
      'teamDirectory.messageBot',
    ]);
    expect(rpcMethodSchemas['teamDirectory.listBots']).toBeDefined();
    expect(
      (
        rpcMethodSchemas['teamDirectory.listBots'].input as {
          safeParse(v: unknown): { success: boolean };
        }
      ).safeParse(undefined).success,
    ).toBe(true);
    expect(
      (
        rpcMethodSchemas['teamDirectory.listBots'].input as {
          safeParse(v: unknown): { success: boolean };
        }
      ).safeParse({}).success,
    ).toBe(false);
    expect(APP_RPC_METHODS as readonly string[]).not.toContain('teamDirectory.listBots');
  });

  it('正向 delegated 端口 B 契约：delegate / cancel / status 在 rpcMethodSchemas；输入拒绝多余字段', () => {
    for (const name of [
      'teamDirectory.delegate',
      'teamDirectory.cancelDelegation',
      'teamDirectory.delegationStatus',
    ] as const) {
      expect(rpcMethodSchemas[name]).toBeDefined();
      expect(PLATFORM_RPC_METHODS).not.toContain(name);
      expect(APP_RPC_METHODS).not.toContain(name);
    }
    const delegate = {
      server: 'srv_a',
      botId: 'bot_1',
      task: '做件事',
      intent: 'request' as const,
      from: { botId: 'bot_local', name: '本机甲', conversationId: 'conv_1' },
      requestId: 'dlg_1',
    };
    expect(teamDirectoryDelegateInputSchema.safeParse(delegate).success).toBe(true);
    expect(teamDirectoryDelegateInputSchema.safeParse({ ...delegate, extra: true }).success).toBe(
      false,
    );
    expect(
      teamDirectoryDelegateInputSchema.safeParse({ ...delegate, task: 'x'.repeat(4001) }).success,
    ).toBe(false);
    expect(
      teamDirectoryStatusInputSchema.safeParse({
        server: 'srv_a',
        delegationIds: Array.from({ length: 51 }, (_, i) => `d_${i}`),
      }).success,
    ).toBe(false);
    expect(
      teamDirectoryStatusOutputSchema.safeParse({
        delegations: [{ delegationId: 'd_1', status: 'completed', resultExcerpt: 'ok' }],
      }).success,
    ).toBe(true);
  });

  it('resultExcerpt 不再限制 2000 字：长结果原样通过跨实例委派契约', () => {
    const long = '结'.repeat(3000);
    expect(
      teamDirectoryStatusOutputSchema.safeParse({
        delegations: [{ delegationId: 'd_1', status: 'completed', resultExcerpt: long }],
      }).success,
    ).toBe(true);
    expect(
      teamDelegationUpdateInputSchema.safeParse({
        serverHash: 'srv_a',
        requestId: 'req_1',
        status: 'completed',
        resultExcerpt: long,
      }).success,
    ).toBe(true);
    expect(
      teamLocalDelegationReportInputSchema.safeParse({
        requestId: 'req_1',
        status: 'completed',
        resultExcerpt: long,
        localDelegationId: 'dlg_1',
      }).success,
    ).toBe(true);
  });

  it('成员 RPC / 平台方法 / 平台事件 / 团队事件：跨实例委派契约全部登记', () => {
    for (const name of [
      'team.bots.remoteDelegate',
      'team.bots.remoteDelegateStatus',
      'team.bots.remoteDelegateCancel',
      'team.bots.localBots.report',
      'team.bots.localDelegations.pending',
      'team.bots.localDelegations.report',
      'team.bots.remoteMessage',
    ] as const) {
      expect(TEAM_RPC_METHODS).toContain(name);
      expect(teamRpcMethodSchemas[name]).toBeDefined();
    }
    for (const name of [
      'teamDelegation.update',
      'teamDelegation.pending',
      'teamDelegation.inbound',
      'teamDelegation.inboundCancel',
      'teamDelegation.localBots',
      'teamMessage.inbound',
    ] as const) {
      expect(PLATFORM_RPC_METHODS).toContain(name);
      expect(rpcMethodSchemas[name]).toBeDefined();
      expect(APP_RPC_METHODS).not.toContain(name);
    }
    expect(TEAM_EVENT_NAMES).toEqual(
      expect.arrayContaining([
        'team.remoteDelegation',
        'team.localDelegation',
        'team.localMessage',
      ]),
    );
    expect(platformEventSchemas['platform.teamDelegation']).toBeDefined();
    expect(platformEventSchemas['platform.localBotsChanged']).toBeDefined();
    expect(PLATFORM_EVENT_NAMES).toEqual(
      expect.arrayContaining(['platform.teamDelegation', 'platform.localBotsChanged']),
    );
    expect(
      teamEventSchemas['team.remoteDelegation'].safeParse({
        memberId: 'mbr_1',
        requestId: 'req_1',
        status: 'completed',
        resultExcerpt: '结果',
      }).success,
    ).toBe(true);
    expect(
      teamEventSchemas['team.localDelegation'].safeParse({
        memberId: 'mbr_1',
        kind: 'request',
        requestId: 'req_1',
        targetBotId: 'bot_local',
        fromBotId: 'bot_team',
        fromBotName: '团队乙',
        task: '做件事',
        intent: 'request',
      }).success,
    ).toBe(true);
    expect(
      teamEventSchemas['team.localDelegation'].safeParse({
        memberId: 'mbr_1',
        kind: 'cancel',
        requestId: 'req_1',
        reason: '用户取消',
      }).success,
    ).toBe(true);
    expect(
      teamEventSchemas['team.localMessage'].safeParse({
        memberId: 'mbr_1',
        targetBotId: 'bot_local',
        fromBotId: 'bot_team',
        fromBotName: '团队乙',
        message: '对齐一下',
      }).success,
    ).toBe(true);
    expect(
      teamEventSchemas['team.localMessage'].safeParse({
        memberId: 'mbr_1',
        targetBotId: 'bot_local',
        fromBotId: 'bot_team',
        fromBotName: '团队乙',
        message: '',
      }).success,
    ).toBe(false);
  });

  it('localBots.report：不接受 memberId；200 个上限、单字段 1000、帧 256KB', () => {
    const bot = {
      id: 'bot_1',
      name: '本机甲',
      bio: '简介',
      expertise: '写作',
      responsibilities: '起草',
      butler: false,
    };
    expect(teamLocalBotsReportInputSchema.safeParse({ revision: 1, bots: [bot] }).success).toBe(
      true,
    );
    // group 可选：带 group 合法，旧载荷不带仍合法（strictObject 兼容）；超 40 字符拒绝。
    expect(
      teamLocalBotsReportInputSchema.safeParse({
        revision: 1,
        bots: [{ ...bot, group: '工作' }],
      }).success,
    ).toBe(true);
    expect(
      teamLocalBotsReportInputSchema.parse({
        revision: 1,
        bots: [{ ...bot, group: '  工作  ' }],
      }).bots[0]!.group,
    ).toBe('工作');
    expect(
      teamLocalBotsReportInputSchema.safeParse({
        revision: 1,
        bots: [{ ...bot, group: '   ' }],
      }).success,
    ).toBe(false);
    expect(
      teamLocalBotsReportInputSchema.safeParse({
        revision: 1,
        bots: [{ ...bot, group: 'x'.repeat(41) }],
      }).success,
    ).toBe(false);
    expect(
      teamLocalBotsReportInputSchema.safeParse({ revision: 1, bots: [bot], memberId: 'mbr_1' })
        .success,
    ).toBe(false);
    expect(
      teamLocalBotsReportInputSchema.safeParse({
        revision: 1,
        bots: [{ ...bot, memberId: 'mbr_1' }],
      }).success,
    ).toBe(false);
    expect(
      teamLocalBotsReportInputSchema.safeParse({
        revision: 1,
        bots: Array.from({ length: 201 }, (_, i) => ({ ...bot, id: `b_${i}` })),
      }).success,
    ).toBe(false);
    expect(
      teamLocalBotsReportInputSchema.safeParse({
        revision: 1,
        bots: [{ ...bot, bio: 'x'.repeat(1001) }],
      }).success,
    ).toBe(false);
    // 200 个接近上限字段的行会超过 256KB 帧上限。
    const heavy = Array.from({ length: 200 }, (_, i) => ({
      ...bot,
      id: `b_${i}`,
      bio: 'x'.repeat(1000),
      expertise: 'x'.repeat(1000),
      responsibilities: 'x'.repeat(1000),
    }));
    expect(teamLocalBotsReportInputSchema.safeParse({ revision: 1, bots: heavy }).success).toBe(
      false,
    );
  });

  it('跨实例消息来源字段：from.botId / fromBotId ≤ 200、from.name / fromBotName ≤ 100（契约层拒绝超长）', () => {
    const maxId = 'b'.repeat(REMOTE_BOT_ID_MAX_CHARS);
    const maxName = 'n'.repeat(REMOTE_BOT_NAME_MAX_CHARS);
    const longId = 'b'.repeat(REMOTE_BOT_ID_MAX_CHARS + 1);
    const longName = 'n'.repeat(REMOTE_BOT_NAME_MAX_CHARS + 1);

    // 上限内通过。
    expect(
      teamRemoteMessageInputSchema.safeParse({
        botId: 'bot_team',
        message: '你好',
        from: { botId: maxId, name: maxName },
      }).success,
    ).toBe(true);
    expect(
      teamDirectoryMessageBotInputSchema.safeParse({
        server: 'srv_a',
        botId: 'bot_team',
        message: '你好',
        from: { botId: maxId, name: maxName },
      }).success,
    ).toBe(true);
    expect(
      teamMessageInboundInputSchema.safeParse({
        serverHash: 'srv_a',
        targetBotId: 'bot_local',
        fromBotId: maxId,
        fromBotName: maxName,
        message: '你好',
      }).success,
    ).toBe(true);

    // 超出上限拒绝：成员 RPC / 端口 B / 平台方法 / 团队事件四处口径一致。
    expect(
      teamRemoteMessageInputSchema.safeParse({
        botId: 'bot_team',
        message: '你好',
        from: { botId: longId, name: '甲' },
      }).success,
    ).toBe(false);
    expect(
      teamRemoteMessageInputSchema.safeParse({
        botId: 'bot_team',
        message: '你好',
        from: { botId: 'local-1', name: longName },
      }).success,
    ).toBe(false);
    expect(
      teamDirectoryMessageBotInputSchema.safeParse({
        server: 'srv_a',
        botId: 'bot_team',
        message: '你好',
        from: { botId: longId, name: '甲' },
      }).success,
    ).toBe(false);
    expect(
      teamDirectoryMessageBotInputSchema.safeParse({
        server: 'srv_a',
        botId: 'bot_team',
        message: '你好',
        from: { botId: 'local-1', name: longName },
      }).success,
    ).toBe(false);
    expect(
      teamMessageInboundInputSchema.safeParse({
        serverHash: 'srv_a',
        targetBotId: 'bot_local',
        fromBotId: longId,
        fromBotName: '甲',
        message: '你好',
      }).success,
    ).toBe(false);
    expect(
      teamMessageInboundInputSchema.safeParse({
        serverHash: 'srv_a',
        targetBotId: 'bot_local',
        fromBotId: 'bot_team',
        fromBotName: longName,
        message: '你好',
      }).success,
    ).toBe(false);
    expect(
      teamEventSchemas['team.localMessage'].safeParse({
        memberId: 'mbr_1',
        targetBotId: 'bot_local',
        fromBotId: 'bot_team',
        fromBotName: longName,
        message: '你好',
      }).success,
    ).toBe(false);
    expect(
      teamEventSchemas['team.localMessage'].safeParse({
        memberId: 'mbr_1',
        targetBotId: 'bot_local',
        fromBotId: longId,
        fromBotName: '团队乙',
        message: '你好',
      }).success,
    ).toBe(false);
  });
});
