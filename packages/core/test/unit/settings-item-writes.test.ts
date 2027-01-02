import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { getSettingItem, settingsSchema, type Bot, type Settings } from '@kepcup/shared';
import { botProfile } from '@kepcup/testkit';
import { buildItemAdapters } from '../../src/settings/contributions/index.js';
import type { AdapterDeps } from '../../src/settings/adapters.js';

/**
 * P1 写入适配器：条目级合并（不覆盖兄弟字段）、放宽判定、技能启停走原服务。
 */

function item(id: string) {
  const found = getSettingItem(id);
  if (found === null) throw new Error(id);
  return found;
}

function harness(
  patch: Partial<Settings> = {},
  runtime: Partial<Bot['profile']['runtime']> = {},
  environment?: AdapterDeps['environment'],
  sandbox?: AdapterDeps['sandbox'],
  allowlist?: AdapterDeps['allowlist'],
  appConnections?: AdapterDeps['appConnections'],
  agentOptions?: AdapterDeps['agentOptions'],
) {
  let settings = settingsSchema.parse({
    providerConcurrency: { default: 4, openai: 2 },
    embedding: { source: '', dim: 8 },
    browserProfiles: [{ id: 'shared-1', name: 'Work', createdAt: 1 }],
    mcpServers: [{ id: 'srv', name: 'Srv', transport: 'stdio', command: 'echo', enabled: true }],
    ...patch,
  });
  const profile = botProfile({
    name: 'bot_a',
    runtime: {
      model: 'custom:mock/mock-main',
      light_model: '',
      network_policy: 'none',
      network_allowlist: ['example.com'],
      mcp_server_ids: ['srv'],
      app_connection_ids: ['conn-1'],
      browser_profile: '',
      message_transport: '',
      ...runtime,
    },
  });
  const bot: Bot = {
    id: 'bot_a',
    name: 'bot_a',
    bio: '',
    status: 'active',
    systemRole: null,
    setupState: 'done',
    profile,
  } as Bot;
  const skills = {
    rows: [{ name: 'note', status: 'disabled' }],
    enabled: [] as string[],
    disabled: [] as string[],
  };
  const configured: string[] = [];
  const deps: AdapterDeps = {
    settings: {
      get: async () => settings,
      update: async (next) => {
        settings = settingsSchema.parse({ ...settings, ...next });
        return settings;
      },
    },
    secrets: { hasValue: async () => false, setValue: async () => undefined },
    providers: { list: async () => [], setKey: async () => undefined },
    bots: {
      get: async (id) => (id === bot.id ? bot : null),
    },
    botProfiles: {
      apply: async (id, next) => {
        if (id !== bot.id) throw new Error('missing bot');
        bot.profile = next;
        return { bot, changedItemIds: [], settle: async () => undefined };
      },
    },
    agentCatalog: () => [{ id: 'codex', name: 'Codex' }] as never,
    embedding: {
      configure: (input) => {
        configured.push(input.source);
        const current = settings.embedding;
        settings = settingsSchema.parse({
          ...settings,
          embedding: { ...current, source: input.source, dim: null },
        });
      },
    },
    skills: {
      list: async () => skills.rows,
      enable: (_botId, name) => {
        skills.enabled.push(name);
        skills.rows = skills.rows.map((row) =>
          row.name === name ? { ...row, status: 'active' } : row,
        );
      },
      disable: (_botId, name) => {
        skills.disabled.push(name);
      },
    },
    ...(environment !== undefined ? { environment } : {}),
    ...(sandbox !== undefined ? { sandbox } : {}),
    ...(allowlist !== undefined ? { allowlist } : {}),
    ...(appConnections !== undefined ? { appConnections } : {}),
    ...(agentOptions !== undefined ? { agentOptions } : {}),
    publish: () => undefined,
  };
  const adapters = buildItemAdapters(deps);
  const target = { botId: 'bot_a', conversationId: null, workdirId: null };
  return {
    adapters,
    target,
    bot,
    skills,
    configured,
    settings: () => settings,
  };
}

describe('P1 setting item writes', () => {
  it('concurrency write keeps per-provider limits', async () => {
    const rig = harness();
    const adapter = rig.adapters(item('models.concurrency'));
    await adapter.write!(
      item('models.concurrency'),
      { next: { provider: 'default', limit: 6 }, secrets: {} },
      rig.target,
    );
    expect(rig.settings().providerConcurrency).toEqual({ default: 6, openai: 2 });
  });

  it('embedding configure resets dim and does not touch other settings', async () => {
    const rig = harness();
    const adapter = rig.adapters(item('models.embedding-local'));
    await adapter.write!(
      item('models.embedding-local'),
      { next: { source: 'local' }, secrets: {} },
      rig.target,
    );
    expect(rig.configured).toEqual(['local']);
    expect(rig.settings().embedding).toMatchObject({ source: 'local', dim: null });
    expect(rig.settings().providerConcurrency.default).toBe(4);
  });

  it('network tighten keeps the bot model; opening the network counts as widening', async () => {
    const rig = harness();
    const adapter = rig.adapters(item('bot.network'));
    expect(
      adapter.valuesWiden!(
        item('bot.network'),
        { policy: 'none', allowlist: [] },
        { policy: 'open' },
      ),
    ).toBe(true);
    expect(
      adapter.valuesWiden!(
        item('bot.network'),
        { policy: 'allowlist', allowlist: ['example.com'] },
        { policy: 'allowlist', allowlist: ['example.com', 'other.test'] },
      ),
    ).toBe(true);
    expect(adapter.valuesWiden!(item('bot.network'), { policy: 'open' }, { policy: 'none' })).toBe(
      false,
    );
    await adapter.write!(
      item('bot.network'),
      { next: { policy: 'allowlist', allowlist: ['example.com'] }, secrets: {} },
      rig.target,
    );
    expect(rig.bot.profile.runtime.network_policy).toBe('allowlist');
    expect(rig.bot.profile.runtime.model).toBe('custom:mock/mock-main');
    expect(rig.bot.profile.runtime.mcp_server_ids).toEqual(['srv']);
  });

  it('mcp and browser writes only touch their own runtime fields', async () => {
    const rig = harness();
    await rig.adapters(item('bot.mcp-servers')).write!(
      item('bot.mcp-servers'),
      { next: { servers: [] }, secrets: {} },
      rig.target,
    );
    expect(rig.bot.profile.runtime.mcp_server_ids).toEqual([]);
    expect(rig.bot.profile.runtime.app_connection_ids).toEqual(['conn-1']);
    await rig.adapters(item('bot.browser-profile')).write!(
      item('bot.browser-profile'),
      { next: { profile: 'shared-1' }, secrets: {} },
      rig.target,
    );
    expect(rig.bot.profile.runtime.browser_profile).toBe('shared-1');
    expect(rig.bot.profile.runtime.model).toBe('custom:mock/mock-main');
  });

  it('bot.apps accepts a connector slug and keeps grants the bot already has', async () => {
    const rows = [
      { id: 'conn-1', connectorId: 'notion', label: 'Notion' },
      { id: 'conn_cf', connectorId: 'cloudflare', label: 'Cloudflare' },
    ];
    const rig = harness({}, {}, undefined, undefined, undefined, {
      list: async () => rows,
      peekTool: async () => null,
    });
    const adapter = rig.adapters(item('bot.apps'));
    expect(
      await adapter.options!(item('bot.apps').fields[0]!, item('bot.apps'), rig.target),
    ).toEqual([
      { value: 'conn-1', label: 'Notion' },
      { value: 'conn_cf', label: 'Cloudflare' },
    ]);
    await adapter.write!(
      item('bot.apps'),
      { next: { connections: ['cloudflare'] }, secrets: {} },
      rig.target,
    );
    expect(rig.bot.profile.runtime.app_connection_ids).toEqual(['conn-1', 'conn_cf']);
    await adapter.write!(
      item('bot.apps'),
      { next: { connections: ['conn_cf'] }, secrets: {} },
      rig.target,
    );
    expect(rig.bot.profile.runtime.app_connection_ids).toEqual(['conn_cf']);
    await expect(
      adapter.write!(
        item('bot.apps'),
        { next: { connections: ['missing'] }, secrets: {} },
        rig.target,
      ),
    ).rejects.toThrow(/连接 missing 不存在或已删除/);
  });

  it('agents.external stores the per-agent default model and keeps it per agent', async () => {
    const rig = harness();
    const spec = item('agents.external');
    const adapter = rig.adapters(spec);
    await adapter.write!(
      spec,
      { next: { agent: 'codex', enabled: true, model: '  gpt-5  ' }, secrets: {} },
      rig.target,
    );
    expect(rig.settings().agents.codex).toMatchObject({ enabled: true, model: 'gpt-5' });
    expect((await adapter.read(spec, rig.target, { agent: 'codex' })).values).toMatchObject({
      agent: 'codex',
      enabled: true,
      model: 'gpt-5',
    });
  });

  it('bot.agent lists the cached model options probed from the selected agent', async () => {
    const rig = harness({}, {}, undefined, undefined, undefined, undefined, (agentId) =>
      agentId === 'codex'
        ? {
            models: [
              { value: 'gpt-5', name: 'GPT-5', description: 'frontier' },
              { value: 'o4', name: 'o4', description: '' },
            ],
            efforts: [],
            fetchedAt: 1,
            error: null,
          }
        : null,
    );
    const itemSpec = item('bot.agent');
    const adapter = rig.adapters(itemSpec);
    await adapter.write!(
      itemSpec,
      { next: { engine: 'agent', agent: 'codex', model: '', permission: 'ask' }, secrets: {} },
      rig.target,
    );
    const modelField = itemSpec.fields.find((field) => field.name === 'model')!;
    expect(await adapter.options!(modelField, itemSpec, rig.target)).toEqual([
      { value: 'gpt-5', label: 'GPT-5（frontier）' },
      { value: 'o4', label: 'o4' },
    ]);
  });

  it('switching a bot onto an external agent is widening; dropping to read-only is not', async () => {
    const rig = harness();
    const adapter = rig.adapters(item('bot.agent'));
    expect(
      adapter.valuesWiden!(
        item('bot.agent'),
        { engine: 'default', agent: '', permission: 'workspace' },
        { engine: 'agent', agent: 'codex' },
      ),
    ).toBe(true);
    expect(
      adapter.valuesWiden!(
        item('bot.agent'),
        { engine: 'agent', agent: 'codex', permission: 'workspace' },
        { permission: 'read_only' },
      ),
    ).toBe(false);
    await adapter.write!(
      item('bot.agent'),
      { next: { engine: 'agent', agent: 'codex', model: 'gpt', permission: 'ask' }, secrets: {} },
      rig.target,
    );
    expect(rig.bot.profile.runtime.agent).toMatchObject({
      id: 'codex',
      model: 'gpt',
      permission: 'ask',
    });
    expect(rig.bot.profile.runtime.network_policy).toBe('none');
  });

  it('skill enable and disable call the skills service for one name', async () => {
    const rig = harness();
    const adapter = rig.adapters(item('bot.skills'));
    const before = await adapter.read(item('bot.skills'), rig.target, { skill: 'note' });
    expect(before.values).toEqual({ skill: 'note', enabled: false, scope: 'private' });
    await adapter.write!(
      item('bot.skills'),
      { next: { skill: 'note', enabled: true }, secrets: {} },
      rig.target,
    );
    expect(rig.skills.enabled).toEqual(['note']);
    await adapter.write!(
      item('bot.skills'),
      { next: { skill: 'note', enabled: false }, secrets: {} },
      rig.target,
    );
    expect(rig.skills.disabled).toEqual(['note']);
  });

  it('a public skill is not toggled through the per-bot item (it would flip it for every bot)', async () => {
    const rig = harness();
    rig.skills.rows = [
      { name: 'note', status: 'disabled' },
      { name: 'shared-pdf', status: 'active', scope: 'public' } as never,
    ];
    const entry = item('bot.skills');
    const adapter = rig.adapters(entry);
    const snapshot = await adapter.read(entry, rig.target, { skill: 'shared-pdf' });
    expect(snapshot.values).toEqual({ skill: 'shared-pdf', enabled: true, scope: 'public' });
    expect(snapshot.summary).toContain('公共技能');
    const overview = await adapter.read(entry, rig.target);
    expect(overview.summary).toContain('另有 1 个公共技能');
    const normalized = await adapter.normalize!(
      entry,
      { skill: 'shared-pdf', enabled: false },
      rig.target,
    );
    expect(normalized).toMatchObject({ ok: false });
    expect(normalized.ok ? '' : normalized.message).toContain('技能页');
    await expect(
      adapter.write!(
        entry,
        { next: { skill: 'shared-pdf', enabled: false }, secrets: {} },
        rig.target,
      ),
    ).rejects.toThrow(/公共技能/);
    expect(rig.skills.disabled).toEqual([]);
    expect(
      (await adapter.options!(entry.fields[0]!, entry, rig.target)).find(
        (option) => option.value === 'shared-pdf',
      )?.label,
    ).toContain('只能在技能页管理');
  });
});

describe('project and workdir setting reads', () => {
  function rig() {
    let title = '旧项目名';
    const renamed: string[] = [];
    const members = ['bot_a', 'bot_b'];
    const settingsUpdates: string[] = [];
    const bot = {
      id: 'bot_a',
      name: '甲',
      profile: botProfile({ name: '甲' }),
    } as Bot;
    const deps: AdapterDeps = {
      settings: {
        get: async () => settingsSchema.parse({}),
        update: async (next) => {
          settingsUpdates.push(Object.keys(next).join(','));
          return settingsSchema.parse(next);
        },
      },
      secrets: { hasValue: async () => false, setValue: async () => undefined },
      providers: { list: async () => [], setKey: async () => undefined },
      bots: {
        get: async (id) => (id === bot.id ? bot : null),
        listActive: async () => [bot],
      },
      botProfiles: {
        apply: async () => ({ bot, changedItemIds: [], settle: async () => undefined }),
      },
      conversations: {
        get: async () => ({ title, type: 'project' }),
        memberBotIds: async () => members,
      },
      projects: {
        update: (_id, patch) => {
          renamed.push(patch.title ?? '');
          title = patch.title ?? title;
        },
        setLead: () => undefined,
      },
      workdirs: {
        get: async () => ({
          protectRules: { denyRead: ['.env*'], denyWrite: ['secrets/**'] },
          allowedPorts: [[3000, 3010]],
        }),
      },
      publish: () => undefined,
    };
    const adapters = buildItemAdapters(deps);
    const target = { botId: null, conversationId: 'conv_group', workdirId: 'proj_1' };
    return { adapters, target, renamed, members, settingsUpdates, title: () => title };
  }

  it('renaming a project only changes the title', async () => {
    const rigged = rig();
    const adapter = rigged.adapters(item('project.title'));
    expect((await adapter.read(item('project.title'), rigged.target)).values).toEqual({
      title: '旧项目名',
    });
    await adapter.write!(
      item('project.title'),
      { next: { title: '  新项目名  ' }, secrets: {} },
      rigged.target,
    );
    expect(rigged.renamed).toEqual(['新项目名']);
    expect(rigged.title()).toBe('新项目名');
    expect(rigged.members).toEqual(['bot_a', 'bot_b']);
    expect(rigged.settingsUpdates).toEqual([]);
    await expect(
      adapter.write!(item('project.title'), { next: { title: '   ' }, secrets: {} }, rigged.target),
    ).rejects.toThrow(/项目名称不能为空/);
  });

  it('a bot proposal can only add members: the proposal keeps every existing member', async () => {
    const rigged = rig();
    const entry = item('project.members');
    const members = rigged.adapters(entry);
    const snapshot = await members.read(entry, rigged.target);
    expect(await members.proposal!(entry, { bots: ['bot_new'] }, snapshot)).toEqual({
      bots: ['bot_a', 'bot_b', 'bot_new'],
    });
    // 想借预填「移出」bot_b 也做不到：建议值永远是现有成员的超集。
    expect(await members.proposal!(entry, { bots: ['bot_a'] }, snapshot)).toEqual({
      bots: ['bot_a', 'bot_b'],
    });
  });

  it('member and workdir reads do not expose a host write', async () => {
    const rigged = rig();
    const members = rigged.adapters(item('project.members'));
    expect(members.write).toBeUndefined();
    expect((await members.read(item('project.members'), rigged.target)).values).toEqual({
      bots: ['bot_a', 'bot_b'],
    });
    const rules = rigged.adapters(item('workdir.protect-rules'));
    const ports = rigged.adapters(item('workdir.ports'));
    expect(rules.write).toBeUndefined();
    expect(ports.write).toBeUndefined();
    expect((await rules.read(item('workdir.protect-rules'), rigged.target)).values).toEqual({
      denyRead: ['.env*'],
      denyWrite: ['secrets/**'],
    });
    expect((await ports.read(item('workdir.ports'), rigged.target)).values).toEqual({
      ports: ['3000-3010'],
    });
  });
});

describe('workdir protect-rule redaction', () => {
  async function rules(denyRead: string[], denyWrite: string[]) {
    const deps: AdapterDeps = {
      settings: {
        get: async () => settingsSchema.parse({}),
        update: async (next) => settingsSchema.parse(next),
      },
      secrets: { hasValue: async () => false, setValue: async () => undefined },
      providers: { list: async () => [], setKey: async () => undefined },
      bots: { get: async () => null },
      botProfiles: {
        apply: async () => {
          throw new Error('no bot');
        },
      },
      workdirs: {
        get: async () => ({
          path: '/home/alice/work/site',
          protectRules: { denyRead, denyWrite },
          allowedPorts: null,
        }),
      },
      homeDir: '/home/alice',
      publish: () => undefined,
    };
    const entry = item('workdir.protect-rules');
    return await buildItemAdapters(deps)(entry).read(entry, {
      botId: null,
      conversationId: null,
      workdirId: 'proj_1',
    });
  }

  it('replaces workdir, home and other absolute prefixes; keeps relative globs; caps length and count', async () => {
    const snapshot = await rules(
      [
        '/home/alice/work/site/config/prod.env',
        '/home/alice/.ssh/id_ed25519',
        '/etc/shadow',
        'C:\\Users\\alice\\secrets\\token.txt',
        '*.pem',
        `.git/${'x'.repeat(200)}`,
      ],
      Array.from({ length: 30 }, (_, index) => `secrets/${index}/**`),
    );
    expect(snapshot.values?.denyRead).toEqual([
      '<workdir>/config/prod.env',
      '~/.ssh/id_ed25519',
      '…/shadow',
      '…/token.txt',
      '*.pem',
      expect.stringMatching(/^\.git\/x+/),
    ]);
    expect(String((snapshot.values?.denyRead as string[])[5]).length).toBeLessThanOrEqual(61);
    expect((snapshot.values?.denyWrite as string[]).length).toBe(20);
    expect(snapshot.summary).toBe('禁止读取 6 条，禁止写入 30 条');
    const encoded = JSON.stringify(snapshot);
    expect(encoded).not.toContain('/home/alice');
    expect(encoded).not.toContain('Users');
    expect(encoded).not.toContain('/etc/');
  });
});

describe('connection tool policy reads', () => {
  const target = { botId: null, conversationId: null, workdirId: null };

  function rig(peek: AdapterDeps['appConnections']) {
    const deps: AdapterDeps = {
      settings: {
        get: async () => settingsSchema.parse({}),
        update: async (next) => settingsSchema.parse(next),
      },
      secrets: { hasValue: async () => false, setValue: async () => undefined },
      providers: { list: async () => [], setKey: async () => undefined },
      bots: { get: async () => null },
      botProfiles: {
        apply: async () => {
          throw new Error('no bot');
        },
      },
      ...(peek !== undefined ? { appConnections: peek } : {}),
      publish: () => undefined,
    };
    return buildItemAdapters(deps)(item('connections.tool-policy'));
  }

  const notion = {
    list: async () => [{ id: 'conn-1', connectorId: 'notion', label: 'Notion 工作区' }],
    peekTool: async (connectionId: string, toolName: string) =>
      connectionId === 'conn-1' && toolName === 'search'
        ? { policy: { approval: 'auto' as const }, enabled: true, approval: 'auto' as const }
        : connectionId === 'conn-1' && toolName === 'archive'
          ? { policy: { enabled: false }, enabled: false, approval: 'ask' as const }
          : null,
  };

  it('puts the focused connection and tool in the snapshot and does not write', async () => {
    const adapter = rig(notion);
    expect(adapter.write).toBeUndefined();
    expect(
      (
        await adapter.read(item('connections.tool-policy'), target, {
          connection: 'conn-1',
          tool: 'search',
          policy: 'deny',
        })
      ).values,
    ).toEqual({ connection: 'conn-1', tool: 'search', policy: 'allow' });
    expect(
      (
        await adapter.read(item('connections.tool-policy'), target, {
          connection: 'conn-1',
          tool: 'archive',
        })
      ).values,
    ).toEqual({ connection: 'conn-1', tool: 'archive', policy: 'deny' });
    const missing = await adapter.read(item('connections.tool-policy'), target, {
      connection: 'conn-1',
      tool: 'gone',
    });
    expect(missing.status).toBe('unconfigured');
    expect(missing.values).toEqual({ connection: 'conn-1', tool: 'gone' });
    const cloudflare = rig({
      list: async () => [
        { id: 'conn-1', connectorId: 'notion', label: 'Notion 工作区' },
        { id: 'conn_cf', connectorId: 'cloudflare', label: 'Cloudflare' },
      ],
      peekTool: async (connectionId, toolName) =>
        connectionId === 'conn_cf' && toolName === 'search'
          ? { policy: null, enabled: true, approval: 'ask' as const }
          : null,
    });
    expect(
      (
        await cloudflare.read(item('connections.tool-policy'), target, {
          connection: 'cloudflare',
          tool: 'app_cloudflare_search',
        })
      ).values,
    ).toEqual({ connection: 'conn_cf', tool: 'search', policy: 'ask' });
    expect(
      await adapter.options!(
        item('connections.tool-policy').fields[0]!,
        item('connections.tool-policy'),
        target,
      ),
    ).toEqual([{ value: 'conn-1', label: 'Notion 工作区' }]);
  });

  it('keeps the ids when the connection service is not wired', async () => {
    const adapter = rig(undefined);
    const snapshot = await adapter.read(item('connections.tool-policy'), target, {
      connection: 'conn-1',
      tool: 'search',
    });
    expect(snapshot.status).toBe('unknown');
    expect(snapshot.values).toEqual({ connection: 'conn-1', tool: 'search' });
  });

  it('treats allow and re-enable as widening; tightening and unknown stay distinct', async () => {
    const adapter = rig(notion);
    const widen = adapter.valuesWiden!;
    const entry = item('connections.tool-policy');
    expect(widen(entry, { policy: 'ask' }, { policy: 'allow' })).toBe(true);
    expect(widen(entry, { policy: 'deny' }, { policy: 'ask' })).toBe(true);
    expect(widen(entry, { policy: 'deny' }, { policy: 'allow' })).toBe(true);
    expect(widen(entry, { policy: 'allow' }, { policy: 'deny' })).toBe(false);
    expect(widen(entry, { policy: 'allow' }, { policy: 'ask' })).toBe(false);
    expect(widen(entry, { policy: 'ask' }, { policy: 'deny' })).toBe(false);
    expect(widen(entry, { policy: 'allow' }, { policy: 'allow' })).toBe(false);
    expect(widen(entry, null, { policy: 'deny' })).toBe(true);
    expect(widen(entry, { policy: 'ask' }, { connection: 'conn-1' })).toBe(true);
    expect(widen(entry, { connection: 'conn-1', tool: 'search' }, { policy: 'deny' })).toBe(true);
  });
});

describe('installed MCP server reads', () => {
  const target = { botId: null, conversationId: null, workdirId: null };

  function rig() {
    const { adapters, settings } = harness({
      mcpServers: [
        {
          id: 'notes',
          name: 'Notes',
          transport: 'stdio',
          command: 'echo',
          enabled: true,
          toolPolicies: { search: { approval: 'ask' } },
        },
        {
          id: 'off',
          name: 'Off',
          transport: 'stdio',
          command: 'echo',
          enabled: false,
        },
      ],
    });
    return { adapter: adapters(item('mcp.servers')), settings };
  }

  it('reads the focused server into the snapshot', async () => {
    const { adapter, settings } = rig();
    const overview = await adapter.read(item('mcp.servers'), target);
    expect(overview.values).toBeNull();
    expect(overview.summary).toBe('已安装 2 个，启用 1 个');
    expect(
      (await adapter.read(item('mcp.servers'), target, { server: 'notes', enabled: false })).values,
    ).toEqual({ server: 'notes', enabled: true });
    const disabled = await adapter.read(item('mcp.servers'), target, {
      server: 'off',
      enabled: true,
    });
    expect(disabled.status).toBe('unconfigured');
    expect(disabled.values).toEqual({ server: 'off', enabled: false });
    const missing = await adapter.read(item('mcp.servers'), target, { server: 'gone' });
    expect(missing.status).toBe('unconfigured');
    expect(missing.values).toEqual({ server: 'gone' });
    expect(
      await adapter.options!(item('mcp.servers').fields[0]!, item('mcp.servers'), target),
    ).toEqual([
      { value: 'notes', label: 'Notes' },
      { value: 'off', label: 'Off' },
    ]);
    expect(settings().mcpServers.find((server) => server.id === 'notes')?.toolPolicies).toEqual({
      search: { approval: 'ask' },
    });
  });

  it("writes only this server's enabled flag on the latest list and revokes after the lock", async () => {
    const revoked: Array<{ previous: string[]; next: string[] }> = [];
    const { adapters, settings } = harness({
      mcpServers: [
        {
          id: 'notes',
          name: 'Notes',
          transport: 'stdio',
          command: 'echo',
          enabled: true,
          toolPolicies: { search: { approval: 'ask' } },
        },
        { id: 'off', name: 'Off', transport: 'stdio', command: 'echo', enabled: false },
      ],
    });
    const entry = item('mcp.servers');
    const bare = adapters(entry);
    // Without the revocation dependency the host cannot write (it would skip the interruption).
    await expect(
      bare.write!(entry, { next: { server: 'notes', enabled: false }, secrets: {} }, target),
    ).rejects.toThrow(/MCP 模块未就绪/);
    let stored = settings();
    const writes: unknown[] = [];
    const live = buildItemAdapters({
      settings: {
        get: async () => stored,
        update: async (patch) => {
          writes.push(patch);
          stored = settingsSchema.parse({ ...stored, ...patch });
          return stored;
        },
      },
      secrets: { hasValue: async () => false, setValue: async () => undefined },
      providers: { list: async () => [], setKey: async () => undefined },
      bots: { get: async () => null },
      botProfiles: {
        apply: async () => {
          throw new Error('no bot');
        },
      },
      mcpServers: {
        revokeChanges: (previous, next) =>
          void revoked.push({
            previous: previous.filter((server) => server.enabled).map((server) => server.id),
            next: next.filter((server) => server.enabled).map((server) => server.id),
          }),
      },
      publish: () => undefined,
    })(entry);
    expect(await live.normalize!(entry, { server: 'gone' }, target)).toMatchObject({ ok: false });
    // A server added concurrently (after the card was issued) survives the write.
    stored = settingsSchema.parse({
      ...stored,
      mcpServers: [
        ...stored.mcpServers,
        { id: 'fresh', name: 'Fresh', transport: 'stdio', command: 'echo', enabled: true },
      ],
    });
    const effects = await live.write!(
      entry,
      { next: { server: 'notes', enabled: false }, secrets: {} },
      target,
    );
    expect(stored.mcpServers.map((server) => [server.id, server.enabled])).toEqual([
      ['notes', false],
      ['off', false],
      ['fresh', true],
    ]);
    expect(stored.mcpServers[0]!.toolPolicies).toEqual({ search: { approval: 'ask' } });
    expect(revoked).toEqual([]);
    await effects!.afterUnlock!();
    expect(revoked).toEqual([{ previous: ['notes', 'fresh'], next: ['fresh'] }]);
    expect(writes).toHaveLength(1);
  });

  it('treats enable as widening and disable as not; unknown direction widens', async () => {
    const { adapter } = rig();
    const widen = adapter.valuesWiden!;
    const entry = item('mcp.servers');
    expect(widen(entry, { server: 'off', enabled: false }, { enabled: true })).toBe(true);
    expect(widen(entry, { server: 'notes', enabled: true }, { enabled: false })).toBe(false);
    expect(widen(entry, { enabled: true }, { enabled: true })).toBe(false);
    expect(widen(entry, { enabled: false }, { enabled: false })).toBe(false);
    expect(widen(entry, null, { enabled: false })).toBe(true);
    expect(widen(entry, { enabled: true }, { server: 'notes' })).toBe(true);
    expect(widen(entry, { server: 'notes' }, { enabled: false })).toBe(true);
    expect(widen(entry, { enabled: true }, { enabled: 'no' })).toBe(true);
  });
});

describe('browser shared profiles', () => {
  const target = { botId: null, conversationId: null, workdirId: null };

  it('reads a name-only snapshot and does not write', async () => {
    const { adapters, settings } = harness();
    const adapter = adapters(item('browser.shared-profiles'));
    expect(adapter.write).toBeUndefined();
    expect(adapter.valuesWiden).toBeUndefined();

    const overview = await adapter.read(item('browser.shared-profiles'), target);
    expect(overview.status).toBe('configured');
    expect(overview.values).toBeNull();
    expect(overview.summary).toBe('有 1 份共享资料');
    expect(JSON.stringify(overview)).not.toContain('shared-1');

    const existing = await adapter.read(item('browser.shared-profiles'), target, { name: 'Work' });
    expect(existing.status).toBe('configured');
    expect(existing.values).toEqual({ name: 'Work' });
    expect(JSON.stringify(existing)).not.toContain('shared-1');

    const padded = await adapter.read(item('browser.shared-profiles'), target, {
      name: '  Work  ',
    });
    expect(padded.status).toBe('configured');
    expect(padded.values).toEqual({ name: 'Work' });

    const missing = await adapter.read(item('browser.shared-profiles'), target, { name: 'Home' });
    expect(missing.status).toBe('unconfigured');
    expect(missing.values).toEqual({ name: '' });
    expect(JSON.stringify(missing)).not.toContain('shared-1');

    const blank = await adapter.read(item('browser.shared-profiles'), target, { name: '   ' });
    expect(blank.values).toBeNull();
    expect(blank.summary).toBe('有 1 份共享资料');

    expect(settings().browserProfiles).toEqual([{ id: 'shared-1', name: 'Work', createdAt: 1 }]);
  });

  it('summarizes when there are no shared profiles', async () => {
    const { adapters } = harness({ browserProfiles: [] });
    const overview = await adapters(item('browser.shared-profiles')).read(
      item('browser.shared-profiles'),
      target,
    );
    expect(overview.status).toBe('unconfigured');
    expect(overview.values).toBeNull();
    expect(overview.summary).toBe('还没有共享浏览器资料');
  });

  it('counts every shared profile and still omits ids', async () => {
    const { adapters } = harness({
      browserProfiles: [
        { id: 'bpf_a', name: '工作', createdAt: 1 },
        { id: 'bpf_b', name: '私人', createdAt: 2 },
      ],
    });
    const overview = await adapters(item('browser.shared-profiles')).read(
      item('browser.shared-profiles'),
      target,
    );
    expect(overview.summary).toBe('有 2 份共享资料');
    expect(overview.values).toBeNull();
    expect(JSON.stringify(overview)).not.toContain('bpf_');
  });
});

describe('environment toolchains read adapter', () => {
  const target = { botId: null, conversationId: null, workdirId: null };
  const rows = [
    { id: 'env_row_installed', status: 'installed' },
    { id: 'env_row_failed', status: 'failed' },
    { id: 'env_row_installing', status: 'installing' },
    { id: 'env_row_removed', status: 'removed' },
  ];
  const system = [
    { item: 'git', available: true },
    { item: 'missing-git', available: false },
  ];

  it('counts installed and failed-or-missing, keeps values null, and omits install ids', async () => {
    const { adapters } = harness(
      {},
      {},
      {
        listInstalls: async () => rows,
        systemStatuses: () => system,
      },
    );
    const adapter = adapters(item('environment.toolchains'));
    const snapshot = await adapter.read(item('environment.toolchains'), target);
    expect(adapter.write).toBeUndefined();
    expect(snapshot.values).toBeNull();
    expect(snapshot.status).toBe('partial');
    expect(snapshot.summary).toBe('已安装 2 项，失败或缺失 2 项');
    const encoded = JSON.stringify(snapshot);
    expect(encoded).not.toContain('env_row_');
    expect(encoded).not.toContain('missing-git');
  });

  it('is configured only when nothing failed or is missing', async () => {
    const healthy = harness(
      {},
      {},
      {
        listInstalls: async () => [{ id: 'env_row_ok', status: 'installed' }],
        systemStatuses: () => [{ available: true }],
      },
    );
    expect(
      await healthy
        .adapters(item('environment.toolchains'))
        .read(item('environment.toolchains'), target),
    ).toMatchObject({
      status: 'configured',
      values: null,
      summary: '已安装 2 项，失败或缺失 0 项',
    });
    const empty = harness({}, {}, { listInstalls: async () => [], systemStatuses: () => [] });
    expect(
      await empty
        .adapters(item('environment.toolchains'))
        .read(item('environment.toolchains'), target),
    ).toMatchObject({
      status: 'configured',
      values: null,
      summary: '已安装 0 项，失败或缺失 0 项',
    });
    const broken = harness(
      {},
      {},
      {
        listInstalls: async () => [{ id: 'env_row_bad', status: 'failed' }],
        systemStatuses: () => [{ available: false }],
      },
    );
    expect(
      await broken
        .adapters(item('environment.toolchains'))
        .read(item('environment.toolchains'), target),
    ).toMatchObject({
      status: 'unconfigured',
      values: null,
      summary: '已安装 0 项，失败或缺失 2 项',
    });
  });

  it('stays unconfigured when the environment service is not wired', async () => {
    const { adapters } = harness();
    expect(
      await adapters(item('environment.toolchains')).read(item('environment.toolchains'), target),
    ).toEqual({
      status: 'unconfigured',
      values: null,
      secrets: {},
      summary: '还看不到工具链状态',
    });
  });

  describe('customNodePath validity', () => {
    const tmpDirs: string[] = [];
    afterEach(() => {
      for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
    });
    function fakeExecutable(name: string): string {
      const dir = mkdtempSync(path.join(os.tmpdir(), 'kepcup-node-path-'));
      tmpDirs.push(dir);
      const file = path.join(dir, name);
      writeFileSync(file, '');
      chmodSync(file, 0o755);
      return file;
    }
    const environment = {
      listInstalls: async () => [{ id: 'env_row_ok', status: 'installed' as const }],
      systemStatuses: () => [{ item: 'git', available: true }],
    };

    it('counts an invalid custom Node path as a problem and says so in the summary', async () => {
      const { adapters } = harness({ customNodePath: '/nope/node' }, {}, environment);
      const snapshot = await adapters(item('environment.toolchains')).read(
        item('environment.toolchains'),
        target,
      );
      expect(snapshot.status).toBe('partial');
      expect(snapshot.summary).toBe('已安装 2 项，失败或缺失 1 项（自定义 Node 路径不可用）');
    });

    it('rejects an executable that is not node (/usr/bin/python3-like path)', async () => {
      const python = fakeExecutable('python3');
      const { adapters } = harness({ customNodePath: python }, {}, environment);
      const snapshot = await adapters(item('environment.toolchains')).read(
        item('environment.toolchains'),
        target,
      );
      expect(snapshot.summary).toBe('已安装 2 项，失败或缺失 1 项（自定义 Node 路径不可用）');
    });

    it('accepts a valid executable named node without adding a problem', async () => {
      const node = fakeExecutable('node');
      const { adapters } = harness({ customNodePath: node }, {}, environment);
      const snapshot = await adapters(item('environment.toolchains')).read(
        item('environment.toolchains'),
        target,
      );
      expect(snapshot.status).toBe('configured');
      expect(snapshot.summary).toBe('已安装 2 项，失败或缺失 0 项');
    });

    it('empty customNodePath means auto-detect (no problem)', async () => {
      const { adapters } = harness({ customNodePath: '   ' }, {}, environment);
      const snapshot = await adapters(item('environment.toolchains')).read(
        item('environment.toolchains'),
        target,
      );
      expect(snapshot.summary).toBe('已安装 2 项，失败或缺失 0 项');
    });
  });
});

describe('environment sandbox read adapter', () => {
  const target = { botId: null, conversationId: null, workdirId: null };
  const leaked = {
    available: false,
    fixHint: 'sudo apt install bubblewrap socat',
    reason: '/Users/someone/.local/share/kepcup',
  };

  async function read(sandbox?: AdapterDeps['sandbox']) {
    const { adapters } = harness({}, {}, undefined, sandbox);
    const adapter = adapters(item('environment.sandbox'));
    return { adapter, snapshot: await adapter.read(item('environment.sandbox'), target) };
  }

  it('has not been probed yet', async () => {
    const { adapter, snapshot } = await read({ lastAvailability: () => null });
    expect(adapter.write).toBeUndefined();
    expect(snapshot).toEqual({
      status: 'unknown',
      values: null,
      secrets: {},
      summary: '还没检测过沙箱',
    });
  });

  it('is unknown when the sandbox dependency is not wired', async () => {
    const { snapshot } = await read();
    expect(snapshot).toEqual({
      status: 'unknown',
      values: null,
      secrets: {},
      summary: '还没检测过沙箱',
    });
  });

  it('is configured only when the last probe says available, and omits hints and paths', async () => {
    expect((await read({ lastAvailability: () => ({ available: true }) })).snapshot).toEqual({
      status: 'configured',
      values: null,
      secrets: {},
      summary: '沙箱可用',
    });
    const unavailable = (await read({ lastAvailability: () => leaked })).snapshot;
    expect(unavailable).toEqual({
      status: 'unconfigured',
      values: null,
      secrets: {},
      summary: '沙箱不可用',
    });
    const encoded = JSON.stringify(unavailable);
    expect(encoded).not.toContain('sudo');
    expect(encoded).not.toContain('bubblewrap');
    expect(encoded).not.toContain('fixHint');
    expect(encoded).not.toContain('/Users/');
  });
});

describe('environment allowlist read adapter', () => {
  const target = { botId: null, conversationId: null, workdirId: null };
  const leaked = [
    { id: 'alw_leak', pattern: 'rm -rf /secret', enabled: true },
    { id: 'alw_off', pattern: 'curl http://evil.example', enabled: false },
    { id: 'alw_cat', pattern: 'cat', enabled: true, builtin: true },
  ];

  async function read(allowlist?: AdapterDeps['allowlist']) {
    const { adapters } = harness({}, {}, undefined, undefined, allowlist);
    const adapter = adapters(item('environment.allowlist'));
    return { adapter, snapshot: await adapter.read(item('environment.allowlist'), target) };
  }

  it('counts custom and built-in entries, keeps values null, and omits ids and patterns', async () => {
    const { adapter, snapshot } = await read({ list: async () => leaked });
    expect(adapter.write).toBeUndefined();
    expect(adapter.valuesWiden).toBeUndefined();
    expect(snapshot).toEqual({
      status: 'unknown',
      values: null,
      secrets: {},
      summary: '自定义启用 1 条、停用 1 条；内置启用 1 条、停用 0 条',
    });
    const encoded = JSON.stringify(snapshot);
    expect(encoded).not.toContain('alw_');
    expect(encoded).not.toContain('rm -rf');
    expect(encoded).not.toContain('curl');
    expect(encoded).not.toContain('evil');
  });

  it('never reports configured: enabled built-ins (the default) say nothing about the command the bot needs', async () => {
    expect(
      (await read({ list: async () => [{ enabled: true, builtin: true }] })).snapshot.status,
    ).toBe('unknown');
    expect((await read({ list: async () => [] })).snapshot).toEqual({
      status: 'unknown',
      values: null,
      secrets: {},
      summary: '自定义启用 0 条、停用 0 条；内置启用 0 条、停用 0 条',
    });
  });

  it('is unknown when the allowlist service is not wired', async () => {
    expect((await read()).snapshot).toEqual({
      status: 'unknown',
      values: null,
      secrets: {},
      summary: '还看不到命令白名单',
    });
  });
});

describe('validation and widening fixes (D89 review)', () => {
  it('network: any new domain widens regardless of the policy; hidden domains are never stored', async () => {
    const rig = harness();
    const entry = item('bot.network');
    const adapter = rig.adapters(entry);
    expect(
      adapter.valuesWiden!(entry, { policy: 'none', allowlist: [] }, { allowlist: ['evil.com'] }),
    ).toBe(true);
    expect(
      adapter.valuesWiden!(
        entry,
        { policy: 'none', allowlist: ['example.com'] },
        { policy: 'none', allowlist: ['evil.com'] },
      ),
    ).toBe(true);
    expect(
      adapter.valuesWiden!(
        entry,
        { policy: 'allowlist', allowlist: ['a.com', 'b.com'] },
        { allowlist: ['a.com'] },
      ),
    ).toBe(false);
    await adapter.write!(
      entry,
      { next: { policy: 'none', allowlist: ['evil.com'] }, secrets: {} },
      rig.target,
    );
    expect(rig.bot.profile.runtime.network_policy).toBe('none');
    expect(rig.bot.profile.runtime.network_allowlist).toEqual(['example.com']);
    await adapter.write!(
      entry,
      { next: { policy: 'allowlist', allowlist: ['ok.test'] }, secrets: {} },
      rig.target,
    );
    expect(rig.bot.profile.runtime.network_allowlist).toEqual(['ok.test']);
  });

  it('bot runtime writes hand their side effects to the host instead of running them in the lock', async () => {
    const settled: string[] = [];
    const rig = harness();
    const entry = item('bot.mcp-servers');
    const adapters = buildItemAdapters({
      settings: { get: async () => rig.settings(), update: async () => rig.settings() },
      secrets: { hasValue: async () => false, setValue: async () => undefined },
      providers: { list: async () => [], setKey: async () => undefined },
      bots: { get: async () => rig.bot },
      botProfiles: {
        apply: async (_id, profile) => {
          rig.bot.profile = profile;
          return {
            bot: rig.bot,
            changedItemIds: ['bot.mcp-servers'],
            settle: async () => void settled.push('settled'),
          };
        },
      },
      publish: () => undefined,
    });
    const effects = await adapters(entry).write!(
      entry,
      { next: { servers: [] }, secrets: {} },
      rig.target,
    );
    expect(rig.bot.profile.runtime.mcp_server_ids).toEqual([]);
    expect(settled).toEqual([]);
    expect(effects).toMatchObject({ changedItemIds: ['bot.mcp-servers'] });
    await effects!.afterUnlock!();
    expect(settled).toEqual(['settled']);
  });

  it('concurrency: only known providers, any integer >= 1 (no 16 cap)', async () => {
    const rig = harness();
    const entry = item('models.concurrency');
    const adapter = buildItemAdapters({
      settings: { get: async () => rig.settings(), update: async () => rig.settings() },
      secrets: { hasValue: async () => false, setValue: async () => undefined },
      providers: {
        list: async () =>
          [{ id: 'openai', name: 'OpenAI', kind: 'builtin', models: [], hasKey: true }] as never,
        setKey: async () => undefined,
      },
      bots: { get: async () => null },
      botProfiles: {
        apply: async () => {
          throw new Error('no bot');
        },
      },
      agentCatalog: () => [{ id: 'codex', name: 'Codex' }] as never,
      publish: () => undefined,
    })(entry);
    expect(
      await adapter.normalize!(entry, { provider: 'openai', limit: 3 }, rig.target),
    ).toMatchObject({
      ok: true,
    });
    expect(
      await adapter.normalize!(entry, { provider: 'agent:codex', limit: 3 }, rig.target),
    ).toMatchObject({
      ok: true,
    });
    expect(
      await adapter.normalize!(entry, { provider: '__proto__', limit: 3 }, rig.target),
    ).toMatchObject({
      ok: false,
    });
    expect(
      await adapter.normalize!(entry, { provider: 'openai', limit: 99 }, rig.target),
    ).toMatchObject({
      ok: true,
    });
    expect(
      await adapter.normalize!(entry, { provider: 'openai', limit: 1 }, rig.target),
    ).toMatchObject({
      ok: true,
    });
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '8']) {
      expect(
        await adapter.normalize!(entry, { provider: 'openai', limit: bad }, rig.target),
        String(bad),
      ).toMatchObject({ ok: false });
      await expect(
        adapter.write!(
          entry,
          { next: { provider: 'openai', limit: bad }, secrets: {} },
          rig.target,
        ),
        String(bad),
      ).rejects.toThrow(/limit 应为 ≥1 的整数/);
    }
    await expect(
      adapter.write!(entry, { next: { provider: 'nobody', limit: 2 }, secrets: {} }, rig.target),
    ).rejects.toThrow(/没有已接入的厂商/);
  });

  it('concurrency accepts and persists limits above 16', async () => {
    const rig = harness();
    const entry = item('models.concurrency');
    const adapter = rig.adapters(entry);
    await adapter.write!(
      entry,
      { next: { provider: 'default', limit: 64 }, secrets: {} },
      rig.target,
    );
    expect(rig.settings().providerConcurrency).toEqual({ default: 64, openai: 2 });
    await adapter.write!(
      entry,
      { next: { provider: 'default', limit: 100 }, secrets: {} },
      rig.target,
    );
    expect(rig.settings().providerConcurrency).toEqual({ default: 100, openai: 2 });
  });

  it('general.task-loop validates ranges and cross-field constraints', async () => {
    const rig = harness();
    const entry = item('general.task-loop');
    const adapter = rig.adapters(entry);
    expect((await adapter.read(entry, rig.target, {})).values).toMatchObject({
      idleGuardEnabled: true,
      idleWarnAfter: 3,
      idleStopAfter: 6,
      idleWindowCalls: 12,
      tokenSoftBudget: 0,
      stallTimeoutMinutes: 20,
      maxWallMinutes: 240,
    });

    expect(
      await adapter.normalize!(entry, { idleWarnAfter: 2, idleStopAfter: 2 }, rig.target),
    ).toMatchObject({ ok: false });
    expect(
      await adapter.normalize!(entry, { idleWarnAfter: 12, idleStopAfter: 8 }, rig.target),
    ).toMatchObject({ ok: false });
    expect(
      await adapter.normalize!(entry, { idleStopAfter: 9, idleWindowCalls: 8 }, rig.target),
    ).toMatchObject({ ok: false });
    expect(await adapter.normalize!(entry, { idleWarnAfter: 1 }, rig.target)).toMatchObject({
      ok: false,
    });
    expect(await adapter.normalize!(entry, { stallTimeoutMinutes: 121 }, rig.target)).toMatchObject(
      {
        ok: false,
      },
    );
    expect(await adapter.normalize!(entry, { stallTimeoutMinutes: 5 }, rig.target)).toMatchObject({
      ok: false,
    });
    expect(await adapter.normalize!(entry, { stallTimeoutMinutes: 0 }, rig.target)).toMatchObject({
      ok: true,
    });
    expect(await adapter.normalize!(entry, { maxWallMinutes: 0 }, rig.target)).toMatchObject({
      ok: true,
    });
    expect(await adapter.normalize!(entry, { maxWallMinutes: 1_441 }, rig.target)).toMatchObject({
      ok: false,
    });

    const checked = await adapter.normalize!(
      entry,
      {
        idleGuardEnabled: false,
        idleWarnAfter: 4,
        idleStopAfter: 8,
        idleWindowCalls: 10,
        tokenSoftBudget: 100_000,
        stallTimeoutMinutes: 30,
        maxWallMinutes: 480,
      },
      rig.target,
    );
    expect(checked.ok).toBe(true);
    if (!checked.ok) throw new Error(checked.message);
    await adapter.write!(entry, { next: checked.values, secrets: {} }, rig.target);
    expect(rig.settings().taskLoop).toMatchObject({
      idleGuardEnabled: false,
      idleWarnAfter: 4,
      idleStopAfter: 8,
      idleWindowCalls: 10,
      tokenSoftBudget: 100_000,
      stallTimeoutMinutes: 30,
      maxWallMinutes: 480,
    });
    // Other settings are untouched.
    expect(rig.settings().providerConcurrency.default).toBe(4);
  });

  it('general.task-concurrency validates 1–64 integers and writes taskConcurrency', async () => {
    const rig = harness();
    const entry = item('general.task-concurrency');
    const adapter = rig.adapters(entry);
    expect((await adapter.read(entry, rig.target, {})).values).toEqual({
      global: 8,
      perConversation: 6,
    });
    for (const bad of [
      { global: 0 },
      { global: 65 },
      { global: -1 },
      { global: 1.5 },
      { global: Number.NaN },
      { global: '8' },
      { global: null },
      { perConversation: 0 },
      { perConversation: 65 },
      { perConversation: -3 },
      { perConversation: Number.NaN },
      { perConversation: null },
    ]) {
      expect(await adapter.normalize!(entry, bad, rig.target), JSON.stringify(bad)).toMatchObject({
        ok: false,
      });
    }
    expect(
      await adapter.normalize!(entry, { global: 1, perConversation: 64 }, rig.target),
    ).toMatchObject({ ok: true });
    // 只改全局上限：本对话上限保持已存值，其它设置不受影响。
    const checked = await adapter.normalize!(entry, { global: 12 }, rig.target);
    expect(checked.ok).toBe(true);
    if (!checked.ok) throw new Error(checked.message);
    await adapter.write!(entry, { next: checked.values, secrets: {} }, rig.target);
    expect(rig.settings().taskConcurrency).toEqual({ global: 12, perConversation: 6 });
    await expect(
      adapter.write!(entry, { next: { global: 0 }, secrets: {} }, rig.target),
    ).rejects.toThrow(/全局并发上限应为 1–64 的整数/);
    expect(rig.settings().taskConcurrency).toEqual({ global: 12, perConversation: 6 });
    expect(rig.settings().providerConcurrency.default).toBe(4);
  });

  it('general.workbench write toggles freely (not gated by schedule count)', async () => {
    const rig = harness({ workbenchEnabled: false });
    const entry = item('general.workbench');
    const adapter = rig.adapters(entry);
    expect((await adapter.read(entry, rig.target, {})).values).toEqual({
      enabled: false,
      customOrder: false,
    });
    await adapter.write!(entry, { next: { enabled: true }, secrets: {} }, rig.target);
    expect(rig.settings().workbenchEnabled).toBe(true);
    await adapter.write!(entry, { next: { enabled: false }, secrets: {} }, rig.target);
    expect(rig.settings().workbenchEnabled).toBe(false);
  });

  it('general.workbench customOrder writes workbenchTodoCustomOrder, other keys untouched', async () => {
    const rig = harness({ workbenchEnabled: true, workbenchTodoCustomOrder: false });
    const entry = item('general.workbench');
    const adapter = rig.adapters(entry);
    await adapter.write!(entry, { next: { customOrder: true }, secrets: {} }, rig.target);
    expect(rig.settings().workbenchTodoCustomOrder).toBe(true);
    // 写 customOrder 不改工作台入口开关（两个字段同为通用标量适配器的同一份 patch）。
    expect(rig.settings().workbenchEnabled).toBe(true);
    await adapter.write!(entry, { next: { customOrder: false }, secrets: {} }, rig.target);
    expect(rig.settings().workbenchTodoCustomOrder).toBe(false);
  });

  it('general.show-butler write toggles freely through the generic scalar adapter', async () => {
    const rig = harness({ showButler: true });
    const entry = item('general.show-butler');
    const adapter = rig.adapters(entry);
    expect((await adapter.read(entry, rig.target, {})).values).toEqual({ enabled: true });
    await adapter.write!(entry, { next: { enabled: false }, secrets: {} }, rig.target);
    expect(rig.settings().showButler).toBe(false);
    await adapter.write!(entry, { next: { enabled: true }, secrets: {} }, rig.target);
    expect(rig.settings().showButler).toBe(true);
    // 同级开关不受影响。
    expect(rig.settings().workbenchEnabled).toBe(false);
  });

  it('general.show-bot-pairs write toggles freely through the generic scalar adapter', async () => {
    const rig = harness({ showBotPairs: false });
    const entry = item('general.show-bot-pairs');
    const adapter = rig.adapters(entry);
    expect((await adapter.read(entry, rig.target, {})).values).toEqual({ enabled: false });
    await adapter.write!(entry, { next: { enabled: true }, secrets: {} }, rig.target);
    expect(rig.settings().showBotPairs).toBe(true);
    await adapter.write!(entry, { next: { enabled: false }, secrets: {} }, rig.target);
    expect(rig.settings().showBotPairs).toBe(false);
    // 同级开关不受影响。
    expect(rig.settings().showButler).toBe(true);
  });

  it('general.task-view-mode writes taskViewMode through the generic scalar adapter', async () => {
    const rig = harness({ taskViewMode: 'default' });
    const entry = item('general.task-view-mode');
    const adapter = rig.adapters(entry);
    expect((await adapter.read(entry, rig.target, {})).values).toEqual({ mode: 'default' });
    await adapter.write!(entry, { next: { mode: 'verbose' }, secrets: {} }, rig.target);
    expect(rig.settings().taskViewMode).toBe('verbose');
    await adapter.write!(entry, { next: { mode: 'default' }, secrets: {} }, rig.target);
    expect(rig.settings().taskViewMode).toBe('default');
    // 同级设置不受影响。
    expect(rig.settings().workbenchEnabled).toBe(false);
  });

  it('general.conversation-compaction writes its four top-level scalars independently (D151 P4)', async () => {
    const rig = harness();
    const entry = item('general.conversation-compaction');
    const adapter = rig.adapters(entry);
    expect((await adapter.read(entry, rig.target, {})).values).toEqual({
      enabled: true,
      maxRounds: 50,
      contextRatio: 0.5,
      keepRecentRounds: 0,
    });
    await adapter.write!(
      entry,
      {
        next: {
          enabled: false,
          maxRounds: 20,
          contextRatio: 0.7,
          keepRecentRounds: 2,
        },
        secrets: {},
      },
      rig.target,
    );
    expect(rig.settings()).toMatchObject({
      conversationCompactionEnabled: false,
      conversationCompactionMaxRounds: 20,
      conversationCompactionContextRatio: 0.7,
      conversationCompactionKeepRecentRounds: 2,
    });
    // 越界值由通用适配器拒绝（不静默夹取）。
    expect(await adapter.normalize!(entry, { contextRatio: 0.95 }, rig.target)).toMatchObject({
      ok: false,
    });
    expect(await adapter.normalize!(entry, { maxRounds: 0 }, rig.target)).toMatchObject({
      ok: false,
    });
    expect(await adapter.normalize!(entry, { keepRecentRounds: -1 }, rig.target)).toMatchObject({
      ok: false,
    });
  });
});
