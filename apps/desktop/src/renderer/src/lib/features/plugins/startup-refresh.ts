export type StartupRefreshLogger = (message: string, error: unknown) => void;

/**
 * 「应用启动完成后的后台插件目录刷新 + 更新检查」一次性触发器：返回的函数重复调用只
 * 执行第一次；刷新在后台运行，不阻塞启动流程；同步 throw / 异步 rejection（离线、
 * 服务端不支持等）都只记日志，不弹 toast 打扰用户。
 *
 * 工厂形式便于单测验证「只触发一次」「失败静默」；真实入口见 `plugins-startup.ts`
 * 的 `runStartupPluginRefresh`（绑定 `plugins.refreshMarket()`）。
 */
export function createStartupPluginRefresh(
  refresh: () => Promise<void>,
  log: StartupRefreshLogger = (message, error) => console.error(message, error),
): () => void {
  let triggered = false;
  return () => {
    if (triggered) return;
    triggered = true;
    try {
      void Promise.resolve(refresh()).catch((error) =>
        log('[plugins] startup refresh failed', error),
      );
    } catch (error) {
      log('[plugins] startup refresh failed', error);
    }
  };
}
