import type { BotHomeEntry } from '@kepcup/shared';

/**
 * 「Bot 文件夹」tab 的纯函数（D154，docs/design/67-bot-home.md §8.1）：
 * 字节格式化、条目类型 / 错误码到文案键的映射、截断扫描的「约」前缀。
 * 组件只负责状态与渲染，便于在 node 环境直接单测。
 */

/** 条目类型的文案键。 */
export type BotHomeEntryKindKey =
  'botHome.kindFile' | 'botHome.kindDir' | 'botHome.kindLink' | 'botHome.kindOther';

/** 占用 / 文件数摘要的展示串（已套上「约」前缀）。 */
export interface BotHomeSummaryLabel {
  bytesText: string;
  filesText: string;
}

/** Bot Home 相关错误码的文案键；null 表示认不出，调用方走通用兜底。 */
export type BotHomeErrorKey =
  | 'chats.errorCode.BOT_HOME_READ_ONLY'
  | 'chats.errorCode.BOT_HOME_BUSY'
  | 'chats.errorCode.BOT_HOME_INVALID';

/**
 * B / KB / MB / GB，1 位小数；0 显示「0 B」。与设置页 mcpb 的 formatBytes
 * 相比多一档 GB（Bot 文件夹可能长期积累数据），阈值按 1024 进制。
 */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.floor(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

/** 顶层条目类型 → 文案键（符号链接显示为「链接」，不跟随目标）。 */
export function formatEntryKind(kind: BotHomeEntry['kind']): BotHomeEntryKindKey {
  switch (kind) {
    case 'file':
      return 'botHome.kindFile';
    case 'dir':
      return 'botHome.kindDir';
    case 'link':
      return 'botHome.kindLink';
    default:
      return 'botHome.kindOther';
  }
}

/**
 * 扫描被截断时给数字加「约」前缀（`approxWord` 由调用方按当前语言传入：
 * 中文「约 」、英文 `~`）。
 */
export function withApproxPrefix(text: string, truncated: boolean, approxWord: string): string {
  return truncated ? `${approxWord}${text}` : text;
}

/** 摘要（占用大小 / 文件数）；`truncated` 时两项都套「约」。 */
export function summaryLabel(
  info: { bytes: number; files: number; truncated: boolean },
  approxWord: string,
): BotHomeSummaryLabel {
  return {
    bytesText: withApproxPrefix(formatBytes(info.bytes), info.truncated, approxWord),
    filesText: withApproxPrefix(String(info.files), info.truncated, approxWord),
  };
}

/**
 * RPC 错误码 → 文案键。目录 tab 只关心这三条（只读不会在这里出现，但删除
 * 预览 / 未来复用也走同一映射）；其他错误由 `errorText` 的通用兜底处理。
 */
export function botHomeErrorKey(code: string | undefined): BotHomeErrorKey | null {
  switch (code) {
    case 'BOT_HOME_READ_ONLY':
      return 'chats.errorCode.BOT_HOME_READ_ONLY';
    case 'BOT_HOME_BUSY':
      return 'chats.errorCode.BOT_HOME_BUSY';
    case 'BOT_HOME_INVALID':
      return 'chats.errorCode.BOT_HOME_INVALID';
    default:
      return null;
  }
}
