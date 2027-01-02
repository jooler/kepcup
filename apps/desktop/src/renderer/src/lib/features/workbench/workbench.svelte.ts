import { untrack } from 'svelte';
import { toast } from 'svelte-sonner';
import type {
  ChecklistFeedback,
  ChecklistItem,
  Memo,
  MemoGroup,
  ScheduleEntry,
  TodoAssignee,
  TodoEntry,
} from '@kepcup/shared';
import { CHECKLIST_FEEDBACK_MAX_CHARS, WORKBENCH_POSITION_STEP } from '@kepcup/shared';
import { core } from '$lib/rpc/client.svelte';
import { shell } from '$lib/stores/shell.svelte';
import { errorText, t } from '$lib/i18n';
import { rpcErrorText } from './todo-actions';
import {
  checklistFeedbackCount,
  insertChecklistFeedback,
  matchesChecklistFilter,
  sortChecklist,
  sortChecklistFeedback,
  validateChecklistFeedback,
  type ChecklistStatus,
} from './checklist-model';
import {
  canReassignTodo,
  isOpenTodo,
  laneIdOfTodo,
  sortMemos,
  UNASSIGNED_LANE_ID,
  type MemoTabId,
} from './workbench-model';

/**
 * 工作台数据与抽屉状态（D90）。数据源是 `todos.list` / `schedules.list` / `memos.list` /
 * `checklist.list`；刷新由 `todos.changed` / `memos.changed` / `schedules.changed` /
 * `checklist.changed` 事件驱动，去抖后整体重拉
 * （量级在千条以内，整体重拉最简单也不会漂移）。事件只在工作台挂载期间订阅，
 * 未打开时不做任何后台请求。
 *
 * 待办清单（`checklist`，工作台左侧「待办」tab）读的是按当前筛选（`checklistStatus` /
 * `checklistQuery`）过滤后的列表：筛选变化时重拉，写操作返回后就地更新，事件随后校正。
 *
 * 抽屉状态放这里而不是组件内：对话里的派发卡 / 回复标签「在工作台查看」要在切到工作台
 * 之前就指定好要打开哪个事项（`focusTodo`）。
 */

/** 事件到刷新之间的去抖（管家连续改多条时合并成一次拉取）。 */
export const REFRESH_DEBOUNCE_MS = 200;
/** 去抖的最长等待：事件持续不断时也至少每隔这么久刷新一次。 */
export const REFRESH_MAX_WAIT_MS = 1000;

export interface TodoPrefill {
  title?: string;
  notes?: string;
  memoId?: string;
  assignee?: TodoAssignee | null;
}

export type DrawerState = { kind: 'edit'; todoId: string } | { kind: 'new'; prefill: TodoPrefill };

export type LoadState = 'idle' | 'loading' | 'ready' | 'error';

type Fetcher = () => Promise<unknown>;
type Part = 'todos' | 'schedules' | 'memos' | 'checklist';
type PartState = 'pending' | 'ok' | 'fail';

export class WorkbenchState {
  todos = $state<TodoEntry[]>([]);
  /** `schedules.list` 全量（工作台只用其中非 workbench 来源的自排行）。 */
  schedules = $state<ScheduleEntry[]>([]);
  memos = $state<Memo[]>([]);
  /** 备忘分组（创建顺序）；「未分组」伪分组不在其中。 */
  memoGroups = $state<MemoGroup[]>([]);
  /** 最近删除；只在打开该视图时拉取。 */
  trashed = $state<Memo[]>([]);
  trashOpen = $state(false);
  /** 工作台左侧「待办」清单（当前筛选下的列表；与事项 `todos` 是两套数据）。 */
  checklist = $state<ChecklistItem[]>([]);
  /**
   * 按需拉到的待办反馈（itemId → 列表）；没展开过的条目不在其中。
   * 值为 `null` = 该条反馈加载失败（界面显示失败提示与重试）。
   */
  checklistFeedback = $state<Record<string, ChecklistFeedback[] | null>>({});
  loadState = $state<LoadState>('idle');
  drawer = $state<DrawerState | null>(null);
  /** 每次 todos 重拉后 +1：抽屉据此重读自己打开的事项。 */
  todosVersion = $state(0);

  /** 拖拽进行中：冻结事件刷新（shadow 占位会被重拉冲掉），结束后补一次重拉。 */
  memoDragging = $state(false);
  todoDragging = $state(false);
  /** 分组（section 整体）拖拽进行中。 */
  groupDragging = $state(false);

  /**
   * 面板上常驻输入框的文本（备忘草稿 / 备忘搜索词 / 事项快速新建草稿）。宽屏主区
   * 在对话与工作台之间二选一（App.svelte），切到对话会把整棵工作台卸载，组件里的
   * `$state` 随之丢失——放 store 才能「切走再切回」后原样还在（与对话输入框的
   * composerDrafts 同一思路，区别是不落盘：随手写的东西重启后从空开始更干净）。
   * 与抽屉无关：抽屉是模态，仍按原设计在离开工作台时关闭（`#unsubscribe`）。
   */
  memoDraft = $state('');
  memoQuery = $state('');
  todoDraft = $state('');
  /** 待办清单的新建草稿 / 搜索词 / 状态筛选（全部 / 未完成 / 已完成）。 */
  checklistDraft = $state('');
  checklistQuery = $state('');
  checklistStatus = $state<ChecklistStatus>('all');
  /** 宽屏左栏的当前 tab（备忘 / 待办）；默认停在备忘，保持原有行为。 */
  leftTab = $state<'memos' | 'checklist'>('memos');
  /**
   * 备忘 tab 栏当前激活的 tab（命名分组 id / 'ungrouped' 伪分组）。放 store 而不是组件：
   * 切到对话会卸载整棵工作台，回来后停留在原 tab。失效（组被删等）由 `effectiveMemoTab`
   * 派生回落，这里只存用户的选择。
   */
  activeMemoTabId = $state<MemoTabId | null>(null);

  #attachCount = 0;
  #detach: Array<() => void> = [];
  #timers: Record<string, ReturnType<typeof setTimeout> | undefined> = {};
  #firstPending: Record<string, number | undefined> = {};
  #seq: Record<string, number> = {};
  /** 四份主数据各自最近一次拉取的结果；loadState 由它们重算（任一份成功后可自愈）。 */
  #parts: Record<Part, PartState> = {
    todos: 'pending',
    schedules: 'pending',
    memos: 'pending',
    checklist: 'pending',
  };
  /** 至少完整加载成功过一次：之后的重拉不再回到「加载中」。普通字段——不进响应式。 */
  #everLoaded = false;

  /** 工作台挂载时调用，返回卸载函数；首次挂载拉全量并订阅事件。 */
  attach(): () => void {
    this.#attachCount += 1;
    if (this.#attachCount === 1) this.#subscribe();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#attachCount -= 1;
      if (this.#attachCount === 0) this.#unsubscribe();
    };
  }

  #subscribe(): void {
    this.#parts = {
      todos: 'pending',
      schedules: 'pending',
      memos: 'pending',
      checklist: 'pending',
    };
    this.#detach = [
      core.onEvent('todos.changed', () => this.#soon('todos', () => this.refreshTodos())),
      core.onEvent('memos.changed', () => {
        this.#soon('memos', () => this.refreshMemos());
        if (this.trashOpen) this.#soon('trash', () => this.refreshTrash());
      }),
      core.onEvent('schedules.changed', () =>
        this.#soon('schedules', () => this.refreshSchedules()),
      ),
      core.onEvent('checklist.changed', (payload) => {
        this.#soon('checklist', () => this.refreshChecklist());
        // 已加载反馈的条目有变动（含 feedbackId 的写反馈）：去抖重拉该条反馈。
        const itemId = (payload as { itemId?: string } | null | undefined)?.itemId;
        if (typeof itemId === 'string' && this.checklistFeedback[itemId] !== undefined) {
          this.#soon(`checklist-feedback:${itemId}`, () => this.loadChecklistFeedback(itemId));
        }
      }),
    ];
    void this.refreshAll();
  }

  #unsubscribe(): void {
    for (const off of this.#detach) off();
    this.#detach = [];
    for (const timer of Object.values(this.#timers)) {
      if (timer !== undefined) clearTimeout(timer);
    }
    this.#timers = {};
    this.#firstPending = {};
    this.trashOpen = false;
    // 反馈缓存随工作台卸载清空（重新挂载后展开条目时再拉）。
    this.checklistFeedback = {};
    // 清空请求序号：卸载前发出的迟到响应不再写回 store。
    this.#seq = {};
    // 离开工作台：抽屉不留到下次进来（对话里的「在工作台查看」是先开抽屉再切视图，
    // 那条路径发生在挂载之前，不受影响）。
    this.drawer = null;
  }

  /** 去抖：安静 REFRESH_DEBOUNCE_MS 后执行，但自第一个事件起最多等 REFRESH_MAX_WAIT_MS。 */
  #soon(key: string, run: Fetcher): void {
    const now = Date.now();
    const pending = this.#timers[key];
    if (pending !== undefined) clearTimeout(pending);
    const first = this.#firstPending[key] ?? now;
    this.#firstPending[key] = first;
    const delay = Math.max(0, Math.min(REFRESH_DEBOUNCE_MS, first + REFRESH_MAX_WAIT_MS - now));
    this.#timers[key] = setTimeout(() => {
      this.#timers[key] = undefined;
      this.#firstPending[key] = undefined;
      void run();
    }, delay);
  }

  #recompute(): void {
    const states = Object.values(this.#parts);
    if (states.includes('fail')) this.loadState = 'error';
    else if (states.every((state) => state === 'ok')) {
      this.#everLoaded = true;
      this.loadState = 'ready';
    } else this.loadState = this.#everLoaded ? 'ready' : 'loading';
  }

  /**
   * 迟到的旧响应不覆盖新响应：每类请求一个序号，只认最后发出的。
   * `onFail`（可选）：只有最后一次发出的请求失败且未被更新的请求取代时才调用
   * （给按需加载的小块数据留失败态用）。
   */
  async #fetch<T>(
    key: string,
    load: () => Promise<T>,
    apply: (value: T) => void,
    onFail?: () => void,
  ): Promise<boolean> {
    const seq = (this.#seq[key] = (this.#seq[key] ?? 0) + 1);
    const current = (): boolean => this.#seq[key] === seq;
    try {
      const value = await load();
      if (current()) {
        apply(value);
        this.#settle(key, 'ok');
      }
      return true;
    } catch (error) {
      console.warn(`[kepcup] workbench ${key} refresh failed`, error);
      if (current()) {
        this.#settle(key, 'fail');
        onFail?.();
      }
      return false;
    }
  }

  #settle(key: string, state: PartState): void {
    if (key !== 'todos' && key !== 'schedules' && key !== 'memos' && key !== 'checklist') return;
    this.#parts[key] = state;
    this.#recompute();
  }

  async refreshAll(): Promise<void> {
    if (!this.#everLoaded) this.loadState = 'loading';
    await Promise.all([
      this.refreshTodos(),
      this.refreshSchedules(),
      this.refreshMemos(),
      this.refreshChecklist(),
    ]);
  }

  refreshTodos(): Promise<boolean> {
    if (this.todoDragging) return Promise.resolve(false);
    return this.#fetch(
      'todos',
      async () => ((await core.call('todos.list', {})) as { todos: TodoEntry[] }).todos,
      (todos) => {
        this.todos = todos;
        this.todosVersion += 1;
      },
    );
  }

  refreshSchedules(): Promise<boolean> {
    return this.#fetch(
      'schedules',
      async () =>
        ((await core.call('schedules.list', {})) as { schedules: ScheduleEntry[] }).schedules,
      (schedules) => {
        this.schedules = schedules;
      },
    );
  }

  refreshMemos(): Promise<boolean> {
    if (this.memoDragging) return Promise.resolve(false);
    return this.#fetch(
      'memos',
      async () => (await core.call('memos.list', {})) as { memos: Memo[]; groups: MemoGroup[] },
      (result) => {
        this.memos = result.memos;
        this.memoGroups = result.groups;
      },
    );
  }

  refreshTrash(): Promise<boolean> {
    return this.#fetch(
      'trash',
      async () => ((await core.call('memos.list', { trashed: true })) as { memos: Memo[] }).memos,
      (memos) => {
        this.trashed = memos;
      },
    );
  }

  async openTrash(): Promise<void> {
    this.trashOpen = true;
    await this.refreshTrash();
  }

  // --- 待办清单（工作台左侧「待办」tab） ----------------------------------------

  /** 按当前筛选（status + 关键词）拉待办清单；筛选变化时也会重拉。 */
  refreshChecklist(): Promise<boolean> {
    const status = this.checklistStatus;
    const query = this.checklistQuery.trim();
    const unfiltered = status === 'all' && query.length === 0;
    return this.#fetch(
      'checklist',
      async () =>
        (
          (await core.call('checklist.list', {
            status,
            ...(query.length > 0 ? { query } : {}),
          })) as { items: ChecklistItem[] }
        ).items,
      (items) => {
        this.checklist = items;
        // 无筛选的全量清单刷新后，丢掉已不存在条目的反馈缓存（被 Bot 删掉的条目
        // 不留内存残留）；带筛选时清单不全，不拿来裁剪。
        if (unfiltered) this.#pruneChecklistFeedback(items);
      },
    );
  }

  /** 只保留仍存在于清单里的条目的反馈缓存。 */
  #pruneChecklistFeedback(items: readonly ChecklistItem[]): void {
    const keys = Object.keys(this.checklistFeedback);
    const live = (id: string): boolean => items.some((item) => item.id === id);
    if (keys.every(live)) return;
    const next: Record<string, ChecklistFeedback[] | null> = {};
    for (const id of keys) {
      const entry = this.checklistFeedback[id];
      if (entry !== undefined && live(id)) next[id] = entry;
    }
    this.checklistFeedback = next;
  }

  setChecklistStatus(status: ChecklistStatus): void {
    if (this.checklistStatus === status) return;
    this.checklistStatus = status;
    void this.refreshChecklist();
  }

  /** 搜索词：先上屏，去抖后按新词重拉（连续输入合并成一次请求）。 */
  setChecklistQuery(query: string): void {
    if (this.checklistQuery === query) return;
    this.checklistQuery = query;
    this.#soon('checklist', () => this.refreshChecklist());
  }

  /** 新建待办（用户来源）；成功返回 true，失败已 toast。 */
  async createChecklist(title: string): Promise<boolean> {
    const trimmed = title.trim();
    if (trimmed.length === 0) return false;
    try {
      const result = (await core.call('checklist.create', { title: trimmed })) as {
        item: ChecklistItem;
      };
      this.upsertChecklist(result.item);
      return true;
    } catch (error) {
      toast.error(rpcErrorText(error, t('workbench.checklist.createFailed')));
      return false;
    }
  }

  /** 内联编辑标题 / 备注（只传给出的字段）。 */
  async updateChecklist(id: string, patch: { title?: string; notes?: string }): Promise<boolean> {
    const payload: { id: string; title?: string; notes?: string } = { id };
    if (patch.title !== undefined) payload.title = patch.title.trim();
    if (patch.notes !== undefined) payload.notes = patch.notes;
    try {
      const result = (await core.call('checklist.update', payload)) as { item: ChecklistItem };
      this.upsertChecklist(result.item);
      return true;
    } catch (error) {
      toast.error(rpcErrorText(error, t('workbench.checklist.updateFailed')));
      this.#refreshChecklistAfterWriteError(error);
      return false;
    }
  }

  /** 勾选 / 取消勾选。 */
  async setChecklistDone(id: string, done: boolean): Promise<boolean> {
    try {
      const result = (await core.call('checklist.setDone', { id, done })) as {
        item: ChecklistItem;
      };
      this.upsertChecklist(result.item);
      return true;
    } catch (error) {
      toast.error(rpcErrorText(error, t('workbench.checklist.toggleFailed')));
      this.#refreshChecklistAfterWriteError(error);
      return false;
    }
  }

  /** 硬删（待办清单没有回收站）；成功提示「已删除」。 */
  async deleteChecklist(id: string): Promise<boolean> {
    try {
      await core.call('checklist.delete', { id });
      this.checklist = this.checklist.filter((item) => item.id !== id);
      this.dropChecklistFeedback(id);
      toast.success(t('workbench.checklist.deleted'));
      return true;
    } catch (error) {
      toast.error(rpcErrorText(error, t('workbench.checklist.deleteFailed')));
      this.#refreshChecklistAfterWriteError(error);
      return false;
    }
  }

  /**
   * 条目写操作失败后的收敛：非创建者（FORBIDDEN）或条目已不存在（NOT_FOUND，例如被作者删掉）
   * 时重拉清单，让界面回到服务端的真实状态。
   */
  #refreshChecklistAfterWriteError(error: unknown): void {
    const code = (error as { code?: string } | undefined)?.code;
    if (code === 'FORBIDDEN' || code === 'NOT_FOUND') void this.refreshChecklist();
  }

  /**
   * 按需拉某条待办的反馈（展开时调用；按 created_at asc, id asc 与 core 同序）。
   * 失败时记 `null`（界面显示失败提示与重试按钮）；重试期间先回到「加载中」。
   */
  loadChecklistFeedback(itemId: string): Promise<boolean> {
    if (this.checklistFeedback[itemId] === null) {
      const next = { ...this.checklistFeedback };
      delete next[itemId];
      this.checklistFeedback = next;
    }
    return this.#fetch(
      `checklist-feedback:${itemId}`,
      async () =>
        (
          (await core.call('checklist.listFeedback', { itemId })) as {
            feedback: ChecklistFeedback[];
          }
        ).feedback,
      (feedback) => {
        this.checklistFeedback = {
          ...this.checklistFeedback,
          [itemId]: sortChecklistFeedback(feedback),
        };
      },
      () => {
        this.checklistFeedback = { ...this.checklistFeedback, [itemId]: null };
      },
    );
  }

  /**
   * 写反馈（作者恒为当前用户，不要求是创建者）。成功后就地插入已加载的反馈并 +1 条数；
   * 返回 core 的 `notified`（是否已把「待办 + 反馈」投给待办的数字员工作者）。
   * 校验不过 / 失败时 toast；FORBIDDEN / NOT_FOUND 时重拉清单。
   */
  async addChecklistFeedback(
    itemId: string,
    content: string,
  ): Promise<{ ok: boolean; notified: boolean }> {
    const checked = validateChecklistFeedback(content);
    if (!checked.ok) {
      toast.error(
        checked.reason === 'too-long'
          ? t('workbench.checklist.feedbackTooLong', { max: CHECKLIST_FEEDBACK_MAX_CHARS })
          : t('workbench.checklist.feedbackRequired'),
      );
      return { ok: false, notified: false };
    }
    try {
      const result = (await core.call('checklist.addFeedback', {
        itemId,
        content: checked.value,
      })) as { feedback: ChecklistFeedback; notified: boolean };
      const loaded = this.checklistFeedback[itemId];
      if (Array.isArray(loaded)) {
        this.checklistFeedback = {
          ...this.checklistFeedback,
          [itemId]: insertChecklistFeedback(loaded, result.feedback),
        };
      }
      this.checklist = this.checklist.map((item) =>
        item.id === itemId ? { ...item, feedbackCount: checklistFeedbackCount(item) + 1 } : item,
      );
      return { ok: true, notified: result.notified };
    } catch (error) {
      toast.error(rpcErrorText(error, t('workbench.checklist.feedbackFailed')));
      const code = (error as { code?: string } | undefined)?.code;
      if (code === 'NOT_FOUND') this.dropChecklistFeedback(itemId);
      this.#refreshChecklistAfterWriteError(error);
      return { ok: false, notified: false };
    }
  }

  /** 丢掉某条待办的反馈缓存（条目被删除时用）。 */
  dropChecklistFeedback(itemId: string): void {
    if (this.checklistFeedback[itemId] === undefined) return;
    const next = { ...this.checklistFeedback };
    delete next[itemId];
    this.checklistFeedback = next;
  }

  /**
   * 写操作返回后就地更新列表：换了状态 / 不再匹配当前筛选的条目移出列表，
   * 其余按 core 同口径排序（事件随后校正，这里只为即时上屏）。
   */
  upsertChecklist(item: ChecklistItem): void {
    const exists = this.checklist.some((entry) => entry.id === item.id);
    const visible = matchesChecklistFilter(item, {
      status: this.checklistStatus,
      query: this.checklistQuery,
    });
    if (!visible) {
      if (exists) this.checklist = this.checklist.filter((entry) => entry.id !== item.id);
      return;
    }
    const next = exists
      ? this.checklist.map((entry) => (entry.id === item.id ? item : entry))
      : [item, ...this.checklist];
    this.checklist = sortChecklist(next);
  }

  closeTrash(): void {
    this.trashOpen = false;
  }

  // --- 抽屉 -----------------------------------------------------------------

  openTodo(todoId: string): void {
    this.drawer = { kind: 'edit', todoId };
  }

  newTodo(prefill: TodoPrefill = {}): void {
    this.drawer = { kind: 'new', prefill };
  }

  closeDrawer(): void {
    this.drawer = null;
  }

  /** 对话里的「在工作台查看」：切到工作台并打开该事项（不清当前会话，见 shell.mainView）。 */
  focusTodo(todoId: string): void {
    this.openTodo(todoId);
    shell.openWorkbench();
  }

  // --- 本地缓存的就地更新（写操作返回后立即上屏，事件随后校正） ------------------

  /** 拖拽开始 / 结束：冻结期间跳过事件刷新，结束时补一次去抖重拉（照 board.svelte.ts）。 */
  setMemoDragging(value: boolean): void {
    this.memoDragging = value;
    if (!value) this.#soon('memos', () => this.refreshMemos());
  }

  setTodoDragging(value: boolean): void {
    this.todoDragging = value;
    if (!value) this.#soon('todos', () => this.refreshTodos());
  }

  setGroupDragging(value: boolean): void {
    this.groupDragging = value;
    if (!value) this.#soon('memos', () => this.refreshMemos());
  }

  // --- 备忘分组与拖拽（D90 §5.4） ----------------------------------------------

  /** 新建分组；返回新分组（失败返回 null，已 toast），调用方据此关弹框并切到新 tab。 */
  async createGroup(title: string): Promise<MemoGroup | null> {
    try {
      const result = (await core.call('memos.groups.create', { title })) as { group: MemoGroup };
      this.memoGroups = [...this.memoGroups, result.group];
      return result.group;
    } catch (error) {
      this.#memoGroupError(error);
      return null;
    }
  }

  /** 就地重命名分组（InlineEditable 的 onSave 契约：true = 提交成功）。 */
  async renameGroup(id: string, title: string): Promise<boolean> {
    const group = this.memoGroups.find((item) => item.id === id);
    if (group === undefined) return false;
    const next = title.trim();
    if (next.length === 0) return false;
    if (next === group.title) return true;
    try {
      const result = (await core.call('memos.groups.rename', { id, title: next })) as {
        group: MemoGroup;
      };
      this.memoGroups = this.memoGroups.map((item) => (item.id === id ? result.group : item));
      return true;
    } catch (error) {
      this.#memoGroupError(error);
      return false;
    }
  }

  /** 删除分组：组内备忘回到未分组（本地先就地归位，事件随后校正）。 */
  async deleteGroup(id: string): Promise<boolean> {
    try {
      await core.call('memos.groups.delete', { id });
      this.memoGroups = this.memoGroups.filter((group) => group.id !== id);
      this.memos = this.memos.map((memo) =>
        memo.groupId === id ? { ...memo, groupId: null } : memo,
      );
      return true;
    } catch (error) {
      this.#memoGroupError(error);
      return false;
    }
  }

  /** 拖拽分组排序：`beforeId` null = 排到末尾。乐观重排 + RPC，失败 toast 重拉。 */
  async moveGroup(id: string, beforeId: string | null): Promise<void> {
    const group = this.memoGroups.find((item) => item.id === id);
    if (group === undefined) return;
    const list = this.memoGroups.filter((item) => item.id !== id);
    const index = beforeId === null ? list.length : list.findIndex((item) => item.id === beforeId);
    if (index < 0) return;
    const position = positionBetween(
      index > 0 ? list[index - 1]!.position : null,
      index < list.length ? list[index]!.position : null,
    );
    this.memoGroups = [...list.slice(0, index), { ...group, position }, ...list.slice(index)];
    try {
      await core.call('memos.groups.move', { id, beforeId });
    } catch (error) {
      this.#memoGroupError(error);
      void this.refreshMemos();
    }
  }

  #memoGroupError(error: unknown): void {
    toast.error(
      errorText(
        (error as { code?: string } | undefined)?.code,
        t('workbench.memo.groupSaveFailed'),
      ),
    );
  }

  /**
   * 拖拽备忘：换组（null = 未分组）+ 落到 `beforeId` 之前（null = 组尾）。先乐观上屏
   * （与 core 的 placeItem 同规则取中点），RPC 失败时 toast 并靠重拉还原。
   */
  async moveMemo(memoId: string, groupId: string | null, beforeId: string | null): Promise<void> {
    const memo = this.memos.find((item) => item.id === memoId);
    if (memo === undefined) return;
    const list = this.memos
      .filter((item) => item.deletedAt === null && item.groupId === groupId && item.id !== memoId)
      .sort(
        (a, b) =>
          Number(b.pinned) - Number(a.pinned) ||
          a.position - b.position ||
          (a.id < b.id ? 1 : a.id > b.id ? -1 : 0),
      );
    const index = beforeId === null ? list.length : list.findIndex((item) => item.id === beforeId);
    if (index < 0) return;
    const position = positionBetween(
      index > 0 ? list[index - 1]!.position : null,
      index < list.length ? list[index]!.position : null,
    );
    this.memos = this.memos.map((item) =>
      item.id === memoId ? { ...item, groupId, position } : item,
    );
    try {
      const result = (await core.call('memos.move', { id: memoId, groupId, beforeId })) as {
        memo: Memo;
      };
      this.upsertMemo(result.memo);
    } catch (error) {
      toast.error(
        errorText((error as { code?: string } | undefined)?.code, t('workbench.memo.moveFailed')),
      );
      void this.refreshMemos();
    }
  }

  /**
   * 「移动到」某分组（卡片 … 菜单、拖到 tab 上直接松手）：落到目标组顶部，同新建备忘。
   * `groupId` null = 未分组；已经在该组则不动。
   */
  async moveMemoToGroup(memoId: string, groupId: string | null): Promise<void> {
    const memo = this.memos.find((item) => item.id === memoId);
    if (memo === undefined || memo.groupId === groupId) return;
    const [first] = sortMemos(
      this.memos.filter(
        (item) => item.deletedAt === null && item.groupId === groupId && item.id !== memoId,
      ),
    );
    await this.moveMemo(memoId, groupId, first?.id ?? null);
  }

  /**
   * 拖拽事项：`laneId` 与当前道相同 = 道内排序；不同 = 改派执行者（走 todos.move 的
   * assignee 分支，已在执行的事项由 core 拒绝）。乐观上屏 + 失败 toast 重拉。
   */
  async moveTodo(todoId: string, laneId: string, beforeId: string | null): Promise<void> {
    const todo = this.todos.find((item) => item.id === todoId);
    if (todo === undefined) return;
    const changingLane = laneId !== laneIdOfTodo(todo);
    if (changingLane && !canReassignTodo(todo)) {
      toast.info(t('workbench.todos.reassignBlocked'));
      return;
    }
    const assignee = changingLane ? assigneeOfLane(laneId) : todo.assignee;
    const list = this.todos
      .filter(
        (item) =>
          item.id !== todoId &&
          isOpenTodo(item) &&
          laneIdOfTodo(item) === (changingLane ? laneId : laneIdOfTodo(todo)),
      )
      .sort((a, b) => a.position - b.position || b.updatedAt - a.updatedAt);
    const index = beforeId === null ? list.length : list.findIndex((item) => item.id === beforeId);
    if (index < 0) return;
    const position = positionBetween(
      index > 0 ? list[index - 1]!.position : null,
      index < list.length ? list[index]!.position : null,
    );
    this.todos = this.todos.map((item) =>
      item.id === todoId ? { ...item, assignee, position } : item,
    );
    try {
      const result = (await core.call('todos.move', {
        id: todoId,
        beforeId,
        ...(changingLane ? { assignee } : {}),
      })) as { todo: TodoEntry };
      this.upsertTodo(result.todo);
    } catch (error) {
      toast.error(rpcErrorText(error, t('workbench.todos.moveFailed')));
      void this.refreshTodos();
    }
  }

  upsertTodo(todo: TodoEntry): void {
    const index = this.todos.findIndex((item) => item.id === todo.id);
    if (index < 0) this.todos = [todo, ...this.todos];
    else this.todos = this.todos.map((item) => (item.id === todo.id ? todo : item));
    this.todosVersion += 1;
  }

  upsertMemo(memo: Memo): void {
    if (memo.deletedAt !== null) {
      this.memos = this.memos.filter((item) => item.id !== memo.id);
      if (!this.trashed.some((item) => item.id === memo.id)) this.trashed = [memo, ...this.trashed];
      return;
    }
    this.trashed = this.trashed.filter((item) => item.id !== memo.id);
    const index = this.memos.findIndex((item) => item.id === memo.id);
    if (index < 0) this.memos = [memo, ...this.memos];
    else this.memos = this.memos.map((item) => (item.id === memo.id ? memo : item));
  }
}

export const workbench = new WorkbenchState();

/** 与 core 的 positionBetween 同规则（中点 / 边界步长）；乐观上屏用，真值以 RPC 结果为准。 */
function positionBetween(before: number | null, after: number | null): number {
  if (before === null && after === null) return WORKBENCH_POSITION_STEP;
  if (before === null) return (after as number) / 2;
  if (after === null) return before + WORKBENCH_POSITION_STEP;
  return (before + after) / 2;
}

/** 道 id → 执行者（跨道拖拽改派用；项目组道不带负责 Bot 覆盖，与道头 + 一致）。 */
function assigneeOfLane(laneId: string): TodoAssignee | null {
  if (laneId === UNASSIGNED_LANE_ID) return null;
  if (laneId.startsWith('bot:')) return { kind: 'bot', botId: laneId.slice('bot:'.length) };
  if (laneId.startsWith('project:')) {
    return { kind: 'project', projectId: laneId.slice('project:'.length), leadBotId: null };
  }
  return null;
}

/**
 * 组件里用：挂载期间保持数据与事件订阅。attach 里会读写 store 的响应式状态，必须放进
 * untrack——否则 effect 把 loadState 等收成依赖，状态一变就卸载重挂，出错时形成死循环。
 */
export function useWorkbenchData(): void {
  $effect(() => untrack(() => workbench.attach()));
}
