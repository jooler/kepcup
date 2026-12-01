import type { TriggerEntry } from '@kepcup/shared';
import { core } from '$lib/rpc/client.svelte';

/**
 * 条件触发器（D146）的渲染端缓存：对话里的触发器卡按 triggerId 读行，
 * `triggers.changed { conversationId, triggerId }` 推送后重新取一行（事件只
 * 带 id，不带整行），暂停 / 恢复 / 删除 / 触发都走这条路径重绘。
 * 状态都在 core（main.db triggers）；这里只是展示缓存（同 watches）。
 */
class TriggersState {
  byId = $state<Record<string, TriggerEntry>>({});
  /** Triggers whose row is gone (cancelled / bot / conversation deleted). */
  removed = $state<Record<string, true>>({});
  #started = false;
  #loading = new Set<string>();

  start(): void {
    if (this.#started) return;
    this.#started = true;
    core.onEvent('triggers.changed', (payload) => {
      const { triggerId } = payload as { triggerId?: unknown };
      if (typeof triggerId !== 'string' || triggerId.length === 0) return;
      void this.ensure(triggerId, true);
    });
  }

  /** Loads a trigger once (cards mount lazily while scrolling history); `force` refetches. */
  async ensure(id: string, force = false): Promise<void> {
    this.start();
    if (id.length === 0) return;
    if (!force && this.byId[id] !== undefined) return;
    if (this.#loading.has(id)) return;
    this.#loading.add(id);
    try {
      const result = (await core.call('triggers.get', { id })) as {
        trigger: TriggerEntry | null;
      };
      if (result.trigger !== null) {
        if (this.removed[id] !== undefined) {
          const removed = { ...this.removed };
          delete removed[id];
          this.removed = removed;
        }
        this.byId = { ...this.byId, [id]: result.trigger };
      } else {
        this.removed = { ...this.removed, [id]: true };
      }
    } catch {
      // Card falls back to its placeholder.
    } finally {
      this.#loading.delete(id);
    }
  }

  async act(id: string, action: 'pause' | 'resume' | 'cancel'): Promise<TriggerEntry | null> {
    const result = (await core.call(`triggers.${action}`, { id })) as {
      trigger?: TriggerEntry;
    };
    const trigger = result.trigger ?? null;
    if (trigger !== null) {
      this.byId = { ...this.byId, [id]: trigger };
      if (trigger.status === 'cancelled') this.removed = { ...this.removed, [id]: true };
    }
    return trigger;
  }
}

export const triggers = new TriggersState();
