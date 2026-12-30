/**
 * 右栏 Bot 详情「配置」tab 的菜单结构（纯数据 + 纯函数，便于 node 环境单测）：
 * 首页只保留高频三项——工作目录（BotMenu 按来源单独渲染）、模型与智能体、插件；
 * 其余低频配置项按原分组顺序收进「详情」二级页面（首页「详情」行点击进入，
 * 页内返回回到配置首页），展开后行为与下钻详情保持不变。
 */

/** 顶部常驻的高频行（工作目录行按本机 / 团队来源在 BotMenu 单独渲染）。 */
export type BotConfigPrimaryRow = 'model' | 'plugins';

export const BOT_CONFIG_PRIMARY_ROWS: readonly BotConfigPrimaryRow[] = ['model', 'plugins'];

/** 收进「详情」二级页面的其余配置行。 */
export type BotConfigDetailRow =
  | 'persona'
  | 'role'
  | 'memory'
  | 'skills'
  | 'wiki'
  | 'inkcop'
  | 'schedules'
  | 'triggers'
  | 'watches'
  | 'network'
  | 'browser'
  | 'access'
  | 'groupLeader'
  | 'remove';

export type BotConfigDetailGroupId = 'persona' | 'knowledge' | 'tasks' | 'security' | 'other';

/** 分组标题文案键（与 i18n 词典一致，保持字面量联合便于类型检查）。 */
export type BotConfigDetailGroupLabelKey =
  | 'rightPanel.configSectionPersona'
  | 'rightPanel.menuSectionKnowledge'
  | 'rightPanel.menuSectionTasks'
  | 'rightPanel.configSectionSecurity'
  | 'rightPanel.otherSection';

export interface BotConfigDetailGroup {
  id: BotConfigDetailGroupId;
  labelKey: BotConfigDetailGroupLabelKey;
  rows: readonly BotConfigDetailRow[];
}

/** 「详情」二级页面里的分组与行顺序（沿用原二级菜单的人设 / 知识 / 任务 / 安全 / 其它分组）。 */
export const BOT_CONFIG_DETAIL_GROUPS: readonly BotConfigDetailGroup[] = [
  {
    id: 'persona',
    labelKey: 'rightPanel.configSectionPersona',
    rows: ['persona', 'role'],
  },
  {
    id: 'knowledge',
    labelKey: 'rightPanel.menuSectionKnowledge',
    rows: ['memory', 'skills', 'wiki', 'inkcop'],
  },
  {
    id: 'tasks',
    labelKey: 'rightPanel.menuSectionTasks',
    rows: ['schedules', 'triggers', 'watches'],
  },
  {
    id: 'security',
    labelKey: 'rightPanel.configSectionSecurity',
    rows: ['network', 'browser', 'access', 'groupLeader'],
  },
  {
    id: 'other',
    labelKey: 'rightPanel.otherSection',
    rows: ['remove'],
  },
];

/**
 * 按开关收敛分组里实际可见的行（inkcop 依设置启用；移除员工依权限 / 管家）。
 * 团队来源（`teamMode`）：没有本机浏览器资料能力（服务端 settings 投影剥掉
 * browserProfiles、成员面无此能力），隐藏「浏览器资料」行。
 */
export function visibleBotConfigDetailRows(
  group: BotConfigDetailGroup,
  flags: { inkcopEnabled: boolean; deletable: boolean; teamMode?: boolean },
): BotConfigDetailRow[] {
  return group.rows.filter((row) => {
    if (row === 'inkcop') return flags.inkcopEnabled;
    if (row === 'remove') return flags.deletable;
    if (row === 'browser') return flags.teamMode !== true;
    return true;
  });
}
