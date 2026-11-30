import { beforeEach, describe, expect, it, vi } from 'vitest';
import { t } from '$lib/i18n';
import {
  cachedLocalViewerId,
  rememberLocalViewerId,
  rememberMemberNames,
} from './member-name-cache';

/**
 * 团队上下文（T5 步骤 2）的休眠与激活状态机：
 * - 非团队上下文（begin 未调用）：active=false、名册空、isTeamHidden 恒 false
 *   （休眠铁律——渲染层行为不变）；
 * - 团队端点：bootstrap 填充成员 / surfaces / 上限，名册经 team.members.list；
 * - member.* 事件驱动增量刷新；会话失效 reset 回休眠。
 *
 * core 单例全 mock（无网络、无 DOM）；bootstrap 载荷按 shared
 * teamBootstrapSchema 组装，schema 由实现侧 parse，形状错误即暴露。
 */

const h = vi.hoisted(() => {
  const teamEventHandlers = new Map<string, Set<(payload: unknown) => void>>();
  const connectedHandlers = new Set<() => void>();
  const calls: Array<{ method: string; input: unknown }> = [];
  const state = { coreConnection: 'connected' as 'connected' | 'connecting' | 'offline' };
  /** 按 method 响应的桩；返回 undefined 表示让调用抛错（服务器拒绝路径）。 */
  let responder: ((method: string, input: unknown) => unknown) | null = null;
  return {
    teamEventHandlers,
    connectedHandlers,
    calls,
    state,
    setResponder(fn: ((method: string, input: unknown) => unknown) | null): void {
      responder = fn;
    },
    respond(method: string, input: unknown): unknown {
      if (responder === null) throw new Error('no responder');
      return responder(method, input);
    },
    emitTeamEvent(name: string, payload: unknown): void {
      for (const handler of teamEventHandlers.get(name) ?? []) handler(payload);
    },
    emitConnected(): void {
      for (const handler of connectedHandlers) handler();
    },
  };
});

vi.mock('$lib/rpc/client.svelte', () => ({
  core: {
    get connection() {
      return h.state.coreConnection;
    },
    onConnected: (handler: () => void) => {
      h.connectedHandlers.add(handler);
      return () => h.connectedHandlers.delete(handler);
    },
    onTeamEvent: (name: string, handler: (payload: unknown) => void) => {
      let set = h.teamEventHandlers.get(name);
      if (!set) {
        set = new Set();
        h.teamEventHandlers.set(name, set);
      }
      set.add(handler);
      return () => set?.delete(handler);
    },
    onEvent: (name: string, handler: (payload: unknown) => void) => {
      let set = h.teamEventHandlers.get(name);
      if (!set) {
        set = new Set();
        h.teamEventHandlers.set(name, set);
      }
      set.add(handler);
      return () => set?.delete(handler);
    },
    call: async (method: string, input?: unknown) => {
      h.calls.push({ method, input });
      return h.respond(method, input);
    },
    callTeam: async function callTeam(method: string, input?: unknown) {
      h.calls.push({ method, input });
      return h.respond(method, input);
    },
  },
}));

const { teamContext } = await import('./team-context.svelte');

const SELF = { id: 'mbr_self', displayName: '甲', state: 'online' } as const;
const PEER = { id: 'mbr_peer', displayName: '乙', state: 'offline', lastSeenAt: 100 } as const;

function bootstrapPayload(hidden: string[] = ['remote', 'extension-center', 'computer-use']) {
  return {
    member: SELF,
    server: { name: 'Acme 团队', version: '1.0.0' },
    surfaces: { hidden },
    conversations: [],
    permissionCeiling: 'auto',
  };
}

function stubBootstrap(hidden?: string[]): void {
  h.setResponder((method) => {
    if (method === 'team.bootstrap') return bootstrapPayload(hidden);
    if (method === 'team.members.list') return { members: [SELF, PEER] };
    throw new Error(`unexpected method ${method}`);
  });
}

beforeEach(() => {
  h.calls.length = 0;
  h.state.coreConnection = 'connected';
  h.setResponder(null);
  teamContext.reset();
});

describe('休眠态（非团队上下文）', () => {
  it('默认全空：active=false、名册空、入口门控恒放行', () => {
    expect(teamContext.active).toBe(false);
    expect(teamContext.member).toBeNull();
    expect(teamContext.members).toEqual([]);
    expect(teamContext.serverName).toBe('');
    // surfaces 值域里的 id 一律不隐藏——渲染层行为与现状一致（逐 PR 验收项）。
    for (const id of ['remote', 'extension-center', 'computer-use', 'bot-create', 'workdir-pick']) {
      expect(teamContext.isTeamHidden(id)).toBe(false);
    }
    expect(teamContext.memberById('mbr_self')).toBeNull();
    expect(teamContext.memberState('mbr_self')).toBe('offline');
  });

  it('bootstrap 失败（服务器拒绝 / 断线）保持休眠', async () => {
    h.setResponder(() => {
      throw new Error('FORBIDDEN');
    });
    teamContext.begin();
    await vi.waitFor(() => expect(h.calls.some((c) => c.method === 'team.bootstrap')).toBe(true));
    expect(teamContext.active).toBe(false);
    expect(teamContext.isTeamHidden('remote')).toBe(false);
  });
});

describe('团队上下文激活（T5）', () => {
  it('bootstrap 填充成员 / surfaces / 上限，名册经 team.members.list', async () => {
    stubBootstrap();
    teamContext.begin();
    await vi.waitFor(() => expect(teamContext.active).toBe(true));
    expect(teamContext.member?.id).toBe('mbr_self');
    expect(teamContext.serverName).toBe('Acme 团队');
    expect(teamContext.permissionCeiling).toBe('auto');
    expect(teamContext.members.map((m) => m.id)).toEqual(['mbr_self', 'mbr_peer']);
    expect(h.calls.some((c) => c.method === 'team.members.list')).toBe(true);
    // surfaces 门控：被隐藏的入口 true，其余 false。
    expect(teamContext.isTeamHidden('remote')).toBe(true);
    expect(teamContext.isTeamHidden('extension-center')).toBe(true);
    expect(teamContext.isTeamHidden('computer-use')).toBe(true);
    expect(teamContext.isTeamHidden('models')).toBe(false);
    expect(teamContext.isTeamHidden('bot-create')).toBe(false);
  });

  it('notifies identity listeners for pending, known, and reset transitions', async () => {
    stubBootstrap();
    const listener = vi.fn();
    const stop = teamContext.onIdentityChanged(listener);
    try {
      teamContext.begin();
      expect(listener).toHaveBeenCalledTimes(1);
      await vi.waitFor(() => expect(teamContext.member?.id).toBe('mbr_self'));
      expect(listener).toHaveBeenCalledTimes(2);
      teamContext.reset();
      expect(listener).toHaveBeenCalledTimes(3);
    } finally {
      stop();
    }
  });

  it('重连（onConnected）后自动重拉 bootstrap', async () => {
    stubBootstrap();
    teamContext.begin();
    await vi.waitFor(() => expect(teamContext.active).toBe(true));
    h.calls.length = 0;
    h.emitConnected();
    await vi.waitFor(() => expect(h.calls.some((c) => c.method === 'team.bootstrap')).toBe(true));
  });

  it('member.presenceChanged 增量刷新在线状态', async () => {
    stubBootstrap();
    teamContext.begin();
    await vi.waitFor(() => expect(teamContext.active).toBe(true));
    h.emitTeamEvent('member.presenceChanged', {
      memberId: 'mbr_peer',
      state: 'online',
      lastSeenAt: 999,
    });
    const peer = teamContext.memberById('mbr_peer');
    expect(peer?.state).toBe('online');
    expect(peer?.lastSeenAt).toBe(999);
    // 自己的状态也随事件更新。
    h.emitTeamEvent('member.presenceChanged', { memberId: 'mbr_self', state: 'away' });
    expect(teamContext.member?.state).toBe('away');
    expect(teamContext.memberState('mbr_peer')).toBe('online');
  });

  it('member.updated / member.disabled 触发名册重拉', async () => {
    stubBootstrap();
    teamContext.begin();
    await vi.waitFor(() => expect(teamContext.active).toBe(true));
    h.setResponder((method) => {
      if (method === 'team.members.list') {
        return { members: [SELF] }; // 对端被禁用：名册里不再出现
      }
      if (method === 'team.bootstrap') return bootstrapPayload();
      throw new Error(`unexpected method ${method}`);
    });
    h.emitTeamEvent('member.updated', { memberId: 'mbr_peer' });
    await vi.waitFor(() => expect(teamContext.members.map((m) => m.id)).toEqual(['mbr_self']));
    h.emitTeamEvent('member.disabled', { memberId: 'mbr_peer' });
    await vi.waitFor(() => h.calls.filter((c) => c.method === 'team.members.list').length >= 2);
    expect(teamContext.memberById('mbr_peer')).toBeNull();
  });

  it('reset 回到休眠（会话失效后团队面全部消失）', async () => {
    stubBootstrap();
    teamContext.begin();
    await vi.waitFor(() => expect(teamContext.active).toBe(true));
    expect(teamContext.isTeamHidden('remote')).toBe(true);
    teamContext.reset();
    expect(teamContext.active).toBe(false);
    expect(teamContext.members).toEqual([]);
    expect(teamContext.isTeamHidden('remote')).toBe(false);
  });

  it('begin 幂等：重复调用不重复拉 bootstrap', async () => {
    stubBootstrap();
    teamContext.begin();
    await vi.waitFor(() => expect(teamContext.active).toBe(true));
    const bootstrapCalls = h.calls.filter((c) => c.method === 'team.bootstrap').length;
    teamContext.begin();
    expect(h.calls.filter((c) => c.method === 'team.bootstrap').length).toBe(bootstrapCalls);
  });

  it('core 未连接时 begin 不发 bootstrap 帧，也不结算名册（冷启动不提前回退 id）', async () => {
    h.state.coreConnection = 'offline';
    h.setResponder(() => {
      throw new Error('not connected');
    });
    teamContext.begin();
    await new Promise((resolve) => setTimeout(resolve, 50));
    // 登录门可能在 WS 建立前就 begin：offline 直接不发注定悬挂的帧。
    expect(h.calls.some((call) => call.method === 'team.bootstrap')).toBe(false);
    expect(teamContext.membersResolved).toBe(false);

    // 连接真正建立后 onConnected 重新拉起，不因上次跳过而永久 inactive。
    h.state.coreConnection = 'connected';
    stubBootstrap();
    h.emitConnected();
    await vi.waitFor(() => expect(teamContext.active).toBe(true));
    expect(teamContext.membersResolved).toBe(true);
  });

  it('连接建立后 bootstrap 失败：结算名册，回退 id 而不是无限骨架', async () => {
    h.setResponder(() => {
      throw new Error('FORBIDDEN');
    });
    teamContext.begin();
    await vi.waitFor(() => expect(teamContext.membersResolved).toBe(true));
    const view = teamContext.dmPeerView(['mbr_self', 'mbr_peer']);
    expect(view.pending).toBe(false);
    expect(view.title).toBe('mbr_self');
  });

  it('reset 丢弃在途 bootstrap：旧响应不能把休眠态重新置活', async () => {
    let release: (() => void) | null = null;
    h.setResponder((method) => {
      if (method === 'team.bootstrap') {
        return new Promise((resolve) => {
          release = () => resolve(bootstrapPayload());
        });
      }
      throw new Error(`unexpected method ${method}`);
    });
    teamContext.begin();
    await vi.waitFor(() =>
      expect(h.calls.some((call) => call.method === 'team.bootstrap')).toBe(true),
    );
    teamContext.reset();
    expect(release).not.toBeNull();
    release!();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(teamContext.active).toBe(false);
    expect(teamContext.membersResolved).toBe(false);
  });

  it('begin(memberId) 同步覆盖 viewer id：换账号登录首帧就能区分自己', () => {
    rememberLocalViewerId('mbr_old');
    stubBootstrap();
    teamContext.begin('mbr_self');
    expect(cachedLocalViewerId()).toBe('mbr_self');
  });

  it('名册外对端：ensureMembersFresh 节流补拉名册（静默新增成员收敛）', async () => {
    stubBootstrap();
    teamContext.begin();
    await vi.waitFor(() => expect(teamContext.membersResolved).toBe(true));
    const before = h.calls.filter((call) => call.method === 'team.members.list').length;
    teamContext.ensureMembersFresh(['mbr_self', 'mbr_new']);
    await vi.waitFor(() =>
      expect(h.calls.filter((call) => call.method === 'team.members.list').length).toBe(before + 1),
    );
    // 30s 节流：同一窗口再次触发不再打 RPC。
    teamContext.ensureMembersFresh(['mbr_self', 'mbr_new']);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.calls.filter((call) => call.method === 'team.members.list').length).toBe(before + 1);
  });

  it('会话出现名册外对端：补拉名册收敛（新成员不必等下一次 member.updated）', async () => {
    stubBootstrap();
    teamContext.begin();
    await vi.waitFor(() => expect(teamContext.membersResolved).toBe(true));
    const before = h.calls.filter((call) => call.method === 'team.members.list').length;
    h.emitTeamEvent('conversation.updated', {
      conversation: { type: 'dm', peerPrincipalIds: ['mbr_self', 'mbr_new'] },
    });
    await vi.waitFor(() =>
      expect(h.calls.filter((call) => call.method === 'team.members.list').length).toBeGreaterThan(
        before,
      ),
    );
  });

  it('dmPeerView：名册未结算时 pending（不把主体 id 当名字），名册到达后一次显示真名', async () => {
    let releaseMembers: (() => void) | null = null;
    h.setResponder((method) => {
      if (method === 'team.bootstrap') return bootstrapPayload();
      if (method === 'team.members.list') {
        // 名册请求挂起：模拟 bootstrap 已回、名册还在网络上的首帧窗口。
        return new Promise((resolve) => {
          releaseMembers = () => resolve({ members: [SELF, PEER] });
        });
      }
      throw new Error(`unexpected method ${method}`);
    });
    teamContext.begin();
    await vi.waitFor(() => expect(teamContext.active).toBe(true));
    expect(teamContext.membersResolved).toBe(false);
    const pending = teamContext.dmPeerView(['mbr_self', 'mbr_peer']);
    expect(pending.peerId).toBe('mbr_peer');
    // title 只是占位（左栏据 pending 渲染骨架，不能上屏主体 id）。
    expect(pending.pending).toBe(true);
    expect(pending.title).toBe('mbr_peer');
    expect(releaseMembers).not.toBeNull();
    releaseMembers!();
    await vi.waitFor(() => expect(teamContext.membersResolved).toBe(true));
    const resolved = teamContext.dmPeerView(['mbr_self', 'mbr_peer']);
    expect(resolved.pending).toBe(false);
    expect(resolved.title).toBe('乙');
  });

  it('名册请求失败也结算：回退主体 id，不让骨架无限等待', async () => {
    h.setResponder((method) => {
      if (method === 'team.bootstrap') return bootstrapPayload();
      throw new Error('unavailable');
    });
    teamContext.begin();
    await vi.waitFor(() => expect(teamContext.membersResolved).toBe(true));
    const view = teamContext.dmPeerView(['mbr_self', 'mbr_peer']);
    expect(view.pending).toBe(false);
    expect(view.title).toBe('mbr_peer');
  });

  it('冷启动首帧：上次 viewer id + 名字缓存正确区分自我与对端（不 pending）', () => {
    rememberLocalViewerId('mbr_self');
    rememberMemberNames('local', [
      { id: 'mbr_self', displayName: '甲' },
      { id: 'mbr_peer', displayName: '乙' },
    ]);
    expect(teamContext.active).toBe(false);
    const peer = teamContext.dmPeerView(['mbr_self', 'mbr_peer']);
    expect(peer.peerId).toBe('mbr_peer');
    expect(peer.pending).toBe(false);
    expect(peer.title).toBe('乙');
    const self = teamContext.dmPeerView(['mbr_self']);
    expect(self.peerId).toBeNull();
    expect(self.title).toBe('甲');
  });

  it('身份未知时不猜对端：有名字缓存也 pending（宁骨架勿与他人名字混淆）', () => {
    rememberMemberNames('local', [
      { id: 'mbr_self', displayName: '甲' },
      { id: 'mbr_peer', displayName: '乙' },
    ]);
    const view = teamContext.dmPeerView(['mbr_self', 'mbr_peer']);
    expect(view.pending).toBe(true);
    expect(view.peerId).toBeNull();
    // 占位是主体 id，但 pending=true 让左栏渲染骨架而不是上屏。
    expect(view.title).toBe('mbr_self');
  });

  it('dmPeerView：对端取显示名，自我会话标题用「我」的显示名（2026-11）', async () => {
    stubBootstrap();
    teamContext.begin();
    await vi.waitFor(() => expect(teamContext.active).toBe(true));
    const peer = teamContext.dmPeerView(['mbr_self', 'mbr_peer']);
    expect(peer.title).toBe('乙');
    expect(peer.peerId).toBe('mbr_peer');
    // 自我会话（peerPrincipalIds 只含自己）：不再写死「我」文案——标题是
    // 自己的服务端显示名，头像 / 状态用自己。
    const self = teamContext.dmPeerView(['mbr_self']);
    expect(self.peerId).toBeNull();
    expect(self.title).toBe('甲');
    expect(self.avatar).toBeNull();
    expect(self.state).toBe('online');
    // 没有成员卡（reset 后）：身份未知 → title 用主体 id 占位且 pending=true
    // （左栏渲染骨架）；等 bootstrap 后再显示真名。
    teamContext.reset();
    const fallback = teamContext.dmPeerView(['mbr_self']);
    expect(fallback.title).toBe('mbr_self');
    expect(fallback.pending).toBe(true);
    // peerPrincipalIds 为空 + 无成员卡 → 自我会话分支，回落「我」文案。
    expect(teamContext.dmPeerView(null).title).toBe(t('team.selfConversation'));
  });
});
