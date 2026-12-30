import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TestContext } from 'vitest';
import { createSchemaSql, logicalTypeSql } from '@kepcup/schema';
import { checkPgTestEnv, isPgTestAvailable } from '@kepcup/testkit';
import { WIKI_FTS_DDL } from '../../src/data/sqlite-schema.js';
import { CORE_SCHEMA, type CoreSchema } from '../../schema/model.js';
import {
  checkPostgresSchemas,
  checkSqliteSchema,
  checkWikiStore,
  canonicalSql,
  compareSqliteDdl,
  PARITY_STORES,
  type StoreCounts,
} from '../helpers/schema-parity.js';

/**
 * Plan A S1: the core schema model must be structurally equivalent to both
 * frozen baselines — the SQLite `sqlite_master` after all migrations and the
 * PostgreSQL schema built from the postgres-adapter migrations. The helper
 * compares real databases; these tests only orchestrate and report.
 */

const DB_TIMEOUT = 30_000;

const SQLITE_EXPECTED: Record<string, StoreCounts> = {
  main: { tables: 92, indexes: 100, triggers: 1, fts: 2 },
  runs: { tables: 3, indexes: 8, triggers: 0, fts: 0 },
  memory: { tables: 2, indexes: 2, triggers: 0, fts: 2 },
  wiki: { tables: 0, indexes: 0, triggers: 0, fts: 1 },
};

const PG_EXPECTED: Record<string, StoreCounts> = {
  main: { tables: 94, indexes: 104, triggers: 1, fts: 0 },
  runs: { tables: 3, indexes: 8, triggers: 0, fts: 0 },
  memory: { tables: 5, indexes: 6, triggers: 0, fts: 0 },
};

function emittedTables(schema: CoreSchema[keyof CoreSchema], dialect: 'sqlite' | 'postgres') {
  return schema.tables.filter(
    (table) => table.dialects === undefined || table.dialects.includes(dialect),
  );
}

function emittedIndexes(schema: CoreSchema[keyof CoreSchema], dialect: 'sqlite' | 'postgres') {
  return emittedTables(schema, dialect).reduce(
    (count, table) => count + (table.indexes?.length ?? 0),
    0,
  );
}

function failureMessage(label: string, problems: string[]): string {
  return [`${label}: ${problems.length} schema difference(s)`, ...problems].join('\n');
}

describe('CORE_SCHEMA model', () => {
  it('emits every store for both dialects', () => {
    for (const store of ['main', 'runs', 'memory', 'wiki'] as const) {
      expect(() => createSchemaSql(CORE_SCHEMA[store], 'sqlite')).not.toThrow();
      expect(() => createSchemaSql(CORE_SCHEMA[store], 'postgres')).not.toThrow();
    }
  });

  it('covers the expected SQLite and PostgreSQL table and index counts', () => {
    expect(emittedTables(CORE_SCHEMA.main, 'sqlite')).toHaveLength(92);
    expect(emittedIndexes(CORE_SCHEMA.main, 'sqlite')).toBe(100);
    expect(emittedTables(CORE_SCHEMA.runs, 'sqlite')).toHaveLength(3);
    expect(emittedIndexes(CORE_SCHEMA.runs, 'sqlite')).toBe(8);
    expect(emittedTables(CORE_SCHEMA.memory, 'sqlite')).toHaveLength(2);
    expect(emittedIndexes(CORE_SCHEMA.memory, 'sqlite')).toBe(2);
    expect(emittedTables(CORE_SCHEMA.wiki, 'sqlite')).toHaveLength(0);

    expect(emittedTables(CORE_SCHEMA.main, 'postgres')).toHaveLength(94);
    expect(emittedIndexes(CORE_SCHEMA.main, 'postgres')).toBe(104);
    expect(emittedTables(CORE_SCHEMA.runs, 'postgres')).toHaveLength(3);
    expect(emittedIndexes(CORE_SCHEMA.runs, 'postgres')).toBe(8);
    expect(emittedTables(CORE_SCHEMA.memory, 'postgres')).toHaveLength(5);
    expect(emittedIndexes(CORE_SCHEMA.memory, 'postgres')).toBe(6);
  });

  it('keeps the five PostgreSQL-only tables out of the SQLite side', () => {
    const pgOnly = [...CORE_SCHEMA.main.tables, ...CORE_SCHEMA.memory.tables].filter(
      (table) => table.dialects?.length === 1 && table.dialects[0] === 'postgres',
    );
    expect(pgOnly.map((table) => table.name).sort()).toEqual([
      'memory_search',
      'memory_vector_state',
      'messages_search',
      'profile_search',
      'wiki_search',
    ]);
  });

  it('maps logical types to the intended physical SQL types', () => {
    expect(logicalTypeSql('timestampMs', 'postgres')).toBe('BIGINT');
    expect(logicalTypeSql('bigint', 'postgres')).toBe('BIGINT');
    expect(logicalTypeSql('int', 'postgres')).toBe('INTEGER');
    expect(logicalTypeSql('bool01', 'postgres')).toBe('INTEGER');
    expect(logicalTypeSql('json', 'postgres')).toBe('TEXT');
    expect(logicalTypeSql('real', 'postgres')).toBe('DOUBLE PRECISION');
    expect(logicalTypeSql('blob', 'postgres')).toBe('BYTEA');
    for (const store of PARITY_STORES) {
      for (const table of CORE_SCHEMA[store].tables) {
        for (const column of table.columns) {
          if (column.type === 'int' || column.type === 'bool01') {
            expect(logicalTypeSql(column.type, 'postgres')).toBe('INTEGER');
          }
        }
      }
    }
  });

  it('keeps WIKI_FTS_DDL identical to the wiki store raw block', () => {
    const wikiRaw = CORE_SCHEMA.wiki.raw ?? [];
    expect(wikiRaw).toHaveLength(1);
    const wiki = wikiRaw[0]!;
    expect(wiki.dialect).toBe('sqlite');
    expect(wiki.sql).toBe(WIKI_FTS_DDL);

    const memoryWiki = (CORE_SCHEMA.memory.raw ?? []).find((raw) => raw.sql.includes('wiki_fts'));
    expect(memoryWiki, 'memory store must create wiki_fts for Bot wikis').toBeDefined();
    const withoutIfNotExists = WIKI_FTS_DDL.replace(/IF NOT EXISTS\s+/i, '');
    expect(canonicalSql(memoryWiki!.sql)).toBe(canonicalSql(withoutIfNotExists));
  });

  it('keeps the FTS and messages trigger raw blocks', () => {
    expect((CORE_SCHEMA.main.raw ?? []).filter((raw) => raw.dialect === 'sqlite')).toHaveLength(2);
    expect((CORE_SCHEMA.memory.raw ?? []).filter((raw) => raw.dialect === 'sqlite')).toHaveLength(
      2,
    );
    expect(CORE_SCHEMA.wiki.raw ?? []).toHaveLength(1);

    const messages = CORE_SCHEMA.main.tables.find((table) => table.name === 'messages');
    expect(messages?.raw).toHaveLength(2);
    const sqliteTrigger = messages!.raw!.find((raw) => raw.dialect === 'sqlite')!;
    const postgresTrigger = messages!.raw!.find((raw) => raw.dialect === 'postgres')!;
    expect(canonicalSql(sqliteTrigger.sql)).toContain('after update of content_json');
    expect(canonicalSql(sqliteTrigger.sql)).toContain("julianday('now')");
    expect(canonicalSql(sqliteTrigger.sql)).toContain('86400000');
    expect(canonicalSql(postgresTrigger.sql)).toContain('before update of content_json');
    expect(canonicalSql(postgresTrigger.sql)).toContain('clock_timestamp()');
  });

  it('keeps the memory_search raw foreign key to the scoped table', () => {
    const memorySearch = CORE_SCHEMA.memory.tables.find((table) => table.name === 'memory_search');
    expect(memorySearch?.raw).toHaveLength(1);
    const raw = memorySearch!.raw![0]!;
    expect(raw.dialect).toBe('postgres');
    expect(canonicalSql(raw.sql)).toContain(
      'add foreign key(bot_id,item_id)references memory_items(bot_id,id)on delete cascade',
    );
  });
});

describe('SQLite parity comparator', () => {
  const baseline = 'CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT);';

  it('detects AUTOINCREMENT, WITHOUT ROWID and STRICT differences', () => {
    const autoincrement = compareSqliteDdl(
      'CREATE TABLE t (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT);',
      baseline,
    );
    expect(autoincrement.join('\n')).toMatch(/t: autoIncrement true vs false/);

    const withoutRowid = compareSqliteDdl(
      'CREATE TABLE t (id TEXT PRIMARY KEY) WITHOUT ROWID;',
      'CREATE TABLE t (id TEXT PRIMARY KEY);',
    );
    expect(withoutRowid.join('\n')).toMatch(/t: withoutRowid true vs false/);

    const strict = compareSqliteDdl(
      'CREATE TABLE t (id INTEGER PRIMARY KEY) STRICT;',
      'CREATE TABLE t (id INTEGER PRIMARY KEY);',
    );
    expect(strict.join('\n')).toMatch(/t: strict true vs false/);
  });

  it('detects generated columns, their storage and their expression', () => {
    const expression = compareSqliteDdl(
      'CREATE TABLE t (id TEXT PRIMARY KEY, name TEXT, ' +
        'lower_name TEXT GENERATED ALWAYS AS (lower(name)) STORED);',
      'CREATE TABLE t (id TEXT PRIMARY KEY, name TEXT, ' +
        'lower_name TEXT GENERATED ALWAYS AS (upper(name)) STORED);',
    );
    expect(expression.join('\n')).toMatch(/generated expression lower\(name\) vs upper\(name\)/);

    const storage = compareSqliteDdl(
      'CREATE TABLE t (id TEXT PRIMARY KEY, name TEXT, ' +
        'lower_name TEXT GENERATED ALWAYS AS (lower(name)) STORED);',
      'CREATE TABLE t (id TEXT PRIMARY KEY, name TEXT, ' +
        'lower_name TEXT GENERATED ALWAYS AS (lower(name)) VIRTUAL);',
    );
    expect(storage.join('\n')).toMatch(/generated storage STORED vs VIRTUAL/);

    const onlyInModel = compareSqliteDdl(
      baseline,
      'CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT, ' +
        'lower_name TEXT GENERATED ALWAYS AS (lower(name)) VIRTUAL);',
    );
    expect(onlyInModel.join('\n')).toMatch(/t\.lower_name: column only in model/);
  });

  it('does not fold whitespace inside string literals', () => {
    const problems = compareSqliteDdl(
      "CREATE TABLE t (id TEXT PRIMARY KEY, payload TEXT NOT NULL DEFAULT '[]');",
      "CREATE TABLE t (id TEXT PRIMARY KEY, payload TEXT NOT NULL DEFAULT '[ ]');",
    );
    expect(problems.join('\n')).toMatch(/payload: default '\[\]' vs '\[ \]'/);
  });

  it('reports extra tables and indexes in both directions', () => {
    const problems = compareSqliteDdl(
      'CREATE TABLE t (id TEXT PRIMARY KEY); CREATE TABLE only_base (id TEXT);',
      'CREATE TABLE t (id TEXT PRIMARY KEY); CREATE INDEX t_id ON t (id);',
    );
    const text = problems.join('\n');
    expect(text).toMatch(/only_base: table missing from model/);
    expect(text).toMatch(/t: index "t_id" only in model/);
  });
});

describe('SQLite parity with the frozen migrations', () => {
  let workDir: string;

  beforeAll(() => {
    workDir = mkdtempSync(path.join(tmpdir(), 'kepcup-schema-parity-'));
  });

  afterAll(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  for (const store of PARITY_STORES) {
    it(`${store} store matches sqlite_master`, () => {
      const report = checkSqliteSchema(store, workDir);
      expect(report.problems, failureMessage(`SQLite ${store}`, report.problems)).toEqual([]);
      expect(report.baseline).toEqual(SQLITE_EXPECTED[store]);
      expect(report.model).toEqual(SQLITE_EXPECTED[store]);
    });
  }

  it('project wiki store matches WIKI_FTS_DDL', () => {
    const report = checkWikiStore(workDir);
    expect(report.problems, failureMessage('SQLite wiki', report.problems)).toEqual([]);
    expect(report.baseline).toEqual(SQLITE_EXPECTED.wiki);
    expect(report.model).toEqual(SQLITE_EXPECTED.wiki);
  });
});

describe('PostgreSQL parity with the postgres-adapter migrations', () => {
  beforeAll(async () => {
    await isPgTestAvailable();
  }, DB_TIMEOUT);

  // Testkit policy: unreachable database skips (unless KEPCUP_TEST_PG_DSN is
  // set explicitly, in which case the probe throws before this point).
  async function requirePg(ctx: TestContext): Promise<boolean> {
    await isPgTestAvailable();
    const env = await checkPgTestEnv();
    if (!env.available) {
      ctx.skip(`PostgreSQL test database unavailable: ${env.reason}`);
      return false;
    }
    return true;
  }

  it(
    'matches the PostgreSQL baseline in all three stores',
    async (ctx) => {
      if (!(await requirePg(ctx))) return;
      const reports = await checkPostgresSchemas();
      if (reports === null) {
        ctx.skip('apps/team-server/postgres-adapter is not mounted (public checkout)');
        return;
      }
      const problems = reports.flatMap((report) => report.problems);
      expect(problems, failureMessage('PostgreSQL', problems)).toEqual([]);
      for (const report of reports) {
        expect(report.baseline).toEqual(PG_EXPECTED[report.store]);
        expect(report.model).toEqual(PG_EXPECTED[report.store]);
      }
    },
    DB_TIMEOUT,
  );
});
