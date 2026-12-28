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
  'groupLeader',
  'kind',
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

  it('安全与授权分组包含分组负责人开关与分类编辑行', () => {
    const security = BOT_CONFIG_DETAIL_GROUPS.find((group) => group.id === 'security')!;
    expect(visibleBotConfigDetailRows(security, { inkcopEnabled: false, deletable: true })).toEqual(
      ['network', 'browser', 'access', 'groupLeader', 'kind'],
    );
  });
});
