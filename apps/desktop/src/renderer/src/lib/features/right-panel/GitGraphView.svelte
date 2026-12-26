<script lang="ts">
  import {
    Check,
    ChevronDown,
    ChevronRight,
    Cloud,
    Copy,
    Ellipsis,
    GitBranch,
    Loader2,
    RefreshCw,
    Tag,
    Target,
  } from '@lucide/svelte';
  import { untrack } from 'svelte';
  import { SvelteSet } from 'svelte/reactivity';
  import type { GitCommit, GitCommitFile, GitLogFilter, GitLogResult } from '@kepcup/shared';
  import { GIT_LOG_MAX_SKIP } from '@kepcup/shared';
  import { errorText, t, type MessageKey } from '$lib/i18n';
  import { connections, type SourceId } from '$lib/rpc/connections.svelte';
  import { toast } from 'svelte-sonner';
  import * as DropdownMenu from '$lib/components/ui/dropdown-menu';
  import GitFileRow from './GitFileRow.svelte';
  import {
    appendUniqueCommits,
    buildGitGraphRows,
    gitGraphLaneX,
    graphColorVar,
    graphRowContinuationLanes,
    GIT_GRAPH_LANE_WIDTH,
    type GitGraphRow,
  } from './git-graph';

  const PAGE_SIZE = 50;

  let {
    conversationId,
    source,
    head = null,
    reloadKey = 0,
    testid = 'bot-git-graph',
    collapsed = $bindable(false),
    onOpenCommitFile,
  }: {
    conversationId: string;
    source: SourceId;
    head?: string | null;
    /** Bumped by the parent after a local commit so the first page reloads. */
    reloadKey?: number;
    testid?: string;
    /** Bound by BotGitTab so the graph container can shrink to its title bar. */
    collapsed?: boolean;
    onOpenCommitFile: (payload: {
      commit: GitCommit;
      file: GitCommitFile;
      parent: string | null;
    }) => void;
  } = $props();

  let filter = $state<GitLogFilter>('auto');
  let commits = $state<GitCommit[]>([]);
  let hasMore = $state(false);
  let truncated = $state(false);
  let nextSkip = $state(0);
  let logHead = $state<string | null>(null);
  let currentRef = $state<string | null>(null);
  let loading = $state(true);
  let loadingMore = $state(false);
  let loadedOnce = $state(false);
  let loadError = $state<string | null>(null);
  let loadSeq = 0;
  let loadedSourceKey = '';

  const expanded = new SvelteSet<string>();
  let commitFiles = $state<Record<string, GitCommitFile[]>>({});
  let commitFilesTruncated = $state<Record<string, boolean>>({});
  let loadingFiles = $state<Record<string, boolean>>({});
  let filesError = $state<Record<string, string | null>>({});
  let scrollEl = $state<HTMLDivElement | null>(null);
  let copiedFlash = $state<string | null>(null);
  let locatedFlash = $state<string | null>(null);

  const effectiveHead = $derived(logHead ?? head ?? null);
  const rows = $derived(buildGitGraphRows(commits, { head: effectiveHead }));
  const limitReached = $derived(nextSkip >= GIT_LOG_MAX_SKIP && (hasMore || commits.length > 0));
  let lastSourceKey = '';

  function sourceKeyOf(id: string, selectedFilter: GitLogFilter): string {
    return `${source}:${id}:${selectedFilter}`;
  }

  $effect(() => {
    const id = conversationId;
    const sourceId = source;
    const selectedFilter = filter;
    const nextReload = reloadKey;
    void nextReload;
    const sourceKey = `${sourceId}:${id}:${selectedFilter}`;
    if (sourceKey !== lastSourceKey) {
      lastSourceKey = sourceKey;
      expanded.clear();
      commitFiles = {};
      commitFilesTruncated = {};
      loadingFiles = {};
      filesError = {};
      // Clear data belonging to the previous filter/source immediately so a
      // failed load never displays old commits under the new filter or mixes
      // pages from two different filters.
      commits = [];
      hasMore = false;
      truncated = false;
      nextSkip = 0;
      logHead = null;
      currentRef = null;
      loadedOnce = false;
      loadedSourceKey = '';
      loadError = null;
    }
    untrack(() => void loadFirst(id, selectedFilter));
  });

  function errorMessageOf(error: unknown, fallbackKey: MessageKey): string {
    const code = (error as { code?: string } | undefined)?.code;
    return errorText(code, t(fallbackKey));
  }

  async function loadFirst(id: string, selectedFilter: GitLogFilter): Promise<void> {
    const seq = ++loadSeq;
    const expectedSourceKey = sourceKeyOf(id, selectedFilter);
    loading = true;
    loadingMore = false;
    loadError = null;
    try {
      const result = (await connections.get(source).call('git.log', {
        conversationId: id,
        limit: PAGE_SIZE,
        skip: 0,
        filter: selectedFilter,
      })) as GitLogResult;
      if (seq !== loadSeq) return;
      commits = result.commits;
      hasMore = result.hasMore && !result.truncated && result.commits.length < GIT_LOG_MAX_SKIP;
      truncated = result.truncated;
      nextSkip = result.commits.length;
      logHead = result.head;
      currentRef = result.currentRef;
      loadedSourceKey = expectedSourceKey;
      loadedOnce = true;
    } catch (error) {
      if (seq !== loadSeq) return;
      loadedSourceKey = expectedSourceKey;
      loadError = errorMessageOf(error, 'gitTab.graphLoadFailed');
    } finally {
      if (seq === loadSeq) loading = false;
    }
  }

  async function refresh(): Promise<void> {
    await loadFirst(conversationId, filter);
  }

  async function loadMore(): Promise<void> {
    if (loading || loadingMore || !hasMore) return;
    const id = conversationId;
    const selectedFilter = filter;
    if (loadedSourceKey !== sourceKeyOf(id, selectedFilter)) return;
    if (nextSkip >= GIT_LOG_MAX_SKIP) {
      hasMore = false;
      return;
    }
    const seq = loadSeq;
    loadingMore = true;
    try {
      const result = (await connections.get(source).call('git.log', {
        conversationId: id,
        limit: PAGE_SIZE,
        skip: nextSkip,
        filter: selectedFilter,
      })) as GitLogResult;
      if (seq !== loadSeq) return;
      nextSkip += result.commits.length;
      // History may gain commits between pages; dedupe by hash so keyed each
      // never sees duplicate keys and older rows keep their positions.
      const merged = appendUniqueCommits(commits, result.commits);
      if (merged.length > commits.length) commits = merged;
      truncated = truncated || result.truncated;
      hasMore =
        result.hasMore &&
        !result.truncated &&
        result.commits.length > 0 &&
        nextSkip < GIT_LOG_MAX_SKIP;
      logHead = result.head;
      currentRef = result.currentRef;
    } catch (error) {
      if (seq !== loadSeq) return;
      toast.error(errorMessageOf(error, 'gitTab.graphLoadFailed'));
    } finally {
      if (seq === loadSeq) loadingMore = false;
    }
  }

  function onScroll(): void {
    const element = scrollEl;
    if (element === null || !hasMore || loading || loadingMore) return;
    if (element.scrollTop + element.clientHeight >= element.scrollHeight - 80) {
      void loadMore();
    }
  }

  function toggleRow(row: GitGraphRow): void {
    const hash = row.commit.hash;
    if (expanded.has(hash)) {
      expanded.delete(hash);
      return;
    }
    expanded.add(hash);
    if (commitFiles[hash] === undefined && loadingFiles[hash] !== true) {
      void loadFiles(row.commit);
    }
  }

  async function loadFiles(commit: GitCommit): Promise<void> {
    const hash = commit.hash;
    loadingFiles = { ...loadingFiles, [hash]: true };
    filesError = { ...filesError, [hash]: null };
    try {
      const result = (await connections.get(source).call('git.commitFiles', {
        conversationId,
        commit: hash,
        parent: commit.parents[0] ?? null,
      })) as { files: GitCommitFile[]; truncated: boolean };
      commitFiles = { ...commitFiles, [hash]: result.files };
      commitFilesTruncated = { ...commitFilesTruncated, [hash]: result.truncated };
    } catch (error) {
      filesError = {
        ...filesError,
        [hash]: errorMessageOf(error, 'gitTab.graphFilesFailed'),
      };
    } finally {
      loadingFiles = { ...loadingFiles, [hash]: false };
    }
  }

  async function copyText(text: string, label: string, flashKey: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      copiedFlash = flashKey;
      setTimeout(() => {
        if (copiedFlash === flashKey) copiedFlash = null;
      }, 1200);
      toast.success(label);
    } catch {
      toast.error(t('gitTab.graphCopyFailed'));
    }
  }

  function locateHead(): void {
    const targetHash = effectiveHead;
    const host = scrollEl;
    if (targetHash === null || host === null) return;
    const target = host.querySelector<HTMLElement>(`[data-commit-hash="${targetHash}"]`);
    if (target === null) {
      toast.info(t('gitTab.graphHeadNotFound'));
      return;
    }
    target.scrollIntoView({ block: 'nearest' });
    locatedFlash = targetHash;
    setTimeout(() => {
      if (locatedFlash === targetHash) locatedFlash = null;
    }, 1400);
  }

  function refIcon(ref: GitGraphRow['refs'][number]): typeof GitBranch {
    if (ref.kind === 'remote') return Cloud;
    if (ref.kind === 'tag') return Tag;
    return ref.isCurrent ? Target : GitBranch;
  }

  function refTitle(ref: GitGraphRow['refs'][number]): string {
    if (ref.kind === 'remote') return t('gitTab.refRemote', { name: ref.name });
    if (ref.kind === 'tag') return t('gitTab.refTag', { name: ref.name });
    return ref.isCurrent
      ? t('gitTab.refCurrentBranch', { name: ref.name })
      : t('gitTab.refLocalBranch', { name: ref.name });
  }

  function whenText(ms: number): string {
    return new Date(ms).toLocaleString();
  }

  function rowTitle(commit: GitCommit): string {
    return `${commit.message || commit.subject}\n${commit.authorName} · ${whenText(commit.authoredAt)}`;
  }

  function toggleCollapsed(): void {
    collapsed = !collapsed;
  }

  function chooseFilter(next: GitLogFilter): void {
    if (filter !== next) filter = next;
  }

  function copyHash(hash: string | null): void {
    if (hash === null) return;
    void copyText(hash, t('gitTab.graphCopied'), hash);
  }

  function nodeX(row: GitGraphRow): number {
    return row.nodeLane * GIT_GRAPH_LANE_WIDTH + GIT_GRAPH_LANE_WIDTH / 2;
  }
</script>

<div class="flex min-h-0 flex-1 flex-col overflow-hidden" data-testid={testid}>
  <!-- Graph view title bar (VS Code Source Control Graph): branch filter,
       locate current commit, refresh, overflow menu. -->
  <div
    class="flex h-8 shrink-0 items-center gap-0.5 border-b bg-background pr-1.5 pl-1"
    data-testid={`${testid}-header`}
  >
    <!-- Collapse title matches the Changes resource-group headers: same 20px
         chevron slot, colour, typography and left inset. -->
    <button
      type="button"
      class="flex min-w-0 flex-1 cursor-pointer items-center gap-0.5 text-left text-xs font-semibold text-foreground/90"
      aria-expanded={!collapsed}
      onclick={toggleCollapsed}
      data-testid={`${testid}-toggle`}
    >
      <span class="flex size-5 shrink-0 items-center justify-center text-muted-foreground">
        {#if collapsed}
          <ChevronRight class="size-3.5" aria-hidden="true" />
        {:else}
          <ChevronDown class="size-3.5" aria-hidden="true" />
        {/if}
      </span>
      <span class="truncate">{t('gitTab.graph')}</span>
    </button>

    <div class="flex shrink-0 items-center gap-0.5">
      <DropdownMenu.Root>
        <DropdownMenu.Trigger
          class="inline-flex h-6 cursor-pointer items-center gap-1 rounded-[4px] px-1.5 text-[11px] text-foreground/80 hover:bg-accent"
          title={t('gitTab.graphFilter')}
          aria-label={t('gitTab.graphFilter')}
          data-testid={`${testid}-filter`}
        >
          <GitBranch class="size-3.5" aria-hidden="true" />
          <span>{filter === 'auto' ? t('gitTab.graphAuto') : t('gitTab.graphAll')}</span>
          <ChevronDown class="size-3" aria-hidden="true" />
        </DropdownMenu.Trigger>
        <DropdownMenu.Content class="min-w-44" align="end">
          <DropdownMenu.Item
            onSelect={() => chooseFilter('auto')}
            data-testid={`${testid}-filter-auto`}
          >
            <Check
              class="size-3.5 {filter === 'auto' ? 'opacity-100' : 'opacity-0'}"
              aria-hidden="true"
            />
            {t('gitTab.graphAuto')}
          </DropdownMenu.Item>
          <DropdownMenu.Item
            onSelect={() => chooseFilter('all')}
            data-testid={`${testid}-filter-all`}
          >
            <Check
              class="size-3.5 {filter === 'all' ? 'opacity-100' : 'opacity-0'}"
              aria-hidden="true"
            />
            {t('gitTab.graphAll')}
          </DropdownMenu.Item>
        </DropdownMenu.Content>
      </DropdownMenu.Root>

      <button
        type="button"
        class="flex size-6 cursor-pointer items-center justify-center rounded-[4px] text-muted-foreground hover:bg-accent hover:text-foreground disabled:cursor-default disabled:opacity-40"
        title={t('gitTab.graphLocate')}
        aria-label={t('gitTab.graphLocate')}
        disabled={effectiveHead === null}
        onclick={locateHead}
        data-testid={`${testid}-locate`}
      >
        <Target class="size-3.5" aria-hidden="true" />
      </button>

      <button
        type="button"
        class="flex size-6 cursor-pointer items-center justify-center rounded-[4px] text-muted-foreground hover:bg-accent hover:text-foreground disabled:cursor-default disabled:opacity-40"
        title={t('common.refresh')}
        aria-label={t('common.refresh')}
        disabled={loading}
        onclick={() => void refresh()}
        data-testid={`${testid}-refresh`}
      >
        <RefreshCw class="size-3.5 {loading ? 'animate-spin' : ''}" aria-hidden="true" />
      </button>

      <DropdownMenu.Root>
        <DropdownMenu.Trigger
          class="flex size-6 cursor-pointer items-center justify-center rounded-[4px] text-muted-foreground hover:bg-accent hover:text-foreground"
          title={t('gitTab.graphMore')}
          aria-label={t('gitTab.graphMore')}
          data-testid={`${testid}-more`}
        >
          <Ellipsis class="size-3.5" aria-hidden="true" />
        </DropdownMenu.Trigger>
        <DropdownMenu.Content class="min-w-44" align="end">
          <DropdownMenu.Item
            disabled={effectiveHead === null}
            onSelect={() => copyHash(effectiveHead)}
            data-testid={`${testid}-copy-head`}
          >
            <Copy class="size-3.5" aria-hidden="true" />
            {t('gitTab.graphCopyHead')}
          </DropdownMenu.Item>
          <DropdownMenu.Item
            disabled={currentRef === null}
            onSelect={() => {
              if (currentRef !== null) {
                void copyText(currentRef, t('gitTab.graphCopied'), currentRef);
              }
            }}
            data-testid={`${testid}-copy-branch`}
          >
            <Copy class="size-3.5" aria-hidden="true" />
            {t('gitTab.graphCopyBranch')}
          </DropdownMenu.Item>
        </DropdownMenu.Content>
      </DropdownMenu.Root>
    </div>
  </div>

  {#if !collapsed}
    <div
      bind:this={scrollEl}
      class="min-h-0 flex-1 overflow-y-auto"
      onscroll={onScroll}
      data-testid={`${testid}-body`}
    >
      {#if loading && !loadedOnce && commits.length === 0}
        <div
          class="flex items-center gap-2 px-3 py-3 text-xs text-muted-foreground"
          data-testid={`${testid}-loading`}
        >
          <Loader2 class="size-3.5 animate-spin" aria-hidden="true" />
          {t('gitTab.graphLoading')}
        </div>
      {:else if loadError !== null && commits.length === 0}
        <div class="px-3 py-3 text-xs text-destructive" data-testid={`${testid}-error`}>
          {loadError}
        </div>
      {:else if commits.length === 0}
        <p class="px-3 py-3 text-xs text-muted-foreground" data-testid={`${testid}-empty`}>
          {t('gitTab.graphEmpty')}
        </p>
      {:else}
        {#if loadError !== null}
          <p class="px-3 py-1 text-[11px] text-destructive" data-testid={`${testid}-refresh-error`}>
            {loadError}
          </p>
        {/if}
        <div role="region" aria-label={t('gitTab.graphAria')} data-testid={`${testid}-list`}>
          {#each rows as row, rowIndex (row.commit.hash)}
            {@const { commit } = row}
            {@const nodeCx = nodeX(row)}
            {@const nodeColor = graphColorVar(row.nodeColor)}
            {@const isExpanded = expanded.has(commit.hash)}
            {@const continuationLanes = graphRowContinuationLanes(rows, rowIndex)}
            <div
              class="flex flex-col"
              data-testid={`${testid}-commit-${commit.hash}`}
              data-commit-hash={commit.hash}
            >
              <div
                class="group flex h-[22px] w-full items-center overflow-hidden pr-1 text-[13px] leading-[22px] focus-within:bg-accent/70 hover:bg-accent/70 {locatedFlash ===
                commit.hash
                  ? 'bg-accent/70'
                  : ''}"
              >
                <button
                  type="button"
                  aria-expanded={isExpanded}
                  title={rowTitle(commit)}
                  aria-label={`${commit.subject}, ${commit.authorName}`}
                  class="flex min-w-0 flex-1 cursor-pointer items-center overflow-hidden text-left outline-none focus-visible:bg-accent/70"
                  onclick={() => toggleRow(row)}
                >
                  <svg
                    width={row.laneCount * GIT_GRAPH_LANE_WIDTH}
                    height="22"
                    viewBox={`0 0 ${String(row.laneCount * GIT_GRAPH_LANE_WIDTH)} 22`}
                    class="shrink-0"
                    aria-hidden="true"
                  >
                    {#each row.paths as path, pathIndex (pathIndex)}
                      <path
                        d={path.d}
                        fill="none"
                        stroke={graphColorVar(path.color)}
                        stroke-width="1.4"
                        stroke-linecap="round"
                      />
                    {/each}
                    {#if row.isHead}
                      <circle
                        cx={nodeCx}
                        cy="11"
                        r="5.2"
                        fill="var(--background)"
                        stroke={nodeColor}
                        stroke-width="1.8"
                      />
                      <circle cx={nodeCx} cy="11" r="2" fill={nodeColor} />
                    {:else if row.isMerge}
                      <circle
                        cx={nodeCx}
                        cy="11"
                        r="4.6"
                        fill="var(--background)"
                        stroke={nodeColor}
                        stroke-width="1.6"
                      />
                      <circle
                        cx={nodeCx}
                        cy="11"
                        r="2.1"
                        fill="var(--background)"
                        stroke={nodeColor}
                        stroke-width="1.4"
                      />
                    {:else}
                      <circle
                        cx={nodeCx}
                        cy="11"
                        r="4"
                        fill={nodeColor}
                        stroke="var(--background)"
                        stroke-width="1.5"
                      />
                    {/if}
                  </svg>

                  <span
                    class="min-w-0 flex-1 truncate pl-1 text-foreground/90 {row.isHead
                      ? 'font-semibold'
                      : ''}"
                  >
                    {commit.subject || commit.shortHash}
                  </span>

                  {#if row.refs.length > 0}
                    <span class="flex max-w-[46%] shrink-0 items-center gap-1 overflow-hidden pl-1">
                      {#each row.refs.slice(0, 2) as ref (`${ref.kind}:${ref.name}`)}
                        {@const RefIcon = refIcon(ref)}
                        <span
                          class="git-ref-pill"
                          style={`--ref-color: ${graphColorVar(ref.color)}`}
                          title={refTitle(ref)}
                          data-testid={`${testid}-ref-${ref.kind}${
                            ref.isCurrent ? '-current' : ''
                          }`}
                        >
                          <RefIcon class="size-3 shrink-0" aria-hidden="true" />
                          <span class="truncate">{ref.name}</span>
                        </span>
                      {/each}
                      {#if row.refs.length > 2}
                        <span
                          class="git-ref-pill"
                          style={`--ref-color: ${nodeColor}`}
                          title={row.refs
                            .slice(2)
                            .map((ref) => ref.name)
                            .join(', ')}
                        >
                          +{row.refs.length - 2}
                        </span>
                      {/if}
                    </span>
                  {/if}
                </button>

                <button
                  type="button"
                  class="ml-1 flex size-[18px] shrink-0 cursor-pointer items-center justify-center rounded-[3px] text-muted-foreground opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 hover:bg-accent hover:text-foreground focus:opacity-100"
                  title={t('gitTab.graphCopyHash')}
                  aria-label={t('gitTab.graphCopyHash')}
                  data-testid={`${testid}-copy-${commit.shortHash}`}
                  onclick={(event) => {
                    event.stopPropagation();
                    copyHash(commit.hash);
                  }}
                >
                  {#if copiedFlash === commit.hash}
                    <Check class="size-3" aria-hidden="true" />
                  {:else}
                    <Copy class="size-3" aria-hidden="true" />
                  {/if}
                </button>
              </div>

              {#if isExpanded}
                <!-- Expanded files hang off the commit row while the graph
                     lanes keep running down the left gutter to the next row. -->
                <div class="flex bg-muted/10" data-testid={`${testid}-files-${commit.hash}`}>
                  <div
                    class="relative shrink-0"
                    style={`width: ${String(row.laneCount * GIT_GRAPH_LANE_WIDTH)}px;`}
                    aria-hidden="true"
                    data-testid={`${testid}-files-gutter-${commit.hash}`}
                  >
                    {#each continuationLanes as lane (`${lane.lane}:${lane.color}`)}
                      <span
                        class="absolute top-0 bottom-0 w-[1.4px] rounded-full"
                        style={`left: ${String(gitGraphLaneX(lane.lane) - 0.7)}px; background-color: ${graphColorVar(lane.color)};`}
                        data-testid={`${testid}-files-lane-${commit.hash}-${lane.lane}`}
                      ></span>
                    {/each}
                  </div>
                  <div class="min-w-0 flex-1">
                    {#if loadingFiles[commit.hash] === true && commitFiles[commit.hash] === undefined}
                      <div
                        class="flex h-[22px] items-center gap-1.5 px-2 text-[11px] text-muted-foreground"
                      >
                        <Loader2 class="size-3 animate-spin" aria-hidden="true" />
                        {t('gitTab.graphFilesLoading')}
                      </div>
                    {:else if filesError[commit.hash] !== null && filesError[commit.hash] !== undefined}
                      <button
                        type="button"
                        class="flex h-[22px] w-full cursor-pointer items-center px-2 text-left text-[11px] text-destructive hover:underline"
                        onclick={() => void loadFiles(commit)}
                        title={t('common.refresh')}
                      >
                        {filesError[commit.hash] ?? t('gitTab.graphFilesFailed')}
                      </button>
                    {:else if commitFiles[commit.hash] !== undefined}
                      {#if commitFiles[commit.hash]!.length === 0}
                        <p
                          class="flex h-[22px] items-center px-2 text-[11px] text-muted-foreground"
                        >
                          {t('gitTab.graphFilesEmpty')}
                        </p>
                      {:else}
                        <div role="list">
                          {#each commitFiles[commit.hash]! as file, fileIndex (file.path)}
                            <GitFileRow
                              path={file.path}
                              originalPath={file.originalPath}
                              status={file.status}
                              onOpen={() =>
                                onOpenCommitFile({
                                  commit,
                                  file,
                                  parent: commit.parents[0] ?? null,
                                })}
                              testid={`${testid}-file-${commit.shortHash}-${fileIndex}`}
                            />
                          {/each}
                        </div>
                        {#if commitFilesTruncated[commit.hash] === true}
                          <p class="px-2 py-1 text-[11px] text-muted-foreground">
                            {t('gitTab.truncated', { count: commitFiles[commit.hash]!.length })}
                          </p>
                        {/if}
                      {/if}
                    {/if}
                  </div>
                </div>
              {/if}
            </div>
          {/each}
        </div>

        {#if hasMore}
          <div class="flex justify-center px-3 py-2">
            <button
              type="button"
              class="inline-flex h-6 cursor-pointer items-center gap-1.5 rounded-[4px] px-2 text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground disabled:cursor-default disabled:opacity-60"
              disabled={loadingMore}
              onclick={() => void loadMore()}
              data-testid={`${testid}-load-more`}
            >
              {#if loadingMore}
                <Loader2 class="size-3 animate-spin" aria-hidden="true" />
                {t('gitTab.graphLoadingMore')}
              {:else}
                {t('gitTab.graphLoadMore')}
              {/if}
            </button>
          </div>
        {/if}
        {#if truncated || limitReached}
          <p
            class="px-3 py-1 text-[11px] text-muted-foreground"
            data-testid={`${testid}-truncated`}
          >
            {truncated ? t('gitTab.graphTruncated') : t('gitTab.graphLimitReached')}
          </p>
        {/if}
      {/if}
    </div>
  {/if}
</div>
