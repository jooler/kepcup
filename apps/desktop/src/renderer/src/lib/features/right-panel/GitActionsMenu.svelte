<script lang="ts">
  import { untrack } from 'svelte';
  import {
    Check,
    CloudDownload,
    CloudUpload,
    Ellipsis,
    Loader2,
    Minus,
    Plus,
    RotateCcw,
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
  import { planGitPush, type GitMenuCommitMode, type GitSortBy, type GitViewMode } from './git-tab';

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
    onCommit: (mode: GitMenuCommitMode) => void;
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
    { value: 'name', labelKey: 'gitTab.sortByName' },
    { value: 'path', labelKey: 'gitTab.sortByPath' },
    { value: 'status', labelKey: 'gitTab.sortByStatus' },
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
    mode: 'all' | 'untracked' | 'staged';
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
    name: string;
    url: string;
  }
  interface WorktreeDialogState {
    path: string;
    branch: string;
    commitish: string;
  }
  interface PickerItem {
    key: string;
    label: string;
    hint?: string;
    disabled?: boolean;
  }
  interface PickerState {
    title: string;
    items: PickerItem[];
    onPick: (key: string) => void | Promise<void>;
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
  let refSeq = 0;
  let opKey = $state<string | null>(null);

  let branchDialog = $state<BranchDialogState | null>(null);
  let deleteBranch = $state<DeleteBranchState | null>(null);
  let stashDialog = $state<StashDialogState | null>(null);
  let stashView = $state<StashViewState | null>(null);
  let stashViewSeq = 0;
  let tagDialog = $state<TagDialogState | null>(null);
  let remoteDialog = $state<RemoteDialogState | null>(null);
  let worktreeDialog = $state<WorktreeDialogState | null>(null);
  let picker = $state<PickerState | null>(null);
  let confirmState = $state<ConfirmState | null>(null);
  let confirmRunning = $state(false);

  const busy = $derived(opKey !== null);
  const interactionsDisabled = $derived(actionsDisabled || busy);
  const canWrite = $derived(!writesDisabled && !interactionsDisabled);
  const currentBranch = $derived(repoStatus?.branch ?? null);
  const localBranches = $derived(branches.filter((branch) => !branch.isRemote));
  const remoteBranches = $derived(branches.filter((branch) => branch.isRemote));
  const otherLocalBranches = $derived(localBranches.filter((branch) => !branch.isCurrent));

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
    if (
      (code === 'GIT_WRITE_FAILED' || code === 'INVALID_INPUT') &&
      typeof detail === 'string' &&
      detail.length > 0
    ) {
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
    } catch (error) {
      if (seq !== refSeq) return;
      toast.error(errorMessage(error, 'gitTab.loadFailed'));
    }
  }

  async function ensureRefs(): Promise<boolean> {
    if (!refsLoaded) await loadRefs();
    return refsLoaded;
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

  function splitRemoteBranch(name: string): { remote: string; branch: string } | null {
    const matched = remotes.find((remote) => name.startsWith(`${remote.name}/`));
    if (matched === undefined) return null;
    return { remote: matched.name, branch: name.slice(matched.name.length + 1) };
  }

  function openPicker(
    title: string,
    items: PickerItem[],
    onPick: (key: string) => void | Promise<void>,
  ): void {
    if (items.length === 0) {
      toast.info(t('gitTab.pickEmpty'));
      return;
    }
    picker = { title, items, onPick };
  }

  async function choosePicker(key: string): Promise<void> {
    const state = picker;
    if (state === null) return;
    picker = null;
    await state.onPick(key);
  }

  // --- network operations ------------------------------------------------------

  async function pull(
    options: { rebase?: boolean; remote?: string; branch?: string } = {},
  ): Promise<boolean> {
    return await runOp(
      () =>
        callGit('git.pull', {
          conversationId,
          rebase: options.rebase === true,
          ...(options.remote !== undefined ? { remote: options.remote } : {}),
          ...(options.branch !== undefined ? { branch: options.branch } : {}),
        }),
      'gitTab.pullFailed',
      t('gitTab.pullSuccess'),
    );
  }

  async function fetchNow(
    options: { remote?: string; prune?: boolean; all?: boolean } = {},
  ): Promise<void> {
    await runOp(
      () =>
        callGit('git.fetch', {
          conversationId,
          ...(options.remote !== undefined ? { remote: options.remote } : {}),
          prune: options.prune === true,
          all: options.all === true,
        }),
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

  async function sync(rebase: boolean): Promise<void> {
    if (repoStatus === null) return;
    if (!(await ensureRefs())) return;
    if (repoStatus.upstream === null) {
      await pushNow(false);
      return;
    }
    const ok = await pull({ rebase });
    if (ok) await pushNow(false);
  }

  async function fetchDefault(): Promise<void> {
    if (!(await ensureRefs())) return;
    if (remotes.length === 0) {
      toast.error(t('gitTab.noRemoteFetch'));
      return;
    }
    if (remotes.length === 1) {
      await fetchNow();
      return;
    }
    openPicker(
      t('gitTab.remotePickFetchTitle'),
      [
        ...remotes.map((remote) => ({
          key: `remote:${remote.name}`,
          label: remote.name,
          hint: remote.fetchUrl,
        })),
        { key: 'all', label: t('gitTab.fetchAll') },
      ],
      async (key) => {
        if (key === 'all') await fetchNow({ all: true });
        else await fetchNow({ remote: key.slice('remote:'.length) });
      },
    );
  }

  async function fetchPrune(): Promise<void> {
    if (!(await ensureRefs())) return;
    if (remotes.length === 0) {
      toast.error(t('gitTab.noRemoteFetch'));
      return;
    }
    await fetchNow({ prune: true });
  }

  async function fetchAll(): Promise<void> {
    if (!(await ensureRefs())) return;
    if (remotes.length === 0) {
      toast.error(t('gitTab.noRemoteFetch'));
      return;
    }
    await fetchNow({ all: true });
  }

  async function pullFrom(): Promise<void> {
    if (!(await ensureRefs())) return;
    if (remotes.length === 0) {
      toast.error(t('gitTab.noRemotePull'));
      return;
    }
    const chooseBranch = (remote: string): void => {
      const items = remoteBranches
        .filter((branch) => branch.name.startsWith(`${remote}/`))
        .map((branch) => ({
          key: branch.name.slice(remote.length + 1),
          label: branch.name.slice(remote.length + 1),
        }));
      openPicker(t('gitTab.pullBranchPickTitle'), items, async (branch) => {
        await pull({ remote, branch });
      });
    };
    if (remotes.length === 1) {
      chooseBranch(remotes[0]!.name);
      return;
    }
    openPicker(
      t('gitTab.remotePickPullTitle'),
      remotes.map((remote) => ({ key: remote.name, label: remote.name, hint: remote.fetchUrl })),
      chooseBranch,
    );
  }

  async function pushTo(): Promise<void> {
    if (repoStatus === null) return;
    if (!(await ensureRefs())) return;
    if (repoStatus.detached || repoStatus.branch === null) {
      toast.error(t('gitTab.pushNoBranch'));
      return;
    }
    if (remotes.length === 0) {
      toast.error(t('gitTab.noRemotePush'));
      return;
    }
    const branch = repoStatus.branch;
    openPicker(
      t('gitTab.remotePickPushTitle'),
      remotes.map((remote) => ({ key: remote.name, label: remote.name, hint: remote.pushUrl })),
      async (remote) => {
        await runOp(
          () =>
            callGit('git.push', {
              conversationId,
              remote,
              branch,
              setUpstream: false,
              force: false,
            }),
          'gitTab.pushFailed',
          t('gitTab.pushSuccess'),
        );
      },
    );
  }

  async function publishBranch(): Promise<void> {
    if (repoStatus === null) return;
    if (!(await ensureRefs())) return;
    if (repoStatus.detached || repoStatus.branch === null) {
      toast.error(t('gitTab.pushNoBranch'));
      return;
    }
    if (remotes.length === 0) {
      toast.error(t('gitTab.noRemotePublish'));
      return;
    }
    const branch = repoStatus.branch;
    const publishTo = (remote: string): Promise<boolean> =>
      runOp(
        () =>
          callGit('git.push', {
            conversationId,
            remote,
            branch,
            setUpstream: true,
            force: false,
          }),
        'gitTab.publishFailed',
        t('gitTab.published', { branch }),
      );
    if (remotes.length === 1) {
      await publishTo(remotes[0]!.name);
      return;
    }
    openPicker(
      t('gitTab.remotePickPublishTitle', { branch }),
      remotes.map((remote) => ({ key: remote.name, label: remote.name, hint: remote.pushUrl })),
      async (remote) => {
        await publishTo(remote);
      },
    );
  }

  // --- checkout / branch / merge / rebase ------------------------------------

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

  async function checkoutTo(): Promise<void> {
    if (!(await ensureRefs())) return;
    openPicker(
      t('gitTab.checkoutPickTitle'),
      [
        { key: 'action:create', label: t('gitTab.branchCreate') },
        { key: 'action:createFrom', label: t('gitTab.branchCreateFrom') },
        ...localBranches.map((branch) => ({
          key: `local:${branch.name}`,
          label: branch.name,
          ...(branch.isCurrent ? { hint: t('gitTab.currentBranchTag') } : {}),
        })),
        ...remoteBranches.map((branch) => ({ key: `remote:${branch.name}`, label: branch.name })),
        ...tags.map((tag) => ({ key: `tag:${tag.name}`, label: tag.name })),
      ],
      async (key) => {
        if (key === 'action:create') {
          openCreateBranch(true);
          return;
        }
        if (key === 'action:createFrom') {
          await createBranchFrom();
          return;
        }
        if (key.startsWith('local:')) {
          await checkoutRef(key.slice('local:'.length));
          return;
        }
        if (key.startsWith('remote:')) {
          await checkoutRemoteBranch(key.slice('remote:'.length));
          return;
        }
        if (key.startsWith('tag:')) await checkoutRef(key.slice('tag:'.length));
      },
    );
  }

  async function mergeRef(): Promise<void> {
    if (!(await ensureRefs())) return;
    openPicker(
      t('gitTab.mergePickTitle'),
      [
        ...otherLocalBranches.map((branch) => ({
          key: `local:${branch.name}`,
          label: branch.name,
        })),
        ...remoteBranches.map((branch) => ({ key: `remote:${branch.name}`, label: branch.name })),
        ...tags.map((tag) => ({ key: `tag:${tag.name}`, label: tag.name })),
      ],
      async (key) => {
        const ref = key.slice(key.indexOf(':') + 1);
        await runOp(
          () => callGit('git.merge', { conversationId, ref }),
          'gitTab.mergeFailed',
          t('gitTab.merged', { ref }),
        );
      },
    );
  }

  async function rebaseRef(): Promise<void> {
    if (!(await ensureRefs())) return;
    openPicker(
      t('gitTab.rebasePickTitle'),
      [
        ...otherLocalBranches.map((branch) => ({
          key: `local:${branch.name}`,
          label: branch.name,
        })),
        ...remoteBranches.map((branch) => ({ key: `remote:${branch.name}`, label: branch.name })),
      ],
      async (key) => {
        const ref = key.slice(key.indexOf(':') + 1);
        await runOp(
          () => callGit('git.rebase', { conversationId, ref }),
          'gitTab.rebaseFailed',
          t('gitTab.rebased', { ref }),
        );
      },
    );
  }

  async function abortRebase(): Promise<void> {
    await runOp(
      () => callGit('git.rebaseAbort', { conversationId }),
      'gitTab.rebaseAbortFailed',
      t('gitTab.rebaseAborted'),
    );
  }

  // --- branch dialogs -----------------------------------------------------------

  function openCreateBranch(checkout = true): void {
    branchDialog = { mode: 'create', name: '', startPoint: '', checkout, oldName: null };
  }

  async function createBranchFrom(): Promise<void> {
    if (!(await ensureRefs())) return;
    openPicker(
      t('gitTab.branchFromPickTitle'),
      [
        { key: 'HEAD', label: 'HEAD' },
        ...localBranches.map((branch) => ({ key: `local:${branch.name}`, label: branch.name })),
        ...remoteBranches.map((branch) => ({ key: `remote:${branch.name}`, label: branch.name })),
        ...tags.map((tag) => ({ key: `tag:${tag.name}`, label: tag.name })),
      ],
      (key) => {
        const startPoint =
          key.startsWith('local:') || key.startsWith('remote:') || key.startsWith('tag:')
            ? key.slice(key.indexOf(':') + 1)
            : key;
        branchDialog = {
          mode: 'create',
          name: '',
          startPoint,
          checkout: true,
          oldName: null,
        };
      },
    );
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

  // --- delete branch dialogs ----------------------------------------------------

  async function openDeleteBranch(): Promise<void> {
    if (!(await ensureRefs())) return;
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

  async function deleteRemoteBranchPick(): Promise<void> {
    if (!(await ensureRefs())) return;
    openPicker(
      t('gitTab.remoteBranchPickTitle'),
      remoteBranches.map((branch) => ({ key: branch.name, label: branch.name })),
      (name) => {
        const parts = splitRemoteBranch(name);
        if (parts === null) return;
        confirmState = {
          title: t('gitTab.branchDeleteRemoteTitle'),
          body: t('gitTab.branchDeleteRemoteBody', { name }),
          actionLabel: t('gitTab.branchDeleteRemoteAction'),
          danger: true,
          run: () =>
            runOp(
              () =>
                callGit('git.branchDeleteRemote', {
                  conversationId,
                  remote: parts.remote,
                  branch: parts.branch,
                }),
              'gitTab.branchDeleteRemoteFailed',
              t('gitTab.branchRemoteDeleted', { name }),
            ),
        };
      },
    );
  }

  // --- stash dialogs -----------------------------------------------------------

  function openStashDialog(mode: StashDialogState['mode']): void {
    if (repoStatus === null) return;
    if (mode === 'staged') {
      if (!repoStatus.files.some((entry) => entry.staged)) {
        toast.info(t('gitTab.stashStagedEmpty'));
        return;
      }
    } else if (repoStatus.files.length === 0) {
      toast.info(t('gitTab.stashNoChanges'));
      return;
    }
    stashDialog = { message: '', mode };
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
        includeUntracked: dialog.mode === 'untracked',
        staged: dialog.mode === 'staged',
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

  async function applyLatestStash(pop: boolean): Promise<void> {
    if (!(await ensureRefs())) return;
    const latest = stashes[0];
    if (latest === undefined) {
      toast.info(t('gitTab.stashEmpty'));
      return;
    }
    await applyStash(latest, pop);
  }

  const STASH_PICK_TITLE: Record<'apply' | 'pop' | 'drop' | 'view', MessageKey> = {
    apply: 'gitTab.stashPickApplyTitle',
    pop: 'gitTab.stashPickPopTitle',
    drop: 'gitTab.stashPickDropTitle',
    view: 'gitTab.stashPickViewTitle',
  };

  async function pickStash(action: 'apply' | 'pop' | 'drop' | 'view'): Promise<void> {
    if (!(await ensureRefs())) return;
    if (stashes.length === 0) {
      toast.info(t('gitTab.stashEmpty'));
      return;
    }
    openPicker(
      t(STASH_PICK_TITLE[action]),
      stashes.map((stash) => ({
        key: String(stash.index),
        label: stash.message.length > 0 ? stash.message : stash.ref,
      })),
      async (key) => {
        const stash = stashes.find((entry) => entry.index === Number(key));
        if (stash === undefined) return;
        if (action === 'view') {
          await openStashView(stash);
          return;
        }
        if (action === 'drop') {
          askStashDrop(stash);
          return;
        }
        await applyStash(stash, action === 'pop');
      },
    );
  }

  async function dropAllStashes(): Promise<void> {
    if (!(await ensureRefs())) return;
    if (stashes.length === 0) {
      toast.info(t('gitTab.stashEmpty'));
      return;
    }
    confirmState = {
      title: t('gitTab.stashDropAllTitle'),
      body: t('gitTab.stashDropAllBody', { count: stashes.length }),
      actionLabel: t('gitTab.stashDropAllAction'),
      danger: true,
      run: () =>
        runOp(
          () => callGit('git.stashDropAll', { conversationId }),
          'gitTab.stashDropAllFailed',
          t('gitTab.stashDroppedAll'),
        ),
    };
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

  // --- tag dialogs --------------------------------------------------------------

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

  async function pickTagDelete(): Promise<void> {
    if (!(await ensureRefs())) return;
    if (tags.length === 0) {
      toast.info(t('gitTab.tagEmpty'));
      return;
    }
    openPicker(
      t('gitTab.tagPickDeleteTitle'),
      tags.map((tag) => ({ key: tag.name, label: tag.name })),
      (name) => {
        confirmState = {
          title: t('gitTab.deleteTagTitle'),
          body: t('gitTab.deleteTagBody', { name }),
          actionLabel: t('gitTab.deleteTagAction'),
          danger: true,
          run: () =>
            runOp(
              () => callGit('git.tagDelete', { conversationId, name }),
              'gitTab.tagDeleteFailed',
              t('gitTab.tagDeleted', { name }),
            ),
        };
      },
    );
  }

  async function deleteRemoteTag(): Promise<void> {
    if (!(await ensureRefs())) return;
    if (remotes.length === 0) {
      toast.error(t('gitTab.noRemotePush'));
      return;
    }
    const chooseTag = async (remote: string): Promise<void> => {
      let remoteTags: string[];
      try {
        const result = await callGit<{ tags: string[] }>('git.tagListRemote', {
          conversationId,
          remote,
        });
        remoteTags = result.tags;
      } catch (error) {
        toast.error(errorMessage(error, 'gitTab.tagDeleteRemoteFailed'));
        return;
      }
      openPicker(
        t('gitTab.remoteTagPickTitle'),
        remoteTags.map((name) => ({ key: name, label: name })),
        (name) => {
          confirmState = {
            title: t('gitTab.tagDeleteRemoteTitle'),
            body: t('gitTab.tagDeleteRemoteBody', { name, remote }),
            actionLabel: t('gitTab.tagDeleteRemoteAction'),
            danger: true,
            run: () =>
              runOp(
                () => callGit('git.tagDeleteRemote', { conversationId, remote, name }),
                'gitTab.tagDeleteRemoteFailed',
                t('gitTab.tagRemoteDeleted', { name }),
              ),
          };
        },
      );
    };
    if (remotes.length === 1) {
      await chooseTag(remotes[0]!.name);
      return;
    }
    openPicker(
      t('gitTab.remotePickDeleteTagTitle'),
      remotes.map((remote) => ({ key: remote.name, label: remote.name, hint: remote.fetchUrl })),
      chooseTag,
    );
  }

  async function pushTags(): Promise<void> {
    if (!(await ensureRefs())) return;
    if (remotes.length === 0) {
      toast.error(t('gitTab.noRemotePush'));
      return;
    }
    await runOp(
      () => callGit('git.pushTags', { conversationId }),
      'gitTab.pushTagsFailed',
      t('gitTab.tagsPushed'),
    );
  }

  // --- remote dialogs ----------------------------------------------------------

  function openAddRemote(): void {
    remoteDialog = { name: '', url: '' };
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
      () => callGit('git.remoteAdd', { conversationId, name, url }),
      'gitTab.remoteFailed',
      t('gitTab.remoteAdded', { name }),
    );
    if (ok) {
      remoteDialog = null;
      // VS Code fetches the freshly added remote so its refs appear immediately.
      void callGit('git.fetch', { conversationId, remote: name })
        .then(() => {
          onChanged();
          void loadRefs();
        })
        .catch(() => undefined);
    }
  }

  async function removeRemotePick(): Promise<void> {
    if (!(await ensureRefs())) return;
    if (remotes.length === 0) {
      toast.info(t('gitTab.remoteEmpty'));
      return;
    }
    openPicker(
      t('gitTab.remotePickRemoveTitle'),
      remotes.map((remote) => ({ key: remote.name, label: remote.name, hint: remote.fetchUrl })),
      async (name) => {
        await runOp(
          () => callGit('git.remoteRemove', { conversationId, name }),
          'gitTab.remoteFailed',
          t('gitTab.remoteRemoved', { name }),
        );
      },
    );
  }

  // --- worktree dialog ----------------------------------------------------------

  function openWorktreeDialog(): void {
    worktreeDialog = { path: '', branch: '', commitish: '' };
  }

  async function submitWorktreeDialog(): Promise<void> {
    const dialog = worktreeDialog;
    if (dialog === null || busy) return;
    const worktreePath = dialog.path.trim();
    if (worktreePath.length === 0) {
      toast.error(t('gitTab.formInvalid'));
      return;
    }
    const branch = dialog.branch.trim();
    const commitish = dialog.commitish.trim();
    const ok = await runOp(
      () =>
        callGit('git.worktreeCreate', {
          conversationId,
          path: worktreePath,
          ...(branch.length > 0 ? { branch } : {}),
          ...(commitish.length > 0 ? { commitish } : {}),
        }),
      'gitTab.worktreeCreateFailed',
      t('gitTab.worktreeCreated', { path: worktreePath }),
    );
    if (ok) worktreeDialog = null;
  }

  // --- generic confirm ----------------------------------------------------------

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
  <DropdownMenu.Content class="min-w-60" align="end" data-testid={`${testid}-menu`}>
    <!-- 0_view&sort: View & Sort -->
    <DropdownMenu.Sub>
      <DropdownMenu.SubTrigger data-testid={`${testid}-menu-view-sort`}>
        {t('gitTab.moreViewSort')}
      </DropdownMenu.SubTrigger>
      <DropdownMenu.SubContent class="min-w-56" data-testid={`${testid}-menu-view-sort-content`}>
        <DropdownMenu.Item
          onSelect={() => onViewChange('list')}
          data-testid={`${testid}-menu-view-list`}
        >
          <Check
            class="size-3.5 {viewMode === 'list' ? 'opacity-100' : 'opacity-0'}"
            aria-hidden="true"
          />
          {t('gitTab.viewAsList')}
        </DropdownMenu.Item>
        <DropdownMenu.Item
          onSelect={() => onViewChange('tree')}
          data-testid={`${testid}-menu-view-tree`}
        >
          <Check
            class="size-3.5 {viewMode === 'tree' ? 'opacity-100' : 'opacity-0'}"
            aria-hidden="true"
          />
          {t('gitTab.viewAsTree')}
        </DropdownMenu.Item>
        <DropdownMenu.Separator />
        {#each SORT_OPTIONS as option (option.value)}
          <DropdownMenu.Item
            disabled={viewMode === 'tree'}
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
      </DropdownMenu.SubContent>
    </DropdownMenu.Sub>

    <DropdownMenu.Separator />

    <!-- 1_header: Pull / Push / [Clone skipped] / Checkout to... / Fetch -->
    <DropdownMenu.Item
      disabled={!canWrite}
      onSelect={() => void pull()}
      data-testid={`${testid}-menu-pull`}
    >
      {t('gitTab.pull')}
    </DropdownMenu.Item>
    <DropdownMenu.Item
      disabled={!canWrite}
      onSelect={() => void pushNow(false)}
      data-testid={`${testid}-menu-push`}
    >
      {t('gitTab.push')}
    </DropdownMenu.Item>
    <DropdownMenu.Item
      disabled={!canWrite}
      onSelect={() => void checkoutTo()}
      data-testid={`${testid}-menu-checkout-to`}
    >
      {t('gitTab.checkoutTo')}
    </DropdownMenu.Item>
    <DropdownMenu.Item
      disabled={!canWrite}
      onSelect={() => void fetchDefault()}
      data-testid={`${testid}-menu-fetch`}
    >
      {t('gitTab.fetch')}
    </DropdownMenu.Item>

    <DropdownMenu.Separator />

    <!-- 2_main@1: Commit -->
    <DropdownMenu.Sub>
      <DropdownMenu.SubTrigger data-testid={`${testid}-menu-commit-group`}>
        {t('gitTab.commitGroup')}
      </DropdownMenu.SubTrigger>
      <DropdownMenu.SubContent class="min-w-56" data-testid={`${testid}-menu-commit-content`}>
        <DropdownMenu.Item
          disabled={!canCommit}
          onSelect={() => onCommit('commit')}
          data-testid={`${testid}-menu-commit`}
        >
          <Check class="size-3.5" aria-hidden="true" />
          {t('gitTab.commit')}
        </DropdownMenu.Item>
        <DropdownMenu.Item
          disabled={!canCommit}
          onSelect={() => onCommit('commitStaged')}
          data-testid={`${testid}-menu-commit-staged`}
        >
          {t('gitTab.commitStaged')}
        </DropdownMenu.Item>
        <DropdownMenu.Item
          disabled={!canCommit}
          onSelect={() => onCommit('commitAll')}
          data-testid={`${testid}-menu-commit-all`}
        >
          {t('gitTab.commitAll')}
        </DropdownMenu.Item>
        <DropdownMenu.Item
          disabled={!canWrite || !repoStatus?.head}
          onSelect={askUndoCommit}
          data-testid={`${testid}-menu-undo-commit`}
        >
          {t('gitTab.undoLastCommit')}
        </DropdownMenu.Item>
        {#if repoStatus?.rebaseInProgress === true}
          <DropdownMenu.Item
            disabled={!canWrite}
            onSelect={() => void abortRebase()}
            data-testid={`${testid}-menu-rebase-abort`}
          >
            {t('gitTab.rebaseAbort')}
          </DropdownMenu.Item>
        {/if}
        <DropdownMenu.Separator />
        <DropdownMenu.Item
          disabled={!canAmend}
          onSelect={() => onCommit('commitAmend')}
          data-testid={`${testid}-menu-commit-amend`}
        >
          <Check class="size-3.5" aria-hidden="true" />
          {t('gitTab.commitAmend')}
        </DropdownMenu.Item>
        <DropdownMenu.Item
          disabled={!canAmend}
          onSelect={() => onCommit('commitStagedAmend')}
          data-testid={`${testid}-menu-commit-staged-amend`}
        >
          {t('gitTab.commitStagedAmend')}
        </DropdownMenu.Item>
        <DropdownMenu.Item
          disabled={!canAmend}
          onSelect={() => onCommit('commitAllAmend')}
          data-testid={`${testid}-menu-commit-all-amend`}
        >
          {t('gitTab.commitAllAmend')}
        </DropdownMenu.Item>
        <DropdownMenu.Separator />
        <DropdownMenu.Item
          disabled={!canCommit}
          onSelect={() => onCommit('commitSigned')}
          data-testid={`${testid}-menu-commit-signed`}
        >
          <Check class="size-3.5" aria-hidden="true" />
          {t('gitTab.commitSigned')}
        </DropdownMenu.Item>
        <DropdownMenu.Item
          disabled={!canCommit}
          onSelect={() => onCommit('commitStagedSigned')}
          data-testid={`${testid}-menu-commit-staged-signed`}
        >
          {t('gitTab.commitStagedSigned')}
        </DropdownMenu.Item>
        <DropdownMenu.Item
          disabled={!canCommit}
          onSelect={() => onCommit('commitAllSigned')}
          data-testid={`${testid}-menu-commit-all-signed`}
        >
          {t('gitTab.commitAllSigned')}
        </DropdownMenu.Item>
      </DropdownMenu.SubContent>
    </DropdownMenu.Sub>

    <!-- 2_main@2: Changes -->
    <DropdownMenu.Sub>
      <DropdownMenu.SubTrigger data-testid={`${testid}-menu-changes-group`}>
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
          disabled={!canDiscardAll}
          onSelect={onDiscardAll}
          data-testid={`${testid}-menu-discard-all`}
        >
          <RotateCcw class="size-3.5" aria-hidden="true" />
          {t('gitTab.discardAll')}
        </DropdownMenu.Item>
      </DropdownMenu.SubContent>
    </DropdownMenu.Sub>

    <!-- 2_main@3: Pull, Push -->
    <DropdownMenu.Sub>
      <DropdownMenu.SubTrigger data-testid={`${testid}-menu-pull-push-group`}>
        {t('gitTab.pullPushGroup')}
      </DropdownMenu.SubTrigger>
      <DropdownMenu.SubContent class="min-w-52" data-testid={`${testid}-menu-pull-push-content`}>
        <DropdownMenu.Item
          disabled={!canWrite}
          onSelect={() => void sync(false)}
          data-testid={`${testid}-menu-sync`}
        >
          {t('gitTab.sync')}
        </DropdownMenu.Item>
        <DropdownMenu.Item
          disabled={!canWrite}
          onSelect={() => void sync(true)}
          data-testid={`${testid}-menu-sync-rebase`}
        >
          {t('gitTab.syncRebase')}
        </DropdownMenu.Item>
        <DropdownMenu.Separator />
        <DropdownMenu.Item
          disabled={!canWrite}
          onSelect={() => void pull()}
          data-testid={`${testid}-menu-pull-2`}
        >
          {t('gitTab.pull')}
        </DropdownMenu.Item>
        <DropdownMenu.Item
          disabled={!canWrite}
          onSelect={() => void pull({ rebase: true })}
          data-testid={`${testid}-menu-pull-rebase`}
        >
          {t('gitTab.pullRebase')}
        </DropdownMenu.Item>
        <DropdownMenu.Item
          disabled={!canWrite}
          onSelect={() => void pullFrom()}
          data-testid={`${testid}-menu-pull-from`}
        >
          {t('gitTab.pullFrom')}
        </DropdownMenu.Item>
        <DropdownMenu.Separator />
        <DropdownMenu.Item
          disabled={!canWrite}
          onSelect={() => void pushNow(false)}
          data-testid={`${testid}-menu-push-2`}
        >
          {t('gitTab.push')}
        </DropdownMenu.Item>
        <DropdownMenu.Item
          disabled={!canWrite}
          onSelect={() => void pushTo()}
          data-testid={`${testid}-menu-push-to`}
        >
          {t('gitTab.pushTo')}
        </DropdownMenu.Item>
        <DropdownMenu.Separator />
        <DropdownMenu.Item
          disabled={!canWrite}
          onSelect={() => void fetchDefault()}
          data-testid={`${testid}-menu-fetch-2`}
        >
          {t('gitTab.fetch')}
        </DropdownMenu.Item>
        <DropdownMenu.Item
          disabled={!canWrite}
          onSelect={() => void fetchPrune()}
          data-testid={`${testid}-menu-fetch-prune`}
        >
          {t('gitTab.fetchPrune')}
        </DropdownMenu.Item>
        <DropdownMenu.Item
          disabled={!canWrite}
          onSelect={() => void fetchAll()}
          data-testid={`${testid}-menu-fetch-all`}
        >
          <CloudDownload class="size-3.5" aria-hidden="true" />
          {t('gitTab.fetchAll')}
        </DropdownMenu.Item>
      </DropdownMenu.SubContent>
    </DropdownMenu.Sub>

    <!-- 2_main@4: Branch -->
    <DropdownMenu.Sub>
      <DropdownMenu.SubTrigger data-testid={`${testid}-menu-branch-group`}>
        {t('gitTab.branchGroup')}
      </DropdownMenu.SubTrigger>
      <DropdownMenu.SubContent
        class="max-h-80 min-w-52 overflow-y-auto"
        data-testid={`${testid}-menu-branch-content`}
      >
        <DropdownMenu.Item
          disabled={!canWrite}
          onSelect={() => void mergeRef()}
          data-testid={`${testid}-menu-merge`}
        >
          {t('gitTab.merge')}
        </DropdownMenu.Item>
        <DropdownMenu.Item
          disabled={!canWrite}
          onSelect={() => void rebaseRef()}
          data-testid={`${testid}-menu-rebase`}
        >
          {t('gitTab.rebase')}
        </DropdownMenu.Item>
        <DropdownMenu.Separator />
        <DropdownMenu.Item
          disabled={!canWrite}
          onSelect={() => openCreateBranch(true)}
          data-testid={`${testid}-menu-branch-create`}
        >
          {t('gitTab.branchCreate')}
        </DropdownMenu.Item>
        <DropdownMenu.Item
          disabled={!canWrite}
          onSelect={() => void createBranchFrom()}
          data-testid={`${testid}-menu-branch-create-from`}
        >
          {t('gitTab.branchCreateFrom')}
        </DropdownMenu.Item>
        <DropdownMenu.Separator />
        <DropdownMenu.Item
          disabled={!canWrite || currentBranch === null}
          onSelect={openRenameBranch}
          data-testid={`${testid}-menu-branch-rename`}
        >
          {t('gitTab.branchRename')}
        </DropdownMenu.Item>
        <DropdownMenu.Item
          disabled={!canWrite}
          onSelect={() => void openDeleteBranch()}
          data-testid={`${testid}-menu-branch-delete`}
        >
          {t('gitTab.branchDelete')}
        </DropdownMenu.Item>
        <DropdownMenu.Item
          disabled={!canWrite}
          onSelect={() => void deleteRemoteBranchPick()}
          data-testid={`${testid}-menu-branch-delete-remote`}
        >
          {t('gitTab.branchDeleteRemote')}
        </DropdownMenu.Item>
        <DropdownMenu.Separator />
        <DropdownMenu.Item
          disabled={!canWrite}
          onSelect={() => void publishBranch()}
          data-testid={`${testid}-menu-publish-branch`}
        >
          <CloudUpload class="size-3.5" aria-hidden="true" />
          {t('gitTab.publishBranch')}
        </DropdownMenu.Item>
      </DropdownMenu.SubContent>
    </DropdownMenu.Sub>

    <!-- 2_main@5: Remote -->
    <DropdownMenu.Sub>
      <DropdownMenu.SubTrigger data-testid={`${testid}-menu-remote-group`}>
        {t('gitTab.remoteGroup')}
      </DropdownMenu.SubTrigger>
      <DropdownMenu.SubContent class="min-w-48" data-testid={`${testid}-menu-remote-content`}>
        <DropdownMenu.Item
          disabled={!canWrite}
          onSelect={openAddRemote}
          data-testid={`${testid}-menu-remote-add`}
        >
          {t('gitTab.remoteAdd')}
        </DropdownMenu.Item>
        <DropdownMenu.Item
          disabled={!canWrite}
          onSelect={() => void removeRemotePick()}
          data-testid={`${testid}-menu-remote-remove`}
        >
          {t('gitTab.remoteRemove')}
        </DropdownMenu.Item>
      </DropdownMenu.SubContent>
    </DropdownMenu.Sub>

    <!-- 2_main@6: Stash -->
    <DropdownMenu.Sub>
      <DropdownMenu.SubTrigger data-testid={`${testid}-menu-stash-group`}>
        {t('gitTab.stashGroup')}
      </DropdownMenu.SubTrigger>
      <DropdownMenu.SubContent class="min-w-56" data-testid={`${testid}-menu-stash-content`}>
        <DropdownMenu.Item
          disabled={!canWrite}
          onSelect={() => openStashDialog('all')}
          data-testid={`${testid}-menu-stash`}
        >
          {t('gitTab.stashPush')}
        </DropdownMenu.Item>
        <DropdownMenu.Item
          disabled={!canWrite}
          onSelect={() => openStashDialog('untracked')}
          data-testid={`${testid}-menu-stash-untracked`}
        >
          {t('gitTab.stashPushUntracked')}
        </DropdownMenu.Item>
        <DropdownMenu.Item
          disabled={!canWrite}
          onSelect={() => openStashDialog('staged')}
          data-testid={`${testid}-menu-stash-staged`}
        >
          {t('gitTab.stashStaged')}
        </DropdownMenu.Item>
        <DropdownMenu.Separator />
        <DropdownMenu.Item
          disabled={!canWrite}
          onSelect={() => void applyLatestStash(false)}
          data-testid={`${testid}-menu-stash-apply-latest`}
        >
          {t('gitTab.stashApplyLatest')}
        </DropdownMenu.Item>
        <DropdownMenu.Item
          disabled={!canWrite}
          onSelect={() => void pickStash('apply')}
          data-testid={`${testid}-menu-stash-apply`}
        >
          {t('gitTab.stashApply')}
        </DropdownMenu.Item>
        <DropdownMenu.Separator />
        <DropdownMenu.Item
          disabled={!canWrite}
          onSelect={() => void applyLatestStash(true)}
          data-testid={`${testid}-menu-stash-pop-latest`}
        >
          {t('gitTab.stashPopLatest')}
        </DropdownMenu.Item>
        <DropdownMenu.Item
          disabled={!canWrite}
          onSelect={() => void pickStash('pop')}
          data-testid={`${testid}-menu-stash-pop`}
        >
          {t('gitTab.stashPop')}
        </DropdownMenu.Item>
        <DropdownMenu.Separator />
        <DropdownMenu.Item
          disabled={!canWrite}
          onSelect={() => void pickStash('drop')}
          data-testid={`${testid}-menu-stash-drop`}
        >
          {t('gitTab.stashDrop')}
        </DropdownMenu.Item>
        <DropdownMenu.Item
          disabled={!canWrite}
          onSelect={() => void dropAllStashes()}
          data-testid={`${testid}-menu-stash-drop-all`}
        >
          {t('gitTab.stashDropAll')}
        </DropdownMenu.Item>
        <DropdownMenu.Separator />
        <DropdownMenu.Item
          disabled={actionsDisabled}
          onSelect={() => void pickStash('view')}
          data-testid={`${testid}-menu-stash-view`}
        >
          {t('gitTab.stashView')}
        </DropdownMenu.Item>
      </DropdownMenu.SubContent>
    </DropdownMenu.Sub>

    <!-- 2_main@7: Tags -->
    <DropdownMenu.Sub>
      <DropdownMenu.SubTrigger data-testid={`${testid}-menu-tags-group`}>
        {t('gitTab.tagGroup')}
      </DropdownMenu.SubTrigger>
      <DropdownMenu.SubContent class="min-w-52" data-testid={`${testid}-menu-tags-content`}>
        <DropdownMenu.Item
          disabled={!canWrite}
          onSelect={openTagDialog}
          data-testid={`${testid}-menu-tag-create`}
        >
          <Plus class="size-3.5" aria-hidden="true" />
          {t('gitTab.tagCreate')}
        </DropdownMenu.Item>
        <DropdownMenu.Item
          disabled={!canWrite}
          onSelect={() => void pickTagDelete()}
          data-testid={`${testid}-menu-tag-delete`}
        >
          {t('gitTab.tagDelete')}
        </DropdownMenu.Item>
        <DropdownMenu.Item
          disabled={!canWrite}
          onSelect={() => void deleteRemoteTag()}
          data-testid={`${testid}-menu-tag-delete-remote`}
        >
          {t('gitTab.tagDeleteRemote')}
        </DropdownMenu.Item>
        <DropdownMenu.Separator />
        <DropdownMenu.Item
          disabled={!canWrite}
          onSelect={() => void pushTags()}
          data-testid={`${testid}-menu-push-tags`}
        >
          {t('gitTab.pushTags')}
        </DropdownMenu.Item>
      </DropdownMenu.SubContent>
    </DropdownMenu.Sub>

    <!-- 2_main@8: Worktrees -->
    <DropdownMenu.Sub>
      <DropdownMenu.SubTrigger data-testid={`${testid}-menu-worktrees-group`}>
        {t('gitTab.worktreeGroup')}
      </DropdownMenu.SubTrigger>
      <DropdownMenu.SubContent class="min-w-48" data-testid={`${testid}-menu-worktrees-content`}>
        <DropdownMenu.Item
          disabled={!canWrite}
          onSelect={openWorktreeDialog}
          data-testid={`${testid}-menu-worktree-create`}
        >
          {t('gitTab.worktreeCreate')}
        </DropdownMenu.Item>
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
      <DialogTitle>
        {stashDialog?.mode === 'staged'
          ? t('gitTab.stashStaged')
          : stashDialog?.mode === 'untracked'
            ? t('gitTab.stashPushUntracked')
            : t('gitTab.stashDialogTitle')}
      </DialogTitle>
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

<!-- Add remote -->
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
      <DialogTitle>{t('gitTab.addRemoteTitle')}</DialogTitle>
    </DialogHeader>
    {#if remoteDialog !== null}
      <form
        class="flex flex-col gap-3"
        onsubmit={(event) => {
          event.preventDefault();
          void submitRemoteDialog();
        }}
      >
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
            {t('gitTab.addAction')}
          </Button>
        </DialogFooter>
      </form>
    {/if}
  </DialogContent>
</Dialog>

<!-- Create worktree -->
<Dialog
  bind:open={
    () => worktreeDialog !== null,
    (value) => {
      if (!value && !busy) worktreeDialog = null;
    }
  }
>
  <DialogContent class="max-w-md" data-testid={`${testid}-worktree-dialog`}>
    <DialogHeader>
      <DialogTitle>{t('gitTab.worktreeDialogTitle')}</DialogTitle>
    </DialogHeader>
    {#if worktreeDialog !== null}
      <form
        class="flex flex-col gap-3"
        onsubmit={(event) => {
          event.preventDefault();
          void submitWorktreeDialog();
        }}
      >
        <label class="flex flex-col gap-1 text-xs text-muted-foreground">
          {t('gitTab.worktreePath')}
          <input
            class="h-8 w-full rounded-[4px] border border-input bg-background px-2 text-[13px] text-foreground placeholder:text-muted-foreground/80 focus:border-ring focus:outline-none"
            value={worktreeDialog.path}
            placeholder="/path/to/worktree"
            autocomplete="off"
            spellcheck="false"
            oninput={(event) => {
              if (worktreeDialog !== null) worktreeDialog.path = event.currentTarget.value;
            }}
            data-testid={`${testid}-worktree-dialog-path`}
          />
        </label>
        <label class="flex flex-col gap-1 text-xs text-muted-foreground">
          {t('gitTab.worktreeBranch')}
          <input
            class="h-8 w-full rounded-[4px] border border-input bg-background px-2 text-[13px] text-foreground placeholder:text-muted-foreground/80 focus:border-ring focus:outline-none"
            value={worktreeDialog.branch}
            placeholder="feature/my-branch"
            autocomplete="off"
            spellcheck="false"
            oninput={(event) => {
              if (worktreeDialog !== null) worktreeDialog.branch = event.currentTarget.value;
            }}
            data-testid={`${testid}-worktree-dialog-branch`}
          />
        </label>
        <label class="flex flex-col gap-1 text-xs text-muted-foreground">
          {t('gitTab.worktreeCommitish')}
          <input
            class="h-8 w-full rounded-[4px] border border-input bg-background px-2 text-[13px] text-foreground placeholder:text-muted-foreground/80 focus:border-ring focus:outline-none"
            value={worktreeDialog.commitish}
            placeholder="HEAD"
            autocomplete="off"
            spellcheck="false"
            oninput={(event) => {
              if (worktreeDialog !== null) worktreeDialog.commitish = event.currentTarget.value;
            }}
            data-testid={`${testid}-worktree-dialog-commitish`}
          />
        </label>
        <DialogFooter>
          <Button
            variant="outline"
            disabled={busy}
            onclick={() => (worktreeDialog = null)}
            data-testid={`${testid}-worktree-dialog-cancel`}
          >
            {t('common.cancel')}
          </Button>
          <Button type="submit" disabled={busy} data-testid={`${testid}-worktree-dialog-confirm`}>
            {t('gitTab.worktreeCreateAction')}
          </Button>
        </DialogFooter>
      </form>
    {/if}
  </DialogContent>
</Dialog>

<!-- Quick-pick style list picker -->
<Dialog
  bind:open={
    () => picker !== null,
    (value) => {
      if (!value) picker = null;
    }
  }
>
  <DialogContent class="max-w-md" data-testid={`${testid}-picker-dialog`}>
    <DialogHeader>
      <DialogTitle>{picker?.title ?? ''}</DialogTitle>
    </DialogHeader>
    {#if picker !== null}
      <div class="max-h-80 overflow-y-auto" data-testid={`${testid}-picker-list`}>
        {#each picker.items as item (item.key)}
          <button
            type="button"
            class="flex w-full cursor-pointer items-center gap-2 rounded-[4px] px-2 py-1.5 text-left text-[13px] text-foreground hover:bg-accent disabled:cursor-default disabled:opacity-40"
            disabled={item.disabled === true}
            onclick={() => void choosePicker(item.key)}
            data-testid={`${testid}-picker-${item.key}`}
          >
            <span class="min-w-0 flex-1 truncate">{item.label}</span>
            {#if item.hint !== undefined && item.hint.length > 0}
              <span class="max-w-40 shrink-0 truncate text-[11px] text-muted-foreground"
                >{item.hint}</span
              >
            {/if}
          </button>
        {/each}
      </div>
    {/if}
    <DialogFooter>
      <Button
        variant="outline"
        onclick={() => (picker = null)}
        data-testid={`${testid}-picker-cancel`}
      >
        {t('common.cancel')}
      </Button>
    </DialogFooter>
  </DialogContent>
</Dialog>

<!-- Generic destructive confirmation (undo commit / drop stash / delete tag / delete remote branch) -->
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
