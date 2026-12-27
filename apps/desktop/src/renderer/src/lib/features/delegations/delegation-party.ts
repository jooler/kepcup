import type { Bot, Delegation } from '@kepcup/shared';

/**
 * 跨实例委派（docs/design/27-butler-and-delegation.md §3.11）的展示解析：
 * 委派双方各自可能是本地 Bot（通讯录里有记录）或远端团队服务器 Bot（不在
 * 本地通讯录，只有 `remotePeerName` / `remoteServerName` 快照；且其 id 可能
 * 与本地同 id Bot 撞）。纯函数，node 环境直接单测。
 */
export type DelegationPartySide = 'from' | 'to';

type PartyRow = Pick<
  Delegation,
  | 'fromBotId'
  | 'toBotId'
  | 'remoteDirection'
  | 'remotePeerName'
  | 'remoteServerId'
  | 'remoteServerName'
>;

/** 是否为跨实例委派行（本地委派的 `remoteDirection` 为空）。 */
export function isRemoteDelegation(row: Pick<Delegation, 'remoteDirection'>): boolean {
  return row.remoteDirection === 'outbound' || row.remoteDirection === 'inbound';
}

/** 某侧是否为远端一方：outbound 的目标侧 / inbound 的发起侧。 */
export function isRemoteParty(
  row: Pick<Delegation, 'remoteDirection'>,
  side: DelegationPartySide,
): boolean {
  return (
    (row.remoteDirection === 'outbound' && side === 'to') ||
    (row.remoteDirection === 'inbound' && side === 'from')
  );
}

/**
 * 委派双方的显示名。远端一侧优先 `remotePeerName`——远端 Bot id 可能与本地
 * Bot 撞 id，不能拿本地通讯录的同 id 记录顶替；本地一侧沿用通讯录 /
 * `chat.botName` 解析。
 */
export function delegationPartyName(
  row: PartyRow,
  side: DelegationPartySide,
  localNameOf: (botId: string) => string,
): string {
  const botId = side === 'from' ? row.fromBotId : row.toBotId;
  if (isRemoteParty(row, side)) {
    const remote = row.remotePeerName?.trim() ?? '';
    return remote.length > 0 ? remote : botId;
  }
  return localNameOf(botId).trim() || botId;
}

/**
 * 某侧对应的本地 Bot 记录（头像 / 强调色来源）。远端一侧一律 null：远端
 * Bot 不在本地通讯录，同 id 的本地 Bot 是另一个员工，也不能借用其头像；
 * 调用方传 null 让头像落到通用首字母占位。
 */
export function delegationPartyLocalBot<B extends Pick<Bot, 'id'>>(
  row: Pick<Delegation, 'fromBotId' | 'toBotId' | 'remoteDirection'>,
  side: DelegationPartySide,
  localBots: readonly B[],
): B | null {
  if (isRemoteParty(row, side)) return null;
  const botId = side === 'from' ? row.fromBotId : row.toBotId;
  return localBots.find((bot) => bot.id === botId) ?? null;
}

/**
 * 跨实例委派所在团队服务器的展示名：优先 `remoteServerName`（outbound 行
 * 有）；缺失时按 hash 查本机团队服务器清单（inbound 行 remoteServerName 为空），
 * 都查不到回退 hash 本身。本地委派返回 null。
 */
export function delegationServerLabel(
  row: Pick<Delegation, 'remoteDirection' | 'remoteServerId' | 'remoteServerName'>,
  resolveServerName: (serverHash: string) => string | null | undefined = () => null,
): string | null {
  if (!isRemoteDelegation(row)) return null;
  const named = row.remoteServerName?.trim() ?? '';
  if (named.length > 0) return named;
  const hash = row.remoteServerId?.trim() ?? '';
  if (hash.length === 0) return null;
  const resolved = resolveServerName(hash)?.trim() ?? '';
  return resolved.length > 0 ? resolved : hash;
}
