import type { MessageKey } from '$lib/i18n';
import type { ScreenshotErrorCode } from './screenshot-types';

/**
 * 截图结果 → Composer 待发送附件（与「选择本地文件」/ 粘贴同一路径：`uploadFiles`）。
 * 以及截图失败错误码 → toast 文案（纯逻辑，便于单测）。
 */

export const SCREENSHOT_PNG_DATA_URL_PREFIX = 'data:image/png;base64,';

const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;
const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47] as const;

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

/** `screenshot-YYYYMMDD-HHmmss.png`（本地时间）。 */
export function screenshotFileName(now: Date = new Date()): string {
  const date = `${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}`;
  const time = `${pad2(now.getHours())}${pad2(now.getMinutes())}${pad2(now.getSeconds())}`;
  return `screenshot-${date}-${time}.png`;
}

/** 把主进程回传的 PNG data URL 转成 File（附件上传 / Connect 附件发送共用）；非法返回 null。 */
export function screenshotDataUrlToFile(dataUrl: string, now: Date = new Date()): File | null {
  if (!dataUrl.startsWith(SCREENSHOT_PNG_DATA_URL_PREFIX)) return null;
  const base64 = dataUrl.slice(SCREENSHOT_PNG_DATA_URL_PREFIX.length);
  // 与主进程校验同口径：标准 base64 字符集/长度 + 解码后 PNG 魔数。
  if (base64.length === 0 || base64.length % 4 !== 0) return null;
  if (!BASE64_PATTERN.test(base64)) return null;
  let binary: string;
  try {
    binary = atob(base64);
  } catch {
    return null;
  }
  if (binary.length < PNG_MAGIC.length) return null;
  for (let index = 0; index < PNG_MAGIC.length; index++) {
    if (binary.charCodeAt(index) !== PNG_MAGIC[index]) return null;
  }
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) {
    bytes[index] = binary.charCodeAt(index);
  }
  return new File([bytes], screenshotFileName(now), { type: 'image/png' });
}

export type ScreenshotErrorNotice =
  | { kind: 'permission-denied'; messageKey: MessageKey; actionKey: MessageKey }
  | { kind: 'busy'; messageKey: MessageKey }
  | { kind: 'unsupported'; messageKey: MessageKey }
  | { kind: 'failed'; messageKey: MessageKey; reason: string };

/**
 * 截图失败 → 用户可见提示：
 * - macOS 屏幕录制权限缺失：固定文案 + 「打开系统设置」动作；
 * - 进行中 / 不支持：固定文案；
 * - 其余失败：带主进程 message 的通用失败文案。
 */
export function screenshotErrorNotice(
  errorCode: ScreenshotErrorCode,
  message: string,
): ScreenshotErrorNotice {
  switch (errorCode) {
    case 'permission-denied':
      return {
        kind: 'permission-denied',
        messageKey: 'composer.screenshotPermissionDenied',
        actionKey: 'composer.screenshotOpenSettings',
      };
    case 'busy':
      return { kind: 'busy', messageKey: 'composer.screenshotBusy' };
    case 'unsupported':
      return { kind: 'unsupported', messageKey: 'composer.screenshotUnavailable' };
    default:
      return {
        kind: 'failed',
        messageKey: 'composer.screenshotFailed',
        reason: message.trim(),
      };
  }
}
