import type { PlatformInfo } from '$lib/shim';
import type {
  PowerHostActionResult,
  PowerHostStatus,
  SensorKind,
  SensorPermissionStatus,
} from '@kepcup/shared';

/**
 * `window.kepcup` 的 web 垫片（D96 WP5，web-main.ts 在动态 import ./main.ts 之前
 * 安装——静态 import 会被提升，垫片必须先于任何 renderer 模块执行）。
 *
 * 原则：全 API 降级实现，绝不让调用点抛错——
 *  - 桌面专属能力（文件对话框 / 打开外部 / 通知 / 更新 / 自启）返回
 *    空值或 no-op resolve，对应 UI 入口在 web 端点按 capabilities 置灰（endpoint.ts）；
 *  - 传感器权限（2026-11-22 反馈修正）：不再写死 unknown 桩——走浏览器标准
 *    权限面（Permissions API，不支持时回退 enumerateDevices 的 label 探测），
 *    授权经 getUserMedia 拉起浏览器站点权限弹框。前提是安全上下文
 *    （HTTPS 域名部署或 localhost）：非安全上下文浏览器根本不暴露
 *    navigator.mediaDevices，硬件能力整体不可用，权限恒 unknown。
 *  - 事件监听（on*）注册即返回解绑函数，web 里没有主进程推送；
 *  - `isWeb: true` 是端点形态的唯一定位标记；`portNonce` / `windowMaterial` /
 *    `isE2e` 给垫值（port 握手、亚克力判断与界面测试缝在 web 里都不会发生）。
 */

function webPowerUnavailable(): PowerHostActionResult {
  const status = {
    platform: 'web',
    backend: null,
    supported: false,
    available: false,
    installSupported: false,
    helperBundled: false,
    helperInstalled: false,
    helperRunning: false,
    helperVersion: null,
    allowedUid: 0,
    socketPath: '',
    pending: null,
    error: null,
  };
  return {
    ok: false,
    status,
    error: {
      code: 'POWER_UNSUPPORTED',
      message: '此功能需要在 KepCup 桌面客户端（macOS / Windows / Linux）使用',
    },
  };
}

/** Permissions API 的媒体权限名（Safari 旧版不支持 → 走 label 探测回退）。 */
const SENSOR_PERMISSION_NAMES: Record<SensorKind, 'microphone' | 'camera'> = {
  microphone: 'microphone',
  camera: 'camera',
};

function mediaDevices(): MediaDevices | undefined {
  return globalThis.navigator?.mediaDevices;
}

/** 浏览器权限态 → 传感器三态（'prompt' 即未询问过）。 */
function mapPermissionState(state: PermissionStatus['state']): SensorPermissionStatus {
  if (state === 'granted') return 'granted';
  if (state === 'denied') return 'denied';
  return 'not-determined';
}

/**
 * 无 Permissions API 时的回退：enumerateDevices 的 label 只有授权后才非空
 * （浏览器隐私基线）。没有任何设备时按未询问处理（保持授权按钮可见）。
 */
async function probeByDeviceLabels(kind: SensorKind): Promise<SensorPermissionStatus> {
  const deviceKind = kind === 'microphone' ? 'audioinput' : 'videoinput';
  try {
    const devices = (await mediaDevices()?.enumerateDevices()) ?? [];
    return devices.some((device) => device.kind === deviceKind && device.label.length > 0)
      ? 'granted'
      : 'not-determined';
  } catch {
    return 'not-determined';
  }
}

async function sensorPermissionStatus(kind: SensorKind): Promise<SensorPermissionStatus> {
  // 非安全上下文（局域网 http://IP 直连）：浏览器不暴露 mediaDevices，硬件
  // 整体不可用——不给出会误导的「去授权」按钮，恒 unknown。
  if (!globalThis.isSecureContext || mediaDevices() === undefined) return 'unknown';
  try {
    const status = await navigator.permissions.query({
      name: SENSOR_PERMISSION_NAMES[kind],
    });
    return mapPermissionState(status.state);
  } catch {
    return probeByDeviceLabels(kind);
  }
}

/** 授权请求：getUserMedia 真开一帧（浏览器在此弹站点权限框），轨道即取即停。 */
async function sensorPermissionRequest(kind: SensorKind): Promise<boolean> {
  const md = mediaDevices();
  if (md === undefined) return false;
  try {
    const stream = await md.getUserMedia(kind === 'microphone' ? { audio: true } : { video: true });
    for (const track of stream.getTracks()) track.stop();
    return true;
  } catch {
    return false;
  }
}

export function installWebShim(version: string): void {
  const noop = (): Promise<void> => Promise.resolve();
  const unbind = (): (() => void) => () => {};
  const platformInfo: PlatformInfo = {
    version,
    platform: 'web',
    arch: 'wasm',
    electronVersion: '-',
    nodeVersion: '-',
    // web 端点没有商店渠道；应用内更新入口原本就按 capabilities 置灰
    // （endpoint.ts），这里不改变其行为。
    updateChannel: null,
    // 首启引导对 web 端点开放：服务端的 web 客户端就是主
    // 客户端，向导负责模型供应商引导与管家 Bot 创建（butler.ensure），否则新装
    // 服务端永远没有向导也没有管家。门控仍由 settings.onboarding.completed 决定
    // ——D96 手机遥控桌面时桌面已完成引导，web 端不会重复出现。向导里的桌面
    // 系统权限步骤（自启 / 测试通知）在本垫片降级 no-op，沙箱探测走 RPC 在
    // 服务端环境执行、如实展示。
    onboardingVisible: true,
  };
  window.kepcup = {
    // 非安全上下文（局域网 http://IP 直连服务端）没有 crypto.randomUUID——
    // 在这里裸调会让整个 web 启动炸掉。portNonce 在 web 里只是垫值（port 握手
    // 不会发生），时间+随机兜底足够（与 sidebar-sections 的 newSectionId 同型）。
    portNonce:
      globalThis.crypto?.randomUUID?.() ??
      `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`,
    isWeb: true,
    windowMaterial: 'opaque',
    osPlatform: 'web',
    // web 端点没有 e2e seam（界面测试缝只对 Playwright 启动的 Electron 生效）。
    isE2e: false,
    platform: {
      info: () => Promise.resolve(platformInfo),
      selectDirectory: (_options?: { message?: string }) => Promise.resolve(null),
      selectFile: () => Promise.resolve(null),
      saveFile: () => Promise.resolve(null),
      selectLocalPath: () => Promise.resolve(null),
    },
    setNativeThemeSource: noop,
    showBotBrowser: noop,
    // 组件「在新窗口打开」（widget-window.md）：桌面 Electron 能力，web 端点 no-op
    // ——viewer 按钮按 opened=false 提示失败，不出第二个「窗口」。
    openWidgetWindow: () => Promise.resolve({ opened: false }),
    onWidgetWindowPayload: () => unbind,
    // 独立对话窗口是桌面 Electron 能力：web 端点 no-op（不出第二个窗口）。
    openBotChatWindow: () => Promise.resolve({ opened: false }),
    openMainSettings: () => Promise.resolve({ ok: false }),
    onOpenSettings: () => unbind,
    closeBotBrowser: noop,
    getBotBrowserPages: () => Promise.resolve([]),
    onBotBrowserPagesChanged: () => unbind,
    onCoreProcessState: () => unbind,
    onNavigateConversation: () => unbind,
    onOpenRemotePairing: () => unbind,
    openLogsDir: noop,
    openPath: noop,
    showItemInFolder: noop,
    resolveAttachmentPath: () => Promise.resolve(null),
    // 文件卡「打开方式」：桌面上才有的本机应用枚举 / 启动（web 端点 UI 按
    // capabilities 置灰，这里返回空列表 / no-op 保证调用点不抛错）。
    listFileApps: () => Promise.resolve([]),
    openWithApp: noop,
    openWithPicker: noop,
    // 桌面 HTML 预览的外链桥接（v0.2.1 FileViewer WebApp 档）：web 端点 no-op——
    // FileViewer 的 HTML 档只在桌面宿主存在，web 里不会走到。
    openExternal: noop,
    sendTestNotification: noop,
    // Composer「+ → 截图」是桌面宿主能力（desktopCapturer + 全屏 overlay 窗口）：
    // web 端点直接返回 unsupported，由渲染层 toast 提示（入口本身也随附件能力置灰）。
    captureScreenshot: () =>
      Promise.resolve({
        ok: false,
        canceled: false,
        errorCode: 'unsupported',
        message: 'desktop-only',
      }),
    screenshotOverlayInit: () => Promise.resolve(null),
    onScreenshotOverlayBegin: () => unbind,
    onScreenshotOverlayEnd: () => unbind,
    screenshotOverlayReady: noop,
    screenshotOverlayWindows: () => Promise.resolve([]),
    screenshotOverlaySave: () =>
      Promise.resolve({ ok: false as const, canceled: false as const, error: 'desktop-only' }),
    screenshotOverlayPin: () => Promise.resolve({ ok: false as const, error: 'desktop-only' }),
    screenshotOverlayDone: () => {},
    screenshotPinInit: () => Promise.resolve(null),
    screenshotPinClose: () => Promise.resolve(),
    screenshotPinReady: noop,
    // 传感器权限（web 桥）：浏览器标准权限面 + getUserMedia 探测（见顶部注释）。
    sensorPermissionStatus: (kind) => sensorPermissionStatus(kind),
    sensorPermissionRequest: (kind) => sensorPermissionRequest(kind),
    // 浏览器站点权限没有可深链的系统设置页：交给浏览器自身站点权限入口（no-op）。
    sensorOpenSettings: noop,
    onAutostartResult: () => unbind,
    // D105 / P-B2 计算机操控（docs/design/52 §6）：CuaDriver 与被操控的桌面都在本机——
    // 远程端点一律 desktop-only 拒绝（endpointCapabilityIdSchema 'computer-use'）。
    computerStop: () => Promise.resolve({ stopped: false }),
    computerPermissionStatus: () =>
      Promise.resolve({
        accessibility: 'unknown',
        screenRecording: 'unknown',
        directCapture: 'unknown',
      }),
    computerPermissionProbeCapture: () =>
      Promise.resolve({
        status: { accessibility: 'unknown', screenRecording: 'unknown', directCapture: 'unknown' },
        reason: null,
      }),
    computerPermissionOpen: noop,
    computerCapabilitiesStatus: () =>
      Promise.resolve({ available: false, error: null, checkedAt: 0 }),
    // 电源控制（docs/design/70-macos-power-helper.md）：仅桌面端具备（执行器在本机）。
    powerStatus: (): Promise<PowerHostStatus> =>
      Promise.resolve({
        platform: 'web',
        backend: null,
        supported: false,
        available: false,
        installSupported: false,
        helperBundled: false,
        helperInstalled: false,
        helperRunning: false,
        helperVersion: null,
        allowedUid: 0,
        socketPath: '',
        pending: null,
        error: null,
      }),
    powerInstall: () => Promise.resolve(webPowerUnavailable()),
    powerUninstall: () => Promise.resolve(webPowerUnavailable()),
    powerCancel: () => Promise.resolve(webPowerUnavailable()),
    updateStatus: () => Promise.resolve(null),
    installUpdateNow: () => Promise.resolve({ ok: false, message: 'desktop-only' }),
    checkForUpdate: () => Promise.resolve({ ok: false, message: 'desktop-only' }),
    keepWaitingOnUpdate: noop,
    cancelUpdateDownload: noop,
    downloadSkippedUpdate: () => Promise.resolve({ ok: false, message: 'desktop-only' }),
    onUpdateStatus: () => unbind,
  };
}
