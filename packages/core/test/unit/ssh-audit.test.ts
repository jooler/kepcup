import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { PluginInstanceSummary, SshHostTestOutput } from '@kepcup/shared';
import { buildPluginFixture, createTestStack, makeBot, type TestStack } from '@kepcup/testkit';

import { pluginInstanceSecretName } from '../../src/plugins/instances.js';
import { SSH_OPS_PLUGIN_ID } from '../../src/ssh/fence.js';
import { rawMain } from '../support/raw-db.js';
import { startTestSshServer, type TestSshServer } from '../support/ssh-server.js';

/**
 * D152 4B 审查 P1：主机生命周期审计（65 号文档 §11.1）。
 *
 * `ssh_host_created` / `ssh_host_updated` / `ssh_host_deleted` 由 `SshHostsService`
 * 通过既有 `deps.audit` 写入——只有连接字段（hostId / instanceId / label / host /
 * port / username / authMethod），绝不含私钥 / 密码 / 口令。删除审计在软删前取快照
 * （instanceId 仍指向被删实例），并顺带验证删除的领域清理：known_hosts / bindings /
 * grants / instance_id / secrets。
 */

const PASSWORD = 'audit-test-password';
const root = mkdtempSync(path.join(tmpdir(), 'ssh-audit-'));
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

function domain(core: TestStack['core']) {
  return core.services.domain!;
}

function auditRows(core: TestStack['core'], action: string): Array<Record<string, unknown>> {
  return (
    rawMain(core.services)
      .prepare('select detail_json from audit_log where action = ? order by created_at asc, id asc')
      .all(action) as Array<{ detail_json: string }>
  ).map((row) => JSON.parse(row.detail_json) as Record<string, unknown>);
}

function countOf(core: TestStack['core'], sql: string, ...params: unknown[]): number {
  return (
    rawMain(core.services)
      .prepare(sql)
      .get(...params) as { n: number }
  ).n;
}

describe('D152 host lifecycle audit', () => {
  it('records create / update / delete with connection fields only, and delete cleans the host', async () => {
    const stack = await createTestStack({ sshOps: true });
    stacks.push(stack);
    const core = stack.core;
    const fixture = await sshFixture();
    await core.rpc.call('plugins.install', {
      source: { kind: 'file', path: fixture.path },
      sha256: fixture.sha256,
      userConfig: {},
    });
    const bot = await makeBot(core, '审计 Bot');
    const server = await startTestSshServer({ password: PASSWORD });
    servers.push(server);

    const { instance } = (await core.rpc.call('plugins.instances.create', {
      pluginId: SSH_OPS_PLUGIN_ID,
      kind: 'ssh-host',
      values: {
        label: '生产主机',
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
    const hostId = hosts.find((row) => row.instanceId === instance.id)!.id;

    // --- created --------------------------------------------------------------
    expect(auditRows(core, 'ssh_host_created')).toEqual([
      {
        hostId,
        instanceId: instance.id,
        label: '生产主机',
        host: '127.0.0.1',
        port: server.port,
        username: 'tester',
        authMethod: 'password',
      },
    ]);
    const createdDetail = JSON.stringify(auditRows(core, 'ssh_host_created'));
    expect(createdDetail).not.toContain(PASSWORD);
    expect(createdDetail).not.toMatch(/private_key|passphrase|PRIVATE KEY/);

    // --- updated --------------------------------------------------------------
    // Identity edit: label + username; the pin is cleared (verifiedAt in `changed`).
    const probe = (await core.rpc.call('ssh.hosts.test', { hostId })) as SshHostTestOutput;
    const presented = probe.presentedKeys[0]!;
    await core.rpc.call('ssh.hosts.trustKey', {
      hostId,
      keyType: presented.keyType,
      fingerprintSha256: presented.fingerprintSha256,
    });
    await core.rpc.call('plugins.instances.update', {
      id: instance.id,
      values: { label: '生产主机（改）', username: 'ops' },
    });
    expect(auditRows(core, 'ssh_host_updated')).toEqual([
      {
        hostId,
        instanceId: instance.id,
        label: '生产主机（改）',
        host: '127.0.0.1',
        port: server.port,
        username: 'ops',
        authMethod: 'password',
        changed: ['label', 'username', 'verifiedAt'],
      },
    ]);
    const updatedDetail = JSON.stringify(auditRows(core, 'ssh_host_updated'));
    expect(updatedDetail).not.toContain(PASSWORD);
    expect(updatedDetail).not.toMatch(/private_key|passphrase|PRIVATE KEY/);

    // --- deleted --------------------------------------------------------------
    // Give the delete path something to clean: a binding, a grant and a pinned key.
    await core.rpc.call('ssh.botHosts.set', { botId: bot.id, hostIds: [hostId] });
    const grant = await core.services.sshHostGrants!.create({
      botId: bot.id,
      hostId,
      verb: 'exec',
      actionHash: 'a'.repeat(64),
      actionPreview: 'uptime',
      approvalId: null,
    });
    const reProbe = (await core.rpc.call('ssh.hosts.test', { hostId })) as SshHostTestOutput;
    const reKey = reProbe.presentedKeys[0]!;
    await core.rpc.call('ssh.hosts.trustKey', {
      hostId,
      keyType: reKey.keyType,
      fingerprintSha256: reKey.fingerprintSha256,
    });
    expect(
      countOf(core, 'select count(*) as n from ssh_known_hosts where host_id = ?', hostId),
    ).toBe(1);
    expect(
      await domain(core).secrets.getValue(
        pluginInstanceSecretName(SSH_OPS_PLUGIN_ID, instance.id, 'password'),
      ),
    ).toBe(PASSWORD);

    await core.rpc.call('plugins.instances.delete', { id: instance.id });

    expect(auditRows(core, 'ssh_host_deleted')).toEqual([
      {
        hostId,
        instanceId: instance.id,
        label: '生产主机（改）',
        host: '127.0.0.1',
        port: server.port,
        username: 'ops',
        authMethod: 'password',
      },
    ]);
    const deletedDetail = JSON.stringify(auditRows(core, 'ssh_host_deleted'));
    expect(deletedDetail).not.toContain(PASSWORD);
    expect(deletedDetail).not.toMatch(/private_key|passphrase|PRIVATE KEY/);

    // Domain cleanup invariants of the same delete.
    const row = rawMain(core.services)
      .prepare('select instance_id, deleted_at from ssh_hosts where id = ?')
      .get(hostId) as { instance_id: string | null; deleted_at: number | null };
    expect(row.deleted_at).not.toBeNull();
    expect(row.instance_id).toBeNull();
    expect(await core.services.sshHosts!.get(hostId)).toBeNull();
    expect(countOf(core, 'select count(*) as n from ssh_host_bots where host_id = ?', hostId)).toBe(
      0,
    );
    expect(
      countOf(core, 'select count(*) as n from ssh_known_hosts where host_id = ?', hostId),
    ).toBe(0);
    expect((await core.services.sshHostGrants!.get(grant.id))?.revokedAt).not.toBeNull();
    expect(
      await domain(core).secrets.getValue(
        pluginInstanceSecretName(SSH_OPS_PLUGIN_ID, instance.id, 'password'),
      ),
    ).toBeNull();
  }, 60_000);
});
