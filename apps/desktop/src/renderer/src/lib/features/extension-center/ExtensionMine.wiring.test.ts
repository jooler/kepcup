import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';

const source = readFileSync(new URL('./ExtensionMine.svelte', import.meta.url), 'utf8');

/** 去空白后比较源码片段：不写死缩进 / 换行，模板格式化改动不会误伤断言。 */
function compact(value: string): string {
  return value.replace(/\s+/g, '');
}

const flat = compact(source);

function hasSnippet(fragment: string): boolean {
  return flat.includes(compact(fragment));
}

function fnBody(name: string, next: string): string {
  const start = source.indexOf(`function ${name}(`);
  const end = source.indexOf(`function ${next}(`, start);
  if (start < 0 || end < 0) throw new Error(`cannot find ${name} .. ${next}`);
  return source.slice(start, end);
}

describe('ExtensionMine.svelte wiring', () => {
  it('never shows a scrollbar on the tab row, and the pane scroll container is flush with its host edge', () => {
    // 页签行：-mb-px + overflow-x-auto 会把纵向也算成 auto，带出 1px 常驻竖向滚动条；
    // 改用 flex-wrap（窄时换行），整行不设任何 overflow。
    const tabsStart = source.indexOf('data-testid="plugins-mine-tabs"');
    expect(tabsStart).toBeGreaterThan(-1);
    const tabsTag = source.slice(source.lastIndexOf('<div', tabsStart), tabsStart);
    expect(tabsTag).toContain('flex-wrap');
    expect(tabsTag).not.toContain('overflow');
    // 根节点就是滚动容器，视觉留白由它自己的内边距承担（外层不再给横向 padding），
    // 滚动条才能贴住 Connect 两栏卡的右边框。
    const rootStart = source.indexOf('data-testid="extension-mine"');
    expect(rootStart).toBeGreaterThan(-1);
    const rootTag = source.slice(source.lastIndexOf('<div', rootStart), rootStart);
    expect(rootTag).toContain('overflow-y-auto');
    expect(rootTag).not.toContain('pr-0.5');
    // 视觉留白挂在根节点自身（不再有 bleed 分支）。
    expect(compact(rootTag)).toContain(compact('px-4 pt-3 pb-4 sm:px-5 sm:pb-5'));
    expect(source).not.toContain('bleed');
    // 页签选中下划线用绝对定位的 after 伪元素（不撑高、不超溢，折行也不错位）。
    const firstTab = compact(source.slice(tabsStart, source.indexOf('</button>', tabsStart)));
    expect(firstTab).not.toContain('-mb-px');
    expect(firstTab).toContain('after:inset-x-0');
    expect(firstTab).toContain('after:bg-foreground');
  });

  it('renders the four mine tabs through MINE_TABS / bucketMine with counts', () => {
    expect(hasSnippet('{#each MINE_TABS as tab (tab)}')).toBe(true);
    expect(hasSnippet('bucketMine(items, drafts, pinnedReviewId)')).toBe(true);
    expect(hasSnippet('mineTabLabelKey(tab)')).toBe(true);
    expect(hasSnippet('mineTabEmptyKey(')).toBe(true);
    expect(hasSnippet("data-testid={'plugins-mine-tab-' + tab}")).toBe(true);
    expect(hasSnippet("data-testid={'plugins-mine-tab-count-' + tab}")).toBe(true);
    expect(hasSnippet('role="tablist"')).toBe(true);
    // 「待投稿」页签计数 = 本地草稿 + 已撤回的新投稿。
    expect(hasSnippet('drafts: buckets.drafts.length + buckets.withdrawn.length')).toBe(true);
  });

  it('loads local drafts from core and subscribes to draft events', () => {
    expect(hasSnippet("core.call('plugins.submission.drafts.list', undefined,)")).toBe(true);
    expect(hasSnippet("core.onEvent('plugins.submission.draft'")).toBe(true);
    expect(hasSnippet('pluginsSubmissionDraftEventPayloadSchema.safeParse(payload)')).toBe(true);
    expect(hasSnippet('applyDraftEvent(drafts, { id, draft })')).toBe(true);
    expect(hasSnippet('applyDraftEvent(drafts, { id, draft: null })')).toBe(true);
  });

  it('starts a draft from the picked .kepcup file and opens its detail dialog', () => {
    const pick = fnBody('pickPackage', 'startNewVersion');
    expect(hasSnippet(pick)).toBe(true);
    expect(compact(pick)).toContain(
      compact('pickPluginPackageFile(window.kepcup?.platform?.selectFile)'),
    );
    expect(compact(pick)).toContain(compact('newSubmissionStartInput(picked)'));
    expect(compact(pick)).toContain(compact('startDraft('));
    expect(compact(pick)).toContain(
      compact("mineDialogOpen({ kind: 'draft', draftId: draft.id })"),
    );
    const start = fnBody('startDraft', 'reselectDraftFile');
    expect(compact(start)).toContain(
      compact("core.call('plugins.submission.drafts.start', input,)"),
    );
    expect(compact(start)).toContain(compact('upsertDraft(drafts, draft)'));
    expect(compact(start)).toContain(compact("activeTab = 'drafts'"));
    expect(source).not.toContain('selectDirectory');
  });

  it('shows the local precheck status and actions in the draft detail dialog', () => {
    expect(hasSnippet('data-testid="plugins-mine-draft-status"')).toBe(true);
    expect(hasSnippet('t(draftStatusLabelKey(draft.status))')).toBe(true);
    expect(hasSnippet("t('plugins.mine.draftPrecheckingHint')")).toBe(true);
    expect(hasSnippet('draftDetailActions(draft).submit')).toBe(true);
    expect(hasSnippet('draftDetailActions(draft).reselect')).toBe(true);
    expect(hasSnippet('draftDetailActions(draft).retryPrecheck')).toBe(true);
    expect(hasSnippet('data-testid="plugins-mine-submit-action"')).toBe(true);
    expect(hasSnippet('data-testid="plugins-mine-reselect"')).toBe(true);
    expect(hasSnippet('data-testid="plugins-mine-retry-precheck"')).toBe(true);
    expect(hasSnippet('data-testid="plugins-mine-more"')).toBe(true);
    expect(hasSnippet('data-testid="plugins-mine-delete-draft"')).toBe(true);
    expect(hasSnippet("t('plugins.mine.reselectFile')")).toBe(true);
    expect(hasSnippet("t('plugins.mine.deleteDraft')")).toBe(true);
    expect(hasSnippet("t('plugins.mine.deleteDraftConfirm')")).toBe(true);
    expect(hasSnippet('reselectDraftStartInput(draft, picked)')).toBe(true);
  });

  it('retries precheck with the same file on the same draft', () => {
    const retry = fnBody('retryDraftPrecheck', 'reselectForPlugin');
    expect(compact(retry)).toContain(compact('reselectDraftStartInput(draft, draft.filePath)'));
    expect(compact(retry)).toContain(compact("activeTab = 'drafts'"));
    expect(hasSnippet("t('plugins.mine.retryPrecheck')")).toBe(true);
  });

  it('requires login only when submitting and keeps precheck local', () => {
    expect(hasSnippet("if (auth !== 'ready') {")).toBe(true);
    expect(hasSnippet("formError = t('plugins.mine.loginToSubmit')")).toBe(true);
    expect(hasSnippet('!canSubmitDraftNow(draft, auth)')).toBe(true);
    // 「投稿新插件」按钮未登录也可点（仅 unavailable 环境隐藏）。
    expect(hasSnippet("{#if auth !== 'unavailable'}")).toBe(true);
  });

  it('blocks a new-plugin submission locally when the plugin id already exists', () => {
    expect(hasSnippet("t('plugins.mine.pluginIdExists')")).toBe(true);
    expect(hasSnippet('data-testid="plugins-mine-plugin-id-exists"')).toBe(true);
    const submit = fnBody('submitDraft', 'saveEdit');
    expect(compact(submit)).toContain(compact('if (newPluginIdTaken(draft, items)) {'));
    expect(compact(submit)).toContain(compact("formError = t('plugins.mine.pluginIdExists')"));
  });

  it('submits the draft through the shared auto-submitter and pins the plugin in reviewing when done', () => {
    const submit = fnBody('submitDraft', 'saveEdit');
    expect(compact(submit)).toContain(compact('submissionAutoSubmitter.submitNow(draft.id, {'));
    expect(compact(submit)).toContain(
      compact('validateMinePassword(encrypted, password, passwordConfirm)'),
    );
    expect(compact(submit)).toContain(compact('encrypted,'));
    expect(compact(submit)).toContain(compact('readmeMarkdown,'));
    expect(compact(submit)).toContain(compact('releaseNotes,'));
    const handled = fnBody('handleSubmitted', 'submitDraft');
    expect(compact(handled)).toContain(compact('notifyReadmeMedia(transferResult)'));
    expect(compact(handled)).toContain(compact('removeDraftFromList(drafts, draftId)'));
    expect(compact(handled)).toContain(compact('pinnedReviewId = submitted.id'));
    expect(compact(handled)).toContain(compact('pinnedAt = Date.now()'));
    expect(compact(handled)).toContain(compact('closeForm()'));
    expect(compact(handled)).toContain(compact("activeTab = 'reviewing'"));
    expect(compact(handled)).toContain(
      compact('applyRemote([submitted, ...items.filter((item) => item.id !== submitted.id)])'),
    );
    expect(compact(handled)).toContain(compact('loadRemote()'));
  });

  it('shows the 5 second auto-submit countdown and keeps the shared submit path wired', () => {
    expect(hasSnippet('submissionAutoSubmitter.onSubmitted((event) => {')).toBe(true);
    expect(hasSnippet('submissionAutoSubmitter.setFormOverride({')).toBe(true);
    expect(hasSnippet('submissionAutoSubmitter.setRemotePluginIdsProvider(')).toBe(true);
    expect(hasSnippet('submissionAutoSubmitter.retryBlocked()')).toBe(true);
    expect(
      hasSnippet('autoSubmitSecondsRemaining(submissionAutoSubmitter.deadlineOf(draftId), now)'),
    ).toBe(true);
    expect(hasSnippet('data-testid="plugins-mine-auto-submit-countdown"')).toBe(true);
    expect(hasSnippet("data-testid={'plugins-mine-draft-countdown-' + draft.id}")).toBe(true);
    expect(hasSnippet("data-testid={'plugins-mine-draft-auto-error-' + draft.id}")).toBe(true);
    expect(hasSnippet('data-testid="plugins-mine-auto-error"')).toBe(true);
    expect(hasSnippet("t('plugins.mine.autoSubmitCountdown', { seconds: autoSeconds })")).toBe(
      true,
    );
    expect(hasSnippet("t('plugins.mine.submitNow')")).toBe(true);
    // 倒计时时钟只在有待自动提交的草稿时才起定时器。
    expect(hasSnippet('submissionAutoSubmitter.deadlineOf(draft.id) !== null')).toBe(true);
    expect(hasSnippet('setInterval(() => {')).toBe(true);
    expect(hasSnippet('countdownNow = Date.now()')).toBe(true);
    // 在途提交时按钮置灰（自动提交与手动「立即提交」共用同一条路径）。
    expect(hasSnippet('autoSubmitting || !canSubmitDraftNow(draft, auth)')).toBe(true);
    expect(hasSnippet('submissionAutoSubmitter.isSubmitting(draft.id)')).toBe(true);
    expect(hasSnippet('submissionAutoSubmitter.isTransferringMedia(draft.id)')).toBe(true);
    expect(hasSnippet('submissionAutoSubmitter.errorOf(draft.id)')).toBe(true);
  });

  it('disables deleting while a submit is in flight and shows form and auto errors independently', () => {
    // 提交在途时「删除条目」不可用（否则用户以为删了但请求仍会成功）。
    expect(hasSnippet('disabled={autoSubmitting}')).toBe(true);
    expect(hasSnippet('if (submissionAutoSubmitter.isSubmitting(draft.id)) return;')).toBe(true);
    // 手动表单错误不遮蔽自动提交错误文案。
    expect(hasSnippet('autoError !== null && autoError !== formError')).toBe(true);
    // 倒计时文案按秒显示，1 秒刷新一次。
    expect(hasSnippet('}, 1000);')).toBe(true);
  });

  it('starts the auto-submit scheduler at app startup and retries blocked drafts after Connect login', () => {
    const app = readFileSync(new URL('../../../App.svelte', import.meta.url), 'utf8');
    const flatApp = compact(app);
    expect(flatApp).toContain(
      compact(
        "import { submissionAutoSubmitter } from '$lib/features/extension-center/submission-auto-submitter.svelte';",
      ),
    );
    // core 就绪时挂上（与 chat / presence 等全局服务同处）；不依赖「我的插件」页是否打开。
    expect(flatApp).toContain(compact('void submissionAutoSubmitter.start();'));
    // Connect 登录完成后（connectIm 就绪）对被「未登录」挡住的条目重新计 5 秒。
    expect(flatApp).toContain(compact('untrack(() => submissionAutoSubmitter.retryBlocked())'));
  });

  it('jumps from failed remote plugins back to drafts with the new draft first', () => {
    const reselect = fnBody('reselectForPlugin', 'removeDraft');
    expect(compact(reselect)).toContain(compact('versionSubmissionStartInput(picked, plugin)'));
    expect(compact(reselect)).toContain(compact('closeForm()'));
    expect(compact(reselect)).toContain(compact("activeTab = 'drafts'"));
    expect(hasSnippet('data-testid="plugins-mine-failed-reselect"')).toBe(true);
    expect(hasSnippet('onclick={() => void reselectForPlugin(plugin)}')).toBe(true);
    expect(hasSnippet("data-testid={'plugins-mine-open-' + plugin.id}")).toBe(true);
  });

  it('suppresses the review transition toast on withdraw and shows withdrawn items in drafts', () => {
    const withdraw = fnBody('withdraw', 'unpublish');
    expect(compact(withdraw)).toContain(compact('const updated = await api.withdrawPlugin'));
    expect(compact(withdraw)).toContain(compact('notify: false'));
    expect(compact(withdraw)).toContain(compact('remoteSeq += 1'));
    expect(hasSnippet('data-testid="plugins-mine-withdrawn"')).toBe(true);
    expect(hasSnippet("t('plugins.mine.withdrawnBadge')")).toBe(true);
    expect(hasSnippet("data-testid={'plugins-mine-withdrawn-reselect-' + plugin.id}")).toBe(true);
  });

  it('keeps listed plugins in listed while a new version is reviewing', () => {
    expect(hasSnippet('t(pluginBadgeKey(plugin))')).toBe(true);
    expect(hasSnippet("activeTab === 'listed' && canUnpublishMyPlugin(plugin)")).toBe(true);
  });

  it('shares the review poller across reviewing indicators and toasts transitions', () => {
    expect(hasSnippet('submissionReviewPoller.subscribe({')).toBe(true);
    expect(hasSnippet('pendingCount: () => pollPendingCount')).toBe(true);
    expect(hasSnippet('poll: pollReview')).toBe(true);
    expect(hasSnippet('submissionReviewPoller.kick()')).toBe(true);
    expect(hasSnippet('collectReviewTransitions(items, sorted)')).toBe(true);
    expect(hasSnippet('reviewTransitionToastKey(transition)')).toBe(true);
    expect(hasSnippet('reviewTransitionApproved(transition)')).toBe(true);
    expect(hasSnippet('pendingReviewKey(items)')).toBe(true);
    expect(hasSnippet('isPinnedAwaitingRemote(pinnedReviewId, items)')).toBe(true);
    expect(hasSnippet('nextPinnedReviewId(pinnedReviewId, pinnedAt, sorted, Date.now())')).toBe(
      true,
    );
    // 「审核中」页签计数与卡片 / 详情状态都来自同一份 items 与 isPendingReview 口径。
    expect(hasSnippet('isPendingReview(plugin)')).toBe(true);
    expect(hasSnippet('t(pluginBadgeKey(plugin))')).toBe(true);
  });

  it('drops stale list responses so audit results do not regress to reviewing', () => {
    const load = fnBody('loadRemote', 'pollReview');
    expect(compact(load)).toContain(compact('const seq = ++remoteSeq;'));
    expect(compact(load)).toContain(compact('if (seq !== remoteSeq) return true;'));
    const apply = fnBody('applyRemote', 'notifyReviewTransition');
    expect(compact(apply)).toContain(compact('const transitions = notify ?'));
    expect(compact(apply)).toContain(compact('collectReviewTransitions(items, sorted)'));
  });

  it('toasts background precheck completion only when the draft detail is closed', () => {
    const handler = fnBody('handleDraftEvent', 'refreshAll');
    expect(compact(handler)).toContain(compact("previous.status === 'prechecking'"));
    expect(compact(handler)).toContain(compact('!detailOpen'));
    expect(compact(handler)).toContain(compact('draftStatusLabelKey(draft.status)'));
  });
});
