import type { WatchEntry } from '@kepcup/shared';
import { callSource, onSourceEvent } from '$lib/rpc/source-call';
import type { SourceId } from '$lib/rpc/connections.svelte';

/**
 * 确定性监看（W7）的渲染端缓存：对话里的监看卡按 watchId 读监看行，
 * `watch.updated` 推送实时重绘（检查结果、提醒、暂停 / 恢复 / 停止、删除）。
 * 状态都在 core（main.db watches）；这里只是展示缓存（§5 护栏 3）。
 *
 * 多来源（62.08）：状态按来源分区（`'local'` 保持旧键 id 不变，团队来源键
 * `${source}::${id}`）；调用与事件订阅走 `callSource` / `onSourceEvent`。
 */
function watchKey(source: SourceId, id: string): string {
  return source === 'local' ? id : `${source}::${id}`;
}

class WatchesState {
  byId = $state<Record<string, WatchEntry>>({});
  /** Watches whose row is gone (bot / conversation deleted). */
  removed = $state<Record<string, true>>({});
  readonly #started = new Set<SourceId>();
  readonly #loading = new Set<string>();

  /** Reads a cached watch by source (team keys carry the `${source}::${id}` prefix). */
  get(id: string, source: SourceId = 'local'): WatchEntry | undefined {
    return this.byId[watchKey(source, id)];
  }

  start(source: SourceId = 'local'): void {
    if (this.#started.has(source)) return;
    this.#started.add(source);
    onSourceEvent(source, 'watch.updated', (payload) => {
      const { watch, removed } = payload as { watch: WatchEntry; removed?: boolean };
      const key = watchKey(source, watch.id);
      if (removed === true) {
        this.removed = { ...this.removed, [key]: true };
      }
      this.byId = { ...this.byId, [key]: watch };
    });
  }

  /** Loads a watch once (cards mount lazily while scrolling history). */
  async ensure(id: string, source: SourceId = 'local'): Promise<void> {
    this.start(source);
    const key = watchKey(source, id);
    if (id.length === 0 || this.byId[key] !== undefined || this.#loading.has(key)) return;
    this.#loading.add(key);
    try {
      const result = await callSource<{ watch: WatchEntry | null }>(source, 'watches.get', {
        id,
      });
      if (result.watch !== null) this.byId = { ...this.byId, [key]: result.watch };
      else this.removed = { ...this.removed, [key]: true };
    } catch {
      // Card falls back to its placeholder.
    } finally {
      this.#loading.delete(key);
    }
  }

  async act(
    id: string,
    action: 'pause' | 'resume' | 'stop',
    source: SourceId = 'local',
  ): Promise<WatchEntry> {
    const result = await callSource<{ watch: WatchEntry }>(source, `watches.${action}`, {
      id,
    });
    const key = watchKey(source, id);
    this.byId = { ...this.byId, [key]: result.watch };
    return result.watch;
  }
}

export const watches = new WatchesState();
