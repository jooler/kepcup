import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { delegationStatusMessageKey, detailViewState } from './delegation-detail-view';

/**
 * 委派详情视图的正文状态机（D113）：不可用 / 加载 / 空态 / 消息列表。
 */

const base = {
  hasDelegation: true,
  exchangeConversationId: 'conv_ex' as string | null,
  openSettled: true,
  openFailed: false,
  messageCount: 3,
};

describe('detailViewState（委派详情正文状态）', () => {
  it('委派行未读到 / v1 行无交换会话 / open 失败 → 不可用', () => {
    expect(detailViewState({ ...base, hasDelegation: false })).toBe('unavailable');
    expect(detailViewState({ ...base, exchangeConversationId: null })).toBe('unavailable');
    expect(detailViewState({ ...base, openFailed: true })).toBe('unavailable');
  });

  it('委派在但 open 未返回 → 加载占位（即使消息为 0）', () => {
    expect(detailViewState({ ...base, openSettled: false, messageCount: 0 })).toBe('loading');
  });

  it('open 已返回且无消息（免打扰 parked 未投递）→ 空态；有消息 → 列表', () => {
    expect(detailViewState({ ...base, messageCount: 0 })).toBe('empty');
    expect(detailViewState({ ...base, messageCount: 1 })).toBe('messages');
    expect(detailViewState({ ...base })).toBe('messages');
  });

  it('正向跨实例委派（无本地交换会话）→ 远程详情面板，不进配对会话', () => {
    expect(
      detailViewState({
        ...base,
        remoteOutbound: true,
        exchangeConversationId: null,
        openSettled: false,
        messageCount: 0,
      }),
    ).toBe('remote');
    // 委派行未读到仍优先不可用
    expect(
      detailViewState({
        ...base,
        hasDelegation: false,
        remoteOutbound: true,
        exchangeConversationId: null,
      }),
    ).toBe('unavailable');
    // 非 remoteOutbound 时保持原行为
    expect(detailViewState({ ...base, remoteOutbound: false, exchangeConversationId: null })).toBe(
      'unavailable',
    );
  });
});

describe('delegationStatusMessageKey', () => {
  it('六种状态各自映射到对应 i18n key', () => {
    expect(delegationStatusMessageKey('submitted')).toBe('delegation.status.submitted');
    expect(delegationStatusMessageKey('working')).toBe('delegation.status.working');
    expect(delegationStatusMessageKey('awaiting_tasks')).toBe('delegation.status.awaiting_tasks');
    expect(delegationStatusMessageKey('completed')).toBe('delegation.status.completed');
    expect(delegationStatusMessageKey('failed')).toBe('delegation.status.failed');
    expect(delegationStatusMessageKey('cancelled')).toBe('delegation.status.cancelled');
  });
});

describe('DelegationDetailView 顶部（D157 收尾：去掉旧的委托状态文案）', () => {
  const view = readFileSync(new URL('./DelegationDetailView.svelte', import.meta.url), 'utf8');

  it('保留两个 Bot 药丸按钮，右侧不再渲染 delegation 状态', () => {
    expect(view).toContain('data-testid="delegation-detail-open-from"');
    expect(view).toContain('data-testid="delegation-detail-open-to"');
    expect(view).not.toContain('delegation-detail-status');
    expect(view).not.toContain('delegation.status.');
  });

  it('远端一侧走 delegation-party 解析，正向远程行渲染远程详情面板', () => {
    expect(view).toContain('delegationPartyName');
    expect(view).toContain('delegationPartyLocalBot');
    expect(view).toContain("remoteOutbound: delegation?.remoteDirection === 'outbound'");
    expect(view).toContain('data-testid="delegation-remote-detail"');
    expect(view).toContain('data-testid="delegation-remote-task"');
    expect(view).toContain('data-testid="delegation-remote-result"');
    expect(view).toContain('data-testid="delegation-remote-error"');
  });

  it('挂载 ApprovalDock 到配对会话 id：审批卡在委派详情里同样可确认/拒绝', () => {
    expect(view).toContain(
      "import ApprovalDock from '$lib/features/approvals/ApprovalDock.svelte';",
    );
    expect(view).toContain(
      'const exchangeConversationId = $derived(delegation?.exchangeConversationId ?? null);',
    );
    expect(view).toContain('<ApprovalDock conversationId={exchangeConversationId} />');
  });

  it('正向跨实例委派（无本地交换会话）不挂空的本地 ApprovalDock', () => {
    // 跨实例审批投影的事件通道尚未实现：本地 permissions store 里没有对端审批，
    // 挂载只会永远为空，因此远端委派不挂 ApprovalDock（本地委派保持上面的挂载）。
    expect(view).not.toContain('remoteOutboundFromConversationId');
    const docks = view.match(/<ApprovalDock /g) ?? [];
    expect(docks).toHaveLength(1);
    expect(view).toContain('<ApprovalDock conversationId={exchangeConversationId} />');
  });
});
