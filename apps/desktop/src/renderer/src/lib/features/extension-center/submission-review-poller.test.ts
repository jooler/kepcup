import { describe, expect, it, vi } from 'vitest';
import {
  REVIEW_POLL_BASE_MS,
  REVIEW_POLL_MAX_MS,
  SubmissionReviewPoller,
  nextReviewPollDelay,
} from './submission-review-poller';

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

interface Scheduled {
  ms: number;
  fn: () => void;
  cleared: boolean;
  ran: boolean;
}

function makeRig(hiddenInitially = false) {
  const scheduled: Scheduled[] = [];
  let hidden = hiddenInitially;
  let visibilityListener: (() => void) | null = null;
  const rig = {
    scheduled,
    setHidden(next: boolean) {
      hidden = next;
      visibilityListener?.();
    },
    pending(): Scheduled[] {
      return scheduled.filter((entry) => !entry.cleared && !entry.ran);
    },
    setTimeoutFn: (fn: () => void, ms: number) => {
      const entry: Scheduled = { ms, fn, cleared: false, ran: false };
      scheduled.push(entry);
      return entry;
    },
    clearTimeoutFn: (handle: unknown) => {
      (handle as Scheduled).cleared = true;
    },
    isHidden: () => hidden,
    onVisibilityChange: (listener: () => void) => {
      visibilityListener = listener;
      return () => {
        visibilityListener = null;
      };
    },
    async runNext(): Promise<Scheduled> {
      const entry = rig.pending()[0];
      if (entry === undefined) throw new Error('no scheduled timer');
      entry.ran = true;
      entry.fn();
      await flush();
      return entry;
    },
  };
  return rig;
}

function makePoller(rig: ReturnType<typeof makeRig>, baseMs = 1000, maxMs = 4000) {
  return new SubmissionReviewPoller({
    baseMs,
    maxMs,
    isHidden: rig.isHidden,
    onVisibilityChange: rig.onVisibilityChange,
    setTimeoutFn: rig.setTimeoutFn,
    clearTimeoutFn: rig.clearTimeoutFn,
  });
}

describe('nextReviewPollDelay', () => {
  it('backs off exponentially and caps at max', () => {
    expect(nextReviewPollDelay(0)).toBe(REVIEW_POLL_BASE_MS);
    expect(nextReviewPollDelay(1)).toBe(REVIEW_POLL_BASE_MS * 2);
    expect(nextReviewPollDelay(2)).toBe(REVIEW_POLL_BASE_MS * 4);
    expect(nextReviewPollDelay(3)).toBe(REVIEW_POLL_MAX_MS);
    expect(nextReviewPollDelay(8)).toBe(REVIEW_POLL_MAX_MS);
  });
});

describe('SubmissionReviewPoller', () => {
  it('shares a single timer across subscribers and polls each once', async () => {
    const rig = makeRig();
    const poller = makePoller(rig);
    const pollA = vi.fn(async () => true);
    const pollB = vi.fn(async () => true);

    const offA = poller.subscribe({ pendingCount: () => 1, poll: pollA });
    expect(rig.pending().map((entry) => entry.ms)).toEqual([0]);
    await rig.runNext();
    expect(pollA).toHaveBeenCalledTimes(1);
    expect(rig.pending().map((entry) => entry.ms)).toEqual([1000]);

    const offB = poller.subscribe({ pendingCount: () => 1, poll: pollB });
    // 新订阅 kick() 立即检查，但仍只有一个定时器。
    expect(rig.pending().map((entry) => entry.ms)).toEqual([0]);
    await rig.runNext();
    expect(pollA).toHaveBeenCalledTimes(2);
    expect(pollB).toHaveBeenCalledTimes(1);
    expect(rig.pending().map((entry) => entry.ms)).toEqual([1000]);

    offA();
    offB();
    expect(rig.pending()).toEqual([]);
    poller.dispose();
  });

  it('does not schedule anything without pending items and stops once they clear', async () => {
    const rig = makeRig();
    const poller = makePoller(rig);
    const idle = vi.fn(async () => true);
    const offIdle = poller.subscribe({ pendingCount: () => 0, poll: idle });
    expect(rig.pending()).toEqual([]);
    expect(idle).not.toHaveBeenCalled();

    let pending = 1;
    const poll = vi.fn(async () => {
      pending = 0;
      return true;
    });
    const off = poller.subscribe({ pendingCount: () => pending, poll });
    expect(rig.pending().map((entry) => entry.ms)).toEqual([0]);
    await rig.runNext();
    expect(poll).toHaveBeenCalledTimes(1);
    expect(rig.pending()).toEqual([]);
    off();
    offIdle();
    poller.dispose();
  });

  it('pauses while hidden and kicks an immediate check when visible again', async () => {
    const rig = makeRig(true);
    const poller = makePoller(rig);
    const poll = vi.fn(async () => true);
    const off = poller.subscribe({ pendingCount: () => 1, poll });
    expect(rig.pending()).toEqual([]);
    expect(poll).not.toHaveBeenCalled();

    rig.setHidden(false);
    expect(rig.pending().map((entry) => entry.ms)).toEqual([0]);
    await rig.runNext();
    expect(poll).toHaveBeenCalledTimes(1);
    expect(rig.pending().map((entry) => entry.ms)).toEqual([1000]);

    rig.setHidden(true);
    expect(rig.pending()).toEqual([]);
    rig.setHidden(false);
    expect(rig.pending().map((entry) => entry.ms)).toEqual([0]);
    await rig.runNext();
    expect(poll).toHaveBeenCalledTimes(2);
    off();
    poller.dispose();
  });

  it('backs off on failure and resets after a success', async () => {
    const rig = makeRig();
    const poller = makePoller(rig);
    let ok = false;
    const poll = vi.fn(async () => ok);
    const off = poller.subscribe({ pendingCount: () => 1, poll });

    await rig.runNext();
    expect(rig.pending().map((entry) => entry.ms)).toEqual([2000]);
    await rig.runNext();
    expect(rig.pending().map((entry) => entry.ms)).toEqual([4000]);
    await rig.runNext();
    expect(rig.pending().map((entry) => entry.ms)).toEqual([4000]);
    ok = true;
    await rig.runNext();
    expect(rig.pending().map((entry) => entry.ms)).toEqual([1000]);
    off();
    poller.dispose();
  });

  it('does not re-enter while a poll round is in flight', async () => {
    const rig = makeRig();
    const poller = makePoller(rig);
    const hooks: { resolve?: (ok: boolean) => void } = {};
    const poll = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          hooks.resolve = resolve;
        }),
    );
    const off = poller.subscribe({ pendingCount: () => 1, poll });
    await rig.runNext();
    expect(poll).toHaveBeenCalledTimes(1);

    // 轮询在途时再次 kick：定时器触发时直接返回，不会并发第二轮。
    poller.kick();
    expect(rig.pending().map((entry) => entry.ms)).toEqual([0]);
    await rig.runNext();
    expect(poll).toHaveBeenCalledTimes(1);

    hooks.resolve?.(true);
    await flush();
    expect(poll).toHaveBeenCalledTimes(1);
    expect(rig.pending().map((entry) => entry.ms)).toEqual([1000]);
    off();
    poller.dispose();
  });

  it('unsubscribing removes the subscriber and cancels the timer on the last one', async () => {
    const rig = makeRig();
    const poller = makePoller(rig);
    const pollA = vi.fn(async () => true);
    const pollB = vi.fn(async () => true);
    const offA = poller.subscribe({ pendingCount: () => 1, poll: pollA });
    const offB = poller.subscribe({ pendingCount: () => 1, poll: pollB });
    offA();
    await rig.runNext();
    expect(pollA).not.toHaveBeenCalled();
    expect(pollB).toHaveBeenCalledTimes(1);
    offB();
    expect(rig.pending()).toEqual([]);
    poller.dispose();
  });

  it('does not reschedule or swallow errors after dispose while a poll is in flight', async () => {
    const rig = makeRig();
    const poller = makePoller(rig);
    const hooks: { resolve?: (ok: boolean) => void; reject?: (error: unknown) => void } = {};
    const poll = vi.fn(
      () =>
        new Promise<boolean>((resolve, reject) => {
          hooks.resolve = resolve;
          hooks.reject = reject;
        }),
    );
    poller.subscribe({ pendingCount: () => 1, poll });
    await rig.runNext();
    expect(poll).toHaveBeenCalledTimes(1);

    // 轮询在途时卸载：完成后不得再排定时器。
    poller.dispose();
    hooks.resolve?.(true);
    await flush();
    expect(rig.pending()).toEqual([]);

    // 订阅者抛错按失败处理，不会变成未捕获异常。
    const rig2 = makeRig();
    const poller2 = makePoller(rig2);
    const failing = vi.fn(async () => {
      throw new Error('boom');
    });
    const off = poller2.subscribe({ pendingCount: () => 1, poll: failing });
    await rig2.runNext();
    expect(rig2.pending().map((entry) => entry.ms)).toEqual([2000]);
    off();
    poller2.dispose();
  });
});
