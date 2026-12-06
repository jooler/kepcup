/**
 * Dialect-independent schema model (Plan A S0).
 *
 * One logical definition drives both the SQLite and the PostgreSQL DDL: tables
 * and columns, their constraints and indexes, plus the dialect selectors the
 * baseline needs (`scope`, `names`, `dialects`, `sqlType`). The model only
 * describes structure; migration operations, bootstrap and parity checking are
 * later slices. `RawDef` is the escape hatch for constructs that have no
 * portable representation (FTS5 virtual tables, triggers, extensions, ...).
 *
 * Everything here is plain data. No runtime dependency, no import of
 * `@kepcup/core`.
 */

/** Storage dialect a definition is emitted for. */
export type Dialect = 'sqlite' | 'postgres';

/**
 * Logical column type. The physical type is selected per dialect by
 * `logicalTypeSql` (see `dialects.ts`):
 *
 * - SQLite: text/blob/json -> TEXT, int/bigint/bool01/timestampMs -> INTEGER,
 *   real -> REAL.
 * - PostgreSQL: text/json -> TEXT, int/bool01 -> INTEGER, bigint/timestampMs ->
 *   BIGINT, real -> DOUBLE PRECISION, blob -> BYTEA.
 */
export type LogicalType =
  'text' | 'int' | 'bigint' | 'real' | 'blob' | 'json' | 'bool01' | 'timestampMs';

/**
 * SQL snippet that may differ per dialect. A plain string is used verbatim for
 * both dialects; the object form picks the matching field.
 */
export type DialectExpression = string | { sqlite: string; postgres: string };

/** `ON DELETE` / `ON UPDATE` referential actions. */
export type ReferentialAction = 'cascade' | 'restrict' | 'set null' | 'set default' | 'no action';

/** Target of a foreign key. A missing `columns` means the target primary key. */
export interface ForeignKeyRef {
  table: string;
  columns?: string[];
  onDelete?: ReferentialAction;
  onUpdate?: ReferentialAction;
  /** Optional constraint name (table-level foreign keys only). */
  name?: string;
}

/** Table-level (possibly composite) foreign key. */
export interface ForeignKeyDef {
  /** Optional constraint name. */
  name?: string;
  /** Local columns, in target-column order. */
  columns: string[];
  /** Target table and columns. */
  references: ForeignKeyRef;
}

/** Named or unnamed table-level check constraint. */
export interface CheckDef {
  name?: string;
  expression: DialectExpression;
}

/**
 * Generated (computed) column expression.
 *
 * SQLite supports `STORED` (default) and `VIRTUAL`; PostgreSQL (before 18)
 * only supports `STORED`, so `stored: false` is rejected for PostgreSQL.
 */
export interface GeneratedDef {
  expression: DialectExpression;
  /** Defaults to `true` (STORED). */
  stored?: boolean;
}

/** Values accepted by a `literal` default. */
export type LiteralValue = string | number | bigint | boolean | null;

/**
 * Column default.
 *
 * - `literal`: rendered with proper quoting (`true`/`false` become `1`/`0`,
 *   because `bool01` is an INTEGER flag on both dialects).
 * - `nowMs`: current UTC time in milliseconds. PostgreSQL uses
 *   `(extract(epoch from now()) * 1000)::bigint`; SQLite uses the same
 *   `julianday` expression as the existing `messages_touch_updated_at`
 *   trigger, configurable to the `strftime('%s')` form.
 * - `sql`: raw per-dialect SQL, emitted after `DEFAULT` unchanged (include
 *   parentheses yourself when the expression needs them).
 */
export type DefaultExpr =
  | { kind: 'literal'; value: LiteralValue }
  | { kind: 'nowMs' }
  | { kind: 'sql'; sqlite: string; postgres: string };

/** A column definition. */
export interface ColumnDef {
  name: string;
  type: LogicalType;
  /**
   * Physical type override (for example `TSVECTOR` or `vector(1536)`). Both
   * arms are required even when `TableDef.dialects` excludes one side: a
   * column that is emitted in both dialects must have a usable type in both.
   */
  sqlType?: DialectExpression;
  notNull?: boolean;
  /**
   * Single-column primary key when used on one column, or one member of a
   * composite primary key when several columns set it. Cannot be combined
   * with `TableDef.primaryKey`.
   */
  primaryKey?: boolean;
  /**
   * SQLite `INTEGER PRIMARY KEY AUTOINCREMENT` / PostgreSQL identity primary
   * key. Requires `primaryKey: true` on this column (a table-level primaryKey
   * cannot express SQLite AUTOINCREMENT).
   */
  autoIncrement?: boolean;
  /** Inline single-column `UNIQUE` constraint. */
  unique?: boolean;
  default?: DefaultExpr;
  /** Inline `CHECK (...)` constraint. */
  check?: DialectExpression;
  /** Inline single-column foreign key (`REFERENCES ...`). */
  references?: ForeignKeyRef;
  /** Computed column. Mutually exclusive with `default`. */
  generated?: GeneratedDef;
  /**
   * The logical column maps to SQLite's implicit `rowid`: it contributes no
   * column to SQLite DDL, and becomes `BIGINT GENERATED ALWAYS AS IDENTITY`
   * on PostgreSQL. Integer-like type required; at most one per table. Only
   * `name` / `type` are allowed — the implicit rowid is already unique and
   * non-null, and other constraints would disappear from the SQLite DDL.
   * PostgreSQL row objects therefore gain a `rowid` property that a SQLite
   * `select *` does not have; queries must not rely on an exact column set.
   */
  rowidAlias?: boolean;
}

/** PostgreSQL index access method. SQLite only supports the default btree. */
export type IndexMethod = 'btree' | 'gin' | 'hnsw';

/**
 * One indexed field.
 *
 * `columns` entries are quoted identifiers; `expressions` entries are raw SQL
 * fragments (for example `seq desc` or a function call). A dialect expression
 * that resolves to an empty string is skipped for that dialect, which lets an
 * index add a PostgreSQL-only expression without breaking the SQLite DDL.
 */
export type IndexField = string | DialectExpression;

/** An index that belongs to a table. */
export interface IndexDef {
  name: string;
  /** Plain column names; quoted by the emitter. */
  columns?: string[];
  /** Raw SQL expressions, appended after `columns`. */
  expressions?: IndexField[];
  unique?: boolean;
  /** Partial-index predicate, either shared or per dialect. */
  where?: DialectExpression;
  /** Defaults to btree. `gin` / `hnsw` are PostgreSQL-only. */
  method?: IndexMethod;
  /** PostgreSQL operator class, appended to a single indexed field. */
  opclass?: string;
}

/** Raw SQL emitted for one or both dialects (FTS, triggers, extensions, ...). */
export interface RawDef {
  dialect: Dialect | 'both';
  sql: string;
}

/**
 * Tenant scope of a shared PostgreSQL table.
 *
 * SQLite opens one file per tenant, so the column does not exist there. The
 * author writes the single-tenant view (no tenant column); PostgreSQL gets
 * the column prepended and every key / index gets it as a prefix.
 */
export interface TableScope {
  /** Tenant column added on PostgreSQL, for example `bot_id`. */
  column: string;
  /** Physical type. Only `text` is supported today. */
  type?: 'text';
}

/**
 * Per-dialect physical table names. `TableDef.name` stays the logical name
 * used by foreign keys and by the model itself.
 */
export interface TableNames {
  sqlite?: string;
  postgres?: string;
}

/** A logical table. */
export interface TableDef {
  name: string;
  /** Physical table name to use instead of `name` for a dialect. */
  names?: TableNames;
  /**
   * Dialects this table exists in. Omitted means both. A table excluded from
   * a dialect contributes no table, index or raw block there (`createTableSql`
   * returns an empty array).
   */
  dialects?: Dialect[];
  /**
   * Shared PostgreSQL table: the tenant column is synthesized on PostgreSQL
   * and prefixed to keys / indexes. SQLite emits the table unchanged.
   */
  scope?: TableScope;
  columns: ColumnDef[];
  /**
   * Table-level primary key (including composite keys). Omit when the
   * columns carry `primaryKey: true`.
   */
  primaryKey?: string[];
  /** Table-level (`UNIQUE (...)`) constraints. */
  unique?: string[][];
  foreignKeys?: ForeignKeyDef[];
  checks?: CheckDef[];
  indexes?: IndexDef[];
  /**
   * SQLite `WITHOUT ROWID`. Ignored for PostgreSQL, which has no rowid. The
   * table must have a primary key.
   */
  withoutRowid?: boolean;
  /** Extra SQL emitted after the table and its indexes, in listed order. */
  raw?: RawDef[];
}

/**
 * A whole schema. `tables` may be empty (a schema may consist only of raw
 * objects such as FTS5 virtual tables); top-level `raw` blocks are emitted
 * after every table, in declaration order.
 */
export interface SchemaDef {
  tables: TableDef[];
  raw?: RawDef[];
}
