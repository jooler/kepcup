/**
 * DDL emitters. Output is deterministic: identifiers are always double
 * quoted, one column per line, two-space indentation, uppercase keywords, and
 * constraints in a fixed order (primary key, unique, foreign key, check).
 *
 * Dialect-only structure lives here, not in the model: `scope` is a PostgreSQL
 * tenant column, `names` selects the physical table name, and `dialects`
 * removes a table from one side. Statement groups are returned without a
 * trailing newline and end with `;`; `createSchemaSql` joins groups with one
 * blank line and ends the result with exactly one newline.
 */

import {
  assertDialect,
  defaultSql,
  dialectExpression,
  logicalTypeSql,
  quoteIdentifier,
  referentialActionSql,
  type EmitOptions,
} from './dialects.js';
import { SchemaError } from './errors.js';
import type {
  CheckDef,
  ColumnDef,
  Dialect,
  DialectExpression,
  ForeignKeyRef,
  IndexDef,
  LogicalType,
  RawDef,
  SchemaDef,
  TableDef,
  TableScope,
} from './model.js';

const LOGICAL_TYPES = new Set<LogicalType>([
  'text',
  'int',
  'bigint',
  'real',
  'blob',
  'json',
  'bool01',
  'timestampMs',
]);

const DIALECTS = new Set<string>(['sqlite', 'postgres']);

const REFERENTIAL_ACTIONS = new Set<string>([
  'cascade',
  'restrict',
  'set null',
  'set default',
  'no action',
]);

const INDEX_METHODS = new Set<string>(['btree', 'gin', 'hnsw']);

interface AnalyzedTable {
  table: TableDef;
  columns: Map<string, ColumnDef>;
  primaryKey: string[];
  /** `column` when `primaryKey: true` flags produced the key, `table` otherwise. */
  primaryKeySource: 'column' | 'table';
  autoIncrement?: ColumnDef;
  rowidAlias?: ColumnDef;
}

function assertNonEmpty(value: string, what: string): void {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new SchemaError(`${what} must not be empty`);
  }
}

function validateExpression(expression: DialectExpression, what: string): void {
  if (typeof expression === 'string') {
    assertNonEmpty(expression, what);
    return;
  }
  assertNonEmpty(expression.sqlite, `${what} (sqlite)`);
  assertNonEmpty(expression.postgres, `${what} (postgres)`);
}

function validateIdentifier(name: string, what: string): void {
  quoteIdentifier(name);
  assertNonEmpty(name, what);
}

function validateAction(action: string | undefined, what: string): void {
  if (action !== undefined && !REFERENTIAL_ACTIONS.has(action)) {
    throw new SchemaError(`Unknown referential action for ${what}: ${String(action)}`);
  }
}

function validateReference(ref: ForeignKeyRef, what: string): void {
  validateIdentifier(ref.table, `${what} target table`);
  if (ref.columns !== undefined) {
    if (ref.columns.length === 0) throw new SchemaError(`${what} target columns must not be empty`);
    for (const column of ref.columns) validateIdentifier(column, `${what} target column`);
  }
  validateAction(ref.onDelete, `${what} ON DELETE`);
  validateAction(ref.onUpdate, `${what} ON UPDATE`);
  if (ref.name !== undefined) validateIdentifier(ref.name, `${what} constraint name`);
}

/** Whether a table contributes DDL to a dialect. Omitted `dialects` means both. */
function tableEmitsDialect(table: TableDef, dialect: Dialect): boolean {
  return table.dialects === undefined || table.dialects.includes(dialect);
}

/** Physical table name for a dialect (`TableDef.name` is the logical name). */
function physicalTableName(table: TableDef, dialect: Dialect): string {
  return table.names?.[dialect] ?? table.name;
}

/** The synthesized tenant column, only on the PostgreSQL side. */
function scopeColumnFor(analyzed: AnalyzedTable, dialect: Dialect): string | undefined {
  return dialect === 'postgres' ? analyzed.table.scope?.column : undefined;
}

/**
 * Primary key actually emitted for a dialect. A scoped PostgreSQL table
 * prefixes its tenant column, which always turns even a single-column key
 * into a table-level composite key.
 */
function effectivePrimaryKey(analyzed: AnalyzedTable, dialect: Dialect): string[] {
  const scopeColumn = scopeColumnFor(analyzed, dialect);
  if (scopeColumn === undefined || analyzed.primaryKey.length === 0) {
    return analyzed.primaryKey;
  }
  return [scopeColumn, ...analyzed.primaryKey];
}

function validateTableDialects(table: TableDef): void {
  if (table.dialects === undefined) return;
  if (!Array.isArray(table.dialects) || table.dialects.length === 0) {
    throw new SchemaError(`Table "${table.name}" dialects must be a non-empty array`);
  }
  const seen = new Set<string>();
  for (const dialect of table.dialects) {
    if (!DIALECTS.has(dialect)) {
      throw new SchemaError(`Table "${table.name}" has unknown dialect: ${String(dialect)}`);
    }
    if (seen.has(dialect)) {
      throw new SchemaError(`Table "${table.name}" repeats dialect "${dialect}"`);
    }
    seen.add(dialect);
  }
}

function validateTableNames(table: TableDef): void {
  if (table.names === undefined) return;
  for (const dialect of ['sqlite', 'postgres'] as const) {
    const name = table.names[dialect];
    if (name !== undefined) validateIdentifier(name, `Table "${table.name}" ${dialect} name`);
  }
}

function validateScope(table: TableDef, columns: Map<string, ColumnDef>): void {
  const scope = table.scope;
  if (scope === undefined) return;
  assertNonEmpty(scope.column, `Scope column of table "${table.name}"`);
  validateIdentifier(scope.column, `Scope column of table "${table.name}"`);
  if (scope.type !== undefined && scope.type !== 'text') {
    throw new SchemaError(
      `Table "${table.name}" scope type must be "text" (got ${String(scope.type)})`,
    );
  }
  if (columns.has(scope.column)) {
    throw new SchemaError(
      `Table "${table.name}" declares scope column "${scope.column}" as a regular column`,
    );
  }
  // SQLite has no tenant column, so a scoped table's foreign keys cannot be
  // emitted consistently on both sides yet (the PG side needs the prefix on
  // both local and target columns). Reject until a real use case defines it.
  if ((table.foreignKeys?.length ?? 0) > 0) {
    throw new SchemaError(
      `Table "${table.name}" declares scope and foreign keys; scope + foreign keys are not supported yet`,
    );
  }
  for (const column of table.columns) {
    if (column.references !== undefined) {
      throw new SchemaError(
        `Table "${table.name}" column "${column.name}" has a reference on a scoped table; scope + foreign keys are not supported yet`,
      );
    }
  }
}

function validateColumn(column: ColumnDef, analyzed: AnalyzedTable): void {
  validateIdentifier(column.name, 'Column name');
  if (!LOGICAL_TYPES.has(column.type)) {
    throw new SchemaError(
      `Column "${column.name}" has unknown logical type: ${String(column.type)}`,
    );
  }

  if (column.sqlType !== undefined) {
    validateExpression(column.sqlType, `sqlType of "${column.name}"`);
  }

  if (column.default !== undefined && column.generated !== undefined) {
    throw new SchemaError(`Column "${column.name}" cannot have both DEFAULT and GENERATED`);
  }

  if (column.generated !== undefined) {
    validateExpression(column.generated.expression, `Generated expression of "${column.name}"`);
    if (analyzed.primaryKey.includes(column.name)) {
      throw new SchemaError(
        `Column "${column.name}" is generated and cannot be part of the primary key (SQLite restriction)`,
      );
    }
  }

  if (column.check !== undefined) {
    validateExpression(column.check, `CHECK of "${column.name}"`);
  }

  if (column.references !== undefined) {
    validateReference(column.references, `Reference of "${column.name}"`);
    if (column.references.columns !== undefined && column.references.columns.length !== 1) {
      throw new SchemaError(
        `Column "${column.name}" has an inline reference; use TableDef.foreignKeys for composite keys`,
      );
    }
  }

  if (column.default?.kind === 'sql') {
    assertNonEmpty(column.default.sqlite, `Default SQL of "${column.name}" (sqlite)`);
    assertNonEmpty(column.default.postgres, `Default SQL of "${column.name}" (postgres)`);
  }

  if (column.autoIncrement) {
    if (column.type !== 'int' && column.type !== 'bigint') {
      throw new SchemaError(`Column "${column.name}" is AUTOINCREMENT but not integer-like`);
    }
    if (column.rowidAlias) {
      throw new SchemaError(`Column "${column.name}" cannot be both autoIncrement and rowidAlias`);
    }
    if (column.sqlType !== undefined) {
      throw new SchemaError(`Column "${column.name}" is autoIncrement and cannot override sqlType`);
    }
    if (column.default !== undefined || column.generated !== undefined) {
      throw new SchemaError(
        `Column "${column.name}" is autoIncrement and cannot have DEFAULT/GENERATED`,
      );
    }
    const solePrimaryKey =
      analyzed.primaryKey.length === 1 && analyzed.primaryKey[0] === column.name;
    if (!solePrimaryKey) {
      throw new SchemaError(
        `Column "${column.name}" is autoIncrement but is not the only primary key column`,
      );
    }
    if (analyzed.primaryKeySource !== 'column') {
      // SQLite only accepts AUTOINCREMENT in an inline `INTEGER PRIMARY KEY`
      // column constraint, so a table-level primaryKey cannot express it.
      throw new SchemaError(
        `Column "${column.name}" is autoIncrement; set primaryKey: true on the column instead of TableDef.primaryKey`,
      );
    }
    if (analyzed.table.withoutRowid) {
      throw new SchemaError(
        `Table "${analyzed.table.name}" cannot be WITHOUT ROWID with autoIncrement`,
      );
    }
  }

  if (column.rowidAlias) {
    if (column.type !== 'int' && column.type !== 'bigint') {
      throw new SchemaError(`Column "${column.name}" is rowidAlias but not integer-like`);
    }
    if (analyzed.primaryKey.includes(column.name)) {
      throw new SchemaError(`Column "${column.name}" is rowidAlias and cannot be a primary key`);
    }
    if (
      column.sqlType !== undefined ||
      column.notNull ||
      column.unique ||
      column.default !== undefined ||
      column.generated !== undefined ||
      column.check !== undefined ||
      column.references !== undefined
    ) {
      // These constraints would silently disappear with the SQLite column.
      throw new SchemaError(
        `Column "${column.name}" is rowidAlias and only supports name/type (the implicit rowid is already unique and non-null)`,
      );
    }
    if (analyzed.table.withoutRowid) {
      throw new SchemaError(
        `Table "${analyzed.table.name}" cannot be WITHOUT ROWID with rowidAlias`,
      );
    }
  }
}

function analyzeTable(table: TableDef): AnalyzedTable {
  validateIdentifier(table.name, 'Table name');
  validateTableDialects(table);
  validateTableNames(table);
  if (!Array.isArray(table.columns) || table.columns.length === 0) {
    throw new SchemaError(`Table "${table.name}" must have at least one column`);
  }

  const columns = new Map<string, ColumnDef>();
  for (const column of table.columns) {
    validateIdentifier(column.name, `Column name in table "${table.name}"`);
    if (columns.has(column.name)) {
      throw new SchemaError(`Table "${table.name}" has duplicate column "${column.name}"`);
    }
    columns.set(column.name, column);
  }

  validateScope(table, columns);

  const flaggedPrimaryKey = table.columns.filter((column) => column.primaryKey).map((c) => c.name);
  if (table.primaryKey !== undefined && flaggedPrimaryKey.length > 0) {
    throw new SchemaError(
      `Table "${table.name}" declares both table-level primaryKey and primaryKey column flags`,
    );
  }

  const primaryKeySource: 'column' | 'table' = table.primaryKey !== undefined ? 'table' : 'column';
  const primaryKey = table.primaryKey !== undefined ? [...table.primaryKey] : flaggedPrimaryKey;

  if (primaryKey.length === 0 && table.primaryKey !== undefined) {
    throw new SchemaError(`Table "${table.name}" has an empty primary key`);
  }
  const seenPrimaryKey = new Set<string>();
  for (const name of primaryKey) {
    validateIdentifier(name, `Primary key column of table "${table.name}"`);
    if (table.scope !== undefined && name === table.scope.column) {
      throw new SchemaError(
        `Table "${table.name}" primary key cannot contain its scope column "${name}"`,
      );
    }
    if (!columns.has(name)) {
      throw new SchemaError(
        `Table "${table.name}" primary key references unknown column "${name}"`,
      );
    }
    if (seenPrimaryKey.has(name)) {
      throw new SchemaError(`Table "${table.name}" primary key repeats column "${name}"`);
    }
    seenPrimaryKey.add(name);
  }

  if (table.withoutRowid) {
    if (primaryKey.length === 0) {
      throw new SchemaError(`Table "${table.name}" is WITHOUT ROWID but has no primary key`);
    }
  }

  if (table.unique !== undefined) {
    for (const key of table.unique) {
      if (!Array.isArray(key) || key.length === 0) {
        throw new SchemaError(`Table "${table.name}" has an empty UNIQUE constraint`);
      }
      const seen = new Set<string>();
      for (const name of key) {
        validateIdentifier(name, `UNIQUE column of table "${table.name}"`);
        if (table.scope !== undefined && name === table.scope.column) {
          throw new SchemaError(
            `Table "${table.name}" UNIQUE cannot contain its scope column "${name}"`,
          );
        }
        if (!columns.has(name)) {
          throw new SchemaError(`Table "${table.name}" UNIQUE references unknown column "${name}"`);
        }
        if (seen.has(name)) {
          throw new SchemaError(`Table "${table.name}" UNIQUE repeats column "${name}"`);
        }
        if (columns.get(name)?.rowidAlias) {
          throw new SchemaError(
            `Table "${table.name}" UNIQUE cannot use rowidAlias column "${name}" (it is implicit in SQLite)`,
          );
        }
        seen.add(name);
      }
    }
  }

  if (table.foreignKeys !== undefined) {
    for (const foreignKey of table.foreignKeys) {
      if (foreignKey.name !== undefined) {
        validateIdentifier(foreignKey.name, `Foreign key name of table "${table.name}"`);
      }
      if (!Array.isArray(foreignKey.columns) || foreignKey.columns.length === 0) {
        throw new SchemaError(`Table "${table.name}" has a foreign key without local columns`);
      }
      const seen = new Set<string>();
      for (const name of foreignKey.columns) {
        validateIdentifier(name, `Foreign key column of table "${table.name}"`);
        if (!columns.has(name)) {
          throw new SchemaError(
            `Table "${table.name}" foreign key references unknown column "${name}"`,
          );
        }
        if (seen.has(name)) {
          throw new SchemaError(`Table "${table.name}" foreign key repeats column "${name}"`);
        }
        if (columns.get(name)?.rowidAlias) {
          throw new SchemaError(
            `Table "${table.name}" foreign key cannot use rowidAlias column "${name}" (it is implicit in SQLite)`,
          );
        }
        seen.add(name);
      }
      validateReference(foreignKey.references, `Foreign key of table "${table.name}"`);
      if (
        foreignKey.references.columns !== undefined &&
        foreignKey.references.columns.length !== foreignKey.columns.length
      ) {
        throw new SchemaError(
          `Table "${table.name}" foreign key has ${foreignKey.columns.length} local column(s) ` +
            `but ${foreignKey.references.columns.length} target column(s)`,
        );
      }
    }
  }

  if (table.checks !== undefined) {
    for (const check of table.checks) {
      validateCheck(check, `Check of table "${table.name}"`);
    }
  }

  if (table.indexes !== undefined) {
    const indexNames = new Set<string>();
    for (const index of table.indexes) {
      validateIdentifier(index.name, `Index name in table "${table.name}"`);
      if (indexNames.has(index.name)) {
        throw new SchemaError(`Table "${table.name}" has duplicate index "${index.name}"`);
      }
      indexNames.add(index.name);
      validateIndex(index);
      if (table.scope !== undefined) {
        // The PostgreSQL side prefixes every index with the tenant column;
        // an index made only of expressions has no column to prepend and a
        // single-field opclass would become ambiguous.
        if ((index.columns ?? []).length === 0) {
          throw new SchemaError(
            `Index "${index.name}" on scoped table "${table.name}" needs at least one column ` +
              '(the scope prefix cannot be applied to expressions)',
          );
        }
        if (index.opclass !== undefined) {
          throw new SchemaError(
            `Index "${index.name}" on scoped table "${table.name}" cannot use opclass ` +
              '(the scope prefix makes it multi-field)',
          );
        }
      }
      for (const name of index.columns ?? []) {
        validateIdentifier(name, `Index column of "${index.name}"`);
        if (table.scope !== undefined && name === table.scope.column) {
          throw new SchemaError(
            `Index "${index.name}" cannot contain the scope column "${name}" of table "${table.name}"`,
          );
        }
        if (!columns.has(name)) {
          throw new SchemaError(`Index "${index.name}" references unknown column "${name}"`);
        }
        if (columns.get(name)?.rowidAlias) {
          throw new SchemaError(
            `Index "${index.name}" cannot use rowidAlias column "${name}" (it is implicit in SQLite)`,
          );
        }
      }
    }
  }

  for (const raw of table.raw ?? []) validateRaw(raw);

  let autoIncrement: ColumnDef | undefined;
  let rowidAlias: ColumnDef | undefined;
  for (const column of table.columns) {
    if (column.autoIncrement) {
      if (autoIncrement !== undefined) {
        throw new SchemaError(`Table "${table.name}" has more than one autoIncrement column`);
      }
      autoIncrement = column;
    }
    if (column.rowidAlias) {
      if (rowidAlias !== undefined) {
        throw new SchemaError(`Table "${table.name}" has more than one rowidAlias column`);
      }
      rowidAlias = column;
    }
  }

  const analyzed: AnalyzedTable = {
    table,
    columns,
    primaryKey,
    primaryKeySource,
    autoIncrement,
    rowidAlias,
  };
  for (const column of table.columns) validateColumn(column, analyzed);
  return analyzed;
}

function validateCheck(check: CheckDef, what: string): void {
  if (check.name !== undefined) validateIdentifier(check.name, `${what} name`);
  validateExpression(check.expression, what);
}

function validateRaw(raw: RawDef): void {
  if (raw.dialect !== 'sqlite' && raw.dialect !== 'postgres' && raw.dialect !== 'both') {
    throw new SchemaError(`Raw SQL has unknown dialect: ${String(raw.dialect)}`);
  }
  assertNonEmpty(raw.sql, 'Raw SQL');
}

function validateIndex(index: IndexDef): void {
  const columns = index.columns ?? [];
  const expressions = index.expressions ?? [];
  if (columns.length === 0 && expressions.length === 0) {
    throw new SchemaError(`Index "${index.name}" has no columns or expressions`);
  }
  for (const expression of expressions) {
    if (typeof expression === 'string') {
      assertNonEmpty(expression, `Expression of index "${index.name}"`);
    } else {
      if (expression.sqlite.trim().length === 0 && expression.postgres.trim().length === 0) {
        throw new SchemaError(`Index "${index.name}" has an empty dialect expression`);
      }
    }
  }
  if (index.method !== undefined && !INDEX_METHODS.has(index.method)) {
    throw new SchemaError(`Index "${index.name}" has unknown method: ${String(index.method)}`);
  }
  if (index.opclass !== undefined) {
    assertNonEmpty(index.opclass, `Operator class of index "${index.name}"`);
  }
  if (index.where !== undefined) {
    if (typeof index.where === 'string') {
      assertNonEmpty(index.where, `WHERE of index "${index.name}"`);
    } else {
      assertNonEmpty(index.where.sqlite, `WHERE of index "${index.name}" (sqlite)`);
      assertNonEmpty(index.where.postgres, `WHERE of index "${index.name}" (postgres)`);
    }
  }
}

function renderInlineReference(
  reference: ForeignKeyRef,
  resolveTableName: (logicalName: string) => string,
): string {
  const parts: string[] = [];
  if (reference.name !== undefined) {
    parts.push(`CONSTRAINT ${quoteIdentifier(reference.name)}`);
  }
  parts.push('REFERENCES', quoteIdentifier(resolveTableName(reference.table)));
  if (reference.columns !== undefined) {
    parts.push(`(${reference.columns.map(quoteIdentifier).join(', ')})`);
  }
  if (reference.onDelete !== undefined) {
    parts.push('ON DELETE', referentialActionSql(reference.onDelete));
  }
  if (reference.onUpdate !== undefined) {
    parts.push('ON UPDATE', referentialActionSql(reference.onUpdate));
  }
  return parts.join(' ');
}

function renderColumn(
  analyzed: AnalyzedTable,
  column: ColumnDef,
  dialect: Dialect,
  options: EmitOptions,
  resolveTableName: (logicalName: string) => string,
): string {
  const declaredType =
    column.sqlType !== undefined
      ? dialectExpression(column.sqlType, dialect)
      : logicalTypeSql(column.type, dialect);
  const parts = [quoteIdentifier(column.name), declaredType];
  // Identity columns are BIGINT on PostgreSQL regardless of int/bigint logical
  // type, matching the PG baseline (`micro_app_audit.id`, explicit rowid).
  if (dialect === 'postgres' && (column.autoIncrement || column.rowidAlias)) {
    parts[1] = 'BIGINT';
  }
  const scopeColumn = scopeColumnFor(analyzed, dialect);
  const inlinePrimaryKey =
    scopeColumn === undefined &&
    analyzed.primaryKeySource === 'column' &&
    analyzed.primaryKey.length === 1 &&
    analyzed.primaryKey[0] === column.name;

  if (column.rowidAlias) {
    // SQLite already has the implicit rowid column: emit nothing for it.
    // Validation rejects every column constraint, so PostgreSQL only needs
    // the identity expression.
    if (dialect === 'postgres') parts.push('GENERATED ALWAYS AS IDENTITY');
    return parts.join(' ');
  }

  if (column.autoIncrement) {
    if (dialect === 'sqlite') {
      parts.push('PRIMARY KEY', 'AUTOINCREMENT');
    } else {
      parts.push('GENERATED ALWAYS AS IDENTITY');
      // A scoped table's key is table-level, so the inline PK would be wrong.
      if (scopeColumn === undefined) parts.push('PRIMARY KEY');
    }
    if (column.unique && scopeColumn === undefined) parts.push('UNIQUE');
    if (column.check !== undefined) {
      parts.push(`CHECK (${dialectExpression(column.check, dialect)})`);
    }
    if (column.references !== undefined) {
      parts.push(renderInlineReference(column.references, resolveTableName));
    }
    return parts.join(' ');
  }

  if (column.generated !== undefined) {
    if (dialect === 'postgres' && column.generated.stored === false) {
      throw new SchemaError(
        `Column "${column.name}" uses a VIRTUAL generated column; PostgreSQL requires STORED`,
      );
    }
    const expression = dialectExpression(column.generated.expression, dialect);
    const storage = column.generated.stored === false ? 'VIRTUAL' : 'STORED';
    parts.push(`GENERATED ALWAYS AS (${expression}) ${storage}`);
  }

  if (column.notNull) parts.push('NOT NULL');
  if (inlinePrimaryKey) parts.push('PRIMARY KEY');
  // A scoped table's inline UNIQUE would be per-tenant, so it moves to the
  // table constraints with the tenant prefix.
  if (column.unique && scopeColumn === undefined) parts.push('UNIQUE');
  if (column.default !== undefined) {
    parts.push(`DEFAULT ${defaultSql(column.default, dialect, options)}`);
  }
  if (column.check !== undefined) {
    parts.push(`CHECK (${dialectExpression(column.check, dialect)})`);
  }
  if (column.references !== undefined) {
    parts.push(renderInlineReference(column.references, resolveTableName));
  }
  return parts.join(' ');
}

function renderTableConstraints(
  analyzed: AnalyzedTable,
  dialect: Dialect,
  resolveTableName: (logicalName: string) => string,
): string[] {
  const { table } = analyzed;
  const scopeColumn = scopeColumnFor(analyzed, dialect);
  const constraints: string[] = [];

  const primaryKey = effectivePrimaryKey(analyzed, dialect);
  if (primaryKey.length > 0 && (analyzed.primaryKeySource === 'table' || primaryKey.length > 1)) {
    constraints.push(`PRIMARY KEY (${primaryKey.map(quoteIdentifier).join(', ')})`);
  }

  const uniqueKeys: string[][] = (table.unique ?? []).map((key) =>
    scopeColumn === undefined ? key : [scopeColumn, ...key],
  );
  if (scopeColumn !== undefined) {
    for (const column of table.columns) {
      if (column.unique) uniqueKeys.push([scopeColumn, column.name]);
    }
  }
  for (const key of uniqueKeys) {
    constraints.push(`UNIQUE (${key.map(quoteIdentifier).join(', ')})`);
  }

  for (const foreignKey of table.foreignKeys ?? []) {
    const parts: string[] = [];
    if (foreignKey.name !== undefined) {
      parts.push(`CONSTRAINT ${quoteIdentifier(foreignKey.name)}`);
    }
    const reference = foreignKey.references;
    parts.push(
      `FOREIGN KEY (${foreignKey.columns.map(quoteIdentifier).join(', ')})`,
      `REFERENCES ${quoteIdentifier(resolveTableName(reference.table))}`,
    );
    if (reference.columns !== undefined) {
      parts.push(`(${reference.columns.map(quoteIdentifier).join(', ')})`);
    }
    if (reference.onDelete !== undefined) {
      parts.push('ON DELETE', referentialActionSql(reference.onDelete));
    }
    if (reference.onUpdate !== undefined) {
      parts.push('ON UPDATE', referentialActionSql(reference.onUpdate));
    }
    constraints.push(parts.join(' '));
  }

  for (const check of table.checks ?? []) {
    const parts: string[] = [];
    if (check.name !== undefined) parts.push(`CONSTRAINT ${quoteIdentifier(check.name)}`);
    parts.push(`CHECK (${dialectExpression(check.expression, dialect)})`);
    constraints.push(parts.join(' '));
  }

  return constraints;
}

function renderScopeColumn(scope: TableScope): string {
  return `${quoteIdentifier(scope.column)} ${logicalTypeSql(scope.type ?? 'text', 'postgres')} NOT NULL`;
}

function renderCreateTable(
  analyzed: AnalyzedTable,
  dialect: Dialect,
  options: EmitOptions,
  resolveTableName: (logicalName: string) => string,
): string {
  const { table } = analyzed;
  const columnLines: string[] = [];
  const scope = dialect === 'postgres' ? table.scope : undefined;
  if (scope !== undefined) columnLines.push(`  ${renderScopeColumn(scope)}`);
  for (const column of table.columns) {
    // SQLite already has the implicit rowid column.
    if (dialect === 'sqlite' && column.rowidAlias) continue;
    columnLines.push(`  ${renderColumn(analyzed, column, dialect, options, resolveTableName)}`);
  }
  if (columnLines.length === 0) {
    throw new SchemaError(`Table "${table.name}" has no columns that ${dialect} can emit`);
  }
  const constraints = renderTableConstraints(analyzed, dialect, resolveTableName).map(
    (line) => `  ${line}`,
  );
  const suffix = dialect === 'sqlite' && table.withoutRowid ? ' WITHOUT ROWID' : '';
  return `CREATE TABLE ${quoteIdentifier(physicalTableName(table, dialect))} (\n${[
    ...columnLines,
    ...constraints,
  ].join(',\n')}\n)${suffix};`;
}

function renderIndexFields(
  index: IndexDef,
  dialect: Dialect,
  scopeColumn: string | undefined,
): string[] {
  const fields: string[] = [];
  if (scopeColumn !== undefined) fields.push(quoteIdentifier(scopeColumn));
  for (const name of index.columns ?? []) fields.push(quoteIdentifier(name));
  for (const expression of index.expressions ?? []) {
    if (typeof expression === 'string') {
      fields.push(expression);
      continue;
    }
    const sql = dialect === 'sqlite' ? expression.sqlite : expression.postgres;
    // An empty arm means "not part of this dialect's index" (e.g. a
    // PostgreSQL-only expression on a shared partial index).
    if (sql.trim().length === 0) continue;
    fields.push(sql);
  }
  return fields;
}

interface IndexContext {
  /** Physical table name already resolved for the dialect. */
  tableName: string;
  /** Tenant column to prepend, PostgreSQL scoped tables only. */
  scopeColumn?: string;
}

function renderIndex(
  index: IndexDef,
  dialect: Dialect,
  context: IndexContext,
  _options: EmitOptions = {},
): string {
  assertDialect(dialect);
  validateIdentifier(context.tableName, 'Index table name');
  validateIdentifier(index.name, 'Index name');
  validateIndex(index);

  if (context.scopeColumn !== undefined) {
    if ((index.columns ?? []).length === 0) {
      throw new SchemaError(
        `Index "${index.name}" on scoped table "${context.tableName}" needs at least one column ` +
          '(the scope prefix cannot be applied to expressions)',
      );
    }
    if (index.opclass !== undefined) {
      throw new SchemaError(
        `Index "${index.name}" on scoped table "${context.tableName}" cannot use opclass ` +
          '(the scope prefix makes it multi-field)',
      );
    }
  }

  if (dialect === 'sqlite') {
    if (index.method !== undefined && index.method !== 'btree') {
      throw new SchemaError(
        `SQLite does not support index method "${index.method}" (index "${index.name}"); use a postgres raw block`,
      );
    }
    if (index.opclass !== undefined) {
      throw new SchemaError(
        `SQLite does not support operator classes (index "${index.name}"); use a postgres raw block`,
      );
    }
  }

  const fields = renderIndexFields(index, dialect, context.scopeColumn);
  if (fields.length === 0) {
    throw new SchemaError(`Index "${index.name}" has no fields for ${dialect}`);
  }
  if (index.opclass !== undefined) {
    if (fields.length !== 1) {
      throw new SchemaError(
        `Index "${index.name}" has an operator class but more than one field; PostgreSQL applies it per column`,
      );
    }
    fields[0] = `${fields[0]} ${index.opclass}`;
  }

  const unique = index.unique ? 'UNIQUE ' : '';
  const method =
    dialect === 'postgres' && index.method !== undefined && index.method !== 'btree'
      ? ` USING ${index.method.toUpperCase()}`
      : '';
  let where = '';
  if (index.where !== undefined) {
    if (typeof index.where === 'string') {
      where = ` WHERE ${index.where}`;
    } else {
      where = ` WHERE ${dialect === 'sqlite' ? index.where.sqlite : index.where.postgres}`;
    }
  }

  return `CREATE ${unique}INDEX ${quoteIdentifier(index.name)} ON ${quoteIdentifier(
    context.tableName,
  )}${method} (${fields.join(', ')})${where};`;
}

function rawSql(raw: RawDef): string {
  const sql = raw.sql.trim();
  return sql.endsWith(';') ? sql : `${sql};`;
}

/**
 * Render one index for a table.
 *
 * Passing the `TableDef` (instead of the bare table name) enables the
 * dialect's physical name and, for a scoped table, the PostgreSQL tenant
 * prefix. A bare string keeps the original behaviour for plain tables. A
 * table excluded by `TableDef.dialects` yields an empty string.
 */
export function createIndexSql(
  tableNameOrDef: string | TableDef,
  index: IndexDef,
  dialect: Dialect,
  options: EmitOptions = {},
): string {
  assertDialect(dialect);
  if (typeof tableNameOrDef === 'string') {
    return renderIndex(index, dialect, { tableName: tableNameOrDef }, options);
  }
  const analyzed = analyzeTable(tableNameOrDef);
  if (!tableEmitsDialect(tableNameOrDef, dialect)) return '';
  return renderIndex(
    index,
    dialect,
    {
      tableName: physicalTableName(tableNameOrDef, dialect),
      scopeColumn: scopeColumnFor(analyzed, dialect),
    },
    options,
  );
}

function renderTableStatements(
  analyzed: AnalyzedTable,
  dialect: Dialect,
  options: EmitOptions,
  resolveTableName: (logicalName: string) => string,
): string[] {
  const statements = [renderCreateTable(analyzed, dialect, options, resolveTableName)];
  const indexContext: IndexContext = {
    tableName: physicalTableName(analyzed.table, dialect),
    scopeColumn: scopeColumnFor(analyzed, dialect),
  };
  for (const index of analyzed.table.indexes ?? []) {
    statements.push(renderIndex(index, dialect, indexContext, options));
  }
  for (const raw of analyzed.table.raw ?? []) {
    if (raw.dialect === 'both' || raw.dialect === dialect) statements.push(rawSql(raw));
  }
  return statements;
}

/**
 * Render a table: `CREATE TABLE`, then its indexes in declaration order, then
 * matching raw blocks in declaration order. Returns an empty array when
 * `TableDef.dialects` excludes the dialect.
 *
 * Foreign-key targets are emitted by logical name here; use
 * `createSchemaSql` when a target has a per-dialect physical name.
 */
export function createTableSql(
  table: TableDef,
  dialect: Dialect,
  options: EmitOptions = {},
): string[] {
  assertDialect(dialect);
  const analyzed = analyzeTable(table);
  if (!tableEmitsDialect(table, dialect)) return [];
  return renderTableStatements(analyzed, dialect, options, (name) => name);
}

function validateSchemaReference(
  reference: ForeignKeyRef,
  localColumns: number,
  owner: string,
  dialect: Dialect,
  emitted: Map<string, AnalyzedTable>,
  all: Map<string, AnalyzedTable>,
): void {
  const target = emitted.get(reference.table);
  if (target === undefined) {
    if (all.has(reference.table)) {
      throw new SchemaError(
        `Table "${owner}" references "${reference.table}", which is not emitted for ${dialect} ` +
          '(check TableDef.dialects)',
      );
    }
    // External table: the logical name is emitted unchanged.
    return;
  }
  if (target.table.scope !== undefined) {
    throw new SchemaError(
      `Table "${owner}" references scoped table "${reference.table}"; ` +
        'scope + foreign keys are not supported yet',
    );
  }
  if (reference.columns !== undefined) {
    if (reference.columns.length !== localColumns) {
      throw new SchemaError(
        `Table "${owner}" foreign key has ${localColumns} local column(s) but ` +
          `${reference.columns.length} target column(s)`,
      );
    }
    for (const name of reference.columns) {
      const column = target.columns.get(name);
      if (column === undefined) {
        throw new SchemaError(
          `Table "${owner}" references unknown column "${name}" in table "${reference.table}"`,
        );
      }
      if (column.rowidAlias) {
        throw new SchemaError(
          `Table "${owner}" references rowidAlias column "${name}" of table "${reference.table}" ` +
            '(it is implicit in SQLite)',
        );
      }
    }
    return;
  }
  const targetPrimaryKey = effectivePrimaryKey(target, dialect);
  if (targetPrimaryKey.length === 0) {
    throw new SchemaError(
      `Table "${owner}" foreign key omits target columns but "${reference.table}" has no primary key`,
    );
  }
  if (targetPrimaryKey.length !== localColumns) {
    throw new SchemaError(
      `Table "${owner}" foreign key has ${localColumns} local column(s) but ` +
        `"${reference.table}" primary key has ${targetPrimaryKey.length}`,
    );
  }
}

/**
 * Render a whole schema. `tables` are emitted in the given order (callers own
 * dependency order), then top-level `raw` blocks in declaration order.
 * Statement groups are separated by a blank line and the result ends with one
 * newline (empty input renders as an empty string).
 *
 * This is the only entry point that can resolve a foreign key's logical table
 * name to another table's per-dialect physical name. Targets outside the
 * schema keep their logical name.
 */
export function createSchemaSql(
  schema: SchemaDef | TableDef[],
  dialect: Dialect,
  options: EmitOptions = {},
): string {
  assertDialect(dialect);
  if (!Array.isArray(schema) && (schema === null || typeof schema !== 'object')) {
    throw new SchemaError('SchemaDef must be an object or an array of tables');
  }
  const tables = Array.isArray(schema) ? schema : schema.tables;
  const rawBlocks = Array.isArray(schema) ? [] : (schema.raw ?? []);
  if (!Array.isArray(tables)) throw new SchemaError('SchemaDef.tables must be an array');
  if (!Array.isArray(rawBlocks)) throw new SchemaError('SchemaDef.raw must be an array');

  const analyzedTables: AnalyzedTable[] = [];
  const logicalNames = new Set<string>();
  for (const table of tables) {
    if (logicalNames.has(table.name)) {
      throw new SchemaError(`Duplicate table in schema: "${table.name}"`);
    }
    logicalNames.add(table.name);
    analyzedTables.push(analyzeTable(table));
  }

  const allByLogical = new Map<string, AnalyzedTable>();
  const emittedByLogical = new Map<string, AnalyzedTable>();
  for (const analyzed of analyzedTables) {
    allByLogical.set(analyzed.table.name, analyzed);
    if (tableEmitsDialect(analyzed.table, dialect)) {
      emittedByLogical.set(analyzed.table.name, analyzed);
    }
  }

  // Physical names and index names share the database namespace, so both are
  // checked per dialect; a table (and its indexes) absent from this dialect
  // does not collide here.
  const physicalNames = new Map<string, string>();
  const indexNames = new Set<string>();
  for (const analyzed of emittedByLogical.values()) {
    const physical = physicalTableName(analyzed.table, dialect);
    const previous = physicalNames.get(physical);
    if (previous !== undefined) {
      throw new SchemaError(
        `Tables "${previous}" and "${analyzed.table.name}" both map to ${dialect} table "${physical}"`,
      );
    }
    physicalNames.set(physical, analyzed.table.name);
  }
  for (const analyzed of emittedByLogical.values()) {
    for (const index of analyzed.table.indexes ?? []) {
      if (indexNames.has(index.name)) {
        throw new SchemaError(`Duplicate index name in ${dialect} schema: "${index.name}"`);
      }
      const tableOwner = physicalNames.get(index.name);
      if (tableOwner !== undefined) {
        // SQLite and PostgreSQL both keep relations (tables and indexes) in
        // one namespace, so this would fail at execution time.
        throw new SchemaError(
          `Index "${index.name}" in table "${analyzed.table.name}" collides with ` +
            `${dialect} table "${tableOwner}"`,
        );
      }
      indexNames.add(index.name);
    }
  }

  for (const analyzed of emittedByLogical.values()) {
    for (const column of analyzed.table.columns) {
      if (column.references !== undefined) {
        validateSchemaReference(
          column.references,
          1,
          analyzed.table.name,
          dialect,
          emittedByLogical,
          allByLogical,
        );
      }
    }
    for (const foreignKey of analyzed.table.foreignKeys ?? []) {
      validateSchemaReference(
        foreignKey.references,
        foreignKey.columns.length,
        analyzed.table.name,
        dialect,
        emittedByLogical,
        allByLogical,
      );
    }
  }

  const resolveTableName = (logicalName: string): string => {
    const target = emittedByLogical.get(logicalName);
    return target === undefined ? logicalName : physicalTableName(target.table, dialect);
  };

  const blocks: string[] = [];
  for (const analyzed of emittedByLogical.values()) {
    const statements = renderTableStatements(analyzed, dialect, options, resolveTableName);
    if (statements.length > 0) blocks.push(statements.join('\n\n'));
  }
  for (const raw of rawBlocks) {
    validateRaw(raw);
    if (raw.dialect === 'both' || raw.dialect === dialect) blocks.push(rawSql(raw));
  }

  return blocks.length === 0 ? '' : `${blocks.join('\n\n')}\n`;
}

/*
 * Internal helpers shared with the migration ops (`ops.ts`,
 * `sqlite-alter.ts`, `postgres-alter.ts`). They are implementation details
 * marked `@internal`; the documented public surface is the model / DDL API of
 * this file plus `ops.ts`. They exist so ops reuse the model validation and
 * column rendering instead of copying it.
 */

/** Validate a table definition without emitting SQL (`analyzeTable`). @internal */
export function validateTableDefForOps(table: TableDef): void {
  analyzeTable(table);
}

/** Physical table name for a dialect (`TableDef.name` stays logical). @internal */
export function physicalTableNameForOps(table: TableDef, dialect: Dialect): string {
  return physicalTableName(table, dialect);
}

/** Whether a table contributes DDL to a dialect. @internal */
export function tableEmitsDialectForOps(table: TableDef, dialect: Dialect): boolean {
  return tableEmitsDialect(table, dialect);
}

/**
 * Render one column definition (no leading `ADD COLUMN`), validating it in the
 * context of its table. Used by `ALTER TABLE ... ADD COLUMN`. @internal
 */
export function renderColumnDefinitionForOps(
  column: ColumnDef,
  tableName: string,
  dialect: Dialect,
  options: EmitOptions = {},
): string {
  const analyzed = analyzeTable({ name: tableName, columns: [column] });
  return renderColumn(analyzed, column, dialect, options, (name) => name);
}

/**
 * Render only the `CREATE TABLE` statement of `table`, under `physicalName`.
 * Indexes and raw blocks are not included (the 12-step rebuild creates them
 * after the rename). @internal
 */
export function renderCreateTableStatementForOps(
  table: TableDef,
  physicalName: string,
  dialect: Dialect,
  options: EmitOptions = {},
): string {
  const renamed: TableDef = { ...table, name: physicalName, names: undefined };
  const analyzed = analyzeTable(renamed);
  return renderCreateTable(analyzed, dialect, options, (name) => name);
}

/** Raw block normalized to exactly one trailing `;`. @internal */
export function rawSqlForOps(raw: RawDef): string {
  return rawSql(raw);
}
