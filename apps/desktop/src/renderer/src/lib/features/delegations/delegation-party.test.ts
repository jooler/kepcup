import { describe, expect, it } from 'vitest';
import type { Bot, Delegation } from '@kepcup/shared';
import {
  delegationPartyLocalBot,
  delegationPartyName,
  delegationServerLabel,
  isRemoteDelegation,
  isRemoteParty,
} from './delegation-party';

/**
 * 跨实例委派展示解析：远端一侧优先 remotePeerName（不与本地同 id Bot 混淆），
 * 头像不借用本地同 id Bot；服务器名按 remoteServerName → 连接清单 → hash 回退。
 */

function delegation(overrides: Partial<Delegation> = {}): Delegation {
  return {
    id: 'dlg_1',
    fromBotId: 'bot_a',
    toBotId: 'bot_b',
    fromConversationId: 'conv_a',
    toConversationId: null,
    exchangeConversationId: null,
    taskText: '任务',
    status: 'working',
    depth: 1,
    fromRunId: null,
    sentMessageId: null,
    toMessageId: null,
    runId: null,
    resultExcerpt: null,
    resultMessageId: null,
    resultCardId: null,
    errorText: null,
    intent: 'request',
    taskIds: [],
    remoteDirection: null,
    remoteServerId: null,
    remoteServerName: null,
    remotePeerName: null,
    remoteDelegationId: null,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  } as Delegation;
}

const localBots = [{ id: 'bot_a' }, { id: 'bot_b' }] as Bot[];
const localName = (id: string): string =>
  id === 'bot_a' ? '本地甲' : id === 'bot_b' ? '本地乙' : '';

describe('isRemoteDelegation / isRemoteParty', () => {
  it('本地委派不是跨实例；outbound 远端在 to 侧，inbound 远端在 from 侧', () => {
    expect(isRemoteDelegation(delegation())).toBe(false);
    const outbound = delegation({ remoteDirection: 'outbound' });
    expect(isRemoteDelegation(outbound)).toBe(true);
    expect(isRemoteParty(outbound, 'to')).toBe(true);
    expect(isRemoteParty(outbound, 'from')).toBe(false);
    const inbound = delegation({ remoteDirection: 'inbound' });
    expect(isRemoteDelegation(inbound)).toBe(true);
    expect(isRemoteParty(inbound, 'from')).toBe(true);
    expect(isRemoteParty(inbound, 'to')).toBe(false);
  });
});

describe('delegationPartyName / delegationPartyLocalBot', () => {
  it('本地委派两侧都走本地名称 / 通讯录', () => {
    const row = delegation();
    expect(delegationPartyName(row, 'from', localName)).toBe('本地甲');
    expect(delegationPartyName(row, 'to', localName)).toBe('本地乙');
    expect(delegationPartyLocalBot(row, 'from', localBots)?.id).toBe('bot_a');
    expect(delegationPartyLocalBot(row, 'to', localBots)?.id).toBe('bot_b');
  });

  it('正向远程：目标侧用 remotePeerName，即使本地有同 id Bot 也不顶替、不借头像', () => {
    const row = delegation({
      remoteDirection: 'outbound',
      remotePeerName: '团队乙',
      toBotId: 'bot_b',
    });
    expect(delegationPartyName(row, 'to', localName)).toBe('团队乙');
    expect(delegationPartyLocalBot(row, 'to', localBots)).toBeNull();
    // 发起侧是本机 Bot，照常走本地解析
    expect(delegationPartyName(row, 'from', localName)).toBe('本地甲');
    expect(delegationPartyLocalBot(row, 'from', localBots)?.id).toBe('bot_a');
  });

  it('反向远程：发起侧用 remotePeerName（同 id 本地 Bot 不顶替），目标侧是本机 Bot', () => {
    const row = delegation({
      remoteDirection: 'inbound',
      remotePeerName: '团队甲',
      fromBotId: 'bot_a',
    });
    expect(delegationPartyName(row, 'from', localName)).toBe('团队甲');
    expect(delegationPartyLocalBot(row, 'from', localBots)).toBeNull();
    expect(delegationPartyName(row, 'to', localName)).toBe('本地乙');
    expect(delegationPartyLocalBot(row, 'to', localBots)?.id).toBe('bot_b');
  });

  it('远端侧缺 remotePeerName 时回退远端 botId（不退到本地同 id 名称）', () => {
    const row = delegation({ remoteDirection: 'outbound', remotePeerName: null });
    expect(delegationPartyName(row, 'to', localName)).toBe('bot_b');
    expect(delegationPartyName(row, 'to', () => '')).toBe('bot_b');
  });
});

describe('delegationServerLabel', () => {
  it('本地委派返回 null', () => {
    expect(delegationServerLabel(delegation())).toBeNull();
  });

  it('outbound 用 remoteServerName；缺失时按 hash 解析，再回退 hash', () => {
    expect(
      delegationServerLabel(
        delegation({ remoteDirection: 'outbound', remoteServerName: '公司团队' }),
      ),
    ).toBe('公司团队');
    expect(
      delegationServerLabel(
        delegation({
          remoteDirection: 'outbound',
          remoteServerName: null,
          remoteServerId: 'hash1',
        }),
        (hash) => (hash === 'hash1' ? '连接清单里的名字' : null),
      ),
    ).toBe('连接清单里的名字');
    expect(
      delegationServerLabel(
        delegation({ remoteDirection: 'inbound', remoteServerId: 'hash1' }),
        () => null,
      ),
    ).toBe('hash1');
  });

  it('无服务器标识时返回 null', () => {
    expect(delegationServerLabel(delegation({ remoteDirection: 'inbound' }))).toBeNull();
  });
});
