import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { runStatusAvatarFallbackClass, runStatusAvatarSizeClass } from './run-status-avatar';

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
});
