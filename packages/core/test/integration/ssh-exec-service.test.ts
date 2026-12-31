import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type {
  Approval,
  PluginInstanceSummary,
  SshGrantSummary,
  SshHostTestOutput,
} from '@kepcup/shared';
import { SSH_MAX_JUMP_DEPTH, TOOL_OUTPUT_MAX_CHARS } from '@kepcup/shared';
import {
  buildPluginFixture,
  createTestStack,
  makeBot,
  openDirect,
  sendBatch,
  step,
  viaTask,
  waitFor,
  waitForRun,
  type TestStack,
} from '@kepcup/testkit';

import { sha256Hex } from '../../src/agent/effects/key.js';
import { estimateTokens } from '../../src/agent/tokens.js';
import type { RunIdentity } from '../../src/agent/types.js';
import { SSH_OPS_PLUGIN_ID } from '../../src/ssh/fence.js';
import {
  SshExecService,
  sshExecGrantHash,
  type SshExecServiceDeps,
} from '../../src/ssh/exec-service.js';
import type { SshGrantRow } from '../../src/ssh/grants.js';
import { sshRoutineGate } from '../../src/ssh/routine-gate.js';
import { rawMain } from '../support/raw-db.js';
import { startTestSshServer, type TestSshServer } from '../support/ssh-server.js';

/**
 * D152 Phase 3B 执行服务（65 号文档 §8 / §9 / §11 / §16.1-6/7/10/11）：
 * TestStack + 本地真实 ssh2 Server + 审批卡决定。覆盖：
 *
 * 1. 绑定 + trust + 批准 once → 执行 echo；审计无密钥；同命令第二次仍出卡（不去重）；
 * 2. `conversation` grant → 精确命令第二次不再出卡；换命令仍出卡；`bot` grant
 *    写 `conversation_id NULL` 并在另一个对话里命中；
 * 3. root / sudo / 破坏性命令：卡片只有 once，决策也不落 grant；
 * 4. 污点期：已有 grant 仍逐次卡（taint 先于 grant）；
 * 5. 决策后主机身份字段变更 → SSH_GRANT_INVALID；凭据 / label / tags 变更保留卡片；
 * 6. 命令含已知 secret / 私钥头 → SSH_SECRET_IN_COMMAND，不建卡；
 * 7. 网络策略 none → SSH_NETWORK_DISABLED；
 * 8. 未绑定 / 插件未生效 / 未验证 → SSH_HOST_FORBIDDEN / SSH_HOST_UNVERIFIED。
 */

const PASSWORD = 'test-password';
const KNOWN_SECRET = 'super-secret-value-123';

const root = mkdtempSync(path.join(tmpdir(), 'ssh-exec-service-'));

afterAll(async () => {
  for (const h of harnesses.splice(0)) {
    for (const server of h.servers.splice(0)) await server.close();
    await h.stack.cleanup();
  }
  rmSync(root, { recursive: true, force: true });
});

interface Harness {
  stack: TestStack;
  core: TestStack['core'];
  servers: TestSshServer[];
  botId: string;
  conversationId: string;
  /** First (trusted + bound) host. */
  hostId: string;
  identity: RunIdentity;
  service: SshExecService;
  /** Build a service over the same real deps with targeted overrides (race / budget cases). */
  makeService(overrides?: Partial<SshExecServiceDeps>): SshExecService;
  audits: Array<{ action: string; detail: Record<string, unknown> }>;
  grants(): Promise<SshGrantSummary[]>;
  setPluginEnabled(value: boolean): void;
  setNetworkPolicy(value: 'none' | 'allowlist' | 'open'): void;
  bind(hostId: string, botId?: string): void;
  unbind(hostId: string, botId?: string): void;
  addHost(options?: { username?: string; trust?: boolean }): Promise<string>;
  pendingApproval(): Promise<Approval>;
  approvalsOfKind(): Promise<Approval[]>;
  decide(
    approval: Approval,
    approve: boolean,
    duration?: 'once' | 'conversation' | 'bot',
  ): Promise<void>;
}

const harnesses: Harness[] = [];

let fixtureCounter = 0;

async function sshFixture(): Promise<{ path: string; sha256: string }> {
  const built = await buildPluginFixture({
    dir: path.join(root, `fx-${(fixtureCounter += 1)}`),
    manifest: {
      id: SSH_OPS_PLUGIN_ID,
      instances: ['ssh-host'],
      contributions: null,
    },
  });
  return { path: built.path, sha256: built.sha256 };
}

async function install(core: TestStack['core'], fixture: { path: string; sha256: string }) {
  return (await core.rpc.call('plugins.install', {
    source: { kind: 'file', path: fixture.path },
    sha256: fixture.sha256,
    userConfig: {},
  })) as { plugin: { id: string } };
}

async function hostIdOf(core: TestStack['core'], instanceId: string): Promise<string> {
  const { hosts } = (await core.rpc.call('ssh.hosts.list', undefined)) as {
    hosts: Array<{ id: string; instanceId: string | null }>;
  };
  const host = hosts.find((candidate) => candidate.instanceId === instanceId);
  if (host === undefined) throw new Error('host row not found for instance');
  return host.id;
}

async function trustPresentedKey(core: TestStack['core'], hostId: string): Promise<void> {
  const output = (await core.rpc.call('ssh.hosts.test', { hostId })) as SshHostTestOutput;
  const key = output.presentedKeys[0];
  if (key === undefined) throw new Error('no presented host key');
  await core.rpc.call('ssh.hosts.trustKey', {
    hostId,
    keyType: key.keyType,
    fingerprintSha256: key.fingerprintSha256,
  });
}

async function setup(): Promise<Harness> {
  const stack = await createTestStack({ sshOps: true });
  const core = stack.core;
  const services = core.services;
  const domain = services.domain!;
  await install(core, await sshFixture());

  const bot = await makeBot(core, '运维 Bot');
  const conversation = await openDirect(core, bot.id);
  // The real orchestrator (start.ts) resolves the effective plugin set from the bot
  // profile, so enabling the plugin makes ssh_* tools / <ssh_hosts> appear in runs.
  await core.rpc.call('plugins.setBotPlugins', {
    botId: bot.id,
    pluginIds: [SSH_OPS_PLUGIN_ID],
  });

  let pluginEnabled = true;
  let networkPolicy: 'none' | 'allowlist' | 'open' = 'open';
  const audits: Harness['audits'] = [];
  const serverList: TestSshServer[] = [];

  const bind = (hostId: string, botId: string = bot.id): void => {
    rawMain(services)
      .prepare(
        `insert into ssh_host_bots (host_id, bot_id, created_at) values (?, ?, ?)
         on conflict(host_id, bot_id) do nothing`,
      )
      .run(hostId, botId, services.clock.now());
  };
  const unbind = (hostId: string, botId: string = bot.id): void => {
    rawMain(services)
      .prepare('delete from ssh_host_bots where host_id = ? and bot_id = ?')
      .run(hostId, botId);
  };

  const newServer = async (): Promise<TestSshServer> => {
    // allowDirectTcpip lets a jump server tunnel the final host's connection
    // (Phase 5A chain cases); servers without a chain never receive such requests.
    const server = await startTestSshServer({ password: PASSWORD, allowDirectTcpip: true });
    serverList.push(server);
    return server;
  };

  const createHost = async (
    options: {
      username?: string;
      trust?: boolean;
    } = {},
  ): Promise<string> => {
    const server = await newServer();
    const { instance } = (await core.rpc.call('plugins.instances.create', {
      pluginId: SSH_OPS_PLUGIN_ID,
      kind: 'ssh-host',
      values: {
        label: `主机 ${(fixtureCounter += 1)}`,
        host: '127.0.0.1',
        port: server.port,
        username: options.username ?? 'tester',
        auth_method: 'password',
        password: PASSWORD,
      },
    })) as { instance: PluginInstanceSummary };
    const hostId = await hostIdOf(core, instance.id);
    if (options.trust !== false) await trustPresentedKey(core, hostId);
    bind(hostId);
    return hostId;
  };

  const baseDeps: SshExecServiceDeps = {
    hosts: services.sshHosts!,
    grants: services.sshHostGrants!,
    approvals: domain.approvals,
    broker: services.sshBroker!,
    routineGate: sshRoutineGate,
    secrets: domain.secrets,
    audit: {
      recordSystem: async (action, detail) => {
        audits.push({ action, detail });
      },
    },
    clock: services.clock,
    logger: services.logger,
    bots: domain.bots,
    sshPluginActive: async () => pluginEnabled,
    networkPolicyOf: async () => networkPolicy,
    taint: services.taint ?? undefined,
    permissionMode: domain.permissionMode,
  };
  const makeService = (overrides: Partial<SshExecServiceDeps> = {}): SshExecService =>
    new SshExecService({ ...baseDeps, ...overrides });
  const service = makeService();

  const hostId = await createHost();
  const identity: RunIdentity = {
    runId: 'run_ssh_exec',
    botId: bot.id,
    conversationId: conversation.id,
    loopType: 'task',
  };

  const approvalsOfKind = async (): Promise<Approval[]> =>
    (await domain.approvals.list(conversation.id)).filter((a) => a.kind === 'ssh_exec');

  const harness: Harness = {
    stack,
    core,
    servers: serverList,
    botId: bot.id,
    conversationId: conversation.id,
    hostId,
    identity,
    service,
    makeService,
    audits,
    grants: () => services.sshHostGrants!.list({ botId: bot.id }),
    setPluginEnabled: (value) => {
      pluginEnabled = value;
    },
    setNetworkPolicy: (value) => {
      networkPolicy = value;
    },
    bind,
    unbind,
    addHost: createHost,
    pendingApproval: async () =>
      waitFor(async () => (await approvalsOfKind()).find((a) => a.status === 'pending') ?? null, {
        label: 'pending ssh_exec approval',
        timeoutMs: 10_000,
      }),
    approvalsOfKind,
    decide: async (approval, approve, duration) => {
      await core.rpc.call('approvals.decide', {
        id: approval.id,
        approve,
        ...(duration !== undefined ? { duration } : {}),
      });
    },
  };
  harnesses.push(harness);
  return harness;
}

function execSsh(
  harness: Harness,
  input: {
    command: string;
    reason?: string;
    hostId?: string;
    timeoutMs?: number;
    cwd?: string;
  },
) {
  return harness.service.exec(harness.identity, {
    hostId: input.hostId ?? harness.hostId,
    command: input.command,
    reason: input.reason ?? '测试远程命令',
    ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
    ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
  });
}

describe('SshExecService: approval → execution', () => {
  it('approves once, executes a write command, audits without secrets, and still cards the same command again', async () => {
    const harness = await setup();
    const first = execSsh(harness, { command: CARDED_COMMAND });
    const approval = await harness.pendingApproval();
    expect(approval.kind).toBe('ssh_exec');
    expect(approval.autoApproved).toBe(false);
    expect(approval.payload).toMatchObject({
      hostId: harness.hostId,
      host: '127.0.0.1',
      username: 'tester',
      command: CARDED_COMMAND,
      commandSha256: sha256Hex(CARDED_COMMAND),
      reason: '测试远程命令',
      chain: [],
      durations: ['once', 'conversation', 'bot'],
    });
    expect(approval.payload).not.toHaveProperty('tainted');
    // The payload never carries credential material.
    expect(JSON.stringify(approval.payload)).not.toMatch(
      /private_key|password|passphrase|PRIVATE KEY/,
    );

    await harness.decide(approval, true, 'once');
    const result = await first;
    expect(result.stdout).toBe(CARDED_OUTPUT);
    expect(result.code).toBe(0);
    expect(result.signal).toBeNull();
    expect(result.approvedBy).toBe('user');
    expect(result.approvalId).toBe(approval.id);
    expect(result.grantId).toBeUndefined();
    expect(result.tainted).toBe(false);
    expect(harness.servers[0]!.execLog.map((entry) => entry.command)).toEqual([CARDED_COMMAND]);

    const execAudits = harness.audits.filter((entry) => entry.action === 'ssh_exec');
    expect(execAudits).toHaveLength(1);
    expect(execAudits[0]!.detail).toMatchObject({
      botId: harness.botId,
      hostId: harness.hostId,
      conversationId: harness.conversationId,
      runId: harness.identity.runId,
      command: CARDED_COMMAND,
      commandSha256: sha256Hex(CARDED_COMMAND),
      chainHostIds: [],
      exitCode: 0,
      signal: null,
      truncated: false,
      approvedBy: 'user',
      approvalId: approval.id,
      tainted: false,
    });
    expect(JSON.stringify(execAudits)).not.toContain(PASSWORD);

    // A once grant is not persisted: the same exact command cards again.
    expect(await harness.grants()).toEqual([]);
    const second = execSsh(harness, { command: CARDED_COMMAND });
    const again = await harness.pendingApproval();
    expect(again.id).not.toBe(approval.id);
    await harness.decide(again, true, 'once');
    expect((await second).stdout).toBe(CARDED_OUTPUT);
    expect(harness.servers[0]!.execLog).toHaveLength(2);
    expect(await harness.approvalsOfKind()).toHaveLength(2);
  });

  it('a conversation grant covers the exact command only; a different command cards again', async () => {
    const harness = await setup();
    const first = execSsh(harness, { command: CARDED_COMMAND });
    const approval = await harness.pendingApproval();
    await harness.decide(approval, true, 'conversation');
    await first;

    const grants = await harness.grants();
    expect(grants).toHaveLength(1);
    expect(grants[0]).toMatchObject({
      botId: harness.botId,
      hostId: harness.hostId,
      conversationId: harness.conversationId,
      verb: 'exec',
      actionPreview: CARDED_COMMAND,
    });

    // Same exact command: no card, executed through the grant.
    const second = await Promise.race([
      execSsh(harness, { command: CARDED_COMMAND }),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('a card appeared for a granted command')), 2_000),
      ),
    ]);
    expect(second.approvedBy).toBe('grant');
    expect(second.grantId).toBe(grants[0]!.id);
    expect(second.stdout).toBe(CARDED_OUTPUT);
    expect(await harness.approvalsOfKind()).toHaveLength(1);
    // Grant use is audited by the grants service; ours records the execution source.
    expect(
      harness.audits.filter((entry) => entry.action === 'ssh_exec').at(-1)?.detail,
    ).toMatchObject({ approvedBy: 'grant', grantId: grants[0]!.id });

    // A different command is a different action hash: it needs its own card.
    const third = execSsh(harness, { command: 'touch /tmp/ssh-exec-other' });
    const other = await harness.pendingApproval();
    expect(other.payload['command']).toBe('touch /tmp/ssh-exec-other');
    await harness.decide(other, true, 'once');
    expect((await third).stdout).toBe('ran:touch /tmp/ssh-exec-other\n');
    expect(await harness.grants()).toHaveLength(1);
  });

  it('a bot-level grant stores conversation_id NULL and applies in another conversation', async () => {
    const harness = await setup();
    const first = execSsh(harness, { command: 'touch /tmp/ssh-exec-everywhere' });
    const approval = await harness.pendingApproval();
    await harness.decide(approval, true, 'bot');
    await first;

    const botGrant = (await harness.grants()).find(
      (grant) => grant.actionPreview === 'touch /tmp/ssh-exec-everywhere',
    );
    expect(botGrant).toBeDefined();
    expect(botGrant!.conversationId).toBeNull();

    // The same exact command in another conversation rides the bot-scope grant.
    const otherConversation = await openDirect(harness.core, harness.botId);
    const otherIdentity: RunIdentity = {
      ...harness.identity,
      conversationId: otherConversation.id,
    };
    const second = await harness.service.exec(otherIdentity, {
      hostId: harness.hostId,
      command: 'touch /tmp/ssh-exec-everywhere',
      reason: '另一个对话里同一条命令',
    });
    expect(second.approvedBy).toBe('grant');
    expect(second.grantId).toBe(botGrant!.id);
    expect(second.stdout).toBe('ran:touch /tmp/ssh-exec-everywhere\n');
    // Only the one card was ever created (the second execution was granted).
    expect(await harness.approvalsOfKind()).toHaveLength(1);
  });
});

describe('SshExecService: routine gate never grants wider access', () => {
  it('root host: only once is offered and never persisted as a grant', async () => {
    const harness = await setup();
    const rootHostId = await harness.addHost({ username: 'root' });
    const running = execSsh(harness, { command: CARDED_COMMAND, hostId: rootHostId });
    const approval = await harness.pendingApproval();
    expect(approval.payload['durations']).toEqual(['once']);
    expect(approval.payload['username']).toBe('root');
    await harness.decide(approval, true, 'conversation');
    const result = await running;
    expect(result.approvedBy).toBe('user');
    expect(result.grantId).toBeUndefined();
    expect(await harness.grants()).toEqual([]);
  });

  it('sudo / destructive commands: only once is offered and the decision degrades to once', async () => {
    const harness = await setup();
    for (const command of ['sudo systemctl restart nginx', 'mkfs.ext4 /dev/sda1']) {
      const running = execSsh(harness, { command });
      const approval = await harness.pendingApproval();
      expect(approval.payload['durations'], command).toEqual(['once']);
      // The renderer could still ask for a wider duration: decide() must degrade it.
      await harness.decide(approval, true, 'conversation');
      const result = await running;
      expect(result.grantId).toBeUndefined();
      expect(approval.payload['command']).toBe(command);
    }
    expect(await harness.grants()).toEqual([]);
  });
});

describe('SshExecService: taint precedes grants', () => {
  it('while tainted an existing grant is ignored and the card is once-only', async () => {
    const harness = await setup();
    const services = harness.core.services;

    const first = execSsh(harness, { command: CARDED_COMMAND });
    const approval = await harness.pendingApproval();
    await harness.decide(approval, true, 'conversation');
    await first;
    expect(await harness.grants()).toHaveLength(1);

    await services.taint!.mark(harness.botId, harness.conversationId);

    const second = execSsh(harness, { command: CARDED_COMMAND });
    const taintedApproval = await harness.pendingApproval();
    expect(taintedApproval.payload['tainted']).toBe(true);
    expect(taintedApproval.payload['durations']).toEqual(['once']);
    expect(typeof taintedApproval.payload['taintedSince']).toBe('number');
    await harness.decide(taintedApproval, true, 'once');
    const result = await second;
    expect(result.approvedBy).toBe('user');
    expect(result.tainted).toBe(true);
    expect(
      harness.audits.filter((entry) => entry.action === 'ssh_exec').at(-1)?.detail,
    ).toMatchObject({ tainted: true, approvedBy: 'user' });
  });
});

describe('SshExecService: post-decision re-checks', () => {
  it('credential / label updates between the card and the decision keep the card executable', async () => {
    const harness = await setup();
    const running = execSsh(harness, { command: CARDED_COMMAND });
    const approval = await harness.pendingApproval();

    const instanceId = (
      rawMain(harness.core.services)
        .prepare('select instance_id from ssh_hosts where id = ?')
        .get(harness.hostId) as { instance_id: string | null }
    ).instance_id;
    expect(instanceId).not.toBeNull();
    // Same password value (a rewrite still bumps `updated_at`), plus a label edit.
    // Neither changes where the command runs, so the approved card stays valid.
    await harness.core.rpc.call('plugins.instances.update', {
      id: instanceId,
      values: { password: PASSWORD, label: '改名后的主机' },
    });
    expect(
      await harness.core.services.domain!.approvals.get(approval.id).then((row) => row?.status),
    ).toBe('pending');

    await harness.decide(approval, true, 'once');
    const result = await running;
    expect(result.stdout).toBe(CARDED_OUTPUT);
    expect(harness.servers[0]!.execLog.map((entry) => entry.command)).toEqual([CARDED_COMMAND]);
  });

  it('an identity change between the card and the decision refuses to execute (SSH_GRANT_INVALID)', async () => {
    const harness = await setup();
    const running = execSsh(harness, { command: CARDED_COMMAND });
    // Attach the rejection handler before the decision so the refused execution does
    // not surface as an unhandled rejection while the test awaits the RPC.
    const refusal = expect(running).rejects.toMatchObject({ code: 'SSH_GRANT_INVALID' });
    const approval = await harness.pendingApproval();

    // Simulate a host row changed behind the service's back (the real update path
    // also cancels the card; this isolates the post-decision identity re-check).
    rawMain(harness.core.services)
      .prepare('update ssh_hosts set port = port + 1, updated_at = updated_at + 1 where id = ?')
      .run(harness.hostId);

    await harness.decide(approval, true, 'once');
    await refusal;
    expect(harness.servers[0]!.execLog).toEqual([]);
  });
});

describe('SshExecService: pre-approval refusals', () => {
  it('secret material in the command never creates a card and never executes', async () => {
    const harness = await setup();
    await harness.core.services.domain!.secrets.setValue('test:ssh-exec-secret', KNOWN_SECRET);

    await expect(execSsh(harness, { command: `echo ${KNOWN_SECRET}` })).rejects.toMatchObject({
      code: 'SSH_SECRET_IN_COMMAND',
    });
    await expect(
      execSsh(harness, {
        command: 'echo -----BEGIN OPENSSH PRIVATE KEY-----',
        reason: '粘贴私钥',
      }),
    ).rejects.toMatchObject({ code: 'SSH_SECRET_IN_COMMAND' });
    // SSH2 (RFC 4716) private key headers use no space before PRIVATE.
    await expect(
      execSsh(harness, {
        command: 'echo -----BEGIN SSH2 PRIVATE KEY-----',
        reason: '粘贴私钥',
      }),
    ).rejects.toMatchObject({ code: 'SSH_SECRET_IN_COMMAND' });
    expect(await harness.approvalsOfKind()).toEqual([]);
    expect(harness.servers[0]!.execLog).toEqual([]);
  });

  it('network policy none is refused (SSH_NETWORK_DISABLED) before any card', async () => {
    const harness = await setup();
    harness.setNetworkPolicy('none');
    await expect(execSsh(harness, { command: CARDED_COMMAND })).rejects.toMatchObject({
      code: 'SSH_NETWORK_DISABLED',
    });
    expect(await harness.approvalsOfKind()).toEqual([]);
  });

  it('unbound host / disabled plugin / unverified host are refused before any card', async () => {
    const harness = await setup();

    harness.setPluginEnabled(false);
    await expect(execSsh(harness, { command: CARDED_COMMAND })).rejects.toMatchObject({
      code: 'SSH_HOST_FORBIDDEN',
    });
    harness.setPluginEnabled(true);

    harness.unbind(harness.hostId);
    await expect(execSsh(harness, { command: CARDED_COMMAND })).rejects.toMatchObject({
      code: 'SSH_HOST_FORBIDDEN',
    });
    harness.bind(harness.hostId);

    const unverified = await harness.addHost({ username: 'deploy', trust: false });
    await expect(
      execSsh(harness, { command: CARDED_COMMAND, hostId: unverified }),
    ).rejects.toMatchObject({ code: 'SSH_HOST_UNVERIFIED' });

    // Unknown host ids are a stable code too (never a thrown DB error).
    await expect(
      execSsh(harness, { command: CARDED_COMMAND, hostId: 'ssh_does_not_exist' }),
    ).rejects.toMatchObject({ code: 'SSH_HOST_UNKNOWN' });

    expect(await harness.approvalsOfKind()).toEqual([]);
    expect(harness.servers.every((server) => server.execLog.length === 0)).toBe(true);
  });
});

describe('SshExecService: output streaming (D152 Phase 5C)', () => {
  it('redacts every streamed chunk before the callback and keeps the final result unchanged', async () => {
    const harness = await setup();
    // `stderr-exit-7` emits "boom\n". Registering "boom" as a known secret lets us
    // prove the activity-line chunks are redacted *before* they leave the service.
    await harness.core.services.domain!.secrets.setValue('test:ssh-stream-secret', 'boom');

    const chunks: string[] = [];
    const running = harness.service.exec(
      harness.identity,
      { hostId: harness.hostId, command: 'stderr-exit-7', reason: '流式输出测试' },
      { onOutput: (chunk) => chunks.push(chunk) },
    );
    const approval = await harness.pendingApproval();
    await harness.decide(approval, true, 'once');
    const result = await running;

    const streamed = chunks.join('');
    expect(streamed.length).toBeGreaterThan(0);
    expect(streamed).toContain('[REDACTED]');
    expect(streamed).not.toContain('boom');
    // Collected / truncation semantics are untouched: the final result is redacted
    // and carries the real exit code.
    expect(result.stderr).toBe('[REDACTED]\n');
    expect(result.code).toBe(7);
    expect(result.truncated).toBe(false);
    expect(harness.servers[0]!.execLog.map((entry) => entry.command)).toEqual(['stderr-exit-7']);
  });

  it('a throwing progress consumer never breaks execution', async () => {
    const harness = await setup();
    const running = harness.service.exec(
      harness.identity,
      {
        hostId: harness.hostId,
        command: 'touch /tmp/ssh-exec-tolerant',
        reason: '流式回调异常测试',
      },
      {
        onOutput: () => {
          throw new Error('activity line failed');
        },
      },
    );
    const approval = await harness.pendingApproval();
    await harness.decide(approval, true, 'once');
    await expect(running).resolves.toMatchObject({
      stdout: 'ran:touch /tmp/ssh-exec-tolerant\n',
      code: 0,
    });
  });
});

describe('orchestrator wiring', () => {
  it('start.ts assembles sshExec; a read-only task mounts ssh_hosts and gets <ssh_hosts>', async () => {
    const harness = await setup();
    expect(harness.core.services.sshExec).not.toBeNull();
    const { core, llm } = harness.stack;

    llm.script(
      'mock-main',
      viaTask({
        writes: false,
        taskSteps: [step().replyToolCall('ssh_hosts', {}), step().replyText('主机清单看过了')],
        relay: 'RELAY-SSH-HOSTS',
      }),
    );
    await sendBatch(core, harness.conversationId, ['看看有哪些 SSH 主机']);
    const task = await waitForRun(core, harness.conversationId, 'completed', {
      loopType: 'task',
      timeoutMs: 60_000,
    });

    const { steps } = (await core.rpc.call('runs.steps', { runId: task.id })) as {
      steps: Array<{ type: string; payload: Record<string, unknown> }>;
    };
    const toolResult = steps.find(
      (entry) => entry.type === 'tool_result' && entry.payload['toolName'] === 'ssh_hosts',
    );
    expect(toolResult).toBeDefined();
    expect(String(toolResult!.payload['content'])).toContain(harness.hostId);
    expect(String(toolResult!.payload['content'])).toContain('<untrusted>');

    const taskRequests = llm
      .requestsFor('mock-main')
      .filter((request) => JSON.stringify(request.body.messages ?? []).includes('<task_brief'));
    expect(taskRequests.length).toBeGreaterThan(0);
    const toolNames = (taskRequests[0]!.body.tools ?? []).map((tool) => {
      const entry = tool as { function?: { name?: string }; name?: string };
      return entry.function?.name ?? entry.name ?? '';
    });
    // Read-only task: ssh_hosts only, never ssh_exec.
    expect(toolNames).toContain('ssh_hosts');
    expect(toolNames).not.toContain('ssh_exec');
    expect(JSON.stringify(taskRequests[0]!.body.messages)).toContain('<ssh_hosts>');
    expect(JSON.stringify(taskRequests[0]!.body.messages)).toContain(harness.hostId);
  });
});

describe('SshExecService: grant lifecycle', () => {
  it('a revoked grant no longer authorizes: the same command cards again and a denial does not execute', async () => {
    const harness = await setup();
    const first = execSsh(harness, { command: CARDED_COMMAND });
    const approval = await harness.pendingApproval();
    await harness.decide(approval, true, 'conversation');
    await first;
    const grant = (await harness.grants())[0]!;
    expect(grant).toBeDefined();

    await harness.core.services.sshHostGrants!.revoke(grant.id);
    const execCount = harness.servers[0]!.execLog.length;

    // Revoked grant is ignored: the command needs a new card.
    const second = execSsh(harness, { command: CARDED_COMMAND });
    const refusal = expect(second).rejects.toMatchObject({ code: 'APPROVAL_DENIED' });
    const again = await harness.pendingApproval();
    expect(again.id).not.toBe(approval.id);
    await harness.decide(again, false);
    await refusal;
    expect(harness.servers[0]!.execLog).toHaveLength(execCount);
  });

  it('an expired grant is ignored: the same command cards again', async () => {
    const harness = await setup();
    const first = execSsh(harness, { command: CARDED_COMMAND });
    const approval = await harness.pendingApproval();
    await harness.decide(approval, true, 'conversation');
    await first;
    const grant = (await harness.grants())[0]!;
    rawMain(harness.core.services)
      .prepare('update ssh_host_grants set expires_at = ? where id = ?')
      .run(1, grant.id);

    const execCount = harness.servers[0]!.execLog.length;
    const second = execSsh(harness, { command: CARDED_COMMAND });
    const refusal = expect(second).rejects.toMatchObject({ code: 'APPROVAL_DENIED' });
    const again = await harness.pendingApproval();
    expect(again.id).not.toBe(approval.id);
    await harness.decide(again, false);
    await refusal;
    expect(harness.servers[0]!.execLog).toHaveLength(execCount);
  });

  it('noteUsed returning false (revoked / expired between lookup and use) refuses to execute', async () => {
    const harness = await setup();
    const realGrants = harness.core.services.sshHostGrants!;
    const fakeGrant: SshGrantRow = {
      id: 'sshg_race',
      botId: harness.botId,
      hostId: harness.hostId,
      conversationId: harness.conversationId,
      verb: 'exec',
      actionPreview: CARDED_COMMAND,
      createdAt: 1,
      expiresAt: Number.MAX_SAFE_INTEGER,
      lastUsedAt: null,
      revokedAt: null,
      actionHash: 'irrelevant-for-this-race',
      approvalId: null,
    };
    let noted = false;
    const service = harness.makeService({
      grants: {
        find: async () => fakeGrant,
        noteUsed: async () => {
          noted = true;
          return false;
        },
        create: realGrants.create.bind(realGrants),
      },
    });

    await expect(
      service.exec(harness.identity, {
        hostId: harness.hostId,
        command: CARDED_COMMAND,
        reason: '撤销竞态',
      }),
    ).rejects.toMatchObject({ code: 'SSH_GRANT_INVALID' });
    expect(noted).toBe(true);
    expect(harness.servers[0]!.execLog).toEqual([]);
    expect(await harness.approvalsOfKind()).toEqual([]);
  });
});

describe('SshExecService: grant binds cwd', () => {
  it('normalizes harmless cwd spelling in the action hash', () => {
    expect(sshExecGrantHash('echo hi', '/tmp/')).toBe(sshExecGrantHash('echo hi', '/tmp'));
    expect(sshExecGrantHash('echo hi', '/tmp//x')).toBe(sshExecGrantHash('echo hi', '/tmp/x'));
    expect(sshExecGrantHash('echo hi', undefined)).toBe(sshExecGrantHash('echo hi', ''));
    expect(sshExecGrantHash('echo hi', '/tmp')).not.toBe(sshExecGrantHash('echo hi', '/var'));
    expect(sshExecGrantHash('echo hi', undefined)).not.toBe(
      sshExecGrantHash('echo  hi', undefined),
    );
  });

  it('the same command in a different cwd is a different authorization', async () => {
    const harness = await setup();
    const first = harness.service.exec(harness.identity, {
      hostId: harness.hostId,
      command: CARDED_COMMAND,
      reason: '校验目录绑定',
      cwd: '/tmp',
    });
    const approval = await harness.pendingApproval();
    expect(approval.payload['cwd']).toBe('/tmp');
    await harness.decide(approval, true, 'conversation');
    await first;

    // Same command + same cwd: grant hit.
    const same = await Promise.race([
      harness.service.exec(harness.identity, {
        hostId: harness.hostId,
        command: CARDED_COMMAND,
        reason: '同命令同目录',
        cwd: '/tmp',
      }),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('a card appeared for a cwd-matching grant')), 2_000),
      ),
    ]);
    expect(same.approvedBy).toBe('grant');
    expect(same.stdout).toBe(CARDED_OUTPUT);

    // Same command, different cwd: new card and a distinct grant / preview.
    const other = harness.service.exec(harness.identity, {
      hostId: harness.hostId,
      command: CARDED_COMMAND,
      reason: '同命令不同目录',
      cwd: '/var',
    });
    const card = await harness.pendingApproval();
    expect(card.payload['cwd']).toBe('/var');
    await harness.decide(card, true, 'conversation');
    expect((await other).approvedBy).toBe('user');

    const grants = await harness.grants();
    expect(grants).toHaveLength(2);
    const previews = grants.map((grant) => grant.actionPreview).sort();
    // The display string carries the cwd, so the list distinguishes both grants.
    expect(previews).toEqual([`${CARDED_COMMAND} (cwd: /tmp)`, `${CARDED_COMMAND} (cwd: /var)`]);
  });
});

describe('SshExecService: post-decision environment changes', () => {
  it('a network policy change to none refuses to execute', async () => {
    const harness = await setup();
    const running = execSsh(harness, { command: CARDED_COMMAND });
    // Attach the handler before deciding so the refusal is never unhandled.
    const refusal = expect(running).rejects.toMatchObject({ code: 'SSH_GRANT_INVALID' });
    const card = await harness.pendingApproval();
    harness.setNetworkPolicy('none');
    await harness.decide(card, true, 'once');
    await refusal;
    expect(harness.servers[0]!.execLog).toEqual([]);
  });

  it('a taint that appears while the card waits refuses to execute', async () => {
    const harness = await setup();
    const running = execSsh(harness, { command: CARDED_COMMAND });
    const refusal = expect(running).rejects.toMatchObject({ code: 'SSH_GRANT_INVALID' });
    const card = await harness.pendingApproval();
    await harness.core.services.taint!.mark(harness.botId, harness.conversationId);
    await harness.decide(card, true, 'once');
    await refusal;
    expect(harness.servers[0]!.execLog).toEqual([]);
  });
});

describe('SshExecService: bot and plugin lifecycle', () => {
  it('a soft-deleted bot is refused (SSH_HOST_FORBIDDEN)', async () => {
    const harness = await setup();
    await harness.core.services.domain!.bots.markDeleted(harness.botId);
    await expect(execSsh(harness, { command: CARDED_COMMAND })).rejects.toMatchObject({
      code: 'SSH_HOST_FORBIDDEN',
    });
    expect(await harness.approvalsOfKind()).toEqual([]);
    expect(harness.servers[0]!.execLog).toEqual([]);
  });

  it('a bot soft-deleted while the card waits refuses to execute (SSH_GRANT_INVALID)', async () => {
    const harness = await setup();
    const running = execSsh(harness, { command: CARDED_COMMAND });
    const refusal = expect(running).rejects.toMatchObject({ code: 'SSH_GRANT_INVALID' });
    const card = await harness.pendingApproval();
    await harness.core.services.domain!.bots.markDeleted(harness.botId);
    await harness.decide(card, true, 'once');
    await refusal;
    expect(harness.servers[0]!.execLog).toEqual([]);
  });

  it('a globally disabled plugin is refused by ssh_exec and registers no tools', async () => {
    const harness = await setup();
    const { core, llm } = harness.stack;
    await core.rpc.call('plugins.setEnabled', { id: SSH_OPS_PLUGIN_ID, enabled: false });

    // The real service (start.ts wiring) uses the installed+enabled gate.
    await expect(
      harness.core.services.sshExec!.exec(harness.identity, {
        hostId: harness.hostId,
        command: CARDED_COMMAND,
        reason: '插件已停用',
      }),
    ).rejects.toMatchObject({ code: 'SSH_HOST_FORBIDDEN' });

    // The orchestrator registers no ssh_* tools and injects no <ssh_hosts>.
    llm.script(
      'mock-main',
      viaTask({
        writes: false,
        taskSteps: [
          step()
            .expect((request) => {
              const tools = JSON.stringify(request.body.tools ?? []);
              const messages = JSON.stringify(request.body.messages ?? []);
              return !tools.includes('ssh_hosts') && !messages.includes('<ssh_hosts>');
            })
            .replyText('现在没有 SSH 工具'),
        ],
        relay: 'RELAY-NO-SSH',
      }),
    );
    await sendBatch(core, harness.conversationId, ['现在还有 SSH 工具吗']);
    await waitForRun(core, harness.conversationId, 'completed', {
      loopType: 'task',
      timeoutMs: 60_000,
    });
  });
});

describe('SshExecService: failure audit and output budget', () => {
  it('a broker failure is audited with the stable code and no output', async () => {
    const harness = await setup();
    // Closing the only server makes the connect fail fast (ECONNREFUSED).
    await harness.servers[0]!.close();
    harness.servers.splice(0, 1);

    const running = execSsh(harness, { command: CARDED_COMMAND });
    const refusal = expect(running).rejects.toMatchObject({ code: 'SSH_CONNECT_FAILED' });
    const card = await harness.pendingApproval();
    await harness.decide(card, true, 'once');
    await refusal;

    const failure = harness.audits.filter((entry) => entry.action === 'ssh_exec').at(-1)!;
    expect(failure.detail).toMatchObject({
      hostId: harness.hostId,
      errorCode: 'SSH_CONNECT_FAILED',
      approvedBy: 'user',
      approvalId: card.id,
      tainted: false,
      exitCode: null,
      signal: null,
      outputBytes: 0,
      truncated: false,
    });
    expect(JSON.stringify(failure)).not.toMatch(/stdout|stderr|ECONNREFUSED/);
  });

  it('stdout and stderr share one tool output budget', async () => {
    const harness = await setup();
    const bigStdout = 'a'.repeat(140_000);
    const bigStderr = 'b'.repeat(80_000);
    const service = harness.makeService({
      broker: {
        exec: async () => ({
          stdout: bigStdout,
          stderr: bigStderr,
          code: 0,
          signal: null,
          durationMs: 1,
          truncated: false,
        }),
      },
    });

    const running = service.exec(harness.identity, {
      hostId: harness.hostId,
      command: 'touch /tmp/ssh-exec-budget',
      reason: '输出预算',
    });
    const card = await harness.pendingApproval();
    await harness.decide(card, true, 'once');
    const result = await running;

    expect(result.truncated).toBe(true);
    expect(estimateTokens(result.stdout) + estimateTokens(result.stderr)).toBeLessThanOrEqual(
      TOOL_OUTPUT_MAX_CHARS,
    );
    expect(result.stdout.length).toBeLessThan(bigStdout.length);
    expect(result.stderr.length).toBeLessThan(bigStderr.length);
  });
});

describe('SshExecService: jump chains (D152 Phase 5A)', () => {
  it('puts the chain in the approval payload and audits chainHostIds', async () => {
    const harness = await setup();
    const jumpHostId = await harness.addHost();
    const jumpRow = await harness.core.services.sshHosts!.get(jumpHostId);
    if (jumpRow === null) throw new Error('jump row missing');
    await harness.core.services.sshHosts!.setJumps(harness.hostId, [jumpHostId]);

    const running = execSsh(harness, { command: 'touch /tmp/ssh-exec-chained' });
    const approval = await harness.pendingApproval();
    expect(approval.payload.chain).toEqual([
      {
        hostId: jumpHostId,
        label: jumpRow.label,
        host: jumpRow.host,
        port: jumpRow.port,
        username: jumpRow.username,
      },
    ]);
    await harness.decide(approval, true, 'once');
    const result = await running;
    expect(result.stdout).toBe('ran:touch /tmp/ssh-exec-chained\n');
    expect(harness.audits).toContainEqual(
      expect.objectContaining({
        action: 'ssh_exec',
        detail: expect.objectContaining({ chainHostIds: [jumpHostId] }),
      }),
    );
  });

  it('rejects an untrusted jump host before creating a card', async () => {
    const harness = await setup();
    const unverifiedJump = await harness.addHost({ trust: false });
    await harness.core.services.sshHosts!.setJumps(harness.hostId, [unverifiedJump]);

    await expect(execSsh(harness, { command: 'echo nope' })).rejects.toMatchObject({
      code: 'SSH_HOST_UNVERIFIED',
    });
    expect(await harness.approvalsOfKind()).toEqual([]);
  });

  it('fails with SSH_GRANT_INVALID when the chain changed while the card was pending', async () => {
    const harness = await setup();
    const jumpHostId = await harness.addHost();
    const extraJump = await harness.addHost();
    await harness.core.services.sshHosts!.setJumps(harness.hostId, [jumpHostId]);

    const running = execSsh(harness, { command: 'touch /tmp/ssh-exec-raced' }).then(
      () => null,
      (error: unknown) => error,
    );
    const approval = await harness.pendingApproval();
    // Simulate a chain mutation that bypassed setJumps (no card cancel): the
    // post-decision recheck still refuses to run on a different route.
    rawMain(harness.core.services)
      .prepare('insert into ssh_host_jumps (host_id, jump_host_id, position) values (?, ?, 1)')
      .run(harness.hostId, extraJump);
    await harness.decide(approval, true, 'once');

    expect(await running).toMatchObject({ code: 'SSH_GRANT_INVALID' });
    // The command never ran on the target server.
    const targetServer = harness.servers.find((server) =>
      server.execLog.some((entry) => entry.command === 'touch /tmp/ssh-exec-raced'),
    );
    expect(targetServer).toBeUndefined();
  });

  it('rejects a corrupted over-depth chain before creating a card', async () => {
    const harness = await setup();
    const jumpIds: string[] = [];
    for (let index = 0; index < SSH_MAX_JUMP_DEPTH + 1; index += 1) {
      jumpIds.push(await harness.addHost());
    }
    const insert = rawMain(harness.core.services).prepare(
      'insert into ssh_host_jumps (host_id, jump_host_id, position) values (?, ?, ?)',
    );
    for (const [position, jumpId] of jumpIds.entries()) {
      insert.run(harness.hostId, jumpId, position);
    }

    await expect(execSsh(harness, { command: 'echo too-deep' })).rejects.toMatchObject({
      code: 'SSH_JUMP_INVALID',
    });
    expect(await harness.approvalsOfKind()).toEqual([]);
  });
});

async function setPermissionMode(
  harness: Harness,
  mode: 'manual' | 'auto' | 'bypass',
): Promise<void> {
  await harness.core.services.domain!.permissionMode.set({
    conversationId: harness.conversationId,
    mode,
    ...(mode === 'manual' ? {} : { acknowledgeRisk: true as const }),
  });
}

/**
 * 非只读的通用测试命令：所有权限档（含 manual）都需审批；fake SSH server 对未知
 * 命令回 `ran:<command>`。原有的 `echo hello` 等只读命令在 manual 下已免卡，不能再
 * 用来触发审批卡。
 */
const CARDED_COMMAND = 'touch /tmp/ssh-exec-test';
const CARDED_OUTPUT = `ran:${CARDED_COMMAND}\n`;

const SCREENSHOT_READ_ONLY_COMMAND =
  `echo "=== share-page ==="; ls -la /www/wwwroot/shiyanpai/share-page; ` +
  `md5sum /www/wwwroot/shiyanpai/share-page/* 2>/dev/null; ` +
  `stat -c '%y %s %n' /www/wwwroot/shiyanpai/share-page/* 2>/dev/null; ` +
  `echo "=== admin-web ==="; ls -la /www/wwwroot/shiyanpai/admin-web | head -20; ` +
  `echo "count: $(find /www/wwwroot/shiyanpai/admin-web -type f | wc -l), size: $(du -sh /www/wwwroot/shiyanpai/admin-web | cut -f 1)"; ` +
  `md5sum /www/wwwroot/shiyanpai/admin-web/index.html 2>/dev/null; ` +
  `echo "=== api dir ==="; ls -la /www/wwwroot/shiyanpai/api; ls -la /www/wwwroot/shiyanpai/api/.well-known 2>/dev/null; ` +
  `echo "=== db dir ==="; ls -la /www/wwwroot/shiyanpai/db; ` +
  `echo "=== share-page zip ==="; stat -c '%y %s %n' /www/wwwroot/shiyanpai/share-page-deploy.zip; ` +
  `unzip -l /www/wwwroot/shiyanpai/share-page-deploy.zip 2>/dev/null | head -10; ` +
  `echo "=== which java & process check ==="; which java; java -version 2>&1 | head -2; ` +
  `ps -ef | grep -E 'wmshop|framework-' | grep -v grep | awk '{print $1, $2, $3, $8, $9, $10, $11}'`;

function withoutCard<T>(promise: Promise<T>, label: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`a card appeared: ${label}`)), 2_000),
    ),
  ]);
}

describe('SshExecService: read-only command grading', () => {
  it('manual mode: a pure read-only command runs without a card, no approval row and no grant', async () => {
    const harness = await setup();
    // 新建对话默认就是 manual；无需 setPermissionMode。
    const command = 'ls -la /tmp';
    const result = await withoutCard(execSsh(harness, { command }), 'read-only manual');
    expect(result.approvedBy).toBe('auto');
    expect(result.approvalId).toBeUndefined();
    expect(result.grantId).toBeUndefined();
    expect(result.tainted).toBe(false);
    expect(await harness.approvalsOfKind()).toEqual([]);
    expect(await harness.grants()).toEqual([]);
    expect(harness.servers.flatMap((server) => server.execLog.map((e) => e.command))).toContain(
      command,
    );
    const audit = harness.audits.filter((entry) => entry.action === 'ssh_exec').at(-1)!;
    expect(audit.detail).toMatchObject({
      approvedBy: 'auto',
      autoReadOnly: true,
      permissionMode: 'manual',
      tainted: false,
      commandSha256: sha256Hex(command),
    });
    expect(audit.detail).not.toHaveProperty('approvalId');
  });

  it('manual mode: write, destructive and ambiguous commands still require approval', async () => {
    const harness = await setup();
    for (const command of [
      'rm -rf /tmp/deploy',
      'touch /tmp/deploy-marker',
      'echo hi > /tmp/out.txt',
      'sh -c "ls"',
      'ls $DIR',
    ]) {
      const running = execSsh(harness, { command });
      const approval = await harness.pendingApproval();
      expect(approval.autoApproved, command).toBe(false);
      expect(approval.payload['command'], command).toBe(command);
      await harness.decide(approval, true, 'once');
      const result = await running;
      expect(result.approvedBy, command).toBe('user');
    }
    expect(await harness.grants()).toEqual([]);
  });

  it('manual mode: tainted conversation still cards a read-only command', async () => {
    const harness = await setup();
    await harness.core.services.taint!.mark(harness.botId, harness.conversationId);
    const running = execSsh(harness, { command: 'ls -la /tmp' });
    const approval = await harness.pendingApproval();
    expect(approval.payload['tainted']).toBe(true);
    expect(approval.autoApproved).toBe(false);
    await harness.decide(approval, true, 'once');
    const result = await running;
    expect(result.approvedBy).toBe('user');
    expect(result.tainted).toBe(true);
  });

  it('auto mode: a static read-only command runs without a card, no approval row and no grant', async () => {
    const harness = await setup();
    await setPermissionMode(harness, 'auto');
    const command =
      'ls -la /var/log; echo "count: $(find /var/log -type f | wc -l)" 2>/dev/null; java -version 2>&1 | head -2';
    const result = await withoutCard(execSsh(harness, { command }), 'read-only auto');
    expect(result.approvedBy).toBe('auto');
    expect(result.approvalId).toBeUndefined();
    expect(result.grantId).toBeUndefined();
    expect(result.tainted).toBe(false);
    expect(await harness.approvalsOfKind()).toEqual([]);
    expect(await harness.grants()).toEqual([]);
    expect(harness.servers.flatMap((server) => server.execLog.map((e) => e.command))).toContain(
      command,
    );
    const audit = harness.audits.filter((entry) => entry.action === 'ssh_exec').at(-1)!;
    expect(audit.detail).toMatchObject({
      approvedBy: 'auto',
      autoReadOnly: true,
      permissionMode: 'auto',
      tainted: false,
      commandSha256: sha256Hex(command),
    });
    expect(audit.detail).not.toHaveProperty('approvalId');
  });

  it('bypass mode: the screenshot-shaped read-only audit on a root host auto-runs', async () => {
    const harness = await setup();
    await setPermissionMode(harness, 'bypass');
    const rootHostId = await harness.addHost({ username: 'root' });
    const result = await withoutCard(
      execSsh(harness, { command: SCREENSHOT_READ_ONLY_COMMAND, hostId: rootHostId }),
      'screenshot read-only command',
    );
    expect(result.approvedBy).toBe('auto');
    expect(result.approvalId).toBeUndefined();
    expect(await harness.approvalsOfKind()).toEqual([]);
    expect(await harness.grants()).toEqual([]);
    const audit = harness.audits.filter((entry) => entry.action === 'ssh_exec').at(-1)!;
    expect(audit.detail).toMatchObject({
      approvedBy: 'auto',
      autoReadOnly: true,
      permissionMode: 'bypass',
    });
  });

  it('auto mode: write, destructive and ambiguous commands still require approval', async () => {
    const harness = await setup();
    await setPermissionMode(harness, 'auto');
    for (const command of [
      'rm -rf /tmp/deploy',
      'touch /tmp/deploy-marker',
      'echo hi > /tmp/out.txt',
      'systemctl restart nginx',
      'sh -c "ls"',
      'ls $DIR',
      'sort --o /tmp/out /tmp/a',
      'tail --f /tmp/log',
      'sort {-o/tmp/x,/tmp/a}',
    ]) {
      const running = execSsh(harness, { command });
      const approval = await harness.pendingApproval();
      expect(approval.autoApproved, `auto: ${command}`).toBe(false);
      expect(approval.payload['command']).toBe(command);
      await harness.decide(approval, true, 'once');
      const result = await running;
      expect(result.approvedBy, `auto: ${command}`).toBe('user');
    }
    expect(await harness.grants()).toEqual([]);
  });

  it('bypass mode: write, destructive and ambiguous commands auto-run without a card (built-in judgment)', async () => {
    const harness = await setup();
    await setPermissionMode(harness, 'bypass');
    for (const command of [
      'rm -rf /tmp/deploy',
      'touch /tmp/deploy-marker',
      'echo hi > /tmp/out.txt',
      'systemctl restart nginx',
      'sh -c "ls"',
      'ls $DIR',
      'sort --o /tmp/out /tmp/a',
      'tail --f /tmp/log',
      'sort {-o/tmp/x,/tmp/a}',
    ]) {
      const result = await withoutCard(execSsh(harness, { command }), `bypass: ${command}`);
      expect(result.code, command).toBe(0);
      expect(result.approvedBy, command).toBe('bypass');
      expect(result.tainted).toBe(false);
      const approval = (await harness.approvalsOfKind()).at(-1)!;
      expect(approval.autoApproved, command).toBe(true);
      expect(approval.status, command).toBe('approved');
      expect(approval.decision, command).toMatchObject({ via: 'bypass' });
      expect(approval.decision?.duration, command).toBeUndefined();
    }
    // Bypass auto-approval is once-only: no gate / no grants are left behind.
    expect(await harness.grants()).toEqual([]);
    const audit = harness.audits
      .filter((entry) => entry.action === 'ssh_exec' && entry.detail['approvedBy'] === 'bypass')
      .at(-1)!;
    expect(audit.detail).toMatchObject({ approvedBy: 'bypass', tainted: false });
  });

  it('bypass mode: catastrophic commands are refused by the hard guard without a card', async () => {
    const harness = await setup();
    await setPermissionMode(harness, 'bypass');
    await expect(
      withoutCard(execSsh(harness, { command: 'rm -rf /' }), 'bypass catastrophic'),
    ).rejects.toMatchObject({ code: 'CATASTROPHIC_COMMAND' });
    expect(await harness.approvalsOfKind()).toEqual([]);
    expect(harness.servers.flatMap((server) => server.execLog.map((e) => e.command))).not.toContain(
      'rm -rf /',
    );
  });

  it('bypass mode: a tainted conversation auto-approves write commands (blacklist mode, no card)', async () => {
    const harness = await setup();
    await setPermissionMode(harness, 'bypass');
    await harness.core.services.taint!.mark(harness.botId, harness.conversationId);
    const result = await execSsh(harness, { command: CARDED_COMMAND });
    expect(result.approvedBy).toBe('bypass');
    expect(result.tainted).toBe(true);
    const rows = await harness.approvalsOfKind();
    expect(rows.filter((a) => a.status === 'pending')).toEqual([]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      status: 'approved',
      autoApproved: true,
      decision: { via: 'bypass' },
    });
  });

  it('tainted conversation: bypass auto-approves read-only commands too (no card)', async () => {
    const harness = await setup();
    await setPermissionMode(harness, 'bypass');
    await harness.core.services.taint!.mark(harness.botId, harness.conversationId);
    const result = await execSsh(harness, { command: 'ls -la /tmp' });
    expect(result.approvedBy).toBe('bypass');
    expect(result.tainted).toBe(true);
    const rows = await harness.approvalsOfKind();
    expect(rows.filter((a) => a.status === 'pending')).toEqual([]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      status: 'approved',
      autoApproved: true,
      decision: { via: 'bypass' },
    });
  });

  it('permissionMode lookup failure: read-only still auto-runs with audit manual; write still cards', async () => {
    const harness = await setup();
    const service = harness.makeService({
      permissionMode: {
        effective: async () => {
          throw new Error('mode store unavailable');
        },
      },
    });
    const command = 'ls -la /tmp';
    const result = await withoutCard(
      service.exec(harness.identity, {
        hostId: harness.hostId,
        command,
        reason: '权限档读取失败',
      }),
      'read-only lookup failure',
    );
    expect(result.approvedBy).toBe('auto');
    expect(result.approvalId).toBeUndefined();
    expect(await harness.approvalsOfKind()).toEqual([]);
    const audit = harness.audits.filter((entry) => entry.action === 'ssh_exec').at(-1)!;
    expect(audit.detail).toMatchObject({
      approvedBy: 'auto',
      autoReadOnly: true,
      permissionMode: 'manual',
    });

    const running = service.exec(harness.identity, {
      hostId: harness.hostId,
      command: 'touch /tmp/lookup-failure-marker',
      reason: '权限档读取失败',
    });
    const approval = await harness.pendingApproval();
    await harness.decide(approval, true, 'once');
    expect((await running).approvedBy).toBe('user');
  });

  it('missing permissionMode dependency: read-only auto-runs with audit manual; write still cards', async () => {
    const harness = await setup();
    await setPermissionMode(harness, 'bypass');
    const service = harness.makeService({ permissionMode: undefined });
    const command = 'ls -la /tmp';
    const result = await withoutCard(
      service.exec(harness.identity, {
        hostId: harness.hostId,
        command,
        reason: '缺省权限级别',
      }),
      'read-only missing mode dep',
    );
    expect(result.approvedBy).toBe('auto');
    expect(result.approvalId).toBeUndefined();
    expect(await harness.approvalsOfKind()).toEqual([]);
    const audit = harness.audits.filter((entry) => entry.action === 'ssh_exec').at(-1)!;
    expect(audit.detail).toMatchObject({
      approvedBy: 'auto',
      autoReadOnly: true,
      permissionMode: 'manual',
    });

    // Bypass is decided in ApprovalsService (core permission mode), not from
    // SshExecService's audit-only permissionMode dep: the write still runs
    // without a card and reports approvedBy = bypass.
    const running = await withoutCard(
      service.exec(harness.identity, {
        hostId: harness.hostId,
        command: 'touch /tmp/missing-mode-marker',
        reason: '缺省权限级别',
      }),
      'bypass write (missing mode dep)',
    );
    expect(running.approvedBy).toBe('bypass');
    expect(await harness.approvalsOfKind()).toHaveLength(1);
  });
});

describe('SshExecService: decision-model approvals', () => {
  function decisionApproval(harness: Harness, via: 'decision' | undefined): Approval {
    return {
      id: 'apr_decision_fake',
      kind: 'ssh_exec',
      botId: harness.botId,
      conversationId: harness.conversationId,
      runId: harness.identity.runId,
      payload: {},
      status: 'approved',
      decision: via !== undefined ? { via } : null,
      autoApproved: true,
      messageId: null,
      createdAt: 0,
      decidedAt: 0,
    } as Approval;
  }

  it('accepts an auto-approval whose decision.via is decision and reports approvedBy decision', async () => {
    const harness = await setup();
    const service = harness.makeService({
      approvals: {
        request: async () => ({
          decision: 'approved' as const,
          approval: decisionApproval(harness, 'decision'),
        }),
      } as unknown as SshExecServiceDeps['approvals'],
    });
    const result = await service.exec(harness.identity, {
      hostId: harness.hostId,
      command: CARDED_COMMAND,
      reason: '决策模型判定无需弹卡',
    });
    expect(result.approvedBy).toBe('decision');
    expect(result.stdout).toBe(CARDED_OUTPUT);
    expect(result.approvalId).toBe('apr_decision_fake');
    expect(result.grantId).toBeUndefined();
    const audit = harness.audits.filter((entry) => entry.action === 'ssh_exec').at(-1)!;
    expect(audit.detail).toMatchObject({ approvedBy: 'decision', approvalId: 'apr_decision_fake' });
  });

  it('accepts a bypass auto-approval (decision.via = bypass) and reports approvedBy bypass', async () => {
    const harness = await setup();
    const service = harness.makeService({
      approvals: {
        request: async () => ({
          decision: 'approved' as const,
          approval: {
            id: 'apr_bypass_fake',
            kind: 'ssh_exec',
            botId: harness.botId,
            conversationId: harness.conversationId,
            runId: harness.identity.runId,
            payload: {},
            status: 'approved',
            decision: { via: 'bypass' },
            autoApproved: true,
            messageId: null,
            createdAt: 0,
            decidedAt: 0,
          },
        }),
      } as unknown as SshExecServiceDeps['approvals'],
    });
    const result = await service.exec(harness.identity, {
      hostId: harness.hostId,
      command: CARDED_COMMAND,
      reason: '完全控制档自动放行',
    });
    expect(result.approvedBy).toBe('bypass');
    expect(result.stdout).toBe(CARDED_OUTPUT);
    expect(result.grantId).toBeUndefined();
    const audit = harness.audits.filter((entry) => entry.action === 'ssh_exec').at(-1)!;
    expect(audit.detail).toMatchObject({ approvedBy: 'bypass', approvalId: 'apr_bypass_fake' });
  });

  it('still refuses an auto-approval without a recognised source marker (fail closed)', async () => {
    const harness = await setup();
    const service = harness.makeService({
      approvals: {
        request: async () => ({
          decision: 'approved' as const,
          approval: decisionApproval(harness, undefined),
        }),
      } as unknown as SshExecServiceDeps['approvals'],
    });
    await expect(
      service.exec(harness.identity, {
        hostId: harness.hostId,
        command: CARDED_COMMAND,
        reason: '不应执行的自动批准',
      }),
    ).rejects.toMatchObject({ code: 'SSH_GRANT_INVALID' });
    expect(harness.servers[0]!.execLog.map((entry) => entry.command)).not.toContain(CARDED_COMMAND);
  });
});
