import { describe, expect, it } from 'vitest';
import {
  CAPABILITY_SETTING_IDS,
  CARD_KEYS,
  DIRECT_ITEM_IDS,
  EXCLUDED_SETTING_LOCATIONS,
  PENDING_DESKTOP_ANCHORS,
  SENSITIVE_FIELD_TYPES,
  SETTINGS_SEARCH_MAX_RESULTS,
  SETTING_GROUP_TITLES,
  cardComponentProblems,
  checkProposedValues,
  closestSettingItemIds,
  getSettingItem,
  groupOverview,
  itemIdsForBotPaths,
  itemIdsForServiceMethod,
  itemIdsForSettingsPaths,
  listSettingItems,
  searchSettingItems,
  sensitiveFieldNames,
  settingFieldSpecSchema,
  settingItemSchema,
  settingsAdapterCoverageProblems,
  settingsCoverageProblems,
  settingsSchema,
  settingsUpdateInputSchema,
  type SettingItem,
  type SettingsUiScan,
} from '../../src/index.js';
import { scanSettingsUi } from './settings-ui-scan.js';

/** 设置目录（todo/conversational-app-setup.md §4）：条目完整性、白名单、敏感字段、覆盖率。 */

const items = listSettingItems();

describe('settings catalog integrity', () => {
  it('ships schema-valid items with unique ids', () => {
    for (const entry of items) {
      expect(settingItemSchema.safeParse(entry).success, entry.id).toBe(true);
    }
    const ids = items.map((entry) => entry.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) expect(getSettingItem(id)?.id).toBe(id);
    expect(getSettingItem('no.such-item')).toBeNull();
  });

  it('registers every row of the §4.2 table', () => {
    const ids = new Set(items.map((entry) => entry.id));
    for (const id of [
      'models.default-main',
      'models.default-light',
      'models.provider',
      ...Object.values(CAPABILITY_SETTING_IDS),
      'models.embedding-local',
      'search.provider',
      'connections.connect',
      'connections.tool-policy',
      'mail.account',
      'mail.plugin',
      'mail.mailbox',
      'agents.external',
      'bot.model',
      'bot.light-model',
      'bot.background-model',
      'models.task-engine',
      'models.background-model',
      'bot.browser-profile',
      'bot.network',
      'bot.mcp-servers',
      'mcp.instance',
      'bot.apps',
      'bot.skills',
      'bot.identity',
      'bot.role',
      'schedules.schedule',
      'schedules.watch',
      'profile.user-facts',
      'project.title',
      'project.goal',
      'project.members',
      'project.lead',
      'workdir.protect-rules',
      'workdir.ports',
      'hardware.microphone',
      'hardware.camera',
      'general.theme',
      'general.language',
      'general.launch-at-login',
      'general.about',
      'general.task-loop',
      'general.task-concurrency',
      'environment.toolchains',
      'environment.node',
      'environment.sandbox',
      'environment.allowlist',
      'developer.custom-mcp',
      'developer.oauth-clients',
      'developer.mcpb',
      'diagnostics.status',
      'diagnostics.usage',
    ]) {
      expect(ids.has(id), id).toBe(true);
    }
    // 七个能力模型条目与 settings.capabilityModels 的键一一对应。
    const capabilityKeys = Object.keys(settingsSchema.parse({}).capabilityModels).sort();
    expect(Object.keys(CAPABILITY_SETTING_IDS).sort()).toEqual(capabilityKeys);
  });

  it('points dedicated-tool items at the existing tools (§5.2)', () => {
    const via = Object.fromEntries(
      items.flatMap((entry) =>
        entry.write.via === 'catalog' ? [] : [[entry.id, entry.write.via.tool]],
      ),
    );
    expect(via).toEqual({
      'connections.connect': 'app_request_connection',
      'mail.account': 'mail_request_setup',
      'bot.identity': 'propose_profile_change',
      'bot.role': 'propose_profile_change',
      'bot.file-access': 'request_access',
      'schedules.schedule': 'schedule',
      'schedules.watch': 'watch_create',
      'triggers.trigger': 'trigger_create',
    });
  });

  it('pins the user-only safety switches (§5.3 第 5 条、决策 4)', () => {
    const userOnly = items
      .filter((entry) => entry.write.maxMode === 'user-only')
      .map((entry) => entry.id);
    expect(userOnly.sort()).toEqual(
      [
        'computer.control',
        'power.control',
        'browser.real-driver',
        'connections.taint-guard',
        'environment.allowlist',
        'environment.node',
        'environment.sandbox',
        'environment.toolchains',
        'general.bot-home-trust',
        'plugins.marketplace',
        'remote.devices',
        'workdir.ports',
        'workdir.protect-rules',
      ].sort(),
    );
    // 放开 Bot 网络 / 放宽工具策略 / 放宽智能体权限：值相关的 user-only。
    for (const id of ['bot.network', 'connections.tool-policy', 'mcp.servers', 'bot.agent']) {
      expect(getSettingItem(id)?.write.wideningMode, id).toBe('user-only');
    }
    for (const entry of items) {
      // 供应链信任根 / 计算机操控 / Bot 文件夹信任开关：user-only 但 generic——不出权限（§4.2.4）。
      if (
        entry.id === 'plugins.marketplace' ||
        entry.id === 'environment.node' ||
        entry.id === 'computer.control' ||
        entry.id === 'power.control' ||
        entry.id === 'browser.real-driver' ||
        entry.id === 'general.bot-home-trust'
      )
        continue;
      if (entry.write.maxMode === 'user-only' || entry.write.wideningMode !== undefined) {
        expect(entry.write.widensPermission, entry.id).toBe(true);
      }
    }
  });

  it('keeps renderer-owned items at confirm at most, with no core store', () => {
    const renderer = items.filter((entry) => entry.owner === 'renderer');
    expect(renderer.map((entry) => entry.id).sort()).toEqual(
      [
        'general.chat-display',
        'general.language',
        'general.theme',
        'hardware.camera',
        'hardware.microphone',
      ].sort(),
    );
    for (const entry of renderer) {
      expect(entry.write.maxMode).not.toBe('direct');
      expect(entry.store.kind).toBe('renderer');
    }
    for (const entry of items) {
      if (entry.store.kind === 'renderer') expect(entry.owner).toBe('renderer');
    }
  });

  it('marks read-only items as link-only and never writable', () => {
    for (const entry of items.filter((candidate) => candidate.readOnly)) {
      expect(entry.write.maxMode).toBe('link');
      expect(entry.card).toBeNull();
      expect(entry.store.kind).toBe('none');
    }
  });

  it('uses only registered card keys (CARD_KEYS = keys the items use)', () => {
    const used = new Set(items.flatMap((entry) => (entry.card === null ? [] : [entry.card])));
    expect([...used].sort()).toEqual([...CARD_KEYS].sort());
  });

  it('matches the store scope: bot items store on the bot, global items never do', () => {
    for (const entry of items) {
      if (entry.store.kind === 'bot') expect(entry.scope, entry.id).toBe('bot');
      if (entry.scope === 'project' || entry.scope === 'workdir') {
        expect(entry.store.kind, entry.id).toBe('service');
      }
    }
  });

  it('registers environment.node with the customNodePath top-level scalar (user-only)', () => {
    expect(settingsSchema.parse({}).customNodePath).toBe('');
    expect(settingsSchema.parse({ customNodePath: '/usr/local/bin/node' }).customNodePath).toBe(
      '/usr/local/bin/node',
    );
    expect(settingsSchema.safeParse({ customNodePath: 'x'.repeat(4097) }).success).toBe(false);
    expect(settingsUpdateInputSchema.parse({}).customNodePath).toBeUndefined();
    expect(
      settingsUpdateInputSchema.parse({ customNodePath: '/usr/local/bin/node' }).customNodePath,
    ).toBe('/usr/local/bin/node');
    expect(settingsUpdateInputSchema.safeParse({ customNodePath: 'x'.repeat(4097) }).success).toBe(
      false,
    );
    const item = getSettingItem('environment.node');
    expect(item).not.toBeNull();
    expect(item?.group).toBe('environment');
    expect(item?.scope).toBe('global');
    expect(item?.write.maxMode).toBe('user-only');
    expect(item?.write.widensPermission).toBe(false);
    expect(item?.card).toBe('field-editor');
    expect(item?.fields).toEqual([
      expect.objectContaining({ name: 'path', type: 'text', path: 'customNodePath' }),
    ]);
    expect(item?.deepLink).toEqual({
      surface: 'settings',
      section: 'environment',
      anchor: 'environment',
    });
    expect(item?.store).toEqual({
      kind: 'settings',
      paths: ['customNodePath'],
      generic: true,
    });
    expect(itemIdsForSettingsPaths(['customNodePath'])).toContain('environment.node');
  });
});

describe('direct whitelist (§4.3 测试三)', () => {
  it('only DIRECT_ITEM_IDS carry maxMode direct', () => {
    const direct = items
      .filter((entry) => entry.write.maxMode === 'direct')
      .map((entry) => entry.id);
    expect(direct.sort()).toEqual([...DIRECT_ITEM_IDS].sort());
    expect([...DIRECT_ITEM_IDS].sort()).toEqual(
      [
        'bot.light-model',
        'bot.model',
        'bot.background-model',
        'models.background-model',
        'models.default-light',
        'models.default-main',
      ].sort(),
    );
  });

  it('direct items are core-owned model pickers with an embedded card and nothing sensitive', () => {
    for (const id of DIRECT_ITEM_IDS) {
      const entry = getSettingItem(id)!;
      expect(entry.owner).toBe('core');
      expect(entry.card).not.toBeNull();
      expect(entry.write.via).toBe('catalog');
      expect(entry.write.widensPermission).toBe(false);
      expect(entry.write.wideningMode).toBeUndefined();
      expect(entry.fields.map((spec) => spec.type)).toEqual(['model']);
      expect(sensitiveFieldNames(entry)).toEqual([]);
    }
  });
});

describe('sensitive fields (§七)', () => {
  it('marks every secret / oauth / account field sensitive', () => {
    for (const entry of items) {
      for (const spec of entry.fields) {
        if (SENSITIVE_FIELD_TYPES.has(spec.type))
          expect(spec.sensitive, `${entry.id}.${spec.name}`).toBe(true);
      }
    }
  });

  it('never lets an item with sensitive fields be direct, and rejects them in values', () => {
    const withSecrets = items.filter((entry) => sensitiveFieldNames(entry).length > 0);
    expect(withSecrets.length).toBeGreaterThan(0);
    for (const entry of withSecrets) {
      expect(entry.write.maxMode, entry.id).not.toBe('direct');
      // confirm 档条目（如能力模型）也只能预填非敏感字段：values 带上敏感字段即拒绝。
      const values = Object.fromEntries(sensitiveFieldNames(entry).map((name) => [name, 'sk-x']));
      expect(checkProposedValues(entry, values).sensitive.sort()).toEqual(
        sensitiveFieldNames(entry).sort(),
      );
    }
  });

  it('flags unknown keys and passes clean values', () => {
    const tts = getSettingItem('capability.tts')!;
    expect(checkProposedValues(tts, { provider: 'dashscope', model: 'qwen3-tts-flash' })).toEqual({
      sensitive: [],
      unknown: [],
    });
    expect(checkProposedValues(tts, { apiKey: 'sk', bogus: 1 })).toEqual({
      sensitive: ['apiKey'],
      unknown: ['bogus'],
    });
  });
});

describe('catalog queries', () => {
  it('finds items by need, keyword and title, capped at 10', () => {
    // DEV-133：image / video 条目已删除（生成能力走插件条目），检索不再命中。
    expect(searchSettingItems('生成图片').map((entry) => entry.id)).toEqual([]);
    expect(searchSettingItems('读我的邮件')[0]?.id).toBe('mail.account');
    // 三类邮件设置各自可检索：新增邮箱 / 邮件插件配置 / 已有邮箱的绑定。
    expect(searchSettingItems('添加邮箱')[0]?.id).toBe('mail.account');
    expect(searchSettingItems('邮件插件配置')[0]?.id).toBe('mail.plugin');
    expect(searchSettingItems('把邮箱交给 Bot')[0]?.id).toBe('mail.mailbox');
    expect(searchSettingItems('Notion')[0]?.id).toBe('connections.connect');
    expect(searchSettingItems('换个默认模型').map((entry) => entry.id)).toEqual(
      expect.arrayContaining(['models.default-main', 'models.default-light']),
    );
    expect(searchSettingItems('把文字读出来')[0]?.id).toBe('capability.tts');
    expect(searchSettingItems('模型').length).toBeLessThanOrEqual(SETTINGS_SEARCH_MAX_RESULTS);
    expect(searchSettingItems('')).toEqual([]);
    expect(searchSettingItems('   ')).toEqual([]);
    expect(searchSettingItems('完全无关的词zzz')).toEqual([]);
  });

  it('suggests the closest ids for an unknown id', () => {
    expect(closestSettingItemIds('models.default-mian')).toContain('models.default-main');
    expect(closestSettingItemIds('capability.embeeding')).toContain('capability.embedding');
    expect(closestSettingItemIds('whatever').length).toBeLessThanOrEqual(3);
  });

  it('groups every item exactly once in the overview', () => {
    const overview = groupOverview();
    const flat = overview.flatMap((row) => row.itemIds);
    expect(flat.sort()).toEqual(items.map((entry) => entry.id).sort());
    for (const row of overview) {
      expect(row.title).toBe(SETTING_GROUP_TITLES[row.group]);
      expect(row.itemIds.length).toBeGreaterThan(0);
    }
  });

  it('maps settings / bot / service writes to item ids (settings.changed)', () => {
    expect(itemIdsForSettingsPaths(['capabilityModels']).sort()).toEqual(
      Object.values(CAPABILITY_SETTING_IDS).sort(),
    );
    expect(itemIdsForSettingsPaths(['capabilityModels.tts'])).toEqual(['capability.tts']);
    expect(itemIdsForSettingsPaths(['defaultMainModel', 'defaultLightModel'])).toEqual([
      'models.default-main',
      'models.default-light',
    ]);
    expect(itemIdsForSettingsPaths(['apps'])).toEqual(['connections.taint-guard']);
    expect(itemIdsForSettingsPaths(['nothingHere'])).toEqual([]);
    expect(itemIdsForBotPaths(['runtime.model'])).toEqual(['bot.model']);
    expect(itemIdsForBotPaths(['runtime'])).toContain('bot.network');
    expect(itemIdsForServiceMethod('projects.update')).toEqual(['project.title', 'project.goal']);
    expect(itemIdsForServiceMethod('environment.reinstall')).toEqual(['environment.toolchains']);
  });

  it('declares settings paths that exist in settingsSchema', () => {
    const defaults = settingsSchema.parse({}) as Record<string, unknown>;
    for (const entry of items) {
      if (entry.store.kind !== 'settings') continue;
      for (const path of entry.store.paths) {
        let node: unknown = defaults;
        for (const key of path.split('.')) {
          expect(node !== null && typeof node === 'object', `${entry.id}:${path}`).toBe(true);
          expect(key in (node as Record<string, unknown>), `${entry.id}:${path}`).toBe(true);
          node = (node as Record<string, unknown>)[key];
        }
      }
    }
  });
});

describe('UI coverage (§4.3 测试一 / 测试二 shared 部分)', () => {
  const scan = scanSettingsUi();

  it('scans the real settings UI', () => {
    // 宽松扫描也必须扫到已知位置，否则说明扫描规则失效。
    expect(scan.settingsSections).toEqual(expect.arrayContaining(['general', 'models']));
    // 「应用」分区已移除（连接相关都在扩展中心）；「插件」分区并入扩展中心「设置」页签。
    expect(scan.settingsSections).not.toContain('apps');
    expect(scan.settingsSections).not.toContain('plugins');
    expect(scan.anchors).toEqual(
      expect.arrayContaining(['default-models', 'web-search', 'agent-*']),
    );
    expect(scan.anchorSections['default-models']).toBe('models');
    // D104 UI 修正：技能 / 连接 / MCP / 邮件不再是页签，是「已安装」的内容筛选。
    // D105 P4：两页签收敛（本机应用协作收编为已安装页的系统卡）。
    // 「待安装」页签：下载完成、等待确认安装的市场插件（对象管理，不是设置）。
    // 「更新」页签：有更新的已安装插件聚合页（对象管理，不是设置）。
    // 「设置」页签：原设置「插件」分区并入扩展中心后的落点。
    // 「本机技能」页签：~/.agents/skills 等本机已装技能的静态扫描结果。
    // 原「我的」页签已迁到「设置 → KepCup Connect → 我的插件」，扩展中心不再有该页签。
    expect(scan.extensionCenterTabs).toEqual([
      'market',
      'pending',
      'installed',
      'updates',
      'local',
      'settings',
    ]);
    expect(scan.extensionCenterTabs).not.toContain('mine');
    expect(scan.botPanelTabs).toEqual(
      expect.arrayContaining(['profile', 'skills', 'access', 'schedules']),
    );
  });

  it('every settings location has an item or an exclusion; every deep link lands', () => {
    expect(settingsCoverageProblems(scan)).toEqual([]);
  });

  it('flags a new unregistered section / anchor / tab and a dead deep link', () => {
    const grown: SettingsUiScan = {
      ...scan,
      settingsSections: [...scan.settingsSections, 'brand-new'],
      anchors: [...scan.anchors, 'brand-new-anchor'],
      extensionCenterTabs: [...scan.extensionCenterTabs, 'store'],
      botPanelTabs: [...scan.botPanelTabs, 'insights'],
    };
    const problems = settingsCoverageProblems(grown);
    expect(problems.some((line) => line.includes('brand-new'))).toBe(true);
    expect(problems.some((line) => line.includes('brand-new-anchor'))).toBe(true);
    expect(problems.some((line) => line.includes('store'))).toBe(true);
    expect(problems.some((line) => line.includes('insights'))).toBe(true);

    const dead: SettingItem = {
      ...getSettingItem('models.default-main')!,
      id: 'models.dead-link',
      deepLink: { surface: 'settings', section: 'models', anchor: 'models-default' },
    };
    expect(
      settingsCoverageProblems(scan, { items: [...items, dead] }).some((line) =>
        line.includes('models-default'),
      ),
    ).toBe(true);
    const misplaced: SettingItem = {
      ...dead,
      deepLink: { surface: 'settings', section: 'search', anchor: 'default-models' },
    };
    expect(settingsCoverageProblems(scan, { items: [...items, misplaced] })).toEqual([
      'models.dead-link：锚点 default-models 在分区 models，深链却写 search',
    ]);
  });

  it('pending anchors are still missing in the UI (delete them once the desktop adds them)', () => {
    for (const anchor of PENDING_DESKTOP_ANCHORS) expect(scan.anchors).not.toContain(anchor);
    // 登记为待补、界面上却已经有了：提示删掉登记（desktop 已补齐 bot-model，借它构造）。
    expect(scan.anchors).toContain('bot-model');
    expect(
      settingsCoverageProblems(scan, { pendingAnchors: [...PENDING_DESKTOP_ANCHORS, 'bot-model'] }),
    ).toEqual(['待补锚点 bot-model 已存在：从 PENDING_DESKTOP_ANCHORS 删掉']);
  });

  it('exclusions explain themselves and point at live locations', () => {
    for (const entry of EXCLUDED_SETTING_LOCATIONS) expect(entry.reason.length).toBeGreaterThan(4);
    const shrunk: SettingsUiScan = {
      ...scan,
      botPanelTabs: scan.botPanelTabs.filter((tab) => tab !== 'wiki'),
    };
    expect(settingsCoverageProblems(shrunk)).toEqual([
      '排除表的 bot-panel-tab wiki 在界面上已不存在',
    ]);
  });
});

describe('store.generic discipline (todo/settings-catalog-registry.md §4.2.4)', () => {
  it('generic items are plain top-level scalars: no sensitive / multiple / nested / widening', () => {
    const generic = items.filter(
      (entry) => entry.store.kind === 'settings' && entry.store.generic === true,
    );
    expect(generic.map((entry) => entry.id)).toEqual([
      'profile.user-name',
      'browser.real-driver',
      'computer.control',
      'power.control',
      'general.workbench',
      'general.show-butler',
      'general.show-bot-pairs',
      'general.bot-home-trust',
      'general.conversation-compaction',
      'general.task-view-mode',
      'environment.node',
      'remote.enabled',
      'remote.relay',
      'plugins.updates',
      'plugins.marketplace',
    ]);
    const defaults = settingsSchema.parse({}) as Record<string, unknown>;
    for (const entry of generic) {
      expect(entry.owner, entry.id).toBe('core');
      expect(entry.scope, entry.id).toBe('global');
      expect(entry.write.via, entry.id).toBe('catalog');
      expect(entry.write.widensPermission, entry.id).toBe(false);
      expect(entry.write.wideningMode, entry.id).toBeUndefined();
      for (const field of entry.fields) {
        const path = field.path ?? field.name;
        expect(field.sensitive, `${entry.id}.${field.name}`).toBe(false);
        expect(field.multiple, `${entry.id}.${field.name}`).not.toBe(true);
        expect(path.includes('.'), `${entry.id}.${field.name} path 应为顶层键`).toBe(false);
        expect(
          path in defaults,
          `${entry.id}.${field.name} path 应是 settingsSchema 的顶层键`,
        ).toBe(true);
      }
    }
  });
});

describe('renderer component map check (for the desktop lane)', () => {
  it('passes for a complete map and names missing / unknown keys', () => {
    expect(cardComponentProblems(CARD_KEYS)).toEqual([]);
    const partial = CARD_KEYS.filter((key) => key !== 'sensor');
    expect(cardComponentProblems([...partial, 'bogus'])).toEqual([
      '卡片键 sensor 在渲染层映射里没有组件',
      '渲染层映射里的 bogus 不是 CARD_KEYS 里的卡片键',
    ]);
  });
});

describe('adapter coverage (todo/settings-catalog-registry.md §4.1.4)', () => {
  const writableCore = (id: string, extra: Partial<SettingItem> = {}): SettingItem => ({
    ...getSettingItem('general.workbench')!,
    id,
    // 显式去掉 generic：这个助手要构造「需要适配器」的条目（workbench 本身已豁免）。
    store: { kind: 'settings', paths: ['demoFlag'] },
    ...extra,
  });

  it('requires adapters for core-owned catalog-writable items and flags missing ones', () => {
    const item = writableCore('general.demo-toggle');
    const problems = settingsAdapterCoverageProblems({
      items: [item],
      adapterIds: [],
    });
    expect(problems).toEqual([
      'general.demo-toggle：需要 core 适配器（core 拥有、经目录写入），但不在贡献表里，也没有登记 EXPLICIT_ADAPTER_FALLBACK 理由',
    ]);
    expect(
      settingsAdapterCoverageProblems({ items: [item], adapterIds: ['general.demo-toggle'] }),
    ).toEqual([]);
  });

  it('exempts read-only / renderer / via-tool / generic items', () => {
    const items = [
      getSettingItem('diagnostics.status')!, // readOnly
      getSettingItem('general.theme')!, // renderer
      getSettingItem('mail.account')!, // via tool
      {
        ...getSettingItem('general.workbench')!,
        store: { kind: 'settings', paths: ['workbenchEnabled'], generic: true },
      },
    ];
    expect(settingsAdapterCoverageProblems({ items, adapterIds: [] })).toEqual([]);
  });

  it('flags stale adapter registrations and explicit fallback leftovers', () => {
    const items = [writableCore('general.demo-toggle')];
    expect(
      settingsAdapterCoverageProblems({
        items,
        adapterIds: ['general.demo-toggle', 'general.gone'],
      }),
    ).toEqual(['适配器贡献登记了不存在的条目 general.gone']);
    expect(
      settingsAdapterCoverageProblems({
        items,
        adapterIds: ['general.demo-toggle'],
        explicitFallback: { 'general.demo-toggle': '已有适配器却登记 fallback' },
      }),
    ).toEqual(['EXPLICIT_ADAPTER_FALLBACK 里的 general.demo-toggle 已有适配器，fallback 是遗留']);
    expect(
      settingsAdapterCoverageProblems({
        items,
        adapterIds: [],
        explicitFallback: {
          'general.demo-toggle': '先用 fallback 占位',
          'general.no-such': '条目不存在',
        },
      }),
    ).toEqual(['EXPLICIT_ADAPTER_FALLBACK 里的 general.no-such 不是目录条目']);
  });

  it('accepts a justified explicit fallback for an otherwise-uncovered item', () => {
    expect(
      settingsAdapterCoverageProblems({
        items: [writableCore('general.demo-toggle')],
        adapterIds: [],
        explicitFallback: { 'general.demo-toggle': '没有安全信号，读状态以设置页为准' },
      }),
    ).toEqual([]);
  });

  it('accepts field path and store generic in the schema', () => {
    const item = getSettingItem('general.task-loop')!;
    expect(
      settingItemSchema.safeParse({
        ...item,
        fields: [{ ...item.fields[0]!, path: 'taskLoop.idleGuardEnabled' }],
      }).success,
    ).toBe(true);
    expect(
      settingItemSchema.safeParse({
        ...getSettingItem('general.workbench')!,
        store: { kind: 'settings', paths: ['workbenchEnabled'], generic: true },
      }).success,
    ).toBe(true);
  });
});

describe('general.task-loop catalog + settings schema (D93)', () => {
  it('registers the task-loop item, fields and deep link', () => {
    const item = getSettingItem('general.task-loop');
    expect(item).not.toBeNull();
    expect(item?.store).toEqual({ kind: 'settings', paths: ['taskLoop'] });
    expect(item?.card).toBe('field-editor');
    expect(item?.write.maxMode).toBe('confirm');
    expect(item?.deepLink).toEqual({
      surface: 'settings',
      section: 'general',
      anchor: 'general-task-loop',
    });
    expect(item?.fields.map((field) => [field.name, field.type])).toEqual([
      ['idleGuardEnabled', 'toggle'],
      ['idleWarnAfter', 'number'],
      ['idleStopAfter', 'number'],
      ['idleWindowCalls', 'number'],
      ['tokenSoftBudget', 'number'],
      ['stallTimeoutMinutes', 'number'],
      ['maxWallMinutes', 'number'],
    ]);
    expect(item?.fields.find((field) => field.name === 'idleWarnAfter')).toMatchObject({
      min: 2,
      max: 10,
      step: 1,
    });
    expect(itemIdsForSettingsPaths(['taskLoop'])).toContain('general.task-loop');
  });

  it('defaults missing values and falls back to defaults on broken stored data', () => {
    expect(settingsSchema.parse({}).taskLoop).toEqual({
      idleGuardEnabled: true,
      idleWarnAfter: 3,
      idleStopAfter: 6,
      idleWindowCalls: 12,
      tokenSoftBudget: 0,
      stallTimeoutMinutes: 20,
      maxWallMinutes: 240,
    });
    expect(settingsSchema.parse({ taskLoop: { idleWarnAfter: 4 } }).taskLoop).toMatchObject({
      idleWarnAfter: 4,
      idleStopAfter: 6,
      idleWindowCalls: 12,
      tokenSoftBudget: 0,
    });
    // 读取容错：损坏的旧数据回落到默认值，而不是让整份设置解析失败。
    expect(settingsSchema.parse({ taskLoop: { idleWarnAfter: 99 } }).taskLoop).toMatchObject({
      idleWarnAfter: 3,
      idleStopAfter: 6,
    });
  });

  it('keeps the update input strict (no silent clamping)', () => {
    const parsed = settingsUpdateInputSchema.parse({
      taskLoop: {
        idleGuardEnabled: false,
        idleWarnAfter: 4,
        idleStopAfter: 8,
        idleWindowCalls: 10,
        tokenSoftBudget: 100_000,
      },
    });
    expect(parsed.taskLoop).toMatchObject({ idleWarnAfter: 4, idleStopAfter: 8 });
    expect(() => settingsUpdateInputSchema.parse({ taskLoop: { idleWarnAfter: 99 } })).toThrow();
  });
});

describe('general.task-concurrency catalog + settings schema', () => {
  it('registers the task-concurrency item, fields and deep link under general', () => {
    const item = getSettingItem('general.task-concurrency');
    expect(item).not.toBeNull();
    expect(item?.group).toBe('general');
    expect(item?.store).toEqual({ kind: 'settings', paths: ['taskConcurrency'] });
    expect(item?.card).toBe('field-editor');
    expect(item?.write.maxMode).toBe('confirm');
    expect(item?.deepLink).toEqual({
      surface: 'settings',
      section: 'general',
      anchor: 'general-task-concurrency',
    });
    expect(item?.fields.map((field) => [field.name, field.type, field.path])).toEqual([
      ['global', 'number', 'taskConcurrency.global'],
      ['perConversation', 'number', 'taskConcurrency.perConversation'],
    ]);
    for (const field of item!.fields) {
      expect(field).toMatchObject({ min: 1, max: 64, step: 1 });
    }
    expect(item?.fields[0]).toMatchObject({ defaultValue: 8 });
    expect(item?.fields[1]).toMatchObject({ defaultValue: 6 });
    expect(itemIdsForSettingsPaths(['taskConcurrency'])).toContain('general.task-concurrency');
  });

  it('defaults missing values and falls back to defaults on broken stored data', () => {
    expect(settingsSchema.parse({}).taskConcurrency).toEqual({ global: 8, perConversation: 6 });
    expect(settingsSchema.parse({ taskConcurrency: { global: 12 } }).taskConcurrency).toEqual({
      global: 12,
      perConversation: 6,
    });
    // 读取容错：损坏 / 越界的旧数据逐字段回落默认值（兄弟字段保留），不让整份设置解析失败。
    expect(
      settingsSchema.parse({ taskConcurrency: { global: 0, perConversation: 999 } })
        .taskConcurrency,
    ).toEqual({ global: 8, perConversation: 6 });
    expect(
      settingsSchema.parse({ taskConcurrency: { global: 12, perConversation: 0 } }).taskConcurrency,
    ).toEqual({ global: 12, perConversation: 6 });
    // 非对象才整份回落默认值。
    expect(settingsSchema.parse({ taskConcurrency: 'broken' as never }).taskConcurrency).toEqual({
      global: 8,
      perConversation: 6,
    });
  });

  it('keeps the update input strict (integer, 1–64, no silent clamping)', () => {
    expect(
      settingsUpdateInputSchema.parse({ taskConcurrency: { global: 12, perConversation: 4 } })
        .taskConcurrency,
    ).toEqual({ global: 12, perConversation: 4 });
    expect(
      settingsUpdateInputSchema.parse({ taskConcurrency: { global: 64 } }).taskConcurrency,
    ).toEqual({ global: 64 });
    for (const bad of [
      { global: 0 },
      { global: 65 },
      { global: -1 },
      { global: 1.5 },
      { global: null },
      { perConversation: 0 },
      { perConversation: 65 },
      { perConversation: 2.5 },
    ]) {
      expect(() => settingsUpdateInputSchema.parse({ taskConcurrency: bad })).toThrow();
    }
  });
});

describe('general.task-view-mode catalog + settings schema', () => {
  it('defaults to the concise view and round-trips through settings.update', () => {
    expect(settingsSchema.parse({}).taskViewMode).toBe('default');
    const item = getSettingItem('general.task-view-mode');
    expect(item?.store).toEqual({
      kind: 'settings',
      paths: ['taskViewMode'],
      generic: true,
    });
    expect(item?.card).toBe('field-editor');
    expect(item?.fields.map((field) => field.path)).toEqual(['taskViewMode']);
    expect(item?.fields[0]?.presentation).toBe('pill');
    expect(itemIdsForSettingsPaths(['taskViewMode'])).toContain('general.task-view-mode');
    expect(settingsUpdateInputSchema.parse({ taskViewMode: 'verbose' }).taskViewMode).toBe(
      'verbose',
    );
    expect(() => settingsUpdateInputSchema.parse({ taskViewMode: 'loud' })).toThrow();
  });

  it('allows pill presentation only on static selects', () => {
    const field = {
      name: 'mode',
      label: '展示方式',
      type: 'select',
      sensitive: false,
      options: 'static',
      staticOptions: [{ value: 'default', label: '默认' }],
      presentation: 'pill',
    };
    expect(settingFieldSpecSchema.safeParse(field).success).toBe(true);
    expect(settingFieldSpecSchema.safeParse({ ...field, options: 'agents' }).success).toBe(false);
    expect(settingFieldSpecSchema.safeParse({ ...field, type: 'toggle' }).success).toBe(false);
  });
});

describe('general.workbench catalog + update schema (D90)', () => {
  it('workbenchEnabled defaults off and settings.update keeps the boolean', () => {
    expect(settingsSchema.parse({}).workbenchEnabled).toBe(false);
    expect(settingsSchema.parse({}).workbenchNudgeDismissed).toBe(false);
    const item = getSettingItem('general.workbench');
    expect(item?.store).toEqual({
      kind: 'settings',
      paths: ['workbenchEnabled', 'workbenchTodoCustomOrder'],
      generic: true,
    });
    expect(itemIdsForSettingsPaths(['workbenchEnabled'])).toContain('general.workbench');
    const parsed = settingsUpdateInputSchema.parse({ workbenchEnabled: true });
    expect(parsed.workbenchEnabled).toBe(true);
    expect(
      settingsSchema.parse({ ...settingsSchema.parse({}), workbenchEnabled: true })
        .workbenchEnabled,
    ).toBe(true);
  });

  it('事项排序默认按开始时间（workbenchTodoCustomOrder 默认 false）', () => {
    expect(settingsSchema.parse({}).workbenchTodoCustomOrder).toBe(false);
    expect(settingsSchema.parse({ workbenchTodoCustomOrder: true }).workbenchTodoCustomOrder).toBe(
      true,
    );
    const item = getSettingItem('general.workbench');
    expect(item?.fields.map((field) => field.path ?? field.name)).toContain(
      'workbenchTodoCustomOrder',
    );
    expect(itemIdsForSettingsPaths(['workbenchTodoCustomOrder'])).toContain('general.workbench');
    expect(
      settingsUpdateInputSchema.parse({ workbenchTodoCustomOrder: true }).workbenchTodoCustomOrder,
    ).toBe(true);
    expect(() => settingsUpdateInputSchema.parse({ workbenchTodoCustomOrder: 'yes' })).toThrow();
  });
});

describe('general.show-butler catalog + update schema', () => {
  it('showButler defaults on and is a plain global boolean through settings.update', () => {
    expect(settingsSchema.parse({}).showButler).toBe(true);
    expect(settingsSchema.parse({ showButler: false }).showButler).toBe(false);

    const item = getSettingItem('general.show-butler');
    expect(item).not.toBeNull();
    expect(item?.group).toBe('general');
    expect(item?.title).toBe('显示“管家”');
    expect(item?.fields.map((field) => [field.name, field.type, field.path])).toEqual([
      ['enabled', 'toggle', 'showButler'],
    ]);
    // 设置页行直接从目录读取提示文案（避免与设置卡重复定义）。
    expect(item?.fields[0]?.hint).toBeTruthy();
    expect(item?.store).toEqual({ kind: 'settings', paths: ['showButler'], generic: true });
    expect(item?.write.maxMode).toBe('confirm');
    expect(item?.card).toBe('field-editor');
    expect(item?.deepLink).toEqual({
      surface: 'settings',
      section: 'general',
      anchor: 'general-show-butler',
    });
    expect(itemIdsForSettingsPaths(['showButler'])).toContain('general.show-butler');

    expect(settingsUpdateInputSchema.parse({ showButler: false })).toEqual({ showButler: false });
    expect(settingsUpdateInputSchema.parse({}).showButler).toBeUndefined();
    expect(() => settingsUpdateInputSchema.parse({ showButler: 'no' })).toThrow();
    expect(
      settingsSchema.parse({ ...settingsSchema.parse({}), showButler: false }).showButler,
    ).toBe(false);
  });
});

describe('general.show-bot-pairs catalog + update schema', () => {
  it('showBotPairs defaults off and is a plain global boolean through settings.update', () => {
    expect(settingsSchema.parse({}).showBotPairs).toBe(false);
    expect(settingsSchema.parse({ showBotPairs: true }).showBotPairs).toBe(true);

    const item = getSettingItem('general.show-bot-pairs');
    expect(item).not.toBeNull();
    expect(item?.group).toBe('general');
    expect(item?.title).toBe('显示数字员工之间的对话');
    expect(item?.fields.map((field) => [field.name, field.type, field.path])).toEqual([
      ['enabled', 'toggle', 'showBotPairs'],
    ]);
    expect(item?.fields[0]?.hint).toBeTruthy();
    expect(item?.store).toEqual({ kind: 'settings', paths: ['showBotPairs'], generic: true });
    expect(item?.write.maxMode).toBe('confirm');
    expect(item?.card).toBe('field-editor');
    expect(item?.deepLink).toEqual({
      surface: 'settings',
      section: 'general',
      anchor: 'general-show-bot-pairs',
    });
    expect(itemIdsForSettingsPaths(['showBotPairs'])).toContain('general.show-bot-pairs');

    expect(settingsUpdateInputSchema.parse({ showBotPairs: true })).toEqual({ showBotPairs: true });
    expect(settingsUpdateInputSchema.parse({}).showBotPairs).toBeUndefined();
    expect(() => settingsUpdateInputSchema.parse({ showBotPairs: 'yes' })).toThrow();
    expect(
      settingsSchema.parse({ ...settingsSchema.parse({}), showBotPairs: true }).showBotPairs,
    ).toBe(true);
  });
});

describe('general.conversation-compaction catalog + update schema (D151 P4)', () => {
  it('exposes the four top-level scalars through the generic field editor', () => {
    const item = getSettingItem('general.conversation-compaction');
    expect(item).not.toBeNull();
    expect(item?.group).toBe('general');
    expect(item?.scope).toBe('global');
    expect(item?.card).toBe('field-editor');
    expect(item?.write.maxMode).toBe('confirm');
    expect(item?.deepLink).toEqual({
      surface: 'settings',
      section: 'general',
      anchor: 'general-conversation-compaction',
    });
    expect(item?.store).toEqual({
      kind: 'settings',
      paths: [
        'conversationCompactionEnabled',
        'conversationCompactionMaxRounds',
        'conversationCompactionContextRatio',
        'conversationCompactionKeepRecentRounds',
      ],
      generic: true,
    });
    expect(item?.fields.map((field) => field.name)).toEqual([
      'enabled',
      'maxRounds',
      'contextRatio',
      'keepRecentRounds',
    ]);
    expect(item?.fields.map((field) => field.path)).toEqual([
      'conversationCompactionEnabled',
      'conversationCompactionMaxRounds',
      'conversationCompactionContextRatio',
      'conversationCompactionKeepRecentRounds',
    ]);
    expect(itemIdsForSettingsPaths(['conversationCompactionEnabled'])).toContain(
      'general.conversation-compaction',
    );
  });

  it('enforces the ratio and round bounds in settings.update', () => {
    expect(settingsUpdateInputSchema.parse({ conversationCompactionContextRatio: 0.7 })).toEqual({
      conversationCompactionContextRatio: 0.7,
    });
    expect(
      settingsUpdateInputSchema.safeParse({ conversationCompactionContextRatio: 0.95 }).success,
    ).toBe(false);
    expect(
      settingsUpdateInputSchema.safeParse({ conversationCompactionMaxRounds: 0 }).success,
    ).toBe(false);
    expect(
      settingsUpdateInputSchema.safeParse({ conversationCompactionKeepRecentRounds: -1 }).success,
    ).toBe(false);
  });
});

describe('general.about catalog + deep link', () => {
  it('关于页是只读链接条目，深链落到 about 分区', () => {
    const item = getSettingItem('general.about');
    expect(item).not.toBeNull();
    expect(item?.group).toBe('general');
    expect(item?.scope).toBe('global');
    expect(item?.readOnly).toBe(true);
    expect(item?.write.maxMode).toBe('link');
    expect(item?.card).toBeNull();
    expect(item?.store).toEqual({ kind: 'none' });
    expect(item?.deepLink).toEqual({ surface: 'settings', section: 'about' });
    expect(item?.keywords).toEqual(
      expect.arrayContaining(['关于', '版本', '更新', '官网', '更新日志', 'GitHub']),
    );
  });
});
