import { isAbsolute, join, resolve } from 'node:path';
import { mkdirSync, statSync } from 'node:fs';
import { readFile as fsReadFile, stat } from 'node:fs/promises';
import { homedir, hostname, release } from 'node:os';
import {
  app,
  dialog,
  ipcMain,
  MessageChannelMain,
  Notification,
  nativeImage,
  nativeTheme,
  powerMonitor,
  powerSaveBlocker,
  safeStorage,
  session,
  shell,
  systemPreferences,
  type BrowserWindow,
  type MessagePortMain,
} from 'electron';
import {
  CORE_SHUTDOWN_TIMEOUT_MS,
  externalUpdateChannelSchema,
  type UpdateStatusPayload,
} from '@kepcup/shared';
import { ConnectClient } from '@kepcup/shared/connect';
import {
  ChatIpcHost,
  SafeStorageChatKeyStore,
  createChatApiFromConnectClient,
  withRetryOnUnauthorized,
  type ChatApi,
} from '@kepcup/chat-store';
import { APP_ID, APP_NAME, appIconPath } from './app-brand';
import { resolveAttachmentPath, kepcupHome } from './attachment-path';
import { BrowserHost, sessionDataRoot } from './browser-host';
import { RealBrowserHost } from './real-browser-host';
import { RenderBridge } from './render-bridge';
import { browserMethodSpecs } from './browser-methods';
import { realBrowserMethodSpecs } from './real-browser-methods';
import { shellMethodSpecs } from './shell-methods';
import { WidgetPreviewHost } from './widget-preview';
import { widgetPreviewMethodSpecs } from './widget-preview-methods';
import { createComputerHost, type ComputerHost } from './computer-host';
import { computerMethodSpecs } from './computer-methods';
import { powerControlMethodSpecs } from './power-methods';
import { teamDirectoryMethodSpecs } from './team-directory-methods';
import { createPowerHost, type PowerHost } from './power/power-host';
import { markHostShuttingDown } from './computer/host-shutdown-state';
import {
  guardAllAppFrames,
  installAppsUiProtocol,
  openExternalRateLimiter,
  registerAppsUiScheme,
} from './apps-ui';
import { installFileAppProtocol, watchFileAppFrameScripts } from './file-apps';
import { installChatMediaProtocol } from './chat-media';
import { isOpenablePreviewLinkUrl } from './apps-ui-policy';
import {
  isAbsoluteFilePath,
  isAppBundlePath,
  listFileApps,
  MacAppIconCache,
  openFileWithApp,
  openWithPicker,
  OpenWithAllowlist,
} from './open-with';
import { CoreHost, type CoreProcessState } from './core-host';
import { createMainWindow } from './window';
import { resolveRemoteMode, type RemoteModeTarget } from './remote-mode';
import { TeamServers, writeTeamServersState } from './team-servers';
import {
  ConnectAccount,
  inferConnectRegion,
  mapConnectDevicePlatform,
  removeConnectAccountState,
  writeConnectAccountState,
} from './connect-account';
import { ConnectRealtime } from './connect-realtime';
import { ConnectPluginMarket } from './connect-plugin-market';
import { createReadmeMediaDownloader } from './readme-media-download';
import { ReadmeMediaTransferService } from './readme-media-transfer';
import { TeamCacheService } from './team-cache/service';
import { openTeamSocket } from './team-bridge';
import { installProductionAppMenu } from './devtools';
import { WidgetWindowHost } from './widget-window';
import { ScreenshotHost } from './screenshot-host';
import { createWidgetWindow } from './widget-window-electron';
import {
  BotChatWindowHost,
  parseOpenMainSettingsInput,
  type OpenMainSettingsRequest,
} from './bot-chat-window';
import { createBotChatWindow } from './bot-chat-window-electron';
import { createTray } from './tray';
import { applyLoginItem } from './login-item';
import { createRemoteKeepAwake } from './remote-keep-awake';
import { isPermissionAllowed } from './app-permissions';
import {
  parseSensorKind,
  sensorPermissionRequest,
  sensorPermissionStatus,
  sensorSettingsUrl,
} from './sensor-permission';
import { wireUpdater } from './updater';
import { externalUpdateChannel, type ExternalUpdateChannel } from './update-channel';
import { createFileUpdateSourceStore } from './update-sources';
import { createFileUpdateSkipStore } from './update-skip';
import { ShareIntakeCoordinator, type ShareIntakeOutcome } from './share-intake/coordinator';
import { shareGroupDir } from './share-intake/app-group';

/**
 * Detect the channel that owns updates. Production detection is
 * `process.windowsStore` / `process.mas` / Flatpak / Snap (`externalUpdateChannel`).
 * `KEPCUP_UPDATE_CHANNEL` is a dev/e2e-only seam (dead code in packaged
 * builds): it lets the UI be exercised without a real Store install. The value
 * is snapshotted once per run in `bootstrap()`.
 */
function currentExternalUpdateChannel(): ExternalUpdateChannel | null {
  const detected = externalUpdateChannel();
  if (detected !== null) return detected;
  if (!__KEPCUP_TEST_HOOKS__) return null;
  const parsed = externalUpdateChannelSchema.safeParse(process.env.KEPCUP_UPDATE_CHANNEL);
  return parsed.success ? parsed.data : null;
}

let window: BrowserWindow | null = null;
let quitting = false;
let coreHost: CoreHost | null = null;
let browserHost: BrowserHost | null = null;
/** 真实浏览器可选驱动（docs/design/69）：本地 loopback relay + 扩展控制。 */
let realBrowserHost: RealBrowserHost | null = null;
/** Local plugin render bridge: hidden BrowserWindow + loopback PNG endpoint. */
let renderBridge: RenderBridge | null = null;
/** D87 P3b: hidden S2 preview window for widget drafts (never the app's main window). */
let widgetPreviewHost: WidgetPreviewHost | null = null;
/** 组件「在新窗口打开」（widget-window.md）：独立 Electron 窗口注册表。 */
let widgetWindows: WidgetWindowHost | null = null;
/** Composer「+ → 截图」：截屏 + 全屏框选 overlay 的宿主。 */
let screenshotHost: ScreenshotHost | null = null;
/** 主窗口首屏就绪后的空闲预热定时器（截图 overlay / 抓屏子系统常驻预热）。 */
let screenshotPrewarmTimer: ReturnType<typeof setTimeout> | null = null;

function scheduleScreenshotPrewarm(): void {
  if (screenshotPrewarmTimer !== null) return;
  screenshotPrewarmTimer = setTimeout(() => {
    screenshotPrewarmTimer = null;
    void screenshotHost?.prewarm().catch(() => undefined);
  }, 1500);
  screenshotPrewarmTimer.unref?.();
}
/** 左栏 Bot 双击摘出的独立对话窗口（按 botId 去重）。 */
let botChatWindows: BotChatWindowHost | null = null;
/** D105 / P-B2: computer-use orchestration host (CuaDriver daemon / sidecar lifecycle). */
let computerHost: ComputerHost | null = null;
/** 电源控制（docs/design/70-macos-power-helper.md）：IPC/设置页 + 端口 B 共用的宿主。 */
let powerHost: PowerHost | null = null;
let tray: ReturnType<typeof createTray> | null = null;
/** Tracked to honour "no notifications while the window is in the foreground". */
let windowFocused = true;
let unattendedActive = false;
/** D96: 托盘可见的远程遥控快照（platform.remoteState 推送 + 就绪时拉一次初值）。 */
const trayRemote: {
  enabled: boolean;
  anchor: 'off' | 'idle' | 'connecting' | 'online' | 'error';
  onlineDevices: number;
  hasActiveOffer: boolean;
} = {
  enabled: false,
  anchor: 'off',
  onlineDevices: 0,
  hasActiveOffer: false,
};
/** 有在线设备 / active offer 时阻止系统空闲休眠（见 remote-keep-awake.ts）。 */
const remoteKeepAwake = createRemoteKeepAwake(powerSaveBlocker);
/** trayRemote 的唯一写入口：托盘文案与休眠抑制都从这里跟随最新状态。 */
function applyTrayRemote(): void {
  tray?.setRemote({ ...trayRemote });
  remoteKeepAwake.update(
    trayRemote.enabled,
    trayRemote.anchor,
    trayRemote.onlineDevices,
    trayRemote.hasActiveOffer,
  );
}
/** Latest update-gate snapshot for late-loading renderer windows (P13-B UI). */
let lastUpdateStatus: UpdateStatusPayload = { phase: 'idle' };
/** D94: 分享协调器（App Group inbox → core inbox → share.consume）。 */
let shareCoordinator: ShareIntakeCoordinator | null = null;
/**
 * T7 融合视图：团队服务器凭据与 WS 桥（team-servers.ts / team-bridge.ts）。懒装配
 * 在 bootstrap 里——未配置团队服务器时零副作用（无文件 / 无连接 / 无事件）。
 */
let teamServersHost: TeamServers | null = null;
/**
 * T8 客户端本地缓存（platform.teamCache.*，team-cache/service.ts）：分区整库加密
 * 的只读镜像。构造零副作用——分区目录只在同步引擎首次 open 时创建（未配置团队
 * 服务器 = 无目录，休眠铁律）。
 */
let teamCacheHost: TeamCacheService | null = null;
/**
 * 阶段 2 步骤 6（IM 本地聊天仓储）：platform:chat.* IPC 宿主。每账号独立加密
 * SQLite（`<userData>/kepcup-chat/<userId>/`）与附件目录；库密钥经 safeStorage
 * 加密落 `<userData>/kepcup-chat-keys/`。构造零副作用，打开账号库时才建目录。
 */
let chatIpcHost: ChatIpcHost | null = null;
/** 阶段 2 步骤 7：Connect IM 实时提示连接（主进程独占令牌与 WebSocket）。 */
let connectRealtime: ConnectRealtime | null = null;
/** 冷启动时先到的 `kepcup://` URL：core 就绪后再消费。 */
const pendingShareUrls: string[] = [];
/**
 * 本次启动是分享唤起（URL 在 core ready 之前到达）：core 首次 ready 时
 * 不弹主窗口（静默导入）；失败 / 锁定等异常状态照常弹。
 */
let shareWakeLaunch = false;
/** core 已完成首次 ready：此前的 `kepcup://` URL 都必须排队等 drain。 */
let coreReady = false;

/**
 * 远程模式：`KEPCUP_REMOTE_URL` 指向一个远端服务端时，本次
 * 启动不建本地 core，主窗口直接加载服务端托管的 web 构建——渲染层由 web 垫片打上
 * `isWeb`，RPC 走服务端 WebSocket，与浏览器客户端同一条路径。配置非法直接退出：
 * 静默回落到本地模式会让用户在不知情的情况下写另一份数据。
 */
const remoteMode: RemoteModeTarget | null = (() => {
  try {
    return resolveRemoteMode(process.env);
  } catch (error) {
    dialog.showErrorBox(
      'KepCup 远程模式配置错误',
      error instanceof Error ? error.message : String(error),
    );
    app.exit(1);
    return null;
  }
})();

const isQuitting = () => quitting;

/**
 * 退出前的统一收尾（普通退出与「重启并应用更新」共用）：先立 quitting
 * 标志，主窗口的 close 处理才不会把关闭拦成隐藏；随后停 core 重启、关掉
 * 浏览器页面与组件预览窗口，避免它们在退出途中重新收养页面 / 建隐藏窗口。
 */
function beginQuit(): void {
  quitting = true;
  coreHost?.markQuitting();
  // Pages (and their viewer windows) go first on every quit path, not just
  // the tray's: a viewer closing mid-quit must not re-adopt its page into a
  // freshly created hidden host window (that window would keep the app alive).
  browserHost?.closeAll();
  void realBrowserHost?.shutdown().catch(() => {});
  void renderBridge?.close().catch(() => {});
  renderBridge = null;
  widgetPreviewHost?.dispose();
  // 截图框选 overlay：退出即关闭（在途 capture 以取消收口）。
  if (screenshotPrewarmTimer !== null) {
    clearTimeout(screenshotPrewarmTimer);
    screenshotPrewarmTimer = null;
  }
  screenshotHost?.dispose();
  // 组件窗口（widget-window.md §4.2）：退出即全部关闭（Runtime 卸载即停，无后台遗留）。
  widgetWindows?.closeAll();
  // Bot 对话独立窗口：退出即全部关闭（普通查看面，无后台遗留）。
  botChatWindows?.closeAll();
  // T7 融合视图：退出前断开全部团队连接（服务器侧收口 last_seen；不产生 UI 事件）。
  teamServersHost?.shutdown();
  // T8：退出前关掉打开的缓存分区（数据保留；WAL 收口）。
  teamCacheHost?.closeAll();
  // 阶段 2 步骤 6：关闭当前聊天库句柄（本地数据与密钥保留；WAL 收口）。
  connectRealtime?.stop();
  connectRealtime = null;
  void chatIpcHost?.close().catch(() => {});
  chatIpcHost = null;
  // D105 / P-B2：计算机操控 sidecar 回收（其 disconnect 处理会终止 CuaDriver
  // daemon）；host-shutdown-state 先立标志，权限引导等在途流程不再拉起新进程。
  markHostShuttingDown();
  computerHost?.shutdown();
}

/** 窗口尚未建好时暂存的「连接手机」请求：did-finish-load 后补发（审查修复：
 * 原先新建分支立即 send 会落在 renderer 注册监听之前，事件丢失）。 */
let pendingRemotePairingOpen = false;
/** 独立对话窗口要求主窗口打开设置页（窗口加载中 / 尚未建好时暂存，加载完成后补发）。 */
let pendingOpenSettings: OpenMainSettingsRequest | null = null;

/** 让主窗口打开设置页（独立对话窗口里的设置深链交给主窗口，不自己渲染设置页）。 */
function openMainSettings(payload: OpenMainSettingsRequest): void {
  if (!window) {
    pendingOpenSettings = payload;
    ensureWindow();
    return;
  }
  showWindow();
  if (window.webContents.isLoading()) {
    pendingOpenSettings = payload;
    return;
  }
  window.webContents.send('open-settings', payload);
}

function showWindow(): void {
  if (!window) {
    ensureWindow();
    return;
  }
  window.show();
  window.focus();
}

/**
 * Opens the window and asks the renderer to select the conversation.
 * Card ids are included: `chat.select` redirects them onto the board.
 * If the kind lookup throws, do not navigate — an unknown id must not be
 * selected, because a card row is hidden from the sidebar.
 */
async function showConversation(conversationId: string): Promise<void> {
  try {
    await coreHost?.callPlatform('conversations.kind', { id: conversationId });
  } catch {
    return;
  }
  showWindow();
  window?.webContents.send('navigate-conversation', conversationId);
}

/** 打开窗口并让 renderer 弹出远程配对小窗；窗口新建分支在加载完成后补发。 */
function openRemotePairing(): void {
  if (!window) {
    pendingRemotePairingOpen = true;
    ensureWindow();
    return;
  }
  window.show();
  window.focus();
  window.webContents.send('open-remote-pairing');
}

function ensureWindow(): BrowserWindow {
  if (window) return window;
  window = createMainWindow({
    // 远程模式没有本地 core 与 IPC：不挂 preload，页面用自带的 web 垫片。
    preloadPath: remoteMode === null ? join(__dirname, '../preload/index.cjs') : null,
    isQuitting,
    ...(remoteMode !== null
      ? {
          remoteUrl: remoteMode.url,
          openExternalLinks: true,
          quitOnClose: true,
        }
      : {}),
  });
  // 主窗口首屏显示完成且空闲后预热截图服务（不拖慢启动；失败静默降级为按需创建）。
  window.once('ready-to-show', () => {
    scheduleScreenshotPrewarm();
  });
  window.on('focus', () => {
    windowFocused = true;
  });
  window.on('blur', () => {
    windowFocused = false;
  });
  window.webContents.on('did-finish-load', () => {
    sendAppPort();
    // T7 融合视图：页面重载后旧的团队 MessagePort 已随页面销毁，为每条活连接
    // 换新端口对并补发（core-port 的 sendAppPort 同款语义；WS 连接不断）。
    teamServersHost?.refreshPorts();
    if (pendingRemotePairingOpen) {
      pendingRemotePairingOpen = false;
      window?.webContents.send('open-remote-pairing');
    }
    if (pendingOpenSettings !== null) {
      const pending = pendingOpenSettings;
      pendingOpenSettings = null;
      window?.webContents.send('open-settings', pending);
    }
  });

  coreHost?.onState((state) => {
    // 组件窗口 / 对话独立窗口同样要看到 core 进程状态（重连横幅 / 错误页）与重启后的新端口 A。
    const forwardState = (win: BrowserWindow): void => {
      if (!win.isDestroyed()) win.webContents.send('core-process-state', state);
    };
    widgetWindows?.eachWindow((win) => forwardState(win as BrowserWindow));
    botChatWindows?.eachWindow((win) => forwardState(win as BrowserWindow));
    if (!window) return;
    window.webContents.send('core-process-state', state);
    if (state === 'up') sendAppPort();
  });

  return window;
}

/**
 * Creates a fresh app-port pair (A) each time: one end for the core service
 * (which rebinds its RPC server), the other for the renderer. Called when the
 * renderer loads and whenever the core process comes back up.
 *
 * 组件「在新窗口打开」（widget-window.md §4.2）：不带 target 时遍历主窗口 + 全部
 * 组件窗口——core 重启后每个渲染端都要拿到新端口（core 侧多客户端注册表接住）。
 */
function sendAppPort(target?: BrowserWindow): void {
  const proc = coreHost?.process();
  if (!proc) return;
  const targets: BrowserWindow[] = target !== undefined ? [target] : [];
  if (target === undefined) {
    if (window) targets.push(window);
    widgetWindows?.eachWindow((win) => {
      // 注册表拿到的是结构子集；这里的窗口都是真实 BrowserWindow。
      if (!win.isDestroyed()) targets.push(win as BrowserWindow);
    });
    botChatWindows?.eachWindow((win) => {
      if (!win.isDestroyed()) targets.push(win as BrowserWindow);
    });
  }
  for (const entry of targets) {
    const { port1, port2 } = new MessageChannelMain();
    proc.postMessage({ type: 'app-port' }, [port1]);
    entry.webContents.postMessage('core-port', null, [port2]);
  }
}

async function quitApp(): Promise<void> {
  quitting = true;
  browserHost?.closeAll();
  void realBrowserHost?.shutdown().catch(() => {});
  try {
    if (coreHost) await coreHost.shutdown(CORE_SHUTDOWN_TIMEOUT_MS);
  } finally {
    app.quit();
  }
}

/**
 * D94 §7.2：`kepcup://share-intake?id=…`（Share Extension 唤起主应用）。
 * 冷启动时 URL 先到、core 还没就绪——先排队，core ready 后再消费。
 * 排队依据是 coreReady 而非协调器是否已建：协调器在 bootstrap 里同步创建，
 * 但 core ready 晚数秒——窗口期直接 consume 会因平台端口未连而失败，
 * 误发「分享导入失败」通知，还会让 shareWakeLaunch 失效、ready 时弹窗。
 */
function handleShareUrl(raw: string): void {
  if (shareCoordinator === null || !coreReady) {
    pendingShareUrls.push(raw);
    shareWakeLaunch = true;
    return;
  }
  void shareCoordinator.handleUrl(raw).then((outcome) => {
    if (outcome === null) return;
    // 静默导入（D94 P1 提前落地）：成功不拉窗口；失败走系统通知
    // （notifyShareFailures 只对 failed / failed_target 出声，点通知才开窗）。
    notifyShareFailures([outcome]);
  });
}

/** core 就绪后：消费排队的分享 URL、扫描 App Group inbox、重写目标快照。 */
async function drainShareIntakes(): Promise<void> {
  if (shareCoordinator === null) return;
  const queued = pendingShareUrls.splice(0, pendingShareUrls.length);
  const consumed: ShareIntakeOutcome[] = [];
  for (const raw of queued) {
    const outcome = await shareCoordinator.handleUrl(raw);
    if (outcome !== null) consumed.push(outcome);
  }
  // 队列消费的结果也要进通知——否则冷启动唤起的失败批次永远无感知
  // （scan 只看 inbox 里还没消费的批次）。按 intakeId 去重：搬进 core inbox
  // 失败的批次会同时出现在 consumed 与 scan 里（目录留在原地）。
  const outcomes = [...consumed, ...(await shareCoordinator.scan())];
  const seen = new Set<string>();
  notifyShareFailures(
    outcomes.filter((o) => {
      if (seen.has(o.intakeId)) return false;
      seen.add(o.intakeId);
      return true;
    }),
  );
  await shareCoordinator.refreshTargets();
}

/**
 * D94 §7.5：扫描发现失败批次时发系统通知（恢复面板在主窗口里，窗口不可见时
 * 用户没有任何别的感知）。主窗口可见且未最小化时不打扰；点击通知唤起主窗口。
 */
function notifyShareFailures(outcomes: ShareIntakeOutcome[]): void {
  const failed = outcomes.filter(
    (outcome) => outcome.state === 'failed' || outcome.state === 'failed_target',
  );
  if (failed.length === 0) return;
  if (!Notification.isSupported()) return;
  if (window !== null && window.isVisible() && !window.isMinimized() && windowFocused) return;
  const count = failed.length;
  const notification = new Notification({
    title: '分享导入失败',
    body:
      count === 1
        ? '有 1 个分享批次导入失败，可在恢复面板重试或删除。'
        : `有 ${count} 个分享批次导入失败，可在恢复面板重试或删除。`,
  });
  notification.on('click', () => showWindow());
  notification.show();
}

/**
 * D94 §16.3 的兜底：沙盒扩展不一定能打开 `kepcup://`（唤起主应用是待验证项）。
 * 主应用在运行时定期扫一眼 App Group inbox——扩展写完但没能唤起主应用时，
 * 文件照样进得来（用户下次打开 KepCup 也会扫）。
 */
const SHARE_SCAN_INTERVAL_MS = 30_000;
let shareScanTimer: NodeJS.Timeout | null = null;

function startShareScanTimer(): void {
  if (shareScanTimer !== null) return;
  shareScanTimer = setInterval(() => {
    void shareCoordinator?.scan().then(notifyShareFailures);
  }, SHARE_SCAN_INTERVAL_MS);
  shareScanTimer.unref?.();
}

/** 文件卡「打开方式」下拉的图标缓存（应用路径 → PNG data URL）。取图走
 * NSWorkspace（MacAppIconCache / listMacAppIcons），不用 app.getFileIcon——
 * 后者对 macOS 的 .app 只会返回同一张通用空白文档图标。
 */
const fileAppIconCache = new MacAppIconCache();

/** 只能打开刚刚为该文件枚举出来的应用（见 OpenWithAllowlist）。 */
const openWithAllowlist = new OpenWithAllowlist({ now: Date.now });

/** 图标只在 macOS 随列表带回；其他平台返回 null（渲染层用通用应用图标）。 */
async function attachFileAppIcons<T extends { path: string }>(
  apps: readonly T[],
): Promise<Array<T & { icon: string | null }>> {
  if (process.platform !== 'darwin') {
    return apps.map((entry) => ({ ...entry, icon: null }));
  }
  return fileAppIconCache.attach(apps);
}

/** 主窗口 default session 的权限白名单（D76-7，docs/design/31-sensors.md）。 */
function installWindowPermissionPolicy(appUrl: () => string): void {
  session.defaultSession.setPermissionRequestHandler((_wc, permission, callback, details) => {
    const allowed = isPermissionAllowed({
      permission,
      requestingUrl: details.requestingUrl,
      mediaTypes: 'mediaTypes' in details ? (details.mediaTypes ?? []) : undefined,
      appUrl: appUrl(),
    });
    if (!allowed)
      console.warn(`[permissions] denied request: ${permission} (${details.requestingUrl})`);
    callback(allowed);
  });
  session.defaultSession.setPermissionCheckHandler((_wc, permission, requestingOrigin, details) =>
    isPermissionAllowed({
      permission,
      requestingUrl: details.requestingUrl ?? requestingOrigin,
      // enumerateDevices 等检查的 mediaType 为 'unknown'：不带轨道类型，按来源 + 权限判定。
      mediaTypes:
        'mediaType' in details && (details.mediaType === 'audio' || details.mediaType === 'video')
          ? [details.mediaType]
          : undefined,
      appUrl: appUrl(),
    }),
  );
}

/**
 * 远程模式装配：不建 CoreHost / BrowserHost / 托盘 / 本地 IPC，只留
 * 一个加载远端 web 构建的窗口。页面的能力来自服务端，本地宿主能力（文件对话框、
 * 浏览器、计算机操控）一概不提供——这正是「大脑与数据在远端」的语义。
 */
function bootstrapRemoteMode(target: RemoteModeTarget): void {
  // 远端页面就是应用界面：媒体 / 剪贴板 / 全屏白名单按它的 origin 判定。
  installWindowPermissionPolicy(() => target.origin);
  ensureWindow();
}

function bootstrap(): void {
  // One snapshot for the updater, the tray and `platform.info`: all three must
  // agree whether the platform owns updates.
  const externalUpdates = currentExternalUpdateChannel();
  // 生产构建：重建应用菜单，去掉「Toggle Developer Tools」及其快捷键（见 devtools.ts）。
  installProductionAppMenu();

  // dev 的 Dock 图标：打包版由 .app bundle（icns）/ exe 资源自带；dev 壳
  // （Electron.app）需要手动指定仓库主图标（名称由 patch-dev-electron.cjs 改）。
  if (!app.isPackaged && process.platform === 'darwin' && app.dock) {
    app.dock.setIcon(nativeImage.createFromPath(appIconPath()));
  }

  if (remoteMode !== null) {
    bootstrapRemoteMode(remoteMode);
    return;
  }

  // Bot browser partitions live inside the data home (P11), not userData —
  // must be set before any session is created.
  app.setPath('sessionData', sessionDataRoot(process.env));

  // Local plugins (poster generator) render through the app's own Chromium.
  // Start after sessionData is redirected: the bridge creates a session.
  const bridge = new RenderBridge({ env: process.env });
  renderBridge = bridge;
  void bridge.start().catch((error) => {
    console.warn(
      '[render-bridge] start failed:',
      error instanceof Error ? error.message : String(error),
    );
    if (renderBridge === bridge) renderBridge = null;
    void bridge.close().catch(() => {});
  });

  // 真实浏览器可选驱动：已配对时启动即监听（扩展可免配对自动重连）；未配对时
  // 等 core 按「真实浏览器」开关调用 realBrowser.ensureStarted，或首次配对 / ensurePage。
  realBrowserHost = new RealBrowserHost({ dataDir: sessionDataRoot(process.env) });
  void realBrowserHost.startIfPaired().catch((error: unknown) => {
    console.warn(
      '[real-browser-relay] auto start failed:',
      error instanceof Error ? error.message : String(error),
    );
  });
  browserHost = new BrowserHost(process.env, {
    // W8 自动接管 · 交还: the core tells the page's running tasks to snapshot
    // before going on. Best effort — a core restart window just drops it.
    onControlReturned: (input) => {
      coreHost?.callPlatform('browser.controlReturned', input).catch(() => {});
    },
    // 右栏「查看浏览器」只在该 Bot 有打开的页面时显示。
    onPagesChanged: (pages) => {
      if (window && !window.isDestroyed()) window.webContents.send('browser:pages', pages);
    },
  });
  // P13 任务 2: assigned once the updater is wired below (tray builds first).
  let checkUpdates: () => void = () => {};
  tray = createTray({
    onOpenWindow: showWindow,
    onQuit: quitApp,
    // Store / Flatpak / Snap builds update through the platform; the tray must
    // not offer a manual check that can only answer "up to date".
    showCheckUpdates: externalUpdates === null,
    onCheckUpdates: () => checkUpdates(),
    onToggleUnattended: () => {
      // Tray toggle: on with risk acknowledged (menu action = explicit user
      // intent), off without hours. The core publishes the new state either way.
      if (coreHost && !unattendedActive) {
        void coreHost
          .callPlatform('unattended.enable', { hours: null, acknowledgeRisk: true })
          .catch(() => {});
      } else {
        coreHost?.callPlatform('unattended.disable').catch(() => {});
      }
    },
    // D96: 菜单动作 = 明确用户意图；core 落库后经 platform.remoteState 回推新状态，
    // 托盘勾选态与设置页保持一致（这里不做本地翻转）。
    onToggleRemote: () => {
      if (coreHost === null) return;
      const enable = !trayRemote.enabled;
      void coreHost.callPlatform('remote.config.set', { enabled: enable }).catch(() => {});
    },
    onPairPhone: () => {
      openRemotePairing();
    },
    // D105：托盘 kill switch——直达 main 的编排层（不经 core）。
    onComputerStop: () => {
      computerHost?.stop('user stop (tray)');
    },
  });

  ipcMain.handle('platform:info', () => ({
    version: app.getVersion(),
    platform: process.platform,
    arch: process.arch,
    electronVersion: process.versions.electron,
    nodeVersion: process.versions.node,
    // The store/Flatpak/Snap build updates through the platform: the renderer
    // hides every in-app update entry when this is non-null.
    updateChannel: externalUpdates,
    // P13 任务 4: whether the renderer may show the first-run wizard. Only
    // the e2e seam can turn it off (an env switch read here, see the e2e
    // specs) and the guarded branch is dead code in packaged builds —
    // production is always `true` (the wizard itself is gated by the
    // persisted onboarding setting).
    onboardingVisible: __KEPCUP_TEST_HOOKS__ ? process.env.KEPCUP_ONBOARDING !== 'off' : true,
  }));

  // T7 步骤 1:融合视图的凭据与多账号管理 + WS 桥(team-servers.ts / team-bridge.ts)。
  // 懒初始化在模块内:状态文件只在首个 add/login 时创建,连接只在显式 connect 时
  // 建立——未配置团队服务器时主进程行为零变化(无文件、无连接、无事件)。token 经
  // safeStorage 加密落 <userData>/team-servers.json,永不出主进程;safeStorage 不可
  // 用时拒绝保存(DEV-143)。这里只做装配(注入 electron 能力);ipc handlers 注册在
  // registerIpc(channel 约定 platform:teamServers:<verb>)。
  teamServersHost = new TeamServers({
    statePath: () => join(app.getPath('userData'), 'team-servers.json'),
    safeStorage,
    fetch,
    readFile: async (path) => {
      try {
        return await fsReadFile(path, 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw error;
      }
    },
    writeFile: writeTeamServersState,
    createChannel: () => new MessageChannelMain(),
    postPort: (serverHash, port, activeMemberId) => {
      // BridgePortMain 的结构子集 → Electron 端口（真实 MessagePortMain，见 createChannel）。
      window?.webContents.postMessage('team-port', { serverHash, activeMemberId }, [
        port as MessagePortMain,
      ]);
    },
    onChanged: () => {
      window?.webContents.send('team-servers:changed');
    },
    openSocket: openTeamSocket,
    log: (message, error) => {
      const detail = error instanceof Error ? ` — ${error.message}` : (error ?? '');
      console.warn(`[team-servers] ${message}${detail}`);
    },
    // 跨实例委派（步骤 5/6）：coreHost 在本函数稍后才创建，延迟取值。
    callPlatform: (method, input) =>
      coreHost === null
        ? Promise.reject(new Error('core platform port not connected'))
        : coreHost.callPlatform(method, input),
  });
  teamServersHost.registerIpc((channel, handler) => {
    ipcMain.handle(channel, handler);
  });

  // KepCup Connect 账号（设置 → 个人资料 → KepCup Connect）：手机验证码 + 第三方
  // OAuth 登录，令牌经 safeStorage 加密落 <userData>/connect-account.json，永不出
  // 主进程（返回值只有 userId / displayName / phoneMasked 等展示信息）。API base
  // URL 默认 https://connect.yihu.team，可用 KEPCUP_CONNECT_API_URL 覆盖（非法值
  // 在调用时报错）。第三方登录的 authorizeUrl 走系统浏览器（已按外部 URL 白名单
  // 校验，见 shell-methods.ts），本地 loopback 固定 127.0.0.1:53682/callback。
  const connectAccountHost = new ConnectAccount({
    statePath: () => join(app.getPath('userData'), 'connect-account.json'),
    readFile: async (path) => {
      try {
        return await fsReadFile(path, 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw error;
      }
    },
    writeFile: writeConnectAccountState,
    removeFile: removeConnectAccountState,
    safeStorage,
    fetch,
    deviceInfo: () => ({
      platform: mapConnectDevicePlatform(process.platform),
      deviceName: hostname(),
      osVersion: release(),
      appVersion: app.getVersion(),
    }),
    openExternal: (url) => shell.openExternal(url),
    region: () => {
      try {
        return inferConnectRegion(app.getLocale());
      } catch {
        return undefined;
      }
    },
    log: (message, error) => {
      const detail = error instanceof Error ? ` — ${error.message}` : (error ?? '');
      console.warn(`[connect-account] ${message}${detail}`);
    },
  });
  connectAccountHost.registerIpc((channel, handler) => {
    ipcMain.handle(channel, handler);
  });

  // 扩展中心「我的」tab：Connect 插件投稿 / 管理端点（Bearer 复用 ConnectAccount 令牌，
  // token 仍只在主进程；投稿直传在主进程流式计算 sha256 并 PUT OSS）。
  const connectPluginMarketHost = new ConnectPluginMarket({
    fetch,
    apiBaseUrl: () => connectAccountHost.mainProcessApiBaseUrl(),
    accessToken: () => connectAccountHost.mainProcessAccessToken(),
    refreshAccessToken: () => connectAccountHost.mainProcessRefreshAccessToken(),
    log: (message, error) => {
      const detail = error instanceof Error ? ` — ${error.message}` : (error ?? '');
      console.warn(`[connect-plugins] ${message}${detail}`);
    },
  });
  connectPluginMarketHost.registerIpc((channel, handler) => {
    ipcMain.handle(channel, handler);
  });

  // 扩展中心 README 图片转存：渲染层把 readmeMarkdown 交给主进程扫描 → 下载校验
  // （拒私网 / 逐跳重定向校验 / ≤10MiB / 10s 超时）→ 上传 Connect 媒体端点 → 替换为
  // kepcup-media://{mediaKey}；单张失败或超 20 张保留原外链并返回 warnings。
  const readmeMediaTransferHost = new ReadmeMediaTransferService({
    download: createReadmeMediaDownloader(),
    upload: (input) => connectPluginMarketHost.uploadReadmeMedia(input),
    log: (message, error) => {
      const detail = error instanceof Error ? ` — ${error.message}` : (error ?? '');
      console.warn(`[readme-media] ${message}${detail}`);
    },
  });
  readmeMediaTransferHost.registerIpc((channel, handler) => {
    ipcMain.handle(channel, handler);
  });

  // T8 步骤 1:客户端本地缓存(62.10 D136)。分区库 <userData>/team-cache/<serverHash>/
  // <memberId>/cache.db 用与 core 同款 better-sqlite3-multiple-ciphers 整库加密,
  // 分区密钥经 safeStorage 加密落 key.bin(safeStorage 不可用 → open 拒绝 → 渲染层
  // 整体禁用缓存,不做明文兜底)。构造零副作用;ipc handlers 注册在 registerIpc
  // (channel 约定 platform:teamCache:<verb>)。
  teamCacheHost = new TeamCacheService({
    baseDir: () => join(app.getPath('userData'), 'team-cache'),
    safeStorage,
    log: (message, error) => {
      const detail = error instanceof Error ? ` — ${error.message}` : (error ?? '');
      console.warn(`[team-cache] ${message}${detail}`);
    },
  });
  teamCacheHost.registerIpc((channel, handler) => {
    ipcMain.handle(channel, handler);
  });

  // 阶段 2 步骤 6:IM 本地聊天仓储(platform:chat.*)。令牌/刷新仍只在主进程:
  // 由 ConnectAccount 提供当前 access token(401 时轮换重试一次);renderer 只能经
  // IPC 读写当前账号的加密 SQLite 与附件目录。
  const chatKeyStore = new SafeStorageChatKeyStore({
    safeStorage,
    dir: join(app.getPath('userData'), 'kepcup-chat-keys'),
  });
  chatIpcHost = new ChatIpcHost({
    baseDir: () => join(app.getPath('userData'), 'kepcup-chat'),
    keyStore: chatKeyStore,
    currentAccountId: () => connectAccountHost.mainProcessCurrentUserId(),
    createApi: async (): Promise<ChatApi | null> => {
      const token = await connectAccountHost.mainProcessAccessToken();
      if (token === null) return null;
      const client = new ConnectClient({
        baseUrl: connectAccountHost.mainProcessApiBaseUrl(),
        fetch,
        getAccessToken: async () => (await connectAccountHost.mainProcessAccessToken()) ?? token,
      });
      return withRetryOnUnauthorized(createChatApiFromConnectClient(client), () =>
        connectAccountHost.mainProcessRefreshAccessToken(),
      );
    },
    fetch,
    log: (message, error) => {
      const detail = error instanceof Error ? ` — ${error.message}` : (error ?? '');
      console.warn(`[chat-store] ${message}${detail}`);
    },
  });
  chatIpcHost.registerIpc((channel, handler) => {
    ipcMain.handle(channel, handler);
  });
  connectRealtime = new ConnectRealtime({
    getToken: () => connectAccountHost.mainProcessRealtimeToken(),
    onSyncHint: (hint) => {
      window?.webContents.send('chat:sync-hint', hint);
    },
    onStatus: (status, detail) => {
      window?.webContents.send('chat:realtime-status', { status, detail: detail ?? null });
    },
    log: (message, error) => {
      const detail = error instanceof Error ? ` — ${error.message}` : (error ?? '');
      console.warn(`[connect-realtime] ${message}${detail}`);
    },
  });
  ipcMain.handle('platform:chat:realtimeStart', () => {
    void connectRealtime?.start();
    return { ok: true };
  });
  ipcMain.handle('platform:chat:realtimeStop', () => {
    connectRealtime?.stop();
    return { ok: true };
  });

  // macOS 毛玻璃（window.ts 的 vibrancy）：原生材质跟着 nativeTheme 走，
  // 而应用内主题由 mode-watcher 管理。渲染层在用户切换亮/暗（含恢复跟随
  // 系统）时同步到这里，侧栏毛玻璃才不会和应用 UI 主题相反。
  ipcMain.handle('window:setThemeSource', (_event, mode: unknown) => {
    if (mode === 'light' || mode === 'dark' || mode === 'system') {
      nativeTheme.themeSource = mode;
    }
  });

  // Windows WCO（window.ts 的 titleBarOverlay）：caption 字形颜色跟应用主题。
  // 主题模式由渲染层经上面的 window:setThemeSource 写进 nativeTheme，这里订阅
  // updated（themeSource 切换 / 跟随系统翻转）重设字形色即可。Overlay 底色是
  // 全透明（透明度由 Blink 颜色解析器保留），只有字形需要跟色。linux 端
  // symbolColor 不可定制（官方文档标注仅 Windows），不做同步，无 win32 时提前
  // 返回。
  nativeTheme.on('updated', () => {
    if (process.platform !== 'win32') return;
    const symbolColor = nativeTheme.shouldUseDarkColors ? '#FFFFFF' : '#000000';
    const syncOverlay = (target: BrowserWindow | null | undefined): void => {
      if (target === null || target === undefined || target.isDestroyed()) return;
      try {
        target.setTitleBarOverlay({ symbolColor });
      } catch {
        // Overlay 未落下（理论上仅在构造期）/ 窗口正在销毁——等下一个事件再同步。
      }
    };
    syncOverlay(window);
    // 独立对话窗口同样有 WCO caption 三键（bot-chat-window-electron.ts）。
    botChatWindows?.eachWindow((win) => syncOverlay(win as BrowserWindow));
  });

  // P13 任务 6 诊断页「日志目录：在文件管理器中打开」. The renderer never
  // joins data-directory paths; the main process resolves the same logs dir
  // the core logger writes to (KEPCUP_HOME override honored, as with the
  // browser session root above).
  ipcMain.handle('shell:openLogsDir', () => {
    const home = process.env.KEPCUP_HOME ?? join(homedir(), '.kepcup');
    const logsDir = join(home, 'logs');
    mkdirSync(logsDir, { recursive: true });
    shell.showItemInFolder(logsDir);
  });

  /** Bot 文件卡片：用系统默认程序打开 / 在文件管理器中显示。 */
  ipcMain.handle('shell:openPath', async (_event, target: unknown) => {
    if (typeof target !== 'string' || !isAbsolute(target)) {
      throw new Error('invalid path');
    }
    const error = await shell.openPath(target);
    if (error.length === 0) return;
    // Windows: a type without a registered default app is the ordinary
    // failure (an Office-less machine opening .pptx, an unknown extension).
    // Show the system「打开方式」picker — what the shell itself does when such
    // a file is double-clicked — instead of only reporting an error the user
    // cannot act on. Directories keep the original error.
    if (process.platform === 'win32') {
      let regularFile = false;
      try {
        regularFile = statSync(target).isFile();
      } catch {
        // Missing by now: report the shell's own error below.
      }
      if (regularFile) {
        await openWithPicker(target);
        return;
      }
    }
    throw new Error(error);
  });
  // 「打开方式」下拉里的显式系统选择器（Windows）。目标只做绝对路径 + 常规
  // 文件校验；应用由用户在系统对话框里挑，渲染层不能传可执行文件路径。
  ipcMain.handle('shell:openWithPicker', async (_event, target: unknown) => {
    if (!isAbsoluteFilePath(target)) throw new Error('invalid path');
    await openWithPicker(target);
  });
  ipcMain.handle('shell:showItemInFolder', (_event, target: unknown) => {
    if (typeof target !== 'string' || !isAbsolute(target)) {
      throw new Error('invalid path');
    }
    shell.showItemInFolder(target);
  });
  // 消息附件的本地绝对路径（打开位置 / 打开方式复用上面的 showItemInFolder /
  // openPath / listFileApps）：渲染层不自行拼数据目录路径，由主进程按同一
  // KEPCUP_HOME 解析并校验归属；无效输入 / 文件不存在返回 null。
  ipcMain.handle(
    'shell:resolveAttachmentPath',
    (_event, conversationId: unknown, relPath: unknown): string | null => {
      if (typeof conversationId !== 'string' || typeof relPath !== 'string') return null;
      return resolveAttachmentPath(kepcupHome(), conversationId, relPath);
    },
  );
  // 文件卡右侧「打开」下拉（D95 扩展）：列出本机已安装、能打开该文件的应用
  // （macOS LaunchServices / Linux XDG .desktop；Windows 走系统选择器）。
  // 只读枚举，失败降级为空列表。图标只在 macOS 随列表带回：由 NSWorkspace
  // 取真实应用图标（Linux 的条目是 .desktop 文件，渲染层用通用应用图标）。
  ipcMain.handle('shell:listFileApps', async (_event, target: unknown) => {
    if (!isAbsoluteFilePath(target)) throw new Error('invalid path');
    const apps = await listFileApps(target);
    openWithAllowlist.remember(target, apps);
    return await attachFileAppIcons(apps);
  });
  // 用户从下拉里选定的应用打开文件：应用路径来自上面的枚举，但 IPC 参数仍按
  // 不信任输入校验（绝对路径 + 平台可执行档 + 真实存在 + 刚刚枚举过的白名单），
  // 启动不经 shell。
  ipcMain.handle('shell:openWithApp', async (_event, target: unknown, appPath: unknown) => {
    if (!isAbsoluteFilePath(target) || !isAppBundlePath(appPath)) {
      throw new Error('invalid path');
    }
    if (!openWithAllowlist.allows(target, appPath)) throw new Error('invalid app');
    await openFileWithApp(target, appPath);
  });
  // FileViewer HTML 预览的外链（docs/design/47）：预览页点击 / 页内跳转的外站链接转交
  // 系统浏览器。主进程按 scheme 白名单兜底（渲染层消息不可信，与 shell-methods 的
  // OAuth 白名单相互独立——这里是用户点击语义，放行 http 站点）；与 guard 的同帧跳转
  // 通路共用限流，超限静默放弃（不抛错——脚本刷消息不该刷出 toast 轰炸）。
  ipcMain.handle('shell:openExternal', (event, rawUrl: unknown) => {
    if (typeof rawUrl !== 'string' || !isOpenablePreviewLinkUrl(rawUrl)) {
      throw new Error('invalid url');
    }
    if (!openExternalRateLimiter.tryTake(event.sender)) return;
    return shell.openExternal(new URL(rawUrl).toString());
  });

  // P13 任务 4 引导步骤 3「系统通知」: posting the first notification is what
  // makes macOS show its permission prompt; the test notification lets the
  // user grant it during onboarding instead of at an arbitrary later moment.
  // BR-P13-008: the localized copy comes from the renderer (i18n single
  // source, zh-CN.ts) — the main process stays copy-free, like browser:show's
  // title parameter.
  ipcMain.handle('notify:test', (_event, title: unknown, body: unknown) => {
    if (!Notification.isSupported()) return;
    if (typeof title !== 'string' || typeof body !== 'string' || body.length === 0) return;
    new Notification({ title, body }).show();
  });

  // 传感器系统权限（docs/design/31-sensors.md，D76；由 26 号的 mic:* 泛化）：
  // macOS TCC 的状态查询、主动拉起系统授权弹框（askForMediaAccess 仅
  // not-determined 时弹）、已拒绝后的去路——深链系统设置对应面板（被拒后系统
  // 不会再弹框，只能引导用户到设置里打开）。非 macOS 无 TCC，视为已授权。
  // kind 在此校验，未知 kind 拒绝。
  ipcMain.handle('sensor:permission:status', (_event, kind: unknown) =>
    sensorPermissionStatus(parseSensorKind(kind), systemPreferences),
  );
  ipcMain.handle('sensor:permission:request', (_event, kind: unknown) =>
    sensorPermissionRequest(parseSensorKind(kind), systemPreferences),
  );
  ipcMain.handle('sensor:permission:openSettings', (_event, kind: unknown) => {
    const url = sensorSettingsUrl(parseSensorKind(kind));
    if (url !== null) void shell.openExternal(url);
  });

  // 主窗口 default session 的权限白名单（D76-7，docs/design/31-sensors.md）：Electron
  // 未设置处理器时默认放行一切权限请求；这里只放行应用自身界面的 media /
  // 复制 / 全屏，其余拒绝并记 warn 便于发现遗漏的合法依赖。
  const appUrl = (): string =>
    !app.isPackaged && process.env['ELECTRON_RENDERER_URL']
      ? process.env['ELECTRON_RENDERER_URL']
      : 'file:///';
  installWindowPermissionPolicy(appUrl);

  // System directory picker (docs/dev/02-architecture.md: the result goes to
  // the core through port A as a plain path; the main process only dialogs).
  // Optional custom prompt (D104 P0a-3 plugin install); no-arg behavior unchanged.
  ipcMain.handle('dialog:selectDirectory', async (_event, options?: unknown) => {
    if (window === null) return null;
    const customMessage =
      typeof options === 'object' && options !== null
        ? (options as { message?: unknown }).message
        : undefined;
    const message =
      typeof customMessage === 'string' && customMessage.length > 0
        ? customMessage.slice(0, 200)
        : '选择要作为工作目录的目录';
    const result = await dialog.showOpenDialog(window, {
      properties: ['openDirectory', 'createDirectory'],
      message,
    });
    return result.canceled || result.filePaths.length === 0 ? null : (result.filePaths[0] ?? null);
  });

  // D73 P2 (MCPB): system file picker restricted to the given extensions; path only, the core
  // reads and verifies the file itself (inspect → sha256 → confirm → install).
  ipcMain.handle('dialog:selectFile', async (_event, extensions: unknown) => {
    if (window === null) return null;
    const allowed = Array.isArray(extensions)
      ? extensions.filter(
          (ext): ext is string => typeof ext === 'string' && /^[a-z0-9]+$/i.test(ext),
        )
      : [];
    const result = await dialog.showOpenDialog(window, {
      properties: ['openFile'],
      ...(allowed.length > 0
        ? { filters: [{ name: allowed.join(', '), extensions: allowed }] }
        : {}),
    });
    return result.canceled || result.filePaths.length === 0 ? null : (result.filePaths[0] ?? null);
  });

  // D48 (Bot 模板导出): system save-as dialog — returns the target path or null when
  // cancelled; path only, the core serializes and writes the file itself.
  ipcMain.handle('dialog:saveFile', async (_event, options: unknown): Promise<string | null> => {
    if (window === null) return null;
    const input =
      typeof options === 'object' && options !== null
        ? (options as { title?: unknown; defaultFileName?: unknown; extensions?: unknown })
        : {};
    const title = typeof input.title === 'string' && input.title.length > 0 ? input.title : '';
    const defaultFileName =
      typeof input.defaultFileName === 'string' && input.defaultFileName.length > 0
        ? input.defaultFileName
        : '';
    const extensions = Array.isArray(input.extensions)
      ? input.extensions.filter(
          (ext): ext is string => typeof ext === 'string' && /^[a-z0-9.*]+$/i.test(ext),
        )
      : [];
    const result = await dialog.showSaveDialog(window, {
      ...(title.length > 0 ? { message: title } : {}),
      ...(defaultFileName.length > 0 ? { defaultPath: defaultFileName } : {}),
      ...(extensions.length > 0 ? { filters: [{ name: extensions.join(', '), extensions }] } : {}),
    });
    return result.canceled || result.filePath === undefined ? null : result.filePath;
  });

  // 对话里 @ 本地文件/文件夹（只传路径，不上传字节）：macOS 面板可同时选
  // 文件或目录；Windows/Linux 的原生面板不支持二合一，先让用户选类型。
  ipcMain.handle('dialog:selectLocalPath', async () => {
    if (window === null) return null;
    let mode: 'both' | 'file' | 'folder' = 'both';
    if (process.platform !== 'darwin') {
      const choice = await dialog.showMessageBox(window, {
        type: 'question',
        message: '选择文件或文件夹',
        buttons: ['选择文件', '选择文件夹', '取消'],
        defaultId: 0,
        cancelId: 2,
      });
      if (choice.response === 2) return null;
      mode = choice.response === 1 ? 'folder' : 'file';
    }
    const result = await dialog.showOpenDialog(window, {
      properties:
        mode === 'both'
          ? ['openFile', 'openDirectory']
          : [mode === 'folder' ? 'openDirectory' : 'openFile'],
      message: '选择文件或文件夹',
    });
    const picked = result.canceled ? undefined : result.filePaths[0];
    if (picked === undefined) return null;
    try {
      const info = await stat(picked);
      return { path: picked, kind: info.isDirectory() ? 'folder' : 'file' } as const;
    } catch {
      return null;
    }
  });

  // P11 任务 5 (查看窗口): moves the bot's page for this conversation into a
  // visible window. Capability only — whether showing is appropriate is the
  // renderer's / core's decision, not the main process's.
  // W8: the toolbar copy (labels) is localized in the renderer, like the title.
  ipcMain.handle('browser:pages', () => browserHost?.openPages() ?? []);
  ipcMain.handle(
    'browser:show',
    (_event, botId: string, conversationId: string, title?: string, labels?: unknown) => {
      browserHost?.show({ botId, conversationId, title, labels });
    },
  );
  // 强制释放（UI 按钮）：接管中也直接关（force），会话数据保留（非 permanent）。
  ipcMain.handle('browser:close', (_event, botId: string, conversationId: string) => {
    void browserHost?.close({ botId, conversationId, force: true }).catch(() => {});
  });

  // D73 P3 §7.5 MCP Apps: `kepcup-app://` pages are served from core-registered resources only
  // (the scheme itself is registered before ready, below); the handler lives on the window's session.
  // D81 Bot Widgets ride the same scheme: hosts prefixed `widget-` are bot-authored pages.
  installAppsUiProtocol(session.defaultSession, {
    fetchResource: async (input) => {
      if (coreHost === null) throw new Error('core not running');
      if (input.host.startsWith('widget-')) {
        return coreHost.callPlatform('widgets.ui.resource', input);
      }
      return coreHost.callPlatform('apps.ui.resource', input);
    },
    log: (message, error) => {
      const detail = error instanceof Error ? ` — ${error.message}` : '';
      console.warn(`[apps-ui] ${message}${detail}`);
    },
  });

  // D105 计算机操控（docs/design/52 §3）：宿主单例（B 口 serverMethods 与 IPC 共用）。
  // 用户 kill switch 直达编排层（停止 sidecar → 终止 CuaDriver daemon），不经 core——
  // core 卡死也要能停；权限引导三件套仿 sensor-permission（设置页 computer-use 区块）。
  computerHost = createComputerHost(() => app.getPath('userData'), {
    // P-B2：CuaDriver embedded 模式下 TCC 归宿主，权限状态/引导直接用主进程 API。
    api: systemPreferences,
    shell: { openExternal: (url) => shell.openExternal(url) },
  });
  ipcMain.handle('computer:stop', (_event, reason?: unknown) =>
    Promise.resolve(
      computerHost!.stop(typeof reason === 'string' ? `user stop: ${reason}` : 'user stop'),
    ),
  );
  ipcMain.handle('computer:permissions-status', () => computerHost!.permissionsStatus());
  ipcMain.handle('computer:permissions-probe-capture', () =>
    computerHost!.permissionsProbeCapture(),
  );
  // 设置页可用性行（2026-10-31 冒烟反馈）：重新握手并落盘，「本次能不能用」与 TCC 分开呈现。
  ipcMain.handle('computer:capabilities-status', () => computerHost!.capabilitiesStatus());
  ipcMain.handle('computer:permissions-open', (_event, permission: unknown) => {
    if (permission !== 'accessibility' && permission !== 'screen-recording') {
      throw new Error(`unknown computer permission: ${String(permission)}`);
    }
    return computerHost!.permissionsOpen(permission);
  });

  // 电源控制（docs/design/70-macos-power-helper.md）：状态 / 安装 / 卸载 / 取消走设置页
  // IPC（macOS/Linux 仅在安装与卸载时弹一次管理员授权，Windows 无需安装；运行期 Bot
  // 关机走端口 B powerControl.invoke，不弹任何系统授权框）。
  powerHost = createPowerHost({
    platform: process.platform,
    isPackaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    appPath: app.getAppPath(),
    arch: process.arch,
    appExecutablePath: app.getPath('exe'),
  });
  ipcMain.handle('power:status', () => powerHost!.status());
  ipcMain.handle('power:install', () => powerHost!.install());
  ipcMain.handle('power:uninstall', () => powerHost!.uninstall());
  ipcMain.handle('power:cancel', () => powerHost!.cancelScheduled());

  // kepcup-file（docs/design/47）：目录预览协议——FileViewer 的 HTML 在该源下按完整 WebApp
  // 运行，handler 经平台 RPC 向 core 取会话目录内的文件字节（token 由 core 登记与校验）。
  installFileAppProtocol(session.defaultSession, {
    fetchResource: async (input) => {
      if (coreHost === null) throw new Error('core not running');
      return coreHost.callPlatform('files.previewResource', input);
    },
    log: (message, error) => {
      const detail = error instanceof Error ? ` — ${error.message}` : '';
      console.warn(`[file-app] ${message}${detail}`);
    },
  });

  // kepcup-chat（docs/design/71-connect.md §11.15）：Connect IM 媒体主进程代理——渲染层只拿
  // kepcup-chat:// 协议 URL，主进程换取预签名并转发取流（Range 透传），不落盘、不写日志。
  installChatMediaProtocol(session.defaultSession, {
    resolve: async (input) => {
      if (chatIpcHost === null) throw new Error('chat host not ready');
      return chatIpcHost.resolveAttachmentMedia(input);
    },
  });

  widgetPreviewHost = new WidgetPreviewHost();
  // 组件「在新窗口打开」（widget-window.md §4.2）：与主窗口同款装配（preload /
  // sandbox），渲染入口带 `?kcWindow=widget`。入参校验与同 messageId 去重在 host 内。
  // Composer「+ → 截图」（2026-12-31）：desktopCapturer 按物理像素抓每块屏幕，
  // 每屏起全屏框选 overlay（`?kcWindow=screenshot`），裁剪结果经 IPC 回传。
  screenshotHost = new ScreenshotHost({
    preloadPath: join(__dirname, '../preload/index.cjs'),
    rendererIndexPath: join(__dirname, '../renderer/index.html'),
    devRendererUrl: !app.isPackaged ? process.env['ELECTRON_RENDERER_URL'] : undefined,
    isPackaged: app.isPackaged,
    getParentWindow: () => (window !== null && !window.isDestroyed() ? window : null),
  });
  screenshotHost.registerIpc();
  widgetWindows = new WidgetWindowHost({
    isPackaged: app.isPackaged,
    preloadPath: join(__dirname, '../preload/index.cjs'),
    rendererIndexPath: join(__dirname, '../renderer/index.html'),
    devRendererUrl: !app.isPackaged ? process.env['ELECTRON_RENDERER_URL'] : undefined,
    createWindow: createWidgetWindow,
    // did-finish-load 先补端口 A（渲染端只被动收 core-port，窗口加载必须主动发），
    // 再由 host 推载荷——缺这步组件窗口永远停在「正在加载组件...」。
    onWindowDidLoad: (win) => sendAppPort(win as BrowserWindow),
  });
  ipcMain.handle(
    'window:openWidget',
    (_event, input: unknown) => widgetWindows?.open(input) ?? { opened: false },
  );
  // 左栏 Bot 双击摘出独立对话窗口（bot-chat-window.ts）：入参校验与按 botId 去重
  // 在 host 内；渲染入口带 `?kcWindow=bot&botId=…`，与主窗口同款装配。
  botChatWindows = new BotChatWindowHost({
    isPackaged: app.isPackaged,
    preloadPath: join(__dirname, '../preload/index.cjs'),
    rendererIndexPath: join(__dirname, '../renderer/index.html'),
    devRendererUrl: !app.isPackaged ? process.env['ELECTRON_RENDERER_URL'] : undefined,
    createWindow: createBotChatWindow,
    onWindowDidLoad: (win) => sendAppPort(win as BrowserWindow),
  });
  ipcMain.handle(
    'window:openBotChat',
    (_event, input: unknown) => botChatWindows?.open(input) ?? { opened: false },
  );
  // 独立对话窗口里的设置深链（「去设置」等）不在对话窗口渲染设置页，交给主窗口打开。
  ipcMain.handle('window:openMainSettings', (_event, input: unknown) => {
    const parsed = parseOpenMainSettingsInput(input);
    if (parsed === null) return { ok: false };
    openMainSettings(parsed);
    return { ok: true };
  });
  // D94: 分享协调器。App Group 不可用（非 macOS / 未配置）时 groupDir = null，
  // 协调器只做无害的跳过。
  shareCoordinator = new ShareIntakeCoordinator({
    groupDir: shareGroupDir(process.env, process.resourcesPath),
    coreHome: process.env.KEPCUP_HOME ?? join(homedir(), '.kepcup'),
    logger: {
      // 主进程只允许 console.warn / console.error（BR-P13-008：无文案进程）。
      info: (message, detail) => console.warn(`[share] ${message}`, detail ?? ''),
      warn: (message, detail) => console.error(`[share] ${message}`, detail ?? ''),
    },
    callPlatform: <T>(method: string, input?: unknown) =>
      coreHost!.callPlatform(method, input) as Promise<T>,
  });
  coreHost = new CoreHost(app.getVersion(), {
    // P11: the core's browser tools call the main process over port B.
    // D73: …and so does OAuth consent (shell.openExternal, URL allow-list in shell-methods).
    serverMethods: {
      ...browserMethodSpecs(browserHost),
      // 真实浏览器可选驱动（端口 B 的 realBrowser.*；core 按设置路由）。
      ...realBrowserMethodSpecs(realBrowserHost!),
      ...shellMethodSpecs((url) => shell.openExternal(url)),
      // D87 P3b: S2 widget preview (hidden window, created lazily on the first run).
      ...widgetPreviewMethodSpecs(widgetPreviewHost),
      // D105: …and computer.* (computer-use orchestration, docs/design/52 §3).
      ...computerMethodSpecs(computerHost),
      // 电源控制（docs/design/70-macos-power-helper.md）：powerControl.invoke。
      ...powerControlMethodSpecs(powerHost!),
      // 跨实例 Bot 发现：teamDirectory.listBots（已连接团队服务器当前成员可见 Bot）。
      ...teamDirectoryMethodSpecs(teamServersHost!),
    },
  });
  coreHost.onState((state: CoreProcessState) => {
    if (state === 'failed') {
      // The window shows the error page; logs live under the data directory.
      ensureWindow();
    }
    // D96: core 进程不在了（崩溃重启窗口 / 终态）→ 中转连接必然不存在。
    // 不在这里复位的话，崩溃前的 online/error 会让 powerSaveBlocker 一直被
    // 持有（终态 failed 更永不释放，机器不再空闲休眠）、托盘也永远显示陈旧
    // 的「手机已连接」。enabled 保留：core 重新 ready 后初值拉取会恢复真值。
    if (state === 'down' || state === 'failed') {
      // core 不在了：期间到达的分享 URL 重新排队（handleShareUrl 按 coreReady
      // 判断），恢复 ready 后由 drainShareIntakes 统一消费。静默使命同时终结
      // ——异常页（failed）/ 后续 ready 都照常弹窗，不再代表分享唤起的静默启动。
      coreReady = false;
      shareWakeLaunch = false;
      trayRemote.anchor = 'off';
      trayRemote.onlineDevices = 0;
      trayRemote.hasActiveOffer = false;
      applyTrayRemote();
    }
  });
  coreHost.onStatus((payload) => {
    // The window appears once the core reports any terminal state so the
    // locked / error pages are reachable too. 例外：分享唤起的冷启动在首次
    // ready 时静默（D94 P1 静默导入）——之后 core 若崩溃重启再 ready 就照常弹。
    const silentShareWake = shareWakeLaunch && payload.status === 'ready';
    if (payload.status !== 'starting' && !silentShareWake) ensureWindow();
    // D94: core ready 后消费排队的分享 URL、扫描 App Group inbox、重写快照。
    if (payload.status === 'ready') {
      coreReady = true;
      shareWakeLaunch = false;
      void drainShareIntakes();
      startShareScanTimer();
      // D96: 托盘初值（后续变化走 platform.remoteState 推送）。
      void coreHost
        ?.callPlatform('remote.status')
        .then((status) => {
          const parsed = status as {
            enabled?: boolean;
            anchor?: 'off' | 'idle' | 'connecting' | 'online' | 'error';
            onlineDeviceIds?: string[];
            hasActiveOffer?: boolean;
          };
          if (typeof parsed?.enabled !== 'boolean') return;
          trayRemote.enabled = parsed.enabled;
          trayRemote.anchor = parsed.anchor ?? 'off';
          trayRemote.onlineDevices = parsed.onlineDeviceIds?.length ?? 0;
          trayRemote.hasActiveOffer = parsed.hasActiveOffer === true;
          applyTrayRemote();
        })
        .catch(() => {});
    }
  });
  // D94 §5.2: Bot / 项目 / 归档变了 → 重写 App Group 里的目标快照。
  coreHost.onShareTargetsChanged(() => {
    shareCoordinator?.scheduleTargetsRefresh();
  });
  // 跨实例委派（步骤 5/6）：core 平台事件 → 团队连接侧（名册重报 / 回传 outbox）。
  coreHost.onTeamDelegation((payload) => {
    teamServersHost?.handlePlatformTeamDelegation(payload);
  });
  coreHost.onLocalBotsChanged(() => {
    teamServersHost?.handleLocalBotsChanged();
  });
  // core 重启就绪：已连接团队服务器重新对账（名册 + pending + outbox）。
  coreHost.onState((state) => {
    if (state === 'up') teamServersHost?.handleCoreReady();
  });
  coreHost.onNotify(({ conversationId, title, body }) => {
    // Focus rule (docs/design/13-permissions.md "系统通知"): never while the
    // window is in the foreground.
    if (windowFocused && window !== null && window.isVisible()) return;
    if (!Notification.isSupported()) return;
    const notification = new Notification({ title, body });
    notification.on('click', () => {
      if (conversationId !== null) void showConversation(conversationId);
      else showWindow();
    });
    notification.show();
  });
  coreHost.onUnattended(({ active }) => {
    unattendedActive = active;
    tray?.setUnattended(active);
  });
  // D96: 托盘的远程遥控状态（开关勾选 + 中转连接后缀 + 在线台数）；
  // 同一份状态驱动休眠抑制（连接活着 → 阻止系统空闲休眠）。
  coreHost.onRemoteState((payload) => {
    trayRemote.enabled = payload.enabled;
    trayRemote.anchor = payload.state;
    trayRemote.onlineDevices = payload.onlineDevices;
    trayRemote.hasActiveOffer = payload.hasActiveOffer;
    applyTrayRemote();
  });
  // P13 任务 3: launch-at-login (settings default ON). Applied best-effort —
  // an unsigned macOS build may refuse to register (logged; verification on a
  // signed build is on the cross-platform list). Dev/e2e runs (app.isPackaged
  // false) never touch the OS login items — the default-ON setting must not
  // register the developer's Electron binary.
  coreHost.onAutostart(({ enabled }) => {
    if (!app.isPackaged) return;
    const result = applyLoginItem(app, enabled, process.platform, {
      execPath: app.getPath('exe'),
      env: process.env,
    });
    // P13-B 设置页开关: surface the apply verdict (an unsigned macOS build
    // refuses to register — the user should see why the switch "didn't work").
    window?.webContents.send('autostart:result', result);
    if (result.outcome === 'failed') {
      console.warn(`[autostart] 开机自启设置未生效（enabled=${enabled}）: ${result.reason}`);
    }
  });
  // P13 任务 2: electron-updater + in-flight-run gate. All update state
  // reaches the renderer as 'update:status' pushes (P13-B consumes the UI).
  const updater = wireUpdater({
    host: {
      broadcast: (channel, payload) => {
        lastUpdateStatus = payload;
        // P13 任务 2: a download sitting at the gate also surfaces in the
        // tray tooltip; earlier phases stay window-only (no toast spam).
        if (payload.phase === 'ready-to-install' && payload.version !== undefined) {
          tray?.setUpdateReady(payload.version);
        }
        window?.webContents.send(channel, payload);
      },
      log: (message, error) => {
        const detail = error instanceof Error ? ` — ${error.message}` : '';
        console.warn(`[updater] ${message}${detail}`);
      },
    },
    listActiveRuns: async () => {
      const result = (await coreHost?.callPlatform('update.activeRuns')) as {
        runs: unknown[];
      } | null;
      return result?.runs ?? [];
    },
    cancelActiveRuns: async (reason) => {
      await coreHost?.callPlatform('update.cancelActive', { reason });
    },
    // Store / Flatpak / Snap: the platform owns updates. Pass the same snapshot
    // `platform.info` exposes so the backend check and the hidden UI agree.
    externalChannel: externalUpdates,
    // 选源赢家的持久化（GitHub/R2/OSS 探测的结果）：跨启动记住可达的源，
    // 之后每次检查直达，不再探测。
    store: createFileUpdateSourceStore(() => app.getPath('userData')),
    // 「取消更新 = 跳过该版本」的持久化：跨启动记住用户取消过的版本。
    skipStore: createFileUpdateSkipStore(() => app.getPath('userData')),
    // dev 下真查 feed 的显式开关（electron-updater 未打包默认跳过检查）；
    // 不开则 dev 里检查恒为 skip，不影响 e2e（NODE_ENV=test 本就不排定时检查）。
    forceDevUpdateConfig: !app.isPackaged && process.env.KEPCUP_DEV_UPDATE_CHECK === '1',
    // MacUpdater 走 Electron 原生 quitAndInstall：它先关窗口、后发 before-quit。
    // 不在这里提前立 quitting 的话，主窗口 close 会被拦成 hide，应用不退出、
    // 更新一直等用户手动关（真机回归：点「重启并应用更新」后毫无反应）。
    beforeQuitForUpdate: beginQuit,
  });
  // 托盘「检查更新…」: opens the window (the settings update row lives
  // there) and runs a manual check; failures stay silent (P13-A semantics).
  checkUpdates = () => {
    showWindow();
    void updater.checkNow();
  };

  // P13 任务 2 renderer surface (P13-B consumes the UI; the contract ships now).
  ipcMain.handle('update:status', () => lastUpdateStatus);
  ipcMain.handle('update:installNow', async () => {
    // User-confirmed path: the gate cancels in-flight runs, waits for them to
    // settle, then quits and installs. Never invoked without explicit user
    // intent from the update UI.
    try {
      await updater.installNow();
      return { ok: true as const };
    } catch (error) {
      return {
        ok: false as const,
        message: error instanceof Error ? error.message : String(error),
      };
    }
  });
  ipcMain.handle('update:checkNow', async () => {
    try {
      await updater.checkNow();
      return { ok: true as const };
    } catch (error) {
      return {
        ok: false as const,
        message: error instanceof Error ? error.message : String(error),
      };
    }
  });
  // BR-P13-002 「继续等待」: re-arms the gate's drain poll instead of parking
  // in awaiting-user forever (each confirmation grants a fresh wait budget).
  ipcMain.handle('update:keepWaiting', async () => {
    await updater.keepWaiting();
  });
  // 「取消更新」：停下本次下载并跳过该版本（相位守卫在 gate——只有
  // downloading 相位有效，其它相位的迟到点击是 no-op）。
  ipcMain.handle('update:cancelDownload', () => {
    updater.cancelDownload();
  });
  // 「下载此版本」：手动检查查到被跳过的版本（available-skipped）后，设置页
  // 的显式下载入口——移出跳过集合并手动启动下载；失败随 { ok, message } 回给
  // 渲染层提示（与 update:installNow 同型）。
  ipcMain.handle('update:downloadSkipped', async (_event, version: string) => {
    try {
      return await updater.resumeSkippedDownload(String(version));
    } catch (error) {
      return {
        ok: false as const,
        message: error instanceof Error ? error.message : String(error),
      };
    }
  });
  // dev/e2e-only seam (DCE'd from packaged builds, same mechanism as the
  // mock-LLM seeding): drives the REAL gate through evaluate() so the e2e can
  // exercise the production transition path without a real update feed.
  if (__KEPCUP_TEST_HOOKS__) {
    ipcMain.handle('update:testEvaluate', (_event, version: string) =>
      updater.gate.evaluate(String(version)),
    );
  }
  // P10: powerMonitor events travel over port B; the core re-fires schedules
  // missed while asleep (docs/dev/phases/P10-proactive.md 接口与数据). Calls
  // during a core restart window are rejected and dropped on purpose.
  powerMonitor.on('resume', () => {
    coreHost?.callPlatform('power.resume').catch(() => {});
  });
  powerMonitor.on('suspend', () => {
    coreHost?.callPlatform('power.suspend').catch(() => {});
  });
  coreHost.start();
}

// 用户可见名统一 KepCup（app-brand.ts）：dev/打包的菜单、通知、userData 目录
// 都跟随该名，与 electron-builder productName、dev 壳 Info.plist 补丁一致。
// setName 会重定默认 userData 路径——与 KEPCUP_HOME 覆盖一样，必须放在单实例
// 锁之前。
app.setName(APP_NAME);
// Windows toast 通知按 AUMID 归组到开始菜单磁贴；不设置时显示 "Electron"。
app.setAppUserModelId(APP_ID);
// e2e 固定按「减弱动态效果」运行：Playwright 的可见性 / 稳定性断言不必等
// 抽屉与弹框动画结束。手动启动（NODE_ENV 非 test）不受影响。
if (process.env.NODE_ENV === 'test') app.commandLine.appendSwitch('force-prefers-reduced-motion');

// dev/e2e（KEPCUP_HOME）：把 userData 一并隔离到数据目录下——渲染层
// localStorage、GPU 缓存与 requestSingleInstanceLock 都以 userData 为作用域，
// 多套 dev/e2e 实例互不抢占单实例锁，也不与生产实例冲突；生产（未设该环境
// 变量）保持默认 userData。必须在请求单实例锁之前设置。
if (process.env.KEPCUP_HOME) {
  app.setPath('userData', join(process.env.KEPCUP_HOME, 'userData'));
}

// 远程模式与本地实例并存：独立 userData 让单实例锁、localStorage（clientId /
// 显示名 / 草稿缓冲）与登录 Cookie 都不和本地桌面互相抢占——同一台机器上可以
// 同时开「本地壳」和「远端壳」当两个客户端测试协作（design 57）。
// T5 步骤 5（62.08 §3）：带 KEPCUP_REMOTE_PROFILE（外部启动器写的地址哈希）
// 时再细分到 <userData>/remote/<profile>——多个远程壳与本地实例互不抢占单实例
// 锁；手工启动的远程壳（无 profile）沿用既有 remote 分区，默认行为不变。必须在
// 请求单实例锁之前设置。
if (remoteMode !== null) {
  const remoteLeaf = remoteMode.profile === null ? 'remote' : join('remote', remoteMode.profile);
  app.setPath('userData', join(app.getPath('userData'), remoteLeaf));
}

// D73 P3 §7.5: the privileged `kepcup-app` scheme must be registered before `app.ready`; the
// navigation guard is installed for every webContents created from now on.
registerAppsUiScheme();
guardAllAppFrames();
// kepcup-file 子框架的滚动条兜底（协议层静态注入的保险，docs/design/47）。
watchFileAppFrameScripts();

// D94: URL Scheme 唤起（Share Extension 写完 inbox 后调用）。必须早于
// app.ready 注册——冷启动时 URL 会在 ready 之前送达。
app.on('open-url', (event, url) => {
  event.preventDefault();
  // 远程模式没有本地 core / 分享协调器：分享链接交给远端自己处理不了，直接忽略。
  if (remoteMode !== null) return;
  handleShareUrl(url);
});
// dev 下 scheme 由 Electron 壳注册（打包版由 Info.plist 的 CFBundleURLTypes
// 负责，docs/design/44-macos-share-extension.md §7.2）。只做 macOS：Windows /
// Linux 的 P0 没有分享入口（D94-10），不该往注册表 / 配置里写没人消费的 scheme。
// 远程模式也不注册：那次启动没有分享能力，不该抢走本地实例的 kepcup:// 链接。
if (remoteMode === null && !app.isPackaged && process.platform === 'darwin') {
  if (process.defaultApp && process.argv.length >= 2) {
    app.setAsDefaultProtocolClient('kepcup', process.execPath, [
      resolve(process.argv[1] as string),
    ]);
  } else {
    app.setAsDefaultProtocolClient('kepcup');
  }
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => showWindow());
  app.on('activate', () => showWindow());
  // Tray-resident: an empty listener keeps Electron from quitting when the
  // last window closes (non-macOS default). 远程模式没有托盘，关窗即退出。
  app.on('window-all-closed', () => {
    if (remoteMode !== null) app.quit();
  });
  app.on('before-quit', beginQuit);
  void app.whenReady().then(bootstrap);
}
