import { describe, expect, it } from 'vitest';
import { SSH_HOST_STATUS_VALUES, type McpServer, type PluginSummary } from '@kepcup/shared';
// 相对导入：desktop 测试项目没有 $lib 别名（只有 desktop-svelte 有）。
import { enUS } from '../../i18n/locales/en-US';
import { zhCN } from '../../i18n/locales/zh-CN';
import {
  CAPABILITY_ENTRIES_MAX,
  ENTRY_GROUP_LABEL_KEYS,
  ENTRY_GROUP_ORDER,
  PLUGIN_KIND_LABEL_KEYS,
  SSH_AUDIT_ACTION_PREFIX,
  SSH_HOST_STATUS_LABEL_KEYS,
  addedPlugins,
  aggregateSshHostStatus,
  dedupeEntryRefs,
  dedupePluginIds,
  enabledPluginCount,
  entryDetailText,
  entryRefKey,
  entryRefsOfEnabledPlugins,
  entryRefsStillKnown,
  groupEntriesByCapability,
  isSshAuditAction,
  knownEntryRefKeys,
  manualToolServers,
  matchesPluginQuery,
  mergePluginHostBindings,
  mergeSshHostStatusEvent,
  pluginKindBadges,
  pluginProvides,
  saveableEntryRefs,
  sshHostAddress,
  sshHostBindingState,
  sshHostDisplayStatus,
  sshHostStatusBadge,
  sshHostStatusLabelKey,
  staleEnabledPluginIds,
  toggleEntryRef,
  toggleHostId,
  togglePluginId,
} from './bot-plugins';

/** P2 注入模型「插件」区块的纯逻辑：启用集整集写入、类别徽标、手动工具服务筛选。 */

const summary = (overrides: Partial<PluginSummary>): PluginSummary => ({
  id: 'io.github.a/x',
  name: 'X',
  iconDataUri: null,
  version: '1.0.0',
  description: '',
  usage: '',
  author: null,
  origin: 'local',
  tier: 'developer',
  state: 'installed',
  enabled: true,
  dirPath: null,
  marketplace: null,
  installedAt: 1,
  updatedAt: 1,
  counts: { skills: 0, connectors: 0, mcp: 0, mail: 0, im: 0 },
  items: [],
  updateAvailable: null,
  revoked: null,
  configFields: [],
  instanceFields: [],
  instanceCounts: { mail: 0, mcp: 0, im: 0, ssh: 0 },
  providesInstances: [],
  ...overrides,
});

describe('togglePluginId / dedupePluginIds（plugins.setBotPlugins 整集写入）', () => {
  it('缺失（未启用任何插件）视作空集', () => {
    expect(togglePluginId(undefined, 'a', true)).toEqual(['a']);
    expect(togglePluginId(undefined, 'a', false)).toEqual([]);
  });

  it('勾选追加、取消移除，保持其余顺序', () => {
    expect(togglePluginId(['a', 'b'], 'c', true)).toEqual(['a', 'b', 'c']);
    expect(togglePluginId(['a', 'b', 'c'], 'b', false)).toEqual(['a', 'c']);
    expect(togglePluginId(['a'], 'a', true)).toEqual(['a']);
  });

  it('写入前去重（重复 id 不产生两份）', () => {
    expect(dedupePluginIds(['a', 'b', 'a'])).toEqual(['a', 'b']);
    expect(togglePluginId(['a', 'a', 'b'], 'b', true)).toEqual(['a', 'b']);
  });
});

describe('enabledPluginCount（菜单 / 区块摘要）', () => {
  const installed = [{ id: 'a' }, { id: 'b' }];

  it('与已安装清单求交：卸载残留的 id 不计入', () => {
    expect(enabledPluginCount(['a', 'gone'], installed)).toBe(1);
    expect(enabledPluginCount(undefined, installed)).toBe(0);
    expect(enabledPluginCount(['a', 'b'], installed)).toBe(2);
  });
});

describe('staleEnabledPluginIds（清单快照自愈）', () => {
  const installed = [{ id: 'a' }, { id: 'b' }];

  it('启用集引用了清单里没有的 id → 返回待自愈清单（快照停在安装前的场景）', () => {
    expect(staleEnabledPluginIds(['a', 'new'], installed, new Set())).toEqual(['new']);
    // 空清单快照（新会话还没拉到）同样判定缺失。
    expect(staleEnabledPluginIds(['a'], [], new Set())).toEqual(['a']);
    // 清单已覆盖启用集 → 无需自愈。
    expect(staleEnabledPluginIds(['a', 'b'], installed, new Set())).toEqual([]);
    expect(staleEnabledPluginIds([], installed, new Set())).toEqual([]);
  });

  it('已自愈过的 id 不再返回（卸载残留永远拉不回来，防循环重拉）', () => {
    const healed = new Set(['gone']);
    expect(staleEnabledPluginIds(['a', 'gone'], installed, healed)).toEqual([]);
    // 去重：同一 id 只出现一次。
    expect(staleEnabledPluginIds(['new', 'new'], installed, new Set())).toEqual(['new']);
  });
});

describe('addedPlugins / matchesPluginQuery（添加弹框）', () => {
  const alpha = summary({ id: 'p/alpha', name: 'Alpha', author: 'Alice', description: '文档工具' });
  const beta = summary({ id: 'p/beta', name: 'Beta', author: null, description: '邮件插件' });

  it('只保留已添加且仍在已安装清单里的插件，保持清单顺序', () => {
    expect(addedPlugins([alpha, beta], ['p/gone', 'p/beta'])).toEqual([beta]);
    expect(addedPlugins([alpha, beta], undefined)).toEqual([]);
  });

  it('搜索命中名称 / id / 描述 / 作者；多个关键词取交集；空查询恒命中', () => {
    expect(matchesPluginQuery(alpha, 'alpha')).toBe(true);
    expect(matchesPluginQuery(alpha, 'p/alp')).toBe(true);
    expect(matchesPluginQuery(alpha, '文档 alice')).toBe(true);
    expect(matchesPluginQuery(alpha, '文档 beta')).toBe(false);
    expect(matchesPluginQuery(alpha, '   ')).toBe(true);
  });
});

describe('pluginKindBadges / pluginProvides（类别徽标）', () => {
  it('按贡献计数推导，顺序固定 技能 → 连接 → 工具 → 邮件 → 即时通讯 → 模型', () => {
    expect(
      pluginKindBadges(summary({ counts: { skills: 2, connectors: 1, mcp: 3, mail: 1, im: 1 } })),
    ).toEqual(['skill', 'connector', 'mcp', 'mail', 'im']);
    expect(
      pluginKindBadges(summary({ counts: { skills: 0, connectors: 0, mcp: 0, mail: 0, im: 0 } })),
    ).toEqual([]);
  });

  it('纯实例插件（providesInstances）也能标出类别；mcp 徽标一律是「工具」文案键', () => {
    expect(pluginKindBadges(summary({ providesInstances: ['mail', 'mcp', 'im'] }))).toEqual([
      'mcp',
      'mail',
      'im',
    ]);
    expect(PLUGIN_KIND_LABEL_KEYS.mcp).toBe('plugins.kind.mcp');
    expect(zhCN['plugins.kind.mcp']).toBe('工具');
    expect(enUS['plugins.kind.mcp']).toBe('Tools');
  });

  it('能力模型插件按 providesInstances 出「模型」徽标（D124），中英文案齐全', () => {
    expect(pluginKindBadges(summary({ providesInstances: ['capability-model'] }))).toEqual([
      'capability-model',
    ]);
    expect(PLUGIN_KIND_LABEL_KEYS['capability-model']).toBe('plugins.kind.capabilityModel');
    expect(zhCN['plugins.kind.capabilityModel']).toBe('模型');
    expect(enUS['plugins.kind.capabilityModel']).toBe('Models');
    expect(zhCN['plugins.market.category.capability-model']).toBe('模型');
    expect(enUS['plugins.market.category.capability-model']).toBe('Models');
  });

  it('pluginProvides：连接只看贡献计数；邮件 / IM 看贡献或实例声明', () => {
    expect(
      pluginProvides(
        summary({ counts: { connectors: 1, mcp: 0, mail: 0, skills: 0, im: 0 } }),
        'connector',
      ),
    ).toBe(true);
    expect(pluginProvides(summary({ providesInstances: ['mail'] }), 'mail')).toBe(true);
    expect(pluginProvides(summary({ providesInstances: ['im'] }), 'im')).toBe(true);
    expect(
      pluginProvides(
        summary({ counts: { skills: 0, connectors: 0, mcp: 0, mail: 0, im: 1 } }),
        'im',
      ),
    ).toBe(true);
    expect(pluginProvides(summary({}), 'im')).toBe(false);
    expect(pluginProvides(summary({}), 'mail')).toBe(false);
    expect(pluginProvides(summary({ providesInstances: ['mcp'] }), 'connector')).toBe(false);
  });
});

describe('manualToolServers（展开细选：仅手动 server）', () => {
  const server = (overrides: Partial<McpServer>): McpServer =>
    ({
      id: 's',
      name: 'S',
      transport: 'stdio',
      command: 'npx',
      enabled: true,
      autoApprove: false,
      auth: 'none',
      ...overrides,
    }) as McpServer;

  it('插件贡献的 server 不再逐个勾选（随插件启用集自动可用）', () => {
    const servers = [
      server({ id: 'manual', name: '手动' }),
      server({
        id: 'plug',
        name: '插件',
        source: { kind: 'plugin', pluginId: 'io.github.a/x', version: '1.0.0', key: 'db' },
      }),
      server({
        id: 'mcpb',
        name: 'MCPB 包',
        source: { kind: 'mcpb', name: 'pkg', version: '1.0.0', sha256: 'a'.repeat(64) },
      }),
      server({ id: 'off', name: '已停用', enabled: false }),
    ];
    expect(manualToolServers(servers).map((entry) => entry.id)).toEqual(['manual', 'mcpb']);
  });
});

// --- D124：模型条目勾选（capability_entries 整集写入） ------------------------

const entry = (
  pluginId: string,
  entryId: string,
  capability: 'image' | 'video' | 'tts' | 'asr' | 'multimodal' | 'embedding' | 'rerank',
) => ({
  entryId,
  capability,
  model: `${entryId}-model`,
  displayName: null,
  engine: 'dashscope',
  instanceState: 'single' as const,
  configured: true,
});

describe('toggleEntryRef / dedupeEntryRefs（plugins.setBotCapabilityEntries 整集写入）', () => {
  it('缺失（未勾选过任何条目）视作空集', () => {
    expect(toggleEntryRef(undefined, 'p', 'e1', true)).toEqual([{ plugin: 'p', entry: 'e1' }]);
    expect(toggleEntryRef(undefined, 'p', 'e1', false)).toEqual([]);
  });

  it('勾选追加、取消移除，保持其余引用顺序', () => {
    const current = [
      { plugin: 'p', entry: 'e1' },
      { plugin: 'q', entry: 'f1' },
    ];
    expect(toggleEntryRef(current, 'p', 'e2', true)).toEqual([
      { plugin: 'p', entry: 'e1' },
      { plugin: 'q', entry: 'f1' },
      { plugin: 'p', entry: 'e2' },
    ]);
    expect(toggleEntryRef(current, 'p', 'e1', false)).toEqual([{ plugin: 'q', entry: 'f1' }]);
    // 重复勾选不产生两份（实现是先移除再尾插：已勾选项被移到末尾，防御性路径）
    expect(toggleEntryRef(current, 'p', 'e1', true)).toEqual([
      { plugin: 'q', entry: 'f1' },
      { plugin: 'p', entry: 'e1' },
    ]);
  });

  it('dedupeEntryRefs 按 (plugin, entry) 去重、保序', () => {
    expect(
      dedupeEntryRefs([
        { plugin: 'p', entry: 'e1' },
        { plugin: 'p', entry: 'e1' },
        { plugin: 'p', entry: 'e2' },
        { plugin: 'q', entry: 'e1' },
      ]),
    ).toEqual([
      { plugin: 'p', entry: 'e1' },
      { plugin: 'p', entry: 'e2' },
      { plugin: 'q', entry: 'e1' },
    ]);
  });
});

describe('saveableEntryRefs（保存前剔除已卸载插件的残留引用）', () => {
  it('只保留插件仍在已装清单里的引用；顺序与去重不变', () => {
    const current = [
      { plugin: 'p', entry: 'e1' },
      { plugin: 'gone', entry: 'z' },
      { plugin: 'q', entry: 'f1' },
    ];
    expect(saveableEntryRefs(current, ['p', 'q'])).toEqual([
      { plugin: 'p', entry: 'e1' },
      { plugin: 'q', entry: 'f1' },
    ]);
    expect(saveableEntryRefs(undefined, ['p'])).toEqual([]);
  });

  it('已装但不在本 Bot 启用集里的引用同样不发送（否则只会占 16 条上限）', () => {
    const current = [
      { plugin: 'p', entry: 'e1' },
      { plugin: 'installed-not-in-bot', entry: 'e2' },
    ];
    expect(saveableEntryRefs(current, ['p'])).toEqual([{ plugin: 'p', entry: 'e1' }]);
  });
});

describe('entryRefsOfEnabledPlugins（16 条上限只计有效引用）', () => {
  it('只算来源插件在当前启用集里的引用；去重保序', () => {
    const refs = [
      { plugin: 'p', entry: 'e1' },
      { plugin: 'gone', entry: 'z' },
      { plugin: 'p', entry: 'e1' },
      { plugin: 'q', entry: 'f1' },
    ];
    expect(entryRefsOfEnabledPlugins(refs, ['p'])).toEqual([{ plugin: 'p', entry: 'e1' }]);
    expect(entryRefsOfEnabledPlugins(refs, ['p', 'q'])).toEqual([
      { plugin: 'p', entry: 'e1' },
      { plugin: 'q', entry: 'f1' },
    ]);
    // 16 条全来自已移出 Bot 的插件 → 有效计数为 0（新条目可继续勾选）。
    const stale = Array.from({ length: CAPABILITY_ENTRIES_MAX }, (_, index) => ({
      plugin: 'removed',
      entry: `e${index}`,
    }));
    expect(entryRefsOfEnabledPlugins(stale, ['p'])).toHaveLength(0);
    expect(entryRefsOfEnabledPlugins(undefined, ['p'])).toEqual([]);
  });
});

describe('entryDetailText（条目行次级文案）', () => {
  it('数据型条目 = model · engine；执行型条目（engine null）只显示 model，不出现 null', () => {
    expect(entryDetailText({ model: 'qwen-image-2.0', engine: 'dashscope' })).toBe(
      'qwen-image-2.0 · dashscope',
    );
    expect(entryDetailText({ model: 'reference-image-1', engine: null })).toBe('reference-image-1');
  });
});

describe('knownEntryRefKeys / entryRefsStillKnown（插件更新删条目后的残留引用）', () => {
  it('键按 plugin + entry 组合；只保留仍存在于当前清单投影里的引用', () => {
    const groups = [
      {
        pluginId: 'p',
        pluginName: 'P',
        tier: 'developer' as const,
        entries: [entry('p', 'e1', 'image')],
      },
    ];
    const keys = knownEntryRefKeys(groups);
    expect(keys.has(entryRefKey({ plugin: 'p', entry: 'e1' }))).toBe(true);
    expect(entryRefKey({ plugin: 'p', entry: 'e1' })).not.toBe(
      entryRefKey({ plugin: 'p2', entry: 'e1' }),
    );
    expect(
      entryRefsStillKnown(
        [
          { plugin: 'p', entry: 'e1' },
          { plugin: 'p', entry: 'removed-by-update' },
          { plugin: 'q', entry: 'e1' },
        ],
        keys,
      ),
    ).toEqual([{ plugin: 'p', entry: 'e1' }]);
  });
});

describe('groupEntriesByCapability（展开区按能力分组）', () => {
  it('按固定顺序分组；空能力不出组；组内保持清单序', () => {
    const entries = [
      entry('p', 'tts-a', 'tts'),
      entry('p', 'img-a', 'image'),
      entry('p', 'img-b', 'image'),
      entry('p', 'vid-a', 'video'),
    ];
    const groups = groupEntriesByCapability(entries);
    expect(groups.map((group) => group.capability)).toEqual(['image', 'video', 'tts']);
    expect(groups[0]!.entries.map((row) => row.entryId)).toEqual(['img-a', 'img-b']);
  });

  it('清单外能力（如新增枚举）不进组；空清单不出任何组', () => {
    expect(groupEntriesByCapability([entry('p', 'x', 'rerank')]).map((g) => g.capability)).toEqual([
      'rerank',
    ]);
    expect(groupEntriesByCapability([])).toEqual([]);
  });

  it('ENTRY_GROUP_ORDER 与文案键一一对应；七组中英文案都登记（i18n 不缺键）', () => {
    expect(Object.keys(ENTRY_GROUP_LABEL_KEYS)).toHaveLength(ENTRY_GROUP_ORDER.length);
    for (const capability of ENTRY_GROUP_ORDER) {
      const key = ENTRY_GROUP_LABEL_KEYS[capability];
      expect(typeof zhCN[key]).toBe('string');
      expect(typeof enUS[key]).toBe('string');
    }
    expect(zhCN['botPanel.plugins.entryGroup.image']).toBe('图片生成');
    expect(zhCN['botPanel.plugins.entryGroup.multimodal']).toBe('图文理解');
    expect(CAPABILITY_ENTRIES_MAX).toBe(16);
  });
});

describe('D152 SSH 主机绑定勾选（Bot 插件卡）', () => {
  it('toggleHostId 保持其余顺序、去重；重复勾选幂等', () => {
    expect(toggleHostId(undefined, 'ssh_a', true)).toEqual(['ssh_a']);
    expect(toggleHostId(['ssh_a', 'ssh_b'], 'ssh_c', true)).toEqual(['ssh_a', 'ssh_b', 'ssh_c']);
    expect(toggleHostId(['ssh_a', 'ssh_b', 'ssh_a'], 'ssh_a', false)).toEqual(['ssh_b']);
    expect(toggleHostId(['ssh_a'], 'ssh_a', true)).toEqual(['ssh_a']);
    expect(toggleHostId(['ssh_a', 'ssh_b'], 'ssh_missing', false)).toEqual(['ssh_a', 'ssh_b']);
  });

  it('sshHostBindingState 只把「绑定 ∩ live 主机」算作勾选，残留绑定单独列出', () => {
    expect(sshHostBindingState(['ssh_a', 'ssh_b', 'ssh_a'], ['ssh_a', 'ssh_b', 'ssh_c'])).toEqual({
      selected: ['ssh_a', 'ssh_b'],
      stale: [],
    });
    expect(sshHostBindingState(['ssh_a', 'ssh_deleted'], ['ssh_a'])).toEqual({
      selected: ['ssh_a'],
      stale: ['ssh_deleted'],
    });
    expect(sshHostBindingState([], ['ssh_a'])).toEqual({ selected: [], stale: [] });
  });

  it('mergePluginHostBindings：B 卡的旧快照不会解绑 A 卡刚勾上的主机', () => {
    // A 卡（插件 A）先勾上 ssh_a1 → core 里绑定集变成 [ssh_a1]。
    // B 卡（插件 B）打开时快照是 []，之后用户勾上本卡 ssh_b1：
    const next = mergePluginHostBindings(['ssh_a1'], ['ssh_b1', 'ssh_b2'], ['ssh_b1']);
    expect(next).toEqual(['ssh_a1', 'ssh_b1']);

    // B 卡取消勾选：只删 B 的主机，A 的绑定原样保留。
    expect(mergePluginHostBindings(['ssh_a1', 'ssh_b1'], ['ssh_b1', 'ssh_b2'], [])).toEqual([
      'ssh_a1',
    ]);

    // 本卡 selection 里混入其它插件的 id / 重复 id / 非本插件 id 都被收口。
    expect(
      mergePluginHostBindings(
        ['ssh_a1', 'ssh_a2'],
        ['ssh_b1', 'ssh_b2'],
        ['ssh_b1', 'ssh_b1', 'ssh_a1', 'ssh_missing'],
      ),
    ).toEqual(['ssh_a1', 'ssh_a2', 'ssh_b1']);

    // 无任何绑定时结果就是本卡勾选（保序）。
    expect(mergePluginHostBindings([], ['ssh_b1', 'ssh_b2'], ['ssh_b2', 'ssh_b1'])).toEqual([
      'ssh_b2',
      'ssh_b1',
    ]);
  });

  it('sshHostAddress 生成 user@host:port，IPv6 补方括号且不重复加', () => {
    expect(sshHostAddress({ username: 'ops', host: '10.0.0.5', port: 2222 })).toBe(
      'ops@10.0.0.5:2222',
    );
    expect(sshHostAddress({ username: 'me', host: 'nas.local', port: 22 })).toBe('me@nas.local:22');
    expect(sshHostAddress({ username: 'root', host: '::1', port: 22 })).toBe('root@[::1]:22');
    expect(sshHostAddress({ username: 'root', host: '[::1]', port: 22 })).toBe('root@[::1]:22');
  });

  it('sshHostStatusLabelKey / sshHostStatusBadge 覆盖 10 个状态，未知码回退未连接', () => {
    // 枚举全量：每个状态独立文案（不合并成两档），视觉档与提示符合设计 65 §7.4。
    expect(SSH_HOST_STATUS_VALUES).toHaveLength(10);
    const labels = new Set<string>();
    for (const status of SSH_HOST_STATUS_VALUES) {
      const labelKey = sshHostStatusLabelKey(status);
      labels.add(labelKey);
      const badge = sshHostStatusBadge(status);
      expect(badge.status).toBe(status);
      expect(badge.labelKey).toBe(labelKey);
      expect(typeof zhCN[labelKey]).toBe('string');
      expect(typeof enUS[labelKey]).toBe('string');
    }
    expect(labels.size).toBe(10);
    expect(SSH_HOST_STATUS_LABEL_KEYS.ready).toBe('ssh.status.ready');
    expect(SSH_HOST_STATUS_LABEL_KEYS.host_key_mismatch).toBe('ssh.status.hostKeyMismatch');
    expect(SSH_HOST_STATUS_LABEL_KEYS.auth_failed).toBe('ssh.status.authFailed');

    // 未知值不编造新语义：按未连接展示（契约漂移时安全兜底）。
    expect(sshHostStatusLabelKey('whatever')).toBe('ssh.status.disconnected');
    expect(sshHostStatusBadge('whatever').status).toBe('disconnected');

    // 颜色 / 脉冲 / 行内提示：失败态可操作，进行中脉冲，ready 稳定绿。
    expect(sshHostStatusBadge('ready').tone).toBe('success');
    expect(sshHostStatusBadge('ready').pulse).toBe(false);
    expect(sshHostStatusBadge('connecting').pulse).toBe(true);
    expect(sshHostStatusBadge('verifying_host_key').tone).toBe('active');
    expect(sshHostStatusBadge('authenticating').pulse).toBe(true);
    expect(sshHostStatusBadge('unverified').tone).toBe('warning');
    for (const status of ['host_key_mismatch', 'auth_failed', 'forbidden', 'error'] as const) {
      expect(sshHostStatusBadge(status).tone).toBe('danger');
    }
    expect(sshHostStatusBadge('host_key_mismatch').hintKey).toBe('ssh.status.hint.hostKeyMismatch');
    expect(sshHostStatusBadge('auth_failed').hintKey).toBe('ssh.status.hint.authFailed');
    expect(sshHostStatusBadge('forbidden').hintKey).toBe('ssh.status.hint.forbidden');
    for (const hintKey of [
      'ssh.status.hint.hostKeyMismatch',
      'ssh.status.hint.authFailed',
      'ssh.status.hint.forbidden',
    ] as const) {
      expect(typeof zhCN[hintKey]).toBe('string');
      expect(typeof enUS[hintKey]).toBe('string');
    }
  });

  it('mergeSshHostStatusEvent 只收 Bot 会话；null bot 的探针事件被忽略', () => {
    // 设置页测试连接（botId:null）是一次性 probe：不能写成库存状态，否则测试成功后
    // 徽标永久「已连接」（P2-1）。
    const empty = mergeSshHostStatusEvent({}, { botId: null, hostId: 'ssh_a', status: 'ready' });
    expect(empty).toEqual({});
    const previous = { ssh_a: { bot_1: 'authenticating' } } as const;
    expect(
      mergeSshHostStatusEvent(previous, {
        botId: null,
        hostId: 'ssh_a',
        status: 'unverified',
      }),
    ).toBe(previous);
    // 没有会话事件时，展示状态不受 probe 影响（仍是快照）。
    expect(sshHostDisplayStatus('disconnected', empty.ssh_a)).toBe('disconnected');

    const first = mergeSshHostStatusEvent(
      {},
      {
        botId: 'bot_1',
        hostId: 'ssh_a',
        status: 'connecting',
      },
    );
    expect(first).toEqual({ ssh_a: { bot_1: 'connecting' } });
    const second = mergeSshHostStatusEvent(first, {
      botId: 'bot_2',
      hostId: 'ssh_a',
      status: 'ready',
    });
    expect(second.ssh_a).toEqual({ bot_1: 'connecting', bot_2: 'ready' });
    // 其它主机不受影响。
    const third = mergeSshHostStatusEvent(second, {
      botId: 'bot_1',
      hostId: 'ssh_b',
      status: 'ready',
    });
    expect(third.ssh_a).toEqual({ bot_1: 'connecting', bot_2: 'ready' });
    expect(third.ssh_b).toEqual({ bot_1: 'ready' });
  });

  it('aggregateSshHostStatus / sshHostDisplayStatus：ready 优先，断开不覆盖别的 Bot', () => {
    expect(aggregateSshHostStatus([])).toBeNull();
    expect(aggregateSshHostStatus(['disconnected'])).toBe('disconnected');
    expect(aggregateSshHostStatus(['connecting', 'authenticating'])).toBe('authenticating');
    expect(aggregateSshHostStatus(['auth_failed', 'host_key_mismatch'])).toBe('host_key_mismatch');
    expect(aggregateSshHostStatus(['auth_failed', 'ready'])).toBe('ready');

    // 没有事件 → 用快照；快照 ready 在没事件时仍是 ready。
    expect(sshHostDisplayStatus('ready', undefined)).toBe('ready');
    expect(sshHostDisplayStatus('disconnected', {})).toBe('disconnected');
    // A、B 两个 Bot：A 断开后 B 的 ready 仍让主机显示已连接。
    const sessions = {
      bot_1: 'disconnected',
      bot_2: 'ready',
    } as const;
    expect(sshHostDisplayStatus('disconnected', sessions)).toBe('ready');
    // 唯一会话断开 → 未连接（快照可能还是旧的 ready）。
    expect(sshHostDisplayStatus('ready', { bot_1: 'disconnected' })).toBe('disconnected');
    // 失败态保留，直到该会话发出新状态。
    expect(sshHostDisplayStatus('disconnected', { bot_1: 'auth_failed' })).toBe('auth_failed');
  });

  it('SSH 审计 action 前缀判定（手持入口 / 诊断筛选用）', () => {
    expect(SSH_AUDIT_ACTION_PREFIX).toBe('ssh_');
    for (const action of [
      'ssh_host_created',
      'ssh_host_trusted',
      'ssh_exec',
      'ssh_grant_created',
      'ssh_fence_denied',
    ]) {
      expect(isSshAuditAction(action), action).toBe(true);
    }
    for (const action of ['exec', 'mail_send', 'git_remote', ' ssh_exec']) {
      expect(isSshAuditAction(action), action).toBe(false);
    }
  });

  it('绑定区的文案键（title/intro/unverifiedHint/risk/empty/loadFailed）中英文案齐全', () => {
    const keys = [
      'ssh.botHosts.title',
      'ssh.botHosts.intro',
      'ssh.botHosts.unverifiedHint',
      'ssh.botHosts.risk',
      'ssh.botHosts.empty',
      'ssh.botHosts.loadFailed',
      'ssh.botHosts.saving',
      'ssh.botHosts.saved',
      'ssh.botHosts.afterCreate',
      'ssh.botHosts.manage',
      'ssh.botHosts.stale',
    ] as const;
    for (const key of keys) {
      expect(typeof zhCN[key], key).toBe('string');
      expect(typeof enUS[key], key).toBe('string');
    }
  });
});
