import type { Delegation } from '@kepcup/shared';
import { delegationOfRun } from '../dispatch/delegation-lookup.js';

/**
 * 一条审批的「可见会话」（v2.3 §3.7 执行归属映射的展示侧）。
 *
 * 委派执行中的审批行只落一个 `conversation_id`（发起方 A 的私聊），但用户
 * 可能在三个界面里遇到同一个阻塞：A 与用户的对话、执行方 B 与用户的对话、
 * A↔B 的交换会话（以及任务详情页——它按 A 的私聊取数）。这里按委派关系推导
 * 出全部相关会话，渲染端据此把同一条审批显示在这些会话里；审批本身仍只有
 * 一行、一次决定，处理入口幂等。
 *
 * 推导规则（不含审批自己的 `conversationId`，那一条按字段直接命中）：
 * - run 所在的会话（委派任务住在交换会话；v1 存量住在 B 的私聊）；
 * - 该 run / 会话所属委派的发起方会话、执行方会话、交换会话；
 * - 沿发起方会话继续向上走（嵌套委派：A→B→C 时 C 的卡也要出现在 A 的私聊）。
 * 只覆盖委派链路，普通任务 / 对话轮的审批仍只在它自己的会话里出现。
 */

interface AudienceRuns {
  get(id: string): Promise<{ conversationId: string | null; originRunId?: string | null } | null>;
}

interface AudienceDelegations {
  byExchange(conversationId: string): Promise<Delegation | null>;
  anyByRun(runId: string): Promise<Delegation | null>;
  byTaskId(taskId: string): Promise<Delegation | null>;
}

/** D157: pair conversations are shared by many delegations — no 1:1 fallback. */
interface AudienceConversations {
  get(id: string): Promise<{ type: string; pairKey?: string | null } | null>;
}

export interface ApprovalAudienceDeps {
  runs: AudienceRuns;
  delegations: AudienceDelegations;
  /**
   * Optional: when present, a persistent `bot_direct` pair conversation
   * (pair_key set) never resolves a delegation through `byExchange` — its
   * runs without a delegation (bot_chat wakes) belong to no issuer.
   */
  conversations?: AudienceConversations;
}

/** Depth guard for nested delegations (delegation depth is capped at 3). */
const MAX_HOPS = 5;

export async function approvalAudienceOf(
  deps: ApprovalAudienceDeps,
  input: { runId: string | null; conversationId: string | null },
): Promise<string[]> {
  const ids = new Set<string>();
  if (input.conversationId !== null) ids.add(input.conversationId);
  const runConversation =
    input.runId !== null ? ((await deps.runs.get(input.runId))?.conversationId ?? null) : null;
  if (runConversation !== null) ids.add(runConversation);
  let current: string | null = runConversation ?? input.conversationId;
  let runId: string | null = input.runId;
  const seen = new Set<string>();
  const delegationLookup = {
    runs: {
      get: async (id: string) => {
        const run = await deps.runs.get(id);
        return run === null ? null : { id, originRunId: run.originRunId ?? null };
      },
    },
    delegations: deps.delegations,
  };
  for (let hop = 0; hop < MAX_HOPS; hop += 1) {
    // D157: a persistent bot_direct conversation is shared by many delegations
    // — resolve the delegation from the run / task (originRunId), never from
    // the conversation itself. Legacy rows without a run fall back to the
    // conversation lookup.
    const visitKey = `${current ?? ''}\u0000${runId ?? ''}`;
    if (seen.has(visitKey)) break;
    seen.add(visitKey);
    let delegation: Delegation | null = await delegationOfRun(delegationLookup, runId);
    if (delegation === null && current !== null) {
      // D157: only a legacy per-delegation exchange conversation still maps
      // 1:1 to its delegation. A persistent pair conversation is shared by
      // many delegations (a run without one is a bot_chat wake): borrowing
      // the newest unrelated delegation would widen the card to chats the
      // user never issued it from.
      const isPair = await isPairConversation(deps, current);
      if (!isPair) delegation = await deps.delegations.byExchange(current);
    }
    if (delegation === null) break;
    if (delegation.remoteDirection === 'inbound') {
      // 反向入站委派：fromConversationId 是远端会话 id（不属于本地界面），
      // 不加进可见受众，也不沿它继续上溯；只保留本地执行方 / 交换会话。
      if (delegation.toConversationId !== null) ids.add(delegation.toConversationId);
      if (delegation.exchangeConversationId !== null) ids.add(delegation.exchangeConversationId);
      break;
    }
    ids.add(delegation.fromConversationId);
    if (delegation.toConversationId !== null) ids.add(delegation.toConversationId);
    if (delegation.exchangeConversationId !== null) ids.add(delegation.exchangeConversationId);
    const next: string | null = delegation.fromConversationId;
    if (next === null) break;
    if (next === current && (delegation.fromRunId === null || delegation.fromRunId === runId)) {
      break;
    }
    current = next;
    runId = delegation.fromRunId;
  }
  return [...ids];
}

async function isPairConversation(
  deps: ApprovalAudienceDeps,
  conversationId: string,
): Promise<boolean> {
  if (deps.conversations === undefined) return false;
  try {
    const conversation = await deps.conversations.get(conversationId);
    return conversation !== null && conversation.pairKey != null;
  } catch {
    // Audience projection is a read path: a failed lookup keeps the legacy
    // shape rather than dropping a card.
    return false;
  }
}
