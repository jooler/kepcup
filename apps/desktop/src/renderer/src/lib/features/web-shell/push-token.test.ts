import { describe, expect, it } from 'vitest';
import type { RemotePushTokenRegistration } from '@kepcup/shared';
import {
  getNativePushBridge,
  startPushTokenReporter,
  toRegistration,
  type NativePushBridge,
  type NativePushState,
} from './push-token';

/**
 * 原生壳推送桥（APNs）：桥探测 / 状态转 RPC 入参 / token 上报（连接时上报、
 * token 变化上报、同 token 去重、失败重试、只请求一次通知权限）。
 */

class FakeBridge implements NativePushBridge {
  state: NativePushState;
  permissionRequests = 0;
  private listeners = new Set<(state: NativePushState) => void>();

  constructor(initial: NativePushState = { token: null, environment: null }) {
    this.state = initial;
  }

  getState(): NativePushState {
    return { ...this.state };
  }

  subscribe(listener: (state: NativePushState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  requestPermission(): void {
    this.permissionRequests += 1;
  }

  push(next: NativePushState): void {
    this.state = { ...next };
    for (const listener of [...this.listeners]) listener(this.getState());
  }
}

async function flush(): Promise<void> {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
}

function makeReporter(
  bridge: FakeBridge,
  reportImpl?: (input: RemotePushTokenRegistration) => Promise<unknown>,
) {
  const connected = new Set<() => void>();
  const reported: RemotePushTokenRegistration[] = [];
  const report =
    reportImpl ??
    (async (input: RemotePushTokenRegistration) => {
      reported.push(input);
    });
  const stop = startPushTokenReporter({
    bridge,
    onConnected: (handler) => {
      connected.add(handler);
      return () => connected.delete(handler);
    },
    report,
  });
  return {
    stop,
    reported,
    emitConnected: () => {
      for (const handler of [...connected]) handler();
    },
  };
}

describe('getNativePushBridge', () => {
  it('无桥 / 形状不对时返回 null', () => {
    expect(getNativePushBridge({})).toBeNull();
    expect(getNativePushBridge({ __kepcupPushBridge: null })).toBeNull();
    expect(getNativePushBridge({ __kepcupPushBridge: { getState: () => ({}) } })).toBeNull();
  });

  it('合法桥（getState / subscribe / requestPermission）原样返回', () => {
    const bridge = {
      getState: () => ({ token: null, environment: null }),
      subscribe: () => () => {},
      requestPermission: () => {},
    };
    expect(getNativePushBridge({ __kepcupPushBridge: bridge })).toBe(bridge);
  });
});

describe('toRegistration', () => {
  it('token 缺失或环境不合法时不可上报', () => {
    expect(toRegistration({ token: null, environment: 'production' })).toBeNull();
    expect(toRegistration({ token: '', environment: 'production' })).toBeNull();
    expect(toRegistration({ token: 'a'.repeat(64), environment: null })).toBeNull();
  });

  it('合法状态转成 remote.registerPushToken 入参（platform 恒 ios）', () => {
    expect(toRegistration({ token: 'f'.repeat(64), environment: 'sandbox' })).toEqual({
      platform: 'ios',
      token: 'f'.repeat(64),
      environment: 'sandbox',
    });
  });
});

describe('startPushTokenReporter', () => {
  const TOKEN_A = 'a'.repeat(64);
  const TOKEN_B = 'b'.repeat(64);

  it('连接建立时请求一次通知权限，并把当前 token 上报给 anchor', async () => {
    const bridge = new FakeBridge({ token: TOKEN_A, environment: 'sandbox' });
    const rig = makeReporter(bridge);
    expect(rig.reported).toEqual([]);
    rig.emitConnected();
    await Promise.resolve();
    await Promise.resolve();
    expect(bridge.permissionRequests).toBe(1);
    expect(rig.reported).toEqual([{ platform: 'ios', token: TOKEN_A, environment: 'sandbox' }]);
    // 重复连接（重连）不再重复弹权限，同一 token 也不重复上报。
    rig.emitConnected();
    await Promise.resolve();
    expect(bridge.permissionRequests).toBe(1);
    expect(rig.reported).toHaveLength(1);
    rig.stop();
  });

  it('token 变化（原生拿到新 device token）时自动再上报，并去重', async () => {
    const bridge = new FakeBridge({ token: null, environment: null });
    const rig = makeReporter(bridge);
    rig.emitConnected();
    await Promise.resolve();
    expect(rig.reported).toEqual([]);

    bridge.push({ token: TOKEN_A, environment: 'production' });
    await Promise.resolve();
    await Promise.resolve();
    expect(rig.reported).toEqual([{ platform: 'ios', token: TOKEN_A, environment: 'production' }]);

    bridge.push({ token: TOKEN_A, environment: 'production' });
    await Promise.resolve();
    expect(rig.reported).toHaveLength(1);

    bridge.push({ token: TOKEN_B, environment: 'production' });
    await Promise.resolve();
    await Promise.resolve();
    expect(rig.reported.map((r) => r.token)).toEqual([TOKEN_A, TOKEN_B]);
    rig.stop();
  });

  it('上报失败不抛错：下一次触发可重试同一 token', async () => {
    const bridge = new FakeBridge({ token: TOKEN_A, environment: 'production' });
    let attempts = 0;
    const rig = makeReporter(bridge, async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('relay offline');
    });
    rig.emitConnected();
    await flush();
    expect(attempts).toBe(1);
    rig.emitConnected();
    await flush();
    expect(attempts).toBe(2);
    rig.stop();
  });

  it('停止后不再上报 / 不再请求权限', async () => {
    const bridge = new FakeBridge({ token: TOKEN_A, environment: 'production' });
    const rig = makeReporter(bridge);
    rig.stop();
    rig.emitConnected();
    bridge.push({ token: TOKEN_B, environment: 'production' });
    await Promise.resolve();
    expect(rig.reported).toEqual([]);
    expect(bridge.permissionRequests).toBe(0);
  });

  it('安装时已连接会立即冲一次（isConnected）', async () => {
    const bridge = new FakeBridge({ token: TOKEN_A, environment: 'production' });
    const reported: RemotePushTokenRegistration[] = [];
    const stop = startPushTokenReporter({
      bridge,
      onConnected: () => () => {},
      isConnected: () => true,
      report: async (input) => {
        reported.push(input);
      },
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(reported).toEqual([{ platform: 'ios', token: TOKEN_A, environment: 'production' }]);
    expect(bridge.permissionRequests).toBe(1);
    stop();
  });
});
