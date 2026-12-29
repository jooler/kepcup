import type { MemoryItem } from '@kepcup/shared';
import { untrack } from 'svelte';
import { callSource } from '$lib/rpc/source-call';
import type { SourceId } from '$lib/rpc/connections.svelte';

/**
 * P07 right-panel state: the viewed bot's memory items (all statuses; the tab
 * renders non-active ones muted). Loads on demand when the tab opens.
 *
 * 多来源（62.08 桌面融合）：状态按 `${source}::${botId}` 分区——同一 id 的
 * 本机 Bot 与团队 Bot 互不串数据；RPC 走 `callSource`（local → core.call，
 * 团队来源 → 该来源连接上的 `memory.*` 成员面）。`source` 缺省恒为 `'local'`，
 * 本机路径与改造前完全等价。
 */

export interface MemorySlice {
  botId: string | null;
  items: MemoryItem[];
  loading: boolean;
  loaded: boolean;
  error?: string | null;
}

function emptySlice(): MemorySlice {
  return { botId: null, items: [], loading: false, loaded: false };
}

function memoryKey(source: SourceId, botId: string): string {
  return `${source}::${botId}`;
}

class MemoryState {
  slices = $state<Record<string, MemorySlice>>({});

  sliceOf(source: SourceId, botId: string): MemorySlice {
    return this.slices[memoryKey(source, botId)] ?? emptySlice();
  }

  itemsOf(source: SourceId, botId: string): MemoryItem[] {
    return this.sliceOf(source, botId).items;
  }

  loadingOf(source: SourceId, botId: string): boolean {
    return this.sliceOf(source, botId).loading;
  }

  async load(botId: string, force = false, source: SourceId = 'local'): Promise<void> {
    const key = memoryKey(source, botId);
    // 自身簿记状态（slices / loading）不能成为调用方 effect 的依赖：load 常在
    // `$effect` 里直接调用，同步段读 `slices[key]` 又整体写回 `slices` 会让该 effect
    // 读写同一份 state（effect_update_depth_exceeded）。入参 botId / source 仍由调用方追踪。
    const { current, loaded } = untrack(() => {
      const slice = this.slices[key];
      return { current: slice, loaded: slice?.loaded === true };
    });
    if (!force && loaded) return;
    untrack(() => {
      this.slices = {
        ...this.slices,
        [key]: {
          botId,
          items: current?.items ?? [],
          loading: true,
          loaded: current?.loaded === true,
        },
      };
    });
    try {
      const result = await callSource<{ items: MemoryItem[] }>(source, 'memory.list', { botId });
      this.slices = {
        ...this.slices,
        [key]: { botId, items: result.items, loading: false, loaded: true },
      };
    } catch (error) {
      this.slices = {
        ...this.slices,
        [key]: {
          botId,
          items: current?.items ?? [],
          loading: false,
          loaded: false,
          error: (error as { code?: string } | undefined)?.code ?? 'INTERNAL',
        },
      };
    }
  }

  /** Plain-object patch over RPC (a $state Proxy must never cross postMessage). */
  async update(
    botId: string,
    id: string,
    patch: { content?: string },
    source: SourceId = 'local',
  ): Promise<void> {
    const result = await callSource<{ items: MemoryItem[] }>(source, 'memory.update', {
      id,
      botId,
      ...patch,
    });
    const key = memoryKey(source, botId);
    this.slices = {
      ...this.slices,
      [key]: { botId, items: result.items, loading: false, loaded: true },
    };
  }

  async retract(botId: string, id: string, source: SourceId = 'local'): Promise<void> {
    const result = await callSource<{ items: MemoryItem[] }>(source, 'memory.retract', {
      id,
      botId,
    });
    const key = memoryKey(source, botId);
    this.slices = {
      ...this.slices,
      [key]: { botId, items: result.items, loading: false, loaded: true },
    };
  }

  /** Switching bots invalidates the cached list (per source). */
  reset(source: SourceId = 'local'): void {
    const next = { ...this.slices };
    for (const key of Object.keys(next)) {
      if (source === 'local' ? !key.startsWith('team:') : key.startsWith(`${source}::`)) {
        delete next[key];
      }
    }
    this.slices = next;
  }
}

export const memoryStore = new MemoryState();
