import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { EnvInstall, EnvRuntimeStatus, EnvSystemStatus } from '@kepcup/shared';

/**
 * environmentStore 的 runtimes 口径（「插件需要 node」根因修复）：`environment.list` /
 * `environment.recheck` 都带 `runtimes`（node / python / uv 的解析状态），重新检测后整行刷新；
 * 旧 core 的返回体没有这个字段时回落空数组，不沿用上一份快照。
 */

const calls: Array<{ method: string; params: unknown }> = [];
const handlers = new Map<string, (payload: unknown) => void>();
let listResponse: Record<string, unknown> = { installs: [], system: [] };
let recheckResponse: Record<string, unknown> = { installs: [], system: [] };

vi.mock('$lib/rpc/client.svelte', () => ({
  core: {
    onEvent: (event: string, handler: (payload: unknown) => void) => {
      handlers.set(event, handler);
      return () => undefined;
    },
    call: async (method: string, params?: unknown) => {
      calls.push({ method, params });
      if (method === 'environment.list') return listResponse;
      if (method === 'environment.recheck') return recheckResponse;
      throw new Error(`unexpected method ${method}`);
    },
  },
}));

const { environmentStore } = await import('./environment.svelte');

const nodeMissing: EnvRuntimeStatus = {
  item: 'node',
  available: false,
  detail: '未检测到运行时',
  path: '',
  version: null,
  source: null,
};

const nodeAvailable: EnvRuntimeStatus = {
  item: 'node',
  available: true,
  detail: '使用系统检测到的运行时',
  path: '/opt/homebrew/bin/node',
  version: 'v22.1.0',
  source: 'system',
};

const systemGit: EnvSystemStatus = {
  item: 'git',
  available: true,
  detail: 'git version 2.39.5',
};

describe('environmentStore runtimes', () => {
  beforeEach(() => {
    calls.length = 0;
    environmentStore.installs = [];
    environmentStore.system = [];
    environmentStore.runtimes = [];
    environmentStore.loaded = false;
  });

  it('refresh 填充 runtimes 并置 loaded', async () => {
    listResponse = { installs: [], system: [systemGit], runtimes: [nodeAvailable] };
    const result = await environmentStore.refresh();
    expect(calls.map((call) => call.method)).toEqual(['environment.list']);
    expect(environmentStore.runtimes).toEqual([nodeAvailable]);
    expect(environmentStore.system).toEqual([systemGit]);
    expect(environmentStore.loaded).toBe(true);
    expect(result.runtimes).toEqual([nodeAvailable]);
  });

  it('recheck 走 environment.recheck 并用重算后的 runtimes 刷新（未检测到 → 可用）', async () => {
    listResponse = { installs: [], system: [], runtimes: [nodeMissing] };
    await environmentStore.refresh();
    expect(environmentStore.runtimes).toEqual([nodeMissing]);

    recheckResponse = { installs: [], system: [], runtimes: [nodeAvailable] };
    await environmentStore.recheck();
    expect(calls.map((call) => call.method)).toEqual(['environment.list', 'environment.recheck']);
    expect(environmentStore.runtimes).toEqual([nodeAvailable]);
  });

  it('旧 core 不带 runtimes 字段：回落空数组，不沿用上一份快照', async () => {
    listResponse = { installs: [], system: [], runtimes: [nodeAvailable] };
    await environmentStore.refresh();
    expect(environmentStore.runtimes).toHaveLength(1);

    // 例如切到旧版本核心后的重检：返回体没有 runtimes。
    recheckResponse = { installs: [], system: [] };
    await environmentStore.recheck();
    expect(environmentStore.runtimes).toEqual([]);
  });

  it('environment.changed 事件只更新 installs / system，不清空 runtimes', async () => {
    environmentStore.start();
    listResponse = { installs: [], system: [], runtimes: [nodeAvailable] };
    await environmentStore.refresh();

    const install: EnvInstall = {
      id: 'env_1',
      item: 'python',
      version: '3.12.0',
      relPath: 'python/3.12.0',
      sizeBytes: 1024,
      status: 'installed',
      requestedBy: null,
      approvalId: null,
      installedAt: 1,
      lastUsedAt: null,
      binDirs: [],
      healthy: null,
    };
    handlers.get('environment.changed')?.({ installs: [install] });
    expect(environmentStore.installs).toEqual([install]);
    expect(environmentStore.runtimes).toEqual([nodeAvailable]);
  });
});
