import { existsSync } from 'node:fs';
import { MEMORY_DB_POOL_MAX } from '@kepcup/shared';
import type { CoreLogger } from '../infra/logger.js';
import { botMemoryDbPath, type AppPaths } from '../infra/paths.js';
import type { DatabaseProvider, SqlDialect } from '../data/types.js';
import type { DatabaseIndexFactory } from '../data/search.js';
import { MemoryStore } from './store.js';

export interface MemoryDbManagerDeps {
  paths: AppPaths;
  /** Opens the per-bot memory databases, migrations applied. */
  provider: DatabaseProvider;
  /**
   * Dialect of the provider's handles: SQLite keeps one `memory.db` file per
   * bot, PostgreSQL shares one `${prefix}_memory` schema for every bot (so
   * "has a memory database" means "has rows of its own" there).
   */
  dialect: SqlDialect;
  /** Index factory of the provider (search P3A, vectors P3V-A); absent = dialect fallback. */
  indexes?: DatabaseIndexFactory | undefined;
  clock: () => number;
  logger: CoreLogger;
}

/**
 * Opens the bot memory stores on demand through the provider and keeps at most
 * MEMORY_DB_POOL_MAX connections, closing the least recently used one
 * (docs/dev/phases/P07-memory.md 范围). SQLite: one encrypted `memory.db` per
 * bot, migrated from `migrations/memory/`. PostgreSQL: one shared memory
 * schema for all bots, every row scoped by `bot_id`.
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

  /**
   * Whether the bot has memory of its own; never creates a SQLite database.
   *
   * SQLite: the bot's `bots/<id>/memory.db` file exists. PostgreSQL: the
   * `${prefix}_memory` schema is shared by every bot and always exists after
   * the first open, so the question is whether this bot has written anything
   * into it — at least one `memory_items` or `memory_meta` row with its
   * `bot_id`. Opening the PostgreSQL store is harmless: it is one shared
   * handle for all bots, not a per-bot resource.
   */
  async exists(botId: string): Promise<boolean> {
    if (this.#deps.dialect === 'sqlite') {
      return existsSync(botMemoryDbPath(this.#deps.paths, botId));
    }
    const db = await this.#deps.provider.openMemory(botId);
    const row = await db
      .prepare(
        `select
           (case when exists (select 1 from memory_items where bot_id = ?) then 1 else 0 end) as has_items,
           (case when exists (select 1 from memory_meta where bot_id = ?) then 1 else 0 end) as has_meta`,
      )
      .get<{ has_items: number; has_meta: number }>(botId, botId);
    return row !== undefined && (row.has_items === 1 || row.has_meta === 1);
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
    const store = new MemoryStore({
      db,
      clock: this.#deps.clock,
      ...(this.#deps.logger !== undefined ? { logger: this.#deps.logger } : {}),
      ...(this.#deps.indexes !== undefined ? { indexes: this.#deps.indexes } : {}),
    });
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

/** Waits for an opening to be over, whether it succeeded or failed. */
function settled(pending: Promise<unknown> | undefined): Promise<void> {
  return pending === undefined ? Promise.resolve() : pending.then(nothing, nothing);
}

function nothing(): void {}
