import { formatBytes, withApproxPrefix } from '../right-panel/bot-home';

export interface BotHomeDeletionPreview {
  homeBytes: number;
  homeFiles: number;
  /** Scan hit the file / time cap (or the home path was invalid → 0 + true). */
  homeTruncated: boolean;
}

export interface BotHomeOccupancyLabel {
  /** Formatted size, optionally prefixed with the approximate marker. */
  size: string;
  /** File count as text, optionally prefixed with the approximate marker. */
  files: string;
}

/**
 * D154 delete-confirmation occupancy line (docs/design/67-bot-home.md §9):
 * `null` when the Bot Home is empty or its occupancy is unknown (0 / 0), so the
 * dialog does not show a misleading "0 B · 0 files" row. `approxWord` is the
 * localized marker (zh "约 " / en "~") applied when the scan was truncated.
 */
export function deletePreviewHomeLabel(
  preview: BotHomeDeletionPreview,
  approxWord: string,
): BotHomeOccupancyLabel | null {
  if (preview.homeBytes <= 0 && preview.homeFiles <= 0) return null;
  return {
    size: withApproxPrefix(formatBytes(preview.homeBytes), preview.homeTruncated, approxWord),
    files: withApproxPrefix(String(preview.homeFiles), preview.homeTruncated, approxWord),
  };
}
