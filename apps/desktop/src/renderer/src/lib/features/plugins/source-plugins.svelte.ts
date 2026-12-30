import type { PluginSummary } from '@kepcup/shared';
import { untrack } from 'svelte';
import { callSource, onSourceConnected, onSourceEvent } from '$lib/rpc/source-call';
import type { SourceId } from '$lib/rpc/connections.svelte';

/**
 * 按来源的已安装插件目录（62.08 桌面融合）：右栏团队来源 Bot 的「插件」
 * 区块读**该来源**的 `plugins.list`（服务端对成员有只读投影，仅去掉 dirPath），
 * 不复用全局本机 `plugins` store（它是本机 core 的安装 / 市场管理面）。
 *
 * 状态按来源缓存；`plugins.changed` / `bot.updated` / 重连（`onConnected`）后
 * 失效刷新。加载失败保留错误态供 UI 呈现。
 */
export interface SourcePluginsSlice {
  plugins: PluginSummary[];
  loading: boolean;
  loaded: boolean;
  error: string | null;
}

function emptySlice(): SourcePluginsSlice {
  return { plugins: [], loading: false, loaded: false, error: null };
}

class SourcePluginsState {
  slices = $state<Record<string, SourcePluginsSlice>>({});
  readonly #started = new Set<SourceId>();
  readonly #inflight = new Map<SourceId, Promise<void>>();

  start(source: SourceId): void {
    if (this.#started.has(source)) return;
    this.#started.add(source);
    const reload = (): void => {
      if (this.slices[source]?.loaded === true) void this.load(source, true);
    };
    onSourceEvent(source, 'plugins.changed', reload);
    onSourceEvent(source, 'bot.updated', reload);
    onSourceConnected(source, reload);
  }

  sliceOf(source: SourceId): SourcePluginsSlice {
    return this.slices[source] ?? emptySlice();
  }

  pluginsOf(source: SourceId): PluginSummary[] {
    return this.sliceOf(source).plugins;
  }

  async load(source: SourceId, force = false): Promise<void> {
    this.start(source);
    // 同 memoryStore.load：自身簿记状态不进调用方 effect 的依赖追踪（在 $effect 里
    // 直接 load 不会因同步写回 slices 而无限重跑）。
    const { current, loaded } = untrack(() => {
      const slice = this.slices[source];
      return { current: slice, loaded: slice?.loaded === true };
    });
    if (!force && loaded) return;
    const inflight = this.#inflight.get(source);
    if (inflight !== undefined && !force) return inflight;
    const request = (async () => {
      untrack(() => {
        this.slices = {
          ...this.slices,
          [source]: {
            plugins: current?.plugins ?? [],
            loading: true,
            loaded: current?.loaded === true,
            error: null,
          },
        };
      });
      try {
        const result = await callSource<{ plugins: PluginSummary[] }>(source, 'plugins.list');
        this.slices = {
          ...this.slices,
          [source]: {
            plugins: Array.isArray(result.plugins) ? result.plugins : [],
            loading: false,
            loaded: true,
            error: null,
          },
        };
      } catch (error) {
        this.slices = {
          ...this.slices,
          [source]: {
            plugins: current?.plugins ?? [],
            loading: false,
            loaded: current?.loaded === true,
            error: (error as { code?: string } | undefined)?.code ?? 'INTERNAL',
          },
        };
      } finally {
        this.#inflight.delete(source);
      }
    })();
    this.#inflight.set(source, request);
    return request;
  }
}

export const sourcePlugins = new SourcePluginsState();
