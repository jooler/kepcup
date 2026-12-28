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
 *
 * NULL semantics differ: SQLite's scalar `max` returns NULL when either
 * argument is NULL, `greatest` ignores NULL arguments. Every call site has to
 * pass non-NULL operands (columns declared NOT NULL, or wrapped in
 * `coalesce(...)`); otherwise wrap it here in a `CASE` rather than relying on
 * either behaviour.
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
 * Whether a JSON member at `path` exists in the document, as a 0/1-style SQL
 * boolean expression: SQLite's `json_type(column, path) is not null`,
 * PostgreSQL's `(column::jsonb #> '{...}') is not null`. A missing member is
 * false; a present member with JSON `null` is true on both dialects (matching
 * JavaScript's `key !== undefined` on the parsed object).
 */
export function sqlJsonHasMember(dialect: SqlDialect, column: string, path: string): string {
  if (dialect === 'postgres') {
    const members = jsonMembers(path);
    return `(${column}::jsonb #> '{${members.join(',')}}' is not null)`;
  }
  return `(json_type(${column}, '${path}') is not null)`;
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
 * The characters JavaScript's `String.prototype.trim` strips: WhiteSpace
 * (space, tab, NBSP and other Zs, BOM) plus the line terminators / control
 * whitespace (LF, CR, VT, FF, LS, PS). Core's SQL filters must trim the same
 * set so "blank" means the same thing to the UI and to the read predicates.
 */
const JS_TRIM_CHARS =
  ' \t\n\v\f\r\u00A0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF';
/**
 * {@link JS_TRIM_CHARS} spelled for a PostgreSQL E-string: PostgreSQL has no
 * `\v` escape (so vertical tab is the octal `\013`), and the non-ASCII
 * members use \uXXXX Unicode escapes.
 */
const JS_TRIM_CHARS_POSTGRES =
  ' \\t\\n\\013\\f\\r\\u00A0\\u1680\\u2000\\u2001\\u2002\\u2003\\u2004\\u2005\\u2006\\u2007\\u2008\\u2009\\u200A\\u2028\\u2029\\u202F\\u205F\\u3000\\uFEFF';

/**
 * Trims the characters JavaScript's `String.prototype.trim` strips from a text
 * expression: SQLite's `trim(expr, chars)` is PostgreSQL's
 * `btrim(expr, chars)` (PostgreSQL's `trim` takes no character set as a second
 * argument).
 */
export function sqlTrimWhitespace(dialect: SqlDialect, expr: string): string {
  return dialect === 'postgres'
    ? `btrim(${expr}, E'${JS_TRIM_CHARS_POSTGRES}')`
    : `trim(${expr}, '${JS_TRIM_CHARS}')`;
}

/** @deprecated Use {@link sqlTrimWhitespace}; alias kept for callers still importing the old name. */
export const sqlTrimAsciiWhitespace = sqlTrimWhitespace;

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

/**
 * A JSON member read as a number: SQLite's `json_extract(column, '$.a.b')`,
 * PostgreSQL's `cast((column)::jsonb #>> '{a,b}' as bigint)`. A missing member
 * is NULL on both dialects, and a numeric string converts. `type` is the
 * PostgreSQL result type: `bigint` (the default, for counters and epoch
 * milliseconds) or `numeric` (fractional values; note the PostgreSQL adapter
 * only turns `bigint` back into a `number`, so `numeric` arrives as a string).
 */
export function sqlJsonNumber(
  dialect: SqlDialect,
  column: string,
  path: string,
  type: 'bigint' | 'numeric' = 'bigint',
): string {
  if (dialect === 'postgres') {
    return `cast((${column})::jsonb #>> '{${jsonMembers(path).join(',')}}' as ${type})`;
  }
  return `json_extract(${column}, '${path}')`;
}

/**
 * Number of elements in a JSON array: SQLite's `json_array_length(column)`,
 * PostgreSQL's `jsonb_array_length(column::jsonb)`. Null propagates; on
 * PostgreSQL a column holding a non-array document raises an error instead of
 * returning 0, so only use it on columns the schema keeps as arrays.
 */
export function sqlJsonArrayLength(dialect: SqlDialect, column: string): string {
  return dialect === 'postgres'
    ? `jsonb_array_length(${column}::jsonb)`
    : `json_array_length(${column})`;
}

/**
 * Number of elements in a JSON array member at `path`: SQLite's
 * `json_array_length(column, path)` / PostgreSQL's `jsonb_array_length` over
 * the `#>` member. A missing, JSON null, or non-array member counts as 0 on
 * both dialects. PostgreSQL's `jsonb_array_length` raises on a scalar, so the
 * member is guarded by `jsonb_typeof(...) = 'array'` (SQLite already returns 0
 * for scalars and only needs the coalesce for a missing member).
 */
export function sqlJsonArrayLengthAt(dialect: SqlDialect, column: string, path: string): string {
  if (dialect === 'postgres') {
    const members = jsonMembers(path);
    const member = `${column}::jsonb #> '{${members.join(',')}}'`;
    return `case when jsonb_typeof(${member}) = 'array' then jsonb_array_length(${member}) else 0 end`;
  }
  return `coalesce(json_array_length(${column}, '${path}'), 0)`;
}

/**
 * Position of `needle` in `haystack`: SQLite's `instr(haystack, needle)`,
 * PostgreSQL's `strpos(haystack, needle)`. Both count from 1 and return 0 when
 * the needle is absent; NULL propagates.
 */
export function sqlStrPos(dialect: SqlDialect, haystack: string, needle: string): string {
  return dialect === 'postgres'
    ? `strpos(${haystack}, ${needle})`
    : `instr(${haystack}, ${needle})`;
}

/**
 * Length of a text expression in bytes: SQLite's `length(cast(expr as blob))`,
 * PostgreSQL's `octet_length(expr)` (bytes in the database encoding, UTF-8 in
 * core's schemas). SQLite has no `octet_length` and PostgreSQL no `blob` type.
 */
export function sqlByteLength(dialect: SqlDialect, expr: string): string {
  return dialect === 'postgres' ? `octet_length(${expr})` : `length(cast(${expr} as blob))`;
}

/**
 * Sum of an integer expression that must come back as a JavaScript number:
 * SQLite's `coalesce(sum(expr), 0)`; PostgreSQL's
 * `cast(coalesce(sum(expr), 0) as bigint)`. PostgreSQL's bare `sum(bigint)` is
 * `numeric`, which the adapter hands back as a string; the cast to `bigint`
 * makes it an `int8`, which the adapter normalizes to `number`. No rows still
 * sum to 0.
 */
export function sqlIntSum(dialect: SqlDialect, expr: string): string {
  return dialect === 'postgres'
    ? `cast(coalesce(sum(${expr}), 0) as bigint)`
    : `coalesce(sum(${expr}), 0)`;
}

/**
 * Two-argument minimum: SQLite has it as the scalar `min(a, b)`; PostgreSQL
 * spells it `least(a, b)` (its `min` is aggregate-only).
 *
 * NULL semantics differ like {@link sqlMax}: SQLite propagates NULL, `least`
 * ignores it, so both operands must be non-NULL at the call site.
 */
export function sqlMin(dialect: SqlDialect, left: string, right: string): string {
  return dialect === 'postgres' ? `least(${left}, ${right})` : `min(${left}, ${right})`;
}

/**
 * Aggregate OR over a 0/1 expression: SQLite's `max(expr)`; PostgreSQL's
 * `bool_or(expr)::int` (`bool_or` is the only portable spelling; PostgreSQL's
 * `max` rejects a boolean). `expr` must already be a comparison or another
 * boolean expression on PostgreSQL, and 0/1 on SQLite. No rows aggregate to
 * NULL on both dialects.
 */
export function sqlBoolOr(dialect: SqlDialect, expr: string): string {
  return dialect === 'postgres' ? `bool_or(${expr})::int` : `max(${expr})`;
}

/**
 * The case-insensitive `LIKE` operator, without its right-hand side: SQLite's
 * `column like`, PostgreSQL's `column ilike`. Call sites keep the usual
 * ` ? escape '\\'` suffix; PostgreSQL's `ILIKE` takes `ESCAPE` too.
 */
export function sqlLikeInsensitive(dialect: SqlDialect, column: string): string {
  return dialect === 'postgres' ? `${column} ilike` : `${column} like`;
}

/**
 * One member write of {@link sqlJsonSet}. `path` uses the SQLite form
 * (`$`, `$.a`, `$.a.b`); the same path is converted for PostgreSQL.
 */
export interface JsonSetAssignment {
  /** SQLite path form: `$`, `$.a`, `$.a.b`. */
  path: string;
  /** SQL expression of the new value, normally a `?` placeholder. */
  value: string;
  /**
   * The value is JSON text (`JSON.stringify(...)`): SQLite's `json(value)`,
   * PostgreSQL's `(value)::jsonb`. `value` must be a text expression.
   */
  json?: boolean;
  /**
   * Parameter cast for a non-JSON value on PostgreSQL, `text` when omitted.
   * A value bound from JavaScript needs an explicit type: a bare `?` in
   * `to_jsonb(?)` cannot be inferred. Use `boolean` for a JS boolean (not 0/1),
   * `bigint` for counters and epoch milliseconds beyond `int` range.
   */
  type?: 'text' | 'bigint' | 'int' | 'boolean';
}

/**
 * Writes one or more JSON members, in assignment order, and returns the whole
 * document as text.
 *
 * SQLite: `json_set(column, '$.a', ?, '$.b', json(?), ...)` — the same
 * fragment a call site used to write by hand, so replacing a handwritten
 * `json_set` is a text-for-text swap. A `?` bound to NULL writes JSON null.
 *
 * PostgreSQL: a chain of `jsonb_set` over `coalesce(column::jsonb,
 * '{}'::jsonb)`, closed with `::text`:
 *
 * ```sql
 * jsonb_set(
 *   jsonb_set(coalesce(content_json::jsonb, '{}'::jsonb), '{a}',
 *             coalesce(to_jsonb((?)::text), 'null'::jsonb), true),
 *   '{b}', coalesce((?)::jsonb, 'null'::jsonb), true
 * )::text
 * ```
 *
 * Each non-JSON value is `to_jsonb((value)::type)`: the explicit cast gives the
 * placeholder a type, which `to_jsonb(?)` cannot infer. An SQL NULL value is
 * coalesced to `'null'::jsonb`, because `jsonb_set` is strict and would
 * otherwise null out the whole document. JSON values (`json: true`) are cast
 * from text directly and coalesced the same way. Placeholders appear in the
 * same order as `assignments`, which is also SQLite's binding order.
 *
 * Every parent of a written path must already exist. PostgreSQL's
 * `jsonb_set`'s `create_if_missing` only creates the last segment: with
 * `{schedule,status}` and no `schedule` object it returns the document
 * unchanged (it does not raise). SQLite's `json_set` is looser and would create
 * a missing parent object, so a call site that relied on that would silently
 * stop writing on PostgreSQL. The existing call sites already carry the parent
 * (`$.schedule`, `$.setting`, `$.deliveries`, ...) before writing a member; a
 * call site that does not must write the parent first. A root path (`$`)
 * replaces the whole document on both dialects.
 */
export function sqlJsonSet(
  dialect: SqlDialect,
  column: string,
  assignments: readonly JsonSetAssignment[],
): string {
  if (assignments.length === 0) {
    throw new TypeError('sqlJsonSet: at least one assignment is required');
  }
  if (dialect === 'postgres') {
    let document = `coalesce(${column}::jsonb, '{}'::jsonb)`;
    for (const assignment of assignments) {
      const value = postgresJsonValue(assignment);
      const members = jsonMembers(assignment.path);
      document =
        members.length === 0
          ? value
          : `jsonb_set(${document}, '{${members.join(',')}}', ${value}, true)`;
    }
    return `${document}::text`;
  }
  const pairs = assignments.map((assignment) => {
    const value = assignment.json === true ? `json(${assignment.value})` : assignment.value;
    return `'${assignment.path}', ${value}`;
  });
  return `json_set(${column}, ${pairs.join(', ')})`;
}

/**
 * {@link sqlJsonSet} for one scalar member: SQLite's
 * `json_set(column, '$.a', ?)`, PostgreSQL's `jsonb_set(..., coalesce(
 * to_jsonb((?)::text), 'null'::jsonb), ...)`. `type` is the PostgreSQL
 * parameter cast; see {@link JsonSetAssignment.type}.
 */
export function sqlJsonSetText(
  dialect: SqlDialect,
  column: string,
  path: string,
  value: string,
  type: 'text' | 'bigint' | 'int' | 'boolean' = 'text',
): string {
  return sqlJsonSet(dialect, column, [{ path, value, type }]);
}

/**
 * {@link sqlJsonSet} for one JSON-text member: SQLite's
 * `json_set(column, '$.a', json(?))`, PostgreSQL's `jsonb_set(..., (?)
 * ::jsonb, ...)`. `value` must be a text expression holding valid JSON.
 */
export function sqlJsonSetJson(
  dialect: SqlDialect,
  column: string,
  path: string,
  value: string,
): string {
  return sqlJsonSet(dialect, column, [{ path, value, json: true }]);
}

/** The jsonb expression one PostgreSQL assignment stores; SQL NULL means JSON null. */
function postgresJsonValue(assignment: JsonSetAssignment): string {
  if (assignment.json === true) {
    return `coalesce((${assignment.value})::jsonb, 'null'::jsonb)`;
  }
  return `coalesce(to_jsonb((${assignment.value})::${assignment.type ?? 'text'}), 'null'::jsonb)`;
}
