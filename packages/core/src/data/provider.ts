/**
 * The SQLite `DatabaseProvider`: core's default provider.
 *
 * It opens the four kinds of database exactly as core did before a provider
 * existed (same files, same derived keys, same migrations), so a data home
 * moves between the two without conversion, and wraps every connection in the
 * SQLite adapter (`./sqlite.ts`).
 *
 * Every `openX` call opens a new handle. Caching the per-bot memory and
 * per-project wiki connections is left to `MemoryDbManager` and
 * `WikiIndexManager`, which call `openMemory` / `openWiki` through this
 * provider. The provider remembers the handles it opened; a handle drops out
 * as soon as it is closed, by the provider or by its user, and `close()`
 * closes the ones still open. A provider can be used again after `close()`.
 */
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AppError } from '@kepcup/shared';
import {
  backupBeforeMigration,
  restoreDatabaseBackup,
  type DbBackupRecord,
} from '../infra/backup.js';
import { deriveKey, KEY_INFO, memoryDbKeyInfo, wikiDbKeyInfo } from '../infra/crypto.js';
import { closeDatabase, openDatabase, type SqliteDatabase } from '../infra/db.js';
import type { CoreLogger } from '../infra/logger.js';
import { migrationTargetVersion, readUserVersion, runMigrations } from '../infra/migrate.js';
import { botMemoryDbPath, projectWikiDbPath, type AppPaths } from '../infra/paths.js';
import { WIKI_DB_USER_VERSION, WIKI_FTS_DDL } from './sqlite-schema.js';
import { createSqliteDatabase } from './sqlite.js';
import { createSqliteSearchIndex } from './sqlite-search.js';
import { createSqliteVectorIndex } from './sqlite-vector.js';
import type { Database, DatabaseProvider } from './types.js';

export interface SqliteProviderOptions {
  paths: AppPaths;
  /** Raw master key; per-database keys are derived exactly as today. */
  masterKey: Uint8Array;
  /**
   * Migration directories. The defaults sit next to the compiled module
   * (`packages/core/migrations/<kind>/`), like `migrationsUrl` in `start.ts`.
   */
  migrationsDirs?: { main?: string; runs?: string; memory?: string };
  logger?: CoreLogger;
  /** Clock of the pre-migration backup file names; `Date.now()` when omitted. */
  nowMs?: () => number;
  /**
   * Test seam (BR-P13-007): replaces the production restore of the
   * pre-migration backup, so a test can inject a failing restore.
   */
  restoreBackup?: typeof restoreDatabaseBackup;
}

/** `migrations/<kind>/` next to the compiled module. This file sits one level below `start.ts`. */
function defaultMigrationsDir(kind: 'main' | 'runs' | 'memory'): string {
  return fileURLToPath(new URL(`../../migrations/${kind}/`, import.meta.url));
}

const systemNowMs = (): number => Date.now();

/**
 * Closes a connection whose opening failed, so that nothing leaks. A close
 * that fails itself must not hide the error that got here.
 */
function closeAfterFailedOpen(raw: SqliteDatabase): void {
  try {
    closeDatabase(raw);
  } catch {
    // The error of the opening is the one to report.
  }
}

export function createSqliteProvider(options: SqliteProviderOptions): DatabaseProvider {
  return new SqliteProvider(options);
}

class SqliteProvider implements DatabaseProvider {
  /** SQLite files can be backed up by the P13 pre-migration backup code. */
  readonly supportsFileBackup = true;
  /** The four FTS5 tables and sqlite-vec, behind the handle the caller holds. */
  readonly indexes = {
    createSearchIndex: (db: Database) => createSqliteSearchIndex(db),
    createVectorIndex: (db: Database, scope: { botId: string }) =>
      createSqliteVectorIndex(db, {
        botId: scope.botId,
        ...(this.#logger !== undefined ? { logger: this.#logger } : {}),
      }),
  };
  readonly #paths: AppPaths;
  readonly #masterKey: Uint8Array;
  readonly #dirs: { main: string; runs: string; memory: string };
  readonly #logger: CoreLogger | undefined;
  readonly #nowMs: () => number;
  readonly #restoreBackup: typeof restoreDatabaseBackup;
  /** Handles this provider opened that are not closed yet. */
  readonly #open = new Set<Database>();

  constructor(options: SqliteProviderOptions) {
    this.#paths = options.paths;
    this.#masterKey = options.masterKey;
    this.#dirs = {
      main: options.migrationsDirs?.main ?? defaultMigrationsDir('main'),
      runs: options.migrationsDirs?.runs ?? defaultMigrationsDir('runs'),
      memory: options.migrationsDirs?.memory ?? defaultMigrationsDir('memory'),
    };
    this.#logger = options.logger;
    this.#nowMs = options.nowMs ?? systemNowMs;
    this.#restoreBackup = options.restoreBackup ?? restoreDatabaseBackup;
  }

  async openMain(): Promise<Database> {
    const paths = this.#paths;
    const logger = this.#logger;
    const raw = openDatabase({
      path: paths.mainDbPath,
      key: deriveKey(this.#masterKey, KEY_INFO.mainDb),
    });
    // P13 任务 5: the backup MUST happen before ANY migration step runs. A
    // failed migration restores the backup and surfaces a structured error;
    // the caller turns it into core status `error` with the reason.
    // `supportsFileBackup === false` (the PostgreSQL provider) never reaches
    // this code; the guard keeps the capability contract explicit and leaves
    // `backup` null, so the restore branch below cannot touch a nonexistent
    // backup file.
    let backup: DbBackupRecord | null = null;
    try {
      if (this.supportsFileBackup) {
        backup = await backupBeforeMigration(raw, {
          dbPath: paths.mainDbPath,
          backupsDir: paths.backupsDir,
          currentVersion: readUserVersion(raw),
          targetVersion: migrationTargetVersion(this.#dirs.main),
          nowMs: this.#nowMs(),
          logger,
        });
      }
      runMigrations(raw, this.#dirs.main, { logger });
    } catch (error) {
      closeAfterFailedOpen(raw);
      // BR-P13-007: whether the automatic restore succeeded is part of the
      // truth the surfaced reason must tell — a failed restore is NOT
      // reported as "your data was put back".
      let restoreFailed = false;
      if (backup !== null) {
        try {
          this.#restoreBackup({
            dbPath: paths.mainDbPath,
            backupPath: backup.path,
            logger,
          });
        } catch (restoreError) {
          restoreFailed = true;
          logger?.error(
            { backup: backup.path, error: String(restoreError) },
            'restoring the pre-migration backup failed',
          );
        }
      }
      // Structured error paths (P13 任务 5 + BR-P13-007): the surfaced reason
      // states exactly what happened — restored, or restore ALSO failed (with
      // a no-further-damage instruction instead of a false reassurance).
      if (error instanceof AppError && error.code === 'MIGRATION_FAILED' && backup !== null) {
        const backupName = path.basename(backup.path);
        throw restoreFailed
          ? new AppError(
              'MIGRATION_FAILED',
              `数据迁移失败，且自动恢复升级前的备份未成功。请勿改动或删除数据目录（${paths.home}），可从 backups/${backupName} 手动恢复`,
              { reason: error.message },
            )
          : new AppError(
              'MIGRATION_FAILED',
              `数据迁移失败，已恢复升级前的 main.db 备份（${backupName}），应用未改动你的数据`,
              { reason: error.message },
            );
      }
      throw error;
    }
    return this.#wrap(raw);
  }

  async openRuns(): Promise<Database> {
    const logger = this.#logger;
    const raw = openDatabase({
      path: this.#paths.runsDbPath,
      key: deriveKey(this.#masterKey, KEY_INFO.runsDb),
    });
    try {
      runMigrations(raw, this.#dirs.runs, { logger });
    } catch (error) {
      // A refused or broken migration must not leak the connection.
      closeAfterFailedOpen(raw);
      throw error;
    }
    return this.#wrap(raw);
  }

  async openMemory(botId: string): Promise<Database> {
    const dbPath = botMemoryDbPath(this.#paths, botId);
    mkdirSync(path.dirname(dbPath), { recursive: true });
    const raw = openDatabase({
      path: dbPath,
      key: deriveKey(this.#masterKey, memoryDbKeyInfo(botId)),
    });
    try {
      runMigrations(raw, this.#dirs.memory);
    } catch (error) {
      // A refused (newer-schema) or broken migration must not leak the
      // connection: every access would otherwise open another one.
      closeAfterFailedOpen(raw);
      throw error;
    }
    return this.#wrap(raw);
  }

  async openWiki(projectId: string): Promise<Database> {
    const dbPath = projectWikiDbPath(this.#paths, projectId);
    mkdirSync(path.dirname(dbPath), { recursive: true });
    const raw = openDatabase({
      path: dbPath,
      key: deriveKey(this.#masterKey, wikiDbKeyInfo(projectId)),
    });
    try {
      raw.exec(WIKI_FTS_DDL);
      raw.pragma(`user_version = ${WIKI_DB_USER_VERSION}`);
    } catch (error) {
      closeAfterFailedOpen(raw);
      throw error;
    }
    return this.#wrap(raw);
  }

  async close(): Promise<void> {
    let firstFailure: { error: unknown } | null = null;
    for (const handle of [...this.#open]) {
      try {
        await handle.close();
      } catch (error) {
        // Already-closed handles resolve at once; a failing one must not keep the others open.
        firstFailure ??= { error };
        this.#logger?.warn({ error: errorText(error) }, 'closing a database handle failed');
      }
    }
    if (firstFailure !== null) throw firstFailure.error;
  }

  #wrap(raw: SqliteDatabase): Database {
    const logger = this.#logger;
    const handle = createSqliteDatabase(raw, {
      ...(logger !== undefined ? { logger } : {}),
      onClosed: () => this.#open.delete(handle),
    });
    this.#open.add(handle);
    return handle;
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
