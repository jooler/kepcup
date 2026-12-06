/**
 * PostgreSQL side of the migration ops (Plan A S2).
 *
 * PostgreSQL has real `ALTER TABLE` support for every operation in the first
 * cut, so no operation needs a table rewrite:
 *
 * - `addColumn` / `dropColumn` / `renameColumn` / `renameTable` map 1:1 to
 *   `ALTER TABLE`; the added column is rendered by the shared column emitter
 *   (defaults, `NOT NULL`, `UNIQUE`, inline `REFERENCES`, identity, ...).
 * - `createIndex` / `dropIndex` reuse the schema emitter. PostgreSQL indexes
 *   live in a schema, not under the table, so `DROP INDEX "name"` takes the
 *   bare index name.
 * - `rebuildTable` never drops and recreates the table: on a live database
 *   that loses every row. It only emits the explicit `postgres: Operation[]`
 *   escape hatch; without it the operation is a `SchemaError` so the author
 *   writes the equivalent `ALTER TABLE` statements instead.
 */

import { quoteIdentifier, type EmitOptions } from './dialects.js';
import {
  createIndexSql,
  createTableSql,
  rawSqlForOps,
  renderColumnDefinitionForOps,
} from './emit.js';
import { SchemaError } from './errors.js';
import type { Operation } from './ops.js';

/**
 * Renders a nested operation list to finished blocks (comment + statements),
 * owned by `createMigrationSql` so nested operations keep the same layout.
 */
export type PostgresOperationsRenderer = (operations: readonly Operation[]) => string[];

/**
 * Render one operation for PostgreSQL. Returns no statements when the
 * operation does not apply to PostgreSQL (`raw` for the other dialect, a table
 * excluded by `TableDef.dialects`).
 */
export function createPostgresOperationSql(
  op: Operation,
  options: EmitOptions,
  renderNested: PostgresOperationsRenderer,
): string[] {
  switch (op.kind) {
    case 'createTable':
      return createTableSql(op.table, 'postgres', options);
    case 'dropTable':
      return [`DROP TABLE ${quoteIdentifier(op.table)};`];
    case 'addColumn':
      return [
        `ALTER TABLE ${quoteIdentifier(op.table)} ADD COLUMN ` +
          `${renderColumnDefinitionForOps(op.column, op.table, 'postgres', options)};`,
      ];
    case 'dropColumn':
      return [
        `ALTER TABLE ${quoteIdentifier(op.table)} DROP COLUMN ${quoteIdentifier(op.column)};`,
      ];
    case 'renameColumn':
      return [
        `ALTER TABLE ${quoteIdentifier(op.table)} RENAME COLUMN ` +
          `${quoteIdentifier(op.from)} TO ${quoteIdentifier(op.to)};`,
      ];
    case 'renameTable':
      return [`ALTER TABLE ${quoteIdentifier(op.from)} RENAME TO ${quoteIdentifier(op.to)};`];
    case 'createIndex':
      return [createIndexSql(op.table, op.index, 'postgres', options)];
    case 'dropIndex':
      return [`DROP INDEX ${quoteIdentifier(op.name)};`];
    case 'rebuildTable': {
      if (op.postgres === undefined) {
        throw new SchemaError(
          `rebuildTable "${op.table.name}" needs an explicit "postgres" operation list; ` +
            'PostgreSQL does not drop and recreate the table automatically (that would lose ' +
            'data). Describe the equivalent ALTER operations instead.',
        );
      }
      const blocks = renderNested(op.postgres);
      return blocks.length === 0 ? [] : [blocks.join('\n\n')];
    }
    case 'raw':
      return op.dialect === 'postgres' || op.dialect === 'both' ? [rawSqlForOps(op)] : [];
    default: {
      const unreachable: never = op;
      throw new SchemaError(`Unknown migration operation: ${JSON.stringify(unreachable)}`);
    }
  }
}
