/**
 * Async data-access contract of `@kepcup/core`.
 *
 * Types only, no runtime code. P0 freezes the shape; the SQLite adapter
 * (P1A, inside this package, on top of better-sqlite3) and the PostgreSQL
 * adapter (P2, a separate package) implement it later. Nothing here may
 * import `better-sqlite3-multiple-ciphers` or `pg`: the driver-free fake in
 * `test/unit/data-contract.test.ts` satisfies every interface.
 *
 * ## Row value conventions
 *
 * Adapters hand back the same JavaScript shapes on every dialect, which is
 * what lets a call site keep a single row type:
 *
 * - integer columns: `number` inside the safe integer range;
 * - text columns: `string`;
 * - JSON columns: `string` (stored as text, parsed by the caller);
 * - time columns: UTC milliseconds as `number`;
 * - 0/1 booleans: `number`.
 *
 * Binary (BLOB) columns (`secrets.ciphertext` / `iv` / `tag`,
 * `micro_app_files.content`) are read today but are not covered by this list;
 * their PostgreSQL representation is left to P2.
 *
 * ## Not part of the contract
 *
 * - Statement sub-APIs `iterate`, `pluck`, `raw`, `reader`, `columns`,
 *   `expand`, `safeIntegers` and `bind`, and the `Statement.readonly` property.
 * - Named parameters: passing one object to `get` / `all` / `run`.
 * - SQLite-only database capabilities: `pragma`, `function`, `createFunction`,
 *   `aggregate`, `loadExtension`, `unloadExtension`, `backup`,
 *   `defaultSafeIntegers`.
 * - The synchronous better-sqlite3 transaction form that returns a callable
 *   (`const run = db.transaction(fn); run()`). `Database.transaction` is
 *   always awaited.
 *
 * `Statement.readonly`, named parameters and the mixed binding (positional
 * arguments first, one named object last) only occur on the widget custom-SQL
 * path, where the SQL text comes from widget authors: the parent process
 * validates it in `widgets/query-gate.ts` and a child process runs it in
 * `widgets/query-runner.ts`. That path is exempt: it stays synchronous and
 * SQLite-only. The SQLite-only capabilities stay inside the SQLite adapter,
 * the migration runner and the backup code.
 */

import type { DatabaseIndexFactory } from './search.js';

/** SQL dialect a `Database` handle talks to. */
export type SqlDialect = 'sqlite' | 'postgres';

/**
 * Locking behaviour a transaction starts with.
 *
 * - `deferred`: locks are taken when first needed.
 * - `immediate`: the write lock is taken when the transaction begins, so no
 *   other writer can slip between the transaction's reads and its writes.
 */
export type TransactionMode = 'deferred' | 'immediate';

/** Options of `Database.transaction`. */
export interface TransactionOptions {
  /**
   * Locking behaviour of the transaction; `deferred` when omitted.
   * `immediate` is better-sqlite3's `.immediate()` (`BEGIN IMMEDIATE`) and is
   * ignored on PostgreSQL.
   */
  mode?: TransactionMode;
}

/**
 * Result of `Statement.run`, shaped like better-sqlite3's `RunResult` minus
 * the fields nobody reads.
 */
export interface RunResult {
  /**
   * Number of rows the statement changed. Always a plain `number`: call sites
   * compare it, return it and add to it. A PostgreSQL adapter must turn the
   * driver's "no count" (`null`) into `0`.
   */
  changes: number;
  /**
   * Rowid of the last inserted row. No business code reads it; the field
   * exists to stay aligned with SQLite's `RunResult`. `0` on PostgreSQL when
   * the statement has no `RETURNING` clause.
   */
  lastInsertRowid: number | bigint;
}

/**
 * A compiled statement. `Database.prepare` returns it synchronously; the
 * executions (`get` / `all` / `run`) are asynchronous.
 *
 * Parameters are positional: one value per `?` placeholder, in order. SQL is
 * written with `?` on every dialect; translating the placeholders is the
 * adapter's job. Passing a single object to bind named parameters is not part
 * of the contract, and the PostgreSQL adapter rejects it.
 *
 * Rows default to `unknown`. State the row type at the call site, either with
 * the type argument (`get<Row>(…)`) or with an assertion on the result.
 */
export interface Statement {
  /**
   * Executes the statement and resolves to its first row, or to `undefined`
   * when it returns none.
   */
  get<T = unknown>(...params: unknown[]): Promise<T | undefined>;
  /** Executes the statement and resolves to all of its rows, empty when it returns none. */
  all<T = unknown>(...params: unknown[]): Promise<T[]>;
  /** Executes the statement and resolves to how many rows it changed. */
  run(...params: unknown[]): Promise<RunResult>;
}

/**
 * A handle on one database.
 *
 * A `DatabaseProvider` hands out root handles; `transaction` hands its
 * callback a transaction-bound handle. Both use this interface, but only the
 * transaction handle is guaranteed to sit inside the transaction (see
 * `inTransaction` and `transaction`).
 */
export interface Database {
  /** Dialect of the database this handle talks to, for the few queries that must branch on it. */
  readonly dialect: SqlDialect;

  /**
   * Whether a transaction opened through `transaction()` is in progress on
   * the connection this handle is bound to.
   *
   * - The `tx` given to a `transaction` callback (and anything derived from
   *   it) is always `true`.
   * - A single-connection adapter (SQLite) also reports `true` on the parent
   *   handle while its transaction is open: both share one connection.
   * - The root handle of a pooled adapter (PostgreSQL) is always `false`,
   *   because it is bound to no connection.
   *
   * Code that must behave the same on both dialects inspects the `tx` it was
   * given, never a root handle.
   */
  readonly inTransaction: boolean;

  /**
   * Compiles `sql` and returns the statement synchronously, without doing any
   * I/O, so it can be called where `await` is impossible. Only `get` / `all` /
   * `run` are asynchronous.
   *
   * Because no I/O happens here, `prepare` is not where SQL gets validated:
   * a malformed statement fails when it is executed (the SQLite adapter may
   * still throw here). See `Statement` for parameters and row types.
   */
  prepare(sql: string): Statement;

  /**
   * Runs `sql` and discards any result. Meant for schema statements, not for
   * data access: it takes no parameters. A caller may pass a whole script as
   * one `sql` (a migration file is one argument), so `sql` may contain several
   * `;`-separated statements.
   */
  exec(sql: string): Promise<void>;

  /**
   * Runs `fn` inside a transaction and resolves to whatever `fn` resolves to.
   *
   * - The callback receives the transaction-bound handle `tx` and must use
   *   only `tx` (and handles derived from it) for its database work. With a
   *   pooled adapter the root handle is not bound to the transaction's
   *   connection, so a statement issued through it runs outside the
   *   transaction.
   * - Nested transactions go through the callback's handle,
   *   `tx.transaction(…)`; both dialects implement them as savepoints.
   * - When `fn` rejects, the transaction (for a nested one, its savepoint) is
   *   rolled back and the rejection propagates.
   * - `mode` selects the locking behaviour; `immediate` is ignored on
   *   PostgreSQL.
   *
   * Keep the callback to database work. A rollback cannot undo anything
   * else, so file and network side effects belong before the transaction or
   * after it has committed.
   */
  transaction<T>(fn: (tx: Database) => Promise<T>, options?: TransactionOptions): Promise<T>;

  /**
   * Closes this handle. On SQLite it closes the database file, after the
   * adapter's own shutdown steps such as WAL checkpoints. On PostgreSQL a
   * transaction handle or the shared pool handle has nothing of its own to
   * close: it is a no-op or only releases the connection it used; pooled
   * connections are shut down by `DatabaseProvider.close`.
   */
  close(): Promise<void>;
}

/**
 * The seam through which core services obtain `Database` handles. A provider
 * backs one core instance and owns every handle it handed out. Whether
 * repeated `openMemory` / `openWiki` calls with the same id return a cached
 * handle or a new one is up to the implementation.
 */
export interface DatabaseProvider {
  /** The main database: bots, conversations, messages, settings and most other domain tables. */
  openMain(): Promise<Database>;
  /** The runs database, kept apart from the main one: runs, tasks, tool effects and other execution records. */
  openRuns(): Promise<Database>;
  /**
   * The memory database of one Bot. One scope per `botId`; how scopes are
   * isolated is the adapter's business.
   */
  openMemory(botId: string): Promise<Database>;
  /**
   * The wiki index database of one project. One scope per `projectId`; it is
   * a full-text index with a single `wiki_fts` virtual table. Its schema is
   * embedded DDL applied through `exec` when the database is opened, not a
   * `runMigrations` migration set.
   */
  openWiki(projectId: string): Promise<Database>;
  /**
   * Whether core's file-level pre-migration backup applies to this provider.
   *
   * Omitted or `true` means the provider keeps its data in files that can be
   * snapshotted and restored by the SQLite backup code; `false` means backups
   * are the deployment's responsibility (for example a PostgreSQL server's
   * `pg_dump` / managed snapshots), so core must not create or restore a
   * file-level backup. This is an additive P2 capability flag; providers that
   * predate it keep the `true` semantics.
   */
  readonly supportsFileBackup?: boolean;
  /**
   * Full-text search indexes of this provider (additive P3A capability).
   *
   * Omitted means the provider has no search implementation: core degrades
   * explicitly (index writes skipped, search returns no hits) instead of
   * failing the main write paths. The SQLite and PostgreSQL providers both
   * implement it. `Database` and `Statement` are unchanged by this extension.
   * P3V-A adds the vector index to the same factory.
   */
  readonly indexes?: DatabaseIndexFactory;
  /** Closes every handle this provider opened. */
  close(): Promise<void>;
}
