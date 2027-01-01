import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gzipSync, gunzipSync } from 'node:zlib';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  STORAGE_ORPHAN_GRACE_MS,
  STORAGE_WIDGET_POSTER_GRACE_MS,
  storageCleanupInputSchema,
  storageUsageOutputSchema,
} from '@kepcup/shared';
import { closeDatabase, openDatabase, type SqliteDatabase } from '../../src/infra/db.js';
import { createSqliteDatabase } from '../../src/data/index.js';
import { deriveKey, KEY_INFO } from '../../src/infra/crypto.js';
import { runMigrations } from '../../src/infra/migrate.js';
import { migrationsUrl } from '../../src/start.js';
import {
  resolvePaths,
  runStepRequestPayloadDir,
  shareInboxRoot,
  widgetPosterDir,
  type AppPaths,
} from '../../src/infra/paths.js';
import { RunRequestPayloadStore } from '../../src/infra/run-payload-store.js';
import { StorageMaintenanceService } from '../../src/domain/storage-maintenance.js';

const DAY = 24 * 60 * 60 * 1000;
const NOW = 100 * DAY;
const root = mkdtempSync(path.join(tmpdir(), 'storage-maintenance-'));
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

interface Ctx {
  home: string;
  paths: AppPaths;
  main: SqliteDatabase;
  runs: SqliteDatabase;
  mainDb: ReturnType<typeof createSqliteDatabase>;
  runsDb: ReturnType<typeof createSqliteDatabase>;
  audits: Array<{ action: string; detail: Record<string, unknown> }>;
  service: StorageMaintenanceService;
}

function openCtx(options: { auditGate?: () => Promise<void> } = {}): Ctx {
  const home = mkdtempSync(path.join(root, 'home-'));
  mkdirSync(home, { recursive: true });
  const paths = resolvePaths(home);
  const key = Buffer.alloc(32, 5);
  const main = openDatabase({
    path: paths.mainDbPath,
    key: deriveKey(key, KEY_INFO.mainDb),
  });
  runMigrations(main, migrationsUrl('main'));
  const runs = openDatabase({
    path: paths.runsDbPath,
    key: deriveKey(key, KEY_INFO.runsDb),
  });
  runMigrations(runs, migrationsUrl('runs'));
  const mainDb = createSqliteDatabase(main);
  const runsDb = createSqliteDatabase(runs);
  const audits: Array<{ action: string; detail: Record<string, unknown> }> = [];
  let gated = false;
  const service = new StorageMaintenanceService({
    paths,
    mainDb,
    runsDb,
    audit: {
      recordSystem: async (action, detail) => {
        if (options.auditGate !== undefined && !gated) {
          gated = true;
          await options.auditGate();
        }
        audits.push({ action, detail });
        return {} as never;
      },
    },
    clock: { now: () => NOW },
  });
  return { home, paths, main, runs, mainDb, runsDb, audits, service };
}

function closeCtx(ctx: Ctx): void {
  closeDatabase(ctx.runs);
  closeDatabase(ctx.main);
}

function insertRun(
  ctx: Ctx,
  id: string,
  status: string,
  createdAt: number,
  endedAt: number | null = null,
): void {
  ctx.runs
    .prepare(
      "insert into runs (id, bot_id, conversation_id, loop_type, status, created_at, ended_at) values (?, 'bot_x', 'conv_x', 'turn', ?, ?, ?)",
    )
    .run(id, status, createdAt, endedAt);
}

function insertRequestStep(ctx: Ctx, stepId: string, runId: string, relPath: string): void {
  ctx.runs
    .prepare(
      "insert into run_steps (id, run_id, seq, type, payload_json, created_at) values (?, ?, 0, 'request', ?, ?)",
    )
    .run(stepId, runId, JSON.stringify({ localPayload: { path: relPath } }), NOW);
}

function writeStoredPayload(
  paths: AppPaths,
  stepId: string,
  content: string,
  options: { gzip?: boolean; mtimeMs?: number } = {},
): string {
  const digest = createHash('sha256').update(stepId).digest('hex');
  const ext = options.gzip === false ? 'json' : 'json.gz';
  const rel = `media/run-steps/requests/${digest.slice(0, 2)}/${digest}.${ext}`;
  const abs = path.join(paths.home, rel);
  mkdirSync(path.dirname(abs), { recursive: true });
  writeFileSync(abs, options.gzip === false ? content : gzipSync(Buffer.from(content)));
  if (options.mtimeMs !== undefined) {
    const when = new Date(options.mtimeMs);
    utimesSync(abs, when, when);
  }
  return rel;
}

function writeRawPayloadFile(
  paths: AppPaths,
  relName: string,
  content: string,
  options: { mtimeMs?: number; gzip?: boolean } = {},
): string {
  const rel = `media/run-steps/requests/${relName}`;
  const abs = path.join(paths.home, rel);
  mkdirSync(path.dirname(abs), { recursive: true });
  writeFileSync(abs, options.gzip === true ? gzipSync(Buffer.from(content)) : content);
  if (options.mtimeMs !== undefined) {
    const when = new Date(options.mtimeMs);
    utimesSync(abs, when, when);
  }
  return abs;
}

describe('RunRequestPayloadStore gzip 写入与兼容读取', () => {
  it('writes .json.gz, reads legacy .json and compressed fallback, removes both variants', () => {
    const base = mkdtempSync(path.join(root, 'store-'));
    const paths = resolvePaths(path.join(base, 'home'));
    mkdirSync(paths.home, { recursive: true });
    const store = new RunRequestPayloadStore(paths);
    const payload = JSON.stringify({ messages: [{ role: 'user', content: 'hello '.repeat(200) }] });
    const rel = store.write('stp_1', payload);
    expect(rel).toMatch(/^media\/run-steps\/requests\/[a-f0-9]{2}\/[a-f0-9]{64}\.json\.gz$/);
    expect(store.readText(rel!)).toBe(payload);
    expect(readFileSync(path.join(paths.home, rel!)).subarray(0, 2)).toEqual(
      Buffer.from([0x1f, 0x8b]),
    );

    // Legacy plain .json remains readable.
    writeRawPayloadFile(paths, 'aa/legacy.json', '{"legacy":true}');
    expect(store.readText('media/run-steps/requests/aa/legacy.json')).toBe('{"legacy":true}');

    // Legacy DB ref (.json) with only .json.gz on disk (in-place compressed) is readable.
    const fallbackRel = writeStoredPayload(paths, 'stp_fallback', '{"fallback":true}');
    const legacyRef = fallbackRel.replace(/\.gz$/, '');
    expect(store.readText(legacyRef)).toBe('{"fallback":true}');

    // remove() cleans both siblings.
    writeFileSync(path.join(paths.home, legacyRef), '{"also":true}');
    store.remove(legacyRef);
    expect(existsSync(path.join(paths.home, fallbackRel))).toBe(false);
    expect(existsSync(path.join(paths.home, legacyRef))).toBe(false);
  });
});

describe('StorageMaintenanceService', () => {
  let ctx: Ctx;

  beforeEach(() => {
    ctx = openCtx();
  });

  afterEach(() => {
    closeCtx(ctx);
  });

  it('scanUsage reports referenced / orphan / older-than-retention / legacy json metrics', async () => {
    const { paths } = ctx;
    // referenced, recent (running)
    insertRun(ctx, 'run_active', 'running', NOW - 10 * DAY, null);
    const activeRel = writeStoredPayload(paths, 'stp_active', '{"active":true}', {
      mtimeMs: NOW - DAY,
    });
    insertRequestStep(ctx, 'stp_active', 'run_active', activeRel);
    // referenced, terminal old (> 7d): legacy .json file
    insertRun(ctx, 'run_old', 'completed', NOW - 9 * DAY, NOW - 8 * DAY);
    const oldRel = writeStoredPayload(paths, 'stp_old', '{"old":true}', {
      gzip: false,
      mtimeMs: NOW - 8 * DAY,
    });
    insertRequestStep(ctx, 'stp_old', 'run_old', oldRel);
    // orphan old (unreferenced, older than 24h)
    const orphanOldRel = 'cc/0000000000000000000000000000000000000000000000000000000000000001.json.gz';
    writeRawPayloadFile(paths, orphanOldRel, '{"orphan":true}', {
      gzip: true,
      mtimeMs: NOW - 2 * DAY,
    });
    // orphan fresh (unreferenced, within 24h grace)
    const orphanFreshRel =
      'dd/0000000000000000000000000000000000000000000000000000000000000002.json.gz';
    writeRawPayloadFile(paths, orphanFreshRel, '{"fresh":true}', {
      gzip: true,
      mtimeMs: NOW - 60_000,
    });

    const usage = await ctx.service.scanUsage();
    const requests = usage.categories.find((category) => category.id === 'request-payloads');
    expect(requests).toBeDefined();
    expect(requests?.files).toBe(4);
    expect(requests?.orphanFiles).toBe(1);
    expect(requests?.orphanBytes).toBeGreaterThan(0);
    expect(requests?.olderThanRetentionFiles).toBe(1);
    expect(requests?.olderThanRetentionBytes).toBeGreaterThan(0);
    expect(requests?.legacyJsonFiles).toBe(1);
    expect(requests?.compressibleJsonFiles).toBe(1);
    expect(requests?.compressibleJsonBytes).toBeGreaterThan(0);
    expect(requests?.reclaimableBytes).toBe(
      (requests?.orphanBytes ?? 0) + (requests?.olderThanRetentionBytes ?? 0),
    );
    expect(requests?.oldestMtime).toBe(NOW - 8 * DAY);
    expect(requests?.availableActions).toEqual([
      'clean-orphan-requests',
      'prune-old-requests',
      'compress-old-requests',
    ]);
    expect(usage.totalBytes).toBeGreaterThanOrEqual(
      (requests?.bytes ?? 0) + (usage.categories.find((c) => c.id === 'runs-db')?.bytes ?? 0),
    );
    expect(usage.cleanableBytes).toBeGreaterThan(0);
    expect(usage.protectedBytes).toBeGreaterThan(0);
    // cleanable/autoSafe/confirm aggregate reclaimableBytes (not whole category bytes)
    const reclaimableSum = usage.categories
      .filter((c) => c.safety !== 'protected' && c.availableActions.length > 0)
      .reduce((sum, c) => sum + (c.reclaimableBytes ?? 0), 0);
    expect(usage.cleanableBytes).toBe(reclaimableSum);
    expect(usage.autoSafeBytes + usage.confirmBytes).toBe(reclaimableSum);
    // protected categories expose no actions
    const bots = usage.categories.find((category) => category.id === 'bots');
    expect(bots?.safety).toBe('protected');
    expect(bots?.availableActions).toEqual([]);
    const runsDb = usage.categories.find((category) => category.id === 'runs-db');
    expect(runsDb?.deletableRuns).toBe(1);
    expect(runsDb?.mainBytes).toBeGreaterThan(0);
  });

  it('scanUsage rounds sub-millisecond mtimes to integer oldestMtime so the RPC output passes schema', async () => {
    const { paths } = ctx;
    // APFS / ext4 保留纳秒 mtime：Node 的 stat.mtimeMs 会带小数（如 1798831800731.124），
    // 而 storageCategorySchema.oldestMtime 要求整数毫秒。
    const abs = writeRawPayloadFile(
      paths,
      'ee/00000000000000000000000000000000000000000000000000000000000000ee.json',
      '{"subms":true}',
    );
    const seconds = (NOW - 3 * DAY) / 1000 + 0.0006;
    utimesSync(abs, seconds, seconds);
    const stat = lstatSync(abs);
    // 前置断言：时间戳精度粗的文件系统（HFS+ / 某些挂载）会把 +0.0006s 截成整数，
    // 这时用例会退化成空测试，直接红掉以提醒换一个能保留亚毫秒的临时目录。
    expect(Number.isInteger(stat.mtimeMs)).toBe(false);

    const usage = await ctx.service.scanUsage();
    const requests = usage.categories.find((category) => category.id === 'request-payloads');
    expect(requests?.oldestMtime).toBeDefined();
    expect(Number.isInteger(requests?.oldestMtime)).toBe(true);
    // 不绑死舍入方向：取整后与原始 mtime 相差 < 1ms 即可。
    expect(Math.abs((requests?.oldestMtime ?? 0) - stat.mtimeMs)).toBeLessThan(1);
    expect(storageUsageOutputSchema.safeParse(usage).success).toBe(true);
  });

  it('clean-orphan-requests deletes only old unreferenced files and removes empty shard dirs', async () => {
    const { paths } = ctx;
    insertRun(ctx, 'run_1', 'running', NOW - DAY, null);
    const referencedRel = writeStoredPayload(paths, 'stp_ref', '{"ref":true}', {
      mtimeMs: NOW - 5 * DAY,
    });
    insertRequestStep(ctx, 'stp_ref', 'run_1', referencedRel);
    const orphanRel = 'aa/00000000000000000000000000000000000000000000000000000000000000aa.json.gz';
    const orphanAbs = writeRawPayloadFile(paths, orphanRel, '{"orphan":true}', {
      gzip: true,
      mtimeMs: NOW - 2 * DAY,
    });
    const freshRel = 'bb/00000000000000000000000000000000000000000000000000000000000000bb.json.gz';
    const freshAbs = writeRawPayloadFile(paths, freshRel, '{"fresh":true}', {
      gzip: true,
      mtimeMs: NOW - STORAGE_ORPHAN_GRACE_MS + 60_000,
    });

    const out = await ctx.service.cleanup({
      actions: [{ id: 'clean-orphan-requests' }],
      confirm: true,
    });
    const result = out.results[0]!;
    expect(result.failures).toEqual([]);
    expect(result.deletedFiles).toBe(1);
    expect(result.freedBytes).toBeGreaterThan(0);
    expect(existsSync(orphanAbs)).toBe(false);
    expect(existsSync(freshAbs)).toBe(true);
    expect(existsSync(path.join(paths.home, referencedRel))).toBe(true);
    // empty shard dir removed
    expect(readdirSync(runStepRequestPayloadDir(paths))).not.toContain('aa');
    expect(readdirSync(runStepRequestPayloadDir(paths))).toContain('bb');
    // audit recorded per action
    expect(ctx.audits.some((entry) => entry.action === 'storage_cleanup')).toBe(true);
  });

  it('prune-old-requests only touches terminal runs older than cutoff (in-progress never deleted)', async () => {
    const { paths } = ctx;
    insertRun(ctx, 'run_done', 'completed', NOW - 9 * DAY, NOW - 8 * DAY);
    const doneRel = writeStoredPayload(paths, 'stp_done', '{"done":true}', {
      mtimeMs: NOW - 8 * DAY,
    });
    insertRequestStep(ctx, 'stp_done', 'run_done', doneRel);
    insertRun(ctx, 'run_failed', 'failed', NOW - 9 * DAY, NOW - 8 * DAY);
    const failedRel = writeStoredPayload(paths, 'stp_failed', '{"failed":true}', {
      mtimeMs: NOW - 8 * DAY,
    });
    insertRequestStep(ctx, 'stp_failed', 'run_failed', failedRel);
    insertRun(ctx, 'run_running', 'running', NOW - 20 * DAY, null);
    const runningRel = writeStoredPayload(paths, 'stp_running', '{"running":true}', {
      mtimeMs: NOW - 20 * DAY,
    });
    insertRequestStep(ctx, 'stp_running', 'run_running', runningRel);
    insertRun(ctx, 'run_waiting', 'waiting_approval', NOW - 20 * DAY, null);
    const waitingRel = writeStoredPayload(paths, 'stp_waiting', '{"waiting":true}', {
      mtimeMs: NOW - 20 * DAY,
    });
    insertRequestStep(ctx, 'stp_waiting', 'run_waiting', waitingRel);
    insertRun(ctx, 'run_recent', 'completed', NOW - 2 * DAY, NOW - DAY - 1000);
    const recentRel = writeStoredPayload(paths, 'stp_recent', '{"recent":true}', {
      mtimeMs: NOW - DAY,
    });
    insertRequestStep(ctx, 'stp_recent', 'run_recent', recentRel);

    const out = await ctx.service.cleanup({
      actions: [{ id: 'prune-old-requests' }],
      confirm: true,
    });
    const result = out.results[0]!;
    expect(result.failures).toEqual([]);
    expect(result.deletedFiles).toBe(2);
    expect(existsSync(path.join(paths.home, doneRel))).toBe(false);
    expect(existsSync(path.join(paths.home, failedRel))).toBe(false);
    expect(existsSync(path.join(paths.home, runningRel))).toBe(true);
    expect(existsSync(path.join(paths.home, waitingRel))).toBe(true);
    expect(existsSync(path.join(paths.home, recentRel))).toBe(true);
    // rows stay (only files removed)
    const rows = ctx.runs.prepare('select count(*) as n from runs').get() as { n: number };
    expect(rows.n).toBe(5);
    // custom days respected
    const custom = await ctx.service.cleanup({
      actions: [{ id: 'prune-old-requests', params: { olderThanDays: 1 } }],
      confirm: true,
    });
    expect(custom.results[0]?.deletedFiles).toBe(1);
    expect(existsSync(path.join(paths.home, recentRel))).toBe(false);
  });

  it('compress-old-requests compresses old .json in place and reports compression savings separately', async () => {
    const { paths } = ctx;
    const oldContent = JSON.stringify({ repeated: 'x'.repeat(50_000) });
    const oldRel = writeStoredPayload(paths, 'stp_old_json', oldContent, {
      gzip: false,
      mtimeMs: NOW - 2 * DAY,
    });
    const freshContent = JSON.stringify({ fresh: 'y'.repeat(5_000) });
    const freshRel = writeStoredPayload(paths, 'stp_fresh_json', freshContent, {
      gzip: false,
      mtimeMs: NOW - 60_000,
    });
    const oldAbs = path.join(paths.home, oldRel);
    const oldSize = readFileSync(oldAbs).length;

    const out = await ctx.service.cleanup({
      actions: [{ id: 'compress-old-requests' }],
      confirm: true,
    });
    const result = out.results[0]!;
    expect(result.failures).toEqual([]);
    expect(result.compressedFiles).toBe(1);
    expect(result.freedBytes).toBe(0);
    expect(result.deletedFiles).toBe(0);
    expect(result.compressionSavedBytes).toBeGreaterThan(0);
    expect(existsSync(oldAbs)).toBe(false);
    const gzAbs = `${oldAbs}.gz`;
    expect(existsSync(gzAbs)).toBe(true);
    expect(oldSize - readFileSync(gzAbs).length).toBe(result.compressionSavedBytes);
    expect(gunzipSync(readFileSync(gzAbs)).toString('utf8')).toBe(oldContent);
    // reader falls back from legacy .json ref to .json.gz
    const store = new RunRequestPayloadStore(paths);
    expect(store.readText(oldRel)).toBe(oldContent);
    // fresh .json untouched
    expect(existsSync(path.join(paths.home, freshRel))).toBe(true);
    expect(existsSync(`${path.join(paths.home, freshRel)}.gz`)).toBe(false);
  });

  it('rejects unknown action ids, path params, missing confirm, and non-whitelisted keys', async () => {
    expect(
      storageCleanupInputSchema.safeParse({ actions: [{ id: 'nope' }], confirm: true }).success,
    ).toBe(false);
    expect(
      storageCleanupInputSchema.safeParse({
        actions: [{ id: 'prune-old-requests', params: { olderThanDays: 3, path: '/tmp/x' } }],
        confirm: true,
      }).success,
    ).toBe(false);
    expect(
      storageCleanupInputSchema.safeParse({
        actions: [{ id: 'prune-old-requests', params: { keep: 1 } }],
        confirm: true,
      }).success,
    ).toBe(false);
    expect(
      storageCleanupInputSchema.safeParse({ actions: [{ id: 'clear-logs' }], confirm: false })
        .success,
    ).toBe(false);
    expect(
      storageCleanupInputSchema.safeParse({
        actions: [{ id: 'clear-logs' }],
        confirm: true,
        path: '/tmp',
      }).success,
    ).toBe(false);
    expect(
      storageCleanupInputSchema.safeParse({
        actions: [{ id: 'clear-logs' }, { id: 'clear-logs' }],
        confirm: true,
      }).success,
    ).toBe(false);
    // keep must be >= 1
    expect(
      storageCleanupInputSchema.safeParse({
        actions: [{ id: 'prune-backups', params: { keep: 0 } }],
        confirm: true,
      }).success,
    ).toBe(false);

    await expect(
      ctx.service.cleanup({
        actions: [{ id: 'prune-old-requests', params: { path: '/tmp' } }],
        confirm: true,
      } as never),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(
      ctx.service.cleanup({
        actions: [{ id: 'unknown-action' }],
        confirm: true,
      } as never),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  });

  it('does not follow symlinks (files or shard dirs) and aborts clean-orphan-requests when DB read fails', async () => {
    const { paths } = ctx;
    const requestRoot = runStepRequestPayloadDir(paths);
    mkdirSync(requestRoot, { recursive: true });
    const outsideDir = mkdtempSync(path.join(root, 'outside-'));
    const outsideFile = path.join(outsideDir, 'precious.json');
    writeFileSync(outsideFile, '{"outside":true}');
    const oldTime = new Date(NOW - 5 * DAY);
    utimesSync(outsideFile, oldTime, oldTime);
    // File symlink inside requests root
    symlinkSync(outsideFile, path.join(requestRoot, 'linked.json'));
    // Directory symlink shard pointing outside
    symlinkSync(outsideDir, path.join(requestRoot, 'shardlink'));

    // clear-cache must not traverse symlinked cache subdir
    mkdirSync(paths.cacheDir, { recursive: true });
    symlinkSync(outsideDir, path.join(paths.cacheDir, 'npm'));

    const out = await ctx.service.cleanup({
      actions: [{ id: 'clean-orphan-requests' }, { id: 'clear-cache' }],
      confirm: true,
    });
    expect(existsSync(outsideFile)).toBe(true);
    expect(existsSync(path.join(requestRoot, 'linked.json'))).toBe(true);
    expect(out.results[1]?.failures.some((line) => line.includes('symlink'))).toBe(true);
    expect(existsSync(outsideFile)).toBe(true);

    // DB read failure: fail closed, no deletions.
    const orphanAbs = writeRawPayloadFile(
      paths,
      'ee/00000000000000000000000000000000000000000000000000000000000000ee.json.gz',
      '{"orphan":true}',
      { gzip: true, mtimeMs: NOW - 5 * DAY },
    );
    const brokenService = new StorageMaintenanceService({
      paths,
      mainDb: ctx.mainDb,
      runsDb: {
        prepare: () => {
          throw new Error('db boom');
        },
      } as never,
      audit: { recordSystem: async () => ({}) as never },
      clock: { now: () => NOW },
    });
    const failed = await brokenService.cleanup({
      actions: [{ id: 'clean-orphan-requests' }],
      confirm: true,
    });
    expect(failed.results[0]?.freedBytes).toBe(0);
    expect(failed.results[0]?.deletedFiles).toBe(0);
    expect(failed.results[0]?.failures.some((line) => line.includes('db boom'))).toBe(true);
    expect(existsSync(orphanAbs)).toBe(true);
  });

  it('cleanup is mutually exclusive (second concurrent call rejected with STORAGE_CLEANUP_BUSY)', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const gatedCtx = openCtx({ auditGate: () => gate });
    try {
      const first = gatedCtx.service.cleanup({
        actions: [{ id: 'clean-orphan-requests' }],
        confirm: true,
      });
      await new Promise((resolve) => setImmediate(resolve));
      await expect(
        gatedCtx.service.cleanup({ actions: [{ id: 'clear-logs' }], confirm: true }),
      ).rejects.toMatchObject({ code: 'STORAGE_CLEANUP_BUSY' });
      release();
      await first;
      const after = await gatedCtx.service.cleanup({
        actions: [{ id: 'clear-logs' }],
        confirm: true,
      });
      expect(after.results).toHaveLength(1);
    } finally {
      closeCtx(gatedCtx);
    }
  });

  it('prune-backups keeps newest 2 by default; clear-logs skips active newest log file', async () => {
    const { paths } = ctx;
    mkdirSync(paths.backupsDir, { recursive: true });
    const backupNames = [
      'main.db.v1.1000.bak',
      'main.db.v2.2000.bak',
      'main.db.v3.3000.bak',
      'main.db.v4.4000.bak',
    ];
    for (const name of backupNames) {
      writeFileSync(path.join(paths.backupsDir, name), 'x'.repeat(1000));
    }
    mkdirSync(paths.logsDir, { recursive: true });
    const oldLog = path.join(paths.logsDir, 'kepcup.1.log');
    const activeLog = path.join(paths.logsDir, 'kepcup.2.log');
    const decisionLog = path.join(paths.logsDir, 'decision-model.jsonl');
    const decisionBackup = path.join(paths.logsDir, 'decision-model.jsonl.1');
    const dsStore = path.join(paths.logsDir, '.DS_Store');
    writeFileSync(oldLog, 'old log');
    writeFileSync(activeLog, 'active log');
    writeFileSync(decisionLog, '{"decision":true}\n');
    writeFileSync(decisionBackup, '{"decision":"older"}\n');
    writeFileSync(dsStore, 'ds');
    utimesSync(oldLog, new Date(NOW - 2 * DAY), new Date(NOW - 2 * DAY));
    utimesSync(activeLog, new Date(NOW - 1000), new Date(NOW - 1000));
    utimesSync(decisionLog, new Date(NOW - 3 * DAY), new Date(NOW - 3 * DAY));
    utimesSync(decisionBackup, new Date(NOW - 3 * DAY), new Date(NOW - 3 * DAY));
    utimesSync(dsStore, new Date(NOW - 3 * DAY), new Date(NOW - 3 * DAY));

    const out = await ctx.service.cleanup({
      actions: [{ id: 'prune-backups' }, { id: 'clear-logs' }],
      confirm: true,
    });
    const backups = out.results[0]!;
    expect(backups.deletedFiles).toBe(2);
    expect(backups.freedBytes).toBe(2000);
    expect(readdirSync(paths.backupsDir).sort()).toEqual(backupNames.slice(2));
    const logs = out.results[1]!;
    expect(logs.deletedFiles).toBe(1);
    expect(existsSync(oldLog)).toBe(false);
    // Only rotated kepcup*.log files are targets: active log, decision log
    // (plus its rotation) and unrelated hidden files stay untouched.
    expect(existsSync(activeLog)).toBe(true);
    expect(existsSync(decisionLog)).toBe(true);
    expect(existsSync(decisionBackup)).toBe(true);
    expect(existsSync(dsStore)).toBe(true);

    // explicit keep override
    await ctx.service.cleanup({
      actions: [{ id: 'prune-backups', params: { keep: 1 } }],
      confirm: true,
    });
    expect(readdirSync(paths.backupsDir)).toEqual(['main.db.v4.4000.bak']);
  });

  it('purge-old-runs deletes terminal old runs, their steps/files, and keeps active runs', async () => {
    const { paths } = ctx;
    insertRun(ctx, 'run_old', 'completed', NOW - 9 * DAY, NOW - 8 * DAY);
    const oldRel = writeStoredPayload(paths, 'stp_old', '{"old":true}', {
      mtimeMs: NOW - 8 * DAY,
    });
    insertRequestStep(ctx, 'stp_old', 'run_old', oldRel);
    insertRun(ctx, 'run_active', 'running', NOW - 20 * DAY, null);
    const activeRel = writeStoredPayload(paths, 'stp_active', '{"active":true}', {
      mtimeMs: NOW - 20 * DAY,
    });
    insertRequestStep(ctx, 'stp_active', 'run_active', activeRel);

    const out = await ctx.service.cleanup({
      actions: [{ id: 'purge-old-runs' }],
      confirm: true,
    });
    const result = out.results[0]!;
    expect(result.failures).toEqual([]);
    // 1 run row + 1 run_steps row
    expect(result.deletedRows).toBe(2);
    expect(result.deletedFiles).toBe(1);
    expect(existsSync(path.join(paths.home, oldRel))).toBe(false);
    expect(existsSync(path.join(paths.home, activeRel))).toBe(true);
    const runRows = ctx.runs.prepare('select id from runs').all() as Array<{ id: string }>;
    expect(runRows.map((row) => row.id)).toEqual(['run_active']);
    const stepRows = ctx.runs.prepare('select id from run_steps').all() as Array<{
      id: string;
    }>;
    expect(stepRows.map((row) => row.id)).toEqual(['stp_active']);
  });

  it('clean-unreferenced-media deletes old unreferenced images and keeps referenced ones', async () => {
    const { paths } = ctx;
    const mediaRoot = path.join(paths.home, 'media', 'run-steps');
    mkdirSync(mediaRoot, { recursive: true });
    const referencedName = `${'a'.repeat(64)}.png`;
    const orphanName = `${'b'.repeat(64)}.png`;
    const freshName = `${'c'.repeat(64)}.png`;
    for (const name of [referencedName, orphanName, freshName]) {
      const abs = path.join(mediaRoot, name);
      writeFileSync(abs, Buffer.alloc(100, 1));
      const when = new Date(name === freshName ? NOW - DAY : NOW - 8 * DAY);
      utimesSync(abs, when, when);
    }
    // referenced by one remaining request payload (gzip)
    insertRun(ctx, 'run_ref', 'running', NOW - DAY, null);
    const requestContent = JSON.stringify({
      messages: [{ content: [{ localPath: `media/run-steps/${referencedName}` }] }],
    });
    const rel = writeStoredPayload(paths, 'stp_ref', requestContent, {
      mtimeMs: NOW - DAY,
    });
    insertRequestStep(ctx, 'stp_ref', 'run_ref', rel);

    const out = await ctx.service.cleanup({
      actions: [{ id: 'clean-unreferenced-media' }],
      confirm: true,
    });
    const result = out.results[0]!;
    expect(result.failures).toEqual([]);
    expect(result.deletedFiles).toBe(1);
    expect(existsSync(path.join(mediaRoot, orphanName))).toBe(false);
    expect(existsSync(path.join(mediaRoot, referencedName))).toBe(true);
    expect(existsSync(path.join(mediaRoot, freshName))).toBe(true);
  });

  it('vacuum-dbs checkpoints main.db and vacuums runs.db without failures', async () => {
    const out = await ctx.service.cleanup({
      actions: [{ id: 'vacuum-dbs' }],
      confirm: true,
    });
    expect(out.results[0]?.failures).toEqual([]);
    expect(out.results[0]?.freedBytes).toBeGreaterThanOrEqual(0);
  });

  it('clear-expired-share removes expired rows and their inbox dirs', async () => {
    const { paths } = ctx;
    const intakeId = 'shr_expired_0001';
    const dir = path.join(paths.home, 'inbox', 'share', intakeId);
    mkdirSync(path.join(dir, 'files'), { recursive: true });
    writeFileSync(path.join(dir, 'files', 'a.txt'), 'hello');
    ctx.main
      .prepare(
        "insert into share_intakes (id, state, target_kind, target_id, attempts, created_at, updated_at) values (?, 'failed', 'bot', 'bot_x', 1, ?, ?)",
      )
      .run(intakeId, NOW - 8 * DAY, NOW - 8 * DAY);

    const out = await ctx.service.cleanup({
      actions: [{ id: 'clear-expired-share' }],
      confirm: true,
    });
    const result = out.results[0]!;
    expect(result.failures).toEqual([]);
    expect(result.deletedRows).toBe(1);
    expect(result.deletedFiles).toBe(1);
    expect(existsSync(dir)).toBe(false);
    const rows = ctx.main.prepare('select id from share_intakes').all();
    expect(rows).toEqual([]);
  });

  it('scanUsage reclaimableBytes excludes active logs, non-clean cache/browser data, and keeps backups beyond keep count', async () => {
    const { paths } = ctx;
    // logs: active newest + 1 old rotation + decision log
    mkdirSync(paths.logsDir, { recursive: true });
    const oldLog = path.join(paths.logsDir, 'kepcup.1.log');
    const activeLog = path.join(paths.logsDir, 'kepcup.2.log');
    writeFileSync(oldLog, 'x'.repeat(100));
    writeFileSync(activeLog, 'y'.repeat(50));
    writeFileSync(path.join(paths.logsDir, 'decision-model.jsonl'), 'z'.repeat(300));
    utimesSync(oldLog, new Date(NOW - 2 * DAY), new Date(NOW - 2 * DAY));
    utimesSync(activeLog, new Date(NOW - 1000), new Date(NOW - 1000));
    // backups: 4 files of 1000 bytes, keep default = 2 -> 2 deletable
    mkdirSync(paths.backupsDir, { recursive: true });
    for (let i = 1; i <= 4; i += 1) {
      writeFileSync(path.join(paths.backupsDir, `main.db.v${i}.${i * 1000}.bak`), 'b'.repeat(1000));
    }
    // cache: cleanable subdir + non-clean downloads subdir
    mkdirSync(path.join(paths.cacheDir, 'npm'), { recursive: true });
    mkdirSync(path.join(paths.cacheDir, 'downloads'), { recursive: true });
    writeFileSync(path.join(paths.cacheDir, 'npm', 'a.bin'), 'c'.repeat(200));
    writeFileSync(path.join(paths.cacheDir, 'downloads', 'b.bin'), 'd'.repeat(500));
    // browser: cache dirs only; Cookies/site data stay out of reclaimable
    mkdirSync(path.join(paths.home, 'browser', 'Default'), { recursive: true });
    mkdirSync(path.join(paths.home, 'browser', 'Cache'), { recursive: true });
    mkdirSync(path.join(paths.home, 'browser', 'Partitions', 'p1', 'Code Cache'), {
      recursive: true,
    });
    writeFileSync(path.join(paths.home, 'browser', 'Default', 'Cookies'), 'e'.repeat(300));
    writeFileSync(path.join(paths.home, 'browser', 'Cache', 'c'), 'f'.repeat(100));
    writeFileSync(path.join(paths.home, 'browser', 'Partitions', 'p1', 'Code Cache', 'd'), 'g'.repeat(50));
    // request-payloads: 1 old orphan (100) + 1 referenced recent (400) -> reclaim 100
    insertRun(ctx, 'run_ref', 'running', NOW - DAY, null);
    const refRel = writeStoredPayload(paths, 'stp_ref', 'r'.repeat(400), { mtimeMs: NOW - DAY });
    insertRequestStep(ctx, 'stp_ref', 'run_ref', refRel);
    writeRawPayloadFile(paths, 'ff/00000000000000000000000000000000000000000000000000000000000000ff.json.gz', 'o'.repeat(40), {
      gzip: true,
      mtimeMs: NOW - 2 * DAY,
    });

    const usage = await ctx.service.scanUsage();
    const byId = (id: string) => usage.categories.find((category) => category.id === id);
    expect(byId('logs')?.reclaimableBytes).toBe(100);
    expect(byId('backups')?.reclaimableBytes).toBe(2000);
    expect(byId('cache')?.reclaimableBytes).toBe(200);
    expect(byId('browser')?.reclaimableBytes).toBe(150);
    const requestReclaim = byId('request-payloads')?.reclaimableBytes ?? 0;
    expect(requestReclaim).toBeGreaterThan(0);
    expect(byId('extracted-media')?.reclaimableBytes).toBeUndefined();
    const expectedCleanable = 100 + 2000 + 200 + 150 + requestReclaim;
    expect(usage.cleanableBytes).toBe(expectedCleanable);
    expect(usage.autoSafeBytes).toBe(requestReclaim + 200);
    expect(usage.confirmBytes).toBe(100 + 2000 + 150);
  });

  it('symlink ancestors are rejected for prune-backups / clear-cache / clear-expired-share / purge-old-runs', async () => {
    const { paths } = ctx;
    const outside = mkdtempSync(path.join(root, 'outside-ancestor-'));

    // 1) backups dir itself is a symlink to outside
    const outsideBackups = path.join(outside, 'backups');
    mkdirSync(outsideBackups, { recursive: true });
    for (let i = 1; i <= 3; i += 1) {
      writeFileSync(path.join(outsideBackups, `main.db.v${i}.${i * 1000}.bak`), 'x'.repeat(10));
    }
    mkdirSync(paths.home, { recursive: true });
    symlinkSync(outsideBackups, paths.backupsDir);

    // 2) cache dir is a symlink to outside (intermediate ancestor above whitelist subdir)
    const outsideCache = path.join(outside, 'cache');
    mkdirSync(path.join(outsideCache, 'npm'), { recursive: true });
    writeFileSync(path.join(outsideCache, 'npm', 'victim.txt'), 'precious');
    symlinkSync(outsideCache, paths.cacheDir);

    // 3) share inbox root is a symlink to outside (row must not be deleted)
    const outsideShare = path.join(outside, 'share');
    const intakeId = 'shr_ancestor_0001';
    mkdirSync(path.join(outsideShare, intakeId), { recursive: true });
    writeFileSync(path.join(outsideShare, intakeId, 'keep.txt'), 'precious');
    mkdirSync(path.join(paths.home, 'inbox'), { recursive: true });
    symlinkSync(outsideShare, shareInboxRoot(paths));
    ctx.main
      .prepare(
        "insert into share_intakes (id, state, target_kind, target_id, attempts, created_at, updated_at) values (?, 'failed', 'bot', 'bot_x', 1, ?, ?)",
      )
      .run(intakeId, NOW - 8 * DAY, NOW - 8 * DAY);

    // 4) requests shard dir is a symlink to outside; purge-old-runs must not unlink through it
    const shardHash = 'a'.repeat(64);
    const outsideShard = path.join(outside, 'shard');
    mkdirSync(outsideShard, { recursive: true });
    writeFileSync(path.join(outsideShard, `${shardHash}.json.gz`), gzipSync(Buffer.from('{}')));
    mkdirSync(path.join(paths.home, 'media', 'run-steps', 'requests'), { recursive: true });
    symlinkSync(outsideShard, path.join(paths.home, 'media', 'run-steps', 'requests', 'aa'));
    insertRun(ctx, 'run_old_symlink', 'completed', NOW - 9 * DAY, NOW - 8 * DAY);
    insertRequestStep(
      ctx,
      'stp_old_symlink',
      'run_old_symlink',
      `media/run-steps/requests/aa/${shardHash}.json.gz`,
    );

    const out = await ctx.service.cleanup({
      actions: [
        { id: 'prune-backups', params: { keep: 1 } },
        { id: 'clear-cache' },
        { id: 'clear-expired-share' },
        { id: 'purge-old-runs' },
      ],
      confirm: true,
    });
    const [backups, cache, share, runs] = out.results;
    expect(backups?.deletedFiles).toBe(0);
    expect(backups?.failures.some((line) => line.includes('symlink'))).toBe(true);
    expect(readdirSync(outsideBackups)).toHaveLength(3);

    expect(cache?.deletedFiles).toBe(0);
    expect(cache?.failures.some((line) => line.includes('symlink'))).toBe(true);
    expect(existsSync(path.join(outsideCache, 'npm', 'victim.txt'))).toBe(true);

    expect(share?.deletedRows).toBe(0);
    expect(share?.failures.some((line) => line.includes('symlink'))).toBe(true);
    expect(existsSync(path.join(outsideShare, intakeId, 'keep.txt'))).toBe(true);
    const shareRows = ctx.main.prepare('select id from share_intakes').all() as Array<{ id: string }>;
    expect(shareRows.map((row) => row.id)).toEqual([intakeId]);

    expect(runs?.failures.some((line) => line.includes('symlink'))).toBe(true);
    expect(existsSync(path.join(outsideShard, `${shardHash}.json.gz`))).toBe(true);
  });

  it('clean-unreferenced-widget-posters honors the 24h grace period', async () => {
    const { paths } = ctx;
    const dir = widgetPosterDir(paths);
    mkdirSync(dir, { recursive: true });
    const oldName = `${'1'.repeat(64)}.png`;
    const freshName = `${'2'.repeat(64)}.png`;
    const oldAbs = path.join(dir, oldName);
    const freshAbs = path.join(dir, freshName);
    writeFileSync(oldAbs, Buffer.alloc(100, 1));
    writeFileSync(freshAbs, Buffer.alloc(100, 2));
    const oldTime = new Date(NOW - STORAGE_WIDGET_POSTER_GRACE_MS - 60_000);
    const freshTime = new Date(NOW - STORAGE_WIDGET_POSTER_GRACE_MS + 60_000);
    utimesSync(oldAbs, oldTime, oldTime);
    utimesSync(freshAbs, freshTime, freshTime);

    const usage = await ctx.service.scanUsage();
    const posters = usage.categories.find((category) => category.id === 'widget-posters');
    expect(posters?.reclaimableBytes).toBe(100);

    const out = await ctx.service.cleanup({
      actions: [{ id: 'clean-unreferenced-widget-posters' }],
      confirm: true,
    });
    expect(out.results[0]?.failures).toEqual([]);
    expect(out.results[0]?.deletedFiles).toBe(1);
    expect(existsSync(oldAbs)).toBe(false);
    expect(existsSync(freshAbs)).toBe(true);
    // sweep must not include the heavy media scan
    const swept = await ctx.service.sweep();
    expect(swept?.map((item) => item.id)).toEqual([
      'clean-orphan-requests',
      'prune-old-requests',
      'clean-unreferenced-widget-posters',
    ]);
  });

  it('collectRequestRefs handles localPayload rows with payload_json > 4096 bytes', async () => {
    const { paths } = ctx;
    insertRun(ctx, 'run_big', 'running', NOW - DAY, null);
    const rel = writeStoredPayload(paths, 'stp_big', '{"big":true}', {
      mtimeMs: NOW - 5 * DAY,
    });
    const payloadJson = JSON.stringify({
      localPayload: { path: rel },
      pad: 'x'.repeat(5000),
    });
    expect(payloadJson.length).toBeGreaterThan(4096);
    ctx.runs
      .prepare(
        "insert into run_steps (id, run_id, seq, type, payload_json, created_at) values (?, ?, 0, 'request', ?, ?)",
      )
      .run('stp_big', 'run_big', payloadJson, NOW);

    const usage = await ctx.service.scanUsage();
    const requests = usage.categories.find((category) => category.id === 'request-payloads');
    expect(requests?.orphanFiles).toBe(0);
    expect(requests?.referencedBytes).toBeGreaterThan(0);
    expect(requests?.reclaimableBytes).toBe(0);

    const out = await ctx.service.cleanup({
      actions: [{ id: 'clean-orphan-requests' }],
      confirm: true,
    });
    expect(out.results[0]?.deletedFiles).toBe(0);
    expect(existsSync(path.join(paths.home, rel))).toBe(true);
  });

  it('compress-old-requests overwrites gz when DB references plain .json, otherwise skips as skippedFiles', async () => {
    const { paths } = ctx;
    // A: DB references plain .json; stale .gz sibling exists -> overwrite gz, delete plain
    insertRun(ctx, 'run_a', 'running', NOW - DAY, null);
    const plainAContent = JSON.stringify({ scenario: 'A', repeated: 'x'.repeat(20_000) });
    const relAPlain = writeStoredPayload(paths, 'stp_a', plainAContent, {
      gzip: false,
      mtimeMs: NOW - 2 * DAY,
    });
    const absAPlain = path.join(paths.home, relAPlain);
    writeFileSync(`${absAPlain}.gz`, gzipSync(Buffer.from('{"stale":true}')));
    insertRequestStep(ctx, 'stp_a', 'run_a', relAPlain);

    // B: DB references .json.gz (newer redacted copy); plain stale -> skip, keep both
    insertRun(ctx, 'run_b', 'running', NOW - DAY, null);
    const plainBContent = JSON.stringify({ scenario: 'B', repeated: 'y'.repeat(20_000) });
    const relBPlain = writeStoredPayload(paths, 'stp_b', plainBContent, {
      gzip: false,
      mtimeMs: NOW - 2 * DAY,
    });
    const absBPlain = path.join(paths.home, relBPlain);
    const gzBContent = gzipSync(Buffer.from('{"redacted":true}'));
    writeFileSync(`${absBPlain}.gz`, gzBContent);
    insertRequestStep(ctx, 'stp_b', 'run_b', `${relBPlain}.gz`);

    const out = await ctx.service.cleanup({
      actions: [{ id: 'compress-old-requests' }],
      confirm: true,
    });
    const result = out.results[0]!;
    expect(result.failures).toEqual([]);
    expect(result.compressedFiles).toBe(1);
    expect(result.skippedFiles).toBe(1);
    expect(existsSync(absAPlain)).toBe(false);
    expect(gunzipSync(readFileSync(`${absAPlain}.gz`)).toString('utf8')).toBe(plainAContent);
    expect(existsSync(absBPlain)).toBe(true);
    expect(readFileSync(`${absBPlain}.gz`)).toEqual(gzBContent);
  });

  it('clean-unreferenced-media fails closed when any request archive is unreadable and honors inline DB refs', async () => {
    const { paths } = ctx;
    const mediaRoot = path.join(paths.home, 'media', 'run-steps');
    mkdirSync(mediaRoot, { recursive: true });
    const inlineName = `${'a'.repeat(64)}.png`;
    const orphanName = `${'b'.repeat(64)}.png`;
    for (const name of [inlineName, orphanName]) {
      const abs = path.join(mediaRoot, name);
      writeFileSync(abs, Buffer.alloc(50, 1));
      utimesSync(abs, new Date(NOW - 8 * DAY), new Date(NOW - 8 * DAY));
    }
    // Inline request payload (no localPayload) referencing the first image.
    insertRun(ctx, 'run_inline', 'running', NOW - DAY, null);
    const inlinePayload = JSON.stringify({
      messages: [{ content: [{ localPath: `media/run-steps/${inlineName}` }] }],
    });
    ctx.runs
      .prepare(
        "insert into run_steps (id, run_id, seq, type, payload_json, created_at) values (?, ?, 0, 'request', ?, ?)",
      )
      .run('stp_inline', 'run_inline', inlinePayload, NOW);
    // Corrupt request archive: skipped and recorded; the whole media deletion
    // phase is aborted because the corrupt archive may reference any candidate.
    writeRawPayloadFile(paths, 'cc/corrupt.json.gz', 'not-a-gzip', {
      gzip: false,
      mtimeMs: NOW - 2 * DAY,
    });

    const out = await ctx.service.cleanup({
      actions: [{ id: 'clean-unreferenced-media' }],
      confirm: true,
    });
    const result = out.results[0]!;
    expect(result.failures.some((line) => line.includes('request scan skipped'))).toBe(true);
    expect(
      result.failures.some(
        (line) =>
          line.includes('unreferenced media not deleted') &&
          line.includes('prune-old-requests') &&
          line.includes('purge-old-runs'),
      ),
    ).toBe(true);
    expect(result.deletedFiles).toBe(0);
    expect(result.freedBytes).toBe(0);
    expect(existsSync(path.join(mediaRoot, orphanName))).toBe(true);
    expect(existsSync(path.join(mediaRoot, inlineName))).toBe(true);
  });

  it('clean-unreferenced-media deletes unreferenced media when all archives scan cleanly', async () => {
    const { paths } = ctx;
    const mediaRoot = path.join(paths.home, 'media', 'run-steps');
    mkdirSync(mediaRoot, { recursive: true });
    const inlineName = `${'c'.repeat(64)}.png`;
    const orphanName = `${'d'.repeat(64)}.png`;
    for (const name of [inlineName, orphanName]) {
      const abs = path.join(mediaRoot, name);
      writeFileSync(abs, Buffer.alloc(50, 1));
      utimesSync(abs, new Date(NOW - 8 * DAY), new Date(NOW - 8 * DAY));
    }
    insertRun(ctx, 'run_inline_ok', 'running', NOW - DAY, null);
    const inlinePayload = JSON.stringify({
      messages: [{ content: [{ localPath: `media/run-steps/${inlineName}` }] }],
    });
    ctx.runs
      .prepare(
        "insert into run_steps (id, run_id, seq, type, payload_json, created_at) values (?, ?, 0, 'request', ?, ?)",
      )
      .run('stp_inline_ok', 'run_inline_ok', inlinePayload, NOW);
    // A readable request archive referencing no media.
    writeStoredPayload(paths, 'stp_clean', '{"messages":[]}', { mtimeMs: NOW - 2 * DAY });

    const out = await ctx.service.cleanup({
      actions: [{ id: 'clean-unreferenced-media' }],
      confirm: true,
    });
    const result = out.results[0]!;
    expect(result.failures).toEqual([]);
    expect(result.deletedFiles).toBe(1);
    expect(result.freedBytes).toBe(50);
    expect(existsSync(path.join(mediaRoot, orphanName))).toBe(false);
    expect(existsSync(path.join(mediaRoot, inlineName))).toBe(true);
  });

  it('cleanup rejects duplicate action ids and prune-backups keep 0 at runtime', async () => {
    await expect(
      ctx.service.cleanup({
        actions: [{ id: 'clear-logs' }, { id: 'clear-logs' }],
        confirm: true,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(
      ctx.service.cleanup({
        actions: [{ id: 'prune-backups', params: { keep: 0 } }],
        confirm: true,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  });

});
