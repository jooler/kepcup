<script lang="ts">
  import {
    ArrowUp,
    Check,
    ChevronDown,
    ChevronRight,
    Folder,
    FolderOpen,
    Loader2,
    Lock,
    Minus,
    Plus,
    RefreshCw,
    Undo2,
    X,
  } from '@lucide/svelte';
  import { tick, untrack } from 'svelte';
  import { SvelteSet } from 'svelte/reactivity';
  import type { GitChangedFile, GitRemotesResult, GitStatusResult } from '@kepcup/shared';
  import { GIT_COMMIT_MESSAGE_MAX_CHARS } from '@kepcup/shared';
  import { errorText, t, type MessageKey } from '$lib/i18n';
  import { connections, type SourceId } from '$lib/rpc/connections.svelte';
  import { toast } from 'svelte-sonner';
  import { shell } from '$lib/stores/shell.svelte';
  import { narrowLayout } from '$lib/features/shell/narrow-layout.svelte';
  import { sidebarLayout } from '$lib/features/sidebar/sidebar-layout.svelte';
  import { ENDPOINT_KIND, IS_MAC_DESKTOP } from '$lib/features/web-shell/endpoint';
  import { gitDiff } from '$lib/stores/git-diff.svelte';
  import { Button } from '$lib/components/ui/button';
  import {
    Dialog,
    DialogContent,
    DialogFooter,
    DialogHeader,
    DialogTitle,
  } from '$lib/components/ui/dialog';
  import * as DropdownMenu from '$lib/components/ui/dropdown-menu';
  import GitFileRow from './GitFileRow.svelte';
  import GitGraphView from './GitGraphView.svelte';
  import GitActionsMenu from './GitActionsMenu.svelte';
  import type { GitFileRowAction } from './git-row-types';
  import { gitTabStateFor, gitTabStateKey } from './git-tab-state.svelte';
  import {
    buildGitTreeRows,
    clampGitGraphHeight,
    defaultGitGraphHeight,
    GIT_GRAPH_DEFAULT_RATIO,
    GIT_GRAPH_HEADER_HEIGHT,
    gitCommitTargetLabel,
    gitGraphHeightBounds,
    groupGitChanges,
    planGitPush,
    uniqueChangedCount,
    type GitGroupKey,
    type GitMenuCommitMode,
    type GitTreeRow,
  } from './git-tab';

  /**
   * Bot 详情「Git」tab（仅当对话绑定的工作目录是 git 仓库时显示，由 RightPanel
   * 探测）：高保真复刻 VS Code 源代码管理面板——
   * - Changes 视图：提交信息输入框（自适应 1~10 行、⌘/Ctrl+Enter、IME 保护）、
   *   蓝色 Commit 主按钮 + 下拉菜单（Commit / Commit All）、Merge Changes /
   *   Staged Changes / Changes 分组、分组头与文件行 hover 动作（Stage /
   *   Unstage / Discard）、点击文件在主区打开全屏 diff 详情页；
   * - Graph 视图：分支过滤 Auto/All、定位当前提交、刷新、SVG 泳道图 + refs 胶囊、
   *   点击提交原地展开文件（懒加载）、点击文件打开该提交版本的 diff、滚动/按钮
   *   分页加载。
   *
   * 团队会话 / 只读对话下隐藏提交区与全部写操作（服务端 method-policy 同时拒绝写
   * RPC）。status 定时轮询只刷新更改列表，不重置输入草稿与 Graph 状态。
   */
  let {
    conversationId,
    workdirId = null,
    source,
    readOnly = false,
    teamConversation = false,
    testid = 'bot-git-tab',
    onAvailabilityChange = undefined,
  }: {
    conversationId: string;
    workdirId?: string | null;
    /** Connection source for conversation-bound RPCs (local core or team bridge). */
    source: SourceId;
    readOnly?: boolean;
    teamConversation?: boolean;
    testid?: string;
    /** Workdir stopped / started being a git repo: keep RightPanel tab visibility in sync. */
    onAvailabilityChange?: (available: boolean) => void;
  } = $props();

  interface GitSection {
    kind: GitGroupKey;
    labelKey: MessageKey;
    items: GitChangedFile[];
  }

  let status = $state<GitStatusResult | null>(null);
  let loading = $state(true);
  let refreshing = $state(false);
  let loadError = $state<string | null>(null);
  let refreshError = $state<string | null>(null);
  let collapsed = $state<Record<GitGroupKey, boolean>>({
    conflicts: false,
    staged: false,
    changes: false,
  });
  let loadSeq = 0;
  let inFlightStatus: Promise<void> | null = null;
  let reportedAvailable: boolean | null = null;
  let destroyed = false;

  const tabState = untrack(() => gitTabStateFor(gitTabStateKey(conversationId, workdirId)));
  const message = $derived(tabState.draft);
  const committing = $derived(tabState.committing);
  let containerHeight = $state(0);
  let graphHeight = $state<number | null>(untrack(() => tabState.graphHeight));
  let graphCollapsed = $state(untrack(() => tabState.graphCollapsed));
  let resizingGraph = $state(false);
  let textareaEl = $state<HTMLTextAreaElement | null>(null);
  let composing = $state(false);
  let busyAction = $state<string | null>(null);
  let noStagedOpen = $state(false);
  let noStagedMode = $state<
    'commit' | 'push' | 'sync' | 'commitStaged' | 'commitSigned' | 'commitStagedSigned'
  >('commit');
  const collapsedFolders = new SvelteSet<string>();
  let discardTarget = $state<{
    paths: string[];
    singlePath: string | null;
    hasUntracked: boolean;
  } | null>(null);
  let discarding = $state(false);
  const endpointReadOnly = ENDPOINT_KIND !== 'desktop';
  const writesDisabled = $derived(readOnly || endpointReadOnly);
  const sortBy = $derived(tabState.sortBy);
  const viewMode = $derived(tabState.viewMode);

  const repoStatus = $derived(status !== null && status.isRepo ? status : null);
  const groups = $derived(groupGitChanges(repoStatus?.files ?? [], sortBy));
  const conflicts = $derived(groups.conflicts);
  const staged = $derived(groups.staged);
  const changes = $derived(groups.changes);
  const trackedChanges = $derived(changes.filter((entry) => entry.status !== 'untracked'));
  const hasStaged = $derived(staged.length > 0);
  const hasChanges = $derived(changes.length > 0);
  const hasConflicts = $derived(conflicts.length > 0);
  const sections = $derived.by((): GitSection[] => {
    const list: GitSection[] = [];
    if (conflicts.length > 0) {
      list.push({ kind: 'conflicts', labelKey: 'gitTab.conflicts', items: conflicts });
    }
    if (staged.length > 0) {
      list.push({ kind: 'staged', labelKey: 'gitTab.staged', items: staged });
    }
    if (changes.length > 0 || hasConflicts || hasStaged) {
      list.push({ kind: 'changes', labelKey: 'gitTab.changes', items: changes });
    }
    return list;
  });
  const changedCount = $derived(repoStatus !== null ? uniqueChangedCount(repoStatus.files) : 0);
  const treeRows = $derived.by((): Partial<Record<GitGroupKey, GitTreeRow[]>> => {
    if (viewMode !== 'tree') return {};
    const map: Partial<Record<GitGroupKey, GitTreeRow[]>> = {};
    for (const section of sections) {
      map[section.kind] = buildGitTreeRows(
        section.items,
        (folderPath) => collapsedFolders.has(`${section.kind}:${folderPath}`),
        { sortBy },
      );
    }
    return map;
  });
  const isMac = IS_MAC_DESKTOP;
  const commitKeyLabel = $derived(isMac ? '⌘Enter' : 'Ctrl+Enter');
  const commitTarget = $derived(repoStatus !== null ? gitCommitTargetLabel(repoStatus) : null);
  const commitPlaceholder = $derived(
    commitTarget !== null
      ? t('gitTab.commitPlaceholder', { key: commitKeyLabel, branch: commitTarget })
      : t('gitTab.commitPlaceholderNoBranch', { key: commitKeyLabel }),
  );
  const commitTitle = $derived(
    commitTarget !== null
      ? t('gitTab.commitTooltip', { branch: commitTarget })
      : t('gitTab.commit'),
  );
  const canCommit = $derived(
    !writesDisabled &&
      !committing &&
      busyAction === null &&
      message.trim().length > 0 &&
      (hasStaged || hasChanges) &&
      !hasConflicts,
  );
  const canAmend = $derived(
    !writesDisabled &&
      !committing &&
      busyAction === null &&
      repoStatus !== null &&
      repoStatus.head !== null &&
      (hasStaged || message.trim().length > 0) &&
      !hasConflicts,
  );
  const actionsDisabled = $derived(busyAction !== null || committing);
  const canStageAll = $derived(!writesDisabled && !actionsDisabled && hasChanges);
  const canUnstageAll = $derived(!writesDisabled && !actionsDisabled && hasStaged);
  const canDiscardAll = $derived(!writesDisabled && !actionsDisabled && trackedChanges.length > 0);
  const graphHeightBounds = $derived(gitGraphHeightBounds(containerHeight));
  const effectiveGraphHeight = $derived.by((): number | null => {
    if (graphCollapsed) return GIT_GRAPH_HEADER_HEIGHT;
    if (graphHeight !== null) return clampGitGraphHeight(graphHeight, containerHeight);
    if (containerHeight <= 0) return null;
    return defaultGitGraphHeight(containerHeight);
  });
  const graphContainerStyle = $derived(
    effectiveGraphHeight === null
      ? `height: ${String(Math.round(GIT_GRAPH_DEFAULT_RATIO * 100))}%;`
      : `height: ${String(effectiveGraphHeight)}px;`,
  );

  $effect(() => {
    tabState.graphCollapsed = graphCollapsed;
    tabState.graphHeight = graphHeight;
  });

  $effect(() => {
    const id = conversationId;
    untrack(() => void loadStatus(id));
    const timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      // Polling coalesces with an in-flight status request instead of piling
      // up slow git processes on large repositories.
      void loadStatus(id, { coalesce: true });
    }, 4_000);
    const onFocus = (): void => void loadStatus(id, { coalesce: true });
    window.addEventListener('focus', onFocus);
    return () => {
      loadSeq += 1;
      inFlightStatus = null;
      clearInterval(timer);
      window.removeEventListener('focus', onFocus);
    };
  });

  $effect(() => {
    return () => {
      destroyed = true;
    };
  });

  let lastStatusReload = untrack(() => tabState.statusReloadKey);
  $effect(() => {
    const key = tabState.statusReloadKey;
    if (key === lastStatusReload) return;
    lastStatusReload = key;
    void loadStatus(conversationId);
  });

  $effect(() => {
    // Auto-grow the commit textarea from 1 to 10 lines, then scroll internally.
    const value = message;
    const element = textareaEl;
    if (element === null) return;
    void value;
    element.style.height = 'auto';
    const minHeight = 26;
    const maxHeight = 26 + 20 * 9;
    const next = Math.min(maxHeight, Math.max(minHeight, element.scrollHeight));
    element.style.height = `${String(next)}px`;
    element.style.overflowY = element.scrollHeight > maxHeight ? 'auto' : 'hidden';
  });

  function reportAvailable(value: boolean): void {
    if (reportedAvailable === value) return;
    reportedAvailable = value;
    onAvailabilityChange?.(value);
  }

  function loadStatus(
    id: string,
    options: { spinner?: boolean; coalesce?: boolean } = {},
  ): Promise<void> {
    if (inFlightStatus !== null) {
      if (options.coalesce === true) return inFlightStatus;
      if (options.spinner === true) refreshing = true;
      return inFlightStatus.catch(() => undefined).then(() => loadStatus(id, options));
    }
    const seq = ++loadSeq;
    const firstLoad = status === null;
    if (firstLoad) loading = true;
    else if (options.spinner === true) refreshing = true;
    const promise = (async () => {
      try {
        const result = (await connections.get(source).call('git.status', {
          conversationId: id,
        })) as GitStatusResult;
        if (seq !== loadSeq) return;
        loadError = null;
        refreshError = null;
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
        const text = errorText(code, t('gitTab.loadFailed'));
        if (code === 'WORKDIR_MISSING' || code === 'INVALID_INPUT') {
          status = null;
          reportAvailable(false);
        }
        if (status === null) loadError = text;
        else refreshError = text;
      } finally {
        if (seq === loadSeq) {
          loading = false;
          refreshing = false;
        }
      }
    })();
    inFlightStatus = promise;
    void promise.finally(() => {
      if (inFlightStatus === promise) inFlightStatus = null;
    });
    return promise;
  }

  function setMessage(value: string): void {
    tabState.draft = value;
    if (tabState.commitError !== null) tabState.commitError = null;
  }

  function callGit(method: string, input?: unknown): Promise<unknown> {
    return connections.get(source).call(method, input);
  }

  function operationError(error: unknown, fallbackKey: MessageKey): string {
    const code = (error as { code?: string } | undefined)?.code;
    const detail = (error as { message?: unknown } | undefined)?.message;
    if (code === 'GIT_WRITE_FAILED' && typeof detail === 'string' && detail.length > 0) {
      return detail;
    }
    return errorText(code, t(fallbackKey));
  }

  async function performCommit(options: {
    stageAll: boolean;
    amend?: boolean;
    signoff?: boolean;
  }): Promise<boolean> {
    if (tabState.committing) return false;
    const amend = options.amend === true;
    const signoff = options.signoff === true;
    if (message.trim().length === 0 && !amend) {
      tabState.commitError = t('gitTab.commitEmpty');
      return false;
    }
    tabState.committing = true;
    tabState.commitError = null;
    try {
      await callGit('git.commit', {
        conversationId,
        message,
        stageAll: options.stageAll,
        amend,
        signoff,
      });
      noStagedOpen = false;
      noStagedMode = 'commit';
      setMessage('');
      tabState.graphReloadKey += 1;
      tabState.statusReloadKey += 1;
      await tick();
      if (!destroyed) textareaEl?.focus({ preventScroll: true });
      return true;
    } catch (error) {
      tabState.commitError = operationError(error, 'gitTab.commitFailed');
      return false;
    } finally {
      tabState.committing = false;
    }
  }

  async function commitPrimary(): Promise<void> {
    if (!canCommit) return;
    if (hasStaged) {
      await performCommit({ stageAll: false });
      return;
    }
    noStagedMode = 'commit';
    noStagedOpen = true;
  }

  async function confirmNoStagedCommit(): Promise<void> {
    const mode = noStagedMode;
    noStagedOpen = false;
    const signoff = mode === 'commitSigned' || mode === 'commitStagedSigned';
    const ok = await performCommit({ stageAll: true, signoff });
    if (!ok) return;
    if (mode === 'push') await pushAfterCommit();
    else if (mode === 'sync') await syncAfterCommit();
  }

  async function commitAmend(): Promise<void> {
    if (!canAmend) return;
    await performCommit({ stageAll: false, amend: true });
  }

  async function pushAfterCommit(): Promise<void> {
    if (repoStatus === null) return;
    try {
      const { remotes } = (await callGit('git.remotes', {
        conversationId,
      })) as GitRemotesResult;
      const plan = planGitPush({
        branch: repoStatus.branch,
        detached: repoStatus.detached,
        upstream: repoStatus.upstream,
        remotes,
      });
      if (plan.kind === 'no-branch') {
        toast.error(t('gitTab.pushNoBranch'));
        return;
      }
      if (plan.kind === 'no-remote') {
        toast.error(t('gitTab.pushNoRemote'));
        return;
      }
      await callGit('git.push', { conversationId, ...plan.plan, force: false });
      toast.success(t('gitTab.pushSuccess'));
      tabState.statusReloadKey += 1;
      tabState.graphReloadKey += 1;
    } catch (error) {
      toast.error(operationError(error, 'gitTab.pushFailed'));
    }
  }

  async function commitAndPush(): Promise<void> {
    if (!canCommit) return;
    if (hasStaged) {
      if (await performCommit({ stageAll: false })) await pushAfterCommit();
      return;
    }
    noStagedMode = 'push';
    noStagedOpen = true;
  }

  async function syncAfterCommit(): Promise<void> {
    if (repoStatus === null) return;
    try {
      const { remotes } = (await callGit('git.remotes', {
        conversationId,
      })) as GitRemotesResult;
      const plan = planGitPush({
        branch: repoStatus.branch,
        detached: repoStatus.detached,
        upstream: repoStatus.upstream,
        remotes,
      });
      if (plan.kind === 'no-branch') {
        toast.error(t('gitTab.pushNoBranch'));
        return;
      }
      if (plan.kind === 'no-remote') {
        toast.error(t('gitTab.pushNoRemote'));
        return;
      }
      if (repoStatus.upstream !== null) {
        await callGit('git.pull', { conversationId, rebase: false });
      }
      await callGit('git.push', { conversationId, ...plan.plan, force: false });
      toast.success(t('gitTab.pushSuccess'));
      tabState.statusReloadKey += 1;
      tabState.graphReloadKey += 1;
    } catch (error) {
      toast.error(operationError(error, 'gitTab.pullFailed'));
    }
  }

  async function commitAndSync(): Promise<void> {
    if (!canCommit) return;
    if (hasStaged) {
      if (await performCommit({ stageAll: false })) await syncAfterCommit();
      return;
    }
    noStagedMode = 'sync';
    noStagedOpen = true;
  }

  function handleMenuCommit(mode: GitMenuCommitMode): void {
    if (writesDisabled || committing || busyAction !== null) return;
    switch (mode) {
      case 'commit':
        void commitPrimary();
        return;
      case 'commitStaged':
        if (hasStaged) void performCommit({ stageAll: false });
        else if (hasChanges) promptStageAll('commitStaged');
        else toast.info(t('gitTab.commitNoChanges'));
        return;
      case 'commitAll':
        if (hasStaged || hasChanges) void performCommit({ stageAll: true });
        else toast.info(t('gitTab.commitNoChanges'));
        return;
      case 'commitAmend':
      case 'commitStagedAmend':
        if (canAmend) void performCommit({ stageAll: false, amend: true });
        return;
      case 'commitAllAmend':
        if (canAmend) void performCommit({ stageAll: true, amend: true });
        return;
      case 'commitSigned':
        if (hasStaged) void performCommit({ stageAll: false, signoff: true });
        else if (hasChanges) promptStageAll('commitSigned');
        else toast.info(t('gitTab.commitNoChanges'));
        return;
      case 'commitStagedSigned':
        if (hasStaged) void performCommit({ stageAll: false, signoff: true });
        else if (hasChanges) promptStageAll('commitStagedSigned');
        else toast.info(t('gitTab.commitNoChanges'));
        return;
      case 'commitAllSigned':
        if (hasStaged || hasChanges) void performCommit({ stageAll: true, signoff: true });
        else toast.info(t('gitTab.commitNoChanges'));
        return;
    }
  }

  function promptStageAll(mode: typeof noStagedMode): void {
    noStagedMode = mode;
    noStagedOpen = true;
  }

  function reloadAll(): void {
    tabState.statusReloadKey += 1;
    tabState.graphReloadKey += 1;
  }

  function stageAllFromMenu(): void {
    stagePaths(
      changes.map((entry) => entry.path),
      'stage-all',
    );
  }

  function unstageAllFromMenu(): void {
    unstageFiles(
      staged.map((entry) => ({ path: entry.path, originalPath: entry.originalPath })),
      'unstage-all',
    );
  }

  function toggleFolder(kind: GitGroupKey, folderPath: string): void {
    const key = `${kind}:${folderPath}`;
    if (collapsedFolders.has(key)) collapsedFolders.delete(key);
    else collapsedFolders.add(key);
  }

  async function runMutation(
    actionKey: string,
    fallbackKey: MessageKey,
    work: () => Promise<unknown>,
  ): Promise<boolean> {
    if (actionsDisabled) return false;
    busyAction = actionKey;
    try {
      await work();
      tabState.statusReloadKey += 1;
      return true;
    } catch (error) {
      toast.error(operationError(error, fallbackKey));
      return false;
    } finally {
      busyAction = null;
    }
  }

  function stagePaths(paths: string[], actionKey: string): void {
    if (paths.length === 0) return;
    void runMutation(actionKey, 'gitTab.stageFailed', () =>
      callGit('git.stage', { conversationId, paths }),
    );
  }

  function unstageFiles(
    files: { path: string; originalPath?: string | null }[],
    actionKey: string,
  ): void {
    if (files.length === 0) return;
    void runMutation(actionKey, 'gitTab.unstageFailed', () =>
      callGit('git.unstage', { conversationId, files }),
    );
  }

  function openDiscardConfirm(
    paths: string[],
    hasUntracked: boolean,
    singlePath: string | null,
  ): void {
    if (writesDisabled || paths.length === 0) return;
    discardTarget = { paths, singlePath, hasUntracked };
  }

  async function confirmDiscard(): Promise<void> {
    const target = discardTarget;
    if (target === null || discarding || actionsDisabled) return;
    discarding = true;
    busyAction = 'discard';
    try {
      await callGit('git.discard', { conversationId, paths: target.paths });
      discardTarget = null;
      tabState.statusReloadKey += 1;
    } catch (error) {
      toast.error(operationError(error, 'gitTab.discardFailed'));
    } finally {
      discarding = false;
      busyAction = null;
    }
  }

  function discardGroup(): void {
    const paths = trackedChanges.map((entry) => entry.path);
    if (paths.length === 0) return;
    openDiscardConfirm(
      paths,
      changes.some((entry) => entry.status === 'untracked'),
      null,
    );
  }

  function toggleSection(kind: GitGroupKey): void {
    collapsed = { ...collapsed, [kind]: !collapsed[kind] };
  }

  function startGraphResize(event: PointerEvent): void {
    if (event.button !== 0 || graphCollapsed) return;
    const handle = event.currentTarget;
    if (!(handle instanceof HTMLElement)) return;
    event.preventDefault();
    handle.setPointerCapture(event.pointerId);
    resizingGraph = true;
    const startY = event.clientY;
    const startHeight = effectiveGraphHeight ?? defaultGitGraphHeight(containerHeight);
    const body = document.body;
    const prevCursor = body.style.cursor;
    const prevUserSelect = body.style.userSelect;
    body.style.cursor = 'row-resize';
    body.style.userSelect = 'none';
    const onMove = (move: PointerEvent): void => {
      // Dragging the separator up grows the Graph pane; dragging down shrinks it.
      graphHeight = clampGitGraphHeight(startHeight + (startY - move.clientY), containerHeight);
    };
    const onUp = (): void => {
      handle.removeEventListener('pointermove', onMove);
      handle.removeEventListener('pointerup', onUp);
      handle.removeEventListener('pointercancel', onUp);
      resizingGraph = false;
      body.style.cursor = prevCursor;
      body.style.userSelect = prevUserSelect;
    };
    handle.addEventListener('pointermove', onMove);
    handle.addEventListener('pointerup', onUp);
    handle.addEventListener('pointercancel', onUp);
  }

  function onGraphResizeKeydown(event: KeyboardEvent): void {
    if (graphCollapsed) return;
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    event.preventDefault();
    const current = effectiveGraphHeight ?? defaultGitGraphHeight(containerHeight);
    const delta = event.key === 'ArrowUp' ? 16 : -16;
    graphHeight = clampGitGraphHeight(current + delta, containerHeight);
  }

  function prepareDetailLayer(): void {
    // Same layer handoff as the tasks tab: a narrow full-screen overlay / wide
    // drawer would otherwise hide the main-area detail view behind it.
    if (sidebarLayout.panelAsOverlay) narrowLayout.closeBotDetail();
    else if (sidebarLayout.panelAsDrawer) shell.rightPanelCollapsed = true;
  }

  function currentTrigger(): HTMLElement | null {
    return typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;
  }

  function openEntry(entry: GitChangedFile): void {
    const trigger = currentTrigger();
    prepareDetailLayer();
    gitDiff.open(
      {
        kind: 'status',
        source,
        conversationId,
        path: entry.path,
        originalPath: entry.originalPath,
        status: entry.status,
        staged: entry.staged,
      },
      trigger,
    );
  }

  function openCommitFile(payload: {
    commit: {
      hash: string;
      shortHash: string;
      subject: string;
    };
    file: { path: string; originalPath: string | null; status: GitChangedFile['status'] };
    parent: string | null;
  }): void {
    const trigger = currentTrigger();
    prepareDetailLayer();
    gitDiff.open(
      {
        kind: 'commit',
        source,
        conversationId,
        path: payload.file.path,
        originalPath: payload.file.originalPath,
        status: payload.file.status,
        commit: payload.commit.hash,
        parent: payload.parent,
        shortHash: payload.commit.shortHash,
        subject: payload.commit.subject,
      },
      trigger,
    );
  }

  function rowActions(entry: GitChangedFile, group: GitGroupKey): GitFileRowAction[] {
    if (writesDisabled || group === 'conflicts') return [];
    const disabled = actionsDisabled;
    if (group === 'staged') {
      return [
        {
          id: 'unstage',
          label: t('gitTab.unstage'),
          icon: Minus,
          disabled,
          testid: `${testid}-action-unstage`,
          onActivate: () =>
            unstageFiles(
              [{ path: entry.path, originalPath: entry.originalPath }],
              `unstage:${entry.path}`,
            ),
        },
      ];
    }
    const actions: GitFileRowAction[] = [];
    if (entry.status !== 'untracked') {
      actions.push({
        id: 'discard',
        label: t('gitTab.discard'),
        icon: Undo2,
        danger: true,
        disabled,
        testid: `${testid}-action-discard`,
        onActivate: () => openDiscardConfirm([entry.path], false, entry.path),
      });
    }
    actions.push({
      id: 'stage',
      label: t('gitTab.stage'),
      icon: Plus,
      disabled,
      testid: `${testid}-action-stage`,
      onActivate: () => stagePaths([entry.path], `stage:${entry.path}`),
    });
    return actions;
  }

  function onComposerKeydown(event: KeyboardEvent): void {
    const isIme = composing || event.isComposing || event.keyCode === 229;
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      if (isIme) return;
      event.preventDefault();
      void commitPrimary();
      return;
    }
    if (event.key === 'Escape') {
      // During IME composition Escape cancels the candidate window; never
      // clear the whole commit draft in that case.
      if (isIme) return;
      if (!committing && message.length > 0) {
        event.preventDefault();
        event.stopPropagation();
        setMessage('');
      }
    }
  }
</script>

<div
  class="flex min-h-0 flex-1 flex-col overflow-hidden"
  bind:clientHeight={containerHeight}
  data-testid={testid}
>
  <!-- Changes view (VS Code Source Control main view): compact title bar,
       commit input + button, resource groups. Takes the space left above Graph;
       collapsing its groups only hides their own rows and never resizes Graph. -->
  <section class="flex min-h-0 flex-1 flex-col" data-testid={`${testid}-changes-view`}>
    <div
      class="flex h-8 shrink-0 items-center gap-0.5 border-b bg-background px-1.5"
      data-testid={`${testid}-header`}
    >
      <span class="pl-1 text-xs font-medium text-foreground/90">{t('gitTab.changes')}</span>
      <span
        class="ml-1 truncate text-[11px] text-muted-foreground"
        title={repoStatus !== null
          ? `${repoStatus.branch ?? t('gitTab.detachedHead')} · ${t('gitTab.changeCount', { count: changedCount })}${repoStatus.ahead > 0 ? ` · ${t('gitTab.ahead', { count: repoStatus.ahead })}` : ''}${repoStatus.behind > 0 ? ` · ${t('gitTab.behind', { count: repoStatus.behind })}` : ''}`
          : undefined}
        data-testid={`${testid}-summary`}
      >
        {#if repoStatus !== null}
          {repoStatus.branch ??
            (repoStatus.head !== null ? repoStatus.head.slice(0, 8) : t('gitTab.detachedHead'))}
        {/if}
      </span>

      <div class="ml-auto flex items-center gap-0.5">
        {#if !writesDisabled}
          <button
            type="button"
            class="flex size-6 cursor-pointer items-center justify-center rounded-[4px] text-muted-foreground hover:bg-accent hover:text-foreground disabled:cursor-default disabled:opacity-40"
            title={commitTitle}
            aria-label={t('gitTab.commit')}
            disabled={!canCommit}
            onclick={() => void commitPrimary()}
            data-testid={`${testid}-title-commit`}
          >
            <Check class="size-3.5" aria-hidden="true" />
          </button>
        {/if}
        <button
          type="button"
          class="flex size-6 cursor-pointer items-center justify-center rounded-[4px] text-muted-foreground hover:bg-accent hover:text-foreground disabled:cursor-default disabled:opacity-40"
          title={t('common.refresh')}
          aria-label={t('common.refresh')}
          disabled={loading || refreshing}
          onclick={() => void loadStatus(conversationId, { spinner: true })}
          data-testid={`${testid}-refresh`}
        >
          <RefreshCw
            class="size-3.5 {refreshing || loading ? 'animate-spin' : ''}"
            aria-hidden="true"
          />
        </button>
        <GitActionsMenu
          {conversationId}
          {source}
          {testid}
          {repoStatus}
          {writesDisabled}
          {actionsDisabled}
          {canCommit}
          {canAmend}
          {canStageAll}
          {canUnstageAll}
          {canDiscardAll}
          {sortBy}
          {viewMode}
          onSortChange={(value) => (tabState.sortBy = value)}
          onViewChange={(value) => (tabState.viewMode = value)}
          onCommit={handleMenuCommit}
          onStageAll={stageAllFromMenu}
          onUnstageAll={unstageAllFromMenu}
          onDiscardAll={discardGroup}
          onChanged={reloadAll}
          onOpenCommitFile={openCommitFile}
        />
      </div>
    </div>

    {#if writesDisabled}
      <div
        class="flex shrink-0 items-center gap-1.5 border-b px-3 py-2 text-[11px] text-muted-foreground"
        data-testid={`${testid}-readonly`}
      >
        <Lock class="size-3.5 shrink-0" aria-hidden="true" />
        {teamConversation
          ? t('gitTab.readOnlyTeam')
          : endpointReadOnly
            ? t('gitTab.readOnlyRemote')
            : t('gitTab.readOnlyConversation')}
      </div>
    {:else}
      <div class="shrink-0 px-3 pt-2 pb-1.5">
        <textarea
          bind:this={textareaEl}
          value={message}
          rows="1"
          maxlength={GIT_COMMIT_MESSAGE_MAX_CHARS}
          placeholder={commitPlaceholder}
          aria-label={t('gitTab.commitMessage')}
          readonly={committing}
          class="block min-h-[26px] w-full resize-none rounded-[4px] border border-input bg-background px-2 py-0.5 text-[13px] leading-5 text-foreground placeholder:text-muted-foreground/80 focus:border-ring focus:outline-none disabled:opacity-60"
          style="height: 26px; overflow-y: hidden;"
          oninput={(event) => setMessage(event.currentTarget.value)}
          onkeydown={onComposerKeydown}
          oncompositionstart={() => (composing = true)}
          oncompositionend={() => (composing = false)}
          data-testid={`${testid}-commit-input`}></textarea>

        <div class="mt-1.5 flex w-full items-stretch" data-testid={`${testid}-commit-row`}>
          <button
            type="button"
            class="flex h-7 min-w-0 flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-l-[4px] px-2 text-[13px] font-medium text-[var(--git-commit-button-foreground)] transition-colors hover:bg-[var(--git-commit-button-hover)] disabled:cursor-default disabled:opacity-50 disabled:hover:bg-[var(--git-commit-button)]"
            style="background-color: var(--git-commit-button);"
            title={commitTitle}
            disabled={!canCommit}
            onclick={() => void commitPrimary()}
            data-testid={`${testid}-commit`}
          >
            {#if committing}
              <Loader2 class="size-3.5 animate-spin" aria-hidden="true" />
            {:else}
              <Check class="size-3.5" aria-hidden="true" />
            {/if}
            <span class="truncate">
              {committing ? t('gitTab.committing') : t('gitTab.commit')}
            </span>
          </button>
          <DropdownMenu.Root>
            <DropdownMenu.Trigger
              class="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-r-[4px] border-l border-white/25 text-[var(--git-commit-button-foreground)] transition-colors hover:bg-[var(--git-commit-button-hover)] disabled:cursor-default disabled:opacity-50"
              style="background-color: var(--git-commit-button);"
              title={t('gitTab.commitMenu')}
              aria-label={t('gitTab.commitMenu')}
              disabled={!canCommit}
              data-testid={`${testid}-commit-menu`}
            >
              <ChevronDown class="size-3.5" aria-hidden="true" />
            </DropdownMenu.Trigger>
            <DropdownMenu.Content class="min-w-44" align="end">
              <DropdownMenu.Item
                disabled={!canCommit}
                onSelect={() => void commitPrimary()}
                data-testid={`${testid}-menu-commit`}
              >
                <Check class="size-3.5" aria-hidden="true" />
                {t('gitTab.commit')}
              </DropdownMenu.Item>
              <DropdownMenu.Item
                disabled={!canAmend}
                onSelect={() => void commitAmend()}
                data-testid={`${testid}-menu-commit-amend`}
              >
                <Check class="size-3.5" aria-hidden="true" />
                {t('gitTab.commitAmend')}
              </DropdownMenu.Item>
              <DropdownMenu.Separator />
              <DropdownMenu.Item
                disabled={!canCommit}
                onSelect={() => void commitAndPush()}
                data-testid={`${testid}-menu-commit-push`}
              >
                <ArrowUp class="size-3.5" aria-hidden="true" />
                {t('gitTab.commitAndPush')}
              </DropdownMenu.Item>
              <DropdownMenu.Item
                disabled={!canCommit}
                onSelect={() => void commitAndSync()}
                data-testid={`${testid}-menu-commit-sync`}
              >
                <RefreshCw class="size-3.5" aria-hidden="true" />
                {t('gitTab.commitAndSync')}
              </DropdownMenu.Item>
            </DropdownMenu.Content>
          </DropdownMenu.Root>
        </div>

        {#if tabState.commitError !== null}
          <div
            class="mt-1.5 flex items-start gap-1.5 rounded-[4px] border border-destructive/30 bg-destructive/10 px-2 py-1 text-[11px] leading-4 text-destructive"
            role="alert"
            data-testid={`${testid}-commit-error`}
          >
            <span class="min-w-0 flex-1 break-words whitespace-pre-wrap"
              >{tabState.commitError}</span
            >
            <button
              type="button"
              class="mt-0.5 flex size-4 shrink-0 cursor-pointer items-center justify-center rounded-[3px] hover:bg-destructive/15"
              aria-label={t('common.close')}
              onclick={() => (tabState.commitError = null)}
            >
              <X class="size-3" aria-hidden="true" />
            </button>
          </div>
        {/if}
      </div>
    {/if}

    {#if refreshError !== null}
      <p class="px-3 pb-1 text-[11px] text-destructive" data-testid={`${testid}-refresh-error`}>
        {refreshError}
      </p>
    {/if}

    {#if loading && status === null}
      <div
        class="flex items-center gap-2 px-3 py-3 text-xs text-muted-foreground"
        data-testid={`${testid}-loading`}
      >
        <Loader2 class="size-3.5 animate-spin" aria-hidden="true" />
        {t('gitTab.loading')}
      </div>
    {:else if loadError !== null && status === null}
      <div
        class="mx-3 my-2 rounded-[4px] border border-destructive/30 px-3 py-2 text-xs text-destructive"
        data-testid={`${testid}-error`}
      >
        {loadError}
      </div>
    {:else if repoStatus !== null}
      {#if sections.length > 0}
        <div
          class="min-h-0 flex-1 overflow-y-auto pb-1"
          data-testid={`${testid}-groups`}
          role="region"
          aria-label={t('gitTab.changesAria')}
        >
          {#each sections as section (section.kind)}
            <section class="group/section" data-testid={`${testid}-section-${section.kind}`}>
              <div class="flex h-[22px] items-center pr-2 pl-1 text-xs">
                <button
                  type="button"
                  class="flex min-w-0 flex-1 cursor-pointer items-center gap-0.5 text-left text-xs font-semibold text-foreground/90"
                  aria-expanded={!collapsed[section.kind]}
                  onclick={() => toggleSection(section.kind)}
                  data-testid={`${testid}-toggle-${section.kind}`}
                >
                  <span
                    class="flex size-5 shrink-0 items-center justify-center text-muted-foreground"
                  >
                    {#if collapsed[section.kind]}
                      <ChevronRight class="size-3.5" aria-hidden="true" />
                    {:else}
                      <ChevronDown class="size-3.5" aria-hidden="true" />
                    {/if}
                  </span>
                  <span class="truncate">{t(section.labelKey)}</span>
                </button>

                {#if !writesDisabled && section.kind !== 'conflicts'}
                  <div
                    class="flex items-center gap-0.5 opacity-0 transition-opacity group-focus-within/section:opacity-100 group-hover/section:opacity-100"
                  >
                    {#if section.kind === 'staged'}
                      <button
                        type="button"
                        class="flex size-[18px] cursor-pointer items-center justify-center rounded-[3px] text-muted-foreground hover:bg-accent hover:text-foreground disabled:cursor-default disabled:opacity-40"
                        title={t('gitTab.unstageAll')}
                        aria-label={t('gitTab.unstageAll')}
                        disabled={actionsDisabled}
                        onclick={() =>
                          unstageFiles(
                            staged.map((entry) => ({
                              path: entry.path,
                              originalPath: entry.originalPath,
                            })),
                            'unstage-all',
                          )}
                        data-testid={`${testid}-group-staged-unstage-all`}
                      >
                        <Minus class="size-3.5" aria-hidden="true" />
                      </button>
                    {:else if section.kind === 'changes'}
                      {#if trackedChanges.length > 0}
                        <button
                          type="button"
                          class="flex size-[18px] cursor-pointer items-center justify-center rounded-[3px] text-muted-foreground hover:bg-accent hover:text-foreground disabled:cursor-default disabled:opacity-40"
                          title={t('gitTab.discardAll')}
                          aria-label={t('gitTab.discardAll')}
                          disabled={actionsDisabled}
                          onclick={discardGroup}
                          data-testid={`${testid}-group-changes-discard-all`}
                        >
                          <Undo2 class="size-3.5" aria-hidden="true" />
                        </button>
                      {/if}
                      <button
                        type="button"
                        class="flex size-[18px] cursor-pointer items-center justify-center rounded-[3px] text-muted-foreground hover:bg-accent hover:text-foreground disabled:cursor-default disabled:opacity-40"
                        title={t('gitTab.stageAll')}
                        aria-label={t('gitTab.stageAll')}
                        disabled={actionsDisabled || section.items.length === 0}
                        onclick={() =>
                          stagePaths(
                            changes.map((entry) => entry.path),
                            'stage-all',
                          )}
                        data-testid={`${testid}-group-changes-stage-all`}
                      >
                        <Plus class="size-3.5" aria-hidden="true" />
                      </button>
                    {/if}
                  </div>
                {/if}

                <span
                  class="ml-1.5 inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full px-1 text-[10px] font-medium tabular-nums {section
                    .items.length > 0
                    ? 'bg-[var(--git-commit-button)] text-white'
                    : 'bg-muted text-muted-foreground'}"
                  data-testid={`${testid}-count-${section.kind}`}
                >
                  {section.items.length}
                </span>
              </div>

              {#if !collapsed[section.kind]}
                {#if viewMode === 'tree'}
                  <div role="list" data-testid={`${testid}-tree-${section.kind}`}>
                    {#each treeRows[section.kind] ?? [] as row, rowIndex (`${section.kind}:${row.kind}:${row.kind === 'folder' ? row.path : `${row.entry.path}:${row.entry.staged ? 's' : 'w'}`}:${rowIndex}`)}
                      {#if row.kind === 'folder'}
                        {@const folderKey = `${section.kind}:${row.path}`}
                        {@const folderCollapsed = collapsedFolders.has(folderKey)}
                        <div
                          role="listitem"
                          class="group/folder flex h-[22px] w-full items-center text-[13px] leading-[22px] hover:bg-accent/70"
                          data-testid={`${testid}-folder-${section.kind}-${row.path}`}
                        >
                          <button
                            type="button"
                            aria-expanded={!folderCollapsed}
                            class="flex min-w-0 flex-1 cursor-pointer items-center gap-1 overflow-hidden text-left outline-none focus-visible:bg-accent/70"
                            style={`padding-left: ${String(6 + row.depth * 12)}px;`}
                            onclick={() => toggleFolder(section.kind, row.path)}
                          >
                            <span
                              class="flex size-4 shrink-0 items-center justify-center text-muted-foreground"
                            >
                              {#if folderCollapsed}
                                <ChevronRight class="size-3.5" aria-hidden="true" />
                              {:else}
                                <ChevronDown class="size-3.5" aria-hidden="true" />
                              {/if}
                            </span>
                            {#if folderCollapsed}
                              <Folder
                                class="size-4 shrink-0 text-muted-foreground"
                                aria-hidden="true"
                              />
                            {:else}
                              <FolderOpen
                                class="size-4 shrink-0 text-muted-foreground"
                                aria-hidden="true"
                              />
                            {/if}
                            <span class="truncate text-foreground/90">{row.name}</span>
                            <span class="ml-1 text-[11px] text-muted-foreground">{row.count}</span>
                          </button>
                        </div>
                      {:else}
                        <GitFileRow
                          path={row.entry.path}
                          originalPath={row.entry.originalPath}
                          status={row.entry.status}
                          actions={rowActions(row.entry, section.kind)}
                          disabled={actionsDisabled}
                          showDir={false}
                          indent={row.depth * 12 + 8}
                          onOpen={() => openEntry(row.entry)}
                          testid={`${testid}-file-${section.kind}-tree-${rowIndex}`}
                        />
                      {/if}
                    {/each}
                  </div>
                {:else}
                  <div role="list">
                    {#each section.items as entry, index (`${section.kind}:${entry.path}:${entry.staged}:${index}`)}
                      <GitFileRow
                        path={entry.path}
                        originalPath={entry.originalPath}
                        status={entry.status}
                        actions={rowActions(entry, section.kind)}
                        disabled={actionsDisabled}
                        onOpen={() => openEntry(entry)}
                        testid={`${testid}-file-${section.kind}-${index}`}
                      />
                    {/each}
                  </div>
                {/if}
              {/if}
            </section>
          {/each}
          {#if repoStatus.truncated}
            <p
              class="px-3 py-1 text-[11px] text-muted-foreground"
              data-testid={`${testid}-truncated`}
            >
              {t('gitTab.truncated', { count: repoStatus.files.length })}
            </p>
          {/if}
        </div>
      {:else}
        <p class="px-3 py-3 text-xs text-muted-foreground" data-testid={`${testid}-empty`}>
          {t('gitTab.empty')}
        </p>
      {/if}
    {/if}
  </section>

  <!-- Graph pane: fixed/resizable height anchored at the bottom. Collapsing the
       graph shrinks it to its title bar at the very bottom and returns all
       remaining space to Changes. -->
  <div
    class="relative flex min-h-0 shrink-0 flex-col"
    style={graphContainerStyle}
    data-testid={`${testid}-graph-container`}
  >
    <GitGraphView
      {conversationId}
      {source}
      head={repoStatus?.head ?? null}
      reloadKey={tabState.graphReloadKey}
      testid="bot-git-graph"
      bind:collapsed={graphCollapsed}
      onOpenCommitFile={openCommitFile}
    />
    <!-- 图谱高度拖拽手柄：覆盖在 Changes/Graph 分界线上；图谱折叠时禁用。 -->
    <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
    <div
      role="separator"
      aria-orientation="horizontal"
      aria-label={t('gitTab.graphResize')}
      aria-valuemin={graphHeightBounds.min}
      aria-valuemax={Number.isFinite(graphHeightBounds.max) ? graphHeightBounds.max : undefined}
      aria-valuenow={effectiveGraphHeight ?? undefined}
      aria-disabled={graphCollapsed}
      tabindex={graphCollapsed ? -1 : 0}
      title={graphCollapsed ? undefined : t('gitTab.graphResize')}
      class="group/graph-resize absolute inset-x-0 -top-1 z-10 h-2 outline-none {graphCollapsed
        ? 'pointer-events-none'
        : 'cursor-row-resize touch-none focus-visible:bg-accent/30'}"
      onpointerdown={startGraphResize}
      onkeydown={onGraphResizeKeydown}
      data-testid={`${testid}-graph-resize-handle`}
    >
      <div
        class="pointer-events-none absolute inset-x-0 top-1 h-px transition-colors {resizingGraph
          ? 'bg-foreground/35'
          : 'bg-border group-hover/graph-resize:bg-foreground/25'}"
        aria-hidden="true"
      ></div>
      {#if !graphCollapsed}
        <div
          class="pointer-events-none absolute top-1 left-1/2 h-1 w-8 -translate-x-1/2 -translate-y-1/2 rounded-full bg-foreground/30 transition-opacity {resizingGraph
            ? 'opacity-100'
            : 'opacity-0 group-hover/graph-resize:opacity-100'}"
          aria-hidden="true"
        ></div>
      {/if}
    </div>
  </div>
</div>

<!-- 无暂存更改时的 smart-commit 确认（VS Code suggestSmartCommit 同款提示）。 -->
<Dialog bind:open={() => noStagedOpen, (value) => (noStagedOpen = value)}>
  <DialogContent class="max-w-md" data-testid={`${testid}-no-staged-dialog`}>
    <DialogHeader>
      <DialogTitle>{t('gitTab.noStagedTitle')}</DialogTitle>
    </DialogHeader>
    <p class="text-sm text-muted-foreground" data-testid={`${testid}-no-staged-body`}>
      {t('gitTab.noStagedBody')}
    </p>
    <DialogFooter>
      <Button
        variant="outline"
        disabled={committing}
        onclick={() => (noStagedOpen = false)}
        data-testid={`${testid}-no-staged-cancel`}
      >
        {t('common.cancel')}
      </Button>
      <Button
        class="border-transparent bg-[var(--git-commit-button)] text-[var(--git-commit-button-foreground)] hover:bg-[var(--git-commit-button-hover)]"
        disabled={committing}
        onclick={() => void confirmNoStagedCommit()}
        data-testid={`${testid}-no-staged-confirm`}
      >
        {t('gitTab.stageAllAndCommit')}
      </Button>
    </DialogFooter>
  </DialogContent>
</Dialog>

<!-- Discard 确认（仅 tracked 工作区更改；保留 staged，未跟踪不删除）。 -->
<Dialog
  bind:open={
    () => discardTarget !== null,
    (value) => {
      if (!value && !discarding) discardTarget = null;
    }
  }
>
  <DialogContent class="max-w-md" data-testid={`${testid}-discard-dialog`}>
    <DialogHeader>
      <DialogTitle>{t('gitTab.discardConfirmTitle')}</DialogTitle>
    </DialogHeader>
    <p class="text-sm text-muted-foreground" data-testid={`${testid}-discard-body`}>
      {#if discardTarget !== null}
        {discardTarget.singlePath !== null
          ? t('gitTab.discardConfirmSingle', { path: discardTarget.singlePath })
          : t('gitTab.discardConfirmMulti', { count: discardTarget.paths.length })}
      {/if}
    </p>
    {#if discardTarget?.hasUntracked === true}
      <p class="text-xs text-muted-foreground" data-testid={`${testid}-discard-untracked-note`}>
        {t('gitTab.discardConfirmUntrackedNote')}
      </p>
    {/if}
    <DialogFooter>
      <Button
        variant="outline"
        disabled={discarding}
        onclick={() => (discardTarget = null)}
        data-testid={`${testid}-discard-cancel`}
      >
        {t('common.cancel')}
      </Button>
      <Button
        variant="destructive"
        disabled={discarding}
        onclick={() => void confirmDiscard()}
        data-testid={`${testid}-discard-confirm`}
      >
        {discarding ? t('gitTab.discarding') : t('gitTab.discardConfirmAction')}
      </Button>
    </DialogFooter>
  </DialogContent>
</Dialog>
