/**
 * 通道视角的双向消息历史与轮分组（D156；docs/design/54-im-channel.md）。
 *
 * 历史按账号内单调 `seq` 排列：入站（用户 → 通道）与出站（Bot → 通道，记录
 * 实际发送串，含 `[[bot::…]]:` 前缀）。「轮」的定义（用户拍板）：
 * - 连续同方向条目折叠成一块（连续 Bot 消息算一条，保留各行自己的前缀；
 *   跨 Bot 连续也算一条）；
 * - 一条 in 块 + 一条 out 块 = 一轮（块内条目保持 seq 升序）；
 * - 开头只有 out 块单独成轮（历史故事的开头，没有对应的用户提问）；
 * - 末尾只有 in 块 = 当前未完成轮（用户刚发、Bot 还没回）。
 *
 * 纯函数，供后台路由 Agent 的最近 N 轮读取与往前翻页共用，不依赖 core。
 */

export const IM_ROUTING_DEFAULT_ROUNDS = 10;

export interface ImHistoryEntry {
  seq: number;
  direction: 'in' | 'out';
  /** 出站条目所属 Bot（入站为 null）。 */
  botId: string | null;
  /** 入站 = 原文；出站 = 实际发送串（含前缀）。 */
  text: string;
}

export interface ImHistoryBlock {
  direction: 'in' | 'out';
  entries: ImHistoryEntry[];
}

export interface ImHistoryRound {
  blocks: ImHistoryBlock[];
}

/**
 * 把按 seq 升序排列的历史条目分块并组轮。输入乱序时会先按 seq 稳定排序；
 * 空数组返回空轮列表。
 */
export function groupImRounds(entries: readonly ImHistoryEntry[]): ImHistoryRound[] {
  if (entries.length === 0) return [];
  const sorted = [...entries].sort((a, b) => a.seq - b.seq);
  const blocks: ImHistoryBlock[] = [];
  for (const entry of sorted) {
    const last = blocks[blocks.length - 1];
    if (last !== undefined && last.direction === entry.direction) {
      last.entries.push(entry);
    } else {
      blocks.push({ direction: entry.direction, entries: [entry] });
    }
  }
  const rounds: ImHistoryRound[] = [];
  let pendingIn: ImHistoryBlock | null = null;
  for (const block of blocks) {
    if (block.direction === 'in') {
      if (pendingIn !== null) rounds.push({ blocks: [pendingIn] });
      pendingIn = block;
      continue;
    }
    if (pendingIn !== null) {
      rounds.push({ blocks: [pendingIn, block] });
      pendingIn = null;
    } else {
      rounds.push({ blocks: [block] });
    }
  }
  if (pendingIn !== null) rounds.push({ blocks: [pendingIn] });
  return rounds;
}

/** 取最近 `count` 轮（默认 {@link IM_ROUTING_DEFAULT_ROUNDS}）。 */
export function recentImRounds(
  entries: readonly ImHistoryEntry[],
  count: number = IM_ROUTING_DEFAULT_ROUNDS,
): ImHistoryRound[] {
  if (count <= 0) return [];
  const rounds = groupImRounds(entries);
  return rounds.slice(-count);
}

/** 一轮里最旧的 seq（给路由 Agent 的翻页游标；空轮返回 null）。 */
export function imRoundOldestSeq(round: ImHistoryRound): number | null {
  let oldest: number | null = null;
  for (const block of round.blocks) {
    for (const entry of block.entries) {
      if (oldest === null || entry.seq < oldest) oldest = entry.seq;
    }
  }
  return oldest;
}
