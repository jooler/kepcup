<script lang="ts">
  import { untrack } from 'svelte';
  import { onMount } from 'svelte';
  import { Ellipsis, Loader2 } from '@lucide/svelte';
  import { toast } from 'svelte-sonner';
  import {
    AppError,
    pluginsSubmissionDraftEventPayloadSchema,
    type PluginSubmissionDraft,
    type PluginsSubmissionDraftStartOutput,
    type PluginsSubmissionDraftsListOutput,
    type ReadmeMediaTransferResult,
  } from '@kepcup/shared';
  import { errorText, i18n, t } from '$lib/i18n';
  import { core } from '$lib/rpc/client.svelte';
  import { Button } from '$lib/components/ui/button';
  import { Badge } from '$lib/components/ui/badge';
  import { Input } from '$lib/components/ui/input';
  import { Label } from '$lib/components/ui/label';
  import { Textarea } from '$lib/components/ui/textarea';
  import * as DropdownMenu from '$lib/components/ui/dropdown-menu/index.js';
  import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogHeader,
    DialogTitle,
  } from '$lib/components/ui/dialog';
  import {
    getConnectAccountApi,
    parseConnectAccountError,
  } from '../connect-account/platform-connect-account';
  import {
    getConnectPluginsApi,
    type ConnectPluginsApi,
    type MyPlugin,
  } from '../connect-account/platform-connect-plugins';
  import { formatBytes } from '../settings/mcpb-install';
  import {
    applyDraftEvent,
    canEditMyPlugin,
    canSubmitDraftNow,
    canSubmitVersionFor,
    canUnpublishMyPlugin,
    canWithdrawMyPlugin,
    draftDetailActions,
    draftStatusLabelKey,
    draftTitle,
    hostingExpiresText,
    mineDialogCloseComplete,
    mineDialogInitialState,
    mineDialogOpen,
    mineDialogRequestClose,
    newPluginIdTaken,
    newSubmissionStartInput,
    pickPluginPackageFile,
    readmeMediaReasonKey,
    removeDraftFromList,
    reselectDraftStartInput,
    reviewTransitionApproved,
    reviewTransitionToastKey,
    shortReadmeMediaUrl,
    sortMyPlugins,
    upsertDraft,
    validateMinePassword,
    versionSubmissionStartInput,
    withTransferredReadme,
    type DraftStartInput,
    type MineDialogState,
  } from './mine-view';
  import {
    MINE_TABS,
    bucketMine,
    collectReviewTransitions,
    isPendingReview,
    isPinnedAwaitingRemote,
    mineTabEmptyKey,
    mineTabLabelKey,
    nextPinnedReviewId,
    pendingReviewCount,
    pendingReviewKey,
    pluginBadgeKey,
    type MineTab,
    type ReviewTransition,
  } from './mine-tabs';
  import { submissionReviewPoller } from './submission-review-poller';
  import {
    autoSubmitSecondsRemaining,
    submissionAutoSubmitter,
    type SubmittedEvent,
  } from './submission-auto-submitter.svelte';

  /**
   * 「设置 → KepCup Connect → 我的插件」（设计 72 §7 第 2 条；原扩展中心「我的」
   * 页签，2027-01-01 迁入 Connect 设置）：
   *
   * 四个子页签——已上架 / 审核中 / 待投稿 / 失败：
   * - 待投稿：本地待投稿条目（PluginSubmissionDraft，core 落盘 + 后台预审）。
   *   「投稿新插件」只选 .kepcup 文件，选定后立刻建条目并打开详情页；预审在 core
   *   后台继续（离开详情页 / 切 tab / 关页面都不中断），期间右上角状态为「本地审核中…」。
   *   通过 → 5 秒倒计时后由全局调度器（submission-auto-submitter）自动提交服务端（弹框开着
   *   以当时表单值为准，否则默认不加密 / 不带 README），卡片与详情显示倒计时、主按钮为
   *   「立即提交」可提前触发；失败 → 主按钮「重新选择文件」，右侧「…」可删除条目。
   *   提交成功（自动或手动）后关闭详情页、切到「审核中」并把该插件置顶。
   * - 审核中：服务端待审插件（pending_review / 带 pendingVersion）；所有展示「审查中」
   *   状态的地方（页签计数 / 卡片 / 详情）共用 submissionReviewPoller 轮询，
   *   结果返回时按迁移弹提示，被拒的条目落入「失败」页签。
   * - 失败：服务端审核被拒（rejected）的插件；卡片可点开详情，重新选择文件后关闭
   *   详情页并跳到「待投稿」（新草稿排第一）。
   * - 已上架：published / unpublished 插件（编辑 / 投稿新版本 / 下架）。
   *
   * 登录态门控：未登录也能选文件跑本地预审；只有「提交审核」需要登录 Connect。
   */

  let auth = $state<'loading' | 'signed-out' | 'ready' | 'unavailable'>('loading');
  let api = $state<ConnectPluginsApi | null>(null);
  let items = $state<MyPlugin[]>([]);
  let drafts = $state<PluginSubmissionDraft[]>([]);
  let loading = $state(false);
  let error = $state<string | null>(null);
  let busy = $state<string | null>(null);
  let startingDraft = $state(false);
  let activeTab = $state<MineTab>('listed');
  let pinnedReviewId = $state<string | null>(null);
  /** 置顶时刻（判断刚提交的插件是否仍在等待出现宽限期内）。 */
  let pinnedAt = 0;
  /** 列表请求序号：晚到的旧响应直接丢弃，避免把已拿到的审核结果暂回退。 */
  let remoteSeq = 0;

  // open 与 form 分离：关闭时先收起弹框，等退场动画结束（onOpenChangeComplete(false)）
  // 再清空 form，避免动画期间内容已被卸载、只剩空壳淡出。
  let dialog = $state<MineDialogState>(mineDialogInitialState());
  let dialogOpen = $derived(dialog.open);
  let form = $derived(dialog.form);
  let saving = $state(false);
  /** 倒计时展示用的时钟（只在有待自动提交的草稿时每秒刷新）。 */
  let countdownNow = $state(Date.now());
  let transferringMedia = $state(false);
  let formError = $state<string | null>(null);
  let encrypted = $state(false);
  let password = $state('');
  let passwordConfirm = $state('');
  let readmeMarkdown = $state('');
  let releaseNotes = $state('');
  let editName = $state('');
  let editDescription = $state('');
  let editReadme = $state('');
  // 详情目标在提交 / 删除后立即从列表消失；保留最近一次快照让退场动画期间内容不空。
  let lastDraft = $state<PluginSubmissionDraft | null>(null);
  let lastRemote = $state<MyPlugin | null>(null);

  const buckets = $derived(bucketMine(items, drafts, pinnedReviewId));
  const tabCounts: Record<MineTab, number> = $derived({
    listed: buckets.listed.length,
    reviewing: buckets.reviewing.length,
    drafts: buckets.drafts.length + buckets.withdrawn.length,
    failed: buckets.failed.length,
  });
  const remoteItems = $derived(
    activeTab === 'listed'
      ? buckets.listed
      : activeTab === 'reviewing'
        ? buckets.reviewing
        : activeTab === 'failed'
          ? buckets.failed
          : [],
  );
  const pendingKey = $derived(pendingReviewKey(items));
  // 刚提交、服务端列表还没读到时也算待审：保持轮询直到它出现或被拒 / 宽限期超限清除。
  const pollPendingCount = $derived(
    pendingReviewCount(items) + (isPinnedAwaitingRemote(pinnedReviewId, items) ? 1 : 0),
  );
  const dialogDraft = $derived.by(() => {
    const current = form;
    if (current === null || current.kind !== 'draft') return null;
    return drafts.find((draft) => draft.id === current.draftId) ?? null;
  });
  const dialogRemote = $derived.by(() => {
    const current = form;
    if (current === null || current.kind !== 'remote') return null;
    return items.find((plugin) => plugin.id === current.pluginId) ?? null;
  });

  $effect(() => {
    if (dialogDraft !== null) lastDraft = dialogDraft;
  });
  $effect(() => {
    if (dialogRemote !== null) lastRemote = dialogRemote;
  });

  onMount(() => {
    void init();
    const offDraft = core.onEvent('plugins.submission.draft', (payload) => {
      handleDraftEvent(payload);
    });
    // 所有展示「审查中」状态的地方共用同一个轮询器：有待审条目才轮询，隐藏暂停，失败退避。
    const offPoller = submissionReviewPoller.subscribe({
      pendingCount: () => pollPendingCount,
      poll: pollReview,
    });
    // 自动提交（5 秒倒计时）或手动提交成功：由调度器统一提交并 toast，这里做界面收尾。
    const offSubmitted = submissionAutoSubmitter.onSubmitted((event) => {
      handleSubmitted(event);
    });
    // 已加载的服务端插件列表供插件 ID 冲突判定（未挂载时调度器自行拉取）。
    submissionAutoSubmitter.setRemotePluginIdsProvider(() =>
      auth === 'ready' ? items.map((item) => item.id) : null,
    );
    return () => {
      offDraft();
      offPoller();
      offSubmitted();
      submissionAutoSubmitter.setFormOverride(null);
      submissionAutoSubmitter.setRemotePluginIdsProvider(null);
    };
  });

  // 详情弹框开着且针对某条待投稿草稿时，把用户填写的加密选项 / README / 更新说明同步给
  // 自动提交调度器：5 秒到点时若弹框仍开着以表单值为准；关闭 / 切走 / 卸载即清除（默认不加密）。
  $effect(() => {
    const current = dialog.open ? form : null;
    if (current !== null && current.kind === 'draft') {
      submissionAutoSubmitter.setFormOverride({
        draftId: current.draftId,
        encrypted,
        password,
        passwordConfirm,
        readmeMarkdown,
        releaseNotes,
      });
    } else {
      submissionAutoSubmitter.setFormOverride(null);
    }
  });

  // 倒计时秒数刷新：只在有待自动提交的草稿时起定时器，没有则停表（文案按秒显示，1s 刷新即可）。
  $effect(() => {
    const hasDeadline = drafts.some(
      (draft) => submissionAutoSubmitter.deadlineOf(draft.id) !== null,
    );
    if (!hasDeadline) return;
    countdownNow = Date.now();
    const handle = setInterval(() => {
      countdownNow = Date.now();
    }, 1000);
    return () => clearInterval(handle);
  });

  $effect(() => {
    // 待审集合变化（提交成功 / 列表刷新 / 审核结果返回）时立即检查一次；清空即停表。
    void pendingKey;
    void pinnedReviewId;
    untrack(() => {
      submissionReviewPoller.kick();
    });
  });

  function localeDate(date: Date, locale: string): string {
    try {
      return new Intl.DateTimeFormat(locale, {
        year: 'numeric',
        month: 'short',
        day: 'numeric',
      }).format(date);
    } catch {
      return date.toLocaleDateString();
    }
  }

  function reasonOf(caught: unknown): string {
    const parsed = parseConnectAccountError(caught);
    const code = (caught as { code?: string } | undefined)?.code ?? parsed.code ?? undefined;
    return errorText(code, parsed.message);
  }

  function coreReason(caught: unknown): string {
    if (caught instanceof AppError) return errorText(caught.code, caught.message);
    if (caught instanceof Error && caught.message.trim().length > 0) return caught.message;
    return String(caught);
  }

  /** 草稿自动提交倒计时剩余秒数（由调度器的 deadline 与本地时钟算出；无计时为 null）。 */
  function autoSubmitCountdownSeconds(draftId: string, now: number): number | null {
    return autoSubmitSecondsRemaining(submissionAutoSubmitter.deadlineOf(draftId), now);
  }

  async function init(): Promise<void> {
    await loadDrafts();
    const pluginsApi = getConnectPluginsApi();
    const accountApi = getConnectAccountApi();
    if (pluginsApi === null || accountApi === null) {
      auth = 'unavailable';
      return;
    }
    api = pluginsApi;
    try {
      const status = await accountApi.status();
      if (!status.authenticated) {
        auth = 'signed-out';
        return;
      }
      auth = 'ready';
      // 页面恢复（重新进入「我的插件」）：被登录 / API 不可用挡住的草稿重新计 5 秒再试。
      submissionAutoSubmitter.retryBlocked();
      await loadRemote();
    } catch (caught) {
      auth = 'signed-out';
      error = reasonOf(caught);
    }
  }

  async function loadDrafts(): Promise<void> {
    try {
      const result = (await core.call(
        'plugins.submission.drafts.list',
        undefined,
      )) as PluginsSubmissionDraftsListOutput;
      drafts = Array.isArray(result?.drafts) ? result.drafts : [];
    } catch {
      // core 尚未连接 / 远程端点拒绝：保持当前本地列表（后续事件与手动刷新补齐）。
    }
  }

  async function loadRemote(fromPoll = false): Promise<boolean> {
    if (api === null) return false;
    const seq = ++remoteSeq;
    if (!fromPoll) loading = true;
    try {
      const result = await api.listMyPlugins();
      // 乱序返回：已有更新的请求 / 提交后的本地更新，丢弃旧响应避免暂回退审核结果。
      if (seq !== remoteSeq) return true;
      applyRemote(result.items ?? []);
      error = null;
      return true;
    } catch (caught) {
      if (seq !== remoteSeq) return true;
      if (!fromPoll) error = reasonOf(caught);
      return false;
    } finally {
      // 手动刷新被更新一轮的轮询超越时，也由这最后一轮负责清掉 loading。
      if (seq === remoteSeq) loading = false;
    }
  }

  async function pollReview(): Promise<boolean> {
    return await loadRemote(true);
  }

  function applyRemote(next: readonly MyPlugin[], options: { notify?: boolean } = {}): void {
    const notify = options.notify !== false;
    const sorted = sortMyPlugins(next);
    const transitions = notify ? collectReviewTransitions(items, sorted) : [];
    items = sorted;
    if (pinnedReviewId !== null) {
      const kept = nextPinnedReviewId(pinnedReviewId, pinnedAt, sorted, Date.now());
      if (kept === null) {
        pinnedReviewId = null;
        pinnedAt = 0;
      }
    }
    for (const { transition, plugin } of transitions) notifyReviewTransition(transition, plugin);
  }

  function notifyReviewTransition(transition: ReviewTransition, plugin: MyPlugin): void {
    const params = { name: plugin.name, version: plugin.latestVersion ?? '' };
    const text = t(reviewTransitionToastKey(transition), params);
    if (reviewTransitionApproved(transition)) toast.success(text);
    else toast.error(text);
  }

  function handleDraftEvent(payload: unknown): void {
    const parsed = pluginsSubmissionDraftEventPayloadSchema.safeParse(payload);
    if (!parsed.success) return;
    const { id, draft } = parsed.data;
    if (draft === null) {
      drafts = applyDraftEvent(drafts, { id, draft: null });
      return;
    }
    const previous = drafts.find((item) => item.id === id) ?? null;
    const detailOpen = dialog.open && dialog.form?.kind === 'draft' && dialog.form.draftId === id;
    drafts = applyDraftEvent(drafts, { id, draft });
    if (
      previous !== null &&
      previous.status === 'prechecking' &&
      draft.status !== 'prechecking' &&
      !detailOpen
    ) {
      // 后台预审完成（用户已离开详情页 / 切走）：轻提示，回来时详情已有结论。
      const text = draftTitle(draft) + ' · ' + t(draftStatusLabelKey(draft.status));
      if (draft.status === 'passed') toast.success(text);
      else toast.error(text);
    }
  }

  async function refreshAll(): Promise<void> {
    await loadDrafts();
    if (auth === 'ready') {
      submissionAutoSubmitter.retryBlocked();
      await loadRemote();
    }
  }

  function resetForm(): void {
    encrypted = false;
    password = '';
    passwordConfirm = '';
    // 投稿附加信息（README / 更新说明 / 加密选项）是详情弹框的局部表单状态，关闭即重置；
    // 草稿只落盘路径与预审结论（设计取舍，不随草稿持久化）。
    readmeMarkdown = '';
    releaseNotes = '';
    formError = null;
    transferringMedia = false;
    lastDraft = null;
    lastRemote = null;
  }

  function openDraft(draft: PluginSubmissionDraft): void {
    resetForm();
    dialog = mineDialogOpen({ kind: 'draft', draftId: draft.id });
  }

  function openRemote(plugin: MyPlugin): void {
    resetForm();
    dialog = mineDialogOpen({ kind: 'remote', pluginId: plugin.id });
  }

  function openEdit(plugin: MyPlugin): void {
    resetForm();
    editName = plugin.name;
    editDescription = plugin.description;
    editReadme = plugin.readmeMarkdown ?? '';
    dialog = mineDialogOpen({ kind: 'edit', plugin });
  }

  /** 请求关闭：只收起弹框，内容保留到退场动画结束后再清空。 */
  function closeForm(): void {
    dialog = mineDialogRequestClose(dialog);
  }

  function handleOpenChangeComplete(next: boolean): void {
    const cleared = mineDialogCloseComplete(dialog, next);
    if (cleared === dialog) return;
    dialog = cleared;
    resetForm();
  }

  /**
   * 投稿新插件：只选 .kepcup 文件 → core 立刻建「待投稿」条目并后台预审 →
   * 跳到「待投稿」页签并打开该条目详情页（右上角「本地审核中…」）。
   */
  async function pickPackage(): Promise<void> {
    const picked = await pickPluginPackageFile(window.kepcup?.platform?.selectFile);
    if (picked === null) return;
    const draft = await startDraft(newSubmissionStartInput(picked));
    if (draft === null) return;
    resetForm();
    dialog = mineDialogOpen({ kind: 'draft', draftId: draft.id });
  }

  /** 已上架插件投稿新版本：同样选文件 → 建草稿 → 打开详情页等待本地预审。 */
  async function startNewVersion(plugin: MyPlugin): Promise<void> {
    const picked = await pickPluginPackageFile(window.kepcup?.platform?.selectFile);
    if (picked === null) return;
    const draft = await startDraft(versionSubmissionStartInput(picked, plugin));
    if (draft === null) return;
    resetForm();
    dialog = mineDialogOpen({ kind: 'draft', draftId: draft.id });
  }

  async function startDraft(input: DraftStartInput): Promise<PluginSubmissionDraft | null> {
    if (startingDraft) return null;
    startingDraft = true;
    try {
      const result = (await core.call(
        'plugins.submission.drafts.start',
        input,
      )) as PluginsSubmissionDraftStartOutput;
      const draft = result.draft;
      drafts = upsertDraft(drafts, draft);
      activeTab = 'drafts';
      return draft;
    } catch (caught) {
      toast.error(t('plugins.mine.actionFailed', { reason: coreReason(caught) }));
      return null;
    } finally {
      startingDraft = false;
    }
  }

  /** 本地预审失败后「重新选择文件」：在同一待投稿条目上重跑预审（详情保持打开）。 */
  async function reselectDraftFile(draft: PluginSubmissionDraft): Promise<void> {
    if (startingDraft) return;
    const picked = await pickPluginPackageFile(window.kepcup?.platform?.selectFile);
    if (picked === null) return;
    const next = await startDraft(reselectDraftStartInput(draft, picked));
    if (next === null) return;
    encrypted = false;
    password = '';
    passwordConfirm = '';
    readmeMarkdown = '';
    releaseNotes = '';
    formError = null;
    activeTab = 'drafts';
  }

  /** 失败详情「重试预审」：用同一文件 / 同一条目重新跑一次后台预审（不重选文件）。 */
  async function retryDraftPrecheck(draft: PluginSubmissionDraft): Promise<void> {
    if (startingDraft) return;
    const next = await startDraft(reselectDraftStartInput(draft, draft.filePath));
    if (next === null) return;
    formError = null;
    activeTab = 'drafts';
  }

  /**
   * 「失败」页签里服务端被拒插件：重新选择文件 → 建新版本待投稿草稿（绑定目标插件）→
   * 关闭当前详情页并跳到「待投稿」，新卡片排第一（createdAt 最新）。
   */
  async function reselectForPlugin(plugin: MyPlugin): Promise<void> {
    if (startingDraft) return;
    const picked = await pickPluginPackageFile(window.kepcup?.platform?.selectFile);
    if (picked === null) return;
    const draft = await startDraft(versionSubmissionStartInput(picked, plugin));
    if (draft === null) return;
    if (dialog.form?.kind === 'remote' && dialog.form.pluginId === plugin.id) closeForm();
    activeTab = 'drafts';
  }

  async function removeDraft(draft: PluginSubmissionDraft): Promise<void> {
    // 提交已在途时不允许删除：请求会继续在服务端成功，避免「以为删了但已投稿」。
    if (submissionAutoSubmitter.isSubmitting(draft.id)) return;
    if (!window.confirm(t('plugins.mine.deleteDraftConfirm'))) return;
    try {
      await core.call('plugins.submission.drafts.remove', { id: draft.id });
      drafts = removeDraftFromList(drafts, draft.id);
      toast.success(t('plugins.mine.draftDeleted'));
      if (dialog.form?.kind === 'draft' && dialog.form.draftId === draft.id) closeForm();
    } catch (caught) {
      toast.error(t('plugins.mine.actionFailed', { reason: coreReason(caught) }));
    }
  }

  function notifyReadmeMedia(result: ReadmeMediaTransferResult | null): void {
    if (result === null) return;
    if (result.converted > 0) {
      toast.success(t('plugins.mine.mediaConverted', { count: result.converted }));
    }
    if (result.skippedOverLimit > 0) {
      toast.warning(
        t('plugins.mine.mediaLimit', {
          max: result.maxImages,
          count: result.skippedOverLimit,
        }),
      );
    }
    if (result.warnings.length > 0) {
      const shown = result.warnings.slice(0, 3).map((warning) =>
        t('plugins.mine.mediaWarningItem', {
          url: shortReadmeMediaUrl(warning.url),
          reason: t(readmeMediaReasonKey(warning.reason)),
        }),
      );
      const rest = result.warnings.length - shown.length;
      const details = rest > 0 ? shown.join('; ') + ' (+' + rest + ')' : shown.join('; ');
      toast.warning(t('plugins.mine.mediaWarnings', { details }));
    }
  }

  /**
   * 自动提交（5 秒倒计时到点）或手动「立即提交」成功后的界面收尾：提交请求、删除本地
   * 草稿、toast 都在 submissionAutoSubmitter 里完成；这里只更新列表、置顶并切到「审核中」。
   * 弹框开着且针对该草稿时沿用原行为关闭弹框；页面未挂载时无人接收，重新进入页面列表已对齐。
   */
  function handleSubmitted(event: SubmittedEvent): void {
    const { draftId, plugin: submitted, transferResult } = event;
    notifyReadmeMedia(transferResult);
    drafts = removeDraftFromList(drafts, draftId);
    pinnedReviewId = submitted.id;
    pinnedAt = Date.now();
    // 让在途的旧列表请求作废，避免提交后被旧快照覆盖回未提交状态。
    remoteSeq += 1;
    const dialogOpenForDraft =
      dialog.open && dialog.form?.kind === 'draft' && dialog.form.draftId === draftId;
    if (dialogOpenForDraft) {
      formError = null;
      closeForm();
      activeTab = 'reviewing';
    }
    applyRemote([submitted, ...items.filter((item) => item.id !== submitted.id)]);
    void loadRemote();
  }

  /**
   * 待投稿详情页「立即提交」：提前触发的自动提交，与 5 秒到点的自动提交走同一条路径
   * （submissionAutoSubmitter.submitNow），成功后由 handleSubmitted 收尾。
   */
  async function submitDraft(): Promise<void> {
    if (api === null || !dialog.open || form === null || form.kind !== 'draft') return;
    const draft = drafts.find((item) => item.id === form.draftId) ?? null;
    if (draft === null || draft.precheck === null) return;
    if (auth !== 'ready') {
      formError = t('plugins.mine.loginToSubmit');
      return;
    }
    if (!canSubmitDraftNow(draft, auth)) return;
    if (newPluginIdTaken(draft, items)) {
      // 服务端 SubmitPlugin 对已存在的插件 ID 一律拒绝；在本地先拦住并指向对应入口。
      formError = t('plugins.mine.pluginIdExists');
      return;
    }
    const passwordProblem = validateMinePassword(encrypted, password, passwordConfirm);
    if (passwordProblem !== null) {
      formError = t(passwordProblem);
      return;
    }
    formError = null;
    const outcome = await submissionAutoSubmitter.submitNow(draft.id, {
      draftId: draft.id,
      encrypted,
      password,
      passwordConfirm,
      readmeMarkdown,
      releaseNotes,
    });
    if (!outcome.ok && outcome.error !== null) formError = outcome.error;
  }

  async function saveEdit(): Promise<void> {
    if (api === null || !dialog.open || form === null || form.kind !== 'edit') return;
    const currentForm = form;
    const pluginsApi = api;
    saving = true;
    transferringMedia = true;
    formError = null;
    try {
      const { transferResult } = await withTransferredReadme(
        editReadme,
        pluginsApi.transferReadmeMedia?.bind(pluginsApi),
        async (finalReadme) => {
          transferringMedia = false;
          return pluginsApi.updateMyPlugin({
            pluginId: currentForm.plugin.id,
            name: editName.trim(),
            description: editDescription.trim(),
            readmeMarkdown: finalReadme,
          });
        },
      );
      notifyReadmeMedia(transferResult);
      toast.success(t('plugins.mine.updated'));
      if (dialog.form === currentForm) closeForm();
      await loadRemote();
    } catch (caught) {
      formError = t('plugins.mine.actionFailed', { reason: reasonOf(caught) });
    } finally {
      transferringMedia = false;
      saving = false;
    }
  }

  async function withdraw(plugin: MyPlugin): Promise<void> {
    if (api === null || busy !== null) return;
    if (!window.confirm(t('plugins.mine.withdrawConfirm'))) return;
    busy = plugin.id;
    try {
      const updated = await api.withdrawPlugin({ pluginId: plugin.id });
      toast.success(t('plugins.mine.withdrawn'));
      // 撤回不是审核未通过：用接口返回值直接更新列表并抑制本次迁移提示（否则会被当成
      // 「审核未通过」再弹一条错误 toast）；同时作废在途旧列表响应。
      remoteSeq += 1;
      applyRemote([updated, ...items.filter((item) => item.id !== plugin.id)], {
        notify: false,
      });
      await loadRemote();
    } catch (caught) {
      toast.error(t('plugins.mine.actionFailed', { reason: reasonOf(caught) }));
    } finally {
      busy = null;
    }
  }

  async function unpublish(plugin: MyPlugin): Promise<void> {
    if (api === null || busy !== null) return;
    if (!window.confirm(t('plugins.mine.unpublishConfirm'))) return;
    busy = plugin.id;
    try {
      await api.unpublishPlugin({ pluginId: plugin.id });
      toast.success(t('plugins.mine.unpublished'));
      await loadRemote();
    } catch (caught) {
      toast.error(t('plugins.mine.actionFailed', { reason: reasonOf(caught) }));
    } finally {
      busy = null;
    }
  }
</script>

{#snippet draftDetail(draft: PluginSubmissionDraft)}
  {@const autoSubmitting = submissionAutoSubmitter.isSubmitting(draft.id)}
  {@const autoTransferring = submissionAutoSubmitter.isTransferringMedia(draft.id)}
  {@const autoSeconds = autoSubmitCountdownSeconds(draft.id, countdownNow)}
  {@const autoError = submissionAutoSubmitter.errorOf(draft.id)}
  <DialogHeader>
    <!-- 右上角给 DialogContent 自带的关闭按钮留位（absolute top-2 right-2）。 -->
    <div class="flex items-start justify-between gap-2 pr-8">
      <div class="min-w-0">
        <DialogTitle>{draftTitle(draft)}</DialogTitle>
        <DialogDescription>
          {#if draft.kind === 'version'}
            {t('plugins.mine.draftTargetVersion', { id: draft.targetPluginId ?? '' })}
          {:else}
            {draft.fileName}
          {/if}
        </DialogDescription>
      </div>
      <span class="shrink-0 text-xs text-muted-foreground" data-testid="plugins-mine-draft-status">
        {t(draftStatusLabelKey(draft.status))}
      </span>
    </div>
  </DialogHeader>

  <div class="grid gap-3">
    {#if draft.status === 'prechecking'}
      <p class="text-xs text-muted-foreground" data-testid="plugins-mine-draft-prechecking">
        {t('plugins.mine.draftPrecheckingHint')}
      </p>
    {:else if draft.status === 'failed'}
      <p class="text-xs text-destructive" data-testid="plugins-mine-draft-error">
        {t('plugins.mine.precheckFailed', {
          reason: draft.error ?? t('plugins.mine.packageInvalid'),
        })}
      </p>
      {#if draft.review !== null && draft.review.findings.length > 0}
        <div class="text-xs" data-testid="plugins-mine-review-findings">
          <p class="font-medium">{t('plugins.mine.reviewFindings')}</p>
          <ul class="mt-1 list-disc space-y-0.5 pl-4 text-muted-foreground">
            {#each draft.review.findings.slice(0, 6) as finding, index (index)}
              <li class="break-words">
                {finding.file}{finding.line !== undefined ? ':' + finding.line : ''} [{finding.category}]
                {finding.issue}
              </li>
            {/each}
          </ul>
          {#if draft.review.findings.length > 6}
            <p class="mt-1 text-muted-foreground">
              {t('plugins.mine.reviewFindingsMore', { count: draft.review.findings.length - 6 })}
            </p>
          {/if}
          {#if draft.review.summary.trim().length > 0}
            <p class="mt-1 text-muted-foreground">{draft.review.summary}</p>
          {/if}
        </div>
      {/if}
    {:else if draft.precheck !== null}
      <p
        class="text-xs text-emerald-600 dark:text-emerald-500"
        data-testid="plugins-mine-precheck-ok"
      >
        {t('plugins.mine.precheckPassed', {
          id: draft.precheck.pluginId,
          version: draft.precheck.version,
          size: formatBytes(draft.precheck.sizeBytes),
          sha: draft.precheck.sha256.slice(0, 12),
        })}
      </p>
      {#if draft.precheck.review !== undefined}
        <p class="text-xs text-muted-foreground" data-testid="plugins-mine-precheck-review">
          {t('plugins.mine.precheckReviewSummary', {
            summary: draft.precheck.review.summary,
          })}
        </p>
      {/if}
      {#if autoSeconds !== null}
        <p class="text-xs text-muted-foreground" data-testid="plugins-mine-auto-submit-countdown">
          {t('plugins.mine.autoSubmitCountdown', { seconds: autoSeconds })}
        </p>
      {/if}
      <label class="flex items-center gap-2 text-xs">
        <input type="checkbox" bind:checked={encrypted} data-testid="plugins-mine-encrypted" />
        <span>{t('plugins.mine.encrypted')}</span>
      </label>
      {#if encrypted}
        <div class="grid gap-1.5">
          <Label for="plugins-mine-password">{t('plugins.mine.password')}</Label>
          <Input
            id="plugins-mine-password"
            type="password"
            bind:value={password}
            data-testid="plugins-mine-password"
          />
        </div>
        <div class="grid gap-1.5">
          <Label for="plugins-mine-password-confirm">{t('plugins.mine.passwordConfirm')}</Label>
          <Input
            id="plugins-mine-password-confirm"
            type="password"
            bind:value={passwordConfirm}
            data-testid="plugins-mine-password-confirm"
          />
        </div>
      {/if}
      {#if draft.kind === 'new'}
        <div class="grid gap-1.5">
          <Label for="plugins-mine-readme">{t('plugins.mine.readme')}</Label>
          <Textarea id="plugins-mine-readme" bind:value={readmeMarkdown} rows={5} />
        </div>
      {:else}
        <div class="grid gap-1.5">
          <Label for="plugins-mine-release-notes">{t('plugins.mine.releaseNotes')}</Label>
          <Textarea id="plugins-mine-release-notes" bind:value={releaseNotes} rows={4} />
        </div>
      {/if}
      {#if auth !== 'ready'}
        <p class="text-xs text-muted-foreground" data-testid="plugins-mine-login-to-submit">
          {t('plugins.mine.loginToSubmit')}
        </p>
      {/if}
      {#if newPluginIdTaken(draft, items)}
        <p
          class="text-xs text-destructive"
          role="alert"
          data-testid="plugins-mine-plugin-id-exists"
        >
          {t('plugins.mine.pluginIdExists')}
        </p>
      {/if}
    {/if}
  </div>

  {#if formError !== null}
    <p class="text-xs text-destructive" role="alert" data-testid="plugins-mine-form-error">
      {formError}
    </p>
  {/if}
  {#if autoError !== null && autoError !== formError && !(draft.precheck !== null && newPluginIdTaken(draft, items))}
    <p class="text-xs text-destructive" role="alert" data-testid="plugins-mine-auto-error">
      {autoError}
    </p>
  {/if}

  <div class="flex items-center gap-2">
    {#if draftDetailActions(draft).submit}
      <Button
        size="sm"
        disabled={autoSubmitting ||
          !canSubmitDraftNow(draft, auth) ||
          newPluginIdTaken(draft, items)}
        onclick={() => void submitDraft()}
        data-testid="plugins-mine-submit-action"
      >
        {autoTransferring
          ? t('plugins.mine.readmeMediaTransferring')
          : autoSubmitting
            ? t('plugins.mine.submitting')
            : autoSeconds !== null
              ? t('plugins.mine.submitNow')
              : t('plugins.mine.submitAction')}
      </Button>
    {/if}
    {#if draftDetailActions(draft).reselect}
      <Button
        size="sm"
        variant={draft.status === 'failed' ? 'default' : 'ghost'}
        disabled={autoSubmitting || startingDraft}
        onclick={() => void reselectDraftFile(draft)}
        data-testid="plugins-mine-reselect"
      >
        {t('plugins.mine.reselectFile')}
      </Button>
    {/if}
    {#if draftDetailActions(draft).retryPrecheck}
      <Button
        size="sm"
        variant="ghost"
        disabled={startingDraft}
        onclick={() => void retryDraftPrecheck(draft)}
        data-testid="plugins-mine-retry-precheck"
      >
        {t('plugins.mine.retryPrecheck')}
      </Button>
    {/if}
    <DropdownMenu.Root>
      <DropdownMenu.Trigger
        class="inline-flex size-8 items-center justify-center rounded-md border border-input bg-background text-muted-foreground hover:bg-accent hover:text-foreground"
        aria-label={t('plugins.menu.more')}
        data-testid="plugins-mine-more"
      >
        <Ellipsis class="size-4" aria-hidden="true" />
      </DropdownMenu.Trigger>
      <DropdownMenu.Content align="end">
        <DropdownMenu.Item
          variant="destructive"
          disabled={autoSubmitting}
          onSelect={() => void removeDraft(draft)}
          data-testid="plugins-mine-delete-draft"
        >
          {t('plugins.mine.deleteDraft')}
        </DropdownMenu.Item>
      </DropdownMenu.Content>
    </DropdownMenu.Root>
    <Button size="sm" variant="ghost" onclick={closeForm} data-testid="plugins-mine-cancel">
      {t('plugins.mine.close')}
    </Button>
    {#if autoSubmitting}
      <Loader2 class="size-4 animate-spin text-muted-foreground" aria-hidden="true" />
    {/if}
  </div>
{/snippet}

{#snippet remoteDetail(plugin: MyPlugin)}
  {@const expires = hostingExpiresText(plugin, i18n.locale, localeDate)}
  <DialogHeader>
    <DialogTitle>{plugin.name}</DialogTitle>
    <DialogDescription>{plugin.id}</DialogDescription>
  </DialogHeader>
  <div class="grid gap-2 text-xs">
    <div class="flex flex-wrap items-center gap-1.5">
      <Badge variant={plugin.status === 'published' ? 'secondary' : 'outline'}>
        {t(pluginBadgeKey(plugin))}
      </Badge>
      {#if plugin.latestVersion !== null}
        <span class="text-muted-foreground">v{plugin.latestVersion}</span>
      {/if}
      {#if plugin.encrypted}
        <Badge variant="outline">{t('plugins.market.encryptedBadge')}</Badge>
      {/if}
    </div>
    {#if plugin.description.length > 0}
      <p class="break-words text-muted-foreground">{plugin.description}</p>
    {/if}
    {#if plugin.pendingVersion}
      <p class="text-muted-foreground" data-testid={'plugins-mine-pending-version-' + plugin.id}>
        {t('plugins.mine.pendingVersion', { version: plugin.pendingVersion })}
      </p>
    {/if}
    {#if expires !== null}
      <p class="text-muted-foreground" data-testid={'plugins-mine-hosting-' + plugin.id}>
        {t('plugins.mine.hostingExpiresAt', { date: expires })}
      </p>
    {/if}
    {#if plugin.status === 'rejected' && plugin.rejectReason}
      <p class="text-destructive" data-testid={'plugins-mine-reject-' + plugin.id}>
        {t('plugins.mine.rejectReason', { reason: plugin.rejectReason })}
      </p>
    {/if}
    {#if isPendingReview(plugin)}
      <p class="text-muted-foreground" data-testid="plugins-mine-reviewing-hint">
        {t('plugins.mine.reviewingHint')}
      </p>
    {/if}
  </div>

  {#if formError !== null}
    <p class="text-xs text-destructive" role="alert" data-testid="plugins-mine-form-error">
      {formError}
    </p>
  {/if}

  <div class="flex flex-wrap items-center gap-2">
    {#if plugin.status === 'rejected'}
      <Button
        size="sm"
        disabled={startingDraft}
        onclick={() => void reselectForPlugin(plugin)}
        data-testid="plugins-mine-failed-reselect"
      >
        {t('plugins.mine.reselectFile')}
      </Button>
    {/if}
    {#if canSubmitVersionFor(plugin)}
      <Button
        size="sm"
        variant="ghost"
        disabled={startingDraft}
        onclick={() => void startNewVersion(plugin)}
        data-testid="plugins-mine-detail-new-version"
      >
        {t('plugins.mine.newVersion')}
      </Button>
    {/if}
    {#if canEditMyPlugin(plugin)}
      <Button
        size="sm"
        variant="ghost"
        onclick={() => openEdit(plugin)}
        data-testid="plugins-mine-detail-edit"
      >
        {t('plugins.mine.edit')}
      </Button>
    {/if}
    {#if canUnpublishMyPlugin(plugin)}
      <Button
        size="sm"
        variant="ghost"
        disabled={busy === plugin.id}
        onclick={() => void unpublish(plugin)}
        data-testid="plugins-mine-detail-unpublish"
      >
        {t('plugins.mine.unpublish')}
      </Button>
    {/if}
    {#if canWithdrawMyPlugin(plugin)}
      <Button
        size="sm"
        variant="ghost"
        disabled={busy === plugin.id}
        onclick={() => void withdraw(plugin)}
        data-testid="plugins-mine-detail-withdraw"
      >
        {t('plugins.mine.withdraw')}
      </Button>
    {/if}
    <Button size="sm" variant="ghost" onclick={closeForm} data-testid="plugins-mine-cancel">
      {t('plugins.mine.close')}
    </Button>
    {#if busy === plugin.id}
      <Loader2 class="size-4 animate-spin text-muted-foreground" aria-hidden="true" />
    {/if}
  </div>
{/snippet}

{#snippet editDetail(plugin: MyPlugin)}
  <DialogHeader>
    <DialogTitle>{t('plugins.mine.editTitle')}</DialogTitle>
    <DialogDescription>{plugin.id}</DialogDescription>
  </DialogHeader>
  <div class="grid gap-3">
    <div class="grid gap-1.5">
      <Label for="plugins-mine-edit-name">{t('plugins.mine.name')}</Label>
      <Input id="plugins-mine-edit-name" bind:value={editName} maxlength={100} />
    </div>
    <div class="grid gap-1.5">
      <Label for="plugins-mine-edit-description">{t('plugins.mine.description')}</Label>
      <Textarea
        id="plugins-mine-edit-description"
        bind:value={editDescription}
        rows={3}
        maxlength={500}
      />
    </div>
    <div class="grid gap-1.5">
      <Label for="plugins-mine-edit-readme">{t('plugins.mine.readme')}</Label>
      <Textarea id="plugins-mine-edit-readme" bind:value={editReadme} rows={6} />
    </div>
  </div>

  {#if formError !== null}
    <p class="text-xs text-destructive" role="alert" data-testid="plugins-mine-form-error">
      {formError}
    </p>
  {/if}

  <div class="flex items-center gap-2">
    <Button
      size="sm"
      disabled={saving}
      onclick={() => void saveEdit()}
      data-testid="plugins-mine-save"
    >
      {transferringMedia
        ? t('plugins.mine.readmeMediaTransferring')
        : saving
          ? t('plugins.mine.saving')
          : t('plugins.mine.save')}
    </Button>
    <Button size="sm" variant="ghost" onclick={closeForm} data-testid="plugins-mine-cancel">
      {t('plugins.mine.close')}
    </Button>
    {#if saving}
      <Loader2 class="size-4 animate-spin text-muted-foreground" aria-hidden="true" />
    {/if}
  </div>
{/snippet}

<!-- 根节点即滚动容器：铺满外层（外层不给横向留白），视觉留白由根节点自己的内边距
     提供——滚动条因此贴住容器右缘（Connect 两栏卡的右边框），不会被外层 padding 内缩。 -->
<div
  class="min-h-0 flex-1 overflow-x-hidden overflow-y-auto px-4 pt-3 pb-4 sm:px-5 sm:pb-5"
  data-testid="extension-mine"
>
  <div class="mb-3 flex items-start justify-between gap-2 px-0.5">
    <div class="min-w-0">
      <h2 class="text-sm font-medium">{t('plugins.mine.title')}</h2>
      <p class="mt-0.5 text-xs text-muted-foreground">{t('plugins.mine.subtitle')}</p>
    </div>
    <div class="flex shrink-0 items-center gap-1.5">
      {#if auth === 'ready'}
        <Button
          size="sm"
          variant="ghost"
          onclick={() => void refreshAll()}
          disabled={loading}
          data-testid="plugins-mine-refresh"
        >
          {t('plugins.mine.refresh')}
        </Button>
      {/if}
      {#if auth !== 'unavailable'}
        <Button
          size="sm"
          variant="secondary"
          onclick={() => void pickPackage()}
          disabled={startingDraft}
          data-testid="plugins-mine-submit"
        >
          {t('plugins.mine.submit')}
        </Button>
      {/if}
    </div>
  </div>

  <!-- 不设 overflow-x-auto：页签的 -mb-px 让内容比容器高 1px，overflow-x-auto 会把
       另一轴算成 auto，那 1px 就变成页签行里常驻的竖向滚动条。四个页签用 flex-wrap：
       常规宽度一行排完，窄到放不下时换行，任何宽度都不会出现滚动条，也不会被裁切。
       选中下划线改由绝对定位的 after 伪元素画（不占布局、不超高度），折行后每行
       的下划线都对齐自己的页签，不会错位到上一行。 -->
  <div
    class="flex flex-wrap items-center gap-x-1 border-b px-0.5"
    role="tablist"
    data-testid="plugins-mine-tabs"
  >
    {#each MINE_TABS as tab (tab)}
      <button
        type="button"
        role="tab"
        aria-selected={activeTab === tab}
        class="relative shrink-0 px-3 py-1.5 text-sm whitespace-nowrap transition-colors after:absolute after:inset-x-0 after:-bottom-px after:h-0.5 {activeTab ===
        tab
          ? 'font-medium text-foreground after:bg-foreground'
          : 'text-muted-foreground after:bg-transparent hover:text-foreground'}"
        onclick={() => {
          activeTab = tab;
        }}
        data-testid={'plugins-mine-tab-' + tab}
      >
        {t(mineTabLabelKey(tab))}
        {#if tabCounts[tab] > 0}
          <span
            class="ml-1 inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-muted px-1 text-[10px] leading-none font-medium text-muted-foreground"
            data-testid={'plugins-mine-tab-count-' + tab}
          >
            {tabCounts[tab]}
          </span>
        {/if}
      </button>
    {/each}
  </div>

  <div class="pt-3">
    {#if activeTab === 'drafts'}
      {#if buckets.drafts.length === 0 && buckets.withdrawn.length === 0}
        <p class="px-0.5 text-xs text-muted-foreground" data-testid="plugins-mine-empty">
          {t(mineTabEmptyKey('drafts'))}
        </p>
      {:else}
        {#if buckets.withdrawn.length > 0}
          <div class="mb-2 flex flex-col gap-2" data-testid="plugins-mine-withdrawn">
            {#each buckets.withdrawn as plugin (plugin.id)}
              <div
                class="rounded-lg border bg-card p-3"
                data-testid={'plugins-mine-withdrawn-card-' + plugin.id}
              >
                <div class="flex flex-wrap items-start justify-between gap-2">
                  <div class="min-w-0">
                    <div class="flex min-w-0 flex-wrap items-center gap-1.5">
                      <span class="truncate text-sm font-medium">{plugin.name}</span>
                      <span class="text-xs text-muted-foreground">{plugin.id}</span>
                      <Badge variant="outline">{t('plugins.mine.withdrawnBadge')}</Badge>
                    </div>
                    {#if plugin.description.length > 0}
                      <p class="mt-1 text-xs break-words text-muted-foreground">
                        {plugin.description}
                      </p>
                    {/if}
                  </div>
                  <div class="flex flex-wrap items-center gap-1">
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={startingDraft}
                      onclick={() => void reselectForPlugin(plugin)}
                      data-testid={'plugins-mine-withdrawn-reselect-' + plugin.id}
                    >
                      {t('plugins.mine.reselectFile')}
                    </Button>
                  </div>
                </div>
              </div>
            {/each}
          </div>
        {/if}
        {#if buckets.drafts.length > 0}
          <div class="flex flex-col gap-2" data-testid="plugins-mine-drafts">
            {#each buckets.drafts as draft (draft.id)}
              {@const countdownSeconds = autoSubmitCountdownSeconds(draft.id, countdownNow)}
              {@const autoError = submissionAutoSubmitter.errorOf(draft.id)}
              {@const autoSubmitting = submissionAutoSubmitter.isSubmitting(draft.id)}
              <button
                type="button"
                class="w-full rounded-lg border bg-card p-3 text-left transition-colors hover:bg-accent/40"
                onclick={() => openDraft(draft)}
                data-testid={'plugins-mine-draft-' + draft.id}
              >
                <div class="flex flex-wrap items-start justify-between gap-2">
                  <div class="min-w-0">
                    <div class="flex min-w-0 flex-wrap items-center gap-1.5">
                      <span class="truncate text-sm font-medium">{draftTitle(draft)}</span>
                      <Badge variant={draft.status === 'passed' ? 'secondary' : 'outline'}>
                        {t(draftStatusLabelKey(draft.status))}
                      </Badge>
                      {#if draft.precheck !== null}
                        <span class="text-xs text-muted-foreground">v{draft.precheck.version}</span>
                      {/if}
                    </div>
                    {#if draft.kind === 'version' && draft.targetPluginId !== null}
                      <p
                        class="mt-1 text-xs text-muted-foreground"
                        data-testid={'plugins-mine-draft-target-' + draft.id}
                      >
                        {t('plugins.mine.draftTargetVersion', { id: draft.targetPluginId })}
                      </p>
                    {/if}
                    {#if draft.status === 'failed' && draft.error !== null}
                      <p
                        class="mt-1 text-xs text-destructive"
                        data-testid={'plugins-mine-draft-error-' + draft.id}
                      >
                        {t('plugins.mine.precheckFailed', { reason: draft.error })}
                      </p>
                    {/if}
                    {#if countdownSeconds !== null}
                      <p
                        class="mt-1 text-xs text-muted-foreground"
                        data-testid={'plugins-mine-draft-countdown-' + draft.id}
                      >
                        {t('plugins.mine.autoSubmitCountdown', { seconds: countdownSeconds })}
                      </p>
                    {/if}
                    {#if autoError !== null}
                      <p
                        class="mt-1 text-xs break-words text-destructive"
                        data-testid={'plugins-mine-draft-auto-error-' + draft.id}
                      >
                        {autoError}
                      </p>
                    {/if}
                  </div>
                  {#if draft.status === 'prechecking' || autoSubmitting}
                    <Loader2
                      class="size-4 shrink-0 animate-spin text-muted-foreground"
                      aria-hidden="true"
                    />
                  {/if}
                </div>
              </button>
            {/each}
          </div>
        {/if}
      {/if}
    {:else if auth === 'loading'}
      <p class="px-0.5 text-xs text-muted-foreground" data-testid="plugins-mine-loading">
        {t('plugins.mine.loading')}
      </p>
    {:else if auth === 'unavailable'}
      <p class="px-0.5 text-xs text-muted-foreground" data-testid="plugins-mine-unavailable">
        {t('plugins.mine.unavailable')}
      </p>
    {:else if auth === 'signed-out'}
      <p class="px-0.5 text-xs text-muted-foreground" data-testid="plugins-mine-login-required">
        {t('plugins.mine.loginRequired')}
      </p>
    {:else if error !== null && items.length === 0}
      <div class="flex flex-col items-start gap-2 px-0.5">
        <p class="text-xs text-destructive" role="alert" data-testid="plugins-mine-error">
          {t('plugins.mine.actionFailed', { reason: error })}
        </p>
        <Button size="sm" variant="secondary" onclick={() => void refreshAll()}>
          {t('plugins.mine.retry')}
        </Button>
      </div>
    {:else if remoteItems.length === 0 && !loading}
      <p class="px-0.5 text-xs text-muted-foreground" data-testid="plugins-mine-empty">
        {t(mineTabEmptyKey(activeTab))}
      </p>
    {:else}
      <div class="flex flex-col gap-2" data-testid="plugins-mine-list">
        {#each remoteItems as plugin (plugin.id)}
          {@const expires = hostingExpiresText(plugin, i18n.locale, localeDate)}
          <div class="rounded-lg border bg-card p-3" data-testid={'plugins-mine-card-' + plugin.id}>
            <div class="flex flex-wrap items-start justify-between gap-2">
              <button
                type="button"
                class="min-w-0 flex-1 text-left"
                onclick={() => openRemote(plugin)}
                data-testid={'plugins-mine-open-' + plugin.id}
              >
                <div class="flex min-w-0 flex-wrap items-center gap-1.5">
                  <span class="truncate text-sm font-medium">{plugin.name}</span>
                  <span class="text-xs text-muted-foreground">{plugin.id}</span>
                  {#if plugin.latestVersion !== null}
                    <span class="text-xs text-muted-foreground">v{plugin.latestVersion}</span>
                  {/if}
                  <Badge variant={plugin.status === 'published' ? 'secondary' : 'outline'}>
                    {t(pluginBadgeKey(plugin))}
                  </Badge>
                  {#if plugin.encrypted}
                    <Badge variant="outline">{t('plugins.market.encryptedBadge')}</Badge>
                  {/if}
                </div>
                {#if plugin.description.length > 0}
                  <p class="mt-1 text-xs break-words text-muted-foreground">
                    {plugin.description}
                  </p>
                {/if}
              </button>
              <div class="flex flex-wrap items-center gap-1">
                {#if activeTab === 'listed' && canEditMyPlugin(plugin)}
                  <Button
                    size="sm"
                    variant="ghost"
                    onclick={() => openEdit(plugin)}
                    data-testid={'plugins-mine-edit-' + plugin.id}
                  >
                    {t('plugins.mine.edit')}
                  </Button>
                {/if}
                {#if activeTab === 'listed' && canSubmitVersionFor(plugin)}
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={startingDraft}
                    onclick={() => void startNewVersion(plugin)}
                    data-testid={'plugins-mine-new-version-' + plugin.id}
                  >
                    {t('plugins.mine.newVersion')}
                  </Button>
                {/if}
                {#if activeTab === 'listed' && canUnpublishMyPlugin(plugin)}
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy === plugin.id}
                    onclick={() => void unpublish(plugin)}
                    data-testid={'plugins-mine-unpublish-' + plugin.id}
                  >
                    {t('plugins.mine.unpublish')}
                  </Button>
                {/if}
                {#if activeTab === 'reviewing' && canWithdrawMyPlugin(plugin)}
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy === plugin.id}
                    onclick={() => void withdraw(plugin)}
                    data-testid={'plugins-mine-withdraw-' + plugin.id}
                  >
                    {t('plugins.mine.withdraw')}
                  </Button>
                {/if}
              </div>
            </div>
            {#if plugin.pendingVersion || expires !== null}
              <div class="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                {#if plugin.pendingVersion}
                  <span data-testid={'plugins-mine-pending-version-' + plugin.id}>
                    {t('plugins.mine.pendingVersion', { version: plugin.pendingVersion })}
                  </span>
                {/if}
                {#if expires !== null}
                  <span data-testid={'plugins-mine-hosting-' + plugin.id}>
                    {t('plugins.mine.hostingExpiresAt', { date: expires })}
                  </span>
                {/if}
              </div>
            {/if}
            {#if plugin.status === 'rejected' && plugin.rejectReason}
              <p
                class="mt-1 text-xs text-destructive"
                data-testid={'plugins-mine-reject-' + plugin.id}
              >
                {t('plugins.mine.rejectReason', { reason: plugin.rejectReason })}
              </p>
            {/if}
          </div>
        {/each}
      </div>
    {/if}
  </div>
</div>

<Dialog
  open={dialogOpen}
  onOpenChange={(next) => {
    if (!next) closeForm();
  }}
  onOpenChangeComplete={handleOpenChangeComplete}
>
  <DialogContent class="max-h-[85vh] overflow-y-auto sm:max-w-xl" data-testid="plugins-mine-dialog">
    {#if form !== null}
      {#if form.kind === 'draft'}
        {#if dialogDraft !== null}
          {@render draftDetail(dialogDraft)}
        {:else if lastDraft !== null}
          {@render draftDetail(lastDraft)}
        {/if}
      {:else if form.kind === 'remote'}
        {#if dialogRemote !== null}
          {@render remoteDetail(dialogRemote)}
        {:else if lastRemote !== null}
          {@render remoteDetail(lastRemote)}
        {/if}
      {:else}
        {@render editDetail(form.plugin)}
      {/if}
    {/if}
  </DialogContent>
</Dialog>
