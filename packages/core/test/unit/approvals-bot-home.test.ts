import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { Run } from '@kepcup/shared';
import { openDatabase, type SqliteDatabase } from '../../src/infra/db.js';
import { createSqliteDatabase } from '../../src/data/sqlite.js';
import { deriveKey, KEY_INFO } from '../../src/infra/crypto.js';
import { runMigrations } from '../../src/infra/migrate.js';
import { migrationsUrl } from '../../src/start.js';
import { systemClock } from '../../src/infra/clock.js';
import { botHomePath, resolvePaths, workspacePathFor } from '../../src/infra/paths.js';
import { BotsService } from '../../src/domain/bots.js';
import { ConversationsService } from '../../src/domain/conversations.js';
import { MessagesService } from '../../src/domain/messages.js';
import { ApprovalsService } from '../../src/permissions/approvals.js';
import type { RunIdentity } from '../../src/agent/types.js';
import type { CoreLogger } from '../../src/infra/logger.js';

const dir = mkdtempSync(path.join(tmpdir(), 'approvals-bot-home-'));
let sharedDb: SqliteDatabase;

beforeAll(() => {
  sharedDb = openDatabase({
    path: path.join(dir, 'main.db'),
    key: deriveKey(Buffer.alloc(32, 9), KEY_INFO.mainDb),
  });
  runMigrations(sharedDb, migrationsUrl('main'));
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

const logger = { warn: () => {}, info: () => {}, error: () => {}, debug: () => {} };

function taskRow(taskCwd: string | null): Run {
  return {
    loopType: 'task',
    status: 'running',
    taskWrites: true,
    taskCwd,
  } as unknown as Run;
}

/**
 * Unattended auto-decisions route through `#autoDecideSync`; `bypass` is the
 * tier that decides `command` kinds, and `source: 'unattended'` keeps the
 * decision path identical to the real unattended switch.
 */
async function services(getTaskCwd: (identity: RunIdentity) => string | null, trusted = false) {
  const data = createSqliteDatabase(sharedDb);
  const clock = systemClock;
  const bots = new BotsService(data, clock);
  const conversations = new ConversationsService(data, clock);
  const messages = new MessagesService(data, clock);
  const bot = await bots.create({ identity: { name: 'Home', bio: '' } });
  const conversationId = (await conversations.openDirect(bot.id)).conversation.id;
  const identity: RunIdentity = {
    runId: 'run_home_floor',
    botId: bot.id,
    conversationId,
    loopType: 'task',
  };
  const approvals = new ApprovalsService({
    db: data,
    clock,
    logger: logger as unknown as CoreLogger,
    paths: resolvePaths(dir),
    homeDir: dir,
    messages,
    conversations,
    bots,
    runs: { get: () => null, update: () => null } as never,
    owningTask: async (identity) => taskRow(getTaskCwd(identity)),
    // D154 补充 2: strict D154 §5.3 unless the case opts into trust.
    botHomeTrusted: async () => trusted,
    secrets: { redact: (input: string) => input } as never,
    permissionMode: { effective: async () => ({ mode: 'bypass', source: 'unattended' }) },
    publish: () => {},
    notify: () => {},
    audit: () => {},
  });
  return { approvals, identity, bot };
}

describe('unattended command / agent_tool decisions around the data directory (D155 / D154)', () => {
  it('auto-approves a workdir task’s command that touches the home (D155: no command floor)', async () => {
    const workdir = path.join(dir, 'user-workdir');
    mkdirSync(workdir, { recursive: true });
    const { approvals, identity, bot } = await services(() => workdir);
    const homeForBot = botHomePath(resolvePaths(dir), bot.id);
    const outcome = await approvals.request(identity, 'command', {
      command: `ls ${homeForBot}`,
      cwd: workdir,
      reason: '检查',
      confirmModeReason: 'no sandbox',
    });
    expect(outcome.decision).toBe('approved');
    expect(outcome.approval.autoApproved).toBe(true);
  });

  it('auto-approves a home task’s command that touches the home', async () => {
    let taskCwd: string | null = null;
    const { approvals, identity, bot } = await services(() => taskCwd);
    const homeForBot = botHomePath(resolvePaths(dir), bot.id);
    mkdirSync(homeForBot, { recursive: true });
    taskCwd = homeForBot;
    const outcome = await approvals.request(identity, 'command', {
      command: `ls ${homeForBot}`,
      cwd: homeForBot,
      reason: '检查',
      confirmModeReason: 'no sandbox',
    });
    expect(outcome.decision).toBe('approved');
    expect(outcome.approval.autoApproved).toBe(true);
  });

  it('auto-approves a workspace task’s command that touches the home (D155)', async () => {
    let taskCwd: string | null = null;
    const scoped = await services(() => taskCwd);
    const workspace = workspacePathFor(
      resolvePaths(dir),
      scoped.bot.id,
      scoped.identity.conversationId ?? '',
    );
    taskCwd = workspace;
    const homeForBot = botHomePath(resolvePaths(dir), scoped.bot.id);
    const outcome = await scoped.approvals.request(scoped.identity, 'command', {
      command: `ls ${homeForBot}`,
      cwd: workspace,
      reason: '检查',
      confirmModeReason: 'no sandbox',
    });
    expect(outcome.decision).toBe('approved');
  });

  it('auto-approves a turn command that touches the home (D155)', async () => {
    const workdir = path.join(dir, 'user-workdir');
    mkdirSync(workdir, { recursive: true });
    // A turn has no owning task, so the home never joins the exemption.
    const scoped = await services((identity) => (identity.loopType === 'task' ? workdir : null));
    const homeForBot = botHomePath(resolvePaths(dir), scoped.bot.id);
    const turn = { ...scoped.identity, loopType: 'turn' as const };
    const outcome = await scoped.approvals.request(turn, 'command', {
      command: `ls ${homeForBot}`,
      cwd: workdir,
      reason: '检查',
      confirmModeReason: 'no sandbox',
    });
    expect(outcome.decision).toBe('approved');
  });

  it('auto-approves an agent_tool location inside the home for a home task', async () => {
    let taskCwd: string | null = null;
    const scoped = await services(() => taskCwd);
    const homeForBot = botHomePath(resolvePaths(dir), scoped.bot.id);
    mkdirSync(homeForBot, { recursive: true });
    taskCwd = homeForBot;
    const outcome = await scoped.approvals.request(scoped.identity, 'agent_tool', {
      agentId: 'agent_1',
      agentName: 'Agent',
      title: 'Edit',
      kind: 'read',
      toolKind: 'read',
      access: 'read',
      locations: [path.join(homeForBot, 'notes.txt')],
      cwd: homeForBot,
      reason: '测试',
    });
    expect(outcome.decision).toBe('approved');
  });

  it('refuses an agent_tool location inside the home for a non-home task', async () => {
    const workdir = path.join(dir, 'user-workdir');
    mkdirSync(workdir, { recursive: true });
    const scoped = await services(() => workdir);
    const homeForBot = botHomePath(resolvePaths(dir), scoped.bot.id);
    const outcome = await scoped.approvals.request(scoped.identity, 'agent_tool', {
      agentId: 'agent_1',
      agentName: 'Agent',
      title: 'Edit',
      kind: 'read',
      toolKind: 'read',
      access: 'read',
      locations: [path.join(homeForBot, 'notes.txt')],
      cwd: workdir,
      reason: '测试',
    });
    expect(outcome.decision).toBe('denied');
  });

  it('auto-approves an unsandboxed command that touches the data directory (D155)', async () => {
    const workdir = path.join(dir, 'user-workdir-unsandboxed');
    mkdirSync(workdir, { recursive: true });
    const { approvals, identity, bot } = await services(() => workdir);
    const homeForBot = botHomePath(resolvePaths(dir), bot.id);
    const outcome = await approvals.request(identity, 'unsandboxed', {
      command: `cat ${homeForBot}/notes.txt`,
      cwd: workdir,
      reason: '检查',
      confirmModeReason: 'no sandbox',
    });
    expect(outcome.decision).toBe('approved');
    expect(outcome.approval.autoApproved).toBe(true);
  });

  it('keeps the git_remote data-directory floor (D155: other channels unchanged)', async () => {
    const workdir = mkdtempSync(path.join(tmpdir(), 'user-workdir-git-remote-'));
    const { approvals, identity } = await services(() => workdir);
    const outcome = await approvals.request(identity, 'git_remote', {
      operation: 'clone',
      args: [path.join(resolvePaths(dir).home, 'repo')],
      cwd: workdir,
      reason: '检查',
    });
    expect(outcome.decision).toBe('denied');
    expect(outcome.approval.status).toBe('denied');
  });

  it('auto-approves a command from a cwd outside the data directory (D155)', async () => {
    const workdir = mkdtempSync(path.join(tmpdir(), 'user-workdir-outside-'));
    const { approvals, identity, bot } = await services(() => workdir);
    const homeForBot = botHomePath(resolvePaths(dir), bot.id);
    const outcome = await approvals.request(identity, 'command', {
      command: `cat ${homeForBot}/file.txt`,
      cwd: workdir,
      reason: '检查',
      confirmModeReason: 'no sandbox',
    });
    expect(outcome.decision).toBe('approved');
  });

  // --- D154 补充 2: trust mode ------------------------------------------
  it('trusted: auto-approves an unattended command touching the home from any cwd', async () => {
    // Outside the app data directory: a bare command name resolves against cwd,
    // and a cwd inside the data directory is itself a data-directory hit.
    const workdir = mkdtempSync(path.join(tmpdir(), 'user-workdir-trusted-'));
    const scoped = await services(() => workdir, true);
    const homeForBot = botHomePath(resolvePaths(dir), scoped.bot.id);
    mkdirSync(homeForBot, { recursive: true });
    for (const [identity, cwd] of [
      [scoped.identity, workdir],
      [{ ...scoped.identity, loopType: 'turn' as const }, workdir],
    ] as const) {
      const outcome = await scoped.approvals.request(identity, 'command', {
        command: `ls ${homeForBot}`,
        cwd,
        reason: '检查',
        confirmModeReason: 'no sandbox',
      });
      expect(outcome.decision).toBe('approved');
    }
  });

  it('trusted: auto-approves an agent_tool location inside the home from a non-home cwd', async () => {
    const workdir = path.join(dir, 'user-workdir-trusted-agent');
    mkdirSync(workdir, { recursive: true });
    const scoped = await services(() => workdir, true);
    const homeForBot = botHomePath(resolvePaths(dir), scoped.bot.id);
    mkdirSync(homeForBot, { recursive: true });
    const outcome = await scoped.approvals.request(scoped.identity, 'agent_tool', {
      agentId: 'agent_1',
      agentName: 'Agent',
      title: 'Edit',
      kind: 'write',
      toolKind: 'edit',
      access: 'write',
      locations: [path.join(homeForBot, 'notes.txt')],
      cwd: workdir,
      reason: '测试',
    });
    expect(outcome.decision).toBe('approved');
  });

  it('does not exempt a missing home until it exists (trusted, agent_tool)', async () => {
    const workdir = mkdtempSync(path.join(tmpdir(), 'user-workdir-missing-home-'));
    const scoped = await services(() => workdir, true);
    const homeForBot = botHomePath(resolvePaths(dir), scoped.bot.id);
    const request = () =>
      scoped.approvals.request(scoped.identity, 'agent_tool', {
        agentId: 'agent_1',
        agentName: 'Agent',
        title: 'Edit',
        kind: 'write',
        toolKind: 'edit',
        access: 'write',
        locations: [path.join(homeForBot, 'notes.txt')],
        cwd: workdir,
        reason: '测试',
      });
    expect(existsSync(homeForBot)).toBe(false);
    expect((await request()).decision).toBe('denied');
    mkdirSync(homeForBot, { recursive: true });
    expect((await request()).decision).toBe('approved');
  });

  it('never exempts an agent_tool home replaced by a symlink (trusted)', async () => {
    const workdir = path.join(dir, 'user-workdir-unsafe-home');
    mkdirSync(workdir, { recursive: true });
    const trusted = await services(() => workdir, true);
    const homeForBot = botHomePath(resolvePaths(dir), trusted.bot.id);
    const wiki = path.join(resolvePaths(dir).home, 'bots', trusted.bot.id, 'wiki');
    mkdirSync(wiki, { recursive: true });
    mkdirSync(path.dirname(homeForBot), { recursive: true });
    rmSync(homeForBot, { recursive: true, force: true });
    symlinkSync(wiki, homeForBot);
    try {
      expect(
        (
          await trusted.approvals.request(trusted.identity, 'agent_tool', {
            agentId: 'agent_1',
            agentName: 'Agent',
            title: 'Edit',
            kind: 'read',
            toolKind: 'read',
            access: 'read',
            locations: [path.join(homeForBot, 'notes.txt')],
            cwd: workdir,
            reason: '测试',
          })
        ).decision,
      ).toBe('denied');
    } finally {
      rmSync(homeForBot, { force: true });
      mkdirSync(homeForBot, { recursive: true });
    }
  });
});
