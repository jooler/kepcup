import { describe, expect, it } from 'vitest';
import { RuntimeRecheck } from './runtime-recheck.svelte';

/** 插件安装弹框「重新检测」按钮的状态机：重检（environment.recheck）→ 刷新（重新检视）。 */

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe('RuntimeRecheck', () => {
  it('先 environment.recheck 再刷新，期间 busy，结束后复位', async () => {
    const order: string[] = [];
    const gate = deferred<void>();
    const controller = new RuntimeRecheck({
      recheck: async () => {
        order.push('recheck');
        await gate.promise;
      },
      refresh: async () => {
        order.push('refresh');
      },
    });
    expect(controller.busy).toBe(false);
    const pending = controller.run();
    expect(controller.busy).toBe(true);
    expect(order).toEqual(['recheck']);
    gate.resolve();
    await expect(pending).resolves.toEqual({ rechecked: true, refreshed: true });
    expect(order).toEqual(['recheck', 'refresh']);
    expect(controller.busy).toBe(false);
  });

  it('进行中重复点击被忽略（不发起第二次重检 / 刷新）', async () => {
    const gate = deferred<void>();
    let rechecks = 0;
    let refreshes = 0;
    const controller = new RuntimeRecheck({
      recheck: async () => {
        rechecks += 1;
        await gate.promise;
      },
      refresh: async () => {
        refreshes += 1;
      },
    });
    const first = controller.run();
    await expect(controller.run()).resolves.toBeNull();
    gate.resolve();
    await first;
    expect(rechecks).toBe(1);
    expect(refreshes).toBe(1);
    // 空闲后可以再次检测。
    await expect(controller.run()).resolves.toEqual({ rechecked: true, refreshed: true });
    expect(rechecks).toBe(2);
    expect(refreshes).toBe(2);
  });

  it('重检失败仍然刷新（旧 core / 环境数据异常时不至于卡住），并标 rechecked:false', async () => {
    const order: string[] = [];
    const controller = new RuntimeRecheck({
      recheck: async () => {
        order.push('recheck');
        throw new Error('boom');
      },
      refresh: async () => {
        order.push('refresh');
      },
    });
    await expect(controller.run()).resolves.toEqual({ rechecked: false, refreshed: true });
    expect(order).toEqual(['recheck', 'refresh']);
    expect(controller.busy).toBe(false);
  });

  it('刷新返回 false（组件把检视失败吞进错误状态）时标 refreshed:false', async () => {
    const controller = new RuntimeRecheck({
      recheck: async () => undefined,
      refresh: async () => false,
    });
    await expect(controller.run()).resolves.toEqual({ rechecked: true, refreshed: false });
    expect(controller.busy).toBe(false);
  });

  it('刷新返回 true / void 都视为刷新成功', async () => {
    const ok = new RuntimeRecheck({ recheck: async () => undefined, refresh: async () => true });
    await expect(ok.run()).resolves.toEqual({ rechecked: true, refreshed: true });
    const legacy = new RuntimeRecheck({ recheck: async () => undefined, refresh: async () => {} });
    await expect(legacy.run()).resolves.toEqual({ rechecked: true, refreshed: true });
  });

  it('刷新（重新检视）失败时标 refreshed:false 且 busy 复位', async () => {
    let rechecks = 0;
    const controller = new RuntimeRecheck({
      recheck: async () => {
        rechecks += 1;
      },
      refresh: async () => {
        throw new Error('inspect failed');
      },
    });
    await expect(controller.run()).resolves.toEqual({ rechecked: true, refreshed: false });
    expect(rechecks).toBe(1);
    expect(controller.busy).toBe(false);
  });
});
