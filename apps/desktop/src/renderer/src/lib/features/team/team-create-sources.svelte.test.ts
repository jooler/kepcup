import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * 多团队服务器下的「新建服务端 Bot」来源判定：
 * - 候选只含已连接的团队来源；桌面融合排除本机，web 团队端点的同源 core 是唯一候选；
 * - 公开档：没有成员面 canCreatePublicBot 的服务器保留在列表里但不可选（旧服务端
 *   没有该字段同判不可选），私有档不受影响；
 * - 顺序沿用 connections.sources()，名称走「本机命名 → 地址 → hash」回退链。
 *
 * connections / team-context / team-bots 全 mock（无网络、无 DOM）。
 */

const h = vi.hoisted(() => ({
  teamActive: false,
  serverName: '',
  sources: [] as string[],
  status: {} as Record<string, string>,
  servers: {} as Record<string, { name: string; url: string }>,
  caps: {} as Record<string, { canCreatePublicBot: boolean } | null>,
}));

vi.mock('$lib/rpc/connections.svelte', () => ({
  serverHashOf: (source: string) => (source === 'local' ? null : source.slice('team:'.length)),
  connections: {
    sources: () => h.sources,
    get: (source: string) => ({
      get status() {
        return h.status[source] ?? 'offline';
      },
    }),
    serverOf: (hash: string) => h.servers[hash] ?? null,
  },
}));

vi.mock('./team-context.svelte', () => ({
  teamContext: {
    get active() {
      return h.teamActive;
    },
    get serverName() {
      return h.serverName;
    },
  },
}));

vi.mock('./team-bots.svelte', () => ({
  botCapabilitiesOf: (source: string) => h.caps[source] ?? null,
}));

const { resolveTeamBotCreateSources, resolveTeamBotCreateRoute, teamBotCreateSources } =
  await import('./team-create-sources.svelte');

beforeEach(() => {
  h.teamActive = false;
  h.serverName = '';
  h.sources = [];
  h.status = {};
  h.servers = {};
  h.caps = {};
});

describe('团队新建 Bot 的服务器候选', () => {
  it('桌面融合：只保留已连接的团队来源，排除本机，名称回退地址', () => {
    h.sources = ['local', 'team:h1', 'team:h2', 'team:h3'];
    h.status = { 'team:h1': 'connected', 'team:h2': 'connecting', 'team:h3': 'connected' };
    h.servers = {
      h1: { name: 'Acme', url: 'https://acme.test' },
      h3: { name: '', url: 'https://h3.test' },
    };
    expect(teamBotCreateSources('private')).toEqual([
      {
        source: 'team:h1',
        serverHash: 'h1',
        name: 'Acme',
        url: 'https://acme.test',
        allowed: true,
      },
      {
        source: 'team:h3',
        serverHash: 'h3',
        name: 'https://h3.test',
        url: 'https://h3.test',
        allowed: true,
      },
    ]);
  });

  it('公开档：无成员面权限 / 能力未决的服务器保留在列表里但不可选', () => {
    h.sources = ['team:h1', 'team:h2', 'team:h3'];
    h.status = { 'team:h1': 'connected', 'team:h2': 'connected', 'team:h3': 'connected' };
    h.caps = {
      'team:h1': { canCreatePublicBot: true },
      'team:h2': { canCreatePublicBot: false },
      'team:h3': null,
    };
    expect(
      teamBotCreateSources('public').map(({ source, allowed }) => ({ source, allowed })),
    ).toEqual([
      { source: 'team:h1', allowed: true },
      { source: 'team:h2', allowed: false },
      { source: 'team:h3', allowed: false },
    ]);
  });

  it('私有档不受公开权限影响', () => {
    h.sources = ['team:h1'];
    h.status = { 'team:h1': 'connected' };
    h.caps = { 'team:h1': { canCreatePublicBot: false } };
    expect(teamBotCreateSources('private')[0]?.allowed).toBe(true);
  });

  it('web 团队端点：同源 local 是唯一候选', () => {
    h.teamActive = true;
    h.serverName = 'Acme 团队';
    h.sources = ['local'];
    h.caps = { local: { canCreatePublicBot: true } };
    expect(teamBotCreateSources('public')).toEqual([
      { source: 'local', serverHash: null, name: 'Acme 团队', url: '', allowed: true },
    ]);
  });

  it('纯规则：保持输入顺序，未连接来源整条剔除', () => {
    const options = [
      {
        source: 'team:a' as const,
        serverHash: 'a',
        connected: true,
        name: 'A',
        url: '',
        canCreatePublic: false,
      },
      {
        source: 'team:b' as const,
        serverHash: 'b',
        connected: false,
        name: 'B',
        url: '',
        canCreatePublic: true,
      },
      {
        source: 'team:c' as const,
        serverHash: 'c',
        connected: true,
        name: 'C',
        url: '',
        canCreatePublic: true,
      },
    ];
    expect(resolveTeamBotCreateSources('private', options).map((entry) => entry.source)).toEqual([
      'team:a',
      'team:c',
    ]);
    expect(
      resolveTeamBotCreateSources('public', options).map((entry) => [entry.source, entry.allowed]),
    ).toEqual([
      ['team:a', false],
      ['team:c', true],
    ]);
  });
});

describe('「+」菜单新建 Bot 的路由决定', () => {
  const source = (
    id: string,
    allowed = true,
  ): {
    source: `team:${string}`;
    serverHash: string;
    name: string;
    url: string;
    allowed: boolean;
  } => ({
    source: `team:${id}`,
    serverHash: id,
    name: id,
    url: '',
    allowed,
  });

  it('0 台 → empty；1 台可选 → direct；>1 台 → picker', () => {
    expect(resolveTeamBotCreateRoute([])).toEqual({ kind: 'empty' });
    expect(resolveTeamBotCreateRoute([source('h1')])).toEqual({
      kind: 'direct',
      source: 'team:h1',
    });
    expect(resolveTeamBotCreateRoute([source('h1'), source('h2')])).toEqual({ kind: 'picker' });
  });

  it('唯一服务器无公开权限 → denied（菜单项本应已隐藏，覆盖竞态）', () => {
    expect(resolveTeamBotCreateRoute([source('h1', false)])).toEqual({ kind: 'denied' });
  });

  it('多台里只有一台可选仍是 picker（页面把不可选的置灰，让用户看到全部已连接服务器）', () => {
    expect(resolveTeamBotCreateRoute([source('h1'), source('h2', false)])).toEqual({
      kind: 'picker',
    });
  });
});
