<script lang="ts">
  /**
   * 右栏「产物」tab（D74，docs/design/74-bot-workflows.md §3.5）：首屏是分类列表
   * （组件 / 工作流 / 报告，带计数），点进各自二级页（同「配置」tab 的 DetailHeader 返回
   * 模式）。团队来源（teamMode）P0 无工作流与报告投影：隐藏这两个分类；组件的只读由
   * BotWidgetsTab 的 readOnly 承担。
   *
   * 视图与计数逻辑在 `bot-artifacts-tab.svelte.ts`（BotArtifactsTabController，node 可测）。
   */
  import { Blocks, ChartColumn, Workflow } from '@lucide/svelte';
  import { t } from '$lib/i18n';
  import type { SourceId } from '$lib/rpc/connections.svelte';
  import DetailHeader from './DetailHeader.svelte';
  import MenuRow from './MenuRow.svelte';
  import BotWidgetsTab from './BotWidgetsTab.svelte';
  import BotWorkflowsTab from './BotWorkflowsTab.svelte';
  import BotReportsTab from './BotReportsTab.svelte';
  import { BotArtifactsTabController } from './bot-artifacts-tab.svelte';
  import { artifactCountSummary, type ArtifactCategoryId } from './artifacts-categories';

  let {
    botId,
    conversationId = undefined,
    source = 'local',
    teamMode = false,
    readOnly = false,
    testid = 'bot-artifacts-tab',
  }: {
    botId: string;
    conversationId?: string | undefined;
    /** 数据来源（'local' 或 team:<hash>）：调用走该来源连接。 */
    source?: SourceId;
    /** 团队来源：P0 工作流无投影，隐藏工作流分类（组件仍显示但只读）。 */
    teamMode?: boolean;
    /** 组件子页只读（默认与 teamMode 一致）。 */
    readOnly?: boolean;
    testid?: string;
  } = $props();

  const CATEGORY_ICONS: Record<ArtifactCategoryId, typeof Blocks> = {
    widgets: Blocks,
    workflows: Workflow,
    reports: ChartColumn,
  };

  const tab = new BotArtifactsTabController({
    botId: () => botId,
    source: () => source,
    teamMode: () => teamMode,
  });

  $effect(() => tab.sync());
</script>

<div class="flex min-h-0 flex-1 flex-col" data-testid={testid}>
  {#if tab.view.kind === 'home'}
    <div class="space-y-3" data-testid={`${testid}-home`}>
      <div class="divide-y overflow-hidden rounded-xl border">
        {#each tab.visibleCategories as category (category.id)}
          {@const icon = CATEGORY_ICONS[category.id]}
          <MenuRow
            {icon}
            title={t(category.labelKey)}
            summary={artifactCountSummary(tab.counts[category.id], (n) =>
              t('artifactsTab.count', { n }),
            )}
            testid={`artifact-category-${category.id}`}
            onclick={() => tab.openCategory(category.id)}
          />
        {/each}
      </div>
      <p class="px-1 text-xs text-muted-foreground" data-testid={`${testid}-hint`}>
        {t('artifactsTab.hint')}
      </p>
    </div>
  {:else if tab.view.kind === 'widgets'}
    <div class="flex min-h-0 flex-1 flex-col gap-3" data-testid={`${testid}-widgets`}>
      <DetailHeader
        title={t('rightPanel.artifactWidgets')}
        onBack={() => tab.backHome()}
        testid="artifact-back-home"
      />
      <BotWidgetsTab {botId} {conversationId} {source} readOnly={readOnly || teamMode} />
    </div>
  {:else if tab.view.kind === 'workflows' && !teamMode}
    <BotWorkflowsTab {botId} {conversationId} {source} onBack={() => tab.backHome()} />
  {:else if tab.view.kind === 'reports' && !teamMode}
    <BotReportsTab {botId} {conversationId} {source} onBack={() => tab.backHome()} />
  {/if}
</div>
