import { existsSync } from 'node:fs';
import { MEMORY_DB_POOL_MAX } from '@kepcup/shared';
import { projectWikiDbPath, type AppPaths } from '../infra/paths.js';
import type { CoreLogger } from '../infra/logger.js';
import type { DatabaseProvider } from '../data/types.js';
import { WikiIndexStore } from './index-store.js';

export interface WikiIndexManagerDeps {
  paths: AppPaths;
  /** Opens the project index databases, `wiki_fts` already created. */
  provider: DatabaseProvider;
  clock: () => number;
  logger: CoreLogger;
}

/**
 * Pools the project wikis' `wiki.db` connections, opened on demand through the
 * provider (the database holds only `wiki_fts` — design 41 §8.3) and keeps at
 * most MEMORY_DB_POOL_MAX of them, closing the least recently used one (same
 * pooling shape as MemoryDbManager).
 */
export class WikiIndexManager {
  readonly #deps: WikiIndexManagerDeps;
  /** Insertion order = LRU order (Map semantics); newest last. */
  readonly #open = new Map<string, WikiIndexStore>();
  /**
   * Indexes being opened, by project. Calls that arrive while a project's
   * database is being opened share that opening: each would otherwise get a
   * connection of its own, and two connections to one file each hold a
   * transaction lock of their own.
   */
  readonly #opening = new Map<string, Promise<WikiIndexStore>>();

  constructor(deps: WikiIndexManagerDeps) {
    this.#deps = deps;
  }

  /** Index of one project wiki; opening creates `projects/{id}/wiki.db` on demand. */
  async forProject(projectId: string): Promise<WikiIndexStore> {
    const open = this.#open.get(projectId);
    if (open !== undefined) {
      this.#open.delete(projectId);
      this.#open.set(projectId, open); // bump LRU position
      return open;
    }
    let pending = this.#opening.get(projectId);
    if (pending === undefined) {
      pending = this.#openProject(projectId).finally(() => {
        // A failed opening is not held on to: the next call opens again.
        this.#opening.delete(projectId);
      });
      this.#opening.set(projectId, pending);
    }
    return pending;
  }

  /**
   * True when the project's wiki index database file exists on disk (no open).
   *
   * SQLite-only by construction: PostgreSQL's `openWiki` shares the memory
   * schema and has no per-project file, so this always answers false there.
   * P3D confirmed there is no production caller (the only user is the
   * file-backed unit test in `wiki-index-store.test.ts`); "does this owner
   * have indexed pages" on either dialect is `WikiIndexStore.wikiPageCount()`
   * / `wikiPagePaths()`. Do not build a PostgreSQL existence check on this
   * method.
   */
  exists(projectId: string): boolean {
    return existsSync(projectWikiDbPath(this.#deps.paths, projectId));
  }

  /** Currently open connections (pool cap observable for tests/ops). */
  get openCount(): number {
    return this.#open.size;
  }

  /** Closes one project's connection (project deletion cascade: close BEFORE the directory goes). */
  async closeProject(projectId: string): Promise<void> {
    // An opening still under way would put the index back into the pool after this call.
    await settled(this.#opening.get(projectId));
    const store = this.#open.get(projectId);
    if (store === undefined) return;
    this.#open.delete(projectId);
    await store.close();
  }

  async closeAll(): Promise<void> {
    // Same reason as above, for every index: openings under way are let in first.
    await Promise.allSettled([...this.#opening.values()]);
    for (const [projectId, store] of [...this.#open.entries()]) {
      this.#open.delete(projectId);
      await store.close();
    }
  }

  async #openProject(projectId: string): Promise<WikiIndexStore> {
    const db = await this.#deps.provider.openWiki(projectId);
    const indexes = this.#deps.provider.indexes;
    const store = new WikiIndexStore(db, {
      ...(indexes !== undefined ? { indexes } : {}),
      scope: () => ({ ownerKind: 'project', ownerId: projectId }),
    });
    this.#open.set(projectId, store);
    await this.#evict();
    return store;
  }

  async #evict(): Promise<void> {
    while (this.#open.size > MEMORY_DB_POOL_MAX) {
      const oldest = this.#open.keys().next();
      if (oldest.done === true) break;
      const projectId = oldest.value;
      const store = this.#open.get(projectId);
      this.#open.delete(projectId);
      await store?.close();
      this.#deps.logger.debug({ projectId }, 'evicted project wiki db from pool');
    }
  }
}

/** Waits for an opening to be over, whether it succeeded or failed. */
function settled(pending: Promise<unknown> | undefined): Promise<void> {
  return pending === undefined ? Promise.resolve() : pending.then(nothing, nothing);
}

function nothing(): void {}
