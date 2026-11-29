import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * 通讯录多来源（T7 步骤 3，62.04 §1 双源名册）：
 * - 本机名册（bots.list / conversations.all，既有路径）不变；
 * - 已融合团队来源经 team.bootstrap / team.members.list / bots.list /
 *   conversations.all 填充 teamSources[serverHash]；
 * - id 碰撞隔离：同 id 本机 / 团队会话各归各的名册；
 * - Bot / 成员 / dm 对端按来源解析；断开后切片转「未连接」占位。
 */

const { handlers, state } = vi.hoisted(() => ({
  handlers: new Map<string, (payload: unknown) => void>(),
  state: {
    bots: [] as unknown[],
    conversations: [] as unknown[],
  },
}));

vi.mock('$lib/rpc/client.svelte', () => ({
  core: {
    coreStatus: null,
    connection: 'connected',
    onEvent: (name: string, handler: (payload: unknown) => void) => {
      handlers.set(name, handler);
      return () => handlers.delete(name);
    },
    onConnected: () => () => undefined,
    call: async (method: string) => {
      if (method === 'bots.list') return { bots: state.bots };
      if (method === 'conversations.all' || method === 'conversations.list') {
        return { conversations: state.conversations };
      }
      return { ok: true };
    },
    callTeam: async () => {
      throw new Error('no team context on local source in this file');
    },
  },
}));

// --- 团队端口假实现（birpc 帧：q / s / 事件推送） -------------------------------

class FakePort {
  #listener: ((event: { data: unknown }) => void) | null = null;
  #other: FakePort | null = null;
  connect(other: FakePort): void {
    this.#other = other;
  }
  postMessage(data: unknown): void {
    this.#other?.receive(data);
  }
  receive(data: unknown): void {
    this.#listener?.({ data });
  }
  addEventListener(_type: string, listener: (event: { data: unknown }) => void): void {
    this.#listener = listener;
  }
  removeEventListener(): void {
    this.#listener = null;
  }
  start(): void {}
  close(): void {}
}

function conversationRow(id: string, type: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    type,
    title: type === 'project' ? `项目-${id}` : null,
    directBotId: null,
    workdirId: null,
    readOnly: false,
    summary: null,
    summaryUptoSeq: 0,
    lastSeq: 0,
    lastReadSeq: 0,
    lastMessageAt: null,
    createdAt: 1,
    peerPrincipalIds: type === 'dm' ? ['mbr_self', 'mbr_peer'] : undefined,
    ...overrides,
  };
}

const TEAM = {
  serverHash: 'h1',
  bootstrap: {
    member: { id: 'mbr_self', displayName: '沈知微', state: 'online' },
    server: { name: 'Acme 团队', version: '1.0.0' },
    surfaces: { hidden: [] },
    conversations: [],
    permissionCeiling: 'auto',
  },
  members: {
    members: [
      { id: 'mbr_self', displayName: '沈知微', state: 'online' },
      { id: 'mbr_peer', displayName: '同事乙', state: 'away', avatarBotName: '管家' },
    ],
  },
  bots: {
    bots: [
      {
        id: 'team_bot_1',
        name: '团队 Bot',
        status: 'active',
        avatar: null,
        setupState: null,
        profile: { runtime: { model: '', agent: { id: '' } } },
      },
    ],
  },
  conversations: {
    conversations: [
      // 与本机故意同 id：id 碰撞隔离断言。
      conversationRow('c1', 'project', { title: '团队项目' }),
      conversationRow('dm_1', 'dm'),
    ],
  },
};

const h = vi.hoisted(() => ({
  teamHandlers: {} as Record<string, (input: unknown) => unknown>,
  serverCalls: [] as string[],
}));

let pushTeamEvent: (name: string, payload: unknown) => void = () => undefined;

function attachTeam(): void {
  const clientPort = new FakePort();
  const serverPort = new FakePort();
  clientPort.connect(serverPort);
  serverPort.connect(clientPort);
  serverPort.addEventListener('message', ({ data }) => {
    const frame = data as { m: string; a: unknown[]; t: string; i?: string };
    if (frame.t !== 'q') return;
    h.serverCalls.push(frame.m);
    const handler = h.teamHandlers[frame.m];
    if (frame.i === undefined) return;
    serverPort.postMessage({
      t: 's',
      i: frame.i,
      ...(handler === undefined ? { e: new Error('not found') } : { r: handler(frame.a[0]) }),
    });
  });
  const { connections } = rpcModule;
  connections.attachTeamPort(TEAM.serverHash, clientPort as unknown as MessagePort);
  pushTeamEvent = (name, payload) => {
    serverPort.postMessage({ m: name, a: [payload], t: 'q' });
  };
}

const rpcModule = await import('$lib/rpc/connections.svelte');
const { contacts } = await import('./contacts.svelte');
const { friends } = await import('$lib/features/team/friends.svelte');
const { rememberMemberNames, forgetMemberNames } =
  await import('$lib/features/team/member-name-cache');

beforeEach(() => {
  handlers.clear();
  state.bots = [
    {
      id: 'local_bot_1',
      name: '本机 Bot',
      status: 'active',
      avatar: null,
      setupState: null,
      profile: { runtime: { model: '', agent: { id: '' } } },
    },
  ];
  state.conversations = [conversationRow('c1', 'project', { title: '本机项目' })];
  h.teamHandlers = {
    'team.bootstrap': () => TEAM.bootstrap,
    'team.members.list': () => TEAM.members,
    'bots.list': () => TEAM.bots,
    'conversations.all': () => TEAM.conversations,
    'team.dm.open': () => ({ conversation: conversationRow('dm_1', 'dm') }),
  };
  h.serverCalls = [];
  rpcModule.connections.reset();
  contacts.start();
  // 本机名册随用例自定（模块单例跨用例保留，这里复位）。
  contacts.bots = [];
  contacts.conversations = [];
  // 团队切片与同步名字缓存也显式复位：不依赖上一条用例残留 / connections.reset
  // 的副作用，避免顺序巧合导致的假通过。
  contacts.teamSources = {};
  friends.slices = {};
  forgetMemberNames('team:h1' as const);
});

describe('未融合（休眠）', () => {
  it('teamSources 恒空，本机名册照常', async () => {
    await contacts.refresh();
    expect(Object.keys(contacts.teamSources)).toEqual([]);
    expect(contacts.bots.map((bot) => bot.id)).toEqual(['local_bot_1']);
    expect(contacts.projects.map((project) => project.title)).toEqual(['本机项目']);
  });
});

describe('团队来源接入', () => {
  it('bootstrap + members + bots + conversations 填充切片', async () => {
    attachTeam();
    await vi.waitFor(() => expect(contacts.teamSources.h1).toBeDefined());
    const slice = contacts.teamSources.h1!;
    expect(slice.connected).toBe(true);
    expect(slice.serverName).toBe('Acme 团队');
    expect(slice.self?.id).toBe('mbr_self');
    expect(slice.members.map((member) => member.id)).toEqual(['mbr_self', 'mbr_peer']);
    expect(slice.bots.map((bot) => bot.id)).toEqual(['team_bot_1']);
    expect(slice.conversations.map((conversation) => conversation.id)).toEqual(['c1', 'dm_1']);
    // 本机名册不受团队接入影响（同 id 各归各）。
    expect(contacts.bots.map((bot) => bot.id)).toEqual([]);
    expect(contacts.projects).toEqual([]);
  });

  it('id 碰撞隔离：同 id 的本机 / 团队会话各归各的名册（refresh 后仍成立）', async () => {
    attachTeam();
    await vi.waitFor(() => expect(contacts.teamSources.h1?.conversations.length).toBe(2));
    await contacts.refresh();
    expect(contacts.conversations.map((conversation) => conversation.id)).toEqual(['c1']);
    expect((contacts.conversations[0] as { title: string }).title).toBe('本机项目');
    const teamRow = contacts.teamSources.h1!.conversations.find((row) => row.id === 'c1');
    expect((teamRow as { title: string }).title).toBe('团队项目');
  });

  it('Bot / 成员 / dm 对端按来源解析', async () => {
    attachTeam();
    await vi.waitFor(() => expect(contacts.teamSources.h1?.members.length).toBe(2));
    const source = 'team:h1' as const;
    expect(contacts.botAt(source, 'team_bot_1')?.name).toBe('团队 Bot');
    expect(contacts.botAt(source, 'local_bot_1')).toBeNull();
    expect(contacts.teamMemberById(source, 'mbr_peer')?.state).toBe('away');
    const peer = contacts.dmPeerViewOf(source, ['mbr_self', 'mbr_peer']);
    expect(peer.title).toBe('同事乙');
    expect(peer.state).toBe('away');
    // 离开态提示带分身名（T6 的 presence avatar 字段）。
    expect(peer.awayNote).toContain('管家');
    // 自我会话：标题用「我」的服务端显示名（2026-11 与真人条目同口径）。
    const self = contacts.dmPeerViewOf(source, ['mbr_self']);
    expect(self.peerId).toBeNull();
    expect(self.self).toBe(true);
    expect(self.title).toBe('沈知微');
    expect(peer.self).toBe(false);
  });

  it('名册未结算且无名字缓存：dm 标题 pending；名册到达后一次显示真名', () => {
    const source = 'team:h1' as const;
    const self = { id: 'mbr_self', displayName: '沈知微', state: 'online' as const };
    const peer = { id: 'mbr_peer', displayName: '同事乙', state: 'away' as const };
    const base = {
      serverHash: 'h1',
      serverName: 'Acme 团队',
      connected: true,
      members: [self],
      membersResolved: false,
      bots: [],
      conversations: [],
      self,
    };
    contacts.teamSources = { h1: base };
    const pending = contacts.dmPeerViewOf(source, ['mbr_self', 'mbr_peer']);
    expect(pending.peerId).toBe('mbr_peer');
    // title 只是主体 id 占位（左栏据 pending 渲染骨架，不把 id 当名字上屏）。
    expect(pending.pending).toBe(true);
    expect(pending.title).toBe('mbr_peer');

    contacts.teamSources = {
      h1: { ...base, members: [self, peer], membersResolved: true },
    };
    const resolved = contacts.dmPeerViewOf(source, ['mbr_self', 'mbr_peer']);
    expect(resolved.pending).toBe(false);
    expect(resolved.title).toBe('同事乙');
    contacts.teamSources = {};
  });

  it('名册未到但好友切片已有成员卡：dm 药丸复用好友数据，不另拉服务端', () => {
    const source = 'team:h1' as const;
    const self = { id: 'mbr_self', displayName: '沈知微', state: 'online' as const };
    contacts.teamSources = {
      h1: {
        serverHash: 'h1',
        serverName: 'Acme 团队',
        connected: true,
        members: [self],
        membersResolved: false,
        bots: [],
        conversations: [],
        self,
      },
    };
    friends.slices = {
      h1: {
        serverHash: 'h1',
        connected: true,
        friends: [
          {
            id: 'mbr_peer',
            displayName: 'pfei',
            avatar: 'data:image/png;base64,AVATAR',
            state: 'online',
          },
        ],
        incoming: [],
        outgoing: [],
        blocked: [],
      },
    };
    const view = contacts.dmPeerViewOf(source, ['mbr_self', 'mbr_peer']);
    expect(view.title).toBe('pfei');
    expect(view.avatar).toBe('data:image/png;base64,AVATAR');
    expect(view.state).toBe('online');
    expect(view.pending).toBe(false);
    contacts.teamSources = {};
    friends.slices = {};
  });

  it('名册未结算时先用同步名字缓存：首帧直接显示上次的显示名', () => {
    const source = 'team:h1' as const;
    const self = { id: 'mbr_self', displayName: '沈知微', state: 'online' as const };
    rememberMemberNames(source, [{ id: 'mbr_peer', displayName: '缓存同事乙' }]);
    contacts.teamSources = {
      h1: {
        serverHash: 'h1',
        serverName: 'Acme 团队',
        connected: true,
        members: [self],
        membersResolved: false,
        bots: [],
        conversations: [],
        self,
      },
    };
    const view = contacts.dmPeerViewOf(source, ['mbr_self', 'mbr_peer']);
    expect(view.pending).toBe(false);
    expect(view.title).toBe('缓存同事乙');
    forgetMemberNames(source);
    contacts.teamSources = {};
  });

  it('身份未知时不猜对端：即使有名字缓存也 pending（不把别人的名字当对端）', () => {
    const source = 'team:h1' as const;
    rememberMemberNames(source, [
      { id: 'mbr_self', displayName: '沈知微' },
      { id: 'mbr_peer', displayName: '同事乙' },
    ]);
    contacts.teamSources = {
      h1: {
        serverHash: 'h1',
        serverName: 'Acme 团队',
        connected: true,
        members: [],
        // 还没 bootstrap：self 不知道；连接也没带 memberId。
        membersResolved: false,
        bots: [],
        conversations: [],
        self: null,
      },
    };
    const view = contacts.dmPeerViewOf(source, ['mbr_self', 'mbr_peer']);
    expect(view.pending).toBe(true);
    expect(view.self).toBe(false);
    expect(view.peerId).toBeNull();
    forgetMemberNames(source);
    contacts.teamSources = {};
  });

  it('换账号窗口：切片 self 与连接身份不一致时不猜对端（回退 id，不显示错误名字）', () => {
    const source = 'team:h1' as const;
    const oldSelf = { id: 'mbr_old', displayName: '旧我', state: 'online' as const };
    const newSelf = { id: 'mbr_new', displayName: '新我', state: 'online' as const };
    // SourceConnection.memberId 在接口上是只读的（生产由连接层写），测试里
    // 直接改实例的运行时 setter 模拟「连接身份已切换、切片还是旧的」窗口。
    (rpcModule.connections.get(source) as { memberId: string | null }).memberId = 'mbr_new';
    rememberMemberNames(source, [
      { id: 'mbr_old', displayName: '旧我' },
      { id: 'mbr_new', displayName: '新我' },
    ]);
    contacts.teamSources = {
      h1: {
        serverHash: 'h1',
        serverName: 'Acme 团队',
        connected: true,
        members: [oldSelf, newSelf],
        membersResolved: true,
        bots: [],
        conversations: [],
        // 旧切片还没被新账号的 bootstrap 替换：self = 旧身份。
        self: oldSelf,
      },
    };
    const view = contacts.dmPeerViewOf(source, ['mbr_new', 'mbr_old']);
    // 名册已结算：无法确认对端时回退主体 id（旧行为），但绝不拿缓存里的
    // 错误名字（旧我 / 新我）当对端。
    expect(view.pending).toBe(false);
    expect(view.peerId).toBeNull();
    expect(view.title).toBe('mbr_new');
    forgetMemberNames(source);
    contacts.teamSources = {};
  });

  it('bootstrap 失败：切片结算名册（回退 id），不让左栏永久骨架', async () => {
    h.teamHandlers['team.bootstrap'] = () => {
      throw new Error('FORBIDDEN');
    };
    attachTeam();
    await vi.waitFor(() => expect(contacts.teamSources.h1?.connected).toBe(false));
    expect(contacts.teamSources.h1?.membersResolved).toBe(true);
  });

  it('名册请求失败也结算：回退主体 id（不让左栏骨架无限等待）', async () => {
    attachTeam();
    h.teamHandlers['team.members.list'] = () => {
      throw new Error('unavailable');
    };
    await vi.waitFor(() => expect(contacts.teamSources.h1?.membersResolved).toBe(true));
    const view = contacts.dmPeerViewOf('team:h1' as const, ['mbr_self', 'mbr_peer']);
    expect(view.pending).toBe(false);
    expect(view.title).toBe('mbr_peer');
  });

  it('名册外对端：ensureRosterFresh 节流补拉名册（静默新增成员收敛）', async () => {
    attachTeam();
    await vi.waitFor(() => expect(contacts.teamSources.h1?.membersResolved).toBe(true));
    const before = h.serverCalls.filter((method) => method === 'team.members.list').length;
    contacts.ensureRosterFresh('team:h1' as const, ['mbr_self', 'mbr_new']);
    await vi.waitFor(() =>
      expect(h.serverCalls.filter((method) => method === 'team.members.list').length).toBe(
        before + 1,
      ),
    );
    contacts.ensureRosterFresh('team:h1' as const, ['mbr_self', 'mbr_new']);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.serverCalls.filter((method) => method === 'team.members.list').length).toBe(
      before + 1,
    );
  });

  it('会话出现名册外对端：补拉团队名册（新成员不必等下一次 member.updated）', async () => {
    attachTeam();
    await vi.waitFor(() => expect(contacts.teamSources.h1?.members.length).toBe(2));
    const before = h.serverCalls.filter((method) => method === 'team.members.list').length;
    pushTeamEvent('conversation.updated', {
      conversation: conversationRow('dm_new', 'dm', {
        peerPrincipalIds: ['mbr_self', 'mbr_new'],
      }),
    });
    await vi.waitFor(() =>
      expect(
        h.serverCalls.filter((method) => method === 'team.members.list').length,
      ).toBeGreaterThan(before),
    );
  });

  it('openTeamDm 经团队连接（team.dm.open），返回带来源的引用', async () => {
    attachTeam();
    await vi.waitFor(() => expect(contacts.teamSources.h1?.connected).toBe(true));
    const ref = await contacts.openTeamDm('team:h1', 'mbr_peer');
    expect(ref).toEqual({ source: 'team:h1', id: 'dm_1' });
    expect(h.serverCalls).toContain('team.dm.open');
  });

  it('member.presenceChanged 增量刷新团队名册（经团队端口的事件帧）', async () => {
    attachTeam();
    await vi.waitFor(() => expect(contacts.teamSources.h1?.members.length).toBe(2));
    pushTeamEvent('member.presenceChanged', { memberId: 'mbr_peer', state: 'online' });
    await vi.waitFor(() => {
      const peer = contacts.teamSources.h1?.members.find((member) => member.id === 'mbr_peer');
      expect(peer?.state).toBe('online');
    });
    // 本机名册不受团队 presence 事件影响。
    expect(contacts.members).toEqual([]);
  });

  // 成员 Bot 能力面（member-bots B4 审查期合并校正）：桌面融合来源的
  // team.bootstrap 消费要写 team-bots store——否则桌面端建 Bot 对话框降级
  //（无公共档 / 无配额，必修项实证缺口）。
  it('bootstrap.botCapabilities → team-bots store（桌面融合来源）', async () => {
    const caps = { canCreatePublicBot: true, privateBotsUsed: 2, privateBotsLimit: 10 };
    h.teamHandlers['team.bootstrap'] = () => ({ ...TEAM.bootstrap, botCapabilities: caps });
    attachTeam();
    await vi.waitFor(() => expect(contacts.teamSources.h1?.connected).toBe(true));
    const { botCapabilitiesOf, teamBots } = await import('$lib/features/team/team-bots.svelte');
    expect(botCapabilitiesOf('team:h1')).toEqual(caps);
    // 成员 id 一并写入（myPrivateBotsOf 的 owner 过滤依赖它）。
    expect(teamBots.selfMemberIdOf('team:h1')).toBe('mbr_self');
    teamBots.reset();
  });

  it('旧服务器缺省 botCapabilities → null 降级（不残留 undefined）', async () => {
    attachTeam();
    await vi.waitFor(() => expect(contacts.teamSources.h1?.connected).toBe(true));
    const { botCapabilitiesOf, teamBots } = await import('$lib/features/team/team-bots.svelte');
    expect(botCapabilitiesOf('team:h1')).toBe(null);
    teamBots.reset();
  });
});
