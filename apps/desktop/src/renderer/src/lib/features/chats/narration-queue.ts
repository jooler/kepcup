/**
 * 状态文字的最短停留（D148）：切换太快时用户读不到。
 * 首条立即展示；之后每条至少停留 `minDwellMs`；积压超过 `maxPending` 条时跳到最新。
 * 计时器可注入，方便单测。
 */
export const NARRATION_MIN_DWELL_MS = 900;
/** 待展示超过这么多条就丢掉中间的，直接显示最新一条。 */
export const NARRATION_MAX_PENDING = 2;

export interface NarrationQueueOptions {
  now?: () => number;
  /** 返回取消函数。缺省用 setTimeout。 */
  schedule?: (delayMs: number, run: () => void) => () => void;
  minDwellMs?: number;
  maxPending?: number;
  onChange?: (text: string) => void;
}

export interface NarrationQueue {
  current(): string;
  /** 空串忽略（保留上一条）。与当前或队尾相同的文字不重复入队。 */
  push(text: string): void;
  dispose(): void;
}

export function createNarrationQueue(options: NarrationQueueOptions = {}): NarrationQueue {
  const now = options.now ?? (() => Date.now());
  const schedule =
    options.schedule ??
    ((delayMs, run) => {
      const handle = setTimeout(run, delayMs);
      return () => clearTimeout(handle);
    });
  const minDwellMs = options.minDwellMs ?? NARRATION_MIN_DWELL_MS;
  const maxPending = options.maxPending ?? NARRATION_MAX_PENDING;
  const onChange = options.onChange;

  let currentText = '';
  let shownAt = 0;
  let pending: string[] = [];
  let cancel: (() => void) | null = null;

  const clearTimer = (): void => {
    cancel?.();
    cancel = null;
  };

  const arm = (): void => {
    clearTimer();
    if (pending.length === 0) return;
    const wait = Math.max(0, minDwellMs - (now() - shownAt));
    cancel = schedule(wait, flush);
  };

  const show = (text: string): void => {
    currentText = text;
    shownAt = now();
    onChange?.(text);
    arm();
  };

  const flush = (): void => {
    cancel = null;
    if (pending.length === 0) return;
    if (pending.length > maxPending) {
      const latest = pending[pending.length - 1]!;
      pending = [];
      show(latest);
      return;
    }
    const next = pending.shift();
    if (next !== undefined) show(next);
  };

  return {
    current: () => currentText,
    push(text) {
      if (text.length === 0) return;
      if (currentText.length === 0 && pending.length === 0) {
        show(text);
        return;
      }
      const tail = pending.length > 0 ? pending[pending.length - 1]! : currentText;
      if (text === tail) return;
      pending.push(text);
      if (pending.length > maxPending) {
        const latest = pending[pending.length - 1]!;
        pending = [];
        show(latest);
        return;
      }
      arm();
    },
    dispose() {
      clearTimer();
      pending = [];
    },
  };
}
