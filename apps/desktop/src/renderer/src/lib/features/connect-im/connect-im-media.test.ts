import { describe, expect, it } from 'vitest';
import type { MessageRecord } from '@kepcup/chat-store';
import {
  BASIC_EMOJIS,
  MAX_VIDEO_BYTES,
  MAX_VOICE_BYTES,
  base64ToUint8Array,
  classifyFileForAttachment,
  formatVoiceDuration,
  insertTextAtCursor,
  isSupportedAttachmentFile,
  resolveConnectVideoStage,
  resolvePlaybackKind,
  validateMediaLimits,
  variantKey,
  voiceDurationMs,
} from './connect-im-media';

function msg(overrides: Partial<MessageRecord> = {}): MessageRecord {
  return {
    localId: 'l1',
    messageId: 'm1',
    clientMessageId: null,
    conversationId: 'c1',
    seq: 1,
    senderType: 'user',
    senderUserId: 'me',
    senderOfficialAccountId: null,
    messageType: 'voice',
    body: '',
    payloadJson: null,
    durationMs: null,
    replyToId: null,
    attachmentId: null,
    status: 'sent',
    errorCode: null,
    createdAtClient: 0,
    createdAtServer: 0,
    recalledAt: null,
    deletedAt: null,
    updatedAt: 0,
    attachment: null,
    ...overrides,
  };
}

describe('connect-im 媒体与输入辅助', () => {
  it('classifyFileForAttachment 按 MIME / 扩展名区分图片、视频、文件', () => {
    expect(classifyFileForAttachment({ name: 'a.png', type: 'image/png' })).toBe('image');
    expect(classifyFileForAttachment({ name: 'a.JPG', type: '' })).toBe('image');
    expect(classifyFileForAttachment({ name: 'clip.mp4', type: '' })).toBe('video');
    expect(classifyFileForAttachment({ name: 'clip.mov', type: 'video/quicktime' })).toBe('video');
    expect(classifyFileForAttachment({ name: 'voice.wav', type: 'audio/wav' })).toBe('file');
    expect(classifyFileForAttachment({ name: 'doc.pdf', type: 'application/pdf' })).toBe('file');
  });

  it('白名单与服务端默认对齐：bmp/heic/mkv/avi/3gp 不再归图片或视频', () => {
    for (const name of ['a.bmp', 'a.heic', 'a.heif', 'a.mkv', 'a.avi', 'a.3gp']) {
      expect(classifyFileForAttachment({ name, type: '' }), name).toBe('file');
      expect(isSupportedAttachmentFile({ name, type: '' }), name).toBe(false);
    }
    expect(classifyFileForAttachment({ name: 'a.webp', type: '' })).toBe('image');
    expect(classifyFileForAttachment({ name: 'a.m4v', type: '' })).toBe('video');
    for (const name of [
      'a.png',
      'a.jpg',
      'a.jpeg',
      'a.webp',
      'a.gif',
      'a.mp4',
      'a.m4v',
      'a.mov',
      'a.webm',
      'a.pdf',
      'a.wav',
      'a.mp3',
      'a.zip',
    ]) {
      expect(isSupportedAttachmentFile({ name, type: '' }), name).toBe(true);
    }
    expect(isSupportedAttachmentFile({ name: 'blob', type: 'image/jpeg' })).toBe(true);
    expect(isSupportedAttachmentFile({ name: 'a.exe', type: '' })).toBe(false);
  });

  it('resolvePlaybackKind：占位符 / 降级 / 空 URL 一律判过期，再按 mime 判视频与语音', () => {
    expect(
      resolvePlaybackKind({
        state: 'placeholder',
        resolvedVariant: 'original',
        url: 'kepcup-chat://attachment/a?variant=original',
        mime: 'video/mp4',
      }),
    ).toBe('expired');
    expect(
      resolvePlaybackKind({
        state: 'full',
        resolvedVariant: 'preview',
        url: 'kepcup-chat://attachment/a?variant=preview',
        mime: 'image/webp',
      }),
    ).toBe('expired');
    expect(
      resolvePlaybackKind({
        state: 'placeholder',
        resolvedVariant: 'original',
        url: '',
        mime: 'video/mp4',
      }),
    ).toBe('expired');
    expect(
      resolvePlaybackKind({
        state: 'full',
        resolvedVariant: 'original',
        url: 'kepcup-chat://attachment/a?variant=original',
        mime: 'video/mp4',
      }),
    ).toBe('video');
    expect(
      resolvePlaybackKind({
        state: 'full',
        resolvedVariant: 'original',
        url: 'kepcup-chat://attachment/a?variant=original',
        mime: 'audio/wav',
      }),
    ).toBe('audio');
    expect(
      resolvePlaybackKind({
        state: 'full',
        resolvedVariant: 'original',
        url: 'kepcup-chat://attachment/a?variant=original',
        mime: 'image/jpeg',
      }),
    ).toBe('unsupported');
  });

  it('base64ToUint8Array 解码二进制字节', () => {
    expect(Array.from(base64ToUint8Array(Buffer.from([0, 1, 255]).toString('base64')))).toEqual([
      0, 1, 255,
    ]);
  });

  it('validateMediaLimits 校验视频 100MiB、语音 10MiB 与 1–60 秒时长', () => {
    expect(validateMediaLimits({ kind: 'video', sizeBytes: MAX_VIDEO_BYTES })).toBeNull();
    expect(validateMediaLimits({ kind: 'video', sizeBytes: MAX_VIDEO_BYTES + 1 })).toBe(
      'video-too-large',
    );
    expect(validateMediaLimits({ kind: 'voice', sizeBytes: MAX_VOICE_BYTES })).toBeNull();
    expect(validateMediaLimits({ kind: 'voice', sizeBytes: MAX_VOICE_BYTES + 1 })).toBe(
      'voice-too-large',
    );
    expect(validateMediaLimits({ kind: 'voice', sizeBytes: 10, durationMs: 60_000 })).toBeNull();
    expect(validateMediaLimits({ kind: 'voice', sizeBytes: 10, durationMs: 60_001 })).toBe(
      'voice-too-long',
    );
    expect(validateMediaLimits({ kind: 'voice', sizeBytes: 10, durationMs: 0 })).toBe(
      'voice-too-long',
    );
    expect(validateMediaLimits({ kind: 'file', sizeBytes: MAX_VIDEO_BYTES * 2 })).toBeNull();
  });

  it('语音时长读取优先 durationMs，回退 payloadJson；格式化 0:xx / xx″', () => {
    expect(voiceDurationMs(msg({ durationMs: 4321 }))).toBe(4321);
    expect(voiceDurationMs(msg({ payloadJson: '{"durationMs":5200}' }))).toBe(5200);
    expect(voiceDurationMs(msg({ payloadJson: '{bad' }))).toBeNull();
    expect(voiceDurationMs(msg())).toBeNull();
    expect(formatVoiceDuration(4300)).toBe('4″');
    expect(formatVoiceDuration(65_000)).toBe('1:05');
    expect(formatVoiceDuration(0)).toBe('0″');
    expect(formatVoiceDuration(null)).toBe('0″');
  });

  it('insertTextAtCursor 在光标处插入并替换选区', () => {
    expect(insertTextAtCursor('hello world', 5, 5, '😀')).toEqual({
      text: 'hello😀 world',
      caret: 7,
    });
    expect(insertTextAtCursor('你好世界', 1, 3, '朋友')).toEqual({
      text: '你朋友界',
      caret: 3,
    });
    expect(insertTextAtCursor('abc', 99, 99, '!')).toEqual({ text: 'abc!', caret: 4 });
    expect(insertTextAtCursor('', 0, 0, 'hi')).toEqual({ text: 'hi', caret: 2 });
  });

  it('variantKey 与基础 emoji 列表稳定', () => {
    expect(variantKey('att-1', 'thumb')).toBe('att-1:thumb');
    expect(BASIC_EMOJIS.length).toBeGreaterThan(10);
    expect(new Set(BASIC_EMOJIS).size).toBe(BASIC_EMOJIS.length);
  });

  it('resolveConnectVideoStage：拿到 URL 即播放器，过期 / 错误 / 加载分阶段', () => {
    const base = {
      hasPlaybackUrl: false,
      playbackError: null,
      expiredHint: null,
      originalDeleted: false,
    };
    expect(resolveConnectVideoStage({ ...base, hasPlaybackUrl: true })).toBe('player');
    expect(resolveConnectVideoStage({ ...base, playbackError: 'failed' })).toBe('error');
    expect(resolveConnectVideoStage({ ...base, expiredHint: 'expired' })).toBe('expired');
    expect(resolveConnectVideoStage({ ...base, originalDeleted: true })).toBe('expired');
    expect(resolveConnectVideoStage(base)).toBe('loading');
    expect(
      resolveConnectVideoStage({
        ...base,
        hasPlaybackUrl: true,
        playbackError: 'stale',
        originalDeleted: true,
      }),
    ).toBe('player');
  });
});
