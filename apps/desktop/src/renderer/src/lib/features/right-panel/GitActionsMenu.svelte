<script lang="ts">
  import { untrack } from 'svelte';
  import {
    Archive,
    ArrowDownToLine,
    ArrowUpDown,
    ArrowUpFromLine,
    Check,
    CloudDownload,
    Download,
    Ellipsis,
    Eye,
    Globe,
    Loader2,
    Minus,
    Pencil,
    Plus,
    RefreshCw,
    RotateCcw,
    Tag,
    Tags,
    Trash2,
    Upload,
  } from '@lucide/svelte';
  import type {
    GitBranchesResult,
    GitBranch,
    GitCommitFile,
    GitRemote,
    GitRemotesResult,
    GitStash,
    GitStashesResult,
    GitStatusResult,
    GitTag,
    GitTagsResult,
  } from '@kepcup/shared';
  import { errorText, t, type MessageKey } from '$lib/i18n';
  import { connections, type SourceId } from '$lib/rpc/connections.svelte';
  import { toast } from 'svelte-sonner';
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
  import { planGitPush, type GitSortBy, type GitViewMode } from './git-tab';

  type RepoStatus = Extract<GitStatusResult, { isRepo: true }>;

  let {
    conversationId,
    source,
    testid = 'bot-git-tab',
    repoStatus,
    writesDisabled,
    actionsDisabled,
    canCommit,
    canAmend,
    canStageAll,
    canUnstageAll,
    canDiscardAll,
    sortBy,
    viewMode,
    onSortChange,
    onViewChange,
    onCommit,
    onStageAll,
    onUnstageAll,
    onDiscardAll,
    onChanged,
    onOpenCommitFile,
  }: {
    conversationId: string;
    source: SourceId;
    testid?: string;
    repoStatus: RepoStatus | null;
    writesDisabled: boolean;
    actionsDisabled: boolean;
    canCommit: boolean;
    canAmend: boolean;
    canStageAll: boolean;
    canUnstageAll: boolean;
    canDiscardAll: boolean;
    sortBy: GitSortBy;
    viewMode: GitViewMode;
    onSortChange: (value: GitSortBy) => void;
    onViewChange: (value: GitViewMode) => void;
    onCommit: (mode: 'commit' | 'commitAll' | 'amend' | 'commitAndPush') => void;
    onStageAll: () => void;
    onUnstageAll: () => void;
    onDiscardAll: () => void;
    /** Bump the parent's status + graph reload counters after any mutation. */
    onChanged: () => void;
    onOpenCommitFile: (payload: {
      commit: { hash: string; shortHash: string; subject: string };
      file: GitCommitFile;
      parent: string | null;
    }) => void;
  } = $props();

  const SORT_OPTIONS: { value: GitSortBy; labelKey: MessageKey }[] = [
    { value: 'name', labelKey: 'gitTab.sortName' },
    { value: 'path', labelKey: 'gitTab.sortPath' },
    { value: 'status', labelKey: 'gitTab.sortStatus' },
  ];
  const VIEW_OPTIONS: { value: GitViewMode; labelKey: MessageKey }[] = [
    { value: 'list', labelKey: 'gitTab.viewList' },
    { value: 'tree', labelKey: 'gitTab.viewTree' },
  ];

  interface BranchDialogState {
    mode: 'create' | 'rename';
    name: string;
    startPoint: string;
    checkout: boolean;
    oldName: string | null;
  }
  interface DeleteBranchState {
    name: string;
    force: boolean;
  }
  interface StashDialogState {
    message: string;
    includeUntracked: boolean;
  }
  interface StashViewEntry {
    file: GitCommitFile;
    /** Diff base for this file (null for root/untracked stub commits). */
    parent: string | null;
    commitHash: string;
  }
  interface StashViewState {
    stash: GitStash;
    loading: boolean;
    entries: StashViewEntry[];
    truncated: boolean;
    error: string | null;
  }
  interface TagDialogState {
    name: string;
    message: string;
    target: string;
  }
  interface RemoteDialogState {
    mode: 'add' | 'edit';
    name: string;
    url: string;
  }
  interface ConfirmState {
    title: string;
    body: string;
    actionLabel: string;
    danger: boolean;
    run: () => Promise<boolean>;
  }

  let menuOpen = $state(false);
  let branches = $state<GitBranch[]>([]);
  let tags = $state<GitTag[]>([]);
  let remotes = $state<GitRemote[]>([]);
  let stashes = $state<GitStash[]>([]);
  let refsLoaded = $state(false);
  let refsError = $state(false);
  let refSeq = 0;
  let opKey = $state<string | null>(null);

  let branchDialog = $state<BranchDialogState | null>(null);
  let deleteBranch = $state<DeleteBranchState | null>(null);
  let stashDialog = $state<StashDialogState | null>(null);
  let stashView = $state<StashViewState | null>(null);
  let stashViewSeq = 0;
  let tagDialog = $state<TagDialogState | null>(null);
  let remoteDialog = $state<RemoteDialogState | null>(null);
  let removeRemoteDialog = $state<{ name: string } | null>(null);
  let confirmState = $state<ConfirmState | null>(null);
  let confirmRunning = $state(false);

  const busy = $derived(opKey !== null);
  const interactionsDisabled = $derived(actionsDisabled || busy);
  const canWrite = $derived(!writesDisabled && !interactionsDisabled);
  const currentBranch = $derived(repoStatus?.branch ?? null);
  const localBranches = $derived(branches.filter((branch) => !branch.isRemote));
  const remoteBranches = $derived(branches.filter((branch) => branch.isRemote));
  const otherLocalBranches = $derived(localBranches.filter((branch) => !branch.isCurrent));
  const refsPending = $derived(!refsLoaded && !refsError);

  $effect(() => {
    if (menuOpen) {
      untrack(() => void loadRefs());
    }
  });

  function callGit<T>(method: string, input?: unknown): Promise<T> {
    return connections.get(source).call(method, input) as Promise<T>;
  }

  function errorMessage(error: unknown, fallbackKey: MessageKey): string {
    const code = (error as { code?: string } | undefined)?.code;
    const detail = (error as { message?: unknown } | undefined)?.message;
    if (code === 'GIT_WRITE_FAILED' && typeof detail === 'string' && detail.length > 0) {
      return detail;
    }
    return errorText(code, t(fallbackKey));
  }

  async function loadRefs(): Promise<void> {
    const seq = ++refSeq;
    try {
      const [branchRes, tagRes, remoteRes, stashRes] = await Promise.all([
        callGit<GitBranchesResult>('git.branches', { conversationId }),
        callGit<GitTagsResult>('git.tags', { conversationId }),
        callGit<GitRemotesResult>('git.remotes', { conversationId }),
        callGit<GitStashesResult>('git.stashes', { conversationId }),
      ]);
      if (seq !== refSeq) return;
      branches = branchRes.branches;
      tags = tagRes.tags;
      remotes = remoteRes.remotes;
      stashes = stashRes.stashes;
      refsLoaded = true;
      refsError = false;
    } catch (error) {
      if (seq !== refSeq) return;
      refsError = true;
      toast.error(errorMessage(error, 'gitTab.loadFailed'));
    }
  }

  async function runOp(
    work: () => Promise<unknown>,
    failureKey: MessageKey,
    success?: string,
  ): Promise<boolean> {
    if (opKey !== null) return false;
    opKey = 'op';
    try {
      await work();
      onChanged();
      void loadRefs();
      if (success !== undefined) toast.success(success);
      return true;
    } catch (error) {
      toast.error(errorMessage(error, failureKey));
      return false;
    } finally {
      opKey = null;
    }
  }

  async function pull(): Promise<void> {
    await runOp(
      () => callGit('git.pull', { conversationId }),
      'gitTab.pullFailed',
      t('gitTab.pullSuccess'),
    );
  }

  async function fetchRemotes(): Promise<void> {
    await runOp(
      () => callGit('git.fetch', { conversationId }),
      'gitTab.fetchFailed',
      t('gitTab.fetchSuccess'),
    );
  }

  async function pushNow(force: boolean): Promise<boolean> {
    if (repoStatus === null) return false;
    if (!refsLoaded) await loadRefs();
    const plan = planGitPush({
      branch: repoStatus.branch,
      detached: repoStatus.detached,
      upstream: repoStatus.upstream,
      remotes,
    });
    if (plan.kind === 'no-branch') {
      toast.error(t('gitTab.pushNoBranch'));
      return false;
    }
    if (plan.kind === 'no-remote') {
      toast.error(t('gitTab.pushNoRemote'));
      return false;
    }
    return await runOp(
      () =>
        callGit('git.push', {
          conversationId,
          ...plan.plan,
          force,
        }),
      'gitTab.pushFailed',
      t('gitTab.pushSuccess'),
    );
  }

  async function sync(): Promise<void> {
    const ok = await runOp(
      () => callGit('git.pull', { conversationId }),
      'gitTab.pullFailed',
      t('gitTab.pullSuccess'),
    );
    if (ok) await pushNow(false);
  }

  async function checkoutRef(
    ref: string,
    options: { create?: boolean; startPoint?: string | null } = {},
  ): Promise<void> {
    await runOp(
      () =>
        callGit('git.checkout', {
          conversationId,
          ref,
          create: options.create === true,
          ...(options.startPoint !== undefined && options.startPoint !== null
            ? { startPoint: options.startPoint }
            : {}),
        }),
      'gitTab.checkoutFailed',
      t('gitTab.checkedOut', { ref }),
    );
  }

  function remoteLocalName(name: string): string {
    const matched = remotes.find((remote) => name.startsWith(`${remote.name}/`));
    if (matched !== undefined) return name.slice(matched.name.length + 1);
    const slash = name.indexOf('/');
    return slash >= 0 ? name.slice(slash + 1) : name;
  }

  async function checkoutRemoteBranch(name: string): Promise<void> {
    const localName = remoteLocalName(name);
    if (localBranches.some((branch) => branch.name === localName)) {
      await checkoutRef(localName);
      return;
    }
    await checkoutRef(localName, { create: true, startPoint: name });
  }

  async function applyStash(stash: GitStash, pop: boolean): Promise<void> {
    await runOp(
      () =>
        callGit('git.stashApply', {
          conversationId,
          index: stash.index,
          pop,
        }),
      'gitTab.stashApplyFailed',
      t(pop ? 'gitTab.stashPopped' : 'gitTab.stashApplied'),
    );
  }

  function askStashDrop(stash: GitStash): void {
    const label = stash.message.length > 0 ? stash.message : stash.ref;
    confirmState = {
      title: t('gitTab.stashDropTitle'),
      body: t('gitTab.stashDropBody', { message: label }),
      actionLabel: t('gitTab.stashDropAction'),
      danger: true,
      run: () =>
        runOp(
          () => callGit('git.stashDrop', { conversationId, index: stash.index }),
          'gitTab.stashDropFailed',
          t('gitTab.stashDropped'),
        ),
    };
  }

  function askUndoCommit(): void {
    confirmState = {
      title: t('gitTab.undoCommitTitle'),
      body: t('gitTab.undoCommitBody'),
      actionLabel: t('gitTab.undoCommitAction'),
      danger: true,
      run: () =>
        runOp(
          () => callGit('git.undoCommit', { conversationId }),
          'gitTab.undoCommitFailed',
          t('gitTab.undoCommitSuccess'),
        ),
    };
  }

  function askForcePush(): void {
    confirmState = {
      title: t('gitTab.forcePushTitle'),
      body: t('gitTab.forcePushBody'),
      actionLabel: t('gitTab.forcePushAction'),
      danger: true,
      run: () => pushNow(true),
    };
  }

  async function runConfirm(): Promise<void> {
    const state = confirmState;
    if (state === null || confirmRunning) return;
    confirmRunning = true;
    try {
      const ok = await state.run();
      if (ok) confirmState = null;
    } finally {
      confirmRunning = false;
    }
  }

  // --- branch dialog -----------------------------------------------------------

  function openCreateBranch(checkout = true): void {
    branchDialog = { mode: 'create', name: '', startPoint: '', checkout, oldName: null };
  }

  function openRenameBranch(): void {
    if (currentBranch === null) {
      toast.error(t('gitTab.pushNoBranch'));
      return;
    }
    branchDialog = {
      mode: 'rename',
      name: currentBranch,
      startPoint: '',
      checkout: false,
      oldName: currentBranch,
    };
  }

  async function submitBranchDialog(): Promise<void> {
    const dialog = branchDialog;
    if (dialog === null || busy) return;
    const name = dialog.name.trim();
    if (name.length === 0) {
      toast.error(t('gitTab.formInvalid'));
      return;
    }
    let ok: boolean;
    if (dialog.mode === 'rename') {
      const oldName = dialog.oldName ?? currentBranch;
      if (oldName === null || oldName.length === 0) return;
      ok = await runOp(
        () => callGit('git.branchRename', { conversationId, oldName, newName: name }),
        'gitTab.branchRenameFailed',
        t('gitTab.branchRenamed', { name }),
      );
    } else {
      const startPoint = dialog.startPoint.trim();
      ok = await runOp(
        () =>
          callGit('git.branchCreate', {
            conversationId,
            name,
            checkout: dialog.checkout,
            ...(startPoint.length > 0 ? { startPoint } : {}),
          }),
        'gitTab.branchCreateFailed',
        t('gitTab.branchCreated', { name }),
      );
    }
    if (ok) branchDialog = null;
  }

  // --- delete branch dialog ----------------------------------------------------

  function openDeleteBranch(): void {
    const first = otherLocalBranches[0];
    if (first === undefined) {
      toast.info(t('gitTab.noLocalBranches'));
      return;
    }
    deleteBranch = { name: first.name, force: false };
  }

  async function submitDeleteBranch(): Promise<void> {
    const target = deleteBranch;
    if (target === null || busy) return;
    if (target.name.length === 0) {
      toast.error(t('gitTab.formInvalid'));
      return;
    }
    const name = target.name;
    const ok = await runOp(
      () => callGit('git.branchDelete', { conversationId, name, force: target.force }),
      'gitTab.branchDeleteFailed',
      t('gitTab.branchDeleted', { name }),
    );
    if (ok) deleteBranch = null;
  }

  // --- stash dialogs -----------------------------------------------------------

  function openStashDialog(includeUntracked: boolean): void {
    stashDialog = { message: '', includeUntracked };
  }

  async function submitStashDialog(): Promise<void> {
    const dialog = stashDialog;
    if (dialog === null || busy) return;
    opKey = 'stash';
    try {
      const message = dialog.message.trim();
      const result = await callGit<{ ok: true; stashed: boolean }>('git.stashPush', {
        conversationId,
        ...(message.length > 0 ? { message } : {}),
        includeUntracked: dialog.includeUntracked,
      });
      stashDialog = null;
      onChanged();
      void loadRefs();
      if (result.stashed) toast.success(t('gitTab.stashPushed'));
      else toast.info(t('gitTab.stashNoChanges'));
    } catch (error) {
      toast.error(errorMessage(error, 'gitTab.stashFailed'));
    } finally {
      opKey = null;
    }
  }

  async function openStashView(stash: GitStash): Promise<void> {
    const seq = ++stashViewSeq;
    stashView = { stash, loading: true, entries: [], truncated: false, error: null };
    try {
      const [trackedRes, untrackedRes] = await Promise.all([
        callGit<{ files: GitCommitFile[]; truncated: boolean }>('git.commitFiles', {
          conversationId,
          commit: stash.hash,
          parent: stash.parent,
        }),
        stash.untracked !== null
          ? callGit<{ files: GitCommitFile[]; truncated: boolean }>('git.commitFiles', {
              conversationId,
              commit: stash.untracked,
              parent: null,
            })
          : Promise.resolve({ files: [] as GitCommitFile[], truncated: false }),
      ]);
      if (seq !== stashViewSeq) return;
      const entries: StashViewEntry[] = [
        ...trackedRes.files.map((file) => ({
          file,
          parent: stash.parent,
          commitHash: stash.hash,
        })),
        ...untrackedRes.files.map((file) => ({
          file,
          parent: null,
          commitHash: stash.untracked ?? stash.hash,
        })),
      ];
      stashView = {
        stash,
        loading: false,
        entries,
        truncated: trackedRes.truncated || untrackedRes.truncated,
        error: null,
      };
    } catch (error) {
      if (seq !== stashViewSeq) return;
      stashView = {
        stash,
        loading: false,
        entries: [],
        truncated: false,
        error: errorMessage(error, 'gitTab.stashFilesFailed'),
      };
    }
  }

  function closeStashView(): void {
    stashViewSeq += 1;
    stashView = null;
  }

  function openStashFile(stash: GitStash, entry: StashViewEntry): void {
    closeStashView();
    onOpenCommitFile({
      commit: {
        hash: entry.commitHash,
        shortHash: entry.commitHash.slice(0, 8),
        subject: stash.message,
      },
      file: entry.file,
      parent: entry.parent,
    });
  }

  // --- tag dialog --------------------------------------------------------------

  function openTagDialog(): void {
    tagDialog = { name: '', message: '', target: '' };
  }

  async function submitTagDialog(): Promise<void> {
    const dialog = tagDialog;
    if (dialog === null || busy) return;
    const name = dialog.name.trim();
    if (name.length === 0) {
      toast.error(t('gitTab.formInvalid'));
      return;
    }
    const message = dialog.message.trim();
    const target = dialog.target.trim();
    const ok = await runOp(
      () =>
        callGit('git.tagCreate', {
          conversationId,
          name,
          ...(message.length > 0 ? { message } : {}),
          ...(target.length > 0 ? { target } : {}),
        }),
      'gitTab.tagCreateFailed',
      t('gitTab.tagCreated', { name }),
    );
    if (ok) tagDialog = null;
  }

  function askTagDelete(tag: GitTag): void {
    confirmState = {
      title: t('gitTab.deleteTagTitle'),
      body: t('gitTab.deleteTagBody', { name: tag.name }),
      actionLabel: t('gitTab.deleteTagAction'),
      danger: true,
      run: () =>
        runOp(
          () => callGit('git.tagDelete', { conversationId, name: tag.name }),
          'gitTab.tagDeleteFailed',
          t('gitTab.tagDeleted', { name: tag.name }),
        ),
    };
  }

  // --- remote dialogs ----------------------------------------------------------

  function openAddRemote(): void {
    remoteDialog = { mode: 'add', name: '', url: '' };
  }

  function openEditRemote(): void {
    const first = remotes[0];
    if (first === undefined) {
      toast.info(t('gitTab.remoteEmpty'));
      return;
    }
    remoteDialog = { mode: 'edit', name: first.name, url: first.fetchUrl };
  }

  function onRemoteDialogSelect(event: Event): void {
    const dialog = remoteDialog;
    const target = event.currentTarget;
    if (dialog === null || !(target instanceof HTMLSelectElement)) return;
    const selected = remotes.find((remote) => remote.name === target.value);
    if (selected === undefined) return;
    dialog.name = selected.name;
    dialog.url = selected.fetchUrl;
  }

  async function submitRemoteDialog(): Promise<void> {
    const dialog = remoteDialog;
    if (dialog === null || busy) return;
    const name = dialog.name.trim();
    const url = dialog.url.trim();
    if (name.length === 0 || url.length === 0) {
      toast.error(t('gitTab.formInvalid'));
      return;
    }
    const ok = await runOp(
      () =>
        callGit(dialog.mode === 'add' ? 'git.remoteAdd' : 'git.remoteSetUrl', {
          conversationId,
          name,
          url,
        }),
      'gitTab.remoteFailed',
      t(dialog.mode === 'add' ? 'gitTab.remoteAdded' : 'gitTab.remoteUpdated', { name }),
    );
    if (ok) remoteDialog = null;
  }

  function openRemoveRemote(): void {
    const first = remotes[0];
    if (first === undefined) {
      toast.info(t('gitTab.remoteEmpty'));
      return;
    }
    removeRemoteDialog = { name: first.name };
  }

  async function submitRemoveRemote(): Promise<void> {
    const target = removeRemoteDialog;
    if (target === null || busy) return;
    const name = target.name;
    const ok = await runOp(
      () => callGit('git.remoteRemove', { conversationId, name }),
      'gitTab.remoteFailed',
      t('gitTab.remoteRemoved', { name }),
    );
    if (ok) removeRemoteDialog = null;
  }
</script>

<DropdownMenu.Root bind:open={menuOpen}>
  <DropdownMenu.Trigger
    class="flex size-6 cursor-pointer items-center justify-center rounded-[4px] text-muted-foreground hover:bg-accent hover:text-foreground"
    title={t('gitTab.moreActions')}
    aria-label={t('gitTab.moreActions')}
    data-testid={`${testid}-more`}
  >
    <Ellipsis class="size-3.5" aria-hidden="true" />
  </DropdownMenu.Trigger>
  <DropdownMenu.Content class="min-w-56" align="end" data-testid={`${testid}-menu`}>
    <!-- View & Sort -->
    <DropdownMenu.Sub>
      <DropdownMenu.SubTrigger data-testid={`${testid}-menu-view-sort`}>
        <ArrowUpDown class="size-3.5" aria-hidden="true" />
        {t('gitTab.moreViewSort')}
      </DropdownMenu.SubTrigger>
      <DropdownMenu.SubContent class="min-w-48" data-testid={`${testid}-menu-view-sort-content`}>
        <DropdownMenu.Label>{t('gitTab.sortBy')}</DropdownMenu.Label>
        {#each SORT_OPTIONS as option (option.value)}
          <DropdownMenu.Item
            onSelect={() => onSortChange(option.value)}
            data-testid={`${testid}-menu-sort-${option.value}`}
          >
            <Check
              class="size-3.5 {sortBy === option.value ? 'opacity-100' : 'opacity-0'}"
              aria-hidden="true"
            />
            {t(option.labelKey)}
          </DropdownMenu.Item>
        {/each}
        <DropdownMenu.Separator />
        <DropdownMenu.Label>{t('gitTab.viewAs')}</DropdownMenu.Label>
        {#each VIEW_OPTIONS as option (option.value)}
          <DropdownMenu.Item
            onSelect={() => onViewChange(option.value)}
            data-testid={`${testid}-menu-view-${option.value}`}
          >
            <Check
              class="size-3.5 {viewMode === option.value ? 'opacity-100' : 'opacity-0'}"
              aria-hidden="true"
            />
            {t(option.labelKey)}
          </DropdownMenu.Item>
        {/each}
      </DropdownMenu.SubContent>
    </DropdownMenu.Sub>

    <DropdownMenu.Separator />

    <DropdownMenu.Item
      disabled={!canWrite}
      onSelect={() => void pull()}
      data-testid={`${testid}-menu-pull`}
    >
      <Download class="size-3.5" aria-hidden="true" />
      {t('gitTab.pull')}
    </DropdownMenu.Item>
    <DropdownMenu.Item
      disabled={!canWrite}
      onSelect={() => void pushNow(false)}
      data-testid={`${testid}-menu-push`}
    >
      <Upload class="size-3.5" aria-hidden="true" />
      {t('gitTab.push')}
    </DropdownMenu.Item>

    <!-- Checkout to… -->
    <DropdownMenu.Sub>
      <DropdownMenu.SubTrigger disabled={!canWrite} data-testid={`${testid}-menu-checkout-to`}>
        <CloudDownload class="size-3.5" aria-hidden="true" />
        {t('gitTab.checkoutTo')}
      </DropdownMenu.SubTrigger>
      <DropdownMenu.SubContent
        class="max-h-80 min-w-52 overflow-y-auto"
        data-testid={`${testid}-menu-checkout-to-content`}
      >
        {#if refsPending}
          <DropdownMenu.Label class="flex items-center gap-1.5">
            <Loader2 class="size-3.5 animate-spin" aria-hidden="true" />
            {t('gitTab.loadingRefs')}
          </DropdownMenu.Label>
        {:else}
          {#each localBranches as branch (branch.name)}
            <DropdownMenu.Item
              disabled={branch.isCurrent}
              onSelect={() => void checkoutRef(branch.name)}
              data-testid={`${testid}-menu-checkout-branch-${branch.name}`}
            >
              {#if branch.isCurrent}
                <Check class="size-3.5" aria-hidden="true" />
              {:else}
                <CloudDownload class="size-3.5 opacity-0" aria-hidden="true" />
              {/if}
              <span class="min-w-0 flex-1 truncate">{branch.name}</span>
            </DropdownMenu.Item>
          {/each}
          {#if remoteBranches.length > 0}
            <DropdownMenu.Separator />
            {#each remoteBranches as branch (branch.name)}
              <DropdownMenu.Item
                onSelect={() => void checkoutRemoteBranch(branch.name)}
                data-testid={`${testid}-menu-checkout-remote-${branch.name}`}
              >
                <CloudDownload class="size-3.5 text-muted-foreground" aria-hidden="true" />
                <span class="min-w-0 flex-1 truncate">{branch.name}</span>
              </DropdownMenu.Item>
            {/each}
          {/if}
          {#if tags.length > 0}
            <DropdownMenu.Separator />
            {#each tags as tag (tag.name)}
              <DropdownMenu.Item
                onSelect={() => void checkoutRef(tag.name)}
                data-testid={`${testid}-menu-checkout-tag-${tag.name}`}
              >
                <Tag class="size-3.5 text-muted-foreground" aria-hidden="true" />
                <span class="min-w-0 flex-1 truncate">{tag.name}</span>
              </DropdownMenu.Item>
            {/each}
          {/if}
          <DropdownMenu.Separator />
          <DropdownMenu.Item
            onSelect={() => openCreateBranch(true)}
            data-testid={`${testid}-menu-checkout-create`}
          >
            <Plus class="size-3.5" aria-hidden="true" />
            {t('gitTab.checkoutCreate')}
          </DropdownMenu.Item>
        {/if}
      </DropdownMenu.SubContent>
    </DropdownMenu.Sub>

    <DropdownMenu.Item
      disabled={!canWrite}
      onSelect={() => void fetchRemotes()}
      data-testid={`${testid}-menu-fetch`}
    >
      <RefreshCw class="size-3.5" aria-hidden="true" />
      {t('gitTab.fetch')}
    </DropdownMenu.Item>

    <DropdownMenu.Separator />

    <!-- Commit -->
    <DropdownMenu.Sub>
      <DropdownMenu.SubTrigger data-testid={`${testid}-menu-commit-group`}>
        <Check class="size-3.5" aria-hidden="true" />
        {t('gitTab.commitGroup')}
      </DropdownMenu.SubTrigger>
      <DropdownMenu.SubContent class="min-w-52" data-testid={`${testid}-menu-commit-content`}>
        <DropdownMenu.Item
          disabled={!canCommit}
          onSelect={() => onCommit('commit')}
          data-testid={`${testid}-menu-commit`}
        >
          {t('gitTab.commit')}
        </DropdownMenu.Item>
        <DropdownMenu.Item
          disabled={!canCommit}
          onSelect={() => onCommit('commitAll')}
          data-testid={`${testid}-menu-commit-all`}
        >
          {t('gitTab.commitAll')}
        </DropdownMenu.Item>
        <DropdownMenu.Item
          disabled={!canAmend}
          onSelect={() => onCommit('amend')}
          data-testid={`${testid}-menu-commit-amend`}
        >
          {t('gitTab.commitAmend')}
        </DropdownMenu.Item>
        <DropdownMenu.Item
          disabled={!canCommit}
          onSelect={() => onCommit('commitAndPush')}
          data-testid={`${testid}-menu-commit-push`}
        >
          {t('gitTab.commitAndPush')}
        </DropdownMenu.Item>
        <DropdownMenu.Separator />
        <DropdownMenu.Item
          variant="destructive"
          disabled={!canWrite || repoStatus?.head === null || repoStatus?.head === undefined}
          onSelect={askUndoCommit}
          data-testid={`${testid}-menu-undo-commit`}
        >
          <RotateCcw class="size-3.5" aria-hidden="true" />
          {t('gitTab.undoLastCommit')}
        </DropdownMenu.Item>
      </DropdownMenu.SubContent>
    </DropdownMenu.Sub>

    <!-- Changes -->
    <DropdownMenu.Sub>
      <DropdownMenu.SubTrigger data-testid={`${testid}-menu-changes-group`}>
        <Pencil class="size-3.5" aria-hidden="true" />
        {t('gitTab.changes')}
      </DropdownMenu.SubTrigger>
      <DropdownMenu.SubContent class="min-w-52" data-testid={`${testid}-menu-changes-content`}>
        <DropdownMenu.Item
          disabled={!canStageAll}
          onSelect={onStageAll}
          data-testid={`${testid}-menu-stage-all`}
        >
          <Plus class="size-3.5" aria-hidden="true" />
          {t('gitTab.stageAll')}
        </DropdownMenu.Item>
        <DropdownMenu.Item
          disabled={!canUnstageAll}
          onSelect={onUnstageAll}
          data-testid={`${testid}-menu-unstage-all`}
        >
          <Minus class="size-3.5" aria-hidden="true" />
          {t('gitTab.unstageAll')}
        </DropdownMenu.Item>
        <DropdownMenu.Item
          variant="destructive"
          disabled={!canDiscardAll}
          onSelect={onDiscardAll}
          data-testid={`${testid}-menu-discard-all`}
        >
          <RotateCcw class="size-3.5" aria-hidden="true" />
          {t('gitTab.discardAll')}
        </DropdownMenu.Item>
      </DropdownMenu.SubContent>
    </DropdownMenu.Sub>

    <!-- Pull, Push -->
    <DropdownMenu.Sub>
      <DropdownMenu.SubTrigger data-testid={`${testid}-menu-pull-push-group`}>
        <ArrowUpFromLine class="size-3.5" aria-hidden="true" />
        {t('gitTab.pullPushGroup')}
      </DropdownMenu.SubTrigger>
      <DropdownMenu.SubContent class="min-w-44" data-testid={`${testid}-menu-pull-push-content`}>
        <DropdownMenu.Item
          disabled={!canWrite}
          onSelect={() => void pull()}
          data-testid={`${testid}-menu-pull-2`}
        >
          <Download class="size-3.5" aria-hidden="true" />
          {t('gitTab.pull')}
        </DropdownMenu.Item>
        <DropdownMenu.Item
          disabled={!canWrite}
          onSelect={() => void pushNow(false)}
          data-testid={`${testid}-menu-push-2`}
        >
          <Upload class="size-3.5" aria-hidden="true" />
          {t('gitTab.push')}
        </DropdownMenu.Item>
        <DropdownMenu.Item
          disabled={!canWrite}
          onSelect={() => void sync()}
          data-testid={`${testid}-menu-sync`}
        >
          <ArrowDownToLine class="size-3.5" aria-hidden="true" />
          {t('gitTab.sync')}
        </DropdownMenu.Item>
        <DropdownMenu.Separator />
        <DropdownMenu.Item
          disabled={!canWrite}
          onSelect={() => void fetchRemotes()}
          data-testid={`${testid}-menu-fetch-2`}
        >
          <RefreshCw class="size-3.5" aria-hidden="true" />
          {t('gitTab.fetch')}
        </DropdownMenu.Item>
        <DropdownMenu.Item
          variant="destructive"
          disabled={!canWrite}
          onSelect={askForcePush}
          data-testid={`${testid}-menu-force-push`}
        >
          <Upload class="size-3.5" aria-hidden="true" />
          {t('gitTab.forcePush')}
        </DropdownMenu.Item>
      </DropdownMenu.SubContent>
    </DropdownMenu.Sub>

    <!-- Branch -->
    <DropdownMenu.Sub>
      <DropdownMenu.SubTrigger data-testid={`${testid}-menu-branch-group`}>
        <CloudDownload class="size-3.5" aria-hidden="true" />
        {t('gitTab.branchGroup')}
      </DropdownMenu.SubTrigger>
      <DropdownMenu.SubContent
        class="max-h-80 min-w-52 overflow-y-auto"
        data-testid={`${testid}-menu-branch-content`}
      >
        <DropdownMenu.Item
          disabled={!canWrite}
          onSelect={() => openCreateBranch(true)}
          data-testid={`${testid}-menu-branch-create`}
        >
          <Plus class="size-3.5" aria-hidden="true" />
          {t('gitTab.branchCreate')}
        </DropdownMenu.Item>
        <DropdownMenu.Item
          disabled={!canWrite || currentBranch === null}
          onSelect={openRenameBranch}
          data-testid={`${testid}-menu-branch-rename`}
        >
          <Pencil class="size-3.5" aria-hidden="true" />
          {t('gitTab.branchRename')}
        </DropdownMenu.Item>
        <DropdownMenu.Item
          variant="destructive"
          disabled={!canWrite || refsPending || otherLocalBranches.length === 0}
          onSelect={openDeleteBranch}
          data-testid={`${testid}-menu-branch-delete`}
        >
          <Trash2 class="size-3.5" aria-hidden="true" />
          {t('gitTab.branchDelete')}
        </DropdownMenu.Item>
        {#if localBranches.length > 0}
          <DropdownMenu.Separator />
          {#each localBranches as branch (branch.name)}
            <DropdownMenu.Item
              disabled={branch.isCurrent || !canWrite}
              onSelect={() => void checkoutRef(branch.name)}
              data-testid={`${testid}-menu-branch-item-${branch.name}`}
            >
              {#if branch.isCurrent}
                <Check class="size-3.5" aria-hidden="true" />
              {:else}
                <CloudDownload class="size-3.5 opacity-0" aria-hidden="true" />
              {/if}
              <span class="min-w-0 flex-1 truncate">{branch.name}</span>
            </DropdownMenu.Item>
          {/each}
        {/if}
        {#if remoteBranches.length > 0}
          <DropdownMenu.Separator />
          {#each remoteBranches as branch (branch.name)}
            <DropdownMenu.Item
              disabled={!canWrite}
              onSelect={() => void checkoutRemoteBranch(branch.name)}
              data-testid={`${testid}-menu-branch-remote-${branch.name}`}
            >
              <Globe class="size-3.5 text-muted-foreground" aria-hidden="true" />
              <span class="min-w-0 flex-1 truncate">{branch.name}</span>
            </DropdownMenu.Item>
          {/each}
        {/if}
      </DropdownMenu.SubContent>
    </DropdownMenu.Sub>

    <!-- Remote -->
    <DropdownMenu.Sub>
      <DropdownMenu.SubTrigger data-testid={`${testid}-menu-remote-group`}>
        <Globe class="size-3.5" aria-hidden="true" />
        {t('gitTab.remoteGroup')}
      </DropdownMenu.SubTrigger>
      <DropdownMenu.SubContent class="min-w-56" data-testid={`${testid}-menu-remote-content`}>
        {#if refsPending}
          <DropdownMenu.Label class="flex items-center gap-1.5">
            <Loader2 class="size-3.5 animate-spin" aria-hidden="true" />
            {t('gitTab.loadingRefs')}
          </DropdownMenu.Label>
        {:else if remotes.length === 0}
          <DropdownMenu.Label class="text-muted-foreground">
            {t('gitTab.remoteEmpty')}
          </DropdownMenu.Label>
        {:else}
          {#each remotes as remote (remote.name)}
            <DropdownMenu.Label
              class="flex items-center gap-1.5"
              title={remote.fetchUrl}
              data-testid={`${testid}-menu-remote-${remote.name}`}
            >
              <Globe class="size-3.5" aria-hidden="true" />
              <span class="shrink-0">{remote.name}</span>
              <span class="min-w-0 flex-1 truncate text-[11px] text-muted-foreground"
                >{remote.fetchUrl}</span
              >
            </DropdownMenu.Label>
          {/each}
        {/if}
        <DropdownMenu.Separator />
        <DropdownMenu.Item
          disabled={!canWrite}
          onSelect={openAddRemote}
          data-testid={`${testid}-menu-remote-add`}
        >
          <Plus class="size-3.5" aria-hidden="true" />
          {t('gitTab.remoteAdd')}
        </DropdownMenu.Item>
        <DropdownMenu.Item
          disabled={!canWrite || refsPending || remotes.length === 0}
          onSelect={openEditRemote}
          data-testid={`${testid}-menu-remote-edit`}
        >
          <Pencil class="size-3.5" aria-hidden="true" />
          {t('gitTab.remoteEdit')}
        </DropdownMenu.Item>
        <DropdownMenu.Item
          variant="destructive"
          disabled={!canWrite || refsPending || remotes.length === 0}
          onSelect={openRemoveRemote}
          data-testid={`${testid}-menu-remote-remove`}
        >
          <Trash2 class="size-3.5" aria-hidden="true" />
          {t('gitTab.remoteRemove')}
        </DropdownMenu.Item>
      </DropdownMenu.SubContent>
    </DropdownMenu.Sub>

    <!-- Stash -->
    <DropdownMenu.Sub>
      <DropdownMenu.SubTrigger data-testid={`${testid}-menu-stash-group`}>
        <Archive class="size-3.5" aria-hidden="true" />
        {t('gitTab.stashGroup')}
      </DropdownMenu.SubTrigger>
      <DropdownMenu.SubContent
        class="max-h-80 min-w-54 overflow-y-auto"
        data-testid={`${testid}-menu-stash-content`}
      >
        <DropdownMenu.Item
          disabled={!canWrite}
          onSelect={() => openStashDialog(false)}
          data-testid={`${testid}-menu-stash-push`}
        >
          <Archive class="size-3.5" aria-hidden="true" />
          {t('gitTab.stashPush')}
        </DropdownMenu.Item>
        <DropdownMenu.Item
          disabled={!canWrite}
          onSelect={() => openStashDialog(true)}
          data-testid={`${testid}-menu-stash-push-untracked`}
        >
          <Archive class="size-3.5" aria-hidden="true" />
          {t('gitTab.stashPushUntracked')}
        </DropdownMenu.Item>
        <DropdownMenu.Separator />
        {#if refsPending}
          <DropdownMenu.Label class="flex items-center gap-1.5">
            <Loader2 class="size-3.5 animate-spin" aria-hidden="true" />
            {t('gitTab.loadingRefs')}
          </DropdownMenu.Label>
        {:else if stashes.length === 0}
          <DropdownMenu.Label class="text-muted-foreground">
            {t('gitTab.stashEmpty')}
          </DropdownMenu.Label>
        {:else}
          {#each stashes as stash (stash.ref)}
            <DropdownMenu.Sub>
              <DropdownMenu.SubTrigger data-testid={`${testid}-menu-stash-${stash.index}`}>
                <span class="max-w-44 truncate">{stash.message || stash.ref}</span>
              </DropdownMenu.SubTrigger>
              <DropdownMenu.SubContent
                class="min-w-40"
                data-testid={`${testid}-menu-stash-actions-${stash.index}`}
              >
                <DropdownMenu.Item
                  onSelect={() => void openStashView(stash)}
                  data-testid={`${testid}-menu-stash-view-${stash.index}`}
                >
                  <Eye class="size-3.5" aria-hidden="true" />
                  {t('gitTab.stashView')}
                </DropdownMenu.Item>
                <DropdownMenu.Item
                  disabled={!canWrite}
                  onSelect={() => void applyStash(stash, false)}
                  data-testid={`${testid}-menu-stash-apply-${stash.index}`}
                >
                  <Archive class="size-3.5" aria-hidden="true" />
                  {t('gitTab.stashApply')}
                </DropdownMenu.Item>
                <DropdownMenu.Item
                  disabled={!canWrite}
                  onSelect={() => void applyStash(stash, true)}
                  data-testid={`${testid}-menu-stash-pop-${stash.index}`}
                >
                  <ArrowUpFromLine class="size-3.5" aria-hidden="true" />
                  {t('gitTab.stashPop')}
                </DropdownMenu.Item>
                <DropdownMenu.Item
                  variant="destructive"
                  disabled={!canWrite}
                  onSelect={() => askStashDrop(stash)}
                  data-testid={`${testid}-menu-stash-drop-${stash.index}`}
                >
                  <Trash2 class="size-3.5" aria-hidden="true" />
                  {t('gitTab.stashDrop')}
                </DropdownMenu.Item>
              </DropdownMenu.SubContent>
            </DropdownMenu.Sub>
          {/each}
        {/if}
      </DropdownMenu.SubContent>
    </DropdownMenu.Sub>

    <!-- Tags -->
    <DropdownMenu.Sub>
      <DropdownMenu.SubTrigger data-testid={`${testid}-menu-tags-group`}>
        <Tags class="size-3.5" aria-hidden="true" />
        {t('gitTab.tagGroup')}
      </DropdownMenu.SubTrigger>
      <DropdownMenu.SubContent
        class="max-h-80 min-w-48 overflow-y-auto"
        data-testid={`${testid}-menu-tags-content`}
      >
        <DropdownMenu.Item
          disabled={!canWrite}
          onSelect={openTagDialog}
          data-testid={`${testid}-menu-tag-create`}
        >
          <Plus class="size-3.5" aria-hidden="true" />
          {t('gitTab.tagCreate')}
        </DropdownMenu.Item>
        <DropdownMenu.Separator />
        {#if refsPending}
          <DropdownMenu.Label class="flex items-center gap-1.5">
            <Loader2 class="size-3.5 animate-spin" aria-hidden="true" />
            {t('gitTab.loadingRefs')}
          </DropdownMenu.Label>
        {:else if tags.length === 0}
          <DropdownMenu.Label class="text-muted-foreground">
            {t('gitTab.tagEmpty')}
          </DropdownMenu.Label>
        {:else}
          {#each tags as tag (tag.name)}
            <DropdownMenu.Sub>
              <DropdownMenu.SubTrigger data-testid={`${testid}-menu-tag-${tag.name}`}>
                <Tag class="size-3.5" aria-hidden="true" />
                <span class="max-w-40 truncate">{tag.name}</span>
              </DropdownMenu.SubTrigger>
              <DropdownMenu.SubContent
                class="min-w-40"
                data-testid={`${testid}-menu-tag-actions-${tag.name}`}
              >
                <DropdownMenu.Item
                  disabled={!canWrite}
                  onSelect={() => void checkoutRef(tag.name)}
                  data-testid={`${testid}-menu-tag-checkout-${tag.name}`}
                >
                  <CloudDownload class="size-3.5" aria-hidden="true" />
                  {t('gitTab.tagCheckout')}
                </DropdownMenu.Item>
                <DropdownMenu.Item
                  variant="destructive"
                  disabled={!canWrite}
                  onSelect={() => askTagDelete(tag)}
                  data-testid={`${testid}-menu-tag-delete-${tag.name}`}
                >
                  <Trash2 class="size-3.5" aria-hidden="true" />
                  {t('gitTab.tagDelete')}
                </DropdownMenu.Item>
              </DropdownMenu.SubContent>
            </DropdownMenu.Sub>
          {/each}
        {/if}
      </DropdownMenu.SubContent>
    </DropdownMenu.Sub>
  </DropdownMenu.Content>
</DropdownMenu.Root>

<!-- Branch create / rename -->
<Dialog
  bind:open={
    () => branchDialog !== null,
    (value) => {
      if (!value && !busy) branchDialog = null;
    }
  }
>
  <DialogContent class="max-w-md" data-testid={`${testid}-branch-dialog`}>
    <DialogHeader>
      <DialogTitle>
        {branchDialog?.mode === 'rename'
          ? t('gitTab.renameBranchTitle')
          : t('gitTab.createBranchTitle')}
      </DialogTitle>
    </DialogHeader>
    {#if branchDialog !== null}
      <form
        class="flex flex-col gap-3"
        onsubmit={(event) => {
          event.preventDefault();
          void submitBranchDialog();
        }}
      >
        <label class="flex flex-col gap-1 text-xs text-muted-foreground">
          {branchDialog.mode === 'rename' ? t('gitTab.newBranchName') : t('gitTab.branchName')}
          <input
            class="h-8 w-full rounded-[4px] border border-input bg-background px-2 text-[13px] text-foreground placeholder:text-muted-foreground/80 focus:border-ring focus:outline-none"
            value={branchDialog.name}
            placeholder="feature/my-branch"
            autocomplete="off"
            spellcheck="false"
            oninput={(event) => {
              if (branchDialog !== null) branchDialog.name = event.currentTarget.value;
            }}
            data-testid={`${testid}-branch-dialog-name`}
          />
        </label>
        {#if branchDialog.mode === 'create'}
          <label class="flex flex-col gap-1 text-xs text-muted-foreground">
            {t('gitTab.startPoint')}
            <input
              class="h-8 w-full rounded-[4px] border border-input bg-background px-2 text-[13px] text-foreground placeholder:text-muted-foreground/80 focus:border-ring focus:outline-none"
              value={branchDialog.startPoint}
              placeholder="HEAD"
              autocomplete="off"
              spellcheck="false"
              oninput={(event) => {
                if (branchDialog !== null) branchDialog.startPoint = event.currentTarget.value;
              }}
              data-testid={`${testid}-branch-dialog-start`}
            />
          </label>
          <label class="flex items-center gap-2 text-[13px] text-foreground">
            <input
              type="checkbox"
              class="size-3.5 accent-[var(--git-commit-button)]"
              checked={branchDialog.checkout}
              onchange={(event) => {
                if (branchDialog !== null) branchDialog.checkout = event.currentTarget.checked;
              }}
              data-testid={`${testid}-branch-dialog-checkout`}
            />
            {t('gitTab.checkoutAfterCreate')}
          </label>
        {/if}
        <DialogFooter>
          <Button
            variant="outline"
            disabled={busy}
            onclick={() => (branchDialog = null)}
            data-testid={`${testid}-branch-dialog-cancel`}
          >
            {t('common.cancel')}
          </Button>
          <Button type="submit" disabled={busy} data-testid={`${testid}-branch-dialog-confirm`}>
            {branchDialog.mode === 'rename'
              ? t('gitTab.renameAction')
              : t('gitTab.createBranchAction')}
          </Button>
        </DialogFooter>
      </form>
    {/if}
  </DialogContent>
</Dialog>

<!-- Delete branch -->
<Dialog
  bind:open={
    () => deleteBranch !== null,
    (value) => {
      if (!value && !busy) deleteBranch = null;
    }
  }
>
  <DialogContent class="max-w-md" data-testid={`${testid}-delete-branch-dialog`}>
    <DialogHeader>
      <DialogTitle>{t('gitTab.deleteBranchTitle')}</DialogTitle>
    </DialogHeader>
    {#if deleteBranch !== null}
      <form
        class="flex flex-col gap-3"
        onsubmit={(event) => {
          event.preventDefault();
          void submitDeleteBranch();
        }}
      >
        <label class="flex flex-col gap-1 text-xs text-muted-foreground">
          {t('gitTab.branchSelect')}
          <select
            class="h-8 w-full rounded-[4px] border border-input bg-background px-2 text-[13px] text-foreground focus:border-ring focus:outline-none"
            value={deleteBranch.name}
            onchange={(event) => {
              if (deleteBranch !== null) deleteBranch.name = event.currentTarget.value;
            }}
            data-testid={`${testid}-delete-branch-select`}
          >
            {#each otherLocalBranches as branch (branch.name)}
              <option value={branch.name}>{branch.name}</option>
            {/each}
          </select>
        </label>
        <label class="flex items-center gap-2 text-[13px] text-foreground">
          <input
            type="checkbox"
            class="size-3.5 accent-destructive"
            checked={deleteBranch.force}
            onchange={(event) => {
              if (deleteBranch !== null) deleteBranch.force = event.currentTarget.checked;
            }}
            data-testid={`${testid}-delete-branch-force`}
          />
          {t('gitTab.forceDeleteBranch')}
        </label>
        <p class="text-xs text-muted-foreground">
          {t('gitTab.deleteBranchBody', { name: deleteBranch.name })}
        </p>
        <DialogFooter>
          <Button
            variant="outline"
            disabled={busy}
            onclick={() => (deleteBranch = null)}
            data-testid={`${testid}-delete-branch-cancel`}
          >
            {t('common.cancel')}
          </Button>
          <Button
            type="submit"
            variant="destructive"
            disabled={busy}
            data-testid={`${testid}-delete-branch-confirm`}
          >
            {t('gitTab.deleteBranchAction')}
          </Button>
        </DialogFooter>
      </form>
    {/if}
  </DialogContent>
</Dialog>

<!-- Stash changes -->
<Dialog
  bind:open={
    () => stashDialog !== null,
    (value) => {
      if (!value && !busy) stashDialog = null;
    }
  }
>
  <DialogContent class="max-w-md" data-testid={`${testid}-stash-dialog`}>
    <DialogHeader>
      <DialogTitle>{t('gitTab.stashDialogTitle')}</DialogTitle>
    </DialogHeader>
    {#if stashDialog !== null}
      <form
        class="flex flex-col gap-3"
        onsubmit={(event) => {
          event.preventDefault();
          void submitStashDialog();
        }}
      >
        <label class="flex flex-col gap-1 text-xs text-muted-foreground">
          {t('gitTab.stashMessage')}
          <input
            class="h-8 w-full rounded-[4px] border border-input bg-background px-2 text-[13px] text-foreground placeholder:text-muted-foreground/80 focus:border-ring focus:outline-none"
            value={stashDialog.message}
            autocomplete="off"
            oninput={(event) => {
              if (stashDialog !== null) stashDialog.message = event.currentTarget.value;
            }}
            data-testid={`${testid}-stash-dialog-message`}
          />
        </label>
        <label class="flex items-center gap-2 text-[13px] text-foreground">
          <input
            type="checkbox"
            class="size-3.5 accent-[var(--git-commit-button)]"
            checked={stashDialog.includeUntracked}
            onchange={(event) => {
              if (stashDialog !== null) stashDialog.includeUntracked = event.currentTarget.checked;
            }}
            data-testid={`${testid}-stash-dialog-untracked`}
          />
          {t('gitTab.includeUntracked')}
        </label>
        <DialogFooter>
          <Button
            variant="outline"
            disabled={busy}
            onclick={() => (stashDialog = null)}
            data-testid={`${testid}-stash-dialog-cancel`}
          >
            {t('common.cancel')}
          </Button>
          <Button type="submit" disabled={busy} data-testid={`${testid}-stash-dialog-confirm`}>
            {t('gitTab.stashAction')}
          </Button>
        </DialogFooter>
      </form>
    {/if}
  </DialogContent>
</Dialog>

<!-- View stash -->
<Dialog
  bind:open={
    () => stashView !== null,
    (value) => {
      if (!value) closeStashView();
    }
  }
>
  <DialogContent class="max-w-xl" data-testid={`${testid}-stash-view-dialog`}>
    <DialogHeader>
      <DialogTitle>
        {stashView !== null
          ? stashView.stash.message || stashView.stash.ref
          : t('gitTab.stashFilesTitle')}
      </DialogTitle>
    </DialogHeader>
    {#if stashView !== null}
      {#if stashView.loading}
        <div class="flex items-center gap-2 text-xs text-muted-foreground">
          <Loader2 class="size-3.5 animate-spin" aria-hidden="true" />
          {t('gitTab.stashFilesLoading')}
        </div>
      {:else if stashView.error !== null}
        <p class="text-xs text-destructive" data-testid={`${testid}-stash-view-error`}>
          {stashView.error}
        </p>
      {:else if stashView.entries.length === 0}
        <p class="text-xs text-muted-foreground" data-testid={`${testid}-stash-view-empty`}>
          {t('gitTab.stashFilesEmpty')}
        </p>
      {:else}
        <div class="max-h-80 overflow-y-auto" role="list">
          {#each stashView.entries as entry, index (`${entry.commitHash}:${entry.file.path}`)}
            <GitFileRow
              path={entry.file.path}
              originalPath={entry.file.originalPath}
              status={entry.file.status}
              onOpen={() => {
                if (stashView !== null) openStashFile(stashView.stash, entry);
              }}
              testid={`${testid}-stash-view-file-${index}`}
            />
          {/each}
        </div>
        {#if stashView.truncated}
          <p class="text-[11px] text-muted-foreground">
            {t('gitTab.truncated', { count: stashView.entries.length })}
          </p>
        {/if}
      {/if}
    {/if}
    <DialogFooter>
      <Button variant="outline" onclick={closeStashView} data-testid={`${testid}-stash-view-close`}>
        {t('common.close')}
      </Button>
    </DialogFooter>
  </DialogContent>
</Dialog>

<!-- Create tag -->
<Dialog
  bind:open={
    () => tagDialog !== null,
    (value) => {
      if (!value && !busy) tagDialog = null;
    }
  }
>
  <DialogContent class="max-w-md" data-testid={`${testid}-tag-dialog`}>
    <DialogHeader>
      <DialogTitle>{t('gitTab.createTagTitle')}</DialogTitle>
    </DialogHeader>
    {#if tagDialog !== null}
      <form
        class="flex flex-col gap-3"
        onsubmit={(event) => {
          event.preventDefault();
          void submitTagDialog();
        }}
      >
        <label class="flex flex-col gap-1 text-xs text-muted-foreground">
          {t('gitTab.tagName')}
          <input
            class="h-8 w-full rounded-[4px] border border-input bg-background px-2 text-[13px] text-foreground placeholder:text-muted-foreground/80 focus:border-ring focus:outline-none"
            value={tagDialog.name}
            placeholder="v1.0.0"
            autocomplete="off"
            spellcheck="false"
            oninput={(event) => {
              if (tagDialog !== null) tagDialog.name = event.currentTarget.value;
            }}
            data-testid={`${testid}-tag-dialog-name`}
          />
        </label>
        <label class="flex flex-col gap-1 text-xs text-muted-foreground">
          {t('gitTab.tagMessage')}
          <input
            class="h-8 w-full rounded-[4px] border border-input bg-background px-2 text-[13px] text-foreground placeholder:text-muted-foreground/80 focus:border-ring focus:outline-none"
            value={tagDialog.message}
            autocomplete="off"
            oninput={(event) => {
              if (tagDialog !== null) tagDialog.message = event.currentTarget.value;
            }}
            data-testid={`${testid}-tag-dialog-message`}
          />
        </label>
        <label class="flex flex-col gap-1 text-xs text-muted-foreground">
          {t('gitTab.tagTarget')}
          <input
            class="h-8 w-full rounded-[4px] border border-input bg-background px-2 text-[13px] text-foreground placeholder:text-muted-foreground/80 focus:border-ring focus:outline-none"
            value={tagDialog.target}
            placeholder="HEAD"
            autocomplete="off"
            spellcheck="false"
            oninput={(event) => {
              if (tagDialog !== null) tagDialog.target = event.currentTarget.value;
            }}
            data-testid={`${testid}-tag-dialog-target`}
          />
        </label>
        <DialogFooter>
          <Button
            variant="outline"
            disabled={busy}
            onclick={() => (tagDialog = null)}
            data-testid={`${testid}-tag-dialog-cancel`}
          >
            {t('common.cancel')}
          </Button>
          <Button type="submit" disabled={busy} data-testid={`${testid}-tag-dialog-confirm`}>
            {t('gitTab.createTagAction')}
          </Button>
        </DialogFooter>
      </form>
    {/if}
  </DialogContent>
</Dialog>

<!-- Add / edit remote -->
<Dialog
  bind:open={
    () => remoteDialog !== null,
    (value) => {
      if (!value && !busy) remoteDialog = null;
    }
  }
>
  <DialogContent class="max-w-md" data-testid={`${testid}-remote-dialog`}>
    <DialogHeader>
      <DialogTitle>
        {remoteDialog?.mode === 'edit' ? t('gitTab.editRemoteTitle') : t('gitTab.addRemoteTitle')}
      </DialogTitle>
    </DialogHeader>
    {#if remoteDialog !== null}
      <form
        class="flex flex-col gap-3"
        onsubmit={(event) => {
          event.preventDefault();
          void submitRemoteDialog();
        }}
      >
        {#if remoteDialog.mode === 'edit'}
          <label class="flex flex-col gap-1 text-xs text-muted-foreground">
            {t('gitTab.remoteSelect')}
            <select
              class="h-8 w-full rounded-[4px] border border-input bg-background px-2 text-[13px] text-foreground focus:border-ring focus:outline-none"
              value={remoteDialog.name}
              onchange={onRemoteDialogSelect}
              data-testid={`${testid}-remote-dialog-select`}
            >
              {#each remotes as remote (remote.name)}
                <option value={remote.name}>{remote.name}</option>
              {/each}
            </select>
          </label>
        {:else}
          <label class="flex flex-col gap-1 text-xs text-muted-foreground">
            {t('gitTab.remoteName')}
            <input
              class="h-8 w-full rounded-[4px] border border-input bg-background px-2 text-[13px] text-foreground placeholder:text-muted-foreground/80 focus:border-ring focus:outline-none"
              value={remoteDialog.name}
              placeholder="origin"
              autocomplete="off"
              spellcheck="false"
              oninput={(event) => {
                if (remoteDialog !== null) remoteDialog.name = event.currentTarget.value;
              }}
              data-testid={`${testid}-remote-dialog-name`}
            />
          </label>
        {/if}
        <label class="flex flex-col gap-1 text-xs text-muted-foreground">
          {t('gitTab.remoteUrl')}
          <input
            class="h-8 w-full rounded-[4px] border border-input bg-background px-2 text-[13px] text-foreground placeholder:text-muted-foreground/80 focus:border-ring focus:outline-none"
            value={remoteDialog.url}
            placeholder="git@github.com:org/repo.git"
            autocomplete="off"
            spellcheck="false"
            oninput={(event) => {
              if (remoteDialog !== null) remoteDialog.url = event.currentTarget.value;
            }}
            data-testid={`${testid}-remote-dialog-url`}
          />
        </label>
        <DialogFooter>
          <Button
            variant="outline"
            disabled={busy}
            onclick={() => (remoteDialog = null)}
            data-testid={`${testid}-remote-dialog-cancel`}
          >
            {t('common.cancel')}
          </Button>
          <Button type="submit" disabled={busy} data-testid={`${testid}-remote-dialog-confirm`}>
            {remoteDialog.mode === 'edit' ? t('gitTab.saveAction') : t('gitTab.addAction')}
          </Button>
        </DialogFooter>
      </form>
    {/if}
  </DialogContent>
</Dialog>

<!-- Remove remote -->
<Dialog
  bind:open={
    () => removeRemoteDialog !== null,
    (value) => {
      if (!value && !busy) removeRemoteDialog = null;
    }
  }
>
  <DialogContent class="max-w-md" data-testid={`${testid}-remove-remote-dialog`}>
    <DialogHeader>
      <DialogTitle>{t('gitTab.removeRemoteTitle')}</DialogTitle>
    </DialogHeader>
    {#if removeRemoteDialog !== null}
      <form
        class="flex flex-col gap-3"
        onsubmit={(event) => {
          event.preventDefault();
          void submitRemoveRemote();
        }}
      >
        <label class="flex flex-col gap-1 text-xs text-muted-foreground">
          {t('gitTab.remoteSelect')}
          <select
            class="h-8 w-full rounded-[4px] border border-input bg-background px-2 text-[13px] text-foreground focus:border-ring focus:outline-none"
            value={removeRemoteDialog.name}
            onchange={(event) => {
              if (removeRemoteDialog !== null) {
                removeRemoteDialog.name = event.currentTarget.value;
              }
            }}
            data-testid={`${testid}-remove-remote-select`}
          >
            {#each remotes as remote (remote.name)}
              <option value={remote.name}>{remote.name}</option>
            {/each}
          </select>
        </label>
        <p class="text-xs text-muted-foreground">
          {t('gitTab.removeRemoteBody', { name: removeRemoteDialog.name })}
        </p>
        <DialogFooter>
          <Button
            variant="outline"
            disabled={busy}
            onclick={() => (removeRemoteDialog = null)}
            data-testid={`${testid}-remove-remote-cancel`}
          >
            {t('common.cancel')}
          </Button>
          <Button
            type="submit"
            variant="destructive"
            disabled={busy}
            data-testid={`${testid}-remove-remote-confirm`}
          >
            {t('gitTab.removeAction')}
          </Button>
        </DialogFooter>
      </form>
    {/if}
  </DialogContent>
</Dialog>

<!-- Generic destructive confirmation (undo commit / force push / drop stash / delete tag) -->
<Dialog
  bind:open={
    () => confirmState !== null,
    (value) => {
      if (!value && !confirmRunning) confirmState = null;
    }
  }
>
  <DialogContent class="max-w-md" data-testid={`${testid}-confirm-dialog`}>
    <DialogHeader>
      <DialogTitle>{confirmState?.title ?? ''}</DialogTitle>
    </DialogHeader>
    <p class="text-sm text-muted-foreground" data-testid={`${testid}-confirm-body`}>
      {confirmState?.body ?? ''}
    </p>
    <DialogFooter>
      <Button
        variant="outline"
        disabled={confirmRunning}
        onclick={() => (confirmState = null)}
        data-testid={`${testid}-confirm-cancel`}
      >
        {t('common.cancel')}
      </Button>
      <Button
        variant={confirmState?.danger === true ? 'destructive' : 'default'}
        disabled={confirmRunning}
        onclick={() => void runConfirm()}
        data-testid={`${testid}-confirm-action`}
      >
        {confirmState?.actionLabel ?? ''}
      </Button>
    </DialogFooter>
  </DialogContent>
</Dialog>
