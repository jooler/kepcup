import { describe, expect, it, vi } from 'vitest';
import { createStartupPluginRefresh } from './startup-refresh';

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('createStartupPluginRefresh（启动后台插件目录刷新 / 更新检查）', () => {
  it('重复调用只触发一次刷新，且不等待刷新完成（后台执行）', async () => {
    const gate = deferred();
    const refresh = vi.fn(() => gate.promise);
    const run = createStartupPluginRefresh(refresh);

    run();
    run();
    run();
    expect(refresh).toHaveBeenCalledTimes(1);

    gate.resolve();
    await Promise.resolve();
    await Promise.resolve();
    run();
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('刷新失败（异步拒绝）只记日志，不抛出未处理拒绝', async () => {
    const log = vi.fn();
    const boom = new Error('offline');
    const run = createStartupPluginRefresh(() => Promise.reject(boom), log);
    run();
    await vi.waitFor(() => expect(log).toHaveBeenCalledTimes(1));
    expect(log).toHaveBeenCalledWith('[plugins] startup refresh failed', boom);
  });

  it('刷新同步抛错同样被兜住并记日志', async () => {
    const log = vi.fn();
    const boom = new Error('boom');
    const run = createStartupPluginRefresh(
      (() => {
        throw boom;
      }) as () => Promise<void>,
      log,
    );
    run();
    await vi.waitFor(() => expect(log).toHaveBeenCalledTimes(1));
    expect(log).toHaveBeenCalledWith('[plugins] startup refresh failed', boom);
  });
});
