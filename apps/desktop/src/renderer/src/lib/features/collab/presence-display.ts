import type { CollabPresenceEntry } from '@kepcup/shared';

/**
 * 输入区上方多端状态列表的展示口径（2026-12）。
 *
 * - 团队来源：`clientName` 是成员权威显示名，`deviceName` 是自报设备名 ——
 *   显示「JERR - Mac 浏览器」；
 * - 单用户来源：`clientName` 本身就是设备名（没有第二个名字可拼）——原样显示。
 */

type NamedEntry = Pick<CollabPresenceEntry, 'clientName'> & {
  deviceName?: string | undefined;
};

/** 「用户显示名 - 设备名」；只有设备名 / 两者相同 / 缺设备名时退化成 clientName。 */
export function presenceDisplayName(entry: NamedEntry): string {
  const device = entry.deviceName?.trim() ?? '';
  const client = entry.clientName.trim();
  if (device.length > 0 && client.length > 0 && device !== client) {
    return `${client} - ${device}`;
  }
  return client.length > 0 ? client : device;
}

/** 列表动作只有两种：正在输入 / 正在查看（away 归入查看）。 */
export function presenceActionKey(
  entry: Pick<CollabPresenceEntry, 'state'>,
): 'collab.presenceTyping' | 'collab.presenceViewing' {
  return entry.state === 'typing' ? 'collab.presenceTyping' : 'collab.presenceViewing';
}

const STATE_RANK = { typing: 0, viewing: 1, away: 2 } as const;

/** 正在输入的排前面；同状态按「用户 - 设备」稳定排序，状态切换时不乱跳。 */
export function sortPresenceEntries(
  entries: readonly CollabPresenceEntry[],
): CollabPresenceEntry[] {
  return [...entries].sort((a, b) => {
    const rank = STATE_RANK[a.state] - STATE_RANK[b.state];
    if (rank !== 0) return rank;
    return presenceDisplayName(a).localeCompare(presenceDisplayName(b));
  });
}
