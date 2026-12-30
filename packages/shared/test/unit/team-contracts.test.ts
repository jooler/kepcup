import { describe, expect, it } from 'vitest';
import type { AppMethodName, RpcMethodName } from '../../src/index.js';
import {
  APP_METHODS,
  APP_RPC_METHODS,
  PLATFORM_RPC_METHODS,
  BOT_TEMPLATE_FORMAT,
  BOT_TEMPLATE_VERSION,
  PROFILE_PUSH_MAX_ITEMS,
  TEAM_EVENT_NAMES,
  TEAM_RPC_METHODS,
  TEAM_SURFACE_IDS,
  teamBootstrapSchema,
  teamEventSchemas,
  teamMemberSchema,
  teamBotViewSchema,
  teamRpcMethodSchemas,
  teamResolutionViewSchema,
  teamSettingsSchema,
  teamSurfaceIdSchema,
  teamUsageSummarySchema,
  teamVisibilityModeSchema,
  rpcEventSchemas,
  rpcMethodSchemas,
} from '../../src/index.js';

/**
 * 62-team-server T3：团队契约冻结测试 —— README「固定契约」的 shared 团队节。
 * 名字逐字一致（方法 / 事件 / surfaces）；与个人版 RPC 面零交集；strictObject。
 */

/** Compile-time probe: AppMethodName must be a literal union assignable to RpcMethodName. */
const APP_METHOD_NAMES_ARE_LITERAL: AppMethodName extends RpcMethodName
  ? 'team.bootstrap' extends AppMethodName
    ? true
    : never
  : never = true;
void APP_METHOD_NAMES_ARE_LITERAL;

const METHOD_COUNT = 55; // README 固定契约清单逐项枚举（P0×5 + P1×6 + 好友层×7+拉黑×2 + P2×5）+ T7 名册读口 roster + 成员自助资料 updateSelf（2026-11 web 个人资料）+ 成员侧 Bot 面×8（B 方案 member-bots B1）+ 模板导入 templateImport（2026-11「+」菜单重构）+ 目录卡作答 answerSetupPath（2026-11 工作路径重构）+ 成员资料 profile / 备注列表 annotations / 私有备注 annotate（2026-11 dm 右栏）+ 跨实例委派×6（正向 3 + 反向 3）+ 成员侧 Bot 分组 / 负责人×8（2026-12）；名字不得再改动。
const EXPECTED_METHODS = [
  'team.bootstrap',
  'team.members.list',
  'team.members.profile',
  'team.members.annotations',
  'team.members.annotate',
  'team.dm.open',
  'team.projects.addMembers',
  'team.projects.removeMember',
  'team.projects.roster',
  'team.presence.setAway',
  'team.profile.push',
  'team.projects.transferLead',
  'team.settings.get',
  'team.settings.update',
  'team.usage.mine',
  'team.member.updateSelf',
  'team.members.search',
  'team.friends.request',
  'team.friends.accept',
  'team.friends.decline',
  'team.friends.cancel',
  'team.friends.remove',
  'team.friends.block',
  'team.friends.unblock',
  'team.friends.list',
  'team.memory.share',
  'team.resolutions.list',
  'team.resolutions.approve',
  'team.resolutions.revoke',
  'team.resolutions.withdraw',
  'team.bots.create',
  'team.bots.update',
  'team.bots.delete',
  'team.bots.transfer',
  'team.bots.list',
  'team.bots.workdirOptions',
  'team.bots.workdirMkdir',
  'team.bots.modelOptions',
  'team.bots.templateImport',
  // 2026-11 工作路径重构：成员面访谈目录卡作答（key 经选项集解析，真实路径不出服务端）。
  'team.bots.answerSetupPath',
  // 跨实例委派（本地 Bot ↔ 团队服务器 Bot）：正向 3 个 + 反向 3 个。
  'team.bots.remoteDelegate',
  'team.bots.remoteDelegateStatus',
  'team.bots.remoteDelegateCancel',
  'team.bots.localBots.report',
  'team.bots.localDelegations.pending',
  'team.bots.localDelegations.report',
  // 跨实例自由对话（双向 message_bot）：本地 Bot → 团队 Bot 的成员 RPC。
  'team.bots.remoteMessage',
  // 成员侧 Bot 分组 + 分组负责人（2026-12）。
  'team.bots.groups.list',
  'team.bots.groups.create',
  'team.bots.groups.rename',
  'team.bots.groups.delete',
  'team.bots.groups.move',
  'team.bots.groups.assign',
  'team.bots.groups.setLeader',
  'team.bots.groupOf',
];

const MBR = 'mbr_01ARZ3NDEKTSV4RRFFQ69G5FAV';
const MBR2 = 'mbr_01ARZ3NDEKTSV4RRFFQ69G5FBS';

function member(overrides: Record<string, unknown> = {}) {
  return { id: MBR, displayName: '阿李', state: 'online', ...overrides };
}

describe('team rpc method registry', () => {
  it('freezes the fixed contract method names verbatim', () => {
    expect([...TEAM_RPC_METHODS]).toEqual(EXPECTED_METHODS);
    expect(TEAM_RPC_METHODS.length).toBe(METHOD_COUNT);
    expect(Object.keys(teamRpcMethodSchemas).length).toBe(METHOD_COUNT);
    for (const name of EXPECTED_METHODS) {
      const io = teamRpcMethodSchemas[name as keyof typeof teamRpcMethodSchemas];
      expect(io, name).toBeDefined();
      expect(io.input, `${name}.input`).toBeDefined();
      expect(io.output, `${name}.output`).toBeDefined();
    }
  });

  it('team methods never overlap the personal-edition app surface', () => {
    const app = new Set<string>(APP_RPC_METHODS);
    for (const name of TEAM_RPC_METHODS) expect(app.has(name), name).toBe(false);
    // `APP_METHODS` remains the complete port-A surface (as const export, T3).
    expect(APP_METHODS.length).toBe(APP_RPC_METHODS.length);
    expect(APP_METHODS).toContain('messages.send');
    expect(APP_METHODS).not.toContain('team.bootstrap');
    for (const name of APP_METHODS)
      expect(rpcMethodSchemas[name as keyof typeof rpcMethodSchemas]).toBeDefined();
  });

  it('every platform.* schema is registered in PLATFORM_RPC_METHODS', () => {
    const platform = new Set<string>(PLATFORM_RPC_METHODS);
    for (const name of Object.keys(rpcMethodSchemas)) {
      if (name.startsWith('platform.')) expect(platform.has(name), name).toBe(true);
    }
  });

  it('strict inputs reject unknown fields (samples)', () => {
    expect(
      teamRpcMethodSchemas['team.settings.update'].input.safeParse({
        settings: { quietHours: { enabled: true, startMinute: 0, endMinute: 480 } },
        sneaky: 1,
      }).success,
    ).toBe(false);
    expect(
      teamRpcMethodSchemas['team.dm.open'].input.safeParse({ targetMemberId: MBR2, extra: true })
        .success,
    ).toBe(false);
    expect(
      teamRpcMethodSchemas['team.resolutions.approve'].input.safeParse({
        resolutionId: 'res_01ARZ3NDEKTSV4RRFFQ69G5FAV',
        version: 2,
      }).success,
    ).toBe(true);
  });

  it('T6 P1 shapes: setAway extension, profile.push counts, usage range', () => {
    // setAway 扩展（62.06 §2 薄契约）：note / avatar 可选，avatar 只带 botName。
    expect(
      teamRpcMethodSchemas['team.presence.setAway'].input.safeParse({
        away: true,
        note: '下午回',
        avatar: { botName: '管家' },
      }).success,
    ).toBe(true);
    expect(
      teamRpcMethodSchemas['team.presence.setAway'].input.safeParse({
        away: true,
        avatar: { botName: '管家', botId: 'bot_x' },
      }).success,
    ).toBe(false);
    expect(
      teamRpcMethodSchemas['team.presence.setAway'].input.safeParse({ away: false }).success,
    ).toBe(true);

    // profile.push 返回 {added, skipped}（T6 实现口径）。
    const pushed = teamRpcMethodSchemas['team.profile.push'].output.parse({
      added: 3,
      skipped: 1,
    });
    expect(pushed).toEqual({ added: 3, skipped: 1 });
    expect(teamRpcMethodSchemas['team.profile.push'].output.safeParse({ ok: true }).success).toBe(
      false,
    );
    // 整份画像一次上行：上限必须覆盖真实画像（2026-12 生产报告 178 条 > 旧上限 100）。
    expect(PROFILE_PUSH_MAX_ITEMS).toBeGreaterThan(100);
    const bulk = (count: number) => ({
      items: Array.from({ length: count }, (_, index) => ({
        category: 'work',
        content: `profile item ${index}`,
      })),
    });
    expect(
      teamRpcMethodSchemas['team.profile.push'].input.safeParse(bulk(PROFILE_PUSH_MAX_ITEMS))
        .success,
    ).toBe(true);
    expect(
      teamRpcMethodSchemas['team.profile.push'].input.safeParse(bulk(PROFILE_PUSH_MAX_ITEMS + 1))
        .success,
    ).toBe(false);

    // usage.mine 可选 range（UTC ms 闭开区间）。
    expect(
      teamRpcMethodSchemas['team.usage.mine'].input.safeParse({
        range: { from: 1736870400000, to: 1736956800000 },
      }).success,
    ).toBe(true);
    expect(teamRpcMethodSchemas['team.usage.mine'].input.safeParse({}).success).toBe(true);
    expect(
      teamRpcMethodSchemas['team.usage.mine'].input.safeParse({
        range: { from: 2, to: 1 },
      }).success,
    ).toBe(false);
  });

  it('member.updateSelf shape: displayName / avatar optional, avatar nullable (2026-11 web profile)', () => {
    const input = teamRpcMethodSchemas['team.member.updateSelf'].input;
    expect(input.safeParse({ displayName: '沈知微' }).success).toBe(true);
    expect(input.safeParse({ avatar: 'data:image/png;base64,AAAA' }).success).toBe(true);
    expect(input.safeParse({ avatar: null }).success).toBe(true);
    // 两者都缺省 = 无变更 → 服务端拒，schema 层先按合法透传。
    expect(input.safeParse({}).success).toBe(true);
    // strict：未知字段拒绝；越界（>120 名 / >200k 头像）拒绝。
    expect(input.safeParse({ displayName: '阿李', sneaky: 1 }).success).toBe(false);
    expect(input.safeParse({ displayName: ''.padStart(121, '字') }).success).toBe(false);
    expect(input.safeParse({ avatar: 'x'.repeat(200_001) }).success).toBe(false);
    // 输出是成员卡。
    expect(
      teamRpcMethodSchemas['team.member.updateSelf'].output.safeParse({ member: member() }).success,
    ).toBe(true);
  });

  it('members.profile / annotate shape: 安全资料 + 调用者私有备注（2026-11 dm 右栏）', () => {
    const profile = teamRpcMethodSchemas['team.members.profile'];
    expect(profile.input.safeParse({ memberId: MBR2 }).success).toBe(true);
    expect(profile.input.safeParse({ memberId: MBR2, extra: true }).success).toBe(false);
    const profileView = {
      member: member({ username: 'bob' }),
      joinedAt: 1_700_000_000_000,
      friendshipSince: null,
      annotation: {
        alias: '老鲍',
        mobile: '13800000000',
        tags: ['设计'],
        remark: '每周同步',
        avatar: null,
        photo: null,
        hasPhoto: false,
        updatedAt: 1_700_000_000_001,
      },
    };
    expect(profile.output.safeParse(profileView).success).toBe(true);
    expect(
      profile.output.safeParse({
        ...profileView,
        annotation: { ...profileView.annotation, sneaky: 1 },
      }).success,
    ).toBe(false);
    expect(profile.output.safeParse({ ...profileView, joinedAt: 'yesterday' }).success).toBe(false);

    const annotate = teamRpcMethodSchemas['team.members.annotate'];
    expect(
      annotate.input.safeParse({ memberId: MBR2, annotation: { alias: '老鲍', photo: null } })
        .success,
    ).toBe(true);
    // 空补丁合法（服务端原样返回当前备注）；未知字段 / 超限字段拒绝。
    expect(annotate.input.safeParse({ memberId: MBR2, annotation: {} }).success).toBe(true);
    expect(
      annotate.input.safeParse({ memberId: MBR2, annotation: { alias: 'x'.repeat(51) } }).success,
    ).toBe(false);
    expect(
      annotate.input.safeParse({
        memberId: MBR2,
        annotation: { tags: Array.from({ length: 21 }, (_, i) => `t${i}`) },
      }).success,
    ).toBe(false);
    expect(annotate.input.safeParse({ memberId: MBR2, annotation: { sneaky: 1 } }).success).toBe(
      false,
    );
    // 替代头像随批量 annotations 下发，单独用更小的 48k 上限。
    expect(
      annotate.input.safeParse({
        memberId: MBR2,
        annotation: { avatar: `data:image/png;base64,${'A'.repeat(48_000)}` },
      }).success,
    ).toBe(false);
    expect(annotate.output.safeParse({ annotation: profileView.annotation }).success).toBe(true);

    const list = teamRpcMethodSchemas['team.members.annotations'];
    expect(list.input.safeParse({}).success).toBe(true);
    expect(
      list.output.safeParse({
        annotations: [{ memberId: MBR2, annotation: profileView.annotation }],
      }).success,
    ).toBe(true);
    expect(list.output.safeParse({ annotations: [{ memberId: MBR2 }] }).success).toBe(false);
  });

  it('T7 roster shape: card + role, strict, leadMemberId nullable', () => {
    // 输入：只收 conversationId（strict）。
    expect(
      teamRpcMethodSchemas['team.projects.roster'].input.safeParse({
        conversationId: 'cnv_proj',
      }).success,
    ).toBe(true);
    expect(
      teamRpcMethodSchemas['team.projects.roster'].input.safeParse({
        conversationId: 'cnv_proj',
        memberIds: [MBR],
      }).success,
    ).toBe(false);

    // 输出：成员卡（team.members.list 同形）+ role；leadMemberId 可空；多余字段拒。
    const roster = teamRpcMethodSchemas['team.projects.roster'].output.parse({
      members: [
        { id: MBR, displayName: '阿李', state: 'online', role: 'lead' },
        {
          id: MBR2,
          displayName: 'Bob',
          avatar: null,
          state: 'away',
          role: 'member',
          avatarBotName: '管家',
        },
      ],
      leadMemberId: MBR,
    });
    expect(roster.members[0]).toMatchObject({ id: MBR, role: 'lead' });
    expect(roster.members[1]).toMatchObject({ id: MBR2, role: 'member', avatarBotName: '管家' });
    expect(
      teamRpcMethodSchemas['team.projects.roster'].output.safeParse({
        members: [{ id: MBR, displayName: '阿李', state: 'online', role: 'owner' }],
        leadMemberId: null,
      }).success,
    ).toBe(false);
    expect(
      teamRpcMethodSchemas['team.projects.roster'].output.safeParse({
        members: [],
        leadMemberId: null,
        callerEnrolled: true,
      }).success,
    ).toBe(false);
    expect(
      teamRpcMethodSchemas['team.projects.roster'].output.safeParse({
        members: [{ id: MBR, displayName: '阿李', state: 'online', role: 'member' }],
        leadMemberId: null,
      }).success,
    ).toBe(true);
  });
});

describe('team event registry', () => {
  it('freezes the fixed event names and never collides with core events', () => {
    expect([...TEAM_EVENT_NAMES]).toEqual([
      'member.presenceChanged',
      'member.updated',
      'member.disabled',
      'team.avatarRevoked',
      'friend.requested',
      'friend.accepted',
      'friend.declined',
      'friend.removed',
      'friend.blocked',
      'friend.unblocked',
      'team.remoteDelegation',
      'team.localDelegation',
      'team.localMessage',
      'team.bots.groupsChanged',
    ]);
    const core = new Set<string>(Object.keys(rpcEventSchemas));
    for (const name of TEAM_EVENT_NAMES) expect(core.has(name), name).toBe(false);
  });

  it('event payloads are strict (samples)', () => {
    const presence = teamEventSchemas['member.presenceChanged'].parse({
      memberId: MBR,
      state: 'away',
      lastSeenAt: 1736937000000,
    });
    expect(presence.state).toBe('away');
    expect(
      teamEventSchemas['member.presenceChanged'].safeParse({ memberId: MBR, state: 'busy' })
        .success,
    ).toBe(false);
    expect(
      teamEventSchemas['member.disabled'].safeParse({ memberId: MBR, reason: 'x' }).success,
    ).toBe(false);
    expect(
      teamEventSchemas['team.avatarRevoked'].safeParse({ memberId: MBR, botId: 'bot_x' }).success,
    ).toBe(true);
    // T6：presenceChanged 增 avatar / note（可选，仅离开态出现）。
    const awayWithAvatar = teamEventSchemas['member.presenceChanged'].parse({
      memberId: MBR,
      state: 'away',
      avatar: { botName: '管家' },
      note: '下午回',
    });
    expect(awayWithAvatar.avatar).toEqual({ botName: '管家' });
    expect(
      teamEventSchemas['member.presenceChanged'].safeParse({
        memberId: MBR,
        state: 'away',
        avatar: { botName: '管家', extra: 1 },
      }).success,
    ).toBe(false);
  });
});

describe('team domain schemas', () => {
  it('bootstrap accepts the full payload and rejects unknown fields', () => {
    const bootstrap = teamBootstrapSchema.parse({
      member: member({ avatar: null, lastSeenAt: 1736937000000 }),
      server: { name: 'KepCup 团队服务器', version: '0.1.0' },
      surfaces: { hidden: ['unattended', 'open-external', 'workdir-pick'] },
      conversations: [
        {
          id: 'conv_1',
          type: 'dm',
          title: null,
          directBotId: null,
          workdirId: null,
          readOnly: false,
          summary: null,
          summaryUptoSeq: 0,
          lastSeq: 0,
          lastReadSeq: 0,
          lastMessageAt: null,
          createdAt: 1,
          peerPrincipalIds: [MBR, MBR2],
        },
      ],
      permissionCeiling: 'auto',
    });
    expect(bootstrap.member.state).toBe('online');
    expect(bootstrap.surfaces.hidden).toEqual(['unattended', 'open-external', 'workdir-pick']);
    expect(
      teamBootstrapSchema.safeParse({
        member: member(),
        server: { name: 's', version: 'v' },
        surfaces: { hidden: [] },
        conversations: [],
        permissionCeiling: 'auto',
        extra: 1,
      }).success,
    ).toBe(false);
    // Ceiling is a PermissionMode enum, not a free string.
    expect(
      teamBootstrapSchema.safeParse({
        member: member(),
        server: { name: 's', version: 'v' },
        surfaces: { hidden: [] },
        conversations: [],
        permissionCeiling: 'unlimited',
      }).success,
    ).toBe(false);
  });

  it('members, visibility and surfaces keep their fixed shapes', () => {
    expect(teamMemberSchema.safeParse(member({ ghost: true })).success).toBe(false);
    expect(teamMemberSchema.parse(member({ state: 'offline' })).state).toBe('offline');
    expect(teamVisibilityModeSchema.safeParse('open').success).toBe(false);
    expect(teamVisibilityModeSchema.safeParse('restricted').success).toBe(true);
    // Surface domain = SettingsSectionId ∪ EndpointCapabilityId ∪ team-only ids.
    for (const id of TEAM_SURFACE_IDS) expect(teamSurfaceIdSchema.safeParse(id).success).toBe(true);
    expect(teamSurfaceIdSchema.safeParse('not-a-surface').success).toBe(false);
    const ids = new Set<string>(TEAM_SURFACE_IDS);
    expect(ids.size).toBe(TEAM_SURFACE_IDS.length); // sync mistakes surface as duplicates
    expect(ids.has('computer-use')).toBe(true); // in both source unions, listed once
    expect(ids.has('extension-center')).toBe(true);
    expect(ids.has('diagnostics')).toBe(true);
    expect(ids.has('local-file-dialog')).toBe(true);
  });

  it('P1 member-domain settings and usage keep minimal strict shapes', () => {
    const settings = teamSettingsSchema.parse({
      quietHours: { enabled: true, startMinute: 1320, endMinute: 480 },
    });
    expect(settings.quietHours?.endMinute).toBe(480);
    expect(teamSettingsSchema.safeParse({ quietHours: { enabled: true, start: 1 } }).success).toBe(
      false,
    );
    const usage = teamUsageSummarySchema.parse({
      directTotal: 1.25,
      byDay: [{ dayStart: 1736870400000, total: 0.5 }],
      byBot: [{ botId: 'bot_01ARZ3NDEKTSV4RRFFQ69G5FAV', total: 0.75 }],
    });
    expect(usage.directTotal).toBe(1.25);
    expect(teamUsageSummarySchema.safeParse({ directTotal: 'x' }).success).toBe(false);
  });

  // --- T9（决议卡 / 用量全口径）：只增用例 -------------------------------------

  it('T9 resolution view: strict state enum, snapshot signature details, body', () => {
    const view = {
      id: 'res_01ARZ3NDEKTSV4RRFFQ69G5FAV',
      conversationId: 'cnv_proj',
      issuedByBotId: 'bot_01ARZ3NDEKTSV4RRFFQ69G5FAV',
      state: 'open',
      title: '发布 v2',
      body: '目标：…\n范围：…\n执行要点：…',
      version: 2,
      myApprovalVersion: null,
      snapshot: [
        { memberId: MBR, name: '阿李', approvedVersion: 1 },
        { memberId: MBR2, name: 'Bob', approvedVersion: null },
      ],
      createdAt: 1736870400000,
      updatedAt: 1736870500000,
      cardMessageId: 'msg_01ARZ3NDEKTSV4RRFFQ69G5FAV',
    };
    const parsed = teamResolutionViewSchema.parse(view);
    expect(parsed.state).toBe('open');
    expect(parsed.snapshot[0]).toMatchObject({ memberId: MBR, approvedVersion: 1 });
    // state 枚举收死：其它值拒绝。
    expect(teamResolutionViewSchema.safeParse({ ...view, state: 'closed' }).success).toBe(false);
    // 快照结构 strict：多余字段 / 错型拒绝。
    expect(
      teamResolutionViewSchema.safeParse({
        ...view,
        snapshot: [{ memberId: MBR, name: '阿李', approvedVersion: 'v1' }],
      }).success,
    ).toBe(false);
    expect(
      teamResolutionViewSchema.safeParse({
        ...view,
        snapshot: [{ memberId: MBR, name: '阿李', approvedVersion: null, note: 'x' }],
      }).success,
    ).toBe(false);
    // body / version 必填（签署绑定版本的前提）。
    const { body: _body, ...withoutBody } = view;
    void _body;
    expect(teamResolutionViewSchema.safeParse(withoutBody).success).toBe(false);
    // 可选尾随字段：passed / withdrawn / supersedes 展示位。
    expect(
      teamResolutionViewSchema.safeParse({
        ...view,
        state: 'passed',
        passedAt: 1736870600000,
        myApprovalVersion: 2,
        snapshot: [{ memberId: MBR, name: '阿李', approvedVersion: 2 }],
      }).success,
    ).toBe(true);
    expect(
      teamResolutionViewSchema.safeParse({
        ...view,
        state: 'withdrawn',
        withdrawnAt: 1736870600000,
        withdrawnBy: MBR,
        supersedesResolutionId: null,
      }).success,
    ).toBe(true);
  });

  it('T9 resolutions io: withdraw carries optional reason; approve output is the view', () => {
    expect(
      teamRpcMethodSchemas['team.resolutions.withdraw'].input.safeParse({
        resolutionId: 'res_01ARZ3NDEKTSV4RRFFQ69G5FAV',
        reason: '方向变了',
      }).success,
    ).toBe(true);
    expect(
      teamRpcMethodSchemas['team.resolutions.withdraw'].input.safeParse({
        resolutionId: 'res_01ARZ3NDEKTSV4RRFFQ69G5FAV',
      }).success,
    ).toBe(true);
    expect(
      teamRpcMethodSchemas['team.resolutions.withdraw'].input.safeParse({
        resolutionId: 'res_01ARZ3NDEKTSV4RRFFQ69G5FAV',
        reason: 'x'.repeat(501),
      }).success,
    ).toBe(false);
    // list 出参带快照签署明细；圈外无关字段拒。
    expect(
      teamRpcMethodSchemas['team.resolutions.list'].output.safeParse({
        resolutions: [
          {
            id: 'res_01ARZ3NDEKTSV4RRFFQ69G5FAV',
            conversationId: 'cnv_proj',
            issuedByBotId: 'bot_01ARZ3NDEKTSV4RRFFQ69G5FAV',
            state: 'open',
            title: 't',
            body: 'b',
            version: 1,
            myApprovalVersion: null,
            snapshot: [{ memberId: MBR, name: '阿李', approvedVersion: null }],
            createdAt: 1,
          },
        ],
      }).success,
    ).toBe(true);
    expect(
      teamRpcMethodSchemas['team.resolutions.approve'].output.safeParse({
        id: 'res_01ARZ3NDEKTSV4RRFFQ69G5FAV',
        conversationId: 'cnv_proj',
        issuedByBotId: 'bot_01ARZ3NDEKTSV4RRFFQ69G5FAV',
        state: 'passed',
        title: 't',
        body: 'b',
        version: 1,
        myApprovalVersion: 1,
        snapshot: [],
        createdAt: 1,
      }).success,
    ).toBe(true);
  });

  it('T9 usage.mine summary: full attribution fields are additive and strict', () => {
    const full = teamUsageSummarySchema.parse({
      directTotal: 1.25,
      byDay: [{ dayStart: 1736870400000, total: 2.5 }],
      byBot: [{ botId: 'bot_01ARZ3NDEKTSV4RRFFQ69G5FAV', total: 2.5 }],
      projectShareTotal: 0.5,
      otherTotal: 0.25,
      platformTotal: 3,
    });
    expect(full.projectShareTotal).toBe(0.5);
    expect(full.platformTotal).toBe(3);
    // 旧 shape（无新增字段）仍合法（additive）。
    expect(teamUsageSummarySchema.safeParse({ directTotal: 1.25, byBot: [] }).success).toBe(true);
    expect(teamUsageSummarySchema.safeParse({ directTotal: 1, unknown: 1 }).success).toBe(false);
  });
});

// --- B 方案 member-bots（B1）：成员侧 Bot 面契约 --------------------------------

describe('member bots plane (B 方案 B1)', () => {
  // 2026-11 工作路径重构：视图带 opaque key + 展示名（服务器真实路径不出服务端）。
  const botView = {
    id: 'bot_01ARZ3NDEKTSV4RRFFQ69G5FAV',
    name: '阿贝',
    mode: 'private',
    ownerMemberId: MBR,
    canEdit: true,
    canDelete: true,
    workdirKey: 'member:research',
    workdirName: 'research',
    setupState: 'ready',
  };

  it('bot view: strict card, three-way mode, two-state setupState', () => {
    const view = teamBotViewSchema.parse(botView);
    expect(view.mode).toBe('private');
    expect(view.canEdit).toBe(true);
    // 三档 mode（含管理员共享 restricted）；setupState 只有 interviewing/ready。
    expect(teamBotViewSchema.safeParse({ ...botView, mode: 'internal' }).success).toBe(false);
    expect(teamBotViewSchema.safeParse({ ...botView, setupState: 'paused' }).success).toBe(false);
    // 最小卡：仅必填字段成立；多余字段拒（strict）。
    const minimal = teamBotViewSchema.parse({
      id: 'bot_1',
      name: 'B',
      mode: 'public',
      canEdit: false,
      canDelete: false,
    });
    expect(minimal.setupState).toBeUndefined();
    expect(teamBotViewSchema.safeParse({ ...botView, sneaky: 1 }).success).toBe(false);
  });

  it('create io: mode closed enum, interview defaults true, profile seed reuses botProfile sub-schemas', () => {
    const create = teamRpcMethodSchemas['team.bots.create'];
    expect(create.input.parse({ mode: 'private' })).toEqual({ mode: 'private', interview: true });
    // mode 只收 private/public（restricted 是管理员档，成员不可建）。
    expect(create.input.safeParse({ mode: 'restricted' }).success).toBe(false);
    expect(
      create.input.safeParse({
        mode: 'public',
        name: '客服',
        workdirKey: 'admin:wrt_shared',
        profile: { identity: { name: '客服' }, runtime: { model: 'gpt-4o' } },
      }).success,
    ).toBe(true);
    // name ≤120；profile 是 teamBotPatch 的 profile 部分（不含 workdirKey）且外壳 strict。
    expect(create.input.safeParse({ mode: 'private', name: 'x'.repeat(121) }).success).toBe(false);
    expect(
      create.input.safeParse({ mode: 'private', profile: { workdirKey: 'admin:x' } }).success,
    ).toBe(false);
    expect(create.input.safeParse({ mode: 'private', sneaky: 1 }).success).toBe(false);
    // 输出统一 { bot: teamBotView }。
    expect(create.output.safeParse({ bot: botView }).success).toBe(true);
  });

  it('update / delete / transfer io: patch strict with workdirKey, deleted literal true', () => {
    const update = teamRpcMethodSchemas['team.bots.update'];
    expect(
      update.input.safeParse({
        botId: 'bot_1',
        patch: { persona: { personality: '耐心' }, workdirKey: 'member:research' },
      }).success,
    ).toBe(true);
    expect(update.input.safeParse({ botId: 'bot_1', patch: { sneaky: 1 } }).success).toBe(false);
    const deleted = teamRpcMethodSchemas['team.bots.delete'].output.parse({ deleted: true });
    expect(deleted).toEqual({ deleted: true });
    expect(
      teamRpcMethodSchemas['team.bots.delete'].output.safeParse({ deleted: false }).success,
    ).toBe(false);
    expect(
      teamRpcMethodSchemas['team.bots.transfer'].input.safeParse({
        botId: 'bot_1',
        toMemberId: MBR2,
      }).success,
    ).toBe(true);
    expect(
      teamRpcMethodSchemas['team.bots.transfer'].output.safeParse({ bot: botView }).success,
    ).toBe(true);
  });

  it('workdir / model options and mkdir (2026-11 key 模型): source two-way, parentKey, name ≤80', () => {
    const options = teamRpcMethodSchemas['team.bots.workdirOptions'];
    expect(options.input.parse({})).toEqual({});
    expect(
      options.output.safeParse({
        options: [
          { key: 'admin:wrt_1', name: '共享根', source: 'admin' },
          { key: 'member:w1', name: 'w1', source: 'member', parentKey: 'member:' },
        ],
      }).success,
    ).toBe(true);
    // 服务器路径绝不出现在选项里（key 是 opaque；带 path 的载荷一律拒）。
    expect(
      options.output.safeParse({
        options: [{ key: 'member:w1', name: 'w1', source: 'member', path: '/srv/x' }],
      }).success,
    ).toBe(false);
    expect(
      options.output.safeParse({ options: [{ key: 'member:p', name: 'p', source: 'system' }] })
        .success,
    ).toBe(false);
    const mkdir = teamRpcMethodSchemas['team.bots.workdirMkdir'];
    expect(mkdir.input.safeParse({ name: '新目录' }).success).toBe(true);
    expect(mkdir.input.safeParse({ name: 'x'.repeat(81) }).success).toBe(false);
    expect(mkdir.input.safeParse({ name: 'n', parentKey: 'member:w1', extra: 1 }).success).toBe(
      false,
    );
    // 输出 = 新目录的 opaque 选项（不再是服务器路径）。
    expect(
      mkdir.output.safeParse({
        option: { key: 'member:w1/n', name: 'n', source: 'member', parentKey: 'member:w1' },
      }).success,
    ).toBe(true);
    expect(mkdir.output.safeParse({ path: '/srv/x/n' }).success).toBe(false);
    // answerSetupPath（2026-11）：key 上行、okOutput 下行。
    const answer = teamRpcMethodSchemas['team.bots.answerSetupPath'];
    expect(answer.input.safeParse({ conversationId: 'conv_1', key: 'member:w1' }).success).toBe(
      true,
    );
    expect(
      answer.input.safeParse({ conversationId: 'conv_1', key: 'member:w1', sneaky: 1 }).success,
    ).toBe(false);
    expect(answer.output.parse({ ok: true })).toEqual({ ok: true });
    const models = teamRpcMethodSchemas['team.bots.modelOptions'];
    expect(models.input.parse({})).toEqual({});
    expect(models.output.safeParse({ models: [{ id: 'gpt-4o', label: 'GPT-4o' }] }).success).toBe(
      true,
    );
    expect(models.output.safeParse({ models: [{ id: 'gpt-4o' }] }).success).toBe(false);
    // 2026-12 additive：任务执行引擎选项 + 服务端默认引擎（'' = 内置）；缺省仍合法。
    expect(
      models.output.safeParse({
        models: [{ id: 'gpt-4o', label: 'GPT-4o' }],
        taskEngines: [
          { id: 'claude', name: 'Claude Code', status: 'ready', defaultModel: 'sonnet' },
          { id: 'codex', name: 'Codex', status: 'needs_auth' },
        ],
        defaultTaskEngine: '',
      }).success,
    ).toBe(true);
    expect(
      models.output.safeParse({
        models: [],
        taskEngines: [{ id: 'claude', name: 'Claude Code', status: 'ready', apiKey: 'leak' }],
      }).success,
    ).toBe(false);
  });

  it('templateImport io: template obeys botTemplateSchema, mode closed enum, output carries skill results', () => {
    const io = teamRpcMethodSchemas['team.bots.templateImport'];
    const template = {
      format: BOT_TEMPLATE_FORMAT,
      version: BOT_TEMPLATE_VERSION,
      exportedAt: 1_000_000,
      profile: {
        identity: { name: '模板Bot', bio: '来自模板' },
        persona: { personality: '耐心', tone: '', style: '', values: '', sample_dialogues: '' },
        role: { expertise: '排版', responsibilities: '' },
        boundaries: [],
        runtime: {
          model: '',
          light_model: '',
          network_policy: 'open',
          network_allowlist: [],
          mcp_server_ids: [],
          app_connection_ids: [],
          browser_profile: '',
          message_transport: '',
          inkcop_agent_keys: [],
          agent: { id: '', model: '', effort: '', permission: 'workspace', capabilities: null },
        },
        behavior: { proactive: true, quiet_hours: null, max_proactive_per_day: null },
      },
      skills: { authored: [], imported: [] },
    };
    // botProfileSchema 会补齐缺省字段（background_model 等），断言关键字段而非全量相等。
    const parsed = io.input.parse({ mode: 'private', template });
    expect(parsed.mode).toBe('private');
    expect(parsed.template.profile.identity.name).toBe('模板Bot');
    // mode 只收 private/public；外壳 strict；模板必须通过 botTemplateSchema。
    expect(io.input.safeParse({ mode: 'restricted', template }).success).toBe(false);
    expect(io.input.safeParse({ mode: 'private', template, sneaky: 1 }).success).toBe(false);
    expect(
      io.input.safeParse({ mode: 'private', template: { ...template, version: 99 } }).success,
    ).toBe(false);
    expect(
      io.input.safeParse({
        mode: 'private',
        template: { ...template, profile: { identity: { name: '' } } },
      }).success,
    ).toBe(false);
    // 输出：bot 视图 + 技能安装结果三件套（failed / skipped 明细）。
    expect(
      io.output.safeParse({
        bot: botView,
        installedSkills: [{ name: 'weekly-report', status: 'active' }],
        failedSkills: [{ name: 'broken', reason: 'SKILL.md 缺失' }],
        skippedImportedSkills: [{ name: 'deploy', sourceUrl: null }],
      }).success,
    ).toBe(true);
    expect(io.output.safeParse({ bot: botView }).success).toBe(false);
  });

  it('bot groups io: list/create/rename/delete/move/assign/setLeader/groupOf strict shapes', () => {
    const group = { id: 'bgr_1', name: '研发', position: 1024 };
    const layout = {
      groups: [{ ...group, leaderBotId: 'bot_1' }],
      assignments: { bot_1: 'bgr_1' },
      leaders: { bgr_1: 'bot_1' },
    };
    expect(teamRpcMethodSchemas['team.bots.groups.list'].input.parse({})).toEqual({});
    expect(teamRpcMethodSchemas['team.bots.groups.list'].output.parse({ layout })).toEqual({
      layout,
    });
    expect(
      teamRpcMethodSchemas['team.bots.groups.create'].input.parse({ name: '  研发  ' }),
    ).toEqual({ name: '研发' });
    expect(
      teamRpcMethodSchemas['team.bots.groups.create'].input.safeParse({ name: '   ' }).success,
    ).toBe(false);
    expect(
      teamRpcMethodSchemas['team.bots.groups.create'].input.safeParse({
        name: '组'.repeat(41),
      }).success,
    ).toBe(false);
    expect(
      teamRpcMethodSchemas['team.bots.groups.create'].input.safeParse({ name: 'x', extra: 1 })
        .success,
    ).toBe(false);
    expect(teamRpcMethodSchemas['team.bots.groups.rename'].output.parse({ group })).toEqual({
      group,
    });
    expect(teamRpcMethodSchemas['team.bots.groups.delete'].output.parse({ ok: true })).toEqual({
      ok: true,
    });
    expect(
      teamRpcMethodSchemas['team.bots.groups.move'].input.safeParse({
        groupId: 'bgr_1',
        beforeId: null,
      }).success,
    ).toBe(true);
    expect(
      teamRpcMethodSchemas['team.bots.groups.assign'].input.safeParse({
        botId: 'bot_1',
        groupId: null,
      }).success,
    ).toBe(true);
    expect(teamRpcMethodSchemas['team.bots.groups.assign'].output.parse({ layout })).toEqual({
      layout,
    });
    expect(
      teamRpcMethodSchemas['team.bots.groups.setLeader'].output.safeParse({
        layout,
        replaced: true,
        replacedBotId: 'bot_2',
      }).success,
    ).toBe(true);
    expect(
      teamRpcMethodSchemas['team.bots.groupOf'].output.parse({
        groupId: 'bgr_1',
        groupName: '研发',
      }),
    ).toEqual({ groupId: 'bgr_1', groupName: '研发' });
    expect(teamRpcMethodSchemas['team.bots.groupOf'].output.parse(null)).toBeNull();
    // 私有 Bot id 不能塞进事件载荷（只允许可选 groupId）。
    expect(teamEventSchemas['team.bots.groupsChanged'].parse({})).toEqual({});
    expect(teamEventSchemas['team.bots.groupsChanged'].parse({ groupId: 'bgr_1' })).toEqual({
      groupId: 'bgr_1',
    });
    expect(teamEventSchemas['team.bots.groupsChanged'].safeParse({ botId: 'bot_1' }).success).toBe(
      false,
    );
  });

  it('bootstrap botCapabilities: additive optional block, absent on legacy payloads', () => {
    const base = {
      member: member(),
      server: { name: 's', version: 'v' },
      surfaces: { hidden: [] },
      conversations: [],
      permissionCeiling: 'auto',
    };
    const withCaps = teamBootstrapSchema.parse({
      ...base,
      botCapabilities: { canCreatePublicBot: false, privateBotsUsed: 3, privateBotsLimit: 10 },
    });
    expect(withCaps.botCapabilities?.privateBotsLimit).toBe(10);
    // 旧 payload（无该块）仍合法。
    expect(teamBootstrapSchema.safeParse(base).success).toBe(true);
    // 块内 strict + 类型收死。
    expect(
      teamBootstrapSchema.safeParse({
        ...base,
        botCapabilities: { canCreatePublicBot: true, privateBotsUsed: -1, privateBotsLimit: 10 },
      }).success,
    ).toBe(false);
    expect(
      teamBootstrapSchema.safeParse({
        ...base,
        botCapabilities: { canCreatePublicBot: true, privateBotsUsed: 1, extra: 1 },
      }).success,
    ).toBe(false);
  });
});
