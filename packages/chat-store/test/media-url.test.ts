import { describe, expect, it } from 'vitest';
import { CHAT_MEDIA_SCHEME, buildChatMediaUrl, parseChatMediaUrl } from '../src/index.js';

describe('kepcup-chat 媒体协议 URL', () => {
  it('build / parse 往返保留 attachmentId 与 variant', () => {
    for (const variant of ['thumb', 'preview', 'original'] as const) {
      const url = buildChatMediaUrl('att/weird id', variant);
      expect(url).toBe(`${CHAT_MEDIA_SCHEME}://attachment/att%2Fweird%20id?variant=${variant}`);
      // 含斜杠的 id 会被拒绝（单段路径约束）。
      expect(parseChatMediaUrl(url)).toBeNull();
    }
    const url = buildChatMediaUrl('att-123', 'preview');
    expect(url).toBe('kepcup-chat://attachment/att-123?variant=preview');
    expect(parseChatMediaUrl(url)).toEqual({ attachmentId: 'att-123', variant: 'preview' });
    const uuid = '7f2b1c4e-8b1e-4d5a-9c3a-0123456789ab';
    expect(parseChatMediaUrl(buildChatMediaUrl(uuid, 'thumb'))).toEqual({
      attachmentId: uuid,
      variant: 'thumb',
    });
  });

  it('拒绝非本协议、非法形状与非法变体', () => {
    for (const bad of [
      'https://attachment/att-123?variant=original',
      'kepcup-chat://other/att-123?variant=original',
      'kepcup-chat://attachment/',
      'kepcup-chat://attachment/a/b?variant=original',
      'kepcup-chat://attachment/att-123',
      'kepcup-chat://attachment/att-123?variant=huge',
      'kepcup-chat://attachment/att-123?variant=original&variant=thumb',
      'kepcup-chat://attachment/att-123?variant=original&x=1',
      'kepcup-chat://attachment/att-123?variant=original#frag',
      'kepcup-chat://user:pw@attachment/att-123?variant=original',
      'kepcup-chat://attachment:8080/att-123?variant=original',
      // 附件 id 形状收紧：只接受 [A-Za-z0-9_-]{1,128}
      'kepcup-chat://attachment/att%2F1?variant=original',
      'kepcup-chat://attachment/a%5Cb?variant=original',
      'kepcup-chat://attachment/att%20with%20space?variant=original',
      'kepcup-chat://attachment/att%24x?variant=original',
      `kepcup-chat://attachment/${'a'.repeat(129)}?variant=original`,
      'not a url',
    ]) {
      expect(parseChatMediaUrl(bad), bad).toBeNull();
    }
  });
});
