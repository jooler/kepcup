import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import type {
  Approval,
  PluginInstanceSummary,
  SshGrantSummary,
  SshHostTestOutput,
} from '@kepcup/shared';
import { SSH_MAX_JUMP_DEPTH } from '@kepcup/shared';
import {
  buildPluginFixture,
  createTestStack,
  makeBot,
  openDirect,
  waitFor,
  type TestStack,
} from '@kepcup/testkit';

import { sha256Hex } from '../../src/agent/effects/key.js';
import type { PermissionRevokedEvent } from '../../src/permissions/revocations.js';
import { pluginInstanceSecretName } from '../../src/plugins/instances.js';
import { SSH_OPS_PLUGIN_ID } from '../../src/ssh/fence.js';
import { rawMain } from '../support/raw-db.js';
import { startTestSshServer, type TestSshServer } from '../support/ssh-server.js';

/**
 * D152 Phase 5A ProxyJump 库存语义（65 号文档 §4.2 / §7.3 / §9.6）：
 *
 * 1. `setJumps` / `listJumps` 往返：去重、保序、幂等、空数组清空；
 * 2. 校验：self / 未知跳板 / 深度 > 4 / A↔B 短环 / A→B→C→A 长环都 `SSH_JUMP_INVALID`；
 * 3. 被引用为主机时删除拦截 `SSH_HOST_IN_USE_AS_JUMP`（解除引用后可删）；
 * 4. 链变化：断会话、撤 grants、取消待决 ssh 卡、发 `host_identity_changed` 撤销事件，
 *    审计 `ssh_host_updated.changed = ['jumps']`。
 */

const PASSWORD = 'test-password';
const root = mkdtempSync(path.join(tmpdir(), 'ssh-jumps-'));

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

interface Host {
  hostId: string;
  instanceId: string;
  server: TestSshServer;
}

interface Harness {
  core: TestStack['core'];
  botId: string;
  conversationId: string;
  revoked: PermissionRevokedEvent[];
  createHost(label: string, options?: { trust?: boolean }): Promise<Host>;
  bind(hostIds: string[]): Promise<void>;
  grant(hostId: string, command: string): Promise<SshGrantSummary>;
  pendingCard(hostId: string): Promise<Approval>;
}

async function setup(): Promise<Harness> {
  const stack = await createTestStack({ sshOps: true });
  stacks.push(stack);
  const core = stack.core;
  const fixture = await sshFixture();
  await core.rpc.call('plugins.install', {
    source: { kind: 'file', path: fixture.path },
    sha256: fixture.sha256,
    userConfig: {},
  });
  const bot = await makeBot(core, '跳板 Bot');
  const conversation = await openDirect(core, bot.id);
  const revoked: PermissionRevokedEvent[] = [];
  core.services.domain!.revocations.on((event) => {
    if (event.scope === 'ssh') revoked.push(event);
    return 0;
  });

  const harness: Harness = {
    core,
    botId: bot.id,
    conversationId: conversation.id,
    revoked,
    async createHost(label, options = {}) {
      const server = await startTestSshServer({ password: PASSWORD, allowDirectTcpip: true });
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
      const { hosts } = (await core.rpc.call('ssh.hosts.list', undefined)) as {
        hosts: Array<{ id: string; instanceId: string | null }>;
      };
      const row = hosts.find((candidate) => candidate.instanceId === instance.id);
      if (row === undefined) throw new Error('host row not found for instance');
      if (options.trust !== false) {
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
      }
      return { hostId: row.id, instanceId: instance.id, server };
    },
    async bind(hostIds) {
      await core.rpc.call('ssh.botHosts.set', { botId: bot.id, hostIds });
    },
    async grant(hostId, command) {
      return await core.services.sshHostGrants!.create({
        botId: bot.id,
        hostId,
        verb: 'exec',
        actionHash: sha256Hex(`${command}\u0000`),
        actionPreview: command,
      });
    },
    async pendingCard(hostId) {
      const host = await core.services.sshHosts!.get(hostId);
      if (host === null) throw new Error('host missing');
      const command = `echo pending-${hostId}`;
      await core.services.domain!.approvals.submitNonBlocking(
        {
          runId: 'run_jump_card',
          botId: bot.id,
          conversationId: conversation.id,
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
          reason: '跳板链变更测试',
          durations: ['once'],
        },
        () => {},
      );
      return await waitFor(
        async () =>
          (await core.services.domain!.approvals.list(conversation.id)).find(
            (approval) =>
              approval.status === 'pending' &&
              approval.kind === 'ssh_exec' &&
              approval.payload['hostId'] === hostId,
          ) ?? null,
        { label: 'pending ssh card' },
      );
    },
  };
  return harness;
}

async function listJumps(core: TestStack['core'], hostId: string): Promise<string[]> {
  return ((await core.rpc.call('ssh.hosts.listJumps', { hostId })) as { hostIds: string[] })
    .hostIds;
}

describe('D152 Phase 5A: jump chain inventory', () => {
  it('setJumps / listJumps round-trips order, de-duplicates and clears with []', async () => {
    const harness = await setup();
    const { core } = harness;
    const a = await harness.createHost('主机 A');
    const b = await harness.createHost('主机 B');
    const c = await harness.createHost('主机 C');

    expect(await listJumps(core, a.hostId)).toEqual([]);
    // Duplicate ids collapse; first occurrence keeps its position.
    await core.rpc.call('ssh.hosts.setJumps', {
      hostId: a.hostId,
      jumpHostIds: [b.hostId, b.hostId],
    });
    expect(await listJumps(core, a.hostId)).toEqual([b.hostId]);
    await core.rpc.call('ssh.hosts.setJumps', {
      hostId: a.hostId,
      jumpHostIds: [c.hostId, b.hostId, c.hostId],
    });
    expect(await listJumps(core, a.hostId)).toEqual([c.hostId, b.hostId]);
    // Idempotent repeat keeps the same chain.
    await core.rpc.call('ssh.hosts.setJumps', {
      hostId: a.hostId,
      jumpHostIds: [c.hostId, b.hostId],
    });
    expect(await listJumps(core, a.hostId)).toEqual([c.hostId, b.hostId]);
    await core.rpc.call('ssh.hosts.setJumps', { hostId: a.hostId, jumpHostIds: [] });
    expect(await listJumps(core, a.hostId)).toEqual([]);
    // Unknown host ids answer SSH_HOST_UNKNOWN on both read and write.
    await expect(
      core.rpc.call('ssh.hosts.setJumps', { hostId: 'ssh_missing', jumpHostIds: [] }),
    ).rejects.toMatchObject({ code: 'SSH_HOST_UNKNOWN' });
    await expect(
      core.rpc.call('ssh.hosts.listJumps', { hostId: 'ssh_missing' }),
    ).rejects.toMatchObject({ code: 'SSH_HOST_UNKNOWN' });
  }, 60_000);

  it('rejects self references, unknown jumps, over-depth chains and cycles', async () => {
    const harness = await setup();
    const { core } = harness;
    const a = await harness.createHost('主机 A');
    const b = await harness.createHost('主机 B');
    const c = await harness.createHost('主机 C');
    const d = await harness.createHost('主机 D');
    const e = await harness.createHost('主机 E');
    const f = await harness.createHost('主机 F');

    await expect(
      core.rpc.call('ssh.hosts.setJumps', { hostId: a.hostId, jumpHostIds: [a.hostId] }),
    ).rejects.toMatchObject({ code: 'SSH_JUMP_INVALID' });
    await expect(
      core.rpc.call('ssh.hosts.setJumps', {
        hostId: a.hostId,
        jumpHostIds: ['ssh_missing_jump'],
      }),
    ).rejects.toMatchObject({ code: 'SSH_JUMP_INVALID' });

    // Exactly SSH_MAX_JUMP_DEPTH jump hosts (final host excluded) is allowed.
    const atLimit = [b.hostId, c.hostId, d.hostId, e.hostId];
    expect(atLimit).toHaveLength(SSH_MAX_JUMP_DEPTH);
    await core.rpc.call('ssh.hosts.setJumps', { hostId: a.hostId, jumpHostIds: atLimit });
    expect(await listJumps(core, a.hostId)).toEqual(atLimit);
    // The RPC schema caps the array; the service rejects the same call directly.
    await expect(
      core.rpc.call('ssh.hosts.setJumps', {
        hostId: a.hostId,
        jumpHostIds: [...atLimit, f.hostId],
      }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(
      core.services.sshHosts!.setJumps(a.hostId, [...atLimit, f.hostId]),
    ).rejects.toMatchObject({ code: 'SSH_JUMP_INVALID' });
    await core.rpc.call('ssh.hosts.setJumps', { hostId: a.hostId, jumpHostIds: [] });

    // A → B → A: writing B's chain pointing back at A is refused.
    await core.rpc.call('ssh.hosts.setJumps', { hostId: b.hostId, jumpHostIds: [a.hostId] });
    await expect(
      core.rpc.call('ssh.hosts.setJumps', { hostId: a.hostId, jumpHostIds: [b.hostId] }),
    ).rejects.toMatchObject({ code: 'SSH_JUMP_INVALID' });

    // Nested chains are forbidden in BOTH directions, so the long cycle
    // A → B → C → A cannot even be expressed: after B → C, C is a jump and may
    // not get its own [A]; and A may not choose B as a jump while B has [C].
    await core.rpc.call('ssh.hosts.setJumps', { hostId: b.hostId, jumpHostIds: [c.hostId] });
    await expect(
      core.rpc.call('ssh.hosts.setJumps', { hostId: c.hostId, jumpHostIds: [a.hostId] }),
    ).rejects.toMatchObject({ code: 'SSH_JUMP_INVALID' });
    await expect(
      core.rpc.call('ssh.hosts.setJumps', { hostId: a.hostId, jumpHostIds: [b.hostId] }),
    ).rejects.toMatchObject({ code: 'SSH_JUMP_INVALID' });
    // Nothing was written by the refused calls.
    expect(await listJumps(core, a.hostId)).toEqual([]);
    expect(await listJumps(core, b.hostId)).toEqual([c.hostId]);
    expect(await listJumps(core, c.hostId)).toEqual([]);
  }, 60_000);

  it('refuses deleting a host referenced as a jump, then allows it after clearing', async () => {
    const harness = await setup();
    const { core } = harness;
    const a = await harness.createHost('主机 A');
    const b = await harness.createHost('主机 B');
    await core.rpc.call('ssh.hosts.setJumps', { hostId: a.hostId, jumpHostIds: [b.hostId] });

    await expect(
      core.rpc.call('plugins.instances.delete', { id: b.instanceId }),
    ).rejects.toMatchObject({ code: 'SSH_HOST_IN_USE_AS_JUMP' });
    expect(await core.services.sshHosts!.get(b.hostId)).not.toBeNull();

    await core.rpc.call('ssh.hosts.setJumps', { hostId: a.hostId, jumpHostIds: [] });
    await core.rpc.call('plugins.instances.delete', { id: b.instanceId });
    expect(await core.services.sshHosts!.get(b.hostId)).toBeNull();
  }, 60_000);

  it('a chain change drops sessions, revokes grants, cancels cards and emits the revocation', async () => {
    const harness = await setup();
    const { core } = harness;
    const a = await harness.createHost('主机 A');
    const b = await harness.createHost('主机 B');
    await harness.bind([a.hostId]);
    const grant = await harness.grant(a.hostId, 'echo warm');
    const card = await harness.pendingCard(a.hostId);
    const auditSpy = vi.spyOn(core.services.domain!.audit, 'recordSystem');

    const broker = core.services.sshBroker!;
    await broker.exec(harness.botId, a.hostId, 'echo warm');
    expect(broker.statusOf(a.hostId)).toBe('ready');

    await core.rpc.call('ssh.hosts.setJumps', { hostId: a.hostId, jumpHostIds: [b.hostId] });

    // Session of the final host is gone (the old route must not stay open).
    expect(broker.statusOf(a.hostId)).toBe('disconnected');
    // Grants and cards issued under the old route are no longer valid.
    const revokedGrants = await core.services.sshHostGrants!.list({ botId: harness.botId });
    expect(revokedGrants.map((row) => row.id)).not.toContain(grant.id);
    expect((await core.services.sshHostGrants!.get(grant.id))?.revokedAt).not.toBeNull();
    await waitFor(
      async () => (await core.services.domain!.approvals.get(card.id))?.status === 'cancelled',
      { label: 'card cancelled' },
    );
    expect(harness.revoked).toContainEqual(
      expect.objectContaining({
        reason: 'host_identity_changed',
        hostId: a.hostId,
        botIds: [harness.botId],
      }),
    );
    expect(auditSpy).toHaveBeenCalledWith(
      'ssh_host_updated',
      expect.objectContaining({ hostId: a.hostId, changed: ['jumps'] }),
    );
  }, 60_000);

  it('refuses giving a jump host its own chain (no nested chains)', async () => {
    const harness = await setup();
    const { core } = harness;
    const a = await harness.createHost('主机 A');
    const b = await harness.createHost('主机 B');
    const c = await harness.createHost('主机 C');
    await core.rpc.call('ssh.hosts.setJumps', { hostId: a.hostId, jumpHostIds: [b.hostId] });

    // B is a jump for A: its own chain would be ignored at connect time, so it is
    // rejected instead of silently creating depth / semantics drift.
    await expect(
      core.rpc.call('ssh.hosts.setJumps', { hostId: b.hostId, jumpHostIds: [c.hostId] }),
    ).rejects.toMatchObject({ code: 'SSH_JUMP_INVALID' });
    expect(await listJumps(core, b.hostId)).toEqual([]);

    // Clearing the referencing chain frees B to have its own chain.
    await core.rpc.call('ssh.hosts.setJumps', { hostId: a.hostId, jumpHostIds: [] });
    await core.rpc.call('ssh.hosts.setJumps', { hostId: b.hostId, jumpHostIds: [c.hostId] });
    expect(await listJumps(core, b.hostId)).toEqual([c.hostId]);

    // …but then A may not pick B as a jump: that would nest B's chain under A.
    await expect(
      core.rpc.call('ssh.hosts.setJumps', { hostId: a.hostId, jumpHostIds: [b.hostId] }),
    ).rejects.toMatchObject({ code: 'SSH_JUMP_INVALID' });
    expect(await listJumps(core, a.hostId)).toEqual([]);
  }, 60_000);

  it('serializes concurrent setJumps calls so two rewrites cannot create a cycle', async () => {
    const harness = await setup();
    const { core } = harness;
    const a = await harness.createHost('主机 A');
    const b = await harness.createHost('主机 B');

    const results = await Promise.allSettled([
      core.services.sshHosts!.setJumps(a.hostId, [b.hostId]),
      core.services.sshHosts!.setJumps(b.hostId, [a.hostId]),
    ]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1);
    const chainA = await listJumps(core, a.hostId);
    const chainB = await listJumps(core, b.hostId);
    // Exactly one edge landed — never both directions.
    expect(chainA.length + chainB.length).toBe(1);
  }, 60_000);

  it('uninstalling ssh-ops clears jump edges and leaves no live hosts / bindings / secrets', async () => {
    const harness = await setup();
    const { core } = harness;
    const a = await harness.createHost('主机 A');
    const b = await harness.createHost('主机 B');
    await harness.bind([a.hostId, b.hostId]);
    await core.rpc.call('ssh.hosts.setJumps', { hostId: b.hostId, jumpHostIds: [a.hostId] });
    const secretName = pluginInstanceSecretName(SSH_OPS_PLUGIN_ID, a.instanceId, 'password');
    expect(await core.services.domain!.secrets.getValue(secretName)).not.toBeNull();

    // Without clearing the jump edge first, deleting A (referenced by live B) would
    // be refused and the uninstall would leave live hosts behind.
    await core.rpc.call('plugins.uninstall', { id: SSH_OPS_PLUGIN_ID });

    const raw = rawMain(core.services);
    expect(
      (
        raw.prepare('select count(*) as n from ssh_hosts where deleted_at is null').get() as {
          n: number;
        }
      ).n,
    ).toBe(0);
    expect((raw.prepare('select count(*) as n from ssh_host_jumps').get() as { n: number }).n).toBe(
      0,
    );
    expect((raw.prepare('select count(*) as n from ssh_host_bots').get() as { n: number }).n).toBe(
      0,
    );
    expect(await core.services.domain!.secrets.getValue(secretName)).toBeNull();
    expect(await core.services.sshHosts!.get(a.hostId)).toBeNull();
    expect(await core.services.sshHosts!.get(b.hostId)).toBeNull();
  }, 60_000);

  it('disabling ssh-ops keeps jump chains and they still work after re-enabling', async () => {
    const harness = await setup();
    const { core } = harness;
    const a = await harness.createHost('跳板 A');
    const b = await harness.createHost('目标 B');
    await harness.bind([b.hostId]);
    await core.rpc.call('ssh.hosts.setJumps', { hostId: b.hostId, jumpHostIds: [a.hostId] });

    await core.rpc.call('plugins.setEnabled', { id: SSH_OPS_PLUGIN_ID, enabled: false });
    // Disable is reversible: hosts / bindings / jump edges are kept (only the
    // uninstall hook clears edges before the instance teardown).
    expect(await listJumps(core, b.hostId)).toEqual([a.hostId]);
    expect(await core.services.sshHosts!.get(b.hostId)).not.toBeNull();
    expect(
      (
        (await core.rpc.call('ssh.botHosts.list', { botId: harness.botId })) as {
          hostIds: string[];
        }
      ).hostIds,
    ).toEqual([b.hostId]);
    expect(
      (
        rawMain(core.services).prepare('select count(*) as n from ssh_host_jumps').get() as {
          n: number;
        }
      ).n,
    ).toBe(1);

    await core.rpc.call('plugins.setEnabled', { id: SSH_OPS_PLUGIN_ID, enabled: true });
    expect(await listJumps(core, b.hostId)).toEqual([a.hostId]);
    const result = await core.services.sshBroker!.exec(harness.botId, b.hostId, 'echo reenabled');
    expect(result.stdout).toBe('reenabled\n');
  }, 60_000);
});
