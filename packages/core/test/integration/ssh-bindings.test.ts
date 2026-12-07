import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { PluginInstanceSummary, SshGrantSummary, SshHostTestOutput } from '@kepcup/shared';
import { buildPluginFixture, createTestStack, makeBot, type TestStack } from '@kepcup/testkit';

import { sha256Hex } from '../../src/agent/effects/key.js';
import { rawMain } from '../support/raw-db.js';
import { startTestSshServer, type TestSshServer } from '../support/ssh-server.js';

/**
 * D152 Phase 3C Bot 绑定 / 命令级授权 RPC（65 号文档 §4.3 / §4.5 / §9.2 / §9.6）：
 *
 * 1. `ssh.botHosts.set` 整集替换（去重、保序）；未知 / 已软删主机 SSH_HOST_UNKNOWN；
 *    不存在的 Bot NOT_FOUND、已软删 Bot INVALID_INPUT；
 * 2. 移除绑定时只断开该 `(Bot, 主机)` 的 broker 会话（同主机其它 Bot 的会话不受影响）；
 * 3. `ssh.grants.list` 只回 live（未撤销 / 未过期）展示行，不含 actionHash；撤销后
 *    不再返回、会话断开；不存在 / 已撤销的 grant → NOT_FOUND；
 * 4. `sshOps: false`（headless / team）四个 RPC 全部 SSH_UNSUPPORTED_HOST。
 */

const PLUGIN_ID = 'io.test/ssh-ops';
const PASSWORD = 'test-password';

const root = mkdtempSync(path.join(tmpdir(), 'ssh-bindings-'));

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
    manifest: {
      id: PLUGIN_ID,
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

interface Harness {
  stack: TestStack;
  core: TestStack['core'];
  botId: string;
  hosts: string[];
  /** Local SSH servers, index-aligned with `hosts` (connection counting). */
  servers: TestSshServer[];
}

async function setup(options: { sshOps?: boolean } = {}): Promise<Harness> {
  const stack = await createTestStack({ sshOps: options.sshOps ?? true });
  stacks.push(stack);
  const core = stack.core;
  return { stack, core, botId: '', hosts: [], servers: [] };
}

async function createHost(
  core: TestStack['core'],
  label: string,
): Promise<{ hostId: string; server: TestSshServer }> {
  const server = await startTestSshServer({ password: PASSWORD });
  servers.push(server);
  const { instance } = (await core.rpc.call('plugins.instances.create', {
    pluginId: PLUGIN_ID,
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
  const host = hosts.find((candidate) => candidate.instanceId === instance.id);
  if (host === undefined) throw new Error('host row not found for instance');
  // Trust the presented key so a broker session can actually authenticate.
  const output = (await core.rpc.call('ssh.hosts.test', { hostId: host.id })) as SshHostTestOutput;
  const key = output.presentedKeys[0];
  if (key === undefined) throw new Error('no presented host key');
  await core.rpc.call('ssh.hosts.trustKey', {
    hostId: host.id,
    keyType: key.keyType,
    fingerprintSha256: key.fingerprintSha256,
  });
  return { hostId: host.id, server };
}

async function readyHarness(): Promise<Harness> {
  const harness = await setup();
  const { core } = harness;
  await install(core, await sshFixture());
  const bot = await makeBot(core, '运维 Bot');
  harness.botId = bot.id;
  const hostA = await createHost(core, '主机 A');
  const hostB = await createHost(core, '主机 B');
  harness.hosts = [hostA.hostId, hostB.hostId];
  harness.servers = [hostA.server, hostB.server];
  return harness;
}

function boundIds(core: TestStack['core'], botId: string): Promise<string[]> {
  return core.rpc
    .call('ssh.botHosts.list', { botId })
    .then((result) => (result as { hostIds: string[] }).hostIds);
}

function bindingAudits(stack: TestStack): Array<Record<string, unknown>> {
  return (
    rawMain(stack.core.services)
      .prepare(
        "select detail_json from audit_log where action = 'ssh_bot_bindings_changed' order by created_at asc",
      )
      .all() as Array<{ detail_json: string }>
  ).map((row) => JSON.parse(row.detail_json) as Record<string, unknown>);
}

describe('ssh.botHosts: whole-set binding replacement', () => {
  it('dedupes, keeps host order, writes audit, and only accepts live hosts', async () => {
    const harness = await readyHarness();
    const { core, botId, hosts } = harness;
    const [hostA, hostB] = hosts as [string, string];

    // Duplicate ids collapse; the returned set is ordered by host created_at.
    await core.rpc.call('ssh.botHosts.set', { botId, hostIds: [hostB, hostA, hostB] });
    expect(await boundIds(core, botId)).toEqual([hostA, hostB]);
    const firstAudit = bindingAudits(harness.stack)[0]!;
    expect(firstAudit['botId']).toBe(botId);
    expect(new Set(firstAudit['added'] as string[])).toEqual(new Set([hostA, hostB]));
    expect(firstAudit['removed']).toEqual([]);

    // Surviving bindings keep their created_at (whole-set replace is delete + insert).
    const before = rawMain(core.services)
      .prepare('select host_id, created_at from ssh_host_bots where bot_id = ? order by host_id')
      .all(botId) as Array<{ host_id: string; created_at: number }>;
    await core.rpc.call('ssh.botHosts.set', { botId, hostIds: [hostA, hostB] });
    const after = rawMain(core.services)
      .prepare('select host_id, created_at from ssh_host_bots where bot_id = ? order by host_id')
      .all(botId) as Array<{ host_id: string; created_at: number }>;
    expect(after).toEqual(before);
    // No change → no second audit row.
    expect(bindingAudits(harness.stack)).toHaveLength(1);

    await core.rpc.call('ssh.botHosts.set', { botId, hostIds: [hostA] });
    expect(await boundIds(core, botId)).toEqual([hostA]);
    expect(bindingAudits(harness.stack)[1]).toEqual({ botId, added: [], removed: [hostB] });

    // Unknown host id: refused, bindings unchanged.
    await expect(
      core.rpc.call('ssh.botHosts.set', { botId, hostIds: [hostA, 'ssh_missing'] }),
    ).rejects.toMatchObject({ code: 'SSH_HOST_UNKNOWN' });
    expect(await boundIds(core, botId)).toEqual([hostA]);

    // A soft-deleted host can never be bound back.
    const { hosts: hostRows } = (await core.rpc.call('ssh.hosts.list', undefined)) as {
      hosts: Array<{ id: string; instanceId: string | null }>;
    };
    const hostBInstanceId = hostRows.find((row) => row.id === hostB)?.instanceId;
    expect(hostBInstanceId).toBeTruthy();
    await core.rpc.call('plugins.instances.delete', { id: hostBInstanceId! });
    await expect(
      core.rpc.call('ssh.botHosts.set', { botId, hostIds: [hostA, hostB] }),
    ).rejects.toMatchObject({ code: 'SSH_HOST_UNKNOWN' });
    expect(await boundIds(core, botId)).toEqual([hostA]);

    // Unknown / soft-deleted Bot is refused (bots are soft-deleted rows).
    await expect(
      core.rpc.call('ssh.botHosts.list', { botId: 'bot_missing' }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(
      core.rpc.call('ssh.botHosts.set', { botId: 'bot_missing', hostIds: [] }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await core.services.domain!.bots.markDeleted(botId);
    await expect(core.rpc.call('ssh.botHosts.list', { botId })).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    });
  });

  it('drops only the removed (bot, host) session and leaves other bots connected', async () => {
    const harness = await readyHarness();
    const { core, botId, hosts } = harness;
    const [hostA] = hosts as [string, string];
    const server = harness.servers[0]!;
    const broker = core.services.sshBroker!;
    const otherBot = await makeBot(core, '另一个 Bot');

    await core.rpc.call('ssh.botHosts.set', { botId, hostIds: [hostA] });
    await core.rpc.call('ssh.botHosts.set', { botId: otherBot.id, hostIds: [hostA] });
    // The settings-page probe already used one connection; count relative to it.
    const baseline = server.connections;

    expect((await broker.exec(botId, hostA, 'echo first')).stdout).toBe('first\n');
    expect((await broker.exec(otherBot.id, hostA, 'echo second')).stdout).toBe('second\n');
    // One long-lived session (and one TCP connection) per bot+host.
    expect(server.connections).toBe(baseline + 2);

    // Remove the first bot's binding: its session is torn down before the RPC returns.
    // `statusOf` is host-level, so it still reports `ready` for the other bot; the
    // connection counter proves the first bot's client was actually closed.
    await core.rpc.call('ssh.botHosts.set', { botId, hostIds: [] });
    expect((await broker.exec(otherBot.id, hostA, 'echo still')).stdout).toBe('still\n');
    expect(server.connections).toBe(baseline + 2);
    // Re-binding the first bot must open a NEW connection (the old one was closed).
    await core.rpc.call('ssh.botHosts.set', { botId, hostIds: [hostA] });
    expect((await broker.exec(botId, hostA, 'echo back')).stdout).toBe('back\n');
    expect(server.connections).toBe(baseline + 3);
  });
});

describe('ssh.grants: live list + revoke', () => {
  it('lists only live grants without actionHash, revokes, and drops the session', async () => {
    const harness = await readyHarness();
    const { core, botId, hosts } = harness;
    const [hostA, hostB] = hosts as [string, string];
    const grants = core.services.sshHostGrants!;
    const broker = core.services.sshBroker!;
    const actionHash = sha256Hex('df -h\u0000');

    const live = await grants.create({
      botId,
      hostId: hostA,
      verb: 'exec',
      actionHash,
      actionPreview: 'df -h',
      approvalId: null,
    });
    const expired = await grants.create({
      botId,
      hostId: hostB,
      verb: 'exec',
      actionHash: sha256Hex('uptime\u0000'),
      actionPreview: 'uptime',
      approvalId: null,
    });
    rawMain(core.services)
      .prepare('update ssh_host_grants set expires_at = ? where id = ?')
      .run(core.services.clock.now() - 1, expired.id);

    const listed = (await core.rpc.call('ssh.grants.list', { botId })) as {
      grants: SshGrantSummary[];
    };
    expect(listed.grants.map((grant) => grant.id)).toEqual([live.id]);
    expect(listed.grants[0]).toMatchObject({
      botId,
      hostId: hostA,
      verb: 'exec',
      actionPreview: 'df -h',
      conversationId: null,
      revokedAt: null,
    });
    // The action hash / command never leave core (strict summary schema + no hash field).
    expect(listed.grants[0]).not.toHaveProperty('actionHash');
    expect(JSON.stringify(listed.grants)).not.toContain(actionHash);

    // hostId filter narrows the same live set.
    expect(
      (
        (await core.rpc.call('ssh.grants.list', { botId, hostId: hostB })) as {
          grants: SshGrantSummary[];
        }
      ).grants,
    ).toEqual([]);

    // Open a session for the granted (bot, host), then revoke the grant.
    expect((await broker.exec(botId, hostA, 'df -h')).stdout).toBe('ran:df -h\n');
    expect(broker.statusOf(hostA)).toBe('ready');
    await core.rpc.call('ssh.grants.revoke', { grantId: live.id });
    expect(broker.statusOf(hostA)).toBe('disconnected');
    expect(
      ((await core.rpc.call('ssh.grants.list', { botId })) as { grants: SshGrantSummary[] }).grants,
    ).toEqual([]);
    const audit = rawMain(core.services)
      .prepare("select detail_json from audit_log where action = 'ssh_grant_revoked'")
      .all() as Array<{ detail_json: string }>;
    expect(audit).toHaveLength(1);
    expect(JSON.parse(audit[0]!.detail_json)).toMatchObject({
      grantId: live.id,
      botId,
      hostId: hostA,
    });
    expect(JSON.parse(audit[0]!.detail_json)).not.toHaveProperty('actionHash');

    // Missing / already revoked grants are NOT_FOUND (a repeat revoke cannot re-run teardown).
    await expect(core.rpc.call('ssh.grants.revoke', { grantId: live.id })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(
      core.rpc.call('ssh.grants.revoke', { grantId: 'sshg_missing' }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    // Unknown bot on list is refused, not silently empty.
    await expect(core.rpc.call('ssh.grants.list', { botId: 'bot_missing' })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });
});

describe('ssh RPCs without sshOps', () => {
  it('fails closed with SSH_UNSUPPORTED_HOST', async () => {
    const { core } = await setup({ sshOps: false });
    await expect(core.rpc.call('ssh.botHosts.list', { botId: 'bot_x' })).rejects.toMatchObject({
      code: 'SSH_UNSUPPORTED_HOST',
    });
    await expect(
      core.rpc.call('ssh.botHosts.set', { botId: 'bot_x', hostIds: [] }),
    ).rejects.toMatchObject({ code: 'SSH_UNSUPPORTED_HOST' });
    await expect(core.rpc.call('ssh.grants.list', {})).rejects.toMatchObject({
      code: 'SSH_UNSUPPORTED_HOST',
    });
    await expect(core.rpc.call('ssh.grants.revoke', { grantId: 'sshg_x' })).rejects.toMatchObject({
      code: 'SSH_UNSUPPORTED_HOST',
    });
  });
});
