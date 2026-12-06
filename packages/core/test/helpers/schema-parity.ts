/**
 * Schema parity helpers for `schema-model.test.ts`.
 *
 * Two independent paths build the same logical schema:
 *
 * - SQLite: replay the frozen `packages/core/migrations/{main,runs,memory}`
 *   files into one database, and emit `CORE_SCHEMA` into another. Both are
 *   then introspected through SQLite pragmas / `sqlite_master` and compared
 *   structurally (columns, primary keys, UNIQUE sets, foreign keys, CHECK
 *   expressions, indexes, triggers, virtual tables).
 * - PostgreSQL: apply
 *   `apps/team-server/postgres-adapter/migrations/{main,runs,memory}` into one
 *   throwaway schema and `createSchemaSql(..., 'postgres')` into another, then
 *   compare `information_schema` / `pg_catalog` output.
 *
 * Comparison is structural, not textual. The allowed differences are the
 * ones listed in `packages/schema/README.md` ("parity 等价规则"): column
 * order, explicit `IF NOT EXISTS`, `rowid` position, and `NOT NULL` implied by
 * a primary key. Sort order (`DESC` / `ASC`) is part of the index field text
 * and is compared, because the model records it as an expression.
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
import { CORE_SCHEMA } from '../../schema/model.js';
import { WIKI_FTS_DDL } from '../../src/data/sqlite-schema.js';
import { runMigrations } from '../../src/infra/migrate.js';

type SqliteDb = InstanceType<typeof Database>;

/** Logical stores that exist on both sides. */
export type ParityStore = 'main' | 'runs' | 'memory';

export const PARITY_STORES: readonly ParityStore[] = ['main', 'runs', 'memory'];

export interface StoreCounts {
  tables: number;
  indexes: number;
  triggers: number;
  /** FTS5 virtual tables; not part of the 85 logical tables. */
  fts: number;
}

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
    return compareSqliteSnapshots(
      'comparator',
      describeSqlite(baselineDb),
      describeSqlite(modelDb),
    );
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
  const modelDb = createModelSqlite(store, path.join(workDir, `model-${store}.db`));
  try {
    const baseline = describeSqlite(baselineDb);
    const model = describeSqlite(modelDb);
    return {
      store,
      baseline: baseline.counts,
      model: model.counts,
      problems: compareSqliteSnapshots(store, baseline, model),
    };
  } finally {
    baselineDb.close();
    modelDb.close();
  }
}

/** Builds and compares the project wiki store (one FTS5 table). */
export function checkWikiStore(workDir: string): {
  baseline: StoreCounts;
  model: StoreCounts;
  problems: string[];
} {
  const baselineDb = createMigratedWikiSqlite(path.join(workDir, 'baseline-wiki.db'));
  const modelDb = createModelWikiSqlite(path.join(workDir, 'model-wiki.db'));
  try {
    const baseline = describeSqlite(baselineDb);
    const model = describeSqlite(modelDb);
    return {
      baseline: baseline.counts,
      model: model.counts,
      problems: compareSqliteSnapshots('wiki', baseline, model),
    };
  } finally {
    baselineDb.close();
    modelDb.close();
  }
}

interface SqliteColumn {
  name: string;
  type: string;
  notNull: boolean;
  default: string | null;
  /** `table_xinfo.hidden`: 0 plain, 2/3 generated (virtual/stored). */
  hidden: number;
}

interface SqliteTable {
  name: string;
  columns: SqliteColumn[];
  primaryKey: string[];
  uniques: string[][];
  foreignKeys: string[];
  checks: string[];
  /** Generated column name -> canonical expression + storage. */
  generated: Map<string, { expression: string; stored: boolean }>;
  autoIncrement: boolean;
  withoutRowid: boolean;
  strict: boolean;
}

interface SqliteIndex {
  name: string;
  table: string;
  unique: boolean;
  fields: string[];
  where: string | null;
}

interface SqliteTrigger {
  name: string;
  table: string;
  sql: string;
}

interface SqliteSnapshot {
  tables: Map<string, SqliteTable>;
  indexes: Map<string, SqliteIndex>;
  triggers: Map<string, SqliteTrigger>;
  fts: Map<string, string>;
  counts: StoreCounts;
}

/** FTS5 / FTS3 shadow table suffixes; only skipped below their virtual table. */
const FTS_SHADOW_SUFFIX = /_(data|idx|content|docsize|config|segments|segdir)$/;

function describeSqlite(db: SqliteDb): SqliteSnapshot {
  const master = db
    .prepare("select type, name, tbl_name, sql from sqlite_master where name not like 'sqlite_%'")
    .all() as Array<{ type: string; name: string; tbl_name: string; sql: string | null }>;

  const tables = new Map<string, SqliteTable>();
  const fts = new Map<string, string>();
  const tableNames = new Set<string>();
  const virtualNames: string[] = [];
  for (const row of master) {
    if (row.type === 'table' && row.sql !== null && isVirtualTableSql(row.sql)) {
      virtualNames.push(row.name);
    }
  }
  const isShadow = (name: string): boolean =>
    FTS_SHADOW_SUFFIX.test(name) && virtualNames.some((base) => name.startsWith(`${base}_`));
  for (const row of master) {
    if (row.type !== 'table' || row.sql === null) continue;
    if (isVirtualTableSql(row.sql)) {
      fts.set(row.name, canonicalFragment(row.sql));
      continue;
    }
    if (isShadow(row.name)) continue;
    tableNames.add(row.name);
    const columns = (
      db.prepare(`pragma table_xinfo(${quoteSqliteString(row.name)})`).all() as Array<{
        name: string;
        type: string;
        notnull: number;
        dflt_value: string | null;
        pk: number;
        hidden: number;
      }>
    ).map((column) => ({
      name: column.name,
      type: column.type.toUpperCase(),
      notNull: column.notnull === 1,
      default: column.dflt_value === null ? null : canonicalFragment(column.dflt_value),
      hidden: column.hidden,
    }));
    const primaryKey = (
      db.prepare(`pragma table_info(${quoteSqliteString(row.name)})`).all() as Array<{
        name: string;
        pk: number;
      }>
    )
      .filter((column) => column.pk > 0)
      .sort((a, b) => a.pk - b.pk)
      .map((column) => column.name);
    const indexList = db
      .prepare(`pragma index_list(${quoteSqliteString(row.name)})`)
      .all() as Array<{ name: string; origin: string }>;
    const uniques = indexList
      .filter((index) => index.origin === 'u')
      .map((index) =>
        (
          db.prepare(`pragma index_info(${quoteSqliteString(index.name)})`).all() as Array<{
            name: string;
          }>
        ).map((column) => column.name),
      )
      .map((columns) => [...columns].sort())
      .sort(compareStringArrays);
    const foreignKeys = groupForeignKeys(
      db.prepare(`pragma foreign_key_list(${quoteSqliteString(row.name)})`).all() as Array<{
        id: number;
        seq: number;
        table: string;
        from: string;
        to: string;
        on_update: string;
        on_delete: string;
      }>,
    );
    tables.set(row.name, {
      name: row.name,
      columns,
      primaryKey,
      uniques,
      foreignKeys,
      checks: extractChecks(row.sql).sort(),
      generated: extractGeneratedColumns(row.sql),
      ...extractTableFlags(row.sql),
    });
  }

  const indexes = new Map<string, SqliteIndex>();
  for (const row of master) {
    if (row.type !== 'index' || row.sql === null) continue;
    if (!tableNames.has(row.tbl_name)) continue;
    const index = parseIndexSql(row.sql);
    if (index === null) {
      throw new Error(`schema-parity: cannot parse index SQL: ${row.sql}`);
    }
    indexes.set(index.name, { ...index, table: row.tbl_name });
  }

  const triggers = new Map<string, SqliteTrigger>();
  for (const row of master) {
    if (row.type !== 'trigger' || row.sql === null) continue;
    const table = / ON\s+(?:"([^"]+)"|([A-Za-z_][A-Za-z0-9_]*))/i.exec(row.sql);
    triggers.set(row.name, {
      name: row.name,
      table: table?.[1] ?? table?.[2] ?? '',
      sql: canonicalFragment(row.sql),
    });
  }

  return {
    tables,
    indexes,
    triggers,
    fts,
    counts: {
      tables: tables.size,
      indexes: indexes.size,
      triggers: triggers.size,
      fts: fts.size,
    },
  };
}

function groupForeignKeys(
  rows: Array<{
    id: number;
    seq: number;
    table: string;
    from: string;
    to: string;
    on_update: string;
    on_delete: string;
  }>,
): string[] {
  const groups = new Map<number, typeof rows>();
  for (const row of rows) {
    const group = groups.get(row.id);
    if (group === undefined) groups.set(row.id, [row]);
    else group.push(row);
  }
  return [...groups.values()]
    .map((group) => {
      const ordered = [...group].sort((a, b) => a.seq - b.seq);
      const first = ordered[0]!;
      return [
        ordered.map((row) => row.from).join(','),
        first.table,
        ordered.map((row) => row.to).join(','),
        first.on_update.toUpperCase(),
        first.on_delete.toUpperCase(),
      ].join('|');
    })
    .sort();
}

function parseIndexSql(sql: string): Omit<SqliteIndex, 'table'> | null {
  const text = stripComments(sql).replace(/;\s*$/, '').trim();
  const head =
    /^CREATE\s+(UNIQUE\s+)?INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:"([^"]+)"|([A-Za-z_][A-Za-z0-9_]*))\s+ON\s+(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_]*)\s*\(/i.exec(
      text,
    );
  if (head === null) return null;
  const open = head[0].length - 1;
  const close = matchParen(text, open);
  if (close === -1) return null;
  const body = text.slice(open + 1, close);
  const rest = text.slice(close + 1).trim();
  const where = /^WHERE\s+([\s\S]+)$/i.exec(rest);
  return {
    name: head[2] ?? head[3] ?? '',
    unique: head[1] !== undefined,
    fields: splitTopLevel(body).map(canonicalFragment),
    where: where === null ? null : canonicalFragment(where[1]!),
  };
}

function compareSqliteSnapshots(
  store: string,
  baseline: SqliteSnapshot,
  model: SqliteSnapshot,
): string[] {
  const problems: string[] = [];
  for (const name of baseline.tables.keys()) {
    if (!model.tables.has(name)) problems.push(`${store}.${name}: table missing from model`);
  }
  for (const name of model.tables.keys()) {
    if (!baseline.tables.has(name)) problems.push(`${store}.${name}: table only in model`);
  }
  for (const [name, expected] of baseline.tables) {
    const actual = model.tables.get(name);
    if (actual === undefined) continue;
    compareTable(store, expected, actual, problems);
  }
  for (const [name, expected] of baseline.indexes) {
    const actual = model.indexes.get(name);
    if (actual === undefined) {
      problems.push(`${store}.${expected.table}: index "${name}" missing from model`);
      continue;
    }
    if (actual.table !== expected.table) {
      problems.push(
        `${store}.${expected.table}: index "${name}" is on "${actual.table}" in the model`,
      );
    }
    if (actual.unique !== expected.unique) {
      problems.push(
        `${store}.${expected.table}: index "${name}" unique ${expected.unique} vs ${actual.unique}`,
      );
    }
    if (actual.fields.join(', ') !== expected.fields.join(', ')) {
      problems.push(
        `${store}.${expected.table}: index "${name}" fields [${expected.fields.join(', ')}] ` +
          `vs [${actual.fields.join(', ')}]`,
      );
    }
    if (actual.where !== expected.where) {
      problems.push(
        `${store}.${expected.table}: index "${name}" WHERE ${expected.where ?? '(none)'} ` +
          `vs ${actual.where ?? '(none)'}`,
      );
    }
  }
  for (const [name, actual] of model.indexes) {
    if (!baseline.indexes.has(name)) {
      problems.push(`${store}.${actual.table}: index "${name}" only in model`);
    }
  }
  for (const [name, expected] of baseline.triggers) {
    const actual = model.triggers.get(name);
    if (actual === undefined) {
      problems.push(`${store}: trigger "${name}" missing from model`);
      continue;
    }
    if (actual.table !== expected.table) {
      problems.push(`${store}: trigger "${name}" on "${expected.table}" vs "${actual.table}"`);
    }
    if (actual.sql !== expected.sql) {
      problems.push(`${store}: trigger "${name}" SQL differs`);
    }
  }
  for (const name of model.triggers.keys()) {
    if (!baseline.triggers.has(name)) problems.push(`${store}: trigger "${name}" only in model`);
  }
  for (const [name, expected] of baseline.fts) {
    const actual = model.fts.get(name);
    if (actual === undefined) {
      problems.push(`${store}: FTS table "${name}" missing from model`);
      continue;
    }
    if (actual !== expected) problems.push(`${store}: FTS table "${name}" DDL differs`);
  }
  for (const name of model.fts.keys()) {
    if (!baseline.fts.has(name)) problems.push(`${store}: FTS table "${name}" only in model`);
  }
  return problems;
}

function compareTable(
  store: string,
  expected: SqliteTable,
  actual: SqliteTable,
  problems: string[],
): void {
  const label = `${store}.${expected.name}`;
  if (expected.primaryKey.join(', ') !== actual.primaryKey.join(', ')) {
    problems.push(
      `${label}: primary key (${expected.primaryKey.join(', ')}) vs (${actual.primaryKey.join(', ')})`,
    );
  }
  const expectedColumns = new Map(expected.columns.map((column) => [column.name, column]));
  const actualColumns = new Map(actual.columns.map((column) => [column.name, column]));
  for (const [name, column] of expectedColumns) {
    const other = actualColumns.get(name);
    if (other === undefined) {
      problems.push(`${label}.${name}: column missing from model`);
      continue;
    }
    if (column.type !== other.type) {
      problems.push(`${label}.${name}: declared type ${column.type} vs ${other.type}`);
    }
    // A primary key is NOT NULL in both engines even when the historical
    // SQLite DDL omits it (README parity rule 1).
    if (!expected.primaryKey.includes(name) && column.notNull !== other.notNull) {
      problems.push(`${label}.${name}: notNull ${column.notNull} vs ${other.notNull}`);
    }
    if (column.default !== other.default) {
      problems.push(
        `${label}.${name}: default ${column.default ?? '(none)'} vs ${other.default ?? '(none)'}`,
      );
    }
    // 0 = ordinary, 2 = virtual generated, 3 = stored generated. `table_info`
    // hides generated columns entirely, so this plus the expression map below
    // is what keeps them from being silently ignored.
    if (column.hidden !== other.hidden) {
      problems.push(`${label}.${name}: hidden ${column.hidden} vs ${other.hidden}`);
    }
  }
  for (const name of actualColumns.keys()) {
    if (!expectedColumns.has(name)) problems.push(`${label}.${name}: column only in model`);
  }
  if (
    expected.uniques.map((key) => key.join(',')).join(';') !==
    actual.uniques.map((key) => key.join(',')).join(';')
  ) {
    problems.push(
      `${label}: UNIQUE [${expected.uniques.map((key) => key.join(',')).join('; ')}] ` +
        `vs [${actual.uniques.map((key) => key.join(',')).join('; ')}]`,
    );
  }
  if (expected.foreignKeys.join(';') !== actual.foreignKeys.join(';')) {
    problems.push(
      `${label}: foreign keys [${expected.foreignKeys.join('; ')}] vs [${actual.foreignKeys.join('; ')}]`,
    );
  }
  if (expected.checks.join(';') !== actual.checks.join(';')) {
    problems.push(
      `${label}: CHECK [${expected.checks.join('; ')}] vs [${actual.checks.join('; ')}]`,
    );
  }
  for (const [name, generated] of expected.generated) {
    const other = actual.generated.get(name);
    if (other === undefined) {
      if (actualColumns.has(name)) problems.push(`${label}.${name}: generated column missing`);
      continue;
    }
    if (generated.expression !== other.expression) {
      problems.push(
        `${label}.${name}: generated expression ${generated.expression} vs ${other.expression}`,
      );
    }
    if (generated.stored !== other.stored) {
      problems.push(
        `${label}.${name}: generated storage ${generated.stored ? 'STORED' : 'VIRTUAL'} ` +
          `vs ${other.stored ? 'STORED' : 'VIRTUAL'}`,
      );
    }
  }
  for (const name of actual.generated.keys()) {
    if (!expected.generated.has(name))
      problems.push(`${label}.${name}: generated column only in model`);
  }
  for (const property of ['autoIncrement', 'withoutRowid', 'strict'] as const) {
    if (expected[property] !== actual[property]) {
      problems.push(`${label}: ${property} ${expected[property]} vs ${actual[property]}`);
    }
  }
}

function compareStringArrays(a: string[], b: string[]): number {
  return a.join('\u0000').localeCompare(b.join('\u0000'));
}

function quoteSqliteString(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function isVirtualTableSql(sql: string): boolean {
  return /^\s*CREATE\s+VIRTUAL\s+TABLE/i.test(sql);
}

// ---------------------------------------------------------------------------
// Generated columns and table flags (parsed from sqlite_master, because the
// pragmas do not expose AUTOINCREMENT, WITHOUT ROWID, STRICT or the generated
// expression text)
// ---------------------------------------------------------------------------

interface GeneratedColumn {
  expression: string;
  stored: boolean;
}

/** All generated columns of one `CREATE TABLE`, with canonical expressions. */
function extractGeneratedColumns(createTableSql: string): Map<string, GeneratedColumn> {
  const generated = new Map<string, GeneratedColumn>();
  const text = stripComments(createTableSql);
  const open = text.indexOf('(');
  if (open === -1) return generated;
  const close = matchParen(text, open);
  if (close === -1) return generated;
  for (const part of splitTopLevel(text.slice(open + 1, close))) {
    const parsed = parseGeneratedColumn(part);
    if (parsed !== null) generated.set(parsed.name, parsed.column);
  }
  return generated;
}

function parseGeneratedColumn(part: string): { name: string; column: GeneratedColumn } | null {
  const body = part.trim();
  if (/^(CONSTRAINT|PRIMARY|UNIQUE|CHECK|FOREIGN)\b/i.test(body)) return null;
  const name = readColumnName(body);
  if (name === null) return null;
  const rest = body.slice(name.end);
  let i = 0;
  let depth = 0;
  while (i < rest.length) {
    const char = rest[i]!;
    if (char === "'" || char === '"' || char === '`') {
      i = skipQuoted(rest, i, char);
      continue;
    }
    if (char === '[') {
      const end = rest.indexOf(']', i + 1);
      i = end === -1 ? rest.length : end + 1;
      continue;
    }
    if (char === '(') {
      depth += 1;
      i += 1;
      continue;
    }
    if (char === ')') {
      depth -= 1;
      i += 1;
      continue;
    }
    if (depth === 0 && /[A-Za-z_]/.test(char)) {
      const word = /^[A-Za-z_][A-Za-z0-9_]*/.exec(rest.slice(i))![0];
      const upper = word.toUpperCase();
      if (upper === 'GENERATED') {
        const clause = /^\s+ALWAYS\s+AS\s*\(/i.exec(rest.slice(i + word.length));
        if (clause !== null) {
          const open = i + word.length + clause[0].length - 1;
          const parsed = generatedClause(rest, open);
          if (parsed !== null) return { name: name.value, column: parsed };
        }
      } else if (upper === 'AS') {
        // SQLite also accepts the shorthand `AS (expr)`.
        const clause = /^\s*\(/.exec(rest.slice(i + 2));
        if (clause !== null) {
          const open = i + 2 + clause[0].length - 1;
          const parsed = generatedClause(rest, open);
          if (parsed !== null) return { name: name.value, column: parsed };
        }
      }
      i += word.length;
      continue;
    }
    i += 1;
  }
  return null;
}

function generatedClause(text: string, open: number): GeneratedColumn | null {
  const close = matchParen(text, open);
  if (close === -1) return null;
  const rest = text.slice(close + 1);
  const stored = /^\s*STORED\b/i.test(rest);
  const virtual = /^\s*VIRTUAL\b/i.test(rest);
  return {
    expression: canonicalFragment(text.slice(open + 1, close)),
    // SQLite defaults a generated column without a storage keyword to VIRTUAL.
    stored: stored && !virtual,
  };
}

function readColumnName(text: string): { value: string; end: number } | null {
  if (text.length === 0) return null;
  const first = text[0]!;
  if (first === '"' || first === '`') {
    const end = skipQuoted(text, 0, first);
    if (end > text.length) return null;
    const value = text.slice(1, end - 1).replaceAll(first + first, first);
    return { value, end };
  }
  if (first === '[') {
    const end = text.indexOf(']', 1);
    if (end === -1) return null;
    return { value: text.slice(1, end), end: end + 1 };
  }
  const match = /^[A-Za-z_][A-Za-z0-9_$]*/.exec(text);
  return match === null ? null : { value: match[0], end: match[0].length };
}

function extractTableFlags(sql: string): {
  autoIncrement: boolean;
  withoutRowid: boolean;
  strict: boolean;
} {
  const text = stripQuotedSegments(stripComments(sql));
  return {
    autoIncrement: /\bAUTOINCREMENT\b/i.test(text),
    withoutRowid: /\)\s*WITHOUT\s+ROWID\b/i.test(text),
    strict: /\)\s*STRICT\b/i.test(text),
  };
}

/** Replaces quoted strings / identifiers / bracket identifiers with a space. */
function stripQuotedSegments(sql: string): string {
  let out = '';
  let i = 0;
  while (i < sql.length) {
    const char = sql[i]!;
    if (char === "'" || char === '"' || char === '`') {
      i = skipQuoted(sql, i, char);
      out += ' ';
      continue;
    }
    if (char === '[') {
      const end = sql.indexOf(']', i + 1);
      i = end === -1 ? sql.length : end + 1;
      out += ' ';
      continue;
    }
    out += char;
    i += 1;
  }
  return out;
}

// ---------------------------------------------------------------------------
// CHECK extraction and canonical SQL fragments
// ---------------------------------------------------------------------------

/** Removes line (`--`) and block comments outside quoted strings/identifiers. */
function stripComments(sql: string): string {
  let out = '';
  let i = 0;
  while (i < sql.length) {
    const char = sql[i]!;
    if (char === "'" || char === '"') {
      const end = skipQuoted(sql, i, char);
      out += sql.slice(i, end);
      i = end;
      continue;
    }
    if (char === '-' && sql[i + 1] === '-') {
      while (i < sql.length && sql[i] !== '\n') i += 1;
      continue;
    }
    if (char === '/' && sql[i + 1] === '*') {
      const end = sql.indexOf('*/', i + 2);
      i = end === -1 ? sql.length : end + 2;
      out += ' ';
      continue;
    }
    out += char;
    i += 1;
  }
  return out;
}

function skipQuoted(sql: string, start: number, quote: string): number {
  let i = start + 1;
  while (i < sql.length) {
    if (sql[i] === quote) {
      if (sql[i + 1] === quote) {
        i += 2;
        continue;
      }
      return i + 1;
    }
    i += 1;
  }
  return sql.length;
}

/** Index of the `)` matching the `(` at `open`, or -1. */
function matchParen(sql: string, open: number): number {
  let depth = 0;
  let i = open;
  while (i < sql.length) {
    const char = sql[i]!;
    if (char === "'" || char === '"') {
      i = skipQuoted(sql, i, char);
      continue;
    }
    if (char === '(') depth += 1;
    else if (char === ')') {
      depth -= 1;
      if (depth === 0) return i;
    }
    i += 1;
  }
  return -1;
}

/** Splits on a separator at paren depth 0 outside quoted text. */
function splitTopLevel(text: string, separator = ','): string[] {
  const parts: string[] = [];
  let start = 0;
  let depth = 0;
  let i = 0;
  while (i < text.length) {
    const char = text[i]!;
    if (char === "'" || char === '"') {
      i = skipQuoted(text, i, char);
      continue;
    }
    if (char === '(') depth += 1;
    else if (char === ')') depth -= 1;
    else if (char === separator && depth === 0) {
      parts.push(text.slice(start, i).trim());
      start = i + 1;
    }
    i += 1;
  }
  const last = text.slice(start).trim();
  if (last !== '') parts.push(last);
  return parts;
}

/**
 * Collapses whitespace and lowercases keywords/identifiers outside string
 * literals. Both sides of a comparison go through this, so formatting and
 * keyword case never count as a difference.
 */
export function canonicalSql(sql: string): string {
  return canonicalFragment(sql);
}

function canonicalFragment(sql: string): string {
  const text = stripComments(sql).trim();
  let out = '';
  let i = 0;
  let pendingSpace = false;
  while (i < text.length) {
    const char = text[i]!;
    if (char === "'") {
      if (pendingSpace && out.length > 0 && !/[(),]$/.test(out)) out += ' ';
      pendingSpace = false;
      const end = skipQuoted(text, i, char);
      out += text.slice(i, end);
      i = end;
      continue;
    }
    if (char === '"') {
      // Identifiers are quoted on the emitter side and mostly bare in the
      // historical DDL / pg_get_* output: compare them unquoted. Keep their
      // case: `"Foo"` and `"foo"` are different PostgreSQL identifiers, and
      // the model declares none with upper case (unquoted SQL is lowercased
      // below, where SQL itself is case-insensitive).
      if (pendingSpace && out.length > 0 && !/[(),]$/.test(out)) out += ' ';
      pendingSpace = false;
      const end = skipQuoted(text, i, char);
      out += text.slice(i + 1, end - 1).replaceAll('""', '"');
      i = end;
      continue;
    }
    if (/\s/.test(char)) {
      pendingSpace = out.length > 0;
      i += 1;
      continue;
    }
    if (pendingSpace && !/[(,)]/.test(char) && !/[(),]$/.test(out)) out += ' ';
    pendingSpace = false;
    out += char.toLowerCase();
    i += 1;
  }
  return out.replace(/\s*;\s*$/, '').trim();
}

/** All `CHECK (...)` expressions of one `CREATE TABLE` (column and table level). */
function extractChecks(createTableSql: string): string[] {
  const text = stripComments(createTableSql);
  const open = text.indexOf('(');
  if (open === -1) return [];
  const close = matchParen(text, open);
  if (close === -1) return [];
  const parts = splitTopLevel(text.slice(open + 1, close));
  const checks: string[] = [];
  for (const part of parts) {
    const trimmed = part
      .replace(/^CONSTRAINT\s+(?:"[^"]+"|`[^`]+`|\[[^\]]+\]|[A-Za-z_][A-Za-z0-9_$]*)\s+/i, '')
      .trim();
    if (/^CHECK\s*\(/i.test(trimmed)) {
      const start = trimmed.indexOf('(');
      const end = matchParen(trimmed, start);
      if (end !== -1) checks.push(canonicalFragment(trimmed.slice(start + 1, end)));
      continue;
    }
    if (/^(PRIMARY\s+KEY|UNIQUE|FOREIGN\s+KEY)\b/i.test(trimmed)) continue;
    const pattern = /\bCHECK\s*\(/gi;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(trimmed)) !== null) {
      const start = match.index + match[0].length - 1;
      const end = matchParen(trimmed, start);
      if (end === -1) break;
      checks.push(canonicalFragment(trimmed.slice(start + 1, end)));
      pattern.lastIndex = end + 1;
    }
  }
  return checks;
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
        const baseline = await describePostgres(exec, baseSchema);
        const model = await describePostgres(exec, modelSchema);
        reports.push({
          store,
          baseline: baseline.counts,
          model: model.counts,
          problems: comparePostgresSnapshots(store, baseline, model, baseSchema, modelSchema),
        });
      }
      return reports;
    },
    { schemas: suffixes },
  );
}

interface PgColumn {
  table: string;
  name: string;
  dataType: string;
  udtName: string;
  nullable: string;
  default: string | null;
  identity: string;
  identityGeneration: string | null;
  generated: string;
  generationExpression: string | null;
}

interface PgSnapshot {
  tables: Set<string>;
  columns: Map<string, PgColumn>;
  constraints: Set<string>;
  indexes: Map<string, string>;
  triggers: Map<string, { definition: string; function: string }>;
  counts: StoreCounts;
}

async function describePostgres(exec: PgExecutor, schema: string): Promise<PgSnapshot> {
  const literal = quotePgLiteral(schema);
  const tables = (
    await exec.query(
      `select table_name from information_schema.tables ` +
        `where table_schema = ${literal} and table_type = 'BASE TABLE'`,
    )
  ).rows.map((row) => String(row.table_name));
  const columnRows = (
    await exec.query(
      `select table_name, column_name, data_type, udt_name, is_nullable, column_default,
              is_identity, identity_generation, is_generated, generation_expression
         from information_schema.columns
        where table_schema = ${literal}`,
    )
  ).rows;
  const constraintRows = (
    await exec.query(
      `select t.relname as table_name, c.contype,
              pg_get_constraintdef(c.oid, true) as definition
         from pg_constraint c
         join pg_class t on c.conrelid = t.oid
         join pg_namespace n on t.relnamespace = n.oid
        where n.nspname = ${literal}`,
    )
  ).rows;
  // Only explicitly named indexes: primary-key / UNIQUE-constraint indexes
  // are part of `pg_constraint` and are compared there. This matches the
  // "indexes" count of the migration baselines (CREATE INDEX statements).
  const indexRows = (
    await exec.query(
      `select c.relname as indexname, pg_get_indexdef(c.oid, 0, true) as indexdef
         from pg_class c
         join pg_namespace n on c.relnamespace = n.oid
        where n.nspname = ${literal} and c.relkind = 'i'
          and not exists (select 1 from pg_constraint con where con.conindid = c.oid)`,
    )
  ).rows;
  const triggerRows = (
    await exec.query(
      `select t.tgname, pg_get_triggerdef(t.oid, true) as definition,
              pg_get_functiondef(p.oid) as function
         from pg_trigger t
         join pg_class c on t.tgrelid = c.oid
         join pg_namespace n on c.relnamespace = n.oid
         join pg_proc p on t.tgfoid = p.oid
        where n.nspname = ${literal} and not t.tgisinternal`,
    )
  ).rows;

  const columns = new Map<string, PgColumn>();
  for (const row of columnRows) {
    const column: PgColumn = {
      table: String(row.table_name),
      name: String(row.column_name),
      dataType: String(row.data_type),
      udtName: String(row.udt_name),
      nullable: String(row.is_nullable),
      default: row.column_default === null ? null : canonicalFragment(String(row.column_default)),
      identity: String(row.is_identity),
      identityGeneration: row.identity_generation === null ? null : String(row.identity_generation),
      generated: String(row.is_generated),
      generationExpression:
        row.generation_expression === null
          ? null
          : canonicalFragment(String(row.generation_expression)),
    };
    columns.set(`${column.table}.${column.name}`, column);
  }

  const constraints = new Set<string>();
  for (const row of constraintRows) {
    constraints.add(
      `${String(row.table_name)}|${String(row.contype)}|` +
        canonicalFragment(String(row.definition)),
    );
  }

  const indexes = new Map<string, string>();
  for (const row of indexRows) {
    indexes.set(String(row.indexname), canonicalFragment(String(row.indexdef)));
  }

  const triggers = new Map<string, { definition: string; function: string }>();
  for (const row of triggerRows) {
    triggers.set(String(row.tgname), {
      definition: canonicalFragment(String(row.definition)),
      function: canonicalFragment(String(row.function)),
    });
  }

  return {
    tables: new Set(tables),
    columns,
    constraints,
    indexes,
    triggers,
    counts: {
      tables: tables.length,
      indexes: indexes.size,
      triggers: triggers.size,
      fts: 0,
    },
  };
}

function comparePostgresSnapshots(
  store: ParityStore,
  baseline: PgSnapshot,
  model: PgSnapshot,
  baseSchema: string,
  modelSchema: string,
): string[] {
  const problems: string[] = [];
  for (const name of baseline.tables) {
    if (!model.tables.has(name)) problems.push(`${store}.${name}: table missing from model`);
  }
  for (const name of model.tables) {
    if (!baseline.tables.has(name)) problems.push(`${store}.${name}: table only in model`);
  }
  for (const [key, expected] of baseline.columns) {
    const actual = model.columns.get(key);
    if (actual === undefined) {
      problems.push(`${store}.${key}: column missing from model`);
      continue;
    }
    for (const property of [
      'dataType',
      'udtName',
      'nullable',
      'default',
      'identity',
      'identityGeneration',
      'generated',
      'generationExpression',
    ] as const) {
      if (expected[property] !== actual[property]) {
        problems.push(
          `${store}.${key}: ${property} ${JSON.stringify(expected[property])} ` +
            `vs ${JSON.stringify(actual[property])}`,
        );
      }
    }
  }
  for (const key of model.columns.keys()) {
    if (!baseline.columns.has(key)) problems.push(`${store}.${key}: column only in model`);
  }

  const normalize = (sql: string): string =>
    canonicalFragment(sql).replaceAll(baseSchema, '<schema>').replaceAll(modelSchema, '<schema>');
  const expectedConstraints = new Set([...baseline.constraints].map(normalize));
  const actualConstraints = new Set([...model.constraints].map(normalize));
  for (const constraint of expectedConstraints) {
    if (!actualConstraints.has(constraint)) {
      problems.push(`${store}: missing constraint ${constraint}`);
    }
  }
  for (const constraint of actualConstraints) {
    if (!expectedConstraints.has(constraint)) {
      problems.push(`${store}: extra constraint ${constraint}`);
    }
  }

  for (const [name, expected] of baseline.indexes) {
    const actual = model.indexes.get(name);
    if (actual === undefined) {
      problems.push(`${store}.index "${name}": missing from model`);
      continue;
    }
    if (normalize(actual) !== normalize(expected)) {
      problems.push(`${store}.index "${name}": definition differs`);
    }
  }
  for (const name of model.indexes.keys()) {
    if (!baseline.indexes.has(name)) problems.push(`${store}.index "${name}": only in model`);
  }

  for (const [name, expected] of baseline.triggers) {
    const actual = model.triggers.get(name);
    if (actual === undefined) {
      problems.push(`${store}.trigger "${name}": missing from model`);
      continue;
    }
    if (normalize(actual.definition) !== normalize(expected.definition)) {
      problems.push(`${store}.trigger "${name}": definition differs`);
    }
    if (normalize(actual.function) !== normalize(expected.function)) {
      problems.push(`${store}.trigger "${name}": function differs`);
    }
  }
  for (const name of model.triggers.keys()) {
    if (!baseline.triggers.has(name)) problems.push(`${store}.trigger "${name}": only in model`);
  }
  return problems;
}

function quotePgLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}
