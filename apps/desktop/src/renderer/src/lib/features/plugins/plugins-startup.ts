import { plugins } from './plugins.svelte';
import { createStartupPluginRefresh } from './startup-refresh';

export { createStartupPluginRefresh } from './startup-refresh';
export type { StartupRefreshLogger } from './startup-refresh';

/**
 * 每次应用启动（渲染进程启动）在启动完成后调用一次：后台刷新插件市场索引并重载
 * 市场 / 已安装列表（与用户手动「检查更新」等价，`plugins.refreshMarket()` 内部共享
 * 在途 Promise，并发时只发一次刷新请求）。失败只记日志，不弹错误打扰用户。
 */
export const runStartupPluginRefresh = createStartupPluginRefresh(() => plugins.refreshMarket());
