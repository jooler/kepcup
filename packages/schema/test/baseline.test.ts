import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { createSchemaSql, createTableSql, type TableDef } from '../src/index.js';

/**
 * Real-baseline acceptance for the S0 review additions. The models below are
 * the single-tenant (SQLite) view of the shipped memory schema; PostgreSQL
 * adds the `bot_id` scope column and prefixes keys/indexes itself.
 *
 * SQLite is rebuilt from `packages/core/migrations/memory/*.sql` with the same
 * runner semantics as `infra/migrate.ts`, then compared against the final
 * `sqlite_master` DDL. PostgreSQL is compared against the migration text
 * (structure only: column order is allowed to differ).
 */

const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));

function applyMigrations(dir: string): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  const files = readdirSync(dir)
    .filter((name) => /^\d{4}_[a-z0-9_]+\.sql$/.test(name))
    .sort();
  for (const file of files) {
    const sql = readFileSync(path.join(dir, file), 'utf8');
    db.exec('BEGIN');
    try {
      db.exec(sql);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  return db;
}

/** Whitespace / quotes / comments / `IF NOT EXISTS` insensitive comparison. */
function canonical(sql: string): string {
  return sql
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/--[^\n]*/g, ' ')
    .replace(/"/g, '')
    .replace(/\bif not exists\b/gi, '')
    .replace(/\s+/g, ' ')
    .replace(/\s*([(),;])\s*/g, '$1')
    .replace(/;+$/, '')
    .trim()
    .toLowerCase();
}

function extractBody(sql: string): string {
  const open = sql.indexOf('(');
  if (open < 0) throw new Error(`No table body in: ${sql}`);
  let depth = 0;
  let quote = false;
  for (let index = open; index < sql.length; index += 1) {
    const char = sql[index];
    if (quote) {
      if (char === "'") {
        if (sql[index + 1] === "'") index += 1;
        else quote = false;
      }
      continue;
    }
    if (char === "'") {
      quote = true;
      continue;
    }
    if (char === '(') depth += 1;
    if (char === ')') {
      depth -= 1;
      if (depth === 0) return sql.slice(open + 1, index);
    }
  }
  throw new Error(`Unbalanced table body in: ${sql}`);
}

function splitTopLevel(body: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  let quote = false;
  for (let index = 0; index < body.length; index += 1) {
    const char = body[index];
    if (quote) {
      if (char === "'") {
        if (body[index + 1] === "'") index += 1;
        else quote = false;
      }
      continue;
    }
    if (char === "'") {
      quote = true;
      continue;
    }
    if (char === '(') depth += 1;
    if (char === ')') depth -= 1;
    if (char === ',' && depth === 0) {
      parts.push(body.slice(start, index).trim());
      start = index + 1;
    }
  }
  parts.push(body.slice(start).trim());
  return parts.filter((part) => part.length > 0);
}

const CONSTRAINT_PREFIXES = ['primary key', 'unique', 'constraint', 'foreign key', 'check'];

interface TableStructure {
  name: string;
  columns: Map<string, string>;
  constraints: string[];
}

/**
 * Order-insensitive table shape. A primary-key column's explicit `NOT NULL`
 * is dropped on both sides: PostgreSQL implies it, while SQLite's non-integer
 * PK quirk means the historical DDL often omits it.
 */
function tableStructure(sql: string): TableStructure {
  const text = canonical(sql);
  const open = text.indexOf('(');
  const prefix = text.slice(0, open).trim().split(/\s+/);
  const name = prefix[prefix.length - 1] ?? '';
  const elements = splitTopLevel(extractBody(text));
  const rawColumns = new Map<string, string>();
  const constraints: string[] = [];
  for (const element of elements) {
    if (
      CONSTRAINT_PREFIXES.some(
        (entry) =>
          element === entry || element.startsWith(`${entry} `) || element.startsWith(`${entry}(`),
      )
    ) {
      constraints.push(element);
      continue;
    }
    const space = element.indexOf(' ');
    if (space < 0) throw new Error(`Unparsable table element: ${element}`);
    rawColumns.set(element.slice(0, space), element.slice(space + 1).trim());
  }
  const primaryKey = constraints.find((entry) => entry.startsWith('primary key'));
  const pkColumns = new Set<string>();
  if (primaryKey !== undefined) {
    for (const column of primaryKey
      .slice(primaryKey.indexOf('(') + 1, primaryKey.lastIndexOf(')'))
      .split(',')) {
      pkColumns.add(column.trim());
    }
  }
  const columns = new Map<string, string>();
  for (const [column, definition] of rawColumns) {
    columns.set(
      column,
      pkColumns.has(column)
        ? definition
            .replace(/\bnot null\b/g, '')
            .replace(/\s+/g, ' ')
            .trim()
        : definition,
    );
  }
  return { name, columns, constraints: [...constraints].sort() };
}

function expectsSameStructure(emitted: string, baseline: string): void {
  const left = tableStructure(emitted);
  const right = tableStructure(baseline);
  expect(left.name).toBe(right.name);
  expect([...left.columns.entries()].sort()).toEqual([...right.columns.entries()].sort());
  expect(left.constraints).toEqual(right.constraints);
}

function extractPgTable(source: string, name: string): string {
  const match = new RegExp(`create table if not exists ${name} \\(([\\s\\S]*?)\\n\\);`, 'i').exec(
    source,
  );
  if (match === null) throw new Error(`Missing PostgreSQL table ${name}`);
  return `create table ${name} (${match[1]}\n);`;
}

function extractPgIndex(source: string, name: string): string {
  const line = source
    .split('\n')
    .map((entry) => entry.trim())
    .find((entry) =>
      new RegExp(`^create (?:unique )?index (?:if not exists )?${name}\\b`, 'i').test(entry),
    );
  if (line === undefined) throw new Error(`Missing PostgreSQL index ${name}`);
  return line;
}

const memoryItems: TableDef = {
  name: 'memory_items',
  scope: { column: 'bot_id' },
  columns: [
    { name: 'id', type: 'text', primaryKey: true },
    {
      name: 'kind',
      type: 'text',
      notNull: true,
      check:
        "kind IN ('fact', 'preference', 'commitment', 'feedback', 'episode', 'lesson', 'self_note')",
    },
    { name: 'content', type: 'text', notNull: true },
    { name: 'subject', type: 'text' },
    {
      name: 'source',
      type: 'text',
      notNull: true,
      check: "source IN ('explicit', 'inferred')",
    },
    { name: 'evidence_json', type: 'json', notNull: true },
    {
      name: 'origin',
      type: 'text',
      notNull: true,
      check: "origin IN ('private', 'project')",
    },
    { name: 'origin_conversation_id', type: 'text' },
    { name: 'confidence', type: 'real', notNull: true },
    {
      name: 'sensitivity',
      type: 'text',
      notNull: true,
      check: "sensitivity IN ('normal', 'sensitive')",
    },
    { name: 'due_at', type: 'timestampMs' },
    { name: 'valid_until', type: 'timestampMs' },
    {
      name: 'status',
      type: 'text',
      notNull: true,
      check: "status IN ('active', 'superseded', 'retracted', 'void')",
    },
    { name: 'supersedes', type: 'text' },
    { name: 'last_used_at', type: 'timestampMs' },
    { name: 'use_count', type: 'int', notNull: true, default: { kind: 'literal', value: 0 } },
    { name: 'created_at', type: 'timestampMs', notNull: true },
    { name: 'updated_at', type: 'timestampMs', notNull: true },
    // SQLite added this column last with ALTER TABLE, so it is last in the
    // sqlite_master DDL; PostgreSQL places it before `confidence`. Column
    // order is not semantic, so the PG comparison is structural.
    { name: 'source_principal_id', type: 'text' },
  ],
  indexes: [
    { name: 'memory_active', columns: ['status', 'kind'] },
    { name: 'memory_items_updated', columns: ['updated_at', 'id'] },
  ],
};

const memoryMeta: TableDef = {
  name: 'meta',
  names: { postgres: 'memory_meta' },
  scope: { column: 'bot_id' },
  columns: [
    { name: 'key', type: 'text', primaryKey: true },
    { name: 'value', type: 'text', notNull: true },
  ],
};

const messagesSearch: TableDef = {
  name: 'messages_search',
  dialects: ['postgres'],
  columns: [
    { name: 'message_id', type: 'text', primaryKey: true },
    { name: 'conversation_id', type: 'text', notNull: true },
    { name: 'segmented_text', type: 'text', notNull: true },
    {
      name: 'tsv',
      type: 'text',
      sqlType: { sqlite: 'TEXT', postgres: 'TSVECTOR' },
      generated: {
        expression: {
          sqlite: 'segmented_text',
          postgres: "to_tsvector('simple'::regconfig, segmented_text)",
        },
      },
    },
  ],
  indexes: [
    { name: 'messages_search_tsv', columns: ['tsv'], method: 'gin' },
    { name: 'messages_search_conversation', columns: ['conversation_id'] },
  ],
};

describe('real baseline: SQLite memory schema', () => {
  it('matches the final sqlite_master DDL for memory_items and meta', () => {
    const db = applyMigrations(path.join(repoRoot, 'packages/core/migrations/memory'));
    try {
      const rows = db
        .prepare("SELECT name, sql FROM sqlite_master WHERE type IN ('table', 'index')")
        .all() as Array<{ name: string; sql: string | null }>;
      const master = new Map<string, string>();
      for (const row of rows) {
        if (row.sql !== null) master.set(row.name, row.sql);
      }

      const statements = [
        ...createTableSql(memoryItems, 'sqlite'),
        ...createTableSql(memoryMeta, 'sqlite'),
      ];
      const emitted = new Map<string, string>();
      for (const statement of statements) {
        const match = /CREATE (?:UNIQUE )?(?:TABLE|INDEX) "([^"]+)"/.exec(statement);
        if (match === null) throw new Error(`Unnamed statement: ${statement}`);
        emitted.set(match[1]!, statement);
      }

      for (const name of ['memory_items', 'meta', 'memory_active', 'memory_items_updated']) {
        const baseline = master.get(name);
        expect(baseline, `sqlite_master is missing ${name}`).toBeTruthy();
        expect(canonical(emitted.get(name)!), name).toBe(canonical(baseline!));
      }
    } finally {
      db.close();
    }
  });

  it('executes the emitted SQLite DDL', () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(createSchemaSql([memoryItems, memoryMeta], 'sqlite'));
      db.exec(
        `INSERT INTO "memory_items"
           ("id", "kind", "content", "source", "evidence_json", "origin", "confidence",
            "sensitivity", "status", "created_at", "updated_at")
         VALUES ('mem_1', 'fact', 'hello', 'explicit', '[]', 'private', 0.9, 'normal',
                 'active', 1, 1)`,
      );
      db.exec(`INSERT INTO "meta" ("key", "value") VALUES ('embedding_dim', '1536')`);
      const row = db.prepare('SELECT COUNT(*) AS count FROM "memory_items"').get() as {
        count: number;
      };
      expect(row.count).toBe(1);
    } finally {
      db.close();
    }
  });
});

// The PostgreSQL baseline migrations are closed-source (apps/team-server is a
// nested private checkout); a public checkout has only the placeholder README,
// so the real-baseline cases are skipped there while the SQLite-only cases in
// the same describe blocks still run. The adapter package is the mount marker
// (same as targets.mjs): when it exists, missing migration files must fail.
const PG_MIGRATIONS_DIR = path.join(repoRoot, 'apps/team-server/postgres-adapter/migrations');
const hasPostgresBaseline = existsSync(
  path.join(repoRoot, 'apps/team-server/postgres-adapter/package.json'),
);

describe('real baseline: PostgreSQL memory schema', () => {
  const readPgMemory = (): string =>
    readFileSync(path.join(PG_MIGRATIONS_DIR, 'memory/0001_init.sql'), 'utf8');

  it.runIf(hasPostgresBaseline)(
    'adds bot_id, prefixes the keys, and renames meta to memory_meta',
    () => {
      const pgMemory = readPgMemory();
      const emittedItems = createTableSql(memoryItems, 'postgres');
      expectsSameStructure(emittedItems[0]!, extractPgTable(pgMemory, 'memory_items'));
      expect(canonical(emittedItems[0]!)).toContain(
        'create table memory_items(bot_id text not null',
      );
      expect(canonical(emittedItems[0]!)).toContain('primary key(bot_id,id)');

      const emittedMeta = createTableSql(memoryMeta, 'postgres');
      expectsSameStructure(emittedMeta[0]!, extractPgTable(pgMemory, 'memory_meta'));
      expect(canonical(emittedMeta[0]!)).toContain('create table memory_meta(bot_id text not null');
      expect(canonical(emittedMeta[0]!)).toContain('primary key(bot_id,key)');
    },
  );

  it.runIf(hasPostgresBaseline)('prefixes both memory indexes with bot_id', () => {
    const pgMemory = readPgMemory();
    const statements = createTableSql(memoryItems, 'postgres');
    expect(canonical(statements[1]!)).toBe(canonical(extractPgIndex(pgMemory, 'memory_active')));
    expect(canonical(statements[2]!)).toBe(
      canonical(extractPgIndex(pgMemory, 'memory_items_updated')),
    );
  });

  it('emits the single-tenant SQLite view unchanged', () => {
    const statements = createTableSql(memoryItems, 'sqlite');
    expect(statements[0]).not.toContain('bot_id');
    expect(statements[0]).toContain('"id" TEXT PRIMARY KEY');
    expect(statements[1]).toContain('ON "memory_items" ("status", "kind")');
  });
});

describe('real baseline: PostgreSQL messages_search', () => {
  const readPgSearch = (): string =>
    readFileSync(path.join(PG_MIGRATIONS_DIR, 'main/0002_search.sql'), 'utf8');

  it.runIf(hasPostgresBaseline)(
    'is PostgreSQL-only and matches the TSVECTOR generated column + GIN index',
    () => {
      const pgSearch = readPgSearch();
      expect(createTableSql(messagesSearch, 'sqlite')).toEqual([]);
      const statements = createTableSql(messagesSearch, 'postgres');
      expect(canonical(statements[0]!)).toBe(
        canonical(extractPgTable(pgSearch, 'messages_search')),
      );
      expect(canonical(statements[0]!)).toContain(
        "tsv tsvector generated always as(to_tsvector('simple'::regconfig,segmented_text))stored",
      );
      expect(canonical(statements[1]!)).toBe(
        canonical(extractPgIndex(pgSearch, 'messages_search_tsv')),
      );
      expect(canonical(statements[2]!)).toBe(
        canonical(extractPgIndex(pgSearch, 'messages_search_conversation')),
      );
    },
  );

  it('keeps a schema with only this table empty on SQLite', () => {
    expect(createSchemaSql([messagesSearch], 'sqlite')).toBe('');
  });
});
