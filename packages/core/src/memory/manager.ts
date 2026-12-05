import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { MEMORY_DB_POOL_MAX } from '@kepcup/shared';
import type { SqliteDatabase } from '../infra/db.js';
import type { CoreLogger } from '../infra/logger.js';
import { runMigrations } from '../infra/migrate.js';
import { botMemoryDbPath, type AppPaths } from '../infra/paths.js';
import type { DatabaseProvider } from '../data/types.js';
import { MemoryStore } from './store.js';

export interface MemoryDbManagerDeps {
  paths: AppPaths;
  /** Opens the per-bot memory databases, migrations applied. */
  provider: DatabaseProvider;
  clock: () => number;
  logger: CoreLogger;
}

/**
 * Opens per-bot memory.db on demand through the provider (encrypted, migrated
 * from migrations/memory/) and keeps at most MEMORY_DB_POOL_MAX connections,
 * closing the least recently used one (docs/dev/phases/P07-memory.md 范围).
 */
export class MemoryDbManager {
  readonly #deps: MemoryDbManagerDeps;
  /** Insertion order = LRU order (Map semantics); newest last. */
  readonly #open = new Map<string, MemoryStore>();
  /**
   * Stores being opened, by bot. Calls that arrive while a bot's database is
   * being opened share that opening: each would otherwise get a connection of
   * its own, and two connections to one file each hold a transaction lock of
   * their own.
   */
  readonly #opening = new Map<string, Promise<MemoryStore>>();

  constructor(deps: MemoryDbManagerDeps) {
    this.#deps = deps;
  }

  /** Store for one bot; opening creates `bots/{id}/memory.db` on demand. */
  async for(botId: string): Promise<MemoryStore> {
    const open = this.#open.get(botId);
    if (open !== undefined) {
      this.#open.delete(botId);
      this.#open.set(botId, open); // bump LRU position
      return open;
    }
    let pending = this.#opening.get(botId);
    if (pending === undefined) {
      pending = this.#openStore(botId).finally(() => {
        // A failed opening is not held on to: the next call opens again.
        this.#opening.delete(botId);
      });
      this.#opening.set(botId, pending);
    }
    return pending;
  }

  /** True when the bot's memory database file exists on disk (no open). */
  exists(botId: string): boolean {
    return existsSync(botMemoryDbPath(this.#deps.paths, botId));
  }

  /** Currently open connections (pool cap observable for tests/ops). */
  get openCount(): number {
    return this.#open.size;
  }

  /** Closes one bot's connection (bot deletion cascade). */
  async closeBot(botId: string): Promise<void> {
    // An opening still under way would put the store back into the pool after
    // this call, on a database whose directory is about to go.
    await settled(this.#opening.get(botId));
    const store = this.#open.get(botId);
    if (store === undefined) return;
    this.#open.delete(botId);
    await store.close();
  }

  async closeAll(): Promise<void> {
    // Same reason as above, for every store: openings under way are let in first.
    await Promise.allSettled([...this.#opening.values()]);
    for (const [botId, store] of [...this.#open.entries()]) {
      this.#open.delete(botId);
      await store.close();
    }
  }

  async #openStore(botId: string): Promise<MemoryStore> {
    const db = await this.#deps.provider.openMemory(botId);
    const store = new MemoryStore({ db, clock: this.#deps.clock, logger: this.#deps.logger });
    store.setBot(botId);
    this.#open.set(botId, store);
    await this.#evict();
    return store;
  }

  async #evict(): Promise<void> {
    while (this.#open.size > MEMORY_DB_POOL_MAX) {
      const oldest = this.#open.keys().next();
      if (oldest.done === true) break;
      const botId = oldest.value;
      const store = this.#open.get(botId);
      this.#open.delete(botId);
      await store?.close();
      this.#deps.logger.debug({ botId }, 'evicted memory db from pool');
    }
  }
}

let memoryMigrationsUrlCache: string | null = null;

/** `migrations/memory/` next to the compiled module (src/ or dist/). */
export function memoryMigrationsUrl(): string {
  if (memoryMigrationsUrlCache === null) {
    memoryMigrationsUrlCache = fileURLToPath(new URL('../../migrations/memory/', import.meta.url));
  }
  return memoryMigrationsUrlCache;
}

/**
 * Applies the memory migrations to a raw connection. The databases core opens
 * are migrated by the provider; this is for tests and tools that prepare a
 * memory.db by hand.
 */
export function runMemoryMigrations(db: SqliteDatabase): void {
  runMigrations(db, memoryMigrationsUrl());
}

/** Waits for an opening to be over, whether it succeeded or failed. */
function settled(pending: Promise<unknown> | undefined): Promise<void> {
  return pending === undefined ? Promise.resolve() : pending.then(nothing, nothing);
}

function nothing(): void {}
