import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createCore, createMemoryKeystore, type CoreHarness } from '../../src/index.js';
import { resolvePaths } from '../../src/infra/paths.js';
import { migrationTargetVersion } from '../../src/infra/migrate.js';
import { migrationsUrl } from '../../src/start.js';

import { rawMain, rawRuns } from '../support/raw-db.js';

const harnesses: CoreHarness[] = [];
const homes: string[] = [];

afterEach(async () => {
  for (const core of harnesses.splice(0)) await core.close();
  for (const home of homes.splice(0)) await rm(home, { recursive: true, force: true });
});

async function newTempHome(): Promise<string> {
  const home = await mkdtemp(path.join(tmpdir(), 'core-it-'));
  homes.push(home);
  return home;
}

async function start(home?: string, keystore?: ReturnType<typeof createMemoryKeystore>) {
  const core = await createCore({
    home: home ?? (await newTempHome()),
    keystore,
    env: { NODE_ENV: 'test', KEPCUP_KEYSTORE: 'memory' },
  });
  harnesses.push(core);
  return core;
}

describe('createCore (integration)', () => {
  it('answers system.ping over the in-process RPC channel', async () => {
    const core = await start();
    const pong = await core.ping();
    expect(pong.pong).toBe(true);
    expect(typeof pong.ts).toBe('number');
  });

  it('emits core.status ready after startup', async () => {
    const core = await start();
    expect(core.services.status).toBe('ready');
    const events: Array<{ status: string }> = [];
    const off = core.onCoreStatus((payload) => events.push({ status: payload.status }));
    core.services.events.emit('core.status', { status: 'ready' });
    expect(events.at(-1)?.status).toBe('ready');
    off();
  });

  it('returns runtime info including node version and data dir', async () => {
    const home = await newTempHome();
    const core = await start(home);
    const info = await core.info();
    expect(info.platform).toBe(process.platform);
    expect(info.arch).toBe(process.arch);
    expect(/^\d+\.\d+\.\d+/.test(info.nodeVersion)).toBe(true);
    expect(info.dataDir).toBe(resolvePaths(home).home); // canonical (realpath) home
    expect(info.coreStatus).toBe('ready');
  });

  it('creates the data directory layout on first run', async () => {
    const home = await newTempHome();
    await start(home);
    expect(existsSync(path.join(home, 'main.db'))).toBe(true);
    expect(existsSync(path.join(home, 'runs.db'))).toBe(true);
    expect(existsSync(path.join(home, 'logs'))).toBe(true);
  });

  it('applies the settings migration', async () => {
    const core = await start();
    const services = core.services;
    const tables = (await rawMain(services)
      .prepare("select name from sqlite_master where type='table'")
      .all()) as Array<{ name: string }>;
    expect(tables.map((t) => t.name)).toContain('settings');
    // P01 tables (docs/dev/03-data-model.md, tables marked P01).
    for (const table of [
      'secrets',
      'bots',
      'conversations',
      'conversation_members',
      'messages',
      'messages_fts',
      'attachments',
      'jobs',
      'usage_ledger',
      // W7 确定性监看（main 0023）。
      'watches',
      // 辅助阅读便签（main 0024）。
      'stickies',
      // Bot 自制交互组件（main 0028，D81）；0029 补查询模板表与 widget_versions 摘要列。
      'widgets',
      'widget_versions',
      'widget_docs',
      'widget_queries',
      // 邮件通道（main 0031，D84）。
      'mail_accounts',
      'mail_account_bots',
      // Bot 资产移交（main 0036，D88）。
      'bot_handovers',
      'bot_handover_items',
      // 工作台（main 0037，D90）。
      'todos',
      'todo_runs',
      'memos',
    ]) {
      expect(tables.map((t) => t.name)).toContain(table);
    }
    // main 0024 = stickies（辅助阅读便签；0023 = W7 watches）；0025 / 0026 / 0027 = D73
    // app_connections / app_tools / egress_approval；0028 = D81 bot widgets；
    // 0029 = D81 P2 widget_queries；0030 = 直发改造（drop drafts / draft_id）；
    // 0031 = D84 邮件通道（mail_accounts，approvals.kind 增加 mail_send）；
    // 0032 = D81 审查修复（widget_versions.size_bytes / queries_reviewed_at）；
    // 0033 = 回收未绑定附件；0034 = 邮件 UIDVALIDITY；0035 = D87 组件自检状态
    // （widget_versions.check_status / check_summary_json）；0036 = D88 Bot 资产移交
    // （bot_handovers / bot_handover_items，approvals.kind 增加 bot_handover）；
    // 0037 = D90 工作台（todos / todo_runs / memos，schedules 重建：bot_id 可空、
    // origin 加 workbench、todo_id）；0038 = D92 T0-2（projects 改名 workdirs，
    // project_id 改名 workdir_id）；0039 = D92 T1a（删除无法转换的旧群）；
    // 0040 = D92 T1a（conversations 重建：type 'project'、lead_bot_id、goal、
    // 删 setup_state）；0041 = D92 T1a WP2（chains 删除，episodes 协作回合）；
    // 0042 = D92 T1a WP4（todos 执行者列）；0043 = D73 P2 后续（egress_allows）。
    // 0050 = D103 看板表；0051 = D103 卡片会话（conversations 重建，type 增 card）。
    // ... 0083 = D140 W0（approvals / grants 的 task 时长与多路径 payload）。
    expect(rawMain(services).pragma('user_version', { simple: true })).toBe(
      migrationTargetVersion(migrationsUrl('main')),
    );
    const versionColumns = (
      (await rawMain(services).prepare('pragma table_info(widget_versions)').all()) as Array<{
        name: string;
        dflt_value: string | null;
      }>
    ).filter((column) => column.name === 'check_status' || column.name === 'check_summary_json');
    expect(versionColumns).toEqual([
      expect.objectContaining({ name: 'check_status', dflt_value: "'legacy'" }),
      expect.objectContaining({ name: 'check_summary_json', dflt_value: "''" }),
    ]);
    // 0001 init + 0002 runs + 0003 run continuation (D56) + 0004 subagent parent (D66/D67)
    // + 0005 run engine (D72) + 0006 tasks (D75) + 0007 'response' → 'turn' (D75 W2)
    // + 0008 turn trigger parts / retry origin (D75 审查 L3 / L6)
    // + 0009 外部副作用台账 tool_effects（borrowings W2）
    // + 0010 tool_effects.approval_id 部分索引（borrowings W4 复查）
    // + 0011 task last_progress（单一状态通知）
    // + 0012 task_capabilities（D91 任务声明能力）
    // + 0013 task_cwd（D92 T0-1，D75 任务执行根目录改名）
    // + 0014 runs 的连锁绑定两列改名 episode_id/episode_hop（D92 T1a WP2）
    // + 0015 task_write_domains（D123 声明写域）
    // + 0016 task_retry_attempts / task_retry_at（任务失败自动重试退避计划）
    // + 0017 runs.principal_id（62.11 C7 运行归属主体，团队服务器 T1）
    // + 0018 任务的 worktree 隔离列（D140-4：worktree_path / worktree_base / task_cwd）。
    // 与 main 同口径：从迁移目录推导，不写死版本号。
    expect(rawRuns(services).pragma('user_version', { simple: true })).toBe(
      migrationTargetVersion(migrationsUrl('runs')),
    );
    const runsTables = (await rawRuns(services)
      .prepare("select name from sqlite_master where type='table'")
      .all()) as Array<{ name: string }>;
    expect(runsTables.map((t) => t.name)).toContain('runs');
    expect(runsTables.map((t) => t.name)).toContain('run_steps');
    expect(runsTables.map((t) => t.name)).toContain('tool_effects');
  });

  it('second start reuses the stored master key', async () => {
    const home = await newTempHome();
    const keystore = createMemoryKeystore();
    const first = await start(home, keystore);
    await first.close();
    harnesses.splice(harnesses.indexOf(first), 1);

    const second = await start(home, keystore);
    expect(second.services.status).toBe('ready');
    const info = await second.info();
    expect(info.coreStatus).toBe('ready');
  });

  it('enters locked state when the key is gone but the database exists, leaving the db untouched', async () => {
    const home = await newTempHome();
    const keystore = createMemoryKeystore();
    const first = await start(home, keystore);
    const secret = keystore.getSecret();
    expect(secret).not.toBeNull();
    // Simulate the keychain losing the entry.
    keystore.deleteSecret();
    await first.close();
    harnesses.splice(harnesses.indexOf(first), 1);

    const dbPath = path.join(home, 'main.db');
    const before = readFileSync(dbPath);

    const second = await start(home, keystore);
    expect(second.services.status).toBe('locked');
    expect(second.services.statusReason).toBeTruthy();
    expect(second.services.mainDb).toBeNull();

    const after = readFileSync(dbPath);
    expect(after.equals(before)).toBe(true);

    // RPC stays reachable and reports the locked state.
    const info = await second.info();
    expect(info.coreStatus).toBe('locked');
  });

  it('maps invalid input to INVALID_INPUT errors', async () => {
    const core = await start();
    await expect(core.rpc.call('system.ping', { unexpected: true })).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    });
  });

  it('never writes the master key to log files', async () => {
    const home = await newTempHome();
    const keystore = createMemoryKeystore();
    const core = await start(home, keystore);
    const secret = keystore.getSecret()!;
    await core.close();
    harnesses.splice(harnesses.indexOf(core), 1);

    const logsDir = path.join(home, 'logs');
    const files = readdirSync(logsDir);
    const text = files.map((f) => readFileSync(path.join(logsDir, f), 'utf8')).join('\n');
    expect(text.length).toBeGreaterThan(0);
    expect(text).not.toContain(secret);
  });
});
