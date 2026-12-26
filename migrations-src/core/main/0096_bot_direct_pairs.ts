/**
 * Bot 间持续委托对话（D157 阶段 1）：`bot_direct` 会话从「一次委托一个交换
 * 会话」改为「一对 Bot（同一 owner 下）一个持久会话」。
 *
 * - `conversations.pair_key`：确定性配对键（`owner:<principalId>|<排序后的两个
 *   botId>`，可空——仅 `bot_direct` 使用；存量行由阶段 3 迁移回填）。
 * - 唯一部分索引 `conversations_one_pair_per_bots`：同一配对键至多一个
 *   `bot_direct` 会话（并发 openPair 的兜底；NULL 不参与）。
 * - `delegations.exchange_conversation_id` 普通索引：多条委托指向同一配对会话，
 *   按会话反查不再依赖唯一性。
 * - `bot_chat_state`：自由对话（`message_bot`）的往返熔断 / 冷却状态，按配对键
 *   一行（连续往返计数、最近发送方、暂停截止时间）。
 */
import type { MigrationSpec } from '@kepcup/schema';

export const spec: MigrationSpec = {
  name: 'bot_direct_pairs',
  store: 'main',
  versions: { sqlite: 96, postgres: 8 },
  requiresForeignKeysOff: false,
  operations: [
    {
      kind: 'addColumn',
      table: 'conversations',
      column: { name: 'pair_key', type: 'text' },
    },
    {
      kind: 'createIndex',
      table: 'conversations',
      index: {
        name: 'conversations_one_pair_per_bots',
        columns: ['pair_key'],
        unique: true,
        where: "type = 'bot_direct' AND pair_key IS NOT NULL",
      },
    },
    {
      kind: 'createIndex',
      table: 'delegations',
      index: { name: 'delegations_exchange', columns: ['exchange_conversation_id'] },
    },
    {
      kind: 'createTable',
      table: {
        name: 'bot_chat_state',
        columns: [
          { name: 'pair_key', type: 'text', primaryKey: true },
          {
            name: 'consecutive_hops',
            type: 'int',
            notNull: true,
            default: { kind: 'literal', value: 0 },
          },
          { name: 'last_from_bot_id', type: 'text' },
          { name: 'last_at', type: 'timestampMs' },
          { name: 'paused_until', type: 'timestampMs' },
        ],
      },
    },
  ],
};
