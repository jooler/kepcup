import type { AttachmentVariant, MessageRecord } from '@kepcup/chat-store';

/** 服务端阶段 A 上限：视频 100 MiB、语音 10 MiB、语音时长 1–60 秒。 */
export const MAX_VIDEO_BYTES = 100 * 1024 * 1024;
export const MAX_VOICE_BYTES = 10 * 1024 * 1024;
export const MAX_VOICE_DURATION_MS = 60_000;
export const MIN_VOICE_DURATION_MS = 1;

export type ComposerAttachmentKind = 'image' | 'video' | 'file';

export function classifyFileForAttachment(file: {
  name: string;
  type: string;
}): ComposerAttachmentKind {
  const mime = file.type.toLowerCase();
  if (mime.startsWith('image/') || /\.(png|jpe?g|gif|webp|bmp|heic|heif)$/i.test(file.name)) {
    return 'image';
  }
  if (mime.startsWith('video/') || /\.(mp4|m4v|mov|webm|mkv|avi|3gp)$/i.test(file.name)) {
    return 'video';
  }
  return 'file';
}

export type MediaLimitError = 'video-too-large' | 'voice-too-large' | 'voice-too-long';

/** 发送前客户端上限校验（返回错误码，由调用方翻成中文 / 英文提示）。 */
export function validateMediaLimits(input: {
  kind: 'image' | 'video' | 'voice' | 'file';
  sizeBytes: number;
  durationMs?: number;
}): MediaLimitError | null {
  if (input.kind === 'video' && input.sizeBytes > MAX_VIDEO_BYTES) return 'video-too-large';
  if (input.kind === 'voice') {
    if (input.sizeBytes > MAX_VOICE_BYTES) return 'voice-too-large';
    if (
      input.durationMs !== undefined &&
      (input.durationMs > MAX_VOICE_DURATION_MS || input.durationMs < MIN_VOICE_DURATION_MS)
    ) {
      return 'voice-too-long';
    }
  }
  return null;
}

export function variantKey(attachmentId: string, variant: AttachmentVariant): string {
  return `${attachmentId}:${variant}`;
}

/** 语音时长：优先用库里归一化的 durationMs，其次解析 payloadJson.durationMs。 */
export function voiceDurationMs(
  message: Pick<MessageRecord, 'durationMs' | 'payloadJson'>,
): number | null {
  if (typeof message.durationMs === 'number' && Number.isFinite(message.durationMs)) {
    return Math.max(0, Math.round(message.durationMs));
  }
  if (message.payloadJson === null) return null;
  try {
    const parsed: unknown = JSON.parse(message.payloadJson);
    if (parsed !== null && typeof parsed === 'object') {
      const value = (parsed as { durationMs?: unknown }).durationMs;
      if (typeof value === 'number' && Number.isFinite(value)) {
        return Math.max(0, Math.round(value));
      }
    }
  } catch {
    // 非法 JSON 按无时长处理。
  }
  return null;
}

/** 语音时长展示：4 秒 → "4″"，65 秒 → "1:05"。 */
export function formatVoiceDuration(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms) || ms <= 0) return '0″';
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}″`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return `${minutes}:${String(rest).padStart(2, '0')}`;
}

export interface CursorInsertResult {
  text: string;
  caret: number;
}

/** 在光标 / 选区处插入文本（替换选中部分），返回新文本与新光标位置。 */
export function insertTextAtCursor(
  text: string,
  selectionStart: number,
  selectionEnd: number,
  insertText: string,
): CursorInsertResult {
  const start = Math.max(0, Math.min(text.length, selectionStart));
  const end = Math.max(start, Math.min(text.length, selectionEnd));
  return {
    text: `${text.slice(0, start)}${insertText}${text.slice(end)}`,
    caret: start + insertText.length,
  };
}

/** 表情面板的基础 emoji 集合（不依赖系统表情选择器）。 */
export const BASIC_EMOJIS = [
  '😀',
  '😄',
  '😂',
  '😊',
  '😍',
  '😎',
  '🤔',
  '😅',
  '😭',
  '😡',
  '👍',
  '👏',
  '🙏',
  '❤️',
  '🎉',
  '✅',
  '🔥',
  '👌',
  '🤝',
  '💪',
  '👀',
  '🥳',
] as const;
