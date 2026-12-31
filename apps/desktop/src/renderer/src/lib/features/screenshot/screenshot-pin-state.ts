import type { ScreenshotPinConfig } from './screenshot-types';

/**
 * 钉图窗口的纯状态逻辑（便于单测）：
 * - `applyPinConfig`：只接受非空配置，忽略 null / undefined 回包；
 * - `applyPinClose`：关闭幂等（重复按 Esc / 点关闭只发一次 close）；
 * - `isPinDismissKey`：Esc 关闭。
 */

export function applyPinConfig(
  current: ScreenshotPinConfig | null,
  incoming: ScreenshotPinConfig | null | undefined,
): ScreenshotPinConfig | null {
  if (incoming === null || incoming === undefined) return current;
  return incoming;
}

export function applyPinClose(closing: boolean): { closing: boolean; shouldClose: boolean } {
  if (closing) return { closing: true, shouldClose: false };
  return { closing: true, shouldClose: true };
}

export function isPinDismissKey(key: string): boolean {
  return key === 'Escape';
}
