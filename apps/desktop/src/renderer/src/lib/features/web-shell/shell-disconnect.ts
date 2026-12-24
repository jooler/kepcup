import { ENDPOINT_KIND } from './endpoint';
import { NATIVE_SHELL, NATIVE_SHELL_HOME } from './shell';

/**
 * 原生壳（D122）的「断开回首页」动作。
 *
 * 用 location.replace(shellBack) 而非 history.go(-(history.length-1))：
 * - 移动端切层（back-navigation pushState → 关闭后 history.back）会留下前向历史项，
 *   history.length 把前向项也算进去，按 length 回退会越界变成 no-op（iOS 实测断开无反应）；
 * - replace 替换当前客户端条目且不保留前向项，不会把客户端页压栈——Android 返回键
 *   不会退回客户端页（收紧导航审查结论）；未被纳入首页条目的异常路径退化 history.back。
 *
 * shellBack 已校验为本地源（isLocalHome）；只有 web 端点的原生壳可断开；桌面
 * Electron 没有可回的原生首页，浏览器 PWA 也没有本地首页。入口在窄屏「我」页
 * （原生壳内，设备名称条目下方），不再悬浮在顶部右上角。
 */
export const CAN_DISCONNECT_TO_HOME = ENDPOINT_KIND === 'remote' && NATIVE_SHELL;

export function disconnectToShellHome(): void {
  if (!CAN_DISCONNECT_TO_HOME) return;
  if (NATIVE_SHELL_HOME !== null) {
    window.location.replace(NATIVE_SHELL_HOME);
    return;
  }
  if (history.length > 1) {
    history.back();
  }
}
