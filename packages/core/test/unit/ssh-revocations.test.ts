import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type {
  Approval,
  PluginInstanceSummary,
  Run,
  SshGrantSummary,
  SshHostTestOutput,
} from '@kepcup/shared';
import {
  buildPluginFixture,
  createTestStack,
  makeBot,
  makeProject,
  openDirect,
  waitFor,
  type TestStack,
} from '@kepcup/testkit';

import { sha256Hex } from '../../src/agent/effects/key.js';
import { SshHostsService } from '../../src/domain/ssh-hosts.js';
import type { PermissionRevokedEvent } from '../../src/permissions/revocations.js';
import { SSH_OPS_PLUGIN_ID } from '../../src/ssh/fence.js';
import { rawMain } from '../support/raw-db.js';
import { openRealMainDb } from '../support/real-secrets.js';
import { startTestSshServer, type TestSshServer } from '../support/ssh-server.js';

/**
 * D152 Phase 4A 撤销链（65 号文档 §2.4-6 / §9.2 / §9.6 / §16.1-8）：
 *
 * 每条撤销路径都闭环——会话断开、该 (Bot, 主机) 的 grants 撤销、待决 ssh 审批取消、
 * 用过该主机的在途任务以 `ssh_revoked` 中断：
 * 1. 绑定移除（`ssh.botHosts.set`）；
 * 2. grant 撤销（`ssh.grants.revoke`）；
 * 3. 主机删除（`plugins.instances.delete`，含跳板引用拦截）；
 * 4. 主机身份字段变更（`plugins.instances.update`）；
 * 5. 插件停用（`plugins.setEnabled`）；
 * 6. Bot 软删（`bots.delete`）。
 *
 * 任务用真实行 + 一条 `ssh_exec` tool_call 步骤播种（不跑模型）；审批卡用合法的
 * ssh_exec payload 直接提交（不依赖真实执行）。会话用本地 ssh2 Server 建连后按
 * 连接计数 / 重新建连证明已断开。
 */

const PASSWORD = 'test-password';
const root = mkdtempSync(path.join(tmpdir(), 'ssh-revocations-'));

const stacks: TestStack[] = [];
const servers: TestSshServer[] = [];

afterAll(async () => {
  for (const server of servers.splice(0)) await server.close();
  for (const stack of stacks.splice(0)) await stack.cleanup();
  rmSync(root, { recursive: true, force: true });
});

let fixtureCounter = 0;

async function sshFixture(): Promise<{ path: string; sha256: string }> {
  const built = await buildPluginFixture({
    dir: path.join(root, `fx-${(fixtureCounter += 1)}`),
    manifest: { id: SSH_OPS_PLUGIN_ID, instances: ['ssh-host'], contributions: null },
  });
  return { path: built.path, sha256: built.sha256 };
}

async function install(core: TestStack['core']): Promise<void> {
  const fixture = await sshFixture();
  await core.rpc.call('plugins.install', {
    source: { kind: 'file', path: fixture.path },
    sha256: fixture.sha256,
    userConfig: {},
  });
}

function domain(core: TestStack['core']) {
  return core.services.domain!;
}

interface Harness {
  stack: TestStack;
  core: TestStack['core'];
  botId: string;
  otherBotId: string;
  conversationId: string;
  revoked: PermissionRevokedEvent[];
  interrupted: Array<{ count: number; reason: string; scope: string }>;
  createHost(label: string): Promise<string>;
  bind(botId: string, hostIds: string[]): Promise<void>;
  bound(botId: string): Promise<string[]>;
  grant(botId: string, hostId: string, command: string): Promise<SshGrantSummary | null>;
  grantRow(grantId: string): Promise<{ revokedAt: number | null } | null>;
  pendingApproval(hostId: string, conversationId?: string): Promise<Approval>;
  approvalsFor(hostId: string): Promise<Approval[]>;
  seedTask(
    botId: string,
    title: string,
    status?: Run['status'],
    conversationId?: string,
  ): Promise<Run>;
  useHost(taskId: string, hostId: string): Promise<void>;
  serverOf(hostId: string): TestSshServer;
}

async function setup(): Promise<Harness> {
  const stack = await createTestStack({ sshOps: true });
  stacks.push(stack);
  const core = stack.core;
  await install(core);
  const bot = await makeBot(core, '运维 Bot');
  const other = await makeBot(core, '旁观 Bot');
  const conv = await openDirect(core, bot.id);
  const revoked: PermissionRevokedEvent[] = [];
  domain(core).revocations.on((event) => {
    if (event.scope === 'ssh') revoked.push(event);
    return 0;
  });
  const interrupted: Harness['interrupted'] = [];
  core.onEvent('tasks.interrupted', (payload) => {
    interrupted.push(payload as { count: number; reason: string; scope: string });
  });
  const hosts = new Map<string, TestSshServer>();

  const harness: Harness = {
    stack,
    core,
    botId: bot.id,
    otherBotId: other.id,
    conversationId: conv.id,
    revoked,
    interrupted,
    async createHost(label: string): Promise<string> {
      const server = await startTestSshServer({ password: PASSWORD });
      servers.push(server);
      const { instance } = (await core.rpc.call('plugins.instances.create', {
        pluginId: SSH_OPS_PLUGIN_ID,
        kind: 'ssh-host',
        values: {
          label,
          host: '127.0.0.1',
          port: server.port,
          username: 'tester',
          auth_method: 'password',
          password: PASSWORD,
        },
      })) as { instance: PluginInstanceSummary };
      const { hosts: rows } = (await core.rpc.call('ssh.hosts.list', undefined)) as {
        hosts: Array<{ id: string; instanceId: string | null }>;
      };
      const row = rows.find((candidate) => candidate.instanceId === instance.id);
      if (row === undefined) throw new Error('host row not found for instance');
      const output = (await core.rpc.call('ssh.hosts.test', {
        hostId: row.id,
      })) as SshHostTestOutput;
      const key = output.presentedKeys[0];
      if (key === undefined) throw new Error('no presented host key');
      await core.rpc.call('ssh.hosts.trustKey', {
        hostId: row.id,
        keyType: key.keyType,
        fingerprintSha256: key.fingerprintSha256,
      });
      hosts.set(row.id, server);
      return row.id;
    },
    async bind(botId: string, hostIds: string[]): Promise<void> {
      await core.rpc.call('ssh.botHosts.set', { botId, hostIds });
    },
    async bound(botId: string): Promise<string[]> {
      return ((await core.rpc.call('ssh.botHosts.list', { botId })) as { hostIds: string[] })
        .hostIds;
    },
    async grant(botId: string, hostId: string, command: string): Promise<SshGrantSummary | null> {
      return (await core.services.sshHostGrants!.create({
        botId,
        hostId,
        verb: 'exec',
        actionHash: sha256Hex(`${command}\u0000`),
        actionPreview: command,
        approvalId: null,
      })) as SshGrantSummary;
    },
    async grantRow(grantId: string) {
      const grant = await core.services.sshHostGrants!.get(grantId);
      return grant === null ? null : { revokedAt: grant.revokedAt };
    },
    async pendingApproval(hostId: string, conversationId: string = conv.id): Promise<Approval> {
      const host = await core.services.sshHosts!.get(hostId);
      if (host === null) throw new Error('host missing');
      const command = `echo pending-${hostId}`;
      await domain(core).approvals.submitNonBlocking(
        {
          runId: 'run_ssh_card',
          botId: bot.id,
          conversationId,
          loopType: 'task',
        },
        'ssh_exec',
        {
          hostId,
          hostLabel: host.label,
          host: host.host,
          port: host.port,
          username: host.username,
          hostUpdatedAt: host.updatedAt,
          chain: [],
          command,
          commandSha256: sha256Hex(command),
          reason: '测试待决卡',
          durations: ['once'],
        },
        () => {},
      );
      return waitFor(
        async () =>
          (await domain(core).approvals.list(conversationId)).find(
            (approval) =>
              approval.status === 'pending' &&
              approval.kind === 'ssh_exec' &&
              approval.payload['hostId'] === hostId,
          ) ?? null,
        { label: `pending ssh approval for ${hostId}` },
      );
    },
    async approvalsFor(hostId: string) {
      const all = await domain(core).approvals.list(conv.id);
      return all.filter(
        (approval) =>
          (approval.kind === 'ssh_exec' || approval.kind === 'ssh_sftp') &&
          approval.payload['hostId'] === hostId,
      );
    },
    async seedTask(
      botId: string,
      title: string,
      status: Run['status'] = 'running',
      conversationId: string = conv.id,
    ): Promise<Run> {
      const { runs, messages } = domain(core);
      const task = await runs.create({
        botId,
        conversationId,
        loopType: 'task',
        triggerReason: null,
        triggerMessageIds: [],
        taskTitle: title,
        taskWrites: false,
        originRunId: 'run_turn_seed',
      });
      await messages.appendTaskEvent({
        conversationId,
        ownerBotId: botId,
        taskId: task.id,
        phase: 'brief',
        text: `${title} 的交代`,
        title,
        writes: false,
      });
      return await runs.update(task.id, { status });
    },
    async useHost(taskId: string, hostId: string, toolName = 'ssh_exec'): Promise<void> {
      await domain(core).runs.appendStep({
        runId: taskId,
        type: 'tool_call',
        payload: {
          toolCallId: `call_${taskId}`,
          toolName,
          args:
            toolName === 'ssh_exec'
              ? { host_id: hostId, command: 'echo hi', reason: '测试' }
              : { host_id: hostId, path: '/pub' },
        },
      });
    },
    serverOf(hostId: string): TestSshServer {
      const server = hosts.get(hostId);
      if (server === undefined) throw new Error(`no server for ${hostId}`);
      return server;
    },
  };
  return harness;
}

function taskErrorReason(task: Run): string | undefined {
  return (task as Run & { errorReason?: string | null }).errorReason ?? undefined;
}

/** Open a (bot, host) broker session through the real SSH server. */
async function connect(harness: Harness, botId: string, hostId: string): Promise<void> {
  await harness.core.services.sshBroker!.exec(botId, hostId, 'echo connected');
}

describe('D152 Phase 4A: binding removal', () => {
  it('revokes the pair’s grants, cancels its pending card, drops its session and interrupts only tasks that used the host', async () => {
    const harness = await setup();
    const { core } = harness;
    const hostA = await harness.createHost('主机 A');
    const hostB = await harness.createHost('主机 B');
    await harness.bind(harness.botId, [hostA, hostB]);
    await harness.bind(harness.otherBotId, [hostA]);

    const grantA = await harness.grant(harness.botId, hostA, 'echo a');
    const grantB = await harness.grant(harness.botId, hostB, 'echo b');
    const pendingA = await harness.pendingApproval(hostA);
    const pendingB = await harness.pendingApproval(hostB);

    const broker = core.services.sshBroker!;
    const serverA = harness.serverOf(hostA);
    const baselineA = serverA.connections;
    await connect(harness, harness.botId, hostA);
    await connect(harness, harness.otherBotId, hostA);
    await connect(harness, harness.botId, hostB);
    expect(serverA.connections).toBe(baselineA + 2);

    const taskA = await harness.seedTask(harness.botId, 'A 上的任务');
    await harness.useHost(taskA.id, hostA);
    const taskB = await harness.seedTask(harness.botId, 'B 上的任务');
    await harness.useHost(taskB.id, hostB);
    const taskUnrelated = await harness.seedTask(harness.botId, '没用 SSH 的任务');

    await harness.bind(harness.botId, [hostB]);

    // grants: only the removed pair is revoked.
    expect((await harness.grantRow(grantA!.id))!.revokedAt).not.toBeNull();
    expect((await harness.grantRow(grantB!.id))!.revokedAt).toBeNull();
    // pending cards: only the removed host's card is cancelled.
    expect((await domain(core).approvals.get(pendingA.id))!.status).toBe('cancelled');
    expect((await domain(core).approvals.get(pendingB.id))!.status).toBe('pending');
    // session: the other bot's session on the same host survives; the removed bot
    // must dial a NEW connection after re-binding.
    expect(broker.statusOf(hostA)).toBe('ready');
    expect((await broker.exec(harness.otherBotId, hostA, 'echo other')).stdout).toBe('other\n');
    expect(serverA.connections).toBe(baselineA + 2);
    await harness.bind(harness.botId, [hostA, hostB]);
    await connect(harness, harness.botId, hostA);
    expect(serverA.connections).toBe(baselineA + 3);

    // tasks: only the one that called ssh_exec on host A is interrupted.
    const interrupted = await domain(core).runs.getOrThrow(taskA.id);
    expect(interrupted.status).toBe('interrupted');
    expect(taskErrorReason(interrupted)).toBe('ssh_revoked');
    expect(interrupted.error).toBe('SSH 授权已撤销，任务已中断。请检查已完成的操作后再重试');
    expect((await domain(core).runs.getOrThrow(taskB.id)).status).toBe('running');
    expect((await domain(core).runs.getOrThrow(taskUnrelated.id)).status).toBe('running');

    const events = harness.revoked.filter((event) => event.reason === 'binding_removed');
    expect(events).toEqual([
      expect.objectContaining({
        scope: 'ssh',
        reason: 'binding_removed',
        botIds: [harness.botId],
        hostId: hostA,
      }),
    ]);
    // 4B review item 4: count > 0 → tasks.interrupted with the SSH reason / scope.
    expect(harness.interrupted).toEqual([{ count: 1, reason: 'ssh_revoked', scope: 'ssh' }]);

    // Idempotent: re-applying the same set interrupts nothing more.
    await harness.bind(harness.botId, [hostA, hostB]);
    expect(harness.revoked.filter((event) => event.reason === 'binding_removed')).toHaveLength(1);
    expect(harness.interrupted).toHaveLength(1);
  }, 60_000);

  it('host-scoped revocation also interrupts tasks that only used SFTP tools on that host', async () => {
    const harness = await setup();
    const { core } = harness;
    const host = await harness.createHost('SFTP 主机');
    await harness.bind(harness.botId, [host]);
    const sftpReadTask = await harness.seedTask(harness.botId, '只读 SFTP 的任务');
    await harness.useHost(sftpReadTask.id, host, 'ssh_sftp_read');
    const sftpListTask = await harness.seedTask(harness.botId, '只列目录的任务');
    await harness.useHost(sftpListTask.id, host, 'ssh_sftp_list');
    const unrelated = await harness.seedTask(harness.botId, '没用 SSH 的任务');

    await harness.bind(harness.botId, []);

    const readAfter = await domain(core).runs.getOrThrow(sftpReadTask.id);
    const listAfter = await domain(core).runs.getOrThrow(sftpListTask.id);
    expect(readAfter.status).toBe('interrupted');
    expect(taskErrorReason(readAfter)).toBe('ssh_revoked');
    expect(listAfter.status).toBe('interrupted');
    expect(taskErrorReason(listAfter)).toBe('ssh_revoked');
    expect((await domain(core).runs.getOrThrow(unrelated.id)).status).toBe('running');
  }, 60_000);
});

describe('D152 Phase 4A: grant revoke', () => {
  it('emits grant_revoked, cancels the (bot, host) pending card, drops the session and interrupts the task', async () => {
    const harness = await setup();
    const { core } = harness;
    const hostA = await harness.createHost('主机 A');
    const hostB = await harness.createHost('主机 B');
    await harness.bind(harness.botId, [hostA, hostB]);
    const grant = await harness.grant(harness.botId, hostA, 'df -h');
    await harness.pendingApproval(hostA);
    const pendingB = await harness.pendingApproval(hostB);
    await connect(harness, harness.botId, hostA);
    expect(core.services.sshBroker!.statusOf(hostA)).toBe('ready');

    const task = await harness.seedTask(harness.botId, '用 host A 的任务');
    await harness.useHost(task.id, hostA);

    await core.rpc.call('ssh.grants.revoke', { grantId: grant!.id });

    expect((await harness.grantRow(grant!.id))!.revokedAt).not.toBeNull();
    // The host's pending card is cancelled; another host's card is untouched.
    const pendingA = (await harness.approvalsFor(hostA)).find((a) => a.status !== 'pending');
    expect(pendingA?.status).toBe('cancelled');
    expect((await domain(core).approvals.get(pendingB.id))!.status).toBe('pending');
    expect(core.services.sshBroker!.statusOf(hostA)).toBe('disconnected');
    const interrupted = await domain(core).runs.getOrThrow(task.id);
    expect(interrupted.status).toBe('interrupted');
    expect(taskErrorReason(interrupted)).toBe('ssh_revoked');
    expect(harness.revoked).toContainEqual(
      expect.objectContaining({
        scope: 'ssh',
        reason: 'grant_revoked',
        botIds: [harness.botId],
        hostId: hostA,
        grantId: grant!.id,
      }),
    );
    expect(harness.interrupted).toContainEqual({
      count: 1,
      reason: 'ssh_revoked',
      scope: 'ssh',
    });
    // Repeat revoke is NOT_FOUND and emits nothing more.
    const before = harness.revoked.length;
    await expect(core.rpc.call('ssh.grants.revoke', { grantId: grant!.id })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    expect(harness.revoked).toHaveLength(before);
  }, 60_000);
});

describe('D152 Phase 4A: host deletion', () => {
  it('refuses a host referenced as a jump target, then tears down cards / grants / sessions / tasks', async () => {
    const harness = await setup();
    const { core } = harness;
    const hostA = await harness.createHost('主机 A');
    const hostB = await harness.createHost('主机 B');
    await harness.bind(harness.botId, [hostA, hostB]);
    const grant = await harness.grant(harness.botId, hostA, 'uptime');
    const pending = await harness.pendingApproval(hostA);
    await connect(harness, harness.botId, hostA);
    const task = await harness.seedTask(harness.botId, 'A 上的任务');
    await harness.useHost(task.id, hostA);

    const { hosts: rows } = (await core.rpc.call('ssh.hosts.list', undefined)) as {
      hosts: Array<{ id: string; instanceId: string | null }>;
    };
    const instanceA = rows.find((row) => row.id === hostA)?.instanceId;
    if (!instanceA) throw new Error('instance A missing');
    // P1 jump table exists; host B uses host A as its jump.
    rawMain(core.services)
      .prepare('insert into ssh_host_jumps (host_id, jump_host_id, position) values (?, ?, 0)')
      .run(hostB, hostA);
    await expect(
      core.rpc.call('plugins.instances.delete', { id: instanceA }),
    ).rejects.toMatchObject({ code: 'SSH_HOST_IN_USE_AS_JUMP' });
    // Nothing torn down by the refused delete.
    expect((await harness.grantRow(grant!.id))!.revokedAt).toBeNull();
    expect((await domain(core).approvals.get(pending.id))!.status).toBe('pending');

    expect(await core.services.sshHosts!.get(hostA)).not.toBeNull();
    rawMain(core.services).prepare('delete from ssh_host_jumps where jump_host_id = ?').run(hostA);
    await core.rpc.call('plugins.instances.delete', { id: instanceA });

    expect(await core.services.sshHosts!.get(hostA)).toBeNull();
    expect((await harness.grantRow(grant!.id))!.revokedAt).not.toBeNull();
    expect((await domain(core).approvals.get(pending.id))!.status).toBe('cancelled');
    expect(core.services.sshBroker!.statusOf(hostA)).toBe('disconnected');
    expect(await harness.bound(harness.botId)).toEqual([hostB]);
    const interrupted = await domain(core).runs.getOrThrow(task.id);
    expect(interrupted.status).toBe('interrupted');
    expect(taskErrorReason(interrupted)).toBe('ssh_revoked');
    expect(harness.revoked).toContainEqual(
      expect.objectContaining({
        reason: 'host_deleted',
        botIds: [harness.botId],
        hostId: hostA,
      }),
    );
    expect(harness.interrupted).toContainEqual({
      count: 1,
      reason: 'ssh_revoked',
      scope: 'ssh',
    });
  }, 60_000);
});

describe('D152 Phase 4A: host identity change', () => {
  it('clears trust, revokes grants, cancels cards, drops sessions and interrupts tasks; a credential-only edit does not revoke grants', async () => {
    const harness = await setup();
    const { core } = harness;
    const hostA = await harness.createHost('主机 A');
    await harness.bind(harness.botId, [hostA]);
    const { hosts: rows } = (await core.rpc.call('ssh.hosts.list', undefined)) as {
      hosts: Array<{ id: string; instanceId: string | null; verifiedAt: number | null }>;
    };
    const instanceA = rows.find((row) => row.id === hostA)?.instanceId;
    if (!instanceA) throw new Error('instance A missing');
    const grant = await harness.grant(harness.botId, hostA, 'id');
    await harness.pendingApproval(hostA);
    await connect(harness, harness.botId, hostA);
    const task = await harness.seedTask(harness.botId, 'A 上的任务');
    await harness.useHost(task.id, hostA);

    // Identity change (username).
    await core.rpc.call('plugins.instances.update', {
      id: instanceA,
      values: { username: 'other-user' },
    });
    const { hosts: afterIdentity } = (await core.rpc.call('ssh.hosts.list', undefined)) as {
      hosts: Array<{ id: string; verifiedAt: number | null }>;
    };
    expect(afterIdentity.find((row) => row.id === hostA)?.verifiedAt).toBeNull();
    expect((await harness.grantRow(grant!.id))!.revokedAt).not.toBeNull();
    expect((await domain(core).runs.getOrThrow(task.id)).status).toBe('interrupted');
    expect(harness.revoked).toContainEqual(
      expect.objectContaining({ reason: 'host_identity_changed', hostId: hostA }),
    );
    expect(harness.interrupted).toContainEqual({
      count: 1,
      reason: 'ssh_revoked',
      scope: 'ssh',
    });

    // Credential-only change: sessions drop, grants/cards stay (the command is the
    // same one the user approved). Re-trust first: the identity change above cleared
    // the pin, and the broker refuses unverified hosts.
    const probe = (await core.rpc.call('ssh.hosts.test', { hostId: hostA })) as SshHostTestOutput;
    const presented = probe.presentedKeys[0]!;
    await core.rpc.call('ssh.hosts.trustKey', {
      hostId: hostA,
      keyType: presented.keyType,
      fingerprintSha256: presented.fingerprintSha256,
    });
    const member = (await harness.bound(harness.botId))[0];
    expect(member).toBe(hostA);
    await harness.bind(harness.botId, [hostA]);
    const credentialGrant = await harness.grant(harness.botId, hostA, 'whoami');
    const credentialCard = await harness.pendingApproval(hostA);
    await connect(harness, harness.botId, hostA);
    const revokedBefore = harness.revoked.length;
    await core.rpc.call('plugins.instances.update', {
      id: instanceA,
      values: { password: 'new-password' },
    });
    expect((await harness.grantRow(credentialGrant!.id))!.revokedAt).toBeNull();
    expect((await domain(core).approvals.get(credentialCard.id))!.status).toBe('pending');
    expect(harness.revoked).toHaveLength(revokedBefore);
    // Credential-only: no interruption count was published either.
    expect(harness.interrupted).toHaveLength(1);
    expect(core.services.sshBroker!.statusOf(hostA)).toBe('disconnected');
  }, 60_000);
});

describe('D152 Phase 4A: plugin disabled', () => {
  it('revokes every host’s grants / cards / sessions and interrupts their tasks; hosts and bindings stay', async () => {
    const harness = await setup();
    const { core } = harness;
    const hostA = await harness.createHost('主机 A');
    const hostB = await harness.createHost('主机 B');
    await harness.bind(harness.botId, [hostA, hostB]);
    const grantA = await harness.grant(harness.botId, hostA, 'a');
    const grantB = await harness.grant(harness.botId, hostB, 'b');
    const pendingA = await harness.pendingApproval(hostA);
    const pendingB = await harness.pendingApproval(hostB);
    await connect(harness, harness.botId, hostA);
    await connect(harness, harness.botId, hostB);
    const taskA = await harness.seedTask(harness.botId, 'A 任务');
    await harness.useHost(taskA.id, hostA);
    const taskB = await harness.seedTask(harness.botId, 'B 任务');
    await harness.useHost(taskB.id, hostB);

    await core.rpc.call('plugins.setEnabled', { id: SSH_OPS_PLUGIN_ID, enabled: false });

    expect((await harness.grantRow(grantA!.id))!.revokedAt).not.toBeNull();
    expect((await harness.grantRow(grantB!.id))!.revokedAt).not.toBeNull();
    expect((await domain(core).approvals.get(pendingA.id))!.status).toBe('cancelled');
    expect((await domain(core).approvals.get(pendingB.id))!.status).toBe('cancelled');
    expect(core.services.sshBroker!.statusOf(hostA)).toBe('disconnected');
    expect(core.services.sshBroker!.statusOf(hostB)).toBe('disconnected');
    expect((await domain(core).runs.getOrThrow(taskA.id)).status).toBe('interrupted');
    expect((await domain(core).runs.getOrThrow(taskB.id)).status).toBe('interrupted');
    // Hosts and bindings survive a disable (it is reversible).
    expect(await core.services.sshHosts!.get(hostA)).not.toBeNull();
    expect(await harness.bound(harness.botId)).toEqual([hostA, hostB]);
    expect(
      harness.revoked.filter((event) => event.reason === 'plugin_disabled').map((e) => e.hostId),
    ).toEqual(expect.arrayContaining([hostA, hostB]));
    // One tasks.interrupted per host (each host's revocation interrupted its task).
    expect(harness.interrupted).toEqual([
      { count: 1, reason: 'ssh_revoked', scope: 'ssh' },
      { count: 1, reason: 'ssh_revoked', scope: 'ssh' },
    ]);

    // Uninstall reuses the same revoke-all hook BEFORE the instance teardown, then the
    // instance cascade soft-deletes the hosts. Nothing is revoked twice.
    await core.rpc.call('plugins.uninstall', { id: SSH_OPS_PLUGIN_ID });
    expect(await core.services.sshHosts!.get(hostA)).toBeNull();
    expect(await core.services.sshHosts!.get(hostB)).toBeNull();
    expect(await core.services.sshHosts!.listBindings(harness.botId)).toEqual([]);
  }, 60_000);
});

describe('D152 Phase 4A: bot soft delete', () => {
  it('removes the bot’s bindings, revokes its grants, cancels cards and drops sessions; hosts stay', async () => {
    const harness = await setup();
    const { core } = harness;
    const hostA = await harness.createHost('主机 A');
    const hostB = await harness.createHost('主机 B');
    await harness.bind(harness.botId, [hostA, hostB]);
    await harness.bind(harness.otherBotId, [hostA]);
    const grant = await harness.grant(harness.botId, hostA, 'cleanup');
    const pending = await harness.pendingApproval(hostA);
    await connect(harness, harness.botId, hostA);
    const serverA = harness.serverOf(hostA);
    const baseline = serverA.connections;

    await core.rpc.call('bots.delete', { id: harness.botId });

    // A deleted bot is refused by the RPC; the rows are what matters.
    expect(await core.services.sshHosts!.listBindings(harness.botId)).toEqual([]);
    expect((await harness.grantRow(grant!.id))!.revokedAt).not.toBeNull();
    expect((await domain(core).approvals.get(pending.id))!.status).toBe('cancelled');
    // The other bot's session on host A is untouched.
    expect((await core.services.sshBroker!.exec(harness.otherBotId, hostA, 'echo x')).stdout).toBe(
      'x\n',
    );
    expect(serverA.connections).toBe(baseline + 1);
    // Hosts stay live; bindings of the other bot stay.
    expect(await core.services.sshHosts!.get(hostA)).not.toBeNull();
    expect(await core.services.sshHosts!.get(hostB)).not.toBeNull();
    expect(await harness.bound(harness.otherBotId)).toEqual([hostA]);
    expect(harness.revoked).toContainEqual(
      expect.objectContaining({ reason: 'bot_deleted', botIds: [harness.botId] }),
    );
    // The bot's runs were aborted before the SSH cleanup, so nothing was interrupted
    // by the revocation itself (no tasks.interrupted toast).
    expect(harness.interrupted).toEqual([]);
  }, 60_000);
});

describe('D152 4B review: ssh-ops removed from one Bot', () => {
  it('plugins.setBotPlugins: revokes the bot’s SSH capability; re-enabling does not revive the grant and the same command cards again', async () => {
    const harness = await setup();
    const { core } = harness;
    await core.rpc.call('plugins.setBotPlugins', {
      botId: harness.botId,
      pluginIds: [SSH_OPS_PLUGIN_ID],
    });
    const host = await harness.createHost('主机 A');
    await harness.bind(harness.botId, [host]);
    const grant = await harness.grant(harness.botId, host, 'touch /tmp/ssh-exec-again');
    const card = await harness.pendingApproval(host);
    await connect(harness, harness.botId, host);
    const task = await harness.seedTask(harness.botId, 'A 上的任务');
    await harness.useHost(task.id, host);

    await core.rpc.call('plugins.setBotPlugins', { botId: harness.botId, pluginIds: [] });

    expect((await harness.grantRow(grant!.id))!.revokedAt).not.toBeNull();
    expect((await domain(core).approvals.get(card.id))!.status).toBe('cancelled');
    expect(core.services.sshBroker!.statusOf(host)).toBe('disconnected');
    const interrupted = await domain(core).runs.getOrThrow(task.id);
    expect(interrupted.status).toBe('interrupted');
    expect(taskErrorReason(interrupted)).toBe('ssh_revoked');
    expect(harness.revoked).toContainEqual(
      expect.objectContaining({
        scope: 'ssh',
        reason: 'plugin_disabled',
        botIds: [harness.botId],
        hostId: host,
      }),
    );
    expect(harness.interrupted).toEqual([{ count: 1, reason: 'ssh_revoked', scope: 'ssh' }]);
    // Bindings stay (re-enabling restores the wiring, not the command grant).
    expect(await harness.bound(harness.botId)).toEqual([host]);

    // Re-enable: the old grant must not come back; the same command asks again.
    await core.rpc.call('plugins.setBotPlugins', {
      botId: harness.botId,
      pluginIds: [SSH_OPS_PLUGIN_ID],
    });
    expect(await core.services.sshHostGrants!.list({ botId: harness.botId })).toEqual([]);
    const pendingExec = core.services.sshExec!.exec(
      {
        runId: 'run_recard',
        botId: harness.botId,
        conversationId: harness.conversationId,
        loopType: 'task',
      },
      { hostId: host, command: 'touch /tmp/ssh-exec-again', reason: '重新审批' },
    );
    // Attach the rejection handler before any await: the denial can settle while the
    // card wait / decide RPC is still in flight.
    const denial = expect(pendingExec).rejects.toMatchObject({ code: 'APPROVAL_DENIED' });
    const recard = await waitFor(
      async () =>
        (await domain(core).approvals.list(harness.conversationId)).find(
          (approval) =>
            approval.kind === 'ssh_exec' &&
            approval.status === 'pending' &&
            approval.payload['command'] === 'touch /tmp/ssh-exec-again',
        ) ?? null,
      { label: 'same command cards again after re-enable' },
    );
    expect(recard.id).not.toBe(card.id);
    await core.rpc.call('approvals.decide', { id: recard.id, approve: false });
    await denial;
  }, 60_000);

  it('bots.update without ssh-ops in plugin_ids is the same revocation entry', async () => {
    const harness = await setup();
    const { core } = harness;
    const bot = await core.services.domain!.bots.getOrThrow(harness.botId);
    await core.rpc.call('bots.update', {
      id: bot.id,
      profile: {
        ...bot.profile,
        runtime: { ...bot.profile.runtime, plugin_ids: [SSH_OPS_PLUGIN_ID] },
      },
    });
    const host = await harness.createHost('主机 A');
    await harness.bind(harness.botId, [host]);
    const grant = await harness.grant(harness.botId, host, 'uptime');
    const card = await harness.pendingApproval(host);
    await connect(harness, harness.botId, host);
    const task = await harness.seedTask(harness.botId, 'A 上的任务');
    await harness.useHost(task.id, host);

    const current = await core.services.domain!.bots.getOrThrow(harness.botId);
    await core.rpc.call('bots.update', {
      id: current.id,
      profile: {
        ...current.profile,
        runtime: { ...current.profile.runtime, plugin_ids: [] },
      },
    });

    expect((await harness.grantRow(grant!.id))!.revokedAt).not.toBeNull();
    expect((await domain(core).approvals.get(card.id))!.status).toBe('cancelled');
    expect(core.services.sshBroker!.statusOf(host)).toBe('disconnected');
    expect((await domain(core).runs.getOrThrow(task.id)).status).toBe('interrupted');
    expect(harness.revoked).toContainEqual(
      expect.objectContaining({ reason: 'plugin_disabled', botIds: [harness.botId] }),
    );
    expect(await core.services.domain!.bots.getOrThrow(harness.botId)).toMatchObject({
      profile: { runtime: { plugin_ids: [] } },
    });
  }, 60_000);
});

describe('D152 4B review: project overlay removal', () => {
  it('projects.plugins.set without ssh-ops revokes that conversation’s grants, cards and tasks only', async () => {
    const harness = await setup();
    const { core } = harness;
    const lead = await makeBot(core, '项目负责人');
    const project = await makeProject(core, '运维项目', [harness.botId, lead.id], {
      leadBotId: lead.id,
    });
    await core.rpc.call('projects.plugins.set', {
      conversationId: project.id,
      pluginIds: [SSH_OPS_PLUGIN_ID],
    });
    const host = await harness.createHost('主机 A');
    await harness.bind(harness.botId, [host]);
    const conversationGrant = await core.services.sshHostGrants!.create({
      botId: harness.botId,
      hostId: host,
      conversationId: project.id,
      verb: 'exec',
      actionHash: sha256Hex('display-name\u0000'),
      actionPreview: 'display-name',
      approvalId: null,
    });
    const botGrant = await harness.grant(harness.botId, host, 'bot-level');
    const card = await harness.pendingApproval(host, project.id);
    const projectTask = await harness.seedTask(
      harness.botId,
      '项目里的任务',
      'running',
      project.id,
    );
    await harness.useHost(projectTask.id, host);
    const directTask = await harness.seedTask(harness.botId, '私聊里的任务');
    await harness.useHost(directTask.id, host);
    // Same project conversation but never touched SSH: must not be interrupted.
    const projectUnrelated = await harness.seedTask(
      harness.botId,
      '项目里没用 SSH 的任务',
      'running',
      project.id,
    );
    // A P1 SFTP call counts as SSH too (toolName prefix, not just ssh_exec).
    const projectSftp = await harness.seedTask(
      harness.botId,
      '项目里的 SFTP 任务',
      'running',
      project.id,
    );
    await domain(core).runs.appendStep({
      runId: projectSftp.id,
      type: 'tool_call',
      payload: {
        toolCallId: `call_${projectSftp.id}`,
        toolName: 'ssh_sftp_read',
        args: { host_id: host, path: '/etc/hosts' },
      },
    });

    await core.rpc.call('projects.plugins.set', {
      conversationId: project.id,
      pluginIds: [],
    });

    expect((await harness.grantRow(conversationGrant.id))!.revokedAt).not.toBeNull();
    // Bot-scoped grants (usable in the Bot's direct chat) survive.
    expect((await harness.grantRow(botGrant!.id))!.revokedAt).toBeNull();
    expect((await domain(core).approvals.get(card.id))!.status).toBe('cancelled');
    expect((await domain(core).runs.getOrThrow(projectTask.id)).status).toBe('interrupted');
    expect((await domain(core).runs.getOrThrow(projectSftp.id)).status).toBe('interrupted');
    expect((await domain(core).runs.getOrThrow(projectUnrelated.id)).status).toBe('running');
    expect((await domain(core).runs.getOrThrow(directTask.id)).status).toBe('running');
    expect(harness.revoked).toContainEqual(
      expect.objectContaining({
        reason: 'plugin_disabled',
        conversationId: project.id,
        botIds: expect.arrayContaining([harness.botId]),
      }),
    );
    expect(harness.interrupted).toContainEqual({
      // ssh_exec task + ssh_sftp_read task; the unrelated project task was skipped.
      count: 2,
      reason: 'ssh_revoked',
      scope: 'ssh',
    });
  }, 60_000);

  it('projects.removeMember revokes that conversation’s SSH grants and pending cards too', async () => {
    const harness = await setup();
    const { core } = harness;
    const lead = await makeBot(core, '项目负责人');
    const project = await makeProject(core, '运维项目', [harness.botId, lead.id], {
      leadBotId: lead.id,
    });
    await core.rpc.call('projects.plugins.set', {
      conversationId: project.id,
      pluginIds: [SSH_OPS_PLUGIN_ID],
    });
    const host = await harness.createHost('主机 A');
    await harness.bind(harness.botId, [host]);
    const conversationGrant = await core.services.sshHostGrants!.create({
      botId: harness.botId,
      hostId: host,
      conversationId: project.id,
      verb: 'exec',
      actionHash: sha256Hex('echo project\u0000'),
      actionPreview: 'echo project',
      approvalId: null,
    });
    const botGrant = await harness.grant(harness.botId, host, 'bot-level');
    const card = await harness.pendingApproval(host, project.id);

    await core.rpc.call('projects.removeMember', {
      conversationId: project.id,
      botId: harness.botId,
    });

    expect((await harness.grantRow(conversationGrant.id))!.revokedAt).not.toBeNull();
    expect((await harness.grantRow(botGrant!.id))!.revokedAt).toBeNull();
    expect((await domain(core).approvals.get(card.id))!.status).toBe('cancelled');
    expect(harness.revoked).toContainEqual(
      expect.objectContaining({
        scope: 'ssh',
        reason: 'plugin_disabled',
        botIds: [harness.botId],
        conversationId: project.id,
      }),
    );
  }, 60_000);
});

describe('D152 4B review: revocation is best effort per step', () => {
  const HOSTS = ['ssh_b1', 'ssh_b2'] as const;
  const NOW = 1_000;

  function seed(env: ReturnType<typeof openRealMainDb>): void {
    for (const id of HOSTS) {
      env.db
        .prepare(
          `insert into ssh_hosts (id, label, host, port, username, auth_method, created_at, updated_at)
           values (?, ?, 'example.com', 22, 'deploy', 'private_key', ?, ?)`,
        )
        .run(id, id, NOW, NOW);
      env.db
        .prepare('insert into ssh_host_bots (host_id, bot_id, created_at) values (?, ?, ?)')
        .run(id, 'bot_x', NOW);
    }
  }

  it('revokeAllForPluginDisabled still runs every host’s remaining steps after a failure', async () => {
    const env = openRealMainDb();
    try {
      seed(env);
      const calls: string[] = [];
      const warnings: Array<{ context: Record<string, unknown>; message: string }> = [];
      const service = new SshHostsService({
        db: env.data,
        clock: env.clock,
        logger: { warn: (context, message) => warnings.push({ context, message }) },
        dropSessions: async (hostId) => {
          calls.push(`drop:${hostId}`);
          if (hostId === 'ssh_b1') throw new Error('drop failed');
        },
        revokeGrantsForHost: async (hostId) => {
          calls.push(`grants:${hostId}`);
          if (hostId === 'ssh_b1') throw new Error('grants failed');
          return 1;
        },
        cancelPendingSshForHost: async (hostId) => {
          calls.push(`cards:${hostId}`);
          if (hostId === 'ssh_b1') throw new Error('cards failed');
        },
        emitRevocation: async (event) => {
          calls.push(`emit:${event.hostId}`);
          if (event.hostId === 'ssh_b1') throw new Error('emit failed');
          return 1;
        },
      });

      await expect(service.revokeAllForPluginDisabled()).resolves.toBe(2);
      expect(calls).toEqual([
        'drop:ssh_b1',
        'grants:ssh_b1',
        'cards:ssh_b1',
        'emit:ssh_b1',
        'drop:ssh_b2',
        'grants:ssh_b2',
        'cards:ssh_b2',
        'emit:ssh_b2',
      ]);
      expect(warnings).toHaveLength(4);
      expect(warnings.every((entry) => entry.message.includes('continuing'))).toBe(true);
    } finally {
      env.dispose();
    }
  });

  it('revokeForBotCapability keeps going and counts only the delivered revocations', async () => {
    const env = openRealMainDb();
    try {
      seed(env);
      const calls: string[] = [];
      const warnings: Array<{ context: Record<string, unknown>; message: string }> = [];
      const service = new SshHostsService({
        db: env.data,
        clock: env.clock,
        logger: { warn: (context, message) => warnings.push({ context, message }) },
        dropSessions: async () => undefined,
        dropBotHostSession: async (botId, hostId) => {
          calls.push(`drop:${botId}:${hostId}`);
          if (hostId === 'ssh_b2') throw new Error('session failed');
        },
        cancelPendingSshForBot: async (botId) => {
          calls.push(`cards:${botId}`);
          throw new Error('cards failed');
        },
        revokeGrantsForBot: async (botId) => {
          calls.push(`grants:${botId}`);
          throw new Error('grants failed');
        },
        emitRevocation: async (event) => {
          calls.push(`emit:${event.botIds[0]}:${event.hostId}`);
          if (event.hostId === 'ssh_b1') throw new Error('emit failed');
          return 1;
        },
      });

      await expect(service.revokeForBotCapability('bot_x')).resolves.toBe(1);
      expect(calls).toEqual([
        'drop:bot_x:ssh_b1',
        'drop:bot_x:ssh_b2',
        'cards:bot_x',
        'grants:bot_x',
        'emit:bot_x:ssh_b1',
        'emit:bot_x:ssh_b2',
      ]);
      // session(b2), cards, grants, emit(b1) — four failures, none skipped the rest.
      expect(warnings).toHaveLength(4);
    } finally {
      env.dispose();
    }
  });
});
