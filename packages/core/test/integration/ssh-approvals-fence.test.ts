import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  APPROVAL_TTL_MS,
  type Approval,
  type PermissionMode,
  type PermissionModeSource,
} from '@kepcup/shared';

import type { RunIdentity } from '../../src/agent/types.js';
import { resolvePaths } from '../../src/infra/paths.js';
import { ApprovalsService } from '../../src/permissions/approvals.js';
import { runInToolCall, type ToolCallEffectHooks } from '../../src/permissions/tool-call-scope.js';
import { openRealMainDb, type RealMainDb } from '../support/real-secrets.js';

/**
 * D152 Phase 3A 审批语义（65 号文档 §9.1 / §16.1-1/11）：`ssh_exec` / `ssh_sftp`
 * 在 manual / auto / 无人值守下仍建卡等用户（无人值守永不自动批准）；
 * 2026-12-26 起完全控制（bypass，非无人值守）档经内置判定直接免卡放行；
 * 卡片描述含主机与命令（截断、无密钥）；30 分钟 TTL 到期以 cancelled + expired
 * 结束；不参与 effect-ledger 去重。
 */

let env: RealMainDb | undefined;
const tempDirs: string[] = [];
afterEach(async () => {
  env?.dispose();
  env = undefined;
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

const logger = { info() {}, warn() {}, error() {}, debug() {} } as never;

const IDENTITY: RunIdentity = {
  runId: 'run_1',
  botId: 'bot_1',
  conversationId: null,
  loopType: 'task',
};

interface Harness {
  approvals: ApprovalsService;
  audits: Array<{ action: string; detail: Record<string, unknown> }>;
  notifications: Array<{ approval: Approval; description: string }>;
  fireTtl(): void;
  ttlDelays: number[];
}

async function harness(
  options: { mode?: PermissionMode; source?: PermissionModeSource } = {},
): Promise<Harness> {
  env = openRealMainDb();
  const mode: PermissionMode = options.mode ?? 'manual';
  const home = await mkdtemp(path.join(os.tmpdir(), 'ssh-approvals-'));
  tempDirs.push(home);
  const audits: Harness['audits'] = [];
  const notifications: Harness['notifications'] = [];
  const ttlCallbacks: Array<() => void> = [];
  const ttlDelays: number[] = [];
  const approvals = new ApprovalsService({
    db: env.data,
    clock: env.clock,
    timers: {
      setTimer: (delayMs, fn) => {
        ttlDelays.push(delayMs);
        ttlCallbacks.push(fn);
        return () => {};
      },
    },
    logger,
    paths: resolvePaths(home),
    homeDir: home,
    messages: {
      append: async (input: Record<string, unknown>) => ({ ...input, id: 'msg_1' }),
      appendEphemeralCard: async (input: Record<string, unknown>) => ({
        ...input,
        id: 'msg_1',
      }),
    } as never,
    conversations: { get: async () => null } as never,
    bots: { get: async () => ({ name: '运维 Bot' }) } as never,
    runs: { get: async () => null, update: async () => ({}) } as never,
    secrets: { redact: (text: string) => text } as never,
    permissionMode: {
      // Default manual so the card semantics stay testable; bypass tests opt in.
      effective: async () => ({ mode, source: options.source ?? 'conversation' }),
    },
    publish: () => {},
    notify: (approval, description) => {
      notifications.push({ approval, description });
    },
    audit: (_identity, action, detail) => {
      audits.push({ action, detail });
    },
  });
  return {
    approvals,
    audits,
    notifications,
    ttlDelays,
    fireTtl: () => {
      const callback = ttlCallbacks.shift();
      if (callback === undefined) throw new Error('no TTL callback armed');
      callback();
    },
  };
}

function sshPayload(command = 'uptime'): Record<string, unknown> {
  return {
    hostId: 'ssh_h1',
    hostLabel: '生产服务器',
    host: 'example.com',
    port: 22,
    username: 'deploy',
    hostUpdatedAt: 1,
    chain: [],
    command,
    commandSha256: 'a'.repeat(64),
    reason: '检查负载',
    durations: ['once', 'conversation', 'bot'],
  };
}

async function pendingApproval(harness: Harness): Promise<Approval> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const pending = (await harness.approvals.list()).find((a) => a.status === 'pending');
    if (pending !== undefined) return pending;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('no pending approval appeared');
}

describe('ssh_exec approval semantics', () => {
  it('bypass mode: auto-approves without a card (2026-12-26 built-in judgment)', async () => {
    const test = await harness({ mode: 'bypass' });
    const outcome = await test.approvals.request(IDENTITY, 'ssh_exec', sshPayload('touch /tmp/x'));
    expect(outcome.decision).toBe('approved');
    expect(outcome.approval.autoApproved).toBe(true);
    expect(outcome.approval.decision).toMatchObject({ via: 'bypass' });
    expect(test.notifications).toEqual([]);
    expect(test.ttlDelays).toEqual([]);
  });

  it('bypass mode: catastrophic commands are refused without a card', async () => {
    const test = await harness({ mode: 'bypass' });
    await expect(
      test.approvals.request(IDENTITY, 'ssh_exec', sshPayload('rm -rf /')),
    ).rejects.toMatchObject({ code: 'CATASTROPHIC_COMMAND' });
    expect((await test.approvals.list()).filter((a) => a.status === 'pending')).toEqual([]);
    expect(test.notifications).toEqual([]);
  });

  it('unattended still never auto-decides ssh_exec (even though its mode is bypass)', async () => {
    const test = await harness({ mode: 'bypass', source: 'unattended' });
    const outcomePromise = test.approvals.request(IDENTITY, 'ssh_exec', sshPayload());
    const pending = await pendingApproval(test);
    expect(pending.autoApproved).toBe(false);
    await test.approvals.decide(pending.id, false);
    await expect(outcomePromise).resolves.toMatchObject({ decision: 'denied' });
  });

  it('manual mode: cards and degrades conversation to once without a conversation', async () => {
    const test = await harness();
    const outcomePromise = test.approvals.request(IDENTITY, 'ssh_exec', sshPayload());

    const pending = await pendingApproval(test);
    expect(pending.conversationId).toBeNull();
    expect(pending.autoApproved).toBe(false);
    expect(pending.kind).toBe('ssh_exec');
    const notification = test.notifications[0];
    expect(notification?.description).toContain('deploy@example.com:22');
    expect(notification?.description).toContain('执行远程命令');
    expect(notification?.description).toContain('uptime');
    expect(notification?.description).not.toMatch(/private_key|password|BEGIN .*PRIVATE KEY/);

    // D152: a conversation-scoped grant needs a conversation to live in; this
    // approval has none, so the card cannot record 「本对话内」.
    await test.approvals.decide(pending.id, true, 'conversation', undefined, pending.payloadHash);
    const outcome = await outcomePromise;
    expect(outcome.decision).toBe('approved');
    expect(outcome.approval.autoApproved).toBe(false);
    expect(outcome.approval.decision?.duration).toBe('once');

    const line = await test.approvals.renderContextLine(outcome.approval);
    expect(line).toContain('deploy@example.com:22');
    expect(line).toContain('仅这一次');
  });

  it('keeps a bot-level duration without a conversation', async () => {
    const test = await harness();
    const outcomePromise = test.approvals.request(IDENTITY, 'ssh_exec', sshPayload());
    const pending = await pendingApproval(test);
    await test.approvals.decide(pending.id, true, 'bot', undefined, pending.payloadHash);
    const outcome = await outcomePromise;
    expect(outcome.approval.decision?.duration).toBe('bot');
  });

  it('truncates the command shown in the description and drops nothing secret into it', async () => {
    const test = await harness();
    const command = 'a'.repeat(400);
    const outcomePromise = test.approvals.request(IDENTITY, 'ssh_exec', sshPayload(command));
    const pending = await pendingApproval(test);
    const description = test.notifications[0]?.description ?? '';
    expect(description).toContain('…');
    // "…" replaces everything past the 200-char preview.
    expect(description.length).toBeLessThan(280);
    await test.approvals.decide(pending.id, false);
    await outcomePromise;
  });

  it('degrades a duration the card never offered to once', async () => {
    const test = await harness();
    const payload = { ...sshPayload(), durations: ['once'] };
    const outcomePromise = test.approvals.request(IDENTITY, 'ssh_exec', payload);
    const pending = await pendingApproval(test);
    await test.approvals.decide(pending.id, true, 'bot', undefined, pending.payloadHash);
    const outcome = await outcomePromise;
    expect(outcome.approval.decision?.duration).toBe('once');
  });

  it('expires with cancelled + expired after the 30-minute TTL', async () => {
    const test = await harness();
    const outcomePromise = test.approvals.request(IDENTITY, 'ssh_exec', sshPayload());
    await pendingApproval(test);
    expect(test.ttlDelays).toEqual([APPROVAL_TTL_MS]);
    test.fireTtl();
    const outcome = await outcomePromise;
    expect(outcome.decision).toBe('cancelled');
    expect(outcome.expired).toBe(true);
    expect(test.audits.some((entry) => entry.action === 'approval_timeout')).toBe(true);
  });
});

describe('ssh approval dedupe', () => {
  it('does not participate in the effect-ledger dedupe gate', async () => {
    const test = await harness();
    const effect: ToolCallEffectHooks = {
      escalate() {},
      noteApproval() {},
      approvalWaiting() {},
      approvalGranted() {},
      // A completed identical effect in the task chain would dedupe every other
      // kind (access / command / mcp_tool) — remote commands are not idempotent
      // and must still raise a card (design 65 §8.4 / §16.1-11).
      approvalGate: async () => ({
        verdict: 'completed',
        prior: {
          id: 'eff_1',
          status: 'completed',
          approvalId: null,
          summary: 'ssh host uptime',
          receipt: null,
          createdAt: 1,
          settledAt: 2,
        },
      }),
    };
    const outcomePromise = runInToolCall(
      async () => await test.approvals.request(IDENTITY, 'ssh_exec', sshPayload()),
      { effect },
    );
    const pending = await pendingApproval(test);
    expect(pending.status).toBe('pending');
    expect(pending.payload['priorEffect']).toBeUndefined();
    await test.approvals.decide(pending.id, false);
    const outcome = await outcomePromise;
    expect(outcome.decision).toBe('denied');
    expect(outcome.duplicate).toBeUndefined();
  });
});

describe('ssh_sftp approval', () => {
  it('bypass mode: auto-approves ssh_sftp without a card', async () => {
    const test = await harness({ mode: 'bypass' });
    const payload = {
      ...sshPayload(),
      operation: 'read',
      remotePath: '/srv/app/config.yml',
      command: undefined,
    };
    const outcome = await test.approvals.request(IDENTITY, 'ssh_sftp', payload);
    expect(outcome.decision).toBe('approved');
    expect(outcome.approval.autoApproved).toBe(true);
    expect(outcome.approval.decision).toMatchObject({ via: 'bypass' });
    expect(test.notifications).toEqual([]);
  });

  it('manual mode: cards and describes the file transfer without key material', async () => {
    const test = await harness();
    const payload = {
      ...sshPayload(),
      operation: 'read',
      remotePath: '/srv/app/config.yml',
      command: undefined,
    };
    const outcomePromise = test.approvals.request(IDENTITY, 'ssh_sftp', payload);
    const pending = await pendingApproval(test);
    expect(pending.kind).toBe('ssh_sftp');
    const description = test.notifications[0]?.description ?? '';
    expect(description).toContain('下载文件');
    expect(description).toContain('/srv/app/config.yml');
    expect(description).toContain('deploy@example.com:22');
    await test.approvals.decide(pending.id, false);
    const outcome = await outcomePromise;
    expect(outcome.decision).toBe('denied');
    expect(outcome.approval.autoApproved).toBe(false);
  });
});
