import { untrack } from 'svelte';
import {
  isValidWorkflowId,
  type WorkflowInputSummary,
  type WorkflowInputValue,
  type WorkflowRunHistoryItem,
  type WorkflowSaveOutput,
  type WorkflowVersion,
  type WorkflowsExportOutput,
  type WorkflowsGetOutput,
  type WorkflowsImportOutput,
  type WorkflowsListItem,
  type WorkflowsRunsOutput,
  type WorkflowsVersionGetOutput,
  type WorkflowsVersionsOutput,
} from '@kepcup/shared';
import { toast } from 'svelte-sonner';
import { errorText, t } from '$lib/i18n';
import { callSource } from '$lib/rpc/source-call';
import type { SourceId } from '$lib/rpc/connections.svelte';
import {
  collectWorkflowInputs,
  initialWorkflowFormValues,
  type WorkflowFormValue,
  type WorkflowFormValues,
} from './workflow-form';
import { canRunWorkflow } from './workflow-view';
import { rewriteWorkflowFrontmatterId, validateWorkflowDraft } from './workflow-edit';
import {
  collectWorkflowTags,
  filterWorkflows,
  hasWorkflowListFilter,
} from './workflow-list-filter';
import {
  combineErrorDetail,
  defaultWorkflowFileDialogs,
  isWorkflowImportConflict,
  workflowPackageFileName,
  type WorkflowFileDialogs,
} from './workflow-transfer';

/**
 * 右栏「产物 → 工作流」的状态与行为（D74 §3.5.3）：把组件逻辑抽成 `.svelte.ts` 控制器，
 * 便于在 node 环境做行为级测试（仓库惯例，同 BotGroupLeaderController）：
 * - 列表 `workflows.list`、详情 `workflows.get`、运行 `workflows.run`（带参数表单校验）、
 *   删除 `workflows.delete`（二次确认 + 防重）；
 * - 运行进行中（`running`）禁用运行 / 删除，防止与运行请求并发（列表、详情、删除入口同口径）；
 * - P1：详情页编辑 workflow.md（基础校验 + `workflows.save`）与「另存为新工作流」；
 *   运行历史 `workflows.runs`（键集分页 / 加载更多）；版本历史 `workflows.versions`、
 *   预览 `workflows.versionGet`、回滚 `workflows.restoreVersion`（二次确认）；
 * - 审查遗留（P1）：未保存草稿离开确认（`pendingDiscard`，返回列表 / 切 Bot·来源都拦下）；含
 *   scripts 的工作流禁止另存（另存只写 workflow.md，不复制 scripts/）；保存前重拉服务端内容与
 *   编辑基线比对（不一致弹覆盖确认），保存期间草稿变化则保留编辑态；`loadDetail` 校验
 *   `detailId` 并递增 `#detailSeq`，过期 / 错位响应不落地；刷新详情保留旧值直到新值到达。
 * - P2：导出（`workflows.export`，保存对话框选路径，取消静默）与导入（`workflows.import`，
 *   选 `.kepworkflow` 包；目标已存在弹覆盖确认后带 `overwrite: true` 重试；可选目标 id 另存）；
 *   列表搜索 + 标签筛选（`workflow-list-filter.ts` 纯函数）。
 */

export interface WorkflowRunTarget {
  readonly workflowId: string;
  readonly name: string;
  readonly inputs: readonly WorkflowInputSummary[];
}

/** 列表 / 详情发起运行的入参（带定义是否有效的标记）。 */
export interface WorkflowRunRequest extends WorkflowRunTarget {
  readonly valid: boolean;
}

export interface BotWorkflowsTabInput {
  botId: () => string;
  /** 运行工作流的会话落点（workflows.run 必填；缺省时运行报错提示）。 */
  conversationId: () => string | undefined;
  source: () => SourceId;
  /** P2 导出 / 导入的文件对话框（缺省走 preload；node 测试注入替身）。 */
  dialogs?: WorkflowFileDialogs;
}

interface WorkflowContext {
  readonly botId: string;
  readonly source: SourceId;
}

/** 运行历史每页条数（与后端默认一致）。 */
export const WORKFLOW_RUNS_PAGE_SIZE = 20;
/** 版本历史一次取的条数（后端上限 100；更多需另加游标分页）。 */
export const WORKFLOW_VERSIONS_LIMIT = 100;

export class BotWorkflowsTabController {
  workflows = $state<WorkflowsListItem[]>([]);
  loaded = $state(false);
  loading = $state(false);
  loadError = $state<string | null>(null);

  /** 非 null = 正在看该工作流的详情子页；null = 列表。 */
  detailId = $state<string | null>(null);
  detail = $state<WorkflowsGetOutput | null>(null);
  detailLoading = $state(false);
  detailError = $state<string | null>(null);

  /** P1 编辑：详情页里编辑 workflow.md 原文（`draft` 与 `detail.content` 不同 = 有改动）。 */
  editing = $state(false);
  draft = $state('');
  saving = $state(false);
  editError = $state<string | null>(null);
  dirty = $derived(this.editing && this.detail !== null && this.draft !== this.detail.content);

  /** 有未保存草稿时离开当前编辑的确认（'back' 返回列表 / 'switch' 切 Bot·来源）。 */
  pendingDiscard = $state<'back' | 'switch' | null>(null);
  /** 保存前发现服务端内容与编辑基线不一致 → 覆盖确认弹框。 */
  saveConflict = $state(false);

  /** 另存为新工作流对话框。 */
  saveAsOpen = $state(false);
  saveAsId = $state('');
  saveAsError = $state<string | null>(null);
  /** 含 scripts 的工作流不能另存（另存只写 workflow.md，不复制 scripts/）。 */
  saveAsScriptsBlocked = $derived(this.detail !== null && this.detail.scripts.length > 0);

  /** P1 运行历史（键集分页）。 */
  runs = $state<WorkflowRunHistoryItem[]>([]);
  runsHasMore = $state(false);
  runsLoaded = $state(false);
  runsLoading = $state(false);
  runsError = $state<string | null>(null);

  /** P1 版本历史 / 预览 / 回滚确认。 */
  versions = $state<WorkflowVersion[]>([]);
  versionsLoaded = $state(false);
  versionsLoading = $state(false);
  versionsError = $state<string | null>(null);
  previewCommit = $state<string | null>(null);
  previewContent = $state<string | null>(null);
  previewLoading = $state(false);
  previewError = $state<string | null>(null);
  restoreTarget = $state<WorkflowVersion | null>(null);
  restoring = $state(false);

  runTarget = $state<WorkflowRunTarget | null>(null);
  runOpen = $state(false);
  runValues = $state<WorkflowFormValues>({});
  runError = $state<string | null>(null);
  running = $state(false);
  runningWorkflowId = $state<string | null>(null);

  deleteTarget = $state<WorkflowsListItem | null>(null);
  deleting = $state(false);

  /** P2 列表搜索 / 标签筛选（标签从当前列表聚合；切 Bot / 来源时清空）。 */
  listQuery = $state('');
  listTags = $state<string[]>([]);
  allTags = $derived(collectWorkflowTags(this.workflows));
  filteredWorkflows = $derived(
    filterWorkflows(this.workflows, { query: this.listQuery, tags: this.listTags }),
  );
  hasListFilter = $derived(hasWorkflowListFilter({ query: this.listQuery, tags: this.listTags }));

  /** P2 导出 / 导入。 */
  exporting = $state(false);
  importOpen = $state(false);
  importPath = $state('');
  importTargetId = $state('');
  importError = $state<string | null>(null);
  importing = $state(false);
  importConflict = $state(false);

  #listSeq = 0;
  #detailSeq = 0;
  #runsSeq = 0;
  #versionsSeq = 0;
  #previewSeq = 0;
  #detailFor: string | null = null;
  /** 当前视图所属的 Bot / 来源（`sync` 已落地的上下文）。 */
  #loadedContext: WorkflowContext | null = null;
  /** 切 Bot / 来源被草稿确认拦下期间，编辑仍归属原上下文（保存 / 回滚都写回原 Bot）。 */
  #pinned: WorkflowContext | null = null;
  /** 等草稿确认（或编辑结束）后再落地的切换目标。 */
  #pendingSwitch: WorkflowContext | null = null;
  /** 开始编辑时的服务端内容基线（保存前比对，检测期间是否被别处改过）。 */
  #editBaseline = '';
  readonly #input: BotWorkflowsTabInput;
  readonly #dialogs: WorkflowFileDialogs;

  constructor(input: BotWorkflowsTabInput) {
    this.#input = input;
    this.#dialogs = input.dialogs ?? defaultWorkflowFileDialogs();
  }

  /** 当前操作归属的 Bot / 来源：被草稿确认拦下的切换期间仍是原上下文。 */
  #ctx(): WorkflowContext {
    return this.#pinned ?? { botId: this.#input.botId(), source: this.#input.source() };
  }

  /** 组件 `$effect` 里调用：换 Bot / 换来源时重置视图并重拉列表（有未保存草稿先确认）。 */
  sync(): void {
    const next: WorkflowContext = { botId: this.#input.botId(), source: this.#input.source() };
    if (this.#loadedContext !== null && this.#sameContext(this.#loadedContext, next)) return;
    if (untrack(() => this.dirty)) {
      this.#pinned ??= this.#loadedContext;
      this.#pendingSwitch = next;
      this.pendingDiscard = 'switch';
      return;
    }
    this.#applySync(next);
  }

  #sameContext(a: WorkflowContext, b: WorkflowContext): boolean {
    return a.botId === b.botId && a.source === b.source;
  }

  #applySync(context: WorkflowContext): void {
    this.#loadedContext = context;
    this.#pinned = null;
    this.#pendingSwitch = null;
    untrack(() => {
      this.workflows = [];
      this.loaded = false;
      this.detailId = null;
      this.#detailFor = null;
      this.detail = null;
      this.detailError = null;
      this.pendingDiscard = null;
      this.#resetDetailPanels();
      this.runTarget = null;
      this.runOpen = false;
      this.deleteTarget = null;
      this.listQuery = '';
      this.listTags = [];
      this.importOpen = false;
      this.importPath = '';
      this.importTargetId = '';
      this.importError = null;
      this.importConflict = false;
      void this.loadList();
    });
  }

  /** 组件 `$effect` 里调用：进入详情子页时拉详情 / 运行历史 / 版本历史，退出时清空。 */
  syncDetail(): void {
    const id = this.detailId;
    if (id === null) {
      this.#detailFor = null;
      this.detail = null;
      this.detailError = null;
      this.#resetDetailPanels();
      return;
    }
    if (this.#detailFor === id) return;
    this.#detailFor = id;
    untrack(() => {
      this.#resetDetailPanels();
      void this.loadDetail(id);
      void this.loadRuns(true);
      void this.loadVersions();
    });
  }

  #resetDetailPanels(): void {
    this.#detailSeq += 1;
    this.detailLoading = false;
    this.#runsSeq += 1;
    this.#versionsSeq += 1;
    this.#previewSeq += 1;
    this.editing = false;
    this.draft = '';
    this.editError = null;
    this.saveConflict = false;
    this.#editBaseline = '';
    this.saveAsOpen = false;
    this.saveAsId = '';
    this.saveAsError = null;
    this.runs = [];
    this.runsHasMore = false;
    this.runsLoaded = false;
    this.runsLoading = false;
    this.runsError = null;
    this.versions = [];
    this.versionsLoaded = false;
    this.versionsLoading = false;
    this.versionsError = null;
    this.previewCommit = null;
    this.previewContent = null;
    this.previewLoading = false;
    this.previewError = null;
    this.restoreTarget = null;
  }

  async loadList(): Promise<void> {
    const seq = ++this.#listSeq;
    const { botId, source } = this.#ctx();
    this.loading = true;
    this.loadError = null;
    try {
      const result = await callSource<{ workflows: WorkflowsListItem[] }>(
        source,
        'workflows.list',
        {
          botId,
        },
      );
      if (seq !== this.#listSeq) return;
      this.workflows = result.workflows;
      // 已选标签在新列表里不存在（工作流被删 / 改了标签）时剔除，避免出现空列表却没有可见标签。
      const available = collectWorkflowTags(result.workflows);
      if (this.listTags.some((tag) => !available.includes(tag))) {
        this.listTags = this.listTags.filter((tag) => available.includes(tag));
      }
    } catch (error) {
      if (seq !== this.#listSeq) return;
      this.loadError = errorText(
        (error as { code?: string } | undefined)?.code,
        t('workflowsTab.loadFailed'),
      );
    } finally {
      if (seq === this.#listSeq) {
        this.loaded = true;
        this.loading = false;
      }
    }
  }

  async loadDetail(workflowId: string): Promise<void> {
    const seq = ++this.#detailSeq;
    const { botId, source } = this.#ctx();
    this.detailLoading = true;
    this.detailError = null;
    // 刷新同一工作流时保留旧 detail 直到新值到达（避免整块闪 loading）；切到别的工作流才清空。
    if (this.detail !== null && this.detail.workflowId !== workflowId) this.detail = null;
    try {
      const result = await callSource<WorkflowsGetOutput>(source, 'workflows.get', {
        botId,
        workflowId,
      });
      if (seq !== this.#detailSeq || this.detailId !== workflowId) return;
      this.detail = result;
    } catch (error) {
      if (seq !== this.#detailSeq || this.detailId !== workflowId) return;
      this.detailError = errorText(
        (error as { code?: string } | undefined)?.code,
        t('workflowsTab.actionFailed'),
      );
    } finally {
      if (seq === this.#detailSeq && this.detailId === workflowId) this.detailLoading = false;
    }
  }

  /** 列表卡片点击：进入详情子页。 */
  openDetail(workflowId: string): void {
    this.detailId = workflowId;
  }

  /** 详情页返回列表：有未保存草稿时先弹确认（`pendingDiscard = 'back'`）。 */
  requestBack(): void {
    if (this.dirty) {
      this.pendingDiscard = 'back';
      return;
    }
    this.backToList();
  }

  /** 详情页返回列表（不弹确认）。 */
  backToList(): void {
    this.detailId = null;
  }

  /** 未保存草稿确认框：确认放弃 → 按 `pendingDiscard` 返回列表或执行挂起的切换。 */
  confirmDiscard(): void {
    const action = this.pendingDiscard;
    if (action === null) return;
    this.pendingDiscard = null;
    this.editing = false;
    this.draft = '';
    this.editError = null;
    this.saveConflict = false;
    this.#editBaseline = '';
    if (this.#pendingSwitch !== null) {
      this.#applySync(this.#pendingSwitch);
      return;
    }
    if (action === 'back') this.backToList();
  }

  /** 未保存草稿确认框：继续编辑（挂起的切换等编辑结束后再落地）。 */
  cancelDiscard(): void {
    if (this.saving) return;
    this.pendingDiscard = null;
  }

  // --- P1：编辑 / 另存为 ------------------------------------------------------

  startEdit(): void {
    const detail = this.detail;
    if (detail === null || this.saving) return;
    this.editing = true;
    this.draft = detail.content;
    this.editError = null;
    this.saveConflict = false;
    this.#editBaseline = detail.content;
  }

  cancelEdit(): void {
    if (this.saving) return;
    this.editing = false;
    this.draft = '';
    this.editError = null;
    this.saveConflict = false;
    this.#editBaseline = '';
    if (this.#pendingSwitch !== null) this.#applySync(this.#pendingSwitch);
  }

  setDraft(value: string): void {
    this.draft = value;
    this.editError = null;
  }

  /**
   * 保存当前编辑：基础校验 → 重拉服务端内容与编辑基线比对（不一致弹覆盖确认）→
   * `workflows.save` → 刷新详情 / 列表 / 版本历史。
   */
  async saveEdit(): Promise<boolean> {
    const detail = this.detail;
    if (detail === null || this.saving) return false;
    if (!this.dirty) return false;
    const validation = validateWorkflowDraft(this.draft);
    if (!validation.ok) {
      this.editError = t(validation.key, validation.params);
      return false;
    }
    const { botId, source } = this.#ctx();
    const submitted = this.draft;
    this.saving = true;
    this.editError = null;
    try {
      let fresh: WorkflowsGetOutput;
      try {
        fresh = await callSource<WorkflowsGetOutput>(source, 'workflows.get', {
          botId,
          workflowId: detail.workflowId,
        });
      } catch (error) {
        const message = errorText(
          (error as { code?: string } | undefined)?.code,
          t('workflowsTab.saveFailed'),
        );
        this.editError = message;
        toast.error(message);
        return false;
      }
      if (fresh.content !== this.#editBaseline) {
        this.saveConflict = true;
        return false;
      }
      return await this.#writeDraft(detail.workflowId, submitted);
    } finally {
      this.saving = false;
    }
  }

  /** 冲突确认框：取消覆盖（保留编辑态与草稿，可稍后再存）。 */
  cancelOverwriteSave(): void {
    if (this.saving) return;
    this.saveConflict = false;
  }

  /** 冲突确认框：确认覆盖 → 以当前草稿直接写入服务端。 */
  async confirmOverwriteSave(): Promise<boolean> {
    const detail = this.detail;
    if (detail === null || this.saving || !this.saveConflict) return false;
    this.saveConflict = false;
    this.saving = true;
    this.editError = null;
    try {
      return await this.#writeDraft(detail.workflowId, this.draft);
    } finally {
      this.saving = false;
    }
  }

  async #writeDraft(workflowId: string, content: string): Promise<boolean> {
    const { botId, source } = this.#ctx();
    try {
      const result = await callSource<WorkflowSaveOutput>(source, 'workflows.save', {
        botId,
        workflowId,
        content,
      });
      if (!result.ok) {
        const message = result.error ?? t('workflowsTab.saveFailed');
        this.editError = message;
        toast.error(message);
        return false;
      }
      toast.success(t('workflowsTab.saved'));
      this.saveConflict = false;
      this.#editBaseline = content;
      // 保存期间草稿又被改了（程序化 setDraft）：保留编辑态，新基线是刚保存的内容。
      if (this.editing && this.draft !== content) {
        await this.loadDetail(workflowId);
        return true;
      }
      this.editing = false;
      this.draft = '';
      this.editError = null;
      if (this.#pendingSwitch !== null) {
        this.#applySync(this.#pendingSwitch);
        return true;
      }
      await this.#refreshDetail(workflowId);
      return true;
    } catch (error) {
      const message = errorText(
        (error as { code?: string } | undefined)?.code,
        t('workflowsTab.saveFailed'),
      );
      this.editError = message;
      toast.error(message);
      return false;
    }
  }

  /** 保存 / 回滚成功后刷新：详情仍在该工作流才刷详情与版本；离开时不再落地（loadDetail 自带校验）。 */
  async #refreshDetail(workflowId: string): Promise<void> {
    const onDetail = this.detailId === workflowId;
    const refreshes: Promise<void>[] = [];
    if (onDetail) refreshes.push(this.loadDetail(workflowId));
    refreshes.push(this.loadList());
    if (onDetail) refreshes.push(this.loadVersions());
    await Promise.all(refreshes);
  }

  openSaveAs(): void {
    if (this.detail === null || this.saving) return;
    this.saveAsId = '';
    this.saveAsError = null;
    this.saveAsOpen = true;
  }

  setSaveAsId(value: string): void {
    this.saveAsId = value;
    this.saveAsError = null;
  }

  closeSaveAs(): void {
    if (this.saving) return;
    this.saveAsOpen = false;
    this.saveAsError = null;
  }

  /**
   * 另存为新工作流：含 scripts 的工作流直接拦下（另存只写 workflow.md，不复制 scripts/）→
   * 校验新 id → 重拉列表查重 → 改写 frontmatter `id:` → `workflows.save` → 切到新工作流。
   */
  async confirmSaveAs(): Promise<boolean> {
    const detail = this.detail;
    if (detail === null || this.saving) return false;
    if (detail.scripts.length > 0) {
      this.saveAsError = t('workflowsTab.saveAsScriptsBlocked');
      return false;
    }
    const newId = this.saveAsId.trim();
    if (!isValidWorkflowId(newId)) {
      this.saveAsError = t('workflowsTab.saveAsInvalidId');
      return false;
    }
    if (newId === detail.workflowId || this.workflows.some((entry) => entry.workflowId === newId)) {
      this.saveAsError = t('workflowsTab.saveAsDuplicate', { id: newId });
      return false;
    }
    const content = rewriteWorkflowFrontmatterId(this.editing ? this.draft : detail.content, newId);
    const validation = validateWorkflowDraft(content);
    if (!validation.ok) {
      this.saveAsError = t(validation.key, validation.params);
      return false;
    }
    const { botId, source } = this.#ctx();
    this.saving = true;
    this.saveAsError = null;
    try {
      // 内存里的列表可能过期（Bot 刚在别处建了同名）：保存前重拉一次查重，防静默覆盖。
      let listed: { workflows: WorkflowsListItem[] };
      try {
        listed = await callSource<{ workflows: WorkflowsListItem[] }>(source, 'workflows.list', {
          botId,
        });
      } catch (error) {
        const message = errorText(
          (error as { code?: string } | undefined)?.code,
          t('workflowsTab.saveFailed'),
        );
        this.saveAsError = message;
        toast.error(message);
        return false;
      }
      if (listed.workflows.some((entry) => entry.workflowId === newId)) {
        this.saveAsError = t('workflowsTab.saveAsDuplicate', { id: newId });
        return false;
      }
      const result = await callSource<WorkflowSaveOutput>(source, 'workflows.save', {
        botId,
        workflowId: newId,
        content,
      });
      if (!result.ok) {
        const message = result.error ?? t('workflowsTab.saveFailed');
        this.saveAsError = message;
        toast.error(message);
        return false;
      }
      toast.success(t('workflowsTab.saveAsDone', { id: newId }));
      this.saveAsOpen = false;
      this.editing = false;
      this.draft = '';
      this.#editBaseline = '';
      if (this.#pendingSwitch !== null) {
        this.#applySync(this.#pendingSwitch);
        return true;
      }
      this.clearListFilter();
      await this.loadList();
      this.openDetail(newId);
      return true;
    } catch (error) {
      const message = errorText(
        (error as { code?: string } | undefined)?.code,
        t('workflowsTab.saveFailed'),
      );
      this.saveAsError = message;
      toast.error(message);
      return false;
    } finally {
      this.saving = false;
    }
  }

  // --- P1：运行历史 -----------------------------------------------------------

  async loadRuns(reset = true): Promise<void> {
    const workflowId = this.detailId;
    if (workflowId === null) return;
    if (!reset && (this.runsLoading || !this.runsHasMore)) return;
    const seq = ++this.#runsSeq;
    const { botId, source } = this.#ctx();
    this.runsLoading = true;
    this.runsError = null;
    try {
      const last = this.runs[this.runs.length - 1];
      const before =
        !reset && last !== undefined ? { createdAt: last.createdAt, runId: last.runId } : undefined;
      const result = await callSource<WorkflowsRunsOutput>(source, 'workflows.runs', {
        botId,
        workflowId,
        limit: WORKFLOW_RUNS_PAGE_SIZE,
        ...(before !== undefined ? { before } : {}),
      });
      if (seq !== this.#runsSeq) return;
      this.runs = reset ? result.runs : [...this.runs, ...result.runs];
      this.runsHasMore = result.hasMore;
      this.runsLoaded = true;
    } catch (error) {
      if (seq !== this.#runsSeq) return;
      this.runsError = errorText(
        (error as { code?: string } | undefined)?.code,
        t('workflowsTab.actionFailed'),
      );
    } finally {
      if (seq === this.#runsSeq) this.runsLoading = false;
    }
  }

  async loadMoreRuns(): Promise<void> {
    if (this.runsLoading || !this.runsHasMore) return;
    await this.loadRuns(false);
  }

  // --- P1：版本历史 / 预览 / 回滚 ----------------------------------------------

  async loadVersions(): Promise<void> {
    const workflowId = this.detailId;
    if (workflowId === null) return;
    const seq = ++this.#versionsSeq;
    const { botId, source } = this.#ctx();
    this.versionsLoading = true;
    this.versionsError = null;
    try {
      const result = await callSource<WorkflowsVersionsOutput>(source, 'workflows.versions', {
        botId,
        workflowId,
        limit: WORKFLOW_VERSIONS_LIMIT,
      });
      if (seq !== this.#versionsSeq) return;
      this.versions = result.versions;
      this.versionsLoaded = true;
    } catch (error) {
      if (seq !== this.#versionsSeq) return;
      this.versionsError = errorText(
        (error as { code?: string } | undefined)?.code,
        t('workflowsTab.actionFailed'),
      );
    } finally {
      if (seq === this.#versionsSeq) this.versionsLoading = false;
    }
  }

  /** 点击版本：加载该版本内容预览；点同一个版本再点一次收起。 */
  async previewVersion(commit: string): Promise<void> {
    const workflowId = this.detailId;
    if (workflowId === null) return;
    if (this.previewCommit === commit) {
      this.closePreview();
      return;
    }
    const seq = ++this.#previewSeq;
    const { botId, source } = this.#ctx();
    this.previewCommit = commit;
    this.previewContent = null;
    this.previewError = null;
    this.previewLoading = true;
    try {
      const result = await callSource<WorkflowsVersionGetOutput>(source, 'workflows.versionGet', {
        botId,
        workflowId,
        commit,
      });
      if (seq !== this.#previewSeq) return;
      this.previewContent = result.content;
    } catch (error) {
      if (seq !== this.#previewSeq) return;
      this.previewError = errorText(
        (error as { code?: string } | undefined)?.code,
        t('workflowsTab.actionFailed'),
      );
    } finally {
      if (seq === this.#previewSeq) this.previewLoading = false;
    }
  }

  closePreview(): void {
    this.#previewSeq += 1;
    this.previewCommit = null;
    this.previewContent = null;
    this.previewError = null;
    this.previewLoading = false;
  }

  /** 请求回滚（弹二次确认框）；当前版本无需回滚，保存 / 回滚 / 运行进行中不允许。 */
  requestRestore(version: WorkflowVersion): void {
    if (version.current) return;
    if (this.restoring || this.saving || this.running) return;
    this.restoreTarget = version;
  }

  cancelRestore(): void {
    if (this.restoring) return;
    this.restoreTarget = null;
  }

  async confirmRestore(): Promise<void> {
    const target = this.restoreTarget;
    const workflowId = this.detailId;
    if (
      target === null ||
      workflowId === null ||
      this.restoring ||
      this.saving ||
      this.running ||
      target.current
    ) {
      return;
    }
    const { botId, source } = this.#ctx();
    this.restoring = true;
    try {
      const result = await callSource<{ ok: boolean; commit: string; workflowId: string }>(
        source,
        'workflows.restoreVersion',
        { botId, workflowId, commit: target.commit },
      );
      if (!result.ok) {
        toast.error(t('workflowsTab.actionFailed'));
        return;
      }
      toast.success(t('workflowsTab.versionRestored'));
      this.restoreTarget = null;
      this.editing = false;
      this.draft = '';
      this.editError = null;
      this.#editBaseline = '';
      this.saveAsOpen = false;
      this.closePreview();
      if (this.#pendingSwitch !== null) {
        this.#applySync(this.#pendingSwitch);
        return;
      }
      await this.#refreshDetail(workflowId);
    } catch (error) {
      toast.error(
        errorText((error as { code?: string } | undefined)?.code, t('workflowsTab.actionFailed')),
      );
    } finally {
      this.restoring = false;
    }
  }

  // --- 运行 / 删除（P0）------------------------------------------------------

  /** 列表 / 详情的运行入口：无参数直接开跑，有参数先弹表单。 */
  requestRun(target: WorkflowRunRequest): void {
    if (!canRunWorkflow(target)) return;
    if (target.inputs.length === 0) {
      void this.startRun(target, {});
      return;
    }
    this.runTarget = {
      workflowId: target.workflowId,
      name: target.name,
      inputs: target.inputs,
    };
    this.runValues = initialWorkflowFormValues(target.inputs);
    this.runError = null;
    this.runOpen = true;
  }

  async startRun(
    target: WorkflowRunTarget,
    inputs: Record<string, WorkflowInputValue>,
  ): Promise<boolean> {
    const conversationId = this.#input.conversationId();
    if (conversationId === undefined) {
      toast.error(t('workflowsTab.noConversation'));
      return false;
    }
    const { botId, source } = this.#ctx();
    this.running = true;
    this.runningWorkflowId = target.workflowId;
    try {
      await callSource(source, 'workflows.run', {
        botId,
        workflowId: target.workflowId,
        conversationId,
        ...(Object.keys(inputs).length > 0 ? { inputs } : {}),
      });
      toast.success(t('workflowsTab.started'));
      await this.loadList();
      if (this.detailId === target.workflowId) {
        await Promise.all([this.loadDetail(target.workflowId), this.loadRuns(true)]);
      }
      return true;
    } catch (error) {
      const message = errorText(
        (error as { code?: string } | undefined)?.code,
        t('workflowsTab.actionFailed'),
      );
      toast.error(message);
      this.runError = message;
      return false;
    } finally {
      this.running = false;
      this.runningWorkflowId = null;
    }
  }

  async submitRun(): Promise<void> {
    const target = this.runTarget;
    if (target === null || this.running) return;
    const collected = collectWorkflowInputs(target.inputs, this.runValues);
    if (!collected.ok) {
      this.runError =
        collected.reason === 'required'
          ? t('workflowsTab.runMissingRequired', { name: collected.field })
          : t('workflowsTab.runInvalidNumber', { name: collected.field });
      return;
    }
    const ok = await this.startRun(target, collected.inputs);
    if (ok) {
      this.runOpen = false;
      this.runTarget = null;
    }
  }

  setRunValue(name: string, value: WorkflowFormValue): void {
    this.runValues = { ...this.runValues, [name]: value };
    this.runError = null;
  }

  closeRunDialog(): void {
    this.runOpen = false;
  }

  /** 请求删除（弹确认框）；运行进行中不允许删除（防与运行并发）。 */
  requestDelete(item: WorkflowsListItem): void {
    if (this.running) return;
    this.deleteTarget = item;
  }

  cancelDelete(): void {
    this.deleteTarget = null;
  }

  async confirmDelete(): Promise<void> {
    const target = this.deleteTarget;
    if (target === null || this.deleting || this.running) return;
    const { botId, source } = this.#ctx();
    this.deleting = true;
    try {
      const result = await callSource<{ ok: boolean }>(source, 'workflows.delete', {
        botId,
        workflowId: target.workflowId,
      });
      if (!result.ok) {
        toast.error(t('workflowsTab.actionFailed'));
        return;
      }
      toast.success(t('workflowsTab.deleted'));
      this.deleteTarget = null;
      if (this.detailId === target.workflowId) this.detailId = null;
      await this.loadList();
    } catch (error) {
      toast.error(
        errorText((error as { code?: string } | undefined)?.code, t('workflowsTab.actionFailed')),
      );
    } finally {
      this.deleting = false;
    }
  }

  // --- P2：列表搜索 / 标签筛选 ------------------------------------------------

  setListQuery(value: string): void {
    this.listQuery = value;
  }

  /** 点击标签切换选中（多选，命中全部已选标签）。 */
  toggleListTag(tag: string): void {
    this.listTags = this.listTags.includes(tag)
      ? this.listTags.filter((item) => item !== tag)
      : [...this.listTags, tag];
  }

  clearListFilter(): void {
    this.listQuery = '';
    this.listTags = [];
  }

  // --- P2：导出（`workflows.export`）-------------------------------------------

  /** 导出当前详情工作流：先弹保存对话框选路径（取消静默）→ `workflows.export`。 */
  async exportCurrent(): Promise<boolean> {
    const detail = this.detail;
    if (detail === null || this.exporting || this.saving || this.editing || this.restoring) {
      return false;
    }
    const { botId, source } = this.#ctx();
    this.exporting = true;
    try {
      let target: string | null;
      try {
        target = await this.#dialogs.saveFile({
          title: t('workflowsTab.exportDialogTitle', { name: detail.name }),
          defaultFileName: workflowPackageFileName(detail.workflowId),
          extensions: ['kepworkflow'],
        });
      } catch (error) {
        toast.error(this.#failureText(error, t('workflowsTab.exportFailed')));
        return false;
      }
      if (target === null || target === undefined) return false;
      try {
        const result = await callSource<WorkflowsExportOutput>(source, 'workflows.export', {
          botId,
          workflowId: detail.workflowId,
          path: target,
        });
        toast.success(t('workflowsTab.exportDone', { path: result.path }));
        return true;
      } catch (error) {
        toast.error(this.#failureText(error, t('workflowsTab.exportFailed')));
        return false;
      }
    } finally {
      this.exporting = false;
    }
  }

  // --- P2：导入（`.kepworkflow`）------------------------------------------------

  openImport(): void {
    if (this.importing) return;
    this.importPath = '';
    this.importTargetId = '';
    this.importError = null;
    this.importConflict = false;
    this.importOpen = true;
  }

  closeImport(): void {
    if (this.importing) return;
    this.importOpen = false;
    this.importConflict = false;
    this.importError = null;
  }

  setImportPath(value: string): void {
    this.importPath = value;
    this.importError = null;
  }

  setImportTargetId(value: string): void {
    this.importTargetId = value;
    this.importError = null;
  }

  /** 选 `.kepworkflow` 包文件（取消 / 无对话框环境返回 null，静默）。 */
  async pickImportFile(): Promise<string | null> {
    if (this.importing) return null;
    try {
      const picked = await this.#dialogs.selectFile(['kepworkflow']);
      if (picked === null || picked === undefined) return null;
      this.setImportPath(picked);
      return picked;
    } catch (error) {
      this.importError = this.#failureText(error, t('workflowsTab.importPickFailed'));
      return null;
    }
  }

  /** 确认导入：校路径与可选目标 id → `workflows.import`；目标已存在转覆盖确认。 */
  async confirmImport(): Promise<boolean> {
    if (this.importing) return false;
    const path = this.importPath.trim();
    if (path.length === 0) {
      this.importError = t('workflowsTab.importNoFile');
      return false;
    }
    const targetId = this.importTargetId.trim();
    if (targetId.length > 0 && !isValidWorkflowId(targetId)) {
      this.importError = t('workflowsTab.importInvalidId');
      return false;
    }
    return await this.#runImport(path, targetId.length > 0 ? targetId : undefined, false);
  }

  /** 覆盖确认（导入对话框的第二步）：取消回到导入表单，保留已选路径，可改目标 id 再试。 */
  cancelImportConflict(): void {
    if (this.importing) return;
    this.importConflict = false;
  }

  /** 覆盖确认（导入对话框的第二步）：确认覆盖 → 带 `overwrite: true` 重试导入。 */
  async confirmImportOverwrite(): Promise<boolean> {
    if (this.importing || !this.importConflict) return false;
    const path = this.importPath.trim();
    const targetId = this.importTargetId.trim();
    this.importConflict = false;
    if (path.length === 0) {
      this.importError = t('workflowsTab.importNoFile');
      return false;
    }
    return await this.#runImport(path, targetId.length > 0 ? targetId : undefined, true);
  }

  async #runImport(
    path: string,
    workflowId: string | undefined,
    overwrite: boolean,
  ): Promise<boolean> {
    const ctx = this.#ctx();
    const { botId, source } = ctx;
    this.importing = true;
    this.importError = null;
    try {
      const result = await callSource<WorkflowsImportOutput>(source, 'workflows.import', {
        botId,
        path,
        ...(workflowId !== undefined ? { workflowId } : {}),
        ...(overwrite ? { overwrite: true } : {}),
      });
      toast.success(
        t(result.overwritten ? 'workflowsTab.importOverwritten' : 'workflowsTab.importDone', {
          name: result.name,
          id: result.workflowId,
        }),
      );
      this.importOpen = false;
      this.importConflict = false;
      this.importPath = '';
      this.importTargetId = '';
      this.importError = null;
      this.clearListFilter();
      await this.loadList();
      // 导入期间切换了 Bot / 来源：不在新上下文里打开旧 Bot 的工作流详情。
      if (this.#sameContext(this.#ctx(), ctx)) this.openDetail(result.workflowId);
      return true;
    } catch (error) {
      if (!overwrite && isWorkflowImportConflict(error)) {
        this.importConflict = true;
        return false;
      }
      const message = this.#failureText(error, t('workflowsTab.importFailed'));
      this.importError = message;
      toast.error(message);
      return false;
    } finally {
      this.importing = false;
    }
  }

  /** 失败文案：通用错误码文案 + 后端具体原因（不吞掉后端 message）。 */
  #failureText(error: unknown, fallback: string): string {
    const code = (error as { code?: string } | undefined)?.code;
    return combineErrorDetail(errorText(code, fallback), error);
  }
}
