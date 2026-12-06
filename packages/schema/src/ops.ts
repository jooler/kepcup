/**
 * Migration operations (Plan A S2).
 *
 * A `MigrationSpec` describes one migration as a list of logical operations.
 * `createMigrationSql` renders it for SQLite or PostgreSQL deterministically;
 * the per-dialect SQL lives in `sqlite-alter.ts` / `postgres-alter.ts`, model
 * validation and column rendering are reused from `emit.ts`, and S3 owns file
 * naming / version ordering / `--check`.
 *
 * The operation list is an **immutable snapshot**: `createTable` and
 * `rebuildTable` embed the complete `TableDef` inline. Do not point them at a
 * live model that later changes — the migration file must keep emitting the
 * same SQL when an unrelated part of the model evolves.
 *
 * Layout: each operation is preceded by `-- <kind>: <table>`; statements are
 * separated by one blank line; the result ends with exactly one newline. When
 * `requiresForeignKeysOff` is set and the dialect is SQLite, the file starts
 * with `-- kepcup:foreign-keys=off` (the `runMigrations` directive) followed
 * by a blank line.
 */

import { assertDialect, quoteIdentifier, type EmitOptions } from './dialects.js';
import {
  physicalTableNameForOps,
  tableEmitsDialectForOps,
  validateTableDefForOps,
} from './emit.js';
import { SchemaError } from './errors.js';
import type { ColumnDef, Dialect, IndexDef, TableDef } from './model.js';
import { createPostgresOperationSql } from './postgres-alter.js';
import {
  createSqliteOperationSql,
  resolveCopyMappings,
  sqliteTempTableName,
} from './sqlite-alter.js';

/** One logical change. `createTable` / `rebuildTable` inline a full `TableDef`. */
export type Operation =
  | { kind: 'createTable'; table: TableDef }
  | { kind: 'dropTable'; table: string }
  | { kind: 'addColumn'; table: string; column: ColumnDef }
  | { kind: 'dropColumn'; table: string; column: string }
  | { kind: 'renameColumn'; table: string; from: string; to: string }
  | { kind: 'renameTable'; from: string; to: string }
  | { kind: 'createIndex'; table: string; index: IndexDef }
  | { kind: 'dropIndex'; name: string }
  | {
      kind: 'rebuildTable';
      /** Complete new definition, not a reference to a live model. */
      table: TableDef;
      /** Old-table values for the new table; defaults to same-name copies. */
      copy?: CopyMapping[];
      /** PostgreSQL equivalent changes; required on the PostgreSQL side. */
      postgres?: Operation[];
    }
  | { kind: 'raw'; dialect: Dialect | 'both'; sql: string };

/** Old-table value for one new-table column in a `rebuildTable`. */
export interface CopyMapping {
  /** New table column name. */
  column: string;
  /** Raw SQL expression read from the old table; omitted means the same name. */
  from?: string;
}

/** Which migration store (`user_version` sequence) a spec belongs to. */
export type MigrationStore = 'main' | 'runs' | 'memory' | 'wiki' | 'team';

/** One migration file, independent of its SQL dialect. */
export interface MigrationSpec {
  /** File name stem (`^\d{4}_[a-z0-9_]+\.sql$` body), snake_case. */
  name: string;
  /** Per-dialect version inside the store; positive integers. */
  versions: { sqlite: number; postgres: number };
  store: MigrationStore;
  /** SQLite files that need `PRAGMA foreign_keys = OFF` start with the directive. */
  requiresForeignKeysOff?: boolean;
  /** Operations in execution order; the emitter never reorders or merges them. */
  operations: Operation[];
}

const MIGRATION_NAME = /^[a-z0-9_]+$/;
const STORES = new Set<string>(['main', 'runs', 'memory', 'wiki', 'team']);
const RAW_DIALECTS = new Set<string>(['sqlite', 'postgres', 'both']);

function assertIdentifier(value: unknown, what: string): asserts value is string {
  if (typeof value !== 'string') {
    throw new SchemaError(`${what} must be a string`);
  }
  if (value.trim().length === 0) {
    throw new SchemaError(`${what} must not be empty`);
  }
  quoteIdentifier(value);
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

function validateVersion(spec: MigrationSpec, dialect: Dialect): void {
  const value = spec.versions?.[dialect];
  if (!isPositiveInteger(value)) {
    throw new SchemaError(
      `Migration "${String(spec.name)}" ${dialect} version must be a positive integer`,
    );
  }
}

/**
 * Validate one operation's structure, table definitions and `copy` mappings.
 * Dialect-specific restrictions (e.g. SQLite's `ADD COLUMN` limits) are left
 * to the dialect emitters so a PostgreSQL-only spec is not rejected early.
 */
function validateOperation(op: Operation, where: string): void {
  if (op === null || typeof op !== 'object') {
    throw new SchemaError(`${where} must be an object`);
  }
  switch (op.kind) {
    case 'createTable':
      if (op.table === null || typeof op.table !== 'object') {
        throw new SchemaError(`${where} createTable needs a table definition`);
      }
      validateTableDefForOps(op.table);
      return;
    case 'dropTable':
      assertIdentifier(op.table, `${where} dropTable table`);
      return;
    case 'addColumn':
      assertIdentifier(op.table, `${where} addColumn table`);
      if (op.column === null || typeof op.column !== 'object') {
        throw new SchemaError(`${where} addColumn needs a column definition`);
      }
      assertIdentifier(op.column.name, `${where} addColumn column name`);
      return;
    case 'dropColumn':
      assertIdentifier(op.table, `${where} dropColumn table`);
      assertIdentifier(op.column, `${where} dropColumn column`);
      return;
    case 'renameColumn':
      assertIdentifier(op.table, `${where} renameColumn table`);
      assertIdentifier(op.from, `${where} renameColumn from`);
      assertIdentifier(op.to, `${where} renameColumn to`);
      return;
    case 'renameTable':
      assertIdentifier(op.from, `${where} renameTable from`);
      assertIdentifier(op.to, `${where} renameTable to`);
      return;
    case 'createIndex':
      assertIdentifier(op.table, `${where} createIndex table`);
      if (op.index === null || typeof op.index !== 'object') {
        throw new SchemaError(`${where} createIndex needs an index definition`);
      }
      assertIdentifier(op.index.name, `${where} createIndex index name`);
      return;
    case 'dropIndex':
      assertIdentifier(op.name, `${where} dropIndex index name`);
      return;
    case 'rebuildTable': {
      if (op.table === null || typeof op.table !== 'object') {
        throw new SchemaError(`${where} rebuildTable needs a table definition`);
      }
      validateTableDefForOps(op.table);
      // Validates missing/duplicate/unknown/generated/rowidAlias mappings.
      resolveCopyMappings(op.table, op.copy);
      if (op.postgres !== undefined) {
        if (!Array.isArray(op.postgres)) {
          throw new SchemaError(`${where} rebuildTable postgres must be an array`);
        }
        if (op.postgres.length === 0) {
          throw new SchemaError(
            `${where} rebuildTable postgres must not be empty; omit it to fail explicitly`,
          );
        }
        for (const [index, nested] of op.postgres.entries()) {
          validateOperation(nested, `${where} rebuildTable postgres[${index}]`);
        }
      }
      return;
    }
    case 'raw':
      if (!RAW_DIALECTS.has(op.dialect)) {
        throw new SchemaError(`${where} raw has unknown dialect: ${String(op.dialect)}`);
      }
      if (typeof op.sql !== 'string' || op.sql.trim().length === 0) {
        throw new SchemaError(`${where} raw SQL must not be empty`);
      }
      return;
    default: {
      const unknown = op as { kind?: unknown };
      throw new SchemaError(`${where} has unknown operation kind: ${String(unknown.kind)}`);
    }
  }
}

/**
 * Rebuild temporary names are deterministic (`<name>__kepcup_new`). Two
 * rebuilds of the same table would generate the same name, and a real table
 * mentioned by the spec could already own that name; both are author errors.
 */
function validateTempTableNames(operations: readonly Operation[]): void {
  const temps = new Map<string, string>();
  const reserved = new Map<string, string>();
  const reserve = (name: string, owner: string): void => {
    if (!reserved.has(name)) reserved.set(name, owner);
  };

  for (const [index, op] of operations.entries()) {
    const where = `operation #${index + 1} (${op.kind})`;
    switch (op.kind) {
      case 'createTable':
        // A table excluded from SQLite does not exist in that database, so it
        // must not make a rebuild's temporary name look occupied.
        if (tableEmitsDialectForOps(op.table, 'sqlite')) {
          reserve(physicalTableNameForOps(op.table, 'sqlite'), where);
        }
        break;
      case 'rebuildTable': {
        reserve(physicalTableNameForOps(op.table, 'sqlite'), where);
        const temp = sqliteTempTableName(op.table);
        const previous = temps.get(temp);
        if (previous !== undefined) {
          throw new SchemaError(
            `Temporary table "${temp}" of ${where} is already generated by ${previous}`,
          );
        }
        temps.set(temp, where);
        break;
      }
      case 'dropTable':
        reserve(op.table, where);
        break;
      case 'renameTable':
        reserve(op.from, where);
        reserve(op.to, where);
        break;
      case 'addColumn':
      case 'dropColumn':
      case 'renameColumn':
      case 'createIndex':
        reserve(op.table, where);
        break;
      case 'dropIndex':
      case 'raw':
        break;
    }
  }

  for (const [temp, owner] of temps) {
    const conflict = reserved.get(temp);
    if (conflict !== undefined) {
      throw new SchemaError(
        `Temporary table "${temp}" of ${owner} collides with a table named by ${conflict}`,
      );
    }
  }
}

function validateSpec(spec: MigrationSpec): void {
  if (spec === null || typeof spec !== 'object') {
    throw new SchemaError('MigrationSpec must be an object');
  }
  if (typeof spec.name !== 'string' || !MIGRATION_NAME.test(spec.name)) {
    throw new SchemaError(
      `Migration name "${String(spec.name)}" must be non-empty snake_case (^[a-z0-9_]+$)`,
    );
  }
  if (spec.versions === null || typeof spec.versions !== 'object') {
    throw new SchemaError(`Migration "${spec.name}" must declare versions`);
  }
  validateVersion(spec, 'sqlite');
  validateVersion(spec, 'postgres');
  if (!STORES.has(spec.store)) {
    throw new SchemaError(`Migration "${spec.name}" has unknown store: ${String(spec.store)}`);
  }
  if (
    spec.requiresForeignKeysOff !== undefined &&
    typeof spec.requiresForeignKeysOff !== 'boolean'
  ) {
    throw new SchemaError(`Migration "${spec.name}" requiresForeignKeysOff must be a boolean`);
  }
  if (!Array.isArray(spec.operations) || spec.operations.length === 0) {
    throw new SchemaError(`Migration "${spec.name}" must have at least one operation`);
  }
  for (const [index, op] of spec.operations.entries()) {
    validateOperation(op, `operation #${index + 1}`);
  }
  validateTempTableNames(spec.operations);
}

/**
 * Comment that introduces one operation. Kept on its own line, deterministic
 * and free of line breaks even when an identifier contains one.
 */
function operationComment(op: Operation): string {
  let subject: string;
  switch (op.kind) {
    case 'renameTable':
      subject = `${op.from} -> ${op.to}`;
      break;
    case 'dropIndex':
      subject = op.name;
      break;
    case 'raw':
      subject = op.dialect;
      break;
    case 'createTable':
    case 'rebuildTable':
      subject = op.table.name;
      break;
    default:
      subject = op.table;
  }
  return `-- ${op.kind}: ${subject.replace(/[\r\n]+/g, ' ')}`;
}

function renderOperation(
  op: Operation,
  dialect: Dialect,
  options: EmitOptions,
  renderPostgresOperations: (operations: readonly Operation[]) => string[],
): string[] {
  const statements =
    dialect === 'sqlite'
      ? createSqliteOperationSql(op, options)
      : createPostgresOperationSql(op, options, renderPostgresOperations);
  if (statements.length === 0) return [];
  return [`${operationComment(op)}\n${statements.join('\n\n')}`];
}

/**
 * Render a migration spec for one dialect.
 *
 * Deterministic: the same spec and options produce the same string. The
 * operations run exactly in list order (no merging or reordering); each one is
 * introduced by a `-- <kind>: <table>` comment, statements are separated by a
 * blank line and the result ends with exactly one newline. A SQLite spec with
 * `requiresForeignKeysOff` starts with the `-- kepcup:foreign-keys=off` line.
 *
 * Throws `SchemaError` when the spec or an operation is invalid for the
 * dialect (for example `dropColumn` on SQLite, or a `rebuildTable` without a
 * `postgres` operation list when rendering PostgreSQL).
 */
export function createMigrationSql(
  spec: MigrationSpec,
  dialect: Dialect,
  options: EmitOptions = {},
): string {
  assertDialect(dialect);
  validateSpec(spec);

  const renderPostgresOperations = (operations: readonly Operation[]): string[] =>
    operations.flatMap((op) => renderOperation(op, 'postgres', options, renderPostgresOperations));

  const blocks = spec.operations.flatMap((op) =>
    renderOperation(op, dialect, options, renderPostgresOperations),
  );
  if (blocks.length === 0) return '';
  const preamble =
    dialect === 'sqlite' && spec.requiresForeignKeysOff ? '-- kepcup:foreign-keys=off\n\n' : '';
  return `${preamble}${blocks.join('\n\n')}\n`;
}
