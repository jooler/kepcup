import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { flushSync, untrack } from 'svelte';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * 回归：右栏 BotMenu 的 `$effect` 直接调用 store `load()` 触发
 * `effect_update_depth_exceeded`（2026-12-29 控制台报错）。
 *
 * 根因：`memoryStore` / `skillsStore` / `sourcePlugins` 在按来源分区后，`load()`
 * 每次同步段都读 `this.slices[...]` 并整体替换 `this.slices = { ... }`，而 `slices`
 * 是 `$state`。`$effect` 里调用它时，读把 `slices` 注册成依赖、同步写又触发该
 * effect 重跑 → 无限循环（直到 Svelte 抛 effect_update_depth_exceeded）。
 *
 * 这里在真正的 Svelte 客户端响应式运行时（desktop-svelte 项目，无 DOM）里：
 * 1. 以组件里相同的方式在 `$effect` 中直接调 `load()`（不 untrack），确认只发一次
 *    请求、不会无限重跑（store 内已 untrack 自身簿记状态）；
 * 2. 确认入参（botId / source）变化时仍会重新加载；
 * 3. 确认已存在切片（loaded=false）时 `loaded` 守卫读也不进入 effect 依赖；
 * 4. 对 BotMenu / BotPluginsTeamView 源码做接线冒烟断言：effect 调用前用 untrack 包裹。
 */

const h = vi.hoisted(() => {
  const localCalls: Array<{ method: string; input: unknown }> = [];
  const teamCalls: Array<{ source: string; method: string; input: unknown }> = [];
  let localResponder: (method: string, input: unknown) => unknown = (method) => {
    if (method === 'memory.list') return { items: [] };
    if (method === 'skills.list') return { skills: [] };
    if (method === 'plugins.list') return { plugins: [] };
    return {};
  };
  return {
    localCalls,
    teamCalls,
    setLocalResponder(fn: (method: string, input: unknown) => unknown) {
      localResponder = fn;
    },
    resetLocalResponder() {
      localResponder = (method) => {
        if (method === 'memory.list') return { items: [] };
        if (method === 'skills.list') return { skills: [] };
        if (method === 'plugins.list') return { plugins: [] };
        return {};
      };
    },
    respondLocal(method: string, input: unknown) {
      return localResponder(method, input);
    },
  };
});

vi.mock('$lib/rpc/client.svelte', () => ({
  core: {
    coreStatus: null,
    call: async (method: string, input?: unknown) => {
      h.localCalls.push({ method, input });
      return h.respondLocal(method, input);
    },
    onEvent: () => () => undefined,
    onConnected: () => () => undefined,
  },
}));

vi.mock('$lib/rpc/connections.svelte', () => ({
  connections: {
    get: (source: string) => ({
      call: async (method: string, input?: unknown) => {
        h.teamCalls.push({ source, method, input });
        if (method === 'plugins.list') return { plugins: [] };
        return {};
      },
      onEvent: () => () => undefined,
      onConnected: () => () => undefined,
    }),
  },
}));

const { memoryStore } = await import('./memory.svelte');
const { skillsStore } = await import('./skills.svelte');
const { sourcePlugins } = await import('$lib/features/plugins/source-plugins.svelte');

const TEAM = 'team:h1' as const;
const TEAM2 = 'team:h2' as const;

const countLocal = (method: string): number =>
  h.localCalls.filter((entry) => entry.method === method).length;
const countTeam = (method: string): number =>
  h.teamCalls.filter((entry) => entry.method === method).length;

/** 让 effect 调度与异步 RPC 跑完；失控时（修复前调用数会暴涨到上限）提前结束。 */
async function settle(ms = 120): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end && h.localCalls.length + h.teamCalls.length < 200) {
    flushSync();
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

beforeEach(() => {
  h.localCalls.length = 0;
  h.teamCalls.length = 0;
  h.resetLocalResponder();
  memoryStore.slices = {};
  skillsStore.slices = {};
  sourcePlugins.slices = {};
});

describe('store.load 在 $effect 里直接调用（不 untrack）：只拉一次，不会无限重跑', () => {
  it('memoryStore.load(false)：BotMenu 的写法', async () => {
    let botId = $state('bot_1');
    let source = $state<'local' | typeof TEAM>('local');
    let stop: (() => void) | undefined;
    try {
      stop = $effect.root(() => {
        $effect(() => {
          const id = botId;
          const src = source;
          void memoryStore.load(id, false, src);
        });
      });
      await settle();
      expect(countLocal('memory.list')).toBe(1);
      expect(memoryStore.sliceOf('local', 'bot_1').loaded).toBe(true);

      // 入参变化仍是依赖：换 Bot 重新加载。
      botId = 'bot_2';
      await settle();
      expect(countLocal('memory.list')).toBe(2);
      expect(memoryStore.sliceOf('local', 'bot_2').loaded).toBe(true);

      // 换来源重新加载（团队来源走连接）。
      source = TEAM;
      await settle();
      expect(countTeam('memory.list')).toBe(1);
    } finally {
      stop?.();
    }
  });

  it('memoryStore.load(force=true)：MemoryTab 的写法即使已加载也重拉且不死循环', async () => {
    await memoryStore.load('bot_1', false, 'local');
    h.localCalls.length = 0;
    let stop: (() => void) | undefined;
    try {
      stop = $effect.root(() => {
        $effect(() => {
          void memoryStore.load('bot_1', true, 'local');
        });
      });
      await settle();
    } finally {
      stop?.();
    }
    expect(countLocal('memory.list')).toBe(1);
  });

  it('skillsStore.load(false / true) 与 start：只拉一次，不死循环', async () => {
    let stop: (() => void) | undefined;
    try {
      stop = $effect.root(() => {
        $effect(() => {
          skillsStore.start('local');
          void skillsStore.load('bot_1', false, 'local');
        });
      });
      await settle();
      expect(countLocal('skills.list')).toBe(1);
      expect(skillsStore.sliceOf('local', 'bot_1').loaded).toBe(true);
    } finally {
      stop?.();
    }

    // SkillsTab / BotSkillsCard 的 force 写法。
    h.localCalls.length = 0;
    let stopForce: (() => void) | undefined;
    try {
      stopForce = $effect.root(() => {
        $effect(() => {
          skillsStore.start('local');
          void skillsStore.load('bot_1', true, 'local');
        });
      });
      await settle();
    } finally {
      stopForce?.();
    }
    expect(countLocal('skills.list')).toBe(1);
  });

  it('sourcePlugins.load：BotMenu 团队来源 / BotPluginsTeamView 的写法', async () => {
    let source = $state<'local' | typeof TEAM | typeof TEAM2>(TEAM);
    let stop: (() => void) | undefined;
    try {
      stop = $effect.root(() => {
        $effect(() => {
          const target = source;
          sourcePlugins.start(target);
          void sourcePlugins.load(target);
        });
      });
      await settle();
      expect(countTeam('plugins.list')).toBe(1);
      expect(sourcePlugins.sliceOf(TEAM).loaded).toBe(true);

      source = TEAM2;
      await settle();
      expect(countTeam('plugins.list')).toBe(2);
      expect(sourcePlugins.sliceOf(TEAM2).loaded).toBe(true);
    } finally {
      stop?.();
    }
  });

  it('load 失败：effect 内只调用一次，不因错误态重试成循环', async () => {
    h.setLocalResponder(() => {
      throw Object.assign(new Error('boom'), { code: 'FORBIDDEN' });
    });
    let stop: (() => void) | undefined;
    try {
      stop = $effect.root(() => {
        $effect(() => {
          void memoryStore.load('bot_1', false, 'local').catch(() => undefined);
        });
      });
      await settle();
    } finally {
      stop?.();
    }
    expect(countLocal('memory.list')).toBe(1);
    expect(memoryStore.sliceOf('local', 'bot_1').loaded).toBe(false);
    expect(memoryStore.sliceOf('local', 'bot_1').error).toBe('FORBIDDEN');
  });
});

describe('切片已存在且 loaded=false：effect 内非 force 调用也不把守卫读注册成依赖', () => {
  it('memoryStore：只拉一次，`loaded` 守卫读不进入 effect 依赖', async () => {
    memoryStore.slices = {
      'local::bot_1': { botId: 'bot_1', items: [], loading: false, loaded: false },
    };
    const seeded = memoryStore.slices['local::bot_1']!;
    let runs = 0;
    let stop: (() => void) | undefined;
    try {
      stop = $effect.root(() => {
        $effect(() => {
          runs += 1;
          void memoryStore.load('bot_1', false, 'local');
        });
      });
      await settle();
      expect(countLocal('memory.list')).toBe(1);
      expect(memoryStore.sliceOf('local', 'bot_1').loaded).toBe(true);

      // 模拟切片对象被就地更新（$state 深层代理）：守卫读若被追踪，effect 会重跑。
      seeded.loaded = true;
      flushSync();
    } finally {
      stop?.();
    }
    expect(runs).toBe(1);
  });

  it('skillsStore：只拉一次，`loaded` 守卫读不进入 effect 依赖', async () => {
    skillsStore.slices = {
      'local::bot_1': { botId: 'bot_1', skills: [], loading: false, loaded: false },
    };
    const seeded = skillsStore.slices['local::bot_1']!;
    let runs = 0;
    let stop: (() => void) | undefined;
    try {
      stop = $effect.root(() => {
        $effect(() => {
          runs += 1;
          void skillsStore.load('bot_1', false, 'local');
        });
      });
      await settle();
      expect(countLocal('skills.list')).toBe(1);
      expect(skillsStore.sliceOf('local', 'bot_1').loaded).toBe(true);

      seeded.loaded = true;
      flushSync();
    } finally {
      stop?.();
    }
    expect(runs).toBe(1);
  });

  it('sourcePlugins：只拉一次，`loaded` 守卫读不进入 effect 依赖', async () => {
    sourcePlugins.slices = {
      [TEAM]: { plugins: [], loading: false, loaded: false, error: null },
    };
    const seeded = sourcePlugins.slices[TEAM]!;
    let runs = 0;
    let stop: (() => void) | undefined;
    try {
      stop = $effect.root(() => {
        $effect(() => {
          runs += 1;
          void sourcePlugins.load(TEAM);
        });
      });
      await settle();
      expect(countTeam('plugins.list')).toBe(1);
      expect(sourcePlugins.sliceOf(TEAM).loaded).toBe(true);

      seeded.loaded = true;
      flushSync();
    } finally {
      stop?.();
    }
    expect(runs).toBe(1);
  });
});

// 接线冒烟：以下仅对组件源码做字符串断言，确认 effect 调用点包在 untrack 里；
// 行为正确性由上面第一组用例（真实 Svelte 运行时 + mock RPC）兜底。
describe('接线冒烟：BotMenu / BotPluginsTeamView 的 effect 调用被 untrack 包裹', () => {
  const read = (relative: string): string =>
    readFileSync(resolve(process.cwd(), 'apps/desktop/src/renderer/src/lib', relative), 'utf8');

  it('BotMenu：sourcePlugins / plugins 与 memoryStore / skillsStore 的 effect 只在入参变化时触发', () => {
    const botMenu = read('features/right-panel/BotMenu.svelte');
    expect(botMenu).toContain("import { untrack } from 'svelte'");
    for (const call of [
      'sourcePlugins.load(target)',
      'plugins.load()',
      'memoryStore.load(id, false, src)',
      'skillsStore.load(id, false, src)',
    ]) {
      const index = botMenu.indexOf(call);
      expect(index, call).toBeGreaterThanOrEqual(0);
      const prefix = botMenu.slice(Math.max(0, index - 220), index);
      expect(prefix, `${call} 必须包在 untrack 里`).toContain('untrack(() =>');
    }
  });

  it('BotPluginsTeamView：sourcePlugins.load 包在 untrack 里', () => {
    const view = read('features/bot-panel/BotPluginsTeamView.svelte');
    const index = view.indexOf('sourcePlugins.load(target)');
    expect(index).toBeGreaterThanOrEqual(0);
    const prefix = view.slice(Math.max(0, index - 220), index);
    expect(prefix).toContain('untrack(() =>');
  });

  it('untrack 之外的入参读取仍被 effect 追踪（换 Bot / 来源会重新加载）', async () => {
    let botId = $state('bot_1');
    let stop: (() => void) | undefined;
    try {
      stop = $effect.root(() => {
        $effect(() => {
          const id = botId;
          untrack(() => {
            void memoryStore.load(id, false, 'local');
          });
        });
      });
      await settle();
      expect(countLocal('memory.list')).toBe(1);
      botId = 'bot_2';
      await settle();
    } finally {
      stop?.();
    }
    expect(countLocal('memory.list')).toBe(2);
    expect(memoryStore.sliceOf('local', 'bot_2').loaded).toBe(true);
  });
});
