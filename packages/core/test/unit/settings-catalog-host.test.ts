import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  AppError,
  SETTING_CARD_EVENT,
  SETTING_CARDS_PER_RUN_MAX,
  SETTING_CARD_DECLINE_WINDOW_MS,
  SETTING_RECEIPT_UNDO_WINDOW_MS,
  type AgentCatalogEntry,
  type Bot,
  type MailAccount,
  type Message,
  type PluginInstanceSummary,
  type PluginSummary,
  type ProviderInfo,
  type SettingCardContent,
  type SettingCardResolved,
  type SetupRequirement,
} from '@kepcup/shared';
import { botProfile } from '@kepcup/testkit';
import { openDatabase, type SqliteDatabase } from '../../src/infra/db.js';
import { deriveKey, KEY_INFO } from '../../src/infra/crypto.js';
import { createSqliteDatabase } from '../../src/data/index.js';
import { runMigrations } from '../../src/infra/migrate.js';
import { migrationsUrl } from '../../src/start.js';
import { MessagesService } from '../../src/domain/messages.js';
import { SettingsService } from '../../src/domain/settings.js';
import type { AdapterDeps } from '../../src/settings/adapters.js';
import {
  SettingsCatalogHost,
  type SettingsCatalogHostDeps,
  type SettingsRunContext,
} from '../../src/settings/host.js';
import { SettingsWriteLock } from '../../src/settings/write-lock.js';
import {
  applyBotProfileUpdate,
  createPermissionEffects,
} from '../../src/settings/bot-profile-update.js';
import type { PermissionRevokedEvent } from '../../src/permissions/revocations.js';
import {
  TRUSTED_TOOLS,
  UNTRUSTED_TOOLS,
  isUntrustedReadTool,
  triggerCarriesUntrusted,
  triggerFromUser,
} from '../../src/settings/context.js';
import { CLASSIFIED_BUILTIN_TOOLS } from '../../src/agent/effects/classify.js';
import { renderSettingCardLine } from '../../src/settings/render.js';
import { buildSettingsTools } from '../../src/tools/settings-tools.js';
import type { RunIdentity } from '../../src/agent/types.js';
import { insertProjectConversation } from '../support/projects.js';

/**
 * 对话内应用设置的 core 宿主（todo/conversational-app-setup.md §4.1 / §5 / §6）：条目级 CAS、
 * 脱敏读取、档位上下文、设置卡的防刷屏 / 顶替 / 拒绝退避、回执卡撤销与唤醒。
 */

const dir = mkdtempSync(path.join(tmpdir(), 'settings-catalog-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const SECRET = 'sk-super-secret-value';

interface Rig {
  db: SqliteDatabase;
  host: SettingsCatalogHost;
  settings: SettingsService;
  messages: MessagesService;
  secrets: Map<string, string>;
  bots: Map<string, Bot>;
  published: Array<{ event: string; payload: unknown }>;
  wakes: Array<{
    botId: string;
    conversationId: string;
    text: string;
    resolved: SettingCardResolved;
  }>;
  clock: { now: () => number; advance: (ms: number) => void };
  conversationId: string;
  groupId: string;
  tainted: Set<string>;
  /** `mcp.servers` 写入后的撤销（旧 → 新里被停掉的服务 id）。 */
  mcpRevoked: string[][];
  /** 真实 `applyBotProfileUpdate` 发出的撤销事件（`realBotProfiles` 时）。 */
  revocations: PermissionRevokedEvent[];
  /** 浏览器资料切换后关页面 / 中断的 Bot（`realBotProfiles` 时）。 */
  profileSwitches: string[];
}

let rigCount = 0;

function makeBot(id: string, overrides: Partial<Bot['profile']['runtime']> = {}): Bot {
  const profile = botProfile({ name: id });
  return {
    id,
    name: id,
    bio: '',
    status: 'active',
    systemRole: null,
    setupState: 'done',
    profile: { ...profile, runtime: { ...profile.runtime, ...overrides } },
  } as unknown as Bot;
}

async function makeRig(
  extras: {
    appConnections?: AdapterDeps['appConnections'];
    environment?: AdapterDeps['environment'];
    sandbox?: AdapterDeps['sandbox'];
    allowlist?: AdapterDeps['allowlist'];
    skills?: AdapterDeps['skills'];
    /** 直聊会话绑定的工作目录（workdir.* 条目的作用对象）。 */
    workdirId?: string;
    workdirs?: AdapterDeps['workdirs'];
    /** Bot 条目写入走真实的 `applyBotProfileUpdate`（校验 + 锁外中断 / 收回授权）。 */
    realBotProfiles?: boolean;
    oauthClients?: AdapterDeps['oauthClients'];
    fileGrants?: AdapterDeps['fileGrants'];
    schedules?: AdapterDeps['schedules'];
    watches?: AdapterDeps['watches'];
    plugins?: AdapterDeps['plugins'];
    mail?: AdapterDeps['mail'];
  } = {},
): Promise<Rig> {
  const home = path.join(dir, `home-${rigCount++}`);
  mkdirSync(home, { recursive: true });
  const db = openDatabase({
    path: path.join(home, 'main.db'),
    key: deriveKey(Buffer.alloc(32, 7), KEY_INFO.mainDb),
  });
  runMigrations(db, migrationsUrl('main'));
  let now = 1_800_000_000_000;
  const clock = { now: () => now, advance: (ms: number) => void (now += ms) };
  const conversationId = `conv_${rigCount}`;
  const groupId = `group_${rigCount}`;
  db.prepare('insert into conversations (id, type, last_seq, created_at) values (?, ?, 0, ?)').run(
    conversationId,
    'direct',
    now,
  );
  db.prepare(
    "insert into bots (id, name, profile_json, status, created_at, updated_at) values ('bot_a', 'A', '{}', 'active', 0, 0)",
  ).run();
  insertProjectConversation(db, { id: groupId, title: '项目群', leadBotId: 'bot_a' });
  const handle = createSqliteDatabase(db);
  const settings = new SettingsService(handle, clock);
  await settings.update({
    modelProviders: [
      {
        id: 'custom:mock',
        vendor: null,
        name: 'Mock',
        baseUrl: 'http://127.0.0.1:1/v1',
        enabled: true,
        models: [
          {
            id: 'mock-main',
            name: 'Mock Main',
            contextWindow: 1000,
            input: ['text'],
            output: ['text'],
          },
          {
            id: 'mock-alt',
            name: 'Mock Alt',
            contextWindow: 1000,
            input: ['text'],
            output: ['text'],
          },
          {
            id: 'mock-x',
            name: 'Mock X',
            contextWindow: 1000,
            input: ['text'],
            output: ['text'],
          },
        ],
      },
      {
        id: 'dashscope',
        vendor: 'dashscope',
        name: '阿里云百炼',
        baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        enabled: true,
        models: [{ id: 'qwen-image', contextWindow: 128000, input: ['text'], output: ['image'] }],
      },
    ],
    defaultMainModel: 'custom:mock/mock-main',
    defaultLightModel: 'custom:mock/mock-alt',
  });
  const secrets = new Map<string, string>([['provider:custom:mock', SECRET]]);
  const providers = (): ProviderInfo[] => [
    {
      id: 'custom:mock',
      name: 'Mock',
      kind: 'custom',
      enabled: true,
      models: [
        {
          id: 'mock-main',
          name: 'Mock Main',
          contextWindow: 1000,
          input: ['text'],
          output: ['text'],
          capabilities: ['chat'],
        },
        {
          id: 'mock-alt',
          name: 'Mock Alt',
          contextWindow: 1000,
          input: ['text'],
          output: ['text'],
          capabilities: ['chat'],
        },
        {
          id: 'mock-x',
          name: 'Mock X',
          contextWindow: 1000,
          input: ['text'],
          output: ['text'],
          capabilities: ['chat'],
        },
      ],
      hasKey: secrets.has('provider:custom:mock'),
      keyPreviews: secrets.has('provider:custom:mock')
        ? [{ mask: 'sk-.......1234', enabled: true }]
        : [],
    },
    {
      id: 'dashscope',
      name: '阿里云百炼',
      kind: 'vendor',
      vendor: 'dashscope',
      enabled: true,
      models: [
        {
          id: 'qwen-image',
          name: 'qwen-image',
          contextWindow: 128000,
          input: ['text'],
          output: ['image'],
          capabilities: ['image'],
        },
      ],
      hasKey: secrets.has('provider:dashscope'),
      keyPreviews: secrets.has('provider:dashscope')
        ? [{ mask: 'sk-.......5678', enabled: true }]
        : [],
    },
    {
      id: 'openai',
      name: 'OpenAI',
      kind: 'builtin',
      enabled: true,
      models: [
        {
          id: 'gpt-x',
          name: 'GPT X',
          contextWindow: 1000,
          input: ['text'],
          output: ['text'],
          capabilities: ['chat'],
        },
      ],
      hasKey: secrets.has('provider:openai'),
      keyPreviews: secrets.has('provider:openai')
        ? [{ mask: 'sk-.......9012', enabled: true }]
        : [],
    },
  ];
  const bots = new Map<string, Bot>([
    ['bot_a', makeBot('bot_a')],
    ['bot_b', makeBot('bot_b')],
  ]);
  const messages = new MessagesService(handle, clock);
  const published: Rig['published'] = [];
  const wakes: Rig['wakes'] = [];
  const tainted = new Set<string>();
  const mcpRevoked: string[][] = [];
  const revocations: PermissionRevokedEvent[] = [];
  const profileSwitches: string[] = [];
  const catalog = [
    { id: 'agent-a', name: 'Agent A' },
    { id: 'agent-b', name: 'Agent B' },
  ] as never as AgentCatalogEntry[];
  const realBotProfiles: AdapterDeps['botProfiles'] = {
    apply: async (botId, profile) =>
      applyBotProfileUpdate(
        {
          bots: {
            getOrThrow: async (id) => {
              const found = bots.get(id);
              if (found === undefined) throw new Error(`no bot ${id}`);
              return found;
            },
            update: async (id, next) => {
              const updated = { ...bots.get(id)!, profile: next } as Bot;
              bots.set(id, updated);
              return updated;
            },
          },
          settings,
          agentCatalog: () => catalog,
          browserProfiles: {
            assertSelectable: async (next, previous) => {
              if (next.length === 0 || next === previous) return;
              if (!(await settings.get()).browserProfiles.some((entry) => entry.id === next)) {
                throw new AppError('NOT_FOUND', `浏览器资料 ${next} 不存在`);
              }
            },
            profileKeyFor: async (id) =>
              `${id}:${bots.get(id)?.profile.runtime.browser_profile ?? ''}`,
            onBotProfileChanged: async (id) => {
              profileSwitches.push(id);
              return 1;
            },
          },
          effects: createPermissionEffects({
            revocations: {
              emit: async (event) => {
                revocations.push(event);
                return 1;
              },
            },
            publish: (event, payload) => void published.push({ event, payload }),
            listBots: async () => [...bots.values()],
          }),
          publish: (event, payload) => void published.push({ event, payload }),
        },
        botId,
        profile,
      ),
  };
  const conversationsDeps: NonNullable<AdapterDeps['conversations']> &
    SettingsCatalogHostDeps['conversations'] = {
    get: async (id) =>
      id === conversationId
        ? { title: null, type: 'direct', workdirId: extras.workdirId ?? null }
        : id === groupId
          ? { title: '项目群', type: 'project', workdirId: null }
          : null,
    memberBotIds: async (id) => (id === groupId ? ['bot_a'] : []),
  };
  const host = new SettingsCatalogHost({
    db: handle,
    messages,
    clock,
    logger: { warn: () => {}, info: () => {} } as never,
    lock: new SettingsWriteLock(),
    settings,
    secrets: {
      hasValue: async (name) => secrets.has(name),
      setValue: async (name, value) => void secrets.set(name, value),
    },
    providers: {
      list: async () => providers(),
      setKey: async (provider, key) => void secrets.set(`provider:${provider}`, key),
    },
    bots: {
      get: async (id) => bots.get(id) ?? null,
    },
    botProfiles:
      extras.realBotProfiles === true
        ? realBotProfiles
        : {
            apply: async (id, profile) => {
              const next = { ...bots.get(id)!, profile } as Bot;
              bots.set(id, next);
              published.push({ event: 'bot.updated', payload: { bot: next } });
              return { bot: next, changedItemIds: [], settle: async () => undefined };
            },
          },
    conversations: conversationsDeps,
    taint: { isTainted: async (botId, conv) => tainted.has(`${botId}:${conv}`) },
    agentCatalog: () => catalog,
    publish: (event, payload) => void published.push({ event, payload }),
    wake: (input) => void wakes.push(input),
    mcpServers: {
      revokeChanges: (previous, next) =>
        void mcpRevoked.push(
          previous
            .filter(
              (server) =>
                server.enabled && next.find((entry) => entry.id === server.id)?.enabled !== true,
            )
            .map((server) => server.id),
        ),
    },
    ...(extras.appConnections !== undefined ? { appConnections: extras.appConnections } : {}),
    ...(extras.environment !== undefined ? { environment: extras.environment } : {}),
    ...(extras.sandbox !== undefined ? { sandbox: extras.sandbox } : {}),
    ...(extras.allowlist !== undefined ? { allowlist: extras.allowlist } : {}),
    ...(extras.skills !== undefined ? { skills: extras.skills } : {}),
    ...(extras.workdirs !== undefined ? { workdirs: extras.workdirs } : {}),
    ...(extras.oauthClients !== undefined ? { oauthClients: extras.oauthClients } : {}),
    ...(extras.fileGrants !== undefined ? { fileGrants: extras.fileGrants } : {}),
    ...(extras.schedules !== undefined ? { schedules: extras.schedules } : {}),
    ...(extras.watches !== undefined ? { watches: extras.watches } : {}),
    ...(extras.plugins !== undefined ? { plugins: extras.plugins } : {}),
    ...(extras.mail !== undefined ? { mail: extras.mail } : {}),
  });
  return {
    db,
    host,
    settings,
    messages,
    secrets,
    bots,
    published,
    wakes,
    clock,
    conversationId,
    groupId,
    tainted,
    mcpRevoked,
    revocations,
    profileSwitches,
  };
}

let runCount = 0;

function runCtx(
  rig: Rig,
  over: Partial<Omit<SettingsRunContext, 'identity'>> & {
    loopType?: 'turn' | 'task';
    conversationId?: string;
    botId?: string;
    runId?: string;
    untrusted?: boolean;
  } = {},
): SettingsRunContext & { setup: SetupRequirement[] } {
  const identity: RunIdentity = {
    runId: over.runId ?? `run_${runCount++}`,
    botId: over.botId ?? 'bot_a',
    conversationId: over.conversationId ?? rig.conversationId,
    loopType: over.loopType ?? 'turn',
  };
  const setup: SetupRequirement[] = [];
  return {
    identity,
    triggerReason: over.triggerReason ?? (identity.loopType === 'task' ? 'task' : 'direct'),
    triggerFromUser: over.triggerFromUser ?? identity.loopType !== 'task',
    isProject: over.isProject ?? identity.conversationId === rig.groupId,
    isButler: over.isButler ?? false,
    touchedUntrusted: over.touchedUntrusted ?? (() => over.untrusted === true),
    ...(over.externalEngine !== undefined ? { externalEngine: over.externalEngine } : {}),
    onSetupRequired: (requirement) => void setup.push(requirement),
    setup,
  };
}

async function cardOf(rig: Rig, messageId: string): Promise<SettingCardContent> {
  const message = (await rig.messages.getById(messageId))!;
  return (message.content as { setting: SettingCardContent }).setting;
}

async function cards(rig: Rig, conversationId = rig.conversationId): Promise<Message[]> {
  return (await rig.messages.list(conversationId, { limit: 200 })).filter(
    (message) => (message.content as { event?: string }).event === 'setting_card',
  );
}

function messageIdIn(text: string): string {
  const match = /msg_[A-Za-z0-9]+/.exec(text);
  if (match === null) throw new Error(`no message id in: ${text}`);
  return match[0];
}

describe('settings catalog: mode context helpers', () => {
  const user = { senderType: 'user', kind: 'text', content: { text: 'hi' } } as unknown as Message;
  const otherBot = {
    senderType: 'bot',
    kind: 'text',
    content: { text: 'hi' },
  } as unknown as Message;
  const widget = {
    senderType: 'user',
    kind: 'text',
    content: { text: 'hi', origin: 'widget', widgetId: 'w' },
  } as unknown as Message;
  const delegated = {
    senderType: 'user',
    kind: 'text',
    content: { text: 'hi', origin: 'delegation' },
  } as unknown as Message;
  const mailAlert = {
    senderType: 'system',
    kind: 'system_event',
    content: { event: 'mail_alert', text: 'new mail', internal: true },
  } as unknown as Message;

  it('only the user themself counts as the trigger sender', () => {
    expect(triggerFromUser({ messages: [user] })).toBe(true);
    expect(triggerFromUser({ messages: [user, otherBot] })).toBe(false);
    expect(triggerFromUser({ messages: [otherBot] })).toBe(false);
    expect(triggerFromUser({ messages: [widget] })).toBe(false);
    expect(triggerFromUser({ messages: [delegated] })).toBe(false);
    expect(triggerFromUser({ messages: [mailAlert] })).toBe(false);
    expect(triggerFromUser({ messages: [] })).toBe(false);
    // A merged batch with a non-direct part (e.g. a watch alert) is not the user's.
    expect(triggerFromUser({ messages: [user], partReasons: ['direct', 'watch'] })).toBe(false);
    expect(triggerFromUser({ messages: [user], partReasons: ['direct', 'mention'] })).toBe(true);
  });

  it('classifies untrusted-content reads', () => {
    for (const name of [
      'web_fetch',
      'web_search',
      'mail_read',
      'mail_search',
      'browser_snapshot',
      'browser_screenshot',
      'browser_open',
      'mcp_srv_lookup',
      'app_github_list_repos',
      'capability_search',
      'capability_call',
      'get_attachment',
    ]) {
      expect(isUntrustedReadTool(name), name).toBe(true);
    }
    for (const name of ['send_message', 'settings_read', 'app_request_connection', 'remember']) {
      expect(isUntrustedReadTool(name), name).toBe(false);
    }
    // Workspace files, history, memory, wiki and task results may carry foreign content.
    for (const name of [
      'read',
      'grep',
      'search_messages',
      'recall_memory',
      'wiki_read',
      'list_tasks',
      'get_run',
    ]) {
      expect(isUntrustedReadTool(name), name).toBe(true);
    }
    // Unknown / new tools default to untrusted.
    expect(isUntrustedReadTool('some_future_tool')).toBe(true);
  });

  it('every built-in tool is explicitly classified trusted or untrusted (new tools force a decision)', () => {
    const unclassified = CLASSIFIED_BUILTIN_TOOLS.filter(
      (name) => !TRUSTED_TOOLS.has(name) && !UNTRUSTED_TOOLS.has(name),
    );
    expect(unclassified).toEqual([]);
    expect([...TRUSTED_TOOLS].filter((name) => UNTRUSTED_TOOLS.has(name))).toEqual([]);
    // No stale names either.
    expect(
      [...TRUSTED_TOOLS, ...UNTRUSTED_TOOLS].filter(
        (name) => !CLASSIFIED_BUILTIN_TOOLS.includes(name),
      ),
    ).toEqual([]);
  });

  it('a trigger with attachments starts untrusted; task results / other bots are not the user', () => {
    expect(triggerCarriesUntrusted([{ ...user, attachments: [] } as Message])).toBe(false);
    expect(
      triggerCarriesUntrusted([{ ...user, attachments: [{ id: 'att_1' }] } as unknown as Message]),
    ).toBe(true);
    const taskResult = {
      senderType: 'bot',
      kind: 'text',
      content: { text: 'done', origin: 'task', taskId: 't_1' },
    } as unknown as Message;
    const taskEvent = {
      senderType: 'bot',
      kind: 'task_event',
      content: { phase: 'result' },
    } as unknown as Message;
    expect(triggerFromUser({ messages: [taskResult] })).toBe(false);
    expect(triggerFromUser({ messages: [taskEvent] })).toBe(false);
    expect(triggerFromUser({ messages: [user, taskEvent] })).toBe(false);
  });
});

describe('settings catalog host: reads', () => {
  it('settings_read never returns secrets and reports sensitive fields as configured / not', async () => {
    const rig = await makeRig();
    await rig.settings.update({
      capabilityModels: {
        ...(await rig.settings.get()).capabilityModels,
        tts: { provider: 'dashscope', model: 'qwen3-tts-flash' },
      },
    });
    rig.secrets.set('provider:dashscope', SECRET);
    const facade = rig.host.forRun(runCtx(rig));
    const read = await facade.read('capability.tts', undefined);
    expect(read.ok).toBe(true);
    expect(read.content).toContain('apiKey');
    expect(read.content).toContain('已配置');
    expect(read.content).toContain('qwen3-tts-flash');
    expect(read.content).not.toContain(SECRET);
    expect(Buffer.byteLength(read.content)).toBeLessThanOrEqual(4096);

    const models = await facade.read('models.default-main', undefined);
    expect(models.content).toContain('custom:mock/mock-alt');
    expect(models.content).toContain('本次修改方式：可直接修改');
    expect(models.content).not.toContain(SECRET);

    // A renderer item: core cannot see it.
    expect((await facade.read('general.theme', undefined)).content).toContain('状态未知');
    // A via-tool item: names the tool.
    expect((await facade.read('mail.account', undefined)).content).toContain('mail_request_setup');
    // Unknown id → candidates.
    const unknown = await facade.read('models.default-mian', undefined);
    expect(unknown.ok).toBe(false);
    expect(unknown.content).toContain('models.default-main');
  });

  it('settings_search: overview per group and a query hit with state + loosest mode, within 2KB', async () => {
    const rig = await makeRig();
    const facade = rig.host.forRun(runCtx(rig));
    const overview = await facade.search(undefined);
    expect(overview).toContain('- 模型：');
    expect(Buffer.byteLength(overview)).toBeLessThanOrEqual(2048);
    const hits = await facade.search('我想让你帮我朗读文字');
    expect(hits).toContain('capability.tts');
    expect(hits).toMatch(/capability\.tts｜语音合成模型｜[^\n]*｜未配置｜本次：出待填卡/);
    expect(Buffer.byteLength(hits)).toBeLessThanOrEqual(2048);
  });
});

describe('settings catalog host: settings_change and cards', () => {
  it('direct (whitelisted item, the user asked): writes, posts a receipt card, undo restores via CAS', async () => {
    const rig = await makeRig();
    const facade = rig.host.forRun(runCtx(rig));
    const result = await facade.change({
      id: 'models.default-main',
      values: { model: 'custom:mock/mock-alt' },
      reason: '用户想换个模型',
    });
    expect(result.ok).toBe(true);
    expect((await rig.settings.get()).defaultMainModel).toBe('custom:mock/mock-alt');
    const [receipt] = await cards(rig);
    const card = await cardOf(rig, receipt!.id);
    expect(card).toMatchObject({
      mode: 'direct',
      state: 'applied',
      before: { model: 'custom:mock/mock-main' },
      applied: { model: 'custom:mock/mock-alt' },
    });
    expect(card.undoUntil).toBe(rig.clock.now() + SETTING_RECEIPT_UNDO_WINDOW_MS);
    expect(rig.published.some((entry) => entry.event === 'settings.changed')).toBe(true);

    // A sibling field edited elsewhere meanwhile is not clobbered by the undo.
    await rig.settings.update({ defaultLightModel: 'custom:mock/mock-main' });
    const undone = await rig.host.undoCard(receipt!.id);
    expect(undone.status).toBe('reverted');
    expect((await rig.settings.get()).defaultMainModel).toBe('custom:mock/mock-main');
    expect((await rig.settings.get()).defaultLightModel).toBe('custom:mock/mock-main');
    expect((await cardOf(rig, receipt!.id)).state).toBe('reverted');
    // Undo never wakes the bot; it leaves a context line.
    expect(rig.wakes).toHaveLength(0);
    expect(
      renderSettingCardLine((await rig.messages.getById(receipt!.id))!, {
        selfBotId: 'bot_a',
        botNames: new Map(),
      }),
    ).toContain('用户撤销了你对「默认主模型」的修改');
  });

  it('undo reports a conflict instead of overwriting when the value changed since', async () => {
    const rig = await makeRig();
    const facade = rig.host.forRun(runCtx(rig));
    const result = await facade.change({
      id: 'models.default-main',
      values: { model: 'custom:mock/mock-alt' },
      reason: '换模型',
    });
    const receiptId = messageIdIn(result.content);
    // Changed again elsewhere (settings page) since the receipt.
    await rig.settings.update({ defaultMainModel: 'custom:mock/mock-x' });
    const undone = await rig.host.undoCard(receiptId);
    expect(undone).toEqual({ status: 'conflict', current: { model: 'custom:mock/mock-x' } });
    expect((await rig.settings.get()).defaultMainModel).toBe('custom:mock/mock-x');
    expect((await cardOf(rig, receiptId)).state).toBe('applied');
    // Past the undo window: refused.
    await rig.settings.update({ defaultMainModel: 'custom:mock/mock-alt' });
    rig.clock.advance(SETTING_RECEIPT_UNDO_WINDOW_MS + 1);
    await expect(rig.host.undoCard(receiptId)).rejects.toThrow('撤销已过期');
  });

  it('item-level CAS on capability models: applying one capability keeps a concurrent sibling edit', async () => {
    // DEV-133：capability.image / video 条目已删；CAS 口径用保留的 tts / asr 两项。
    const rig = await makeRig();
    rig.secrets.set('provider:dashscope', SECRET);
    await rig.settings.update({
      capabilityModels: {
        ...(await rig.settings.get()).capabilityModels,
        tts: { provider: 'dashscope', model: 'qwen3-tts-flash' },
      },
    });
    const facade = rig.host.forRun(runCtx(rig));
    const result = await facade.change({
      id: 'capability.tts',
      values: { model: 'dashscope/cosyvoice-v2' },
      reason: '换个更好的语音模型',
    });
    expect(result.ok).toBe(true);
    const cardId = messageIdIn(result.content);
    const card = await cardOf(rig, cardId);
    expect(card).toMatchObject({ mode: 'confirm', state: 'pending' });
    // Meanwhile the settings page changes the asr capability (whole-object save).
    await rig.settings.update({
      capabilityModels: {
        ...(await rig.settings.get()).capabilityModels,
        asr: { provider: 'dashscope', model: 'qwen3-asr-flash' },
      },
    });
    const applied = await rig.host.applyItem({
      itemId: 'capability.tts',
      values: card.proposed!,
      expected: card.before,
      messageId: cardId,
    });
    expect(applied.status).toBe('applied');
    const models = (await rig.settings.get()).capabilityModels;
    expect(models.tts).toEqual({ provider: 'dashscope', model: 'cosyvoice-v2' });
    expect(models.asr).toEqual({ provider: 'dashscope', model: 'qwen3-asr-flash' });
    expect((await cardOf(rig, cardId)).state).toBe('applied');
    expect(rig.wakes).toHaveLength(1);
    expect(rig.wakes[0]!.text).toContain('用户已应用「语音合成模型」');
    // A stale card (expected no longer matches) reports a conflict and does not write.
    const second = await facade.change({
      id: 'capability.tts',
      values: { model: 'dashscope/qwen3-tts-flash' },
      reason: '换回去',
    });
    const secondId = messageIdIn(second.content);
    await rig.settings.update({
      capabilityModels: {
        ...(await rig.settings.get()).capabilityModels,
        tts: { provider: 'dashscope', model: 'cosyvoice-v3-flash' },
      },
    });
    const conflict = await rig.host.applyItem({
      itemId: 'capability.tts',
      values: (await cardOf(rig, secondId)).proposed!,
      expected: (await cardOf(rig, secondId)).before,
      messageId: secondId,
    });
    expect(conflict).toMatchObject({
      status: 'conflict',
      current: { model: 'dashscope/cosyvoice-v3-flash' },
    });
    expect((await rig.settings.get()).capabilityModels.tts?.model).toBe('cosyvoice-v3-flash');
    expect((await cardOf(rig, secondId)).state).toBe('pending');
  });

  it('a card applied with a key stores it in secrets and never echoes it', async () => {
    const rig = await makeRig();
    const facade = rig.host.forRun(runCtx(rig));
    const result = await facade.change({ id: 'capability.tts', reason: '用户想朗读文字' });
    const cardId = messageIdIn(result.content);
    expect(await cardOf(rig, cardId)).toMatchObject({
      mode: 'form',
      proposed: null,
      state: 'pending',
    });
    const applied = await rig.host.applyItem({
      itemId: 'capability.tts',
      values: { provider: 'dashscope', model: 'dashscope/cosyvoice-v2', apiKey: SECRET },
      expected: (await cardOf(rig, cardId)).before,
      messageId: cardId,
    });
    expect(applied.status).toBe('applied');
    expect(JSON.stringify(applied)).not.toContain(SECRET);
    expect(rig.secrets.get('provider:dashscope')).toBe(SECRET);
    expect(JSON.stringify(await rig.messages.getById(cardId))).not.toContain(SECRET);
    expect(JSON.stringify(rig.wakes)).not.toContain(SECRET);
  });

  it('rejects sensitive values and redirects via-tool items', async () => {
    const rig = await makeRig();
    const facade = rig.host.forRun(runCtx(rig));
    const secret = await facade.change({
      id: 'capability.tts',
      values: { provider: 'dashscope', apiKey: 'sk-from-chat' },
      reason: '用户给了 key',
    });
    expect(secret.ok).toBe(false);
    expect(secret.content).toContain('不能带敏感字段');
    const via = await facade.change({ id: 'mail.account', reason: '接管邮箱' });
    expect(via.ok).toBe(false);
    expect(via.content).toContain('mail_request_setup');
    expect(await cards(rig)).toHaveLength(0);
  });

  it('mail plugin / configured mailbox each get their own form card', async () => {
    const mailbox = {
      id: 'mal_1',
      address: 'work@example.com',
      label: '工作',
      provider: 'custom',
      imapHost: 'imap.example.com',
      imapPort: 993,
      imapSecure: 'ssl',
      smtpHost: 'smtp.example.com',
      smtpPort: 465,
      smtpSecure: 'ssl',
      username: 'work@example.com',
      mode: 'auto',
      pollIntervalSec: 300,
      status: 'idle',
      listen: 'idle',
      lastError: null,
      lastOkAt: null,
      unseenCount: null,
      botIds: ['bot_a', 'bot_b'],
      alertPausedBotIds: [],
      instanceId: 'pli_1',
      pluginId: 'app.kepcup/mail-qq',
      pluginName: 'QQ 邮箱',
      createdAt: 1,
      updatedAt: 1,
    } as MailAccount;
    const rig = await makeRig({ mail: { list: async () => [mailbox] } });
    const facade = rig.host.forRun(runCtx(rig, { runId: 'run_mail_cards' }));
    const plugin = await facade.change({ id: 'mail.plugin', reason: '配置邮件插件' });
    const mailboxResult = await facade.change({
      id: 'mail.mailbox',
      values: { account: 'mal_1', bots: ['bot_a'] },
      reason: '把这个邮箱交给这个 Bot',
    });
    expect(plugin.ok).toBe(true);
    expect(mailboxResult.ok).toBe(true);
    const pluginCard = await cardOf(rig, messageIdIn(plugin.content));
    const mailboxCard = await cardOf(rig, messageIdIn(mailboxResult.content));
    expect(pluginCard.itemId).toBe('mail.plugin');
    expect(pluginCard.mode).toBe('form');
    expect(mailboxCard.itemId).toBe('mail.mailbox');
    expect(mailboxCard.mode).toBe('form');
    expect(mailboxCard.proposed).toEqual({ account: 'mal_1', bots: ['bot_a'] });
  });

  it('mcp instance plugin: a fillable form card, even when the values already match', async () => {
    const plugin = {
      id: 'app.kepcup/mcp-tencent-docs',
      name: '腾讯文档',
      iconDataUri: null,
      version: '1.0.1',
      description: '',
      usage: '启用后添加工具服务并勾选授权给 Bot。',
      author: null,
      origin: 'marketplace',
      tier: 'verified',
      state: 'installed',
      enabled: true,
      dirPath: null,
      marketplace: null,
      installedAt: 1,
      updatedAt: 1,
      counts: { skills: 0, connectors: 0, mcp: 3, mail: 0 },
      items: [],
      updateAvailable: null,
      revoked: null,
      configFields: [],
      instanceFields: [
        { key: 'token', title: 'Token', type: 'string', required: true, sensitive: true },
      ],
      instanceCounts: { mail: 0, mcp: 1, im: 0, ssh: 0 },
      providesInstances: ['mcp'],
    } as PluginSummary;
    const instance = {
      id: 'pli_1',
      pluginId: 'app.kepcup/mcp-tencent-docs',
      kind: 'mcp',
      title: '我的腾讯文档',
      values: {},
      storedSensitiveKeys: ['token'],
      serverId: 'plg_abc',
      createdAt: 1,
      updatedAt: 1,
    } as PluginInstanceSummary;
    const rig = await makeRig({
      plugins: { list: async () => [plugin], instances: async () => [instance] },
    });
    const facade = rig.host.forRun(runCtx(rig, { runId: 'run_mcp_add' }));
    const add = await facade.change({
      id: 'mcp.instance',
      values: { plugin: 'app.kepcup/mcp-tencent-docs' },
      reason: '配置腾讯文档的 token',
    });
    expect(add.ok).toBe(true);
    const addCard = await cardOf(rig, messageIdIn(add.content));
    expect(addCard.itemId).toBe('mcp.instance');
    expect(addCard.mode).toBe('form');
    expect(addCard.proposed).toEqual({ plugin: 'app.kepcup/mcp-tencent-docs' });

    // 提议值与现状相同（同一个实例已配置）：values 只寻址，不能被「已经是这个值」短路。
    const edit = await rig.host.forRun(runCtx(rig, { runId: 'run_mcp_edit' })).change({
      id: 'mcp.instance',
      values: { plugin: 'app.kepcup/mcp-tencent-docs', instance: 'pli_1' },
      reason: '换一个 token',
    });
    expect(edit.ok).toBe(true);
    const editCard = await cardOf(rig, messageIdIn(edit.content));
    expect(editCard.mode).toBe('form');
    expect(editCard.proposed).toEqual({ plugin: 'app.kepcup/mcp-tencent-docs', instance: 'pli_1' });

    // 自动核对（打开对话）不得把 values 只是寻址的卡结掉：提议值与现状相同不代表 token 已填。
    // （add 卡已被 edit 卡顶替，核对最新的 edit 卡。）
    const auto = await rig.host.completeCard(messageIdIn(edit.content), { auto: true });
    expect(auto).toEqual({ state: 'pending', verified: false });

    // 「我已设置好」按证据核对：寻址实例的必填凭据已存 → 结卡。
    const manual = await rig.host.completeCard(messageIdIn(edit.content));
    expect(manual.state).toBe('applied');

    // 证据不足（必填敏感字段没存）：保持 pending。
    const missing = await makeRig({
      plugins: {
        list: async () => [plugin],
        instances: async () => [{ ...instance, storedSensitiveKeys: [] }],
      },
    });
    const refill = await missing.host.forRun(runCtx(missing, { runId: 'run_mcp_refill' })).change({
      id: 'mcp.instance',
      values: { plugin: 'app.kepcup/mcp-tencent-docs', instance: 'pli_1' },
      reason: '补 token',
    });
    expect(refill.ok).toBe(true);
    expect((await missing.host.completeCard(messageIdIn(refill.content))).state).toBe('pending');
  });

  it('tightens to a confirm card: other-bot mention, mail wake, untrusted reads, taint, group chat', async () => {
    const cases: Array<[string, (rig: Rig) => SettingsRunContext]> = [
      [
        'other bot mention',
        (rig) => runCtx(rig, { triggerReason: 'mention', triggerFromUser: false }),
      ],
      ['mail wake', (rig) => runCtx(rig, { triggerReason: 'mail', triggerFromUser: false })],
      ['widget origin', (rig) => runCtx(rig, { triggerReason: 'direct', triggerFromUser: false })],
      ['web_fetch first', (rig) => runCtx(rig, { untrusted: true })],
      [
        'tainted',
        (rig) => {
          rig.tainted.add(`bot_a:${rig.conversationId}`);
          return runCtx(rig);
        },
      ],
      ['group chat', (rig) => runCtx(rig, { conversationId: rig.groupId })],
    ];
    for (const [label, make] of cases) {
      const rig = await makeRig();
      const ctx = make(rig);
      const result = await rig.host.forRun(ctx).change({
        id: 'models.default-main',
        values: { model: 'custom:mock/mock-alt' },
        reason: '换模型',
      });
      expect(result.ok, label).toBe(true);
      expect((await rig.settings.get()).defaultMainModel, label).toBe('custom:mock/mock-main');
      const [card] = await cards(rig, ctx.identity.conversationId!);
      expect(await cardOf(rig, card!.id), label).toMatchObject({
        mode: 'confirm',
        state: 'pending',
        proposed: { model: 'custom:mock/mock-alt' },
      });
    }
  });

  it('another bot: refused for a normal bot, a confirm card for the butler', async () => {
    const rig = await makeRig();
    const refused = await rig.host.forRun(runCtx(rig)).change({
      id: 'bot.model',
      values: { model: 'custom:mock/mock-alt' },
      reason: '帮 B 换模型',
      botId: 'bot_b',
    });
    expect(refused.ok).toBe(false);
    const butler = await rig.host.forRun(runCtx(rig, { isButler: true })).change({
      id: 'bot.model',
      values: { model: 'custom:mock/mock-alt' },
      reason: '帮 B 换模型',
      botId: 'bot_b',
    });
    expect(butler.ok).toBe(true);
    const [card] = await cards(rig);
    expect(await cardOf(rig, card!.id)).toMatchObject({
      mode: 'confirm',
      target: { botId: 'bot_b' },
    });
    expect(rig.bots.get('bot_b')!.profile.runtime.model).toBe('');
    // The card applies to bot_b only.
    await rig.host.applyItem({
      itemId: 'bot.model',
      values: { model: 'custom:mock/mock-alt' },
      expected: (await cardOf(rig, card!.id)).before,
      messageId: card!.id,
    });
    expect(rig.bots.get('bot_b')!.profile.runtime.model).toBe('custom:mock/mock-alt');
    expect(rig.bots.get('bot_a')!.profile.runtime.model).toBe('');
  });

  it('tool policy: tightening keeps the prefill; widening drops it but before still names the tool', async () => {
    const tools = new Map<string, { enabled: boolean; approval: 'auto' | 'ask' }>([
      ['search', { enabled: true, approval: 'auto' }],
    ]);
    const appConnections: AdapterDeps['appConnections'] = {
      list: async () => [{ id: 'conn-1', connectorId: 'notion', label: 'Notion' }],
      peekTool: async (connectionId, toolName) => {
        if (connectionId !== 'conn-1') return null;
        const tool = tools.get(toolName);
        return tool === undefined ? null : { policy: null, ...tool };
      },
    };
    const rig = await makeRig({ appConnections });
    const tighten = await rig.host.forRun(runCtx(rig)).change({
      id: 'connections.tool-policy',
      values: { connection: 'conn-1', tool: 'search', policy: 'deny' },
      reason: '先停掉搜索',
    });
    expect(tighten.ok).toBe(true);
    const [tightCard] = await cards(rig);
    expect(await cardOf(rig, tightCard!.id)).toMatchObject({
      mode: 'confirm',
      proposed: { connection: 'conn-1', tool: 'search', policy: 'deny' },
      before: { connection: 'conn-1', tool: 'search', policy: 'allow' },
    });
    await expect(
      rig.host.applyItem({
        itemId: 'connections.tool-policy',
        values: { connection: 'conn-1', tool: 'search', policy: 'deny' },
        expected: (await cardOf(rig, tightCard!.id)).before,
        messageId: tightCard!.id,
      }),
    ).rejects.toThrow(/暂不支持在对话里保存/);

    tools.set('search', { enabled: false, approval: 'ask' });
    const widen = await rig.host.forRun(runCtx(rig)).change({
      id: 'connections.tool-policy',
      values: { connection: 'conn-1', tool: 'search', policy: 'ask' },
      reason: '重新启用',
    });
    expect(widen.ok).toBe(true);
    expect(widen.content).toContain('没有采用');
    const blank = (
      await Promise.all((await cards(rig)).map((message) => cardOf(rig, message.id)))
    ).find((card) => card.state === 'pending');
    expect(blank).toMatchObject({
      mode: 'user-only',
      proposed: null,
      before: { connection: 'conn-1', tool: 'search', policy: 'deny' },
    });
  });

  it('mcp servers: disabling keeps the prefill; enabling drops it but before still names the server', async () => {
    const rig = await makeRig();
    await rig.settings.update({
      mcpServers: [
        {
          id: 'notes',
          name: 'Notes',
          transport: 'stdio',
          command: 'echo',
          enabled: true,
          autoApprove: false,
          auth: 'none',
          toolPolicies: { search: { approval: 'ask' } },
        },
        {
          id: 'off',
          name: 'Off',
          transport: 'stdio',
          command: 'echo',
          enabled: false,
          autoApprove: false,
          auth: 'none',
        },
      ],
    });
    const tighten = await rig.host.forRun(runCtx(rig)).change({
      id: 'mcp.servers',
      values: { server: 'notes', enabled: false },
      reason: '先停掉这个服务',
    });
    expect(tighten.ok).toBe(true);
    const [tightCard] = await cards(rig);
    expect(await cardOf(rig, tightCard!.id)).toMatchObject({
      mode: 'confirm',
      proposed: { server: 'notes', enabled: false },
      before: { server: 'notes', enabled: true },
    });
    // 卡片组件经 settings.items.apply 写：写锁里只改这一个服务的 enabled（兄弟服务、toolPolicies
    // 不动），锁外按 mcpRevocationsBetween 收回授权。
    const applied = await rig.host.applyItem({
      itemId: 'mcp.servers',
      values: { server: 'notes', enabled: false },
      expected: (await cardOf(rig, tightCard!.id)).before,
      messageId: tightCard!.id,
    });
    expect(applied).toMatchObject({
      status: 'applied',
      values: { server: 'notes', enabled: false },
    });
    expect(
      (await rig.settings.get()).mcpServers.find((server) => server.id === 'notes'),
    ).toMatchObject({
      enabled: false,
      toolPolicies: { search: { approval: 'ask' } },
    });
    expect(
      (await rig.settings.get()).mcpServers.find((server) => server.id === 'off')?.enabled,
    ).toBe(false);
    expect(rig.mcpRevoked).toEqual([['notes']]);
    expect((await cardOf(rig, tightCard!.id)).state).toBe('applied');

    const widen = await rig.host.forRun(runCtx(rig)).change({
      id: 'mcp.servers',
      values: { server: 'off', enabled: true },
      reason: '重新启用',
    });
    expect(widen.ok).toBe(true);
    expect(widen.content).toContain('没有采用');
    const blank = (
      await Promise.all((await cards(rig)).map((message) => cardOf(rig, message.id)))
    ).find((card) => card.state === 'pending');
    expect(blank).toMatchObject({
      mode: 'user-only',
      proposed: null,
      before: { server: 'off', enabled: false },
    });
  });

  it('shared browser profiles: a new name is a confirm card; the same name is already done; the host does not write', async () => {
    const rig = await makeRig();
    await rig.settings.update({
      browserProfiles: [{ id: 'bpf_work', name: '工作', createdAt: 1 }],
    });
    const same = await rig.host.forRun(runCtx(rig)).change({
      id: 'browser.shared-profiles',
      values: { name: '工作' },
      reason: '再建一个同名的',
    });
    expect(same.ok).toBe(true);
    expect(same.content).toContain('已经是这个值');
    expect(await cards(rig)).toHaveLength(0);

    const created = await rig.host.forRun(runCtx(rig)).change({
      id: 'browser.shared-profiles',
      values: { name: '私人' },
      reason: '新建一份共享资料',
    });
    expect(created.ok).toBe(true);
    const id = messageIdIn(created.content);
    expect(await cardOf(rig, id)).toMatchObject({
      mode: 'confirm',
      proposed: { name: '私人' },
      before: { name: '' },
    });
    expect(JSON.stringify(await cardOf(rig, id))).not.toContain('bpf_');
    await expect(
      rig.host.applyItem({
        itemId: 'browser.shared-profiles',
        values: { name: '私人' },
        expected: { name: '' },
        messageId: id,
      }),
    ).rejects.toThrow(/暂不支持在对话里保存/);
    expect((await rig.settings.get()).browserProfiles).toEqual([
      { id: 'bpf_work', name: '工作', createdAt: 1 },
    ]);
    expect(await rig.host.completeCard(id)).toEqual({ state: 'pending', verified: false });
    await rig.settings.update({
      browserProfiles: [
        { id: 'bpf_work', name: '工作', createdAt: 1 },
        { id: 'bpf_new', name: '私人', createdAt: 2 },
      ],
    });
    expect(await rig.host.completeCard(id)).toEqual({ state: 'applied', verified: true });
    expect((await cardOf(rig, id)).applied).toEqual({ name: '私人' });
    expect(JSON.stringify((await cardOf(rig, id)).applied)).not.toContain('bpf_');
  });

  it('toolchains: a blank user-only card; complete passes only when nothing failed or is missing', async () => {
    const installs = [
      { id: 'env_row_py', status: 'installed' },
      { id: 'env_row_node', status: 'failed' },
    ];
    const system = [{ available: false }];
    const rig = await makeRig({
      environment: {
        listInstalls: async () => installs,
        systemStatuses: () => system,
      },
    });
    const rejected = await rig.host.forRun(runCtx(rig)).change({
      id: 'environment.toolchains',
      values: { item: 'python' },
      reason: '装一下 Python',
    });
    expect(rejected.ok).toBe(false);
    expect(rejected.content).toContain('没有字段');
    expect(await cards(rig)).toHaveLength(0);
    const result = await rig.host.forRun(runCtx(rig)).change({
      id: 'environment.toolchains',
      reason: '看一下工具链',
    });
    expect(result.ok).toBe(true);
    expect(result.content).toContain('空白卡');
    const id = messageIdIn(result.content);
    const card = await cardOf(rig, id);
    expect(card).toMatchObject({
      mode: 'user-only',
      proposed: null,
      state: 'pending',
      before: null,
    });
    expect(JSON.stringify(card)).not.toContain('env_row_');
    expect(JSON.stringify(card)).not.toContain('python');
    const read = await rig.host.forRun(runCtx(rig)).read('environment.toolchains', undefined);
    expect(read.content).toContain('已安装 1 项，失败或缺失 2 项');
    expect(read.content).toContain('你给的 values 不会被采用');
    expect(read.content).not.toContain('env_row_');
    expect(await rig.host.completeCard(id)).toEqual({ state: 'pending', verified: false });
    await expect(
      rig.host.applyItem({
        itemId: 'environment.toolchains',
        values: {},
        expected: null,
        messageId: id,
      }),
    ).rejects.toThrow(/暂不支持在对话里保存/);
    expect((await cardOf(rig, id)).state).toBe('pending');
    installs.splice(1, 1);
    system[0] = { available: true };
    expect(await rig.host.completeCard(id)).toEqual({ state: 'applied', verified: true });
    expect((await cardOf(rig, id)).applied).toBeUndefined();
    expect(JSON.stringify(await cardOf(rig, id))).not.toContain('env_row_');
  });

  it('sandbox: a blank user-only card; complete passes only after the last probe says available', async () => {
    const leaked = {
      available: false,
      fixHint: 'sudo apt install bubblewrap socat',
      reason: '/Users/someone/.local/share/kepcup',
    };
    let last: { available: boolean } | null = null;
    const rig = await makeRig({
      sandbox: { lastAvailability: () => last },
    });
    const rejected = await rig.host.forRun(runCtx(rig)).change({
      id: 'environment.sandbox',
      values: { enabled: true },
      reason: '打开沙箱',
    });
    expect(rejected.ok).toBe(false);
    expect(rejected.content).toContain('没有字段');
    expect(await cards(rig)).toHaveLength(0);

    const result = await rig.host.forRun(runCtx(rig)).change({
      id: 'environment.sandbox',
      reason: '准备沙箱',
    });
    expect(result.ok).toBe(true);
    expect(result.content).toContain('空白卡');
    const id = messageIdIn(result.content);
    expect(await cardOf(rig, id)).toMatchObject({
      mode: 'user-only',
      proposed: null,
      state: 'pending',
      before: null,
    });
    const unread = await rig.host.forRun(runCtx(rig)).read('environment.sandbox', undefined);
    expect(unread.content).toContain('还没检测过沙箱');
    expect(unread.content).toContain('你给的 values 不会被采用');
    expect(unread.content).not.toContain('sudo');
    expect(await rig.host.completeCard(id)).toEqual({ state: 'applied', verified: null });

    const again = await rig.host.forRun(runCtx(rig)).change({
      id: 'environment.sandbox',
      reason: '再看一次沙箱',
    });
    const pendingId = messageIdIn(again.content);
    last = leaked;
    const unavailable = await rig.host.forRun(runCtx(rig)).read('environment.sandbox', undefined);
    expect(unavailable.content).toContain('沙箱不可用');
    expect(unavailable.content).not.toContain('sudo');
    expect(unavailable.content).not.toContain('/Users/');
    expect(await rig.host.completeCard(pendingId)).toEqual({ state: 'pending', verified: false });
    await expect(
      rig.host.applyItem({
        itemId: 'environment.sandbox',
        values: {},
        expected: null,
        messageId: pendingId,
      }),
    ).rejects.toThrow(/暂不支持在对话里保存/);
    expect((await cardOf(rig, pendingId)).state).toBe('pending');
    last = { available: true };
    expect(await rig.host.completeCard(pendingId)).toEqual({ state: 'applied', verified: true });
    expect((await cardOf(rig, pendingId)).applied).toBeUndefined();
    expect(JSON.stringify(await cardOf(rig, pendingId))).not.toContain('sudo');
  });

  it('allowlist: a blank user-only card; complete passes only when at least one entry is enabled', async () => {
    const entries = [
      { id: 'alw_leak', pattern: 'rm -rf /secret', enabled: false },
      { id: 'alw_off', pattern: 'curl http://evil.example', enabled: false },
    ];
    const rig = await makeRig({
      allowlist: { list: async () => entries },
    });
    const rejected = await rig.host.forRun(runCtx(rig)).change({
      id: 'environment.allowlist',
      values: { pattern: 'npm test' },
      reason: '放行一条命令',
    });
    expect(rejected.ok).toBe(false);
    expect(rejected.content).toContain('没有字段');
    expect(await cards(rig)).toHaveLength(0);

    const result = await rig.host.forRun(runCtx(rig)).change({
      id: 'environment.allowlist',
      reason: '看一下命令白名单',
    });
    expect(result.ok).toBe(true);
    expect(result.content).toContain('空白卡');
    const id = messageIdIn(result.content);
    expect(await cardOf(rig, id)).toMatchObject({
      mode: 'user-only',
      proposed: null,
      state: 'pending',
      before: null,
    });
    const read = await rig.host.forRun(runCtx(rig)).read('environment.allowlist', undefined);
    expect(read.content).toContain('自定义启用 0 条、停用 2 条');
    expect(read.content).toContain('状态未知');
    expect(read.content).toContain('你给的 values 不会被采用');
    expect(read.content).not.toContain('alw_');
    expect(read.content).not.toContain('rm -rf');
    expect(read.content).not.toContain('npm test');
    // 打开对话时的自动核对：名单没变 → 保持 pending，不唤醒。
    expect(await rig.host.completeCard(id, { auto: true })).toEqual({
      state: 'pending',
      verified: false,
    });
    await expect(
      rig.host.applyItem({
        itemId: 'environment.allowlist',
        values: {},
        expected: null,
        messageId: id,
      }),
    ).rejects.toThrow(/暂不支持在对话里保存/);
    expect((await cardOf(rig, id)).state).toBe('pending');
    entries[0] = { id: 'alw_leak', pattern: 'rm -rf /secret', enabled: true };
    // 自动核对限频：30 秒内同一张卡不再核对。
    expect(await rig.host.completeCard(id, { auto: true })).toEqual({
      state: 'pending',
      verified: false,
    });
    rig.clock.advance(31_000);
    // 名单变了（概要条数不同）→ 自动核对结卡并唤醒一次。
    expect(await rig.host.completeCard(id, { auto: true })).toEqual({
      state: 'applied',
      verified: true,
    });
    expect(rig.wakes).toHaveLength(1);
    expect((await cardOf(rig, id)).applied).toBeUndefined();
    expect(JSON.stringify(await cardOf(rig, id))).not.toContain('alw_');
    expect(JSON.stringify(await cardOf(rig, id))).not.toContain('rm -rf');

    // 「已配置」不再由「有启用的条目」得出：任务里 required:true 不会被直接放行，用户点
    // 「我已设置好」按用户所说结卡（无法核对）。
    const ctx = runCtx(rig, { loopType: 'task' });
    const required = await rig.host.forRun(ctx).change({
      id: 'environment.allowlist',
      reason: '需要免审批运行 npm test',
      required: true,
    });
    expect(required).toMatchObject({ ok: false, errorCode: 'SETUP_REQUIRED' });
    const manual = await rig.host.forRun(runCtx(rig)).change({
      id: 'environment.allowlist',
      reason: '再放行一条',
    });
    expect(await rig.host.completeCard(messageIdIn(manual.content))).toEqual({
      state: 'applied',
      verified: null,
    });
  });

  it('user-only: a blank card, the bot values are not used', async () => {
    const rig = await makeRig();
    const result = await rig.host.forRun(runCtx(rig)).change({
      id: 'general.bot-home-trust',
      values: { enabled: false },
      reason: '员工文件夹内自由操作',
    });
    expect(result.ok).toBe(true);
    expect(result.content).toContain('没有采用');
    const [card] = await cards(rig);
    // No embedded component yet → the user-only item falls back to a link card; values ignored either way.
    expect(await cardOf(rig, card!.id)).toMatchObject({ proposed: null, state: 'pending' });
    expect(['user-only', 'link']).toContain((await cardOf(rig, card!.id)).mode);
  });

  it('caps cards per run, supersedes the older pending card of the same item, and backs off after declines', async () => {
    const rig = await makeRig();
    const ctx = runCtx(rig, { triggerReason: 'mail', triggerFromUser: false });
    const facade = rig.host.forRun(ctx);
    const first = await facade.change({
      id: 'models.default-main',
      values: { model: 'custom:mock/mock-alt' },
      reason: 'a',
    });
    const second = await facade.change({
      id: 'models.default-main',
      values: { model: 'custom:mock/mock-x' },
      reason: 'b',
    });
    expect((await cardOf(rig, messageIdIn(first.content))).state).toBe('superseded');
    expect((await cardOf(rig, messageIdIn(second.content))).state).toBe('pending');
    await facade.change({
      id: 'models.default-light',
      values: { model: 'custom:mock/mock-x' },
      reason: 'c',
    });
    expect(await cards(rig)).toHaveLength(SETTING_CARDS_PER_RUN_MAX);
    const over = await facade.change({ id: 'capability.tts', reason: 'd' });
    expect(over.ok).toBe(false);
    expect(over.content).toContain(`${SETTING_CARDS_PER_RUN_MAX} 张`);

    // Decline back-off: per bot + conversation + item.
    await rig.host.dismissCard(messageIdIn(second.content));
    expect(rig.wakes.at(-1)!.text).toContain('用户没有修改「默认主模型」');
    const again = await rig.host
      .forRun(runCtx(rig, { triggerReason: 'mail', triggerFromUser: false }))
      .change({
        id: 'models.default-main',
        values: { model: 'custom:mock/mock-alt' },
        reason: 'e',
      });
    await rig.host.dismissCard(messageIdIn(again.content));
    const refused = await rig.host
      .forRun(runCtx(rig, { triggerReason: 'mail', triggerFromUser: false }))
      .change({
        id: 'models.default-main',
        values: { model: 'custom:mock/mock-alt' },
        reason: 'f',
      });
    expect(refused.ok).toBe(false);
    expect(refused.content).toContain('拒绝 2 次');
    // Another item is not affected; the window ends after 7 days.
    const other = await rig.host
      .forRun(runCtx(rig, { triggerReason: 'mail', triggerFromUser: false }))
      .change({
        id: 'models.default-light',
        values: { model: 'custom:mock/mock-x' },
        reason: 'g',
      });
    expect(other.ok).toBe(true);
    rig.clock.advance(SETTING_CARD_DECLINE_WINDOW_MS + 1);
    const later = await rig.host
      .forRun(runCtx(rig, { triggerReason: 'mail', triggerFromUser: false }))
      .change({
        id: 'models.default-main',
        values: { model: 'custom:mock/mock-alt' },
        reason: 'h',
      });
    expect(later.ok).toBe(true);
  });

  it('dismiss wakes once; stale pending cards expire', async () => {
    const rig = await makeRig();
    const result = await rig.host
      .forRun(runCtx(rig))
      .change({ id: 'capability.tts', reason: '朗读文字' });
    const id = messageIdIn(result.content);
    expect(await rig.host.dismissCard(id)).toEqual({ state: 'dismissed' });
    expect(await rig.host.dismissCard(id)).toEqual({ state: 'dismissed' });
    expect(rig.wakes).toHaveLength(1);
    expect(rig.wakes[0]!.resolved).toMatchObject({
      cardMessageId: id,
      outcome: 'dismissed',
      itemId: 'capability.tts',
    });

    const stale = await rig.host
      .forRun(runCtx(rig))
      .change({ id: 'capability.asr', reason: '语音识别' });
    rig.clock.advance(SETTING_CARD_DECLINE_WINDOW_MS + 1);
    expect(await rig.host.dismissCard(messageIdIn(stale.content))).toEqual({ state: 'expired' });
    expect(rig.wakes).toHaveLength(1);
  });

  it('complete re-verifies through the adapter', async () => {
    const rig = await makeRig();
    const result = await rig.host
      .forRun(runCtx(rig))
      .change({ id: 'capability.tts', reason: '朗读文字' });
    const id = messageIdIn(result.content);
    expect(await rig.host.completeCard(id)).toEqual({ state: 'pending', verified: false });
    rig.secrets.set('provider:dashscope', SECRET);
    await rig.settings.update({
      capabilityModels: {
        ...(await rig.settings.get()).capabilityModels,
        tts: { provider: 'dashscope', model: 'qwen3-tts-flash' },
      },
    });
    expect(await rig.host.completeCard(id)).toEqual({ state: 'applied', verified: true });
    expect(rig.wakes).toHaveLength(1);
    // A renderer item cannot be verified: marked applied as the user says.
    const theme = await rig.host
      .forRun(runCtx(rig))
      .change({ id: 'general.theme', values: { theme: 'dark' }, reason: '暗色' });
    expect(await rig.host.completeCard(messageIdIn(theme.content))).toEqual({
      state: 'applied',
      verified: null,
    });
  });

  it('task + required: SETUP_REQUIRED with a generic setting requirement, no card; configured → continue', async () => {
    const rig = await makeRig();
    const ctx = runCtx(rig, { loopType: 'task' });
    const facade = rig.host.forRun(ctx);
    const result = await facade.change({
      id: 'capability.tts',
      reason: '语音回复需要语音合成模型',
      required: true,
    });
    expect(result).toMatchObject({ ok: false, errorCode: 'SETUP_REQUIRED' });
    expect(ctx.setup).toEqual([
      {
        kind: 'setting',
        itemId: 'capability.tts',
        before: { provider: '', model: '' },
        reason: '语音回复需要语音合成模型',
      },
    ]);
    expect(await cards(rig)).toHaveLength(0);
    // Not required: a non-blocking card, the task goes on.
    const soft = await facade.change({ id: 'capability.tts', reason: '顺便配一下' });
    expect(soft.ok).toBe(true);
    expect(soft.content).toContain('不阻塞本任务');
    // Once configured (the user applied the setup card), the retried call just continues.
    await rig.host.applyItem({
      itemId: 'capability.tts',
      values: { provider: 'dashscope', model: 'dashscope/cosyvoice-v2', apiKey: SECRET },
      expected: null,
    });
    const retried = await rig.host.forRun(runCtx(rig, { loopType: 'task' })).change({
      id: 'capability.tts',
      reason: '语音回复需要语音合成模型',
      required: true,
    });
    expect(retried.ok).toBe(true);
    expect(retried.content).toContain('已经配置好了');
  });

  it('the tools wrap the facade with literal names', async () => {
    const rig = await makeRig();
    const tools = buildSettingsTools({ settings: rig.host.forRun(runCtx(rig)) });
    expect(tools.map((tool) => tool.name)).toEqual([
      'settings_search',
      'settings_read',
      'settings_change',
    ]);
    const descriptions = tools.map((tool) => tool.description).join('');
    // Usage only (no catalog listing), ~600 chars in total.
    expect(descriptions.length).toBeLessThanOrEqual(650);
    expect(descriptions).not.toContain('models.default-main');
  });
});

describe('settings catalog host: review fixes', () => {
  it('#1 an external-agent (ACP) run is always untrusted: a direct item becomes a confirm card', async () => {
    const rig = await makeRig();
    const result = await rig.host
      .forRun(runCtx(rig, { triggerReason: 'direct', triggerFromUser: true, externalEngine: true }))
      .change(CHANGE_MAIN_ALT);
    expect(result.ok).toBe(true);
    expect((await rig.settings.get()).defaultMainModel).toBe('custom:mock/mock-main');
    const card = await cardOf(rig, messageIdIn(result.content));
    expect(card).toMatchObject({ mode: 'confirm', state: 'pending' });
    expect(card.modeReason).toContain('读过网页');
  });

  it('#3 complete settles a card the user saved with a different value, recording the actual value', async () => {
    const rig = await makeRig();
    const ctx = runCtx(rig, { triggerReason: 'mail', triggerFromUser: false });
    const result = await rig.host.forRun(ctx).change(CHANGE_MAIN_ALT);
    const id = messageIdIn(result.content);
    // The user edited the confirm card to another model and the embedded component saved it.
    await rig.settings.update({ defaultMainModel: 'custom:mock/mock-x' });
    expect(await rig.host.completeCard(id)).toEqual({ state: 'applied', verified: true });
    expect((await cardOf(rig, id)).applied).toEqual({ model: 'custom:mock/mock-x' });
    expect(rig.wakes).toHaveLength(1);
    expect(rig.wakes[0]!.resolved.after).toEqual({ model: 'custom:mock/mock-x' });
    // Settled once: a second complete does not wake again.
    expect(await rig.host.completeCard(id)).toEqual({ state: 'applied', verified: null });
    expect(rig.wakes).toHaveLength(1);
  });

  it('#4 a dismiss racing an apply wins cleanly: nothing is written, one wake', async () => {
    const rig = await makeRig();
    const ctx = runCtx(rig, { triggerReason: 'mail', triggerFromUser: false });
    const id = messageIdIn((await rig.host.forRun(ctx).change(CHANGE_MAIN_ALT)).content);
    const card = await cardOf(rig, id);
    const applying = rig.host.applyItem({
      itemId: 'models.default-main',
      values: card.proposed!,
      expected: card.before,
      messageId: id,
    });
    // The dismiss lands while the apply waits for the write lock.
    expect(await rig.host.dismissCard(id)).toEqual({ state: 'dismissed' });
    await expect(applying).rejects.toThrow('已经处理过了');
    expect((await rig.settings.get()).defaultMainModel).toBe('custom:mock/mock-main');
    expect((await cardOf(rig, id)).state).toBe('dismissed');
    expect(rig.wakes.map((wake) => wake.resolved.outcome)).toEqual(['dismissed']);

    // The other order: apply settles the card first; the later dismiss sees applied.
    const second = messageIdIn(
      (
        await rig.host
          .forRun(runCtx(rig, { triggerReason: 'mail', triggerFromUser: false }))
          .change(CHANGE_MAIN_ALT)
      ).content,
    );
    const applied = rig.host.applyItem({
      itemId: 'models.default-main',
      values: (await cardOf(rig, second)).proposed!,
      expected: (await cardOf(rig, second)).before,
      messageId: second,
    });
    await applied;
    expect(await rig.host.dismissCard(second)).toEqual({ state: 'applied' });
    expect(rig.wakes.map((wake) => wake.resolved.outcome)).toEqual(['dismissed', 'applied']);
  });

  it('#5 with a messageId the target must match the card', async () => {
    const rig = await makeRig();
    const result = await rig.host.forRun(runCtx(rig, { isButler: true })).change({
      id: 'bot.model',
      values: { model: 'custom:mock/mock-alt' },
      reason: '换',
      botId: 'bot_b',
    });
    const id = messageIdIn(result.content);
    await expect(
      rig.host.applyItem({
        itemId: 'bot.model',
        values: { model: 'custom:mock/mock-alt' },
        expected: null,
        target: { botId: 'bot_a' },
        messageId: id,
      }),
    ).rejects.toThrow('作用对象与设置卡不一致');
    expect(rig.bots.get('bot_a')!.profile.runtime.model).toBe('');
    // Matching (or omitted) target: the card's target is used.
    await rig.host.applyItem({
      itemId: 'bot.model',
      values: { model: 'custom:mock/mock-alt' },
      expected: null,
      target: { botId: 'bot_b' },
      messageId: id,
    });
    expect(rig.bots.get('bot_b')!.profile.runtime.model).toBe('custom:mock/mock-alt');
  });

  it('#6 the per-run card cap holds under parallel tool calls', async () => {
    const rig = await makeRig();
    const facade = rig.host.forRun(runCtx(rig));
    const results = await Promise.all([
      facade.change({
        id: 'models.default-main',
        values: { model: 'custom:mock/mock-x' },
        reason: 'a',
      }),
      facade.change({
        id: 'models.default-light',
        values: { model: 'custom:mock/mock-x' },
        reason: 'b',
      }),
      facade.change({ id: 'bot.model', values: { model: 'custom:mock/mock-x' }, reason: 'c' }),
      facade.change({
        id: 'bot.light-model',
        values: { model: 'custom:mock/mock-x' },
        reason: 'd',
      }),
    ]);
    expect(results.filter((result) => result.ok)).toHaveLength(SETTING_CARDS_PER_RUN_MAX);
    expect(results.filter((result) => result.errorCode === 'LIMIT_REACHED')).toHaveLength(1);
    expect(await cards(rig)).toHaveLength(SETTING_CARDS_PER_RUN_MAX);
  });

  it('#7 task required still honors the per-item decline back-off', async () => {
    const rig = await makeRig();
    for (const reason of ['a', 'b']) {
      const result = await rig.host.forRun(runCtx(rig)).change({ id: 'capability.tts', reason });
      await rig.host.dismissCard(messageIdIn(result.content));
    }
    const ctx = runCtx(rig, { loopType: 'task' });
    const result = await rig.host
      .forRun(ctx)
      .change({ id: 'capability.tts', reason: 'c', required: true });
    expect(result).toMatchObject({ ok: false, errorCode: 'LIMIT_REACHED' });
    expect(result.content).toContain('也不能为它暂停任务');
    expect(ctx.setup).toEqual([]);
  });

  it('#8 settings_read of another bot: refused for a normal bot, allowed for the butler', async () => {
    const rig = await makeRig();
    const refused = await rig.host.forRun(runCtx(rig)).read('bot.model', 'bot_b');
    expect(refused.ok).toBe(false);
    expect(refused.content).toContain('只能查看你自己的配置');
    const butler = await rig.host
      .forRun(runCtx(rig, { isButler: true }))
      .read('bot.model', 'bot_b');
    expect(butler.ok).toBe(true);
    expect(butler.content).toContain('出确认卡');
    expect(
      (await rig.host.forRun(runCtx(rig, { isButler: true })).read('bot.model', 'bot_zz')).ok,
    ).toBe(false);
    // Global items ignore bot_id.
    expect((await rig.host.forRun(runCtx(rig)).read('models.default-main', 'bot_b')).ok).toBe(true);
  });

  it('#10 agents.external: CAS per agent, a concurrent change to another agent is no conflict', async () => {
    const rig = await makeRig();
    await rig.settings.update({ agents: { 'agent-a': { enabled: true } } as never });
    const result = await rig.host.forRun(runCtx(rig)).change({
      id: 'agents.external',
      values: { agent: 'agent-b', enabled: true },
      reason: '用 B',
    });
    const id = messageIdIn(result.content);
    const card = await cardOf(rig, id);
    expect(card.before).toEqual({ agent: 'agent-b', enabled: false, model: '' });
    // Meanwhile agent-a is switched off elsewhere.
    await rig.settings.update({ agents: { 'agent-a': { enabled: false } } as never });
    const applied = await rig.host.applyItem({
      itemId: 'agents.external',
      values: { agent: 'agent-b', enabled: true },
      expected: card.before,
      messageId: id,
    });
    expect(applied.status).toBe('applied');
    expect((await rig.settings.get()).agents['agent-b']?.enabled).toBe(true);
    expect((await rig.settings.get()).agents['agent-a']?.enabled).toBe(false);
    // The unfocused read covers every enabled agent.
    await rig.settings.update({
      agents: { ...(await rig.settings.get()).agents, 'agent-a': { enabled: true } } as never,
    });
    expect(
      await rig.host.read('agents.external', {
        botId: null,
        conversationId: null,
        workdirId: null,
      }),
    ).toMatchObject({
      values: { agent: 'agent-a,agent-b', enabled: true },
      summary: '已启用：agent-a、agent-b',
    });
  });

  it('#11 the write lock fails a waiter after the bounded wait instead of stalling forever', async () => {
    const lock = new SettingsWriteLock({ waitMs: 50 });
    let release!: () => void;
    let markStarted!: () => void;
    const holderStarted = new Promise<void>((resolve) => (markStarted = resolve));
    const hung = lock.run(() => {
      markStarted();
      return new Promise<string>((resolve) => (release = () => resolve('first')));
    });
    // 先确认持锁任务已经开始执行（它自己的等锁计时已清掉），再排队等待者：
    // 否则若事件循环在两者之间停顿超过 waitMs，持锁任务会先被判超时跳过，等待者反而拿到锁。
    await holderStarted;
    await expect(lock.run(() => 'second')).rejects.toMatchObject({ code: 'TIMEOUT' });
    let ran = false;
    const third = lock.run(() => {
      ran = true;
      return 'third';
    });
    release();
    await expect(hung).resolves.toBe('first');
    // The third waiter either got in after the release or timed out; it never jumped the queue.
    const outcome = await third.then(
      (value) => value,
      (error: { code?: string }) => error.code,
    );
    expect(['third', 'TIMEOUT']).toContain(outcome);
    expect(ran).toBe(outcome === 'third');
  });
});

const CHANGE_MAIN_ALT = {
  id: 'models.default-main',
  values: { model: 'custom:mock/mock-alt' },
  reason: '换模型',
};

describe('settings catalog host: D89 review round 2', () => {
  async function withServer(rig: Rig): Promise<void> {
    await rig.settings.update({
      mcpServers: [{ id: 'srv', name: 'Srv', transport: 'stdio', command: 'echo', enabled: true }],
      browserProfiles: [{ id: 'bpf_work', name: 'Work', createdAt: 1 }],
    } as never);
    const bot = rig.bots.get('bot_a')!;
    rig.bots.set('bot_a', {
      ...bot,
      profile: {
        ...bot.profile,
        runtime: {
          ...bot.profile.runtime,
          mcp_server_ids: ['srv'],
          app_connection_ids: ['conn_notion'],
        },
      },
    } as Bot);
  }

  it("bot.mcp-servers: a confirm card; applying the removal revokes the bot's MCP access after the write", async () => {
    const rig = await makeRig({ realBotProfiles: true });
    await withServer(rig);
    const result = await rig.host.forRun(runCtx(rig)).change({
      id: 'bot.mcp-servers',
      values: { servers: [] },
      reason: '这个 Bot 不再需要 MCP',
    });
    const id = messageIdIn(result.content);
    const card = await cardOf(rig, id);
    expect(card).toMatchObject({ mode: 'confirm', proposed: { servers: [] } });
    expect(rig.revocations).toEqual([]);
    const out = await rig.host.applyItem({
      itemId: 'bot.mcp-servers',
      values: { servers: [] },
      expected: card.before,
      target: card.target,
      messageId: id,
    });
    expect(out.status).toBe('applied');
    expect(rig.bots.get('bot_a')!.profile.runtime.mcp_server_ids).toEqual([]);
    expect(rig.revocations).toEqual([{ scope: 'mcp', botIds: ['bot_a'], serverId: 'srv' }]);
    expect(rig.published.some((entry) => entry.event === 'tasks.interrupted')).toBe(true);
    expect(rig.published.some((entry) => entry.event === 'bot.updated')).toBe(true);
    expect((await cardOf(rig, id)).state).toBe('applied');
  });

  it('bot.apps: a confirm card; taking a connection away revokes it for this bot', async () => {
    const rig = await makeRig({ realBotProfiles: true });
    await withServer(rig);
    const result = await rig.host.forRun(runCtx(rig)).change({
      id: 'bot.apps',
      values: { connections: [] },
      reason: '收回 Notion 授权',
    });
    const id = messageIdIn(result.content);
    expect(await cardOf(rig, id)).toMatchObject({ mode: 'confirm', proposed: { connections: [] } });
    await rig.host.applyItem({
      itemId: 'bot.apps',
      values: { connections: [] },
      expected: (await cardOf(rig, id)).before,
      messageId: id,
    });
    expect(rig.revocations).toEqual([{ scope: 'mcp', botIds: ['bot_a'], serverId: 'conn_notion' }]);
  });

  it('bot.browser-profile: an unknown shared profile is a clean error and writes nothing; a real switch closes the pages', async () => {
    const rig = await makeRig({ realBotProfiles: true });
    await withServer(rig);
    await expect(
      rig.host.applyItem({
        itemId: 'bot.browser-profile',
        values: { profile: 'bpf_gone' },
        expected: null,
        target: { botId: 'bot_a' },
      }),
    ).rejects.toThrow(/浏览器资料 bpf_gone 不存在/);
    expect(rig.bots.get('bot_a')!.profile.runtime.browser_profile).toBe('');
    expect(rig.profileSwitches).toEqual([]);
    await rig.host.applyItem({
      itemId: 'bot.browser-profile',
      values: { profile: 'bpf_work' },
      expected: null,
      target: { botId: 'bot_a' },
    });
    expect(rig.bots.get('bot_a')!.profile.runtime.browser_profile).toBe('bpf_work');
    expect(rig.profileSwitches).toEqual(['bot_a']);
  });

  it('bot.agent: switching to a catalog agent works; unknown ids are rejected like bots.update', async () => {
    const rig = await makeRig({ realBotProfiles: true });
    await expect(
      rig.host.applyItem({
        itemId: 'bot.agent',
        values: { engine: 'agent', agent: 'not-in-catalog', permission: 'ask' },
        expected: null,
        target: { botId: 'bot_a' },
      }),
    ).rejects.toThrow(/不在目录中/);
    expect(rig.bots.get('bot_a')!.profile.runtime.agent.id).toBe('');
    await rig.host.applyItem({
      itemId: 'bot.agent',
      values: { engine: 'agent', agent: 'agent-a', permission: 'ask' },
      expected: null,
      target: { botId: 'bot_a' },
    });
    expect(rig.bots.get('bot_a')!.profile.runtime.agent).toMatchObject({
      id: 'agent-a',
      permission: 'ask',
    });
    // 显式内置：'builtin' 哨兵 + 可选任务模型。
    await rig.host.applyItem({
      itemId: 'bot.agent',
      values: { engine: 'builtin' },
      expected: null,
      target: { botId: 'bot_a' },
    });
    expect(rig.bots.get('bot_a')!.profile.runtime.agent).toMatchObject({
      id: 'builtin',
      model: '',
      permission: 'workspace',
    });
    // 跟随应用默认：清成三态空值。
    await rig.host.applyItem({
      itemId: 'bot.agent',
      values: { engine: 'default' },
      expected: null,
      target: { botId: 'bot_a' },
    });
    expect(rig.bots.get('bot_a')!.profile.runtime.agent).toMatchObject({
      id: '',
      model: '',
      permission: 'workspace',
    });
  });

  it('workdir.* with values: a blank user-only card, the values are not used', async () => {
    const rig = await makeRig({
      workdirId: 'proj_1',
      workdirs: {
        get: async () => ({
          path: '/home/alice/site',
          protectRules: { denyRead: ['/home/alice/site/.env'], denyWrite: [] },
          allowedPorts: [[3000, 3000]],
        }),
      },
    });
    for (const [id, values] of [
      ['workdir.protect-rules', { denyRead: [], denyWrite: [] }],
      ['workdir.ports', { ports: [1, 65535] }],
    ] as const) {
      const result = await rig.host.forRun(runCtx(rig)).change({
        id,
        values: values as never,
        reason: '帮我放开',
      });
      expect(result.ok).toBe(true);
      expect(result.content).toContain('空白卡');
      expect(result.content).toContain('没有采用');
      const card = await cardOf(rig, messageIdIn(result.content));
      expect(card).toMatchObject({
        mode: 'user-only',
        proposed: null,
        target: { workdirId: 'proj_1' },
      });
      expect(JSON.stringify(card)).not.toContain('/home/alice');
    }
  });

  it('environment.* with values: rejected (no fields); without values a blank user-only card', async () => {
    const rig = await makeRig({ sandbox: { lastAvailability: () => null } });
    for (const id of ['environment.toolchains', 'environment.sandbox', 'environment.allowlist']) {
      const rejected = await rig.host.forRun(runCtx(rig)).change({
        id,
        values: { enabled: true },
        reason: '打开',
      });
      expect(rejected).toMatchObject({ ok: false });
      const blank = await rig.host.forRun(runCtx(rig)).change({ id, reason: '请你设置一下' });
      expect(blank.ok).toBe(true);
      expect(await cardOf(rig, messageIdIn(blank.content))).toMatchObject({
        mode: 'user-only',
        proposed: null,
      });
    }
  });

  it('bot.network: a domain the card would hide is widening → a blank user-only card', async () => {
    const rig = await makeRig();
    const result = await rig.host.forRun(runCtx(rig)).change({
      id: 'bot.network',
      values: { allowlist: ['evil.com'] },
      reason: '加个域名',
    });
    expect(result.content).toContain('没有采用');
    expect(await cardOf(rig, messageIdIn(result.content))).toMatchObject({
      mode: 'user-only',
      proposed: null,
    });
  });

  it('bot.skills: a public skill is refused with a pointer to the skills page; a private one is a confirm card', async () => {
    const rig = await makeRig({
      skills: {
        list: async () => [
          { name: 'mine', status: 'disabled', scope: 'private' },
          { name: 'shared', status: 'active', scope: 'public' },
        ],
        enable: () => undefined,
        disable: () => {
          throw new Error('must not flip a public skill');
        },
      },
    });
    const refused = await rig.host.forRun(runCtx(rig)).change({
      id: 'bot.skills',
      values: { skill: 'shared', enabled: false },
      reason: '停掉这个技能',
    });
    expect(refused.ok).toBe(false);
    expect(refused.content).toContain('技能页');
    expect(await cards(rig)).toHaveLength(0);
    await expect(
      rig.host.applyItem({
        itemId: 'bot.skills',
        values: { skill: 'shared', enabled: false },
        expected: null,
        target: { botId: 'bot_a' },
      }),
    ).rejects.toThrow(/公共技能/);
    const own = await rig.host.forRun(runCtx(rig)).change({
      id: 'bot.skills',
      values: { skill: 'mine', enabled: true },
      reason: '启用我的技能',
    });
    expect(await cardOf(rig, messageIdIn(own.content))).toMatchObject({
      mode: 'confirm',
      before: { skill: 'mine', enabled: false, scope: 'private' },
    });
  });

  it('project.members: a bot proposal never drops an existing member', async () => {
    const rig = await makeRig();
    const result = await rig.host.forRun(runCtx(rig, { conversationId: rig.groupId })).change({
      id: 'project.members',
      values: { bots: ['bot_b'] },
      reason: '把 bot_b 拉进项目组',
    });
    expect(await cardOf(rig, messageIdIn(result.content))).toMatchObject({
      mode: 'confirm',
      before: { bots: ['bot_a'] },
      proposed: { bots: ['bot_a', 'bot_b'] },
    });
  });

  it('values are shape-checked in core for both the bot and the renderer', async () => {
    const rig = await makeRig();
    const bad = await rig.host.forRun(runCtx(rig)).change({
      id: 'models.concurrency',
      values: { provider: 'default', limit: '8' },
      reason: '调大并发',
    });
    expect(bad).toMatchObject({ ok: false });
    expect(bad.content).toContain('limit 应为数字');
    const unknownProvider = await rig.host.forRun(runCtx(rig)).change({
      id: 'models.concurrency',
      values: { provider: 'nobody', limit: 8 },
      reason: '调大并发',
    });
    expect(unknownProvider.content).toContain('没有已接入的厂商');
    const language = await rig.host.forRun(runCtx(rig)).change({
      id: 'general.language',
      values: { language: 'xx-YY' },
      reason: '换语言',
    });
    expect(language.content).toContain('language 只能是 zh-CN');
    await expect(
      rig.host.applyItem({
        itemId: 'general.language',
        values: { language: 'fr' },
        expected: null,
      }),
    ).rejects.toThrow(/只能是 zh-CN/);
    await expect(
      rig.host.applyItem({ itemId: 'general.theme', values: { theme: 'neon' }, expected: null }),
    ).rejects.toThrow(/theme 只能是/);
    expect(await cards(rig)).toHaveLength(0);
  });

  it('required:true on a user-only item carries the located target (before) for the setup card', async () => {
    const rig = await makeRig();
    await rig.settings.update({
      mcpServers: [{ id: 'off', name: 'Off', transport: 'stdio', command: 'echo', enabled: false }],
    } as never);
    const ctx = runCtx(rig, { loopType: 'task' });
    const result = await rig.host.forRun(ctx).change({
      id: 'mcp.servers',
      values: { server: 'off', enabled: true },
      reason: '任务需要这个服务',
      required: true,
    });
    expect(result).toMatchObject({ ok: false, errorCode: 'SETUP_REQUIRED' });
    expect(ctx.setup).toEqual([
      {
        kind: 'setting',
        itemId: 'mcp.servers',
        before: { server: 'off', enabled: false },
        reason: '任务需要这个服务',
      },
    ]);
  });
});

describe('settings catalog host: D89 review round 3', () => {
  it('settle: revocations run first and a throwing step never skips the others', async () => {
    const revoked: PermissionRevokedEvent[] = [];
    const interrupted: unknown[] = [];
    const bot = makeBot('bot_s', {
      mcp_server_ids: ['srv'],
      app_connection_ids: ['conn_a'],
      browser_profile: '',
    });
    let current = bot;
    let mcpCalls = 0;
    const update = await applyBotProfileUpdate(
      {
        bots: {
          getOrThrow: async () => current,
          update: async (_id, profile) => (current = { ...current, profile } as Bot),
        },
        settings: {
          get: async () =>
            ({
              mcpServers: [
                { id: 'srv', name: 'S', transport: 'stdio', command: 'x', enabled: true },
              ],
              browserProfiles: [{ id: 'bpf', name: 'B', createdAt: 1 }],
            }) as never,
        },
        agentCatalog: () => [],
        browserProfiles: {
          assertSelectable: async () => undefined,
          profileKeyFor: async () => `${current.profile.runtime.browser_profile}`,
          onBotProfileChanged: async () => {
            throw new Error('browser host gone');
          },
        },
        effects: {
          publishInterrupted: (count, scope) => void interrupted.push({ count, scope }),
          revokeMcp: async (entries) => {
            mcpCalls += 1;
            // The first revocation call (servers) blows up; the connection one must still run.
            if (mcpCalls === 1) throw new Error('listener exploded');
            for (const entry of entries) {
              revoked.push({ scope: 'mcp', botIds: entry.botIds, serverId: entry.serverId });
            }
          },
          revokeMcpServerChanges: async () => undefined,
        },
        publish: () => undefined,
      },
      'bot_s',
      {
        ...bot.profile,
        runtime: {
          ...bot.profile.runtime,
          mcp_server_ids: [],
          app_connection_ids: [],
          browser_profile: 'bpf',
        },
      },
    );
    const warnings = await update.settle();
    expect(revoked).toEqual([{ scope: 'mcp', botIds: ['bot_s'], serverId: 'conn_a' }]);
    expect(warnings).toEqual([
      'revoke mcp servers: listener exploded',
      'browser profile switch: browser host gone',
    ]);
    // Second call is a no-op.
    expect(await update.settle()).toEqual([]);
  });

  it('a throw after the committed write still runs the unlock side effects (revocation is not lost)', async () => {
    const rig = await makeRig({ realBotProfiles: true });
    await rig.settings.update({
      mcpServers: [{ id: 'srv', name: 'Srv', transport: 'stdio', command: 'echo', enabled: true }],
    } as never);
    const bot = rig.bots.get('bot_a')!;
    rig.bots.set('bot_a', {
      ...bot,
      profile: { ...bot.profile, runtime: { ...bot.profile.runtime, mcp_server_ids: ['srv'] } },
    } as Bot);
    // After the write lands, the follow-up read inside the lock throws.
    const originalSet = rig.bots.set.bind(rig.bots);
    const originalGet = rig.bots.get.bind(rig.bots);
    let armed = false;
    rig.bots.set = (id, value) => {
      armed = true;
      return originalSet(id, value);
    };
    rig.bots.get = (id) => {
      if (armed) throw new Error('read after write failed');
      return originalGet(id);
    };
    await expect(
      rig.host.applyItem({
        itemId: 'bot.mcp-servers',
        values: { servers: [] },
        expected: null,
        target: { botId: 'bot_a' },
      }),
    ).rejects.toThrow(/read after write failed/);
    expect(rig.revocations).toEqual([{ scope: 'mcp', botIds: ['bot_a'], serverId: 'srv' }]);
  });

  it('auto verification: an opposite-direction change does not close a widening card', async () => {
    const rig = await makeRig({ realBotProfiles: true });
    const bot = rig.bots.get('bot_a')!;
    rig.bots.set('bot_a', {
      ...bot,
      profile: {
        ...bot.profile,
        runtime: {
          ...bot.profile.runtime,
          network_policy: 'allowlist',
          network_allowlist: ['a.com'],
        },
      },
    } as Bot);
    const result = await rig.host.forRun(runCtx(rig)).change({
      id: 'bot.network',
      values: { policy: 'open' },
      reason: '需要访问外网',
    });
    const id = messageIdIn(result.content);
    expect(await cardOf(rig, id)).toMatchObject({ mode: 'user-only', proposed: null });
    // Someone tightens the network elsewhere: changed, but not what the card asked for.
    await rig.host.applyItem({
      itemId: 'bot.network',
      values: { policy: 'none' },
      expected: null,
      target: { botId: 'bot_a' },
    });
    expect(await rig.host.completeCard(id, { auto: true })).toEqual({
      state: 'pending',
      verified: false,
    });
    expect(rig.wakes).toHaveLength(0);
    rig.clock.advance(31_000);
    await rig.host.applyItem({
      itemId: 'bot.network',
      values: { policy: 'open' },
      expected: null,
      target: { botId: 'bot_a' },
    });
    expect(await rig.host.completeCard(id, { auto: true })).toEqual({
      state: 'applied',
      verified: true,
    });
    expect(rig.wakes).toHaveLength(1);
  });

  it('auto verification: a card with proposed values settles only when they are met', async () => {
    const rig = await makeRig();
    const result = await rig.host.forRun(runCtx(rig)).change({
      id: 'capability.tts',
      values: { provider: 'dashscope', model: 'dashscope/qwen-image-plus' },
      reason: '要画图',
    });
    const id = messageIdIn(result.content);
    expect(await cardOf(rig, id)).toMatchObject({ mode: 'form' });
    await rig.host.applyItem({
      itemId: 'capability.tts',
      values: { provider: 'dashscope', model: 'dashscope/cosyvoice-v2', apiKey: SECRET },
      expected: null,
    });
    expect(await rig.host.completeCard(id, { auto: true })).toEqual({
      state: 'pending',
      verified: false,
    });
    rig.clock.advance(31_000);
    await rig.host.applyItem({
      itemId: 'capability.tts',
      values: { provider: 'dashscope', model: 'dashscope/qwen-image-plus' },
      expected: null,
    });
    expect(await rig.host.completeCard(id, { auto: true })).toEqual({
      state: 'applied',
      verified: true,
    });
  });
});

describe('settings catalog host: recheck pending link cards on conversation reopen (P2)', () => {
  /** 手造一张卡消息（历史 pending 卡：出卡时条目还没有内嵌卡，mode 是 link）。 */
  async function appendCard(
    rig: Rig,
    card: Pick<SettingCardContent, 'itemId' | 'mode'> &
      Partial<Pick<SettingCardContent, 'proposed' | 'before' | 'target' | 'botId'>>,
  ): Promise<Message> {
    return await rig.messages.append({
      conversationId: rig.conversationId,
      senderType: 'system',
      kind: 'system_event',
      event: SETTING_CARD_EVENT,
      text: '设置卡',
      runId: null,
      setting: {
        botId: 'bot_a',
        runId: null,
        target: {},
        proposed: null,
        before: null,
        reason: 'r',
        state: 'pending',
        ...card,
      } satisfies SettingCardContent,
    });
  }

  it('值已在别处改好 → 标 applied 并唤醒一次；再核对不重复', async () => {
    const rig = await makeRig();
    // 出卡时开着开机启动（before 快照），用户后来在设置页关掉了。
    const card = await appendCard(rig, {
      itemId: 'general.launch-at-login',
      mode: 'link',
      before: { enabled: true },
    });
    await rig.settings.update({ launchAtLogin: false });
    expect(await rig.host.recheckCard(card.id)).toEqual({ state: 'applied', verified: true });
    expect((await cardOf(rig, card.id)).state).toBe('applied');
    expect((await cardOf(rig, card.id)).applied).toEqual({ enabled: false });
    expect(rig.wakes).toHaveLength(1);
    // 已落定的卡再核对（重复打开对话）原样返回，不重复唤醒。
    expect(await rig.host.recheckCard(card.id)).toEqual({ state: 'applied', verified: null });
    expect(rig.wakes).toHaveLength(1);
  });

  it('值还没变 → 保持 pending，不唤醒', async () => {
    const rig = await makeRig();
    const card = await appendCard(rig, {
      itemId: 'general.launch-at-login',
      mode: 'link',
      before: { enabled: true },
    });
    expect(await rig.host.recheckCard(card.id)).toEqual({ state: 'pending', verified: false });
    expect((await cardOf(rig, card.id)).state).toBe('pending');
    expect(rig.wakes).toHaveLength(0);
  });

  it('显式 fallback 条目（profile.user-facts）读 unknown，不擅自标完成；手动「我已设置好」仍可以', async () => {
    const rig = await makeRig();
    const card = await appendCard(rig, { itemId: 'profile.user-facts', mode: 'link' });
    // 没有不含原文的安全信号（EXPLICIT_ADAPTER_FALLBACK）：values 保持 null，状态 unknown。
    expect(
      await rig.host.read('profile.user-facts', {
        botId: null,
        conversationId: null,
        workdirId: null,
      }),
    ).toMatchObject({ status: 'unknown', values: null });
    // unknown = 无法核对：recheck 保持 pending（verified null，不是「核对过没通过」）。
    expect(await rig.host.recheckCard(card.id)).toEqual({ state: 'pending', verified: null });
    expect((await cardOf(rig, card.id)).state).toBe('pending');
    expect(rig.wakes).toHaveLength(0);
    // 用户亲手点的 complete：unknown 无法核对 → 按用户所说标 applied（verified null），仍唤醒。
    expect(await rig.host.completeCard(card.id)).toEqual({ state: 'applied', verified: null });
    expect(rig.wakes).toHaveLength(1);
  });

  it('只读条目（diagnostics）与非 link 卡不核对、不落定', async () => {
    const rig = await makeRig();
    const readonly = await appendCard(rig, { itemId: 'diagnostics.status', mode: 'link' });
    expect(await rig.host.recheckCard(readonly.id)).toEqual({ state: 'pending', verified: null });
    const confirm = await appendCard(rig, { itemId: 'general.launch-at-login', mode: 'confirm' });
    expect(await rig.host.recheckCard(confirm.id)).toEqual({ state: 'pending', verified: null });
    expect((await cardOf(rig, readonly.id)).state).toBe('pending');
    expect((await cardOf(rig, confirm.id)).state).toBe('pending');
    expect(rig.wakes).toHaveLength(0);
    expect(
      await rig.host.read('diagnostics.status', {
        botId: null,
        conversationId: null,
        workdirId: null,
      }),
    ).toMatchObject({ status: 'readonly', values: null });
  });

  it('跳转卡快照只有开关、条数或摘要，不含路径、密钥、人设原文', async () => {
    const persona = '人设原文-UNIQUE_PERSONA_7f3a';
    const duty = '职责原文-UNIQUE_DUTY_7f3a';
    const boundary = '边界原文-UNIQUE_BOUNDARY_7f3a';
    const command = 'npx /Users/secret/bin/mcp --token sk-live-SECRETVALUE';
    const envSecret = 'sk-env-SECRETVALUE';
    const mcpbPath = '/Users/secret/toolchains/mcpb/LocalPkg@1.2.3/start';
    const skillName = 'UNIQUE_SKILL_7f3a';
    const rig = await makeRig({
      oauthClients: { count: async () => 2 },
      fileGrants: { countForBot: async (botId) => (botId === 'bot_a' ? 3 : 0) },
      schedules: { countForBot: async (botId) => (botId === 'bot_a' ? 4 : 0) },
      watches: { countForBot: async (botId) => (botId === 'bot_a' ? 5 : 0) },
      skills: {
        list: async () => [{ name: skillName, status: 'active' }],
        enable: () => undefined,
        disable: () => undefined,
      },
    });
    const bot = rig.bots.get('bot_a')!;
    bot.profile = {
      ...bot.profile,
      persona: { ...bot.profile.persona, personality: persona },
      role: { ...bot.profile.role, responsibilities: duty },
      boundaries: [boundary],
    };
    await rig.settings.update({
      mcpServers: [
        {
          id: 'custom-1',
          name: 'Custom',
          transport: 'stdio',
          command,
          env: { TOKEN: envSecret },
          enabled: true,
          autoApprove: false,
          auth: 'none',
        },
        {
          id: 'pkg-1',
          name: 'From package',
          transport: 'stdio',
          command: mcpbPath,
          enabled: true,
          autoApprove: false,
          auth: 'none',
          source: {
            kind: 'mcpb',
            name: 'LocalPkg',
            version: '1.2.3',
            sha256: 'ab'.repeat(32),
          },
        },
      ] as never,
    });

    const globalTarget = { botId: null, conversationId: null, workdirId: null };
    const botTarget = { botId: 'bot_a', conversationId: rig.conversationId, workdirId: null };
    const custom = await rig.host.read('developer.custom-mcp', globalTarget);
    const oauth = await rig.host.read('developer.oauth-clients', globalTarget);
    const mcpb = await rig.host.read('developer.mcpb', globalTarget);
    const identity = await rig.host.read('bot.identity', botTarget);
    const access = await rig.host.read('bot.file-access', botTarget);
    const schedule = await rig.host.read('schedules.schedule', botTarget);
    const watch = await rig.host.read('schedules.watch', botTarget);
    expect(custom).toMatchObject({ values: { count: 1 } });
    expect(oauth).toMatchObject({ values: { count: 2 } });
    expect(mcpb).toMatchObject({ values: { count: 1 } });
    expect(identity?.values).toEqual({ digest: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(access).toMatchObject({ values: { count: 3 } });
    expect(schedule).toMatchObject({ values: { count: 4 } });
    expect(watch).toMatchObject({ values: { count: 5 } });

    const dumped = JSON.stringify({
      custom,
      oauth,
      mcpb,
      identity,
      access,
      schedule,
      watch,
    });
    for (const secret of [
      persona,
      duty,
      boundary,
      command,
      envSecret,
      mcpbPath,
      skillName,
      'LocalPkg',
    ]) {
      expect(dumped).not.toContain(secret);
    }
    const facade = rig.host.forRun(runCtx(rig));
    expect((await facade.read('developer.custom-mcp', undefined)).content).not.toContain(command);
    expect((await facade.read('bot.identity', undefined)).content).not.toContain(persona);
    expect((await facade.read('bot.identity', undefined)).content).not.toContain(duty);
  });

  it('自定义 MCP 条数变了才结卡；人设摘要变了才结卡，没变保持 pending', async () => {
    const rig = await makeRig();
    const created = await rig.host.forRun(runCtx(rig)).change({
      id: 'developer.custom-mcp',
      reason: '加一个自定义 MCP',
    });
    expect(created.ok).toBe(true);
    const mcpCard = (await cards(rig)).at(-1)!;
    expect((await cardOf(rig, mcpCard.id)).before).toEqual({ count: 0 });
    expect(await rig.host.recheckCard(mcpCard.id)).toEqual({ state: 'pending', verified: false });

    const command = 'npx /Users/secret/bin/mcp --token sk-live-SECRETVALUE';
    await rig.settings.update({
      mcpServers: [
        {
          id: 'custom-1',
          name: 'Custom',
          transport: 'stdio',
          command,
          env: { TOKEN: 'sk-env-SECRETVALUE' },
          enabled: true,
          autoApprove: false,
          auth: 'none',
        },
      ] as never,
    });
    expect(await rig.host.recheckCard(mcpCard.id)).toEqual({ state: 'applied', verified: true });
    expect((await cardOf(rig, mcpCard.id)).applied).toEqual({ count: 1 });
    expect(JSON.stringify(await cardOf(rig, mcpCard.id))).not.toContain(command);
    expect(JSON.stringify(await cardOf(rig, mcpCard.id))).not.toContain('sk-env-SECRETVALUE');
    expect(rig.wakes).toHaveLength(1);

    const botTarget = { botId: 'bot_a', conversationId: rig.conversationId, workdirId: null };
    const before = await rig.host.read('bot.identity', botTarget);
    const identityCard = await appendCard(rig, {
      itemId: 'bot.identity',
      mode: 'link',
      before: before?.values ?? null,
      target: { botId: 'bot_a' },
    });
    expect(await rig.host.recheckCard(identityCard.id)).toEqual({
      state: 'pending',
      verified: false,
    });
    const bot = rig.bots.get('bot_a')!;
    const persona = '人设原文-UNIQUE_PERSONA_7f3a';
    bot.profile = {
      ...bot.profile,
      persona: { ...bot.profile.persona, personality: persona },
      role: { ...bot.profile.role, responsibilities: '职责原文-UNIQUE_DUTY_7f3a' },
      boundaries: ['边界原文-UNIQUE_BOUNDARY_7f3a'],
    };
    expect(await rig.host.recheckCard(identityCard.id)).toEqual({
      state: 'applied',
      verified: true,
    });
    const applied = (await cardOf(rig, identityCard.id)).applied;
    expect(applied).toEqual({ digest: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(applied).not.toEqual(before?.values);
    expect(JSON.stringify(applied)).not.toContain(persona);
    expect(rig.wakes).toHaveLength(2);
    expect(await rig.host.recheckCard(identityCard.id)).toEqual({
      state: 'applied',
      verified: null,
    });
    expect(rig.wakes).toHaveLength(2);
  });
});
