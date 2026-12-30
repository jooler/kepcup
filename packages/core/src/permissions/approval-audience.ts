import type { ApprovalSourceConversation, Delegation } from '@kepcup/shared';
import { delegationOfRun } from '../dispatch/delegation-lookup.js';

/**
 * 一条审批的「可见会话」（v2.3 §3.7 执行归属映射的展示侧）。
 *
 * 委派执行中的审批行只落一个 `conversation_id`（发起方 A 的私聊），但用户
 * 可能在多个界面里遇到同一个阻塞：A 与用户的对话、执行方 B 与用户的对话、
 * A↔B 的配对会话（以及任务详情页——它按 A 的私聊取数）。这里按委派关系与
 * 配对会话推导出全部相关会话，渲染端据此把同一条审批显示在这些会话里；
 * 审批本身仍只有一行、一次决定，处理入口幂等。
 *
 * 推导规则（不含审批自己的 `conversationId`，那一条按字段直接命中）：
 * - run 所在的会话（委派任务住在交换会话 / 配对会话；v1 存量住在 B 的私聊）；
 * - 该 run / 会话所属委派的发起方会话、执行方会话、交换会话；
 * - 沿发起方会话继续向上走（嵌套委派：A→B→C 时 C 的卡也要出现在 A 的私聊）；
 * - 任一命中的本地 `bot_direct` 配对会话（`pair_key` 存在且非 `|remote:`）：
 *   把会话双方 Bot 各自与同一 owner 的直聊加入可见集（`bot_chat` 自由对话轮
 *   没有委派行，靠这一条让发起方与执行方都在各自与用户的对话里看到卡）。
 *   只读查询（`listDirectByBot`），找不到就跳过、不创建会话；团队部署按 owner
 *   分桶，不跨主体放宽；远端配对会话（`|remote:`）保持安全默认不扩。
 * 普通任务 / 对话轮的审批仍只在它自己的会话里出现。
 */

interface AudienceRuns {
  get(id: string): Promise<{ conversationId: string | null; originRunId?: string | null } | null>;
}

interface AudienceDelegations {
  byExchange(conversationId: string): Promise<Delegation | null>;
  anyByRun(runId: string): Promise<Delegation | null>;
  byTaskId(taskId: string): Promise<Delegation | null>;
}

interface AudienceConversation {
  type: string;
  pairKey?: string | null;
  fromBotId?: string | null;
  toBotId?: string | null;
  ownerPrincipalId?: string | null;
}

interface AudienceDirectConversation {
  id: string;
  readOnly?: boolean;
  ownerPrincipalId?: string | null;
}

/** D157: pair conversations are shared by many delegations — no 1:1 fallback. */
interface AudienceConversations {
  get(id: string): Promise<AudienceConversation | null>;
  /**
   * Read-only direct-chat lookup (never creates a conversation or publishes).
   * Optional so lightweight test doubles / legacy seams without it keep the
   * delegation-only audience shape.
   */
  listDirectByBot?(botId: string): Promise<AudienceDirectConversation[]>;
}

/** Read-only bot lookup for the source conversation's participant names. */
interface AudienceBots {
  get(id: string): Promise<{ name?: string | null } | null>;
}

export interface ApprovalAudienceDeps {
  runs: AudienceRuns;
  delegations: AudienceDelegations;
  /**
   * Optional: when present, a persistent `bot_direct` pair conversation
   * (pair_key set) never resolves a delegation through `byExchange` — its
   * runs without a delegation (bot_chat wakes) belong to no issuer — and its
   * two participant bots' user direct chats join the audience (same owner
   * bucket).
   */
  conversations?: AudienceConversations;
  /**
   * Optional: resolves the display names of the source conversation's two
   * participant bots (missing / failed lookup falls back to the bot id in the
   * renderer).
   */
  bots?: AudienceBots;
}

/**
 * 入站远程委派的远端发起方位置（远端实例的会话 id 由对端提供，不可落入本地
 * `conversationIds`，否则对端可借它让审批出现在任意本地会话）：仅保留给跨实例
 * 路由 / 展示，不参与本地 `listVisibleIn`。
 */
export interface RemoteApprovalAudience {
  serverHash: string | null;
  conversationId: string;
}

/** Audience projection: visible conversation ids + the Bot↔Bot source, if any. */
export interface ApprovalAudienceProjection {
  conversationIds: string[];
  sourceConversation?: ApprovalSourceConversation;
  remoteAudience?: RemoteApprovalAudience;
}

/** Depth guard for nested delegations (delegation depth is capped at 3). */
const MAX_HOPS = 5;

export async function approvalAudienceOf(
  deps: ApprovalAudienceDeps,
  input: { runId: string | null; conversationId: string | null },
): Promise<string[]> {
  return (await approvalAudienceProjectionOf(deps, input)).conversationIds;
}

/**
 * Same audience walk as {@link approvalAudienceOf}, additionally reporting the
 * Bot↔Bot conversation the approval came from (nearest conversation on the
 * run / delegation chain: the run's own pair conversation first, then the
 * delegation's exchange conversation). Only local `bot_direct` conversations
 * qualify; remote-scoped pairs / remote delegations keep the safe default and
 * attach no source. Plain direct-chat approvals attach no source either.
 */
export async function approvalAudienceProjectionOf(
  deps: ApprovalAudienceDeps,
  input: { runId: string | null; conversationId: string | null },
): Promise<ApprovalAudienceProjection> {
  const ids = new Set<string>();
  let remoteAudience: RemoteApprovalAudience | undefined;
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
  // One read per conversation id per projection (the loop and the pair
  // expansion share this cache). Read path: lookup errors degrade to null.
  const conversationCache = new Map<string, AudienceConversation | null>();
  const readConversation = async (id: string): Promise<AudienceConversation | null> => {
    if (deps.conversations === undefined) return null;
    if (conversationCache.has(id)) return conversationCache.get(id) ?? null;
    let conversation: AudienceConversation | null;
    try {
      conversation = await deps.conversations.get(id);
    } catch {
      conversation = null;
    }
    conversationCache.set(id, conversation);
    return conversation;
  };
  /** Local persistent Bot↔Bot pair conversations reached by the chain. */
  const pairConversations = new Map<string, AudienceConversation>();
  /**
   * Nearest Bot↔Bot conversation reached by the run / delegation chain. The
   * first hit wins (run's own conversation first, then each hop's exchange).
   */
  let sourceCandidate: { conversationId: string; botIds: [string, string] } | null = null;
  // Read through a function: the candidate is only assigned inside closures, so
  // TS would otherwise keep narrowing it to null at the use site below.
  const currentSourceCandidate = (): { conversationId: string; botIds: [string, string] } | null =>
    sourceCandidate;
  const noteSourceConversation = (
    id: string | null | undefined,
    conversation: AudienceConversation | null,
  ): void => {
    if (sourceCandidate !== null || id === null || id === undefined || conversation === null) {
      return;
    }
    if (conversation.type !== 'bot_direct') return;
    const pairKey = conversation.pairKey ?? null;
    // Remote / hidden pair conversations keep the safe default (no widening,
    // no source label).
    if (pairKey !== null && pairKey.includes('|remote:')) return;
    const from = conversation.fromBotId ?? null;
    const to = conversation.toBotId ?? null;
    if (from === null || to === null || from === to) return;
    sourceCandidate = { conversationId: id, botIds: [from, to] };
  };
  const noteSourceFromDelegation = (delegation: Delegation): void => {
    if (sourceCandidate !== null) return;
    // Cross-instance delegations are handled by their own sync task; keep the
    // local source label off until then.
    if (delegation.remoteDirection !== null && delegation.remoteDirection !== undefined) return;
    if (delegation.exchangeConversationId === null) return;
    if (delegation.fromBotId === delegation.toBotId) return;
    sourceCandidate = {
      conversationId: delegation.exchangeConversationId,
      botIds: [delegation.fromBotId, delegation.toBotId],
    };
  };
  const notePairCandidate = async (
    id: string | null | undefined,
    known?: AudienceConversation | null,
  ): Promise<void> => {
    if (id === null || id === undefined) return;
    const conversation = known !== undefined ? known : await readConversation(id);
    if (conversation === null) return;
    noteSourceConversation(id, conversation);
    if (isLocalPairConversation(conversation)) {
      pairConversations.set(id, conversation);
    }
  };
  for (let hop = 0; hop < MAX_HOPS; hop += 1) {
    // D157: a persistent bot_direct conversation is shared by many delegations
    // — resolve the delegation from the run / task (originRunId), never from
    // the conversation itself. Legacy rows without a run fall back to the
    // conversation lookup.
    const visitKey = `${current ?? ''}\u0000${runId ?? ''}`;
    if (seen.has(visitKey)) break;
    seen.add(visitKey);
    const currentConversation = current === null ? null : await readConversation(current);
    if (current !== null) noteSourceConversation(current, currentConversation);
    let delegation: Delegation | null = await delegationOfRun(delegationLookup, runId);
    if (delegation === null && current !== null) {
      // D157: only a legacy per-delegation exchange conversation still maps
      // 1:1 to its delegation. A persistent pair conversation is shared by
      // many delegations (a run without one is a bot_chat wake): borrowing
      // the newest unrelated delegation would widen the card to chats the
      // user never issued it from.
      const isPair = currentConversation !== null && currentConversation.pairKey != null;
      if (isPair) await notePairCandidate(current, currentConversation);
      else delegation = await deps.delegations.byExchange(current);
    }
    if (delegation === null) break;
    noteSourceFromDelegation(delegation);
    if (delegation.remoteDirection === 'inbound') {
      // 反向入站委派：fromConversationId 是远端（发起方实例）的会话 id，由对端
      // 提供且不可信，绝不并入本地 visibleConversationIds（本地 listVisibleIn
      // 只做字符串匹配，对端可借此让审批出现在任意本地会话）；改放独立字段
      // remoteAudience，仅用于跨实例路由 / 展示。也不沿远端 id 继续上溯。
      if (delegation.toConversationId !== null) ids.add(delegation.toConversationId);
      if (delegation.exchangeConversationId !== null) ids.add(delegation.exchangeConversationId);
      if (delegation.fromConversationId.length > 0) {
        remoteAudience = {
          serverHash: delegation.remoteServerId ?? null,
          conversationId: delegation.fromConversationId,
        };
      }
      await notePairCandidate(delegation.toConversationId);
      await notePairCandidate(delegation.exchangeConversationId);
      break;
    }
    ids.add(delegation.fromConversationId);
    if (delegation.toConversationId !== null) ids.add(delegation.toConversationId);
    if (delegation.exchangeConversationId !== null) ids.add(delegation.exchangeConversationId);
    await notePairCandidate(delegation.fromConversationId);
    await notePairCandidate(delegation.toConversationId);
    await notePairCandidate(delegation.exchangeConversationId);
    const next: string | null = delegation.fromConversationId;
    if (next === null) break;
    if (next === current && (delegation.fromRunId === null || delegation.fromRunId === runId)) {
      break;
    }
    current = next;
    runId = delegation.fromRunId;
  }
  // Every local Bot↔Bot pair conversation reached by the run / delegation
  // chain widens the audience to both participants' user direct chats (same
  // owner bucket): a bot_chat wake owns no delegation, and nested delegations
  // can land on a pair conversation mid-chain.
  for (const conversation of pairConversations.values()) {
    for (const directId of await pairParticipantDirects(deps, conversation)) ids.add(directId);
  }
  let sourceConversation: ApprovalSourceConversation | undefined;
  const candidate = currentSourceCandidate();
  if (candidate !== null) {
    const participants = await Promise.all(
      candidate.botIds.map(async (botId) => {
        if (deps.bots === undefined) return { botId };
        try {
          const bot = await deps.bots.get(botId);
          const name = bot?.name?.trim();
          return name !== undefined && name.length > 0 ? { botId, name } : { botId };
        } catch {
          // Read path: a failed name lookup falls back to the bot id.
          return { botId };
        }
      }),
    );
    sourceConversation = { conversationId: candidate.conversationId, participants };
  }
  return {
    conversationIds: [...ids],
    ...(sourceConversation !== undefined ? { sourceConversation } : {}),
    ...(remoteAudience !== undefined ? { remoteAudience } : {}),
  };
}

function isLocalPairConversation(conversation: AudienceConversation | null): boolean {
  if (conversation === null || conversation.type !== 'bot_direct') return false;
  const pairKey = conversation.pairKey ?? null;
  if (pairKey === null) return false;
  // Remote / inbound pair conversations are hidden execution sessions
  // (owner null); keep the safe default — never widen them to local chats.
  return !pairKey.includes('|remote:');
}

/**
 * For a local persistent `bot_direct` pair conversation, the read-only direct
 * chats of both participant bots under the pair's owner bucket. Never creates
 * a conversation; a lookup failure or missing direct chat (deleted bot / bot
 * never chatted with this owner) is simply skipped.
 */
async function pairParticipantDirects(
  deps: ApprovalAudienceDeps,
  conversation: AudienceConversation,
): Promise<string[]> {
  const conversations = deps.conversations;
  if (conversations === undefined) return [];
  if (!isLocalPairConversation(conversation)) return [];
  if (conversations.listDirectByBot === undefined) return [];
  const owner = conversation.ownerPrincipalId ?? null;
  const botIds = new Set<string>();
  if (conversation.fromBotId !== null && conversation.fromBotId !== undefined) {
    botIds.add(conversation.fromBotId);
  }
  if (conversation.toBotId !== null && conversation.toBotId !== undefined) {
    botIds.add(conversation.toBotId);
  }
  const directs: string[] = [];
  for (const botId of botIds) {
    try {
      const direct = (await conversations.listDirectByBot(botId)).find(
        (candidate) =>
          candidate.readOnly !== true && (candidate.ownerPrincipalId ?? null) === owner,
      );
      if (direct !== undefined) directs.push(direct.id);
    } catch {
      // Read path: skip a failed lookup, keep the rest of the audience.
    }
  }
  return directs;
}
