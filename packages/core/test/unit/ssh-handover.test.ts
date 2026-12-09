import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { Approval, Bot, PluginInstanceSummary, SshHostTestOutput } from '@kepcup/shared';
import { botHandoverPayloadSchema } from '@kepcup/shared';
import {
  buildPluginFixture,
  createTestStack,
  makeBot,
  openDirect,
  waitFor,
  type TestStack,
} from '@kepcup/testkit';

import { sha256Hex } from '../../src/agent/effects/key.js';
import type { RunIdentity } from '../../src/agent/types.js';
import type { PermissionRevokedEvent } from '../../src/permissions/revocations.js';
import { SSH_OPS_PLUGIN_ID } from '../../src/ssh/fence.js';
import { rawMain } from '../support/raw-db.js';
import { startTestSshServer, type TestSshServer } from '../support/ssh-server.js';

/**
 * D152 Phase 4A 移交（65 号文档 §9.6 / D88）：SSH 主机绑定作为移交项。
 * - 盘点列出源 Bot 的绑定（`ssh:<hostId>`）；
 * - 移交后绑定从来源移到接手方（来源失去、接手方得到）；
 * - **grant 不随行**：来源的 grants 被撤销，接手方需要重新审批；
 * - 两边会话断开；来源用过该主机的在途任务以 `ssh_revoked` 中断。
 */

const PASSWORD = 'test-password';
const root = mkdtempSync(path.join(tmpdir(), 'ssh-handover-'));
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

interface Harness {
  stack: TestStack;
  core: TestStack['core'];
  butler: Bot;
  butlerConversationId: string;
  target: Bot;
  hostId: string;
  server: TestSshServer;
  revoked: PermissionRevokedEvent[];
  interrupted: Array<{ count: number; reason: string; scope: string }>;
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
  const butlerResult = (await core.rpc.call('butler.ensure', {})) as {
    bot: Bot;
    conversationId: string;
  };
  const target = await makeBot(core, '接手 Bot');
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
  const { hosts: rows } = (await core.rpc.call('ssh.hosts.list', undefined)) as {
    hosts: Array<{ id: string; instanceId: string | null }>;
  };
  const row = rows.find((candidate) => candidate.instanceId === instance.id);
  if (row === undefined) throw new Error('host row not found');
  const output = (await core.rpc.call('ssh.hosts.test', { hostId: row.id })) as SshHostTestOutput;
  const key = output.presentedKeys[0];
  if (key === undefined) throw new Error('no presented host key');
  await core.rpc.call('ssh.hosts.trustKey', {
    hostId: row.id,
    keyType: key.keyType,
    fingerprintSha256: key.fingerprintSha256,
  });
  const revoked: PermissionRevokedEvent[] = [];
  domain(core).revocations.on((event) => {
    if (event.scope === 'ssh') revoked.push(event);
    return 0;
  });
  const interrupted: Array<{ count: number; reason: string; scope: string }> = [];
  core.onEvent('tasks.interrupted', (payload) => {
    interrupted.push(payload as { count: number; reason: string; scope: string });
  });
  return {
    stack,
    core,
    butler: butlerResult.bot,
    butlerConversationId: butlerResult.conversationId,
    target,
    hostId: row.id,
    server,
    revoked,
    interrupted,
  };
}

function identityOf(harness: Harness): RunIdentity {
  return {
    runId: 'run_handover_ssh',
    botId: harness.butler.id,
    conversationId: harness.butlerConversationId,
    loopType: 'turn',
  };
}

async function pendingHandover(harness: Harness): Promise<Approval> {
  return waitFor(
    async () =>
      (await domain(harness.core).approvals.list(harness.butlerConversationId)).find(
        (approval) => approval.kind === 'bot_handover' && approval.status === 'pending',
      ) ?? null,
    { label: 'pending bot_handover card' },
  );
}

async function settledView(harness: Harness, approvalId: string) {
  return waitFor(
    async () => {
      const view = await harness.core.services.handover!.view(approvalId);
      return view !== null && view.status !== 'proposed' && view.status !== 'applying'
        ? view
        : null;
    },
    { label: 'handover settled' },
  );
}

describe('D152 Phase 4A: SSH bindings in bot handover', () => {
  it('moves the binding, revokes the source’s grants (grant does not travel), and drops both sessions', async () => {
    const harness = await setup();
    const { core, butler, target, hostId } = harness;
    await core.rpc.call('ssh.botHosts.set', { botId: butler.id, hostIds: [hostId] });
    const grant = await core.services.sshHostGrants!.create({
      botId: butler.id,
      hostId,
      verb: 'exec',
      actionHash: sha256Hex('uptime\u0000'),
      actionPreview: 'uptime',
      approvalId: null,
    });
    // A task of the source that used the host: the handover must interrupt it.
    const task = await domain(core).runs.create({
      botId: butler.id,
      conversationId: harness.butlerConversationId,
      loopType: 'task',
      triggerReason: null,
      triggerMessageIds: [],
      taskTitle: '巡检',
      taskWrites: false,
      originRunId: 'run_turn_seed',
    });
    await domain(core).messages.appendTaskEvent({
      conversationId: harness.butlerConversationId,
      ownerBotId: butler.id,
      taskId: task.id,
      phase: 'brief',
      text: '巡检的交代',
      title: '巡检',
      writes: false,
    });
    await domain(core).runs.update(task.id, { status: 'running' });
    await domain(core).runs.appendStep({
      runId: task.id,
      type: 'tool_call',
      payload: {
        toolCallId: 'call_1',
        toolName: 'ssh_exec',
        args: { host_id: hostId, command: 'uptime', reason: '巡检' },
      },
    });
    // Both sides connected before the handover.
    const broker = core.services.sshBroker!;
    const baseline = harness.server.connections;
    await broker.exec(butler.id, hostId, 'echo from-butler');
    await broker.exec(target.id, hostId, 'echo from-target');
    expect(harness.server.connections).toBe(baseline + 2);
    expect(broker.statusOf(hostId)).toBe('ready');

    // Inventory lists the source's binding.
    const inspection = await core.services.handover!.inspect(identityOf(harness), {
      botId: butler.id,
    });
    expect(inspection.ok).toBe(true);
    if (!inspection.ok) throw new Error(inspection.message);
    expect(inspection.inspection.entries).toContainEqual(
      expect.objectContaining({ key: `ssh:${hostId}`, type: 'ssh', actions: ['move'] }),
    );

    const proposed = await core.services.handover!.propose(identityOf(harness), {
      fromBotId: butler.id,
      target: { kind: 'existing', botId: target.id },
      items: [{ key: `ssh:${hostId}` }],
      handoverNote: '这台主机以后由你负责巡检。',
      note: '把主机交给接手 Bot',
    });
    expect(proposed).toMatchObject({ ok: true });
    const approval = await pendingHandover(harness);
    const payload = botHandoverPayloadSchema.parse(approval.payload);
    expect(payload.items).toEqual([
      expect.objectContaining({
        key: `ssh:${hostId}`,
        assetType: 'ssh',
        action: 'move',
      }),
    ]);
    expect(payload.items[0]!.detail).toContain('命令授权不随行');

    await core.rpc.call('approvals.decide', {
      id: approval.id,
      approve: true,
      handoverSelection: [`ssh:${hostId}`],
    });
    const view = await settledView(harness, approval.id);
    expect(view.status).toBe('completed');
    expect(view.items.find((item) => item.key === `ssh:${hostId}`)?.status).toBe('done');

    // Binding moved: the source lost it, the target got it.
    const bound = async (botId: string) =>
      ((await core.rpc.call('ssh.botHosts.list', { botId })) as { hostIds: string[] }).hostIds;
    expect(await bound(butler.id)).toEqual([]);
    expect(await bound(target.id)).toEqual([hostId]);

    // The grant did not travel: the source's grant is revoked and the target has none.
    expect((await core.services.sshHostGrants!.get(grant.id))?.revokedAt).not.toBeNull();
    expect(await core.services.sshHostGrants!.list({ botId: target.id })).toEqual([]);
    // Both sessions are gone.
    expect(broker.statusOf(hostId)).toBe('disconnected');

    // The source's task that used the host was interrupted with the SSH reason.
    const after = await domain(core).runs.getOrThrow(task.id);
    expect(after.status).toBe('interrupted');
    expect((after as { errorReason?: string | null }).errorReason).toBe('ssh_revoked');

    expect(harness.revoked).toContainEqual(
      expect.objectContaining({
        scope: 'ssh',
        reason: 'handover',
        botIds: [butler.id],
        hostId,
      }),
    );
    expect(harness.interrupted).toContainEqual({
      count: 1,
      reason: 'ssh_revoked',
      scope: 'ssh',
    });
    // Audit: one removal row for the source and one addition row for the target.
    const bindingAudit = (
      rawMain(core.services)
        .prepare(
          "select detail_json from audit_log where action = 'ssh_bot_bindings_changed' order by created_at asc",
        )
        .all() as Array<{ detail_json: string }>
    ).map((row) => JSON.parse(row.detail_json) as Record<string, unknown>);
    expect(bindingAudit).toContainEqual({ botId: target.id, added: [hostId], removed: [] });
    expect(bindingAudit).toContainEqual({ botId: butler.id, added: [], removed: [hostId] });
  }, 60_000);
});

describe('D152 4B review: handover clears the target’s old capability', () => {
  it('revokes the target’s existing grants / cards for the host before binding; the target must re-approve', async () => {
    const harness = await setup();
    const { core, butler, target, hostId } = harness;
    const targetConv = await openDirect(core, target.id);
    await core.rpc.call('ssh.botHosts.set', { botId: butler.id, hostIds: [hostId] });
    // The target already holds the host (shared): its own grant and a pending card.
    await core.rpc.call('ssh.botHosts.set', { botId: target.id, hostIds: [hostId] });
    const sourceGrant = await core.services.sshHostGrants!.create({
      botId: butler.id,
      hostId,
      verb: 'exec',
      actionHash: sha256Hex('uptime\u0000'),
      actionPreview: 'uptime',
      approvalId: null,
    });
    const targetGrant = await core.services.sshHostGrants!.create({
      botId: target.id,
      hostId,
      verb: 'exec',
      actionHash: sha256Hex('df -h\u0000'),
      actionPreview: 'df -h',
      approvalId: null,
    });
    const host = (await core.services.sshHosts!.get(hostId))!;
    const command = 'echo target-pending';
    await domain(core).approvals.submitNonBlocking(
      {
        runId: 'run_target_card',
        botId: target.id,
        conversationId: targetConv.id,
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
        reason: '接手方的旧卡',
        durations: ['once'],
      },
      () => {},
    );
    const targetCard = await waitFor(
      async () =>
        (await domain(core).approvals.list(targetConv.id)).find(
          (approval) => approval.kind === 'ssh_exec' && approval.status === 'pending',
        ) ?? null,
      { label: 'target pending ssh card' },
    );
    const broker = core.services.sshBroker!;
    await broker.exec(butler.id, hostId, 'echo from-butler');
    await broker.exec(target.id, hostId, 'echo from-target');

    const proposed = await core.services.handover!.propose(identityOf(harness), {
      fromBotId: butler.id,
      target: { kind: 'existing', botId: target.id },
      items: [{ key: `ssh:${hostId}` }],
      handoverNote: '这台主机以后由你负责巡检。',
      note: '',
    });
    expect(proposed).toMatchObject({ ok: true });
    const approval = await pendingHandover(harness);
    await core.rpc.call('approvals.decide', {
      id: approval.id,
      approve: true,
      handoverSelection: [`ssh:${hostId}`],
    });
    const view = await settledView(harness, approval.id);
    expect(view.status).toBe('completed');

    // The source lost its grant; the target's old grant did NOT survive either.
    expect((await core.services.sshHostGrants!.get(sourceGrant.id))?.revokedAt).not.toBeNull();
    expect((await core.services.sshHostGrants!.get(targetGrant.id))?.revokedAt).not.toBeNull();
    expect(await core.services.sshHostGrants!.list({ botId: target.id })).toEqual([]);
    // The target's pending card for the host was cancelled.
    expect((await domain(core).approvals.get(targetCard.id))!.status).toBe('cancelled');
    // Binding moved and both sessions are gone.
    expect(
      ((await core.rpc.call('ssh.botHosts.list', { botId: target.id })) as { hostIds: string[] })
        .hostIds,
    ).toEqual([hostId]);
    expect(
      ((await core.rpc.call('ssh.botHosts.list', { botId: butler.id })) as { hostIds: string[] })
        .hostIds,
    ).toEqual([]);
    expect(broker.statusOf(hostId)).toBe('disconnected');
  }, 60_000);
});
