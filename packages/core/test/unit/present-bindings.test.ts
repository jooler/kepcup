import { describe, expect, it } from 'vitest';
import type { CoreServices } from '../../src/start.js';
import { bindPresentMethods } from '../../src/rpc/present-bindings.js';
import { withCaller } from '../../src/rpc/caller.js';

/** 右栏「产物 → 报告」RPC 绑定（present.listReports）：缺省 limit、游标透传、调用主体可见会话过滤。 */

const inputSchema = bindPresentMethods({} as CoreServices).app['present.listReports']!.input;

function call(services: CoreServices, input: unknown): Promise<unknown> {
  const spec = bindPresentMethods(services).app['present.listReports']!;
  return (spec.handle as (value: unknown) => Promise<unknown>)(spec.input.parse(input));
}

interface Recorded {
  botId: string;
  options: {
    limit?: number;
    before?: { createdAt: number; messageId: string };
    conversationIds?: readonly string[] | null;
  };
}

function makeServices(config: {
  visible?: Array<{ id: string }>;
  pairs?: Array<{ id: string }>;
  result?: {
    reports: Array<Record<string, unknown>>;
    total: number;
    hasMore: boolean;
  };
}) {
  const calls: Recorded[] = [];
  const principalCalls: Array<{ principalId: string; options?: unknown }> = [];
  const pairCalls: Array<string | null> = [];
  const services = {
    domain: {
      conversations: {
        listForPrincipal: async (principalId: string, options?: unknown) => {
          principalCalls.push({ principalId, options });
          return config.visible ?? [];
        },
        listPairs: async (principalId: string | null) => {
          pairCalls.push(principalId);
          return config.pairs ?? [];
        },
      },
      messages: {
        listPresentReports: async (botId: string, options: Recorded['options']) => {
          calls.push({ botId, options });
          return (
            config.result ?? {
              reports: [],
              total: 0,
              hasMore: false,
            }
          );
        },
      },
    },
  } as unknown as CoreServices;
  return { services, calls, principalCalls, pairCalls };
}

describe('present.listReports 绑定', () => {
  it('本机无调用主体：不按会话过滤，limit 缺省 30，游标原样透传，结果字段完整返回', async () => {
    const result = {
      reports: [
        {
          messageId: 'msg_1',
          messageSeq: 2,
          conversationId: 'conv_1',
          conversationTitle: '发布组',
          createdAt: 1_000,
          report: {
            title: '季度复盘',
            summary: '摘要',
            sections: [{ heading: '背景', body: '正文' }],
          },
        },
      ],
      total: 1,
      hasMore: false,
    };
    const { services, calls, principalCalls, pairCalls } = makeServices({ result });

    const output = await call(services, { botId: 'bot_a' });
    expect(calls).toEqual([{ botId: 'bot_a', options: { limit: 30, conversationIds: null } }]);
    expect(principalCalls).toEqual([]);
    expect(pairCalls).toEqual([]);
    expect(output).toEqual(result);

    await call(services, {
      botId: 'bot_a',
      limit: 5,
      before: { createdAt: 1_000, messageId: 'msg_1' },
    });
    expect(calls[1]).toEqual({
      botId: 'bot_a',
      options: {
        limit: 5,
        before: { createdAt: 1_000, messageId: 'msg_1' },
        conversationIds: null,
      },
    });
  });

  it('带调用主体：只查主体可见的会话（本人可见 + 配对会话，去重后传给查询）', async () => {
    const { services, calls, principalCalls, pairCalls } = makeServices({
      visible: [{ id: 'conv_a' }, { id: 'conv_p' }],
      pairs: [{ id: 'conv_p' }, { id: 'conv_pair' }],
    });

    await withCaller({ principalId: 'mbr_alice' }, () => call(services, { botId: 'bot_a' }));

    expect(principalCalls).toEqual([{ principalId: 'mbr_alice', options: { visibleOnly: true } }]);
    expect(pairCalls).toEqual(['mbr_alice']);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.options.conversationIds).toEqual(['conv_a', 'conv_p', 'conv_pair']);
    expect(calls[0]!.options.limit).toBe(30);
  });

  it('输入按契约校验：空 botId / 越界 limit 被拒绝', async () => {
    const { calls } = makeServices({});
    expect(() => inputSchema.parse({ botId: '' })).toThrow();
    expect(() => inputSchema.parse({ botId: 'bot_a', limit: 0 })).toThrow();
    expect(() => inputSchema.parse({ botId: 'bot_a', limit: 101 })).toThrow();
    expect(calls).toHaveLength(0);
  });
});
