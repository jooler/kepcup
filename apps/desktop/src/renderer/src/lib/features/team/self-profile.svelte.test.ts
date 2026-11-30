import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * 本机身份 → 团队服务器同步（2026-11）：连接桌面融合来源时把本机设置的头像 /
 * 显示名推给服务端（服务端是成员卡的唯一真实源）。只在有差异时写；本机未设置
 * 头像不会清空服务端头像（删除走显式动作）。
 */

const h = vi.hoisted(() => {
  const state = {
    settings: {
      userProfileName: '本机名',
      userProfileAvatar: 'upload:avatar.png',
    } as Record<string, string>,
    avatarData: { mime: 'image/png', base64: 'AAAA' },
    serverMember: {
      id: 'mbr_self',
      displayName: '服务端名',
      avatar: null as string | null,
    },
    calls: [] as Array<{ method: string; input: unknown }>,
  };
  return { state };
});

vi.mock('$lib/rpc/client.svelte', () => ({
  core: {
    call: async (method: string, input?: unknown) => {
      h.state.calls.push({ method, input });
      if (method === 'settings.get') return h.state.settings;
      if (method === 'user.avatar.data') return h.state.avatarData;
      throw new Error(`unexpected core.${method}`);
    },
  },
}));

vi.mock('$lib/rpc/connections.svelte', () => ({
  serverHashOf: (source: string) => (source === 'local' ? null : source.slice('team:'.length)),
  connections: {
    sources: () => ['local', 'team:h1'],
    get: (_source: string) => ({
      status: 'connected',
      memberId: 'mbr_self',
      callTeam: async (method: string, input?: unknown) => {
        h.state.calls.push({ method, input });
        if (method === 'team.members.profile') return { member: h.state.serverMember };
        if (method === 'team.bootstrap') return { member: h.state.serverMember };
        return {};
      },
    }),
  },
}));

const {
  prepareSelfAvatarDataUrl,
  pushSelfProfileToTeamSources,
  syncSelfProfileToSource,
  syncSelfProfileToTeamSources,
} = await import('./self-profile');

beforeEach(() => {
  h.state.calls = [];
  h.state.settings = { userProfileName: '本机名', userProfileAvatar: 'upload:avatar.png' };
  h.state.avatarData = { mime: 'image/png', base64: 'AAAA' };
  h.state.serverMember = { id: 'mbr_self', displayName: '服务端名', avatar: null };
});

describe('syncSelfProfileToSource', () => {
  it('显示名 / 头像与服务器不同时推 data URL 与名字', async () => {
    const pushed = await syncSelfProfileToSource('team:h1', {
      displayName: '服务端名',
      avatar: null,
    });
    expect(pushed).toBe(true);
    expect(h.state.calls).toContainEqual({
      method: 'team.member.updateSelf',
      input: {
        displayName: '本机名',
        avatar: 'data:image/png;base64,AAAA',
      },
    });
  });

  it('与服务器一致时不写（避免每次重连广播 member.updated）', async () => {
    const pushed = await syncSelfProfileToSource('team:h1', {
      displayName: '本机名',
      avatar: 'data:image/png;base64,AAAA',
    });
    expect(pushed).toBe(false);
    expect(h.state.calls.some((call) => call.method === 'team.member.updateSelf')).toBe(false);
  });

  it('本机没有头像时不会清空服务端头像；只同步不同的名字', async () => {
    h.state.settings = { userProfileName: '本机名', userProfileAvatar: '' };
    await syncSelfProfileToSource('team:h1', {
      displayName: '服务端名',
      avatar: 'data:image/png;base64,SERVER',
    });
    expect(h.state.calls).toContainEqual({
      method: 'team.member.updateSelf',
      input: { displayName: '本机名' },
    });
    // 没有走 user.avatar.data。
    expect(h.state.calls.some((call) => call.method === 'user.avatar.data')).toBe(false);
  });

  it('本地来源不做同步', async () => {
    expect(await syncSelfProfileToSource('local', { displayName: 'x' })).toBe(false);
    expect(h.state.calls).toEqual([]);
  });
});

describe('prepareSelfAvatarDataUrl', () => {
  it('未超限原样返回；超限且无 canvas 时显式失败（不静默丢头像）', async () => {
    const small = 'data:image/png;base64,AAAA';
    expect(await prepareSelfAvatarDataUrl(small)).toBe(small);
    await expect(
      prepareSelfAvatarDataUrl(`data:image/png;base64,${'A'.repeat(200_001)}`),
    ).rejects.toThrow();
  });
});

describe('pushSelfProfileToTeamSources', () => {
  it('只推已连接的团队来源，返回失败数', async () => {
    const failed = await pushSelfProfileToTeamSources({ avatar: null });
    expect(failed).toBe(0);
    expect(h.state.calls).toContainEqual({
      method: 'team.member.updateSelf',
      input: { avatar: null },
    });
  });
});

describe('syncSelfProfileToTeamSources（查看个人资料时主动比对）', () => {
  it('读取服务端成员卡，有差异才推（本机头像 → 服务端缺失）', async () => {
    const failed = await syncSelfProfileToTeamSources();
    expect(failed).toBe(0);
    expect(h.state.calls).toContainEqual({
      method: 'team.members.profile',
      input: { memberId: 'mbr_self' },
    });
    expect(h.state.calls).toContainEqual({
      method: 'team.member.updateSelf',
      input: { displayName: '本机名', avatar: 'data:image/png;base64,AAAA' },
    });
  });

  it('一致时不写', async () => {
    h.state.serverMember = {
      id: 'mbr_self',
      displayName: '本机名',
      avatar: 'data:image/png;base64,AAAA',
    };
    expect(await syncSelfProfileToTeamSources()).toBe(0);
    expect(h.state.calls.some((call) => call.method === 'team.member.updateSelf')).toBe(false);
  });

  it('本机无头像时不清空服务端头像（可能在 web / 另一设备设置过）', async () => {
    h.state.settings = { userProfileName: '本机名', userProfileAvatar: '' };
    h.state.serverMember = {
      id: 'mbr_self',
      displayName: '本机名',
      avatar: 'data:image/png;base64,SERVER',
    };
    expect(await syncSelfProfileToTeamSources()).toBe(0);
    expect(h.state.calls.some((call) => call.method === 'team.member.updateSelf')).toBe(false);
  });
});
