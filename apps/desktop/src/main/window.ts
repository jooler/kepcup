import { release } from 'node:os';
import { join } from 'node:path';
import {
  app,
  BrowserWindow,
  nativeImage,
  nativeTheme,
  screen,
  shell,
  type BrowserWindowConstructorOptions,
} from 'electron';
import { E2E_ARGV } from '../e2e-argv';
import { APP_NAME, appIconPath } from './app-brand';
import { DEVTOOLS_ENABLED } from './devtools';
import { E2E_RUN } from './e2e-run';
import { isHttpUrl } from './remote-mode';
import {
  captureWindowState,
  loadWindowState,
  MIN_WINDOW_HEIGHT,
  MIN_WINDOW_WIDTH,
  resolveWindowOptions,
  saveWindowState,
  WINDOW_STATE_FILE,
} from './window-state';

export interface MainWindowOptions {
  /** 本地模式挂 preload（IPC / 端口交接）；远程模式为 null——页面自带 web 垫片。 */
  preloadPath: string | null;
  isQuitting: () => boolean;
  /** 远程模式（design 49 §7）：加载该 URL，渲染层按 web 端点启动。 */
  remoteUrl?: string;
  /** 远程模式：同源之外的 http(s) 跳转 / window.open 交给系统浏览器。 */
  openExternalLinks?: boolean;
  /** 远程模式：关窗即退出（没有本地 core 与托盘常驻语义）。 */
  quitOnClose?: boolean;
}

const SAVE_DEBOUNCE_MS = 400;

/**
 * Windows 11 22H2+（build 22621）才有 DWM 亚克力材质，低版本下 backgroundMaterial
 * 会被 Electron 静默忽略，需按 build 号判定。os.release() 返回 "10.0.22631" 形态。
 */
function windowsBackdropMaterial(): 'acrylic' | 'opaque' {
  if (process.platform !== 'win32') return 'opaque';
  const build = Number.parseInt(release().split('.')[2] ?? '', 10);
  return Number.isFinite(build) && build >= 22621 ? 'acrylic' : 'opaque';
}

export function createMainWindow(options: MainWindowOptions): BrowserWindow {
  // 渲染进程启动参数（preload 同步读取，避免异步 IPC）：
  // - Windows 亚克力（下面 win32 分支开启后）：渲染层首帧即可打标，避免透明化闪色；
  // - e2e 标记：渲染层据此只对真 e2e 打开界面测试缝（见 e2e-run.ts），
  //   dev 下 `window.kepcup.isE2e` 为 false，不覆盖用户状态。
  const rendererArguments = [
    ...(windowsBackdropMaterial() === 'acrylic' ? ['--kepcup-window-material=acrylic'] : []),
    ...(E2E_RUN ? [E2E_ARGV] : []),
  ];
  const webPreferences: BrowserWindowConstructorOptions['webPreferences'] = {
    ...(options.preloadPath !== null ? { preload: options.preloadPath } : {}),
    sandbox: true,
    contextIsolation: true,
    nodeIntegration: false,
    // 生产构建不开放 DevTools（见 devtools.ts）。
    devTools: DEVTOOLS_ENABLED,
    // Chromium 内置 PDF 查看器是 plugin：对话文件卡里的 PDF 直接 <embed>
    // 在覆盖层查看（不弹外部应用）。只启用 Electron 自带的查看器，不装第三方插件。
    plugins: true,
    ...(rendererArguments.length > 0 ? { additionalArguments: rendererArguments } : {}),
  };

  const statePath = join(app.getPath('userData'), WINDOW_STATE_FILE);
  const saved = loadWindowState(statePath);
  const displays = screen.getAllDisplays().map((d) => d.bounds);
  const resolved = resolveWindowOptions(saved, displays, {
    minWidth: MIN_WINDOW_WIDTH,
    minHeight: MIN_WINDOW_HEIGHT,
  });

  const win = new BrowserWindow({
    width: resolved.width,
    height: resolved.height,
    ...(resolved.x !== undefined && resolved.y !== undefined
      ? { x: resolved.x, y: resolved.y }
      : {}),
    // 允许窄到手机宽度（375）：扩展中心等弹框在小窗口仍可用，不再按桌面布局设下限。
    // 窄屏形态在 <640 进入（≥680 退出，滞回）；680 以上的宽屏区间由渲染端保证对话可用宽度：
    // 侧栏宽度按窗口夹取、右栏在窗口中窄时改固定宽覆盖抽屉（nextPanelDrawer），
    // 并排只在窗口够宽时出现（renderer sidebar-layout.ts）。
    minWidth: MIN_WINDOW_WIDTH,
    minHeight: MIN_WINDOW_HEIGHT,
    show: false,
    title: APP_NAME,
    // win/linux：dev 窗口图标继承 electron.exe 的通用图标，任务栏/Alt-Tab 会
    // 显示错误品牌，显式指定仓库主图标；打包版由 exe 资源自带，无需设置
    //（macOS 窗口无独立图标概念，走 bundle 图标）。
    ...(process.platform !== 'darwin' && !app.isPackaged
      ? { icon: nativeImage.createFromPath(appIconPath()) }
      : {}),
    autoHideMenuBar: true,
    // macOS: hide the native title bar but keep the system traffic lights
    // inset over the content — the window keeps its native border, rounded
    // corners and shadow; the sidebar header doubles as the drag region.
    // Vibrancy: a native sidebar-material blur sits behind the web contents
    // (the frosted-glass look). The renderer keeps html/body transparent and
    // paints only the sidebar translucent so the material shows through there
    // (app.css "vibrancy" block); everything else stays opaque.
    //
    // Windows / Linux: same shape as the mac side (title bar hidden, content
    // drags via the renderer's app-region classes), but the window stays a
    // framed window — NOT frame:false — so the OS border, rounded corners and
    // drop shadow are untouched（linux 走 GTK/Chromium 的 CSD，原生框观感一致）.
    // The three caption buttons come from the Window Controls Overlay
    // (titleBarOverlay): Chromium draws them as native caption buttons
    // (native hover/click behavior, and on Win11 hovering the maximize button
    // pops the Snap Layouts flyout because the hit-test returns HTMAXBUTTON —
    // self-drawn buttons cannot do this). The overlay background is fully
    // transparent so the buttons sit on top of whatever the window paints
    // there (headers, gradients, overlays) with no color seam; the glyph color
    // follows nativeTheme, resynced in main/index.ts when the app theme moves
    //（linux 端 titleBarOverlay 不支持 symbolColor —— 官方文档标注仅
    // Windows 可定制，字形色随系统主题，故构造时只给透明底色）.
    // Renderer-side geometry inset for content under the button strip:
    // app.css "wco-inset-end" block + window-controls-overlay.ts.
    //
    // Windows: Win11 22H2+ 衬一层原生亚克力（对应 mac 的 vibrancy 毛玻璃，能实
    // 时模糊看到下层内容；Mica/云母只取桌面壁纸，不是这里要的）。不要
    // transparent:true —— 会失去最大化，且首帧不生效/黑帧（electron#39959）；
    // backgroundColor 全透明让未绘制的合成区透出材质即可。系统「透明效果」关
    // 闭/省电/低配硬件时 DWM 自动作纯色，渲染层由 prefers-reduced-transparency
    // 降级回不透明（app.css「acrylic」块）。已知边界：拖拽最大化/还原路径上
    // 材质偶发丢失、圆角不一致（electron#46753），上游 bug，回退不致命。
    ...(process.platform === 'darwin'
      ? {
          titleBarStyle: 'hiddenInset' as const,
          // hiddenInset 默认红绿灯位置是 { x: 12, y: 12 }，整体右移、下移各 4px。
          trafficLightPosition: { x: 12, y: 12 } as const,
          vibrancy: 'sidebar' as const,
        }
      : {
          titleBarStyle: 'hidden' as const,
          titleBarOverlay:
            process.platform === 'win32'
              ? {
                  color: '#00000000',
                  symbolColor: nativeTheme.shouldUseDarkColors ? '#FFFFFF' : '#000000',
                }
              : { color: '#00000000' },
          ...(windowsBackdropMaterial() === 'acrylic'
            ? { backgroundColor: '#00000000' as const, backgroundMaterial: 'acrylic' as const }
            : {}),
        }),
    webPreferences,
  });

  if (resolved.maximized) {
    win.maximize();
  }

  let saveTimer: ReturnType<typeof setTimeout> | null = null;

  const persist = (): void => {
    const state = captureWindowState(win);
    if (!state) return;
    try {
      saveWindowState(statePath, state);
    } catch {
      // Disk full / permissions — next successful save will overwrite.
    }
  };

  const persistSoon = (): void => {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveTimer = null;
      persist();
    }, SAVE_DEBOUNCE_MS);
  };

  const persistNow = (): void => {
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    persist();
  };

  win.on('resize', persistSoon);
  win.on('move', persistSoon);
  win.on('maximize', persistSoon);
  win.on('unmaximize', persistSoon);

  win.on('ready-to-show', () => {
    // e2e：钉住内容区宽度。Windows CI / 小工作区可能把默认 1280 外框收进
    // 覆盖抽屉区间（默认侧栏下对话可用宽 < 680，约 innerWidth < 1432），
    // 抽屉遮罩会挡住 composer，打开右栏后再发消息的用例会超时。
    //
    // 只在真 e2e 生效（E2E_RUN）：ready-to-show 每次渲染层刷新都会重发，dev 里
    // 照样钉尺寸会把用户调好的窗口高度每次刷新重置成 900 并写进 window-state.json。
    if (E2E_RUN) win.setContentSize(1600, 900);
    win.show();
    if (E2E_RUN) win.setContentSize(1600, 900);
  });

  // Tray-resident: closing the window only hides it (02-architecture.md).
  // Persist before hide/destroy so the next show/launch restores this frame.
  // 远程模式没有托盘与本地 core，关窗即退出（window-all-closed → app.quit()）。
  win.on('close', (event) => {
    persistNow();
    if (options.quitOnClose === true) return;
    if (!options.isQuitting()) {
      event.preventDefault();
      win.hide();
    }
  });

  // 本地内容只允许自身 URL。远程模式（design 49 §7）额外放行同源导航，跨源 http(s)
  // 交给系统浏览器——web 端点没有 shell:openExternal 的 IPC，页面里的外链只能这样出去。
  const remoteOrigin =
    options.remoteUrl !== undefined ? new URL(options.remoteUrl).origin : null;
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (options.openExternalLinks === true && isHttpUrl(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (event, url) => {
    if (url === win.webContents.getURL()) return;
    if (remoteOrigin !== null) {
      try {
        if (new URL(url).origin === remoteOrigin) return;
      } catch {
        // 非法 URL 落到下面的统一拦截。
      }
      if (options.openExternalLinks === true && isHttpUrl(url)) void shell.openExternal(url);
    }
    event.preventDefault();
  });

  if (options.remoteUrl !== undefined) {
    void win.loadURL(options.remoteUrl);
  } else if (!app.isPackaged && process.env['ELECTRON_RENDERER_URL']) {
    void win.loadURL(process.env['ELECTRON_RENDERER_URL']);
  } else {
    void win.loadFile(join(__dirname, '../renderer/index.html'));
  }

  return win;
}
