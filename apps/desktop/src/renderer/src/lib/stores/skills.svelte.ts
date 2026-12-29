import type {
  SkillCandidate,
  SkillEntry,
  SkillHistoryEntry,
  SkillsImportOutput,
  SkillsMissingPayload,
} from '@kepcup/shared';
import { untrack } from 'svelte';
import { callSource, onSourceEvent } from '$lib/rpc/source-call';
import type { SourceId } from '$lib/rpc/connections.svelte';

/**
 * P08 right-panel state: the viewed bot's installed skills. Loads on demand
 * when the tab opens; `skills.changed` events refresh the loaded list live
 * (import approval / enable / disable / uninstall / authoring all publish it).
 *
 * 多来源（62.08 桌面融合）：按 `${source}::${botId}` 分区缓存，事件订阅按来源
 * 挂在对应连接上；`source` 缺省恒为 `'local'`（本机路径行为不变）。
 */

export interface SkillsSlice {
  botId: string | null;
  skills: SkillEntry[];
  loading: boolean;
  loaded: boolean;
}

function emptySlice(): SkillsSlice {
  return { botId: null, skills: [], loading: false, loaded: false };
}

function skillsKey(source: SourceId, botId: string): string {
  return `${source}::${botId}`;
}

class SkillsState {
  slices = $state<Record<string, SkillsSlice>>({});
  /**
   * 目录在应用外被删除的技能（core 的 skills.missing 事件），按名字去重的待
   * 确认队列；MissingSkillDialog 逐个弹出，「知道了」→ purge → 出队。
   */
  missing = $state<SkillsMissingPayload[]>([]);
  readonly #started = new Set<SourceId>();

  start(source: SourceId = 'local'): void {
    if (this.#started.has(source)) return;
    this.#started.add(source);
    if (source === 'local') {
      onSourceEvent(source, 'skills.missing', (payload) => {
        const data = payload as SkillsMissingPayload;
        console.warn('[skills] skill directory missing', data);
        if (!this.missing.some((item) => item.name === data.name)) {
          this.missing = [...this.missing, data];
        }
      });
    }
    onSourceEvent(source, 'skills.changed', (payload) => {
      const data = payload as { botId?: unknown };
      const botId = typeof data.botId === 'string' ? data.botId : '';
      // botId 为空串 = 公共技能变更（市场安装/全局启停）：该来源下所有已加载
      // 面板刷新；尚无已加载面板时不动（skills.list 要求具体 botId）。
      if (botId === '') {
        for (const [key, slice] of Object.entries(this.slices)) {
          if (!key.startsWith(`${source}::`) || slice.loaded !== true) continue;
          if (slice.botId !== null) void this.load(slice.botId, true, source);
        }
        return;
      }
      this.load(botId, true, source).catch(() => undefined);
    });
  }

  sliceOf(source: SourceId, botId: string): SkillsSlice {
    return this.slices[skillsKey(source, botId)] ?? emptySlice();
  }

  skillsOf(source: SourceId, botId: string): SkillEntry[] {
    return this.sliceOf(source, botId).skills;
  }

  loadingOf(source: SourceId, botId: string): boolean {
    return this.sliceOf(source, botId).loading;
  }

  async load(botId: string, force = false, source: SourceId = 'local'): Promise<void> {
    const key = skillsKey(source, botId);
    // 同 memoryStore.load：`slices` 的读写不进入调用方 effect 的依赖追踪，否则在
    // `$effect` 里直接 load 会读写同一份 state 无限重跑（effect_update_depth_exceeded）。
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
          skills: current?.skills ?? [],
          loading: true,
          loaded: current?.loaded === true,
        },
      };
    });
    try {
      const result = await callSource<{ skills: SkillEntry[] }>(source, 'skills.list', { botId });
      this.slices = {
        ...this.slices,
        [key]: { botId, skills: result.skills, loading: false, loaded: true },
      };
    } catch (error) {
      // 调用方都是 `void load()`（$effect / skills.changed 事件）：记录到控制台，
      // 不变成未处理的 rejection。
      console.error('[skills] list failed', { botId, source, error });
      this.slices = {
        ...this.slices,
        [key]: {
          botId,
          skills: current?.skills ?? [],
          loading: false,
          loaded: current?.loaded === true,
        },
      };
    }
  }

  async import(input: {
    botId: string;
    sourceUrl: string;
    ref?: string;
    subdirectory?: string;
  }): Promise<SkillsImportOutput> {
    // A $state Proxy must never cross postMessage: build a plain object.
    const result = (await callSource<SkillsImportOutput>('local', 'skills.import', {
      botId: input.botId,
      sourceUrl: input.sourceUrl,
      ...(input.ref !== undefined && input.ref.length > 0 ? { ref: input.ref } : {}),
      ...(input.subdirectory !== undefined && input.subdirectory.length > 0
        ? { subdirectory: input.subdirectory }
        : {}),
    })) as SkillsImportOutput;
    return result;
  }

  async setEnabled(
    botId: string,
    name: string,
    enabled: boolean,
    source: SourceId = 'local',
  ): Promise<void> {
    const result = await callSource<{ skills: SkillEntry[] }>(
      source,
      enabled ? 'skills.enable' : 'skills.disable',
      { botId, name },
    );
    this.#patch(botId, source, result.skills);
  }

  async uninstall(botId: string, name: string, source: SourceId = 'local'): Promise<void> {
    const result = await callSource<{ skills: SkillEntry[] }>(source, 'skills.uninstall', {
      botId,
      name,
    });
    this.#patch(botId, source, result.skills);
  }

  async history(
    botId: string,
    name: string,
    source: SourceId = 'local',
  ): Promise<SkillHistoryEntry[]> {
    const result = await callSource<{ history: SkillHistoryEntry[] }>(source, 'skills.history', {
      botId,
      name,
    });
    return result.history;
  }

  async rollback(
    botId: string,
    name: string,
    commitOid: string,
    source: SourceId = 'local',
  ): Promise<void> {
    const result = await callSource<{ skills: SkillEntry[] }>(source, 'skills.rollback', {
      botId,
      name,
      commitOid,
    });
    this.#patch(botId, source, result.skills);
  }

  async read(
    botId: string,
    name: string,
    source: SourceId = 'local',
  ): Promise<{ name: string; content: string; dirPath: string }> {
    return callSource<{ name: string; content: string; dirPath: string }>(source, 'skills.read', {
      botId,
      name,
    });
  }

  /** 「知道了」：清理该技能的 DB 记录并出队（失败则留在队列里可重试）。 */
  async acknowledgeMissing(name: string): Promise<number> {
    const result = (await callSource<{ purged: number }>('local', 'skills.purgeMissing', {
      name,
    })) as { purged: number };
    this.missing = this.missing.filter((item) => item.name !== name);
    return result.purged;
  }

  /** Re-sent import against a multi-skill repository (candidate pick). */
  candidatesOf(output: SkillsImportOutput): SkillCandidate[] {
    return output.status === 'candidates' ? output.candidates : [];
  }

  #patch(botId: string, source: SourceId, skills: SkillEntry[]): void {
    const key = skillsKey(source, botId);
    this.slices = {
      ...this.slices,
      [key]: { botId, skills, loading: false, loaded: true },
    };
  }
}

export const skillsStore = new SkillsState();
