import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  BOT_CONFIG_DETAIL_GROUPS,
  BOT_CONFIG_PRIMARY_ROWS,
  visibleBotConfigDetailRows,
  type BotConfigDetailRow,
} from './bot-config-menu';

const ALL_DETAIL_ROWS: BotConfigDetailRow[] = [
  'persona',
  'role',
  'memory',
  'skills',
  'wiki',
  'inkcop',
  'schedules',
  'triggers',
  'watches',
  'network',
  'browser',
  'access',
  'remove',
];

describe('配置 tab 菜单结构（bot-config-menu）', () => {
  it('首页高频项只保留模型与智能体、插件（工作目录行另按来源渲染）', () => {
    expect(BOT_CONFIG_PRIMARY_ROWS).toEqual(['model', 'plugins']);
  });

  it('其余配置项全部收进「详情」二级页面，按原顺序且不重不漏', () => {
    const flat = BOT_CONFIG_DETAIL_GROUPS.flatMap((group) => group.rows);
    expect(flat).toEqual(ALL_DETAIL_ROWS);
    // 高频项不得同时出现在详情二级页面里。
    for (const primary of BOT_CONFIG_PRIMARY_ROWS) {
      expect(flat as string[]).not.toContain(primary);
    }
    expect(BOT_CONFIG_DETAIL_GROUPS.map((group) => group.id)).toEqual([
      'persona',
      'knowledge',
      'tasks',
      'security',
      'other',
    ]);
    expect(BOT_CONFIG_DETAIL_GROUPS.map((group) => group.labelKey)).toEqual([
      'rightPanel.configSectionPersona',
      'rightPanel.menuSectionKnowledge',
      'rightPanel.menuSectionTasks',
      'rightPanel.configSectionSecurity',
      'rightPanel.otherSection',
    ]);
  });

  it('条件行随开关显隐：inkcop 未启用 / 不可移除员工时隐藏', () => {
    const knowledge = BOT_CONFIG_DETAIL_GROUPS.find((group) => group.id === 'knowledge')!;
    const other = BOT_CONFIG_DETAIL_GROUPS.find((group) => group.id === 'other')!;
    expect(visibleBotConfigDetailRows(knowledge, { inkcopEnabled: true, deletable: true })).toEqual(
      ['memory', 'skills', 'wiki', 'inkcop'],
    );
    expect(
      visibleBotConfigDetailRows(knowledge, { inkcopEnabled: false, deletable: true }),
    ).toEqual(['memory', 'skills', 'wiki']);
    expect(visibleBotConfigDetailRows(other, { inkcopEnabled: false, deletable: true })).toEqual([
      'remove',
    ]);
    expect(visibleBotConfigDetailRows(other, { inkcopEnabled: false, deletable: false })).toEqual(
      [],
    );
  });

  it('团队来源：隐藏「浏览器资料」行（本机能力，服务端无对应数据）', () => {
    const security = BOT_CONFIG_DETAIL_GROUPS.find((group) => group.id === 'security')!;
    expect(
      visibleBotConfigDetailRows(security, {
        inkcopEnabled: false,
        deletable: true,
        teamMode: true,
      }),
    ).toEqual(['network', 'access']);
  });

  it('安全与授权分组只剩网络 / 浏览器 / 授权三行，分组负责人已提升到配置首页', () => {
    const security = BOT_CONFIG_DETAIL_GROUPS.find((group) => group.id === 'security')!;
    expect(security.rows).toEqual(['network', 'browser', 'access']);
    expect(visibleBotConfigDetailRows(security, { inkcopEnabled: false, deletable: true })).toEqual(
      ['network', 'browser', 'access'],
    );
  });

  it('BotMenu 把分组负责人行渲染在配置首页（高频组之后、「详情」入口之前），详情页内只在通讯录复用开关打开时出现', () => {
    const botMenu = readFileSync(new URL('./BotMenu.svelte', import.meta.url), 'utf8');
    // 行本体抽成 snippet，首页与详情页（通讯录开关）各渲染一次。
    const snippetStart = botMenu.indexOf('{#snippet groupLeaderConfig()}');
    const snippetEnd = botMenu.indexOf('{/snippet}', snippetStart);
    expect(snippetStart).toBeGreaterThan(-1);
    expect(snippetEnd).toBeGreaterThan(snippetStart);
    const snippet = botMenu.slice(snippetStart, snippetEnd);
    expect(snippet).toContain('data-testid="bot-group-leader-row"');
    expect(snippet.split('data-testid="bot-group-leader-row"').length - 1).toBe(1);

    const detailsStart = botMenu.indexOf('data-testid="bot-menu-details"');
    expect(detailsStart).toBeGreaterThan(-1);
    const homeStart = botMenu.indexOf('{:else}', detailsStart);
    expect(homeStart).toBeGreaterThan(detailsStart);
    const detailsRegion = botMenu.slice(detailsStart, homeStart);
    const homeRegion = botMenu.slice(homeStart + '{:else}'.length);

    // 详情页不再内联行本体或行分支；只在通讯录数字员工详情（没有配置首页）用开关保留。
    expect(detailsRegion).not.toContain('bot-group-leader-row');
    expect(detailsRegion).not.toContain("row === 'groupLeader'");
    expect(detailsRegion).toContain("{#if groupLeaderInDetails && group.id === 'security'}");
    expect(detailsRegion).toContain('{@render groupLeaderConfig()}');

    // 首页有且只有一处分组负责人渲染，位于高频组之后、「详情」入口行之前。
    expect(homeRegion.split('{@render groupLeaderConfig()}').length - 1).toBe(1);
    const leaderIdx = homeRegion.indexOf('{@render groupLeaderConfig()}');
    const pluginsIdx = homeRegion.indexOf('bot-config-row-plugins');
    const detailsRowIdx = homeRegion.indexOf('testid="bot-menu-row-details"');
    expect(pluginsIdx).toBeGreaterThan(-1);
    expect(detailsRowIdx).toBeGreaterThan(pluginsIdx);
    expect(leaderIdx).toBeGreaterThan(pluginsIdx);
    expect(leaderIdx).toBeLessThan(detailsRowIdx);
  });
});
