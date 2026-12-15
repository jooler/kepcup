<script lang="ts">
  import {
    Check,
    ChevronDown,
    ChevronRight,
    File,
    GitBranch,
    Loader2,
    RefreshCw,
  } from '@lucide/svelte';
  import { untrack } from 'svelte';
  import type { GitChangedFile, GitStatusResult } from '@kepcup/shared';
  import { errorText, t, type MessageKey } from '$lib/i18n';
  import { core } from '$lib/rpc/client.svelte';
  import { shell } from '$lib/stores/shell.svelte';
  import { narrowLayout } from '$lib/features/shell/narrow-layout.svelte';
  import { sidebarLayout } from '$lib/features/sidebar/sidebar-layout.svelte';
  import { gitDiff } from '$lib/stores/git-diff.svelte';
  import { gitStatusBadge, groupGitChanges, splitGitPath, uniqueChangedCount } from './git-tab';

  /**
   * Bot 详情「Git」tab（仅当对话绑定的工作目录是 git 仓库时显示，由 RightPanel
   * 探测）：VS Code 源代码管理视图的只读复刻——分支 / 领先落后、暂存的更改 /
   * 更改 / 合并更改分组、文件状态字母与路径；点条目在主区打开该文件的 diff
   * 详情页（同任务详情页的全屏查看方式）。数据走只读 `git.status`，tab 挂载期间
   * 定时刷新 + 窗口聚焦刷新，另给手动刷新按钮。
   */
  let {
    conversationId,
    testid = 'bot-git-tab',
    onAvailabilityChange = undefined,
  }: {
    conversationId: string;
    testid?: string;
    /** Workdir stopped / stopped being a git repo (or became one): keep RightPanel tab visibility in sync. */
    onAvailabilityChange?: (available: boolean) => void;
  } = $props();

  type GitGroupKey = 'conflicts' | 'staged' | 'changes';
  interface GitSection {
    kind: GitGroupKey;
    labelKey: MessageKey;
    items: GitChangedFile[];
  }

  let status = $state<GitStatusResult | null>(null);
  let loading = $state(true);
  let refreshing = $state(false);
  let loadError = $state<string | null>(null);
  let collapsed = $state<Record<GitGroupKey, boolean>>({
    conflicts: false,
    staged: false,
    changes: false,
  });
  /** Latest-wins request sequence (conversation switch / repeated refreshes). */
  let loadSeq = 0;
  let reportedAvailable: boolean | null = null;

  const repoStatus = $derived(status !== null && status.isRepo ? status : null);
  const branchLabel = $derived.by(() => {
    const current = repoStatus;
    if (current === null) return '—';
    if (current.detached) {
      const short = current.head !== null ? ` · ${current.head.slice(0, 7)}` : '';
      return `${t('gitTab.detachedHead')}${short}`;
    }
    return current.branch ?? t('gitTab.detachedHead');
  });
  const changedCount = $derived(repoStatus !== null ? uniqueChangedCount(repoStatus.files) : 0);
  const sections = $derived.by((): GitSection[] => {
    const current = repoStatus;
    if (current === null) return [];
    const groups = groupGitChanges(current.files);
    return [
      { kind: 'conflicts', labelKey: 'gitTab.conflicts', items: groups.conflicts },
      { kind: 'staged', labelKey: 'gitTab.staged', items: groups.staged },
      { kind: 'changes', labelKey: 'gitTab.changes', items: groups.changes },
    ];
  });

  $effect(() => {
    const id = conversationId;
    untrack(() => void load(id));
    // Poll while the tab is open; skip when the window/tab is hidden.
    const timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      void load(id);
    }, 4_000);
    const onFocus = (): void => void load(id);
    window.addEventListener('focus', onFocus);
    return () => {
      loadSeq += 1;
      clearInterval(timer);
      window.removeEventListener('focus', onFocus);
    };
  });

  function reportAvailable(value: boolean): void {
    if (reportedAvailable === value) return;
    reportedAvailable = value;
    onAvailabilityChange?.(value);
  }

  async function load(id: string): Promise<void> {
    const seq = ++loadSeq;
    const firstLoad = status === null;
    if (firstLoad) loading = true;
    else refreshing = true;
    try {
      const result = (await core.call('git.status', {
        conversationId: id,
      })) as GitStatusResult;
      if (seq !== loadSeq) return;
      loadError = null;
      if (result.isRepo) {
        status = result;
        reportAvailable(true);
      } else {
        status = null;
        reportAvailable(false);
      }
    } catch (error) {
      if (seq !== loadSeq) return;
      const code = (error as { code?: string } | undefined)?.code;
      loadError = errorText(code, t('gitTab.loadFailed'));
    } finally {
      if (seq === loadSeq) {
        loading = false;
        refreshing = false;
      }
    }
  }

  function toggleSection(kind: GitGroupKey): void {
    collapsed = { ...collapsed, [kind]: !collapsed[kind] };
  }

  function openEntry(entry: GitChangedFile, event: MouseEvent): void {
    // Same layer handoff as the tasks tab: a narrow full-screen overlay / wide
    // drawer would otherwise hide the main-area detail view behind it.
    if (sidebarLayout.panelAsOverlay) narrowLayout.closeBotDetail();
    else if (sidebarLayout.panelAsDrawer) shell.rightPanelCollapsed = true;
    const trigger = event.currentTarget instanceof HTMLElement ? event.currentTarget : null;
    gitDiff.open(
      {
        conversationId,
        path: entry.path,
        originalPath: entry.originalPath,
        status: entry.status,
        staged: entry.staged,
      },
      trigger,
    );
  }
</script>

<div class="flex min-h-0 flex-1 flex-col gap-3" data-testid={testid}>
  <!-- Branch bar（VS Code 源代码管理的分支行）：分支 / 游离 HEAD + 领先落后 + 刷新。 -->
  <div
    class="flex shrink-0 items-center gap-2 rounded-lg border bg-muted/30 px-2.5 py-2"
    data-testid={`${testid}-header`}
  >
    <GitBranch class="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
    <div class="min-w-0 flex-1">
      <p class="truncate text-xs font-medium" title={branchLabel} data-testid={`${testid}-branch`}>
        {branchLabel}
      </p>
      <p class="mt-0.5 flex items-center gap-2 text-[11px] text-muted-foreground">
        {#if repoStatus !== null && repoStatus.ahead > 0}
          <span
            title={t('gitTab.ahead', { count: repoStatus.ahead })}
            data-testid={`${testid}-ahead`}
          >
            ↑{repoStatus.ahead}
          </span>
        {/if}
        {#if repoStatus !== null && repoStatus.behind > 0}
          <span
            title={t('gitTab.behind', { count: repoStatus.behind })}
            data-testid={`${testid}-behind`}
          >
            ↓{repoStatus.behind}
          </span>
        {/if}
        {#if repoStatus !== null}
          <span data-testid={`${testid}-summary`}>
            {t('gitTab.changeCount', { count: changedCount })}
          </span>
        {/if}
      </p>
    </div>
    <button
      type="button"
      class="flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:cursor-default disabled:opacity-40"
      title={t('common.refresh')}
      aria-label={t('common.refresh')}
      disabled={loading || refreshing}
      onclick={() => void load(conversationId)}
      data-testid={`${testid}-refresh`}
    >
      <RefreshCw
        class="size-3.5 {refreshing || loading ? 'animate-spin' : ''}"
        aria-hidden="true"
      />
    </button>
  </div>

  {#if loading && status === null}
    <div
      class="flex items-center gap-2 py-6 text-sm text-muted-foreground"
      data-testid={`${testid}-loading`}
    >
      <Loader2 class="size-4 animate-spin" aria-hidden="true" />
      {t('gitTab.loading')}
    </div>
  {:else if loadError !== null && status === null}
    <div
      class="rounded-md border border-destructive/30 px-3 py-2 text-sm text-destructive"
      data-testid={`${testid}-error`}
    >
      {loadError}
    </div>
  {:else if repoStatus !== null && repoStatus.files.length === 0}
    <div
      class="flex flex-col items-center gap-2 rounded-lg border border-dashed px-4 py-8 text-center"
      data-testid={`${testid}-empty`}
    >
      <Check class="size-6 text-muted-foreground/60" aria-hidden="true" />
      <p class="max-w-64 text-sm text-muted-foreground">{t('gitTab.empty')}</p>
    </div>
  {:else if repoStatus !== null}
    {#if loadError !== null}
      <p class="text-xs text-destructive" data-testid={`${testid}-refresh-error`}>{loadError}</p>
    {/if}
    <div class="min-h-0 flex-1 space-y-2 overflow-y-auto pr-1" data-testid={`${testid}-groups`}>
      {#each sections as section (section.kind)}
        {#if section.items.length > 0}
          {@const isCollapsed = collapsed[section.kind]}
          <section data-testid={`${testid}-section-${section.kind}`}>
            <button
              type="button"
              class="flex w-full cursor-pointer items-center gap-1 rounded-md px-1 py-1 text-left text-[11px] font-medium text-muted-foreground transition-colors hover:bg-accent/50"
              aria-expanded={!isCollapsed}
              onclick={() => toggleSection(section.kind)}
              data-testid={`${testid}-toggle-${section.kind}`}
            >
              {#if isCollapsed}
                <ChevronRight class="size-3.5 shrink-0" aria-hidden="true" />
              {:else}
                <ChevronDown class="size-3.5 shrink-0" aria-hidden="true" />
              {/if}
              <span>{t(section.labelKey)}</span>
              <span
                class="ml-auto rounded-full bg-muted px-1.5 text-[10px] text-foreground/60 tabular-nums"
                data-testid={`${testid}-count-${section.kind}`}
              >
                {section.items.length}
              </span>
            </button>
            {#if !isCollapsed}
              <ul class="space-y-0.5">
                {#each section.items as entry, index (`${entry.path}:${entry.staged}:${index}`)}
                  {@const badge = gitStatusBadge(entry.status)}
                  {@const parts = splitGitPath(entry.path)}
                  <li>
                    <button
                      type="button"
                      class="group flex w-full cursor-pointer items-center gap-1.5 rounded-md px-2 py-1 text-left text-xs transition-colors hover:bg-accent/60"
                      title={entry.originalPath !== null
                        ? `${entry.originalPath} → ${entry.path}`
                        : entry.path}
                      onclick={(event) => openEntry(entry, event)}
                      data-testid={`${testid}-file-${section.kind}-${index}`}
                      data-path={entry.path}
                      data-status={entry.status}
                      data-staged={entry.staged ? 'true' : 'false'}
                    >
                      <File class="size-3.5 shrink-0 text-muted-foreground/70" aria-hidden="true" />
                      <span class="min-w-0 flex-1 truncate">
                        <span class="text-foreground/90">{parts.name}</span>
                        {#if parts.dir.length > 0}
                          <span class="ml-1 text-[11px] text-muted-foreground/70">{parts.dir}</span>
                        {/if}
                      </span>
                      <span
                        class="w-4 shrink-0 text-center font-mono text-[11px] font-semibold {badge.className}"
                        title={t(badge.labelKey)}
                        aria-label={t(badge.labelKey)}
                        data-testid={`${testid}-status-${section.kind}-${index}`}
                      >
                        {badge.letter}
                      </span>
                    </button>
                  </li>
                {/each}
              </ul>
            {/if}
          </section>
        {/if}
      {/each}
      {#if repoStatus.truncated}
        <p class="px-1 text-[11px] text-muted-foreground" data-testid={`${testid}-truncated`}>
          {t('gitTab.truncated', { count: repoStatus.files.length })}
        </p>
      {/if}
    </div>
    <p class="shrink-0 text-[11px] text-muted-foreground" data-testid={`${testid}-hint`}>
      {t('gitTab.hint')}
    </p>
  {/if}
</div>
