import type { RelayPushEnvironment, RemotePushTokenRegistration } from '@kepcup/shared';

/**
 * 原生壳推送桥（iOS APNs，D96 远程遥控 / 官方中转）：
 *
 * 手机原生壳（apps/mobile/ios/App/App/SceneDelegate.swift 的 `kepcupPush` 桥）向
 * WKWebView 的所有页面注入 `window.__kepcupPushBridge`：
 *  - `getState()` 读当前状态 `{ token, environment }`；
 *  - `subscribe(listener)` 订阅 token 变化（拿到 / 刷新 device token 时回调）；
 *  - `requestPermission()` 请求系统通知授权并 registerForRemoteNotifications。
 *
 * 本模块把拿到的 APNs device token 经已建立的配对密文连接上报给 anchor
 * （`remote.registerPushToken`，anchor 落本地并按设备用官方中转发推送）：连接建立
 * （含断线重连）时上报、token 变化时上报、同一 token 不重复上报。只在原生壳内
 * （有桥）生效——桌面 Electron / 普通浏览器 PWA 零行为。
 */

export interface NativePushState {
  token: string | null;
  environment: RelayPushEnvironment | null;
}

export interface NativePushBridge {
  getState(): NativePushState;
  subscribe(listener: (state: NativePushState) => void): () => void;
  requestPermission(): void;
}

function isPushEnvironment(value: unknown): value is RelayPushEnvironment {
  return value === 'production' || value === 'sandbox';
}

/** 从原生壳注入的全局对象取桥；不在原生壳内（无桥 / 形状不对）返回 null。 */
export function getNativePushBridge(target?: unknown): NativePushBridge | null {
  const scope = (target ?? (typeof window === 'undefined' ? undefined : window)) as
    { __kepcupPushBridge?: unknown } | undefined;
  const raw = scope?.__kepcupPushBridge;
  if (raw === null || typeof raw !== 'object') return null;
  const candidate = raw as Partial<NativePushBridge>;
  if (
    typeof candidate.getState !== 'function' ||
    typeof candidate.subscribe !== 'function' ||
    typeof candidate.requestPermission !== 'function'
  ) {
    return null;
  }
  return candidate as NativePushBridge;
}

/** 桥状态 → RPC 入参（token 缺失 / 环境不合法时不可上报）。 */
export function toRegistration(state: NativePushState): RemotePushTokenRegistration | null {
  if (state.token === null || state.token.length === 0) return null;
  if (!isPushEnvironment(state.environment)) return null;
  return { platform: 'ios', token: state.token, environment: state.environment };
}

export interface PushTokenReporterDeps {
  bridge: NativePushBridge;
  /** 连接建立（含重连）回调注册（core.onConnected）。 */
  onConnected: (handler: () => void) => () => void;
  /** 当前是否已连接（安装时可能早已连上，需立即冲一次）。 */
  isConnected?: () => boolean;
  /** 上报到 anchor（core.call('remote.registerPushToken', input)）。 */
  report: (registration: RemotePushTokenRegistration) => Promise<unknown>;
}

/**
 * 启动 token 上报：连接建立时请求一次通知权限 + 上报当前 token；token 变化时
 * 上报。返回停止函数。上报失败只吞掉（下次连接 / 下一次 token 变化再试），
 * 绝不影响页面主流程。
 */
export function startPushTokenReporter(deps: PushTokenReporterDeps): () => void {
  let stopped = false;
  let permissionRequested = false;
  /** 已成功上报的 `environment:token`（去重；失败清空以便重试）。 */
  let reported: string | null = null;
  let inFlight: string | null = null;

  const sync = (): void => {
    if (stopped) return;
    const registration = toRegistration(deps.bridge.getState());
    if (registration === null) return;
    const key = `${registration.environment}:${registration.token}`;
    if (key === reported || key === inFlight) return;
    inFlight = key;
    void deps
      .report(registration)
      .then(() => {
        if (stopped) return;
        reported = key;
      })
      .catch(() => {
        // 连接可能刚好断开：交由下一次 onConnected / token 变化重试。
      })
      .finally(() => {
        if (inFlight === key) inFlight = null;
      });
  };

  const requestPermissionOnce = (): void => {
    if (permissionRequested) return;
    permissionRequested = true;
    try {
      deps.bridge.requestPermission();
    } catch {
      // 原生桥异常（旧壳版本）：忽略，不影响页面。
    }
  };

  const onConnected = (): void => {
    requestPermissionOnce();
    sync();
  };

  const offConnected = deps.onConnected(onConnected);
  const offBridge = deps.bridge.subscribe(() => {
    sync();
  });
  if (deps.isConnected?.() === true) onConnected();

  return () => {
    stopped = true;
    offConnected();
    offBridge();
  };
}
