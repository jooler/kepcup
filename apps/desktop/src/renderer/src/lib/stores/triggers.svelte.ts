import type { TriggerEntry } from '@kepcup/shared';
import { callSource, onSourceEvent } from '$lib/rpc/source-call';
import type { SourceId } from '$lib/rpc/connections.svelte';

/**
 * 条件触发器（D146）的渲染端缓存：对话里的触发器卡按 triggerId 读行，
 * `triggers.changed { conversationId, triggerId }` 推送后重新取一行（事件只
 * 带 id，不带整行），暂停 / 恢复 / 删除 / 触发都走这条路径重绘。
 * 状态都在 core（main.db triggers）；这里只是展示缓存（同 watches）。
 *
 * 多来源（62.08）：状态按来源分区（`'local'` 保持旧键 id 不变，团队来源键
 * `${source}::${id}`）；调用与事件订阅走 `callSource` / `onSourceEvent`。
 */
function triggerKey(source: SourceId, id: string): string {
  return source === 'local' ? id : `${source}::${id}`;
}

class TriggersState {
  byId = $state<Record<string, TriggerEntry>>({});
  /** Triggers whose row is gone (cancelled / bot / conversation deleted). */
  removed = $state<Record<string, true>>({});
  readonly #started = new Set<SourceId>();
  readonly #loading = new Set<string>();

  /** Reads a cached trigger by source (team keys carry the `${source}::${id}` prefix). */
  get(id: string, source: SourceId = 'local'): TriggerEntry | undefined {
    return this.byId[triggerKey(source, id)];
  }

  start(source: SourceId = 'local'): void {
    if (this.#started.has(source)) return;
    this.#started.add(source);
    onSourceEvent(source, 'triggers.changed', (payload) => {
      const { triggerId } = payload as { triggerId?: unknown };
      if (typeof triggerId !== 'string' || triggerId.length === 0) return;
      void this.ensure(triggerId, true, source);
    });
  }

  /** Loads a trigger once (cards mount lazily while scrolling history); `force` refetches. */
  async ensure(id: string, force = false, source: SourceId = 'local'): Promise<void> {
    this.start(source);
    if (id.length === 0) return;
    const key = triggerKey(source, id);
    if (!force && this.byId[key] !== undefined) return;
    if (this.#loading.has(key)) return;
    this.#loading.add(key);
    try {
      const result = await callSource<{ trigger: TriggerEntry | null }>(source, 'triggers.get', {
        id,
      });
      if (result.trigger !== null) {
        if (this.removed[key] !== undefined) {
          const removed = { ...this.removed };
          delete removed[key];
          this.removed = removed;
        }
        this.byId = { ...this.byId, [key]: result.trigger };
      } else {
        this.removed = { ...this.removed, [key]: true };
      }
    } catch {
      // Card falls back to its placeholder.
    } finally {
      this.#loading.delete(key);
    }
  }

  async act(
    id: string,
    action: 'pause' | 'resume' | 'cancel',
    source: SourceId = 'local',
  ): Promise<TriggerEntry | null> {
    const result = await callSource<{ trigger?: TriggerEntry }>(source, `triggers.${action}`, {
      id,
    });
    const trigger = result.trigger ?? null;
    if (trigger !== null) {
      const key = triggerKey(source, id);
      this.byId = { ...this.byId, [key]: trigger };
      if (trigger.status === 'cancelled') this.removed = { ...this.removed, [key]: true };
    }
    return trigger;
  }
}

export const triggers = new TriggersState();
