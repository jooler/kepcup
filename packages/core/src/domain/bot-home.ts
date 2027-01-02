import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  type Dirent,
  type Stats,
} from 'node:fs';
import path from 'node:path';

import {
  AppError,
  BOT_HOME_ENTRY_LIST_MAX,
  BOT_HOME_SCAN_MAX_FILES,
  BOT_HOME_SCAN_MAX_MS,
  type BotHomeEntry,
  type BotHomeInfo,
  type Run,
  WORKFLOW_HOME_DIR_NAME,
} from '@kepcup/shared';

import { rmSync } from '../infra/fs-rm.js';
import { canonicalPath, botHomePath, isInsidePath, type AppPaths } from '../infra/paths.js';
import type { Clock } from '../infra/clock.js';
import type { RunIdentity } from '../agent/types.js';
import type { AuditService } from './audit.js';
import type { RunsService } from './runs.js';

/** Initial permission bits of a Bot Home directory (D154 §4). */
export const BOT_HOME_MODE = 0o700;

/** The refusal text of every unsafe path shape (`BOT_HOME_INVALID`). */
export const BOT_HOME_INVALID_REASON = '员工文件夹路径不安全，拒绝操作';

/** D154 §3.5: clear is refused while a home task is still running. */
export const BOT_HOME_BUSY_REASON = '有任务正在使用这个文件夹，先停止后再清空';

/** One bot the startup backfill could not ensure (`BOT_HOME_INVALID` etc.). */
export interface BotHomeBackfillFailure {
  botId: string;
  code: string;
  message: string;
}

/** Outcome of {@link BotHomeService.backfill}: counts plus per-bot failures. */
export interface BotHomeBackfillResult {
  created: number;
  existing: number;
  failed: BotHomeBackfillFailure[];
}

export interface BotHomeServiceDeps {
  paths: AppPaths;
  runs: Pick<RunsService, 'listActiveByBot'>;
  audit: Pick<AuditService, 'record'>;
  clock: Clock;
}

/**
 * Host-side owner of `{dataHome}/bots/{botId}/home/` (D154).
 *
 * The path itself comes from `botHomePath` (the single source of truth); this
 * service adds the filesystem semantics: the symlink / realpath guard, lazy
 * creation (0700), the bounded scan behind `bots.home.info` and the `clear`
 * operation. Every entry point runs {@link assertPath} first, so a home that
 * was replaced by a symlink to `wiki/`, another bot's home or a directory
 * outside the data home is `BOT_HOME_INVALID` instead of being followed.
 *
 * Nothing here creates the directory except {@link ensure} and a successful
 * {@link clear} (which recreates the empty folder): `info` and a no-op clear
 * never create it.
 */
export class BotHomeService {
  readonly #deps: BotHomeServiceDeps;

  constructor(deps: BotHomeServiceDeps) {
    this.#deps = deps;
  }

  /** `bots/{botId}/home/` (no filesystem access). */
  pathFor(botId: string): string {
    return botHomePath(this.#deps.paths, botId);
  }

  /**
   * Verifies the home's shape without touching it: absent is `{exists:false}`;
   * present must be a real directory whose realpath is exactly the expected
   * `{dataHome}/bots/{botId}/home`. Anything else throws `BOT_HOME_INVALID`.
   */
  assertPath(botId: string): { exists: boolean } {
    const home = this.pathFor(botId);
    let stats;
    try {
      stats = lstatSync(home);
    } catch (error) {
      if (isMissingPathError(error)) return { exists: false };
      throw new AppError('BOT_HOME_INVALID', BOT_HOME_INVALID_REASON);
    }
    if (!stats.isDirectory() || stats.isSymbolicLink()) {
      throw new AppError('BOT_HOME_INVALID', BOT_HOME_INVALID_REASON);
    }
    let real: string;
    try {
      real = realpathSync(home);
    } catch (error) {
      if (isMissingPathError(error)) return { exists: false };
      throw new AppError('BOT_HOME_INVALID', BOT_HOME_INVALID_REASON);
    }
    // `paths.home` is canonical already (resolvePaths); exact equality is the
    // guard: a home symlinked to wiki/ or another bot's home resolves away.
    if (real !== home) {
      throw new AppError('BOT_HOME_INVALID', BOT_HOME_INVALID_REASON);
    }
    return { exists: true };
  }

  /**
   * Rejects a home whose existing parent chain below `paths.home` is not a
   * real directory chain: a symlinked (or non-directory) `bots/` or
   * `bots/{botId}/` would make `mkdirSync(home)` create a directory outside
   * the data home. Checked before anything is created; missing components are
   * fine (the mkdir creates real ones). `paths.home` itself is trusted —
   * `resolvePaths` canonicalizes it — and is not re-checked. The window
   * between this check and the mkdir is a known TOCTOU residual risk.
   */
  #assertParentChain(botId: string): void {
    const root = this.#deps.paths.home;
    const home = this.pathFor(botId);
    const relative = path.relative(root, path.dirname(home));
    if (
      relative.length === 0 ||
      relative === '..' ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative)
    ) {
      throw new AppError('BOT_HOME_INVALID', BOT_HOME_INVALID_REASON);
    }
    let current = root;
    for (const component of relative.split(path.sep)) {
      if (component.length === 0) continue;
      current = path.join(current, component);
      let stats;
      try {
        stats = lstatSync(current);
      } catch (error) {
        // Missing (or blocked by a missing parent): mkdir will create a real
        // directory; deeper components cannot exist before their parent does.
        if (isMissingPathError(error)) continue;
        throw new AppError('BOT_HOME_INVALID', BOT_HOME_INVALID_REASON);
      }
      // A link could redirect the create outside the data home, and a regular
      // file cannot hold it; both are refused before mkdir runs.
      if (stats.isSymbolicLink() || !stats.isDirectory()) {
        throw new AppError('BOT_HOME_INVALID', BOT_HOME_INVALID_REASON);
      }
    }
  }

  /**
   * Creates the home (0700) on first use. An existing home keeps its
   * permissions. The create is preceded by {@link #assertParentChain} (so a
   * symlinked parent is refused before anything is created) and followed by
   * another {@link assertPath} as the final guard.
   */
  ensure(botId: string): string {
    const home = this.pathFor(botId);
    if (this.assertPath(botId).exists) return home;
    this.#assertParentChain(botId);
    try {
      mkdirSync(home, { recursive: true, mode: BOT_HOME_MODE });
      if (process.platform !== 'win32') chmodSync(home, BOT_HOME_MODE);
    } catch (error) {
      if (error instanceof AppError) throw error;
      const message = error instanceof Error ? error.message : String(error);
      throw new AppError('INTERNAL', `创建员工文件夹失败：${message}`);
    }
    // The parent chain was checked before the create; this re-run is the
    // TOCTOU backstop: a component swapped for a symlink after that check
    // makes the home resolve elsewhere and is caught here.
    this.assertPath(botId);
    return home;
  }

  /**
   * Best-effort startup backfill (2026-12-11 supplement to D154 §4): ensures
   * every given bot has its home, creating the missing ones (0700) and leaving
   * existing homes untouched. A bot that fails (a symlinked home, a regular
   * file at the path, a symlinked parent) is reported instead of thrown, so a
   * broken bot never blocks startup or the other bots. No audit entry: this is
   * startup maintenance, not a user action.
   */
  backfill(botIds: readonly string[]): BotHomeBackfillResult {
    const result: BotHomeBackfillResult = { created: 0, existing: 0, failed: [] };
    for (const botId of botIds) {
      try {
        if (this.assertPath(botId).exists) {
          result.existing += 1;
          continue;
        }
        this.ensure(botId);
        result.created += 1;
      } catch (error) {
        result.failed.push({
          botId,
          code: error instanceof AppError ? error.code : 'INTERNAL',
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return result;
  }

  /**
   * Bounded summary of the home for `bots.home.info`: recursive file count and
   * byte total, top-level entries and truncation flags. Symbolic links are
   * entries of kind `'link'` and are never followed. Sensitive names are not
   * filtered here — the gateway decides what the Bot may read; the user-facing
   * listing shows what the folder holds.
   */
  info(botId: string): BotHomeInfo {
    const home = this.pathFor(botId);
    if (!this.assertPath(botId).exists) {
      return {
        path: home,
        exists: false,
        bytes: 0,
        files: 0,
        truncated: false,
        entries: [],
        updatedAt: 0,
      };
    }
    let homeStats;
    try {
      homeStats = lstatSync(home);
    } catch {
      throw new AppError('BOT_HOME_INVALID', BOT_HOME_INVALID_REASON);
    }
    const started = this.#deps.clock.now();
    let truncated = false;

    // Top-level listing first: it is what the UI shows, and it stays useful
    // even when the recursive scan below is cut short. Names are sorted before
    // the per-entry lstat so the list cap also bounds the lstat work; the loop
    // keeps the same clock deadline as the recursive scan.
    let dirents: Dirent[] = [];
    try {
      dirents = readdirSync(home, { withFileTypes: true });
    } catch {
      truncated = true;
    }
    dirents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    if (dirents.length > BOT_HOME_ENTRY_LIST_MAX) {
      dirents = dirents.slice(0, BOT_HOME_ENTRY_LIST_MAX);
      truncated = true;
    }
    const entries: BotHomeEntry[] = [];
    for (const entry of dirents) {
      if (this.#deps.clock.now() - started > BOT_HOME_SCAN_MAX_MS) {
        truncated = true;
        break;
      }
      const full = path.join(home, entry.name);
      let stats;
      try {
        stats = lstatSync(full);
      } catch {
        // Vanished / unreadable between readdir and lstat: report the entry
        // with what the dirent knows and mark the summary as incomplete.
        truncated = true;
        entries.push({
          name: entry.name,
          kind: direntKind(entry),
          bytes: 0,
          modifiedAt: 0,
        });
        continue;
      }
      entries.push({
        name: entry.name,
        kind: kindOf(stats),
        bytes: Math.max(0, Math.round(stats.size)),
        modifiedAt: Math.max(0, Math.round(stats.mtimeMs)),
      });
    }

    let files = 0;
    let bytes = 0;
    const stack = [home];
    scan: while (stack.length > 0) {
      if (this.#deps.clock.now() - started > BOT_HOME_SCAN_MAX_MS) {
        truncated = true;
        break;
      }
      const dir = stack.pop()!;
      let dirents;
      try {
        dirents = readdirSync(dir, { withFileTypes: true });
      } catch {
        // An unreadable directory means the summary may be incomplete.
        truncated = true;
        continue;
      }
      for (const entry of dirents) {
        if (this.#deps.clock.now() - started > BOT_HOME_SCAN_MAX_MS) {
          truncated = true;
          break scan;
        }
        const full = path.join(dir, entry.name);
        let stats;
        try {
          stats = lstatSync(full);
        } catch {
          truncated = true;
          continue;
        }
        // Links are never followed: not traversed, not counted.
        if (stats.isSymbolicLink()) continue;
        if (stats.isDirectory()) {
          stack.push(full);
          continue;
        }
        if (!stats.isFile()) continue;
        files += 1;
        bytes += Math.max(0, Math.round(stats.size));
        if (files >= BOT_HOME_SCAN_MAX_FILES) {
          truncated = true;
          break scan;
        }
      }
    }

    return {
      path: home,
      exists: true,
      bytes,
      files,
      truncated,
      entries,
      updatedAt: Math.max(0, Math.round(homeStats.mtimeMs)),
    };
  }

  /**
   * Removes everything inside the home and recreates it empty (0700).
   *
   * No-op when the home does not exist (it is not created). Refused with
   * `BOT_HOME_BUSY` while a non-terminal task runs with a cwd inside the home;
   * the check runs again right before deleting to narrow the start race. A
   * symbolic link inside the home is deleted as a link, never followed.
   * Audited as `bot_home_cleared` with counts only (no file names).
   */
  async clear(botId: string): Promise<{ ok: true; bytes: number; files: number }> {
    const home = this.pathFor(botId);
    if (!this.assertPath(botId).exists) {
      await this.#recordCleared(botId, 0, 0);
      return { ok: true, bytes: 0, files: 0 };
    }
    if (await this.#hasActiveHomeTask(botId)) {
      throw new AppError('BOT_HOME_BUSY', BOT_HOME_BUSY_REASON);
    }
    const summary = this.info(botId);
    // Close the scan-to-delete window: a task may have started while the
    // summary was computed. Still busy → refuse; nothing was deleted yet.
    if (await this.#hasActiveHomeTask(botId)) {
      throw new AppError('BOT_HOME_BUSY', BOT_HOME_BUSY_REASON);
    }
    try {
      for (const entry of readdirSync(home, { withFileTypes: true })) {
        // D74：工作流定义（`workflows/`）在清空 Bot Home 时保留（设计 74 §3.1.1）。
        if (entry.name === WORKFLOW_HOME_DIR_NAME) continue;
        // rmSync removes a symlink itself (never its target), and is the
        // Windows read-only-aware variant used across the data directory.
        rmSync(path.join(home, entry.name), { recursive: true, force: true });
      }
      mkdirSync(home, { recursive: true, mode: BOT_HOME_MODE });
      if (process.platform !== 'win32') chmodSync(home, BOT_HOME_MODE);
      // The folder must survive the delete as a real 0700 directory.
      this.assertPath(botId);
    } catch (error) {
      if (error instanceof AppError) throw error;
      const message = error instanceof Error ? error.message : String(error);
      throw new AppError('INTERNAL', `清空员工文件夹失败：${message}`);
    }
    await this.#recordCleared(botId, summary.files, summary.bytes);
    return { ok: true, bytes: summary.bytes, files: summary.files };
  }

  async #hasActiveHomeTask(botId: string): Promise<boolean> {
    const home = canonicalPath(this.pathFor(botId));
    const active: Run[] = await this.#deps.runs.listActiveByBot(botId);
    return active.some(
      (run) =>
        run.loopType === 'task' &&
        run.taskCwd !== null &&
        isInsidePath(canonicalPath(run.taskCwd), home),
    );
  }

  async #recordCleared(botId: string, files: number, bytes: number): Promise<void> {
    // Host pseudo identity: clear is a user action, not a run's.
    const identity: RunIdentity = {
      runId: '',
      botId,
      conversationId: null,
      loopType: 'host',
    };
    await this.#deps.audit.record(identity, 'bot_home_cleared', { files, bytes });
  }
}

function isMissingPathError(error: unknown): boolean {
  const code = (error as { code?: string } | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function kindOf(stats: Stats): BotHomeEntry['kind'] {
  if (stats.isSymbolicLink()) return 'link';
  if (stats.isFile()) return 'file';
  if (stats.isDirectory()) return 'dir';
  return 'other';
}

function direntKind(dirent: Dirent): BotHomeEntry['kind'] {
  if (dirent.isSymbolicLink()) return 'link';
  if (dirent.isFile()) return 'file';
  if (dirent.isDirectory()) return 'dir';
  return 'other';
}
