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
export const BOT_HOME_INVALID_REASON = 'Bot 文件夹路径不安全，拒绝操作';

/** D154 §3.5: clear is refused while a home task is still running. */
export const BOT_HOME_BUSY_REASON = '有任务正在使用这个文件夹，先停止后再清空';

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
   * Creates the home (0700) on first use. An existing home keeps its
   * permissions. The create is followed by another {@link assertPath}, so a
   * parent directory that is a symlink is caught after the fact.
   */
  ensure(botId: string): string {
    const home = this.pathFor(botId);
    if (this.assertPath(botId).exists) return home;
    try {
      mkdirSync(home, { recursive: true, mode: BOT_HOME_MODE });
      if (process.platform !== 'win32') chmodSync(home, BOT_HOME_MODE);
    } catch (error) {
      if (error instanceof AppError) throw error;
      const message = error instanceof Error ? error.message : String(error);
      throw new AppError('INTERNAL', `创建 Bot 文件夹失败：${message}`);
    }
    // Re-run the guard: a parent directory that is a symlink is only visible
    // after the create (the home itself resolved elsewhere).
    this.assertPath(botId);
    return home;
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
      throw new AppError('INTERNAL', `清空 Bot 文件夹失败：${message}`);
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
