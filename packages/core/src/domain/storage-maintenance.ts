import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  lstatSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
  type Dirent,
  type Stats,
} from 'node:fs';
import path from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import {
  AppError,
  isShareIntakeId,
  SHARE_FAILED_TTL_MS,
  SHARE_INBOX_STALE_MS,
  STORAGE_BACKUPS_KEEP_DEFAULT,
  STORAGE_COMPRESS_OLD_REQUESTS_DEFAULT_DAYS,
  STORAGE_EXTRACTED_MEDIA_GRACE_MS,
  STORAGE_OLD_RUNS_PRUNE_DEFAULT_DAYS,
  STORAGE_ORPHAN_GRACE_MS,
  STORAGE_REQUEST_PAYLOAD_RETENTION_DAYS,
  storageCleanupInputSchema,
  type StorageActionId,
  type StorageCategory,
  type StorageCleanupInput,
  type StorageCleanupOutput,
  type StorageCleanupResultItem,
  type StorageUsageOutput,
} from '@kepcup/shared';
import type { Database } from '../data/types.js';
import type { AuditService } from './audit.js';
import type { Clock } from '../infra/clock.js';
import type { CoreLogger } from '../infra/logger.js';
import { directoryUsageAsync } from '../infra/disk-usage.js';
import { rmSync } from '../infra/fs-rm.js';
import {
  agentsRootDir,
  browserDataDir,
  botsRootDir,
  botWorkspacesRoot,
  conversationsRootDir,
  isInsidePath,
  projectsRootDir,
  runStepMediaDir,
  runStepRequestPayloadDir,
  sandboxRootDir,
  shareInboxDir,
  shareInboxRoot,
  skillsLibraryDir,
  widgetPosterDir,
  workdirsRootDir,
  type AppPaths,
} from '../infra/paths.js';
import { listBackups } from '../infra/backup.js';
import {
  requestPayloadPathVariants,
  storedRequestPayloadPath,
} from '../infra/run-payload-store.js';
import {
  cleanupUnreferencedWidgetPosters,
  scanReclaimableWidgetPosters,
} from '../infra/widget-poster-store.js';

const DAY_MS = 24 * 60 * 60 * 1000;
/** 文件列表扫描上限：超过即标 truncated（清理动作遇到 truncated 会中止，避免误删）。 */
const SCAN_FILE_BUDGET = 500_000;
/** 扫描请求文件内容找图片引用时单文件解压上限（与读取路径的 8MB 同量级，放宽到 64MB）。 */
const MEDIA_SCAN_MAX_BYTES = 64_000_000;
/** 清理循环让出事件循环的间隔（文件数）。 */
const YIELD_EVERY = 200;
/** git gc 单个仓库超时（大检查点仓库松散对象多，120s 不够）。 */
const GIT_GC_TIMEOUT_MS = 10 * 60 * 1000;
/** pino-roll 日志文件名（活跃文件 + 历史轮转文件）。 */
const KEPCUP_LOG_PATTERN = /^kepcup(?:\.\d+)?\.log$/;
/** 终态 run 状态（与 runs.ts ACTIVE_STATUSES_SQL 相反）。 */
const TERMINAL_RUN_STATUSES_SQL = "('completed', 'failed', 'cancelled', 'interrupted')";
/** 内容寻址的抽取媒体文件名（sha256 + 扩展名）。 */
const CONTENT_ADDRESSED_MEDIA_PATTERN = /^[a-f0-9]{64}\.[a-z0-9]+$/;
/** 内容中的媒体引用（`media/run-steps/<sha>.<ext>`）。 */
const MEDIA_REFERENCE_PATTERN = /[0-9a-f]{64}\.[a-z0-9]+/gi;
/** 只清理的分片缓存子目录（保留 downloads / handover-staging，避免删正在用的暂存）。 */
const CACHE_CLEAN_SUBDIRS = [
  'npm',
  'pip',
  'cargo',
  'uv',
  'xdg',
  'pycache',
  'plugins',
  'plugins-market',
  'agent-probe',
] as const;
/** Chromium 可再生缓存目录名（主 profile 与每个 Partitions/* 下同名目录）。 */
const BROWSER_CACHE_DIR_NAMES = [
  'Cache',
  'Code Cache',
  'GPUCache',
  'DawnGraphiteCache',
  'DawnWebGPUCache',
  'GrShaderCache',
  'ShaderCache',
] as const;

export interface StorageMaintenanceDeps {
  paths: AppPaths;
  mainDb: Database | null;
  runsDb: Database | null;
  audit: Pick<AuditService, 'recordSystem'>;
  clock: Clock;
  logger?: Pick<CoreLogger, 'info' | 'warn'>;
}

interface WalkedFile {
  abs: string;
  /** POSIX-style path relative to the walk root. */
  rel: string;
  size: number;
  mtimeMs: number;
}

interface WalkResult {
  files: WalkedFile[];
  bytes: number;
  truncated: boolean;
  oldestMtime: number | null;
  /** Root missing → undefined; root is a symlink / not a directory → message. */
  rootError?: string;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function safeLstat(target: string): Stats | null {
  try {
    return lstatSync(target);
  } catch {
    return null;
  }
}

/**
 * Recursive file walk that never follows symlinks and never enters a directory
 * reachable through one. Root itself being a symlink is reported (and not
 * traversed). Files array is capped by `budget`; `truncated` flags a lower bound.
 */
async function walkFiles(
  root: string,
  options: { budget?: number; skipRootNames?: ReadonlySet<string> } = {},
): Promise<WalkResult> {
  const budget = options.budget ?? SCAN_FILE_BUDGET;
  const files: WalkedFile[] = [];
  let bytes = 0;
  let truncated = false;
  let oldestMtime: number | null = null;
  const rootStat = safeLstat(root);
  if (rootStat === null) return { files, bytes, truncated, oldestMtime };
  if (rootStat.isSymbolicLink()) {
    return { files, bytes, truncated, oldestMtime, rootError: 'root is a symlink' };
  }
  if (!rootStat.isDirectory()) {
    return { files, bytes, truncated, oldestMtime, rootError: 'root is not a directory' };
  }
  const stack: Array<{ abs: string; rel: string }> = [{ abs: root, rel: '' }];
  let scanned = 0;
  outer: while (stack.length > 0) {
    const current = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(current.abs, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      scanned += 1;
      if (scanned % YIELD_EVERY === 0) await yieldToEventLoop();
      if (files.length >= budget) {
        truncated = true;
        break outer;
      }
      if (entry.isSymbolicLink()) continue;
      const full = path.join(current.abs, entry.name);
      const rel = current.rel.length > 0 ? `${current.rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (current.rel.length === 0 && options.skipRootNames?.has(entry.name) === true) continue;
        stack.push({ abs: full, rel });
        continue;
      }
      if (!entry.isFile()) continue;
      const stat = safeLstat(full);
      if (stat === null || stat.isSymbolicLink() || !stat.isFile()) continue;
      files.push({ abs: full, rel, size: stat.size, mtimeMs: stat.mtimeMs });
      bytes += stat.size;
      if (oldestMtime === null || stat.mtimeMs < oldestMtime) oldestMtime = stat.mtimeMs;
    }
  }
  // `storageCategorySchema.oldestMtime` 是整数毫秒时间戳（且非负），但 Node 的
  // `stat.mtimeMs` 在 APFS / ext4 上带亚毫秒精度（小数）；不取整会让整个
  // `storage.usage` 输出校验失败（INTERNAL: Invalid output for storage.usage）。
  // 1970 之前的 mtime 取整后仍为负，同样撞 `.nonnegative()`，所以下限夹到 0。
  return {
    files,
    bytes,
    truncated,
    oldestMtime: oldestMtime === null ? null : Math.max(0, Math.round(oldestMtime)),
  };
}

type DirectoryChainResult = { ok: true } | { ok: false; missing: boolean; error?: string };

/**
 * Validate every path segment from `base` (exclusive) down to `dir` (inclusive):
 * each existing segment must be a real directory — a symlinked ancestor inside
 * the app data directory must never be followed by cleanup code. `base` itself
 * is trusted (it may legitimately live under a symlinked path such as
 * `/var/folders`); missing segments report `missing` (nothing to clean).
 */
function validateRealDirectoryChain(base: string, dir: string): DirectoryChainResult {
  const resolvedBase = path.resolve(base);
  const resolvedDir = path.resolve(dir);
  if (resolvedDir !== resolvedBase && !isInsidePath(resolvedDir, resolvedBase)) {
    return { ok: false, missing: false, error: 'path escaped root' };
  }
  const rel = path.relative(resolvedBase, resolvedDir);
  const segments = rel === '' ? [] : rel.split(path.sep).filter((segment) => segment.length > 0);
  let current = resolvedBase;
  const toCheck = segments.length === 0 ? [resolvedBase] : segments;
  for (const segment of toCheck) {
    current = segments.length === 0 ? resolvedBase : path.join(current, segment);
    const stat = safeLstat(current);
    if (stat === null) return { ok: false, missing: true };
    if (stat.isSymbolicLink()) {
      return {
        ok: false,
        missing: false,
        error: `${path.relative(resolvedBase, current) || path.basename(current)} is a symlink`,
      };
    }
    if (!stat.isDirectory()) {
      return {
        ok: false,
        missing: false,
        error: `${path.relative(resolvedBase, current) || path.basename(current)} is not a directory`,
      };
    }
  }
  return { ok: true };
}

/** Remove one regular file inside `root` (symlinks / non-files are left untouched). */
function removeFileInside(
  root: string,
  absolute: string,
): { removed: boolean; bytes: number; error?: string } {
  if (!isInsidePath(absolute, root)) return { removed: false, bytes: 0, error: 'path escaped root' };
  // Never follow a symlinked ancestor inside `root` (e.g. a shard dir replaced by a symlink).
  const parent = validateRealDirectoryChain(root, path.dirname(path.resolve(absolute)));
  if (!parent.ok) {
    if (parent.missing) return { removed: false, bytes: 0, error: 'parent directory missing' };
    return { removed: false, bytes: 0, error: parent.error ?? 'unsafe parent directory' };
  }
  try {
    const stat = lstatSync(absolute);
    if (stat.isSymbolicLink() || !stat.isFile()) return { removed: false, bytes: 0 };
    unlinkSync(absolute);
    return { removed: true, bytes: stat.size };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { removed: false, bytes: 0 };
    return { removed: false, bytes: 0, error: errorText(error) };
  }
}

/** Remove empty directories under `root` bottom-up; `removeRoot` also removes `root` if empty. */
function pruneEmptyDirectories(root: string, removeRoot: boolean): void {
  const stat = safeLstat(root);
  if (stat === null || stat.isSymbolicLink() || !stat.isDirectory()) return;
  const visit = (dir: string): boolean => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return false;
    }
    let empty = true;
    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        empty = false;
        continue;
      }
      if (entry.isDirectory()) {
        const child = path.join(dir, entry.name);
        if (visit(child)) {
          try {
            rmdirSync(child);
          } catch {
            empty = false;
          }
        } else {
          empty = false;
        }
      } else {
        empty = false;
      }
    }
    return empty;
  };
  if (!visit(root)) return;
  if (removeRoot) {
    try {
      rmdirSync(root);
    } catch {
      // best effort
    }
  }
}

function removeEmptyRequestShardDirs(root: string): void {
  const stat = safeLstat(root);
  if (stat === null || stat.isSymbolicLink() || !stat.isDirectory()) return;
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const dir = path.join(root, entry.name);
    try {
      if (readdirSync(dir).length === 0) rmdirSync(dir);
    } catch {
      // best effort
    }
  }
}

/** Render a cleared directory's contents (files only; symlinks are not followed). */
async function clearDirectoryContents(
  base: string,
  dir: string,
  outcome: StorageCleanupResultItem,
  options: { removeRoot?: boolean; skip?: (file: WalkedFile) => boolean; budget?: number } = {},
): Promise<void> {
  const chain = validateRealDirectoryChain(base, dir);
  if (!chain.ok) {
    if (chain.missing) return;
    outcome.failures.push(`${path.basename(dir)}: ${chain.error ?? 'unsafe path'}`);
    return;
  }
  const stat = safeLstat(dir);
  if (stat === null || stat.isSymbolicLink() || !stat.isDirectory()) return;
  const scan = await walkFiles(dir, { budget: options.budget });
  if (scan.rootError !== undefined) {
    outcome.failures.push(`${path.basename(dir)}: ${scan.rootError}`);
    return;
  }
  if (scan.truncated) {
    outcome.failures.push(`${path.basename(dir)}: scan truncated`);
    return;
  }
  for (let index = 0; index < scan.files.length; index += 1) {
    const file = scan.files[index]!;
    if (options.skip?.(file) === true) continue;
    const removed = removeFileInside(dir, file.abs);
    if (removed.error !== undefined) outcome.failures.push(`${file.rel}: ${removed.error}`);
    else if (removed.removed) {
      outcome.deletedFiles += 1;
      outcome.freedBytes += removed.bytes;
    }
    if (index % YIELD_EVERY === 0) await yieldToEventLoop();
  }
  pruneEmptyDirectories(dir, options.removeRoot === true);
}

function isReferencedByDb(rel: string, refs: ReadonlySet<string>): boolean {
  if (refs.has(rel)) return true;
  return rel.endsWith('.json.gz') && refs.has(rel.slice(0, -3));
}

function emptyOutcome(id: StorageActionId): StorageCleanupResultItem {
  return {
    id,
    freedBytes: 0,
    deletedFiles: 0,
    deletedRows: 0,
    compressedFiles: 0,
    compressionSavedBytes: 0,
    skippedFiles: 0,
    failures: [],
  };
}

function fileStats(target: string): { bytes: number; files: number; mtimeMs: number | null } {
  const stat = safeLstat(target);
  if (stat === null || stat.isSymbolicLink() || !stat.isFile()) {
    return { bytes: 0, files: 0, mtimeMs: null };
  }
  return { bytes: stat.size, files: 1, mtimeMs: stat.mtimeMs };
}

function dbFileStats(paths: AppPaths, dbPath: string): {
  bytes: number;
  files: number;
  mainBytes: number;
  walBytes: number;
  shmBytes: number;
} {
  const main = fileStats(dbPath);
  const wal = fileStats(`${dbPath}-wal`);
  const shm = fileStats(`${dbPath}-shm`);
  return {
    bytes: main.bytes + wal.bytes + shm.bytes,
    files: main.files + wal.files + shm.files,
    mainBytes: main.bytes,
    walBytes: wal.bytes,
    shmBytes: shm.bytes,
  };
}

/** Validate one stored relative payload path and resolve it under the requests root. */
function resolveRequestPayloadPath(paths: AppPaths, localPath: string): string | null {
  if (localPath.length === 0 || path.isAbsolute(localPath) || localPath.includes('\\')) return null;
  const segments = localPath.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) return null;
  const absolute = path.resolve(paths.home, ...segments);
  if (!isInsidePath(absolute, runStepRequestPayloadDir(paths))) return null;
  return absolute;
}

/**
 * Paginated read of `run_steps.request` localPayload refs. Uses SQL JSON
 * extraction so rows carrying large inline payloads are never loaded into
 * memory (the old `length(payload_json) <= 4096` filter silently skipped big
 * rows and could mark still-referenced payload files as orphans).
 */
async function collectRequestRefs(
  db: Database,
  options: { terminalBefore?: number } = {},
): Promise<Set<string>> {
  const refs = new Set<string>();
  const pageSize = 1000;
  const join = options.terminalBefore !== undefined ? 'join runs r on r.id = rs.run_id' : '';
  const terminalCond =
    options.terminalBefore !== undefined
      ? `and r.status in ${TERMINAL_RUN_STATUSES_SQL} and coalesce(r.ended_at, r.created_at) < ?`
      : '';
  const params: unknown[] =
    options.terminalBefore !== undefined ? [options.terminalBefore] : [];
  // Storage maintenance only runs on sqlite hosts (see start.ts); JSON1
  // json_extract is used directly so we never emit Postgres-only SQL that would
  // also fail (`payload_json like` on a jsonb column).
  const pathExpr =
    "case when json_valid(rs.payload_json) then json_extract(rs.payload_json, '$.localPayload.path') end";
  let cursor = '';
  for (;;) {
    const rows = (await db
      .prepare(
        `select rs.id as id, ${pathExpr} as local_path
           from run_steps rs ${join}
          where rs.type = 'request'
            and rs.payload_json like '%"localPayload"%'
            ${terminalCond}
            and rs.id > ?
          order by rs.id asc
          limit ?`,
      )
      .all(...params, cursor, pageSize)) as Array<{ id: string; local_path: unknown }>;
    if (rows.length === 0) break;
    for (const row of rows) {
      if (typeof row.local_path === 'string' && row.local_path.length > 0) {
        refs.add(row.local_path);
      }
    }
    cursor = rows[rows.length - 1]!.id;
    await yieldToEventLoop();
    if (rows.length < pageSize) break;
  }
  return refs;
}

async function countDeletableRuns(db: Database, cutoff: number): Promise<number> {
  const row = (await db
    .prepare(
      `select count(*) as n from runs where status in ${TERMINAL_RUN_STATUSES_SQL} and coalesce(ended_at, created_at) < ?`,
    )
    .get(cutoff)) as { n: number | bigint } | undefined;
  return Number(row?.n ?? 0);
}

async function checkpointTruncate(db: Database): Promise<{ busy: number }> {
  const rows = (await db
    .prepare('PRAGMA wal_checkpoint(TRUNCATE)')
    .all<Record<string, unknown>>()) as Array<Record<string, unknown>>;
  const first = rows[0] ?? {};
  const busy = Number(first['busy'] ?? first['busy_count'] ?? 0);
  return { busy: Number.isFinite(busy) ? busy : 0 };
}

interface GitGcResult {
  ok: boolean;
  error?: string;
}

function runGitGc(repoDir: string, timeoutMs = GIT_GC_TIMEOUT_MS): Promise<GitGcResult> {
  return new Promise((resolve) => {
    execFile(
      'git',
      ['-C', repoDir, 'gc', '--quiet'],
      { timeout: timeoutMs, maxBuffer: 1024 * 1024 },
      (error, _stdout, stderr) => {
        if (error === null) {
          resolve({ ok: true });
          return;
        }
        const message =
          typeof stderr === 'string' && stderr.trim().length > 0
            ? stderr.trim().slice(0, 300)
            : errorText(error);
        resolve({ ok: false, error: message });
      },
    );
  });
}

export class StorageMaintenanceService {
  readonly #paths: AppPaths;
  readonly #mainDb: Database | null;
  readonly #runsDb: Database | null;
  readonly #audit: Pick<AuditService, 'recordSystem'>;
  readonly #clock: Clock;
  readonly #logger: Pick<CoreLogger, 'info' | 'warn'> | undefined;
  #busy = false;

  constructor(deps: StorageMaintenanceDeps) {
    this.#paths = deps.paths;
    this.#mainDb = deps.mainDb;
    this.#runsDb = deps.runsDb;
    this.#audit = deps.audit;
    this.#clock = deps.clock;
    this.#logger = deps.logger;
  }

  // --- scan -----------------------------------------------------------------

  async scanUsage(): Promise<StorageUsageOutput> {
    const now = this.#clock.now();
    const paths = this.#paths;
    const categories: StorageCategory[] = [];

    // 1) request-payloads（自有精确遍历 + DB 引用/超期统计）
    const requestRoot = runStepRequestPayloadDir(paths);
    const requestScan = await walkFiles(requestRoot);
    const compressCutoff = now - STORAGE_COMPRESS_OLD_REQUESTS_DEFAULT_DAYS * DAY_MS;
    let legacyJsonBytes = 0;
    let legacyJsonFiles = 0;
    let compressibleJsonBytes = 0;
    let compressibleJsonFiles = 0;
    for (const file of requestScan.files) {
      if (!file.rel.endsWith('.json')) continue;
      legacyJsonBytes += file.size;
      legacyJsonFiles += 1;
      if (file.mtimeMs < compressCutoff) {
        compressibleJsonBytes += file.size;
        compressibleJsonFiles += 1;
      }
    }
    const requestCategory: StorageCategory = {
      id: 'request-payloads',
      bytes: requestScan.bytes,
      files: requestScan.files.length,
      truncated: requestScan.truncated,
      safety: 'auto-safe',
      availableActions: ['clean-orphan-requests', 'prune-old-requests', 'compress-old-requests'],
      oldestMtime: requestScan.oldestMtime,
      legacyJsonBytes,
      legacyJsonFiles,
      compressibleJsonBytes,
      compressibleJsonFiles,
    };
    if (this.#runsDb !== null && requestScan.rootError === undefined) {
      try {
        const refs = await collectRequestRefs(this.#runsDb);
        const retentionCutoff = now - STORAGE_REQUEST_PAYLOAD_RETENTION_DAYS * DAY_MS;
        const oldRefs = await collectRequestRefs(this.#runsDb, {
          terminalBefore: retentionCutoff,
        });
        const oldVariants = new Set<string>();
        for (const ref of oldRefs) {
          for (const variant of requestPayloadPathVariants(ref)) oldVariants.add(variant);
        }
        let referencedBytes = 0;
        let orphanBytes = 0;
        let orphanFiles = 0;
        let olderThanRetentionBytes = 0;
        let olderThanRetentionFiles = 0;
        for (const file of requestScan.files) {
          const rel = `media/run-steps/requests/${file.rel}`;
          if (isReferencedByDb(rel, refs)) referencedBytes += file.size;
          else if (file.mtimeMs < now - STORAGE_ORPHAN_GRACE_MS) {
            orphanBytes += file.size;
            orphanFiles += 1;
          }
          if (oldVariants.has(rel)) {
            olderThanRetentionBytes += file.size;
            olderThanRetentionFiles += 1;
          }
        }
        requestCategory.referencedBytes = referencedBytes;
        requestCategory.orphanBytes = orphanBytes;
        requestCategory.orphanFiles = orphanFiles;
        requestCategory.olderThanRetentionBytes = olderThanRetentionBytes;
        requestCategory.olderThanRetentionFiles = olderThanRetentionFiles;
        // 引用集合与旧 run 引用按定义不相交（孤儿 = 不被任何行引用），直接相加。
        requestCategory.reclaimableBytes = orphanBytes + olderThanRetentionBytes;
      } catch {
        // DB read failure: keep filesystem numbers, omit reference-derived metrics.
      }
    }
    categories.push(requestCategory);

    // 2) extracted-media（media/run-steps 下除 requests 外的文件）
    const mediaScan = await walkFiles(runStepMediaDir(paths), {
      skipRootNames: new Set(['requests']),
    });
    categories.push({
      id: 'extracted-media',
      bytes: mediaScan.bytes,
      files: mediaScan.files.length,
      truncated: mediaScan.truncated,
      safety: 'auto-safe',
      availableActions: ['clean-unreferenced-media'],
      oldestMtime: mediaScan.oldestMtime,
      // 是否被引用需要逐份扫描全部请求存档，扫描阶段不预跑；省略 reclaimableBytes。
    });

    // 3) widget-posters
    const posterScan = await walkFiles(widgetPosterDir(paths));
    let posterReclaimable: number | undefined;
    if (this.#mainDb !== null && posterScan.rootError === undefined) {
      try {
        const reclaim = await scanReclaimableWidgetPosters(this.#mainDb, paths, { now });
        posterReclaimable = reclaim.bytes;
      } catch {
        posterReclaimable = undefined;
      }
    }
    categories.push({
      id: 'widget-posters',
      bytes: posterScan.bytes,
      files: posterScan.files.length,
      truncated: posterScan.truncated,
      safety: 'auto-safe',
      availableActions: ['clean-unreferenced-widget-posters'],
      oldestMtime: posterScan.oldestMtime,
      ...(posterReclaimable !== undefined ? { reclaimableBytes: posterReclaimable } : {}),
    });

    // 4) logs（只清 pino-roll 历史轮转日志；活跃日志与 decision-model.jsonl 保留）
    const logsScan = await walkFiles(paths.logsDir);
    let activeLogAbs: string | null = null;
    let activeLogMtime = -Infinity;
    for (const file of logsScan.files) {
      if (!KEPCUP_LOG_PATTERN.test(path.posix.basename(file.rel))) continue;
      if (file.mtimeMs > activeLogMtime) {
        activeLogMtime = file.mtimeMs;
        activeLogAbs = file.abs;
      }
    }
    let logsReclaimable = 0;
    for (const file of logsScan.files) {
      if (file.abs === activeLogAbs) continue;
      if (!KEPCUP_LOG_PATTERN.test(path.posix.basename(file.rel))) continue;
      logsReclaimable += file.size;
    }
    categories.push({
      id: 'logs',
      bytes: logsScan.bytes,
      files: logsScan.files.length,
      truncated: logsScan.truncated,
      safety: 'confirm',
      availableActions: ['clear-logs'],
      oldestMtime: logsScan.oldestMtime,
      reclaimableBytes: logsReclaimable,
    });

    // 5) backups（只算超出默认保留份数的部分）
    const backupsScan = await walkFiles(paths.backupsDir);
    let backupsReclaimable: number | undefined;
    const backupsRootStat = safeLstat(paths.backupsDir);
    if (backupsRootStat !== null && !backupsRootStat.isSymbolicLink() && backupsRootStat.isDirectory()) {
      try {
        const names = listBackups(path.resolve(paths.backupsDir), 'main.db');
        const toDelete = new Set(
          names.slice(0, Math.max(0, names.length - STORAGE_BACKUPS_KEEP_DEFAULT)),
        );
        let bytes = 0;
        for (const file of backupsScan.files) {
          if (toDelete.has(file.rel)) bytes += file.size;
        }
        backupsReclaimable = bytes;
      } catch {
        backupsReclaimable = undefined;
      }
    }
    categories.push({
      id: 'backups',
      bytes: backupsScan.bytes,
      files: backupsScan.files.length,
      truncated: backupsScan.truncated,
      safety: 'confirm',
      availableActions: ['prune-backups'],
      oldestMtime: backupsScan.oldestMtime,
      ...(backupsReclaimable !== undefined ? { reclaimableBytes: backupsReclaimable } : {}),
    });

    // 6) cache（只算白名单子目录）
    const cacheScan = await walkFiles(paths.cacheDir);
    const cacheCleanSet = new Set<string>(CACHE_CLEAN_SUBDIRS);
    let cacheReclaimable = 0;
    for (const file of cacheScan.files) {
      const top = file.rel.split('/')[0] ?? '';
      if (cacheCleanSet.has(top)) cacheReclaimable += file.size;
    }
    categories.push({
      id: 'cache',
      bytes: cacheScan.bytes,
      files: cacheScan.files.length,
      truncated: cacheScan.truncated,
      safety: 'auto-safe',
      availableActions: ['clear-cache'],
      oldestMtime: cacheScan.oldestMtime,
      reclaimableBytes: cacheReclaimable,
    });

    // 7) browser (Chromium user-data dir; only regenerable cache dirs are cleanable)
    const browserScan = await walkFiles(browserDataDir(paths));
    const browserCleanSet = new Set<string>(BROWSER_CACHE_DIR_NAMES);
    let browserReclaimable = 0;
    for (const file of browserScan.files) {
      const parts = file.rel.split('/');
      if (parts.length >= 2 && parts[0] === 'Partitions') {
        if (parts.length >= 3 && browserCleanSet.has(parts[2]!)) browserReclaimable += file.size;
      } else if (browserCleanSet.has(parts[0]!)) {
        browserReclaimable += file.size;
      }
    }
    categories.push({
      id: 'browser',
      bytes: browserScan.bytes,
      files: browserScan.files.length,
      truncated: browserScan.truncated,
      safety: 'confirm',
      availableActions: ['clear-browser-cache'],
      oldestMtime: browserScan.oldestMtime,
      reclaimableBytes: browserReclaimable,
    });

    // 8) protected / display-only categories（复用 directoryUsageAsync + truncated）
    const usageOnly = async (id: string, root: string): Promise<StorageCategory> => {
      const usage = await directoryUsageAsync(root);
      return {
        id,
        bytes: usage.bytes,
        files: usage.files,
        truncated: usage.truncated,
        safety: 'protected',
        availableActions: [],
      };
    };
    categories.push(await usageOnly('toolchains', paths.toolchainsDir));
    categories.push(await usageOnly('plugins', paths.pluginsDir));
    categories.push(await usageOnly('skills-library', skillsLibraryDir(paths)));
    categories.push(await usageOnly('sandbox', sandboxRootDir(paths)));
    categories.push(await usageOnly('projects', projectsRootDir(paths)));
    categories.push(await usageOnly('plugin-data', paths.pluginDataDir));
    categories.push(await usageOnly('conversation-attachments', conversationsRootDir(paths)));
    categories.push(await usageOnly('agents', agentsRootDir(paths)));

    // workdir-checkpoints: display + manual git gc action（可回收量需实际 gc 后才能确定）
    const checkpointsUsage = await directoryUsageAsync(workdirsRootDir(paths));
    categories.push({
      id: 'workdir-checkpoints',
      bytes: checkpointsUsage.bytes,
      files: checkpointsUsage.files,
      truncated: checkpointsUsage.truncated,
      safety: 'confirm',
      availableActions: ['gc-workdir-checkpoints'],
    });

    // share-inbox: display + clear-expired-share action
    const shareUsage = await directoryUsageAsync(shareInboxRoot(paths));
    categories.push({
      id: 'share-inbox',
      bytes: shareUsage.bytes,
      files: shareUsage.files,
      truncated: shareUsage.truncated,
      safety: 'confirm',
      availableActions: ['clear-expired-share'],
    });

    // 9) bots（按 Bot 拆分；不含 workspaces，避免与 conversation-workspaces 重复计数）
    const botsRoot = botsRootDir(paths);
    const botsBreakdown: Array<{ id: string; bytes: number; files: number; truncated?: boolean }> =
      [];
    const workspacesBreakdown: Array<{
      id: string;
      bytes: number;
      files: number;
      truncated?: boolean;
    }> = [];
    let botsBytes = 0;
    let botsFiles = 0;
    let botsTruncated = false;
    let workspacesBytes = 0;
    let workspacesFiles = 0;
    let workspacesTruncated = false;
    const botsRootStat = safeLstat(botsRoot);
    if (botsRootStat !== null && !botsRootStat.isSymbolicLink() && botsRootStat.isDirectory()) {
      let botEntries: Dirent[];
      try {
        botEntries = readdirSync(botsRoot, { withFileTypes: true });
      } catch {
        botEntries = [];
      }
      for (const botEntry of botEntries) {
        if (!botEntry.isDirectory() || botEntry.isSymbolicLink()) continue;
        const botDir = path.join(botsRoot, botEntry.name);
        let botBytes = 0;
        let botFiles = 0;
        let botTruncated = false;
        let entryList: Dirent[];
        try {
          entryList = readdirSync(botDir, { withFileTypes: true });
        } catch {
          entryList = [];
        }
        for (const child of entryList) {
          if (child.isSymbolicLink()) continue;
          if (child.name === 'workspaces') continue;
          const usage = await directoryUsageAsync(path.join(botDir, child.name));
          botBytes += usage.bytes;
          botFiles += usage.files;
          botTruncated ||= usage.truncated;
        }
        botsBytes += botBytes;
        botsFiles += botFiles;
        botsTruncated ||= botTruncated;
        botsBreakdown.push({ id: botEntry.name, bytes: botBytes, files: botFiles, truncated: botTruncated });

        const wsUsage = await directoryUsageAsync(botWorkspacesRoot(paths, botEntry.name));
        workspacesBytes += wsUsage.bytes;
        workspacesFiles += wsUsage.files;
        workspacesTruncated ||= wsUsage.truncated;
        workspacesBreakdown.push({
          id: botEntry.name,
          bytes: wsUsage.bytes,
          files: wsUsage.files,
          truncated: wsUsage.truncated,
        });
        await yieldToEventLoop();
      }
    }
    categories.push({
      id: 'bots',
      bytes: botsBytes,
      files: botsFiles,
      truncated: botsTruncated,
      safety: 'protected',
      availableActions: [],
      breakdown: botsBreakdown,
    });
    categories.push({
      id: 'conversation-workspaces',
      bytes: workspacesBytes,
      files: workspacesFiles,
      truncated: workspacesTruncated,
      safety: 'protected',
      availableActions: [],
      breakdown: workspacesBreakdown,
    });

    // 10) databases（本体只展示；runs.db 的旧行由单独手动 action 清理）
    const runsStats = dbFileStats(paths, paths.runsDbPath);
    let deletableRuns: number | undefined;
    if (this.#runsDb !== null) {
      try {
        deletableRuns = await countDeletableRuns(
          this.#runsDb,
          now - STORAGE_OLD_RUNS_PRUNE_DEFAULT_DAYS * DAY_MS,
        );
      } catch {
        deletableRuns = undefined;
      }
    }
    categories.push({
      id: 'runs-db',
      bytes: runsStats.bytes,
      files: runsStats.files,
      truncated: false,
      safety: 'confirm',
      availableActions: ['purge-old-runs', 'vacuum-dbs'],
      mainBytes: runsStats.mainBytes,
      walBytes: runsStats.walBytes,
      shmBytes: runsStats.shmBytes,
      ...(deletableRuns !== undefined ? { deletableRuns } : {}),
    });
    const mainStats = dbFileStats(paths, paths.mainDbPath);
    categories.push({
      id: 'main-db',
      bytes: mainStats.bytes,
      files: mainStats.files,
      truncated: false,
      safety: 'protected',
      availableActions: [],
      mainBytes: mainStats.mainBytes,
      walBytes: mainStats.walBytes,
      shmBytes: mainStats.shmBytes,
    });

    const totalBytes = categories.reduce((sum, category) => sum + category.bytes, 0);
    let cleanableBytes = 0;
    let protectedBytes = 0;
    let autoSafeBytes = 0;
    let confirmBytes = 0;
    for (const category of categories) {
      if (category.safety !== 'protected' && category.availableActions.length > 0) {
        const reclaimable = category.reclaimableBytes ?? 0;
        cleanableBytes += reclaimable;
        if (category.safety === 'auto-safe') autoSafeBytes += reclaimable;
        else if (category.safety === 'confirm') confirmBytes += reclaimable;
      } else {
        protectedBytes += category.bytes;
      }
    }
    return {
      generatedAt: now,
      totalBytes,
      cleanableBytes,
      protectedBytes,
      autoSafeBytes,
      confirmBytes,
      categories,
    };
  }

  // --- cleanup --------------------------------------------------------------

  async cleanup(input: StorageCleanupInput): Promise<StorageCleanupOutput> {
    const parsed = storageCleanupInputSchema.safeParse(input);
    if (!parsed.success) throw new AppError('INVALID_INPUT', 'Invalid storage cleanup request');
    if (this.#busy) {
      throw new AppError('STORAGE_CLEANUP_BUSY', 'Storage maintenance is already running');
    }
    this.#busy = true;
    try {
      const results: StorageCleanupResultItem[] = [];
      for (const action of parsed.data.actions) {
        const params = 'params' in action ? action.params : undefined;
        results.push(await this.#runAction(action.id, params, 'manual'));
      }
      const usage = await this.scanUsage();
      return { results, usage };
    } finally {
      this.#busy = false;
    }
  }

  /**
   * Daily/startup auto-safe sweep: orphan requests, old terminal-run requests,
   * unreferenced widget posters. `clean-unreferenced-media` is NOT in the sweep:
   * it has to read + gunzip every remaining request archive (tens of GiB on a
   * long-lived install) and would hold `#busy` for minutes; it stays a manual
   * cleanup action. Returns null when another cleanup is in flight.
   */
  async sweep(): Promise<StorageCleanupResultItem[] | null> {
    if (this.#busy) return null;
    this.#busy = true;
    try {
      const results: StorageCleanupResultItem[] = [];
      results.push(await this.#runAction('clean-orphan-requests', {}, 'auto'));
      results.push(await this.#runAction('prune-old-requests', {}, 'auto'));
      results.push(await this.#runAction('clean-unreferenced-widget-posters', {}, 'auto'));
      return results;
    } finally {
      this.#busy = false;
    }
  }

  async #runAction(
    id: StorageActionId,
    params: { olderThanDays?: number; keep?: number } | undefined,
    trigger: 'manual' | 'auto',
  ): Promise<StorageCleanupResultItem> {
    const outcome = emptyOutcome(id);
    try {
      switch (id) {
        case 'clean-orphan-requests':
          await this.#cleanOrphanRequests(outcome);
          break;
        case 'prune-old-requests':
          await this.#pruneOldRequests(outcome, params?.olderThanDays);
          break;
        case 'compress-old-requests':
          await this.#compressOldRequests(outcome, params?.olderThanDays);
          break;
        case 'clean-unreferenced-media':
          await this.#cleanUnreferencedMedia(outcome);
          break;
        case 'clean-unreferenced-widget-posters':
          await this.#cleanUnreferencedWidgetPosters(outcome);
          break;
        case 'clear-logs':
          await this.#clearLogs(outcome);
          break;
        case 'prune-backups':
          await this.#pruneBackups(outcome, params?.keep);
          break;
        case 'clear-cache':
          await this.#clearCache(outcome);
          break;
        case 'clear-browser-cache':
          await this.#clearBrowserCache(outcome);
          break;
        case 'clear-expired-share':
          await this.#clearExpiredShare(outcome);
          break;
        case 'purge-old-runs':
          await this.#purgeOldRuns(outcome, params?.olderThanDays);
          break;
        case 'vacuum-dbs':
          await this.#vacuumDbs(outcome);
          break;
        case 'gc-workdir-checkpoints':
          await this.#gcWorkdirCheckpoints(outcome);
          break;
        default:
          outcome.failures.push(`unknown action: ${String(id)}`);
      }
    } catch (error) {
      outcome.failures.push(errorText(error));
    }
    try {
      await this.#audit.recordSystem('storage_cleanup', {
        trigger,
        action: outcome.id,
        freedBytes: outcome.freedBytes,
        deletedFiles: outcome.deletedFiles,
        deletedRows: outcome.deletedRows,
        compressedFiles: outcome.compressedFiles,
        compressionSavedBytes: outcome.compressionSavedBytes,
        skippedFiles: outcome.skippedFiles,
        failureCount: outcome.failures.length,
        failures: outcome.failures.slice(0, 10),
      });
    } catch (error) {
      this.#logger?.warn({ error: errorText(error) }, 'storage cleanup audit failed');
    }
    return outcome;
  }

  async #cleanOrphanRequests(outcome: StorageCleanupResultItem): Promise<void> {
    const db = this.#runsDb;
    if (db === null) {
      outcome.failures.push('runs database unavailable');
      return;
    }
    let refs: Set<string>;
    try {
      refs = await collectRequestRefs(db);
    } catch (error) {
      outcome.failures.push(`runs database read failed: ${errorText(error)}`);
      return;
    }
    const root = runStepRequestPayloadDir(this.#paths);
    const chain = validateRealDirectoryChain(this.#paths.home, root);
    if (!chain.ok) {
      if (!chain.missing) outcome.failures.push(chain.error ?? 'unsafe request payload dir');
      return;
    }
    const scan = await walkFiles(root);
    if (scan.rootError !== undefined) {
      outcome.failures.push(scan.rootError);
      return;
    }
    if (scan.truncated) {
      outcome.failures.push('request payload scan truncated');
      return;
    }
    const cutoff = this.#clock.now() - STORAGE_ORPHAN_GRACE_MS;
    for (let index = 0; index < scan.files.length; index += 1) {
      const file = scan.files[index]!;
      const rel = `media/run-steps/requests/${file.rel}`;
      if (isReferencedByDb(rel, refs)) continue;
      if (file.mtimeMs >= cutoff) continue;
      const removed = removeFileInside(root, file.abs);
      if (removed.error !== undefined) outcome.failures.push(`${file.rel}: ${removed.error}`);
      else if (removed.removed) {
        outcome.deletedFiles += 1;
        outcome.freedBytes += removed.bytes;
      }
      if (index % YIELD_EVERY === 0) await yieldToEventLoop();
    }
    removeEmptyRequestShardDirs(root);
  }

  async #pruneOldRequests(
    outcome: StorageCleanupResultItem,
    olderThanDays?: number,
  ): Promise<void> {
    const db = this.#runsDb;
    if (db === null) {
      outcome.failures.push('runs database unavailable');
      return;
    }
    const days = olderThanDays ?? STORAGE_REQUEST_PAYLOAD_RETENTION_DAYS;
    const cutoff = this.#clock.now() - days * DAY_MS;
    let oldRefs: Set<string>;
    try {
      oldRefs = await collectRequestRefs(db, { terminalBefore: cutoff });
    } catch (error) {
      outcome.failures.push(`runs database read failed: ${errorText(error)}`);
      return;
    }
    if (oldRefs.size === 0) return;
    const root = runStepRequestPayloadDir(this.#paths);
    const chain = validateRealDirectoryChain(this.#paths.home, root);
    if (!chain.ok) {
      if (!chain.missing) outcome.failures.push(chain.error ?? 'unsafe request payload dir');
      return;
    }
    const scan = await walkFiles(root);
    if (scan.rootError !== undefined) {
      outcome.failures.push(scan.rootError);
      return;
    }
    if (scan.truncated) {
      outcome.failures.push('request payload scan truncated');
      return;
    }
    const targets = new Set<string>();
    for (const ref of oldRefs) {
      for (const variant of requestPayloadPathVariants(ref)) targets.add(variant);
    }
    for (let index = 0; index < scan.files.length; index += 1) {
      const file = scan.files[index]!;
      const rel = `media/run-steps/requests/${file.rel}`;
      if (!targets.has(rel)) continue;
      const removed = removeFileInside(root, file.abs);
      if (removed.error !== undefined) outcome.failures.push(`${file.rel}: ${removed.error}`);
      else if (removed.removed) {
        outcome.deletedFiles += 1;
        outcome.freedBytes += removed.bytes;
      }
      if (index % YIELD_EVERY === 0) await yieldToEventLoop();
    }
    removeEmptyRequestShardDirs(root);
  }

  async #compressOldRequests(
    outcome: StorageCleanupResultItem,
    olderThanDays?: number,
  ): Promise<void> {
    const days = olderThanDays ?? STORAGE_COMPRESS_OLD_REQUESTS_DEFAULT_DAYS;
    const cutoff = this.#clock.now() - days * DAY_MS;
    const root = runStepRequestPayloadDir(this.#paths);
    const chain = validateRealDirectoryChain(this.#paths.home, root);
    if (!chain.ok) {
      if (!chain.missing) outcome.failures.push(chain.error ?? 'unsafe request payload dir');
      return;
    }
    const scan = await walkFiles(root);
    if (scan.rootError !== undefined) {
      outcome.failures.push(scan.rootError);
      return;
    }
    if (scan.truncated) {
      outcome.failures.push('request payload scan truncated');
      return;
    }
    const candidates = scan.files.filter(
      (file) => file.rel.endsWith('.json') && file.mtimeMs < cutoff,
    );
    let refs: Set<string> | null = null;
    let refsLoaded = false;
    let refsFailed = false;
    const isPlainReferenced = async (rel: string): Promise<boolean> => {
      if (!refsLoaded) {
        refsLoaded = true;
        if (this.#runsDb === null) {
          refsFailed = true;
        } else {
          try {
            refs = await collectRequestRefs(this.#runsDb);
          } catch (error) {
            refsFailed = true;
            outcome.failures.push(`runs database read failed: ${errorText(error)}`);
          }
        }
      }
      if (refsFailed || refs === null) return false;
      return refs.has(rel);
    };
    for (let index = 0; index < candidates.length; index += 1) {
      const file = candidates[index]!;
      const target = `${file.abs}.gz`;
      if (!isInsidePath(target, root)) {
        outcome.failures.push(`${file.rel}: path escaped root`);
        continue;
      }
      try {
        const existing = safeLstat(target);
        const overwriting = existing !== null;
        if (overwriting) {
          // Both .json and .json.gz exist. Only when the DB still references the
          // plain .json is the compressed sibling stale: recompress the plain file
          // over it and drop the plain file. Otherwise the .json.gz may be the
          // newer redacted copy — leave both and count as skipped (the plain file
          // is unreferenced and will be handled by orphan cleanup).
          const rel = `media/run-steps/requests/${file.rel}`;
          const plainReferenced = await isPlainReferenced(rel);
          if (!plainReferenced) {
            outcome.skippedFiles += 1;
            continue;
          }
        }
        const plain = readFileSync(file.abs);
        const compressed = gzipSync(plain);
        const temp = `${target}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
        writeFileSync(temp, compressed, { mode: 0o600 });
        renameSync(temp, target);
        try {
          utimesSync(target, new Date(file.mtimeMs), new Date(file.mtimeMs));
        } catch {
          // mtime preservation is best-effort
        }
        const removed = removeFileInside(root, file.abs);
        if (removed.error !== undefined) {
          outcome.failures.push(`${file.rel}: ${removed.error}`);
          if (!overwriting) {
            try {
              rmSync(target, { force: true });
            } catch {
              // rollback is best-effort
            }
          }
          continue;
        }
        if (removed.removed) {
          outcome.compressedFiles += 1;
          outcome.compressionSavedBytes += Math.max(0, plain.length - compressed.length);
        }
      } catch (error) {
        outcome.failures.push(`${file.rel}: ${errorText(error)}`);
      }
      if (index % 10 === 0) await yieldToEventLoop();
    }
  }

  async #cleanUnreferencedMedia(outcome: StorageCleanupResultItem): Promise<void> {
    const root = runStepMediaDir(this.#paths);
    const rootChain = validateRealDirectoryChain(this.#paths.home, root);
    if (!rootChain.ok) {
      if (!rootChain.missing) outcome.failures.push(rootChain.error ?? 'unsafe media root');
      return;
    }
    const cutoff = this.#clock.now() - STORAGE_EXTRACTED_MEDIA_GRACE_MS;
    const candidates = new Map<string, { abs: string; size: number }>();
    let entries;
    try {
      entries = readdirSync(root, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name === 'requests') continue;
      if (entry.isSymbolicLink() || !entry.isFile()) continue;
      if (!CONTENT_ADDRESSED_MEDIA_PATTERN.test(entry.name)) continue;
      const abs = path.join(root, entry.name);
      const stat = safeLstat(abs);
      if (stat === null || stat.isSymbolicLink() || !stat.isFile()) continue;
      if (stat.mtimeMs >= cutoff) continue;
      candidates.set(entry.name, { abs, size: stat.size });
    }
    if (candidates.size === 0) return;

    // One streaming pass over all remaining request payload files.
    const requestRoot = runStepRequestPayloadDir(this.#paths);
    const requestChain = validateRealDirectoryChain(this.#paths.home, requestRoot);
    if (!requestChain.ok && !requestChain.missing) {
      outcome.failures.push(requestChain.error ?? 'unsafe request payload dir');
      return;
    }
    const requestScan = requestChain.ok
      ? await walkFiles(requestRoot)
      : { files: [] as WalkedFile[], bytes: 0, truncated: false, oldestMtime: null };
    if (requestScan.rootError !== undefined) {
      outcome.failures.push(requestScan.rootError);
      return;
    }
    if (requestScan.truncated) {
      outcome.failures.push('request payload scan truncated');
      return;
    }
    const remaining = new Map(candidates);
    let skipped = 0;
    for (let index = 0; index < requestScan.files.length && remaining.size > 0; index += 1) {
      const file = requestScan.files[index]!;
      let text: string;
      try {
        const stat = lstatSync(file.abs);
        if (stat.size > MEDIA_SCAN_MAX_BYTES) {
          outcome.failures.push(`request scan skipped (oversized): ${file.rel}`);
          skipped += 1;
          continue;
        }
        const buffer = readFileSync(file.abs);
        if (file.abs.endsWith('.gz')) {
          text = gunzipSync(buffer, { maxOutputLength: MEDIA_SCAN_MAX_BYTES }).toString('utf8');
        } else {
          text = buffer.toString('utf8');
        }
      } catch (error) {
        outcome.failures.push(`request scan skipped: ${file.rel}: ${errorText(error)}`);
        skipped += 1;
        continue;
      }
      for (const match of text.matchAll(MEDIA_REFERENCE_PATTERN)) {
        const name = match[0].toLowerCase();
        if (remaining.has(name)) remaining.delete(name);
      }
      if (index % 50 === 0) await yieldToEventLoop();
    }

    // Fail closed: an unreadable / oversized archive may still reference any of
    // the candidate media, so delete nothing this run. The user can prune old
    // request archives (or purge old runs) and retry.
    if (skipped > 0) {
      outcome.failures.push(
        `unreferenced media not deleted: ${skipped} request archive(s) could not be scanned; run prune-old-requests or purge-old-runs first, then retry`,
      );
      return;
    }

    // Inline request payloads (write fallback when the local payload file could
    // not be written) also reference extracted media; scan them in pages.
    if (remaining.size > 0 && this.#runsDb !== null) {
      try {
        const pageSize = 200;
        let cursor = '';
        for (;;) {
          const rows = (await this.#runsDb
            .prepare(
              `select id, payload_json from run_steps
                where type = 'request'
                  and payload_json like '%media/run-steps/%'
                  and payload_json not like '%"localPayload"%'
                  and id > ?
                order by id asc
                limit ?`,
            )
            .all(cursor, pageSize)) as Array<{ id: string; payload_json: string | null }>;
          if (rows.length === 0) break;
          for (const row of rows) {
            if (typeof row.payload_json !== 'string') continue;
            for (const match of row.payload_json.matchAll(MEDIA_REFERENCE_PATTERN)) {
              const name = match[0].toLowerCase();
              if (remaining.has(name)) remaining.delete(name);
            }
          }
          cursor = rows[rows.length - 1]!.id;
          await yieldToEventLoop();
          if (rows.length < pageSize) break;
        }
      } catch (error) {
        outcome.failures.push(`inline request scan failed: ${errorText(error)}`);
        return;
      }
    }

    for (const [name, info] of remaining) {
      const removed = removeFileInside(root, info.abs);
      if (removed.error !== undefined) outcome.failures.push(`${name}: ${removed.error}`);
      else if (removed.removed) {
        outcome.deletedFiles += 1;
        outcome.freedBytes += removed.bytes;
      }
      await yieldToEventLoop();
    }
  }

  async #cleanUnreferencedWidgetPosters(outcome: StorageCleanupResultItem): Promise<void> {
    const db = this.#mainDb;
    if (db === null) {
      outcome.failures.push('main database unavailable');
      return;
    }
    const dir = widgetPosterDir(this.#paths);
    const chain = validateRealDirectoryChain(this.#paths.home, dir);
    if (!chain.ok) {
      if (!chain.missing) outcome.failures.push(chain.error ?? 'unsafe widget poster dir');
      return;
    }
    const before = await walkFiles(dir);
    if (before.rootError !== undefined) {
      outcome.failures.push(before.rootError);
      return;
    }
    const removed = await cleanupUnreferencedWidgetPosters(db, this.#paths, {
      now: this.#clock.now(),
    });
    const after = await walkFiles(dir);
    outcome.deletedFiles += removed;
    outcome.freedBytes += Math.max(0, before.bytes - after.bytes);
  }

  async #clearLogs(outcome: StorageCleanupResultItem): Promise<void> {
    const root = this.#paths.logsDir;
    const chain = validateRealDirectoryChain(this.#paths.home, root);
    if (!chain.ok) {
      if (!chain.missing) outcome.failures.push(chain.error ?? 'unsafe logs dir');
      return;
    }
    const scan = await walkFiles(root);
    if (scan.rootError !== undefined) {
      outcome.failures.push(scan.rootError);
      return;
    }
    if (scan.truncated) {
      outcome.failures.push('logs scan truncated');
      return;
    }
    // The currently open pino-roll log file is the newest kepcup*.log.
    let activeAbs: string | null = null;
    let activeMtime = -Infinity;
    for (const file of scan.files) {
      if (!KEPCUP_LOG_PATTERN.test(path.posix.basename(file.rel))) continue;
      if (file.mtimeMs > activeMtime) {
        activeMtime = file.mtimeMs;
        activeAbs = file.abs;
      }
    }
    for (let index = 0; index < scan.files.length; index += 1) {
      const file = scan.files[index]!;
      // Only rotated pino-roll logs are targets: keep the active log as well
      // as non-kepcup files in the logs dir (decision-model.jsonl, .DS_Store…).
      if (!KEPCUP_LOG_PATTERN.test(path.posix.basename(file.rel))) continue;
      if (file.abs === activeAbs) continue;
      const removed = removeFileInside(root, file.abs);
      if (removed.error !== undefined) outcome.failures.push(`${file.rel}: ${removed.error}`);
      else if (removed.removed) {
        outcome.deletedFiles += 1;
        outcome.freedBytes += removed.bytes;
      }
      if (index % YIELD_EVERY === 0) await yieldToEventLoop();
    }
  }

  async #pruneBackups(outcome: StorageCleanupResultItem, keep?: number): Promise<void> {
    const keepCount = Math.max(1, keep ?? STORAGE_BACKUPS_KEEP_DEFAULT);
    const root = path.resolve(this.#paths.backupsDir);
    const chain = validateRealDirectoryChain(this.#paths.home, root);
    if (!chain.ok) {
      if (!chain.missing) outcome.failures.push(chain.error ?? 'unsafe backups dir');
      return;
    }
    const backups = listBackups(root, 'main.db');
    if (backups.length <= keepCount) return;
    const toDelete = backups.slice(0, backups.length - keepCount);
    for (let index = 0; index < toDelete.length; index += 1) {
      const name = toDelete[index]!;
      const abs = path.join(root, name);
      if (!isInsidePath(abs, root)) {
        outcome.failures.push(`${name}: path escaped root`);
        continue;
      }
      const removed = removeFileInside(root, abs);
      if (removed.error !== undefined) outcome.failures.push(`${name}: ${removed.error}`);
      else if (removed.removed) {
        outcome.deletedFiles += 1;
        outcome.freedBytes += removed.bytes;
      }
    }
  }

  async #clearCache(outcome: StorageCleanupResultItem): Promise<void> {
    for (const name of CACHE_CLEAN_SUBDIRS) {
      const target = path.join(this.#paths.cacheDir, name);
      if (!isInsidePath(target, this.#paths.cacheDir)) continue;
      await clearDirectoryContents(this.#paths.home, target, outcome, { removeRoot: true });
    }
  }

  async #clearBrowserCache(outcome: StorageCleanupResultItem): Promise<void> {
    const root = browserDataDir(this.#paths);
    const chain = validateRealDirectoryChain(this.#paths.home, root);
    if (!chain.ok) {
      if (!chain.missing) outcome.failures.push(chain.error ?? 'unsafe browser dir');
      return;
    }
    const targets: string[] = [];
    for (const name of BROWSER_CACHE_DIR_NAMES) {
      targets.push(path.join(root, name));
    }
    const partitionsRoot = path.join(root, 'Partitions');
    const partitionsStat = safeLstat(partitionsRoot);
    if (
      partitionsStat !== null &&
      !partitionsStat.isSymbolicLink() &&
      partitionsStat.isDirectory()
    ) {
      let partitionEntries: Dirent[];
      try {
        partitionEntries = readdirSync(partitionsRoot, { withFileTypes: true });
      } catch {
        partitionEntries = [];
      }
      for (const partition of partitionEntries) {
        if (!partition.isDirectory() || partition.isSymbolicLink()) continue;
        for (const name of BROWSER_CACHE_DIR_NAMES) {
          targets.push(path.join(partitionsRoot, partition.name, name));
        }
      }
    }
    for (const target of targets) {
      if (!isInsidePath(target, root)) continue;
      await clearDirectoryContents(this.#paths.home, target, outcome, { removeRoot: true });
    }
  }

  async #clearExpiredShare(outcome: StorageCleanupResultItem): Promise<void> {
    const db = this.#mainDb;
    if (db === null) {
      outcome.failures.push('main database unavailable');
      return;
    }
    const now = this.#clock.now();
    const root = shareInboxRoot(this.#paths);
    const rootChain = validateRealDirectoryChain(this.#paths.home, root);
    if (!rootChain.ok && !rootChain.missing) {
      outcome.failures.push(rootChain.error ?? 'unsafe share inbox dir');
      return;
    }
    const rootUsable = rootChain.ok;
    let rows: Array<{ id: string }>;
    try {
      rows = (await db
        .prepare(
          "select id from share_intakes where state in ('failed_target', 'failed', 'done', 'received') and created_at < ?",
        )
        .all(now - SHARE_FAILED_TTL_MS)) as Array<{ id: string }>;
    } catch (error) {
      outcome.failures.push(`share intake query failed: ${errorText(error)}`);
      return;
    }
    for (const row of rows) {
      let canDeleteRow = true;
      if (isShareIntakeId(row.id)) {
        const dir = shareInboxDir(this.#paths, row.id);
        const chain = validateRealDirectoryChain(this.#paths.home, dir);
        if (!chain.ok) {
          if (!chain.missing) {
            outcome.failures.push(`${row.id}: ${chain.error}`);
            canDeleteRow = false;
          }
        } else {
          const scan = await walkFiles(dir);
          try {
            rmSync(dir, { recursive: true, force: true });
            outcome.deletedFiles += scan.files.length;
            outcome.freedBytes += scan.bytes;
          } catch (error) {
            outcome.failures.push(`${row.id}: ${errorText(error)}`);
            canDeleteRow = false;
          }
        }
      }
      if (!canDeleteRow) continue;
      try {
        await db.prepare('delete from share_intakes where id = ?').run(row.id);
        outcome.deletedRows += 1;
      } catch (error) {
        outcome.failures.push(`${row.id}: ${errorText(error)}`);
      }
    }
    // Orphan inbox dirs without a DB row, older than the stale window.
    if (rootUsable) {
      let names: string[];
      try {
        names = readdirSync(root);
      } catch {
        names = [];
      }
      for (const name of names) {
        if (!isShareIntakeId(name)) continue;
        const dir = shareInboxDir(this.#paths, name);
        const chain = validateRealDirectoryChain(this.#paths.home, dir);
        if (!chain.ok) {
          if (!chain.missing) outcome.failures.push(`${name}: ${chain.error}`);
          continue;
        }
        const stat = safeLstat(dir);
        if (stat === null || stat.isSymbolicLink() || !stat.isDirectory()) continue;
        if (now - stat.mtimeMs < SHARE_INBOX_STALE_MS) continue;
        try {
          const existing = await db
            .prepare('select 1 as present from share_intakes where id = ?')
            .get(name);
          if (existing !== undefined) continue;
          const scan = await walkFiles(dir);
          rmSync(dir, { recursive: true, force: true });
          outcome.deletedFiles += scan.files.length;
          outcome.freedBytes += scan.bytes;
        } catch (error) {
          outcome.failures.push(`${name}: ${errorText(error)}`);
        }
      }
    }
  }

  async #purgeOldRuns(
    outcome: StorageCleanupResultItem,
    olderThanDays?: number,
  ): Promise<void> {
    const db = this.#runsDb;
    if (db === null) {
      outcome.failures.push('runs database unavailable');
      return;
    }
    const days = olderThanDays ?? STORAGE_OLD_RUNS_PRUNE_DEFAULT_DAYS;
    const cutoff = this.#clock.now() - days * DAY_MS;
    const requestRoot = runStepRequestPayloadDir(this.#paths);
    const requestChain = validateRealDirectoryChain(this.#paths.home, requestRoot);
    let filesSafe = requestChain.ok;
    if (!requestChain.ok && !requestChain.missing) {
      outcome.failures.push(requestChain.error ?? 'unsafe request payload dir');
      filesSafe = false;
    }
    // sqlite-only service (see collectRequestRefs): use JSON1 directly.
    const pathExpr =
      "case when json_valid(payload_json) then json_extract(payload_json, '$.localPayload.path') end";
    const batchSize = 400;
    let deletedAny = false;
    for (;;) {
      const rows = (await db
        .prepare(
          `select id from runs where status in ${TERMINAL_RUN_STATUSES_SQL} and coalesce(ended_at, created_at) < ? order by id limit ?`,
        )
        .all(cutoff, batchSize)) as Array<{ id: string }>;
      if (rows.length === 0) break;
      const ids = rows.map((row) => row.id);
      const placeholders = ids.map(() => '?').join(', ');
      const stepRows = (await db
        .prepare(
          `select ${pathExpr} as local_path from run_steps where run_id in (${placeholders}) and type = 'request' and payload_json like '%"localPayload"%'`,
        )
        .all(...ids)) as Array<{ local_path: unknown }>;
      if (filesSafe) {
        for (const step of stepRows) {
          let ref: string | null;
          try {
            ref = storedRequestPayloadPath({
              localPayload: { path: step.local_path as string },
            });
          } catch {
            ref = null;
          }
          if (ref === null) continue;
          for (const variant of requestPayloadPathVariants(ref)) {
            const abs = resolveRequestPayloadPath(this.#paths, variant);
            if (abs === null) continue;
            const removed = removeFileInside(requestRoot, abs);
            if (removed.error !== undefined) outcome.failures.push(`${variant}: ${removed.error}`);
            else if (removed.removed) {
              outcome.deletedFiles += 1;
              outcome.freedBytes += removed.bytes;
            }
          }
        }
      }
      await db.transaction(
        async (tx) => {
          const stepsResult = await tx
            .prepare(`delete from run_steps where run_id in (${placeholders})`)
            .run(...ids);
          const result = await tx
            .prepare(`delete from runs where id in (${placeholders})`)
            .run(...ids);
          outcome.deletedRows += Number(stepsResult.changes) + Number(result.changes);
        },
        { mode: 'immediate' },
      );
      deletedAny = true;
      if (filesSafe) removeEmptyRequestShardDirs(requestRoot);
      await yieldToEventLoop();
      if (rows.length < batchSize) break;
    }
    if (deletedAny && db.dialect === 'sqlite') {
      try {
        await checkpointTruncate(db);
      } catch (error) {
        outcome.failures.push(`runs.db checkpoint failed: ${errorText(error)}`);
      }
    }
  }

  async #vacuumDbs(outcome: StorageCleanupResultItem): Promise<void> {
    const before =
      dbFileStats(this.#paths, this.#paths.runsDbPath).bytes +
      dbFileStats(this.#paths, this.#paths.mainDbPath).bytes;
    const mainDb = this.#mainDb;
    const runsDb = this.#runsDb;
    if (mainDb === null && runsDb === null) {
      outcome.failures.push('databases unavailable');
      return;
    }
    const vacuumOne = async (db: Database, label: string): Promise<void> => {
      if (db.dialect !== 'sqlite') {
        outcome.failures.push(`${label} is not sqlite; vacuum skipped`);
        return;
      }
      try {
        const first = await checkpointTruncate(db);
        if (first.busy !== 0) outcome.failures.push(`${label} wal_checkpoint busy`);
        await db.exec('VACUUM');
        const second = await checkpointTruncate(db);
        if (second.busy !== 0) outcome.failures.push(`${label} wal_checkpoint busy after vacuum`);
      } catch (error) {
        outcome.failures.push(`${label} vacuum failed: ${errorText(error)}`);
      }
    };
    if (mainDb !== null) await vacuumOne(mainDb, 'main.db');
    if (runsDb !== null) await vacuumOne(runsDb, 'runs.db');
    const after =
      dbFileStats(this.#paths, this.#paths.runsDbPath).bytes +
      dbFileStats(this.#paths, this.#paths.mainDbPath).bytes;
    outcome.freedBytes += Math.max(0, before - after);
  }

  async #gcWorkdirCheckpoints(outcome: StorageCleanupResultItem): Promise<void> {
    const root = workdirsRootDir(this.#paths);
    const rootChain = validateRealDirectoryChain(this.#paths.home, root);
    if (!rootChain.ok) {
      if (!rootChain.missing) outcome.failures.push(rootChain.error ?? 'unsafe workdirs root');
      return;
    }
    let entries;
    try {
      entries = readdirSync(root, { withFileTypes: true });
    } catch (error) {
      outcome.failures.push(errorText(error));
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const repo = path.join(root, entry.name, 'checkpoints.git');
      if (!isInsidePath(repo, root)) continue;
      const chain = validateRealDirectoryChain(this.#paths.home, repo);
      if (!chain.ok) {
        if (!chain.missing) outcome.failures.push(`${entry.name}: ${chain.error}`);
        continue;
      }
      const before = await directoryUsageAsync(repo, 1_000_000);
      const result = await runGitGc(repo);
      if (!result.ok) {
        outcome.failures.push(`${entry.name}: ${result.error ?? 'git gc failed'}`);
        continue;
      }
      const after = await directoryUsageAsync(repo, 1_000_000);
      outcome.freedBytes += Math.max(0, before.bytes - after.bytes);
      await yieldToEventLoop();
    }
  }

}
