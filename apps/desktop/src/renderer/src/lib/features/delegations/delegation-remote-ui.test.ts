import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * 跨实例委派的渲染层收尾（docs/design/27-butler-and-delegation.md §3.11）：
 * 远端 Bot 名称 / 头像兜底、正向远程药丸详情、反向入站隐藏配对会话的发送方
 * 解析。组件逻辑的纯函数部分在 delegation-party.test.ts / exchange-message.test.ts，
 * 这里静态核对各组件确实接上了这些兜底链。
 */

const read = (relative: string): string => readFileSync(new URL(relative, import.meta.url), 'utf8');

describe('DelegationCard（药丸）远端兜底', () => {
  const card = read('./DelegationCard.svelte');

  it('双方名称/头像走 delegation-party 解析，并展示远端服务器提示', () => {
    expect(card).toContain('delegationPartyName');
    expect(card).toContain('delegationPartyLocalBot');
    expect(card).toContain('delegationServerLabel');
    expect(card).toContain('data-testid="delegation-remote-server"');
    // 不再直接用 contacts.bots.find 解析委派双方
    expect(card).not.toContain('contacts.bots.find((b) => b.id === delegation.toBotId)');
    expect(card).not.toContain('contacts.bots.find((b) => b.id === delegation.fromBotId)');
  });
});

describe('ChatMessageRow（交换会话发送方）远端兜底', () => {
  const row = read('../chats/ChatMessageRow.svelte');

  it('入站远程发送方优先 remotePeerName，不借用同 id 本地 Bot 头像', () => {
    expect(row).toContain('exchangeRemotePeerOf');
    expect(row).toContain('senderIsRemote');
    expect(row).toContain('exchangeRemote?.name');
    expect(row).toContain('message.senderBotId === null || senderIsRemote');
  });
});

describe('BotPairView 远端参与方兜底', () => {
  const view = read('../bot-pairs/BotPairView.svelte');

  it('按委派行解析远端发起方名称，并禁用打开远端对话的按钮', () => {
    expect(view).toContain('exchangeRemotePeerOf');
    expect(view).toContain('remotePeer.name');
    expect(view).toContain('disabled={remotePeer !== null}');
  });
});
