/**
 * Bot 级浏览器任务租约（跨任务继承）：页面按 Bot 共享后，同一 Bot 的并发
 * 任务若交替操作同一个页面会互相打断。每个 run 在第一次调用浏览器工具前
 * 申请该 Bot 的租约，直到 run 结束（orchestrator 在 `#executeRun` 的 finally
 * 调 `releaseRun`）才释放；同 Bot 的其他 run 按 FIFO 排队，不同 Bot 互不影响。
 *
 * 同 run 重入直接放行（一次 run 的多次工具调用共用同一份租约）。等待期间
 * run 被取消（signal aborted）时立刻从队列移除并拒绝，不占位也不唤醒错人。
 */
export interface BrowserTaskLeasePort {
  acquire(botId: string, runId: string, signal?: AbortSignal): Promise<void>;
}

interface Waiter {
  runId: string;
  resolve: () => void;
  reject: (error: Error) => void;
  signal: AbortSignal | undefined;
  onAbort: (() => void) | null;
}

interface BotLeaseState {
  owner: string | null;
  waiters: Waiter[];
}

function browserLeaseAborted(): Error {
  return new Error('执行已取消，停止浏览器操作');
}

export class BrowserTaskLeases implements BrowserTaskLeasePort {
  readonly #bots = new Map<string, BotLeaseState>();
  /** runId → 它当前持有的 botId（一个 run 只有一个 Bot，防御性用 Map）。 */
  readonly #held = new Map<string, string>();

  /**
   * 等待并获得 `botId` 的独占租约。已由同 run 持有时立即返回；等待期间
   * signal 中止则退出队列并以取消错误拒绝。
   */
  acquire(botId: string, runId: string, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted === true) return Promise.reject(browserLeaseAborted());
    if (this.#held.get(runId) === botId) return Promise.resolve();
    let state = this.#bots.get(botId);
    if (state === undefined) {
      state = { owner: null, waiters: [] };
      this.#bots.set(botId, state);
    }
    if (state.owner === null) {
      state.owner = runId;
      this.#held.set(runId, botId);
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const waiter: Waiter = { runId, resolve, reject, signal: signal ?? undefined, onAbort: null };
      if (signal !== undefined) {
        waiter.onAbort = () => {
          const index = state.waiters.indexOf(waiter);
          if (index !== -1) state.waiters.splice(index, 1);
          if (state.owner === null && state.waiters.length === 0) this.#dropState(botId, state);
          reject(browserLeaseAborted());
        };
        signal.addEventListener('abort', waiter.onAbort, { once: true });
      }
      state.waiters.push(waiter);
    });
  }

  /**
   * run 结束（或崩溃路径）：释放它持有的租约并把队首交给下一个等待者；
   * 若它还在别的 Bot 队列里等待（异常路径未触发 signal），一并移除并拒绝，
   * 避免一个已结束的 run 之后被授予租约占住不放。
   */
  releaseRun(runId: string): void {
    const botId = this.#held.get(runId);
    if (botId !== undefined) {
      this.#held.delete(runId);
      const state = this.#bots.get(botId);
      if (state !== undefined) {
        if (state.owner === runId) state.owner = null;
        this.#grantNext(botId, state);
      }
    }
    for (const [id, state] of [...this.#bots.entries()]) {
      const withdrawn = state.waiters.filter((waiter) => waiter.runId === runId);
      if (withdrawn.length === 0) continue;
      state.waiters = state.waiters.filter((waiter) => waiter.runId !== runId);
      for (const waiter of withdrawn) {
        if (waiter.onAbort !== null) waiter.signal?.removeEventListener('abort', waiter.onAbort);
        waiter.reject(browserLeaseAborted());
      }
      this.#dropState(id, state);
    }
  }

  /** Test/diagnostic view: the current holder of a bot's lease (null = free). */
  ownerOf(botId: string): string | null {
    return this.#bots.get(botId)?.owner ?? null;
  }

  /** Test/diagnostic view: runs waiting in FIFO order. */
  waitersOf(botId: string): string[] {
    return (this.#bots.get(botId)?.waiters ?? []).map((waiter) => waiter.runId);
  }

  #grantNext(botId: string, state: BotLeaseState): void {
    for (;;) {
      const next = state.waiters.shift();
      if (next === undefined) {
        this.#dropState(botId, state);
        return;
      }
      if (next.signal?.aborted === true) {
        if (next.onAbort !== null) next.signal?.removeEventListener('abort', next.onAbort);
        next.reject(browserLeaseAborted());
        continue;
      }
      if (next.onAbort !== null) next.signal?.removeEventListener('abort', next.onAbort);
      // A run that already ended must never be granted a lease; its releaseRun
      // already ran while queued (nothing to release then), so skip it.
      state.owner = next.runId;
      this.#held.set(next.runId, botId);
      next.resolve();
      return;
    }
  }

  #dropState(botId: string, state: BotLeaseState): void {
    if (state.owner === null && state.waiters.length === 0) this.#bots.delete(botId);
  }
}
