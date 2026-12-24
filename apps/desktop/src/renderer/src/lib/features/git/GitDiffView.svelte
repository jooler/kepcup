<script lang="ts">
  import { IS_MAC_DESKTOP } from '$lib/features/web-shell/endpoint';
  import { ArrowLeft, Loader2, RefreshCw } from '@lucide/svelte';
  import type { GitDiffResult } from '@kepcup/shared';
  import { errorText, t } from '$lib/i18n';
  import { connections } from '$lib/rpc/connections.svelte';
  import { narrowLayout } from '$lib/features/shell/narrow-layout.svelte';
  import { registerEscapeLayer, ESCAPE_PRIORITY } from '$lib/features/shell/escape-layers';
  import { Button } from '$lib/components/ui/button';
  import { gitDiff, type GitDiffTarget } from '$lib/stores/git-diff.svelte';
  import {
    gitDiffScopeLabelKey,
    gitStatusBadge,
    splitGitPath,
  } from '$lib/features/right-panel/git-tab';
  import GitDiffContent from './GitDiffContent.svelte';

  /**
   * Git diff detail page: clicked from a Git tab row and rendered in the main
   * conversation area (same full-area view pattern as TaskRunView — on narrow
   * screens it fills the detail layer, on wide screens the right panel stays
   * visible). Back / Esc returns to the previous main view and restores focus.
   */
  let { target }: { target: GitDiffTarget } = $props();

  let result = $state<GitDiffResult | null>(null);
  let loading = $state(true);
  let loadError = $state<string | null>(null);
  let backButton = $state<HTMLElement | null>(null);
  let loadSeq = 0;

  const narrow = $derived(narrowLayout.narrow);
  const isMac = IS_MAC_DESKTOP;
  const parts = $derived(splitGitPath(target.path));
  const badge = $derived(gitStatusBadge(target.status));
  const scopeLabel = $derived(
    target.kind === 'commit'
      ? t('gitTab.commitScope', { hash: target.shortHash })
      : t(gitDiffScopeLabelKey(target)),
  );

  $effect(() => {
    const current = target;
    void load(current);
    return () => {
      loadSeq += 1;
    };
  });

  // Keep behavior aligned with the task page: focus the back button on open,
  // and let Esc return unless a nested layer already consumed it.
  $effect(() => {
    queueMicrotask(() => backButton?.focus({ preventScroll: true }));
  });

  $effect(() =>
    registerEscapeLayer({
      priority: ESCAPE_PRIORITY.overlay,
      onEscape: () => {
        gitDiff.close({ restoreFocus: true });
      },
    }),
  );

  async function load(current: GitDiffTarget): Promise<void> {
    const seq = ++loadSeq;
    loading = true;
    loadError = null;
    try {
      const data = (await connections.get(current.source).call(
        current.kind === 'commit' ? 'git.commitDiff' : 'git.diff',
        current.kind === 'commit'
          ? {
              conversationId: current.conversationId,
              commit: current.commit,
              parent: current.parent,
              path: current.path,
              ...(current.originalPath !== null ? { originalPath: current.originalPath } : {}),
            }
          : {
              conversationId: current.conversationId,
              path: current.path,
              staged: current.staged,
              ...(current.originalPath !== null ? { originalPath: current.originalPath } : {}),
            },
      )) as GitDiffResult;
      if (seq !== loadSeq) return;
      result = data;
    } catch (error) {
      if (seq !== loadSeq) return;
      const code = (error as { code?: string } | undefined)?.code;
      loadError = errorText(code, t('gitTab.diffFailed'));
    } finally {
      if (seq === loadSeq) loading = false;
    }
  }
</script>

<div
  class="relative flex min-h-0 flex-1 flex-col bg-background"
  data-testid="git-diff-view"
  data-path={target.path}
  data-kind={target.kind}
  data-staged={target.kind === 'status' ? (target.staged ? 'true' : 'false') : undefined}
>
  <header
    class="app-drag flex shrink-0 items-start gap-2 border-b px-3 py-2.5 {narrow && isMac
      ? 'pl-20'
      : ''}"
  >
    <Button
      bind:ref={backButton}
      variant="ghost"
      size="icon"
      class="app-no-drag mt-0.5 size-8 shrink-0 rounded-full text-muted-foreground hover:text-foreground"
      onclick={() => gitDiff.close({ restoreFocus: true })}
      aria-label={t('gitTab.back')}
      title={t('gitTab.back')}
      data-testid="git-diff-back"
    >
      <ArrowLeft class="size-4" aria-hidden="true" />
    </Button>

    <div class="min-w-0 flex-1">
      <div class="flex min-w-0 items-center gap-2">
        <h2 class="min-w-0 truncate text-sm font-medium" data-testid="git-diff-title">
          {parts.name}
        </h2>
        <span
          class="shrink-0 font-mono text-xs font-semibold {badge.className}"
          title={t(badge.labelKey)}
          aria-label={t(badge.labelKey)}
          data-testid="git-diff-status"
        >
          {badge.letter}
        </span>
        <span
          class="shrink-0 rounded-full border px-2 py-0.5 text-[11px] text-muted-foreground"
          data-testid="git-diff-scope"
        >
          {scopeLabel}
        </span>
      </div>
      <p
        class="mt-0.5 truncate font-mono text-[11px] text-muted-foreground"
        title={target.originalPath !== null
          ? `${target.originalPath} → ${target.path}`
          : target.path}
        data-testid="git-diff-path"
      >
        {#if target.originalPath !== null}
          {target.originalPath} → {target.path}
        {:else}
          {target.path}
        {/if}
      </p>
    </div>
  </header>

  <div class="flex min-h-0 flex-1 flex-col overflow-hidden" data-testid="git-diff-body">
    {#if loading}
      <div
        class="flex flex-1 items-center justify-center gap-2 text-sm text-muted-foreground"
        data-testid="git-diff-loading"
      >
        <Loader2 class="size-4 animate-spin" aria-hidden="true" />
        {t('gitTab.diffLoading')}
      </div>
    {:else if loadError !== null}
      <div
        class="flex flex-1 flex-col items-center justify-center gap-3 px-6 text-center"
        data-testid="git-diff-error"
      >
        <p class="text-sm text-destructive">{loadError}</p>
        <Button
          variant="outline"
          size="sm"
          class="gap-1"
          onclick={() => void load(target)}
          data-testid="git-diff-retry"
        >
          <RefreshCw class="size-3.5" aria-hidden="true" />
          {t('common.refresh')}
        </Button>
      </div>
    {:else if result !== null && result.binary}
      <div
        class="flex flex-1 items-center justify-center px-6 text-sm text-muted-foreground"
        data-testid="git-diff-binary"
      >
        {t('gitTab.diffBinary')}
      </div>
    {:else if result !== null && result.diffText.trim().length === 0}
      <div
        class="flex flex-1 items-center justify-center px-6 text-sm text-muted-foreground"
        data-testid="git-diff-empty"
      >
        {t('gitTab.diffEmpty')}
      </div>
    {:else if result !== null}
      {#if result.truncated}
        <p
          class="shrink-0 border-b bg-amber-500/10 px-3 py-1 text-xs text-amber-700 dark:text-amber-400"
          data-testid="git-diff-truncated"
        >
          {t('gitTab.diffTruncated')}
        </p>
      {/if}
      <div class="min-h-0 flex-1">
        <GitDiffContent diffText={result.diffText} />
      </div>
    {/if}
  </div>
</div>
