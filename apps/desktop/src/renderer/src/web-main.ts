import { installWebShim } from '$lib/features/web-shell/web-shim';
// 纯叶子模块(不读 window.kepcup,只读 location.search):静态 import 不受「垫片
// 必须先行」的顺序约束(见下)。
import { NATIVE_SHELL } from '$lib/features/web-shell/shell';

/**
 * web 构建入口（D96 WP5）：与 Electron 共用同一份 renderer（main.ts / App.svelte），
 * 区别只有前置的 `window.kepcup` 垫片与 PWA 壳（SW 注册 / 安装引导）。
 *
 * 顺序是这里的关键：静态 import 会被提升到本文件任何语句之前执行，而垫片必须
 * 先于任何 renderer 模块打标（endpoint.ts 等在模块加载期就读 `window.kepcup`）。
 * 因此本文件除 web-shim（纯函数模块，自身不读 window.kepcup）外，一律动态 import。
 */

installWebShim(__KEPCUP_WEB_VERSION__);

// 原生壳标记（D122）：安全区让位只在壳内生效。Capacitor WKWebView 的
// display-mode 不是 standalone，app.css 的 PWA 安全区块不会命中；用类名让
// 壳内页面始终按 viewport-fit=cover 的刘海 / 手势条布局让位。
if (NATIVE_SHELL) document.documentElement.classList.add('kepcup-native-shell');

// lang 标注跟随运行时 locale（审查修复：静态 html 固定 zh-CN 会误导 en-US 用户的
// 辅助技术；i18n 初始化前先用浏览器语言兜底）。
document.documentElement.lang = navigator.language.startsWith('zh') ? 'zh-CN' : 'en-US';

// Service Worker：P0 只做静态壳缓存（sw.js），失败静默——PWA 是增强而非前提。
// 原生壳里跳过（D122）：iOS WKWebView 没有 SW，Android WebView 里 PWA 缓存也无意义。
if ('serviceWorker' in navigator && !NATIVE_SHELL) {
  window.addEventListener('load', () => {
    void navigator.serviceWorker.register('/sw.js').catch(() => {});
  });
}

// 安装引导：捕获 beforeinstallprompt（浏览器在用户可安装时发一次），转交给
// Gate 出「添加到主屏幕」按钮。事件可能在模块加载前到达，先暂存再冲账。
let queuedInstallEvent: Event | null = null;
window.addEventListener('beforeinstallprompt', (event) => {
  event.preventDefault();
  queuedInstallEvent = event;
});

void Promise.all([
  import('./main'),
  import('$lib/features/web-shell/gate.svelte'),
  import('$lib/features/web-shell/push-token'),
  import('$lib/rpc/client.svelte'),
]).then(([, gate, pushToken, client]) => {
  if (queuedInstallEvent !== null) gate.webGate.captureInstallPrompt(queuedInstallEvent);
  window.addEventListener('appinstalled', () => gate.webGate.markInstalled());
  // 原生壳推送（iOS APNs）：把拿到的 device token 经配对连接上报给 anchor
  // （anchor 在授权请求时经官方中转发推送）。非原生壳（无桥）零行为。
  const bridge = pushToken.getNativePushBridge();
  if (bridge !== null) {
    pushToken.startPushTokenReporter({
      bridge,
      onConnected: (handler) => client.core.onConnected(handler),
      isConnected: () => client.core.connection === 'connected',
      report: (input) => client.core.call('remote.registerPushToken', input),
    });
  }
});
