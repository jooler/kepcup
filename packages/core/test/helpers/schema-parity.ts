/**
 * Thin adapter between the core tests and the shared comparator
 * (`packages/schema/scripts/lib/parity.ts`, Plan A S3).
 *
 * The comparator itself is dialect- and driver-agnostic: it builds an expected
 * snapshot from a `SchemaDef` and an actual snapshot through injected
 * introspection. This file only wires the core-side drivers:
 *
 * - SQLite: replay the frozen `packages/core/migrations/{main,runs,memory}`
 *   files into one database, introspect it, and compare with
 *   `describeExpected(CORE_SCHEMA[store], 'sqlite')`.
 * - PostgreSQL: apply
 *   `apps/team-server/postgres-adapter/migrations/{main,runs,memory}` into one
 *   throwaway schema and `createSchemaSql(..., 'postgres')` into another, then
 *   compare two introspected snapshots. PostgreSQL rewrites CHECK constraints
 *   and defaults, so the model side is replayed through the emitter as well;
 *   this also proves the emitter against the frozen baseline.
 *
 * The allowed differences are the ones in `packages/schema/README.md`
 * ("parity 等价规则"): column order, explicit `IF NOT EXISTS`, `rowid`
 * position, and `NOT NULL` implied by a primary key.
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3-multiple-ciphers';
import { createSchemaSql } from '@kepcup/schema';
import {
  createPsqlExecutor,
  pgSchemaDsn,
  testPgDsn,
  withPgSchema,
  type PgExecutor,
} from '@kepcup/testkit';
import {
  canonicalSql,
  describeExpected,
  diffSchemas,
  inspectPostgres,
  inspectSqlite,
  type SchemaSnapshot,
  type StoreCounts,
} from '../../../schema/scripts/lib/parity.js';
import { CORE_SCHEMA } from '../../schema/model.js';
import { WIKI_FTS_DDL } from '../../src/data/sqlite-schema.js';
import { runMigrations } from '../../src/infra/migrate.js';

type SqliteDb = InstanceType<typeof Database>;

/** Logical stores that exist on both sides. */
export type ParityStore = 'main' | 'runs' | 'memory';

export const PARITY_STORES: readonly ParityStore[] = ['main', 'runs', 'memory'];

export type { StoreCounts };

export interface SqliteParityReport {
  store: ParityStore;
  baseline: StoreCounts;
  model: StoreCounts;
  problems: string[];
}

export interface PgParityReport {
  store: ParityStore;
  baseline: StoreCounts;
  model: StoreCounts;
  problems: string[];
}

const CORE_PACKAGE_DIR = fileURLToPath(new URL('../../', import.meta.url));
const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const SQLITE_MIGRATIONS_DIR = path.join(CORE_PACKAGE_DIR, 'migrations');
const PG_MIGRATIONS_DIR = path.join(REPO_ROOT, 'apps/team-server/postgres-adapter/migrations');

export { canonicalSql };

// ---------------------------------------------------------------------------
// SQLite
// ---------------------------------------------------------------------------

/**
 * Applies the frozen core migrations for one store into `file`, mirroring
 * `runMigrations`' own preconditions (contiguous `NNNN_name.sql`, foreign keys
 * on, the `-- kepcup:foreign-keys=off` directive).
 */
export function createMigratedSqlite(store: ParityStore, file: string): SqliteDb {
  const db = new Database(file);
  db.pragma('foreign_keys = ON');
  runMigrations(db, path.join(SQLITE_MIGRATIONS_DIR, store));
  return db;
}

/** Creates a database from the model's SQLite DDL for one store. */
export function createModelSqlite(store: ParityStore, file: string): SqliteDb {
  const db = new Database(file);
  db.exec(createSchemaSql(CORE_SCHEMA[store], 'sqlite'));
  return db;
}

/** Creates the project wiki database (SQLite only) from `WIKI_FTS_DDL`. */
export function createMigratedWikiSqlite(file: string): SqliteDb {
  const db = new Database(file);
  db.exec(WIKI_FTS_DDL);
  db.pragma('user_version = 1');
  return db;
}

/** Creates the project wiki database from the model's wiki store. */
export function createModelWikiSqlite(file: string): SqliteDb {
  const db = new Database(file);
  db.exec(createSchemaSql(CORE_SCHEMA.wiki, 'sqlite'));
  db.pragma('user_version = 1');
  return db;
}

/**
 * Compares two SQLite DDL scripts in throwaway in-memory databases. Exposed so
 * the comparator itself can be tested with deliberately different schemas
 * (AUTOINCREMENT, generated columns, CHECK, ...), not only with the real
 * baselines.
 */
export function compareSqliteDdl(baselineSql: string, modelSql: string): string[] {
  const baselineDb = new Database(':memory:');
  const modelDb = new Database(':memory:');
  try {
    baselineDb.exec(baselineSql);
    modelDb.exec(modelSql);
    return diffSchemas(inspectSqlite(baselineDb), inspectSqlite(modelDb), {
      label: 'comparator',
    });
  } finally {
    baselineDb.close();
    modelDb.close();
  }
}

/**
 * Builds and compares one store. Throws when the migrations themselves fail
 * (that is a broken baseline, not a parity difference).
 */
export function checkSqliteSchema(store: ParityStore, workDir: string): SqliteParityReport {
  const baselineDb = createMigratedSqlite(store, path.join(workDir, `baseline-${store}.db`));
  try {
    const baseline = inspectSqlite(baselineDb);
    const model = describeExpected(CORE_SCHEMA[store], 'sqlite');
    return {
      store,
      baseline: baseline.counts,
      model: model.counts,
      problems: diffSchemas(baseline, model, { label: store }),
    };
  } finally {
    baselineDb.close();
  }
}

/** Builds and compares the project wiki store (one FTS5 table). */
export function checkWikiStore(workDir: string): {
  baseline: StoreCounts;
  model: StoreCounts;
  problems: string[];
} {
  const baselineDb = createMigratedWikiSqlite(path.join(workDir, 'baseline-wiki.db'));
  try {
    const baseline = inspectSqlite(baselineDb);
    const model = describeExpected(CORE_SCHEMA.wiki, 'sqlite');
    return {
      baseline: baseline.counts,
      model: model.counts,
      problems: diffSchemas(baseline, model, { label: 'wiki' }),
    };
  } finally {
    baselineDb.close();
  }
}

// ---------------------------------------------------------------------------
// PostgreSQL
// ---------------------------------------------------------------------------

/**
 * Applies the PostgreSQL baseline migrations and the model DDL into two
 * throwaway schema sets and compares them. Returns `null` when the
 * closed-source postgres-adapter checkout is not mounted (public checkout):
 * there is no baseline to compare against.
 */
export async function checkPostgresSchemas(): Promise<PgParityReport[] | null> {
  try {
    readdirSync(PG_MIGRATIONS_DIR);
  } catch {
    return null;
  }
  const exec = createPsqlExecutor(testPgDsn());
  const suffixes = [
    'base_main',
    'base_runs',
    'base_memory',
    'model_main',
    'model_runs',
    'model_memory',
  ];
  return withPgSchema(
    exec,
    async (scope) => {
      const reports: PgParityReport[] = [];
      for (const store of PARITY_STORES) {
        const baseSchema = `${scope.id}_base_${store}`;
        const modelSchema = `${scope.id}_model_${store}`;
        const baseExec = createPsqlExecutor(pgSchemaDsn(testPgDsn(), [baseSchema]));
        const modelExec = createPsqlExecutor(pgSchemaDsn(testPgDsn(), [modelSchema]));
        const dir = path.join(PG_MIGRATIONS_DIR, store);
        const migrations = readdirSync(dir)
          .filter((name) => /^\d{4}_[a-z0-9_]+\.sql$/.test(name))
          .sort();
        for (const name of migrations) {
          await baseExec.query(readFileSync(path.join(dir, name), 'utf8'));
        }
        await modelExec.query(createSchemaSql(CORE_SCHEMA[store], 'postgres'));
        const baseline = await inspectPostgres(toQuery(baseExec), { schema: baseSchema });
        const model = await inspectPostgres(toQuery(modelExec), { schema: modelSchema });
        reports.push({
          store,
          baseline: baseline.counts,
          model: model.counts,
          problems: diffSchemas(baseline, model, { label: store }),
        });
      }
      return reports;
    },
    { schemas: suffixes },
  );
}

/** Adapts a testkit executor to the parity module's `query` shape. */
function toQuery(exec: PgExecutor) {
  return async (sql: string): Promise<Array<Record<string, unknown>>> => {
    const result = await exec.query(sql);
    return result.rows as Array<Record<string, unknown>>;
  };
}

// Exported for tests that build snapshots directly without a database.
export type { SchemaSnapshot };
