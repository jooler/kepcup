import { execFile } from 'node:child_process';
import type { ExecFileException } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { accessSync, constants, statSync } from 'node:fs';
import path from 'node:path';

/**
 * PostgreSQL test-database helper (first cut from the core dual-database P0;
 * the PostgreSQL adapter tests of P2 will reuse it heavily).
 *
 * - Executor: `PgExecutor` is the smallest driver-agnostic interface. The P0
 *   workspace has no `pg` dependency, so the implementation talks to `psql`
 *   (`createPsqlExecutor`). It follows the shape of `pg` (`query(text)` returns
 *   `{ rows, rowCount }`), so a `pg` `Pool` / `Client` should satisfy
 *   `PgExecutor` directly and leave `withPgSchema` untouched; confirm that when
 *   P2 wires it up.
 * - Schema isolation: every `withPgSchema` call creates a unique schema (or a
 *   fixed set of schemas named `<unique id>_<suffix>`), hands the caller a
 *   connection string carrying that `search_path`, and drops the schemas with
 *   `cascade` when the callback returns, so concurrent tests never interfere.
 *   The default `search_path` ends with `public`: the types and operators of an
 *   extension belong to the schema the extension lives in and are invisible
 *   without it (see `fallbackSchemas`).
 * - Availability probe: `checkPgTestEnv` / `isPgTestAvailable`, once per
 *   process.
 *
 * Constraints: `scripts/pg-test-env.mjs` loads this file directly through
 * Node's built-in type stripping (same as `bin/fake-acp-agent.ts`), so it may
 * only use erasable TypeScript syntax (no enum / namespace / parameter
 * properties), it must not import relative modules (Node does not resolve
 * `.js` to `.ts`), and it takes types through `import type` only.
 *
 * Seams left for P2:
 * - Parameter binding: `query` takes SQL text only (`psql` has no real
 *   binding). When it grows into `query(text, params?)`, the `pg` side supports
 *   it natively and the psql side rejects calls with params; `withPgSchema`
 *   itself only sends DDL with validated identifiers and needs no parameters.
 * - search_path: the psql executor opens a new connection per statement, so the
 *   connection string's `options` is the only carrier; a `pg` pool honours the
 *   same `connectionString` (the output of `pgSchemaDsn`). A pooled executor
 *   has no process timeout to fall back on, so add `statement_timeout` /
 *   `lock_timeout` to the connection parameters then.
 * - Probe: `checkPgTestEnv` goes through psql today; give `probePgTestEnv` an
 *   executor injection point once a `pg` executor exists.
 * - Extensions: the test database pre-installs vector and pg_trgm in `public`,
 *   which is why a scoped connection string ends its search_path with `public`.
 *   For an adapter that runs `CREATE EXTENSION ... SCHEMA <own schema>` itself,
 *   that statement is a no-op for an already-installed extension: the types stay
 *   in `public`.
 */

/** Environment variable holding the PostgreSQL test-database DSN; blank or unset falls back to `DEFAULT_PG_TEST_DSN`. */
export const PG_TEST_DSN_ENV = 'KEPCUP_TEST_PG_DSN';

/** Loopback test database for local development (any PostgreSQL 16+ with vector and pg_trgm pre-installed). */
export const DEFAULT_PG_TEST_DSN = 'postgres://kepcup:kepcup@127.0.0.1:55432/kepcup_test';

export interface PgQueryResult {
  rows: Record<string, unknown>[];
  /**
   * Affected row count, as the `pg` driver reports it. The psql executor takes
   * it from the command tag (`INSERT 0 3` / `UPDATE 3`); `null` when there is
   * none.
   */
  rowCount: number | null;
}

/**
 * The minimal executor interface. P0 does no parameter binding; P2 extends it
 * to `query(text, params?)` when needed.
 */
export interface PgExecutor {
  /** Runs one SQL statement. */
  query(text: string): Promise<PgQueryResult>;
}

/**
 * The psql executable was not found. Callers treat this as "PostgreSQL
 * unavailable" and skip: it is not a failure of the code under test.
 */
export class PsqlNotFoundError extends Error {
  readonly code = 'PSQL_NOT_FOUND';

  constructor(message: string) {
    super(message);
    this.name = 'PsqlNotFoundError';
  }
}

export interface PsqlExecutorOptions {
  /** Path of the psql executable; defaults to the first one on PATH, then /opt/homebrew/bin, /usr/local/bin, /usr/bin. */
  psql?: string;
  /** Time limit of one statement in milliseconds; psql is killed when it expires. Defaults to 30000. */
  timeoutMs?: number;
}

const DEFAULT_QUERY_TIMEOUT_MS = 30_000;
/** The probe is only a `select 1`, so it must stay well below the test hooks' timeout. */
const PROBE_TIMEOUT_MS = 10_000;
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
// Reproducible, scriptable output: no psqlrc, never prompt for a password,
// unaligned rows without headers and footers, stop at the first error, no pager.
const PSQL_ARGS = ['-X', '-w', '-t', '-A', '-v', 'ON_ERROR_STOP=1', '-P', 'pager=off'];
/** Common install locations tried when PATH has none (the two Homebrew prefixes and Linux distributions). */
const PSQL_FALLBACK_PATHS = ['/opt/homebrew/bin/psql', '/usr/local/bin/psql', '/usr/bin/psql'];
/** Statements starting with one of these are treated as queries (rows come back as JSON); DDL / DML return no rows. */
const QUERY_KEYWORDS = new Set(['select', 'table', 'values', 'with', 'show']);
/** An identifier that needs no quoting: lowercase letters / digits / underscores, at most 63 characters (PostgreSQL silently truncates longer ones). */
const IDENTIFIER = /^[a-z_][a-z0-9_]*$/;
const IDENTIFIER_MAX_LENGTH = 63;
/** Default entries appended to search_path (see `PgSchemaOptions.fallbackSchemas`): `public`, where the pre-installed extensions live. */
const DEFAULT_FALLBACK_SCHEMAS = ['public'];

export function testPgDsn(): string {
  return process.env[PG_TEST_DSN_ENV]?.trim() || DEFAULT_PG_TEST_DSN;
}

/**
 * Whether the environment variable sets the DSN explicitly. If it does, not
 * being able to connect is a failure rather than "unavailable, skip".
 */
function isPgTestDsnExplicit(): boolean {
  return (process.env[PG_TEST_DSN_ENV]?.trim() ?? '') !== '';
}

/** A DSN for logs and error messages: the password is masked both in the URI and in a `password=` key/value pair. */
export function redactPgDsn(dsn: string): string {
  return (
    dsn
      // URI `user:password@`: the password may contain `:` and runs up to the first `@`.
      .replace(/^(postgres(?:ql)?:\/\/)([^:@/?#]*):([^@]*)(@)/, '$1$2:***$4')
      .replace(/(password=)(?:'[^']*'|[^\s&]*)/i, '$1***')
  );
}

let psqlResolved = false;
let psqlLocation: string | undefined;

/** Locates psql; `undefined` when it is not found (cached per process). */
export function findPsql(): string | undefined {
  if (!psqlResolved) {
    psqlLocation = searchPathForPsql() ?? PSQL_FALLBACK_PATHS.find(isExecutableFile);
    psqlResolved = true;
  }
  return psqlLocation;
}

function searchPathForPsql(): string | undefined {
  const file = process.platform === 'win32' ? 'psql.exe' : 'psql';
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (dir !== '') {
      const candidate = path.join(dir, file);
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  return undefined;
}

function isExecutableFile(file: string): boolean {
  try {
    if (!statSync(file).isFile()) return false;
    return process.platform === 'win32' || accessSync(file, constants.X_OK) === undefined;
  } catch {
    return false;
  }
}

/**
 * A `PgExecutor` on top of the psql CLI. One psql process and a new connection
 * per statement (no transaction spans statements).
 *
 * - Only statements starting with select / table / values / with / show return
 *   rows: they are wrapped in `row_to_json` + `json_agg`, so every value is a
 *   JSON scalar (large integers, timestamps and vectors come back as strings or
 *   numbers, not exactly the JavaScript types the `pg` driver would give).
 * - DML only yields `rowCount`; the rows of a `RETURNING` clause are dropped
 *   (write the statement as `with ... select` when the rows are needed). The
 *   `rowCount` of DDL is `null`.
 * - One statement per call, with or without a trailing semicolon. psql's `:name`
 *   variable interpolation still applies (not inside quotes).
 */
export function createPsqlExecutor(dsn: string, options: PsqlExecutorOptions = {}): PgExecutor {
  if (dsn.trim() === '') {
    throw new TypeError('createPsqlExecutor: dsn is required');
  }
  return {
    async query(text: string): Promise<PgQueryResult> {
      const psql = options.psql ?? findPsql();
      if (psql === undefined) {
        throw new PsqlNotFoundError(
          `psql was not found on PATH or in ${PSQL_FALLBACK_PATHS.join(', ')}; ` +
            'install the PostgreSQL client tools',
        );
      }
      const sql = text.trim();
      const isQuery = QUERY_KEYWORDS.has(leadingKeyword(sql));
      const timeoutMs = options.timeoutMs ?? DEFAULT_QUERY_TIMEOUT_MS;
      const stdout = await runPsql(
        psql,
        dsn,
        isQuery ? asJsonRows(sql) : sql,
        // On failure show the caller its own statement, not the row_to_json wrapper.
        sql,
        timeoutMs,
      );
      if (isQuery) {
        const rows = parseJson(stdout, sql);
        return { rows, rowCount: rows.length };
      }
      return { rows: [], rowCount: parseCommandTag(stdout) };
    },
  };
}

function runPsql(
  psql: string,
  dsn: string,
  sql: string,
  statement: string,
  timeoutMs: number,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      psql,
      [...PSQL_ARGS, '-d', dsn],
      {
        timeout: timeoutMs,
        maxBuffer: MAX_OUTPUT_BYTES,
        // Independent of the locale: stdout is always UTF-8.
        env: { ...process.env, PGCLIENTENCODING: 'UTF8' },
      },
      (error, stdout, stderr) => {
        if (error) reject(queryFailure(error, statement, String(stderr), timeoutMs));
        else resolve(String(stdout));
      },
    );
    // psql may exit before reading all of stdin (e.g. a failed connection): the
    // EPIPE on our write is reported through the callback above. Only the
    // stream's error event is swallowed here, so it cannot become an uncaught
    // exception.
    child.stdin?.on('error', () => {});
    child.stdin?.end(sql);
  });
}

function queryFailure(
  error: ExecFileException & { path?: string },
  sql: string,
  stderr: string,
  timeoutMs: number,
): Error {
  if (error.code === 'ENOENT') {
    return new PsqlNotFoundError(
      `psql was not found at "${error.path ?? 'the configured path'}"; ` +
        'install the PostgreSQL client tools or add them to PATH',
    );
  }
  const outcome = error.killed
    ? `psql was terminated after ${timeoutMs}ms`
    : `psql exited with code ${error.code ?? error.signal ?? '?'}`;
  return new PsqlFailure(outcome, stderr, sql);
}

/**
 * psql exited with a non-zero code, or was killed when its time limit expired.
 * `detail` is the first line of stderr (the probe uses it as the reason).
 */
class PsqlFailure extends Error {
  readonly detail: string;

  constructor(outcome: string, stderr: string, sql: string) {
    super(
      [outcome, stderr.trim(), `SQL: ${sql.length > 300 ? `${sql.slice(0, 300)}…` : sql}`]
        .filter((part) => part !== '')
        .join('\n'),
    );
    this.name = 'PsqlFailure';
    this.detail = stderr.split('\n').find((line) => line.trim() !== '') ?? outcome;
  }
}

/** The first keyword after leading whitespace and comments, lowercased. */
function leadingKeyword(sql: string): string {
  let rest = sql;
  for (;;) {
    rest = rest.trimStart();
    if (rest.startsWith('--')) {
      const end = rest.indexOf('\n');
      if (end === -1) return '';
      rest = rest.slice(end + 1);
    } else if (rest.startsWith('/*')) {
      const end = rest.indexOf('*/');
      if (end === -1) return '';
      rest = rest.slice(end + 2);
    } else {
      return /^\w+/.exec(rest)?.[0].toLowerCase() ?? '';
    }
  }
}

function asJsonRows(sql: string): string {
  const body = sql.endsWith(';') ? sql.slice(0, -1).trimEnd() : sql;
  // Newlines around the statement keep a trailing line comment from swallowing the closing `) q`.
  return `select coalesce(json_agg(row_to_json(q)), '[]'::json) from (\n${body}\n) q`;
}

function parseJson(stdout: string, sql: string): Record<string, unknown>[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout.trim());
  } catch {
    throw new Error(`psql returned unparsable JSON for:\n${sql}\nstdout: ${excerpt(stdout)}`);
  }
  if (!Array.isArray(parsed)) {
    throw new Error(`psql returned a non-array result for:\n${sql}\nstdout: ${excerpt(stdout)}`);
  }
  return parsed as Record<string, unknown>[];
}

/** Row count of `INSERT 0 3` / `UPDATE 3` / `DELETE 1` / `MERGE 2`; other command tags carry none. */
function parseCommandTag(stdout: string): number | null {
  const lastLine = stdout.trim().split('\n').at(-1) ?? '';
  const match = /^(?:INSERT \d+|UPDATE|DELETE|MERGE) (\d+)$/.exec(lastLine);
  return match === null ? null : Number(match[1]);
}

function excerpt(text: string): string {
  const flat = text.trim().replaceAll(/\s+/g, ' ');
  return flat.length > 300 ? `${flat.slice(0, 300)}…` : flat;
}

/**
 * Sets `search_path` on a connection string by appending libpq's
 * `options=-c search_path=<comma-separated list>`, in the given order.
 *
 * - Accepts `postgres://` / `postgresql://` URIs only; every other parameter
 *   is kept as is.
 * - Percent-encoding is done by hand instead of with `URLSearchParams`: the
 *   latter encodes a space as `+`, which libpq takes literally (measured:
 *   `unrecognized configuration parameter "+search_path"`).
 * - An `options` parameter that is already present is merged rather than
 *   duplicated (libpq's choice between repeated parameters is not relied upon).
 *   `-c` settings apply in order, so the `search_path` appended here comes last
 *   and wins.
 */
export function pgSchemaDsn(baseDsn: string, schemas: string | readonly string[]): string {
  const names = typeof schemas === 'string' ? [schemas] : schemas;
  if (names.length === 0) {
    throw new TypeError('pgSchemaDsn: at least one schema is required');
  }
  for (const name of names) assertIdentifier(name, 'schema name');
  const base = baseDsn.trim();
  if (!/^postgres(?:ql)?:\/\//.test(base)) {
    throw new TypeError(
      'pgSchemaDsn: base DSN must be a postgres:// or postgresql:// URI connection string',
    );
  }
  const queryAt = base.indexOf('?');
  const prefix = queryAt === -1 ? base : base.slice(0, queryAt);
  const pairs =
    queryAt === -1
      ? []
      : base
          .slice(queryAt + 1)
          .split('&')
          .filter((pair) => pair !== '');
  const setting = `-c search_path=${names.join(',')}`;

  let merged = false;
  const updated = pairs.map((pair) => {
    const separator = pair.indexOf('=');
    const key = separator === -1 ? pair : pair.slice(0, separator);
    if (decodeQueryParam(key) !== 'options') return pair;
    merged = true;
    const existing = separator === -1 ? '' : decodeQueryParam(pair.slice(separator + 1));
    const value = existing === '' ? setting : `${existing} ${setting}`;
    return `options=${encodeQueryParam(value)}`;
  });
  if (!merged) updated.push(`options=${encodeQueryParam(setting)}`);
  return `${prefix}?${updated.join('&')}`;
}

/** Strict RFC 3986 encoding: a space is `%20` (not `+`), and `=`, `,`, `+` are always encoded. */
function encodeQueryParam(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/** Like libpq: only `%XX` is decoded, `+` stays literal, a malformed sequence is kept as is (libpq reports it). */
function decodeQueryParam(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export interface PgSchemaScope {
  /** Unique id of this call; with a single schema it is also the schema name. */
  readonly id: string;
  /** Every schema created (and dropped) by this call, in search_path order. */
  readonly schemas: readonly string[];
  /** `schemas[0]`: where unqualified `create table` / queries land. */
  readonly schema: string;
  /** Connection string whose `search_path` is `schemas` followed by the fallback schemas (in order); hand it to the code under test. */
  readonly dsn: string;
}

export interface PgSchemaOptions {
  /** Database `exec` talks to; defaults to the test database (`testPgDsn()`). */
  dsn?: string;
  /**
   * Fixed layout: one schema `<id>_<suffix>` per suffix (e.g. `core_main` /
   * `core_runs` / `core_memory`), search_path in array order. By default a
   * single schema named `<id>` is created.
   */
  schemas?: readonly string[];
  /**
   * search_path entries that come after the call's own schemas and are neither
   * created nor dropped; defaults to `['public']`.
   *
   * The types and operators of an extension belong to the schema the extension
   * lives in (the test database installs vector / pg_trgm in `public`), and
   * `CREATE EXTENSION IF NOT EXISTS ... SCHEMA x` is a no-op for an extension
   * that is already installed, so without it on the search_path the `vector`
   * type and the `<=>` / `%` operators are not found. Pass `[]` when the code
   * under test manages its own extensions.
   */
  fallbackSchemas?: readonly string[];
}

/**
 * Creates the schemas, hands `{ id, schemas, schema, dsn }` to `fn`, then drops
 * them with `drop schema ... cascade`. The drop runs on every path: when `fn`
 * throws, when a `create schema` fails half-way, and when the drop itself
 * fails. An error already on its way out is never masked by a failed drop; the
 * leak is reported instead.
 *
 * `exec` only sends the create / drop DDL (identifiers are validated, so no
 * parameter binding is needed); code under test opens its own connections with
 * `scope.dsn`.
 */
export async function withPgSchema<T>(
  exec: PgExecutor,
  fn: (scope: PgSchemaScope) => Promise<T>,
  options: PgSchemaOptions = {},
): Promise<T> {
  const id = `t_${randomBytes(6).toString('hex')}`;
  const suffixes = options.schemas ?? [];
  for (const suffix of suffixes) {
    assertIdentifier(suffix, 'schema suffix');
    assertIdentifier(`${id}_${suffix}`, `schema suffix "${suffix}"`);
  }
  const schemas = suffixes.length === 0 ? [id] : suffixes.map((suffix) => `${id}_${suffix}`);
  // Fallback schemas are validated like any other schema name by pgSchemaDsn
  // (lowercase identifier, at most 63 characters).
  const searchPath = [...schemas, ...(options.fallbackSchemas ?? DEFAULT_FALLBACK_SCHEMAS)];
  const scope: PgSchemaScope = {
    id,
    schemas,
    schema: schemas[0]!,
    dsn: pgSchemaDsn(options.dsn ?? testPgDsn(), searchPath),
  };
  // Boxed so that a callback that throws `undefined` still counts as a failure.
  let failure: { error: unknown } | undefined;
  try {
    // PostgreSQL's CREATE SCHEMA takes one name per statement.
    for (const schema of schemas) await exec.query(`create schema ${schema}`);
    const result = await fn(scope);
    return result;
  } catch (error) {
    failure = { error };
    throw error;
  } finally {
    await dropSchemas(exec, schemas, failure);
  }
}

async function dropSchemas(
  exec: PgExecutor,
  schemas: readonly string[],
  failure: { error: unknown } | undefined,
): Promise<void> {
  // IF EXISTS covers a `create schema` that failed half-way: dropping a schema
  // that was never created must not fail the cleanup itself.
  try {
    await exec.query(`drop schema if exists ${schemas.join(', ')} cascade`);
  } catch (cleanupError) {
    // An error thrown from `finally` would replace the pending one, so a failed
    // drop is only reported, not thrown, while another error is propagating.
    if (failure === undefined) throw cleanupError;
    console.warn(
      `[pg-test-db] could not drop schemas ${schemas.join(', ')}; drop them by hand:`,
      cleanupError,
    );
  }
}

function assertIdentifier(name: string, label: string): void {
  if (!IDENTIFIER.test(name)) {
    throw new TypeError(
      `${label} "${name}": expected an unquoted PostgreSQL identifier (/^[a-z_][a-z0-9_]*$/)`,
    );
  }
  if (name.length > IDENTIFIER_MAX_LENGTH) {
    throw new TypeError(`${label} "${name}": longer than ${IDENTIFIER_MAX_LENGTH} characters`);
  }
}

export type PgTestEnv =
  | { readonly available: true; readonly required: boolean; readonly dsn: string }
  | {
      readonly available: false;
      readonly required: boolean;
      readonly dsn: string;
      readonly reason: string;
    };

let probe: Promise<PgTestEnv> | undefined;

/**
 * Probes the test database (once per process, cached); never throws and gives a
 * `reason` when it is unavailable. `required` means the DSN comes from the
 * environment variable.
 */
export function checkPgTestEnv(): Promise<PgTestEnv> {
  probe ??= probePgTestEnv();
  return probe;
}

/**
 * `checkPgTestEnv()` plus the policy: `KEPCUP_TEST_PG_DSN` is set explicitly
 * but the database cannot be reached → throws (the environment was asked for,
 * so it must not be skipped silently); unset and unreachable, or no psql →
 * `false`, and the caller does `ctx.skip()`.
 */
export async function isPgTestAvailable(): Promise<boolean> {
  const env = await checkPgTestEnv();
  if (!env.available && env.required) {
    throw new Error(
      `${PG_TEST_DSN_ENV} is set but the PostgreSQL test database is unusable: ${env.reason}`,
    );
  }
  return env.available;
}

async function probePgTestEnv(): Promise<PgTestEnv> {
  const dsn = testPgDsn();
  const required = isPgTestDsnExplicit();
  try {
    await createPsqlExecutor(dsn, { timeoutMs: PROBE_TIMEOUT_MS }).query('select 1');
    return { available: true, required, dsn };
  } catch (error) {
    return { available: false, required, dsn, reason: unavailableReason(dsn, error) };
  }
}

function unavailableReason(dsn: string, error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof PsqlNotFoundError) return `psql is not available: ${message}`;
  // psql often prints the same connection-error line twice; the first one is enough.
  const detail =
    error instanceof PsqlFailure
      ? error.detail
      : (message.split('\n').find((line) => line.trim() !== '') ?? message);
  return `cannot reach ${redactPgDsn(dsn)}: ${detail}`;
}
