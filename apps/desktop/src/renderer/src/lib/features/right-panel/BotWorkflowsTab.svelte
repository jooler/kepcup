<script lang="ts">
  /**
   * 右栏「产物 → 工作流」（D74，docs/design/74-bot-workflows.md §3.5.3）：
   * - 列表：`workflows.list` 卡片（名称 / 无效徽标 / 步骤数 · 参数数 · 更新时间 ·
   *   最近运行状态与时间 / 描述），行内「运行」+「… → 删除」；点卡片进详情。
   * - 详情：`workflows.get` — 说明、输入参数、步骤（类型 / id / 摘要 / P1 `when` /
   *   `on_error: continue` / `retries`）、脚本清单、折叠的 workflow.md 原文；可运行（带参数
   *   表单）与查看无效原因。
   * - 编辑（P1）：详情页编辑 workflow.md 原文（含 frontmatter），保存前做基础校验，
   *   走 `workflows.save`；「另存为新工作流」填新 id 后走同一保存入口并切到新工作流。
   * - 运行历史（P1）：`workflows.runs` 键集分页（加载更多），状态 / 时间 / 来源会话 / 错误摘要。
   * - 版本历史（P1）：`workflows.versions` 列表、点击 `workflows.versionGet` 预览、
   *   `workflows.restoreVersion` 回滚（二次确认）。
   * - 运行：`workflows.run` 走任务体系（任务 tab 可见、可取消、占并发）；声明了
   *   inputs 时弹表单填值，布尔用勾选、数字校验为有限数。
   * - 删除：确认弹框后 `workflows.delete`（删定义与脚本，不可恢复）；运行进行中禁用删除。
   * - P2：详情页「导出」→ 保存对话框选路径 + `workflows.export`（取消静默）；列表页「导入」→
   *   选 `.kepworkflow` 包 + `workflows.import`（可选目标 id 另存；目标已存在弹覆盖确认后带
   *   `overwrite: true` 重试）；列表搜索 + 标签筛选，卡片与详情展示 tags。
   *
   * 状态与行为在 `bot-workflows-tab.svelte.ts`（BotWorkflowsTabController，node 可测）；
   * 本组件只做渲染。
   */
  import {
    Download,
    Loader2,
    MoreHorizontal,
    Play,
    TriangleAlert,
    Upload,
    Workflow,
  } from '@lucide/svelte';
  import type {
    WorkflowInputSummary,
    WorkflowRunHistoryItem,
    WorkflowsListItem,
  } from '@kepcup/shared';
  import { t } from '$lib/i18n';
  import type { SourceId } from '$lib/rpc/connections.svelte';
  import { Button } from '$lib/components/ui/button';
  import * as DropdownMenu from '$lib/components/ui/dropdown-menu';
  import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
  } from '$lib/components/ui/dialog';
  import { endpointSupports } from '$lib/features/web-shell/endpoint';
  import DetailHeader from './DetailHeader.svelte';
  import { BotWorkflowsTabController, WORKFLOW_VERSIONS_LIMIT } from './bot-workflows-tab.svelte';
  import { workflowRunStatusKey, workflowStepTypeKey } from './workflow-view';

  let {
    botId,
    conversationId = undefined,
    source = 'local',
    onBack,
    testid = 'bot-workflows-tab',
  }: {
    botId: string;
    /** 运行工作流的会话落点（workflows.run 必填；缺省时运行报错提示）。 */
    conversationId?: string | undefined;
    source?: SourceId;
    /** 返回「产物」首页。 */
    onBack: () => void;
    testid?: string;
  } = $props();

  const tab = new BotWorkflowsTabController({
    botId: () => botId,
    conversationId: () => conversationId,
    source: () => source,
  });

  $effect(() => tab.sync());
  $effect(() => tab.syncDetail());

  /** P2 导出 / 导入需要系统文件对话框（web 端点没有，置灰并提示）。 */
  const desktop = $derived(endpointSupports('local-file-dialog'));

  function formatTime(ts: number): string {
    return new Date(ts).toLocaleString();
  }

  function runStatusText(status: string): string {
    const key = workflowRunStatusKey(status);
    return key === null ? status : t(key);
  }

  function stepTypeText(type: string): string {
    return t(workflowStepTypeKey(type));
  }

  function inputValueText(input: WorkflowInputSummary): string {
    return input.required ? t('workflowsTab.required') : t('workflowsTab.optional');
  }

  function runFromDetail(): void {
    const detail = tab.detail;
    if (detail === null) return;
    tab.requestRun({
      workflowId: detail.workflowId,
      name: detail.name,
      inputs: detail.inputs,
      valid: detail.valid,
    });
  }

  function deleteFromMenu(entry: WorkflowsListItem): void {
    tab.requestDelete(entry);
  }

  function runSourceText(run: WorkflowRunHistoryItem): string | null {
    return run.conversationId === null
      ? null
      : t('workflowsTab.runHistoryConversation', { id: run.conversationId });
  }

  function shortCommit(commit: string): string {
    return commit.slice(0, 7);
  }
</script>

{#if tab.detailId === null}
  <div class="flex min-h-0 flex-1 flex-col gap-3" data-testid={testid}>
    <DetailHeader title={t('rightPanel.artifactWorkflows')} {onBack} testid="artifact-back-home">
      {#snippet action()}
        <Button
          variant="outline"
          size="sm"
          class="h-7 shrink-0 gap-1 px-2"
          disabled={!desktop || tab.importing}
          title={desktop ? t('workflowsTab.import') : t('workflowsTab.desktopOnly')}
          onclick={() => tab.openImport()}
          data-testid={`${testid}-import`}
        >
          <Upload class="size-3.5" aria-hidden="true" />
          {t('workflowsTab.import')}
        </Button>
      {/snippet}
    </DetailHeader>
    {#if tab.loading && !tab.loaded}
      <p class="text-sm text-muted-foreground" data-testid={`${testid}-loading`}>…</p>
    {:else if tab.loadError !== null && tab.workflows.length === 0}
      <div
        class="flex flex-col items-start gap-2 text-sm text-muted-foreground"
        data-testid={`${testid}-load-error`}
      >
        <p>{tab.loadError}</p>
        <Button
          variant="outline"
          size="sm"
          onclick={() => void tab.loadList()}
          data-testid={`${testid}-retry`}
        >
          {t('workflowsTab.retry')}
        </Button>
      </div>
    {:else if tab.workflows.length === 0}
      <p class="text-sm text-muted-foreground" data-testid={`${testid}-empty`}>
        {t('workflowsTab.empty')}
      </p>
    {:else}
      <div class="space-y-1.5" data-testid={`${testid}-filters`}>
        <input
          type="search"
          class="h-8 w-full min-w-0 rounded-lg border border-input bg-transparent px-2.5 py-1 text-sm outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 dark:bg-input/30"
          placeholder={t('workflowsTab.searchPlaceholder')}
          aria-label={t('workflowsTab.searchPlaceholder')}
          value={tab.listQuery}
          oninput={(event) => tab.setListQuery(event.currentTarget.value)}
          data-testid={`${testid}-search`}
        />
        {#if tab.allTags.length > 0}
          <div class="flex flex-wrap items-center gap-1" data-testid={`${testid}-tag-filters`}>
            {#each tab.allTags as tag (tag)}
              {@const active = tab.listTags.includes(tag)}
              <button
                type="button"
                class="cursor-pointer rounded-md border px-1.5 py-0.5 text-[11px] transition-colors {active
                  ? 'border-foreground/40 text-foreground'
                  : 'border-transparent text-muted-foreground hover:text-foreground'}"
                aria-pressed={active}
                onclick={() => tab.toggleListTag(tag)}
                data-testid={`workflow-tag-filter-${tag}`}>#{tag}</button
              >
            {/each}
          </div>
        {/if}
        {#if tab.hasListFilter}
          <button
            type="button"
            class="cursor-pointer text-xs text-muted-foreground hover:text-foreground"
            onclick={() => tab.clearListFilter()}
            data-testid={`${testid}-clear-filter`}
          >
            {t('workflowsTab.clearFilter')}
          </button>
        {/if}
      </div>
      {#if tab.filteredWorkflows.length === 0}
        <p class="text-sm text-muted-foreground" data-testid={`${testid}-no-match`}>
          {t('workflowsTab.noMatch')}
        </p>
      {:else}
        <div class="min-h-0 flex-1 space-y-2 overflow-y-auto pr-1" data-testid={`${testid}-list`}>
          {#each tab.filteredWorkflows as entry (entry.workflowId)}
            <div
              class="group relative rounded-xl border p-3 text-sm transition-colors hover:bg-accent/40"
              data-testid={`workflow-card-${entry.workflowId}`}
            >
              <button
                type="button"
                class="w-full text-left"
                onclick={() => tab.openDetail(entry.workflowId)}
                data-testid={`workflow-open-${entry.workflowId}`}
              >
                <div class="flex min-w-0 items-center gap-2 pr-16">
                  <Workflow class="size-4 shrink-0 text-violet-600" aria-hidden="true" />
                  <span class="min-w-0 flex-1 truncate font-medium">{entry.name}</span>
                  {#if !entry.valid}
                    <span
                      class="shrink-0 rounded-md bg-amber-500/10 px-1.5 py-0.5 text-xs text-amber-700 dark:text-amber-400"
                      data-testid={`workflow-invalid-${entry.workflowId}`}
                    >
                      {t('workflowsTab.invalidBadge')}
                    </span>
                  {/if}
                </div>
                <p
                  class="mt-1 text-xs text-muted-foreground"
                  data-testid={`workflow-meta-${entry.workflowId}`}
                >
                  {t('workflowsTab.stepCount', { n: entry.stepCount })}{#if entry.inputs.length > 0}
                    · {t('workflowsTab.inputCount', { n: entry.inputs.length })}{/if}
                  · {t('workflowsTab.updatedAt', {
                    time: formatTime(entry.updatedAt),
                  })}{#if entry.lastRun !== undefined}
                    {#if entry.lastRun.finishedAt !== null}
                      · {t('workflowsTab.lastRunAt', {
                        status: runStatusText(entry.lastRun.status),
                        time: formatTime(entry.lastRun.finishedAt),
                      })}
                    {:else}
                      · {t('workflowsTab.lastRun', {
                        status: runStatusText(entry.lastRun.status),
                      })}
                    {/if}{/if}
                </p>
                {#if entry.tags !== undefined && entry.tags.length > 0}
                  <p
                    class="mt-1 flex flex-wrap gap-x-1.5 text-[11px] text-muted-foreground"
                    data-testid={`workflow-tags-${entry.workflowId}`}
                  >
                    {#each entry.tags as tag (tag)}<span>#{tag}</span>{/each}
                  </p>
                {/if}
                {#if entry.description !== ''}
                  <div class="mt-2 border-t pt-2" data-testid={`workflow-desc-${entry.workflowId}`}>
                    <p class="line-clamp-3 text-xs whitespace-pre-wrap text-muted-foreground">
                      {entry.description}
                    </p>
                  </div>
                {/if}
                {#if !entry.valid && entry.error !== undefined}
                  <p
                    class="mt-2 text-xs text-destructive"
                    data-testid={`workflow-error-${entry.workflowId}`}
                  >
                    {entry.error}
                  </p>
                {/if}
              </button>

              <div class="absolute top-2 right-2 flex items-center gap-0.5">
                <button
                  type="button"
                  class="flex size-6 cursor-pointer items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40"
                  title={entry.valid ? t('workflowsTab.run') : t('workflowsTab.invalidHint')}
                  aria-label={t('workflowsTab.run')}
                  disabled={!entry.valid || tab.running}
                  onclick={() => tab.requestRun(entry)}
                  data-testid={`workflow-run-${entry.workflowId}`}
                >
                  {#if tab.running && tab.runningWorkflowId === entry.workflowId}
                    <Loader2 class="size-4 animate-spin" aria-hidden="true" />
                  {:else}
                    <Play class="size-4" aria-hidden="true" />
                  {/if}
                </button>
                <DropdownMenu.Root>
                  <DropdownMenu.Trigger
                    class="flex size-6 cursor-pointer items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                    aria-label={t('workflowsTab.moreMenu')}
                    title={t('workflowsTab.moreMenu')}
                    data-testid={`workflow-more-${entry.workflowId}`}
                  >
                    <MoreHorizontal class="size-4" aria-hidden="true" />
                  </DropdownMenu.Trigger>
                  <DropdownMenu.Content class="min-w-40" align="end">
                    <DropdownMenu.Item
                      class="text-destructive data-[highlighted]:text-destructive"
                      disabled={tab.running}
                      onSelect={() => deleteFromMenu(entry)}
                      data-testid={`workflow-delete-${entry.workflowId}`}
                    >
                      {t('workflowsTab.delete')}
                    </DropdownMenu.Item>
                  </DropdownMenu.Content>
                </DropdownMenu.Root>
              </div>
            </div>
          {/each}
        </div>
      {/if}
    {/if}
  </div>
{:else}
  <div class="flex min-h-0 flex-1 flex-col gap-3" data-testid="workflow-detail">
    <DetailHeader
      title={tab.detail?.name ?? tab.detailId}
      onBack={() => tab.requestBack()}
      breadcrumb={[
        { label: t('rightPanel.tabArtifacts'), onJump: onBack },
        { label: t('rightPanel.artifactWorkflows'), onJump: () => tab.requestBack() },
        { label: tab.detail?.name ?? tab.detailId },
      ]}
      testid="workflow-detail-back"
    >
      {#snippet action()}
        {#if tab.detail !== null}
          <Button
            variant="outline"
            size="sm"
            class="h-7 shrink-0 gap-1 px-2"
            disabled={!desktop || tab.exporting || tab.saving || tab.editing || tab.restoring}
            title={desktop ? t('workflowsTab.export') : t('workflowsTab.desktopOnly')}
            onclick={() => void tab.exportCurrent()}
            data-testid="workflow-detail-export"
          >
            {#if tab.exporting}
              <Loader2 class="size-3.5 animate-spin" aria-hidden="true" />
            {:else}
              <Download class="size-3.5" aria-hidden="true" />
            {/if}
            {t('workflowsTab.export')}
          </Button>
        {/if}
      {/snippet}
    </DetailHeader>
    {#if tab.detailLoading && tab.detail === null}
      <p class="text-sm text-muted-foreground" data-testid="workflow-detail-loading">…</p>
    {:else if tab.detailError !== null}
      <div
        class="flex flex-col items-start gap-2 text-sm text-muted-foreground"
        data-testid="workflow-detail-error"
      >
        <p>{tab.detailError}</p>
        <Button
          variant="outline"
          size="sm"
          onclick={() => {
            if (tab.detailId !== null) void tab.loadDetail(tab.detailId);
          }}
          data-testid="workflow-detail-retry"
        >
          {t('workflowsTab.retry')}
        </Button>
      </div>
    {:else if tab.detail !== null}
      {@const detail = tab.detail}
      <div class="min-h-0 flex-1 space-y-4 overflow-y-auto pr-1">
        <div class="flex items-start gap-2">
          <div class="min-w-0 flex-1 space-y-1">
            <p class="text-sm font-medium break-words" data-testid="workflow-detail-name">
              {detail.name}
            </p>
            {#if detail.description !== ''}
              <p class="text-xs whitespace-pre-wrap text-muted-foreground">
                {detail.description}
              </p>
            {/if}
            {#if detail.tags !== undefined && detail.tags.length > 0}
              <p
                class="flex flex-wrap gap-x-1.5 text-[11px] text-muted-foreground"
                data-testid="workflow-detail-tags"
              >
                {#each detail.tags as tag (tag)}<span>#{tag}</span>{/each}
              </p>
            {/if}
          </div>
          {#if !tab.editing}
            <Button
              variant="outline"
              size="sm"
              disabled={tab.saving}
              onclick={() => tab.startEdit()}
              data-testid="workflow-detail-edit"
            >
              {t('workflowsTab.edit')}
            </Button>
          {/if}
          <Button
            size="sm"
            disabled={!detail.valid || tab.running}
            onclick={runFromDetail}
            data-testid="workflow-detail-run"
          >
            {#if tab.running && tab.runningWorkflowId === detail.workflowId}
              <Loader2 class="size-3.5 animate-spin" aria-hidden="true" />
            {:else}
              <Play class="size-3.5" aria-hidden="true" />
            {/if}
            {t('workflowsTab.run')}
          </Button>
        </div>
        {#if !detail.valid}
          <p
            class="flex items-start gap-1.5 rounded-md bg-amber-500/10 px-2 py-1 text-xs text-amber-700 dark:text-amber-400"
            data-testid="workflow-detail-invalid"
          >
            <TriangleAlert class="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
            <span class="min-w-0 flex-1 break-words"
              >{detail.error ?? t('workflowsTab.invalidHint')}</span
            >
          </p>
        {/if}
        <p class="text-xs text-muted-foreground" data-testid="workflow-detail-timeout">
          {t('workflowsTab.timeout', { seconds: Math.round(detail.timeoutMs / 1000) })}
        </p>

        {#if tab.editing}
          <div class="space-y-2" data-testid="workflow-detail-editor">
            <p class="text-xs text-muted-foreground">{t('workflowsTab.editHint')}</p>
            <textarea
              class="min-h-72 w-full resize-y rounded-lg border border-input bg-transparent p-2 font-mono text-xs outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 dark:bg-input/30"
              spellcheck={false}
              disabled={tab.saving}
              value={tab.draft}
              oninput={(event) => tab.setDraft(event.currentTarget.value)}
              data-testid="workflow-edit-draft"></textarea>
            {#if tab.editError !== null}
              <p class="text-xs break-words text-destructive" data-testid="workflow-edit-error">
                {tab.editError}
              </p>
            {/if}
            <div class="flex flex-wrap items-center justify-end gap-1.5">
              <Button
                variant="outline"
                size="sm"
                disabled={tab.saving}
                onclick={() => tab.cancelEdit()}
                data-testid="workflow-edit-cancel"
              >
                {t('common.cancel')}
              </Button>
              <Button
                variant="outline"
                size="sm"
                disabled={tab.saving}
                onclick={() => tab.openSaveAs()}
                data-testid="workflow-edit-save-as"
              >
                {t('workflowsTab.saveAs')}
              </Button>
              <Button
                size="sm"
                disabled={tab.saving || !tab.dirty}
                onclick={() => void tab.saveEdit()}
                data-testid="workflow-edit-save"
              >
                {#if tab.saving}
                  <Loader2 class="size-3.5 animate-spin" aria-hidden="true" />
                {/if}
                {t('workflowsTab.save')}
              </Button>
            </div>
          </div>
        {:else}
          <section class="space-y-1.5" data-testid="workflow-detail-inputs">
            <p class="text-xs font-medium text-muted-foreground">
              {t('workflowsTab.sectionInputs')}
            </p>
            {#if detail.inputs.length === 0}
              <p class="text-xs text-muted-foreground">{t('workflowsTab.noInputs')}</p>
            {:else}
              <ul class="space-y-1.5">
                {#each detail.inputs as input (input.name)}
                  <li
                    class="rounded-lg border px-2.5 py-2 text-xs"
                    data-testid={`workflow-input-${input.name}`}
                  >
                    <div class="flex flex-wrap items-center gap-1.5">
                      <code class="font-medium">{input.name}</code>
                      <span
                        class="rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground"
                      >
                        {input.type}
                      </span>
                      <span
                        class="rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground"
                      >
                        {inputValueText(input)}
                      </span>
                      {#if input.default !== undefined}
                        <span class="text-muted-foreground">
                          {t('workflowsTab.defaultValue', { value: String(input.default) })}
                        </span>
                      {/if}
                    </div>
                    {#if input.description !== ''}
                      <p class="mt-1 text-muted-foreground">{input.description}</p>
                    {/if}
                  </li>
                {/each}
              </ul>
            {/if}
          </section>

          <section class="space-y-1.5" data-testid="workflow-detail-steps">
            <p class="text-xs font-medium text-muted-foreground">
              {t('workflowsTab.sectionSteps')}
            </p>
            <ol class="space-y-1.5">
              {#each detail.steps as step, index (step.id)}
                <li
                  class="rounded-lg border px-2.5 py-2 text-xs"
                  data-testid={`workflow-step-${step.id}`}
                >
                  <div class="flex flex-wrap items-center gap-1.5">
                    <span class="text-muted-foreground tabular-nums">{index + 1}.</span>
                    <span class="font-medium">{step.name}</span>
                    <span
                      class="rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground"
                      data-testid={`workflow-step-type-${step.id}`}
                    >
                      {stepTypeText(step.type)}
                    </span>
                    <code class="text-[11px] text-muted-foreground">{step.id}</code>
                    {#if step.when !== undefined}
                      <span
                        class="rounded bg-sky-500/10 px-1.5 py-0.5 text-[11px] text-sky-700 dark:text-sky-400"
                        data-testid={`workflow-step-when-${step.id}`}
                      >
                        {t('workflowsTab.stepWhen', { expr: step.when })}
                      </span>
                    {/if}
                    {#if step.onError === 'continue'}
                      <span
                        class="rounded bg-amber-500/10 px-1.5 py-0.5 text-[11px] text-amber-700 dark:text-amber-400"
                        data-testid={`workflow-step-onerror-${step.id}`}
                      >
                        {t('workflowsTab.stepOnErrorContinue')}
                      </span>
                    {/if}
                    {#if step.retries !== undefined && step.retries > 0}
                      <span
                        class="rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground"
                        data-testid={`workflow-step-retries-${step.id}`}
                      >
                        {t('workflowsTab.stepRetries', { n: step.retries })}
                      </span>
                    {/if}
                  </div>
                  <p class="mt-1 font-mono text-[11px] break-words text-muted-foreground">
                    {step.summary}
                  </p>
                </li>
              {/each}
            </ol>
          </section>

          <section class="space-y-1.5" data-testid="workflow-detail-scripts">
            <p class="text-xs font-medium text-muted-foreground">
              {t('workflowsTab.sectionScripts')}
            </p>
            {#if detail.scripts.length === 0}
              <p class="text-xs text-muted-foreground">{t('workflowsTab.noScripts')}</p>
            {:else}
              <ul class="space-y-1">
                {#each detail.scripts as script (script)}
                  <li class="font-mono text-xs break-all text-muted-foreground">{script}</li>
                {/each}
              </ul>
            {/if}
          </section>

          <details class="rounded-lg border px-2.5 py-2" data-testid="workflow-detail-source">
            <summary class="cursor-pointer text-xs font-medium text-muted-foreground">
              {t('workflowsTab.sectionSource')}
            </summary>
            <pre
              class="mt-2 max-h-72 overflow-auto font-mono text-[11px] break-words whitespace-pre-wrap">{detail.content}</pre>
          </details>

          <section class="space-y-1.5" data-testid="workflow-detail-runs">
            <p class="text-xs font-medium text-muted-foreground">
              {t('workflowsTab.runHistory')}
            </p>
            {#if tab.runsLoading && !tab.runsLoaded}
              <p class="text-xs text-muted-foreground" data-testid="workflow-runs-loading">…</p>
            {:else if tab.runsError !== null && tab.runs.length === 0}
              <div
                class="flex flex-wrap items-center gap-2 text-xs text-muted-foreground"
                data-testid="workflow-runs-error"
              >
                <span>{tab.runsError}</span>
                <Button
                  variant="outline"
                  size="sm"
                  onclick={() => void tab.loadRuns(true)}
                  data-testid="workflow-runs-retry"
                >
                  {t('workflowsTab.retry')}
                </Button>
              </div>
            {:else if tab.runs.length === 0}
              <p class="text-xs text-muted-foreground" data-testid="workflow-runs-empty">
                {t('workflowsTab.runHistoryEmpty')}
              </p>
            {:else}
              <ul class="space-y-1.5">
                {#each tab.runs as run (run.runId)}
                  <li
                    class="rounded-lg border px-2.5 py-2 text-xs"
                    data-testid={`workflow-run-item-${run.runId}`}
                  >
                    <div class="flex flex-wrap items-center gap-1.5">
                      <span class="font-medium">{runStatusText(run.status)}</span>
                      <span class="text-muted-foreground tabular-nums">
                        {formatTime(run.createdAt)}
                      </span>
                    </div>
                    <p class="mt-1 flex flex-wrap gap-x-2 text-muted-foreground">
                      {#if run.startedAt !== null}
                        <span>
                          {t('workflowsTab.runHistoryStarted', {
                            time: formatTime(run.startedAt),
                          })}
                        </span>
                      {/if}
                      {#if run.finishedAt !== null}
                        <span>
                          {t('workflowsTab.runHistoryFinished', {
                            time: formatTime(run.finishedAt),
                          })}
                        </span>
                      {/if}
                      {#if runSourceText(run) !== null}
                        <span>{runSourceText(run)}</span>
                      {/if}
                    </p>
                    {#if run.errorSummary !== null && run.errorSummary !== ''}
                      <p
                        class="mt-1 break-words whitespace-pre-wrap text-destructive"
                        data-testid={`workflow-run-error-${run.runId}`}
                      >
                        {run.errorSummary}
                      </p>
                    {/if}
                  </li>
                {/each}
              </ul>
              {#if tab.runsHasMore}
                <Button
                  variant="outline"
                  size="sm"
                  disabled={tab.runsLoading}
                  onclick={() => void tab.loadMoreRuns()}
                  data-testid="workflow-runs-more"
                >
                  {#if tab.runsLoading}
                    <Loader2 class="size-3.5 animate-spin" aria-hidden="true" />
                  {/if}
                  {t('workflowsTab.runHistoryLoadMore')}
                </Button>
              {/if}
              {#if tab.runsError !== null && tab.runs.length > 0}
                <p class="text-xs text-destructive" data-testid="workflow-runs-more-error">
                  {tab.runsError}
                </p>
              {/if}
            {/if}
          </section>

          <section class="space-y-1.5" data-testid="workflow-detail-versions">
            <p class="text-xs font-medium text-muted-foreground">{t('workflowsTab.versions')}</p>
            {#if tab.versionsLoading && !tab.versionsLoaded}
              <p class="text-xs text-muted-foreground" data-testid="workflow-versions-loading">…</p>
            {:else if tab.versionsError !== null && tab.versions.length === 0}
              <div
                class="flex flex-wrap items-center gap-2 text-xs text-muted-foreground"
                data-testid="workflow-versions-error"
              >
                <span>{tab.versionsError}</span>
                <Button
                  variant="outline"
                  size="sm"
                  onclick={() => void tab.loadVersions()}
                  data-testid="workflow-versions-retry"
                >
                  {t('workflowsTab.retry')}
                </Button>
              </div>
            {:else if tab.versions.length === 0}
              <p class="text-xs text-muted-foreground" data-testid="workflow-versions-empty">
                {t('workflowsTab.versionsEmpty')}
              </p>
            {:else}
              <ul class="space-y-1.5">
                {#each tab.versions as version (version.commit)}
                  <li
                    class="rounded-lg border px-2.5 py-2 text-xs"
                    data-testid={`workflow-version-${version.commit}`}
                  >
                    <div class="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        class="min-w-0 flex-1 cursor-pointer text-left"
                        onclick={() => void tab.previewVersion(version.commit)}
                        data-testid={`workflow-version-preview-${version.commit}`}
                      >
                        <div class="flex flex-wrap items-center gap-1.5">
                          <code class="font-medium">{shortCommit(version.commit)}</code>
                          {#if version.current}
                            <span
                              class="rounded bg-emerald-500/10 px-1.5 py-0.5 text-[11px] text-emerald-700 dark:text-emerald-400"
                              data-testid={`workflow-version-current-${version.commit}`}
                            >
                              {t('workflowsTab.versionCurrent')}
                            </span>
                          {/if}
                          <span class="text-muted-foreground">{version.message}</span>
                        </div>
                        <p class="mt-0.5 text-muted-foreground tabular-nums">
                          {formatTime(version.createdAt)}
                        </p>
                      </button>
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={tab.restoring || tab.saving || tab.running || version.current}
                        onclick={() => tab.requestRestore(version)}
                        data-testid={`workflow-version-restore-${version.commit}`}
                      >
                        {t('workflowsTab.versionRestore')}
                      </Button>
                    </div>
                    {#if tab.previewCommit === version.commit}
                      <div
                        class="mt-2 border-t pt-2"
                        data-testid={`workflow-version-content-${version.commit}`}
                      >
                        {#if tab.previewLoading}
                          <p class="text-muted-foreground">…</p>
                        {:else if tab.previewError !== null}
                          <p class="text-destructive">{tab.previewError}</p>
                        {:else if tab.previewContent !== null}
                          <pre
                            class="max-h-60 overflow-auto font-mono text-[11px] break-words whitespace-pre-wrap">{tab.previewContent}</pre>
                        {/if}
                      </div>
                    {/if}
                  </li>
                {/each}
              </ul>
              {#if tab.versions.length >= WORKFLOW_VERSIONS_LIMIT}
                <p class="text-xs text-muted-foreground" data-testid="workflow-versions-limit">
                  {t('workflowsTab.versionsLimitHint', { n: WORKFLOW_VERSIONS_LIMIT })}
                </p>
              {/if}
            {/if}
          </section>
        {/if}
      </div>
    {/if}
  </div>
{/if}

<Dialog bind:open={() => tab.saveConflict, (value) => !value && tab.cancelOverwriteSave()}>
  <DialogContent class="max-w-md" data-testid="workflow-save-conflict-dialog">
    <DialogHeader>
      <DialogTitle>{t('workflowsTab.saveConflictTitle')}</DialogTitle>
    </DialogHeader>
    <p class="text-sm text-muted-foreground" data-testid="workflow-save-conflict-body">
      {t('workflowsTab.saveConflictBody')}
    </p>
    <DialogFooter>
      <Button
        variant="outline"
        disabled={tab.saving}
        onclick={() => tab.cancelOverwriteSave()}
        data-testid="workflow-save-conflict-cancel"
      >
        {t('common.cancel')}
      </Button>
      <Button
        variant="destructive"
        disabled={tab.saving}
        onclick={() => void tab.confirmOverwriteSave()}
        data-testid="workflow-save-conflict-confirm"
      >
        {t('workflowsTab.saveConflictOverwrite')}
      </Button>
    </DialogFooter>
  </DialogContent>
</Dialog>

<Dialog bind:open={() => tab.pendingDiscard !== null, (value) => !value && tab.cancelDiscard()}>
  <DialogContent class="max-w-md" data-testid="workflow-discard-dialog">
    <DialogHeader>
      <DialogTitle>{t('workflowsTab.discardTitle')}</DialogTitle>
    </DialogHeader>
    <p class="text-sm text-muted-foreground" data-testid="workflow-discard-body">
      {t('workflowsTab.discardBody')}
    </p>
    <DialogFooter>
      <Button
        variant="outline"
        disabled={tab.saving}
        onclick={() => tab.cancelDiscard()}
        data-testid="workflow-discard-cancel"
      >
        {t('workflowsTab.discardKeep')}
      </Button>
      <Button
        variant="destructive"
        disabled={tab.saving}
        onclick={() => tab.confirmDiscard()}
        data-testid="workflow-discard-confirm"
      >
        {t('workflowsTab.discardConfirm')}
      </Button>
    </DialogFooter>
  </DialogContent>
</Dialog>

<Dialog bind:open={() => tab.runOpen, (value) => (tab.runOpen = value)}>
  <DialogContent class="max-w-md" data-testid="workflow-run-dialog">
    <DialogHeader>
      <DialogTitle>{t('workflowsTab.runTitle', { name: tab.runTarget?.name ?? '' })}</DialogTitle>
    </DialogHeader>
    {#if tab.runTarget !== null}
      <div class="space-y-3">
        {#each tab.runTarget.inputs as input (input.name)}
          <div class="space-y-1">
            <div class="flex flex-wrap items-center gap-1.5 text-sm">
              <label class="font-medium" for={`workflow-input-${input.name}`}>{input.name}</label>
              <span class="text-xs text-muted-foreground">{input.type}</span>
              {#if input.required}
                <span class="text-xs text-destructive">{t('workflowsTab.required')}</span>
              {/if}
            </div>
            {#if input.type === 'boolean'}
              <input
                id={`workflow-input-${input.name}`}
                type="checkbox"
                class="size-4 accent-primary"
                checked={tab.runValues[input.name] === true}
                onchange={(event) => tab.setRunValue(input.name, event.currentTarget.checked)}
                data-testid={`workflow-run-input-${input.name}`}
              />
            {:else}
              <input
                id={`workflow-input-${input.name}`}
                type="text"
                class="h-8 w-full min-w-0 rounded-lg border border-input bg-transparent px-2.5 py-1 text-sm outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 dark:bg-input/30"
                value={typeof tab.runValues[input.name] === 'string'
                  ? tab.runValues[input.name]
                  : ''}
                oninput={(event) => tab.setRunValue(input.name, event.currentTarget.value)}
                data-testid={`workflow-run-input-${input.name}`}
              />
            {/if}
            {#if input.description !== ''}
              <p class="text-xs text-muted-foreground">{input.description}</p>
            {/if}
          </div>
        {/each}
        {#if tab.runError !== null}
          <p class="text-xs text-destructive" data-testid="workflow-run-error">{tab.runError}</p>
        {/if}
      </div>
    {/if}
    <DialogFooter>
      <Button
        variant="outline"
        onclick={() => tab.closeRunDialog()}
        data-testid="workflow-run-cancel"
      >
        {t('workflowsTab.runCancel')}
      </Button>
      <Button
        disabled={tab.running}
        onclick={() => void tab.submitRun()}
        data-testid="workflow-run-submit"
      >
        {t('workflowsTab.runSubmit')}
      </Button>
    </DialogFooter>
  </DialogContent>
</Dialog>

<Dialog
  bind:open={
    () => tab.saveAsOpen,
    (value) => {
      if (!value) tab.closeSaveAs();
    }
  }
>
  <DialogContent class="max-w-md" data-testid="workflow-save-as-dialog">
    <DialogHeader>
      <DialogTitle>{t('workflowsTab.saveAsTitle')}</DialogTitle>
    </DialogHeader>
    <div class="space-y-1.5">
      <label class="text-sm font-medium" for="workflow-save-as-id">
        {t('workflowsTab.saveAsLabel')}
      </label>
      <input
        id="workflow-save-as-id"
        type="text"
        class="h-8 w-full min-w-0 rounded-lg border border-input bg-transparent px-2.5 py-1 text-sm outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 dark:bg-input/30"
        value={tab.saveAsId}
        oninput={(event) => tab.setSaveAsId(event.currentTarget.value)}
        data-testid="workflow-save-as-input"
      />
      <p class="text-xs text-muted-foreground">{t('workflowsTab.saveAsHint')}</p>
      {#if tab.saveAsScriptsBlocked}
        <p
          class="text-xs break-words text-destructive"
          data-testid="workflow-save-as-scripts-blocked"
        >
          {t('workflowsTab.saveAsScriptsBlocked')}
        </p>
      {/if}
      {#if tab.saveAsError !== null}
        <p class="text-xs break-words text-destructive" data-testid="workflow-save-as-error">
          {tab.saveAsError}
        </p>
      {/if}
    </div>
    <DialogFooter>
      <Button
        variant="outline"
        disabled={tab.saving}
        onclick={() => tab.closeSaveAs()}
        data-testid="workflow-save-as-cancel"
      >
        {t('common.cancel')}
      </Button>
      <Button
        disabled={tab.saving || tab.saveAsScriptsBlocked}
        onclick={() => void tab.confirmSaveAs()}
        data-testid="workflow-save-as-confirm"
      >
        {t('workflowsTab.saveAsConfirm')}
      </Button>
    </DialogFooter>
  </DialogContent>
</Dialog>

<Dialog
  bind:open={
    () => tab.restoreTarget !== null,
    (value) => {
      if (!value) tab.cancelRestore();
    }
  }
>
  <DialogContent class="max-w-md" data-testid="workflow-restore-dialog">
    <DialogHeader>
      <DialogTitle>
        {t('workflowsTab.versionRestoreTitle', {
          commit: tab.restoreTarget === null ? '' : shortCommit(tab.restoreTarget.commit),
        })}
      </DialogTitle>
    </DialogHeader>
    <p class="text-sm text-muted-foreground" data-testid="workflow-restore-body">
      {t('workflowsTab.versionRestoreBody')}
    </p>
    <DialogFooter>
      <Button
        variant="outline"
        disabled={tab.restoring}
        onclick={() => tab.cancelRestore()}
        data-testid="workflow-restore-cancel"
      >
        {t('common.cancel')}
      </Button>
      <Button
        variant="destructive"
        disabled={tab.restoring}
        onclick={() => void tab.confirmRestore()}
        data-testid="workflow-restore-confirm"
      >
        {t('workflowsTab.versionRestoreConfirm')}
      </Button>
    </DialogFooter>
  </DialogContent>
</Dialog>

<Dialog
  bind:open={
    () => tab.deleteTarget !== null,
    (value) => {
      if (!value) tab.cancelDelete();
    }
  }
>
  <DialogContent class="max-w-md" data-testid="workflow-delete-dialog">
    <DialogHeader>
      <DialogTitle>
        {t('workflowsTab.deleteTitle', { name: tab.deleteTarget?.name ?? '' })}
      </DialogTitle>
    </DialogHeader>
    <p class="text-sm text-muted-foreground" data-testid="workflow-delete-body">
      {t('workflowsTab.deleteBody')}
    </p>
    <DialogFooter>
      <Button
        variant="outline"
        onclick={() => tab.cancelDelete()}
        data-testid="workflow-delete-cancel"
      >
        {t('common.cancel')}
      </Button>
      <Button
        variant="destructive"
        disabled={tab.deleting || tab.running}
        onclick={() => void tab.confirmDelete()}
        data-testid="workflow-delete-confirm"
      >
        {t('workflowsTab.deleteConfirm')}
      </Button>
    </DialogFooter>
  </DialogContent>
</Dialog>

<!-- 导入对话框：第二步（`importConflict`）在同一弹框内切换为覆盖确认，不叠第二层弹框。 -->
<Dialog bind:open={() => tab.importOpen, (value) => !value && tab.closeImport()}>
  <DialogContent class="max-w-md" data-testid="workflow-import-dialog">
    {#if tab.importConflict}
      <div data-testid="workflow-import-conflict-step">
        <DialogHeader>
          <DialogTitle>{t('workflowsTab.importConflictTitle')}</DialogTitle>
        </DialogHeader>
        <p class="text-sm text-muted-foreground" data-testid="workflow-import-conflict-body">
          {t('workflowsTab.importConflictBody')}
        </p>
        <DialogFooter>
          <Button
            variant="outline"
            disabled={tab.importing}
            onclick={() => tab.cancelImportConflict()}
            data-testid="workflow-import-conflict-cancel"
          >
            {t('common.cancel')}
          </Button>
          <Button
            variant="destructive"
            disabled={tab.importing}
            onclick={() => void tab.confirmImportOverwrite()}
            data-testid="workflow-import-conflict-confirm"
          >
            {t('workflowsTab.importOverwriteConfirm')}
          </Button>
        </DialogFooter>
      </div>
    {:else}
      <DialogHeader>
        <DialogTitle>{t('workflowsTab.importTitle')}</DialogTitle>
        <DialogDescription>{t('workflowsTab.importHint')}</DialogDescription>
      </DialogHeader>
      <div class="space-y-2">
        <div class="flex items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            disabled={!desktop || tab.importing}
            onclick={() => void tab.pickImportFile()}
            data-testid="workflow-import-pick"
          >
            {t('workflowsTab.importPickFile')}
          </Button>
          <span
            class="min-w-0 flex-1 truncate text-xs text-muted-foreground"
            title={tab.importPath}
            data-testid="workflow-import-path"
          >
            {tab.importPath || t('workflowsTab.importNoFilePicked')}
          </span>
        </div>
        <div class="space-y-1">
          <label class="text-sm font-medium" for="workflow-import-target-id">
            {t('workflowsTab.importTargetIdLabel')}
          </label>
          <input
            id="workflow-import-target-id"
            type="text"
            class="h-8 w-full min-w-0 rounded-lg border border-input bg-transparent px-2.5 py-1 text-sm outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 dark:bg-input/30"
            value={tab.importTargetId}
            oninput={(event) => tab.setImportTargetId(event.currentTarget.value)}
            data-testid="workflow-import-target-id"
          />
          <p class="text-xs text-muted-foreground">{t('workflowsTab.importTargetIdHint')}</p>
        </div>
        {#if tab.importError !== null}
          <p class="text-xs break-words text-destructive" data-testid="workflow-import-error">
            {tab.importError}
          </p>
        {/if}
      </div>
      <DialogFooter>
        <Button
          variant="outline"
          disabled={tab.importing}
          onclick={() => tab.closeImport()}
          data-testid="workflow-import-cancel"
        >
          {t('common.cancel')}
        </Button>
        <Button
          disabled={tab.importing || tab.importPath.trim().length === 0}
          onclick={() => void tab.confirmImport()}
          data-testid="workflow-import-confirm"
        >
          {#if tab.importing}
            <Loader2 class="size-3.5 animate-spin" aria-hidden="true" />
          {/if}
          {t('workflowsTab.importConfirm')}
        </Button>
      </DialogFooter>
    {/if}
  </DialogContent>
</Dialog>
