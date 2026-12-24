import { describe, expect, it } from 'vitest';
import {
  createRemoteKeepAwake,
  remoteConnectionAlive,
  type PowerSaveBlockerApi,
} from './remote-keep-awake.js';

/**
 * 远程连接期间的休眠抑制（D96 常驻连接修订）：anchor 常驻但无人在线 / 无配对码
 * 时允许系统休眠（唤醒后由 power.resume 立即重连）；只有存在在线设备或 active
 * offer（配对码窗口 / 正在配对）且连接活着时才阻止空闲休眠。用假 blocker 断言
 * 接通 / 释放的幂等、翻转与异常兜底。
 */

function fakeBlocker(): PowerSaveBlockerApi & {
  started: number;
  stopped: number[];
  failStart: boolean;
} {
  let nextId = 0;
  return {
    started: 0,
    stopped: [],
    failStart: false,
    start(type) {
      if (this.failStart) throw new Error('not supported on this platform');
      this.started += 1;
      expect(type).toBe('prevent-app-suspension');
      return (nextId += 1);
    },
    stop(id) {
      this.stopped.push(id);
    },
  };
}

describe('remoteConnectionAlive（策略）', () => {
  it('有在线设备或 active offer 且连接活着才算需要阻止休眠', () => {
    // 有在线设备：connecting / online / error（退避重连中）都算连接活着。
    for (const anchor of ['connecting', 'online', 'error']) {
      expect(remoteConnectionAlive(true, anchor, 1, false), `online-device+${anchor}`).toBe(true);
      expect(remoteConnectionAlive(true, anchor, 0, true), `offer+${anchor}`).toBe(true);
    }
    // anchor 常驻但无在线设备、无 active offer：允许系统休眠。
    for (const anchor of ['connecting', 'online', 'error', 'idle', 'off']) {
      expect(remoteConnectionAlive(true, anchor, 0, false), `idle-device+${anchor}`).toBe(false);
    }
    // idle / off 本身没有连接可保，即使有人在线标记 / 码窗口也释放。
    for (const anchor of ['idle', 'off']) {
      expect(remoteConnectionAlive(true, anchor, 1, false), `inactive+${anchor}`).toBe(false);
      expect(remoteConnectionAlive(true, anchor, 0, true), `inactive-offer+${anchor}`).toBe(false);
    }
    // 开关关闭一律不算。
    for (const anchor of ['connecting', 'online', 'error', 'idle', 'off']) {
      expect(remoteConnectionAlive(false, anchor, 2, true), `disabled+${anchor}`).toBe(false);
    }
  });
});

describe('createRemoteKeepAwake', () => {
  it('在线设备 / 配对码窗口接通一次（幂等），清除后释放', () => {
    const blocker = fakeBlocker();
    const keepAwake = createRemoteKeepAwake(blocker);
    keepAwake.update(true, 'online', 0, false); // 常驻但无人在线：不阻止休眠
    expect(blocker.started).toBe(0);

    keepAwake.update(true, 'online', 1, false);
    expect(blocker.started).toBe(1);
    keepAwake.update(true, 'connecting', 1, false);
    keepAwake.update(true, 'error', 1, false);
    keepAwake.update(true, 'online', 1, false);
    expect(blocker.started).toBe(1); // 幂等：状态在活着态之间迁移不重复接通

    keepAwake.update(true, 'online', 0, false); // 最后一台设备离线：释放
    expect(blocker.stopped).toHaveLength(1);
    keepAwake.update(true, 'online', 0, false);
    expect(blocker.stopped).toHaveLength(1); // 幂等：释放态重复调用不再 stop

    keepAwake.update(true, 'online', 0, true); // active offer 窗口开启：重新接通
    expect(blocker.started).toBe(2);
    keepAwake.update(true, 'online', 0, false); // 配对码过期 / 被消费
    expect(blocker.stopped).toHaveLength(2);

    keepAwake.update(true, 'error', 0, true);
    expect(blocker.started).toBe(3); // 重连中也保持唤醒
    keepAwake.update(false, 'online', 1, true);
    expect(blocker.stopped).toHaveLength(3); // 开关关闭立即释放
  });

  it('start 抛错（平台不支持）不影响后续状态迁移', () => {
    const blocker = fakeBlocker();
    blocker.failStart = true;
    const keepAwake = createRemoteKeepAwake(blocker);
    keepAwake.update(true, 'online', 1, false);
    keepAwake.update(true, 'online', 0, false);
    blocker.failStart = false;
    keepAwake.update(true, 'online', 1, false);
    expect(blocker.started).toBe(1);
  });
});
