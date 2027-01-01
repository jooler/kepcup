/**
 * 设置分区标题源（lucide-free）：图标清单（settings-sections-list）引用 lucide
 * 组件，单测环境加载不了；标题的 i18n 单独放这里。label 存 i18n key，在
 * visibleSectionSources / sectionLabel 被调用时才翻译——组件在 $derived 中调用，
 * 语言切换即响应式更新；若在模块顶层固化成字符串，就要刷新前端才能恢复。
 *
 * 「插件」分区已并入扩展中心「设置」页签，不在设置分区清单里；扩展中心作为
 * 设置页的分类由左栏导航（AppSidebar）插入「个人资料」之后，也不在本清单。
 */
import { t, type MessageKey } from '$lib/i18n';
import type { ResolvedSection } from './sections';
import { NARROW_HIDDEN_SETTINGS_SECTIONS } from '$lib/features/shell/narrow-layout';
import { isTeamHidden } from '../team/surface-gate';
import { isTeamSectionAvailable } from '../team/team-availability';
import { getConnectAccountApi } from '../connect-account/platform-connect-account';

export type SettingsViewSection = ResolvedSection['section'];

export interface SettingsSectionSource {
  id: SettingsViewSection;
  labelKey: MessageKey;
}

export const settingsSectionSources: SettingsSectionSource[] = [
  { id: 'profile', labelKey: 'settings.navProfile' },
  { id: 'general', labelKey: 'settings.navGeneral' },
  { id: 'hardware', labelKey: 'settings.navHardware' },
  { id: 'models', labelKey: 'settings.navModelsAgents' },
  { id: 'search', labelKey: 'settings.navWebSearch' },
  { id: 'browser', labelKey: 'settings.navBrowserProfiles' },
  { id: 'computer-use', labelKey: 'settings.navComputerUse' },
  { id: 'power', labelKey: 'settings.navPower' },
  { id: 'agents', labelKey: 'settings.navModelsAgents' },
  { id: 'contacts', labelKey: 'settings.navContacts' },
  { id: 'schedules', labelKey: 'settings.navSchedules' },
  { id: 'remote', labelKey: 'settings.navRemote' },
  { id: 'environment', labelKey: 'settings.navEnvironment' },
  { id: 'usage', labelKey: 'settings.navUsage' },
  { id: 'storage', labelKey: 'settings.navStorage' },
  { id: 'diagnostics', labelKey: 'settings.navDiagnostics' },
  { id: 'about', labelKey: 'settings.navAbout' },
];

/**
 * 左栏不单独列出的分区：`agents` 与 `models` 合并为「模型与智能体」一个条目，
 * 内容由 ModelsAgentsSection 用页签切换。两个 id 仍是有效深链（分区标题按同一
 * 名字显示，页签落在对应一侧）。
 */
const NAV_MERGED_SECTIONS: ReadonlySet<SettingsViewSection> = new Set(['agents']);

/**
 * T7 团队设置分区（离开态 / 免打扰 / 用量 / 画像上行）：**不进**静态清单——
 * 只在有团队上下文（web 团队端点或桌面融合视图）时由 visibleSectionSources
 * 动态插入「通讯录」之后；非团队上下文不出，静态清单与现状逐项一致
 * （settings-section-labels 的休眠快照不因本分区改变）。
 */
const TEAM_SECTION_SOURCE: SettingsSectionSource = { id: 'team', labelKey: 'settings.navTeam' };

/**
 * 「KepCup Connect」独立分区（桌面端点专属，`platform.connectAccount` 能力
 * 完整可用时由 visibleSectionSources 动态插在「个人资料」正下方；原为个人资料
 * 里的入口条目，2027-01-01 提为顶层设置分区）。web 端点不出现；窄屏设置列表
 * 同样出现（个人资料在窄屏藏进「我」tab，Connect 不随之隐藏）。
 */
const CONNECT_SECTION_SOURCE: SettingsSectionSource = {
  id: 'connect',
  labelKey: 'settings.navConnect',
};

/**
 * 「团队服务器」独立分区（连接远程执行中心 = 远端 KepCup）：**不进**静态清单，
 * 只在桌面端点（preload 暴露 `platform.teamServers`，web 垫片没有）时由
 * visibleSectionSources 动态插到「远程遥控」之后。连接服务器是独立的设置
 * 分组而非远程遥控的子项；桌面休眠快照不变，web 端点不出现该分区。
 */
const TEAM_SERVER_SECTION_SOURCE: SettingsSectionSource = {
  id: 'team-server',
  labelKey: 'settings.navTeamServer',
};

/** 桌面 preload 是否暴露团队服务器面（能力探测，node 单测环境恒 false）。 */
function desktopHasTeamServers(): boolean {
  if (typeof window === 'undefined') return false;
  const platform = (window as unknown as { kepcup?: { platform?: { teamServers?: unknown } } })
    .kepcup?.platform;
  return platform?.teamServers != null;
}

/**
 * 「KepCup Connect」入口可用性（设置页顶层分区与左栏头像菜单共用）：
 * platform.connectAccount 能力完整可用（`getConnectAccountApi` 的 7 方法校验），
 * 且未被团队 surfaces 隐藏。web 端点垫片没有该能力，恒 false。
 */
export function isConnectSectionAvailable(): boolean {
  return getConnectAccountApi() !== null && !isTeamHidden('connect');
}

/**
 * 可见分区源：窄屏隐藏「通讯录」「个人资料」（提取为底部 tab，33-narrow-layout）。
 * 团队端点（T5）再叠加 `team.bootstrap.surfaces.hidden` 过滤——被拒绝的设置分区
 * 从导航消失（体验层门控，62.03 §5；方法面由团队服务器按成员策略拒绝兜底）。
 * 非团队上下文 `isTeamHidden` 恒 false，列表与现状逐项一致。
 */
export function visibleSectionSources(narrow: boolean): SettingsSectionSource[] {
  const sources = narrow
    ? settingsSectionSources.filter((section) => !NARROW_HIDDEN_SETTINGS_SECTIONS.has(section.id))
    : settingsSectionSources;
  const visible = sources.filter(
    (section) => !NAV_MERGED_SECTIONS.has(section.id) && !isTeamHidden(section.id),
  );
  // 桌面端点（宽屏与窄屏设置列表都出现）：宽屏插在「个人资料」正下方；窄屏
  // 个人资料藏进「我」tab（不在 visible 里），Connect 排在最前。能力探测复用
  // getConnectAccountApi 的 7 方法校验（与面板 / 入口可用性同口径）。
  if (isConnectSectionAvailable()) {
    const anchor = visible.findIndex((section) => section.id === 'profile');
    visible.splice(anchor >= 0 ? anchor + 1 : 0, 0, CONNECT_SECTION_SOURCE);
  }
  if (desktopHasTeamServers()) {
    const anchor = visible.findIndex((section) => section.id === 'remote');
    visible.splice(anchor >= 0 ? anchor + 1 : visible.length, 0, TEAM_SERVER_SECTION_SOURCE);
  }
  if (isTeamSectionAvailable() && !isTeamHidden('team')) {
    const anchor = visible.findIndex((section) => section.id === 'contacts');
    visible.splice(anchor >= 0 ? anchor + 1 : visible.length, 0, TEAM_SECTION_SOURCE);
  }
  return visible;
}

/** 分区标题，调用时翻译（未知 id 兜底「设置」）。 */
export function sectionLabel(id: SettingsViewSection): string {
  const source =
    settingsSectionSources.find((section) => section.id === id) ??
    (id === 'team' ? TEAM_SECTION_SOURCE : undefined) ??
    (id === 'team-server' ? TEAM_SERVER_SECTION_SOURCE : undefined) ??
    (id === 'connect' ? CONNECT_SECTION_SOURCE : undefined);
  return source === undefined ? t('settings.title') : t(source.labelKey);
}
