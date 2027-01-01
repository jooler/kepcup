<script lang="ts">
  /**
   * 右栏「产物 → 工作流」（D74，docs/design/74-bot-workflows.md §3.5.3）：
   * - 列表：`workflows.list` 卡片（名称 / 无效徽标 / 步骤数 · 参数数 · 更新时间 ·
   *   最近运行 / 描述），行内「运行」+「… → 删除」；点卡片进详情。
   * - 详情：`workflows.get` — 说明、输入参数、步骤（类型 / id / 摘要）、脚本清单、
   *   折叠的 workflow.md 原文；可运行（带参数表单）与查看无效原因。
   * - 运行：`workflows.run` 走任务体系（任务 tab 可见、可取消、占并发）；声明了
   *   inputs 时弹表单填值，布尔用勾选、数字校验为有限数。
   * - 删除：确认弹框后 `workflows.delete`（删定义与脚本，不可恢复）；运行进行中禁用删除。
   * P0 只读 + 运行 / 删除；编辑走 Bot（对话里说改工作流）或直接改文件。
   *
   * 状态与行为在 `bot-workflows-tab.svelte.ts`（BotWorkflowsTabController，node 可测）；
   * 本组件只做渲染。
   */
  import { Loader2, MoreHorizontal, Play, TriangleAlert, Workflow } from '@lucide/svelte';
  import type { WorkflowInputSummary, WorkflowsListItem } from '@kepcup/shared';
  import { t } from '$lib/i18n';
  import type { SourceId } from '$lib/rpc/connections.svelte';
  import { Button } from '$lib/components/ui/button';
  import * as DropdownMenu from '$lib/components/ui/dropdown-menu';
  import {
    Dialog,
    DialogContent,
    DialogFooter,
    DialogHeader,
    DialogTitle,
  } from '$lib/components/ui/dialog';
  import DetailHeader from './DetailHeader.svelte';
  import { BotWorkflowsTabController } from './bot-workflows-tab.svelte';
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
</script>

{#if tab.detailId === null}
  <div class="flex min-h-0 flex-1 flex-col gap-3" data-testid={testid}>
    <DetailHeader title={t('rightPanel.artifactWorkflows')} {onBack} testid="artifact-back-home" />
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
      <div class="min-h-0 flex-1 space-y-2 overflow-y-auto pr-1" data-testid={`${testid}-list`}>
        {#each tab.workflows as entry (entry.workflowId)}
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
                  · {t('workflowsTab.lastRun', {
                    status: runStatusText(entry.lastRun.status),
                  })}{/if}
              </p>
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
  </div>
{:else}
  <div class="flex min-h-0 flex-1 flex-col gap-3" data-testid="workflow-detail">
    <DetailHeader
      title={tab.detail?.name ?? tab.detailId}
      onBack={() => tab.backToList()}
      breadcrumb={[
        { label: t('rightPanel.tabArtifacts'), onJump: onBack },
        { label: t('rightPanel.artifactWorkflows'), onJump: () => tab.backToList() },
        { label: tab.detail?.name ?? tab.detailId },
      ]}
      testid="workflow-detail-back"
    />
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
          </div>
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
                    <span class="rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">
                      {input.type}
                    </span>
                    <span class="rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">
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
      </div>
    {/if}
  </div>
{/if}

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
