import { join } from 'node:path';
import {
  app,
  BrowserWindow,
  nativeImage,
  nativeTheme,
  screen,
  type BrowserWindowConstructorOptions,
} from 'electron';
import { E2E_ARGV } from '../e2e-argv';
import { APP_NAME, appIconPath } from './app-brand';
import {
  botChatWindowChrome,
  botChatWindowStateFileName,
  type BotChatWindowCreateInput,
  type BotChatWindowLike,
} from './bot-chat-window';
import { DEVTOOLS_ENABLED } from './devtools';
import { E2E_RUN } from './e2e-run';
import {
  captureWindowState,
  loadWindowState,
  resolveWindowOptions,
  saveWindowState,
} from './window-state';

const SAVE_DEBOUNCE_MS = 400;

/**
 * Bot 对话独立窗口的 Electron 装配（纯逻辑在 bot-chat-window.ts，拆文件是因为
 * 主进程单测约定：被测模块不得 import electron 运行时）。
 *
 * 与主窗口同款 webPreferences（preload / sandbox / contextIsolation / 无
 * nodeIntegration / PDF 查看器），标题栏走主进程原生分支（macOS hiddenInset、
 * Windows / Linux hidden + titleBarOverlay），保留系统边框 / 圆角 / 阴影与原生
 * 三键；标题栏区域由渲染层自绘（ChatView detached 头部即拖拽区）。窗口关闭即
 * 销毁（不像主窗口收进托盘），位置 / 尺寸按 Bot 分别记忆。
 */
export function createBotChatWindow(input: BotChatWindowCreateInput): BotChatWindowLike {
  const statePath = join(app.getPath('userData'), botChatWindowStateFileName(input.botId));
  const saved = loadWindowState(statePath);
  const displays = screen.getAllDisplays().map((d) => d.bounds);
  const resolved = resolveWindowOptions(saved, displays, {
    minWidth: input.minWidth,
    minHeight: input.minHeight,
    defaultWidth: input.width,
    defaultHeight: input.height,
  });

  const rendererArguments = [...(E2E_RUN ? [E2E_ARGV] : [])];
  const webPreferences: BrowserWindowConstructorOptions['webPreferences'] = {
    preload: input.preloadPath,
    sandbox: true,
    contextIsolation: true,
    nodeIntegration: false,
    devTools: DEVTOOLS_ENABLED,
    // 与主窗口一致：对话文件卡里的 PDF 用 Electron 内置查看器直接预览。
    plugins: true,
    ...(rendererArguments.length > 0 ? { additionalArguments: rendererArguments } : {}),
  };

  const win = new BrowserWindow({
    width: resolved.width,
    height: resolved.height,
    ...(resolved.x !== undefined && resolved.y !== undefined
      ? { x: resolved.x, y: resolved.y }
      : {}),
    minWidth: input.minWidth,
    minHeight: input.minHeight,
    show: false,
    title: input.title || APP_NAME,
    // win/linux dev：任务栏 / Alt-Tab 继承 electron.exe 图标会显示错误品牌，
    // 与主窗口一致显式带上仓库主图标（打包版由 exe 资源自带）。
    ...(process.platform !== 'darwin' && !app.isPackaged
      ? { icon: nativeImage.createFromPath(appIconPath()) }
      : {}),
    autoHideMenuBar: true,
    ...botChatWindowChrome(process.platform, nativeTheme.shouldUseDarkColors),
    webPreferences,
  });

  if (resolved.maximized) win.maximize();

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
  win.on('close', persistNow);

  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  // 主框架不许跳离渲染入口（query 参数决定的窗口形态靠它）；kepcup-app 子框架
  // 的导航拦截由 guardAllAppFrames 全局兜底。
  win.webContents.on('will-navigate', (event) => event.preventDefault());
  win.webContents.on('did-finish-load', () => input.onDidLoad(win));
  win.once('ready-to-show', () => win.show());

  if (input.target.kind === 'url') void win.loadURL(input.target.url);
  else void win.loadFile(input.target.path, { query: input.target.query });

  return win;
}
