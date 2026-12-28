import type { MemoryKind, MemorySource, MemorySensitivity } from '@kepcup/shared';
import { containsCredential } from './credential-patterns.js';

/**
 * Code-enforced write validation (docs/dev/phases/P07-memory.md "写入校验").
 * Runs before ANY memory item write and before any profile proposal enters
 * the shared layer — the model's self-restraint is never trusted.
 */

/** The slice of a message the evidence rules need. */
export interface EvidenceMessage {
  id: string;
  conversationId: string;
  senderType: 'user' | 'bot' | 'system';
  status: 'normal' | 'recalled' | 'edited';
  /**
   * 协作 Bot 证据（P2-3）：同实例里另一个 Bot 的真实发言（非代发的用户文本、
   * 非远端 / 外部 `<untrusted>` 包裹）。可作为 fact / preference 写入本 Bot
   * 私有记忆的证据，但永远不能成为用户画像证据。
   */
  collaborationBot?: boolean;
  /**
   * 带 `<untrusted>` 边界标记的内容（远端 / 外部数据块）：不得作为任何记忆
   * 或用户画像证据（含用户消息）。
   */
  untrusted?: boolean;
  /** 非文本 Bot 消息（卡片 / 系统事件等）：不得作为任何记忆证据。 */
  nonTextBot?: boolean;
  /** 远端 / 跨实例 Bot 写入隐藏配对会话的发言：不得作为任何记忆证据。 */
  remoteBot?: boolean;
  /** 代发 / 委派转述的用户文本（isProxiedUserText）：不得作为任何记忆证据。 */
  proxied?: boolean;
}

export interface WriteCheckContext {
  /** Loads evidence messages (null = does not exist). */
  getMessage(id: string): Promise<EvidenceMessage | null>;
  /** Conversation ids the owning bot participates in. */
  botConversationIds(botId: string): Promise<Set<string>>;
}

export interface MemoryCandidate {
  kind: MemoryKind;
  content: string;
  source: MemorySource;
  evidenceMessageIds: string[];
  confidence: number;
  sensitivity: MemorySensitivity;
}

export interface ProfileCandidate {
  content: string;
  source: MemorySource;
  evidenceMessageIds: string[];
  confidence: number;
  sensitivity?: MemorySensitivity | undefined;
}

export type CheckVerdict = 'write' | 'private-only' | 'drop';

export interface CheckOutcome {
  verdict: CheckVerdict;
  /** Human-readable (loggable) reason; no message content. */
  reason: string;
}

const DROPPED = (reason: string): CheckOutcome => ({ verdict: 'drop', reason });
const WRITE: CheckOutcome = { verdict: 'write', reason: '' };

/** Shared checks: credentials, low-confidence inferred items, evidence validity. */
async function baseChecks(
  content: string,
  source: MemorySource,
  confidence: number,
  evidenceMessageIds: string[],
  botId: string,
  ctx: WriteCheckContext,
): Promise<CheckOutcome> {
  if (containsCredential(content)) {
    return DROPPED('content matches a credential pattern and is never stored');
  }
  if (source === 'inferred' && confidence < 0.5) {
    return DROPPED(`inferred item with confidence ${confidence} < 0.5`);
  }
  const conversations = await ctx.botConversationIds(botId);
  for (const id of evidenceMessageIds) {
    const message = await ctx.getMessage(id);
    if (!message) return DROPPED(`evidence message ${id} does not exist`);
    if (message.status === 'recalled') return DROPPED(`evidence message ${id} was recalled`);
    if (!conversations.has(message.conversationId)) {
      return DROPPED(`evidence message ${id} is outside this bot's conversations`);
    }
    if (message.untrusted === true) {
      return DROPPED(`evidence message ${id} carries untrusted boundary content`);
    }
    if (message.nonTextBot === true) {
      return DROPPED(`evidence message ${id} is a non-text bot message`);
    }
    if (message.remoteBot === true) {
      return DROPPED(`evidence message ${id} is a remote bot message`);
    }
    if (message.proxied === true) {
      return DROPPED(`evidence message ${id} is proxied user text`);
    }
  }
  return WRITE;
}

/**
 * Evidence rule for fact/preference memories and every profile proposal:
 * at least one non-recalled USER message must back the claim — content from
 * web pages, files, tool output or other bots never reaches the profile.
 *
 * `ctx.getMessage` already reports user-sent messages whose text the user did not write (D71
 * delegation proxy, D87 widget reply, D90 butler-made workbench dispatch) as `bot` messages —
 * see `isProxiedUserText` in memory/service.ts — so they never count as user evidence here.
 */
export async function hasUserEvidence(
  evidenceMessageIds: string[],
  ctx: WriteCheckContext,
): Promise<boolean> {
  for (const id of evidenceMessageIds) {
    const message = await ctx.getMessage(id);
    if (message?.senderType === 'user' && message.untrusted !== true) return true;
  }
  return false;
}

/**
 * 协作 Bot 证据（P2-3）：同实例协作 Bot 的真实发言可以支撑本 Bot 的
 * fact / preference 写入私有记忆，但画像仍只认用户证据。
 */
export async function hasCollaborationBotEvidence(
  evidenceMessageIds: string[],
  ctx: WriteCheckContext,
): Promise<boolean> {
  for (const id of evidenceMessageIds) {
    const message = await ctx.getMessage(id);
    if (
      message?.senderType === 'bot' &&
      message.collaborationBot === true &&
      message.untrusted !== true
    ) {
      return true;
    }
  }
  return false;
}

export async function checkMemoryCandidate(
  candidate: MemoryCandidate,
  botId: string,
  ctx: WriteCheckContext,
): Promise<CheckOutcome> {
  const base = await baseChecks(
    candidate.content,
    candidate.source,
    candidate.confidence,
    candidate.evidenceMessageIds,
    botId,
    ctx,
  );
  if (base.verdict === 'drop') return base;
  if (candidate.kind === 'fact' || candidate.kind === 'preference') {
    if (
      !(await hasUserEvidence(candidate.evidenceMessageIds, ctx)) &&
      !(await hasCollaborationBotEvidence(candidate.evidenceMessageIds, ctx))
    ) {
      return DROPPED(
        `${candidate.kind} memories require at least one user message or collaborating bot message as evidence`,
      );
    }
  }
  return WRITE;
}

/**
 * Profile proposals: sensitive content never enters the shared layer — it is
 * downgraded to the proposing bot's private memory.
 */
export async function checkProfileCandidate(
  candidate: ProfileCandidate,
  botId: string,
  ctx: WriteCheckContext,
): Promise<CheckOutcome> {
  const base = await baseChecks(
    candidate.content,
    candidate.source,
    candidate.confidence,
    candidate.evidenceMessageIds,
    botId,
    ctx,
  );
  if (base.verdict === 'drop') return base;
  if (candidate.sensitivity === 'sensitive') {
    return {
      verdict: 'private-only',
      reason: "sensitive content stays in the proposing bot's private memory",
    };
  }
  // ALL profile proposals require user evidence (信任隔离, design/06).
  if (!(await hasUserEvidence(candidate.evidenceMessageIds, ctx))) {
    return DROPPED('profile proposals require at least one user message as evidence');
  }
  return WRITE;
}
