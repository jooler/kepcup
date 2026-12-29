import { describe, expect, it } from 'vitest';
import { connectChatBottomKey } from './connect-im-scroll';

describe('connectChatBottomKey：消息列表滚底键', () => {
  it('游离态切换改变键：跳转窗口末条就是最新消息时「回到最新」仍触发滚底', () => {
    expect(connectChatBottomKey('conv-1', 'l-500', true)).toBe('conv-1:l-500:detached');
    expect(connectChatBottomKey('conv-1', 'l-500', false)).toBe('conv-1:l-500:latest');
    expect(connectChatBottomKey('conv-1', 'l-500', true)).not.toBe(
      connectChatBottomKey('conv-1', 'l-500', false),
    );
  });

  it('会话或末条消息变化同样改变键；空会话 / 无消息稳定', () => {
    expect(connectChatBottomKey('conv-1', 'l-1', false)).not.toBe(
      connectChatBottomKey('conv-2', 'l-1', false),
    );
    expect(connectChatBottomKey('conv-1', 'l-1', false)).not.toBe(
      connectChatBottomKey('conv-1', 'l-2', false),
    );
    expect(connectChatBottomKey(null, '', false)).toBe('::latest');
    expect(connectChatBottomKey(null, '', true)).toBe('::detached');
  });
});
