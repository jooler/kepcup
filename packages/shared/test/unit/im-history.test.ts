import { describe, expect, it } from 'vitest';
import {
  IM_ROUTING_DEFAULT_ROUNDS,
  groupImRounds,
  imRoundOldestSeq,
  recentImRounds,
  type ImHistoryEntry,
} from '../../src/domain/im-history.js';

function entry(seq: number, direction: 'in' | 'out', text: string, botId: string | null = null): ImHistoryEntry {
  return { seq, direction, botId: botId ?? (direction === 'out' ? 'bot_a' : null), text };
}

describe('im history round grouping (D156)', () => {
  it('collapses consecutive same-direction entries into blocks; in + out = one round', () => {
    const rounds = groupImRounds([
      entry(1, 'in', '在吗'),
      entry(2, 'in', '有个问题'),
      entry(3, 'out', '[[bot::A]]: 在的'),
      entry(4, 'out', '[[bot::B]]: 我也在'),
    ]);
    expect(rounds).toHaveLength(1);
    expect(rounds[0]!.blocks.map((block) => block.direction)).toEqual(['in', 'out']);
    expect(rounds[0]!.blocks[0]!.entries.map((e) => e.seq)).toEqual([1, 2]);
    // 跨 Bot 连续出站也算一条（保留各自前缀）。
    expect(rounds[0]!.blocks[1]!.entries.map((e) => e.text)).toEqual([
      '[[bot::A]]: 在的',
      '[[bot::B]]: 我也在',
    ]);
  });

  it('splits into multiple rounds and keeps leading out / trailing in as their own rounds', () => {
    const rounds = groupImRounds([
      entry(1, 'out', '[[bot::A]]: 早先的回复'),
      entry(2, 'in', '第一问'),
      entry(3, 'out', '[[bot::A]]: 第一答'),
      entry(4, 'in', '第二问'),
      entry(5, 'in', '补充'),
      entry(6, 'out', '[[bot::B]]: 第二答'),
      entry(7, 'in', '刚发的，还没回'),
    ]);
    expect(rounds.map((round) => round.blocks.map((b) => b.direction))).toEqual([
      ['out'],
      ['in', 'out'],
      ['in', 'out'],
      ['in'],
    ]);
    expect(rounds[3]!.blocks[0]!.entries.map((e) => e.seq)).toEqual([7]);
  });

  it('sorts unordered input by seq and handles empty input', () => {
    expect(groupImRounds([])).toEqual([]);
    const rounds = groupImRounds([
      entry(2, 'out', '[[bot::A]]: b'),
      entry(1, 'in', 'a'),
    ]);
    expect(rounds).toHaveLength(1);
    expect(rounds[0]!.blocks[0]!.entries[0]!.seq).toBe(1);
  });

  it('recentImRounds takes the latest N rounds and reports the oldest seq', () => {
    const entries: ImHistoryEntry[] = [];
    for (let index = 0; index < 15; index++) {
      entries.push(entry(index * 2 + 1, 'in', `q${index}`));
      entries.push(entry(index * 2 + 2, 'out', `[[bot::A]]: a${index}`));
    }
    const recent = recentImRounds(entries);
    expect(recent).toHaveLength(IM_ROUTING_DEFAULT_ROUNDS);
    expect(imRoundOldestSeq(recent[0]!)).toBe(11); // 第 6 轮（0-based 5）从 seq 11 开始
    expect(recentImRounds(entries, 2)).toHaveLength(2);
    expect(recentImRounds(entries, 0)).toEqual([]);
  });
});
