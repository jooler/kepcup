/**
 * Connect 账号切换 / 退出登录时的「账号级」状态复位登记处（2026-12-30）。
 *
 * `connectIm.restart()` 是登录 / 登出 / 切账号的统一入口；通讯录（`connectContacts`）
 * 与好友请求（`connectFriendRequests`）等由账号身份决定的数据源若不复位，旧账号的
 * `ready` 状态与列表会被当成新账号的已就绪数据（tab 计数仍显示旧账号数字、预载被
 * `ready` 跳过）。这些 store 依赖 `connectIm`，反过来直接 import 会形成循环依赖，
 * 故在此登记复位回调：各 store 模块加载时登记，`restart()` 触发统一复位。
 */

export type ConnectAccountResetHandler = () => void;

const handlers = new Set<ConnectAccountResetHandler>();

/** 登记一个账号级状态复位回调；返回注销函数（测试 / 卸载时使用）。 */
export function registerConnectAccountReset(handler: ConnectAccountResetHandler): () => void {
  handlers.add(handler);
  return () => {
    handlers.delete(handler);
  };
}

/**
 * 复位全部已登记的账号级状态。单个回调抛错不阻断其它状态复位，也不阻断账号重建。
 */
export function resetConnectAccountScopedState(): void {
  for (const handler of [...handlers]) {
    try {
      handler();
    } catch {
      // 某个状态复位失败不应拖垮账号切换流程。
    }
  }
}

/** 仅测试用：清空登记表（避免测试间残留）。 */
export function clearConnectAccountResetHandlers(): void {
  handlers.clear();
}
