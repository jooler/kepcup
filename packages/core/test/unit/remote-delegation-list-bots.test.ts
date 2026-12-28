import { describe, expect, it } from 'vitest';
import { ButlerHost } from '../../src/dispatch/butler.js';
import { buildListBotsTool } from '../../src/tools/butler-tools.js';
import { botProfileSchema, type Bot } from '@kepcup/shared';
import type { CoreLogger } from '../../src/infra/logger.js';
import type { BotsService } from '../../src/domain/bots.js';
import type { RunIdentity } from '../../src/agent/types.js';

const localBot = (id: string, name: string): Bot =>
  ({
    id,
    name,
    bio: '',
    systemRole: 'standard',
    status: 'active',
    setupState: 'done',
    profile: { role: { expertise: '', responsibilities: '' }, behavior: {} },
  }) as unknown as Bot;

describe('list_bots 可发现性：有效 profile 的 interviewing Bot 同等可见', () => {
  it('只隐藏 interviewing 空壳；已有有效 profile 的 interviewing Bot 正常出现', async () => {
    const makeBotWith = (
      id: string,
      name: string,
      setupState: Bot['setupState'],
      bio: string,
    ): Bot =>
      ({
        ...localBot(id, name),
        setupState,
        bio,
        profile: botProfileSchema.parse({ identity: { name, bio } }),
      }) as unknown as Bot;
    const host = new ButlerHost({
      bots: {
        listActive: async () => [
          makeBotWith('bot_sparse_interview', '空壳访谈', 'interviewing', ''),
          makeBotWith('bot_valid_interview', '有效访谈', 'interviewing', '已经写下定位'),
          makeBotWith('bot_ready', '已结束', null, ''),
        ],
      } as unknown as BotsService,
      conversations: {} as never,
      projects: {} as never,
      approvals: {} as never,
      messages: {} as never,
      logger: {
        warn: () => {},
        info: () => {},
        error: () => {},
        debug: () => {},
      } as unknown as CoreLogger,
      publish: () => {},
      deliverDirect: () => {},
      deliverEvent: () => {},
    });
    const cards = await host.listBots('bot_self', null);
    expect(cards.map((card) => card.id)).toEqual(['bot_valid_interview', 'bot_ready']);
  });
});

describe('list_bots 跨来源去重键与 server 输出', () => {
  it('去重键用 server + id：同 id 不同 server 都保留，同 server 同 id 去重；输出带 server=', async () => {
    const host = new ButlerHost({
      bots: {
        listActive: async () => [localBot('bot_local', '本机乙')],
      } as unknown as BotsService,
      conversations: {} as never,
      projects: {} as never,
      approvals: {} as never,
      messages: {} as never,
      logger: {
        warn: () => {},
        info: () => {},
        error: () => {},
        debug: () => {},
      } as unknown as CoreLogger,
      publish: () => {},
      deliverDirect: () => {},
      deliverEvent: () => {},
      extraBots: () => [
        {
          id: 'bot_local',
          name: '团队A乙',
          bio: '',
          expertise: '',
          responsibilities: '',
          butler: false,
          source: '显示 A',
          server: 'srv_a',
        },
        {
          id: 'bot_local',
          name: '团队A乙',
          bio: '',
          expertise: '',
          responsibilities: '',
          butler: false,
          source: '显示 A',
          server: 'srv_a',
        },
        {
          id: 'bot_local',
          name: '团队B乙',
          bio: '',
          expertise: '',
          responsibilities: '',
          butler: false,
          source: '显示 A',
          server: 'srv_b',
        },
        {
          id: 'bot_new',
          name: '团队甲',
          bio: '简介',
          expertise: '专长',
          responsibilities: '职责',
          butler: false,
          source: '显示 A',
          server: 'srv_a',
        },
      ],
    });
    const cards = await host.listBots('bot_self', null);
    expect(cards.map((card) => `${card.server ?? 'local'}:${card.id}:${card.name}`)).toEqual([
      'local:bot_local:本机乙',
      'srv_a:bot_local:团队A乙',
      'srv_b:bot_local:团队B乙',
      'srv_a:bot_new:团队甲',
    ]);

    const tool = buildListBotsTool({
      identity: {
        runId: 'r',
        botId: 'bot_self',
        conversationId: 'c',
        loopType: 'turn',
      } as RunIdentity,
      butler: host,
    });
    const result = await tool.execute({});
    expect(result.ok).toBe(true);
    const content = result.content;
    expect(content).toContain('- bot_local | 本机乙 |');
    expect(content).toContain('团队A乙（来源：显示 A） | server=srv_a');
    expect(content).toContain('团队B乙（来源：显示 A） | server=srv_b');
    expect(content).toContain('团队甲（来源：显示 A） | server=srv_a');
  });
});
