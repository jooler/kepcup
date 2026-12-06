/**
 * SQLite implementation of the async data-access contract (`./types.ts`).
 *
 * One adapter per better-sqlite3 connection. It keeps everything the callers
 * rely on today and adds what an awaited `transaction` needs:
 *
 * ## Eager execution
 * `get` / `all` / `run` / `exec` run their SQL synchronously at the call, as the
 * raw driver does, and hand back an already-settled promise; an error thrown by
 * the driver becomes a rejection and is never wrapped. `prepare` compiles
 * synchronously too, so a malformed statement still fails at `prepare`. A call
 * site that forgets `await` therefore keeps today's ordering on SQLite: the
 * statement after it sees the write. `exec` is for schema statements: beginning
 * or ending a transaction through it bypasses the locking below.
 *
 * ## Transactions
 * A transaction opened through the root handle takes the connection's lock: the
 * next `transaction` call waits, first come first served. While it is open,
 * calls made through the root handle (`prepare(...).get/all/run`, `exec`) do
 * not run at once. They are queued and executed in order once the transaction
 * has committed or rolled back, on the settled state, before the next
 * transaction begins. A root-handle call thus never reads uncommitted data and
 * is never swept into a transaction someone else rolls back, which is what a
 * pooled PostgreSQL adapter does by construction. A `transaction` or `close`
 * requested on the root handle meanwhile waits in the same queue, in order.
 * `close` waits for the transaction in flight before it closes the connection,
 * but no longer than `CLOSE_WAIT_MAX_MS`: a callback that has not returned by
 * then has the connection closed under it, is rolled back and fails with
 * `DB_CLOSED`.
 *
 * The callback must do its database work through the `tx` handle it receives;
 * `tx.transaction` nests through `SAVEPOINT kepcup_sp_<n>` (a name that never
 * collides with the one better-sqlite3 gives its own nesting). Using a
 * transaction handle after its transaction ended fails with `DB_CLOSED`:
 * `prepare` throws, the asynchronous methods reject.
 *
 * ## Stall guard
 * A callback that awaits a root-handle request deadlocks: the request waits for
 * the transaction, the transaction waits for the request. That request has to
 * be told apart from one made by code that has nothing to do with the
 * transaction and only has to wait. A callback should not await anything but
 * its database work; should it all the same, the requests of other async
 * chains must neither fail nor be run inside a transaction that is not theirs.
 *
 * So a request queued behind an open transaction is marked, as it is queued, as
 * coming from inside the transaction's callback or from outside. Inside means:
 * made in the callback given to `transaction`, or in anything the callback went
 * on to run, awaited or not, down through timers and event handlers. The
 * adapter knows because it runs each callback inside an `AsyncLocalStorage`
 * context holding the open transaction, which Node carries along every
 * continuation descended from the callback. The context answers that one
 * question and nothing else: it is not a way to get at the transaction handle.
 * Business code always passes the `tx` it was given, explicitly, to whatever
 * runs on its behalf. A context left behind by a transaction that has ended
 * matches no open transaction. Code whose context Node does not carry counts
 * as outside.
 *
 * When the first request is queued, an `unref`'d timer starts. If, when it
 * fires, requests are still queued and the transaction handles have done no
 * database work since the timer started, the transaction counts as stalled:
 *
 * - where `__KEPCUP_TEST_HOOKS__` is on (tests, dev, e2e, and anything that
 *   runs the package's own `dist/`) every request from inside is rejected with
 *   `DB_TX_SCOPE`, naming where the transaction was opened and where each
 *   queued request was made, and an error is logged;
 * - the packaged bundle runs the requests from inside on the open transaction
 *   right away, which is how synchronous code behaves today, and logs a warning.
 *
 * Requests from outside are left alone: they keep waiting for the transaction
 * and run on the settled state once it has ended, however long that takes; the
 * first quiet timeout only logs a notice naming the transaction. Once it has
 * stayed quiet for `STALL_LONG_STOP_WINDOWS` timeouts in a row they are refused
 * with `DB_TX_SCOPE`, in every build. A transaction that does no database work
 * for that long waits on something that is not database work or that never
 * completes: other code cannot wait on it for good, and running its requests
 * inside a transaction that may never commit would not help it either. The
 * transaction itself is left to its callback; only `close` puts an end to it
 * (see "Transactions").
 *
 * A transaction that has done database work in the meantime is not flagged: the
 * timer starts over. So requests from inside are flagged whenever the
 * transaction stays quiet for one whole timeout with them waiting, which also
 * covers a callback that merely awaits slowly between its statements; the
 * production fallback then equals what synchronous code does today. The
 * timeout must therefore sit far above any pause the process can take,
 * synchronous ones included: they delay the transaction and its timer alike. A
 * queued `close` alone is never flagged, it just waits, up to the bound that
 * `close` has of its own. Being `unref`'d, the timer only fires while
 * something else keeps the event loop alive. The timeout is 2000 ms where
 * `__KEPCUP_TEST_HOOKS__` is on and 10000 ms in the packaged bundle;
 * `KEPCUP_DB_TX_STALL_MS` overrides both.
 *
 * ## External transactions (transition period only)
 * Code not yet converted opens transactions on the raw handle with
 * better-sqlite3's synchronous `db.transaction(fn)()`. While such a
 * transaction is open (`raw.inTransaction` is true and the adapter owns none),
 * `transaction()` must not issue `BEGIN`: it runs as a savepoint on the same
 * connection and takes no lock, and root-handle calls run at once inside that
 * transaction, exactly as raw calls do today. In the other direction
 * better-sqlite3 nests by itself (it reads `db.inTransaction` and falls back
 * to its own savepoint), so unconverted transactions opened inside an adapter
 * transaction join it.
 *
 * better-sqlite3's transaction function commits as soon as `fn` returns and
 * refuses a promise from `fn`. So when a synchronous callback calls a converted
 * async method, the statements that method issues before the callback returns
 * join the outer transaction and commit or roll back with it, but the outer
 * transaction is committed before the method finishes. The adapter then rejects
 * the async transaction with `DB_TX_SCOPE` instead of releasing a savepoint
 * that no longer exists, and refuses the statements that come after the outer
 * commit rather than running them in autocommit mode. Such a call site always
 * fails: convert the outer transaction together with its callees. This shape
 * must not survive P1F.
 *
 * The same holds for a savepoint that outlives the transaction it was opened
 * in for any other reason (a transaction kept open by hand on the raw handle
 * while async code runs). The adapter refuses its statements rather than run
 * them in whatever transaction happens to be open by then, and opens no
 * savepoint on a connection whose transaction is gone (outside a transaction
 * `SAVEPOINT` starts one). It tells transactions apart with a generation
 * counter that moves on whenever the connection is seen starting one. A
 * transaction begun and ended on the raw handle without the adapter being
 * called in between is invisible to it, and may pass for the one before.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { AppError } from '@kepcup/shared';
import type { Statement as DriverStatement } from 'better-sqlite3-multiple-ciphers';
import { closeDatabase, type SqliteDatabase } from '../infra/db.js';
import '../infra/test-hooks.js';
import type { Database, RunResult, Statement, TransactionOptions } from './types.js';

/** What the stall guard does with the requests queued behind a stalled transaction. */
export type StallBehavior = 'reject' | 'join';

/**
 * Receives the stall-guard diagnostics. A structural subset of `CoreLogger`
 * (`infra/logger.ts`), so a core logger can be passed as is.
 */
export interface SqliteAdapterLogger {
  warn(obj: object, msg: string): void;
  error(obj: object, msg: string): void;
}

export interface SqliteDatabaseOptions {
  /** Defaults to `console.warn` / `console.error`. */
  logger?: SqliteAdapterLogger | undefined;
  /**
   * Stall-guard timeout in milliseconds (see the module doc). `KEPCUP_DB_TX_STALL_MS`
   * applies when omitted. Also bounds how long `close` waits, at most
   * `CLOSE_WAIT_MAX_MS`.
   */
  stallMs?: number | undefined;
  /**
   * Stall-guard policy for the requests made from inside a stalled
   * transaction's callback: `reject` fails them, `join` runs them inside the
   * open transaction. Defaults to `reject` where `__KEPCUP_TEST_HOOKS__` is on
   * and to `join` in the packaged bundle; the override exists so tests can
   * cover both.
   */
  stallBehavior?: StallBehavior | undefined;
  /** Called once the connection is closed, whether or not closing threw. */
  onClosed?: (() => void) | undefined;
}

/** A compiled statement of the raw driver, its parameter list left open. */
type RawStatement = DriverStatement<unknown[]>;

type TransactionCallback<T> = (tx: Database) => Promise<T>;

/**
 * One transaction scope: the `BEGIN … COMMIT` of a root transaction, or one
 * savepoint.
 */
interface TxScope {
  /** Set once the scope has committed or rolled back. */
  done: boolean;
  /** The scope lives inside a transaction this adapter does not own. */
  external: boolean;
  parent: TxScope | null;
  /**
   * `Connection.generation` when the scope was opened. A scope is only used
   * while that is still the connection's generation (see "External
   * transactions").
   */
  generation: number;
}

/**
 * A root-handle request queued behind an open transaction, which the stall
 * guard may act on.
 */
interface QueuedRequest {
  /** Where the request was made; only read when the stall guard fires. */
  site: Error;
  /**
   * Made from outside the callback of the open transaction. The stall guard
   * leaves such a request alone until the long stop (see "Stall guard").
   */
  outside: boolean;
  reject(error: unknown): void;
}

interface QueuedCall extends QueuedRequest {
  kind: 'call';
  run(): void;
}

interface QueuedTransaction extends QueuedRequest {
  kind: 'transaction';
  /** Takes the lock once the current transaction is over. */
  run(): void;
  /** Stall guard, `join` policy: starts as a savepoint of the open transaction. */
  join(): void;
}

interface QueuedClose {
  kind: 'close';
  run(): void;
}

type Queued = QueuedCall | QueuedTransaction | QueuedClose;

/** Everything one connection owns. The adapter handles only read it. */
interface Connection {
  readonly raw: SqliteDatabase;
  readonly logger: SqliteAdapterLogger;
  readonly stallMs: number | undefined;
  readonly stallBehavior: StallBehavior;
  readonly onClosed: (() => void) | undefined;
  /** The transaction opened through the root handle that holds the lock. */
  tx: TxScope | null;
  /** Where `tx` was opened; captured for the stall guard only. */
  txOrigin: Error | null;
  /** Root-handle requests made while `tx` is open, oldest first. */
  queue: Queued[];
  /** Transactions and closes waiting for the lock, oldest first. */
  lockWaiters: Array<() => void>;
  closed: boolean;
  savepoints: number;
  /** Database work done through transaction handles since the stall timer started. */
  activity: number;
  activityAtArm: number;
  stallTimer: NodeJS.Timeout | null;
  /** Stall-timer firings in a row that found the transaction quiet. */
  quietWindows: number;
  /**
   * Moves on whenever the connection is seen starting a transaction (see
   * `inTransactionNow`).
   */
  generation: number;
  /** Whether the connection was in a transaction the last time the adapter looked. */
  seenInTransaction: boolean;
}

const STALL_ENV = 'KEPCUP_DB_TX_STALL_MS';
const STALL_MS_TEST = 2_000;
const STALL_MS_PRODUCTION = 10_000;
/**
 * Quiet stall timeouts in a row after which the guard also refuses the
 * requests waiting from outside. One timeout already tells a busy transaction
 * from an idle one; two more make sure that only a transaction which is stuck,
 * not merely slow, costs other code its requests: 30 s in production, 6 s in
 * tests.
 */
const STALL_LONG_STOP_WINDOWS = 3;
/**
 * Longest a `close` waits for the transaction in flight, whatever the stall
 * timeout is: the wait is `STALL_LONG_STOP_WINDOWS` stall timeouts at most,
 * and this value when that is more. One second, because:
 *
 * - a callback that keeps to its database work is over in milliseconds, every
 *   statement being synchronous, so the wait normally ends as soon as the
 *   callback does and the bound costs nothing;
 * - the desktop gives the whole core 5 s to shut down before it kills the
 *   process (`CORE_SHUTDOWN_TIMEOUT_MS`), and core closes its handles one
 *   after the other (memory databases, wiki indexes, main, runs), so no single
 *   handle may take a large share of that;
 * - `STALL_LONG_STOP_WINDOWS` stall timeouts would be 30 s in production and
 *   6 s where `__KEPCUP_TEST_HOOKS__` is on, both past that budget.
 *
 * What the interrupted transaction had written is rolled back, exactly as it
 * would be by the process kill the bound stands in for.
 */
const CLOSE_WAIT_MAX_MS = 1_000;
/** Stack frames captured for the stall guard (the callers' frames follow this adapter's). */
const STACK_FRAMES = 30;
/** Stack frames shown per transaction origin and queued request, after the adapter's are dropped. */
const STACK_FRAMES_SHOWN = 8;

const consoleLogger: SqliteAdapterLogger = {
  warn: (record, message) => console.warn(message, record),
  error: (record, message) => console.error(message, record),
};

/** Root handle of a connection, by raw connection: `createSqliteDatabase` is idempotent. */
const adapterOf = new WeakMap<SqliteDatabase, Database>();
/** Raw connection of a handle (root or transaction), for `sqliteRaw`. */
const rawOf = new WeakMap<Database, SqliteDatabase>();
/**
 * The root transaction whose callback the current async context descends from
 * (see "Stall guard"). Comparison only: no handle is ever taken from it. Made
 * on first use, so that a process which never transacts through the adapter
 * does not pay for it.
 */
let callbackContext: AsyncLocalStorage<TxScope> | null = null;

function contextOfCallbacks(): AsyncLocalStorage<TxScope> {
  callbackContext ??= new AsyncLocalStorage<TxScope>();
  return callbackContext;
}

/**
 * Wraps one raw connection in the async `Database` contract. Wrapping the same
 * connection twice returns the handle made first and leaves it as it is: its
 * `options` are the ones it was created with. Two handles would each keep a
 * transaction lock of their own and break isolation. To get other options,
 * close the connection and open it again.
 */
export function createSqliteDatabase(
  db: SqliteDatabase,
  options: SqliteDatabaseOptions = {},
): Database {
  const existing = adapterOf.get(db);
  if (existing !== undefined) return existing;
  const connection: Connection = {
    raw: db,
    logger: options.logger ?? consoleLogger,
    stallMs: options.stallMs,
    stallBehavior: options.stallBehavior ?? (__KEPCUP_TEST_HOOKS__ ? 'reject' : 'join'),
    onClosed: options.onClosed,
    tx: null,
    txOrigin: null,
    queue: [],
    lockWaiters: [],
    closed: false,
    savepoints: 0,
    activity: 0,
    activityAtArm: 0,
    stallTimer: null,
    quietWindows: 0,
    generation: 0,
    seenInTransaction: false,
  };
  const root = new SqliteHandle(connection, null);
  adapterOf.set(db, root);
  return root;
}

/**
 * The raw better-sqlite3 connection behind a handle created by
 * `createSqliteDatabase`. SQLite-only escape hatch; throws `DB_DIALECT` for a
 * handle of any other kind. Business SQL goes through `Database`. Only three
 * uses are legitimate:
 *
 * - SQLite-only capabilities the contract leaves out: loading sqlite-vec,
 *   `pragma`, the migration runner and the backup code;
 * - callers not yet converted to the async contract (transition period);
 * - tests.
 */
export function sqliteRaw(db: Database): SqliteDatabase {
  const raw = rawOf.get(db);
  if (raw !== undefined) return raw;
  const dialect: unknown = (db as { dialect?: unknown }).dialect ?? 'an unknown dialect';
  throw new AppError(
    'DB_DIALECT',
    `sqliteRaw() needs a handle created by createSqliteDatabase(); this one talks to ${String(dialect)}.`,
  );
}

// --- handles -------------------------------------------------------------------

class SqliteHandle implements Database {
  readonly dialect = 'sqlite' as const;

  constructor(
    private readonly connection: Connection,
    /** The transaction scope this handle is bound to; null for the root handle. */
    private readonly scope: TxScope | null,
  ) {
    rawOf.set(this, connection.raw);
  }

  get inTransaction(): boolean {
    return this.scope !== null || this.connection.tx !== null || inTransactionNow(this.connection);
  }

  prepare(sql: string): Statement {
    const { connection } = this;
    if (connection.closed) throw handleClosedError();
    if (this.scope !== null && !isLive(this.scope)) throw scopeEndedError();
    return new SqliteStatement(connection, this.scope, connection.raw.prepare(sql));
  }

  exec(sql: string): Promise<void> {
    const { connection } = this;
    return execute(connection, this.scope, () => {
      connection.raw.exec(sql);
    });
  }

  transaction<T>(fn: TransactionCallback<T>, options?: TransactionOptions): Promise<T> {
    const { connection } = this;
    if (connection.closed) return Promise.reject(handleClosedError());
    if (this.scope !== null) {
      return isLive(this.scope)
        ? runSavepoint(connection, this.scope, fn)
        : Promise.reject(scopeEndedError());
    }
    return connection.tx !== null
      ? queueTransaction(connection, fn, options)
      : startRootTransaction(connection, fn, options);
  }

  /**
   * Closes the connection once the transaction in flight, if any, has ended,
   * which is what makes that transaction's commit survive the close. The wait
   * is bounded (`CLOSE_WAIT_MAX_MS`): a callback that has not returned by then
   * is not waited for any longer. The connection is closed under it, which
   * rolls back what it had written, an error naming where the transaction was
   * opened is logged, and this close fails with `DB_TX_SCOPE`.
   */
  close(): Promise<void> {
    const { connection } = this;
    if (this.scope !== null) return Promise.reject(scopeCloseError());
    if (connection.closed) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      let timer: NodeJS.Timeout | null = null;
      const settle = (error?: unknown): void => {
        if (timer !== null) clearTimeout(timer);
        if (error === undefined) resolve();
        else reject(error);
      };
      const start = (): void => {
        if (connection.closed) {
          settle();
          return;
        }
        try {
          closeConnection(connection);
          settle();
        } catch (error) {
          settle(error);
        }
      };
      if (connection.tx === null) {
        start();
        return;
      }
      // A close alone is nothing the stall guard acts on, so it would wait for
      // good: its own timer puts an end to that.
      const entry: QueuedClose = { kind: 'close', run: start };
      connection.queue.push(entry);
      // Not `unref`'d: a close is something its caller waits for, and must
      // get an answer from even when nothing else keeps the process alive.
      timer = setTimeout(
        closeUnderTransaction,
        closeWaitLimitMs(connection),
        connection,
        entry,
        settle,
      );
    });
  }
}

class SqliteStatement implements Statement {
  constructor(
    private readonly connection: Connection,
    private readonly scope: TxScope | null,
    private readonly raw: RawStatement,
  ) {}

  get<T = unknown>(...params: unknown[]): Promise<T | undefined> {
    return execute(this.connection, this.scope, () => this.raw.get(...params) as T | undefined);
  }

  all<T = unknown>(...params: unknown[]): Promise<T[]> {
    return execute(this.connection, this.scope, () => this.raw.all(...params) as T[]);
  }

  run(...params: unknown[]): Promise<RunResult> {
    return execute(this.connection, this.scope, () => {
      const result = this.raw.run(...params);
      return { changes: Number(result.changes), lastInsertRowid: Number(result.lastInsertRowid) };
    });
  }
}

// --- statement execution -------------------------------------------------------

/**
 * Runs `body` now and wraps the outcome in a settled promise, unless the call
 * has to wait: a root-handle call made while a transaction is open is queued
 * until the transaction is over.
 */
function execute<T>(connection: Connection, scope: TxScope | null, body: () => T): Promise<T> {
  if (connection.closed) return Promise.reject(handleClosedError());
  if (scope !== null) {
    if (!isLive(scope)) return Promise.reject(scopeEndedError());
    return eager(() => {
      if (scope.external) assertEnclosing(connection, scope);
      countActivity(connection);
      return body();
    });
  }
  if (connection.tx !== null) {
    return new Promise<T>((resolve, reject) => {
      connection.queue.push({
        kind: 'call',
        site: captureStack(),
        outside: isOutsideCallback(connection),
        run: () => {
          try {
            resolve(body());
          } catch (error) {
            reject(error);
          }
        },
        reject,
      });
      armStall(connection);
    });
  }
  return eager(body);
}

function eager<T>(body: () => T): Promise<T> {
  try {
    return Promise.resolve(body());
  } catch (error) {
    return Promise.reject(error);
  }
}

/** Counts database work done through a transaction handle; read only while the stall timer runs. */
function countActivity(connection: Connection): void {
  if (connection.stallTimer !== null) connection.activity += 1;
}

/** Whether a scope and every scope it is nested in are still open. */
function isLive(scope: TxScope): boolean {
  for (let current: TxScope | null = scope; current !== null; current = current.parent) {
    if (current.done) return false;
  }
  return true;
}

// --- transactions --------------------------------------------------------------

/**
 * Whether the connection is in a transaction, read the only way the adapter
 * may: every time the connection is seen entering one, the generation moves
 * on, so that a scope opened in one transaction is never taken for a scope of
 * the next (see "External transactions"). A closed connection is in none.
 */
function inTransactionNow(connection: Connection): boolean {
  if (connection.closed) return false;
  const open = connection.raw.inTransaction;
  if (!open) connection.seenInTransaction = false;
  else if (!connection.seenInTransaction) {
    connection.seenInTransaction = true;
    connection.generation += 1;
  }
  return open;
}

/** Whether the transaction `scope` was opened in is still the one on the connection. */
function inSameTransaction(connection: Connection, scope: TxScope): boolean {
  return inTransactionNow(connection) && connection.generation === scope.generation;
}

function startRootTransaction<T>(
  connection: Connection,
  fn: TransactionCallback<T>,
  options: TransactionOptions | undefined,
): Promise<T> {
  if (connection.closed) return Promise.reject(handleClosedError());
  // A transaction this adapter does not own is open: see "External transactions".
  if (inTransactionNow(connection)) return runSavepoint(connection, null, fn);
  return runBegin(connection, fn, options);
}

/** Queues a root `transaction` behind the open one, under the same stall guard as calls. */
function queueTransaction<T>(
  connection: Connection,
  fn: TransactionCallback<T>,
  options: TransactionOptions | undefined,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    connection.queue.push({
      kind: 'transaction',
      site: captureStack(),
      outside: isOutsideCallback(connection),
      run: () => resolve(startRootTransaction(connection, fn, options)),
      join: () => resolve(runSavepoint(connection, connection.tx, fn)),
      reject,
    });
    armStall(connection);
  });
}

/**
 * Runs `fn` inside the context of the open root transaction, if the adapter
 * owns one, so that root-handle requests made down its continuations are known
 * to come from inside the transaction (see "Stall guard").
 */
function inCallbackContext<T>(connection: Connection, fn: () => Promise<T>): Promise<T> {
  const owner = connection.tx;
  return owner === null ? fn() : contextOfCallbacks().run(owner, fn);
}

/** Whether the current async context is outside the callback of the open transaction. */
function isOutsideCallback(connection: Connection): boolean {
  return contextOfCallbacks().getStore() !== connection.tx;
}

async function runBegin<T>(
  connection: Connection,
  fn: TransactionCallback<T>,
  options: TransactionOptions | undefined,
): Promise<T> {
  const origin = captureStack();
  // Fails before anything is recorded: the connection is exactly as it was.
  connection.raw.exec(options?.mode === 'immediate' ? 'BEGIN IMMEDIATE' : 'BEGIN');
  connection.generation += 1;
  connection.seenInTransaction = true;
  const scope: TxScope = {
    done: false,
    external: false,
    parent: null,
    generation: connection.generation,
  };
  connection.tx = scope;
  connection.txOrigin = origin;
  try {
    const result = await inCallbackContext(connection, () =>
      fn(new SqliteHandle(connection, scope)),
    );
    scope.done = true;
    // Closed under the transaction by a close that stopped waiting: there is
    // nothing left to commit, the close rolled the transaction back.
    if (connection.closed) throw closedUnderTransactionError();
    connection.raw.exec('COMMIT');
    return result;
  } catch (error) {
    scope.done = true;
    // Same recovery as better-sqlite3: undo what is left of the transaction (a
    // failed COMMIT may have ended it already). Not in a transaction that is
    // not this one, which a closed connection no longer is.
    if (inSameTransaction(connection, scope)) {
      try {
        connection.raw.exec('ROLLBACK');
      } catch (rollbackError) {
        connection.logger.error(
          { error: messageOf(rollbackError) },
          'sqlite: rolling back a failed transaction failed',
        );
      }
    }
    throw error;
  } finally {
    endTransaction(connection);
  }
}

async function runSavepoint<T>(
  connection: Connection,
  /** Null when the savepoint is not nested in an adapter transaction. */
  parent: TxScope | null,
  fn: TransactionCallback<T>,
): Promise<T> {
  // The savepoint lives in the transaction its parent lives in: with that one
  // gone it would start a transaction of its own, outside any transaction.
  if (parent !== null && parent.external) assertEnclosing(connection, parent);
  const external = parent === null ? inTransactionNow(connection) : parent.external;
  const scope: TxScope = {
    done: false,
    external,
    parent,
    generation: connection.generation,
  };
  const name = `kepcup_sp_${++connection.savepoints}`;
  connection.raw.exec(`SAVEPOINT ${name}`);
  countActivity(connection);
  try {
    const result = await inCallbackContext(connection, () =>
      fn(new SqliteHandle(connection, scope)),
    );
    // Closed under the transaction by a close that stopped waiting: nothing
    // is released on a closed connection, and nothing was committed.
    if (connection.closed) throw closedUnderTransactionError();
    if (!inSameTransaction(connection, scope)) {
      // Outside its transaction, RELEASE would fail, or end a transaction
      // this savepoint is not part of.
      throw isLive(scope) ? enclosingEndedError() : scopeEndedError();
    }
    scope.done = true;
    connection.raw.exec(`RELEASE ${name}`);
    return result;
  } catch (error) {
    scope.done = true;
    // Same undo sequence as better-sqlite3's nested transactions. There is
    // nothing to undo once the transaction around the savepoint is gone.
    if (inSameTransaction(connection, scope)) {
      try {
        connection.raw.exec(`ROLLBACK TO ${name}`);
        connection.raw.exec(`RELEASE ${name}`);
      } catch (rollbackError) {
        connection.logger.error(
          { error: messageOf(rollbackError) },
          'sqlite: rolling back to a savepoint failed',
        );
      }
    }
    throw error;
  } finally {
    countActivity(connection);
  }
}

/** Releases the lock, then lets the requests queued during the transaction proceed in order. */
function endTransaction(connection: Connection): void {
  const queued = connection.queue;
  connection.queue = [];
  connection.tx = null;
  connection.txOrigin = null;
  connection.quietWindows = 0;
  disarmStall(connection);
  inTransactionNow(connection);
  // Root-handle calls go first, on the settled state, before the lock changes hands.
  for (const entry of queued) {
    if (entry.kind === 'call') entry.run();
  }
  for (const entry of queued) {
    if (entry.kind !== 'call') connection.lockWaiters.push(entry.run);
  }
  dequeueNext(connection);
}

/** Hands the lock to the next waiter, until one takes it or the connection is closed. */
function dequeueNext(connection: Connection): void {
  while (connection.tx === null && !connection.closed) {
    const next = connection.lockWaiters.shift();
    if (next === undefined) return;
    next();
  }
}

function closeConnection(connection: Connection): void {
  connection.closed = true;
  disarmStall(connection);
  // Reached with a transaction open only when a close gave up waiting for it:
  // for this connection that transaction is over; its callback, should it
  // still be running, finds the connection closed.
  connection.tx = null;
  connection.txOrigin = null;
  connection.quietWindows = 0;
  for (const entry of connection.queue.splice(0)) {
    if (entry.kind === 'close') entry.run();
    else entry.reject(handleClosedError());
  }
  // Waiters behind this close resolve (other closes) or fail (`DB_CLOSED`) themselves.
  for (const next of connection.lockWaiters.splice(0)) next();
  try {
    if (connection.raw.open) closeDatabase(connection.raw);
  } finally {
    connection.onClosed?.();
  }
}

/** How long a `close` waits at most for the transaction in flight. */
function closeWaitLimitMs(connection: Connection): number {
  return Math.min(STALL_LONG_STOP_WINDOWS * stallTimeoutMs(connection), CLOSE_WAIT_MAX_MS);
}

/**
 * Ends the wait of the close `entry`: the transaction in flight on
 * `connection` is still not over, so the connection is closed under it and
 * that close fails. `settle` ends the close; it is called once, the entry
 * being taken out of both queues first.
 */
function closeUnderTransaction(
  connection: Connection,
  entry: QueuedClose,
  settle: (error?: unknown) => void,
): void {
  connection.queue = connection.queue.filter((queued) => queued !== entry);
  connection.lockWaiters = connection.lockWaiters.filter((run) => run !== entry.run);
  const waitedMs = closeWaitLimitMs(connection);
  connection.logger.error(
    { waitedMs, transactionStack: stackOf(connection.txOrigin) },
    'sqlite: close() gave up waiting for the transaction in flight; the connection was closed under it and the transaction is rolled back',
  );
  try {
    // Runs the other closes waiting behind the transaction, and refuses everything else queued.
    closeConnection(connection);
    settle(closeTimedOutError(waitedMs));
  } catch (error) {
    settle(error);
  }
}

/**
 * The transaction a scope lives in ended, or gave way to another one, before
 * the scope was done with it.
 */
function assertEnclosing(connection: Connection, scope: TxScope): void {
  if (!inSameTransaction(connection, scope)) throw enclosingEndedError();
}

// --- stall guard ---------------------------------------------------------------

function armStall(connection: Connection): void {
  if (connection.stallTimer !== null) return;
  connection.activityAtArm = connection.activity;
  connection.stallTimer = setTimeout(onStall, stallTimeoutMs(connection), connection);
  connection.stallTimer.unref?.();
}

function disarmStall(connection: Connection): void {
  if (connection.stallTimer === null) return;
  clearTimeout(connection.stallTimer);
  connection.stallTimer = null;
}

function onStall(connection: Connection): void {
  connection.stallTimer = null;
  const queued = connection.queue;
  if (connection.tx === null || queued.length === 0) return;
  // Only closes left: they keep waiting for the transaction, nothing is flagged.
  if (queued.every((entry) => entry.kind === 'close')) return;
  if (connection.activity !== connection.activityAtArm) {
    // The transaction is still doing database work; the queued requests only wait for it to end.
    connection.quietWindows = 0;
    armStall(connection);
    return;
  }
  connection.quietWindows += 1;
  // A request from outside is not its maker's doing: it is left to wait for
  // the transaction, up to the long stop.
  const longStop = connection.quietWindows >= STALL_LONG_STOP_WINDOWS;
  const flagged = queued.filter(
    (entry): entry is QueuedCall | QueuedTransaction =>
      entry.kind !== 'close' && (!entry.outside || longStop),
  );
  const origin = connection.txOrigin;
  if (flagged.length === 0) {
    // Requests from other code only: said once, so that a transaction waiting
    // on something that is not database work leaves a trace before the long stop.
    if (connection.quietWindows === 1) {
      connection.logger.warn(
        {
          queued: queued.length,
          transactionStack: stackOf(origin),
          callStacks: queued.flatMap((entry) =>
            entry.kind === 'close' ? [] : [stackOf(entry.site)],
          ),
        },
        'sqlite: transaction idle while requests from other code wait for it',
      );
    }
    armStall(connection);
    return;
  }
  const windows = connection.quietWindows;
  connection.quietWindows = 0;
  const refused: Set<Queued> = new Set(flagged);
  connection.queue = queued.filter((entry) => !refused.has(entry));
  const reject = connection.stallBehavior === 'reject';
  const record = {
    queued: flagged.length,
    quietWindows: windows,
    transactionStack: stackOf(origin),
    callStacks: flagged.map((entry) => stackOf(entry.site)),
  };
  if (longStop) {
    // Never joined, whatever the policy: a transaction this idle may never
    // commit, and these requests did not ask to be part of it.
    connection.logger.error(
      record,
      'sqlite: transaction stalled for long; the requests waiting for it were rejected',
    );
    for (const entry of flagged) {
      entry.reject(
        transactionStalledError(origin, entry.site, windows * stallTimeoutMs(connection)),
      );
    }
  } else if (reject) {
    connection.logger.error(
      record,
      'sqlite: root handle used inside a transaction; the queued requests were rejected',
    );
    for (const entry of flagged) entry.reject(rootHandleInTransactionError(origin, entry.site));
  } else {
    connection.logger.warn(
      record,
      'sqlite: stalled transaction; the queued requests were run inside it',
    );
    for (const entry of flagged) {
      if (entry.kind === 'call') entry.run();
      else entry.join();
    }
  }
  // Requests from outside may still be queued: the long stop keeps counting for them.
  if (connection.queue.some((entry) => entry.kind !== 'close')) armStall(connection);
}

function stallTimeoutMs(connection: Connection): number {
  if (connection.stallMs !== undefined) return connection.stallMs;
  const raw = process.env[STALL_ENV];
  if (raw !== undefined && raw.trim().length > 0) {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return __KEPCUP_TEST_HOOKS__ ? STALL_MS_TEST : STALL_MS_PRODUCTION;
}

// --- errors --------------------------------------------------------------------

function handleClosedError(): AppError {
  return new AppError('DB_CLOSED', 'The database handle is closed.');
}

function scopeEndedError(): AppError {
  return new AppError('DB_CLOSED', 'This transaction has ended; its handle can no longer be used.');
}

function closedUnderTransactionError(): AppError {
  return new AppError(
    'DB_CLOSED',
    'The database was closed while this transaction was in flight; it was not committed.',
  );
}

function closeTimedOutError(waitedMs: number): AppError {
  return new AppError(
    'DB_TX_SCOPE',
    `close() waited ${waitedMs} ms for the transaction in flight and gave up: the connection was closed under it and the transaction is rolled back.`,
  );
}

function scopeCloseError(): AppError {
  return new AppError(
    'DB_TX_SCOPE',
    'A transaction handle cannot close the database; close the handle the provider gave out.',
  );
}

function enclosingEndedError(): AppError {
  return new AppError(
    'DB_TX_SCOPE',
    'The transaction around this one ended before this one completed. A synchronous better-sqlite3 transaction commits as soon as its callback returns, so an awaited transaction cannot run inside it: convert the surrounding transaction as well.',
  );
}

function rootHandleInTransactionError(origin: Error | null, site: Error): AppError {
  return new AppError(
    'DB_TX_SCOPE',
    [
      'A request made through the root handle was refused: it waited for an open transaction that did no database work meanwhile.',
      'Most likely the transaction callback awaits that request, which cannot run before the transaction ends. Do the database work of the callback through the tx handle it receives, and pass tx down to the methods the callback calls.',
      `Transaction opened at:\n${stackOf(origin)}`,
      `Queued request at:\n${stackOf(site)}`,
    ].join('\n'),
  );
}

function transactionStalledError(origin: Error | null, site: Error, quietMs: number): AppError {
  return new AppError(
    'DB_TX_SCOPE',
    [
      `A request made through the root handle was refused: it waited ${quietMs} ms for a transaction that did no database work in all that time.`,
      'The transaction callback awaits something that is not database work, or that never completes. Keep the callback to database work through the tx handle it receives; anything else belongs before the transaction or after it.',
      `Transaction opened at:\n${stackOf(origin)}`,
      `Queued request at:\n${stackOf(site)}`,
    ].join('\n'),
  );
}

/**
 * The captured stack without its headline and without this adapter's own
 * plumbing, so that the frames shown are the callers'.
 */
function stackOf(site: Error | null): string {
  if (site === null) return '(not captured)';
  return (site.stack ?? '')
    .split('\n')
    .slice(1)
    .filter((frame) => !ADAPTER_FRAME.test(frame))
    .slice(0, STACK_FRAMES_SHOWN)
    .join('\n');
}

/** A frame inside this module, or the promise the adapter allocates for a queued request. */
const ADAPTER_FRAME = /data[\\/]sqlite\.[cm]?[jt]s:\d+|at new Promise \(/;

/**
 * Captures the current stack for the stall guard, deeper than V8's default ten
 * frames: the callers' frames come after this adapter's. It costs a few
 * microseconds each time and cannot be deferred: V8 collects the frames now
 * and resolves them to source positions only when `.stack` is read, which
 * only happens when the guard fires. So it runs once per transaction started
 * and once per request queued, and nowhere else.
 */
function captureStack(): Error {
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = STACK_FRAMES;
  const site = new Error();
  Error.stackTraceLimit = limit;
  return site;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
