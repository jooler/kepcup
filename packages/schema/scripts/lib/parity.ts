/**
 * Structural schema parity: one comparator shared by the core test suite
 * (`packages/core/test/helpers/schema-parity.ts` is a thin adapter) and the
 * `schema:parity` CLI (S3).
 *
 * Design constraints (Plan A S3):
 *
 * - **Single file, type-only imports.** This module must stay runnable through
 *   Node's type stripping (`node scripts/lib/parity.ts`): it has no relative
 *   `.js` runtime imports and imports no driver. Type imports from the schema
 *   package are erased.
 * - **No SQL parsing for the expected side.** `describeExpected` derives the
 *   structure directly from a `SchemaDef`; `inspectSqlite` / `inspectPostgres`
 *   introspect a real database and return the same shape. Raw SQL blocks (FTS
 *   virtual tables, triggers) are the only place where the expectation comes
 *   from SQL text, because raw blocks are exactly the escape hatch: their text
 *   *is* the definition.
 * - **One normalizer.** The canonicalization rules are the ones reviewed in
 *   Plan A S1/S2: column order, explicit `IF NOT EXISTS`, `rowid` position and
 *   a primary key's implicit `NOT NULL` are equivalent; identifier quoting is
 *   ignored (case preserved), single-quoted literals are compared verbatim,
 *   and `AUTOINCREMENT`, generated expressions/storage, `WITHOUT ROWID`,
 *   `STRICT`, CHECK expressions, partial index predicates and FK actions are
 *   compared.
 *
 * PostgreSQL note: `describeExpected(schema, 'postgres')` is a structural
 * description only. PostgreSQL rewrites CHECK constraints, casts defaults and
 * normalizes generated expressions, so a model-side description cannot be
 * compared textually with `pg_get_constraintdef`. The CLI therefore replays
 * the *emitted* PostgreSQL DDL into a throwaway schema and compares two
 * introspected snapshots, which also proves the emitter itself. This module
 * still exports the expected side for both dialects so callers can use it for
 * structural checks (table / column / index presence).
 */

import type { Dialect, SchemaDef, TableDef } from '../../src/model.js';

// ---------------------------------------------------------------------------
// Snapshots
// ---------------------------------------------------------------------------

/** Number of compared objects in one store/schema. */
export interface StoreCounts {
  tables: number;
  indexes: number;
  triggers: number;
  /** FTS5 virtual tables (SQLite only); not part of the logical table count. */
  fts: number;
}

/** One column in a normalized snapshot. Fields are dialect-specific. */
export interface ColumnSnapshot {
  name: string;
  /** SQLite: declared physical type, uppercased. PostgreSQL: `udtName`. */
  type?: string;
  // -- SQLite -------------------------------------------------------------
  notNull?: boolean;
  /** Canonical default expression text, or null. */
  default?: string | null;
  /** SQLite `table_xinfo.hidden`: 0 plain, 2 virtual generated, 3 stored. */
  hidden?: number;
  generatedExpression?: string | null;
  generatedStored?: boolean | null;
  // -- PostgreSQL ---------------------------------------------------------
  dataType?: string;
  udtName?: string;
  nullable?: string;
  identity?: string;
  identityGeneration?: string | null;
  generated?: string;
  generationExpression?: string | null;
}

/** One table in a normalized snapshot. */
export interface TableSnapshot {
  name: string;
  columns: ColumnSnapshot[];
  primaryKey: string[];
  uniques: string[][];
  /** Canonical `from,target,to,ON UPDATE,ON DELETE` tokens (SQLite). */
  foreignKeys: string[];
  /** Canonical CHECK expressions (SQLite). */
  checks: string[];
  /** SQLite `AUTOINCREMENT` used anywhere in the table. */
  autoIncrement: boolean;
  withoutRowid: boolean;
  strict: boolean;
}

/** One explicit index in a normalized snapshot. */
export interface IndexSnapshot {
  name: string;
  table: string;
  unique: boolean;
  /** Canonical indexed fields (columns or expressions), in index order. */
  fields: string[];
  where: string | null;
  /** Access method; SQLite is always `btree`. */
  method: string;
  /** PostgreSQL: canonical `pg_get_indexdef` text. */
  definition?: string;
}

/** One trigger in a normalized snapshot. */
export interface TriggerSnapshot {
  name: string;
  /** SQLite: table the trigger is attached to. */
  table?: string;
  /** SQLite: canonical CREATE TRIGGER text. */
  sql?: string;
  /** PostgreSQL: canonical `pg_get_triggerdef` text. */
  definition?: string;
  /** PostgreSQL: canonical `pg_get_functiondef` of the trigger function. */
  function?: string;
}

/**
 * A normalized schema snapshot. `describeExpected` builds one from a model;
 * `inspectSqlite` / `inspectPostgres` build one from a real database.
 * `ExpectedSchema` and `ActualSchema` are the two roles of the same shape.
 */
export interface SchemaSnapshot {
  dialect: Dialect;
  tables: Map<string, TableSnapshot>;
  indexes: Map<string, IndexSnapshot>;
  triggers: Map<string, TriggerSnapshot>;
  /** FTS5 virtual table name -> canonical CREATE VIRTUAL TABLE text. */
  fts: Map<string, string>;
  /** PostgreSQL: `table|contype|canonical pg_get_constraintdef`. */
  constraints: string[];
  counts: StoreCounts;
}

export type ExpectedSchema = SchemaSnapshot;
export type ActualSchema = SchemaSnapshot;

/** A single difference, rendered as one readable line. */
export type SchemaDiff = string;

// ---------------------------------------------------------------------------
// Expected side (SchemaDef -> snapshot)
// ---------------------------------------------------------------------------

const SQLITE_TYPES: Record<string, string> = {
  text: 'TEXT',
  int: 'INTEGER',
  bigint: 'INTEGER',
  real: 'REAL',
  blob: 'BLOB',
  json: 'TEXT',
  bool01: 'INTEGER',
  timestampMs: 'INTEGER',
};

const POSTGRES_TYPES: Record<string, { dataType: string; udtName: string }> = {
  text: { dataType: 'text', udtName: 'text' },
  int: { dataType: 'integer', udtName: 'int4' },
  bigint: { dataType: 'bigint', udtName: 'int8' },
  real: { dataType: 'double precision', udtName: 'float8' },
  blob: { dataType: 'bytea', udtName: 'bytea' },
  json: { dataType: 'text', udtName: 'text' },
  bool01: { dataType: 'integer', udtName: 'int4' },
  timestampMs: { dataType: 'bigint', udtName: 'int8' },
};

const SQLITE_NOW_MS = "CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)";
const POSTGRES_NOW_MS = '(extract(epoch from now()) * 1000)::bigint';

function dialectArm(
  expression: string | { sqlite: string; postgres: string },
  dialect: Dialect,
): string {
  return typeof expression === 'string' ? expression : expression[dialect];
}

function sqlitePhysicalType(column: TableDef['columns'][number]): string {
  if (column.sqlType !== undefined) return dialectArm(column.sqlType, 'sqlite').toUpperCase();
  return SQLITE_TYPES[column.type] ?? 'TEXT';
}

function postgresPhysicalType(column: TableDef['columns'][number]): {
  dataType: string;
  udtName: string;
} {
  if (column.sqlType !== undefined) {
    const raw = dialectArm(column.sqlType, 'postgres').trim().toUpperCase();
    switch (raw) {
      case 'TEXT':
        return { dataType: 'text', udtName: 'text' };
      case 'INTEGER':
        return { dataType: 'integer', udtName: 'int4' };
      case 'BIGINT':
        return { dataType: 'bigint', udtName: 'int8' };
      case 'DOUBLE PRECISION':
      case 'DOUBLE':
      case 'REAL':
        return { dataType: 'double precision', udtName: 'float8' };
      case 'BYTEA':
        return { dataType: 'bytea', udtName: 'bytea' };
      case 'TSVECTOR':
        return { dataType: 'tsvector', udtName: 'tsvector' };
      default: {
        const name = raw.toLowerCase();
        return { dataType: 'USER-DEFINED', udtName: name };
      }
    }
  }
  return POSTGRES_TYPES[column.type] ?? { dataType: 'text', udtName: 'text' };
}

function renderLiteral(value: unknown): string {
  if (value === null) return 'NULL';
  if (typeof value === 'string') return `'${value.replaceAll("'", "''")}'`;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'boolean') return value ? '1' : '0';
  if (typeof value === 'number') return Object.is(value, -0) ? '0' : String(value);
  throw new Error(`parity: unsupported default literal: ${typeof value}`);
}

function renderDefault(column: TableDef['columns'][number], dialect: Dialect): string | null {
  const definition = column.default;
  if (definition === undefined) return null;
  switch (definition.kind) {
    case 'literal':
      return renderLiteral(definition.value);
    case 'nowMs':
      return `(${dialect === 'sqlite' ? SQLITE_NOW_MS : POSTGRES_NOW_MS})`;
    case 'sql':
      return dialect === 'sqlite' ? definition.sqlite : definition.postgres;
    default:
      throw new Error(
        `parity: unknown default kind: ${String((definition as { kind?: unknown }).kind)}`,
      );
  }
}

function referentialAction(action: string | undefined): string {
  return (action ?? 'no action').toUpperCase();
}

function effectivePrimaryKey(table: TableDef, dialect: Dialect): string[] {
  const base =
    table.primaryKey ??
    table.columns.filter((column) => column.primaryKey === true).map((column) => column.name);
  if (dialect === 'postgres' && table.scope !== undefined && base.length > 0) {
    return [table.scope.column, ...base];
  }
  return base;
}

function physicalTableName(table: TableDef, dialect: Dialect): string {
  return table.names?.[dialect] ?? table.name;
}

function tableEmitsDialect(table: TableDef, dialect: Dialect): boolean {
  return table.dialects === undefined || table.dialects.includes(dialect);
}

/** Build a structural snapshot from a logical model. */
export function describeExpected(schema: SchemaDef, dialect: Dialect): ExpectedSchema {
  const tables = new Map<string, TableSnapshot>();
  const indexes = new Map<string, IndexSnapshot>();
  const triggers = new Map<string, TriggerSnapshot>();
  const fts = new Map<string, string>();

  const physicalNames = new Map<string, string>();
  const emitted = schema.tables.filter((table) => tableEmitsDialect(table, dialect));
  for (const table of emitted) physicalNames.set(table.name, physicalTableName(table, dialect));
  const resolveTable = (logicalName: string): string =>
    physicalNames.get(logicalName) ?? logicalName;

  for (const table of emitted) {
    const name = resolveTable(table.name);
    const primaryKey = effectivePrimaryKey(table, dialect);
    const columns: ColumnSnapshot[] = [];
    if (dialect === 'postgres' && table.scope !== undefined) {
      columns.push({
        name: table.scope.column,
        type: 'text',
        notNull: true,
        default: null,
        hidden: 0,
        generatedExpression: null,
        generatedStored: null,
        dataType: 'text',
        udtName: 'text',
        nullable: 'NO',
        identity: 'NO',
        identityGeneration: null,
        generated: 'NEVER',
        generationExpression: null,
      });
    }

    for (const column of table.columns) {
      if (dialect === 'sqlite' && column.rowidAlias === true) continue;
      const generated = column.generated;
      const generatedExpression =
        generated === undefined
          ? null
          : canonicalFragment(dialectArm(generated.expression, dialect));
      const generatedStored = generated === undefined ? null : generated.stored !== false;
      if (dialect === 'sqlite') {
        columns.push({
          name: column.name,
          type: column.autoIncrement || column.rowidAlias ? 'INTEGER' : sqlitePhysicalType(column),
          notNull: column.notNull === true,
          default:
            renderDefault(column, dialect) === null
              ? null
              : canonicalDefault(renderDefault(column, dialect)!),
          hidden: generated === undefined ? 0 : generatedStored === false ? 2 : 3,
          generatedExpression,
          generatedStored,
        });
      } else {
        const type =
          column.autoIncrement || column.rowidAlias
            ? { dataType: 'bigint', udtName: 'int8' }
            : postgresPhysicalType(column);
        columns.push({
          name: column.name,
          type: type.udtName,
          notNull: column.notNull === true,
          default:
            renderDefault(column, dialect) === null
              ? null
              : canonicalDefault(renderDefault(column, dialect)!),
          hidden: 0,
          generatedExpression,
          generatedStored,
          dataType: type.dataType,
          udtName: type.udtName,
          nullable: column.notNull === true || primaryKey.includes(column.name) ? 'NO' : 'YES',
          identity: column.autoIncrement || column.rowidAlias ? 'YES' : 'NO',
          identityGeneration: column.autoIncrement || column.rowidAlias ? 'ALWAYS' : null,
          generated: generated === undefined ? 'NEVER' : 'ALWAYS',
          generationExpression: generatedExpression,
        });
      }
    }

    const uniqueKeys: string[][] = [];
    for (const key of table.unique ?? []) {
      uniqueKeys.push(
        dialect === 'postgres' && table.scope ? [table.scope.column, ...key] : [...key],
      );
    }
    for (const column of table.columns) {
      if (column.unique !== true) continue;
      uniqueKeys.push(
        dialect === 'postgres' && table.scope ? [table.scope.column, column.name] : [column.name],
      );
    }
    const uniques = uniqueKeys.map((key) => [...key].sort()).sort(compareStringArrays);

    const foreignKeys: string[] = [];
    const pushForeignKey = (
      columns: string[],
      reference: {
        table: string;
        columns?: string[];
        onDelete?: string;
        onUpdate?: string;
      },
    ): void => {
      foreignKeys.push(
        [
          columns.join(','),
          resolveTable(reference.table),
          (reference.columns ?? []).join(','),
          referentialAction(reference.onUpdate),
          referentialAction(reference.onDelete),
        ].join('|'),
      );
    };
    for (const column of table.columns) {
      if (column.references === undefined) continue;
      pushForeignKey([column.name], column.references);
    }
    for (const foreignKey of table.foreignKeys ?? []) {
      pushForeignKey(foreignKey.columns, foreignKey.references);
    }
    foreignKeys.sort();

    const checks: string[] = [];
    for (const column of table.columns) {
      if (column.check !== undefined) {
        checks.push(canonicalFragment(dialectArm(column.check, dialect)));
      }
    }
    for (const check of table.checks ?? []) {
      checks.push(canonicalFragment(dialectArm(check.expression, dialect)));
    }
    checks.sort();

    tables.set(name, {
      name,
      columns,
      primaryKey,
      uniques,
      foreignKeys,
      checks,
      autoIncrement: table.columns.some((column) => column.autoIncrement === true),
      withoutRowid: dialect === 'sqlite' && table.withoutRowid === true,
      strict: false,
    });

    for (const index of table.indexes ?? []) {
      const fields: string[] = [];
      if (dialect === 'postgres' && table.scope !== undefined) {
        fields.push(table.scope.column);
      }
      for (const column of index.columns ?? []) fields.push(column);
      for (const expression of index.expressions ?? []) {
        if (typeof expression === 'string') {
          fields.push(expression);
          continue;
        }
        const sql = expression[dialect];
        if (sql.trim().length === 0) continue;
        fields.push(sql);
      }
      if (index.opclass !== undefined && fields.length === 1) {
        fields[0] = `${fields[0]} ${index.opclass}`;
      }
      indexes.set(index.name, {
        name: index.name,
        table: name,
        unique: index.unique === true,
        fields: fields.map(canonicalFragment),
        where:
          index.where === undefined ? null : canonicalFragment(dialectArm(index.where, dialect)),
        method: index.method ?? 'btree',
      });
    }
  }

  const rawBlocks = [...emitted.flatMap((table) => table.raw ?? []), ...(schema.raw ?? [])];
  for (const raw of rawBlocks) {
    if (raw.dialect !== 'both' && raw.dialect !== dialect) continue;
    const text = stripComments(raw.sql).trim();
    if (/^CREATE\s+VIRTUAL\s+TABLE\b/i.test(text)) {
      const name = virtualTableName(text);
      if (name !== null) fts.set(name, canonicalRawObject(raw.sql));
      continue;
    }
    if (/^CREATE\s+(?:TEMP\s+|TEMPORARY\s+)?TRIGGER\b/i.test(text)) {
      const name = triggerName(text);
      if (name === null) continue;
      const on = /\bON\s+(?:"([^"]+)"|([A-Za-z_][A-Za-z0-9_]*))/i.exec(text);
      triggers.set(name, {
        name,
        table: on?.[1] ?? on?.[2] ?? '',
        sql: canonicalRawObject(raw.sql),
      });
    }
  }

  return {
    dialect,
    tables,
    indexes,
    triggers,
    fts,
    constraints: [],
    counts: {
      tables: tables.size,
      indexes: indexes.size,
      triggers: triggers.size,
      fts: fts.size,
    },
  };
}

function virtualTableName(sql: string): string | null {
  const match =
    /^CREATE\s+VIRTUAL\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:"([^"]+)"|([A-Za-z_][A-Za-z0-9_]*))/i.exec(
      sql,
    );
  return match?.[1] ?? match?.[2] ?? null;
}

function triggerName(sql: string): string | null {
  const match =
    /^CREATE\s+(?:TEMP\s+|TEMPORARY\s+)?TRIGGER\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:"([^"]+)"|([A-Za-z_][A-Za-z0-9_]*))/i.exec(
      sql,
    );
  return match?.[1] ?? match?.[2] ?? null;
}

// ---------------------------------------------------------------------------
// SQLite introspection
// ---------------------------------------------------------------------------

/** Minimal better-sqlite3 / node:sqlite surface used by `inspectSqlite`. */
export interface SqliteLikeDatabase {
  prepare(sql: string): { all(...params: unknown[]): unknown[] };
}

interface SqliteMasterRow {
  type: string;
  name: string;
  tbl_name: string;
  sql: string | null;
}

interface SqliteForeignKeyRow {
  id: number;
  seq: number;
  table: string;
  from: string;
  to: string | null;
  on_update: string;
  on_delete: string;
}

interface SqliteGeneratedColumn {
  expression: string;
  stored: boolean;
}

interface SqliteTableFlags {
  autoIncrement: boolean;
  withoutRowid: boolean;
  strict: boolean;
}

/** FTS5 / FTS3 shadow table suffixes; only skipped below their virtual table. */
const FTS_SHADOW_SUFFIX = /_(data|idx|content|docsize|config|segments|segdir)$/;

/**
 * Introspects a SQLite database through read-only pragmas and `sqlite_master`.
 * Only `prepare(...).all()` is used, so both better-sqlite3 and node:sqlite
 * work. FTS shadow tables are ignored unless their virtual table is missing.
 */
export function inspectSqlite(db: SqliteLikeDatabase): ActualSchema {
  const master = db
    .prepare("select type, name, tbl_name, sql from sqlite_master where name not like 'sqlite_%'")
    .all() as SqliteMasterRow[];

  const virtualNames: string[] = [];
  for (const row of master) {
    if (row.type === 'table' && row.sql !== null && isVirtualTableSql(row.sql)) {
      virtualNames.push(row.name);
    }
  }
  const isShadow = (name: string): boolean =>
    FTS_SHADOW_SUFFIX.test(name) && virtualNames.some((base) => name.startsWith(`${base}_`));

  const tables = new Map<string, TableSnapshot>();
  const fts = new Map<string, string>();
  const tableNames = new Set<string>();
  for (const row of master) {
    if (row.type !== 'table' || row.sql === null) continue;
    if (isVirtualTableSql(row.sql)) {
      fts.set(row.name, canonicalRawObject(row.sql));
      continue;
    }
    if (isShadow(row.name)) continue;
    tableNames.add(row.name);

    const xinfo = db.prepare(`pragma table_xinfo(${quoteSqliteString(row.name)})`).all() as Array<{
      name: string;
      type: string;
      notnull: number;
      dflt_value: string | null;
      pk: number;
      hidden: number;
    }>;
    const tableInfo = db
      .prepare(`pragma table_info(${quoteSqliteString(row.name)})`)
      .all() as Array<{ name: string; pk: number }>;
    const primaryKey = tableInfo
      .filter((column) => column.pk > 0)
      .sort((a, b) => a.pk - b.pk)
      .map((column) => column.name);

    const generated = extractGeneratedColumns(row.sql);
    const columns: ColumnSnapshot[] = xinfo.map((column) => {
      const generatedColumn = generated.get(column.name);
      return {
        name: column.name,
        type: column.type.toUpperCase(),
        notNull: column.notnull === 1,
        default: column.dflt_value === null ? null : canonicalDefault(column.dflt_value),
        hidden: column.hidden,
        generatedExpression: generatedColumn?.expression ?? null,
        generatedStored: generatedColumn?.stored ?? null,
      };
    });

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

    const flags = extractTableFlags(row.sql);

    tables.set(row.name, {
      name: row.name,
      columns,
      primaryKey,
      uniques,
      foreignKeys: groupForeignKeys(
        db
          .prepare(`pragma foreign_key_list(${quoteSqliteString(row.name)})`)
          .all() as SqliteForeignKeyRow[],
      ),
      checks: extractChecks(row.sql).sort(),
      autoIncrement: flags.autoIncrement,
      withoutRowid: flags.withoutRowid,
      strict: flags.strict,
    });
  }

  const indexes = new Map<string, IndexSnapshot>();
  for (const row of master) {
    if (row.type !== 'index' || row.sql === null) continue;
    if (!tableNames.has(row.tbl_name)) continue;
    const index = parseIndexSql(row.sql);
    if (index === null) {
      throw new Error(`parity: cannot parse index SQL: ${row.sql}`);
    }
    indexes.set(index.name, {
      name: index.name,
      table: row.tbl_name,
      unique: index.unique,
      fields: index.fields,
      where: index.where,
      method: 'btree',
    });
  }

  const triggers = new Map<string, TriggerSnapshot>();
  for (const row of master) {
    if (row.type !== 'trigger' || row.sql === null) continue;
    const on = /\bON\s+(?:"([^"]+)"|([A-Za-z_][A-Za-z0-9_]*))/i.exec(stripComments(row.sql));
    triggers.set(row.name, {
      name: row.name,
      table: on?.[1] ?? on?.[2] ?? '',
      sql: canonicalRawObject(row.sql),
    });
  }

  return {
    dialect: 'sqlite',
    tables,
    indexes,
    triggers,
    fts,
    constraints: [],
    counts: {
      tables: tables.size,
      indexes: indexes.size,
      triggers: triggers.size,
      fts: fts.size,
    },
  };
}

function groupForeignKeys(rows: SqliteForeignKeyRow[]): string[] {
  const groups = new Map<number, SqliteForeignKeyRow[]>();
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
        ordered.map((row) => row.to ?? '').join(','),
        first.on_update.toUpperCase(),
        first.on_delete.toUpperCase(),
      ].join('|');
    })
    .sort();
}

interface ParsedIndex {
  name: string;
  unique: boolean;
  fields: string[];
  where: string | null;
}

function parseIndexSql(sql: string): ParsedIndex | null {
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

/** All generated columns of one `CREATE TABLE`, with canonical expressions. */
function extractGeneratedColumns(createTableSql: string): Map<string, SqliteGeneratedColumn> {
  const generated = new Map<string, SqliteGeneratedColumn>();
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

function parseGeneratedColumn(
  part: string,
): { name: string; column: SqliteGeneratedColumn } | null {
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

function generatedClause(text: string, open: number): SqliteGeneratedColumn | null {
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

function extractTableFlags(sql: string): SqliteTableFlags {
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

/**
 * Canonical default expression. SQLite drops a redundant outer parenthesis
 * pair when it stores `dflt_value` (`DEFAULT (0)` comes back as `0`), so both
 * sides lose whole-expression parentheses before comparing. This is
 * semantically neutral for a DEFAULT expression and applies to SQLite and
 * PostgreSQL snapshots alike.
 */
function canonicalDefault(sql: string): string {
  let text = canonicalFragment(sql);
  while (text.startsWith('(') && matchParen(text, 0) === text.length - 1) {
    text = text.slice(1, -1).trim();
  }
  return text;
}

/**
 * Canonical raw-object text for FTS virtual tables and triggers. SQLite drops
 * `IF NOT EXISTS` from the stored `sqlite_master.sql`, and the parity rules
 * treat it as explicitly redundant, so both sides lose it here.
 */
function canonicalRawObject(sql: string): string {
  return canonicalFragment(sql)
    .replace(/^create virtual table if not exists /, 'create virtual table ')
    .replace(/^create (?:temp |temporary )?trigger if not exists /, (match) =>
      match.replace(/\s+if not exists\b/, ''),
    );
}

/** All `CHECK (...)` expressions of one `CREATE TABLE` (column and table level). */ function extractChecks(
  createTableSql: string,
): string[] {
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
// PostgreSQL introspection
// ---------------------------------------------------------------------------

/** Driver-agnostic query function: returns the rows of one statement. */
export type PostgresQuery = (
  sql: string,
  params?: unknown[],
) => Promise<Array<Record<string, unknown>>>;

export interface InspectPostgresOptions {
  /** Schema to introspect. */
  schema: string;
  /**
   * Replace the schema name with `<schema>` in canonical constraint / index /
   * trigger text, so two throwaway schemas can be compared (default: true).
   */
  normalizeSchemaName?: boolean;
}

/**
 * Introspects one PostgreSQL schema through `information_schema` and
 * `pg_catalog`. Read-only; the caller owns the connection and any schema
 * isolation.
 */
export async function inspectPostgres(
  query: PostgresQuery,
  options: InspectPostgresOptions,
): Promise<ActualSchema> {
  const normalizeSchemaName = options.normalizeSchemaName ?? true;
  const literal = quotePgLiteral(options.schema);
  const normalize = (sql: string): string => {
    const canonical = canonicalFragment(sql);
    return normalizeSchemaName ? canonical.replaceAll(options.schema, '<schema>') : canonical;
  };

  const tables = (
    await query(
      `select table_name from information_schema.tables ` +
        `where table_schema = ${literal} and table_type = 'BASE TABLE'`,
    )
  ).map((row) => String(row.table_name));

  const columnRows = await query(
    `select table_name, column_name, data_type, udt_name, is_nullable, column_default,
            is_identity, identity_generation, is_generated, generation_expression
       from information_schema.columns
      where table_schema = ${literal}`,
  );
  const columnsByTable = new Map<string, ColumnSnapshot[]>();
  for (const row of columnRows) {
    const table = String(row.table_name);
    const column: ColumnSnapshot = {
      name: String(row.column_name),
      type: String(row.udt_name),
      notNull: String(row.is_nullable) === 'NO',
      default: row.column_default === null ? null : normalize(String(row.column_default)),
      hidden: 0,
      generatedExpression:
        row.generation_expression === null ? null : normalize(String(row.generation_expression)),
      generatedStored: row.generation_expression === null ? null : true,
      dataType: String(row.data_type),
      udtName: String(row.udt_name),
      nullable: String(row.is_nullable),
      identity: String(row.is_identity),
      identityGeneration: row.identity_generation === null ? null : String(row.identity_generation),
      generated: String(row.is_generated),
      generationExpression:
        row.generation_expression === null ? null : normalize(String(row.generation_expression)),
    };
    const list = columnsByTable.get(table);
    if (list === undefined) columnsByTable.set(table, [column]);
    else list.push(column);
  }

  const constraintRows = await query(
    `select t.relname as table_name, c.contype,
            pg_get_constraintdef(c.oid, true) as definition
       from pg_constraint c
       join pg_class t on c.conrelid = t.oid
       join pg_namespace n on t.relnamespace = n.oid
      where n.nspname = ${literal}
        and c.contype <> 'n'`,
  );
  const constraints: string[] = [];
  for (const row of constraintRows) {
    constraints.push(
      `${String(row.table_name)}|${String(row.contype)}|${normalize(String(row.definition))}`,
    );
  }

  // Only explicitly named indexes: primary-key / UNIQUE-constraint indexes
  // are part of `pg_constraint` and are compared there. This matches the
  // "indexes" count of the migration baselines (CREATE INDEX statements).
  const indexRows = await query(
    `select c.relname as indexname, pg_get_indexdef(c.oid, 0, true) as indexdef
       from pg_class c
       join pg_namespace n on c.relnamespace = n.oid
      where n.nspname = ${literal} and c.relkind = 'i'
        and not exists (select 1 from pg_constraint con where con.conindid = c.oid)`,
  );
  const indexes = new Map<string, IndexSnapshot>();
  for (const row of indexRows) {
    const name = String(row.indexname);
    indexes.set(name, {
      name,
      table: '',
      unique: /^\s*CREATE\s+UNIQUE\s+INDEX/i.test(String(row.indexdef)),
      fields: [],
      where: null,
      method: 'btree',
      definition: normalize(String(row.indexdef)),
    });
  }

  const triggerRows = await query(
    `select t.tgname, pg_get_triggerdef(t.oid, true) as definition,
            pg_get_functiondef(p.oid) as function
       from pg_trigger t
       join pg_class c on t.tgrelid = c.oid
       join pg_namespace n on c.relnamespace = n.oid
       join pg_proc p on t.tgfoid = p.oid
      where n.nspname = ${literal} and not t.tgisinternal`,
  );
  const triggers = new Map<string, TriggerSnapshot>();
  for (const row of triggerRows) {
    triggers.set(String(row.tgname), {
      name: String(row.tgname),
      definition: normalize(String(row.definition)),
      function: normalize(String(row.function)),
    });
  }

  const tableMap = new Map<string, TableSnapshot>();
  for (const name of tables) {
    tableMap.set(name, {
      name,
      columns: columnsByTable.get(name) ?? [],
      primaryKey: [],
      uniques: [],
      foreignKeys: [],
      checks: [],
      autoIncrement: false,
      withoutRowid: false,
      strict: false,
    });
  }

  return {
    dialect: 'postgres',
    tables: tableMap,
    indexes,
    triggers,
    fts: new Map(),
    constraints,
    counts: {
      tables: tableMap.size,
      indexes: indexes.size,
      triggers: triggers.size,
      fts: 0,
    },
  };
}

function quotePgLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

// ---------------------------------------------------------------------------
// Diff
// ---------------------------------------------------------------------------

/**
 * Compares two normalized snapshots. `expected` is the reference (the frozen
 * migration baseline), `actual` is the model side; messages name the second
 * argument "model", matching the reviewed S1 helper semantics.
 *
 * SQLite snapshots compare tables, columns, constraints, indexes, triggers and
 * FTS tables. PostgreSQL snapshots compare tables, columns, `pg_constraint`
 * definitions, explicit indexes and triggers (the two snapshots are normally
 * both introspected, one from the migrations and one from the emitted DDL).
 */
export function diffSchemas(
  expected: SchemaSnapshot,
  actual: SchemaSnapshot,
  options: { label?: string } = {},
): SchemaDiff[] {
  if (expected.dialect !== actual.dialect) {
    throw new Error(`parity: cannot compare ${expected.dialect} with ${actual.dialect}`);
  }
  const label = options.label ?? '';
  const problems =
    expected.dialect === 'sqlite'
      ? diffSqliteSnapshots(label, expected, actual)
      : diffPostgresSnapshots(label, expected, actual);
  return problems;
}

function diffSqliteSnapshots(
  store: string,
  expected: SchemaSnapshot,
  actual: SchemaSnapshot,
): SchemaDiff[] {
  const problems: string[] = [];
  const prefix = store.length > 0 ? `${store}.` : '';
  for (const name of expected.tables.keys()) {
    if (!actual.tables.has(name)) problems.push(`${prefix}${name}: table missing from model`);
  }
  for (const name of actual.tables.keys()) {
    if (!expected.tables.has(name)) problems.push(`${prefix}${name}: table only in model`);
  }
  for (const [name, expectedTable] of expected.tables) {
    const actualTable = actual.tables.get(name);
    if (actualTable === undefined) continue;
    compareSqliteTable(prefix + name, expectedTable, actualTable, problems);
  }
  for (const [name, expectedIndex] of expected.indexes) {
    const actualIndex = actual.indexes.get(name);
    if (actualIndex === undefined) {
      problems.push(`${prefix}${expectedIndex.table}: index "${name}" missing from model`);
      continue;
    }
    if (actualIndex.table !== expectedIndex.table) {
      problems.push(
        `${prefix}${expectedIndex.table}: index "${name}" is on "${actualIndex.table}" in the model`,
      );
    }
    if (actualIndex.unique !== expectedIndex.unique) {
      problems.push(
        `${prefix}${expectedIndex.table}: index "${name}" unique ${expectedIndex.unique} vs ${actualIndex.unique}`,
      );
    }
    if (actualIndex.fields.join(', ') !== expectedIndex.fields.join(', ')) {
      problems.push(
        `${prefix}${expectedIndex.table}: index "${name}" fields [${expectedIndex.fields.join(', ')}] ` +
          `vs [${actualIndex.fields.join(', ')}]`,
      );
    }
    if (actualIndex.where !== expectedIndex.where) {
      problems.push(
        `${prefix}${expectedIndex.table}: index "${name}" WHERE ${expectedIndex.where ?? '(none)'} ` +
          `vs ${actualIndex.where ?? '(none)'}`,
      );
    }
  }
  for (const [name, actualIndex] of actual.indexes) {
    if (!expected.indexes.has(name)) {
      problems.push(`${prefix}${actualIndex.table}: index "${name}" only in model`);
    }
  }
  for (const [name, expectedTrigger] of expected.triggers) {
    const actualTrigger = actual.triggers.get(name);
    if (actualTrigger === undefined) {
      problems.push(`${prefix.slice(0, -1)}: trigger "${name}" missing from model`);
      continue;
    }
    if (actualTrigger.table !== expectedTrigger.table) {
      problems.push(
        `${prefix.slice(0, -1)}: trigger "${name}" on "${expectedTrigger.table}" vs "${actualTrigger.table}"`,
      );
    }
    if (actualTrigger.sql !== expectedTrigger.sql) {
      problems.push(`${prefix.slice(0, -1)}: trigger "${name}" SQL differs`);
    }
  }
  for (const name of actual.triggers.keys()) {
    if (!expected.triggers.has(name)) {
      problems.push(`${prefix.slice(0, -1)}: trigger "${name}" only in model`);
    }
  }
  for (const [name, expectedFts] of expected.fts) {
    const actualFts = actual.fts.get(name);
    if (actualFts === undefined) {
      problems.push(`${prefix.slice(0, -1)}: FTS table "${name}" missing from model`);
      continue;
    }
    if (actualFts !== expectedFts) {
      problems.push(`${prefix.slice(0, -1)}: FTS table "${name}" DDL differs`);
    }
  }
  for (const name of actual.fts.keys()) {
    if (!expected.fts.has(name)) {
      problems.push(`${prefix.slice(0, -1)}: FTS table "${name}" only in model`);
    }
  }
  return problems;
}

function compareSqliteTable(
  label: string,
  expected: TableSnapshot,
  actual: TableSnapshot,
  problems: string[],
): void {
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
  const expectedGenerated = new Map(
    expected.columns
      .filter((column) => column.generatedExpression !== null)
      .map((column) => [column.name, column]),
  );
  const actualGenerated = new Map(
    actual.columns
      .filter((column) => column.generatedExpression !== null)
      .map((column) => [column.name, column]),
  );
  for (const [name, generated] of expectedGenerated) {
    const other = actualGenerated.get(name);
    if (other === undefined) {
      if (actualColumns.has(name)) problems.push(`${label}.${name}: generated column missing`);
      continue;
    }
    if (generated.generatedExpression !== other.generatedExpression) {
      problems.push(
        `${label}.${name}: generated expression ${generated.generatedExpression} vs ${other.generatedExpression}`,
      );
    }
    if (generated.generatedStored !== other.generatedStored) {
      problems.push(
        `${label}.${name}: generated storage ${generated.generatedStored ? 'STORED' : 'VIRTUAL'} ` +
          `vs ${other.generatedStored ? 'STORED' : 'VIRTUAL'}`,
      );
    }
  }
  for (const name of actualGenerated.keys()) {
    if (!expectedGenerated.has(name))
      problems.push(`${label}.${name}: generated column only in model`);
  }
  if (expected.autoIncrement !== actual.autoIncrement) {
    problems.push(`${label}: autoIncrement ${expected.autoIncrement} vs ${actual.autoIncrement}`);
  }
  if (expected.withoutRowid !== actual.withoutRowid) {
    problems.push(`${label}: withoutRowid ${expected.withoutRowid} vs ${actual.withoutRowid}`);
  }
  if (expected.strict !== actual.strict) {
    problems.push(`${label}: strict ${expected.strict} vs ${actual.strict}`);
  }
}

function diffPostgresSnapshots(
  store: string,
  expected: SchemaSnapshot,
  actual: SchemaSnapshot,
): SchemaDiff[] {
  const problems: string[] = [];
  for (const name of expected.tables.keys()) {
    if (!actual.tables.has(name)) problems.push(`${store}.${name}: table missing from model`);
  }
  for (const name of actual.tables.keys()) {
    if (!expected.tables.has(name)) problems.push(`${store}.${name}: table only in model`);
  }
  const expectedColumns = new Map<string, ColumnSnapshot>();
  const actualColumns = new Map<string, ColumnSnapshot>();
  for (const [table, snapshot] of expected.tables) {
    for (const column of snapshot.columns) expectedColumns.set(`${table}.${column.name}`, column);
  }
  for (const [table, snapshot] of actual.tables) {
    for (const column of snapshot.columns) actualColumns.set(`${table}.${column.name}`, column);
  }
  for (const [key, column] of expectedColumns) {
    const other = actualColumns.get(key);
    if (other === undefined) {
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
      if (column[property] !== other[property]) {
        problems.push(
          `${store}.${key}: ${property} ${JSON.stringify(column[property])} ` +
            `vs ${JSON.stringify(other[property])}`,
        );
      }
    }
  }
  for (const key of actualColumns.keys()) {
    if (!expectedColumns.has(key)) problems.push(`${store}.${key}: column only in model`);
  }

  const expectedConstraints = new Set(expected.constraints);
  const actualConstraints = new Set(actual.constraints);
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

  for (const [name, index] of expected.indexes) {
    const other = actual.indexes.get(name);
    if (other === undefined) {
      problems.push(`${store}.index "${name}": missing from model`);
      continue;
    }
    if (other.definition !== index.definition) {
      problems.push(`${store}.index "${name}": definition differs`);
    }
  }
  for (const name of actual.indexes.keys()) {
    if (!expected.indexes.has(name)) problems.push(`${store}.index "${name}": only in model`);
  }

  for (const [name, trigger] of expected.triggers) {
    const other = actual.triggers.get(name);
    if (other === undefined) {
      problems.push(`${store}.trigger "${name}": missing from model`);
      continue;
    }
    if (other.definition !== trigger.definition) {
      problems.push(`${store}.trigger "${name}": definition differs`);
    }
    if (other.function !== trigger.function) {
      problems.push(`${store}.trigger "${name}": function differs`);
    }
  }
  for (const name of actual.triggers.keys()) {
    if (!expected.triggers.has(name)) problems.push(`${store}.trigger "${name}": only in model`);
  }
  return problems;
}
