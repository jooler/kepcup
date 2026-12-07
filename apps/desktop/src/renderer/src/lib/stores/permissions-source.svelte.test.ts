import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Grant, PermissionModeState } from '@kepcup/shared';

/**
 * 权限级别按会话来源路由（T7 融合视图）：团队会话的 `permissions.mode.*`
 * 必须走团队连接，落到本机 core 会撞 `permission_modes.conversation_id` 外键
 * （2026-12 生产 500：FOREIGN KEY constraint failed）。
 */

const h = vi.hoisted(() => ({
  coreCalls: [] as Array<{ method: string; input: unknown }>,
  teamCalls: [] as Array<{ source: string; method: string; input: unknown }>,
  mode: (conversationId: string): PermissionModeState => ({
    conversationId,
    mode: 'manual',
    source: 'conversation',
    inheritedFrom: null,
    enabledAt: null,
    until: null,
  }),
}));

vi.mock('svelte-sonner', () => ({ toast: { error: () => undefined, warning: () => undefined } }));

vi.mock('$lib/rpc/client.svelte', () => ({
  core: {
    coreStatus: null,
    connection: 'connected',
    onEvent: () => () => undefined,
    onConnected: () => () => undefined,
    call: async (method: string, input: unknown) => {
      h.coreCalls.push({ method, input });
      return method.startsWith('permissions.mode.') ? h.mode('local_conv') : {};
    },
    callTeam: async () => {
      throw new Error('no team context');
    },
  },
}));

vi.mock('$lib/rpc/connections.svelte', async (importOriginal) => {
  // eslint-disable-next-line @typescript-eslint/consistent-type-imports -- 测试 mock 的模块类型标注。
  const actual = (await importOriginal()) as typeof import('$lib/rpc/connections.svelte');
  return {
    ...actual,
    connections: {
      sources: () => ['local', 'team:h1'],
      onSourcesChanged: () => () => undefined,
      get: (source: string) => ({
        status: 'connected',
        memberId: source === 'team:h1' ? 'mbr_self' : null,
        call: async (method: string, input: unknown) => {
          h.teamCalls.push({ source, method, input });
          if (method === 'approvals.list') return { approvals: [] };
          if (method === 'grants.revoke') return { ok: true };
          return h.mode((input as { conversationId: string }).conversationId);
        },
      }),
    },
  };
});

const { permissions } = await import('./permissions.svelte');

beforeEach(() => {
  h.coreCalls = [];
  h.teamCalls = [];
});

describe('permissions.mode.* 按会话来源路由', () => {
  it('两个菜单挂载点都把会话来源传给菜单（漏传会静默回退本机）', () => {
    const chatView = readFileSync(
      resolve('apps/desktop/src/renderer/src/lib/features/chats/ChatView.svelte'),
      'utf8',
    );
    const projectHeader = readFileSync(
      resolve('apps/desktop/src/renderer/src/lib/features/project/ProjectHeader.svelte'),
      'utf8',
    );
    expect(chatView).toContain('conversationId={current.conversation.id}');
    expect(chatView).toContain('source={session.viewSource}');
    expect(chatView).toContain("current.conversation.type === 'project'");
    expect(projectHeader).toContain('conversationId={current.conversation.id}');
    expect(projectHeader).toContain('source={chat.currentViewSource}');
    expect(projectHeader).toContain('projectLeadBotId={current.conversation.leadBotId ?? null}');
  });

  it('项目权限盾牌按负责人认定：非负责人点击只弹提示，不打开级别菜单', () => {
    const menu = readFileSync(
      resolve('apps/desktop/src/renderer/src/lib/features/approvals/PermissionModeMenu.svelte'),
      'utf8',
    );
    expect(menu).toContain('canManageProjectPermissions');
    expect(menu).toContain('projectLeadBotId');
    expect(menu).toContain('data-manageable="false"');
    expect(menu).toContain('permission-mode-lead-notice');
    expect(menu).toContain("t('permissionMode.leadOnlyTitle')");
  });

  it('loadForConversation 记录会话来源后，loadMode 走同一团队连接', async () => {
    await permissions.loadForConversation('conv_team', {
      source: 'team:h1',
      call: async (method: string) => {
        if (method === 'permissions.mode.get') return h.mode('conv_team');
        if (method === 'approvals.list') return { approvals: [] };
        return { grants: [] };
      },
    });
    h.teamCalls = [];
    await permissions.loadMode('conv_team');
    expect(h.teamCalls).toEqual([
      {
        source: 'team:h1',
        method: 'permissions.mode.get',
        input: { conversationId: 'conv_team' },
      },
    ]);
    expect(h.coreCalls).toEqual([]);
  });

  it('同一 conversationId 在本机 / 团队各有一份缓存，互不覆盖', async () => {
    const load = (mode: PermissionModeState) => async (method: string) => {
      if (method === 'permissions.mode.get') return mode;
      if (method === 'approvals.list') return { approvals: [] };
      return { grants: [] };
    };
    await permissions.loadForConversation('same_id', {
      source: 'local',
      call: load({ ...h.mode('same_id'), mode: 'auto' }),
    });
    await permissions.loadForConversation('same_id', {
      source: 'team:h1',
      call: load({ ...h.mode('same_id'), mode: 'bypass' }),
    });
    expect(permissions.modeOf('same_id', 'local').mode).toBe('auto');
    expect(permissions.modeOf('same_id', 'team:h1').mode).toBe('bypass');
  });

  it('setMode 对团队会话写团队连接，对未标记会话仍落本机 core', async () => {
    await permissions.loadForConversation('conv_team', {
      source: 'team:h1',
      call: async (method: string) => {
        if (method === 'permissions.mode.get') return h.mode('conv_team');
        if (method === 'approvals.list') return { approvals: [] };
        return { grants: [] };
      },
    });
    h.teamCalls = [];
    h.coreCalls = [];
    await expect(permissions.setMode('conv_team', 'auto', 4)).resolves.toBe(true);
    expect(h.teamCalls).toEqual([
      {
        source: 'team:h1',
        method: 'permissions.mode.set',
        input: { conversationId: 'conv_team', mode: 'auto', hours: 4, acknowledgeRisk: true },
      },
    ]);
    expect(h.coreCalls).toEqual([]);

    await expect(permissions.setMode('conv_local', 'manual')).resolves.toBe(true);
    expect(h.coreCalls).toEqual([
      {
        method: 'permissions.mode.set',
        input: { conversationId: 'conv_local', mode: 'manual' },
      },
    ]);
  });

  it('事件带来源时，后续 setMode 也按该来源路由', async () => {
    permissions.ingestSourceEvent('team:h1', 'permissions.mode.changed', {
      state: h.mode('conv_event'),
    });
    await expect(permissions.setMode('conv_event', 'manual')).resolves.toBe(true);
    expect(h.teamCalls).toContainEqual({
      source: 'team:h1',
      method: 'permissions.mode.set',
      input: { conversationId: 'conv_event', mode: 'manual' },
    });
    expect(h.coreCalls).toEqual([]);
  });

  it('团队会话的授权撤销 / 审批重读也走团队连接', async () => {
    const grant = {
      id: 'g_team',
      botId: 'bot_1',
      conversationId: 'conv_grant',
      path: '/tmp/x',
      access: 'read',
      duration: 'conversation',
      runId: null,
      approvalId: null,
      createdAt: 1,
      revokedAt: null,
    } satisfies Grant;
    permissions.ingestSourceEvent('team:h1', 'grant.changed', {
      conversationId: 'conv_grant',
      grants: [grant],
    });
    h.teamCalls = [];
    h.coreCalls = [];
    await permissions.revokeGrant('g_team');
    await permissions.reloadApprovals('conv_grant');
    expect(h.teamCalls).toEqual([
      { source: 'team:h1', method: 'grants.revoke', input: { id: 'g_team' } },
      { source: 'team:h1', method: 'approvals.list', input: { conversationId: 'conv_grant' } },
    ]);
    expect(h.coreCalls).toEqual([]);
    expect(permissions.grantsOf('conv_grant')).toEqual([]);
  });
});
