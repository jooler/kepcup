import { describe, expect, it } from 'vitest';
import { createNarrationQueue, NARRATION_MIN_DWELL_MS } from './narration-queue';

function harness() {
  let now = 0;
  const timers: Array<{ at: number; run: () => void }> = [];
  const shown: string[] = [];
  const queue = createNarrationQueue({
    now: () => now,
    minDwellMs: NARRATION_MIN_DWELL_MS,
    schedule: (delayMs, run) => {
      const item = { at: now + delayMs, run };
      timers.push(item);
      return () => {
        const index = timers.indexOf(item);
        if (index >= 0) timers.splice(index, 1);
      };
    },
    onChange: (text) => shown.push(text),
  });
  const advance = (ms: number): void => {
    const target = now + ms;
    for (;;) {
      const due = timers
        .filter((timer) => timer.at <= target)
        .sort((a, b) => a.at - b.at)[0];
      if (due === undefined) break;
      now = due.at;
      timers.splice(timers.indexOf(due), 1);
      due.run();
    }
    now = target;
  };
  return { queue, shown, advance };
}

describe('narration queue', () => {
  it('shows the first narration immediately', () => {
    const { queue, shown } = harness();
    queue.push('我先看一下');
    expect(queue.current()).toBe('我先看一下');
    expect(shown).toEqual(['我先看一下']);
  });

  it('holds the current line for the minimum dwell before switching', () => {
    const { queue, shown, advance } = harness();
    queue.push('第一句');
    queue.push('第二句');
    expect(queue.current()).toBe('第一句');
    advance(NARRATION_MIN_DWELL_MS - 1);
    expect(queue.current()).toBe('第一句');
    advance(1);
    expect(queue.current()).toBe('第二句');
    expect(shown).toEqual(['第一句', '第二句']);
  });

  it('jumps to the latest line when more than two are waiting', () => {
    const { queue, shown } = harness();
    queue.push('第一句');
    queue.push('第二句');
    queue.push('第三句');
    queue.push('第四句');
    expect(queue.current()).toBe('第四句');
    expect(shown).toEqual(['第一句', '第四句']);
  });

  it('ignores an empty update and a repeat of the visible line', () => {
    const { queue, shown } = harness();
    queue.push('第一句');
    queue.push('');
    queue.push('第一句');
    expect(queue.current()).toBe('第一句');
    expect(shown).toEqual(['第一句']);
  });

  it('dispose drops the pending timer', () => {
    const { queue, advance } = harness();
    queue.push('第一句');
    queue.push('第二句');
    queue.dispose();
    advance(NARRATION_MIN_DWELL_MS);
    expect(queue.current()).toBe('第一句');
  });
});
