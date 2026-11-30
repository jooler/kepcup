import { describe, expect, it } from 'vitest';
import { teamDirectChatOf, teamDirectCollabSemanticsOf } from './team-direct-chat';
import type { Conversation } from '@kepcup/shared';

/**
 * 团队域 Bot 直聊的协作语义（2026-11）：公共 Bot（public / restricted）成员
 * 都能发消息——presence 行保留 + 用户消息带发送者头像；私有 Bot 严格一对一
 * ——两者都不渲染。档位未知（成员面清单未加载）降级保现状。
 */

const base = {
  id: 'conv_direct',
  type: 'direct',
  title: null,
  directBotId: 'bot_a',
  fromBotId: null,
  toBotId: null,
  workdirId: null,
  readOnly: false,
  archivedAt: null,
  summary: null,
  summaryUptoSeq: 0,
  lastSeq: 0,
  lastReadSeq: 0,
  lastMessageAt: null,
  createdAt: 1,
} as unknown as Conversation;

function directWith(ownerPrincipalId: string | null | undefined): Conversation {
  return { ...base, ownerPrincipalId } as unknown as Conversation;
}

describe('teamDirectChatOf（团队域 Bot 直聊判定）', () => {
  it('direct + directBotId + ownerPrincipalId 非空 → 判定成立并带 botId', () => {
    expect(teamDirectChatOf(directWith('mbr_self'))).toEqual({ botId: 'bot_a' });
  });

  it('本机单用户直聊（ownerPrincipalId 空 / 缺省）→ null，行为不变', () => {
    expect(teamDirectChatOf(directWith(null))).toBeNull();
    expect(teamDirectChatOf(directWith(undefined))).toBeNull();
    const missing = { ...base } as unknown as Conversation;
    delete (missing as Record<string, unknown>).ownerPrincipalId;
    expect(teamDirectChatOf(missing)).toBeNull();
  });

  it('非 direct 类型 / 缺 directBotId → null（dm、项目组、卡片会话不受影响）', () => {
    expect(teamDirectChatOf({ ...directWith('mbr_self'), type: 'dm' })).toBeNull();
    expect(teamDirectChatOf({ ...directWith('mbr_self'), type: 'project' })).toBeNull();
    expect(teamDirectChatOf({ ...directWith('mbr_self'), type: 'card' })).toBeNull();
    expect(teamDirectChatOf({ ...directWith('mbr_self'), directBotId: null })).toBeNull();
    expect(teamDirectChatOf(null)).toBeNull();
    expect(teamDirectChatOf(undefined)).toBeNull();
  });
});

describe('teamDirectCollabSemanticsOf（档位 → presence 行 / 发送者头像）', () => {
  it('公共 Bot（public / restricted）：presence 行与头像都保留', () => {
    expect(teamDirectCollabSemanticsOf('public')).toEqual({
      showPresence: true,
      showSenderAvatar: true,
    });
    expect(teamDirectCollabSemanticsOf('restricted')).toEqual({
      showPresence: true,
      showSenderAvatar: true,
    });
  });

  it('私有 Bot：一对一对话，presence 行与头像都不渲染', () => {
    expect(teamDirectCollabSemanticsOf('private')).toEqual({
      showPresence: false,
      showSenderAvatar: false,
    });
  });

  it('档位未知（清单未加载）：降级保现状——presence 行显示、头像不渲染', () => {
    expect(teamDirectCollabSemanticsOf(null)).toEqual({
      showPresence: true,
      showSenderAvatar: false,
    });
  });
});
