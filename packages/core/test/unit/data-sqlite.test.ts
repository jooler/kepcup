import Driver from 'better-sqlite3-multiple-ciphers';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppError } from '@kepcup/shared';
import {
  createCore,
  createMemoryKeystore,
  type CoreHarness,
  type Database,
  type DatabaseProvider,
  type RunResult,
  type Statement,
} from '../../src/index.js';
import { createSqliteDatabase, createSqliteProvider, sqliteRaw } from '../../src/data/index.js';
import type { SqliteProviderOptions } from '../../src/data/provider.js';
import { listBackups } from '../../src/infra/backup.js';
import {
  deriveKey,
  generateMasterKey,
  KEY_INFO,
  memoryDbKeyInfo,
  wikiDbKeyInfo,
} from '../../src/infra/crypto.js';
import { closeDatabase, openDatabase, type SqliteDatabase } from '../../src/infra/db.js';
import type { CoreLogger } from '../../src/infra/logger.js';
import { migrationTargetVersion, readUserVersion, runMigrations } from '../../src/infra/migrate.js';
import {
  botMemoryDbPath,
  projectWikiDbPath,
  resolvePaths,
  type AppPaths,
} from '../../src/infra/paths.js';
import { memoryMigrationsUrl } from '../support/memory-migrations.js';
import { rawMain, rawRuns } from '../support/raw-db.js';
import { migrationsUrl } from '../../src/start.js';

/**
 * SQLite adapter (`src/data/sqlite.ts`) and SQLite provider (`src/data/provider.ts`).
 * The pre-migration backup is driven through the provider here and through
 * `createCoreServices` in test/integration/migration-rollback.test.ts.
 */

interface LoggedCall {
  record: object;
  message: string;
}

type Row = { id: number; v: string };

/** Collects what the adapter logs, so the stall-guard tests can assert on it. */
function recordingLogger(): {
  logger: {
    warn(record: object, message: string): void;
    error(record: object, message: string): void;
  };
  warns: LoggedCall[];
  errors: LoggedCall[];
} {
  const warns: LoggedCall[] = [];
  const errors: LoggedCall[] = [];
  return {
    logger: {
      warn: (record, message) => {
        warns.push({ record, message });
      },
      error: (record, message) => {
        errors.push({ record, message });
      },
    },
    warns,
    errors,
  };
}

/** Collects what the provider logs (the subset of `CoreLogger` it uses). */
function recordingCoreLogger(): {
  logger: CoreLogger;
  infos: LoggedCall[];
  warns: LoggedCall[];
  errors: LoggedCall[];
} {
  const infos: LoggedCall[] = [];
  const warns: LoggedCall[] = [];
  const errors: LoggedCall[] = [];
  const logger = {
    info: (record: object, message: string): void => {
      infos.push({ record, message });
    },
    warn: (record: object, message: string): void => {
      warns.push({ record, message });
    },
    error: (record: object, message: string): void => {
      errors.push({ record, message });
    },
  };
  return { logger: logger as unknown as CoreLogger, infos, warns, errors };
}

/** Records every `exec` issued through the raw connection (BEGIN, SAVEPOINT, COMMIT …). */
function recordExec(raw: SqliteDatabase): string[] {
  const executed: string[] = [];
  const original = raw.exec.bind(raw);
  raw.exec = (sql: string) => {
    executed.push(sql);
    return original(sql);
  };
  return executed;
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/** A promise that never settles: what the callback of a stuck transaction awaits. */
const never = new Promise<never>(() => {});

/** A promise the test settles by hand. */
function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** An unencrypted in-memory database with one table, as raw drivers go. */
function openMemoryRaw(): SqliteDatabase {
  const raw = new Driver(':memory:') as SqliteDatabase;
  raw.exec('create table t (id integer primary key, v text not null)');
  return raw;
}

/** What has actually run on the connection so far (raw reads see uncommitted rows). */
function rows(raw: SqliteDatabase): Row[] {
  return raw.prepare('select id, v from t order by id').all() as Row[];
}

function codeOf(promise: Promise<unknown>): Promise<string> {
  return promise.then(
    () => 'resolved',
    (error: unknown) => (error as { code?: unknown }).code as string,
  );
}

function messageOf(error: unknown): string {
  return (error as Error).message;
}

afterEach(() => {
  delete process.env.KEPCUP_DB_TX_STALL_MS;
});

describe('SQLite adapter: eager execution', () => {
  it('runs the SQL at the call and hands back a promise', async () => {
    const raw = openMemoryRaw();
    const db = createSqliteDatabase(raw);

    const inserted = db.prepare("insert into t (v) values ('a')").run();
    expect(inserted).toBeInstanceOf(Promise);
    // Not awaited: the next synchronous statement already sees the row.
    expect(raw.prepare('select count(*) as n from t').get()).toEqual({ n: 1 });
    expect(await inserted).toEqual({ changes: 1, lastInsertRowid: 1 });

    const listed = db.prepare('select id, v from t order by id').all<Row>();
    expect(listed).toBeInstanceOf(Promise);
    expect(await listed).toEqual([{ id: 1, v: 'a' }]);
    expect(await db.prepare('select id from t where id = ?').get(99)).toBeUndefined();
  });

  it('reports changes and lastInsertRowid as plain numbers', async () => {
    const db = createSqliteDatabase(openMemoryRaw());
    const results: RunResult[] = [
      await db.prepare('insert into t (v) values (?)').run('a'),
      await db.prepare('update t set v = ?').run('b'),
      await db.prepare('delete from t where id = ?').run(99),
    ];
    expect(results).toEqual([
      { changes: 1, lastInsertRowid: 1 },
      { changes: 1, lastInsertRowid: 1 },
      { changes: 0, lastInsertRowid: 1 },
    ]);
    for (const result of results) {
      expect(typeof result.changes).toBe('number');
      expect(typeof result.lastInsertRowid).toBe('number');
    }
  });

  it('passes positional parameters through untouched', async () => {
    const raw = openMemoryRaw();
    const db = createSqliteDatabase(raw);
    await db.prepare('insert into t (v) values (?)').run('x');
    const params: unknown[] = ['y'];
    await db.prepare('insert into t (v) values (?)').run(...params);
    expect(await db.prepare('select id from t where v = ?').get('y')).toEqual({ id: 2 });
    expect(rows(raw)).toEqual([
      { id: 1, v: 'x' },
      { id: 2, v: 'y' },
    ]);
  });

  it('turns a driver error into a rejection and leaves the error itself untouched', async () => {
    const db = createSqliteDatabase(openMemoryRaw());
    await expect(db.prepare('insert into t (v) values (?)').run(null)).rejects.toThrow(/NOT NULL/);
    await expect(db.exec('insert into no_such_table values (1)')).rejects.toThrow(/no such table/);
    // The handle keeps working after a failed statement.
    expect(await db.prepare('select count(*) as n from t').get()).toEqual({ n: 0 });
  });

  it('compiles in prepare, so a syntax error is thrown there, synchronously', () => {
    const db = createSqliteDatabase(openMemoryRaw());
    expect(() => db.prepare('select from')).toThrow(/syntax error/);
    expect(db.dialect).toBe('sqlite');
  });
});

describe('SQLite adapter: transactions', () => {
  it('commits and passes the result of the callback through', async () => {
    const raw = openMemoryRaw();
    const executed = recordExec(raw);
    const db = createSqliteDatabase(raw);
    const result = await db.transaction(async (tx) => {
      await tx.prepare("insert into t (v) values ('a')").run();
      return 'result';
    });
    expect(result).toBe('result');
    expect(executed).toEqual(['BEGIN', 'COMMIT']);
    expect(rows(raw)).toEqual([{ id: 1, v: 'a' }]);
  });

  it('takes the write lock at once with mode "immediate"', async () => {
    const raw = openMemoryRaw();
    const executed = recordExec(raw);
    const db = createSqliteDatabase(raw);
    await db.transaction(async () => undefined, { mode: 'immediate' });
    await db.transaction(async () => undefined, { mode: 'deferred' });
    expect(executed).toEqual(['BEGIN IMMEDIATE', 'COMMIT', 'BEGIN', 'COMMIT']);
  });

  it('rolls back when the callback throws, and rethrows the original error', async () => {
    const raw = openMemoryRaw();
    const executed = recordExec(raw);
    const db = createSqliteDatabase(raw);
    const error = new Error('callback threw');
    const caught = await db
      .transaction(async (tx) => {
        await tx.prepare("insert into t (v) values ('a')").run();
        throw error;
      })
      .catch((thrown: unknown) => thrown);
    expect(caught).toBe(error);
    expect(executed).toEqual(['BEGIN', 'ROLLBACK']);
    expect(rows(raw)).toEqual([]);
    expect(db.inTransaction).toBe(false);
  });

  it('rolls back when the callback returns a rejected promise', async () => {
    const raw = openMemoryRaw();
    const db = createSqliteDatabase(raw);
    const outcome = db.transaction(async (tx) => {
      await tx.prepare("insert into t (v) values ('a')").run();
      return Promise.reject(new AppError('E_FAILED', 'rejected'));
    });
    await expect(outcome).rejects.toMatchObject({ code: 'E_FAILED' });
    expect(rows(raw)).toEqual([]);
    // A statement failure inside the callback rejects the callback the same way.
    await expect(
      db.transaction(async (tx) => {
        await tx.prepare("insert into t (v) values ('a')").run();
        await tx.prepare('insert into t (v) values (?)').run(null);
      }),
    ).rejects.toThrow(/NOT NULL/);
    expect(rows(raw)).toEqual([]);
  });

  it('tolerates a callback that returns a value without awaiting', async () => {
    const raw = openMemoryRaw();
    const db = createSqliteDatabase(raw);
    const synchronous = ((tx: Database): string => {
      void tx.prepare("insert into t (v) values ('sync')").run();
      return 'sync-result';
    }) as unknown as (tx: Database) => Promise<string>;
    expect(await db.transaction(synchronous)).toBe('sync-result');
    expect(rows(raw)).toEqual([{ id: 1, v: 'sync' }]);
  });

  it('runs transactions one at a time, first come first served', async () => {
    const raw = openMemoryRaw();
    const executed = recordExec(raw);
    const db = createSqliteDatabase(raw);
    const order: string[] = [];
    const first = db.transaction(async (tx) => {
      order.push('first:start');
      await sleep(20);
      await tx.prepare("insert into t (v) values ('first')").run();
      order.push('first:end');
      return 'first';
    });
    const second = db.transaction(async (tx) => {
      order.push('second:start');
      await tx.prepare("insert into t (v) values ('second')").run();
      return 'second';
    });
    expect(order).toEqual(['first:start']);
    expect(await Promise.all([first, second])).toEqual(['first', 'second']);
    expect(order).toEqual(['first:start', 'first:end', 'second:start']);
    expect(executed).toEqual(['BEGIN', 'COMMIT', 'BEGIN', 'COMMIT']);
    expect(rows(raw)).toEqual([
      { id: 1, v: 'first' },
      { id: 2, v: 'second' },
    ]);
  });

  describe('nesting through savepoints', () => {
    it('keeps the outer transaction when the inner one rolls back', async () => {
      const raw = openMemoryRaw();
      const executed = recordExec(raw);
      const db = createSqliteDatabase(raw);
      const result = await db.transaction(async (tx) => {
        await tx.prepare("insert into t (v) values ('outer-1')").run();
        await expect(
          tx.transaction(async (inner) => {
            await inner.prepare("insert into t (v) values ('inner')").run();
            throw new Error('inner failed');
          }),
        ).rejects.toThrow('inner failed');
        await tx.prepare("insert into t (v) values ('outer-2')").run();
        return 'outer continued';
      });
      expect(result).toBe('outer continued');
      expect(executed).toEqual([
        'BEGIN',
        'SAVEPOINT kepcup_sp_1',
        'ROLLBACK TO kepcup_sp_1',
        'RELEASE kepcup_sp_1',
        'COMMIT',
      ]);
      expect(rows(raw)).toEqual([
        { id: 1, v: 'outer-1' },
        { id: 2, v: 'outer-2' },
      ]);
    });

    it('rolls everything back when the inner one commits and the outer one rolls back', async () => {
      const raw = openMemoryRaw();
      const executed = recordExec(raw);
      const db = createSqliteDatabase(raw);
      const outcome = db.transaction(async (tx) => {
        await tx.prepare("insert into t (v) values ('outer')").run();
        expect(
          await tx.transaction(async (inner) => {
            await inner.prepare("insert into t (v) values ('inner')").run();
            return 'inner committed';
          }),
        ).toBe('inner committed');
        throw new Error('outer failed');
      });
      await expect(outcome).rejects.toThrow('outer failed');
      expect(executed).toEqual([
        'BEGIN',
        'SAVEPOINT kepcup_sp_1',
        'RELEASE kepcup_sp_1',
        'ROLLBACK',
      ]);
      expect(rows(raw)).toEqual([]);
    });

    it('gives every savepoint its own name, three levels deep', async () => {
      const raw = openMemoryRaw();
      const executed = recordExec(raw);
      const db = createSqliteDatabase(raw);
      const outcome = db.transaction(async (level1) =>
        level1.transaction(async (level2) => {
          await level2.prepare("insert into t (v) values ('level2')").run();
          await level2
            .transaction(async (level3) => {
              await level3.prepare("insert into t (v) values ('level3')").run();
              throw new Error('level3 failed');
            })
            .catch(() => 'level3 rolled back');
        }),
      );
      await outcome;
      expect(executed).toEqual([
        'BEGIN',
        'SAVEPOINT kepcup_sp_1',
        'SAVEPOINT kepcup_sp_2',
        'ROLLBACK TO kepcup_sp_2',
        'RELEASE kepcup_sp_2',
        'RELEASE kepcup_sp_1',
        'COMMIT',
      ]);
      expect(rows(raw)).toEqual([{ id: 1, v: 'level2' }]);
    });
  });

  describe('error paths', () => {
    it('recovers when BEGIN is refused, and lets the next transaction through', async () => {
      const raw = openMemoryRaw();
      const executed = recordExec(raw);
      const db = createSqliteDatabase(raw);
      const exec = raw.exec.bind(raw);
      let begins = 0;
      raw.exec = (sql: string) => {
        // The second BEGIN is the one of the queued transaction.
        if (sql.startsWith('BEGIN') && ++begins === 2) throw new Error('database is locked');
        return exec(sql);
      };
      const first = db.transaction(async (tx) => {
        await sleep(20);
        await tx.prepare("insert into t (v) values ('first')").run();
      });
      const refused = db.transaction(async () => 'never runs');
      const third = db.transaction(async (tx) => {
        await tx.prepare("insert into t (v) values ('third')").run();
        return 'third';
      });
      expect(await Promise.allSettled([first, refused, third])).toEqual([
        { status: 'fulfilled', value: undefined },
        { status: 'rejected', reason: expect.objectContaining({ message: 'database is locked' }) },
        { status: 'fulfilled', value: 'third' },
      ]);
      expect(executed).toEqual(['BEGIN', 'COMMIT', 'BEGIN', 'COMMIT']);
      expect(rows(raw)).toEqual([
        { id: 1, v: 'first' },
        { id: 2, v: 'third' },
      ]);
      expect(db.inTransaction).toBe(false);
    });

    it('rolls back when COMMIT is refused and rethrows the driver error', async () => {
      const raw = new Driver(':memory:') as SqliteDatabase;
      raw.pragma('foreign_keys = ON');
      raw.exec(
        'create table parent (id integer primary key);' +
          'create table child (id integer primary key, parent_id integer not null ' +
          'references parent (id) deferrable initially deferred)',
      );
      const executed = recordExec(raw);
      const db = createSqliteDatabase(raw);
      const caught = await db
        .transaction(async (tx) => {
          // Accepted while the transaction is open, refused by the commit.
          await tx.prepare('insert into child (parent_id) values (?)').run(1);
          return 'done';
        })
        .catch((thrown: unknown) => thrown);
      expect(caught).toBeInstanceOf(Driver.SqliteError);
      expect(messageOf(caught)).toMatch(/FOREIGN KEY/);
      // A refused COMMIT leaves the transaction open: it has to be rolled back.
      expect(executed).toEqual(['BEGIN', 'COMMIT', 'ROLLBACK']);
      expect(db.inTransaction).toBe(false);
      expect(raw.prepare('select count(*) as n from child').get()).toEqual({ n: 0 });
      expect(await db.transaction(async () => 'again')).toBe('again');
    });

    it('does not try to roll back what the callback already committed', async () => {
      const raw = openMemoryRaw();
      const { logger, errors } = recordingLogger();
      const executed = recordExec(raw);
      const db = createSqliteDatabase(raw, { logger });
      const outcome = db.transaction(async (tx) => {
        await tx.prepare("insert into t (v) values ('committed-by-callback')").run();
        await tx.exec('COMMIT');
        throw new Error('after commit');
      });
      await expect(outcome).rejects.toThrow('after commit');
      expect(executed).toEqual(['BEGIN', 'COMMIT']);
      expect(errors).toEqual([]);
      expect(db.inTransaction).toBe(false);
      expect(rows(raw)).toEqual([{ id: 1, v: 'committed-by-callback' }]);
    });
  });
});

describe('SQLite adapter: root-handle calls queue behind an open transaction', () => {
  it('keeps a root-handle read out of the transaction until it has committed', async () => {
    const raw = openMemoryRaw();
    const db = createSqliteDatabase(raw);
    let read: Promise<{ n: number } | undefined> | undefined;
    let settled = false;
    const outcome = db.transaction(async (tx) => {
      await tx.prepare("insert into t (v) values ('in-transaction')").run();
      const queued = db.prepare('select count(*) as n from t').get<{ n: number }>();
      read = queued;
      void queued.then(() => {
        settled = true;
      });
      await Promise.resolve();
      expect(settled).toBe(false);
    });
    await outcome;
    expect(await read).toEqual({ n: 1 });
  });

  it('runs queued writes after the commit, in the order they were made', async () => {
    const raw = openMemoryRaw();
    const db = createSqliteDatabase(raw);
    const writes: Array<Promise<RunResult>> = [];
    const outcome = db.transaction(async (tx) => {
      writes.push(db.prepare("insert into t (v) values ('queued-1')").run());
      writes.push(db.prepare("insert into t (v) values ('queued-2')").run());
      await tx.prepare("insert into t (v) values ('in-transaction')").run();
      // Neither queued write has run when the callback ends.
      expect(raw.prepare('select count(*) as n from t').get()).toEqual({ n: 1 });
    });
    await outcome;
    expect((await Promise.all(writes)).map((result) => result.changes)).toEqual([1, 1]);
    expect(rows(raw)).toEqual([
      { id: 1, v: 'in-transaction' },
      { id: 2, v: 'queued-1' },
      { id: 3, v: 'queued-2' },
    ]);
  });

  it('runs queued calls after a rollback too, on the rolled-back state', async () => {
    const raw = openMemoryRaw();
    const db = createSqliteDatabase(raw);
    let read: Promise<{ n: number } | undefined> | undefined;
    let write: Promise<RunResult> | undefined;
    const outcome = db.transaction(async (tx) => {
      await tx.prepare("insert into t (v) values ('will-roll-back')").run();
      read = db.prepare('select count(*) as n from t').get<{ n: number }>();
      write = db.prepare("insert into t (v) values ('after-rollback')").run();
      throw new Error('abort');
    });
    await expect(outcome).rejects.toThrow('abort');
    expect(await read).toEqual({ n: 0 });
    expect((await write!).changes).toBe(1);
    expect(rows(raw)).toEqual([{ id: 1, v: 'after-rollback' }]);
  });

  it('runs a queued call before the next transaction begins', async () => {
    const raw = openMemoryRaw();
    const db = createSqliteDatabase(raw);
    let second: Promise<void> | undefined;
    let queued: Promise<RunResult> | undefined;
    const first = db.transaction(async (tx) => {
      second = db.transaction(async (later) => {
        await later.prepare("insert into t (v) values ('second-transaction')").run();
      });
      // Queued after the second transaction was requested; still runs first.
      queued = db.prepare("insert into t (v) values ('queued')").run();
      await tx.prepare("insert into t (v) values ('first-transaction')").run();
    });
    await Promise.all([first, second]);
    expect((await queued)?.changes).toBe(1);
    expect(rows(raw)).toEqual([
      { id: 1, v: 'first-transaction' },
      { id: 2, v: 'queued' },
      { id: 3, v: 'second-transaction' },
    ]);
  });

  it('queues exec made through the root handle as well', async () => {
    const raw = openMemoryRaw();
    const db = createSqliteDatabase(raw);
    let exec: Promise<void> | undefined;
    const outcome = db.transaction(async () => {
      exec = db.exec("insert into t (v) values ('via-exec')");
      expect(raw.prepare('select count(*) as n from t').get()).toEqual({ n: 0 });
    });
    await outcome;
    await exec;
    expect(rows(raw)).toEqual([{ id: 1, v: 'via-exec' }]);
  });

  it('still compiles on the root handle while a transaction is open', async () => {
    const raw = openMemoryRaw();
    const db = createSqliteDatabase(raw);
    let prepared: Statement | undefined;
    const outcome = db.transaction(async (tx) => {
      prepared = db.prepare("insert into t (v) values ('prepared-inside')");
      await tx.prepare("insert into t (v) values ('in-transaction')").run();
    });
    await outcome;
    expect(prepared).toBeDefined();
    expect((await prepared!.run()).changes).toBe(1);
    expect(rows(raw)).toEqual([
      { id: 1, v: 'in-transaction' },
      { id: 2, v: 'prepared-inside' },
    ]);
  });
});

describe('SQLite adapter: stall guard', () => {
  it('rejects a root-handle call awaited inside the transaction callback (test and dev builds)', async () => {
    const raw = openMemoryRaw();
    const { logger, errors, warns } = recordingLogger();
    const db = createSqliteDatabase(raw, { logger, stallMs: 20 });
    // Named, so the stacks in the error can be traced back to this test.
    const makeRootCall = (): Promise<{ n: number } | undefined> =>
      db.prepare('select count(*) as n from t').get<{ n: number }>();
    const openTransaction = (): Promise<unknown> =>
      db.transaction(async (tx) => {
        await tx.prepare("insert into t (v) values ('in-transaction')").run();
        await makeRootCall();
      });
    const caught = await openTransaction().catch((thrown: unknown) => thrown);
    expect(caught).toBeInstanceOf(AppError);
    expect(caught).toMatchObject({ code: 'DB_TX_SCOPE' });
    const message = messageOf(caught);
    expect(message).toContain('the transaction callback awaits that request');
    // Written for developers, in English like every other internal error.
    expect(message).not.toMatch(/\p{Script=Han}/u);
    // Where the transaction was opened and where the queued call was made,
    // without the adapter's own frames.
    const openedAt = message.indexOf('Transaction opened at:');
    const queuedAt = message.indexOf('Queued request at:');
    expect(openedAt).toBeGreaterThan(-1);
    expect(queuedAt).toBeGreaterThan(openedAt);
    expect(message.slice(openedAt, queuedAt)).toMatch(
      /at openTransaction \(.*data-sqlite\.test\.ts/,
    );
    expect(message.slice(queuedAt)).toMatch(/at makeRootCall \(.*data-sqlite\.test\.ts/);
    expect(message).not.toContain('data/sqlite.ts');
    expect(errors).toHaveLength(1);
    expect(errors[0]!.record).toMatchObject({ queued: 1 });
    expect(warns).toEqual([]);
    // The rejection rolled the transaction back; the handle is usable again.
    expect(rows(raw)).toEqual([]);
    expect(db.inTransaction).toBe(false);
    expect(await db.prepare('select 1 as one').get()).toEqual({ one: 1 });
  });

  it('rejects every queued call and names each call site', async () => {
    const raw = openMemoryRaw();
    const { logger, errors } = recordingLogger();
    const db = createSqliteDatabase(raw, { logger, stallMs: 20 });
    const queued: Array<Promise<unknown>> = [];
    const outcome = db.transaction(async (tx) => {
      queued.push(db.prepare('select 1 as one').get());
      queued.push(db.exec("insert into t (v) values ('never')"));
      await tx.prepare('select 1 as one').get();
      await db.prepare('select 2 as two').get();
    });
    await expect(outcome).rejects.toMatchObject({ code: 'DB_TX_SCOPE' });
    expect(await Promise.all(queued.map(codeOf))).toEqual(['DB_TX_SCOPE', 'DB_TX_SCOPE']);
    expect(errors).toHaveLength(1);
    expect(errors[0]!.record).toMatchObject({ queued: 3 });
    expect((errors[0]!.record as { callStacks: string[] }).callStacks).toHaveLength(3);
    expect(rows(raw)).toEqual([]);
  });

  it('rejects a root transaction awaited inside the callback with the same hint', async () => {
    const raw = openMemoryRaw();
    const { logger } = recordingLogger();
    const db = createSqliteDatabase(raw, { logger, stallMs: 20 });
    const outcome = db.transaction(async (tx) => {
      await tx.prepare('select 1 as one').get();
      await db.transaction(async () => 'never runs');
    });
    const caught = await outcome.catch((thrown: unknown) => thrown);
    expect(caught).toMatchObject({ code: 'DB_TX_SCOPE' });
    expect(messageOf(caught)).toContain('the transaction callback awaits that request');
    expect(rows(raw)).toEqual([]);
  });

  it('runs the queued calls inside the transaction under the join policy (production builds)', async () => {
    const raw = openMemoryRaw();
    const { logger, errors, warns } = recordingLogger();
    const db = createSqliteDatabase(raw, { logger, stallMs: 20, stallBehavior: 'join' });
    const seen: unknown[] = [];
    const result = await db.transaction(async (tx) => {
      await tx.prepare("insert into t (v) values ('in-transaction')").run();
      // Joined: runs on the open transaction, so it sees the uncommitted row.
      seen.push(await db.prepare('select count(*) as n from t').get());
      return 'committed';
    });
    expect(result).toBe('committed');
    expect(seen).toEqual([{ n: 1 }]);
    expect(errors).toEqual([]);
    expect(warns).toHaveLength(1);
    expect(warns[0]!.message).toContain('stalled');
    expect(warns[0]!.record).toMatchObject({ queued: 1 });
    expect(rows(raw)).toEqual([{ id: 1, v: 'in-transaction' }]);
  });

  it('joins a queued transaction as a savepoint under the join policy', async () => {
    const raw = openMemoryRaw();
    const executed = recordExec(raw);
    // No logger given: the adapter falls back to console.warn.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const db = createSqliteDatabase(raw, { stallMs: 20, stallBehavior: 'join' });
      const result = await db.transaction(async (tx) => {
        await tx.prepare("insert into t (v) values ('outer')").run();
        return db.transaction(async (joined) => {
          await joined.prepare("insert into t (v) values ('joined')").run();
          return 'joined';
        });
      });
      expect(result).toBe('joined');
      // Asserted before the spy is restored (restoring clears its call log).
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]?.[0])).toContain('stalled');
      expect(warn.mock.calls[0]?.[1]).toMatchObject({ queued: 1 });
    } finally {
      warn.mockRestore();
    }
    expect(executed).toEqual(['BEGIN', 'SAVEPOINT kepcup_sp_1', 'RELEASE kepcup_sp_1', 'COMMIT']);
    expect(rows(raw)).toEqual([
      { id: 1, v: 'outer' },
      { id: 2, v: 'joined' },
    ]);
  });

  it('never flags a transaction that keeps doing database work', async () => {
    const raw = openMemoryRaw();
    const { logger, errors, warns } = recordingLogger();
    // A statement every 40 ms, with the timeout far above: a slow moment of
    // the event loop delays the statement and the timer alike, and must not
    // let the timer find the transaction quiet.
    const db = createSqliteDatabase(raw, { logger, stallMs: 300 });
    let read: Promise<{ n: number } | undefined> | undefined;
    // Runs for longer than the stall timeout, with database work in between.
    const result = await db.transaction(async (tx) => {
      read = db.prepare('select count(*) as n from t').get<{ n: number }>();
      for (let round = 0; round < 10; round += 1) {
        await sleep(40);
        await tx.prepare('select 1 as one').get();
      }
      return 'finished';
    });
    expect(result).toBe('finished');
    expect(await read).toEqual({ n: 0 });
    expect(errors).toEqual([]);
    expect(warns).toEqual([]);
    expect(rows(raw)).toEqual([]);
  });

  /**
   * A transaction whose callback awaits a root-handle request, with two more
   * requests made at the same time by code that has nothing to do with the
   * callback: a timer scheduled before the transaction started, and the
   * continuation of a promise settled from outside.
   */
  function deadlockWithBystanders(db: Database): {
    outcome: Promise<unknown>;
    inside: () => Promise<{ n: number } | undefined>;
    fromPromise: () => Promise<{ n: number } | undefined>;
    fromTimer: () => Promise<RunResult>;
  } {
    let fromPromise: Promise<{ n: number } | undefined> | undefined;
    let fromTimer: Promise<RunResult> | undefined;
    let inside: Promise<{ n: number } | undefined> | undefined;
    let settle: () => void = () => undefined;
    const external = new Promise<void>((resolve) => {
      settle = resolve;
    });
    setTimeout(() => {
      fromTimer = db.prepare("insert into t (v) values ('outside-timer')").run();
    }, 10);
    void external.then(() => {
      fromPromise = db.prepare('select count(*) as n from t').get<{ n: number }>();
    });
    const outcome = db.transaction(async (tx) => {
      await tx.prepare("insert into t (v) values ('inside-1')").run();
      // The deadlock the guard exists for.
      inside = db.prepare('select count(*) as n from t').get<{ n: number }>();
      return inside;
    });
    settle();
    return {
      outcome,
      inside: () => inside!,
      fromPromise: () => fromPromise!,
      fromTimer: () => fromTimer!,
    };
  }

  it('rejects the request of the callback and leaves the requests of other code alone', async () => {
    const raw = openMemoryRaw();
    const { logger, errors, warns } = recordingLogger();
    const db = createSqliteDatabase(raw, { logger, stallMs: 20 });
    const requests = deadlockWithBystanders(db);

    await expect(requests.outcome).rejects.toMatchObject({ code: 'DB_TX_SCOPE' });
    await expect(requests.inside()).rejects.toMatchObject({ code: 'DB_TX_SCOPE' });
    // Both waited for the transaction and ran on the rolled-back state.
    expect(await requests.fromPromise()).toEqual({ n: 0 });
    expect((await requests.fromTimer()).changes).toBe(1);
    expect(rows(raw)).toEqual([{ id: 1, v: 'outside-timer' }]);
    expect(errors).toHaveLength(1);
    expect(errors[0]!.record).toMatchObject({ queued: 1 });
    expect(warns).toEqual([]);
  });

  it('joins only the request of the callback under the join policy', async () => {
    const raw = openMemoryRaw();
    const executed = recordExec(raw);
    const { logger, errors, warns } = recordingLogger();
    const db = createSqliteDatabase(raw, { logger, stallMs: 20, stallBehavior: 'join' });
    let seen: { n: number } | undefined;
    let fromPromise: Promise<{ n: number } | undefined> | undefined;
    let fromTimer: Promise<RunResult> | undefined;
    let settle: () => void = () => undefined;
    const external = new Promise<void>((resolve) => {
      settle = resolve;
    });
    setTimeout(() => {
      fromTimer = db.prepare("insert into t (v) values ('outside-timer')").run();
    }, 10);
    void external.then(() => {
      fromPromise = db.prepare('select count(*) as n from t').get<{ n: number }>();
    });
    const outcome = db.transaction(async (tx) => {
      await tx.prepare("insert into t (v) values ('inside-1')").run();
      // Joined: runs on the open transaction, so it sees the uncommitted row.
      seen = await db.prepare('select count(*) as n from t').get<{ n: number }>();
      await tx.prepare("insert into t (v) values ('inside-2')").run();
      throw new Error('rolled back');
    });
    settle();

    await expect(outcome).rejects.toThrow('rolled back');
    expect(seen).toEqual({ n: 1 });
    // The other two never saw the transaction.
    expect(await fromPromise).toEqual({ n: 0 });
    expect((await fromTimer!).changes).toBe(1);
    expect(rows(raw)).toEqual([{ id: 1, v: 'outside-timer' }]);
    expect(executed).toEqual(['BEGIN', 'ROLLBACK']);
    expect(warns).toHaveLength(1);
    expect(warns[0]!.record).toMatchObject({ queued: 1 });
    expect(errors).toEqual([]);
  });

  it('flags a request made from the callback even when nothing awaits it', async () => {
    const raw = openMemoryRaw();
    const { logger, errors } = recordingLogger();
    const db = createSqliteDatabase(raw, { logger, stallMs: 20 });
    let stray: Promise<{ n: number } | undefined> | undefined;
    const outcome = db.transaction(async (tx) => {
      await tx.prepare("insert into t (v) values ('in-transaction')").run();
      const run = async (): Promise<void> => {
        await Promise.resolve();
        stray = db.prepare('select count(*) as n from t').get<{ n: number }>();
        // Refused, and nobody is waiting for it.
        void stray.catch(() => undefined);
      };
      void run();
      await sleep(40);
      return 'finished';
    });
    expect(await outcome).toBe('finished');
    await expect(stray).rejects.toMatchObject({ code: 'DB_TX_SCOPE' });
    expect(errors).toHaveLength(1);
  });

  it('counts as outside a context that a past transaction left behind', async () => {
    const raw = openMemoryRaw();
    const { logger, errors, warns } = recordingLogger();
    const db = createSqliteDatabase(raw, { logger, stallMs: 20 });
    let background: Promise<{ n: number } | undefined> | undefined;
    await db.transaction(async (tx) => {
      await tx.prepare("insert into t (v) values ('first')").run();
      // Something the first transaction started outlives it.
      const later = async (): Promise<void> => {
        await sleep(40);
        background = db.prepare('select count(*) as n from t').get<{ n: number }>();
      };
      void later();
    });
    // A second transaction, quiet while the background work asks for the connection.
    const second = db.transaction(async (tx) => {
      await tx.prepare("insert into t (v) values ('second')").run();
      await sleep(80);
      await tx.prepare("insert into t (v) values ('third')").run();
    });
    await second;
    expect(await background).toEqual({ n: 3 });
    expect(errors).toEqual([]);
    // The quiet transaction left a trace; nothing was acted on.
    expect(warns.map((call) => call.message)).toEqual([
      'sqlite: transaction idle while requests from other code wait for it',
    ]);
  });

  it('leaves the requests of other async chains alone while the callback waits on something else', async () => {
    const raw = openMemoryRaw();
    const { logger, errors, warns } = recordingLogger();
    const db = createSqliteDatabase(raw, { logger, stallMs: 20 });
    // The callback waits on a timer: no database work for three stall timeouts,
    // while code that has nothing to do with the transaction needs the connection.
    const slow = db.transaction(async (tx) => {
      await tx.prepare("insert into t (v) values ('slow-1')").run();
      await sleep(65);
      await tx.prepare("insert into t (v) values ('slow-2')").run();
    });
    await sleep(25);
    const read = db.prepare('select count(*) as n from t').get<{ n: number }>();
    const other = db.transaction(async (tx) => {
      await tx.prepare("insert into t (v) values ('other-chain')").run();
      return 'other-chain';
    });
    expect(await Promise.all([slow, other])).toEqual([undefined, 'other-chain']);
    // Both ran on the committed state, the transaction in one of its own.
    expect(await read).toEqual({ n: 2 });
    expect(rows(raw)).toEqual([
      { id: 1, v: 'slow-1' },
      { id: 2, v: 'slow-2' },
      { id: 3, v: 'other-chain' },
    ]);
    expect(errors).toEqual([]);
    // Said once, with the transaction's origin; the requests themselves were
    // left alone.
    expect(warns.map((call) => call.message)).toEqual([
      'sqlite: transaction idle while requests from other code wait for it',
    ]);
    expect(warns[0]!.record).toMatchObject({ queued: 2 });
  });

  it('refuses the requests of other async chains once the transaction has been quiet for three timeouts', async () => {
    const raw = openMemoryRaw();
    const { logger, errors, warns } = recordingLogger();
    const db = createSqliteDatabase(raw, { logger, stallMs: 40 });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const stuck = db.transaction(async (tx) => {
      await tx.prepare("insert into t (v) values ('committed-late')").run();
      await gate;
    });
    await sleep(25);
    const other = db.transaction(async () => 'other-chain');
    let outcome: string | undefined;
    void codeOf(other).then((code) => {
      outcome = code;
    });
    // Two quiet timeouts: still only waiting, with a notice naming the transaction.
    await sleep(100);
    expect(outcome).toBeUndefined();
    expect(errors).toEqual([]);
    expect(warns.map((call) => call.message)).toEqual([
      'sqlite: transaction idle while requests from other code wait for it',
    ]);
    // Three: refused.
    expect(await codeOf(other)).toBe('DB_TX_SCOPE');
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toContain('stalled for long');
    expect(errors[0]!.record).toMatchObject({ queued: 1, quietWindows: 3 });
    const message = messageOf(await other.catch((thrown: unknown) => thrown));
    expect(message).toContain('did no database work in all that time');
    expect(message).not.toContain('the transaction callback awaits that request');
    // The transaction itself is left to its callback.
    expect(db.inTransaction).toBe(true);
    release();
    await stuck;
    expect(rows(raw)).toEqual([{ id: 1, v: 'committed-late' }]);
  });

  it('refuses, never joins, the requests of other async chains at the long stop', async () => {
    const raw = openMemoryRaw();
    const executed = recordExec(raw);
    const { logger, errors, warns } = recordingLogger();
    // The production policy, which joins requests from inside.
    const db = createSqliteDatabase(raw, { logger, stallMs: 15, stallBehavior: 'join' });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const stuck = db.transaction(async (tx) => {
      await tx.prepare("insert into t (v) values ('never-committed')").run();
      await gate;
    });
    await sleep(20);
    const other = db.transaction(async (tx) => {
      await tx.prepare("insert into t (v) values ('other-chain')").run();
      return 'other-chain';
    });
    expect(await codeOf(other)).toBe('DB_TX_SCOPE');
    // Nothing ran inside the stalled transaction.
    expect(executed).toEqual(['BEGIN']);
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toContain('stalled for long');
    expect(warns).toHaveLength(1);
    release();
    await stuck;
    expect(rows(raw)).toEqual([{ id: 1, v: 'never-committed' }]);
  });

  it('reads KEPCUP_DB_TX_STALL_MS when no timeout is given', async () => {
    process.env.KEPCUP_DB_TX_STALL_MS = '20';
    const { logger } = recordingLogger();
    const db = createSqliteDatabase(openMemoryRaw(), { logger });
    const outcome = db.transaction(async (tx) => {
      await tx.prepare('select 1 as one').get();
      await db.prepare('select 1 as one').get();
    });
    await expect(outcome).rejects.toMatchObject({ code: 'DB_TX_SCOPE' });
  });

  it('leaves an explicit timeout in charge of the environment variable', async () => {
    process.env.KEPCUP_DB_TX_STALL_MS = '1';
    const { logger, errors } = recordingLogger();
    const db = createSqliteDatabase(openMemoryRaw(), { logger, stallMs: 10_000 });
    let read: Promise<{ n: number } | undefined> | undefined;
    const outcome = db.transaction(async (tx) => {
      read = db.prepare('select count(*) as n from t').get<{ n: number }>();
      await sleep(20);
      await tx.prepare('select 1 as one').get();
    });
    await outcome;
    expect(await read).toEqual({ n: 0 });
    expect(errors).toEqual([]);
  });
});

describe('SQLite adapter: transaction handles', () => {
  it('stops working once its transaction has ended', async () => {
    const raw = openMemoryRaw();
    const db = createSqliteDatabase(raw);
    let tx: Database | undefined;
    let statement: Statement | undefined;
    const outcome = db.transaction(async (handle) => {
      tx = handle;
      statement = handle.prepare('select 1 as one');
      await statement.get();
    });
    await outcome;
    expect(tx).toBeDefined();
    expect(statement).toBeDefined();
    await expect(statement?.get()).rejects.toMatchObject({ code: 'DB_CLOSED' });
    await expect(tx?.exec('select 1')).rejects.toMatchObject({ code: 'DB_CLOSED' });
    await expect(tx?.transaction(async () => 1)).rejects.toMatchObject({ code: 'DB_CLOSED' });
    expect(() => tx?.prepare('select 1')).toThrow(/ended/);
  });

  it('refuses to close the database from a transaction handle', async () => {
    const raw = openMemoryRaw();
    const db = createSqliteDatabase(raw);
    const outcome = db.transaction(async (tx) => {
      await expect(tx.close()).rejects.toMatchObject({ code: 'DB_TX_SCOPE' });
      await tx.prepare("insert into t (v) values ('still-open')").run();
    });
    await outcome;
    expect(raw.open).toBe(true);
    expect(rows(raw)).toEqual([{ id: 1, v: 'still-open' }]);
  });

  it('invalidates only the inner handle when a nested transaction ends', async () => {
    const raw = openMemoryRaw();
    const db = createSqliteDatabase(raw);
    let inner: Database | undefined;
    const outcome = db.transaction(async (tx) => {
      await tx.transaction(async (handle) => {
        inner = handle;
      });
      await expect(inner?.transaction(async () => 1)).rejects.toMatchObject({
        code: 'DB_CLOSED',
      });
      await tx.prepare("insert into t (v) values ('outer-still-usable')").run();
    });
    await outcome;
    expect(rows(raw)).toEqual([{ id: 1, v: 'outer-still-usable' }]);
  });

  it('reports inTransaction on the root handle, the transaction handle and by passthrough', async () => {
    const raw = openMemoryRaw();
    const db = createSqliteDatabase(raw);
    expect(db.inTransaction).toBe(false);
    const flags: boolean[] = [];
    const outcome = db.transaction(async (tx) => {
      flags.push(db.inTransaction, tx.inTransaction);
      await tx.transaction(async (nested) => {
        flags.push(db.inTransaction, nested.inTransaction);
      });
    });
    await outcome;
    flags.push(db.inTransaction);
    expect(flags).toEqual([true, true, true, true, false]);
    raw.exec('BEGIN');
    expect(db.inTransaction).toBe(true);
    raw.exec('COMMIT');
    expect(db.inTransaction).toBe(false);
  });
});

describe('SQLite adapter: transactions opened by code not yet converted', () => {
  it('runs root-handle calls at once inside them, as raw calls do', () => {
    const raw = openMemoryRaw();
    const db = createSqliteDatabase(raw);
    let write: Promise<RunResult> | undefined;
    const flags: boolean[] = [];
    expect(() =>
      raw.transaction(() => {
        write = db.prepare("insert into t (v) values ('joined')").run();
        // Already executed, inside the transaction the raw handle opened.
        expect(raw.prepare('select count(*) as n from t').get()).toEqual({ n: 1 });
        flags.push(db.inTransaction);
      })(),
    ).not.toThrow();
    expect(flags).toEqual([true]);
    expect(write).toBeInstanceOf(Promise);
    expect(rows(raw)).toEqual([{ id: 1, v: 'joined' }]);
  });

  it('rolls a joined root-handle call back together with the transaction around it', () => {
    const raw = openMemoryRaw();
    const db = createSqliteDatabase(raw);
    expect(() =>
      raw.transaction(() => {
        void db.prepare("insert into t (v) values ('swept-away')").run();
        throw new Error('legacy rollback');
      })(),
    ).toThrow('legacy rollback');
    expect(rows(raw)).toEqual([]);
  });

  it('takes the savepoint path, never a second BEGIN', async () => {
    const raw = openMemoryRaw();
    const executed = recordExec(raw);
    const db = createSqliteDatabase(raw);
    let inner: Promise<unknown> | undefined;
    expect(() =>
      raw.transaction(() => {
        raw.prepare("insert into t (v) values ('outer')").run();
        inner = db.transaction(async (tx) => {
          await tx.prepare("insert into t (v) values ('inner')").run();
        });
      })(),
    ).not.toThrow();
    expect(raw.inTransaction).toBe(false);
    expect(executed).toContain('SAVEPOINT kepcup_sp_1');
    expect(executed).not.toContain('BEGIN');
    // The statement issued before the outer commit joined the outer transaction.
    expect(rows(raw)).toEqual([
      { id: 1, v: 'outer' },
      { id: 2, v: 'inner' },
    ]);
    // The outer transaction is gone before the awaited transaction finishes.
    await expect(inner).rejects.toMatchObject({ code: 'DB_TX_SCOPE' });
    expect(executed).not.toContain('RELEASE kepcup_sp_1');
  });

  it('refuses the statements after the outer commit instead of running them in autocommit', async () => {
    const raw = openMemoryRaw();
    const db = createSqliteDatabase(raw);
    let inner: Promise<unknown> | undefined;
    raw.transaction(() => {
      inner = db.transaction(async (tx) => {
        await tx.prepare("insert into t (v) values ('before-commit')").run();
        await tx.prepare("insert into t (v) values ('after-commit')").run();
      });
    })();
    await expect(inner).rejects.toMatchObject({ code: 'DB_TX_SCOPE' });
    expect(rows(raw)).toEqual([{ id: 1, v: 'before-commit' }]);
  });

  it('does not run the statements of a suspended transaction inside the next one', async () => {
    const raw = openMemoryRaw();
    const { logger, errors } = recordingLogger();
    const db = createSqliteDatabase(raw, { logger });
    let joined: Promise<unknown> | undefined;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    expect(() =>
      raw.transaction(() => {
        joined = db.transaction(async (tx) => {
          await tx.prepare("insert into t (v) values ('before-commit')").run();
          await gate;
          await tx.prepare("insert into t (v) values ('after-resume')").run();
        });
      })(),
    ).not.toThrow();
    // The outer transaction is gone, and another one is open when the first resumes.
    const other = db.transaction(async (tx) => {
      await tx.prepare("insert into t (v) values ('other-transaction')").run();
      release();
      for (let turn = 0; turn < 4; turn += 1) await Promise.resolve();
    });
    await other;
    await expect(joined).rejects.toMatchObject({ code: 'DB_TX_SCOPE' });
    expect(rows(raw)).toEqual([
      { id: 1, v: 'before-commit' },
      { id: 2, v: 'other-transaction' },
    ]);
    // Nothing was rolled back inside the transaction that is not ours.
    expect(errors).toEqual([]);
    expect(db.inTransaction).toBe(false);
  });

  it('does not open a nested transaction once the transaction around it has ended', async () => {
    const raw = openMemoryRaw();
    const db = createSqliteDatabase(raw);
    let joined: Promise<unknown> | undefined;
    let nested: Promise<unknown> | undefined;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    expect(() =>
      raw.transaction(() => {
        joined = db.transaction(async (tx) => {
          // Nesting is the first thing the callback does.
          await gate;
          nested = tx.transaction(async (inner) => {
            await inner.prepare("insert into t (v) values ('nested')").run();
          });
        });
      })(),
    ).not.toThrow();
    release();
    for (let turn = 0; turn < 4; turn += 1) await Promise.resolve();
    await expect(nested).rejects.toMatchObject({ code: 'DB_TX_SCOPE' });
    await expect(joined).rejects.toMatchObject({ code: 'DB_TX_SCOPE' });
    // A savepoint issued outside a transaction would have started one that
    // nobody commits.
    expect(raw.inTransaction).toBe(false);
    expect(rows(raw)).toEqual([]);
    expect(await db.prepare('select count(*) as n from t').get()).toEqual({ n: 0 });
  });

  it('runs to completion as a savepoint while the outer transaction stays open', async () => {
    const raw = openMemoryRaw();
    const executed = recordExec(raw);
    const db = createSqliteDatabase(raw);
    raw.exec('BEGIN');
    executed.length = 0;
    const flags: boolean[] = [];
    const result = await db.transaction(async (tx) => {
      flags.push(db.inTransaction, tx.inTransaction);
      await tx.prepare("insert into t (v) values ('in-savepoint')").run();
      await expect(
        tx.transaction(async (nested) => {
          await nested.prepare("insert into t (v) values ('rolled-back')").run();
          throw new Error('nested failed');
        }),
      ).rejects.toThrow('nested failed');
      return 'done';
    });
    expect(result).toBe('done');
    expect(flags).toEqual([true, true]);
    expect(rows(raw)).toEqual([{ id: 1, v: 'in-savepoint' }]);
    // No lock is taken on this path: another awaited transaction runs alongside.
    expect(await db.transaction(async () => 'alongside')).toBe('alongside');
    expect(executed).toEqual([
      'SAVEPOINT kepcup_sp_1',
      'SAVEPOINT kepcup_sp_2',
      'ROLLBACK TO kepcup_sp_2',
      'RELEASE kepcup_sp_2',
      'RELEASE kepcup_sp_1',
      'SAVEPOINT kepcup_sp_3',
      'RELEASE kepcup_sp_3',
    ]);
    raw.exec('COMMIT');
    expect(db.inTransaction).toBe(false);
  });

  it('lets an unconverted transaction join an adapter transaction', async () => {
    const raw = openMemoryRaw();
    const executed = recordExec(raw);
    const db = createSqliteDatabase(raw);
    const committed = db.transaction(async (tx) => {
      raw.transaction(() => {
        raw.prepare("insert into t (v) values ('legacy')").run();
      })();
      await tx.prepare("insert into t (v) values ('adapter')").run();
    });
    await committed;
    expect(rows(raw)).toEqual([
      { id: 1, v: 'legacy' },
      { id: 2, v: 'adapter' },
    ]);
    // The joined write goes when the adapter transaction rolls back.
    const rolledBack = db.transaction(async () => {
      raw.transaction(() => {
        raw.prepare("insert into t (v) values ('legacy-2')").run();
      })();
      throw new Error('adapter rollback');
    });
    await expect(rolledBack).rejects.toThrow('adapter rollback');
    expect(rows(raw)).toHaveLength(2);
    // Only the adapter's transactions go through exec; better-sqlite3's own
    // BEGIN / COMMIT are prepared statements and nest by savepoint on their own.
    expect(executed).toEqual(['BEGIN', 'COMMIT', 'BEGIN', 'ROLLBACK']);
  });
});

describe('SQLite adapter: close', () => {
  it('returns the same handle for the same raw connection', () => {
    const raw = openMemoryRaw();
    expect(createSqliteDatabase(raw)).toBe(createSqliteDatabase(raw));
    expect(createSqliteDatabase(openMemoryRaw())).not.toBe(createSqliteDatabase(raw));
  });

  it('closes the connection, fails later calls with DB_CLOSED, and is idempotent', async () => {
    const raw = openMemoryRaw();
    const db = createSqliteDatabase(raw);
    const statement = db.prepare('select 1 as one');
    await db.close();
    expect(raw.open).toBe(false);
    // A closed connection is in no transaction; the driver would throw here.
    expect(db.inTransaction).toBe(false);
    expect(() => db.prepare('select 1')).toThrow(/closed/);
    await expect(statement.get()).rejects.toMatchObject({ code: 'DB_CLOSED' });
    await expect(db.exec('select 1')).rejects.toMatchObject({ code: 'DB_CLOSED' });
    await expect(db.transaction(async () => 1)).rejects.toMatchObject({ code: 'DB_CLOSED' });
    await expect(db.close()).resolves.toBeUndefined();
  });

  it('waits for the transaction in flight, and its commit survives the close', async () => {
    const home = await mkdtemp(path.join(tmpdir(), 'kepcup-sqlite-close-'));
    try {
      const dbPath = path.join(home, 'close.db');
      const raw = new Driver(dbPath) as SqliteDatabase;
      const db = createSqliteDatabase(raw);
      let finished = false;
      const inFlight = db.transaction(async (tx) => {
        await sleep(20);
        await tx.exec('create table t (id integer primary key)');
        await tx.prepare('insert into t default values').run();
        finished = true;
      });
      const closing = db.close();
      expect(raw.open).toBe(true);
      await Promise.all([inFlight, closing]);
      expect(finished).toBe(true);
      expect(raw.open).toBe(false);

      const reopened = new Driver(dbPath) as SqliteDatabase;
      try {
        expect(reopened.prepare('select count(*) as n from t').get()).toEqual({ n: 1 });
      } finally {
        reopened.close();
      }
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it('lets earlier transactions finish and refuses the ones requested after the close', async () => {
    const raw = openMemoryRaw();
    const db = createSqliteDatabase(raw);
    const first = db.transaction(async () => {
      await sleep(20);
      return 'first';
    });
    const second = db.transaction(async () => 'second');
    const closing = db.close();
    const third = db.transaction(async () => 'third');
    expect(await Promise.all([first, second])).toEqual(['first', 'second']);
    await closing;
    await expect(third).rejects.toMatchObject({ code: 'DB_CLOSED' });
    expect(raw.open).toBe(false);
  });

  it('does not flag a quiet transaction that only has a close waiting for it', async () => {
    const raw = openMemoryRaw();
    const { logger, errors, warns } = recordingLogger();
    // The pause outlasts one stall timeout; the close must still be waiting
    // when it is over, so the stall timeout stays clear of its bound (three).
    const db = createSqliteDatabase(raw, { logger, stallMs: 100 });
    // Quiet for longer than the stall timeout, with nothing queued but the close.
    const inFlight = db.transaction(async (tx) => {
      await sleep(45);
      await tx.prepare("insert into t (v) values ('committed')").run();
    });
    const closing = db.close();
    expect(raw.open).toBe(true);
    await Promise.all([inFlight, closing]);
    expect(errors).toEqual([]);
    expect(warns).toEqual([]);
    expect(raw.open).toBe(false);
  });

  describe('the wait of a close is bounded', () => {
    /**
     * Opens a transaction that writes a row and then waits for `hold`, which
     * never settles unless the test says so. `begun` resolves once the
     * callback is in that wait; `tx` is only readable after that.
     */
    function stuckTransaction(
      db: Database,
      hold: Promise<unknown> = never,
    ): { inFlight: Promise<unknown>; begun: Promise<void>; tx: () => Database } {
      let handle: Database | undefined;
      const begun = deferred();
      const inFlight = db.transaction(async (tx) => {
        handle = tx;
        await tx.prepare("insert into t (v) values ('uncommitted')").run();
        begun.resolve();
        await hold;
      });
      return {
        inFlight,
        begun: begun.promise,
        tx: () => {
          if (handle === undefined) throw new Error('the transaction has not begun');
          return handle;
        },
      };
    }

    it('gives up on a callback that never settles: the connection is closed under it and the close fails', async () => {
      const raw = openMemoryRaw();
      const { logger, errors, warns } = recordingLogger();
      // Three stall timeouts: 60 ms.
      const db = createSqliteDatabase(raw, { logger, stallMs: 20 });
      const stuck = stuckTransaction(db);
      await stuck.begun;
      // The first close reports the give-up. One asked for after it resolves
      // with the connection, as a close queued behind a close always does.
      const startedAt = Date.now();
      const closing = db.close();
      const other = db.close();
      await expect(closing).rejects.toMatchObject({ code: 'DB_TX_SCOPE' });
      const waitedMs = Date.now() - startedAt;
      expect(waitedMs).toBeGreaterThanOrEqual(50);
      expect(waitedMs).toBeLessThan(900);
      await expect(other).resolves.toBeUndefined();

      expect(raw.open).toBe(false);
      // A closed connection is in no transaction, whatever its callback still does.
      expect(db.inTransaction).toBe(false);
      // The callback is still running, on a handle that no longer reaches anything.
      expect(() => stuck.tx().prepare('select 1')).toThrow(/closed/);
      await expect(stuck.tx().transaction(async () => 1)).rejects.toMatchObject({
        code: 'DB_CLOSED',
      });
      await expect(db.close()).resolves.toBeUndefined();

      // A close alone is nothing the stall guard reports.
      expect(warns).toEqual([]);
      expect(errors).toHaveLength(1);
      expect(errors[0]!.message).toContain('gave up waiting for the transaction in flight');
      const record = errors[0]!.record as { waitedMs: number; transactionStack: string };
      expect(record.waitedMs).toBe(60);
      expect(record.transactionStack).toContain('stuckTransaction');
    });

    it('refuses the requests and transactions queued behind the transaction', async () => {
      const raw = openMemoryRaw();
      const db = createSqliteDatabase(raw, { logger: recordingLogger().logger, stallMs: 20 });
      const stuck = stuckTransaction(db);
      await stuck.begun;
      // Queued after the close, so that the close is what answers them.
      const closing = db.close();
      const call = codeOf(db.prepare('select count(*) as n from t').get());
      const transaction = codeOf(db.transaction(async () => 'later'));
      await expect(closing).rejects.toMatchObject({ code: 'DB_TX_SCOPE' });
      expect(await call).toBe('DB_CLOSED');
      expect(await transaction).toBe('DB_CLOSED');
      expect(raw.open).toBe(false);
    });

    it('rolls back what the interrupted transaction had written', async () => {
      const home = await mkdtemp(path.join(tmpdir(), 'kepcup-sqlite-close-bound-'));
      try {
        const dbPath = path.join(home, 'close.db');
        const raw = new Driver(dbPath) as SqliteDatabase;
        const db = createSqliteDatabase(raw, { logger: recordingLogger().logger, stallMs: 20 });
        await db.exec('create table t (id integer primary key, v text not null)');
        const stuck = stuckTransaction(db);
        await stuck.begun;
        expect(raw.prepare('select count(*) as n from t').get()).toEqual({ n: 1 });
        await expect(db.close()).rejects.toMatchObject({ code: 'DB_TX_SCOPE' });
        expect(raw.open).toBe(false);

        const reopened = new Driver(dbPath) as SqliteDatabase;
        try {
          expect(reopened.prepare('select count(*) as n from t').get()).toEqual({ n: 0 });
        } finally {
          reopened.close();
        }
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    });

    it('fails the transaction with DB_CLOSED when its callback settles after the close gave up', async () => {
      const raw = openMemoryRaw();
      const db = createSqliteDatabase(raw, { logger: recordingLogger().logger, stallMs: 20 });
      const hold = deferred();
      const stuck = stuckTransaction(db, hold.promise);
      await stuck.begun;
      await expect(db.close()).rejects.toMatchObject({ code: 'DB_TX_SCOPE' });
      hold.resolve();
      // Not a driver error about a connection that is not open: the
      // transaction is told that it was closed under.
      await expect(stuck.inFlight).rejects.toMatchObject({ code: 'DB_CLOSED' });
    });

    it('fails a nested transaction the same way, once the one around it was closed under', async () => {
      const raw = openMemoryRaw();
      const db = createSqliteDatabase(raw, { logger: recordingLogger().logger, stallMs: 20 });
      const begun = deferred();
      const hold = deferred();
      const inFlight = db.transaction(async (tx) => {
        await tx.transaction(async (inner) => {
          await inner.prepare("insert into t (v) values ('nested')").run();
          begun.resolve();
          await hold.promise;
        });
      });
      await begun.promise;
      await expect(db.close()).rejects.toMatchObject({ code: 'DB_TX_SCOPE' });
      hold.resolve();
      await expect(inFlight).rejects.toMatchObject({ code: 'DB_CLOSED' });
    });

    it('never waits longer than a second, however long the stall timeout is', async () => {
      const raw = openMemoryRaw();
      const db = createSqliteDatabase(raw, {
        logger: recordingLogger().logger,
        stallMs: 60_000,
      });
      const stuck = stuckTransaction(db);
      await stuck.begun;
      const startedAt = Date.now();
      await expect(db.close()).rejects.toMatchObject({ code: 'DB_TX_SCOPE' });
      const waitedMs = Date.now() - startedAt;
      // One second, not the three stall timeouts this would otherwise be.
      expect(waitedMs).toBeGreaterThanOrEqual(950);
      expect(waitedMs).toBeLessThan(4_000);
    });
  });

  it('notifies once when the connection is closed', async () => {
    const raw = openMemoryRaw();
    let closed = 0;
    const db = createSqliteDatabase(raw, {
      onClosed: () => {
        closed += 1;
      },
    });
    await db.close();
    await db.close();
    expect(closed).toBe(1);
  });
});

describe('SQLite adapter: sqliteRaw', () => {
  it('returns the raw connection of the root handle and of a transaction handle', async () => {
    const raw = openMemoryRaw();
    const db = createSqliteDatabase(raw);
    expect(sqliteRaw(db)).toBe(raw);
    await db.transaction(async (tx) => {
      expect(sqliteRaw(tx)).toBe(raw);
    });
  });

  it('refuses a handle that is not a SQLite adapter handle', () => {
    const postgres = { dialect: 'postgres' } as Database;
    expect(() => sqliteRaw(postgres)).toThrow(/postgres/);
    expect(() => sqliteRaw({} as Database)).toThrow(/unknown dialect/);
  });
});

describe('SQLite provider', () => {
  const masterKey = generateMasterKey();
  const homes: string[] = [];
  const providers: Array<ReturnType<typeof createSqliteProvider>> = [];

  afterEach(async () => {
    for (const provider of providers.splice(0)) await provider.close();
    for (const home of homes.splice(0)) await rm(home, { recursive: true, force: true });
  });

  async function newHome(prefix: string): Promise<AppPaths> {
    const home = await mkdtemp(path.join(tmpdir(), prefix));
    homes.push(home);
    return resolvePaths(home);
  }

  function newProvider(options: SqliteProviderOptions): ReturnType<typeof createSqliteProvider> {
    const provider = createSqliteProvider(options);
    providers.push(provider);
    return provider;
  }

  /** `type, name, tbl_name, sql` of every object in the database, in a stable order. */
  function schemaOf(raw: SqliteDatabase): unknown[] {
    return raw
      .prepare(
        'select type, name, tbl_name, sql from sqlite_master order by type, name, tbl_name, sql',
      )
      .all();
  }

  it('reports file-level backup support', async () => {
    const paths = await newHome('kepcup-provider-backup-');
    const provider = newProvider({ paths, masterKey });
    expect(provider.supportsFileBackup).toBe(true);
  });

  it('opens main.db exactly like openDatabase + runMigrations did', async () => {
    const legacyHome = await newHome('kepcup-provider-legacy-');
    const legacy = openDatabase({
      path: legacyHome.mainDbPath,
      key: deriveKey(masterKey, KEY_INFO.mainDb),
    });
    runMigrations(legacy, migrationsUrl('main'));

    const paths = await newHome('kepcup-provider-main-');
    const provider = newProvider({ paths, masterKey });
    const main = await provider.openMain();
    expect(main.dialect).toBe('sqlite');
    const raw = sqliteRaw(main);
    expect(readUserVersion(raw)).toBe(migrationTargetVersion(migrationsUrl('main')));
    expect(schemaOf(raw)).toEqual(schemaOf(legacy));
    closeDatabase(legacy);
  });

  it('opens runs.db exactly like openDatabase + runMigrations did', async () => {
    const legacyHome = await newHome('kepcup-provider-legacy-');
    const legacy = openDatabase({
      path: legacyHome.runsDbPath,
      key: deriveKey(masterKey, KEY_INFO.runsDb),
    });
    runMigrations(legacy, migrationsUrl('runs'));

    const paths = await newHome('kepcup-provider-runs-');
    const provider = newProvider({ paths, masterKey });
    const runs = await provider.openRuns();
    const raw = sqliteRaw(runs);
    expect(readUserVersion(raw)).toBe(migrationTargetVersion(migrationsUrl('runs')));
    expect(schemaOf(raw)).toEqual(schemaOf(legacy));
    closeDatabase(legacy);
  });

  it("opens a Bot's memory.db under bots/<id>/, migrated like MemoryDbManager does", async () => {
    const botId = 'bot_01J9ZMEMORY';
    const legacyHome = await newHome('kepcup-provider-legacy-');
    const legacyPath = botMemoryDbPath(legacyHome, botId);
    mkdirSync(path.dirname(legacyPath), { recursive: true });
    const legacy = openDatabase({
      path: legacyPath,
      key: deriveKey(masterKey, memoryDbKeyInfo(botId)),
    });
    runMigrations(legacy, memoryMigrationsUrl());

    const paths = await newHome('kepcup-provider-memory-');
    const provider = newProvider({ paths, masterKey });
    const memory = await provider.openMemory(botId);
    expect(existsSync(botMemoryDbPath(paths, botId))).toBe(true);
    const raw = sqliteRaw(memory);
    expect(readUserVersion(raw)).toBe(readUserVersion(legacy));
    expect(schemaOf(raw)).toEqual(schemaOf(legacy));
    const count = await memory.prepare('select count(*) as n from memory_items').get<{
      n: number;
    }>();
    expect(count).toEqual({ n: 0 });
    closeDatabase(legacy);
  });

  it('opens a project wiki.db under projects/<id>/ with wiki_fts at user_version 1', async () => {
    const projectId = 'conv_01J9ZPROJECT';
    const paths = await newHome('kepcup-provider-wiki-');
    const provider = newProvider({ paths, masterKey });
    const wiki = await provider.openWiki(projectId);
    expect(existsSync(projectWikiDbPath(paths, projectId))).toBe(true);
    const raw = sqliteRaw(wiki);
    expect(readUserVersion(raw)).toBe(1);
    expect(
      raw.prepare("select name, sql from sqlite_master where name = 'wiki_fts'").all(),
    ).toEqual([{ name: 'wiki_fts', sql: expect.stringContaining('fts5') }]);
    await wiki
      .prepare(
        "insert into wiki_fts (segmented_text, page_path, title) values ('hello world', 'pages/a.md', 'A')",
      )
      .run();
    const hits = await wiki
      .prepare("select page_path from wiki_fts where wiki_fts match 'hello'")
      .all();
    expect(hits).toEqual([{ page_path: 'pages/a.md' }]);
  });

  it('opens every database with the key the old derivation produces', async () => {
    const botId = 'bot_01J9ZKEYS';
    const projectId = 'conv_01J9ZKEYS';
    const paths = await newHome('kepcup-provider-keys-');
    const provider = newProvider({ paths, masterKey });
    const main = await provider.openMain();
    await main
      .prepare(
        "insert into settings (key, value_json, updated_at) values ('p1a-marker', '{\"ok\":true}', 0)",
      )
      .run();
    const runs = await provider.openRuns();
    const memory = await provider.openMemory(botId);
    const wiki = await provider.openWiki(projectId);
    await wiki
      .prepare(
        "insert into wiki_fts (segmented_text, page_path, title) values ('abc', 'p.md', 'T')",
      )
      .run();
    const raws = [main, runs, memory, wiki].map((handle) => sqliteRaw(handle));
    await provider.close();
    expect(raws.map((raw) => raw.open)).toEqual([false, false, false, false]);

    const reopened = [
      openDatabase({ path: paths.mainDbPath, key: deriveKey(masterKey, KEY_INFO.mainDb) }),
      openDatabase({ path: paths.runsDbPath, key: deriveKey(masterKey, KEY_INFO.runsDb) }),
      openDatabase({
        path: botMemoryDbPath(paths, botId),
        key: deriveKey(masterKey, memoryDbKeyInfo(botId)),
      }),
      openDatabase({
        path: projectWikiDbPath(paths, projectId),
        key: deriveKey(masterKey, wikiDbKeyInfo(projectId)),
      }),
    ];
    try {
      expect(
        reopened[0]?.prepare("select value_json from settings where key = 'p1a-marker'").get(),
      ).toEqual({ value_json: '{"ok":true}' });
      expect(readUserVersion(reopened[1]!)).toBe(migrationTargetVersion(migrationsUrl('runs')));
      expect(readUserVersion(reopened[2]!)).toBeGreaterThan(0);
      expect(reopened[3]?.prepare('select count(*) as n from wiki_fts').get()).toEqual({ n: 1 });
    } finally {
      for (const raw of reopened) closeDatabase(raw);
    }
  });

  it('closes every handle once and opens again on the same home after a close', async () => {
    const paths = await newHome('kepcup-provider-reopen-');
    const provider = newProvider({ paths, masterKey });
    const main = await provider.openMain();
    const memory = await provider.openMemory('bot_01J9ZCLOSEALL');
    await main
      .prepare("insert into settings (key, value_json, updated_at) values ('survives', '1', 0)")
      .run();
    await provider.close();
    expect(sqliteRaw(main).open).toBe(false);
    expect(sqliteRaw(memory).open).toBe(false);
    expect(() => memory.prepare('select 1')).toThrow(/closed/);
    // Already closed: resolves at once.
    await provider.close();

    const again = await provider.openMain();
    const stored = await again
      .prepare("select value_json from settings where key = 'survives'")
      .get();
    expect(stored).toEqual({ value_json: '1' });
  });

  it('closes the other handles when one waits for a transaction that never ends, and fails with that one', async () => {
    // Three stall timeouts: 60 ms.
    process.env.KEPCUP_DB_TX_STALL_MS = '20';
    const recorded = recordingCoreLogger();
    const paths = await newHome('kepcup-provider-stuck-');
    const provider = newProvider({ paths, masterKey, logger: recorded.logger });
    const main = await provider.openMain();
    const runs = await provider.openRuns();
    const memory = await provider.openMemory('bot_01J9ZSTUCK');
    const begun = deferred();
    void memory.transaction(async (tx) => {
      await tx.prepare('select 1 as one').get();
      begun.resolve();
      await never;
    });
    await begun.promise;
    await expect(provider.close()).rejects.toMatchObject({ code: 'DB_TX_SCOPE' });
    // The first failure is reported, and every handle is closed all the same.
    expect(sqliteRaw(main).open).toBe(false);
    expect(sqliteRaw(runs).open).toBe(false);
    expect(sqliteRaw(memory).open).toBe(false);
    expect(recorded.errors.map((error) => error.message)).toEqual([
      'sqlite: close() gave up waiting for the transaction in flight; the connection was closed under it and the transaction is rolled back',
    ]);
    expect(recorded.warns.map((warn) => warn.message)).toEqual([
      'closing a database handle failed',
    ]);

    // Usable again, as after any close.
    const again = await provider.openMain();
    expect(await again.prepare('select 1 as one').get()).toEqual({ one: 1 });
    await provider.close();
  });
});

describe('SQLite provider: pre-migration backup and restore (P13 任务 5)', () => {
  const homes: string[] = [];
  const providers: Array<ReturnType<typeof createSqliteProvider>> = [];

  afterEach(async () => {
    for (const provider of providers.splice(0)) await provider.close();
    for (const home of homes.splice(0)) await rm(home, { recursive: true, force: true });
  });

  /** Real migration files plus a broken next-version file (duplicate CREATE TABLE). */
  function brokenMigrationsDir(home: string, kind: 'main' | 'runs' | 'memory'): string {
    const sourceDir = kind === 'memory' ? memoryMigrationsUrl() : migrationsUrl(kind);
    const dir = path.join(home, `migrations-bad-${kind}`);
    mkdirSync(dir, { recursive: true });
    const names = readdirSync(sourceDir).filter((name) => /^\d{4}_.*\.sql$/.test(name));
    for (const name of names) copyFileSync(path.join(sourceDir, name), path.join(dir, name));
    const next = String(Math.max(...names.map((name) => Number(name.slice(0, 4)))) + 1).padStart(
      4,
      '0',
    );
    const tableFile = names.find((name) =>
      /CREATE TABLE/i.test(readFileSync(path.join(sourceDir, name), 'utf8')),
    )!;
    copyFileSync(path.join(sourceDir, tableFile), path.join(dir, `${next}_p13_bad.sql`));
    return dir;
  }

  /** Brings a fresh home to the current schema, with the data of a "previous version" in it. */
  async function upgradedHome(): Promise<{
    paths: AppPaths;
    masterKey: Buffer;
    version: number;
  }> {
    const home = await mkdtemp(path.join(tmpdir(), 'kepcup-provider-p13-'));
    homes.push(home);
    const paths = resolvePaths(home);
    const masterKey = generateMasterKey();
    const provider = createSqliteProvider({ paths, masterKey });
    try {
      const main = await provider.openMain();
      await main
        .prepare(
          "insert into settings (key, value_json, updated_at) values ('p13-marker', '{\"launchAtLogin\":false}', 0)",
        )
        .run();
      return { paths, masterKey, version: readUserVersion(sqliteRaw(main)) };
    } finally {
      await provider.close();
    }
  }

  it('restores the backup and surfaces the very same reason when a migration fails', async () => {
    const { paths, masterKey, version } = await upgradedHome();
    const recorded = recordingCoreLogger();
    const provider = createSqliteProvider({
      paths,
      masterKey,
      migrationsDirs: { main: brokenMigrationsDir(paths.home, 'main') },
      logger: recorded.logger,
      nowMs: () => 1_700_000_000_000,
    });
    providers.push(provider);
    const caught = await provider.openMain().catch((thrown: unknown) => thrown);
    const backupName = `main.db.v${version}.1700000000000.bak`;
    expect(caught).toBeInstanceOf(AppError);
    expect(caught).toMatchObject({
      code: 'MIGRATION_FAILED',
      message: `数据迁移失败，已恢复升级前的 main.db 备份（${backupName}），应用未改动你的数据`,
      details: { reason: expect.stringContaining('_p13_bad.sql failed') },
    });
    expect(listBackups(paths.backupsDir, 'main.db')).toEqual([backupName]);
    expect(recorded.infos.map((call) => call.message)).toContain('pre-migration backup created');
    expect(recorded.warns.map((call) => call.message)).toContain(
      'database restored from pre-migration backup',
    );

    // The restored database is at its old version and still holds the user's data.
    const restored = openDatabase({
      path: paths.mainDbPath,
      key: deriveKey(masterKey, KEY_INFO.mainDb),
    });
    try {
      expect(readUserVersion(restored)).toBe(version);
      expect(
        restored.prepare("select value_json from settings where key = 'p13-marker'").get(),
      ).toEqual({ value_json: '{"launchAtLogin":false}' });
    } finally {
      closeDatabase(restored);
    }
  });

  it('says so when the automatic restore fails too (BR-P13-007)', async () => {
    const { paths, masterKey, version } = await upgradedHome();
    const recorded = recordingCoreLogger();
    const provider = createSqliteProvider({
      paths,
      masterKey,
      migrationsDirs: { main: brokenMigrationsDir(paths.home, 'main') },
      logger: recorded.logger,
      nowMs: () => 1_700_000_000_000,
      restoreBackup: () => {
        throw new Error('EACCES: backup file unreadable');
      },
    });
    providers.push(provider);
    const caught = await provider.openMain().catch((thrown: unknown) => thrown);
    expect(caught).toMatchObject({
      code: 'MIGRATION_FAILED',
      message: `数据迁移失败，且自动恢复升级前的备份未成功。请勿改动或删除数据目录（${paths.home}），可从 backups/main.db.v${version}.1700000000000.bak 手动恢复`,
    });
    expect(recorded.errors.map((call) => call.message)).toContain(
      'restoring the pre-migration backup failed',
    );
  });

  it('refuses a database written by a newer build without migrating or backing up', async () => {
    const { paths, masterKey, version } = await upgradedHome();
    const bumped = openDatabase({
      path: paths.mainDbPath,
      key: deriveKey(masterKey, KEY_INFO.mainDb),
    });
    bumped.pragma(`user_version = ${version + 1}`);
    closeDatabase(bumped);

    const provider = createSqliteProvider({ paths, masterKey });
    providers.push(provider);
    const caught = await provider.openMain().catch((thrown: unknown) => thrown);
    expect(caught).toMatchObject({
      code: 'DB_FROM_NEWER_VERSION',
      details: { currentVersion: version + 1, targetVersion: version },
    });
    expect(listBackups(paths.backupsDir, 'main.db')).toEqual([]);
  });

  it('takes no backup for a database that needs no migration', async () => {
    const home = await mkdtemp(path.join(tmpdir(), 'kepcup-provider-fresh-'));
    homes.push(home);
    const paths = resolvePaths(home);
    const recorded = recordingCoreLogger();
    const provider = createSqliteProvider({
      paths,
      masterKey: generateMasterKey(),
      logger: recorded.logger,
      nowMs: () => 1_700_000_000_000,
    });
    providers.push(provider);
    await (await provider.openMain()).close();
    await (await provider.openMain()).close();
    expect(listBackups(paths.backupsDir, 'main.db')).toEqual([]);
    const messages = recorded.infos.map((call) => call.message);
    expect(messages.filter((message) => message === 'migration applied')).toHaveLength(
      migrationTargetVersion(migrationsUrl('main')),
    );
    expect(messages).not.toContain('pre-migration backup created');
  });

  it('closes the main database too when the runs database cannot migrate', async () => {
    const home = await mkdtemp(path.join(tmpdir(), 'kepcup-provider-runs-fail-'));
    homes.push(home);
    const recorded = recordingCoreLogger();
    const provider = createSqliteProvider({
      paths: resolvePaths(home),
      masterKey: generateMasterKey(),
      migrationsDirs: { runs: brokenMigrationsDir(home, 'runs') },
      logger: recorded.logger,
    });
    providers.push(provider);
    const main = await provider.openMain();
    const caught = await provider.openRuns().catch((thrown: unknown) => thrown);
    expect(caught).toMatchObject({
      code: 'MIGRATION_FAILED',
      message: expect.stringContaining('_p13_bad.sql failed'),
    });
    // The boot fails here; what was opened before is released by close().
    expect(sqliteRaw(main).open).toBe(true);
    await provider.close();
    expect(sqliteRaw(main).open).toBe(false);
  });

  it('closes a memory database that cannot migrate and leaves it fit to migrate', async () => {
    const botId = 'bot_01J9ZBROKEN';
    const home = await mkdtemp(path.join(tmpdir(), 'kepcup-provider-memory-fail-'));
    homes.push(home);
    const paths = resolvePaths(home);
    const masterKey = generateMasterKey();
    const provider = createSqliteProvider({
      paths,
      masterKey,
      migrationsDirs: { memory: brokenMigrationsDir(home, 'memory') },
    });
    providers.push(provider);
    const caught = await provider.openMemory(botId).catch((thrown: unknown) => thrown);
    expect(caught).toMatchObject({
      code: 'MIGRATION_FAILED',
      message: expect.stringContaining('_p13_bad.sql failed'),
    });
    // Nothing was kept from the failed opening.
    await provider.close();
    const reopened = openDatabase({
      path: botMemoryDbPath(paths, botId),
      key: deriveKey(masterKey, memoryDbKeyInfo(botId)),
    });
    try {
      // The migrations before the broken one were applied and committed.
      expect(readUserVersion(reopened)).toBe(migrationTargetVersion(memoryMigrationsUrl()));
    } finally {
      closeDatabase(reopened);
    }
  });
});

describe('createCoreServices: database assembly', () => {
  const cores: CoreHarness[] = [];
  const homes: string[] = [];

  afterEach(async () => {
    for (const core of cores.splice(0)) await core.close();
    for (const home of homes.splice(0)) await rm(home, { recursive: true, force: true });
  });

  async function newHome(): Promise<string> {
    const home = await mkdtemp(path.join(tmpdir(), 'kepcup-db-assembly-'));
    homes.push(home);
    return home;
  }

  async function start(options: {
    home: string;
    keystore: ReturnType<typeof createMemoryKeystore>;
    database?: DatabaseProvider;
  }): Promise<CoreHarness> {
    const core = await createCore({
      home: options.home,
      keystore: options.keystore,
      env: { NODE_ENV: 'test', KEPCUP_KEYSTORE: 'memory' },
      ...(options.database !== undefined ? { database: options.database } : {}),
    });
    cores.push(core);
    return core;
  }

  async function dismiss(core: CoreHarness): Promise<void> {
    await core.close();
    cores.splice(cores.indexOf(core), 1);
  }

  it('exposes the provider behind the handles and closes through it', async () => {
    const core = await start({ home: await newHome(), keystore: createMemoryKeystore() });
    const { services } = core;
    expect(services.status).toBe('ready');
    expect(services.dbProvider).not.toBeNull();
    // services.mainDb / runsDb are the async handles; the test peers at the
    // raw SQLite connections behind them.
    const mainRaw = rawMain(services);
    const runsRaw = rawRuns(services);
    expect(mainRaw.open).toBe(true);
    expect(runsRaw.open).toBe(true);
    expect(mainRaw.prepare('select 1 as one').get()).toEqual({ one: 1 });

    await dismiss(core);
    expect(mainRaw.open).toBe(false);
    expect(runsRaw.open).toBe(false);
    expect(services.mainDb).toBeNull();
    expect(services.runsDb).toBeNull();
    expect(services.dbProvider).toBeNull();
  });

  it('has no provider while locked', async () => {
    const home = await newHome();
    const keystore = createMemoryKeystore();
    await dismiss(await start({ home, keystore }));
    keystore.deleteSecret();

    const locked = await start({ home, keystore });
    expect(locked.services.status).toBe('locked');
    expect(locked.services.dbProvider).toBeNull();
    expect(locked.services.mainDb).toBeNull();
  });

  it('uses an injected provider for the main and runs databases', async () => {
    const home = await newHome();
    const keystore = createMemoryKeystore();
    await dismiss(await start({ home, keystore }));

    const inner = createSqliteProvider({
      paths: resolvePaths(home),
      masterKey: Buffer.from(keystore.getSecret()!, 'base64'),
    });
    const calls: string[] = [];
    const injected: DatabaseProvider = {
      openMain: async () => {
        calls.push('openMain');
        return inner.openMain();
      },
      openRuns: async () => {
        calls.push('openRuns');
        return inner.openRuns();
      },
      openMemory: async (botId) => {
        calls.push(`openMemory:${botId}`);
        return inner.openMemory(botId);
      },
      openWiki: async (projectId) => {
        calls.push(`openWiki:${projectId}`);
        return inner.openWiki(projectId);
      },
      close: async () => {
        calls.push('close');
        await inner.close();
      },
    };
    const core = await start({ home, keystore, database: injected });
    expect(core.services.status).toBe('ready');
    expect(core.services.dbProvider).toBe(injected);
    expect(calls).toEqual(['openMain', 'openRuns']);
    await dismiss(core);
    expect(calls).toEqual(['openMain', 'openRuns', 'close']);
  });

  it('releases what was opened when the boot fails in between', async () => {
    const home = await newHome();
    const keystore = createMemoryKeystore();
    await dismiss(await start({ home, keystore }));

    const inner = createSqliteProvider({
      paths: resolvePaths(home),
      masterKey: Buffer.from(keystore.getSecret()!, 'base64'),
    });
    let opened: Database | undefined;
    const failing: DatabaseProvider = {
      openMain: async () => {
        opened = await inner.openMain();
        return opened;
      },
      openRuns: async () => {
        throw new Error('runs database unavailable');
      },
      openMemory: async () => {
        throw new Error('not reached');
      },
      openWiki: async () => {
        throw new Error('not reached');
      },
      close: () => inner.close(),
    };
    const core = await start({ home, keystore, database: failing });
    expect(core.services.status).toBe('error');
    expect(core.services.statusReason).toContain('runs database unavailable');
    expect(core.services.dbProvider).toBe(failing);
    expect(sqliteRaw(opened!).open).toBe(true);

    await dismiss(core);
    expect(sqliteRaw(opened!).open).toBe(false);
    expect(core.services.dbProvider).toBeNull();
  });
});
