import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';

/**
 * 左栏 Bot 双击「摘出独立对话窗口」的接线守卫：
 * - 主进程：注册 window:openBotChat（按 botId 去重）/ window:openMainSettings，独立窗口
 *   纳入 sendAppPort / core 状态转发 / before-quit 关闭 / WCO 字形色同步；
 * - 窗口外观：electron 装配用 botChatWindowChrome（mac hiddenInset、win/linux hidden +
 *   titleBarOverlay），不给独立窗口开 vibrancy / acrylic，按 Bot 记忆窗口状态；
 * - 渲染端：main.ts 按 ?kcWindow=bot 分流 BotChatWindowApp（且不打 platform-mac 透明标），
 *   ChatView detached 自绘标题栏（药丸去点击 + 权限按钮右侧）、左栏条目双击、
 *   AppSidebar 不破坏单击切会话；
 * - 独立窗口只渲染对话组件（无 AppSidebar / RightPanel），设置深链交给主窗口。
 */
function repoFile(relative: string): string {
  return readFileSync(new URL(relative, import.meta.url), 'utf8');
}

describe('主进程接线', () => {
  const index = repoFile('../../../../../main/index.ts');
  const preload = repoFile('../../../../../preload/index.ts');
  const electron = repoFile('../../../../../main/bot-chat-window-electron.ts');

  test('index.ts 注册独立对话窗口 host 与 IPC，并纳入退出 / 端口 / core 状态广播', () => {
    expect(index).toContain("from './bot-chat-window'");
    expect(index).toContain("from './bot-chat-window-electron'");
    expect(index).toContain('new BotChatWindowHost(');
    expect(index).toContain("ipcMain.handle(\n    'window:openBotChat'");
    expect(index).toContain("ipcMain.handle('window:openMainSettings'");
    // 退出关闭
    const beginQuit = index.slice(
      index.indexOf('function beginQuit'),
      index.indexOf('function showWindow'),
    );
    expect(beginQuit).toContain('botChatWindows?.closeAll()');
    // 端口 A 广播（core 重启 / 窗口加载）
    const sendAppPort = index.slice(
      index.indexOf('function sendAppPort'),
      index.indexOf('async function quitApp'),
    );
    expect(sendAppPort).toContain('botChatWindows?.eachWindow');
    // core 进程状态转发
    const ensureWindow = index.slice(
      index.indexOf('function ensureWindow'),
      index.indexOf('function sendAppPort'),
    );
    expect(ensureWindow).toContain('botChatWindows?.eachWindow');
    // WCO 字形色同步覆盖独立窗口
    const themeBlock = index.slice(
      index.indexOf("nativeTheme.on('updated'"),
      index.indexOf("ipcMain.handle('shell:openLogsDir'"),
    );
    expect(themeBlock).toContain('botChatWindows?.eachWindow');
    // 主窗口设置深链：加载完成前的暂存补发
    expect(index).toContain("window?.webContents.send('open-settings', pending)");
  });

  test('electron 装配用平台标题栏纯函数 + 按 Bot 记忆窗口状态，不开 vibrancy/acrylic', () => {
    expect(electron).toContain(
      'botChatWindowChrome(process.platform, nativeTheme.shouldUseDarkColors)',
    );
    expect(electron).toContain('botChatWindowStateFileName(input.botId)');
    expect(electron).toContain('resolveWindowOptions(saved, displays');
    expect(electron).not.toContain('vibrancy');
    expect(electron).not.toContain('backgroundMaterial');
    expect(electron).not.toContain('--kepcup-window-material');
    // 顶部自绘标题栏由渲染层承担：导航拦截与窗口打开拦截照组件窗口先例
    expect(electron).toContain('setWindowOpenHandler');
    expect(electron).toContain('did-finish-load');
  });

  test('preload 暴露 openBotChatWindow / openMainSettings / onOpenSettings', () => {
    expect(preload).toContain('openBotChatWindow:');
    expect(preload).toContain("ipcRenderer.invoke('window:openBotChat', input)");
    expect(preload).toContain('openMainSettings:');
    expect(preload).toContain("ipcRenderer.invoke('window:openMainSettings', input)");
    expect(preload).toContain("ipcRenderer.on('open-settings'");
  });
});

describe('渲染端接线', () => {
  const main = repoFile('../../../main.ts');
  const app = repoFile('../../../App.svelte');
  const chatView = repoFile('./ChatView.svelte');
  const sidebar = repoFile('../sidebar/AppSidebar.svelte');
  const botWindowApp = repoFile('./BotChatWindowApp.svelte');

  test('main.ts：?kcWindow=bot 分流到 BotChatWindowApp；独立窗口不打 platform-mac 透明标', () => {
    expect(main).toContain(
      "import BotChatWindowApp from '$lib/features/chats/BotChatWindowApp.svelte'",
    );
    expect(main).toContain('isBotChatWindowLocation()');
    expect(main).toContain('BotChatWindowApp');
    expect(main).toContain(
      "import { isScreenshotPinLocation } from '$lib/features/screenshot/screenshot-pin-mode'",
    );
    expect(main).toContain(
      "if (\n  !isBotChatWindowLocation() &&\n  !isScreenshotOverlayLocation() &&\n  !isScreenshotPinLocation() &&\n  /Mac/i.test(navigator.platform)\n) {",
    );
  });

  test('ChatView detached：自绘标题栏 + 药丸去点击 + 权限按钮右侧', () => {
    expect(chatView).toContain('let { detached = false }: { detached?: boolean } = $props();');
    expect(chatView).toContain('detachedChatHeaderLayout({ isMac })');
    expect(chatView).toContain('detachedChatHeaderClasses(layout)');
    expect(chatView).toContain('data-testid="detached-chat-header"');
    expect(chatView).toContain('data-pill-placement={detachedHeader.layout.pillPlacement}');
    // 独立窗口药丸是静态 div（不再是 Button、不挂 onclick 切右栏），权限按钮在右侧容器里
    const pillStart = chatView.indexOf('{#snippet detachedBotPill()}');
    expect(pillStart).toBeGreaterThan(-1);
    const pill = chatView.slice(pillStart, chatView.indexOf('{/snippet}', pillStart));
    expect(pill).toContain('<div');
    expect(pill).toContain('data-testid="detached-bot-pill"');
    expect(pill).toContain('data-interactive="false"');
    expect(pill).not.toContain('<Button');
    expect(pill).not.toContain('onclick');
    expect(pill).not.toContain('right-panel-toggle');
    // 独立窗口分支里权限菜单放在 permissionWrap（右侧）中
    const detachedBranch = chatView.slice(
      chatView.indexOf('{#if detachedHeader !== null}'),
      chatView.indexOf('{:else}', chatView.indexOf('{#if detachedHeader !== null}')),
    );
    expect(detachedBranch).toContain('detachedHeader.classes.permissionWrap');
    expect(detachedBranch).toContain('<PermissionModeMenu');
    expect(detachedBranch).toContain('{@render detachedBotPill()}');
    // 独立窗口抑制窄屏分支（没有 NarrowShell / 返回列表）
    expect(chatView).toContain('const narrow = $derived(!detached && narrowLayout.narrow);');
  });

  test('AppSidebar：左栏 Bot 条目双击调用 openBotChatWindow，单击 select 保留', () => {
    expect(sidebar).toContain('detachedBotWindowRequest');
    expect(sidebar).toContain('window.kepcup.openBotChatWindow(request)');
    expect(sidebar).toContain('ondblclick={(event) => {');
    // 展开行与折叠图标模式两处都接了双击
    expect(sidebar.match(/openBotInWindow\(conversation\)/g)?.length ?? 0).toBeGreaterThanOrEqual(
      2,
    );
    expect(sidebar).toContain('onclick={() => void selectConversation(conversation.id)}');
  });

  test('BotChatWindowApp：只挂对话组件与二级浮层，无左栏 / 右栏 / 设置页', () => {
    expect(botWindowApp).toContain('<ChatView detached />');
    expect(botWindowApp).toContain("setMessageViewerHost('chats')");
    expect(botWindowApp).toContain('sidebarLayout.setWithoutSidebar()');
    expect(botWindowApp).toContain('void core.start()');
    expect(botWindowApp).toContain('chat.main.open(');
    expect(botWindowApp).toContain("core.call('conversations.openDirect'");
    expect(botWindowApp).toContain('window.kepcup.openMainSettings({ section, anchor })');
    expect(botWindowApp).not.toContain('AppSidebar');
    expect(botWindowApp).not.toContain('RightPanel');
    expect(botWindowApp).not.toContain('SettingsPage');
    expect(botWindowApp).not.toContain('ChatsArea.svelte');
    // 主窗口与设置页 handoff 接收端
    expect(app).toContain('window.kepcup.onOpenSettings');
    expect(app).toContain('shell.openExtensionCenter');
  });

  test('BotChatWindowApp：根包 Tooltip.Provider（消息行 Tooltip.Root 的上下文来源）', () => {
    // 主窗口由 Sidebar.Provider / NarrowShell 提供该上下文；独立窗口两者都不挂，
    // 缺 provider 时 ChatMessageRow 的 Tooltip 取上下文直接抛错。
    expect(botWindowApp).toContain(
      "import * as Tooltip from '$lib/components/ui/tooltip/index.js';",
    );
    // 只看模板段（排除 <script> 内的注释），且要求唯一：删掉包裹或只留 import 都会失败。
    const markup = botWindowApp.slice(botWindowApp.indexOf('</script>'));
    expect(markup.match(/<Tooltip\.Provider delayDuration=\{0\}>/g)?.length ?? 0).toBe(1);
    const start = markup.indexOf('<Tooltip.Provider delayDuration={0}>');
    const end = markup.indexOf('</Tooltip.Provider>');
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const providerBody = markup.slice(start, end);
    expect(providerBody).toContain('<ChatView detached />');
    expect(providerBody).toContain('data-testid="bot-chat-window"');
    expect(providerBody).toContain('<Toaster position="bottom-right" />');
  });

  test('web 垫片提供 no-op 方法（不因桌面能力缺失抛错）', () => {
    const shim = repoFile('../web-shell/web-shim.ts');
    expect(shim).toContain('openBotChatWindow: () => Promise.resolve({ opened: false })');
    expect(shim).toContain('openMainSettings: () => Promise.resolve({ ok: false })');
    expect(shim).toContain('onOpenSettings: () => unbind');
  });
});
