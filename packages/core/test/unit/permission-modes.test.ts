import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';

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
import { PermissionModeService } from '../../src/permissions/mode.js';
import { PermissionModeStore } from '../../src/permissions/mode-store.js';
import { runInToolCall } from '../../src/permissions/tool-call-scope.js';
import { AuditService } from '../../src/domain/audit.js';
import type { RunIdentity } from '../../src/agent/types.js';
import type { CoreLogger } from '../../src/infra/logger.js';
import type { Paths } from '../../src/infra/paths.js';
import type { PermissionMode } from '@kepcup/shared';

const dir = mkdtempSync(path.join(tmpdir(), 'permission-modes-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

const logger = { warn: () => {}, info: () => {}, error: () => {}, debug: () => {} };

async function services(
  options: {
    mode?: PermissionMode;
    sshFenceActive?: boolean;
    delegatorMode?: PermissionMode | null;
    decisionModel?: boolean;
  } = {},
) {
  const db: SqliteDatabase = openDatabase({
    path: path.join(dir, `main-${Math.random().toString(36).slice(2)}.db`),
    key: deriveKey(Buffer.alloc(32, 7), KEY_INFO.mainDb),
  });
  runMigrations(db, migrationsUrl('main'));
  const data = createSqliteDatabase(db);
  const clock = systemClock;
  const bots = new BotsService(data, clock);
  const conversations = new ConversationsService(data, clock);
  const messages = new MessagesService(data, clock);
  const bot = await bots.create({ identity: { name: 'Coder' } });
  const conversationId = (await conversations.openDirect(bot.id)).conversation.id;
  const identity: RunIdentity = {
    runId: 'run_modes',
    botId: bot.id,
    conversationId,
    loopType: 'task',
  };
  const mode = options.mode ?? 'manual';
  const delegatorMode = options.delegatorMode ?? null;
  let decisionCalls = 0;
  const auditLog = new AuditService({ db: data, clock });
  const approvals = new ApprovalsService({
    db: data,
    clock,
    logger: logger as unknown as CoreLogger,
    paths: { home: dir } as unknown as Paths,
    homeDir: dir,
    messages,
    conversations,
    bots,
    runs: { get: () => null, update: () => null } as never,
    secrets: { redact: (input: string) => input } as never,
    permissionMode: {
      effective: async () => ({ mode, source: 'conversation' }),
    },
    sshFence: { activeFor: async () => options.sshFenceActive === true },
    ...(delegatorMode !== null
      ? { delegatorPermission: async () => ({ mode: delegatorMode, botId: 'bot_delegator' }) }
      : {}),
    ...(options.decisionModel === true
      ? {
          permissionDecision: {
            decide: async () => {
              decisionCalls += 1;
              return {
                verdict: 'safe' as const,
                confidence: 0.99,
                reason: 'model says safe',
                provider: 'mock',
                model: 'mock-model',
                latencyMs: 1,
                cached: false,
              };
            },
          },
        }
      : {}),
    publish: () => {},
    notify: () => {},
    audit: (actor, action, detail) => void auditLog.record(actor, action, detail),
  });
  return {
    approvals,
    identity,
    messages,
    conversationId,
    auditLog,
    decisionCalls: () => decisionCalls,
  };
}

async function pendingStatus(
  approvals: ApprovalsService,
  identity: RunIdentity,
): Promise<string | undefined> {
  return (await approvals.list(identity.conversationId ?? undefined))[0]?.status;
}

describe('bypass level decisions', () => {
  it('auto-approves access without a blocking card and records the level', async () => {
    const { approvals, identity } = await services({ mode: 'bypass' });
    const outcome = await approvals.request(identity, 'access', {
      path: '/tmp/somewhere',
      access: 'write',
      reason: 'build',
      sensitive: false,
    });
    expect(outcome.decision).toBe('approved');
    expect(outcome.approval.autoApproved).toBe(true);
    expect(outcome.approval.decision).toMatchObject({ duration: 'once', via: 'bypass' });
  });

  it('auto-approves a command that only reads the app data directory (D155)', async () => {
    const { approvals, identity } = await services({ mode: 'bypass' });
    const outcome = await approvals.request(identity, 'command', {
      command: `cat ${path.join(dir, 'main.db')}`,
      cwd: dir,
      reason: '',
      confirmModeReason: 'no sandbox',
    });
    expect(outcome.decision).toBe('approved');
    expect(outcome.approval.status).toBe('approved');
  });

  it('decides formerly human-only kinds without a card (blacklist mode)', async () => {
    const { approvals, identity } = await services({ mode: 'bypass' });
    const submitted = await approvals.submitNonBlocking(
      identity,
      'mail_send',
      { to: ['a@b.c'] },
      () => {},
    );
    expect(submitted.status).toBe('approved');
    expect(submitted.autoApproved).toBe(true);
    expect(submitted.decision).toMatchObject({ via: 'bypass' });
  });

  it('refuses a blacklisted command with the reason (no card)', async () => {
    const { approvals, identity, auditLog } = await services({ mode: 'bypass' });
    await expect(
      approvals.request(identity, 'command', {
        command: 'rm -rf /',
        cwd: dir,
        reason: '',
        confirmModeReason: 'no sandbox',
      }),
    ).rejects.toMatchObject({
      code: 'CATASTROPHIC_COMMAND',
      message: expect.stringContaining('灾难性'),
    });
    const rows = await auditLog.listByConversation(identity.conversationId!);
    expect(
      rows.some((row) => row.action === 'approval_auto' && row.detail['refused'] === true),
    ).toBe(true);
    expect(
      (await approvals.list(identity.conversationId ?? undefined)).some(
        (approval) => approval.status === 'pending',
      ),
    ).toBe(false);
  });

  it('refuses a command that hits the SSH fence in bypass (SSH_FENCE, no card)', async () => {
    const { approvals, identity } = await services({ mode: 'bypass', sshFenceActive: true });
    await expect(
      approvals.request(identity, 'command', {
        command: 'scp a.txt host:/tmp/a.txt',
        cwd: dir,
        reason: '',
        confirmModeReason: 'no sandbox',
      }),
    ).rejects.toMatchObject({ code: 'SSH_FENCE' });
    expect(
      (await approvals.list(identity.conversationId ?? undefined)).some(
        (approval) => approval.status === 'pending',
      ),
    ).toBe(false);
  });

  it('refuses a completed non-MCP repeat with the completed reason (not uncertain) in bypass', async () => {
    const { approvals, identity, auditLog } = await services({ mode: 'bypass' });
    const gate = {
      verdict: 'repeat' as const,
      prior: {
        id: 'eff_1',
        status: 'completed',
        approvalId: null,
        summary: 'unsandboxed git-remote push',
        receipt: null,
        createdAt: 1,
        settledAt: 2,
      },
    };
    await expect(
      runInToolCall(
        () =>
          approvals.request(identity, 'unsandboxed', {
            command: 'make deploy',
            cwd: dir,
            reason: 'deploy',
          }),
        {
          effect: {
            escalate: () => {},
            noteApproval: () => {},
            approvalGate: async () => gate,
          },
        },
      ),
    ).rejects.toMatchObject({
      code: 'DUPLICATE_EFFECT',
      message: expect.stringContaining('已完成'),
    });
    const rows = await auditLog.listByConversation(identity.conversationId!);
    const auto = rows.find(
      (row) => row.action === 'approval_auto' && row.detail['refused'] === true,
    );
    expect(auto?.detail['category']).toBe('completed-prior-effect');
    expect(String(auto?.detail['reason'])).toContain('已完成');
    expect(
      (await approvals.list(identity.conversationId ?? undefined)).some(
        (approval) => approval.status === 'pending',
      ),
    ).toBe(false);
  });

  it('refuses an uncertain prior effect in bypass without replaying (uncertain reason)', async () => {
    const { approvals, identity, auditLog } = await services({ mode: 'bypass' });
    const gate = {
      verdict: 'uncertain' as const,
      prior: {
        id: 'eff_2',
        status: 'uncertain',
        approvalId: null,
        summary: 'unsandboxed deploy',
        receipt: null,
        createdAt: 1,
        settledAt: null,
      },
    };
    await expect(
      runInToolCall(
        () =>
          approvals.request(identity, 'unsandboxed', {
            command: 'make deploy',
            cwd: dir,
            reason: 'deploy',
          }),
        {
          effect: {
            escalate: () => {},
            noteApproval: () => {},
            approvalGate: async () => gate,
          },
        },
      ),
    ).rejects.toMatchObject({
      code: 'DUPLICATE_EFFECT',
      message: expect.stringContaining('结果未知'),
    });
    const rows = await auditLog.listByConversation(identity.conversationId!);
    const auto = rows.find(
      (row) => row.action === 'approval_auto' && row.detail['refused'] === true,
    );
    expect(auto?.detail['category']).toBe('uncertain-prior-effect');
  });

  it('auto-approves a non-blacklisted command even when tainted or requiring a human', async () => {
    const { approvals, identity } = await services({ mode: 'bypass' });
    const outcome = await approvals.request(
      identity,
      'command',
      { command: 'echo ok', cwd: dir, reason: '', confirmModeReason: 'no sandbox', tainted: true },
      { requireHuman: true },
    );
    expect(outcome.decision).toBe('approved');
    expect(outcome.approval.decision).toMatchObject({ via: 'bypass' });
  });

  it('keeps the human card for UI-initiated MCP writes (origin app_ui)', async () => {
    const { approvals, identity } = await services({ mode: 'bypass' });
    const pending = approvals.request(
      identity,
      'mcp_tool',
      {
        serverId: 's',
        serverName: 'S',
        toolName: 't',
        argsSummary: '{}',
        risk: 'write',
        origin: 'app_ui',
      },
      { requireHuman: true },
    );
    await vi.waitFor(async () => expect(await pendingStatus(approvals, identity)).toBe('pending'));
    const id = (await approvals.list(identity.conversationId ?? undefined))[0]?.id ?? '';
    await approvals.decide(id, false);
    expect((await pending).decision).toBe('denied');
  });
});

describe('委托第二轮机：执行方 B 要弹卡时按发起方 A 的档位裁决', () => {
  const unsandboxed = {
    command: 'pnpm --filter @kepcup/desktop typecheck 2>&1 | tail -40',
    cwd: dir,
    reason: 'desktop 包 typecheck：验证改动无类型错误',
  };

  it('B 非完全控制 + A 完全控制：非黑名单的沙箱外执行直接放行，不出卡', async () => {
    const { approvals, identity, auditLog } = await services({
      mode: 'manual',
      delegatorMode: 'bypass',
    });
    const outcome = await approvals.request(identity, 'unsandboxed', unsandboxed);
    expect(outcome.decision).toBe('approved');
    expect(outcome.approval.autoApproved).toBe(true);
    expect(outcome.approval.decision).toMatchObject({ via: 'bypass' });
    const rows = await auditLog.listByConversation(identity.conversationId!);
    expect(
      rows.find((row) => row.action === 'approval_auto' && row.detail['approved'] === true)?.detail,
    ).toMatchObject({ via: 'bypass', delegatedByBotId: 'bot_delegator' });
    expect(
      (await approvals.list(identity.conversationId ?? undefined)).some(
        (approval) => approval.status === 'pending',
      ),
    ).toBe(false);
  });

  it('B 非完全控制 + A 完全控制、命令命中黑名单：直接拒绝并写明发起方，不出卡', async () => {
    const { approvals, identity, auditLog } = await services({
      mode: 'manual',
      delegatorMode: 'bypass',
    });
    await expect(
      approvals.request(identity, 'unsandboxed', { command: 'rm -rf /', cwd: dir, reason: 'x' }),
    ).rejects.toMatchObject({
      code: 'CATASTROPHIC_COMMAND',
      message: expect.stringContaining('灾难性'),
    });
    expect(
      (await approvals.list(identity.conversationId ?? undefined)).some(
        (approval) => approval.status === 'pending',
      ),
    ).toBe(false);
    const rows = await auditLog.listByConversation(identity.conversationId!);
    const refused = rows.find(
      (row) => row.action === 'approval_auto' && row.detail['refused'] === true,
    );
    expect(refused?.detail).toMatchObject({ via: 'bypass', delegatedByBotId: 'bot_delegator' });
  });

  it('A 非完全控制（manual）：仍按 B 自己的档位出卡等用户', async () => {
    const { approvals, identity } = await services({ mode: 'manual', delegatorMode: 'manual' });
    void approvals.request(identity, 'unsandboxed', unsandboxed);
    await vi.waitFor(async () => expect(await pendingStatus(approvals, identity)).toBe('pending'));
  });

  it('无发起方归属（delegatorPermission 未返回 bypass）：维持原流程出卡', async () => {
    const { approvals, identity } = await services({ mode: 'manual' });
    void approvals.request(identity, 'unsandboxed', unsandboxed);
    await vi.waitFor(async () => expect(await pendingStatus(approvals, identity)).toBe('pending'));
  });

  it('A 完全控制也不越过 app_ui 界面发起 MCP 写操作的人工确认', async () => {
    const { approvals, identity } = await services({ mode: 'manual', delegatorMode: 'bypass' });
    const pending = approvals.request(
      identity,
      'mcp_tool',
      {
        serverId: 's',
        serverName: 'S',
        toolName: 't',
        argsSummary: '{}',
        risk: 'write',
        origin: 'app_ui',
      },
      { requireHuman: true },
    );
    await vi.waitFor(async () => expect(await pendingStatus(approvals, identity)).toBe('pending'));
    const id = (await approvals.list(identity.conversationId ?? undefined))[0]?.id ?? '';
    await approvals.decide(id, false);
    expect((await pending).decision).toBe('denied');
  });

  it('第二轮机排在决策模型之前：A 完全控制时先按第二轮机裁决，不调用决策模型', async () => {
    const { approvals, identity, decisionCalls } = await services({
      mode: 'manual',
      delegatorMode: 'bypass',
      decisionModel: true,
    });
    const outcome = await approvals.request(identity, 'unsandboxed', unsandboxed);
    expect(outcome.decision).toBe('approved');
    expect(outcome.approval.decision).toMatchObject({ via: 'bypass' });
    expect(decisionCalls()).toBe(0);
  });

  it('发起方为自动授权（auto）时不算第二轮机来源：仍按执行方档位出卡', async () => {
    const { approvals, identity } = await services({ mode: 'manual', delegatorMode: 'auto' });
    void approvals.request(identity, 'unsandboxed', unsandboxed);
    await vi.waitFor(async () => expect(await pendingStatus(approvals, identity)).toBe('pending'));
  });

  it('第二轮机命中去重门：拒绝并记录 delegatedByBotId，文案写明委托发起方完全控制档', async () => {
    const { approvals, identity, auditLog } = await services({
      mode: 'manual',
      delegatorMode: 'bypass',
    });
    const gate = {
      verdict: 'repeat' as const,
      prior: {
        id: 'eff_1',
        status: 'completed',
        approvalId: null,
        summary: 'unsandboxed typecheck',
        receipt: null,
        createdAt: 1,
        settledAt: 2,
      },
    };
    await expect(
      runInToolCall(
        () =>
          approvals.request(identity, 'unsandboxed', {
            command: 'pnpm --filter @kepcup/desktop typecheck',
            cwd: dir,
            reason: 'typecheck',
          }),
        {
          effect: {
            escalate: () => {},
            noteApproval: () => {},
            approvalGate: async () => gate,
          },
        },
      ),
    ).rejects.toMatchObject({
      code: 'DUPLICATE_EFFECT',
      message: expect.stringContaining('委托发起方'),
    });
    const rows = await auditLog.listByConversation(identity.conversationId!);
    const refused = rows.find(
      (row) => row.action === 'approval_auto' && row.detail['refused'] === true,
    );
    expect(refused?.detail).toMatchObject({
      via: 'bypass',
      delegatedByBotId: 'bot_delegator',
      category: 'completed-prior-effect',
    });
    expect(String(refused?.detail['reason'])).toContain('委托发起方');
  });

  it('第二轮机覆盖 egress / mcp_tool 类别的审计标注', async () => {
    const { approvals, identity, auditLog } = await services({
      mode: 'manual',
      delegatorMode: 'bypass',
    });
    const egress = await approvals.request(identity, 'egress', {
      channel: 'web',
      target: 'https://example.com/api',
      reason: 'publish',
    });
    expect(egress.decision).toBe('approved');
    expect(egress.approval.decision).toMatchObject({ via: 'bypass' });
    const mcp = await approvals.request(identity, 'mcp_tool', {
      serverId: 's',
      serverName: 'S',
      toolName: 't',
      argsSummary: '{}',
      risk: 'write',
    });
    expect(mcp.decision).toBe('approved');
    const rows = await auditLog.listByConversation(identity.conversationId!);
    expect(
      rows.find(
        (row) => row.action === 'egress_tainted' && row.detail['approvalId'] === egress.approval.id,
      )?.detail,
    ).toMatchObject({ via: 'bypass', delegatedByBotId: 'bot_delegator' });
    expect(
      rows.find(
        (row) => row.action === 'approval_auto' && row.detail['approvalId'] === mcp.approval.id,
      )?.detail,
    ).toMatchObject({ via: 'bypass', delegatedByBotId: 'bot_delegator' });
  });

  it('M2：submitNonBlocking 也走第二轮机（执行方要建卡、发起方完全控制 → 直接放行）', async () => {
    const { approvals, identity, auditLog } = await services({
      mode: 'manual',
      delegatorMode: 'bypass',
    });
    let decided: string | null = null;
    const approval = await approvals.submitNonBlocking(
      identity,
      'environment',
      { needs: ['node'], reason: 'install node' },
      (outcome) => {
        decided = outcome.decision;
      },
    );
    expect(approval.status).toBe('approved');
    expect(approval.autoApproved).toBe(true);
    expect(approval.decision).toMatchObject({ via: 'bypass' });
    expect(decided).toBe('approved');
    const rows = await auditLog.listByConversation(identity.conversationId!);
    expect(
      rows.find((row) => row.action === 'approval_auto' && row.detail['approvalId'] === approval.id)
        ?.detail,
    ).toMatchObject({ via: 'bypass', delegatedByBotId: 'bot_delegator' });
  });

  it('M2：submitNonBlocking 的第二轮机同样按黑名单拒绝（不出卡）', async () => {
    const { approvals, identity } = await services({
      mode: 'manual',
      delegatorMode: 'bypass',
    });
    await expect(
      approvals.submitNonBlocking(
        identity,
        'unsandboxed',
        { command: 'rm -rf /', cwd: dir, reason: 'x' },
        () => {},
      ),
    ).rejects.toMatchObject({ code: 'CATASTROPHIC_COMMAND' });
    expect(
      (await approvals.list(identity.conversationId ?? undefined)).some(
        (approval) => approval.status === 'pending',
      ),
    ).toBe(false);
  });

  it('M2：submitNonBlocking 保留 app_ui + requireHuman 的人工确认例外', async () => {
    const { approvals, identity } = await services({
      mode: 'manual',
      delegatorMode: 'bypass',
    });
    const approval = await approvals.submitNonBlocking(
      identity,
      'mcp_tool',
      {
        serverId: 's',
        serverName: 'S',
        toolName: 't',
        argsSummary: '{}',
        risk: 'write',
        origin: 'app_ui',
      },
      () => {},
      { requireHuman: true },
    );
    expect(approval.status).toBe('pending');
  });
});

describe('auto level decisions', () => {
  it('auto-approves file access and records the level', async () => {
    const { approvals, identity } = await services({ mode: 'auto' });
    const outcome = await approvals.request(identity, 'access', {
      path: '/tmp/somewhere',
      access: 'write',
      reason: 'build',
      sensitive: false,
    });
    expect(outcome.decision).toBe('approved');
    expect(outcome.approval.decision).toMatchObject({ duration: 'once', via: 'auto' });
  });

  it('still asks for commands and MCP tools', async () => {
    const { approvals, identity } = await services({ mode: 'auto' });
    // D145 M2：同一 run 的审批卡按 run 排队（ApprovalsService.#queuedCard）——
    // 并发的第二张卡在前一张 resolve 之后才出现；第一张仍同步可见。
    const pendingOf = async (kind: string): Promise<string | null> =>
      (await approvals.list(identity.conversationId ?? undefined)).find(
        (a) => a.status === 'pending' && a.kind === kind,
      )?.id ?? null;
    const command = approvals.request(identity, 'command', {
      command: 'make install',
      cwd: dir,
      reason: '',
      confirmModeReason: 'no sandbox',
    });
    const mcp = approvals.request(identity, 'mcp_tool', {
      server: 'github',
      tool: 'create_issue',
      args: {},
      risk: 'write',
    });
    // Async DB access: let the first card land before asserting the queue.
    await vi.waitFor(async () => expect(await pendingOf('command')).not.toBeNull());
    expect(await pendingOf('mcp_tool')).toBeNull();
    await approvals.decide((await pendingOf('command')) ?? '', true, 'once');
    await command;
    await vi.waitFor(async () => expect(await pendingOf('mcp_tool')).not.toBeNull());
    await approvals.decide((await pendingOf('mcp_tool')) ?? '', true, 'once');
    expect((await mcp).decision).toBe('approved');
  });
});

describe('manual level decisions', () => {
  it('asks before outside-workspace writes', async () => {
    const { approvals, identity } = await services();
    void approvals.request(identity, 'access', {
      path: '/tmp/somewhere',
      access: 'write',
      reason: 'build',
      sensitive: false,
    });
    await vi.waitFor(async () => expect(await pendingStatus(approvals, identity)).toBe('pending'));
  });
});

describe('egress_tainted audit source', () => {
  const egress = { channel: 'web_fetch', target: 'https://example.com/out', summary: '外发' };

  it('bypass auto-approval keeps the audit row but is excluded from summary and clear', async () => {
    const { approvals, identity, conversationId, auditLog } = await services({ mode: 'bypass' });
    const outcome = await approvals.request(identity, 'egress', egress);
    expect(outcome.decision).toBe('approved');
    expect(outcome.approval.decision).toMatchObject({ via: 'bypass' });
    const botId = identity.botId!;
    await vi.waitFor(async () => {
      const rows = await auditLog.listByConversation(conversationId);
      expect(rows.some((entry) => entry.action === 'egress_tainted')).toBe(true);
    });
    const row = (await auditLog.listByConversation(conversationId)).find(
      (entry) => entry.action === 'egress_tainted',
    );
    expect(row!.detail).toMatchObject({
      via: 'bypass',
      approved: true,
      channel: 'web_fetch',
      target: egress.target,
    });
    expect(await auditLog.egressTainted(botId)).toMatchObject({
      total: 0,
      refused: 0,
      recent: [],
    });
    expect(await auditLog.clearEgressTainted(botId)).toBe(0);
    expect(
      (await auditLog.listByConversation(conversationId)).filter(
        (entry) => entry.action === 'egress_tainted',
      ),
    ).toHaveLength(1);
  });

  it('legacy unattended rows (via unattended / missing) are still counted and cleared', async () => {
    const { identity, conversationId, auditLog } = await services({ mode: 'manual' });
    const botId = identity.botId!;
    await auditLog.record(identity, 'egress_tainted', {
      via: 'unattended',
      approved: true,
      channel: 'web_fetch',
      target: egress.target,
    });
    await auditLog.record(identity, 'egress_tainted', {
      approved: true,
      channel: 'web_fetch',
      target: egress.target,
    });
    const summary = await auditLog.egressTainted(botId);
    expect(summary).toMatchObject({ total: 2, refused: 0 });
    expect(await auditLog.clearEgressTainted(botId)).toBe(2);
    expect((await auditLog.egressTainted(botId)).total).toBe(0);
    expect(
      (await auditLog.listByConversation(conversationId)).filter(
        (entry) => entry.action === 'egress_tainted',
      ),
    ).toHaveLength(0);
  });
});

describe('PermissionModeService', () => {
  function modeService(options: { scopes?: Record<string, string> } = {}) {
    let now = 1_000;
    const published: string[] = [];
    const mode = new PermissionModeService({
      clock: { now: () => now } as never,
      logger: logger as unknown as CoreLogger,
      publish: (state) => published.push(state.mode),
      ...(options.scopes !== undefined
        ? { resolveScope: async (id: string) => options.scopes![id] ?? id }
        : {}),
    });
    return {
      mode,
      published,
      advance: (ms: number) => {
        now += ms;
      },
      now: () => now,
    };
  }

  it('defaults to manual, needs acknowledgement and expires', async () => {
    const h = modeService();
    expect(await h.mode.get('conv')).toMatchObject({ mode: 'manual' });
    await expect(h.mode.set({ conversationId: 'conv', mode: 'bypass' })).rejects.toThrow();
    await expect(h.mode.set({ conversationId: 'conv', mode: 'auto' })).rejects.toThrow();
    const enabled = await h.mode.set({
      conversationId: 'conv',
      mode: 'bypass',
      acknowledgeRisk: true,
      hours: 1,
    });
    expect(enabled.mode).toBe('bypass');
    expect(await h.mode.isBypass('conv')).toBe(true);
    h.advance(3_600_001);
    expect(await h.mode.isBypass('conv')).toBe(false);
    // 过期发布延后（异步存储/读路径），这里等它落地。
    await vi.waitFor(() => expect(h.published).toContain('manual'));
  });

  it('is per conversation and resets on clearAll', async () => {
    const h = modeService();
    await h.mode.set({ conversationId: 'a', mode: 'auto', acknowledgeRisk: true });
    expect(await h.mode.modeOf('a')).toBe('auto');
    expect(await h.mode.modeOf('b')).toBe('manual');
    h.mode.clearAll();
    expect(await h.mode.modeOf('a')).toBe('manual');
  });

  it('delegated and card conversations inherit their origin scope', async () => {
    const h = modeService({ scopes: { exchange: 'origin', card: 'project' } });
    await h.mode.set({ conversationId: 'origin', mode: 'bypass', acknowledgeRisk: true });
    await h.mode.set({ conversationId: 'project', mode: 'auto', acknowledgeRisk: true });

    expect(await h.mode.effective('exchange')).toMatchObject({
      mode: 'bypass',
      inheritedFrom: 'origin',
    });
    expect(await h.mode.effective('card')).toMatchObject({
      mode: 'auto',
      inheritedFrom: 'project',
    });
    expect((await h.mode.effective('project')).inheritedFrom).toBeNull();

    // A level set through an inheriting conversation belongs to its scope.
    await h.mode.set({ conversationId: 'exchange', mode: 'manual' });
    expect(await h.mode.modeOf('origin')).toBe('manual');
  });
});

/**
 * main 0090：提升后的档位按对话落库。每个用例用同一份 main.db + store，用
 * `build()` 新建服务实例模拟进程重启；真实对话行满足 FK。
 */
describe('PermissionModeService persistence (main 0090)', () => {
  async function persistent() {
    const db: SqliteDatabase = openDatabase({
      path: path.join(dir, `main-${Math.random().toString(36).slice(2)}.db`),
      key: deriveKey(Buffer.alloc(32, 7), KEY_INFO.mainDb),
    });
    runMigrations(db, migrationsUrl('main'));
    const data = createSqliteDatabase(db);
    const bots = new BotsService(data, systemClock);
    const conversations = new ConversationsService(data, systemClock);
    const botA = await bots.create({ identity: { name: '持久化甲' } });
    const botB = await bots.create({ identity: { name: '持久化乙' } });
    const conversationA = (await conversations.openDirect(botA.id)).conversation.id;
    const conversationB = (await conversations.openDirect(botB.id)).conversation.id;
    const store = new PermissionModeStore(data);
    let now = 1_000_000;
    const build = (
      options: {
        ceiling?: PermissionMode;
        scopes?: Record<string, string>;
      } = {},
    ) =>
      new PermissionModeService({
        clock: { now: () => now } as never,
        logger: logger as unknown as CoreLogger,
        publish: () => {},
        store,
        ...(options.ceiling !== undefined ? { ceiling: options.ceiling } : {}),
        ...(options.scopes !== undefined
          ? { resolveScope: async (id: string) => options.scopes![id] ?? id }
          : {}),
      });
    return {
      db,
      store,
      build,
      conversationA,
      conversationB,
      advance: (ms: number) => {
        now += ms;
      },
    };
  }

  it('restores auto / bypass after a restart', async () => {
    const h = await persistent();
    await h.build().set({ conversationId: h.conversationA, mode: 'auto', acknowledgeRisk: true });
    await h.build().set({ conversationId: h.conversationB, mode: 'bypass', acknowledgeRisk: true });

    const restarted = h.build();
    expect(await restarted.get(h.conversationA)).toMatchObject({ mode: 'auto' });
    expect(await restarted.get(h.conversationB)).toMatchObject({ mode: 'bypass' });
  });

  it('restores an unexpired time box and drops it once expired', async () => {
    const h = await persistent();
    await h.build().set({
      conversationId: h.conversationA,
      mode: 'auto',
      acknowledgeRisk: true,
      hours: 1,
    });
    h.advance(3_600_000 - 1);
    expect((await h.build().get(h.conversationA)).mode).toBe('auto');

    h.advance(2);
    const restarted = h.build();
    expect((await restarted.get(h.conversationA)).mode).toBe('manual');
    expect(await h.store.list()).toEqual([]);
  });

  it('manual removes the row so a restart stays manual', async () => {
    const h = await persistent();
    const first = h.build();
    await first.set({ conversationId: h.conversationA, mode: 'auto', acknowledgeRisk: true });
    expect(await h.store.list()).toHaveLength(1);

    await first.set({ conversationId: h.conversationA, mode: 'manual' });
    expect(await h.store.list()).toEqual([]);
    expect((await h.build().get(h.conversationA)).mode).toBe('manual');
  });

  it('writes inherited scopes to the origin conversation and inherits after restart', async () => {
    // 交换 / 卡片会话在库里没有自己的行：set 经 resolveScope 落到发起对话。
    const h = await persistent();
    const scopes = { conv_exchange: h.conversationA, conv_card: h.conversationA };
    await h.build({ scopes }).set({
      conversationId: 'conv_exchange',
      mode: 'auto',
      acknowledgeRisk: true,
    });
    expect(await h.store.list()).toMatchObject([{ conversationId: h.conversationA, mode: 'auto' }]);

    const restarted = h.build({ scopes });
    expect(await restarted.effective('conv_exchange')).toMatchObject({
      mode: 'auto',
      inheritedFrom: h.conversationA,
    });
    expect(await restarted.effective('conv_card')).toMatchObject({
      mode: 'auto',
      inheritedFrom: h.conversationA,
    });
    expect((await restarted.get(h.conversationA)).mode).toBe('auto');
  });

  it('drops a stored level above the host ceiling on startup', async () => {
    const h = await persistent();
    await h.store.upsert({
      conversationId: h.conversationA,
      mode: 'bypass',
      enabledAt: 1,
      until: null,
      updatedAt: 1,
    });
    const restarted = h.build({ ceiling: 'auto' });
    expect((await restarted.get(h.conversationA)).mode).toBe('manual');
    expect(await h.store.list()).toEqual([]);
  });

  it('keeps the elevated level when the manual downgrade cannot be stored', async () => {
    const h = await persistent();
    await h.build().set({ conversationId: h.conversationA, mode: 'auto', acknowledgeRisk: true });

    const failing = {
      list: async () => h.store.list(),
      upsert: async (record: Parameters<PermissionModeStore['upsert']>[0]) =>
        h.store.upsert(record),
      delete: () => {
        throw new Error('db busy');
      },
    } as unknown as PermissionModeStore;
    const service = new PermissionModeService({
      clock: { now: () => 2_000_000 } as never,
      logger: logger as unknown as CoreLogger,
      publish: () => {},
      store: failing,
    });

    await expect(service.set({ conversationId: h.conversationA, mode: 'manual' })).rejects.toThrow(
      'db busy',
    );
    // 内存与库都停在 auto：重启不会静默恢复成 auto，也不会假装已降级。
    expect((await service.get(h.conversationA)).mode).toBe('auto');
    expect(await h.store.list()).toMatchObject([{ mode: 'auto' }]);
  });

  it('starts from manual when the store cannot be read', async () => {
    const broken = {
      list: () => {
        throw new Error('db busy');
      },
      upsert: () => {},
      delete: () => 0,
    } as unknown as PermissionModeStore;
    const service = new PermissionModeService({
      clock: { now: () => 0 } as never,
      logger: logger as unknown as CoreLogger,
      publish: () => {},
      store: broken,
    });
    expect((await service.get('conv_unknown')).mode).toBe('manual');
  });

  it('migration 0090 stores rows and cascades on conversation delete', async () => {
    const h = await persistent();
    await h.store.upsert({
      conversationId: h.conversationA,
      mode: 'auto',
      enabledAt: 1_000,
      until: null,
      updatedAt: 1_000,
    });
    expect(await h.store.list()).toHaveLength(1);

    h.db.prepare('delete from conversations where id = ?').run(h.conversationA);
    expect(await h.store.list()).toEqual([]);
  });

  it('D157: resolveScope receives the run context and inherits a bot_direct pair conversation per run', async () => {
    const seen: Array<{ conversationId: string; context: unknown }> = [];
    const mode = new PermissionModeService({
      clock: systemClock,
      logger: logger as unknown as CoreLogger,
      publish: () => {},
      resolveScope: async (conversationId, context) => {
        seen.push({ conversationId, context });
        return conversationId === 'conv_pair' ? 'conv_origin' : conversationId;
      },
    });
    await mode.set({
      conversationId: 'conv_origin',
      mode: 'auto',
      acknowledgeRisk: true,
    });
    const effective = await mode.effective('conv_pair', { runId: 'run_b1', botId: 'bot_b' });
    expect(effective.mode).toBe('auto');
    expect(effective.inheritedFrom).toBe('conv_origin');
    expect(
      seen.some(
        (entry) =>
          entry.conversationId === 'conv_pair' &&
          (entry.context as { runId?: string; botId?: string }).runId === 'run_b1' &&
          (entry.context as { botId?: string }).botId === 'bot_b',
      ),
    ).toBe(true);
    expect(await mode.isBypass('conv_pair', { runId: 'run_x', botId: 'bot_b' })).toBe(false);
  });
});
