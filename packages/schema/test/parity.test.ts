import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createSchemaSql, type SchemaDef } from '@kepcup/schema';
import {
  describeExpected,
  diffSchemas,
  inspectPostgres,
  inspectSqlite,
} from '../scripts/lib/parity.js';
import {
  applyPostgresMigrations,
  applyPostgresModel,
  checkSqliteStore,
} from '../scripts/lib/parity-run.mjs';
import { CORE_SCHEMA } from '../../core/schema/model.js';

/**
 * Comparator and CLI-path tests for Plan A S3.
 *
 * The expected side is derived from a `SchemaDef`; the actual side is a real
 * SQLite database built by the emitter. Mutations cover the S1 review's list
 * (deleted column, changed type, deleted CHECK, changed index, deleted FK,
 * removed AUTOINCREMENT, added generated column) so the comparator cannot
 * silently lose a check. The last block exercises the exact code path of
 * `schema:parity` against the real core baseline.
 */

interface SqliteLike {
  exec(sql: string): void;
  close(): void;
  prepare(sql: string): { all(...params: unknown[]): unknown[] };
}

const requireFromCore = createRequire(new URL('../../core/package.json', import.meta.url));
const Database = requireFromCore('better-sqlite3-multiple-ciphers') as new (
  file: string,
) => SqliteLike;

function buildDatabase(sql: string): SqliteLike {
  const db = new Database(':memory:');
  db.exec(sql);
  return db;
}

function snapshotOf(schema: SchemaDef) {
  const db = buildDatabase(createSchemaSql(schema, 'sqlite'));
  try {
    return inspectSqlite(db);
  } finally {
    db.close();
  }
}

const BASE_SCHEMA: SchemaDef = {
  tables: [
    {
      name: 'owners',
      columns: [
        { name: 'id', type: 'int', primaryKey: true, autoIncrement: true },
        { name: 'name', type: 'text', notNull: true, unique: true },
        {
          name: 'status',
          type: 'text',
          notNull: true,
          default: { kind: 'literal', value: 'active' },
          check: "status IN ('active', 'disabled')",
        },
      ],
      checks: [{ expression: 'length(name) > 0' }],
      indexes: [{ name: 'owners_status', columns: ['status'], where: "status = 'active'" }],
    },
    {
      name: 'widgets',
      columns: [
        { name: 'id', type: 'text', primaryKey: true },
        {
          name: 'owner_id',
          type: 'int',
          notNull: true,
          references: { table: 'owners', columns: ['id'], onDelete: 'cascade' },
        },
        { name: 'score', type: 'int', notNull: true, default: { kind: 'literal', value: 0 } },
        { name: 'name_lower', type: 'text', generated: { expression: 'lower(id)' } },
      ],
      unique: [['owner_id', 'score']],
      indexes: [{ name: 'widgets_owner', columns: ['owner_id'], unique: true, where: 'score > 0' }],
    },
  ],
};

function mutated(mutate: (schema: SchemaDef) => void): SchemaDef {
  const schema = structuredClone(BASE_SCHEMA);
  mutate(schema);
  return schema;
}

function diffs(actualSchema: SchemaDef): string[] {
  return diffSchemas(snapshotOf(BASE_SCHEMA), describeExpected(actualSchema, 'sqlite'), {
    label: 'fixture',
  });
}

describe('describeExpected / diffSchemas', () => {
  it('matches a database created from the same logical model', () => {
    const actual = snapshotOf(BASE_SCHEMA);
    const expected = describeExpected(BASE_SCHEMA, 'sqlite');
    expect(diffSchemas(actual, expected)).toEqual([]);
    expect(actual.counts).toEqual({ tables: 2, indexes: 2, triggers: 0, fts: 0 });
    expect(expected.counts).toEqual(actual.counts);
  });

  it('does not treat column order as a difference', () => {
    expect(diffs(mutated((schema) => schema.tables[0]!.columns.reverse()))).toEqual([]);
  });

  it('detects a deleted column', () => {
    expect(diffs(mutated((schema) => schema.tables[1]!.columns.splice(0, 1))).join('\n')).toMatch(
      /widgets\.id: column missing from model/,
    );
  });

  it('detects a changed column type', () => {
    expect(
      diffs(
        mutated((schema) => {
          schema.tables[1]!.columns.find((column) => column.name === 'score')!.type = 'text';
        }),
      ).join('\n'),
    ).toMatch(/widgets\.score: declared type INTEGER vs TEXT/);
  });

  it('detects a changed default', () => {
    expect(
      diffs(
        mutated((schema) => {
          schema.tables[1]!.columns.find((column) => column.name === 'score')!.default = {
            kind: 'literal',
            value: 1,
          };
        }),
      ).join('\n'),
    ).toMatch(/widgets\.score: default 0 vs 1/);
  });

  it('detects a deleted CHECK (column and table level)', () => {
    const columnCheck = diffs(
      mutated((schema) => {
        delete schema.tables[0]!.columns.find((column) => column.name === 'status')!.check;
      }),
    ).join('\n');
    expect(columnCheck).toMatch(
      /owners: CHECK .*status in\('active','disabled'\).* vs .*length\(name\)> 0/,
    );

    const tableCheck = diffs(mutated((schema) => delete schema.tables[0]!.checks)).join('\n');
    expect(tableCheck).toMatch(
      /owners: CHECK .*length\(name\)> 0.* vs .*status in\('active','disabled'\)/,
    );
  });

  it('detects a changed index field, uniqueness and predicate', () => {
    const field = diffs(
      mutated((schema) => {
        schema.tables[1]!.indexes![0]!.columns = ['score'];
      }),
    ).join('\n');
    expect(field).toMatch(/widgets: index "widgets_owner" fields \[owner_id\] vs \[score\]/);

    const predicate = diffs(
      mutated((schema) => {
        schema.tables[1]!.indexes![0]!.where = 'score >= 0';
      }),
    ).join('\n');
    expect(predicate).toMatch(/index "widgets_owner" WHERE score > 0 vs score >= 0/);

    const unique = diffs(
      mutated((schema) => {
        schema.tables[1]!.indexes![0]!.unique = false;
      }),
    ).join('\n');
    expect(unique).toMatch(/index "widgets_owner" unique true vs false/);
  });

  it('detects a deleted foreign key', () => {
    expect(
      diffs(
        mutated((schema) => {
          delete schema.tables[1]!.columns.find((column) => column.name === 'owner_id')!.references;
        }),
      ).join('\n'),
    ).toMatch(/widgets: foreign keys \[.*CASCADE\] vs \[\]/);
  });

  it('detects a removed AUTOINCREMENT', () => {
    expect(
      diffs(
        mutated((schema) => {
          schema.tables[0]!.columns[0]!.autoIncrement = false;
        }),
      ).join('\n'),
    ).toMatch(/owners: autoIncrement true vs false/);
  });

  it('detects an added generated column and a changed expression', () => {
    const added = diffs(
      mutated((schema) => {
        schema.tables[1]!.columns.push({
          name: 'extra_lower',
          type: 'text',
          generated: { expression: 'lower(owner_id)' },
        });
      }),
    ).join('\n');
    expect(added).toMatch(/widgets\.extra_lower: column only in model/);
    expect(added).toMatch(/widgets\.extra_lower: generated column only in model/);

    const changed = diffs(
      mutated((schema) => {
        schema.tables[1]!.columns.find((column) => column.name === 'name_lower')!.generated = {
          expression: 'upper(id)',
        };
      }),
    ).join('\n');
    expect(changed).toMatch(/widgets\.name_lower: generated expression lower\(id\) vs upper\(id\)/);
  });
});

describe('normalization', () => {
  it('ignores a primary key NOT NULL that only one DDL spells out', () => {
    const bare = inspectSqlite(buildDatabase('CREATE TABLE t (id TEXT PRIMARY KEY, name TEXT);'));
    const explicit = inspectSqlite(
      buildDatabase('CREATE TABLE t (id TEXT NOT NULL PRIMARY KEY, name TEXT);'),
    );
    expect(diffSchemas(bare, explicit)).toEqual([]);
  });

  it('ignores IF NOT EXISTS on an index', () => {
    const without = inspectSqlite(
      buildDatabase(
        'CREATE TABLE t (id TEXT PRIMARY KEY, name TEXT); CREATE INDEX t_name ON t (name);',
      ),
    );
    const withIfNotExists = inspectSqlite(
      buildDatabase(
        'CREATE TABLE t (id TEXT PRIMARY KEY, name TEXT); ' +
          'CREATE INDEX IF NOT EXISTS t_name ON t (name);',
      ),
    );
    expect(diffSchemas(without, withIfNotExists)).toEqual([]);
  });

  it('does not fold whitespace inside a string literal', () => {
    const literal = inspectSqlite(
      buildDatabase("CREATE TABLE t (id TEXT PRIMARY KEY, payload TEXT DEFAULT '[]');"),
    );
    const spaced = inspectSqlite(
      buildDatabase("CREATE TABLE t (id TEXT PRIMARY KEY, payload TEXT DEFAULT '[ ]');"),
    );
    expect(diffSchemas(literal, spaced).join('\n')).toMatch(/payload: default '\[\]' vs '\[ \]'/);
  });

  it('ignores FTS shadow tables below their virtual table', () => {
    const db = buildDatabase(
      "CREATE VIRTUAL TABLE f USING fts5(text, id UNINDEXED); INSERT INTO f(text) VALUES ('x');",
    );
    try {
      const snapshot = inspectSqlite(db);
      expect(snapshot.counts).toEqual({ tables: 0, indexes: 0, triggers: 0, fts: 1 });
      expect([...snapshot.tables.keys()]).toEqual([]);
      expect([...snapshot.fts.keys()]).toEqual(['f']);
    } finally {
      db.close();
    }
  });
});

describe('schema:parity code path over the real core baseline', () => {
  let workDir: string;

  beforeAll(() => {
    workDir = mkdtempSync(path.join(tmpdir(), 'kepcup-schema-parity-test-'));
  });

  afterAll(() => {
    rmSync(workDir, { recursive: true, force: true });
  });
  const migrationsDir = fileURLToPath(new URL('../../core/migrations/main', import.meta.url));

  it('main store: 96 tables, 109 indexes, 1 trigger, 2 FTS, no differences', () => {
    const report = checkSqliteStore({
      store: 'main',
      schema: CORE_SCHEMA.main,
      migrationsDir,
      Database,
      workDir,
    });
    expect(report.problems).toEqual([]);
    expect(report.baseline).toEqual({ tables: 96, indexes: 109, triggers: 1, fts: 2 });
    expect(report.model).toEqual(report.baseline);
  });

  it('a deliberately mutated model is reported', () => {
    const schema = structuredClone(CORE_SCHEMA.main);
    const bots = schema.tables.find((table) => table.name === 'bots')!;
    bots.columns = bots.columns.filter((column) => column.name !== 'avatar');
    const report = checkSqliteStore({
      store: 'main',
      schema,
      migrationsDir,
      Database,
      workDir,
    });
    expect(report.problems.join('\n')).toMatch(/main\.bots\.avatar: column missing from model/);
  });
});

describe('PostgreSQL throwaway schema cleanup', () => {
  const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));
  const adapterPackage = path.join(repoRoot, 'apps/team-server/postgres-adapter/package.json');
  const DEFAULT_PG_DSN = 'postgres://kepcup:kepcup@127.0.0.1:55432/kepcup_test';

  async function connectPg() {
    let pg;
    try {
      pg = createRequire(adapterPackage)('pg');
    } catch {
      return null;
    }
    const Client = pg.Client ?? pg.default?.Client;
    const client = new Client({
      connectionString: process.env.KEPCUP_TEST_PG_DSN?.trim() || DEFAULT_PG_DSN,
      connectionTimeoutMillis: 2000,
    });
    try {
      await client.connect();
      return client;
    } catch {
      try {
        await client.end();
      } catch {
        // probe only
      }
      return null;
    }
  }

  it('drops the schema when a migration or the model DDL fails', async (ctx) => {
    const client = await connectPg();
    if (client === null) {
      ctx.skip('PostgreSQL is not reachable (public checkout or no test database)');
      return;
    }
    const dir = mkdtempSync(path.join(tmpdir(), 'kepcup-parity-bad-'));
    try {
      writeFileSync(path.join(dir, '0001_bad.sql'), 'create table dup (id int);\n');
      writeFileSync(
        path.join(dir, '0002_bad.sql'),
        'create table dup (id int);\ncreate table dup (id int);\n',
      );
      const suffix = Date.now().toString(16);
      const migrationSchema = `kepcup_cleanup_${suffix}_m`;
      const modelSchema = `kepcup_cleanup_${suffix}_d`;
      const never = async () => {
        throw new Error('introspection must not run after a failed migration');
      };
      await expect(
        applyPostgresMigrations({
          client,
          schemaName: migrationSchema,
          migrationsDir: dir,
          inspect: never,
        }),
      ).rejects.toThrow();
      await expect(
        applyPostgresModel({
          client,
          schemaName: modelSchema,
          modelSql: 'create table dup (id int);\ncreate table dup (id int);\n',
          inspect: never,
        }),
      ).rejects.toThrow();
      const leftovers = await client.query(
        'select nspname from pg_namespace where nspname = any($1::text[])',
        [[migrationSchema, modelSchema]],
      );
      expect(leftovers.rows).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      await client.end();
    }
  }, 30_000);

  it('introspects only the requested schema when another schema has the same table', async (ctx) => {
    const client = await connectPg();
    if (client === null) {
      ctx.skip('PostgreSQL is not reachable (public checkout or no test database)');
      return;
    }
    const suffix = Date.now().toString(16);
    const target = `kepcup_scoped_${suffix}_t`;
    const decoy = `kepcup_scoped_${suffix}_d`;
    try {
      await client.query(`create schema "${target}"`);
      await client.query(
        `create table "${target}".widgets (
           id text primary key,
           name text not null unique,
           owner_id text references "${target}".widgets(id) on delete cascade
         )`,
      );
      await client.query(`create index widgets_name on "${target}".widgets(name)`);

      // Same table and index names plus extra constraints and a trigger: a
      // catalog query that forgot relnamespace would leak them into the target
      // snapshot (and the same-named index would overwrite the target's).
      await client.query(`create schema "${decoy}"`);
      await client.query(
        `create table "${decoy}".widgets (
           id text primary key,
           name text not null unique,
           owner_id text references "${decoy}".widgets(id) on delete cascade,
           extra int check (extra > 0)
         )`,
      );
      await client.query(`create index widgets_name on "${decoy}".widgets(name)`);
      await client.query(
        `create function "${decoy}".widgets_touch() returns trigger language plpgsql ` +
          'as $$ begin return new; end; $$',
      );
      await client.query(
        `create trigger widgets_touch before update on "${decoy}".widgets ` +
          `for each row execute function "${decoy}".widgets_touch()`,
      );

      const query = async (sql: string): Promise<Array<Record<string, unknown>>> =>
        (await client.query(sql)).rows as Array<Record<string, unknown>>;
      const snapshot = await inspectPostgres(query, {
        schema: target,
        normalizeSchemaName: false,
      });

      expect(snapshot.counts).toEqual({ tables: 1, indexes: 1, triggers: 0, fts: 0 });
      expect(snapshot.tables.has('widgets')).toBe(true);
      expect(snapshot.constraints).toHaveLength(3);
      expect(snapshot.indexes.get('widgets_name')?.definition).toContain(target);
      expect(snapshot.indexes.get('widgets_name')?.definition).not.toContain(decoy);
    } finally {
      await client.query(`drop schema if exists "${target}" cascade`);
      await client.query(`drop schema if exists "${decoy}" cascade`);
      await client.end();
    }
  }, 30_000);
});
