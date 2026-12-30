import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Approval, Grant } from '@kepcup/shared';

/**
 * Approvals and grants can be loaded for more than one conversation at once.
 * `permissions.grants` stays the foreground (main view) list.
 */

const handlers = new Map<string, (payload: unknown) => void>();
const grantsByConversation: Record<string, Grant[]> = {};

function grant(id: string, conversationId: string): Grant {
  return {
    id,
    botId: 'bot_1',
    conversationId,
    path: '/tmp',
    access: 'read',
    duration: 'conversation',
    runId: null,
    approvalId: null,
    createdAt: 1,
    revokedAt: null,
  };
}

vi.mock('$lib/rpc/client.svelte', () => ({
  core: {
    coreStatus: null,
    onEvent: (event: string, handler: (payload: unknown) => void) => {
      handlers.set(event, handler);
      return () => handlers.delete(event);
    },
    call: async (method: string, params?: { conversationId?: string }) => {
      if (method === 'grants.list') {
        return { grants: grantsByConversation[params?.conversationId ?? ''] ?? [] };
      }
      if (method === 'approvals.list') return { approvals: [] };
      return {};
    },
  },
}));

const { permissions } = await import('./permissions.svelte');

beforeEach(() => {
  for (const key of Object.keys(grantsByConversation)) delete grantsByConversation[key];
  permissions.grants = [];
  permissions.approvals = {};
  permissions.pendingByConversation = {};
});

describe('permissions.loadForConversation', () => {
  it('keeps a foreground grants list and a second conversation side by side', async () => {
    grantsByConversation['conv_main'] = [grant('g_main', 'conv_main')];
    grantsByConversation['conv_card'] = [grant('g_card', 'conv_card')];

    permissions.start();
    await permissions.loadForConversation('conv_main');
    await permissions.loadForConversation('conv_card', { foreground: false });

    expect(permissions.grants.map((item) => item.id)).toEqual(['g_main']);
    expect(permissions.grantsOf('conv_card').map((item) => item.id)).toEqual(['g_card']);
    expect(permissions.grantsOf('conv_main').map((item) => item.id)).toEqual(['g_main']);

    handlers.get('grant.changed')?.({
      conversationId: 'conv_card',
      grants: [grant('g_card_2', 'conv_card')],
    });
    expect(permissions.grants.map((item) => item.id)).toEqual(['g_main']);
    expect(permissions.grantsOf('conv_card').map((item) => item.id)).toEqual(['g_card_2']);

    handlers.get('grant.changed')?.({
      conversationId: 'conv_main',
      grants: [],
    });
    expect(permissions.grants).toEqual([]);
  });
});

function approvalFixture(id: string, conversationId: string, visible?: string[]): Approval {
  return {
    id,
    kind: 'access',
    botId: 'bot_1',
    conversationId,
    runId: 'run_1',
    payload: { path: '/tmp/x', access: 'read' },
    status: 'pending',
    decision: null,
    autoApproved: false,
    messageId: null,
    createdAt: 1,
    decidedAt: null,
    ...(visible !== undefined ? { visibleConversationIds: visible } : {}),
  };
}

describe('permissions 委派审批的三界面可见性', () => {
  it('同一个审批在发起方 / 执行方 / 交换会话的 pendingOf 里都可见；处理一次后全部消失', () => {
    const visible = ['conv_b', 'conv_exchange'];
    const row = approvalFixture('apv_1', 'conv_a', visible);
    permissions.start();
    handlers.get('approval.created')?.({ conversationId: 'conv_a', approval: row });

    // 同一条行、同一个 id：三个界面都能拿到；无关会话不泄漏。
    expect(permissions.pendingOf('conv_a').map((a) => a.id)).toEqual(['apv_1']);
    expect(permissions.pendingOf('conv_b').map((a) => a.id)).toEqual(['apv_1']);
    expect(permissions.pendingOf('conv_exchange').map((a) => a.id)).toEqual(['apv_1']);
    expect(permissions.pendingOf('conv_other')).toEqual([]);
    expect(permissions.pendingCountOf('conv_b')).toBe(1);
    expect(permissions.pendingCountOf('conv_exchange')).toBe(1);

    // 任一界面处理（approval.resolved 广播带同一份 visibleConversationIds）→ 全部收起。
    handlers.get('approval.resolved')?.({
      conversationId: 'conv_a',
      approval: { ...row, status: 'approved' },
    });
    expect(permissions.pendingOf('conv_a')).toEqual([]);
    expect(permissions.pendingOf('conv_b')).toEqual([]);
    expect(permissions.pendingOf('conv_exchange')).toEqual([]);
    expect(permissions.pendingCountOf('conv_b')).toBe(0);
    expect(permissions.pendingCountOf('conv_exchange')).toBe(0);
  });

  it('旧 core / 团队来源的事件没带可见会话时，保留已知道的那份（卡片不消失）', () => {
    const row = approvalFixture('apv_2', 'conv_a', ['conv_b']);
    permissions.start();
    handlers.get('approval.created')?.({ conversationId: 'conv_a', approval: row });
    handlers.get('approval.resolved')?.({
      conversationId: 'conv_a',
      approval: approvalFixture('apv_2', 'conv_a'),
    });
    expect(permissions.approvals['apv_2']?.visibleConversationIds).toEqual(['conv_b']);
  });

  it('旧 core / 团队事件不带可见会话时，B 的卡片与角标一起收起（不能卡没了角标还在）', () => {
    const row = approvalFixture('apv_3', 'conv_a', ['conv_b']);
    permissions.start();
    handlers.get('approval.created')?.({ conversationId: 'conv_a', approval: row });
    expect(permissions.pendingCountOf('conv_b')).toBe(1);
    // 事件缺少 visibleConversationIds：store 合并后仍知道 conv_b，recount 必须
    // 用合并后的行，把 conv_b 的计数一起清掉。
    handlers.get('approval.resolved')?.({
      conversationId: 'conv_a',
      approval: { ...approvalFixture('apv_3', 'conv_a'), status: 'approved' },
    });
    expect(permissions.pendingOf('conv_b')).toEqual([]);
    expect(permissions.pendingCountOf('conv_b')).toBe(0);
    // 原会话的计数同样清掉。
    expect(permissions.pendingCountOf('conv_a')).toBe(0);
  });

  it('旧 core / 团队事件不带来源对话时，保留已知道的来源（卡片标注不闪烁）', () => {
    const sourceConversation = {
      conversationId: 'conv_pair',
      participants: [
        { botId: 'bot_1', name: '甲' },
        { botId: 'bot_2', name: '乙' },
      ],
    };
    const row = { ...approvalFixture('apv_5', 'conv_a', ['conv_b']), sourceConversation };
    permissions.start();
    handlers.get('approval.created')?.({ conversationId: 'conv_a', approval: row });
    expect(permissions.approvals['apv_5']?.sourceConversation).toEqual(sourceConversation);
    handlers.get('approval.resolved')?.({
      conversationId: 'conv_a',
      approval: { ...approvalFixture('apv_5', 'conv_a'), status: 'approved' },
    });
    expect(permissions.approvals['apv_5']?.sourceConversation).toEqual(sourceConversation);
  });

  it('loadForConversation 用合并后的行重算所有可见会话，不冲掉已知道的可见范围', async () => {
    // 模拟旧 core 的 approvals.list：不带 visibleConversationIds。
    const loadMock = vi.fn(async (method: string) => {
      if (method === 'approvals.list') {
        return { approvals: [approvalFixture('apv_4', 'conv_a')] };
      }
      if (method === 'grants.list') return { grants: [] };
      return {};
    });
    const visibleRow = approvalFixture('apv_4', 'conv_a', ['conv_b']);
    permissions.start();
    handlers.get('approval.created')?.({ conversationId: 'conv_a', approval: visibleRow });
    await permissions.loadForConversation('conv_a', { call: loadMock });
    expect(permissions.approvals['apv_4']?.visibleConversationIds).toEqual(['conv_b']);
    expect(permissions.pendingCountOf('conv_b')).toBe(1);
  });
});
