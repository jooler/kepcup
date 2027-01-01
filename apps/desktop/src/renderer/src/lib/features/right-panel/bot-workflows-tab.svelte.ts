import { untrack } from 'svelte';
import type {
  WorkflowInputSummary,
  WorkflowInputValue,
  WorkflowsGetOutput,
  WorkflowsListItem,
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

/**
 * 右栏「产物 → 工作流」的状态与行为（D74 §3.5.3）：把组件逻辑抽成 `.svelte.ts` 控制器，
 * 便于在 node 环境做行为级测试（仓库惯例，同 BotGroupLeaderController）：
 * - 列表 `workflows.list`、详情 `workflows.get`、运行 `workflows.run`（带参数表单校验）、
 *   删除 `workflows.delete`（二次确认 + 防重）；
 * - 运行进行中（`running`）禁用运行 / 删除，防止与运行请求并发（列表、详情、删除入口同口径）。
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
}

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

  runTarget = $state<WorkflowRunTarget | null>(null);
  runOpen = $state(false);
  runValues = $state<WorkflowFormValues>({});
  runError = $state<string | null>(null);
  running = $state(false);
  runningWorkflowId = $state<string | null>(null);

  deleteTarget = $state<WorkflowsListItem | null>(null);
  deleting = $state(false);

  #listSeq = 0;
  #detailSeq = 0;
  #loadedFor = '';
  readonly #input: BotWorkflowsTabInput;

  constructor(input: BotWorkflowsTabInput) {
    this.#input = input;
  }

  /** 组件 `$effect` 里调用：换 Bot / 换来源时重置视图并重拉列表。 */
  sync(): void {
    const key = `${this.#input.botId()}\u0000${this.#input.source()}`;
    if (key === this.#loadedFor) return;
    this.#loadedFor = key;
    untrack(() => {
      this.workflows = [];
      this.loaded = false;
      this.detailId = null;
      this.detail = null;
      this.detailError = null;
      this.runTarget = null;
      this.runOpen = false;
      this.deleteTarget = null;
      void this.loadList();
    });
  }

  /** 组件 `$effect` 里调用：进入详情子页时拉 `workflows.get`，退出时清空。 */
  syncDetail(): void {
    const id = this.detailId;
    if (id === null) {
      this.detail = null;
      this.detailError = null;
      return;
    }
    untrack(() => void this.loadDetail(id));
  }

  async loadList(): Promise<void> {
    const seq = ++this.#listSeq;
    this.loading = true;
    this.loadError = null;
    try {
      const result = await callSource<{ workflows: WorkflowsListItem[] }>(
        this.#input.source(),
        'workflows.list',
        { botId: this.#input.botId() },
      );
      if (seq !== this.#listSeq) return;
      this.workflows = result.workflows;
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
    this.detailLoading = true;
    this.detailError = null;
    this.detail = null;
    try {
      const result = await callSource<WorkflowsGetOutput>(this.#input.source(), 'workflows.get', {
        botId: this.#input.botId(),
        workflowId,
      });
      if (seq !== this.#detailSeq) return;
      this.detail = result;
    } catch (error) {
      if (seq !== this.#detailSeq) return;
      this.detailError = errorText(
        (error as { code?: string } | undefined)?.code,
        t('workflowsTab.actionFailed'),
      );
    } finally {
      if (seq === this.#detailSeq) this.detailLoading = false;
    }
  }

  /** 列表卡片点击：进入详情子页。 */
  openDetail(workflowId: string): void {
    this.detailId = workflowId;
  }

  /** 详情页返回列表。 */
  backToList(): void {
    this.detailId = null;
  }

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
    this.running = true;
    this.runningWorkflowId = target.workflowId;
    try {
      await callSource(this.#input.source(), 'workflows.run', {
        botId: this.#input.botId(),
        workflowId: target.workflowId,
        conversationId,
        ...(Object.keys(inputs).length > 0 ? { inputs } : {}),
      });
      toast.success(t('workflowsTab.started'));
      await this.loadList();
      if (this.detailId === target.workflowId) await this.loadDetail(target.workflowId);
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
    this.deleting = true;
    try {
      const result = await callSource<{ ok: boolean }>(this.#input.source(), 'workflows.delete', {
        botId: this.#input.botId(),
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
}
