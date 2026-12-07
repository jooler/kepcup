import type { AskUserValues, Run, TaskView } from '@kepcup/shared';
import { core } from '$lib/rpc/client.svelte';
import { connections, parseRefKey, refKey, type SourceId } from '$lib/rpc/connections.svelte';
import { isActiveTask } from '$lib/features/tasks/task-view';

/**
 * Task cache key: `(source, taskId)` — the same id can exist on the local core
 * and on a team server; the store keeps both views instead of letting one
 * source overwrite the other.
 */
export function taskViewKey(source: SourceId, taskId: string): string {
  return refKey({ source, id: taskId });
}

function splitTaskViewKey(key: string): { source: SourceId; taskId: string } | null {
  const parsed = parseRefKey(key);
  return parsed === null ? null : { source: parsed.source, taskId: parsed.id };
}

/**
 * D75 任务（docs/design/30-supervisor-and-tasks.md §4.3 / §6.3）的渲染端缓存：
 * 任务卡、问题卡与状态行按 taskId 读任务视图，`task.updated` 推送实时重绘
 * （排队原因 → 执行中 → 追加 / 提问 → 结算）。懒启动：第一张任务卡或第一次
 * 打开会话时才订阅。
 */
class TasksState {
  /** Keyed by `taskViewKey(source, taskId)`; different sources never overwrite. */
  byId = $state<Record<string, TaskView>>({});
  /** The task whose execution view replaces the conversation (design 42). */
  openTaskId = $state<string | null>(null);
  /**
   * 每个会话离开时停在哪个任务页。切会话只换可见页、不丢记忆，切回来
   * 原地恢复；只有显式返回（返回键 / Esc）或会话消失才忘掉。
   * 普通 Map（刻意非响应式）：台账，界面只从 `openTaskId` 派生。
   */
  readonly #openByConversation = new Map<string, { taskId: string; source: SourceId }>();
  /** 可见任务页归属的会话（显式关闭时按它忘掉记忆）。 */
  #openConversationId: string | null = null;
  #started = false;
  #loading = new Set<string>();
  /** Counter of `task.updated` pushes, and the last one per task (newer-wins, 审查 L2). */
  #pushes = 0;
  // Plain Map: bookkeeping, not UI state.
  readonly #pushedAt = new Map<string, number>();
  /**
   * 任务所属连接台账，按 `(source, taskId)` 记录；不同来源同 id 互不覆盖。
   */
  readonly #sourceByTask = new Map<string, SourceId>();
  /** 首次加载失败（连接未就绪 / 瞬时错误）的团队任务，连接恢复后重试。 */
  readonly #pendingBySource = new Map<SourceId, Set<string>>();
  /** 已接线团队事件的任务连接实例（按实例，不用 serverHash：重连会换客户端）。 */
  readonly #wiredSources = new Set<object>();
  #sawReady = false;
  /**
   * Conversations a session still has open, with a refcount so two sessions
   * can share one id. Settled views of a conversation are dropped only when
   * the count hits zero. `openTaskId` stays the main task page.
   */
  readonly #useCount = new Map<string, number>();
  /** Element to focus after an explicit return from the execution view. */
  #focusReturn: HTMLElement | null = null;

  /** 任务所属来源；可按 (taskId, source) 精确定位，单 id 时扫描唯一台账。 */
  sourceOf(taskId: string, source?: SourceId): SourceId {
    if (source !== undefined) return source;
    const suffix = `::${taskId}`;
    let found: SourceId | null = null;
    for (const [key, recorded] of this.#sourceByTask) {
      if (!key.endsWith(suffix)) continue;
      if (found !== null && found !== recorded) return 'local';
      found = recorded;
    }
    return found ?? 'local';
  }

  #rememberTaskSource(taskId: string, source: SourceId): void {
    this.#sourceByTask.set(taskViewKey(source, taskId), source);
  }

  /** 缓存的某来源任务视图（(source, taskId) 键；不同来源同 id 互不覆盖）。 */
  viewOf(taskId: string, source: SourceId = this.sourceOf(taskId)): TaskView | null {
    return this.byId[taskViewKey(source, taskId)] ?? null;
  }

  start(): void {
    if (this.#started) return;
    this.#started = true;
    // Started lazily: a ready core seen before counts as the first connection.
    this.#sawReady = core.coreStatus?.status === 'ready';
    core.onEvent('task.updated', (payload) => {
      const { task } = payload as { task: TaskView };
      this.#applyTaskPush('local', task);
    });
    // 终态 run.status 的兜底：结算视图（含执行报告）再拉一次。正常路径
    // 已由 task.updated 覆盖；详情页开着时若那次推送没落到缓存，卡片会
    // 一直停在「进行中」、报告出不来（v0.5.12 注入坞 e2e）。
    core.onEvent('run.status', (payload) => {
      this.#onRunStatus('local', payload);
    });
    // 结算同栈里的 task.updated / run.status 可能到不了渲染端，但随后的
    // 唤醒回复会推 message.created / conversation.updated（侧栏已有
    // 「任务做完了」）。此时再拉一次。
    core.onEvent('message.created', (payload) => {
      const data = payload as { conversationId?: string; message?: { conversationId?: string } };
      this.#reloadActiveIn('local', data.conversationId ?? data.message?.conversationId);
    });
    core.onEvent('conversation.updated', (payload) => {
      this.#reloadActiveIn(
        'local',
        (payload as { conversation?: { id?: string } }).conversation?.id,
      );
    });
    // The core came back (restart / port rebind, 审查 L3): pushes sent while
    // disconnected are lost — reload the cached views.
    core.onEvent('core.status', (payload) => {
      if ((payload as { status?: string }).status !== 'ready') return;
      if (this.#sawReady) void this.refresh();
      this.#sawReady = true;
    });
  }

  /** 团队连接的任务事件接线（每个连接实例一次；连接恢复后重试未加载的任务）。 */
  #wireSource(source: SourceId): void {
    if (source === 'local') return;
    const conn = connections.get(source);
    if (this.#wiredSources.has(conn)) return;
    this.#wiredSources.add(conn);
    conn.onEvent('task.updated', (payload) => {
      const { task } = payload as { task: TaskView };
      if (task !== undefined) this.#applyTaskPush(source, task);
    });
    conn.onEvent('run.status', (payload) => {
      this.#onRunStatus(source, payload);
    });
    conn.onEvent('message.created', (payload) => {
      const data = payload as { conversationId?: string; message?: { conversationId?: string } };
      this.#reloadActiveIn(source, data.conversationId ?? data.message?.conversationId);
    });
    conn.onEvent('conversation.updated', (payload) => {
      this.#reloadActiveIn(
        source,
        (payload as { conversation?: { id?: string } }).conversation?.id,
      );
    });
    conn.onConnected(() => {
      for (const taskId of [...(this.#pendingBySource.get(source) ?? [])]) {
        void this.#reload(taskId, source);
      }
      // 断线期间可能错过终态推送：已缓存的进行中任务再拉一次。
      for (const [key, view] of Object.entries(this.byId)) {
        const parsed = splitTaskViewKey(key);
        if (parsed?.source === source && isActiveTask(view)) {
          void this.#reload(parsed.taskId, source);
        }
      }
    });
  }

  #applyTaskPush(source: SourceId, task: TaskView): void {
    const key = taskViewKey(source, task.taskId);
    this.#rememberTaskSource(task.taskId, source);
    this.#clearPending(source, task.taskId);
    const current = this.byId[key];
    // 终态不可逆：忽略把已结算视图打回进行中的过期推送。
    if (current !== undefined && !isActiveTask(current) && isActiveTask(task)) return;
    this.#pushes += 1;
    this.#pushedAt.set(key, this.#pushes);
    this.byId = { ...this.byId, [key]: task };
  }

  #onRunStatus(source: SourceId, payload: unknown): void {
    const run = (payload as { run?: { id?: string; loopType?: string; status?: string } }).run;
    if (run?.loopType !== 'task' || typeof run.id !== 'string') return;
    if (
      run.status !== 'completed' &&
      run.status !== 'failed' &&
      run.status !== 'cancelled' &&
      run.status !== 'interrupted'
    ) {
      return;
    }
    void this.#reload(run.id, source);
  }

  #reloadActiveIn(source: SourceId, conversationId: string | undefined): void {
    if (typeof conversationId !== 'string') return;
    for (const [key, view] of Object.entries(this.byId)) {
      const parsed = splitTaskViewKey(key);
      if (
        parsed?.source === source &&
        (view.conversationId === conversationId || view.userConversationId === conversationId) &&
        isActiveTask(view)
      ) {
        void this.#reload(parsed.taskId, source);
      }
    }
  }

  #markPending(source: SourceId, taskId: string): void {
    if (source === 'local') return;
    let set = this.#pendingBySource.get(source);
    if (set === undefined) {
      // Plain Set: retry bookkeeping, not UI state.
      // eslint-disable-next-line svelte/prefer-svelte-reactivity
      set = new Set<string>();
      this.#pendingBySource.set(source, set);
    }
    set.add(taskId);
  }

  #clearPending(source: SourceId, taskId: string): void {
    this.#pendingBySource.get(source)?.delete(taskId);
  }

  /**
   * 按 id 重拉一张任务视图。详情页在仍显示「进行中」时也会轮询调用：
   * `ensure` 对已缓存的视图是空操作，不能用来接结算后的报告。
   * `source` 缺省沿用该任务已记录的来源（团队任务不会被误拉本机）。
   */
  reload(taskId: string, source?: SourceId): void {
    if (taskId.length === 0) return;
    this.start();
    const resolved = source ?? this.sourceOf(taskId);
    if (source !== undefined) this.#rememberTaskSource(taskId, source);
    void this.#reload(taskId, resolved);
  }

  /**
   * 详情页已看到唤醒回复、但 tasks.get 仍返回进行中时的兜底：用时间线上的
   * 终态原文补一份结算视图，让报告卡出现、注入坞收起（v0.5.12 e2e）。
   * 若正在进行中的任务随后真的结算，正常 push / reload 会覆盖。
   */
  noteTerminalFromTranscript(taskId: string, text: string, source?: SourceId): void {
    const trimmed = text.trim();
    if (taskId.length === 0 || trimmed.length === 0) return;
    this.start();
    const resolved = source ?? this.sourceOf(taskId);
    if (source !== undefined) this.#rememberTaskSource(taskId, source);
    const key = taskViewKey(resolved, taskId);
    void this.#reload(taskId, resolved).then(() => {
      const current = this.byId[key];
      if (current === undefined || !isActiveTask(current)) return;
      this.byId = {
        ...this.byId,
        [key]: {
          ...current,
          state: 'completed',
          status: 'completed',
          result: { text: trimmed, status: 'completed' },
          queueReason: null,
        },
      };
    });
  }

  /** 终态 run.status / 详情页轮询的兜底重拉；有更新的 push 则不覆盖，除非拉到的是终态而缓存仍是进行中。 */
  async #reload(taskId: string, source: SourceId = this.sourceOf(taskId)): Promise<void> {
    this.#rememberTaskSource(taskId, source);
    const key = taskViewKey(source, taskId);
    const since = this.#pushes;
    try {
      const result = (await connections.get(source).call('tasks.get', { taskId })) as {
        task: TaskView | null;
      };
      this.#clearPending(source, taskId);
      if (result.task === null) return;
      const cached = this.byId[key];
      // 结算后仍可能有在途的运行中 task.updated 把 completed 的 fetch 按
      // newer-wins 丢掉，详情页会一直停在「进行中」、报告出不来（v0.5.12 e2e）。
      if (cached !== undefined && isActiveTask(cached) && !isActiveTask(result.task)) {
        this.byId = { ...this.byId, [key]: result.task };
        return;
      }
      // 缓存已是终态时，不要被仍返回进行中的 tasks.get（或随后的轮询）打回去。
      if (cached !== undefined && !isActiveTask(cached) && isActiveTask(result.task)) {
        return;
      }
      this.#apply(source, [result.task], since);
    } catch {
      // The next task.updated push updates it; team tasks also retry on reconnect.
      this.#markPending(source, taskId);
    }
  }

  /** Applies fetched views unless a push for the task arrived after `since`. */
  #apply(source: SourceId, fetched: TaskView[], since: number): void {
    let next: Record<string, TaskView> | null = null;
    for (const view of fetched) {
      const key = taskViewKey(source, view.taskId);
      if ((this.#pushedAt.get(key) ?? 0) > since) continue;
      next ??= { ...this.byId };
      next[key] = view;
    }
    if (next !== null) this.byId = next;
  }

  /** Opens the task execution view (task card click / its keyboard entry). */
  openDetail(
    taskId: string,
    trigger: HTMLElement | null = null,
    conversationId: string | null = null,
    source: SourceId = this.sourceOf(taskId),
  ): void {
    if (taskId.length === 0) return;
    this.#rememberTaskSource(taskId, source);
    this.#focusReturn = trigger ?? currentFocusElement();
    this.openTaskId = taskId;
    this.#openConversationId = conversationId;
    if (conversationId !== null) {
      this.#openByConversation.set(conversationId, { taskId, source });
    }
    void this.ensure(taskId, source);
  }

  /**
   * The main area switched to `conversationId` (null when leaving it): show
   * the task page that conversation was left on. Switching bots does not
   * discard the other conversation's page, so coming back restores it.
   */
  enterConversation(conversationId: string | null): void {
    const next =
      conversationId === null ? null : (this.#openByConversation.get(conversationId) ?? null);
    if (next?.taskId !== this.openTaskId) this.#focusReturn = null;
    this.#openConversationId = conversationId;
    this.openTaskId = next?.taskId ?? null;
    if (next !== null) void this.ensure(next.taskId, next.source);
  }

  /** The conversation is gone (deleted conversation / removed bot): forget its task page. */
  forgetConversation(conversationId: string): void {
    this.#openByConversation.delete(conversationId);
    if (this.#openConversationId !== conversationId) return;
    this.#openConversationId = null;
    this.openTaskId = null;
  }

  /**
   * Returns from the task execution view to the conversation. The explicit
   * close also forgets the page, so a later switch back does not reopen it.
   * `restoreFocus` is only for explicit returns (back / Esc).
   */
  closeDetail(options: { restoreFocus?: boolean } = {}): void {
    if (this.#openConversationId !== null) {
      this.#openByConversation.delete(this.#openConversationId);
      this.#openConversationId = null;
    }
    if (this.openTaskId === null) return;
    this.openTaskId = null;
    const target = options.restoreFocus === true ? this.#focusReturn : null;
    this.#focusReturn = null;
    if (target === null) return;
    // A timer (not a microtask) runs after Svelte restored the conversation's
    // display, so the hidden trigger is focusable again.
    setTimeout(() => {
      if (target.isConnected) target.focus({ preventScroll: true });
    }, 0);
  }

  /**
   * Loads a task view once (cards mount lazily while scrolling history).
   * `source` routes to the conversation's core / team connection — a task card
   * in a team conversation must not query the local core.
   */
  async ensure(taskId: string, source: SourceId = this.sourceOf(taskId)): Promise<void> {
    this.start();
    if (taskId.length === 0) return;
    this.#rememberTaskSource(taskId, source);
    this.#wireSource(source);
    const key = taskViewKey(source, taskId);
    if (this.byId[key] !== undefined || this.#loading.has(key)) return;
    this.#loading.add(key);
    const since = this.#pushes;
    try {
      const result = (await connections.get(source).call('tasks.get', { taskId })) as {
        task: TaskView | null;
      };
      this.#clearPending(source, taskId);
      // A task.updated that raced the call is newer: keep it.
      if (result.task !== null) this.#apply(source, [result.task], since);
    } catch {
      // Card falls back to its placeholder; a team source retries on reconnect.
      this.#markPending(source, taskId);
    } finally {
      this.#loading.delete(key);
    }
  }

  /**
   * Seeds the conversation's in-flight tasks (status line on conversation
   * open) — same newer-wins rule as `ensure` (审查 L2) — and drops settled
   * views of other conversations (审查 L3).
   */
  /** Mark a conversation as still on screen. Idempotent per session, not per call. */
  retain(conversationId: string): void {
    this.#useCount.set(conversationId, (this.#useCount.get(conversationId) ?? 0) + 1);
  }

  /**
   * Drops settled views of conversations no open session retains — local and
   * team alike. Cards / detail pages `ensure` again on mount; an open task page
   * or dialog `retain`s its conversation and survives. This keeps long-lived
   * windows from accumulating every team task they ever rendered.
   */
  #pruneViews(keep: ReadonlySet<string>): Record<string, TaskView> {
    const next: Record<string, TaskView> = {};
    let dropped = false;
    for (const [key, view] of Object.entries(this.byId)) {
      if (
        splitTaskViewKey(key) === null ||
        (view.conversationId !== null && keep.has(view.conversationId)) ||
        isActiveTask(view)
      ) {
        next[key] = view;
      } else dropped = true;
    }
    return dropped ? next : this.byId;
  }

  /** Drops pushedAt / source ledger rows whose view was pruned (pending retries survive). */
  #pruneTaskLedgers(): void {
    // Plain Set: ledger filter, not UI state.
    // eslint-disable-next-line svelte/prefer-svelte-reactivity
    const pending = new Set<string>();
    for (const [source, taskIds] of this.#pendingBySource) {
      for (const taskId of taskIds) pending.add(taskViewKey(source, taskId));
    }
    for (const key of [...this.#pushedAt.keys()]) {
      if (this.byId[key] === undefined) this.#pushedAt.delete(key);
    }
    for (const key of [...this.#sourceByTask.keys()]) {
      if (this.byId[key] === undefined && !pending.has(key)) this.#sourceByTask.delete(key);
    }
  }

  /** A session left this conversation. Prunes its settled views when unused. */
  release(conversationId: string): void {
    const next = (this.#useCount.get(conversationId) ?? 0) - 1;
    if (next <= 0) this.#useCount.delete(conversationId);
    else this.#useCount.set(conversationId, next);
    this.byId = this.#pruneViews(new Set(this.#useCount.keys()));
    this.#pruneTaskLedgers();
  }

  async loadActive(conversationId: string): Promise<void> {
    this.start();
    // Plain Set: prune filter, not UI state.
    // eslint-disable-next-line svelte/prefer-svelte-reactivity
    const keep = new Set(this.#useCount.keys());
    keep.add(conversationId);
    this.byId = this.#pruneViews(keep);
    this.#pruneTaskLedgers();
    const since = this.#pushes;
    try {
      const result = (await connections.get('local').call('tasks.active', { conversationId })) as {
        tasks: TaskView[];
      };
      this.#apply('local', result.tasks, since);
    } catch {
      // The status line falls back to the run rows.
    }
  }

  /** Reloads every cached view (after a core reconnect, 审查 L3). */
  async refresh(): Promise<void> {
    const since = this.#pushes;
    const entries = Object.keys(this.byId);
    const fetched: Array<{ source: SourceId; task: TaskView }> = [];
    const gone: string[] = [];
    await Promise.all(
      entries.map(async (key) => {
        const parsed = splitTaskViewKey(key);
        const source = parsed?.source ?? 'local';
        const taskId = parsed?.taskId ?? key;
        try {
          const result = (await connections.get(source).call('tasks.get', { taskId })) as {
            task: TaskView | null;
          };
          if (result.task !== null) fetched.push({ source, task: result.task });
          else gone.push(key);
        } catch {
          // Keep the cached view; the next push updates it (team sources retry
          // on their own reconnect edge).
        }
      }),
    );
    let next = this.byId;
    for (const { source, task } of fetched) {
      const key = taskViewKey(source, task.taskId);
      if ((this.#pushedAt.get(key) ?? 0) > since) continue;
      if (next === this.byId) next = { ...this.byId };
      next[key] = task;
    }
    if (gone.length > 0) {
      next = next === this.byId ? { ...next } : next;
      for (const key of gone) delete next[key];
    }
    this.byId = next;
    for (const conversationId of this.#useCount.keys()) await this.loadActive(conversationId);
  }

  /**
   * Cancels a task from its card (the user's decision: no turn is woken, §3.3).
   * `source` routes a team conversation's task to that connection (the same
   * rule as `ensure`): the local core has no such run, so a local call would
   * fail with NOT_FOUND.
   */
  async cancel(taskId: string, source: SourceId = this.sourceOf(taskId)): Promise<void> {
    await connections.get(source).call('runs.cancel', { runId: taskId });
  }

  /**
   * Retries a failed / interrupted task: a new task continuing it (§7.5);
   * returns the new task's id. `reviewed` (W3): the user ticked 我已核实 on the
   * review panel of an interrupted task with external effects. `source` routes
   * a team conversation's task to that connection (same rule as `ensure`).
   */
  async retry(
    taskId: string,
    reviewed = false,
    source: SourceId = this.sourceOf(taskId),
  ): Promise<string | null> {
    const result = (await connections.get(source).call('runs.retry', {
      runId: taskId,
      ...(reviewed ? { reviewed: true } : {}),
    })) as { run: Run | null };
    return result.run?.id ?? null;
  }

  /** The user picked an option on a task question card: straight into the task (§2.4.6). */
  async answer(
    messageId: string,
    answer: string,
    values: AskUserValues | undefined,
    source: SourceId,
  ): Promise<void> {
    await connections.get(source).call('tasks.answer', {
      messageId,
      answer,
      ...(values !== undefined ? { values } : {}),
    });
  }

  /**
   * D115 任务直注（docs/design/56 §1）：用户在任务详情页注入坞追加指令（可直带
   * 附件），直达 `TaskHost.injectById`（复用 inject_task 语义）。返回 `delivery`：
   * `delivered`（时间线出现 steer 气泡 / 未启动并入简报）或 `queued`（外部
   * Agent 不支持中途插入，任务结束后生效）。
   */
  async inject(
    taskId: string,
    text: string,
    attachmentIds?: string[],
    source: SourceId = this.sourceOf(taskId),
  ): Promise<'delivered' | 'queued'> {
    const result = (await connections.get(source).call('tasks.inject', {
      taskId,
      text,
      ...(attachmentIds !== undefined && attachmentIds.length > 0 ? { attachmentIds } : {}),
    })) as {
      delivery: 'delivered' | 'queued';
    };
    return result.delivery;
  }
}

export const tasks = new TasksState();

/** `document.activeElement` when a DOM exists (store tests run without one). */
function currentFocusElement(): HTMLElement | null {
  if (typeof document === 'undefined' || typeof HTMLElement === 'undefined') return null;
  const active = document.activeElement;
  return active instanceof HTMLElement ? active : null;
}
