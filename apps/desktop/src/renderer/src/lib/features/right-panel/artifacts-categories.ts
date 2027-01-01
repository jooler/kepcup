/**
 * 右栏「产物」tab（D74，docs/design/74-bot-workflows.md §3.5）：把 Bot 的产出物按
 * 分类收拢——首页列出分类条目（组件 / 工作流 / 报告），点进各自二级页（同「配置」tab
 * 的下钻模式）。以后新增产物分类 = 往 {@link ARTIFACT_CATEGORIES} 加一条 + 一个
 * 子页组件 + i18n key，首页自动出现。
 *
 * 本模块保持纯数据 / 纯函数（不引 svelte 组件），便于 node 环境单测；图标映射在
 * `BotArtifactsTab.svelte` 里按 id 查表。
 */
import type { MessageKey } from '$lib/i18n';

export type ArtifactCategoryId = 'widgets' | 'workflows' | 'reports';

export interface ArtifactCategory {
  readonly id: ArtifactCategoryId;
  /** 分类标题文案键（i18n）。 */
  readonly labelKey: MessageKey;
  /**
   * 仅本机来源可见：P0 工作流没有 team-server 投影（设计稿 §2.6 / §3.7 #6），
   * 报告列表也只有桌面本机（`present.listReports` 在 team-server 是 deny），
   * 团队来源下隐藏这两个分类；组件在团队来源保留（只读）。
   */
  readonly localOnly: boolean;
}

/** 产物首页的分类顺序（组件在前、工作流、报告在后）。 */
export const ARTIFACT_CATEGORIES: readonly ArtifactCategory[] = [
  { id: 'widgets', labelKey: 'rightPanel.artifactWidgets', localOnly: false },
  { id: 'workflows', labelKey: 'rightPanel.artifactWorkflows', localOnly: true },
  { id: 'reports', labelKey: 'rightPanel.artifactReports', localOnly: true },
];

/** 当前来源下可见的分类（团队来源隐藏 localOnly 分类）。 */
export function visibleArtifactCategories(teamMode: boolean): ArtifactCategory[] {
  return ARTIFACT_CATEGORIES.filter((category) => !category.localOnly || !teamMode);
}

/** 产物 tab 内部视图位置（首页 / 各分类二级页）。 */
export type ArtifactView =
  | { readonly kind: 'home' }
  | { readonly kind: 'widgets' }
  | { readonly kind: 'workflows' }
  | { readonly kind: 'reports' };

/** 点击首页分类条目进入对应二级页。 */
export function openArtifactCategory(id: ArtifactCategoryId): ArtifactView {
  return { kind: id };
}

/** 从二级页返回产物首页。 */
export function backToArtifactsHome(): ArtifactView {
  return { kind: 'home' };
}

/** 该视图在当前来源下是否仍可用（团队来源下工作流 / 报告二级页不可用，需复位首页）。 */
export function isArtifactViewAvailable(view: ArtifactView, teamMode: boolean): boolean {
  if (view.kind === 'workflows' || view.kind === 'reports') return !teamMode;
  return true;
}

/** 来源 / 团队态变化后同步视图：当前二级页不再可用时回退首页。 */
export function syncArtifactView(view: ArtifactView, teamMode: boolean): ArtifactView {
  return isArtifactViewAvailable(view, teamMode) ? view : backToArtifactsHome();
}

/** 分类计数文案（拉取失败 / 尚未加载时调用方不显示计数）。 */
export function artifactCountSummary(
  count: number | null | undefined,
  format: (n: number) => string,
): string | undefined {
  if (count === null || count === undefined) return undefined;
  return format(count);
}
