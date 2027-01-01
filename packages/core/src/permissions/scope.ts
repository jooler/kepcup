import type { Delegation, PermissionMode } from '@kepcup/shared';
import { delegationOfRun } from '../dispatch/delegation-lookup.js';
import type { PermissionScopeContext } from './mode.js';

/** The slice of the conversations service the scope resolver reads. */
export interface PermissionScopeConversations {
  get(id: string): Promise<{
    id: string;
    type: string;
    parentProjectId?: string | null;
    ownerPrincipalId?: string | null;
    readOnly?: boolean;
  } | null>;
  listDirectByBot(
    botId: string,
  ): Promise<Array<{ id: string; ownerPrincipalId?: string | null; readOnly?: boolean }>>;
}

export interface PermissionScopeResolverDeps {
  conversations: PermissionScopeConversations;
  runs?: { get(id: string): Promise<{ id: string; originRunId: string | null } | null> };
  delegations: {
    anyByRun(runId: string): Promise<Delegation | null>;
    byTaskId(taskId: string): Promise<Delegation | null>;
  };
}

export type PermissionScopeResolver = (
  conversationId: string,
  context?: PermissionScopeContext,
) => Promise<string>;

/** Upper bound on the inheritance climb (pair → origin, card → project, …). */
const MAX_SCOPE_DEPTH = 8;

/**
 * Resolves which conversation owns a run's permission level (docs/design/13-permissions.md).
 *
 * - `card` (board-card) chats inherit from their project conversation.
 * - `bot_direct` pair conversations are shared by many delegations (D157), so the
 *   scope follows the delegation the run belongs to: its origin conversation
 *   (`fromConversationId`); an inbound remote delegation uses the local executing
 *   Bot's own chat (`toConversationId`).
 * - A `bot_direct` run that belongs to **no** delegation (`bot_chat` wake from
 *   `message_bot`, or a task started inside the pair) has no origin chat to climb
 *   to. It mirrors the approval home (`executionUserHomeOf`, D157 §3.7): the
 *   executing Bot's own direct chat with the same owner principal. Without this
 *   the scope would stay on the pair conversation — which nobody can set a level
 *   on — and every approval would silently fall back to `manual` even when the
 *   user set the Bot's chat to 自动授权 / 完全控制.
 *
 * Without a `botId` (context-free reads such as `permissions.mode.get` from the UI)
 * a pair conversation resolves to itself.
 */
export function createPermissionScopeResolver(
  deps: PermissionScopeResolverDeps,
): PermissionScopeResolver {
  return async (conversationId, context) => {
    let current = conversationId;
    let runId: string | null = context?.runId ?? null;
    let botId: string | null = context?.botId ?? null;
    // 是否已经沿委派行爬升过至少一跳：用来区分「首跳的 bot_direct 本就无委派行」
    //（D157 回退到执行方私聊）与「委派链爬升后的 bot_direct 找不到可继续上溯的
    // run」（链用尽，停在当前会话按默认 manual，不能回退到别的 Bot 的私聊）。
    let climbed = false;
    for (let depth = 0; depth < MAX_SCOPE_DEPTH; depth += 1) {
      const conversation = await deps.conversations.get(current);
      if (conversation === null) return current;
      let parent: string | null = null;
      if (conversation.type === 'bot_direct') {
        const delegation = await delegationOfRun(
          {
            ...(deps.runs !== undefined ? { runs: deps.runs } : {}),
            delegations: deps.delegations,
          },
          runId,
        );
        if (delegation?.remoteDirection === 'inbound') {
          // 反向入站：从本地执行 Bot 的私聊继承权限档，不沿远端发起会话上溯。
          parent = delegation.toConversationId;
          runId = null;
        } else if (delegation !== null) {
          parent = delegation.fromConversationId;
          runId = delegation.fromRunId;
          // 爬升后的下一跳以发起方 Bot 为「该跳的执行方」：若它所在的也是一个
          // 无委派行的 bot_direct 会话，私聊回退应落到发起方自己的私聊。
          botId = delegation.fromBotId;
          climbed = true;
        } else if (climbed && runId === null) {
          // 链用尽（例如历史委派行没有 from_run_id）：没有可继续上溯的 run，
          // 停在当前会话（有效档位为默认 manual，fail-closed），不误用原执行方私聊。
          return current;
        } else {
          parent = await findOwnDirectConversation(
            deps.conversations,
            botId,
            conversation.ownerPrincipalId ?? null,
          );
          runId = null;
        }
      } else if (conversation.type === 'card') {
        parent = conversation.parentProjectId ?? null;
      }
      if (parent === null || parent === current) return current;
      current = parent;
    }
    return current;
  };
}

/** Fields of a `bot_direct` conversation the delegator resolution reads. */
export interface DelegatorConversation {
  id: string;
  type: string;
  fromBotId?: string | null;
  toBotId?: string | null;
  pairKey?: string | null;
  ownerPrincipalId?: string | null;
  readOnly?: boolean;
}

/** What the approval second round asks: the initiator's tier for this run. */
export interface DelegatorPermissionDeps {
  conversations: {
    get(id: string): Promise<DelegatorConversation | null>;
    listDirectByBot(
      botId: string,
    ): Promise<Array<{ id: string; ownerPrincipalId?: string | null; readOnly?: boolean }>>;
  };
  runs?: {
    get(id: string): Promise<{
      id: string;
      originRunId: string | null;
      triggerReason?: string | null;
      triggerMessageIds?: string[];
    } | null>;
  };
  /** 方向判定：本轮触发消息的发送者（M1：只有对端 Bot 发来的消息才算发起方）。 */
  messages: {
    getById(id: string): Promise<{
      conversationId: string;
      senderType: string;
      senderBotId?: string | null;
    } | null>;
  };
  delegations: {
    anyByRun(runId: string): Promise<Delegation | null>;
    byTaskId(taskId: string): Promise<Delegation | null>;
  };
  permissionMode: {
    effective(conversationId: string | null): Promise<{ mode: PermissionMode }>;
  };
}

export type DelegatorPermissionResolver = (identity: {
  runId: string;
  botId: string | null;
  conversationId: string | null;
}) => Promise<{ mode: PermissionMode; botId: string } | null>;

/**
 * M1 方向判定：本轮 run 的触发消息里是否有一条来自对端 Bot（同一配对会话）。
 * - bot_chat 唤醒轮：触发消息就是对方 `message_bot` 发出的那条（senderBotId
 *   为对方）。
 * - 该轮派生的任务：只有 start_task 显式把对方那条消息放进 source_message_ids
 *   （triggerMessageIds 含它）才算「对端委托派生」；B 自行 start_task 默认没有
 *   触发消息 → false，不继承对方档位。
 * 不读 `bot_chat_state.last_from_bot_id`：它只记录最近一次发送方，B 自派任务时
 * 仍可能是对方，会放过 M1 的绕过路径。
 */
async function triggeredByPeerMessage(
  deps: DelegatorPermissionDeps,
  run: { triggerMessageIds?: string[] } | null,
  peerBotId: string,
  conversationId: string,
): Promise<boolean> {
  if (run === null) return false;
  for (const messageId of run.triggerMessageIds ?? []) {
    const message = await deps.messages.getById(messageId);
    if (message === null) continue;
    if (message.conversationId !== conversationId) continue;
    if (message.senderType !== 'bot' || message.senderBotId !== peerBotId) continue;
    return true;
  }
  return false;
}

/**
 * 委托第二轮机（2027-01-02）的「发起方权限」解析：Bot 间配对会话
 * （`bot_direct`）里**没有委派行**的 bot_chat 轮（`message_bot` 自由对话，D157）
 * 及其按该消息派生的任务，发起委托方 = 配对的另一方 Bot；其档位取该 Bot 与用户私聊
 * （同一 owner 桶）的权限档位。
 *
 * - 有委派行的 run 由 `resolveScope` 直接继承发起对话的档位，这里返回 null（不重复）。
 * - 远端 / 隐藏配对会话（`pairKey` 带 `|remote:`）与本地档位无关，返回 null。
 * - 方向判定（M1）：只有当本轮 run 的触发消息来自对端 Bot（`message_bot` 唤醒
 *   的 bot_chat 轮，或显式引用该消息作为 source 派生的任务）才把对端当作发起方；
 *   B 在配对会话里自行 `start_task` 产生的任务没有对端触发消息，不继承 A 的档位。
 * - 非 `bot_direct` 会话、找不到对方私聊、对方非完全控制（manual / auto）→ null（原流程）。
 */
export function createDelegatorPermissionResolver(
  deps: DelegatorPermissionDeps,
): DelegatorPermissionResolver {
  return async (identity) => {
    if (identity.conversationId === null || identity.botId === null) return null;
    const conversation = await deps.conversations.get(identity.conversationId);
    if (conversation === null || conversation.type !== 'bot_direct') return null;
    const pairKey = conversation.pairKey ?? null;
    if (pairKey !== null && pairKey.includes('|remote:')) return null;
    const delegation = await delegationOfRun(
      {
        ...(deps.runs !== undefined ? { runs: deps.runs } : {}),
        delegations: deps.delegations,
      },
      identity.runId,
    );
    if (delegation !== null) return null;
    const fromBotId = conversation.fromBotId ?? null;
    const toBotId = conversation.toBotId ?? null;
    const peerBotId =
      fromBotId === identity.botId ? toBotId : toBotId === identity.botId ? fromBotId : null;
    if (peerBotId === null || peerBotId === identity.botId) return null;
    const run = deps.runs !== undefined ? await deps.runs.get(identity.runId) : null;
    if (!(await triggeredByPeerMessage(deps, run, peerBotId, conversation.id))) return null;
    const direct = await findOwnDirectConversation(
      deps.conversations,
      peerBotId,
      conversation.ownerPrincipalId ?? null,
    );
    if (direct === null) return null;
    const tier = await deps.permissionMode.effective(direct);
    // 第二轮机只在发起方为完全控制时动作（manual / auto 都不参与）。
    return tier.mode === 'bypass' ? { mode: 'bypass', botId: peerBotId } : null;
  };
}

/**
 * A Bot's own direct chat with the user, in the given owner bucket (owner NULL on
 * single-user installs). Read-only lookup: never creates a conversation row.
 */
export async function findOwnDirectConversation(
  conversations: PermissionScopeConversations,
  botId: string | null,
  ownerPrincipalId: string | null,
): Promise<string | null> {
  if (botId === null) return null;
  const directs = await conversations.listDirectByBot(botId);
  const match = directs.find(
    (conversation) =>
      conversation.readOnly !== true &&
      (conversation.ownerPrincipalId ?? null) === ownerPrincipalId,
  );
  return match?.id ?? null;
}
