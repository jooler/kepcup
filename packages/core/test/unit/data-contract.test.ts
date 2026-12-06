import { describe, expect, expectTypeOf, it } from 'vitest';
// A value import on purpose: `Object.keys` below proves the module exports no runtime value.
import * as contract from '../../src/data/types.js';
import type {
  Database,
  DatabaseProvider,
  RunResult,
  SqlDialect,
  Statement,
  TransactionMode,
  TransactionOptions,
} from '../../src/index.js';

interface Row {
  id: string;
  n: number;
}

// Type-level handles. `declare` erases them at runtime, so they may only be
// mentioned inside closures that are never invoked.
declare const db: Database;
declare const statement: Statement;

/** Statement of the fake: logs the SQL and returns empty results. */
class FakeStatement implements Statement {
  constructor(
    private readonly log: string[],
    private readonly sql: string,
  ) {}

  async get<T = unknown>(..._params: unknown[]): Promise<T | undefined> {
    this.log.push(this.sql);
    return undefined;
  }

  async all<T = unknown>(..._params: unknown[]): Promise<T[]> {
    this.log.push(this.sql);
    return [];
  }

  async run(..._params: unknown[]): Promise<RunResult> {
    this.log.push(this.sql);
    return { changes: 0, lastInsertRowid: 0 };
  }
}

/** Pool-style fake: a root handle is never inside a transaction, only a transaction handle is. */
class FakeDatabase implements Database {
  /** SQL that went through this handle, in call order. */
  readonly log: string[] = [];

  constructor(
    readonly dialect: SqlDialect,
    readonly inTransaction = false,
  ) {}

  prepare(sql: string): Statement {
    return new FakeStatement(this.log, sql);
  }

  async exec(sql: string): Promise<void> {
    this.log.push(sql);
  }

  async transaction<T>(
    fn: (tx: Database) => Promise<T>,
    _options?: TransactionOptions,
  ): Promise<T> {
    // Nested calls arrive on a transaction handle, so each level gets a
    // handle of its own, like a savepoint.
    return fn(new FakeDatabase(this.dialect, true));
  }

  async close(): Promise<void> {
    // A pooled handle has nothing of its own to close.
  }
}

/** Hands out pool-style handles and remembers them, so `close` closes them all. */
class FakeProvider implements DatabaseProvider {
  readonly #open: FakeDatabase[] = [];

  async openMain(): Promise<Database> {
    return this.#track();
  }

  async openRuns(): Promise<Database> {
    return this.#track();
  }

  async openMemory(_botId: string): Promise<Database> {
    return this.#track();
  }

  async openWiki(_projectId: string): Promise<Database> {
    return this.#track();
  }

  async close(): Promise<void> {
    for (const handle of this.#open.splice(0)) await handle.close();
  }

  #track(): FakeDatabase {
    const handle = new FakeDatabase('postgres');
    this.#open.push(handle);
    return handle;
  }
}

describe('data access contract', () => {
  it('is a pure type module: P0 ships no implementation', () => {
    expect(Object.keys(contract)).toEqual([]);
  });

  it('is reachable from the core entry', () => {
    expectTypeOf<Database>().toEqualTypeOf<contract.Database>();
    expectTypeOf<DatabaseProvider>().toEqualTypeOf<contract.DatabaseProvider>();
    expectTypeOf<Statement>().toEqualTypeOf<contract.Statement>();
    expectTypeOf<RunResult>().toEqualTypeOf<contract.RunResult>();
    expectTypeOf<SqlDialect>().toEqualTypeOf<contract.SqlDialect>();
    expectTypeOf<TransactionMode>().toEqualTypeOf<contract.TransactionMode>();
    expectTypeOf<TransactionOptions>().toEqualTypeOf<contract.TransactionOptions>();
  });

  describe('SqlDialect / TransactionOptions / RunResult', () => {
    it('names exactly two dialects', () => {
      expectTypeOf<SqlDialect>().toEqualTypeOf<'sqlite' | 'postgres'>();
      expectTypeOf<Database['dialect']>().toEqualTypeOf<SqlDialect>();
    });

    it('offers the deferred and immediate transaction modes', () => {
      expectTypeOf<TransactionMode>().toEqualTypeOf<'deferred' | 'immediate'>();
      expectTypeOf<TransactionOptions>().toEqualTypeOf<{ mode?: TransactionMode }>();
    });

    it('reports `changes` as a plain number', () => {
      expectTypeOf<RunResult['changes']>().toEqualTypeOf<number>();
      expectTypeOf<RunResult['lastInsertRowid']>().toEqualTypeOf<number | bigint>();
    });
  });

  describe('Statement', () => {
    it('returns rows, row arrays and run results asynchronously', () => {
      expectTypeOf(async () => statement.get<Row>('x')).returns.toEqualTypeOf<
        Promise<Row | undefined>
      >();
      expectTypeOf(async () => statement.all<Row>('x')).returns.toEqualTypeOf<Promise<Row[]>>();
      expectTypeOf(async () => statement.run('x')).returns.toEqualTypeOf<Promise<RunResult>>();
    });

    it('defaults the row type to `unknown`', () => {
      expectTypeOf(async () => statement.get()).returns.toEqualTypeOf<Promise<unknown>>();
      expectTypeOf(async () => statement.all()).returns.toEqualTypeOf<Promise<unknown[]>>();
    });

    it('takes a variadic list of positional parameters', () => {
      expectTypeOf<Parameters<Statement['get']>['length']>().toEqualTypeOf<number>();
      expectTypeOf<Parameters<Statement['all']>['length']>().toEqualTypeOf<number>();
      expectTypeOf<Parameters<Statement['run']>['length']>().toEqualTypeOf<number>();
      expectTypeOf<Parameters<Statement['get']>[number]>().toEqualTypeOf<unknown>();
      expectTypeOf<Parameters<Statement['all']>[number]>().toEqualTypeOf<unknown>();
      expectTypeOf<Parameters<Statement['run']>[number]>().toEqualTypeOf<unknown>();
    });
  });

  describe('Database', () => {
    it('prepares synchronously', () => {
      expectTypeOf<ReturnType<Database['prepare']>>().toEqualTypeOf<Statement>();
      expectTypeOf<ReturnType<Database['prepare']>>().not.toEqualTypeOf<Promise<Statement>>();
    });

    it('runs `exec` and `close` asynchronously', () => {
      expectTypeOf<ReturnType<Database['exec']>>().toEqualTypeOf<Promise<void>>();
      expectTypeOf<ReturnType<Database['close']>>().toEqualTypeOf<Promise<void>>();
    });

    it('exposes `inTransaction` as a read-only boolean next to the read-only dialect', () => {
      expectTypeOf<Database['inTransaction']>().toEqualTypeOf<boolean>();
      expectTypeOf((handle: Database) => {
        // @ts-expect-error `dialect` is read-only.
        handle.dialect = 'postgres';
        // @ts-expect-error `inTransaction` is read-only.
        handle.inTransaction = false;
      });
    });

    it('hands the transaction callback a Database and passes its result through', () => {
      expectTypeOf<Parameters<Database['transaction']>>().toEqualTypeOf<
        [fn: (tx: Database) => Promise<unknown>, options?: TransactionOptions]
      >();
      expectTypeOf(() => db.transaction(async () => 42)).returns.toEqualTypeOf<Promise<number>>();
      expectTypeOf(() =>
        db.transaction(async () => 42, { mode: 'immediate' }),
      ).returns.toEqualTypeOf<Promise<number>>();
    });
  });

  describe('DatabaseProvider', () => {
    it('opens the main and the runs database', () => {
      expectTypeOf<DatabaseProvider['openMain']>().toEqualTypeOf<() => Promise<Database>>();
      expectTypeOf<DatabaseProvider['openRuns']>().toEqualTypeOf<() => Promise<Database>>();
    });

    it('scopes memory per Bot and wiki per project', () => {
      expectTypeOf<DatabaseProvider['openMemory']>().toEqualTypeOf<
        (botId: string) => Promise<Database>
      >();
      expectTypeOf<DatabaseProvider['openWiki']>().toEqualTypeOf<
        (projectId: string) => Promise<Database>
      >();
    });

    it('closes asynchronously', () => {
      expectTypeOf<DatabaseProvider['close']>().toEqualTypeOf<() => Promise<void>>();
    });
  });

  describe('implementability (a fake without any database driver)', () => {
    it('satisfies Database, Statement and DatabaseProvider structurally', () => {
      expectTypeOf<FakeStatement>().toExtend<Statement>();
      expectTypeOf<FakeDatabase>().toExtend<Database>();
      expectTypeOf<FakeProvider>().toExtend<DatabaseProvider>();
    });

    it('can carry the documented transaction semantics', async () => {
      const provider: DatabaseProvider = new FakeProvider();
      const root = await provider.openWiki('conv_01J9Z');
      const flags: boolean[] = [];
      const result = await root.transaction(async (tx) => {
        flags.push(root.inTransaction, tx.inTransaction);
        return tx.transaction(
          async (nested) => {
            flags.push(nested.inTransaction);
            await nested.exec('savepoint');
            return 'committed';
          },
          { mode: 'immediate' },
        );
      });
      expect(result).toBe('committed');
      expect(flags).toEqual([false, true, true]);
      expect(root.inTransaction).toBe(false);
      await provider.close();
    });
  });
});
