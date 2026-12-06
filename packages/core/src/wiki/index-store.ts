import type { Database } from '../data/types.js';
import type {
  DatabaseIndexFactory,
  SearchIndex,
  WikiSearchRow,
  WikiSearchScope,
} from '../data/search.js';
import { resolveSearchIndex } from '../data/search-index.js';
import { segmentForFts, segmentTerms } from '../infra/text-segment.js';

/** Owner scope of one wiki index (PostgreSQL; a SQLite file is already scoped). */
export type WikiIndexScope = () => WikiSearchScope | null;

export interface WikiIndexStoreOptions {
  /** Search-index factory of the provider (P3A); absent = SQLite default. */
  indexes?: DatabaseIndexFactory | undefined;
  /**
   * Owner scope carried into every index call. The Bot store learns its id
   * after construction (`setBot`), hence the getter; the project store closes
   * over its project id.
   */
  scope?: WikiIndexScope | undefined;
}

/**
 * The `wiki_fts` index of one wiki owner (D92 T1b WP9). Bots keep theirs in
 * `memory.db` (MemoryStore delegates to one of these); every project wiki owns
 * a dedicated encrypted `wiki.db` holding only this table (design 41 §8.3 —
 * the project index must never land in a member bot's private memory.db).
 * Every write segments text through infra/text-segment.ts; the SQL lives in
 * the `SearchIndex` (P3A: SQLite FTS5 as before, P3B: the shared
 * PostgreSQL `wiki_search`), and the scope is what a shared-schema index needs
 * to find the owner's rows.
 */
export class WikiIndexStore {
  readonly #db: Database;
  readonly #search: SearchIndex;
  readonly #scope: WikiIndexScope | undefined;

  constructor(db: Database, options: WikiIndexStoreOptions = {}) {
    this.#db = db;
    this.#search = resolveSearchIndex(db, options.indexes);
    this.#scope = options.scope;
  }

  /** Replaces the index row of one wiki page (incremental maintenance update). */
  async wikiUpsertPage(pagePath: string, title: string, content: string): Promise<void> {
    const scope = this.#scope?.() ?? undefined;
    const row: WikiSearchRow = {
      pagePath,
      title,
      segmentedText: segmentForFts(`${title}\n${content}`),
      ...(scope !== undefined ? { ownerKind: scope.ownerKind, ownerId: scope.ownerId } : {}),
    };
    await this.#search.upsertWikiPage(row, this.#db);
  }

  async wikiDeletePage(pagePath: string): Promise<void> {
    await this.#search.deleteWikiPage(pagePath, this.#scope?.() ?? undefined, this.#db);
  }

  /** Drops every wiki page row (rollback / full reindex). */
  async wikiClearPages(): Promise<void> {
    await this.#search.clearWiki(this.#scope?.() ?? undefined, this.#db);
  }

  /**
   * Wiki page search (wiki_search tool / wiki.search RPC): OR composition +
   * bm25 ranking (same Chinese-recall rationale as memory retrieval, P07) with
   * an FTS5 snippet as the hit preview.
   */
  async wikiSearch(
    queryText: string,
    limit: number,
  ): Promise<Array<{ path: string; title: string; snippet: string }>> {
    const scope = this.#scope?.() ?? undefined;
    const hits = await this.#search.search(
      {
        kind: 'wiki',
        text: queryText,
        terms: segmentTerms(queryText),
        mode: 'or',
        limit,
        ...(scope !== undefined ? { ownerKind: scope.ownerKind, ownerId: scope.ownerId } : {}),
      },
      this.#db,
    );
    return hits.map((hit) => ({
      path: hit.id,
      title: hit.title ?? '',
      snippet: hit.snippet ?? '',
    }));
  }

  /** Distinct indexed page count (bot-deletion dialog preview). */
  async wikiPageCount(): Promise<number> {
    return await this.#search.wikiPageCount(this.#scope?.() ?? undefined, this.#db);
  }

  /** All indexed page paths (startup FTS reconciliation, BR-P09-009). */
  async wikiPagePaths(): Promise<string[]> {
    return await this.#search.wikiPagePaths(this.#scope?.() ?? undefined, this.#db);
  }

  /**
   * Closes the underlying connection (pool eviction / project deletion /
   * shutdown). No checkpoint of its own, for the same reason as
   * `MemoryStore.close`: the adapter's `close` runs the driver shutdown.
   */
  async close(): Promise<void> {
    await this.#db.close();
  }
}
