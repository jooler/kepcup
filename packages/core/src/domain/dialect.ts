/**
 * The few SQL constructs that differ between the two dialects, as helpers that
 * return SQL fragments.
 *
 * Core writes one SQL text per query for both SQLite and PostgreSQL. Where the
 * dialects disagree the call site branches through one of these helpers instead
 * of keeping two copies of the whole statement. Only constructs that were
 * actually hit while running the main paths use a helper; everything else stays
 * in plain, portable SQL.
 */
import type { SqlDialect } from '../data/types.js';

/**
 * Two-argument maximum. SQLite has it as the scalar `max(a, b)`; PostgreSQL
 * spells the same thing `greatest(a, b)` (its `max` is aggregate-only).
 */
export function sqlMax(dialect: SqlDialect, left: string, right: string): string {
  return dialect === 'postgres' ? `greatest(${left}, ${right})` : `max(${left}, ${right})`;
}

/**
 * Extracts a JSON value as text: SQLite's `json_extract(column, '$.a.b')`,
 * PostgreSQL's `column::jsonb #>> '{a,b}'`. `path` is the SQLite form
 * (`$`, `$.a`, `$.a.b`); member names must be plain identifiers, which every
 * call site in core uses.
 */
export function sqlJsonText(dialect: SqlDialect, column: string, path: string): string {
  const members = jsonMembers(path);
  if (dialect === 'postgres') {
    return `${column}::jsonb #>> '{${members.join(',')}}'`;
  }
  return `json_extract(${column}, '${path}')`;
}

/**
 * JSON boolean member as SQLite's `json_extract` reports it: `1` / `0`, NULL
 * when the member is absent. PostgreSQL compares the JSON value against
 * `true` / `1`, so a boolean or a numeric flag both work.
 */
export function sqlJsonFlag(dialect: SqlDialect, column: string, path: string): string {
  if (dialect === 'postgres') {
    const member = `${column}::jsonb #> '{${jsonMembers(path).join(',')}}'`;
    return `((${member} = 'true'::jsonb) or (${member} = '1'::jsonb))::int`;
  }
  return `json_extract(${column}, '${path}')`;
}

/**
 * Trims ASCII whitespace from a text expression: SQLite's `trim(expr, chars)`
 * is PostgreSQL's `btrim(expr, chars)` (PostgreSQL's `trim` takes no character
 * set as a second argument).
 */
export function sqlTrimAsciiWhitespace(dialect: SqlDialect, expr: string): string {
  return dialect === 'postgres' ? `btrim(${expr}, E' \\t\\n\\r')` : `trim(${expr}, ' \t\n\r')`;
}

function jsonMembers(path: string): string[] {
  return path
    .replace(/^\$\.?/, '')
    .split('.')
    .filter((member) => member.length > 0);
}

/**
 * Null-safe equality with a positional parameter: SQLite's `column is ?` and
 * PostgreSQL's `column is not distinct from ?` both treat `NULL = NULL` as
 * true.
 */
export function sqlIs(dialect: SqlDialect, column: string): string {
  return dialect === 'postgres' ? `${column} is not distinct from ?` : `${column} is ?`;
}

/**
 * Insert that silently skips a row violating a unique constraint: SQLite's
 * `insert or ignore`, PostgreSQL's `insert ... on conflict do nothing` (no
 * conflict target: SQLite's `or ignore` also covers every unique index).
 */
export function sqlInsertIgnore(dialect: SqlDialect, insertSql: string): string {
  if (dialect === 'postgres') return `${insertSql} on conflict do nothing`;
  return insertSql.replace(/^insert\s+/i, 'insert or ignore ');
}
