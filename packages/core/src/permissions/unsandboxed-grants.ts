import { newId } from '@kepcup/shared';
import type { RunIdentity } from '../agent/types.js';

/**
 * 沙箱外执行（`request_unsandboxed`）的授权：用户在审批卡上明确选择「本任务内」或
 * 「本对话内」时写一条内存 grant，只在对应 run / conversation 的同一 Bot 内命中；
 * 未选时长（自动决定 / 「仅这一次」）不产生 grant。授权只覆盖命令白名单：
 * - gh 只读命令（`gh run list/view`、`gh pr view`…）命中后，作用域内任何 gh 只读查询
 *   都免卡（发版期间逐条 CI 查询不再逐张弹卡）；
 * - 其余命令按规范化后的完整命令原文精确匹配。
 * run 结束 / 对话删除后对应身份不再出现，grant 自然失效；内存条目按最大保存期清理。
 * 每次命中自动放行由网关写 `approval_auto` 审计。
 */

export type UnsandboxedGrantDuration = 'task' | 'conversation';

export type UnsandboxedGrantScope =
  | { kind: 'command'; command: string }
  | { kind: 'gh-readonly' };

export interface UnsandboxedGrant {
  id: string;
  botId: string;
  conversationId: string;
  runId: string;
  duration: UnsandboxedGrantDuration;
  scope: UnsandboxedGrantScope;
  approvalId: string | null;
  createdAt: number;
}

/** 内存 grant 的保存上限（正常 run 结束 / 对话删除后不再命中；仅作内存清理）。 */
const MAX_GRANT_AGE_MS = 7 * 24 * 60 * 60 * 1_000;
const MAX_GRANTS = 500;

const GH_READ_ONLY_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'run list',
  'run view',
  'pr view',
  'pr list',
  'pr checks',
  'release view',
  'release list',
  'repo view',
  'workflow list',
  'workflow view',
  'issue view',
  'issue list',
]);

/** Trim only — internal whitespace/quotes are significant for exact command matching. */
export function normalizeUnsandboxedCommand(command: string): string {
  return command.trim();
}

/** Rejects shell metacharacters / substitutions before tokenizing a candidate command. */
const GH_SHELL_META = /[;&|<>`$()\n\r]/;

/** Conservative shell word splitting for a literal gh command (quotes allowed). */
function splitGhWords(command: string): string[] | null {
  const words: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let hasWord = false;
  for (let index = 0; index < command.length; index += 1) {
    const ch = command[index]!;
    if (quote !== null) {
      if (ch === quote) {
        quote = null;
        continue;
      }
      current += ch;
      hasWord = true;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      hasWord = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasWord) {
        words.push(current);
        current = '';
        hasWord = false;
      }
      continue;
    }
    current += ch;
    hasWord = true;
  }
  if (quote !== null) return null;
  if (hasWord) words.push(current);
  return words;
}

/**
 * True only for a literal, simple `gh` read-only command from a fixed subcommand
 * whitelist. Any shell operator / substitution / chain / redirection fails closed.
 */
export function isReadOnlyGhCommand(command: string): boolean {
  const trimmed = normalizeUnsandboxedCommand(command);
  if (trimmed.length === 0 || GH_SHELL_META.test(trimmed)) return false;
  const words = splitGhWords(trimmed);
  if (words === null || words.length === 0) return false;
  if (words[0] !== 'gh') return false;
  const group = words[1];
  if (group === undefined || group.startsWith('-')) return false;
  if (group === 'status') return true;
  const action = words[2];
  if (action === undefined || action.startsWith('-')) return false;
  if (!GH_READ_ONLY_SUBCOMMANDS.has(`${group} ${action}`)) return false;
  // `--web` would open a browser window — not a passive read.
  return !words.slice(3).some((word) => word === '--web');
}

/** The grant scope recorded for an approved command. */
export function unsandboxedScopeFor(command: string): UnsandboxedGrantScope {
  return isReadOnlyGhCommand(command)
    ? { kind: 'gh-readonly' }
    : { kind: 'command', command: normalizeUnsandboxedCommand(command) };
}

function scopeMatches(scope: UnsandboxedGrantScope, command: string): boolean {
  if (scope.kind === 'gh-readonly') return isReadOnlyGhCommand(command);
  return scope.command === normalizeUnsandboxedCommand(command);
}

/**
 * In-memory unsandboxed grants. Scoped by (Bot, conversation) plus runId for
 * `task` grants; a grant for another run / conversation / bot never matches.
 */
export class UnsandboxedGrants {
  readonly #grants: UnsandboxedGrant[] = [];
  readonly #now: () => number;

  constructor(clock: () => number = Date.now) {
    this.#now = clock;
  }

  #prune(): void {
    const cutoff = this.#now() - MAX_GRANT_AGE_MS;
    for (let index = this.#grants.length - 1; index >= 0; index -= 1) {
      if ((this.#grants[index]?.createdAt ?? 0) <= cutoff) this.#grants.splice(index, 1);
    }
    if (this.#grants.length > MAX_GRANTS) {
      this.#grants.splice(0, this.#grants.length - MAX_GRANTS);
    }
  }

  record(input: {
    botId: string;
    conversationId: string;
    runId: string;
    duration: UnsandboxedGrantDuration;
    scope: UnsandboxedGrantScope;
    approvalId: string | null;
  }): UnsandboxedGrant {
    this.#prune();
    const existing = this.#grants.find(
      (grant) =>
        grant.botId === input.botId &&
        grant.conversationId === input.conversationId &&
        grant.duration === input.duration &&
        (input.duration === 'conversation' || grant.runId === input.runId) &&
        grant.scope.kind === input.scope.kind &&
        (input.scope.kind === 'command'
          ? grant.scope.kind === 'command' && grant.scope.command === input.scope.command
          : true),
    );
    if (existing !== undefined) return existing;
    const grant: UnsandboxedGrant = {
      id: newId('grt'),
      ...input,
      createdAt: this.#now(),
    };
    this.#grants.push(grant);
    return grant;
  }

  /** Matching active grant for this identity + command, or null. */
  find(identity: RunIdentity, command: string): UnsandboxedGrant | null {
    this.#prune();
    if (identity.botId === null || identity.conversationId === null) return null;
    for (let index = this.#grants.length - 1; index >= 0; index -= 1) {
      const grant = this.#grants[index]!;
      if (grant.botId !== identity.botId) continue;
      if (grant.conversationId !== identity.conversationId) continue;
      if (grant.duration === 'task' && grant.runId !== identity.runId) continue;
      if (scopeMatches(grant.scope, command)) return grant;
    }
    return null;
  }
}
