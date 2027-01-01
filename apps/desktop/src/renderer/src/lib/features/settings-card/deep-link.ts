import {
  PROJECT_DETAIL_SECTIONS,
  type ProjectSettingsSection,
  type SettingDeepLink,
  type SettingTarget,
} from '@kepcup/shared';
import type { SettingsSectionId } from '../settings/sections';
import { EXTENSION_CENTER_TABS, type ExtensionCenterTab } from '../extension-center/tabs';

/**
 * 设置目录深链（`SettingItem.deepLink`）→ 渲染层的跳转动作（纯函数，便于单测）。
 * 实际跳转在 `open-deep-link.ts`：设置弹框（窄屏由 `shell.openSettings` 重路由到全屏页）、
 * 扩展中心（窄屏由 NarrowShell 重路由到扩展 tab）、右栏 Bot 详情（窄屏 / 放不下时为覆盖层）、
 * 项目设置与工作目录设置对话框。
 */

/** 须覆盖 `SettingsSectionId`（含旧深链别名）。漏登记会让目录深链退回「通用」。 */
const SETTINGS_SECTIONS: ReadonlySet<string> = new Set<SettingsSectionId>([
  'general',
  'hardware',
  'models',
  'search',
  'mcp',
  'browser',
  'computer-use',
  'power',
  'agents',
  'plugins',
  'profile',
  'connect',
  'contacts',
  'schedules',
  'remote',
  'environment',
  'usage',
  'storage',
  'diagnostics',
  'about',
  'developer',
]);

export type SettingDeepLinkAction =
  | { kind: 'settings'; section: SettingsSectionId; anchor: string | null }
  | { kind: 'extension-center'; tab: ExtensionCenterTab; anchor: string | null }
  /** 右栏 Bot 详情的页签；`botId` 与当前会话的 Bot 不同时先打开该 Bot 的单聊。 */
  | { kind: 'bot-panel'; tab: string; anchor: string | null; botId: string | null }
  /** 项目详情页的分区（∈ PROJECT_DETAIL_SECTIONS）。 */
  | {
      kind: 'project-detail';
      conversationId: string | null;
      section: ProjectSettingsSection;
      anchor: string | null;
    }
  | { kind: 'workdir-dialog'; anchor: string | null };

/**
 * 深链 → 动作。分区 / 页签不认识时退回分区首页（设置弹框「通用」/ 扩展中心「Skills」），
 * 不抛错：卡片上的按钮总能打开点东西。`conversationId` 是卡片所在会话（项目设置缺省用它）。
 */
export function settingDeepLinkAction(
  link: SettingDeepLink,
  target: SettingTarget,
  conversationId: string | null,
): SettingDeepLinkAction {
  const anchor = link.anchor ?? null;
  switch (link.surface) {
    case 'settings':
      return {
        kind: 'settings',
        section: SETTINGS_SECTIONS.has(link.section)
          ? (link.section as SettingsSectionId)
          : 'general',
        anchor,
      };
    case 'extension-center':
      // 锚点随动作带回（`plugins-filter-*` 会映射成「已安装」的内容筛选）；旧分组名
      // （skills / connections / mcp / mail）由 shell 映射到对应筛选。
      return {
        kind: 'extension-center',
        tab: (EXTENSION_CENTER_TABS as readonly string[]).includes(link.section)
          ? (link.section as ExtensionCenterTab)
          : 'installed',
        anchor,
      };
    case 'bot-panel':
      return { kind: 'bot-panel', tab: link.section, anchor, botId: target.botId ?? null };
    case 'project-detail': {
      // 项目详情页（内容区，WP6 起）：section ∈ PROJECT_DETAIL_SECTIONS；锚点在
      // WP7 的真实详情页里消费（过渡壳只到分区）。
      const section = (PROJECT_DETAIL_SECTIONS as readonly string[]).includes(link.section)
        ? (link.section as ProjectSettingsSection)
        : 'overview';
      return {
        kind: 'project-detail',
        conversationId: target.conversationId ?? conversationId,
        section,
        anchor,
      };
    }
    case 'workdir-dialog':
      return { kind: 'workdir-dialog', anchor };
  }
}
