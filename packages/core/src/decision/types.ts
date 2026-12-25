import { z } from 'zod';
import type { ApprovalKind, PermissionMode, PermissionModeSource } from '@kepcup/shared';

/**
 * 决策模型对一次工具调用/审批请求的判断（D155 后续：权限请求卡片决策）。
 *
 * - `safe`：无需弹卡，可直接批准；
 * - `needs_approval`：需要弹卡请求用户确认；
 * - `catastrophic`：灾难性操作，不得自动批准（保留弹卡 / 被静态守卫拦截）；
 * - `unknown`：无法判断 / 低置信 / 超时 / 模型不可用，按需要弹卡处理。
 */
export const permissionDecisionVerdictSchema = z.enum([
  'safe',
  'needs_approval',
  'catastrophic',
  'unknown',
]);
export type PermissionDecisionVerdict = z.infer<typeof permissionDecisionVerdictSchema>;

/** The JSON object the decision model is required to emit. */
export const permissionDecisionOutputSchema = z.object({
  verdict: permissionDecisionVerdictSchema,
  /** Confidence in the verdict; omitted = treat as confident. */
  confidence: z.number().min(0).max(1).optional(),
  /** Short human-readable rationale (never persisted in the audit). */
  reason: z.string().max(2_000).optional(),
});
export type PermissionDecisionOutput = z.infer<typeof permissionDecisionOutputSchema>;

/** Context that helps map an approval payload onto the permission policy. */
export interface PermissionDecisionContext {
  /** Tool that opened the current tool-call scope (when there is one). */
  toolName?: string | null;
  /** This Bot's home directory (`{dataHome}/bots/{botId}/home`). */
  botHome?: string | null;
  /** Conversation workspace directory. */
  workspace?: string | null;
  /** Bound workdir, if any. */
  workdir?: string | null;
  /** The task's resolved cwd (workdir / home / workspace), if any. */
  taskCwd?: string | null;
  platform?: string;
  /** Known sensitive locations for this platform. */
  sensitivePaths?: readonly string[];
}

/** A permission card that the existing authorization path decided to raise. */
export interface PermissionDecisionRequest {
  mode: PermissionMode;
  modeSource?: PermissionModeSource;
  kind: ApprovalKind;
  payload: Record<string, unknown>;
  context?: PermissionDecisionContext;
  signal?: AbortSignal;
}

/** A decision-model response (or a local fallback when the model is unavailable). */
export interface PermissionDecisionResult {
  verdict: PermissionDecisionVerdict;
  confidence: number;
  reason: string;
  provider: string;
  model: string;
  latencyMs: number;
  cached: boolean;
}

/** How one decision-model call ended (the JSONL log's `outcome`). */
export type PermissionDecisionLogOutcome =
  'ok' | 'parse_error' | 'timeout' | 'cancelled' | 'error' | 'cache_hit';

/**
 * One line of `{logsDir}/decision-model.jsonl` (docs/design/68 §5.5): the full
 * (already sanitized + redacted) input and output of a decision call, so the
 * user can review why the model answered what it did and tune the prompt.
 *
 * Only actual model calls (and cache hits, marked `cached: true` without
 * repeating the prompts) produce a record. Secrets are redacted before the
 * record is serialized; unredacted payloads / API keys are never written.
 */
export interface PermissionDecisionLogRecord {
  /** ISO timestamp (service clock). */
  ts: string;
  event: 'permission-decision';
  /** Permission level of the requesting conversation. */
  mode: PermissionMode;
  modeSource?: PermissionModeSource;
  /** Approval kind the card would have used (`command` / `ssh_exec` / ...). */
  approvalKind: ApprovalKind;
  provider: string;
  model: string;
  /** First 16 hex chars of the cache key (provider + model + sanitized request). */
  hash: string;
  cached: boolean;
  outcome: PermissionDecisionLogOutcome;
  /** Final verdict after the service's confidence degrade (what the caller used). */
  verdict: PermissionDecisionVerdict;
  confidence: number;
  reason: string;
  latencyMs: number;
  /** Sanitized system prompt; omitted on cache hits (see the original record with the same hash). */
  systemPrompt?: string;
  /** Sanitized user prompt; omitted on cache hits. */
  userPrompt?: string;
  /** Raw model text (redacted, bounded); omitted on cache hits and when no text was produced. */
  rawOutput?: string;
  /** Parsed model JSON before the confidence degrade; null when unparseable. */
  parsed?: { verdict: PermissionDecisionVerdict; confidence?: number; reason?: string } | null;
  /** Error message (redacted) for `error` outcomes. */
  error?: string;
}
