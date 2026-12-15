/**
 * Bot Home 占用信息的格式化纯函数（D154，docs/design/67-bot-home.md §9）：
 * 字节格式化与截断扫描的「约」前缀。原「文件夹」tab 已移除，移除确认框
 * （delete-preview-home.ts）仍复用这两项。
 */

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

/**
 * 扫描被截断时给数字加「约」前缀（`approxWord` 由调用方按当前语言传入：
 * 中文「约 」、英文 `~`）。
 */
export function withApproxPrefix(text: string, truncated: boolean, approxWord: string): string {
  return truncated ? `${approxWord}${text}` : text;
}
