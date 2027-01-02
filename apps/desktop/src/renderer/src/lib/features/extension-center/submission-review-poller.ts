/**
 * 「审查中」条目的共享轮询器（设置 → KepCup Connect → 我的插件，原扩展中心 → 我的）。
 *
 * 所有能看到「审查中 / 审核中」状态的组件都通过 `submissionReviewPoller.subscribe`
 * 挂到同一个定时器上：同一时间只跑一轮轮询（不每个组件 / 每条目各起一个定时器）。
 * - 只有订阅者视野内仍有待审条目（`pendingCount() > 0`）才轮询；待审清空即停表；
 * - 页面不可见（`document.hidden`）时暂停，重新可见时立刻检查一次；
 * - 失败按指数退避（15s → 30s → 60s → 120s 封顶），成功后恢复基础间隔；
 * - 上一轮还在进行时不重入，结束后再续排。
 */

export const REVIEW_POLL_BASE_MS = 15_000;
export const REVIEW_POLL_MAX_MS = 120_000;

export interface ReviewPollSubscriber {
  /** 当前该订阅者视野内待审条目数（0 = 无需轮询）。 */
  pendingCount: () => number;
  /** 拉一次最新列表；返回是否成功（失败触发退避）。 */
  poll: () => Promise<boolean>;
}

export interface ReviewPollerOptions {
  baseMs?: number;
  maxMs?: number;
  isHidden?: () => boolean;
  onVisibilityChange?: (listener: () => void) => () => void;
  setTimeoutFn?: (handler: () => void, ms: number) => unknown;
  clearTimeoutFn?: (handle: unknown) => void;
}

/** 第 `failures` 次连续失败后的下一次轮询间隔（毫秒）。 */
export function nextReviewPollDelay(
  failures: number,
  baseMs: number = REVIEW_POLL_BASE_MS,
  maxMs: number = REVIEW_POLL_MAX_MS,
): number {
  const exponent = Math.max(0, Math.min(Math.floor(failures), 4));
  return Math.min(maxMs, baseMs * 2 ** exponent);
}

export class SubmissionReviewPoller {
  readonly #subs = new Map<symbol, ReviewPollSubscriber>();
  readonly #baseMs: number;
  readonly #maxMs: number;
  readonly #isHidden: () => boolean;
  readonly #onVisibilityChange: (listener: () => void) => () => void;
  readonly #setTimeoutFn: (handler: () => void, ms: number) => unknown;
  readonly #clearTimeoutFn: (handle: unknown) => void;
  #timer: unknown = null;
  #failures = 0;
  #inFlight = false;
  #disposed = false;
  #stopVisibility: (() => void) | null = null;

  constructor(options: ReviewPollerOptions = {}) {
    this.#baseMs = options.baseMs ?? REVIEW_POLL_BASE_MS;
    this.#maxMs = options.maxMs ?? REVIEW_POLL_MAX_MS;
    this.#isHidden = options.isHidden ?? (() => false);
    this.#onVisibilityChange = options.onVisibilityChange ?? (() => () => undefined);
    this.#setTimeoutFn = options.setTimeoutFn ?? ((handler, ms) => setTimeout(handler, ms));
    this.#clearTimeoutFn =
      options.clearTimeoutFn ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  }

  subscribe(subscriber: ReviewPollSubscriber): () => void {
    if (this.#disposed) return () => undefined;
    const token = Symbol('review-poll');
    this.#subs.set(token, subscriber);
    if (this.#subs.size === 1) this.#attachVisibility();
    this.kick();
    return () => {
      if (!this.#subs.delete(token)) return;
      if (this.#subs.size === 0) {
        this.#detachVisibility();
        this.#cancelTimer();
        this.#failures = 0;
      } else {
        this.kick();
      }
    };
  }

  /**
   * 待审条目集合变化（提交成功 / 列表刷新）后调用：有在审条目时尽快检查一次，
   * 没有则停表并清零退避。页面不可见时等重新可见再查。
   */
  kick(): void {
    if (this.#disposed) return;
    this.#cancelTimer();
    if (!this.#hasPending()) {
      this.#failures = 0;
      return;
    }
    if (this.#isHidden()) return;
    this.#schedule(0);
  }

  /** 卸载 / 测试清理：停止调度、移除订阅与可见性监听。 */
  dispose(): void {
    this.#disposed = true;
    this.#cancelTimer();
    this.#subs.clear();
    this.#detachVisibility();
  }

  #hasPending(): boolean {
    for (const subscriber of this.#subs.values()) {
      if (subscriber.pendingCount() > 0) return true;
    }
    return false;
  }

  #attachVisibility(): void {
    if (this.#stopVisibility !== null) return;
    this.#stopVisibility = this.#onVisibilityChange(() => {
      if (this.#disposed) return;
      if (this.#isHidden()) {
        this.#cancelTimer();
        return;
      }
      this.kick();
    });
  }

  #detachVisibility(): void {
    if (this.#stopVisibility === null) return;
    const stop = this.#stopVisibility;
    this.#stopVisibility = null;
    stop();
  }

  #schedule(delayMs: number): void {
    this.#cancelTimer();
    this.#timer = this.#setTimeoutFn(() => {
      this.#timer = null;
      void this.#tick();
    }, delayMs);
  }

  #cancelTimer(): void {
    if (this.#timer === null) return;
    this.#clearTimeoutFn(this.#timer);
    this.#timer = null;
  }

  async #tick(): Promise<void> {
    if (this.#disposed || this.#inFlight) return;
    const active = [...this.#subs.values()].filter((subscriber) => subscriber.pendingCount() > 0);
    if (active.length === 0) {
      this.#failures = 0;
      return;
    }
    if (this.#isHidden()) return;
    this.#inFlight = true;
    let failed = false;
    try {
      const results = await Promise.all(
        active.map(async (subscriber) => {
          try {
            return await subscriber.poll();
          } catch {
            return false;
          }
        }),
      );
      failed = results.some((ok) => !ok);
    } finally {
      this.#inFlight = false;
      // 不在 finally 里 return（eslint no-unsafe-finally 且会吞掉 try 里的异常）：
      // 已 dispose 时只复位 #inFlight，不再续排。
      if (!this.#disposed) {
        if (failed) this.#failures += 1;
        else this.#failures = 0;
        // 期间若 kick() 已排好下一次（#timer !== null），不覆盖它。
        if (this.#timer === null && this.#hasPending() && !this.#isHidden()) {
          this.#schedule(nextReviewPollDelay(this.#failures, this.#baseMs, this.#maxMs));
        }
      }
    }
  }
}

/** 渲染层单例：所有展示审查中状态的组件共用同一个轮询定时器。 */
export const submissionReviewPoller = new SubmissionReviewPoller({
  isHidden: () => typeof document !== 'undefined' && document.hidden === true,
  onVisibilityChange: (listener) => {
    if (typeof document === 'undefined') return () => undefined;
    document.addEventListener('visibilitychange', listener);
    return () => document.removeEventListener('visibilitychange', listener);
  },
});
