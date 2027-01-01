import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  EXTENSION_CENTER_INSTALLED_FILTERS,
  EXTENSION_CENTER_RIGHT_GROUP_TABS,
  EXTENSION_CENTER_TABS,
  FILTER_COUNT_KEYS,
  extensionTabForKey,
  isExtensionCenterRightGroupLead,
  pluginFocusContentView,
  pluginMatchesExtensionFilter,
  resolveExtensionCenterTarget,
  type ExtensionCenterTarget,
  type PluginFilterFacts,
} from './tabs';

const BODY = readFileSync(new URL('./ExtensionCenterBody.svelte', import.meta.url), 'utf8');

describe('extensionTabForKey', () => {
  it('lists the groups in display order', () => {
    // D105 P4：两页签收敛（本机应用协作收编为已安装页的系统卡）；
    // 「待安装」页签：下载完成、等待用户确认安装的市场插件；
    // 「更新」页签：有更新的已安装插件聚合页（紧跟已安装）；
    // 「本机技能」页签：~/.agents/skills 等的静态扫描结果；
    // 「设置」页签：原设置「插件」分区并入扩展中心（靠右端展示）；
    // 原「我的」页签已迁到「设置 → KepCup Connect → 我的插件」，扩展中心不再保留。
    expect(EXTENSION_CENTER_TABS).toEqual([
      'market',
      'pending',
      'installed',
      'updates',
      'local',
      'settings',
    ]);
  });

  it('不再有「我的」页签：页签条与主体都不渲染 mine / ExtensionMine', () => {
    expect(EXTENSION_CENTER_TABS).not.toContain('mine');
    expect(BODY).not.toContain('ExtensionMine');
    expect(BODY).not.toContain("tab === 'mine'");
    expect(BODY).not.toContain('extensionCenter.tabs.mine');
  });

  it('cycles with the arrow keys and jumps with Home / End', () => {
    expect(extensionTabForKey('market', 'ArrowRight')).toBe('pending');
    expect(extensionTabForKey('pending', 'ArrowRight')).toBe('installed');
    expect(extensionTabForKey('installed', 'ArrowRight')).toBe('updates');
    expect(extensionTabForKey('updates', 'ArrowRight')).toBe('local');
    expect(extensionTabForKey('local', 'ArrowRight')).toBe('settings');
    expect(extensionTabForKey('settings', 'ArrowRight')).toBe('market');
    expect(extensionTabForKey('settings', 'ArrowLeft')).toBe('local');
    expect(extensionTabForKey('local', 'ArrowLeft')).toBe('updates');
    expect(extensionTabForKey('updates', 'ArrowLeft')).toBe('installed');
    expect(extensionTabForKey('installed', 'ArrowLeft')).toBe('pending');
    expect(extensionTabForKey('pending', 'ArrowLeft')).toBe('market');
    expect(extensionTabForKey('market', 'ArrowLeft')).toBe('settings');
    expect(extensionTabForKey('updates', 'Home')).toBe('market');
    expect(extensionTabForKey('updates', 'End')).toBe('settings');
    expect(extensionTabForKey('settings', 'Home')).toBe('market');
    expect(extensionTabForKey('market', 'End')).toBe('settings');
  });

  it('ignores other keys', () => {
    expect(extensionTabForKey('market', 'Enter')).toBeNull();
    expect(extensionTabForKey('market', 'ArrowDown')).toBeNull();
  });
});

describe('右侧管理组（设置）', () => {
  it('settings 是最后一项且为右侧组唯一成员，与前一项 local 不混组', () => {
    expect(EXTENSION_CENTER_TABS.slice(-1)).toEqual(['settings']);
    expect(EXTENSION_CENTER_RIGHT_GROUP_TABS).toEqual(EXTENSION_CENTER_TABS.slice(-1));
    expect(EXTENSION_CENTER_RIGHT_GROUP_TABS).toEqual(['settings']);
    expect(isExtensionCenterRightGroupLead('settings')).toBe(true);
    expect(isExtensionCenterRightGroupLead('local')).toBe(false);
  });

  it('页签按钮只在组首加 ml-auto + pl-4，避免两条均分空隙把组内拉开', () => {
    // 只看页签条里 role="tab" 的 <button> 片段：组件别处（非页签元素）出现 ml-auto 不应误报。
    const tabButtons = (BODY.match(/<button\b[\s\S]*?<\/button>/g) ?? []).filter((tag) =>
      tag.includes('role="tab"'),
    );
    expect(tabButtons).toHaveLength(1);
    expect(tabButtons[0]).toContain(
      "{isExtensionCenterRightGroupLead(item) ? 'ml-auto pl-4' : ''}",
    );
    // 页签按钮里只应出现一处 'ml-auto'（组首条件里）。
    expect(tabButtons[0]!.match(/'ml-auto/g) ?? []).toHaveLength(1);
    expect(BODY).not.toMatch(/item === 'settings' \?[^}]*ml-auto/);
  });
});

describe('resolveExtensionCenterTarget', () => {
  it('maps the legacy kind tabs onto installed filters', () => {
    expect(resolveExtensionCenterTarget('skills')).toEqual({
      tab: 'installed',
      filter: 'skill',
      systemCard: false,
    });
    expect(resolveExtensionCenterTarget('connections')).toEqual({
      tab: 'installed',
      filter: 'connector',
      systemCard: false,
    });
    expect(resolveExtensionCenterTarget('mcp')).toEqual({
      tab: 'installed',
      filter: 'mcp',
      systemCard: false,
    });
    expect(resolveExtensionCenterTarget('mail')).toEqual({
      tab: 'installed',
      filter: 'mail',
      systemCard: false,
    });
  });

  it('maps the localCollab deep link onto installed + the system card', () => {
    expect(resolveExtensionCenterTarget('localCollab')).toEqual({
      tab: 'installed',
      filter: 'all',
      systemCard: true,
    });
  });

  it('maps the catalog filter anchors onto installed filters', () => {
    expect(resolveExtensionCenterTarget('installed', 'plugins-filter-mail')).toEqual({
      tab: 'installed',
      filter: 'mail',
      systemCard: false,
    });
    // 2026-11-03：微信上架后新增「即时通讯」分类（市场 + 已安装筛选）。
    expect(resolveExtensionCenterTarget('installed', 'plugins-filter-im')).toEqual({
      tab: 'installed',
      filter: 'im',
      systemCard: false,
    });
    expect(resolveExtensionCenterTarget('market', 'plugins-filter-all')).toEqual({
      tab: 'installed',
      filter: 'all',
      systemCard: false,
    });
  });

  it('counts the instant-messaging filter from the im contribution count', () => {
    expect(FILTER_COUNT_KEYS.im).toBe('im');
  });

  it('registers the SSH filter for installed plugins and its deep link', () => {
    // D152：SSH 主机是实例型能力，没有贡献计数（counts.ssh 不存在）。
    expect(EXTENSION_CENTER_INSTALLED_FILTERS).toEqual([
      'skill',
      'connector',
      'mcp',
      'mail',
      'im',
      'ssh',
    ]);
    expect(FILTER_COUNT_KEYS.ssh).toBeNull();
    expect(resolveExtensionCenterTarget('installed', 'plugins-filter-ssh')).toEqual({
      tab: 'installed',
      filter: 'ssh',
      systemCard: false,
    });
    expect(resolveExtensionCenterTarget('market', 'plugins-filter-ssh')).toEqual({
      tab: 'installed',
      filter: 'ssh',
      systemCard: false,
    });
  });

  it('keeps the real tabs and resets the filter to all', () => {
    expect(resolveExtensionCenterTarget('market')).toEqual({
      tab: 'market',
      filter: 'all',
      systemCard: false,
    });
    expect(resolveExtensionCenterTarget('pending')).toEqual({
      tab: 'pending',
      filter: 'all',
      systemCard: false,
    });
    expect(resolveExtensionCenterTarget('installed')).toEqual({
      tab: 'installed',
      filter: 'all',
      systemCard: false,
    });
    expect(resolveExtensionCenterTarget('updates')).toEqual({
      tab: 'updates',
      filter: 'all',
      systemCard: false,
    });
    expect(resolveExtensionCenterTarget('local')).toEqual({
      tab: 'local',
      filter: 'all',
      systemCard: false,
    });
    expect(resolveExtensionCenterTarget('settings')).toEqual({
      tab: 'settings',
      filter: 'all',
      systemCard: false,
    });
  });

  it('ignores unknown anchors', () => {
    expect(resolveExtensionCenterTarget('installed', 'default-models')).toEqual({
      tab: 'installed',
      filter: 'all',
      systemCard: false,
    });
  });

  it('已移除的「我的」/ 未知页签归一化回默认页签 installed（不落空白页）', () => {
    expect(resolveExtensionCenterTarget('mine' as ExtensionCenterTarget)).toEqual({
      tab: 'installed',
      filter: 'all',
      systemCard: false,
    });
    expect(resolveExtensionCenterTarget('nope' as ExtensionCenterTarget)).toEqual({
      tab: 'installed',
      filter: 'all',
      systemCard: false,
    });
  });
});

describe('pluginMatchesExtensionFilter（已安装筛选的唯一口径）', () => {
  function facts(overrides: Partial<PluginFilterFacts> = {}): PluginFilterFacts {
    return {
      counts: { skills: 0, connectors: 0, mcp: 0, mail: 0, im: 0 },
      instanceCounts: { mail: 0, mcp: 0, im: 0, ssh: 0 },
      providesInstances: [],
      ...overrides,
    };
  }

  it('all 恒命中', () => {
    expect(pluginMatchesExtensionFilter(facts(), 'all')).toBe(true);
  });

  it('skill / connector 只认贡献计数', () => {
    expect(pluginMatchesExtensionFilter(facts(), 'skill')).toBe(false);
    expect(
      pluginMatchesExtensionFilter(facts({ counts: { ...facts().counts, skills: 1 } }), 'skill'),
    ).toBe(true);
    expect(
      pluginMatchesExtensionFilter(
        facts({ counts: { ...facts().counts, connectors: 1 } }),
        'connector',
      ),
    ).toBe(true);
    // 实例供给不算连接应用（连接器没有实例 kind）。
    expect(pluginMatchesExtensionFilter(facts({ providesInstances: ['mcp'] }), 'connector')).toBe(
      false,
    );
  });

  it('mail / mcp / im：实例数 > 0 或声明实例供给（0 实例也命中）', () => {
    expect(
      pluginMatchesExtensionFilter(
        facts({ instanceCounts: { ...facts().instanceCounts, mail: 1 } }),
        'mail',
      ),
    ).toBe(true);
    expect(pluginMatchesExtensionFilter(facts({ providesInstances: ['mail'] }), 'mail')).toBe(true);
    expect(pluginMatchesExtensionFilter(facts({ providesInstances: ['mcp'] }), 'mcp')).toBe(true);
    expect(pluginMatchesExtensionFilter(facts({ providesInstances: ['im'] }), 'im')).toBe(true);
    expect(pluginMatchesExtensionFilter(facts(), 'mail')).toBe(false);
  });

  it('ssh：实例数 > 0 或声明 ssh-host 供给；不依赖 counts', () => {
    expect(pluginMatchesExtensionFilter(facts(), 'ssh')).toBe(false);
    expect(
      pluginMatchesExtensionFilter(
        facts({ instanceCounts: { ...facts().instanceCounts, ssh: 2 } }),
        'ssh',
      ),
    ).toBe(true);
    // 0 主机也命中：这是插件卡「管理」添加第一台主机的入口。
    expect(pluginMatchesExtensionFilter(facts({ providesInstances: ['ssh-host'] }), 'ssh')).toBe(
      true,
    );
    // 别的实例供给不算 SSH。
    expect(pluginMatchesExtensionFilter(facts({ providesInstances: ['mail'] }), 'ssh')).toBe(false);
  });
});

describe('pluginFocusContentView（D124 插件详情深链的消费判定）', () => {
  const installed = ['p/one', 'p/two'];

  it('清单已拉到且插件在列：落该插件的详情视图', () => {
    expect(pluginFocusContentView('p/one', true, installed)).toEqual({
      kind: 'capability-model',
      pluginId: 'p/one',
    });
  });

  it('清单未拉到（冷启动直达深链）：不消费，focus 保持挂起等 load 完成后重判', () => {
    // 目标插件其实在清单里也不能立即落：此时列表为空，立即消费会误判并吞掉深链。
    expect(pluginFocusContentView('p/one', false, [])).toBeNull();
    expect(pluginFocusContentView('p/one', false, installed)).toBeNull();
  });

  it('清单已拉到但插件不在列（已卸载 / 深链过期）：不消费也不落视图', () => {
    expect(pluginFocusContentView('gone', true, installed)).toBeNull();
  });

  it('没有深链（focus 已被上次消费复位）：返回 null', () => {
    expect(pluginFocusContentView(null, true, installed)).toBeNull();
  });
});
