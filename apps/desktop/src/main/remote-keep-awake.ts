/**
 * 远程遥控连接期间的休眠抑制（D96 §4.4 按需连接的配套，2026-12 修订）：
 * 桌面端在「远程遥控开启且存在已配对设备」时保持 anchor 常驻连中转；但常驻连接
 * 本身不等于用户正在使用——只有真正需要保持链路活跃时才阻止系统空闲休眠：
 *  - 有在线设备（`onlineDevices > 0`，手机正连着、可能随时发 RPC / 等响应）；
 *  - 或存在 active offer（未消费的配对码 / 正在配对）。
 * anchor 常驻但无在线设备、无 offer 时释放休眠权，系统照常休眠；唤醒后由
 * `power.resume` 触发 hub.resume() 立即重连（RelayClient 心跳超时也会自愈），
 * 手机再连回来无需人工干预。
 *
 * 状态驱动（platform.remoteState 推送 + core 就绪初值，见 index.ts 的两个
 * 汇合点）：anchor 还需处于 `connecting / online / error`（连接活着）——error 是
 * 退避重连中；`idle / off` 无法维持链路，直接释放。`prevent-app-suspension`：
 * 不点亮屏幕、只阻止空闲休眠与应用挂起（App Nap）；合盖 / 用户主动关机仍会
 * 断开，属系统能力边界。
 */

/** Electron powerSaveBlocker 的结构子集（保持本模块可在纯 Node 单测）。 */
export interface PowerSaveBlockerApi {
  start(type: 'prevent-app-suspension' | 'prevent-display-sleep'): number;
  stop(id: number): void;
}

/**
 * 是否需要阻止休眠：开关开、连接活着（connecting / online / error），且
 * 有手机在线或存在未消费的配对码窗口。
 */
export function remoteConnectionAlive(
  enabled: boolean,
  anchor: string,
  onlineDevices: number,
  hasActiveOffer: boolean,
): boolean {
  if (!enabled) return false;
  const connectionAlive = anchor === 'connecting' || anchor === 'online' || anchor === 'error';
  return connectionAlive && (onlineDevices > 0 || hasActiveOffer);
}

export interface RemoteKeepAwake {
  /** 按最新状态接通 / 释放休眠抑制（幂等，可随每次状态推送重复调用）。 */
  update(enabled: boolean, anchor: string, onlineDevices: number, hasActiveOffer: boolean): void;
}

export function createRemoteKeepAwake(blocker: PowerSaveBlockerApi): RemoteKeepAwake {
  let blockerId: number | null = null;
  return {
    update(enabled, anchor, onlineDevices, hasActiveOffer) {
      const need = remoteConnectionAlive(enabled, anchor, onlineDevices, hasActiveOffer);
      if (need && blockerId === null) {
        try {
          blockerId = blocker.start('prevent-app-suspension');
        } catch {
          // 平台不支持等：休眠抑制是尽力而为，不影响连接本身。
          blockerId = null;
        }
      } else if (!need && blockerId !== null) {
        try {
          blocker.stop(blockerId);
        } catch {
          // 已失效的 blocker id：释放意图已达成，忽略。
        }
        blockerId = null;
      }
    },
  };
}
