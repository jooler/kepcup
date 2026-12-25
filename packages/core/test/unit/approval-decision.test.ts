import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import type { Approval, PermissionMode, PermissionModeSource } from '@kepcup/shared';
import { openDatabase, type SqliteDatabase } from '../../src/infra/db.js';
import { createSqliteDatabase } from '../../src/data/sqlite.js';
import { deriveKey, KEY_INFO } from '../../src/infra/crypto.js';
import { runMigrations } from '../../src/infra/migrate.js';
import { migrationsUrl } from '../../src/start.js';
import { systemClock } from '../../src/infra/clock.js';
import { BotsService } from '../../src/domain/bots.js';
import { ConversationsService } from '../../src/domain/conversations.js';
import { MessagesService } from '../../src/domain/messages.js';
import { ApprovalsService } from '../../src/permissions/approvals.js';
import { runInToolCall } from '../../src/permissions/tool-call-scope.js';
import { resolvePaths, workspacePathFor } from '../../src/infra/paths.js';
import type { RunIdentity } from '../../src/agent/types.js';
import type { CoreLogger } from '../../src/infra/logger.js';
import type {
  PermissionDecisionRequest,
  PermissionDecisionResult,
  PermissionDecisionVerdict,
} from '../../src/decision/types.js';

// Canonical path: the Bot Home exemption requires canonicalPath(home) === home.
const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'approval-decision-')));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const logger = { warn: () => {}, info: () => {}, error: () => {}, debug: () => {} };

interface Harness {
  approvals: ApprovalsService;
  identity: RunIdentity;
  decisionRequests: PermissionDecisionRequest[];
  setVerdict(verdict: PermissionDecisionVerdict | null): void;
}

async function harness(
  options: {
    mode?: PermissionMode;
    source?: PermissionModeSource;
    verdict?: PermissionDecisionVerdict | null;
    withDecision?: boolean;
    botHomeTrusted?: boolean;
    taskCwd?: string | null | ((identity: RunIdentity) => string | null);
  } = {},
): Promise<Harness> {
  const db: SqliteDatabase = openDatabase({
    path: path.join(root, `main-${Math.random().toString(36).slice(2)}.db`),
    key: deriveKey(Buffer.alloc(32, 7), KEY_INFO.mainDb),
  });
  runMigrations(db, migrationsUrl('main'));
  const data = createSqliteDatabase(db);
  const clock = systemClock;
  const bots = new BotsService(data, clock);
  const conversations = new ConversationsService(data, clock);
  const messages = new MessagesService(data, clock);
  const bot = await bots.create({ identity: { name: 'Decider' } });
  const conversationId = (await conversations.openDirect(bot.id)).conversation.id;
  const identity: RunIdentity = {
    runId: 'run_decision',
    botId: bot.id,
    conversationId,
    loopType: 'task',
  };
  const decisionRequests: PermissionDecisionRequest[] = [];
  let verdict: PermissionDecisionVerdict | null = options.verdict ?? 'needs_approval';
  const permissionDecision =
    options.withDecision === false
      ? undefined
      : {
          decide: async (
            request: PermissionDecisionRequest,
          ): Promise<PermissionDecisionResult | null> => {
            decisionRequests.push(request);
            if (verdict === null) return null;
            return {
              verdict,
              confidence: 0.95,
              reason: 'stub',
              provider: 'custom:judge',
              model: 'judge-1',
              latencyMs: 3,
              cached: false,
            };
          },
        };
  const approvals = new ApprovalsService({
    db: data,
    clock,
    logger: logger as unknown as CoreLogger,
    paths: resolvePaths(root),
    homeDir: root,
    messages,
    conversations,
    bots,
    runs: { get: () => null, update: () => null } as never,
    secrets: { redact: (input: string) => input } as never,
    permissionMode: {
      effective: async () => ({
        mode: options.mode ?? 'manual',
        source: options.source ?? 'conversation',
      }),
    },
    botHomeTrusted: async () => options.botHomeTrusted === true,
    ...(options.taskCwd !== undefined
      ? {
          owningTask: async (current: RunIdentity) => {
            const cwd =
              typeof options.taskCwd === 'function'
                ? options.taskCwd(current)
                : (options.taskCwd ?? null);
            return cwd === null
              ? null
              : ({
                  loopType: 'task',
                  status: 'running',
                  taskWrites: true,
                  taskCwd: cwd,
                } as never);
          },
        }
      : {}),
    ...(permissionDecision !== undefined ? { permissionDecision } : {}),
    workdirPath: async () => '/tmp/work',
    publish: () => {},
    notify: () => {},
    audit: () => {},
  });
  return {
    approvals,
    identity,
    decisionRequests,
    setVerdict: (next) => {
      verdict = next;
    },
  };
}

async function pending(approvals: ApprovalsService, identity: RunIdentity): Promise<Approval> {
  return await vi.waitFor(async () => {
    const items = await approvals.list(identity.conversationId ?? undefined);
    const found = items.find((item) => item.status === 'pending');
    if (found === undefined) throw new Error('no pending approval yet');
    return found;
  });
}

function sshSftpPayload(): Record<string, unknown> {
  return {
    hostId: 'host_1',
    hostLabel: 'prod',
    host: '10.0.0.1',
    port: 22,
    username: 'deploy',
    hostUpdatedAt: 1,
    chain: [],
    operation: 'write',
    overwrite: false,
    localPath: '/tmp/a.txt',
    remotePath: '/tmp/a.txt',
    reason: 'deploy',
    durations: ['once'],
  };
}

function sshExecPayload(command: string): Record<string, unknown> {
  return {
    hostId: 'host_1',
    hostLabel: 'prod',
    host: '10.0.0.1',
    port: 22,
    username: 'deploy',
    hostUpdatedAt: 1,
    chain: [],
    command,
    commandSha256: 'a'.repeat(64),
    reason: 'deploy',
    durations: ['once'],
  };
}

describe('decision model: tool permission card suppression', () => {
  it('manual write card + safe verdict → approved without a card (via decision)', async () => {
    const h = await harness({ verdict: 'safe' });
    const outcome = await runInToolCall(
      () =>
        h.approvals.request(h.identity, 'access', {
          path: '/tmp/outside/file.txt',
          access: 'write',
          reason: 'build output',
          sensitive: false,
        }),
      { toolName: 'write' },
    );
    expect(outcome.decision).toBe('approved');
    expect(outcome.approval.autoApproved).toBe(true);
    expect(outcome.approval.decision).toMatchObject({ duration: 'once', via: 'decision' });
    expect(await h.approvals.list(h.identity.conversationId ?? undefined)).toHaveLength(1);
    const request = h.decisionRequests[0]!;
    expect(request.mode).toBe('manual');
    expect(request.kind).toBe('access');
    expect(request.context?.toolName).toBe('write');
    expect(request.context?.workdir).toBe('/tmp/work');
    expect(request.context?.botHome).toContain(path.join('bots', h.identity.botId!, 'home'));
    expect(request.context?.workspace).toBe(
      workspacePathFor(resolvePaths(root), h.identity.botId!, h.identity.conversationId!),
    );
  });

  it('manual write card + needs_approval → keeps the card', async () => {
    const h = await harness({ verdict: 'needs_approval' });
    const running = h.approvals.request(h.identity, 'access', {
      path: '/tmp/outside/file.txt',
      access: 'write',
      reason: 'build output',
      sensitive: false,
    });
    const card = await pending(h.approvals, h.identity);
    expect(card.kind).toBe('access');
    expect(card.autoApproved).toBe(false);
    await h.approvals.decide(card.id, true, 'once');
    await expect(running).resolves.toMatchObject({ decision: 'approved' });
    expect(h.decisionRequests).toHaveLength(1);
  });

  it('safe verdict on a sensitive manual read would still be decided by the model (stub verdict rules)', async () => {
    const h = await harness({ verdict: 'needs_approval' });
    const running = h.approvals.request(h.identity, 'access', {
      path: path.join(root, '.ssh', 'id_rsa'),
      access: 'read',
      reason: 'inspect',
      sensitive: true,
    });
    const card = await pending(h.approvals, h.identity);
    expect(card.payload['sensitive']).toBe(true);
    await h.approvals.decide(card.id, false);
    await expect(running).resolves.toMatchObject({ decision: 'denied' });
    expect(h.decisionRequests).toHaveLength(1);
  });

  it('auto mode: non-sensitive access auto-approves statically without calling the model', async () => {
    const h = await harness({ mode: 'auto', verdict: 'needs_approval' });
    const outcome = await h.approvals.request(h.identity, 'access', {
      path: '/tmp/somewhere',
      access: 'write',
      reason: 'build',
      sensitive: false,
    });
    expect(outcome.decision).toBe('approved');
    expect(outcome.approval.autoApproved).toBe(true);
    expect(outcome.approval.decision).toMatchObject({ via: 'auto', duration: 'once' });
    expect(h.decisionRequests).toHaveLength(0);
  });

  it('auto mode: sensitive access is held for the decision model (card when needs_approval)', async () => {
    const h = await harness({ mode: 'auto', verdict: 'needs_approval' });
    const running = h.approvals.request(h.identity, 'access', {
      path: path.join(root, '.ssh', 'config'),
      access: 'read',
      reason: 'inspect',
      sensitive: true,
    });
    const card = await pending(h.approvals, h.identity);
    expect(card.kind).toBe('access');
    expect(card.payload['sensitive']).toBe(true);
    expect(card.autoApproved).toBe(false);
    await h.approvals.decide(card.id, false);
    await expect(running).resolves.toMatchObject({ decision: 'denied' });
    expect(h.decisionRequests).toHaveLength(1);
    expect(h.decisionRequests[0]!.mode).toBe('auto');
  });

  it('auto mode: sensitive access is auto-approved only when the decision model says safe', async () => {
    const h = await harness({ mode: 'auto', verdict: 'safe' });
    const outcome = await h.approvals.request(h.identity, 'access', {
      path: path.join(root, '.ssh', 'config'),
      access: 'read',
      reason: 'inspect',
      sensitive: true,
    });
    expect(outcome.decision).toBe('approved');
    expect(outcome.approval.decision).toMatchObject({ via: 'decision', duration: 'once' });
    expect(h.decisionRequests).toHaveLength(1);
  });

  it('manual: ssh_exec card + safe verdict → approved via decision (no card)', async () => {
    const h = await harness({ mode: 'manual', verdict: 'safe' });
    const outcome = await h.approvals.request(
      h.identity,
      'ssh_exec',
      sshExecPayload('touch /tmp/deploy-marker'),
    );
    expect(outcome.decision).toBe('approved');
    expect(outcome.approval.autoApproved).toBe(true);
    expect(outcome.approval.decision?.via).toBe('decision');
    expect(h.decisionRequests).toHaveLength(1);
    expect(h.decisionRequests[0]!.kind).toBe('ssh_exec');
    expect(h.decisionRequests[0]!.mode).toBe('manual');
  });

  it('manual: ssh_exec card + catastrophic verdict keeps the card', async () => {
    const h = await harness({ mode: 'manual', verdict: 'catastrophic' });
    const running = h.approvals.request(h.identity, 'ssh_exec', sshExecPayload('rm -rf /'));
    const card = await pending(h.approvals, h.identity);
    expect(card.kind).toBe('ssh_exec');
    expect(card.autoApproved).toBe(false);
    await h.approvals.decide(card.id, false);
    await expect(running).resolves.toMatchObject({ decision: 'denied' });
  });

  it('bypass: ssh_exec is auto-approved by the built-in judgment without calling the model', async () => {
    const h = await harness({ mode: 'bypass', verdict: 'safe' });
    const outcome = await h.approvals.request(
      h.identity,
      'ssh_exec',
      sshExecPayload('touch /tmp/deploy-marker'),
    );
    expect(outcome.decision).toBe('approved');
    expect(outcome.approval.autoApproved).toBe(true);
    expect(outcome.approval.decision).toMatchObject({ via: 'bypass' });
    // Bypass auto-approval is once-only: no duration -> no command grant.
    expect(outcome.approval.decision?.duration).toBeUndefined();
    expect(h.decisionRequests).toHaveLength(0);
    const listed = await h.approvals.list(h.identity.conversationId ?? undefined);
    expect(listed.filter((item) => item.status === 'pending')).toEqual([]);
  });

  it('bypass: ssh_sftp is auto-approved without a card', async () => {
    const h = await harness({ mode: 'bypass', verdict: 'safe' });
    const outcome = await h.approvals.request(h.identity, 'ssh_sftp', sshSftpPayload());
    expect(outcome.decision).toBe('approved');
    expect(outcome.approval.autoApproved).toBe(true);
    expect(outcome.approval.decision).toMatchObject({ via: 'bypass' });
    expect(h.decisionRequests).toHaveLength(0);
  });

  it('bypass: catastrophic / critical-app-data ssh_exec is refused by the hard guard without a card', async () => {
    const h = await harness({ mode: 'bypass', verdict: 'safe' });
    await expect(
      h.approvals.request(h.identity, 'ssh_exec', sshExecPayload('rm -rf /')),
    ).rejects.toMatchObject({ code: 'CATASTROPHIC_COMMAND' });
    await expect(
      h.approvals.request(h.identity, 'ssh_exec', sshExecPayload(`rm -rf ${root}/main.db`)),
    ).rejects.toMatchObject({ code: 'COMMAND_GUARD_BLOCKED' });
    const listed = await h.approvals.list(h.identity.conversationId ?? undefined);
    expect(listed).toEqual([]);
    expect(h.decisionRequests).toHaveLength(0);
  });

  it('bypass: tainted ssh_exec keeps the card (D140-3)', async () => {
    const h = await harness({ mode: 'bypass', verdict: 'safe' });
    const running = h.approvals.request(h.identity, 'ssh_exec', {
      ...sshExecPayload('touch /tmp/deploy-marker'),
      tainted: true,
      taintedSince: 1,
    });
    const card = await pending(h.approvals, h.identity);
    expect(card.kind).toBe('ssh_exec');
    expect(card.autoApproved).toBe(false);
    expect(h.decisionRequests).toHaveLength(0);
    await h.approvals.decide(card.id, false);
    await expect(running).resolves.toMatchObject({ decision: 'denied' });
  });

  it('bypass with requireHuman still keeps the ssh_exec card', async () => {
    const h = await harness({ mode: 'bypass', verdict: 'safe' });
    const running = h.approvals.request(
      h.identity,
      'ssh_exec',
      sshExecPayload('touch /tmp/deploy-marker'),
      { requireHuman: true },
    );
    const card = await pending(h.approvals, h.identity);
    expect(card.autoApproved).toBe(false);
    await h.approvals.decide(card.id, false);
    await expect(running).resolves.toMatchObject({ decision: 'denied' });
    expect(h.decisionRequests).toHaveLength(0);
  });

  it('auto mode: ssh_exec still keeps the card (no bypass override)', async () => {
    const h = await harness({ mode: 'auto', verdict: 'needs_approval' });
    const running = h.approvals.request(
      h.identity,
      'ssh_exec',
      sshExecPayload('touch /tmp/deploy-marker'),
    );
    const card = await pending(h.approvals, h.identity);
    expect(card.kind).toBe('ssh_exec');
    expect(card.autoApproved).toBe(false);
    await h.approvals.decide(card.id, false);
    await expect(running).resolves.toMatchObject({ decision: 'denied' });
    expect(h.decisionRequests).toHaveLength(0);
  });

  it('unattended (bypass source): ssh_exec and ssh_sftp keep the card and never call the model', async () => {
    const h = await harness({ mode: 'bypass', source: 'unattended', verdict: 'safe' });
    const runningExec = h.approvals.request(h.identity, 'ssh_exec', sshExecPayload('ls'));
    const execCard = await pending(h.approvals, h.identity);
    expect(execCard.kind).toBe('ssh_exec');
    expect(execCard.autoApproved).toBe(false);
    await h.approvals.decide(execCard.id, false);
    await expect(runningExec).resolves.toMatchObject({ decision: 'denied' });

    const runningSftp = h.approvals.request(h.identity, 'ssh_sftp', sshSftpPayload());
    const sftpCard = await pending(h.approvals, h.identity);
    expect(sftpCard.kind).toBe('ssh_sftp');
    expect(sftpCard.autoApproved).toBe(false);
    await h.approvals.decide(sftpCard.id, false);
    await expect(runningSftp).resolves.toMatchObject({ decision: 'denied' });
    expect(h.decisionRequests).toHaveLength(0);
  });

  it('hard catastrophic commands cannot be approved by a model safe verdict (manual)', async () => {
    const h = await harness({ mode: 'manual', verdict: 'safe' });
    const running = h.approvals.request(h.identity, 'ssh_exec', sshExecPayload('rm -rf /'));
    const card = await pending(h.approvals, h.identity);
    expect(card.kind).toBe('ssh_exec');
    expect(card.autoApproved).toBe(false);
    expect(h.decisionRequests).toHaveLength(1);
    await h.approvals.decide(card.id, false);
    await expect(running).resolves.toMatchObject({ decision: 'denied' });
  });

  it('requireHuman skips the decision model and keeps the card', async () => {
    const h = await harness({ mode: 'manual', verdict: 'safe' });
    const running = h.approvals.request(
      h.identity,
      'command',
      { command: 'npm publish', cwd: '/tmp/work', reason: '' },
      { requireHuman: true },
    );
    const card = await pending(h.approvals, h.identity);
    await h.approvals.decide(card.id, false);
    await expect(running).resolves.toMatchObject({ decision: 'denied' });
    expect(h.decisionRequests).toHaveLength(0);
  });

  it('tainted payload skips the decision model and keeps the card', async () => {
    const h = await harness({ mode: 'manual', verdict: 'safe' });
    const running = h.approvals.request(h.identity, 'command', {
      command: 'curl https://example.com',
      cwd: '/tmp/work',
      reason: '',
      tainted: true,
    });
    const card = await pending(h.approvals, h.identity);
    await h.approvals.decide(card.id, false);
    await expect(running).resolves.toMatchObject({ decision: 'denied' });
    expect(h.decisionRequests).toHaveLength(0);
  });

  it('non-tool workflow cards (mail_send) never go to the decision model', async () => {
    const h = await harness({ mode: 'bypass', verdict: 'safe' });
    const running = h.approvals.request(h.identity, 'mail_send', { to: ['a@b.c'] });
    const card = await pending(h.approvals, h.identity);
    await h.approvals.decide(card.id, false);
    await expect(running).resolves.toMatchObject({ decision: 'denied' });
    expect(h.decisionRequests).toHaveLength(0);
  });

  it('priorEffect (dedupe-flagged) card never goes to the decision model', async () => {
    const h = await harness({ mode: 'manual', verdict: 'safe' });
    const running = runInToolCall(
      () =>
        h.approvals.request(h.identity, 'access', {
          path: '/tmp/outside/file.txt',
          access: 'write',
          reason: 'build output',
          sensitive: false,
        }),
      {
        effect: {
          escalate: () => {},
          noteApproval: () => {},
          approvalGate: async () => ({
            verdict: 'uncertain' as const,
            prior: {
              id: 'eff_1',
              status: 'uncertain',
              approvalId: null,
              summary: 'write /tmp/outside/file.txt',
              receipt: null,
              createdAt: 1,
              settledAt: null,
            },
          }),
        },
      },
    );
    const card = await pending(h.approvals, h.identity);
    expect(card.autoApproved).toBe(false);
    expect(card.payload['priorEffect']).toBeDefined();
    expect(h.decisionRequests).toHaveLength(0);
    await h.approvals.decide(card.id, false);
    await expect(running).resolves.toMatchObject({ decision: 'denied' });
  });

  it('auto mode: command / mcp_tool never go to the decision model (static card kept)', async () => {
    const h = await harness({ mode: 'auto', verdict: 'safe' });
    const running = h.approvals.request(h.identity, 'command', {
      command: 'npm test',
      cwd: '/tmp/work',
      reason: 'test',
      confirmModeReason: 'no sandbox',
    });
    const card = await pending(h.approvals, h.identity);
    expect(card.kind).toBe('command');
    expect(card.autoApproved).toBe(false);
    await h.approvals.decide(card.id, false);
    await expect(running).resolves.toMatchObject({ decision: 'denied' });

    const runningMcp = h.approvals.request(h.identity, 'mcp_tool', {
      serverId: 'srv',
      serverName: 'Server',
      toolName: 'write_note',
      argsSummary: '{}',
      risk: 'write',
    });
    const mcpCard = await pending(h.approvals, h.identity);
    expect(mcpCard.kind).toBe('mcp_tool');
    expect(mcpCard.autoApproved).toBe(false);
    await h.approvals.decide(mcpCard.id, false);
    await expect(runningMcp).resolves.toMatchObject({ decision: 'denied' });
    expect(h.decisionRequests).toHaveLength(0);
  });

  it('manual command touching an untrusted Bot Home is kept by the hard floor; trusted / home-task exempts it', async () => {
    const homeOf = (identity: RunIdentity) => path.join(root, 'bots', identity.botId!, 'home');

    // Untrusted home, task cwd is not the home → the old unconditional Bot Home
    // exemption is gone: the hard floor blocks the model's safe verdict.
    const strict = await harness({ mode: 'manual', verdict: 'safe', botHomeTrusted: false });
    const strictHome = homeOf(strict.identity);
    mkdirSync(strictHome, { recursive: true });
    const runningStrict = strict.approvals.request(strict.identity, 'command', {
      command: `echo x > ${strictHome}/notes.md`,
      cwd: '/tmp/work',
      reason: 'edit notes',
      confirmModeReason: 'no sandbox',
    });
    const strictCard = await pending(strict.approvals, strict.identity);
    expect(strictCard.autoApproved).toBe(false);
    expect(strict.decisionRequests).toHaveLength(1);
    await strict.approvals.decide(strictCard.id, false);
    await expect(runningStrict).resolves.toMatchObject({ decision: 'denied' });

    // Trusted Bot Home → the same command is exempt and the safe verdict holds.
    const trusted = await harness({ mode: 'manual', verdict: 'safe', botHomeTrusted: true });
    const trustedHome = homeOf(trusted.identity);
    mkdirSync(trustedHome, { recursive: true });
    const trustedOutcome = await trusted.approvals.request(trusted.identity, 'command', {
      command: `echo x > ${trustedHome}/notes.md`,
      cwd: '/tmp/work',
      reason: 'edit notes',
      confirmModeReason: 'no sandbox',
    });
    expect(trustedOutcome.decision).toBe('approved');
    expect(trustedOutcome.approval.autoApproved).toBe(true);
    expect(trustedOutcome.approval.decision?.via).toBe('decision');

    // Owning task's task_cwd IS the home (untrusted) → exempt as well.
    const homeTask = await harness({
      mode: 'manual',
      verdict: 'safe',
      botHomeTrusted: false,
      taskCwd: homeOf,
    });
    const homeTaskHome = homeOf(homeTask.identity);
    mkdirSync(homeTaskHome, { recursive: true });
    const homeTaskOutcome = await homeTask.approvals.request(homeTask.identity, 'command', {
      command: `echo x > ${homeTaskHome}/notes.md`,
      cwd: '/tmp/work',
      reason: 'edit notes',
      confirmModeReason: 'no sandbox',
    });
    expect(homeTaskOutcome.decision).toBe('approved');
    expect(homeTaskOutcome.approval.decision?.via).toBe('decision');
  });

  it('git_remote touching the data directory cannot be cleared by a model safe verdict', async () => {
    const h = await harness({ mode: 'manual', verdict: 'safe' });
    const running = h.approvals.request(h.identity, 'git_remote', {
      operation: 'push',
      args: ['origin', path.join(root, 'main.db')],
      cwd: '/tmp/work',
      reason: 'push',
    });
    const card = await pending(h.approvals, h.identity);
    expect(card.kind).toBe('git_remote');
    expect(card.autoApproved).toBe(false);
    expect(h.decisionRequests).toHaveLength(1);
    await h.approvals.decide(card.id, false);
    await expect(running).resolves.toMatchObject({ decision: 'denied' });
  });

  it('unconfigured / null decision result falls back to the normal card', async () => {
    const h = await harness({ mode: 'manual', verdict: null });
    const running = h.approvals.request(h.identity, 'access', {
      path: '/tmp/out',
      access: 'write',
      reason: 'write',
      sensitive: false,
    });
    const card = await pending(h.approvals, h.identity);
    await h.approvals.decide(card.id, false);
    await expect(running).resolves.toMatchObject({ decision: 'denied' });
    expect(h.decisionRequests).toHaveLength(1);

    const noDecision = await harness({ mode: 'manual', withDecision: false });
    const run2 = noDecision.approvals.request(noDecision.identity, 'access', {
      path: '/tmp/out',
      access: 'write',
      reason: 'write',
      sensitive: false,
    });
    const card2 = await pending(noDecision.approvals, noDecision.identity);
    await noDecision.approvals.decide(card2.id, false);
    await expect(run2).resolves.toMatchObject({ decision: 'denied' });
  });
});
