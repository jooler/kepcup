import {
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { Run } from '@kepcup/shared';
import {
  botHomePath,
  canonicalPath,
  resolvePaths,
  workspacePathFor,
  type AppPaths,
} from '../../src/infra/paths.js';
import { BotHomeService } from '../../src/domain/bot-home.js';
import { ToolGateway, type GatewayDeps } from '../../src/gateway/index.js';
import { isInsidePath } from '../../src/sandbox/sensitive-paths.js';
import {
  UnavailableSandboxBackend,
  type SandboxAvailability,
  type SandboxBackend,
  type SandboxExecRequest,
  type SandboxExecResult,
  type SandboxPolicy,
} from '../../src/sandbox/types.js';
import {
  SUBAGENT_UNRESOLVED_READ_ONLY_REASON,
  TASK_READ_ONLY_REASON,
  TURN_READ_ONLY_REASON,
} from '../../src/workdir/service.js';
import { buildResponseTools, type ResponseToolDeps } from '../../src/tools/index.js';
import type { RunIdentity, ToolContext } from '../../src/agent/types.js';

const botId = 'bot_gw';
const otherBotId = 'bot_gw_other';
const conversationId = 'conv_gw';

let base: string;
let paths: AppPaths;
let botHome: BotHomeService;
let gateway: ToolGateway;
let noHomeGateway: ToolGateway;
let tasks: Map<string, Run>;
let subParents: Map<string, string>;
let boundWorkdirPath: string | null;
let grantId: string | null;
let approvalsRequests: Array<{ kind: string; payload: Record<string, unknown> }>;
/** Audit records written by the gateway stub (action + detail). */
let auditRecords: Array<{ action: string; detail: Record<string, unknown> }>;
/** Approval kinds auto-approved by the stub (everything else is denied). */
let autoApprovedKinds: Set<string>;
/** D154 补充 2: the gateway's `botHomeTrusted` getter (default off in fixtures). */
let botHomeTrust: boolean;
/** A resolved path the claim registry refuses (null = no claim). */
let claimedPath: string | null;
/** Whether the confirm-mode allowlist exempts the command. */
let allowlisted: boolean;

function workdirRow(pathname: string) {
  return {
    id: 'wd_1',
    path: pathname,
    status: 'available',
    protectRules: { denyRead: [], denyWrite: [] },
  } as unknown as Awaited<ReturnType<GatewayDeps['workdirs']['boundWorkdir']>>;
}

/** The writing task behind an identity (subagent → its parent task). */
function owningTaskOf(identity: RunIdentity): Run | null {
  let loopType: RunIdentity['loopType'] = identity.loopType;
  let runId = identity.runId;
  for (let depth = 0; loopType === 'subagent'; depth += 1) {
    const parent = depth < 4 ? subParents.get(runId) : undefined;
    if (parent === undefined) return null;
    runId = parent;
    loopType = 'task';
  }
  if (loopType !== 'task') return null;
  return tasks.get(runId) ?? null;
}

/** Sandbox backend that records what `exec` hands it and succeeds. */
class RecordingSandbox implements SandboxBackend {
  readonly kind = 'srt' as const;
  readonly requests: Array<{ cwd: string; policy: SandboxPolicy }> = [];
  readonly #availability: SandboxAvailability = { backend: 'srt', available: true };

  probe(): Promise<SandboxAvailability> {
    return Promise.resolve(this.#availability);
  }

  lastAvailability(): SandboxAvailability {
    return this.#availability;
  }

  exec(req: SandboxExecRequest): Promise<SandboxExecResult> {
    this.requests.push({ cwd: req.cwd, policy: req.policy });
    return Promise.resolve({
      exitCode: 0,
      stdout: '',
      stderr: '',
      timedOut: false,
      violations: [],
    });
  }
}

function makeGateway(
  withBotHome: boolean,
  sandbox: SandboxBackend = new UnavailableSandboxBackend('unused'),
  platform = 'linux',
  sshFenceActive = false,
): ToolGateway {
  const deps: GatewayDeps = {
    paths,
    sandbox,
    audit: {
      record: async (_identity: unknown, action: string, detail: Record<string, unknown>) => {
        auditRecords.push({ action, detail });
        return {};
      },
    } as unknown as GatewayDeps['audit'],
    secrets: { redact: (text: string) => text } as unknown as GatewayDeps['secrets'],
    logger: { info() {}, warn() {}, error() {} } as unknown as GatewayDeps['logger'],
    approvals: {
      noteGrantUsed: () => {},
      publishEvent: () => {},
      request: async (_identity: unknown, kind: string, payload: Record<string, unknown>) => {
        approvalsRequests.push({ kind, payload });
        return {
          approval: { id: 'apr', decision: { duration: 'once' } },
          decision: autoApprovedKinds.has(kind) ? 'approved' : 'denied',
        };
      },
    } as unknown as GatewayDeps['approvals'],
    grants: {
      hasEffectiveGrant: () =>
        grantId === null ? null : { id: grantId, path: paths.home, access: 'write' },
      noteOnceUse: async () => {},
      create: (() => ({ id: 'grt_1' })) as unknown as GatewayDeps['grants']['create'],
      listActive: () => [],
      listEffective: async () => [],
    } as unknown as GatewayDeps['grants'],
    allowlist: {
      match: () => ({ exempt: allowlisted, reason: 'stub' }),
    } as unknown as GatewayDeps['allowlist'],
    unattended: {
      effective: () => ({ enabled: false, until: null, enabledAt: null }),
    } as unknown as GatewayDeps['unattended'],
    workdirs: {
      writeDenial: async (identity: RunIdentity) => {
        if (identity.loopType === 'turn') return TURN_READ_ONLY_REASON;
        if (identity.loopType !== 'task' && identity.loopType !== 'subagent') return null;
        const task = owningTaskOf(identity);
        if (task === null) return SUBAGENT_UNRESOLVED_READ_ONLY_REASON;
        return task.taskWrites === true ? null : TASK_READ_ONLY_REASON;
      },
      taskWorktreePath: async () => null,
      taskWorktree: async () => null,
      owningTask: async (identity: RunIdentity) => owningTaskOf(identity),
      boundWorkdir: async () => (boundWorkdirPath === null ? null : workdirRow(boundWorkdirPath)),
      holdsLease: () => false,
      matchesProtectRule: () => false,
      isWorktreeTask: async () => false,
      policyInfo: async () => {
        if (boundWorkdirPath === null) return null;
        const row = workdirRow(boundWorkdirPath);
        return {
          path: row.path,
          hasLease: false,
          allowedPorts: null,
          denyReadGlobs: [],
          allowReadGlobs: [],
          cwd: null,
          worktree: null,
        };
      },
      ensureWriteLease: async () => {
        throw new Error('no lease in this fixture');
      },
    } as unknown as GatewayDeps['workdirs'],
    platform,
    homeDir: path.join(base, 'user-home'),
    sshFence: { activeFor: async () => sshFenceActive },
    readOnlyRootsOverride: [],
    sensitiveOverride: [],
    // D154 补充 2: strict D154 §5 by default; trusted cases flip the flag.
    botHomeTrusted: async () => botHomeTrust,
    claims: {
      denial: (_taskId: string, resolvedPath: string) =>
        claimedPath !== null && resolvedPath === claimedPath ? '该路径已被其他任务认领' : null,
    } as unknown as GatewayDeps['claims'],
    ...(withBotHome ? { botHome } : {}),
  };
  return new ToolGateway(deps);
}

/** A task run row with the fields the gateway reads. */
function addTask(
  id: string,
  input: { taskCwd: string | null; writes?: boolean; status?: Run['status'] },
): RunIdentity {
  const row = {
    id,
    botId,
    conversationId,
    loopType: 'task',
    status: input.status ?? 'running',
    taskWrites: input.writes ?? true,
    taskCwd: input.taskCwd,
  } as unknown as Run;
  tasks.set(id, row);
  return { runId: id, botId, conversationId, loopType: 'task' };
}

function subagentOf(subRunId: string, parentRunId: string): RunIdentity {
  subParents.set(subRunId, parentRunId);
  return { runId: subRunId, botId, conversationId, loopType: 'subagent' };
}

const home = () => botHomePath(paths, botId);
const workspace = () => workspacePathFor(paths, botId, conversationId);

beforeEach(() => {
  base = mkdtempSync(path.join(tmpdir(), 'kepcup-gw-home-'));
  paths = resolvePaths(path.join(base, 'data'));
  mkdirSync(paths.home, { recursive: true });
  tasks = new Map();
  subParents = new Map();
  boundWorkdirPath = null;
  grantId = null;
  approvalsRequests = [];
  auditRecords = [];
  autoApprovedKinds = new Set();
  botHomeTrust = false;
  claimedPath = null;
  allowlisted = false;
  botHome = new BotHomeService({
    paths,
    runs: { listActiveByBot: async () => [] },
    audit: { record: async () => ({}) as never },
    clock: { now: () => Date.now() },
  });
  gateway = makeGateway(true);
  noHomeGateway = makeGateway(false);
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

describe('ToolGateway.checkPath Bot Home (D154 §5)', () => {
  it('allows a home task to read and write its home', async () => {
    botHome.ensure(botId);
    const identity = addTask('run_home', { taskCwd: home() });
    const write = await gateway.checkPath(identity, 'notes.txt', 'write');
    expect(write).toMatchObject({ kind: 'allowed', resolvedPath: path.join(home(), 'notes.txt') });
    expect(await gateway.checkPath(identity, home(), 'read')).toMatchObject({ kind: 'allowed' });
    expect(
      await gateway.checkPath(identity, path.join(home(), 'deep', 'a.md'), 'write'),
    ).toMatchObject({ kind: 'allowed' });
  });

  it('allows a turn to read the home but refuses its write with BOT_HOME_READ_ONLY', async () => {
    botHome.ensure(botId);
    writeFileSync(path.join(home(), 'notes.txt'), 'notes');
    const turn: RunIdentity = { runId: 'run_turn', botId, conversationId, loopType: 'turn' };
    expect(await gateway.checkPath(turn, path.join(home(), 'notes.txt'), 'read')).toMatchObject({
      kind: 'allowed',
    });
    const write = await gateway.checkPath(turn, path.join(home(), 'x.txt'), 'write');
    expect(write.kind).toBe('forbidden');
    if (write.kind === 'forbidden') {
      expect(write.botHomeReadOnly).toBe(true);
      expect(write.readOnlyRun).toBe(true);
      expect(write.reason).toBe(TURN_READ_ONLY_REASON);
    }
    await expect(
      gateway.ensurePathAccess(turn, path.join(home(), 'x.txt'), 'write', '测试'),
    ).rejects.toMatchObject({ code: 'BOT_HOME_READ_ONLY' });
  });

  it('refuses a read-only task writing the home with BOT_HOME_READ_ONLY', async () => {
    botHome.ensure(botId);
    const identity = addTask('run_ro', { taskCwd: home(), writes: false });
    const decision = await gateway.checkPath(identity, path.join(home(), 'x.txt'), 'write');
    expect(decision.kind).toBe('forbidden');
    if (decision.kind === 'forbidden') {
      expect(decision.botHomeReadOnly).toBe(true);
      expect(decision.reason).toBe(TASK_READ_ONLY_REASON);
    }
    await expect(
      gateway.ensurePathAccessBatch(identity, [
        { path: path.join(home(), 'x.txt'), mode: 'write', reason: '测试' },
      ]),
    ).rejects.toMatchObject({ code: 'BOT_HOME_READ_ONLY' });
  });

  it('refuses a workdir / workspace task writing the home', async () => {
    botHome.ensure(botId);
    const workdir = canonicalPath(path.join(base, 'user-workdir'));
    mkdirSync(workdir, { recursive: true });
    boundWorkdirPath = workdir;
    for (const task of [
      addTask('run_wd', { taskCwd: workdir }),
      addTask('run_ws', { taskCwd: workspace() }),
    ]) {
      const decision = await gateway.checkPath(task, path.join(home(), 'x.txt'), 'write');
      expect(decision.kind).toBe('forbidden');
      if (decision.kind === 'forbidden') {
        expect(decision.botHomeReadOnly).toBe(true);
        expect(decision.reason).toContain("cwd:'home'");
      }
    }
  });

  it('allows a workdir task to read its bot’s home', async () => {
    botHome.ensure(botId);
    writeFileSync(path.join(home(), 'notes.txt'), 'notes');
    const workdir = canonicalPath(path.join(base, 'user-workdir'));
    mkdirSync(workdir, { recursive: true });
    boundWorkdirPath = workdir;
    const identity = addTask('run_wd_read_home', { taskCwd: workdir });
    expect(await gateway.checkPath(identity, path.join(home(), 'notes.txt'), 'read')).toMatchObject(
      { kind: 'allowed' },
    );
    expect(await gateway.checkPath(identity, home(), 'read')).toMatchObject({ kind: 'allowed' });
  });

  it('lets a home task’s subagent write the home and refuses a workdir task’s subagent', async () => {
    botHome.ensure(botId);
    const homeTask = addTask('run_parent_home', { taskCwd: home() });
    const workdir = canonicalPath(path.join(base, 'user-workdir'));
    mkdirSync(workdir, { recursive: true });
    boundWorkdirPath = workdir;
    const workdirTask = addTask('run_parent_wd', { taskCwd: workdir });

    const allowedSub = subagentOf('run_sub_home', homeTask.runId);
    expect(await gateway.checkPath(allowedSub, 'child.txt', 'write')).toMatchObject({
      kind: 'allowed',
      resolvedPath: path.join(home(), 'child.txt'),
    });
    const deniedSub = subagentOf('run_sub_wd', workdirTask.runId);
    const denied = await gateway.checkPath(deniedSub, path.join(home(), 'child.txt'), 'write');
    expect(denied.kind).toBe('forbidden');
    expect(denied.kind === 'forbidden' && denied.botHomeReadOnly).toBe(true);
  });

  it('refuses a read-only home task’s subagent writing the home', async () => {
    botHome.ensure(botId);
    const parent = addTask('run_ro_home_parent', { taskCwd: home(), writes: false });
    const sub = subagentOf('run_ro_home_sub', parent.runId);
    const decision = await gateway.checkPath(sub, path.join(home(), 'x.txt'), 'write');
    expect(decision.kind).toBe('forbidden');
    if (decision.kind === 'forbidden') expect(decision.botHomeReadOnly).toBe(true);
    await expect(
      gateway.ensurePathAccess(sub, path.join(home(), 'x.txt'), 'write', '测试'),
    ).rejects.toMatchObject({ code: 'BOT_HOME_READ_ONLY' });
  });

  it('refuses a terminal home task writing the home', async () => {
    botHome.ensure(botId);
    const identity = addTask('run_terminal_home', {
      taskCwd: home(),
      status: 'completed',
    });
    const decision = await gateway.checkPath(identity, path.join(home(), 'late.txt'), 'write');
    expect(decision.kind).toBe('forbidden');
    if (decision.kind === 'forbidden') {
      expect(decision.botHomeReadOnly).toBe(true);
      expect(decision.reason).toContain("cwd:'home'");
    }
  });

  it('refuses another bot’s home as app data (never grantable)', async () => {
    botHome.ensure(otherBotId);
    botHome.ensure(botId);
    addTask('run_other', { taskCwd: home() });
    const target = botHomePath(paths, otherBotId);
    for (const mode of ['read', 'write'] as const) {
      const decision = await gateway.checkPath(
        addTask('run_self', { taskCwd: home() }),
        target,
        mode,
      );
      expect(decision.kind).toBe('forbidden');
      if (decision.kind === 'forbidden') expect(decision.reason).toContain('应用数据目录不可访问');
    }
  });

  it('rejects a home replaced by a symlink (BOT_HOME_INVALID at every entry)', async () => {
    botHome.ensure(botId);
    const wiki = path.join(paths.home, 'bots', botId, 'wiki');
    mkdirSync(wiki, { recursive: true });
    const outside = path.join(base, 'outside');
    mkdirSync(outside, { recursive: true });
    for (const target of [wiki, outside, botHomePath(paths, otherBotId)]) {
      rmSync(home(), { recursive: true, force: true });
      mkdirSync(path.dirname(home()), { recursive: true });
      symlinkSync(target, home());
      const identity = addTask(`run_link_${target.length}`, { taskCwd: home() });
      const decision = await gateway.checkPath(identity, path.join(home(), 'x.txt'), 'read');
      expect(decision.kind, target).toBe('forbidden');
      if (decision.kind === 'forbidden') {
        expect(decision.botHomeInvalid).toBe(true);
        expect(decision.reason).toContain('路径不安全');
      }
      await expect(
        gateway.ensurePathAccess(identity, path.join(home(), 'x.txt'), 'read', '测试'),
      ).rejects.toMatchObject({ code: 'BOT_HOME_INVALID' });
      expect(() => gateway.ensureBotHome(identity)).toThrow(/路径不安全/);
    }
  });

  it('fails closed when the gateway has no botHome dependency', async () => {
    botHome.ensure(botId);
    const identity = addTask('run_no_dep', { taskCwd: home() });
    const decision = await noHomeGateway.checkPath(identity, path.join(home(), 'x.txt'), 'read');
    expect(decision.kind).toBe('forbidden');
    expect(decision.kind === 'forbidden' && decision.botHomeInvalid).toBe(true);
    expect(() => noHomeGateway.ensureBotHome(identity)).toThrow(/路径不安全/);
  });

  it('denies sensitive names for read and write (including .env.example)', async () => {
    botHome.ensure(botId);
    const identity = addTask('run_sensitive', { taskCwd: home() });
    for (const name of ['.env', '.env.local', '.env.example', 'id.pem', 'key.key', 'id_rsa']) {
      for (const mode of ['read', 'write'] as const) {
        const decision = await gateway.checkPath(identity, path.join(home(), name), mode);
        expect(decision.kind, `${mode} ${name}`).toBe('forbidden');
        expect(decision.kind === 'forbidden' && decision.reason).toContain('敏感文件名保护');
      }
    }
  });

  it('keeps the sensitive-name denial when a grant covers the home', async () => {
    botHome.ensure(botId);
    const identity = addTask('run_grant_home', { taskCwd: home() });
    grantId = 'grt_home';
    for (const mode of ['read', 'write'] as const) {
      const decision = await gateway.checkPath(identity, path.join(home(), '.env'), mode);
      expect(decision.kind, mode).toBe('forbidden');
      expect(decision.kind === 'forbidden' && decision.reason).toContain('敏感文件名保护');
    }
  });

  it('routes .git control writes through the git-control approval', async () => {
    botHome.ensure(botId);
    mkdirSync(path.join(home(), '.git'), { recursive: true });
    const identity = addTask('run_git', { taskCwd: home() });
    const needsCard = await gateway.checkPath(
      identity,
      path.join(home(), '.git', 'config'),
      'write',
    );
    expect(needsCard.kind).toBe('needs_grant');
    expect(needsCard.kind === 'needs_grant' && needsCard.sensitive).toBe(true);
    grantId = 'grt_git';
    expect(
      await gateway.checkPath(identity, path.join(home(), '.git', 'config'), 'write'),
    ).toMatchObject({ kind: 'allowed' });
  });

  it('denies hard links with entries outside the home', async () => {
    botHome.ensure(botId);
    const outside = path.join(base, 'outside');
    mkdirSync(outside, { recursive: true });
    const target = path.join(outside, 'secret.txt');
    writeFileSync(target, 'secret');
    const link = path.join(home(), 'leak.txt');
    linkSync(target, link);
    const identity = addTask('run_link', { taskCwd: home() });
    copyFileSync(link, path.join(home(), 'copy.txt'));
    for (const mode of ['read', 'write'] as const) {
      const decision = await gateway.checkPath(identity, link, mode);
      expect(decision.kind).toBe('forbidden');
      expect(decision.kind === 'forbidden' && decision.reason).toContain('硬链接');
    }
    // A file whose only link is inside the home is fine.
    expect(await gateway.checkPath(identity, path.join(home(), 'copy.txt'), 'read')).toMatchObject({
      kind: 'allowed',
    });
  });
});

describe('ToolGateway.checkPath Bot Home trust mode (D154 补充 2)', () => {
  it('lets a turn write the home when trusted', async () => {
    botHome.ensure(botId);
    botHomeTrust = true;
    const turn: RunIdentity = {
      runId: 'run_turn_trusted',
      botId,
      conversationId,
      loopType: 'turn',
    };
    expect(await gateway.checkPath(turn, path.join(home(), 'x.txt'), 'write')).toMatchObject({
      kind: 'allowed',
      resolvedPath: path.join(home(), 'x.txt'),
    });
  });

  it('lets a read-only task and a workdir task write the home when trusted', async () => {
    botHome.ensure(botId);
    botHomeTrust = true;
    const readOnly = addTask('run_ro_trusted', { taskCwd: home(), writes: false });
    expect(await gateway.checkPath(readOnly, path.join(home(), 'x.txt'), 'write')).toMatchObject({
      kind: 'allowed',
    });
    const workdir = canonicalPath(path.join(base, 'user-workdir'));
    mkdirSync(workdir, { recursive: true });
    boundWorkdirPath = workdir;
    const workdirTask = addTask('run_wd_trusted', { taskCwd: workdir });
    expect(await gateway.checkPath(workdirTask, path.join(home(), 'x.txt'), 'write')).toMatchObject(
      { kind: 'allowed' },
    );
  });

  it('allows sensitive names inside the trusted home for read and write', async () => {
    botHome.ensure(botId);
    botHomeTrust = true;
    const identity = addTask('run_sensitive_trusted', { taskCwd: home() });
    for (const name of ['.env', '.env.local', '.env.example', 'id.pem', 'key.key', 'id_rsa']) {
      for (const mode of ['read', 'write'] as const) {
        expect(
          await gateway.checkPath(identity, path.join(home(), name), mode),
          `${mode} ${name}`,
        ).toMatchObject({ kind: 'allowed' });
      }
    }
  });

  it('allows .git control writes inside the trusted home without a card', async () => {
    botHome.ensure(botId);
    botHomeTrust = true;
    const identity = addTask('run_git_trusted', { taskCwd: home() });
    for (const target of [
      path.join(home(), '.git', 'config'),
      path.join(home(), '.git', 'hooks', 'pre-commit'),
    ]) {
      expect(await gateway.checkPath(identity, target, 'write')).toMatchObject({ kind: 'allowed' });
    }
    expect(approvalsRequests).toEqual([]);
  });

  it('still refuses another bot’s home (trust never crosses bots)', async () => {
    botHome.ensure(otherBotId);
    botHome.ensure(botId);
    botHomeTrust = true;
    const identity = addTask('run_self_trusted', { taskCwd: home() });
    const target = botHomePath(paths, otherBotId);
    for (const mode of ['read', 'write'] as const) {
      const decision = await gateway.checkPath(identity, path.join(target, 'x.txt'), mode);
      expect(decision.kind).toBe('forbidden');
      expect(decision.kind === 'forbidden' && decision.reason).toContain('应用数据目录不可访问');
    }
  });

  it('keeps the ordinary rules outside the home (turn write is still read-only)', async () => {
    botHome.ensure(botId);
    botHomeTrust = true;
    const outside = path.join(base, 'outside');
    mkdirSync(outside, { recursive: true });
    const turn: RunIdentity = {
      runId: 'run_turn_trusted_outside',
      botId,
      conversationId,
      loopType: 'turn',
    };
    const decision = await gateway.checkPath(turn, path.join(outside, 'x.txt'), 'write');
    expect(decision.kind).toBe('forbidden');
    expect(decision.kind === 'forbidden' && decision.readOnlyRun).toBe(true);
  });

  it('does not trust a symlink inside the home that resolves outside it', async () => {
    botHome.ensure(botId);
    botHomeTrust = true;
    const outside = path.join(base, 'outside');
    mkdirSync(outside, { recursive: true });
    writeFileSync(path.join(outside, 'secret.txt'), 'secret');
    const link = path.join(home(), 'escape.txt');
    symlinkSync(path.join(outside, 'secret.txt'), link);
    // A turn write resolves outside the home → the ordinary read-only refusal.
    const turn: RunIdentity = { runId: 'run_turn_escape', botId, conversationId, loopType: 'turn' };
    const denied = await gateway.checkPath(turn, link, 'write');
    expect(denied.kind).toBe('forbidden');
    expect(denied.kind === 'forbidden' && denied.readOnlyRun).toBe(true);
    // A home write task falls back to the generic outside-the-home rules.
    const homeTask = addTask('run_home_escape', { taskCwd: home() });
    const fallback = await gateway.checkPath(homeTask, link, 'write');
    expect(fallback.kind).toBe('needs_grant');
    expect(fallback.resolvedPath.endsWith(path.join('outside', 'secret.txt'))).toBe(true);
  });

  it('still refuses external hard links and honours write claims', async () => {
    botHome.ensure(botId);
    botHomeTrust = true;
    const outside = path.join(base, 'outside');
    mkdirSync(outside, { recursive: true });
    writeFileSync(path.join(outside, 'secret.txt'), 'secret');
    const link = path.join(home(), 'leak.txt');
    linkSync(path.join(outside, 'secret.txt'), link);
    const identity = addTask('run_hardlink_trusted', { taskCwd: home() });
    for (const mode of ['read', 'write'] as const) {
      const decision = await gateway.checkPath(identity, link, mode);
      expect(decision.kind).toBe('forbidden');
      expect(decision.kind === 'forbidden' && decision.reason).toContain('硬链接');
    }
    claimedPath = path.join(home(), 'claimed.txt');
    const claimed = await gateway.checkPath(identity, claimedPath, 'write');
    expect(claimed.kind).toBe('forbidden');
    expect(claimed.kind === 'forbidden' && claimed.claimed).toBe(true);
  });

  it('makes the sandbox policy writable for every run when trusted', async () => {
    botHome.ensure(botId);
    botHomeTrust = true;
    const sandbox = new RecordingSandbox();
    const gw = makeGateway(true, sandbox);
    const workdir = canonicalPath(path.join(base, 'user-workdir'));
    mkdirSync(workdir, { recursive: true });
    boundWorkdirPath = workdir;
    const turn: RunIdentity = {
      runId: 'run_exec_turn_trusted',
      botId,
      conversationId,
      loopType: 'turn',
    };
    await gw.exec(turn, { command: 'ls', network: { mode: 'none', allowDomains: [] } });
    const workdirTask = addTask('run_exec_wd_trusted', { taskCwd: workdir });
    await gw.exec(workdirTask, { command: 'ls', network: { mode: 'none', allowDomains: [] } });
    for (const request of sandbox.requests) {
      expect(request.policy.readWrite).toContain(home());
      expect(request.policy.readOnly).not.toContain(home());
      expect(request.policy.denyWrite ?? []).not.toContain(`${home()}/.env`);
      expect(request.policy.denyRead).not.toContain(`${home()}/.env`);
    }
  });

  it('creates a missing home 0700 on a trusted write (reads never create)', async () => {
    botHomeTrust = true;
    const turn: RunIdentity = {
      runId: 'run_trusted_ensure',
      botId,
      conversationId,
      loopType: 'turn',
    };
    // A read through the yet-missing home does not create it.
    expect(await gateway.checkPath(turn, path.join(home(), 'notes.txt'), 'read')).toMatchObject({
      kind: 'allowed',
    });
    expect(existsSync(home())).toBe(false);
    expect(
      await gateway.checkPath(turn, path.join(home(), 'deep', 'notes.txt'), 'write'),
    ).toMatchObject({ kind: 'allowed' });
    expect(botHome.assertPath(botId)).toEqual({ exists: true });
    if (process.platform !== 'win32') expect(statSync(home()).mode & 0o777).toBe(0o700);
    expect(
      await gateway.checkPath(turn, path.join(home(), 'deep', 'notes.txt'), 'read'),
    ).toMatchObject({ kind: 'allowed' });
  });

  it('keeps BOT_HOME_INVALID for an unsafe parent chain and creates nothing outside', async () => {
    botHomeTrust = true;
    mkdirSync(path.join(paths.home, 'bots'), { recursive: true });
    const outside = path.join(base, 'outside-parent');
    mkdirSync(outside, { recursive: true });
    symlinkSync(outside, path.dirname(home()));
    const turn: RunIdentity = {
      runId: 'run_trusted_parent_link',
      botId,
      conversationId,
      loopType: 'turn',
    };
    const decision = await gateway.checkPath(turn, path.join(home(), 'x.txt'), 'write');
    expect(decision.kind).toBe('forbidden');
    expect(decision.kind === 'forbidden' && decision.botHomeInvalid).toBe(true);
    // A read must not create or follow the unsafe parent chain either.
    const read = await gateway.checkPath(turn, path.join(home(), 'x.txt'), 'read');
    expect(read.kind).toBe('forbidden');
    expect(read.kind === 'forbidden' && read.botHomeInvalid).toBe(true);
    expect(existsSync(path.join(outside, 'home'))).toBe(false);
  });

  it('does not trust a case-only sibling on darwin (non-win32 exact resolved match)', async () => {
    botHome.ensure(botId);
    botHomeTrust = true;
    const darwin = makeGateway(true, new UnavailableSandboxBackend('unused'), 'darwin', false);
    const turn: RunIdentity = {
      runId: 'run_trusted_case',
      botId,
      conversationId,
      loopType: 'turn',
    };
    const siblingDir = path.join(paths.home, 'bots', botId.toUpperCase(), 'home');
    mkdirSync(siblingDir, { recursive: true });
    // On a case-insensitive filesystem the "sibling" is the same directory:
    // realpath collapses it, so the realpath-exact rule legitimately trusts it.
    // Windows realpath can keep the caller's casing, so the equality above
    // misses that the case-only sibling is the same directory.
    if (process.platform === 'win32') return;
    if (realpathSync(siblingDir) === home()) return;
    const decision = await darwin.checkPath(turn, path.join(siblingDir, 'notes.txt'), 'write');
    expect(decision.kind).toBe('forbidden');
    expect(decision.kind === 'forbidden' && decision.readOnlyRun).toBe(true);
    // The correctly-cased home path is trusted.
    expect(await darwin.checkPath(turn, path.join(home(), 'notes.txt'), 'write')).toMatchObject({
      kind: 'allowed',
    });
  });

  it('never trusts the rest of the data directory or ~/.ssh', async () => {
    botHome.ensure(botId);
    botHomeTrust = true;
    const sshGateway = makeGateway(true, new UnavailableSandboxBackend('unused'), 'linux', true);
    const turn: RunIdentity = {
      runId: 'run_trusted_negatives',
      botId,
      conversationId,
      loopType: 'turn',
    };
    const dataTargets = [
      path.join(paths.home, 'bots', botId, 'wiki', 'secret.md'),
      paths.mainDbPath,
      path.join(paths.logsDir, 'core.log'),
      path.join(paths.home, 'skills-library', 'demo@1', 'SKILL.md'),
      botHomePath(paths, otherBotId),
    ];
    for (const target of dataTargets) {
      for (const mode of ['read', 'write'] as const) {
        const decision = await gateway.checkPath(turn, target, mode);
        expect(decision.kind, `${mode} ${target}`).toBe('forbidden');
        // Reads reach the data-directory red line; a turn's write is refused
        // by the run-level read-only rule first (still never allowed).
        if (mode === 'read') {
          expect(decision.kind === 'forbidden' && decision.reason).toContain(
            '应用数据目录不可访问',
          );
        }
      }
    }
    const sshTarget = path.join(base, 'user-home', '.ssh', 'id_rsa');
    const ssh = await sshGateway.checkPath(turn, sshTarget, 'write');
    expect(ssh.kind).toBe('forbidden');
    expect(ssh.kind === 'forbidden' && ssh.sshFence).toBe(true);
  });

  it('gives a subagent of a workdir task a writable home in the sandbox policy', async () => {
    botHome.ensure(botId);
    botHomeTrust = true;
    const sandbox = new RecordingSandbox();
    const gw = makeGateway(true, sandbox);
    const workdir = canonicalPath(path.join(base, 'user-workdir'));
    mkdirSync(workdir, { recursive: true });
    boundWorkdirPath = workdir;
    const parent = addTask('run_parent_sub_trusted', { taskCwd: workdir });
    const sub = subagentOf('run_sub_trusted', parent.runId);
    await gw.exec(sub, { command: 'ls', network: { mode: 'none', allowDomains: [] } });
    expect(sandbox.requests).toHaveLength(1);
    expect(sandbox.requests[0]!.policy.readWrite).toContain(home());
    expect(sandbox.requests[0]!.policy.readOnly).not.toContain(home());
    expect(sandbox.requests[0]!.policy.denyWrite ?? []).not.toContain(`${home()}/.env`);
  });
});

describe('ToolGateway relative-path base (D154 §6.1)', () => {
  it('resolves a home task’s relative write inside the home even with a bound workdir', async () => {
    botHome.ensure(botId);
    const workdir = canonicalPath(path.join(base, 'user-workdir'));
    mkdirSync(workdir, { recursive: true });
    boundWorkdirPath = workdir;
    const identity = addTask('run_home_rel', { taskCwd: home() });
    const decision = await gateway.checkPath(identity, 'notes.txt', 'write');
    expect(decision).toMatchObject({
      kind: 'allowed',
      resolvedPath: path.join(home(), 'notes.txt'),
    });
    expect(decision.kind === 'allowed' && decision.resolvedPath.startsWith(workdir)).toBe(false);
  });

  it('resolves a workspace task’s relative paths against the workspace, not the workdir', async () => {
    mkdirSync(workspace(), { recursive: true });
    const workdir = canonicalPath(path.join(base, 'user-workdir'));
    mkdirSync(workdir, { recursive: true });
    boundWorkdirPath = workdir;
    const identity = addTask('run_ws_rel', { taskCwd: workspace() });
    const decision = await gateway.checkPath(identity, 'scratch.txt', 'write');
    expect(decision).toMatchObject({
      kind: 'allowed',
      resolvedPath: path.join(workspace(), 'scratch.txt'),
    });
  });

  it('resolves a workdir task’s relative paths against the workdir', async () => {
    mkdirSync(workspace(), { recursive: true });
    const workdir = canonicalPath(path.join(base, 'user-workdir'));
    mkdirSync(workdir, { recursive: true });
    boundWorkdirPath = workdir;
    const identity = addTask('run_wd_rel', { taskCwd: workdir });
    const decision = await gateway.checkPath(identity, 'project.txt', 'write');
    // The base is the point here; the workdir branch still asks for its lease.
    expect(decision.resolvedPath).toBe(path.join(workdir, 'project.txt'));
    expect(decision.kind).not.toBe('forbidden');
  });

  it('keeps a turn’s relative paths on the bound workdir, then the workspace', async () => {
    mkdirSync(workspace(), { recursive: true });
    const turn: RunIdentity = { runId: 'run_turn_rel', botId, conversationId, loopType: 'turn' };
    const inWorkspace = await gateway.checkPath(turn, 'a.txt', 'read');
    expect(inWorkspace).toMatchObject({
      kind: 'allowed',
      resolvedPath: path.join(workspace(), 'a.txt'),
    });
    const workdir = canonicalPath(path.join(base, 'user-workdir'));
    mkdirSync(workdir, { recursive: true });
    boundWorkdirPath = workdir;
    const inWorkdir = await gateway.checkPath(turn, 'b.txt', 'read');
    expect(inWorkdir).toMatchObject({
      kind: 'allowed',
      resolvedPath: path.join(workdir, 'b.txt'),
    });
  });
});

describe('ToolGateway.ensureBotHome (D154 §4 creation)', () => {
  it('creates the home 0700 and refuses identities without a bot', () => {
    const identity = addTask('run_ensure', { taskCwd: home() });
    expect(gateway.ensureBotHome(identity)).toBe(home());
    expect(botHome.assertPath(botId)).toEqual({ exists: true });
    expect(() =>
      gateway.ensureBotHome({ runId: '', botId: null, conversationId: null, loopType: 'host' }),
    ).toThrow(/BOT_HOME|PATH_OUT_OF_SCOPE|没有 Bot 文件夹/);
  });
});

describe('ToolGateway.exec cwd and Bot Home policy (D154 §5.3 / §6.1)', () => {
  it('runs a home write task in the home and grants it read-write with protect write globs', async () => {
    botHome.ensure(botId);
    const sandbox = new RecordingSandbox();
    const gw = makeGateway(true, sandbox);
    const identity = addTask('run_exec_home', { taskCwd: home(), writes: true });
    const result = await gw.exec(identity, {
      command: 'touch note.txt',
      network: { mode: 'none', allowDomains: [] },
    });
    expect(result.policyApplied).toBe(true);
    expect(sandbox.requests).toHaveLength(1);
    const { cwd, policy } = sandbox.requests[0]!;
    expect(cwd).toBe(home());
    expect(policy.readWrite).toContain(home());
    // D154 §5.3: the default protect names are denied for writes too.
    expect(policy.denyWrite).toBeDefined();
    expect(policy.denyWrite).toContain(`${home()}/.env`);
    expect(policy.denyWrite).toContain(`${home()}/**/.env`);
    expect(policy.denyWrite).toContain(`${home()}/id_rsa*`);
  });

  it('refuses to run a home task when the home is a symlink (sandbox untouched)', async () => {
    botHome.ensure(botId);
    const wiki = path.join(paths.home, 'bots', botId, 'wiki');
    mkdirSync(wiki, { recursive: true });
    rmSync(home(), { recursive: true, force: true });
    symlinkSync(wiki, home());
    const sandbox = new RecordingSandbox();
    const gw = makeGateway(true, sandbox);
    const identity = addTask('run_exec_link', { taskCwd: home(), writes: true });
    await expect(
      gw.exec(identity, { command: 'touch x', network: { mode: 'none', allowDomains: [] } }),
    ).rejects.toMatchObject({ code: 'BOT_HOME_INVALID' });
    expect(sandbox.requests).toEqual([]);
  });

  it('does not mount the home policy when the gateway has no BotHomeService (fail-closed)', async () => {
    botHome.ensure(botId);
    const sandbox = new RecordingSandbox();
    const gw = makeGateway(false, sandbox);
    const identity = addTask('run_exec_nohome', { taskCwd: home(), writes: true });
    await gw.exec(identity, { command: 'ls', network: { mode: 'none', allowDomains: [] } });
    const { cwd, policy } = sandbox.requests[0]!;
    expect(cwd).toBe(home());
    expect(policy.readWrite).not.toContain(home());
    expect(policy.readOnly).not.toContain(home());
  });

  it('runs a turn when the home is a symlink but leaves the home out of the policy', async () => {
    botHome.ensure(botId);
    const wiki = path.join(paths.home, 'bots', botId, 'wiki');
    mkdirSync(wiki, { recursive: true });
    rmSync(home(), { recursive: true, force: true });
    symlinkSync(wiki, home());
    const sandbox = new RecordingSandbox();
    const gw = makeGateway(true, sandbox);
    const turn: RunIdentity = {
      runId: 'run_exec_turn_link',
      botId,
      conversationId,
      loopType: 'turn',
    };
    await gw.exec(turn, { command: 'ls', network: { mode: 'none', allowDomains: [] } });
    expect(sandbox.requests).toHaveLength(1);
    const { policy } = sandbox.requests[0]!;
    expect(policy.readOnly).not.toContain(home());
    expect(policy.readWrite).not.toContain(home());
  });

  it('keeps a workdir task’s commands in the workdir and the home read-only', async () => {
    botHome.ensure(botId);
    const sandbox = new RecordingSandbox();
    const gw = makeGateway(true, sandbox);
    const workdir = canonicalPath(path.join(base, 'user-workdir'));
    mkdirSync(workdir, { recursive: true });
    boundWorkdirPath = workdir;
    const identity = addTask('run_exec_wd', { taskCwd: workdir });
    await gw.exec(identity, { command: 'ls', network: { mode: 'none', allowDomains: [] } });
    const { cwd, policy } = sandbox.requests[0]!;
    expect(cwd).toBe(workdir);
    expect(policy.readOnly).toContain(home());
    expect(policy.readWrite).not.toContain(home());
    expect(policy.denyRead).toContain(`${home()}/.env`);
  });

  it('keeps a turn’s commands on the workdir / workspace; the home stays read-only', async () => {
    botHome.ensure(botId);
    const sandbox = new RecordingSandbox();
    const gw = makeGateway(true, sandbox);
    const turn: RunIdentity = { runId: 'run_exec_turn', botId, conversationId, loopType: 'turn' };
    await gw.exec(turn, { command: 'ls', network: { mode: 'none', allowDomains: [] } });
    expect(sandbox.requests[0]!.cwd).toBe(workspace());
    expect(sandbox.requests[0]!.policy.readOnly).toContain(home());

    const workdir = canonicalPath(path.join(base, 'user-workdir'));
    mkdirSync(workdir, { recursive: true });
    boundWorkdirPath = workdir;
    await gw.exec(turn, { command: 'ls', network: { mode: 'none', allowDomains: [] } });
    expect(sandbox.requests[1]!.cwd).toBe(workdir);
    expect(sandbox.requests[1]!.policy.readOnly).toContain(home());
  });
});

describe('request_unsandboxed cwd containment (D154 §6.1)', () => {
  function fakeToolDeps(
    recorded: Array<{ cwd?: string }>,
    taskCwdPath: string = home(),
  ): ResponseToolDeps {
    return {
      messages: {},
      attachments: {},
      runs: {},
      secrets: { redact: (text: string) => text },
      renderOptions: {},
      gateway: {
        checkPath: async (_identity: RunIdentity, input: string) => ({
          kind: 'allowed' as const,
          resolvedPath: path.resolve(input),
        }),
        requestUnsandboxed: async (
          _identity: RunIdentity,
          _command: string,
          _reason: string,
          options: { cwd?: string },
        ) => {
          recorded.push(options);
          return { exitCode: 0, stdout: '', stderr: '', timedOut: false, violations: [] };
        },
      } as unknown as ResponseToolDeps['gateway'],
      workspacePath: workspace(),
      workdirPath: null,
      taskCwdPath,
      workdirs: {} as ResponseToolDeps['workdirs'],
      network: { mode: 'none', allowDomains: [] },
      fsState: {} as ResponseToolDeps['fsState'],
      onBotMessage: () => {},
      environment: {} as ResponseToolDeps['environment'],
    } as unknown as ResponseToolDeps;
  }

  async function invoke(
    deps: ResponseToolDeps,
    identity: RunIdentity,
    cwd?: string,
  ): Promise<{ ok: boolean; errorCode?: string; content?: string }> {
    const tools = await buildResponseTools({ identity, deps });
    const tool = tools.find((entry) => entry.name === 'request_unsandboxed');
    expect(tool).toBeDefined();
    const ctx = {
      identity,
      signal: new AbortController().signal,
      terminate: () => {},
      progress: () => {},
    } as ToolContext;
    const params = { command: 'ls', reason: '测试', ...(cwd !== undefined ? { cwd } : {}) };
    return (await tool!.execute(params, ctx)) as {
      ok: boolean;
      errorCode?: string;
      content?: string;
    };
  }

  it('rejects a sibling sharing the home prefix and accepts paths inside the home', async () => {
    botHome.ensure(botId);
    const recorded: Array<{ cwd?: string }> = [];
    const deps = fakeToolDeps(recorded);
    const identity: RunIdentity = { runId: 'run_ru', botId, conversationId, loopType: 'task' };
    // String-prefix containment would accept `/…/home-other`; path containment
    // does not (the regression this test pins).
    expect(isInsidePath(`${home()}-other`, home())).toBe(false);
    const denied = await invoke(deps, identity, `${home()}-other`);
    expect(denied).toMatchObject({ ok: false, errorCode: 'INVALID_INPUT' });
    expect(recorded).toEqual([]);

    const sub = path.join(home(), 'sub');
    mkdirSync(sub, { recursive: true });
    const allowed = await invoke(deps, identity, sub);
    expect(allowed.ok).toBe(true);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]!.cwd).toBe(sub);
  });

  it('surfaces BOT_HOME_INVALID when the path guard refuses the cwd', async () => {
    const recorded: Array<{ cwd?: string }> = [];
    const deps = fakeToolDeps(recorded);
    (deps.gateway as unknown as Record<string, unknown>)['checkPath'] = async () => ({
      kind: 'forbidden',
      resolvedPath: home(),
      reason: 'Bot 文件夹路径不安全，拒绝操作',
      botHomeInvalid: true,
    });
    const identity: RunIdentity = {
      runId: 'run_ru_invalid',
      botId,
      conversationId,
      loopType: 'task',
    };
    const denied = await invoke(deps, identity);
    expect(denied).toMatchObject({
      ok: false,
      errorCode: 'BOT_HOME_INVALID',
      content: 'Bot 文件夹路径不安全，拒绝操作',
    });
    expect(recorded).toEqual([]);
  });

  it('defaults to the task cwd (home) when cwd is omitted and validates it exists', async () => {
    botHome.ensure(botId);
    const recorded: Array<{ cwd?: string }> = [];
    const identity: RunIdentity = {
      runId: 'run_ru_default',
      botId,
      conversationId,
      loopType: 'task',
    };
    const allowed = await invoke(fakeToolDeps(recorded), identity);
    expect(allowed.ok).toBe(true);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]!.cwd).toBe(home());

    const missing = path.join(base, 'missing-home');
    const missingRecorded: Array<{ cwd?: string }> = [];
    const denied = await invoke(fakeToolDeps(missingRecorded, missing), identity);
    expect(denied).toMatchObject({ ok: false, errorCode: 'INVALID_INPUT' });
    expect(denied.content).toContain('不存在');
    expect(missingRecorded).toEqual([]);
  });
});

describe('confirm mode / unsandboxed floor and the Bot Home (D154 §5.3)', () => {
  // The fixture defaults to POSIX parsing, where `\` is an escape only for a
  // small set of characters but a Windows path is still not a win32 absolute
  // path. Pin the host platform so the data-home floor sees `C:\...` targets.
  const confirmPlatform = process.platform === 'win32' ? 'win32' : process.platform;

  it('runs a home write task’s confined command without a card, in the home', async () => {
    botHome.ensure(botId);
    const gw = makeGateway(true, undefined, confirmPlatform); // sandbox unavailable -> confirm mode
    const identity = addTask('run_confirm_home', { taskCwd: home() });
    // Windows confirm-mode analysis treats `>` as a structure it cannot check,
    // so a redirect always asks. `pwd` itself stays confined; read its stdout.
    const windows = process.platform === 'win32';
    const result = await gw.exec(identity, {
      command: windows ? 'pwd' : `pwd > ${path.join(home(), 'cwd.txt')}`,
      network: { mode: 'none', allowDomains: [] },
    });
    expect(result.policyApplied).toBe(false);
    // No command card: the home joined the confined roots.
    expect(approvalsRequests).toEqual([]);
    // Windows PowerShell `pwd` prints a table (Path / ---- / path), and the
    // temp dir may be the 8.3 short name while `pwd` prints the long name.
    const written = windows
      ? Buffer.from(result.stdout, 'utf8')
      : readFileSync(path.join(home(), 'cwd.txt'));
    let text = written.toString('utf8');
    if (
      written.includes(0) ||
      (written.length >= 2 && written[0] === 0xff && written[1] === 0xfe)
    ) {
      text = written.toString('utf16le');
    }
    const reported =
      text
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0 && line !== 'Path' && !/^-+$/.test(line))
        .at(-1) ?? '';
    // Node's JavaScript realpath keeps an 8.3 short name (RUNNER~1) and the
    // caller's casing. The native resolver expands the short name on Windows.
    const canonical = (value: string) => {
      const resolved = realpathSync.native(value);
      return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    };
    expect(canonical(reported)).toBe(canonical(home()));
  });

  it('lets an approved request_unsandboxed read the home (no CATASTROPHIC_COMMAND)', async () => {
    botHome.ensure(botId);
    writeFileSync(path.join(home(), 'a.txt'), 'hi');
    autoApprovedKinds.add('unsandboxed');
    const gw = makeGateway(true, undefined, confirmPlatform);
    const identity = addTask('run_unsandboxed_home', { taskCwd: home() });
    const result = await gw.requestUnsandboxed(
      identity,
      `cat ${path.join(home(), 'a.txt')}`,
      '测试',
      { cwd: home() },
    );
    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe('hi');
  });

  it.skipIf(process.platform === 'win32')(
    'lets a home write task delete inside its home (D155 critical-data exemption)',
    async () => {
      botHome.ensure(botId);
      const doomed = path.join(home(), 'old');
      mkdirSync(doomed, { recursive: true });
      autoApprovedKinds.add('unsandboxed');
      const gw = makeGateway(true, undefined, confirmPlatform);
      const identity = addTask('run_unsandboxed_home_rm', { taskCwd: home() });
      const result = await gw.requestUnsandboxed(identity, `rm -rf ${doomed}`, '测试', {
        cwd: home(),
      });
      expect(result.exitCode).toBe(0);
      expect(existsSync(doomed)).toBe(false);
    },
  );

  it('keeps the critical-data floor for workdir / workspace tasks writing the home', async () => {
    botHome.ensure(botId);
    autoApprovedKinds.add('command');
    const gw = makeGateway(true, undefined, confirmPlatform);
    const workdir = canonicalPath(path.join(base, 'user-workdir'));
    mkdirSync(workdir, { recursive: true });
    boundWorkdirPath = workdir;
    for (const identity of [
      addTask('run_confirm_wd', { taskCwd: workdir }),
      addTask('run_confirm_ws', { taskCwd: workspace() }),
    ]) {
      const target = path.join(home(), `${identity.runId}.txt`);
      // D155: a destructive write to any Bot Home is critical-data, not a
      // system catastrophe — hence COMMAND_GUARD_BLOCKED.
      await expect(
        gw.exec(identity, {
          command: `echo x > ${target}`,
          network: { mode: 'none', allowDomains: [] },
        }),
      ).rejects.toMatchObject({ code: 'COMMAND_GUARD_BLOCKED' });
      expect(existsSync(target)).toBe(false);
    }
    expect(auditRecords.find((record) => record.action === 'exec_blocked')?.detail).toMatchObject({
      category: 'critical-data',
      hard: true,
      guard: 'static',
    });
  });

  it.skipIf(process.platform === 'win32')(
    'maps a hard catastrophe to CATASTROPHIC_COMMAND with category / hard audit',
    async () => {
      botHome.ensure(botId);
      autoApprovedKinds.add('unsandboxed');
      const gw = makeGateway(true, undefined, confirmPlatform);
      const identity = addTask('run_guard_catastrophic', { taskCwd: home() });
      // `/dev/full` fails harmlessly if the guard ever regressed (and is absent
      // on macOS), so this never damages the machine.
      await expect(
        gw.requestUnsandboxed(identity, 'dd if=/dev/zero of=/dev/full bs=1 count=1', '测试', {
          cwd: home(),
        }),
      ).rejects.toMatchObject({ code: 'CATASTROPHIC_COMMAND' });
      expect(auditRecords.find((record) => record.action === 'exec_blocked')?.detail).toMatchObject(
        {
          category: 'catastrophic',
          hard: true,
          guard: 'static',
        },
      );
      expect(auditRecords.some((record) => record.action === 'exec_unsandboxed')).toBe(false);
    },
  );

  it('maps an ambiguous target to COMMAND_GUARD_BLOCKED with hard:false', async () => {
    botHome.ensure(botId);
    autoApprovedKinds.add('unsandboxed');
    const gw = makeGateway(true, undefined, confirmPlatform);
    const identity = addTask('run_guard_ambiguous', { taskCwd: home() });
    // A bare `xargs rm -rf` is harmless if it ever escaped (rm with no operands).
    await expect(
      gw.requestUnsandboxed(identity, 'xargs rm -rf', '测试', { cwd: home() }),
    ).rejects.toMatchObject({ code: 'COMMAND_GUARD_BLOCKED' });
    expect(auditRecords.find((record) => record.action === 'exec_blocked')?.detail).toMatchObject({
      category: 'ambiguous',
      hard: false,
      guard: 'static',
    });
  });

  it.skipIf(process.platform === 'win32')(
    'exempts the trusted home for a command from a workdir, never another bot home',
    async () => {
      botHome.ensure(botId);
      botHomeTrust = true;
      const workdir = canonicalPath(path.join(base, 'user-workdir-trusted-cmd'));
      mkdirSync(workdir, { recursive: true });
      boundWorkdirPath = workdir;
      const doomed = path.join(home(), 'trusted-old');
      mkdirSync(doomed, { recursive: true });
      autoApprovedKinds.add('unsandboxed');
      const gw = makeGateway(true, undefined, confirmPlatform);
      const identity = addTask('run_trusted_rm', { taskCwd: workdir });
      const result = await gw.requestUnsandboxed(identity, `rm -rf ${doomed}`, '测试', {
        cwd: workdir,
      });
      expect(result.exitCode).toBe(0);
      expect(existsSync(doomed)).toBe(false);

      botHome.ensure(otherBotId);
      const otherHome = botHomePath(paths, otherBotId);
      const keep = path.join(otherHome, 'keep');
      mkdirSync(keep, { recursive: true });
      await expect(
        gw.requestUnsandboxed(identity, `rm -rf ${keep}`, '测试', { cwd: workdir }),
      ).rejects.toMatchObject({ code: 'COMMAND_GUARD_BLOCKED' });
      expect(existsSync(keep)).toBe(true);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'does not exempt a home replaced by a symlink (D155 shape check)',
    async () => {
      botHome.ensure(botId);
      const wiki = path.join(paths.home, 'bots', botId, 'wiki');
      mkdirSync(wiki, { recursive: true });
      writeFileSync(path.join(wiki, 'x'), 'keep');
      rmSync(home(), { recursive: true, force: true });
      symlinkSync(wiki, home());
      botHomeTrust = true;
      autoApprovedKinds.add('unsandboxed');
      const gw = makeGateway(true, undefined, confirmPlatform);
      const identity = addTask('run_symlink_guard', { taskCwd: home() });
      await expect(
        gw.requestUnsandboxed(identity, `rm -rf ${path.join(home(), 'x')}`, '测试', {
          cwd: home(),
        }),
      ).rejects.toMatchObject({ code: 'COMMAND_GUARD_BLOCKED' });
      expect(existsSync(path.join(wiki, 'x'))).toBe(true);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'runs the static guard on the allowlist fast path (D155)',
    async () => {
      botHome.ensure(botId);
      allowlisted = true;
      const gw = makeGateway(true, undefined, confirmPlatform);
      const identity = addTask('run_allowlist_guard', { taskCwd: home() });
      await expect(
        gw.exec(identity, {
          command: 'dd if=/dev/zero of=/dev/full bs=1 count=1',
          network: { mode: 'none', allowDomains: [] },
        }),
      ).rejects.toMatchObject({ code: 'CATASTROPHIC_COMMAND' });
      expect(auditRecords.find((record) => record.action === 'exec_blocked')?.detail).toMatchObject(
        {
          via: 'allowlist',
          category: 'catastrophic',
          guard: 'static',
        },
      );
      expect(auditRecords.some((record) => record.action === 'exec_confirm_allowlist')).toBe(false);
    },
  );
});
