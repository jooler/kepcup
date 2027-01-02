import type { OkrGoal } from '@kepcup/shared';
import { untrack } from 'svelte';
import { callSource, onSourceEvent } from '$lib/rpc/source-call';
import type { SourceId } from '$lib/rpc/connections.svelte';
import { sortOkrGoals } from './bot-okr-model';

/** `okr.list` 响应：目标列表 + 已完成目标轻量总数（不随 scope 变化）。 */
interface OkrListResult {
  goals: OkrGoal[];
  doneCount: number;
}

/** `okr.create / update / addKeyResult / updateKeyResult / deleteKeyResult` 的响应。 */
interface OkrGoalResult {
  goal: OkrGoal;
}

/** `okr.changed` 载荷（只用到 botId 过滤，其余字段忽略）。 */
interface OkrChangedPayload {
  goalId?: string;
  botId?: string;
  ownerPrincipalId?: string;
}

/** `okr.changed` 去抖窗口：Bot 连续写多条关键结果只触发一次重拉。 */
export const OKR_CHANGED_DEBOUNCE_MS = 150;

/**
 * 自身写操作回执的认领窗口：写返回值落地后，同目标在窗口内到达的
 * `okr.changed` 视为自己这次写的回执，消费掉不再重拉（状态已经是最新）。
 */
export const OKR_SELF_CHANGED_WINDOW_MS = 1200;

export interface BotOkrSlice {
  /** 当前切片归属的 Bot；null = 尚未加载。 */
  botId: string | null;
  /** 进行中目标（主 OKR 区；`scope='active'`，createdAt 倒序）。 */
  goals: OkrGoal[];
  /** 进行中列表是否已成功拿到过（加载骨架只在首次加载时显示）。 */
  loaded: boolean;
  loading: boolean;
  loadFailed: boolean;
  /** 已完成目标总数（轻量 COUNT；null = 尚未拿到）。 */
  doneCount: number | null;
  /** 已完成目标列表（懒加载：进入「已完成目标」二级页才拉）。 */
  doneGoals: OkrGoal[];
  doneLoaded: boolean;
  doneLoading: boolean;
  doneLoadFailed: boolean;
  /** 见过的目标（进行中 / 已完成 / 最近一次写操作返回），供详情页按 id 取。 */
  known: Record<string, OkrGoal>;
}

function emptySlice(): BotOkrSlice {
  return {
    botId: null,
    goals: [],
    loaded: false,
    loading: false,
    loadFailed: false,
    doneCount: null,
    doneGoals: [],
    doneLoaded: false,
    doneLoading: false,
    doneLoadFailed: false,
    known: {},
  };
}

/**
 * 右栏「任务」tab 顶部 OKR 区（目标 - 关键结果）的数据源
 * （docs/design/75-bot-okr.md）：`okr.list`（进行中 `scope='active'` + 轻量
 * `doneCount`；已完成 `scope='done'` 懒加载）+ 7 个写 RPC + `okr.changed` 事件
 * 去抖重拉。
 *
 * - 主态只拉进行中目标（`scope='active'`）并带已完成总数 `doneCount`；已完成
 *   目标不预取，点 OKR 区的「已完成目标」条目进入二级页才 `loadDone` 拉一次。
 * - 写操作（新建目标 / 重命名 / 删除 / 关键结果增删改勾选）用返回值（重新派生
 *   过父目标状态的 `OkrGoal`）直接落地：目标全部关键结果完成 → 移出进行中、
 *   计入已完成总数并同步进已加载的已完成列表；已完成的加/取消勾选 → 反向修正。
 *   前端不自己派生状态，只认后端返回值；随后 `okr.changed` 的重拉做对账。
 * - `okr.changed` 订阅：按来源一次，按载荷 `botId` 过滤，去抖（`OKR_CHANGED_DEBOUNCE_MS`）
 *   后重拉当前 Bot（已完成列表已加载时一并重拉）。
 * - 多来源（62.08 桌面融合）：按来源分区，调用 / 订阅走 `callSource` /
 *   `onSourceEvent`，`source` 缺省恒为 `'local'`。
 * - latest-wins：换 Bot / 重新 load 会递增 seq，在途的 list / done 响应作废。
 */
class BotOkrState {
  slices = $state<Record<string, BotOkrSlice>>({});
  readonly #seqs = new Map<SourceId, number>();
  readonly #doneSeqs = new Map<SourceId, number>();
  readonly #started = new Set<SourceId>();
  readonly #reloadTimers = new Map<SourceId, ReturnType<typeof setTimeout>>();
  /** 自己写回为已完成、但已完成列表尚未加载的目标 id（known 重建时保留其快照）。 */
  readonly #appliedCompleted = new Map<SourceId, string[]>();
  /** 自己刚写回的目标 id → 时间戳：用来认领并消费自己的 `okr.changed` 回执。 */
  readonly #selfApplied = new Map<SourceId, Record<string, number>>();

  sliceOf(source: SourceId = 'local'): BotOkrSlice {
    return this.slices[source] ?? emptySlice();
  }

  /** 按 id 取见过的目标（详情页用）；未知 = null。 */
  goalOf(goalId: string | null, source: SourceId = 'local'): OkrGoal | null {
    if (goalId === null) return null;
    return this.sliceOf(source).known[goalId] ?? null;
  }

  #write(source: SourceId, slice: BotOkrSlice): void {
    untrack(() => {
      this.slices = { ...this.slices, [source]: slice };
    });
  }

  /** 内部读取：不向调用方 effect 注册 `slices` 依赖（同 botTasks）。 */
  #read(source: SourceId): BotOkrSlice {
    return untrack(() => this.sliceOf(source));
  }

  #nextSeq(source: SourceId): number {
    const seq = (this.#seqs.get(source) ?? 0) + 1;
    this.#seqs.set(source, seq);
    return seq;
  }

  #nextDoneSeq(source: SourceId): number {
    const seq = (this.#doneSeqs.get(source) ?? 0) + 1;
    this.#doneSeqs.set(source, seq);
    return seq;
  }

  start(source: SourceId = 'local'): void {
    if (this.#started.has(source)) return;
    this.#started.add(source);
    onSourceEvent(source, 'okr.changed', (payload) => {
      const body = (payload ?? {}) as OkrChangedPayload;
      const slice = this.#read(source);
      if (slice.botId === null) return;
      if (typeof body.botId === 'string' && body.botId !== slice.botId) return;
      if (this.#consumeSelfApplied(source, body.goalId)) return;
      this.#scheduleReload(source);
    });
  }

  /**
   * 认领自己写操作的回执：写返回值已经把后端派生的最新目标落地，同目标
   * 在窗口内到达的 `okr.changed` 不再触发多余重拉（事件不带 goalId、
   * 或来自别的目标则照常重拉对账）。
   */
  #consumeSelfApplied(source: SourceId, goalId: string | undefined): boolean {
    if (typeof goalId !== 'string') return false;
    const pending = this.#selfApplied.get(source);
    const at = pending?.[goalId];
    if (at === undefined) return false;
    delete pending![goalId];
    return Date.now() - at <= OKR_SELF_CHANGED_WINDOW_MS;
  }

  /**
   * 写操作落地后登记：已完成标记（重建 known 时保留，非已完成 / 删除则清掉）
   * + 自身回执令牌（认领随后的 `okr.changed`）。
   */
  #markApplied(source: SourceId, goalId: string, completed: boolean): void {
    if (completed) {
      const done = this.#appliedCompleted.get(source) ?? [];
      if (!done.includes(goalId)) done.push(goalId);
      this.#appliedCompleted.set(source, done);
    } else {
      const done = this.#appliedCompleted.get(source);
      if (done !== undefined) {
        this.#appliedCompleted.set(
          source,
          done.filter((id) => id !== goalId),
        );
      }
    }
    const pending = this.#selfApplied.get(source) ?? {};
    pending[goalId] = Date.now();
    this.#selfApplied.set(source, pending);
  }

  /** `okr.changed` 去抖：窗口内多次变更只重拉一次。 */
  #scheduleReload(source: SourceId): void {
    const existing = this.#reloadTimers.get(source);
    if (existing !== undefined) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.#reloadTimers.delete(source);
      void this.refresh(source);
    }, OKR_CHANGED_DEBOUNCE_MS);
    // Node（测试）里不让计时器拖住进程退出。
    (timer as { unref?: () => void }).unref?.();
    this.#reloadTimers.set(source, timer);
  }

  /** 第一页（挂载任务 tab / 换 Bot 都走这里）：进行中目标 + 已完成总数。 */
  async load(botId: string, source: SourceId = 'local'): Promise<void> {
    const seq = this.#nextSeq(source);
    // 同步段读写 slices / 簿记状态不进入调用方 effect 依赖（同 botTasks.load）。
    untrack(() => {
      this.start(source);
      const current = this.sliceOf(source);
      // 重拉作废在途的已完成请求，并重置已完成二级列表（懒加载：下次进入再拉）。
      this.#nextDoneSeq(source);
      // 换 Bot 重置切片（含已知目标）；同 Bot 重拉保留进行中旧列表，不闪空。
      if (current.botId === botId) {
        this.#write(source, {
          ...current,
          loading: true,
          doneGoals: [],
          doneLoaded: false,
          doneLoading: false,
          doneLoadFailed: false,
        });
      } else {
        // 换 Bot：上一只 Bot 的写回令牌一起作废。
        this.#appliedCompleted.delete(source);
        this.#selfApplied.delete(source);
        this.#write(source, { ...emptySlice(), botId, loading: true });
      }
    });
    await this.#fetchActive(botId, source, seq);
  }

  /** 事件触发的重拉（也作 OKR 区的手动刷新）：不显示加载骨架，失败静默保留当前数据。 */
  async refresh(source: SourceId = 'local'): Promise<void> {
    const botId = this.#read(source).botId;
    if (botId === null) return;
    const seq = this.#nextSeq(source);
    this.start(source);
    const before = this.#read(source).goals;
    await this.#fetchActive(botId, source, seq);
    if (seq !== this.#seqs.get(source)) return;
    const latest = this.#read(source);
    if (latest.botId !== botId) return;
    // 已完成列表已加载、或首屏加载还在途时，一并刷新已完成列表（否则首屏
    // 快照会被跳过而长期过期）。
    // 进行中目标在本次重拉里消失（别处勾完最后一项 / 删掉目标）而已完成列表
    // 还没加载：补拉一次已完成列表，才能区分「已完成」与「已删除」、让正在
    // 看的详情页拿到最新口径。
    const activeIds = new Set(latest.goals.map((entry) => entry.id));
    const vanished =
      latest.loaded && !latest.loadFailed && before.some((entry) => !activeIds.has(entry.id));
    if (latest.doneLoaded || latest.doneLoading || vanished) {
      await this.#fetchDone(botId, source);
    }
  }

  async #fetchActive(botId: string, source: SourceId, seq: number): Promise<void> {
    try {
      const result = await untrack(() =>
        callSource<OkrListResult>(source, 'okr.list', { botId, scope: 'active' }),
      );
      if (seq !== this.#seqs.get(source) || this.#read(source).botId !== botId) return;
      const latest = this.#read(source);
      const goals = sortOkrGoals(result.goals);
      // 重建 known（不累积旧快照）：只认本次权威的进行中列表 + 已加载的已完成
      // 列表——Bot 在别处勾完最后一项或删掉目标后，详情页才能看到最新状态或
      // 走「目标不存在」兜底，而不是一直显示旧快照。
      const known: Record<string, OkrGoal> = {};
      for (const goal of latest.doneGoals) known[goal.id] = goal;
      // 自己刚写回为已完成、但已完成列表还没加载的目标：保留写返回值快照，
      // 避免随后的重拉把正在看的已完成目标打回兜底。
      const applied = this.#appliedCompleted.get(source);
      if (applied !== undefined) {
        for (const id of applied) {
          const goal = latest.known[id];
          if (goal !== undefined && goal.status === 'completed' && known[id] === undefined) {
            known[id] = goal;
          }
        }
      }
      for (const goal of goals) known[goal.id] = goal;
      this.#write(source, {
        ...latest,
        goals,
        loaded: true,
        loadFailed: false,
        doneCount: result.doneCount,
        known,
      });
    } catch {
      if (seq === this.#seqs.get(source) && this.#read(source).botId === botId) {
        this.#write(source, { ...this.#read(source), loadFailed: true });
      }
    } finally {
      if (seq === this.#seqs.get(source) && this.#read(source).botId === botId) {
        const current = this.#read(source);
        if (current.loading) this.#write(source, { ...current, loading: false });
      }
    }
  }

  /**
   * 已完成目标二级列表：只在进入「已完成目标」二级页时调用（懒加载，不预取）；
   * 已在加载中 / 已加载则不重复请求，上次失败时可重试。
   */
  async loadDone(source: SourceId = 'local'): Promise<void> {
    const prep = untrack(() => {
      const slice = this.sliceOf(source);
      if (slice.botId === null || slice.doneLoading) return null;
      if (slice.doneLoaded && !slice.doneLoadFailed) return null;
      const seq = this.#nextDoneSeq(source);
      this.start(source);
      this.#write(source, { ...slice, doneLoading: true, doneLoadFailed: false });
      return { botId: slice.botId, seq };
    });
    if (prep === null) return;
    await this.#fetchDone(prep.botId, source, prep.seq);
  }

  async #fetchDone(botId: string, source: SourceId, seq?: number): Promise<void> {
    const useSeq = seq ?? this.#nextDoneSeq(source);
    try {
      const result = await untrack(() =>
        callSource<OkrListResult>(source, 'okr.list', { botId, scope: 'done' }),
      );
      if (useSeq !== this.#doneSeqs.get(source) || this.#read(source).botId !== botId) return;
      const latest = this.#read(source);
      const doneGoals = sortOkrGoals(result.goals);
      // 重建 known：进行中 + 本次权威的已完成列表；写回时保留的已完成快照
      // 由这份权威列表取代。
      const known: Record<string, OkrGoal> = {};
      for (const goal of latest.goals) known[goal.id] = goal;
      for (const goal of doneGoals) known[goal.id] = goal;
      this.#appliedCompleted.delete(source);
      this.#write(source, {
        ...latest,
        doneGoals,
        doneLoaded: true,
        doneLoadFailed: false,
        doneCount: result.doneCount,
        known,
      });
    } catch {
      if (useSeq === this.#doneSeqs.get(source) && this.#read(source).botId === botId) {
        this.#write(source, { ...this.#read(source), doneLoadFailed: true });
      }
    } finally {
      if (useSeq === this.#doneSeqs.get(source) && this.#read(source).botId === botId) {
        const current = this.#read(source);
        if (current.doneLoading) this.#write(source, { ...current, doneLoading: false });
      }
    }
  }

  /**
   * 把一个写操作返回的目标（已由后端重新派生状态）落到当前切片：进行中 ↔
   * 已完成迁移、已完成总数修正、已加载的已完成列表同步、已知目标更新。
   */
  #applyGoal(source: SourceId, goal: OkrGoal): OkrGoal {
    untrack(() => {
      const slice = this.sliceOf(source);
      // 写操作在途期间换了 Bot：结果不属于当前切片，丢弃（随后 load 会重拉）。
      if (slice.botId === null || slice.botId !== goal.botId) return;
      const prevStatus = slice.known[goal.id]?.status;
      const wasInActive = slice.goals.some((entry) => entry.id === goal.id);
      const wasInDone = slice.doneGoals.some((entry) => entry.id === goal.id);
      const known = { ...slice.known, [goal.id]: goal };
      let goals = slice.goals;
      let doneGoals = slice.doneGoals;
      let doneCount = slice.doneCount;
      if (goal.status === 'active') {
        goals = sortOkrGoals(
          wasInActive
            ? goals.map((entry) => (entry.id === goal.id ? goal : entry))
            : [...goals, goal],
        );
        if (wasInDone) doneGoals = doneGoals.filter((entry) => entry.id !== goal.id);
        if ((wasInDone || prevStatus === 'completed') && doneCount !== null) {
          doneCount = Math.max(0, doneCount - 1);
        }
      } else {
        if (wasInActive) goals = goals.filter((entry) => entry.id !== goal.id);
        if (slice.doneLoaded && (wasInDone || wasInActive || prevStatus === 'active')) {
          doneGoals = sortOkrGoals(
            wasInDone
              ? doneGoals.map((entry) => (entry.id === goal.id ? goal : entry))
              : [...doneGoals, goal],
          );
        }
        if ((wasInActive || prevStatus === 'active') && !wasInDone && doneCount !== null) {
          doneCount += 1;
        }
      }
      this.#write(source, { ...slice, goals, doneGoals, doneCount, known });
      this.#markApplied(source, goal.id, goal.status === 'completed');
    });
    return goal;
  }

  /** 删除目标（硬删，连同关键结果）：从列表与已知目标里移除并修正已完成总数。 */
  #applyDeleted(source: SourceId, goal: OkrGoal): void {
    untrack(() => {
      const slice = this.sliceOf(source);
      if (slice.botId === null || slice.botId !== goal.botId) return;
      const wasInDone = slice.doneGoals.some((entry) => entry.id === goal.id);
      const known = { ...slice.known };
      delete known[goal.id];
      let doneCount = slice.doneCount;
      if ((goal.status === 'completed' || wasInDone) && doneCount !== null) {
        doneCount = Math.max(0, doneCount - 1);
      }
      this.#write(source, {
        ...slice,
        goals: slice.goals.filter((entry) => entry.id !== goal.id),
        doneGoals: slice.doneGoals.filter((entry) => entry.id !== goal.id),
        doneCount,
        known,
      });
      this.#markApplied(source, goal.id, false);
    });
  }

  /** 新建目标（可带若干关键结果）。 */
  async create(
    botId: string,
    input: { title: string; keyResults?: string[] },
    source: SourceId = 'local',
  ): Promise<OkrGoal> {
    const result = await untrack(() =>
      callSource<OkrGoalResult>(source, 'okr.create', {
        botId,
        title: input.title,
        ...(input.keyResults !== undefined ? { keyResults: input.keyResults } : {}),
      }),
    );
    return this.#applyGoal(source, result.goal);
  }

  /** 重命名目标。 */
  async updateGoal(goalId: string, title: string, source: SourceId = 'local'): Promise<OkrGoal> {
    const result = await untrack(() =>
      callSource<OkrGoalResult>(source, 'okr.update', { goalId, title }),
    );
    return this.#applyGoal(source, result.goal);
  }

  /** 删除目标（连同它的关键结果）。 */
  async deleteGoal(goalId: string, source: SourceId = 'local'): Promise<void> {
    const result = await untrack(() => callSource<OkrGoalResult>(source, 'okr.delete', { goalId }));
    this.#applyDeleted(source, result.goal);
  }

  /** 添加关键结果（未完成；已完成的父目标会被后端退回进行中）。 */
  async addKeyResult(goalId: string, title: string, source: SourceId = 'local'): Promise<OkrGoal> {
    const result = await untrack(() =>
      callSource<OkrGoalResult>(source, 'okr.addKeyResult', { goalId, title }),
    );
    return this.#applyGoal(source, result.goal);
  }

  /** 改关键结果标题或勾选 / 取消勾选；父目标状态由后端重新派生。 */
  async updateKeyResult(
    keyResultId: string,
    patch: { title?: string; done?: boolean },
    source: SourceId = 'local',
  ): Promise<OkrGoal> {
    const result = await untrack(() =>
      callSource<OkrGoalResult>(source, 'okr.updateKeyResult', {
        keyResultId,
        ...(patch.title !== undefined ? { title: patch.title } : {}),
        ...(patch.done !== undefined ? { done: patch.done } : {}),
      }),
    );
    return this.#applyGoal(source, result.goal);
  }

  /** 删除关键结果（父目标状态由后端重新派生）。 */
  async deleteKeyResult(keyResultId: string, source: SourceId = 'local'): Promise<OkrGoal> {
    const result = await untrack(() =>
      callSource<OkrGoalResult>(source, 'okr.deleteKeyResult', { keyResultId }),
    );
    return this.#applyGoal(source, result.goal);
  }

  /** 丢弃某来源的缓存与游标（登出清理 / 测试用）。 */
  reset(source: SourceId = 'local'): void {
    untrack(() => {
      const next = { ...this.slices };
      delete next[source];
      this.slices = next;
    });
    const timer = this.#reloadTimers.get(source);
    if (timer !== undefined) clearTimeout(timer);
    this.#reloadTimers.delete(source);
    this.#seqs.delete(source);
    this.#doneSeqs.delete(source);
    this.#appliedCompleted.delete(source);
    this.#selfApplied.delete(source);
  }
}

export const botOkr = new BotOkrState();
