/**
 * IO orchestration for `schema:parity`: replays the frozen migrations into a
 * throwaway database, introspects it and diffs it against `@kepcup/schema`'s
 * expected snapshot. The comparator itself lives in `parity.ts` (type-only
 * imports, no drivers); this file is the driver-side seam.
 *
 * The SQLite runner mirrors `packages/core/src/infra/migrate.ts`:
 * contiguous `NNNN_name.sql`, one transaction per file, `user_version`, and
 * the `-- kepcup:foreign-keys=off` directive toggled outside the transaction
 * with a `foreign_key_check` before commit. The PostgreSQL runner mirrors
 * `apps/team-server/postgres-adapter/src/migrate.ts`: a `schema_migrations`
 * table inside the throwaway schema, one transaction per file.
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describeExpected, diffSchemas, inspectSqlite } from './parity.ts';

export const MIGRATION_FILE_PATTERN = /^(\d{4})_[a-z0-9_]+\.sql$/;
export const FK_OFF_DIRECTIVE = '-- kepcup:foreign-keys=off';

/** `NNNN_name.sql` files, contiguous from 1, sorted by version. */
export function readMigrationFiles(dir) {
  const files = readdirSync(dir)
    .map((name) => {
      const match = MIGRATION_FILE_PATTERN.exec(name);
      return match === null ? null : { file: name, version: Number(match[1]) };
    })
    .filter((entry) => entry !== null)
    .sort((a, b) => a.version - b.version || a.file.localeCompare(b.file));
  files.forEach((file, index) => {
    if (file.version !== index + 1) {
      throw new Error(`migration versions must be contiguous from 1; gap at ${file.file}`);
    }
  });
  return files;
}

function isFkOff(sql) {
  return (sql.split('\n', 1)[0] ?? '').trim() === FK_OFF_DIRECTIVE;
}

/**
 * Applies one SQLite store's migrations to an open better-sqlite3-like
 * database and returns the applied versions.
 */
export function runSqliteMigrations(db, dir) {
  const files = readMigrationFiles(dir);
  db.pragma('foreign_keys = ON');
  const currentVersion = db.pragma('user_version', { simple: true });
  if (files.length === 0) {
    if (currentVersion > 0) {
      throw new Error(
        `migration directory ${dir} is empty but the database is at user_version ${currentVersion}`,
      );
    }
    return [];
  }
  const targetVersion = files[files.length - 1].version;
  if (currentVersion > targetVersion) {
    throw new Error(
      `database user_version ${currentVersion} is newer than the newest migration ${targetVersion}`,
    );
  }
  const applied = [];
  for (const file of files) {
    if (file.version <= currentVersion) continue;
    const sql = readFileSync(path.join(dir, file.file), 'utf8');
    const stamp = () => db.pragma(`user_version = ${file.version}`);
    if (isFkOff(sql)) {
      db.pragma('foreign_keys = OFF');
      try {
        const run = db.transaction(() => {
          db.exec(sql);
          const violations = db.pragma('foreign_key_check');
          if (violations.length > 0) {
            throw new Error(`foreign_key_check failed: ${JSON.stringify(violations.slice(0, 5))}`);
          }
          stamp();
        });
        run.immediate();
      } finally {
        db.pragma('foreign_keys = ON');
      }
    } else {
      const run = db.transaction(() => {
        db.exec(sql);
        stamp();
      });
      run.immediate();
    }
    applied.push(file.version);
  }
  return applied;
}

/**
 * Builds one SQLite store from `migrationsDir` and compares it with the model.
 * `Database` is the better-sqlite3 constructor (injected by the caller).
 */
export function checkSqliteStore({ store, schema, migrationsDir, Database, workDir }) {
  const file = path.join(workDir, `parity-${store}.db`);
  const db = new Database(file);
  try {
    runSqliteMigrations(db, migrationsDir);
    const actual = inspectSqlite(db);
    const expected = describeExpected(schema, 'sqlite');
    return {
      store,
      baseline: actual.counts,
      model: expected.counts,
      problems: diffSchemas(actual, expected, { label: store }),
    };
  } finally {
    db.close();
  }
}

/** Builds the project wiki SQLite store from its runtime DDL and compares. */
export function checkWikiStore({ schema, ddl, Database, workDir }) {
  const file = path.join(workDir, 'parity-wiki.db');
  const db = new Database(file);
  try {
    db.exec(ddl);
    db.pragma('user_version = 1');
    const actual = inspectSqlite(db);
    const expected = describeExpected(schema, 'sqlite');
    return {
      store: 'wiki',
      baseline: actual.counts,
      model: expected.counts,
      problems: diffSchemas(actual, expected, { label: 'wiki' }),
    };
  } finally {
    db.close();
  }
}

function quotePgIdentifier(name) {
  return `"${name.replaceAll('"', '""')}"`;
}

/**
 * Drops a throwaway schema. A broken connection makes both the operation and
 * the cleanup fail; the operation error is the useful one, so cleanup errors
 * are returned instead of thrown and the caller decides.
 */
async function dropPostgresSchema(client, schemaName) {
  try {
    await client.query(`drop schema if exists ${quotePgIdentifier(schemaName)} cascade`);
    return null;
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
}

function recalculateCounts(snapshot) {
  snapshot.counts = {
    tables: snapshot.tables.size,
    indexes: snapshot.indexes.size,
    triggers: snapshot.triggers.size,
    fts: snapshot.fts.size,
  };
}

/** Removes migration bookkeeping from a snapshot (it is not part of the model). */
function stripInternalTables(snapshot, names) {
  let changed = false;
  for (const name of names) changed = snapshot.tables.delete(name) || changed;
  const internal = new Set(names);
  const constraints = snapshot.constraints.filter(
    (entry) => !internal.has(entry.slice(0, entry.indexOf('|'))),
  );
  if (constraints.length !== snapshot.constraints.length) {
    snapshot.constraints = constraints;
    changed = true;
  }
  if (changed) recalculateCounts(snapshot);
  return snapshot;
}

const CREATE_MIGRATIONS_TABLE = `create table if not exists schema_migrations (
  version bigint primary key,
  name text not null,
  applied_at bigint not null
)`;

/**
 * Runs `operation` with `schemaName` as the first `search_path` entry and drops
 * the schema afterwards, whether the operation succeeds or fails. The cleanup
 * error never hides an operation error (it is appended to its message).
 */
async function inPostgresSchema(client, schemaName, operation) {
  await client.query(`create schema ${quotePgIdentifier(schemaName)}`);
  let result;
  let failure = null;
  try {
    result = await operation();
  } catch (error) {
    failure = error;
  }
  const cleanupError = await dropPostgresSchema(client, schemaName);
  if (failure !== null) {
    if (cleanupError !== null && failure instanceof Error) {
      failure.message = `${failure.message} (dropping ${schemaName} failed: ${cleanupError.message})`;
    }
    throw failure;
  }
  if (cleanupError !== null) throw cleanupError;
  return result;
}

/**
 * Replays one PostgreSQL store into `schemaName` and returns a snapshot.
 * `client` is a connected `pg`-like client (`query(text)`); `inspect` is the
 * parity introspector (injected so this file stays driver-free).
 */
export async function applyPostgresMigrations({ client, schemaName, migrationsDir, inspect }) {
  return inPostgresSchema(client, schemaName, async () => {
    await client.query(`set search_path to ${quotePgIdentifier(schemaName)}, public`);
    await client.query(CREATE_MIGRATIONS_TABLE);
    const files = readMigrationFiles(migrationsDir);
    for (const file of files) {
      const sql = readFileSync(path.join(migrationsDir, file.file), 'utf8');
      await client.query('begin');
      try {
        await client.query(sql);
        await client.query(
          'insert into schema_migrations (version, name, applied_at) values ($1, $2, $3)',
          [file.version, file.file, Date.now()],
        );
        await client.query('commit');
      } catch (error) {
        try {
          await client.query('rollback');
        } catch {
          // A broken connection cannot roll back; the transaction dies with it
          // and the original error is the actionable one.
        }
        throw error;
      }
    }
    const query = async (text, params) => (await client.query(text, params)).rows;
    const snapshot = await inspect(query, { schema: schemaName });
    return stripInternalTables(snapshot, ['schema_migrations']);
  });
}

/** Replays the model's emitted PostgreSQL DDL into `schemaName` and introspects it. */
export async function applyPostgresModel({ client, schemaName, modelSql, inspect }) {
  return inPostgresSchema(client, schemaName, async () => {
    await client.query(`set search_path to ${quotePgIdentifier(schemaName)}, public`);
    await client.query(modelSql);
    const query = async (text, params) => (await client.query(text, params)).rows;
    const snapshot = await inspect(query, { schema: schemaName });
    return stripInternalTables(snapshot, ['schema_migrations']);
  });
}

/** Compares two PostgreSQL snapshots built by the helpers above. */
export function comparePostgresSnapshots(store, baseline, model) {
  return {
    store,
    baseline: baseline.counts,
    model: model.counts,
    problems: diffSchemas(baseline, model, { label: store }),
  };
}
