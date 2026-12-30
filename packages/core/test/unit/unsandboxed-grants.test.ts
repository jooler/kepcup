import { mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { resolvePaths } from '../../src/infra/paths.js';
import type { RunIdentity } from '../../src/agent/types.js';
import { ToolGateway, type GatewayDeps } from '../../src/gateway/index.js';
import type { ApprovalOutcome } from '../../src/permissions/approvals.js';
import { isReadOnlyGhCommand } from '../../src/permissions/unsandboxed-grants.js';
import { UnavailableSandboxBackend } from '../../src/sandbox/types.js';

const tempDirs: string[] = [];
afterEach(async () => {
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

const logger = { info() {}, warn() {}, error() {}, debug() {} } as never;

interface Harness {
  gateway: ToolGateway;
  cwd: string;
  requests: Array<{ kind: string; payload: Record<string, unknown> }>;
  audits: Array<{ action: string; detail: Record<string, unknown> }>;
  respond: (outcome: ApprovalOutcome) => void;
}

function outcome(
  decision: ApprovalOutcome['decision'],
  options: { duration?: string; autoApproved?: boolean; expired?: boolean; id?: string } = {},
): ApprovalOutcome {
  return {
    approval: {
      id: options.id ?? 'apr_1',
      autoApproved: options.autoApproved === true,
      ...(options.duration !== undefined ? { decision: { duration: options.duration } } : {}),
    } as ApprovalOutcome['approval'],
    decision,
    ...(options.expired === true ? { expired: true as const } : {}),
  };
}

async function harness(): Promise<Harness> {
  const dataHome = await realpath(await mkdtemp(path.join(os.tmpdir(), 'unsandboxed-data-')));
  const userHome = await realpath(await mkdtemp(path.join(os.tmpdir(), 'unsandboxed-home-')));
  const cwd = await realpath(await mkdtemp(path.join(os.tmpdir(), 'unsandboxed-cwd-')));
  tempDirs.push(dataHome, userHome, cwd);
  const requests: Harness['requests'] = [];
  const audits: Harness['audits'] = [];
  let responder: () => ApprovalOutcome = () => outcome('approved', { duration: 'once' });
  const deps = {
    paths: resolvePaths(dataHome),
    sandbox: new UnavailableSandboxBackend('unused'),
    audit: {
      record: async (_identity: unknown, action: string, detail: Record<string, unknown>) => {
        audits.push({ action, detail });
        return {};
      },
    },
    secrets: { redact: (text: string) => text },
    logger,
    approvals: {
      request: async (_identity: unknown, kind: string, payload: Record<string, unknown>) => {
        requests.push({ kind, payload });
        return responder();
      },
    },
    grants: {},
    allowlist: { match: async () => ({ exempt: false }) },
    unattended: { effective: () => ({ enabled: false }) },
    workdirs: {
      writeDenial: () => null,
      boundWorkdir: async () => null,
      boundBindings: async () => [],
      taskWorktreePath: async () => null,
      taskWorktree: async () => null,
      owningTask: async () => null,
    },
    platform: 'linux',
    homeDir: userHome,
    readOnlyRootsOverride: [],
    sensitiveOverride: [],
  } as unknown as GatewayDeps;
  return {
    gateway: new ToolGateway(deps),
    cwd,
    requests,
    audits,
    respond: (next: ApprovalOutcome) => {
      responder = () => next;
    },
  };
}

function identity(runId = 'run_1', conversationId = 'conv_1'): RunIdentity {
  return { runId, botId: 'bot_1', conversationId, loopType: 'task' };
}

describe('isReadOnlyGhCommand', () => {
  it.each([
    'gh run list --limit 5 --json databaseId,status',
    'gh run view 123 --json status,conclusion',
    'gh pr view 45 --json title,state',
    'gh release view v0.6.35 --json tagName',
    'gh repo view --json nameWithOwner',
  ])('accepts read-only gh command %s', (command) => {
    expect(isReadOnlyGhCommand(command)).toBe(true);
  });

  it.each([
    'gh pr create --title x',
    'gh release create v1.0.0',
    'gh api repos/x/y',
    'gh run view 1 && rm -rf x',
    'gh run view 1 | cat',
    'gh run view $(echo 1)',
    'gh run view 1 > out.txt',
    'gh run view 1 --web',
    'echo gh run view 1',
    'gh run',
    'gh',
  ])('rejects %s', (command) => {
    expect(isReadOnlyGhCommand(command)).toBe(false);
  });
});

describe('requestUnsandboxed approval durations + grants', () => {
  it('offers once/task/conversation and reuses a task grant for gh read-only queries in the run', async () => {
    const h = await harness();
    h.respond(outcome('approved', { duration: 'task', id: 'apr_task' }));
    const id = identity();

    await h.gateway.requestUnsandboxed(id, 'gh run view 123 --json status', 'CI 查询', {
      cwd: h.cwd,
    });
    expect(h.requests).toHaveLength(1);
    expect(h.requests[0]?.kind).toBe('unsandboxed');
    expect(h.requests[0]?.payload['durations']).toEqual(['once', 'task', 'conversation']);

    // A different gh read-only query in the same task hits the grant — no card.
    await h.gateway.requestUnsandboxed(id, 'gh pr view 45 --json title,state', 'CI 查询', {
      cwd: h.cwd,
    });
    expect(h.requests).toHaveLength(1);
    const auto = h.audits.find((entry) => entry.action === 'approval_auto');
    expect(auto?.detail).toMatchObject({
      kind: 'unsandboxed',
      via: 'grant',
      approved: true,
      grantDuration: 'task',
      grantScope: 'gh-readonly',
    });
    expect(
      h.audits.some(
        (entry) =>
          entry.action === 'exec_unsandboxed' && entry.detail['via'] === 'request_unsandboxed_grant',
      ),
    ).toBe(true);

    // Another run (even same conversation) does not inherit the task grant.
    await h.gateway.requestUnsandboxed(
      identity('run_2', 'conv_1'),
      'gh run view 456 --json status',
      'CI 查询',
      { cwd: h.cwd },
    );
    expect(h.requests).toHaveLength(2);
  });

  it('conversation grants cover another run in the same conversation, not another conversation', async () => {
    const h = await harness();
    h.respond(outcome('approved', { duration: 'conversation', id: 'apr_conv' }));
    await h.gateway.requestUnsandboxed(identity('run_1', 'conv_1'), 'echo grant-check', '测试', {
      cwd: h.cwd,
    });
    expect(h.requests).toHaveLength(1);

    // Exact same command in another run of the same conversation reuses the grant.
    await h.gateway.requestUnsandboxed(identity('run_2', 'conv_1'), 'echo grant-check', '测试', {
      cwd: h.cwd,
    });
    expect(h.requests).toHaveLength(1);

    // Different command still asks.
    await h.gateway.requestUnsandboxed(identity('run_2', 'conv_1'), 'echo other', '测试', {
      cwd: h.cwd,
    });
    expect(h.requests).toHaveLength(2);

    // Another conversation never matches the conversation grant.
    await h.gateway.requestUnsandboxed(identity('run_3', 'conv_2'), 'echo grant-check', '测试', {
      cwd: h.cwd,
    });
    expect(h.requests).toHaveLength(3);
  });

  it('does not reuse a gh read-only grant for gh write commands or shell chains', async () => {
    const h = await harness();
    h.respond(outcome('approved', { duration: 'conversation' }));
    const id = identity();
    await h.gateway.requestUnsandboxed(id, 'gh run view 1 --json status', 'CI', { cwd: h.cwd });
    expect(h.requests).toHaveLength(1);
    await h.gateway.requestUnsandboxed(id, 'gh pr create --title x', '写', { cwd: h.cwd });
    expect(h.requests).toHaveLength(2);
    await h.gateway.requestUnsandboxed(id, 'gh run view 2 && echo hi', '链', { cwd: h.cwd });
    expect(h.requests).toHaveLength(3);
  });

  it('never mints a grant from an auto-approved outcome or "once"', async () => {
    const h = await harness();
    h.respond(outcome('approved', { duration: 'conversation', autoApproved: true }));
    const id = identity();
    await h.gateway.requestUnsandboxed(id, 'gh run view 1 --json status', 'CI', { cwd: h.cwd });
    await h.gateway.requestUnsandboxed(id, 'gh run view 2 --json status', 'CI', { cwd: h.cwd });
    expect(h.requests).toHaveLength(2);

    h.respond(outcome('approved', { duration: 'once' }));
    await h.gateway.requestUnsandboxed(id, 'echo once-only', '一次', { cwd: h.cwd });
    await h.gateway.requestUnsandboxed(id, 'echo once-only', '一次', { cwd: h.cwd });
    expect(h.requests).toHaveLength(4);
  });

  it('maps a cancelled approval to retryable APPROVAL_CANCELLED, denial to APPROVAL_DENIED', async () => {
    const h = await harness();
    h.respond(outcome('cancelled', { id: 'apr_cancel' }));
    await expect(
      h.gateway.requestUnsandboxed(identity(), 'echo hi', '测试', { cwd: h.cwd }),
    ).rejects.toMatchObject({
      code: 'APPROVAL_CANCELLED',
      details: { retryable: true, expired: false, approvalId: 'apr_cancel' },
    });

    h.respond(outcome('denied', { id: 'apr_deny' }));
    await expect(
      h.gateway.requestUnsandboxed(identity(), 'echo hi', '测试', { cwd: h.cwd }),
    ).rejects.toMatchObject({ code: 'APPROVAL_DENIED' });
  });
});
