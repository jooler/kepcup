/**
 * SQLite side of the migration ops (Plan A S2).
 *
 * SQLite's `ALTER TABLE` is deliberately small: it can rename a table or
 * column, add a column, and (since 3.35) drop a column. This package keeps the
 * conservative surface:
 *
 * - `addColumn` is emitted only when SQLite can actually apply it. The
 *   restrictions SQLite enforces are checked here instead of being left to
 *   runtime (no PRIMARY KEY / UNIQUE / AUTOINCREMENT, no rowid alias, no
 *   NOT NULL without a non-NULL default, no STORED generated column, no
 *   non-constant `nowMs` default).
 * - `dropColumn` is rejected. Dropping a column safely requires the whole new
 *   table definition, so authors express it as `rebuildTable` (the official
 *   12-step flow); silently emitting a `DROP COLUMN` would also drop the
 *   column's data on every existing tenant database.
 * - `rebuildTable` creates `<physical name>__kepcup_new`, copies the rows,
 *   drops the old table, renames the temporary table, then recreates the new
 *   definition's indexes and raw blocks.
 *
 * Output statements carry no trailing newline; `createMigrationSql` owns the
 * blank-line layout and the `-- kepcup:foreign-keys=off` preamble.
 */

import { quoteIdentifier, type EmitOptions } from './dialects.js';
import {
  createIndexSql,
  createTableSql,
  physicalTableNameForOps,
  rawSqlForOps,
  renderColumnDefinitionForOps,
  renderCreateTableStatementForOps,
  tableEmitsDialectForOps,
} from './emit.js';
import { SchemaError } from './errors.js';
import type { ColumnDef, TableDef } from './model.js';
import type { CopyMapping, Operation } from './ops.js';

/** Deterministic suffix of the rebuild's temporary table. */
export const REBUILD_TEMP_SUFFIX = '__kepcup_new';

/**
 * Temporary table name for a rebuild, derived from the SQLite physical name:
 * `<name>__kepcup_new`. Deterministic so two runs of the same spec emit
 * byte-identical SQL.
 */
export function sqliteTempTableName(table: TableDef): string {
  return `${physicalTableNameForOps(table, 'sqlite')}${REBUILD_TEMP_SUFFIX}`;
}

/** One resolved copy entry: target column and the old-table SELECT expression. */
export interface ResolvedCopy {
  /** Column of the new table. */
  column: string;
  /** Raw SQL expression read from the old table. */
  from: string;
}

/**
 * Columns that participate in the rebuild's `INSERT ... SELECT`: every column
 * that physically exists in the new SQLite table. Generated columns are
 * computed by SQLite, and a `rowidAlias` column is the implicit `rowid` (it
 * contributes no column to the DDL), so neither can be assigned.
 */
export function copyableColumns(table: TableDef): ColumnDef[] {
  return table.columns.filter((column) => column.generated === undefined && !column.rowidAlias);
}

/**
 * Validate a `copy` mapping and return it in new-table column order.
 *
 * - Omitted: every copyable column is copied by its own name.
 * - Explicit: it must cover every copyable column exactly once. A mapping for a
 *   generated column, a rowid alias, an unknown column or a duplicate is a
 *   `SchemaError`. A missing `from` falls back to the same column name.
 *
 * The returned order follows `table.columns` (not the `copy` array) so the
 * emitted SQL is independent of the author's array order.
 */
export function resolveCopyMappings(
  table: TableDef,
  copy?: readonly CopyMapping[],
): ResolvedCopy[] {
  const copyable = copyableColumns(table);
  if (copyable.length === 0) {
    throw new SchemaError(
      `rebuildTable "${table.name}" has no copyable columns ` +
        '(generated and rowidAlias columns cannot be assigned)',
    );
  }
  if (copy === undefined) {
    return copyable.map((column) => ({ column: column.name, from: quoteIdentifier(column.name) }));
  }
  if (!Array.isArray(copy)) {
    throw new SchemaError(`rebuildTable "${table.name}" copy must be an array`);
  }

  const columns = new Map(table.columns.map((column) => [column.name, column]));
  const assigned = new Map<string, string>();
  for (const entry of copy) {
    if (entry === null || typeof entry !== 'object') {
      throw new SchemaError(`rebuildTable "${table.name}" copy entries must be objects`);
    }
    if (typeof entry.column !== 'string' || entry.column.trim().length === 0) {
      throw new SchemaError(`rebuildTable "${table.name}" copy entry needs a column name`);
    }
    const columnName = entry.column;
    const column = columns.get(columnName);
    if (column === undefined) {
      throw new SchemaError(
        `rebuildTable "${table.name}" copy references unknown column "${columnName}"`,
      );
    }
    if (column.generated !== undefined) {
      throw new SchemaError(
        `rebuildTable "${table.name}" cannot copy generated column "${columnName}"`,
      );
    }
    if (column.rowidAlias) {
      throw new SchemaError(
        `rebuildTable "${table.name}" cannot copy rowidAlias column "${columnName}" ` +
          '(it is the implicit SQLite rowid)',
      );
    }
    if (assigned.has(columnName)) {
      throw new SchemaError(`rebuildTable "${table.name}" copy repeats column "${columnName}"`);
    }
    if (entry.from !== undefined) {
      if (typeof entry.from !== 'string' || entry.from.trim().length === 0) {
        throw new SchemaError(
          `rebuildTable "${table.name}" copy of "${columnName}" has an empty from expression`,
        );
      }
      assigned.set(columnName, entry.from.trim());
    } else {
      assigned.set(columnName, quoteIdentifier(columnName));
    }
  }

  const missing = copyable.filter((column) => !assigned.has(column.name)).map((c) => c.name);
  if (missing.length > 0) {
    throw new SchemaError(
      `rebuildTable "${table.name}" copy is missing column(s): ${missing.join(', ')}`,
    );
  }
  return copyable.map((column) => ({ column: column.name, from: assigned.get(column.name)! }));
}

/**
 * SQLite rejects (or silently mis-handles) these `ADD COLUMN` shapes. Checked
 * before rendering so the author gets a `SchemaError` instead of a runtime
 * failure halfway through a migration.
 */
function validateAddedColumn(table: string, column: ColumnDef): void {
  const context = `SQLite cannot ADD COLUMN "${column.name}" to table "${table}"`;
  if (column.autoIncrement) {
    throw new SchemaError(`${context}: AUTOINCREMENT is not allowed; use rebuildTable`);
  }
  if (column.rowidAlias) {
    throw new SchemaError(
      `${context}: rowidAlias is the implicit SQLite rowid, not a real column; use rebuildTable`,
    );
  }
  if (column.primaryKey) {
    throw new SchemaError(`${context}: PRIMARY KEY cannot be added; use rebuildTable`);
  }
  if (column.unique) {
    throw new SchemaError(
      `${context}: UNIQUE cannot be added; create a unique index in a separate operation`,
    );
  }
  if (column.generated !== undefined && column.generated.stored !== false) {
    throw new SchemaError(
      `${context}: STORED generated columns are not allowed; ` +
        'use `stored: false` (VIRTUAL) or rebuildTable',
    );
  }
  if (column.default?.kind === 'nowMs') {
    throw new SchemaError(
      `${context}: a nowMs default is a non-constant expression, which SQLite does not accept ` +
        'in ADD COLUMN; use rebuildTable',
    );
  }
  if (
    column.notNull &&
    (column.default === undefined ||
      (column.default.kind === 'literal' && column.default.value === null))
  ) {
    throw new SchemaError(
      `${context}: NOT NULL requires a non-NULL DEFAULT (SQLite rejects NOT NULL without one)`,
    );
  }
  // SQLite documents that an ADD COLUMN with REFERENCES must default to NULL
  // when foreign keys are enabled; a non-NULL default would also insert rows
  // that violate the foreign key (or fail on the next insert).
  if (column.references !== undefined) {
    const defaultsToNull =
      column.default === undefined ||
      (column.default.kind === 'literal' && column.default.value === null);
    if (!defaultsToNull) {
      throw new SchemaError(
        `${context}: a REFERENCES column requires DEFAULT NULL ` +
          '(a non-NULL default can violate the foreign key); use rebuildTable',
      );
    }
  }
}

function rebuildTableSql(
  table: TableDef,
  copy: readonly CopyMapping[] | undefined,
  options: EmitOptions,
): string[] {
  if (!tableEmitsDialectForOps(table, 'sqlite')) {
    throw new SchemaError(
      `rebuildTable "${table.name}" is excluded from SQLite by TableDef.dialects`,
    );
  }
  const physical = physicalTableNameForOps(table, 'sqlite');
  const temp = sqliteTempTableName(table);
  const mappings = resolveCopyMappings(table, copy);
  const statements = [renderCreateTableStatementForOps(table, temp, 'sqlite', options)];
  statements.push(
    `INSERT INTO ${quoteIdentifier(temp)} (${mappings
      .map((mapping) => quoteIdentifier(mapping.column))
      .join(', ')}) SELECT ${mappings.map((mapping) => mapping.from).join(', ')} ` +
      `FROM ${quoteIdentifier(physical)};`,
  );
  statements.push(`DROP TABLE ${quoteIdentifier(physical)};`);
  statements.push(`ALTER TABLE ${quoteIdentifier(temp)} RENAME TO ${quoteIdentifier(physical)};`);
  for (const index of table.indexes ?? []) {
    statements.push(createIndexSql(physical, index, 'sqlite', options));
  }
  for (const raw of table.raw ?? []) {
    if (raw.dialect === 'sqlite' || raw.dialect === 'both') statements.push(rawSqlForOps(raw));
  }
  return statements;
}

/**
 * Render one operation for SQLite. Returns no statements when the operation
 * does not apply to SQLite (`raw` for the other dialect, a table excluded by
 * `TableDef.dialects`). Throws `SchemaError` for operations SQLite cannot
 * express.
 */
export function createSqliteOperationSql(op: Operation, options: EmitOptions = {}): string[] {
  switch (op.kind) {
    case 'createTable':
      return createTableSql(op.table, 'sqlite', options);
    case 'dropTable':
      return [`DROP TABLE ${quoteIdentifier(op.table)};`];
    case 'addColumn': {
      validateAddedColumn(op.table, op.column);
      return [
        `ALTER TABLE ${quoteIdentifier(op.table)} ADD COLUMN ` +
          `${renderColumnDefinitionForOps(op.column, op.table, 'sqlite', options)};`,
      ];
    }
    case 'dropColumn':
      throw new SchemaError(
        `SQLite cannot drop column "${op.column}" of table "${op.table}"; ` +
          'express the change as a rebuildTable operation',
      );
    case 'renameColumn':
      return [
        `ALTER TABLE ${quoteIdentifier(op.table)} RENAME COLUMN ` +
          `${quoteIdentifier(op.from)} TO ${quoteIdentifier(op.to)};`,
      ];
    case 'renameTable':
      return [`ALTER TABLE ${quoteIdentifier(op.from)} RENAME TO ${quoteIdentifier(op.to)};`];
    case 'createIndex':
      return [createIndexSql(op.table, op.index, 'sqlite', options)];
    case 'dropIndex':
      return [`DROP INDEX ${quoteIdentifier(op.name)};`];
    case 'rebuildTable':
      return rebuildTableSql(op.table, op.copy, options);
    case 'raw':
      return op.dialect === 'sqlite' || op.dialect === 'both' ? [rawSqlForOps(op)] : [];
    default: {
      const unreachable: never = op;
      throw new SchemaError(`Unknown migration operation: ${JSON.stringify(unreachable)}`);
    }
  }
}
