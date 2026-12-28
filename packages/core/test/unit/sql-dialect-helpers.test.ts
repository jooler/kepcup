import Database from 'better-sqlite3-multiple-ciphers';
import { describe, expect, it } from 'vitest';

import { isForeignKeyViolation, isUniqueViolation } from '../../src/data/sql-errors.js';
import {
  sqlBoolOr,
  sqlByteLength,
  sqlInsertIgnore,
  sqlIntSum,
  sqlIs,
  sqlJsonArrayLength,
  sqlJsonArrayLengthAt,
  sqlJsonFlag,
  sqlJsonHasMember,
  sqlJsonNumber,
  sqlJsonSet,
  sqlJsonSetJson,
  sqlJsonSetText,
  sqlJsonText,
  sqlLikeInsensitive,
  sqlMax,
  sqlMin,
  sqlStrPos,
  sqlTrimWhitespace,
} from '../../src/domain/dialect.js';

/**
 * P4A Batch 0: the SQL fragments Batch 1-4 swap into every remaining
 * SQLite-only statement. The SQLite side must reproduce the hand-written SQL
 * token for token (the old call sites are replaced by these helpers); the
 * PostgreSQL side must be executable with explicitly typed parameters.
 */
describe('dialect helpers: JSON reads', () => {
  it('sqlJsonNumber reads a number member (bigint default, numeric, root)', () => {
    expect(sqlJsonNumber('sqlite', 'content_json', '$.schedule.runAt')).toBe(
      "json_extract(content_json, '$.schedule.runAt')",
    );
    expect(sqlJsonNumber('postgres', 'content_json', '$.schedule.runAt')).toBe(
      "cast((content_json)::jsonb #>> '{schedule,runAt}' as bigint)",
    );
    expect(sqlJsonNumber('postgres', 'content_json', '$.usage.cost', 'numeric')).toBe(
      "cast((content_json)::jsonb #>> '{usage,cost}' as numeric)",
    );
    // Root path: `json_extract(col, '$')` vs `#>> '{}'` (whole document as text).
    expect(sqlJsonNumber('sqlite', 'content_json', '$')).toBe("json_extract(content_json, '$')");
    expect(sqlJsonNumber('postgres', 'content_json', '$')).toBe(
      "cast((content_json)::jsonb #>> '{}' as bigint)",
    );
    // One-level path keeps the same shape as the multi-level ones.
    expect(sqlJsonNumber('postgres', 'content_json', '$.deliveries')).toBe(
      "cast((content_json)::jsonb #>> '{deliveries}' as bigint)",
    );
  });

  it('sqlJsonArrayLength maps json_array_length to jsonb_array_length', () => {
    expect(sqlJsonArrayLength('sqlite', 'output_message_ids_json')).toBe(
      'json_array_length(output_message_ids_json)',
    );
    expect(sqlJsonArrayLength('postgres', 'output_message_ids_json')).toBe(
      'jsonb_array_length(output_message_ids_json::jsonb)',
    );
  });

  it('sqlJsonArrayLengthAt guards PG scalars and coalesces missing members', () => {
    expect(sqlJsonArrayLengthAt('sqlite', 'content_json', '$.artifacts')).toBe(
      "coalesce(json_array_length(content_json, '$.artifacts'), 0)",
    );
    expect(sqlJsonArrayLengthAt('postgres', 'content_json', '$.artifacts')).toBe(
      "case when jsonb_typeof(content_json::jsonb #> '{artifacts}') = 'array' " +
        "then jsonb_array_length(content_json::jsonb #> '{artifacts}') else 0 end",
    );
    expect(sqlJsonArrayLengthAt('postgres', 'content_json', '$.a.b')).toBe(
      "case when jsonb_typeof(content_json::jsonb #> '{a,b}') = 'array' " +
        "then jsonb_array_length(content_json::jsonb #> '{a,b}') else 0 end",
    );
  });

  it('sqlJsonArrayLengthAt SQLite execution: missing, JSON null, non-array and array', () => {
    const db = new Database(':memory:');
    try {
      db.exec('create table docs (doc text)');
      const stmt = db.prepare(
        `select ${sqlJsonArrayLengthAt('sqlite', 'doc', '$.artifacts')} as n from docs`,
      );
      const count = (doc: string): number => {
        db.prepare('delete from docs').run();
        db.prepare('insert into docs (doc) values (?)').run(doc);
        return (stmt.get() as { n: number }).n;
      };
      expect(count('{}')).toBe(0);
      expect(count('{"artifacts":null}')).toBe(0);
      expect(count('{"artifacts":{}}')).toBe(0);
      expect(count('{"artifacts":"x"}')).toBe(0);
      expect(count('{"artifacts":5}')).toBe(0);
      expect(count('{"artifacts":[1,2]}')).toBe(2);
    } finally {
      db.close();
    }
  });

  it('sqlJsonHasMember reports presence, JSON null included', () => {
    expect(sqlJsonHasMember('sqlite', 'content_json', '$.todoTitle')).toBe(
      "(json_type(content_json, '$.todoTitle') is not null)",
    );
    expect(sqlJsonHasMember('postgres', 'content_json', '$.todoTitle')).toBe(
      "(content_json::jsonb #> '{todoTitle}' is not null)",
    );
    const db = new Database(':memory:');
    try {
      db.exec('create table docs (doc text)');
      const stmt = db.prepare(
        `select ${sqlJsonHasMember('sqlite', 'doc', '$.todoTitle')} as present from docs`,
      );
      const has = (doc: string): number => {
        db.prepare('delete from docs').run();
        db.prepare('insert into docs (doc) values (?)').run(doc);
        return (stmt.get() as { present: number }).present;
      };
      expect(has('{}')).toBe(0);
      expect(has('{"todoTitle":null}')).toBe(1);
      expect(has('{"todoTitle":""}')).toBe(1);
      expect(has('{"todoTitle":"事项"}')).toBe(1);
    } finally {
      db.close();
    }
  });

  it('sqlStrPos maps instr to strpos', () => {
    expect(sqlStrPos('sqlite', 'trigger_message_ids_json', '?')).toBe(
      'instr(trigger_message_ids_json, ?)',
    );
    expect(sqlStrPos('postgres', 'trigger_message_ids_json', '?')).toBe(
      'strpos(trigger_message_ids_json, ?)',
    );
    expect(sqlStrPos('sqlite', "coalesce(trigger_parts_json, '')", '?')).toBe(
      "instr(coalesce(trigger_parts_json, ''), ?)",
    );
    expect(sqlStrPos('postgres', "coalesce(trigger_parts_json, '')", '?')).toBe(
      "strpos(coalesce(trigger_parts_json, ''), ?)",
    );
  });

  it('sqlByteLength counts UTF-8 bytes through a blob cast / octet_length', () => {
    expect(sqlByteLength('sqlite', 'value_json')).toBe('length(cast(value_json as blob))');
    expect(sqlByteLength('postgres', 'value_json')).toBe('octet_length(value_json)');
  });

  it('sqlJsonSetText and sqlJsonSetJson are the single-path forms of sqlJsonSet', () => {
    expect(sqlJsonSetText('sqlite', 'content_json', '$.answer', '?')).toBe(
      "json_set(content_json, '$.answer', ?)",
    );
    expect(sqlJsonSetText('postgres', 'content_json', '$.answer', '?')).toBe(
      "jsonb_set(coalesce(content_json::jsonb, '{}'::jsonb), '{answer}', coalesce(to_jsonb((?)::text), 'null'::jsonb), true)::text",
    );
    expect(sqlJsonSetJson('sqlite', 'content_json', '$.setting', '?')).toBe(
      "json_set(content_json, '$.setting', json(?))",
    );
    expect(sqlJsonSetJson('postgres', 'content_json', '$.setting', '?')).toBe(
      "jsonb_set(coalesce(content_json::jsonb, '{}'::jsonb), '{setting}', coalesce((?)::jsonb, 'null'::jsonb), true)::text",
    );
    expect(sqlJsonSetText('sqlite', 'content_json', '$.a', '?')).toBe(
      sqlJsonSet('sqlite', 'content_json', [{ path: '$.a', value: '?' }]),
    );
    expect(sqlJsonSetJson('postgres', 'content_json', '$.a', '?')).toBe(
      sqlJsonSet('postgres', 'content_json', [{ path: '$.a', value: '?', json: true }]),
    );
  });
});

describe('dialect helpers: json_set', () => {
  it('SQLite output stays the hand-written json_set, in assignment order', () => {
    // The exact statement schedule/service.ts wrote by hand before P4A.
    expect(
      sqlJsonSet('sqlite', 'content_json', [
        { path: '$.offer.status', value: '?' },
        { path: '$.offer.decidedAt', value: '?', type: 'bigint' },
        { path: '$.text', value: '?' },
        { path: '$.offer.scheduleId', value: '?' },
        { path: '$.schedule', value: '?', json: true },
      ]),
    ).toBe(
      "json_set(content_json, '$.offer.status', ?, '$.offer.decidedAt', ?, '$.text', ?, '$.offer.scheduleId', ?, '$.schedule', json(?))",
    );
    // A literal (non-placeholder) value passes through unchanged.
    expect(sqlJsonSet('sqlite', 'content_json', [{ path: '$.delivery', value: "'queued'" }])).toBe(
      "json_set(content_json, '$.delivery', 'queued')",
    );
  });

  it('PostgreSQL output chains jsonb_set, coalesces SQL NULL to JSON null', () => {
    expect(
      sqlJsonSet('postgres', 'content_json', [
        { path: '$.offer.status', value: '?' },
        { path: '$.offer.decidedAt', value: '?', type: 'bigint' },
        { path: '$.text', value: '?' },
        { path: '$.offer.scheduleId', value: '?' },
        { path: '$.schedule', value: '?', json: true },
      ]),
    ).toBe(
      'jsonb_set(' +
        'jsonb_set(' +
        'jsonb_set(' +
        'jsonb_set(' +
        "jsonb_set(coalesce(content_json::jsonb, '{}'::jsonb), '{offer,status}', coalesce(to_jsonb((?)::text), 'null'::jsonb), true), " +
        "'{offer,decidedAt}', coalesce(to_jsonb((?)::bigint), 'null'::jsonb), true), " +
        "'{text}', coalesce(to_jsonb((?)::text), 'null'::jsonb), true), " +
        "'{offer,scheduleId}', coalesce(to_jsonb((?)::text), 'null'::jsonb), true), " +
        "'{schedule}', coalesce((?)::jsonb, 'null'::jsonb), true" +
        ')::text',
    );
  });

  it('each non-json value type casts the bare placeholder explicitly', () => {
    const fragment = (type: 'text' | 'bigint' | 'int' | 'boolean'): string =>
      sqlJsonSetText('postgres', 'content_json', '$.a', '?', type);
    expect(fragment('text')).toContain('coalesce(to_jsonb((?)::text), ');
    expect(fragment('bigint')).toContain('coalesce(to_jsonb((?)::bigint), ');
    expect(fragment('int')).toContain('coalesce(to_jsonb((?)::int), ');
    expect(fragment('boolean')).toContain('coalesce(to_jsonb((?)::boolean), ');
    // The default is text, so the cast never disappears.
    expect(sqlJsonSetText('postgres', 'content_json', '$.a', '?')).toContain(
      'coalesce(to_jsonb((?)::text), ',
    );
  });

  it('a root path replaces the whole document on both dialects', () => {
    expect(sqlJsonSetText('sqlite', 'content_json', '$', '?')).toBe(
      "json_set(content_json, '$', ?)",
    );
    expect(sqlJsonSetJson('sqlite', 'content_json', '$', '?')).toBe(
      "json_set(content_json, '$', json(?))",
    );
    expect(sqlJsonSetText('postgres', 'content_json', '$', '?')).toBe(
      "coalesce(to_jsonb((?)::text), 'null'::jsonb)::text",
    );
    expect(sqlJsonSetJson('postgres', 'content_json', '$', '?')).toBe(
      "coalesce((?)::jsonb, 'null'::jsonb)::text",
    );
    // Root followed by a member edits the new document.
    expect(
      sqlJsonSet('postgres', 'content_json', [
        { path: '$', value: '?', json: true },
        { path: '$.a', value: '?' },
      ]),
    ).toBe(
      "jsonb_set(coalesce((?)::jsonb, 'null'::jsonb), '{a}', coalesce(to_jsonb((?)::text), 'null'::jsonb), true)::text",
    );
  });

  it('nested paths become PostgreSQL path arrays, not SQLite $.a.b strings', () => {
    expect(sqlJsonSetText('postgres', 'content_json', '$.schedule.status', '?')).toContain(
      "'{schedule,status}'",
    );
    expect(sqlJsonSetText('postgres', 'content_json', '$.schedule.status', '?')).not.toContain(
      '$.schedule.status',
    );
    expect(sqlJsonSetText('sqlite', 'content_json', '$.schedule.status', '?')).toContain(
      "'$.schedule.status'",
    );
  });

  it('rejects an empty assignment list instead of emitting a broken json_set', () => {
    expect(() => sqlJsonSet('sqlite', 'content_json', [])).toThrow(TypeError);
    expect(() => sqlJsonSet('postgres', 'content_json', [])).toThrow(TypeError);
  });
});

describe('dialect helpers: numbers and booleans', () => {
  it('sqlIntSum keeps integer aggregation (PostgreSQL casts numeric to bigint)', () => {
    expect(sqlIntSum('sqlite', 'size_bytes')).toBe('coalesce(sum(size_bytes), 0)');
    expect(sqlIntSum('postgres', 'size_bytes')).toBe(
      'cast(coalesce(sum(size_bytes), 0) as bigint)',
    );
    expect(sqlIntSum('sqlite', 'length(cast(doc_json as blob))')).toBe(
      'coalesce(sum(length(cast(doc_json as blob))), 0)',
    );
    expect(sqlIntSum('postgres', sqlByteLength('postgres', 'doc_json'))).toBe(
      'cast(coalesce(sum(octet_length(doc_json)), 0) as bigint)',
    );
  });

  it('sqlMin maps the two-argument min to least', () => {
    expect(sqlMin('sqlite', 'app_taint.first_at', 'excluded.first_at')).toBe(
      'min(app_taint.first_at, excluded.first_at)',
    );
    expect(sqlMin('postgres', 'app_taint.first_at', 'excluded.first_at')).toBe(
      'least(app_taint.first_at, excluded.first_at)',
    );
  });

  it('sqlBoolOr aggregates 0/1 values through max / bool_or', () => {
    expect(sqlBoolOr('sqlite', 'client_id = ?')).toBe('max(client_id = ?)');
    expect(sqlBoolOr('postgres', 'client_id = ?')).toBe('bool_or(client_id = ?)::int');
  });

  it('sqlLikeInsensitive keeps the LIKE/ILIKE operator only, suffix at the call site', () => {
    expect(sqlLikeInsensitive('sqlite', 'title')).toBe('title like');
    expect(sqlLikeInsensitive('postgres', 'title')).toBe('title ilike');
    expect(`${sqlLikeInsensitive('sqlite', 'title')} ? escape '\\'`).toBe(
      "title like ? escape '\\'",
    );
    expect(`${sqlLikeInsensitive('postgres', 'title')} ? escape '\\'`).toBe(
      "title ilike ? escape '\\'",
    );
  });
});

describe('dialect helpers: existing fragments are unchanged', () => {
  it('sqlMax', () => {
    expect(sqlMax('sqlite', 'a', 'b')).toBe('max(a, b)');
    expect(sqlMax('postgres', 'a', 'b')).toBe('greatest(a, b)');
  });

  it('sqlJsonText', () => {
    expect(sqlJsonText('sqlite', 'content_json', '$.a.b')).toBe(
      "json_extract(content_json, '$.a.b')",
    );
    expect(sqlJsonText('postgres', 'content_json', '$.a.b')).toBe(
      "content_json::jsonb #>> '{a,b}'",
    );
    expect(sqlJsonText('sqlite', 'content_json', '$')).toBe("json_extract(content_json, '$')");
    expect(sqlJsonText('postgres', 'content_json', '$')).toBe("content_json::jsonb #>> '{}'");
  });

  it('sqlJsonFlag', () => {
    expect(sqlJsonFlag('sqlite', 'detail_json', '$.approved')).toBe(
      "json_extract(detail_json, '$.approved')",
    );
    expect(sqlJsonFlag('postgres', 'detail_json', '$.approved')).toBe(
      "((detail_json::jsonb #> '{approved}' = 'true'::jsonb) or " +
        "(detail_json::jsonb #> '{approved}' = '1'::jsonb))::int",
    );
  });

  it('sqlIs', () => {
    expect(sqlIs('sqlite', 'bot_id')).toBe('bot_id is ?');
    expect(sqlIs('postgres', 'bot_id')).toBe('bot_id is not distinct from ?');
  });

  it('sqlInsertIgnore', () => {
    expect(sqlInsertIgnore('sqlite', 'insert into x (a) values (?)')).toBe(
      'insert or ignore into x (a) values (?)',
    );
    expect(sqlInsertIgnore('postgres', 'insert into x (a) values (?)')).toBe(
      'insert into x (a) values (?) on conflict do nothing',
    );
    // A non-insert statement is left alone on SQLite (the regexp is anchored).
    expect(sqlInsertIgnore('sqlite', 'update x set a = 1')).toBe('update x set a = 1');
  });

  it('sqlTrimWhitespace trims the full JS String#trim character set', () => {
    const jsTrimChars =
      ' \t\n\v\f\r\u00A0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF';
    // PostgreSQL: an E-string with C-style / octal / Unicode escapes
    // (\013 is vertical tab; PostgreSQL has no \v escape).
    expect(sqlTrimWhitespace('postgres', 'name')).toBe(
      String.raw`btrim(name, E' \t\n\013\f\r\u00A0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF')`,
    );
    // SQLite: the literal characters inside a normal string.
    expect(sqlTrimWhitespace('sqlite', 'name')).toBe(`trim(name, '${jsTrimChars}')`);

    // SQLite execution: every JS whitespace character is trimmed from both ends,
    // matching String.prototype.trim.
    const db = new Database(':memory:');
    try {
      const stmt = db.prepare(`select ${sqlTrimWhitespace('sqlite', '?')} as t`);
      for (const ch of jsTrimChars) {
        expect((stmt.get(`${ch}x${ch}`) as { t: string }).t).toBe('x');
      }
      expect((stmt.get('x') as { t: string }).t).toBe('x');
    } finally {
      db.close();
    }
  });
});

describe('SQL constraint error predicates', () => {
  const sqliteUnique = Object.assign(new Error('UNIQUE constraint failed: messages.task_id'), {
    code: 'SQLITE_CONSTRAINT_UNIQUE',
  });
  const sqliteForeignKey = Object.assign(new Error('FOREIGN KEY constraint failed'), {
    code: 'SQLITE_CONSTRAINT_FOREIGNKEY',
  });
  const postgresUnique = Object.assign(
    new Error('duplicate key value violates unique constraint "messages_task_terminal"'),
    { code: '23505' },
  );
  const postgresForeignKey = Object.assign(
    new Error(
      'insert or update on table "composer_drafts" violates foreign key constraint "composer_drafts_conversation_id_fkey"',
    ),
    { code: '23503' },
  );

  it('matches SQLite codes', () => {
    expect(isUniqueViolation(sqliteUnique, 'sqlite')).toBe(true);
    expect(isForeignKeyViolation(sqliteForeignKey, 'sqlite')).toBe(true);
    expect(isUniqueViolation(sqliteForeignKey, 'sqlite')).toBe(false);
    expect(isForeignKeyViolation(sqliteUnique, 'sqlite')).toBe(false);
  });

  it('matches PostgreSQL SQLSTATE codes', () => {
    expect(isUniqueViolation(postgresUnique, 'postgres')).toBe(true);
    expect(isForeignKeyViolation(postgresForeignKey, 'postgres')).toBe(true);
    expect(isUniqueViolation(postgresForeignKey, 'postgres')).toBe(false);
    expect(isForeignKeyViolation(postgresUnique, 'postgres')).toBe(false);
  });

  it('matches by message text when the driver code is absent', () => {
    expect(
      isUniqueViolation({ message: 'UNIQUE constraint failed: conversations.card_id' }, 'sqlite'),
    ).toBe(true);
    expect(isForeignKeyViolation({ message: 'FOREIGN KEY constraint failed' }, 'sqlite')).toBe(
      true,
    );
    expect(
      isUniqueViolation(
        { message: 'duplicate key value violates unique constraint "messages_task_terminal"' },
        'postgres',
      ),
    ).toBe(true);
    expect(
      isForeignKeyViolation(
        {
          message:
            'insert or update on table "composer_drafts" violates foreign key constraint "composer_drafts_conversation_id_fkey"',
        },
        'postgres',
      ),
    ).toBe(true);
    // PostgreSQL messages also carry the constraint name; the two names older
    // call sites tested by hand still count on their own.
    expect(isUniqueViolation({ message: 'conversations_one_open_per_card' }, 'postgres')).toBe(
      true,
    );
    expect(isUniqueViolation({ message: 'bots_one_active_butler' }, 'postgres')).toBe(true);
    // A bare driver string (some layers reject with the message alone).
    expect(isUniqueViolation('UNIQUE constraint failed: bots.system_role', 'sqlite')).toBe(true);
  });

  it('follows cause chains up to three links', () => {
    const wrappedTwice = new Error('settings card write failed', {
      cause: new Error('persisting message', { cause: sqliteUnique }),
    });
    expect(isUniqueViolation(wrappedTwice, 'sqlite')).toBe(true);
    const wrappedPostgres = new Error('draft save failed', { cause: postgresForeignKey });
    expect(isForeignKeyViolation(wrappedPostgres, 'postgres')).toBe(true);
    // The documented bound: three cause links below the error itself.
    const wrappedThrice = new Error('outer', {
      cause: new Error('middle', { cause: new Error('inner', { cause: postgresUnique }) }),
    });
    expect(isUniqueViolation(wrappedThrice, 'postgres')).toBe(true);
    // Plain AppError-like wrappers (code is the app code, message is Chinese).
    const appError = Object.assign(new Error('草稿保存失败'), {
      code: 'INTERNAL',
      cause: sqliteForeignKey,
    });
    expect(isForeignKeyViolation(appError, 'sqlite')).toBe(true);
  });

  it('never matches across dialects', () => {
    // SQLite evidence under PostgreSQL.
    expect(isUniqueViolation(sqliteUnique, 'postgres')).toBe(false);
    expect(isForeignKeyViolation(sqliteForeignKey, 'postgres')).toBe(false);
    expect(isUniqueViolation({ message: 'UNIQUE constraint failed: x' }, 'postgres')).toBe(false);
    expect(isForeignKeyViolation({ message: 'FOREIGN KEY constraint failed' }, 'postgres')).toBe(
      false,
    );
    // PostgreSQL evidence under SQLite.
    expect(isUniqueViolation(postgresUnique, 'sqlite')).toBe(false);
    expect(isForeignKeyViolation(postgresForeignKey, 'sqlite')).toBe(false);
    expect(
      isUniqueViolation({ message: 'duplicate key value violates unique constraint' }, 'sqlite'),
    ).toBe(false);
    expect(isUniqueViolation({ message: 'conversations_one_open_per_card' }, 'sqlite')).toBe(false);
    expect(
      isForeignKeyViolation({ message: 'violates foreign key constraint "x_fkey"' }, 'sqlite'),
    ).toBe(false);
  });

  it('does not match ordinary errors, null or empty values', () => {
    for (const dialect of ['sqlite', 'postgres'] as const) {
      expect(isUniqueViolation(new Error('boom'), dialect)).toBe(false);
      expect(isForeignKeyViolation(new Error('boom'), dialect)).toBe(false);
      expect(isUniqueViolation({ code: 'INTERNAL', message: '失败' }, dialect)).toBe(false);
      expect(isUniqueViolation(null, dialect)).toBe(false);
      expect(isUniqueViolation(undefined, dialect)).toBe(false);
      expect(isForeignKeyViolation({}, dialect)).toBe(false);
      expect(isUniqueViolation('timeout', dialect)).toBe(false);
    }
  });
});
