import type { AttachmentVariant, MessageRecord } from '@kepcup/chat-store';

/** 服务端阶段 A 上限：视频 100 MiB、语音 10 MiB、语音时长 1–60 秒。 */
export const MAX_VIDEO_BYTES = 100 * 1024 * 1024;
export const MAX_VOICE_BYTES = 10 * 1024 * 1024;
export const MAX_VOICE_DURATION_MS = 60_000;
export const MIN_VOICE_DURATION_MS = 1;

export type ComposerAttachmentKind = 'image' | 'video' | 'file';

/** 服务端阶段 A 默认白名单（与 apps/connect/internal/im/attachments.go 对齐）。 */
export const ALLOWED_IMAGE_MIMES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'] as const;
export const ALLOWED_IMAGE_EXTENSIONS = ['png', 'jpg', 'jpeg', 'webp', 'gif'] as const;
export const ALLOWED_VIDEO_MIMES = [
  'video/mp4',
  'video/quicktime',
  'video/webm',
  'video/x-m4v',
] as const;
export const ALLOWED_VIDEO_EXTENSIONS = ['mp4', 'm4v', 'mov', 'webm'] as const;
export const ALLOWED_FILE_EXTENSIONS = [
  'pdf',
  'doc',
  'docx',
  'xls',
  'xlsx',
  'ppt',
  'pptx',
  'txt',
  'md',
  'csv',
  'zip',
  'rar',
  '7z',
  'mp3',
  'mp4',
  'mov',
  'webm',
  'm4v',
  'wav',
  'm4a',
  'ogg',
  'aac',
] as const;

function fileExtension(name: string): string {
  const index = name.lastIndexOf('.');
  return index <= 0 ? '' : name.slice(index + 1).toLowerCase();
}

function includesValue(list: readonly string[], value: string): boolean {
  return list.includes(value);
}

export function classifyFileForAttachment(file: {
  name: string;
  type: string;
}): ComposerAttachmentKind {
  const mime = file.type.toLowerCase();
  const ext = fileExtension(file.name);
  if (includesValue(ALLOWED_IMAGE_MIMES, mime) || includesValue(ALLOWED_IMAGE_EXTENSIONS, ext)) {
    return 'image';
  }
  if (includesValue(ALLOWED_VIDEO_MIMES, mime) || includesValue(ALLOWED_VIDEO_EXTENSIONS, ext)) {
    return 'video';
  }
  return 'file';
}

/** 发送前按服务端默认白名单校验：不在白名单的文件提前报「不支持的文件类型」。 */
export function isSupportedAttachmentFile(file: { name: string; type: string }): boolean {
  const mime = file.type.toLowerCase();
  const ext = fileExtension(file.name);
  return (
    includesValue(ALLOWED_IMAGE_MIMES, mime) ||
    includesValue(ALLOWED_IMAGE_EXTENSIONS, ext) ||
    includesValue(ALLOWED_VIDEO_MIMES, mime) ||
    includesValue(ALLOWED_VIDEO_EXTENSIONS, ext) ||
    includesValue(ALLOWED_FILE_EXTENSIONS, ext)
  );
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

export type PlaybackKind = 'video' | 'audio' | 'expired' | 'unsupported';

/**
 * 播放类型 / 过期判定：原文件已清理（state=placeholder 或无 URL）或被服务端降级到
 * 非原图变体时一律视为已过期，避免把仅剩的占位元数据错判成可播放（一直播失败）。
 */
export function resolvePlaybackKind(resolved: {
  state?: 'full' | 'placeholder' | null;
  resolvedVariant?: AttachmentVariant | null;
  url?: string | null;
  mime?: string | null;
}): PlaybackKind {
  if (
    resolved.state === 'placeholder' ||
    resolved.resolvedVariant !== 'original' ||
    typeof resolved.url !== 'string' ||
    resolved.url === ''
  ) {
    return 'expired';
  }
  const mime = (resolved.mime ?? '').toLowerCase();
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('audio/')) return 'audio';
  return 'unsupported';
}

export type ConnectVideoStage = 'player' | 'error' | 'expired' | 'loading';

/**
 * Connect 视频附件的渲染阶段（默认直接展示 ArtPlayer，不再先显示占位按钮）：
 * 拿到签名 URL → 播放器；解析 / 播放失败 → 错误卡（带重试）；原文件已清理或
 * 解析判定过期 → 过期态（保留缩略图 + 过期提示，不误判成可播放）；其余为挂载后
 * 自动解析中的加载态。
 */
export function resolveConnectVideoStage(input: {
  hasPlaybackUrl: boolean;
  playbackError: string | null;
  expiredHint: string | null;
  originalDeleted: boolean;
}): ConnectVideoStage {
  if (input.hasPlaybackUrl) return 'player';
  if (input.playbackError !== null) return 'error';
  if (input.originalDeleted || input.expiredHint !== null) return 'expired';
  return 'loading';
}

/** base64 → 字节数组（用于把本地附件读成 Blob URL 播放，不走 data URL）。 */
export function base64ToUint8Array(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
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
