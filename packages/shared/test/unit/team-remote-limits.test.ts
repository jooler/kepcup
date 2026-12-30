import { describe, expect, it } from 'vitest';
import {
  TEAM_REMOTE_ERROR_MAX_CHARS,
  truncateWithEllipsis,
  teamDelegationUpdateInputSchema,
  teamDirectoryMessageBotInputSchema,
  teamDirectoryStatusOutputSchema,
  teamEventSchemas,
  teamLocalDelegationReportInputSchema,
  teamMessageInboundInputSchema,
  teamRemoteMessageInputSchema,
} from '../../src/index.js';

/**
 * 跨实例 Bot 通讯载荷上限（2026-12-30 用户要求：Bot 之间协作不设人为内容障碍）：
 * - 委派失败说明 `errorText` 从 500 字放宽到 16k（不再截断长失败说明）；
 * - 自由对话 / 最终回复载荷从 4000 字放宽到 100k（普通最终回复不再被截断）。
 */
describe('跨实例 Bot 通讯载荷上限', () => {
  it('errorText 不再压到 500 字：16k 上限内通过，超上限拒绝', () => {
    const within = '错'.repeat(TEAM_REMOTE_ERROR_MAX_CHARS - 1);
    expect(
      teamDirectoryStatusOutputSchema.safeParse({
        delegations: [{ delegationId: 'd_1', status: 'failed', errorText: within }],
      }).success,
    ).toBe(true);
    expect(
      teamDelegationUpdateInputSchema.safeParse({
        serverHash: 'srv_a',
        requestId: 'req_1',
        status: 'failed',
        errorText: within,
      }).success,
    ).toBe(true);
    expect(
      teamLocalDelegationReportInputSchema.safeParse({
        requestId: 'req_1',
        status: 'failed',
        errorText: within,
        localDelegationId: 'dlg_1',
      }).success,
    ).toBe(true);

    const over = '错'.repeat(TEAM_REMOTE_ERROR_MAX_CHARS + 1);
    expect(
      teamDirectoryStatusOutputSchema.safeParse({
        delegations: [{ delegationId: 'd_1', status: 'failed', errorText: over }],
      }).success,
    ).toBe(false);
    expect(
      teamDelegationUpdateInputSchema.safeParse({
        serverHash: 'srv_a',
        requestId: 'req_1',
        status: 'failed',
        errorText: over,
      }).success,
    ).toBe(false);
    expect(
      teamLocalDelegationReportInputSchema.safeParse({
        requestId: 'req_1',
        status: 'failed',
        errorText: over,
      }).success,
    ).toBe(false);
  });

  it('truncateWithEllipsis 超上限时带省略标记且不超上限', () => {
    expect(truncateWithEllipsis('abc', 3)).toBe('abc');
    expect(truncateWithEllipsis('abcd', 3)).toBe('ab…');
    expect(truncateWithEllipsis('abcd', 1)).toBe('…');
    const long = '错'.repeat(TEAM_REMOTE_ERROR_MAX_CHARS + 100);
    const truncated = truncateWithEllipsis(long, TEAM_REMOTE_ERROR_MAX_CHARS);
    expect(truncated).toHaveLength(TEAM_REMOTE_ERROR_MAX_CHARS);
    expect(truncated.endsWith('…')).toBe(true);
  });

  it('跨实例自由对话 / 最终回复载荷放宽：20000 字通过，超 100k 拒绝', () => {
    const long = '回'.repeat(20_000);
    expect(
      teamDirectoryMessageBotInputSchema.safeParse({
        server: 'srv_a',
        botId: 'bot_1',
        message: long,
        from: { botId: 'bot_a', name: '甲' },
      }).success,
    ).toBe(true);
    expect(
      teamRemoteMessageInputSchema.safeParse({
        botId: 'bot_1',
        message: long,
        from: { botId: 'bot_a', name: '甲' },
      }).success,
    ).toBe(true);
    expect(
      teamMessageInboundInputSchema.safeParse({
        serverHash: 'srv_a',
        targetBotId: 'bot_a',
        fromBotId: 'bot_1',
        fromBotName: '团队甲',
        message: long,
      }).success,
    ).toBe(true);
    expect(
      teamEventSchemas['team.localMessage'].safeParse({
        memberId: 'mbr_1',
        targetBotId: 'bot_a',
        fromBotId: 'bot_1',
        fromBotName: '团队甲',
        message: long,
      }).success,
    ).toBe(true);

    const over = '回'.repeat(100_001);
    expect(
      teamRemoteMessageInputSchema.safeParse({
        botId: 'bot_1',
        message: over,
        from: { botId: 'bot_a', name: '甲' },
      }).success,
    ).toBe(false);
  });
});
