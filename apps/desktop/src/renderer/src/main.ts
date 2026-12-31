import { mount } from 'svelte';
import './app.css';
import App from './App.svelte';
import WidgetWindowApp from '$lib/features/widgets/WidgetWindowApp.svelte';
import BotChatWindowApp from '$lib/features/chats/BotChatWindowApp.svelte';
import ScreenshotOverlayApp from '$lib/features/screenshot/ScreenshotOverlayApp.svelte';
import ScreenshotPinApp from '$lib/features/screenshot/ScreenshotPinApp.svelte';
import { isWidgetWindowLocation } from '$lib/features/widgets/widget-window-mode';
import { isBotChatWindowLocation } from '$lib/features/chats/bot-chat-window-mode';
import { isScreenshotOverlayLocation } from '$lib/features/screenshot/screenshot-overlay-mode';
import { isScreenshotPinLocation } from '$lib/features/screenshot/screenshot-pin-mode';
import { core } from '$lib/rpc/client.svelte';
import { setupWindowControlsOverlay } from '$lib/features/shell/window-controls-overlay';
import { CHAT_DISPLAY_TOGGLE_KEYS } from '$lib/features/chats/chat-display';
import { chatDisplay } from '$lib/features/chats/chat-display.svelte';

// macOS 毛玻璃（app.css「vibrancy」块）：主进程对 darwin 主窗口开了 vibrancy，
// 渲染层据此把 html/body 透明、侧栏改半透明。必须在 mount 前打标，首帧即生效。
// Bot 对话独立窗口没有 vibrancy（无侧栏），不能把 html/body 打成透明——否则
// 不透明内容之外会透出窗口默认底色。
if (
  !isBotChatWindowLocation() &&
  !isScreenshotOverlayLocation() &&
  !isScreenshotPinLocation() &&
  /Mac/i.test(navigator.platform)
) {
  document.documentElement.classList.add('platform-mac');
}

// Windows 亚克力毛玻璃（app.css「acrylic」块）：主进程对 Win11 22H2+ 窗口开了
// backgroundMaterial（注释见 main/window.ts），材质标记经 additionalArguments →
// preload 同步传来，据此把 html/body 透明、侧栏改半透明。必须在 mount 前打标，
// 首帧即生效；系统「透明效果」关闭时由 prefers-reduced-transparency 自动回退。
if (window.kepcup.windowMaterial === 'acrylic') {
  document.documentElement.classList.add('platform-win-acrylic');
}

// Windows / Linux 原生 caption 三键（titleBarOverlay，window-controls-overlay.ts）：
// 同样在 mount 前发布几何（--wco-inset-end / html.wco），首帧顶栏就让位。
// 截图框选 overlay 是无边框全屏窗口，不参与让位。
if (!isScreenshotOverlayLocation() && !isScreenshotPinLocation()) setupWindowControlsOverlay();

// e2e seam (dead-code-eliminated from packaged builds, like the dev status bar): lets a spec
// drive core RPC from the page, e.g. to register a fake MCP server without clicking through settings.
if (__KEPCUP_TEST_HOOKS__) {
  (
    window as unknown as { __kepcupRpc: (method: string, input?: unknown) => Promise<unknown> }
  ).__kepcupRpc = (method, input) => core.call(method, input);
  // e2e 重启前冲刷 composer 草稿 IndexedDB，避免防抖/在途 put 被 app.close 砍掉。
  void import('$lib/features/chats/composer-drafts.svelte').then(({ composerDrafts }) => {
    (
      window as unknown as { __kepcupFlushComposerDrafts: () => Promise<void> }
    ).__kepcupFlushComposerDrafts = () => composerDrafts.flush();
  });
  // 对话信息展示：通知 / 回执 / 日程等默认隐藏。e2e 要断言这些气泡，
  // 在真 e2e 里全部打开（window.kepcup.isE2e 由主进程按 NODE_ENV=test 注入；
  // pnpm dev 下为 false，不覆盖用户自己的勾选）。打包产物里这段会被 DCE 掉。
  if (window.kepcup.isE2e) {
    for (const key of CHAT_DISPLAY_TOGGLE_KEYS) chatDisplay.set(key, true);
  }
}

// 组件「在新窗口打开」（widget-window.md §4.4）：`?kcWindow=widget` 的页面在挂载点
// 直接分流到 WidgetWindowApp——主壳的模块图（chat / shell / settings 等 store 与
// 全局浮层）整段不加载，组件窗口只有 MicroAppChrome + WidgetRuntime。
// Bot 对话独立窗口（`?kcWindow=bot&botId=…`）同理分流到 BotChatWindowApp：只挂
// 该 Bot 的对话组件，无左栏 / 右栏 / 全局浮层。
// 截图框选 overlay（`?kcWindow=screenshot`）同样分流：不挂主壳 / store，只渲染
// 全屏选区层（ScreenshotOverlayApp）；钉图窗口（`?kcWindow=screenshot-pin`）只渲染
// 置顶图像（ScreenshotPinApp）。
const rootComponent = isScreenshotOverlayLocation()
  ? ScreenshotOverlayApp
  : isScreenshotPinLocation()
    ? ScreenshotPinApp
    : isWidgetWindowLocation()
      ? WidgetWindowApp
      : isBotChatWindowLocation()
        ? BotChatWindowApp
        : App;
const app = mount(rootComponent, {
  target: document.getElementById('app')!,
});

export default app;
