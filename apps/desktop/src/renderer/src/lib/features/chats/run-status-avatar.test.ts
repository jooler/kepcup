import type { ConversationType } from '@kepcup/shared';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  resolveRunStatusConversation,
  runStatusAvatarFallbackClass,
  runStatusAvatarSizeClass,
} from './run-status-avatar';

describe('状态行头像尺寸', () => {
  it('单聊 / 项目组 / 卡片 / dm 与消息行 assistant 头像同档（28px）', () => {
    for (const type of ['direct', 'project', 'card', 'dm', null, undefined] as const) {
      expect(runStatusAvatarSizeClass(type)).toBe('size-7 shrink-0');
      expect(runStatusAvatarFallbackClass(type)).toBe('text-sm');
    }
  });

  it('Bot 间交换会话跟消息行一样用 40px', () => {
    expect(runStatusAvatarSizeClass('bot_direct')).toBe('size-10 shrink-0');
    expect(runStatusAvatarFallbackClass('bot_direct')).toBe('text-[20px]');
  });
});

describe('状态行头像所属会话', () => {
  type Conversation = { id: string; type: ConversationType };
  const exchange: Conversation = { id: 'conv-exchange', type: 'bot_direct' };
  const direct: Conversation = { id: 'conv-direct', type: 'direct' };

  it('优先取当前 ChatSession 的视图（后台交换会话也能拿到 bot_direct → 40px）', () => {
    expect(resolveRunStatusConversation('conv-exchange', exchange, [])).toBe(exchange);
    expect(
      runStatusAvatarSizeClass(resolveRunStatusConversation('conv-exchange', exchange, [])?.type),
    ).toBe('size-10 shrink-0');
  });

  it('会话视图不是本 run 时回落到会话列表，列表里也没有则为 null', () => {
    expect(
      resolveRunStatusConversation('conv-direct', { id: 'other', type: 'card' }, [direct]),
    ).toBe(direct);
    expect(resolveRunStatusConversation('conv-gone', null, [direct])).toBeNull();
    // 主区会话由 chat.main 充当 ChatSession，视图与 run 一致时同样命中。
    expect(
      runStatusAvatarSizeClass(resolveRunStatusConversation('conv-direct', direct, [])?.type),
    ).toBe('size-7 shrink-0');
  });
});

describe('RunStatusLine 头像接入', () => {
  const source = readFileSync(new URL('./RunStatusLine.svelte', import.meta.url), 'utf8');

  it('头像在状态文字之前，botId 为空时不渲染占位', () => {
    const avatarAt = source.indexOf('<BotAvatar');
    expect(avatarAt).toBeGreaterThan(-1);
    expect(avatarAt).toBeLessThan(source.indexOf('data-testid="run-status-text"'));
    expect(source).toContain('{#if run.botId !== null}');
  });

  it('尺寸按会话类型取纯函数，不写死 class', () => {
    expect(source).toContain('runStatusAvatarSizeClass(');
    expect(source).toContain('runStatusAvatarFallbackClass(');
  });

  it('会话类型取当前 ChatSession 视图，不只看主区会话 / 侧栏列表', () => {
    expect(source).toContain('getChatSession()');
    expect(source).toContain('session.view?.conversation');
    expect(source).toContain('resolveRunStatusConversation(');
  });
});
