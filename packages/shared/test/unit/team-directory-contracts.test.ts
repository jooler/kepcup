import { describe, expect, it } from 'vitest';
import {
  APP_RPC_METHODS,
  TEAM_DIRECTORY_RPC_METHODS,
  rpcMethodSchemas,
  teamDirectoryBotCardSchema,
  teamDirectoryListBotsOutputSchema,
} from '../../src/index.js';

const CARD = {
  id: 'bot_team_1',
  name: '团队甲',
  bio: '简介',
  expertise: '写作',
  responsibilities: '起草',
  butler: false,
  source: '团队A',
};

describe('teamDirectory contracts（跨实例 Bot 发现）', () => {
  it('名片与输出 schema：source 必填，非法形状拒绝', () => {
    expect(teamDirectoryBotCardSchema.parse(CARD)).toEqual(CARD);
    expect(teamDirectoryListBotsOutputSchema.parse({ bots: [CARD] })).toEqual({ bots: [CARD] });
    const { source: _source, ...missingSource } = CARD;
    expect(teamDirectoryBotCardSchema.safeParse(missingSource).success).toBe(false);
    expect(teamDirectoryListBotsOutputSchema.safeParse({}).success).toBe(false);
    expect(teamDirectoryListBotsOutputSchema.safeParse({ bots: 'nope' }).success).toBe(false);
  });

  it('端口 B 方法已注册：名称在 TEAM_DIRECTORY_RPC_METHODS / rpcMethodSchemas，不进渲染层 APP_METHODS', () => {
    expect(TEAM_DIRECTORY_RPC_METHODS).toEqual(['teamDirectory.listBots']);
    expect(rpcMethodSchemas['teamDirectory.listBots']).toBeDefined();
    expect(
      (
        rpcMethodSchemas['teamDirectory.listBots'].input as {
          safeParse(v: unknown): { success: boolean };
        }
      ).safeParse(undefined).success,
    ).toBe(true);
    expect(
      (
        rpcMethodSchemas['teamDirectory.listBots'].input as {
          safeParse(v: unknown): { success: boolean };
        }
      ).safeParse({}).success,
    ).toBe(false);
    expect(APP_RPC_METHODS as readonly string[]).not.toContain('teamDirectory.listBots');
  });
});
