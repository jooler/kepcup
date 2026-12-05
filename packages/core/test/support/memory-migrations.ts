import { fileURLToPath } from 'node:url';
import type { SqliteDatabase } from '../../src/infra/db.js';
import { runMigrations } from '../../src/infra/migrate.js';

let memoryMigrationsUrlCache: string | null = null;

/**
 * `migrations/memory/` next to the source module (`../../` from this
 * test/support file lands in `packages/core/`, same as from `src/memory/`).
 *
 * Test-only: the databases core opens are migrated by the provider; this is
 * for tests and tools that prepare a memory.db by hand.
 */
export function memoryMigrationsUrl(): string {
  if (memoryMigrationsUrlCache === null) {
    memoryMigrationsUrlCache = fileURLToPath(new URL('../../migrations/memory/', import.meta.url));
  }
  return memoryMigrationsUrlCache;
}

/** Applies the memory migrations to a raw connection prepared by hand. */
export function runMemoryMigrations(db: SqliteDatabase): void {
  runMigrations(db, memoryMigrationsUrl());
}
