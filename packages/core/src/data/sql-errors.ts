/**
 * Constraint-violation predicates that work on both dialects.
 *
 * Call sites that catch a driver error branch on the dialect through these
 * helpers instead of testing better-sqlite3's error code, which PostgreSQL
 * never produces. Each dialect only accepts its own evidence: a SQLite code or
 * message never matches on `postgres`, and the other way round.
 *
 * - SQLite (better-sqlite3) reports `SQLITE_CONSTRAINT_UNIQUE` /
 *   `SQLITE_CONSTRAINT_FOREIGNKEY` in `error.code` and `UNIQUE constraint
 *   failed: ...` / `FOREIGN KEY constraint failed` in the message.
 * - PostgreSQL (`pg`) reports SQLSTATE `23505` / `23503` in `error.code`; the
 *   message is `duplicate key value violates unique constraint "name"` or
 *   `insert or update on table "t" violates foreign key constraint "name"`.
 *
 * Wrapped errors are followed through their `cause` links (up to three, which
 * covers an `AppError` or `new Error(message, { cause })` around a driver
 * error), and both the code and the message text of every link are checked.
 */
import type { SqlDialect } from './types.js';

const SQLITE_UNIQUE_CODE = 'SQLITE_CONSTRAINT_UNIQUE';
const SQLITE_FOREIGN_KEY_CODE = 'SQLITE_CONSTRAINT_FOREIGNKEY';
const POSTGRES_UNIQUE_CODE = '23505';
const POSTGRES_FOREIGN_KEY_CODE = '23503';

const SQLITE_UNIQUE_TEXT = /unique constraint failed/i;
const SQLITE_FOREIGN_KEY_TEXT = /foreign key constraint failed/i;
const POSTGRES_UNIQUE_TEXT = /violates unique constraint/i;
const POSTGRES_FOREIGN_KEY_TEXT = /violates foreign key constraint/i;

/**
 * Unique index names matched by name for PostgreSQL messages: earlier call
 * sites (the one-open-conversation-per-card index and the single-butler
 * backstop) tested for the bare name, and PostgreSQL embeds it in the message.
 */
const POSTGRES_UNIQUE_INDEXES = ['conversations_one_open_per_card', 'bots_one_active_butler'];

/** `cause` links followed after the error itself. */
const MAX_CAUSE_DEPTH = 3;

type ConstraintKind = 'unique' | 'foreign-key';

/**
 * Whether `error` is a unique-constraint violation on `dialect`: SQLite's
 * `code === 'SQLITE_CONSTRAINT_UNIQUE'` or a `UNIQUE constraint failed`
 * message; PostgreSQL's `code === '23505'` or a `violates unique constraint`
 * message (the unique index names listed above count on their own too).
 *
 * SQLite's separate primary-key code (`SQLITE_CONSTRAINT_PRIMARYKEY`) is not
 * matched; the call sites that route through this helper violate a unique
 * index, not a primary key.
 */
export function isUniqueViolation(error: unknown, dialect: SqlDialect): boolean {
  return matchesConstraint(error, dialect, 'unique');
}

/**
 * Whether `error` is a foreign-key violation on `dialect`: SQLite's
 * `code === 'SQLITE_CONSTRAINT_FOREIGNKEY'` or a `FOREIGN KEY constraint
 * failed` message; PostgreSQL's `code === '23503'` or a `violates foreign key
 * constraint` message.
 */
export function isForeignKeyViolation(error: unknown, dialect: SqlDialect): boolean {
  return matchesConstraint(error, dialect, 'foreign-key');
}

function matchesConstraint(error: unknown, dialect: SqlDialect, kind: ConstraintKind): boolean {
  let current: unknown = error;
  for (let depth = 0; depth <= MAX_CAUSE_DEPTH; depth += 1) {
    if (current === null || current === undefined) return false;
    if (matchesNode(current, dialect, kind)) return true;
    if (typeof current !== 'object') return false;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

function matchesNode(value: unknown, dialect: SqlDialect, kind: ConstraintKind): boolean {
  const code = errorCode(value);
  const text = errorText(value);
  if (dialect === 'sqlite') {
    return kind === 'unique'
      ? code === SQLITE_UNIQUE_CODE || SQLITE_UNIQUE_TEXT.test(text)
      : code === SQLITE_FOREIGN_KEY_CODE || SQLITE_FOREIGN_KEY_TEXT.test(text);
  }
  if (kind === 'unique') {
    return (
      code === POSTGRES_UNIQUE_CODE ||
      POSTGRES_UNIQUE_TEXT.test(text) ||
      POSTGRES_UNIQUE_INDEXES.some((name) => text.includes(name))
    );
  }
  return code === POSTGRES_FOREIGN_KEY_CODE || POSTGRES_FOREIGN_KEY_TEXT.test(text);
}

function errorCode(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const code = (value as { code?: unknown }).code;
  if (typeof code === 'string') return code;
  return typeof code === 'number' ? String(code) : undefined;
}

function errorText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value !== 'object' || value === null) return '';
  const message = (value as { message?: unknown }).message;
  return typeof message === 'string' ? message : '';
}
