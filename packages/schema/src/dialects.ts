/**
 * Dialect mappings: physical column types, quoting, literals and the current
 * time expression. Pure functions, no state.
 */

import { SchemaError } from './errors.js';
import type {
  DefaultExpr,
  Dialect,
  DialectExpression,
  LiteralValue,
  LogicalType,
  ReferentialAction,
} from './model.js';

/** SQLite flavour of the `nowMs` expression. */
export type SqliteNowMsStyle = 'julianday' | 'strftime';

/** Options shared by the emitters. */
export interface EmitOptions {
  /**
   * SQLite implementation of `nowMs`. `julianday` (default) matches the
   * existing `messages_touch_updated_at` trigger; `strftime` is the
   * `CAST(strftime('%s','now') AS INTEGER) * 1000` form used by SQL predicates
   * in the existing migrations (whole seconds).
   */
  sqliteNowMs?: SqliteNowMsStyle;
  /**
   * PostgreSQL time source for `nowMs`. `transaction` (default) is `now()`,
   * the transaction start time; `statement` is `clock_timestamp()`, the time
   * at the moment the statement runs. Triggers that must not reuse a long
   * transaction's start time need the latter.
   */
  postgresNowMs?: PostgresNowMsStyle;
}

/** PostgreSQL flavour of the `nowMs` expression. */
export type PostgresNowMsStyle = 'transaction' | 'statement';

const SQLITE_TYPES: Record<LogicalType, string> = {
  text: 'TEXT',
  int: 'INTEGER',
  bigint: 'INTEGER',
  real: 'REAL',
  blob: 'BLOB',
  json: 'TEXT',
  bool01: 'INTEGER',
  timestampMs: 'INTEGER',
};

const POSTGRES_TYPES: Record<LogicalType, string> = {
  text: 'TEXT',
  int: 'INTEGER',
  bigint: 'BIGINT',
  real: 'DOUBLE PRECISION',
  blob: 'BYTEA',
  json: 'TEXT',
  bool01: 'INTEGER',
  timestampMs: 'BIGINT',
};

const SQLITE_NOW_MS: Record<SqliteNowMsStyle, string> = {
  julianday: "CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)",
  strftime: "CAST(strftime('%s', 'now') AS INTEGER) * 1000",
};

/** `(extract(epoch from now()) * 1000)::bigint` — UTC milliseconds. */
export const POSTGRES_NOW_MS = '(extract(epoch from now()) * 1000)::bigint';

/** `(extract(epoch from clock_timestamp()) * 1000)::bigint` — per statement. */
export const POSTGRES_CLOCK_NOW_MS = '(extract(epoch from clock_timestamp()) * 1000)::bigint';

const REFERENTIAL_ACTIONS: Record<ReferentialAction, string> = {
  cascade: 'CASCADE',
  restrict: 'RESTRICT',
  'set null': 'SET NULL',
  'set default': 'SET DEFAULT',
  'no action': 'NO ACTION',
};

/** Guard for JavaScript callers that bypass the TypeScript union. */
export function assertDialect(dialect: Dialect): void {
  if (dialect !== 'sqlite' && dialect !== 'postgres') {
    throw new SchemaError(`Unknown dialect: ${String(dialect)}`);
  }
}

/** Physical SQL type for a logical type in one dialect. */
export function logicalTypeSql(type: LogicalType, dialect: Dialect): string {
  assertDialect(dialect);
  const table = dialect === 'sqlite' ? SQLITE_TYPES : POSTGRES_TYPES;
  const sql = table[type];
  if (sql === undefined) throw new SchemaError(`Unknown logical type: ${String(type)}`);
  return sql;
}

/** Double-quote an SQL identifier; embedded quotes are doubled. */
export function quoteIdentifier(name: string): string {
  if (typeof name !== 'string') throw new SchemaError('Identifier must be a string');
  if (name.length === 0 || name.trim().length === 0) {
    throw new SchemaError('Identifier must not be empty');
  }
  if (name.includes('\u0000')) {
    throw new SchemaError(`Identifier must not contain NUL: ${JSON.stringify(name)}`);
  }
  return `"${name.replaceAll('"', '""')}"`;
}

/** Single-quote an SQL string literal; embedded quotes are doubled. */
export function quoteStringLiteral(value: string): string {
  if (value.includes('\u0000')) {
    throw new SchemaError('SQL string literals must not contain NUL');
  }
  return `'${value.replaceAll("'", "''")}'`;
}

/** Render a literal default value. Booleans become 1/0 (both dialects use integer flags). */
export function literalSql(value: LiteralValue): string {
  if (value === null) return 'NULL';
  if (typeof value === 'string') return quoteStringLiteral(value);
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'boolean') return value ? '1' : '0';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new SchemaError(`Default literal must be finite, got ${String(value)}`);
    }
    return Object.is(value, -0) ? '0' : String(value);
  }
  throw new SchemaError(`Unsupported default literal: ${typeof value}`);
}

/** Pick the dialect arm of a `DialectExpression`. */
export function dialectExpression(expression: DialectExpression, dialect: Dialect): string {
  assertDialect(dialect);
  if (typeof expression === 'string') {
    if (expression.trim().length === 0) throw new SchemaError('SQL expression must not be empty');
    return expression;
  }
  const sql = dialect === 'sqlite' ? expression.sqlite : expression.postgres;
  if (typeof sql !== 'string' || sql.trim().length === 0) {
    throw new SchemaError(`SQL expression is empty for ${dialect}`);
  }
  return sql;
}

/**
 * Current UTC time in milliseconds, as a SQL expression.
 *
 * PostgreSQL follows the Plan A convention
 * `(extract(epoch from now()) * 1000)::bigint`; `postgresNowMs: 'statement'`
 * switches to `clock_timestamp()`. SQLite defaults to the `julianday` form
 * already used by the `messages_touch_updated_at` trigger.
 */
export function nowMsExpression(dialect: Dialect, options: EmitOptions = {}): string {
  assertDialect(dialect);
  if (dialect === 'postgres') {
    return options.postgresNowMs === 'statement' ? POSTGRES_CLOCK_NOW_MS : POSTGRES_NOW_MS;
  }
  return SQLITE_NOW_MS[options.sqliteNowMs ?? 'julianday'];
}

/** Render a `DEFAULT` value. */
export function defaultSql(
  definition: DefaultExpr,
  dialect: Dialect,
  options: EmitOptions = {},
): string {
  assertDialect(dialect);
  switch (definition.kind) {
    case 'literal':
      return literalSql(definition.value);
    case 'nowMs':
      return `(${nowMsExpression(dialect, options)})`;
    case 'sql': {
      const sql = dialect === 'sqlite' ? definition.sqlite : definition.postgres;
      if (sql.trim().length === 0) {
        throw new SchemaError(`Default SQL is empty for ${dialect}`);
      }
      return sql;
    }
    default: {
      const unreachable: never = definition;
      throw new SchemaError(`Unknown default kind: ${JSON.stringify(unreachable)}`);
    }
  }
}

/** Uppercase SQL for a referential action. */
export function referentialActionSql(action: ReferentialAction): string {
  const sql = REFERENTIAL_ACTIONS[action];
  if (sql === undefined) throw new SchemaError(`Unknown referential action: ${String(action)}`);
  return sql;
}
