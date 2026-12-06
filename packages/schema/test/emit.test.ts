import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import {
  createIndexSql,
  createSchemaSql,
  createTableSql,
  defaultSql,
  literalSql,
  logicalTypeSql,
  nowMsExpression,
  quoteIdentifier,
  quoteStringLiteral,
  SchemaError,
  type LogicalType,
  type TableDef,
} from '../src/index.js';

/**
 * Kitchen-sink fixture: every model feature that can share one logical
 * definition. `autoIncrement` cannot live in the composite-PK table (SQLite
 * only allows it on a sole INTEGER PRIMARY KEY), so it gets its own table.
 */
const owners: TableDef = {
  name: 'owners',
  columns: [
    { name: 'id', type: 'text', primaryKey: true },
    { name: 'name', type: 'text', notNull: true },
    { name: 'email', type: 'text', unique: true },
    {
      name: 'parent_id',
      type: 'text',
      references: { table: 'owners', columns: ['id'], onDelete: 'set null' },
    },
    { name: 'created_at', type: 'timestampMs', notNull: true, default: { kind: 'nowMs' } },
    { name: 'active', type: 'bool01', notNull: true, default: { kind: 'literal', value: true } },
  ],
};

const widgets: TableDef = {
  name: 'widgets',
  columns: [
    { name: 'owner_id', type: 'text', notNull: true },
    { name: 'slug', type: 'text', notNull: true },
    { name: 'name', type: 'text', notNull: true },
    { name: 'display_name', type: 'text', generated: { expression: 'lower(name)' } },
    { name: 'description', type: 'text' },
    { name: 'payload', type: 'json', notNull: true, default: { kind: 'literal', value: '{}' } },
    { name: 'blob_data', type: 'blob' },
    { name: 'ratio', type: 'real', notNull: true, default: { kind: 'literal', value: 0 } },
    { name: 'view_count', type: 'bigint', notNull: true, default: { kind: 'literal', value: 0n } },
    { name: 'enabled', type: 'bool01', notNull: true, default: { kind: 'literal', value: false } },
    {
      name: 'state',
      type: 'text',
      notNull: true,
      check: "state IN ('draft', 'live', 'archived')",
    },
    { name: 'created_at', type: 'timestampMs', notNull: true, default: { kind: 'nowMs' } },
    { name: 'updated_at', type: 'timestampMs', notNull: true, default: { kind: 'nowMs' } },
    { name: 'rowid', type: 'bigint', rowidAlias: true },
  ],
  primaryKey: ['owner_id', 'slug'],
  unique: [['owner_id', 'name']],
  foreignKeys: [
    {
      name: 'widgets_owner_fk',
      columns: ['owner_id'],
      references: { table: 'owners', columns: ['id'], onDelete: 'cascade' },
    },
  ],
  checks: [
    { name: 'widgets_ratio_non_negative', expression: 'ratio >= 0' },
    {
      // Mirrors the PG baseline: NUL characters cannot exist in PostgreSQL text.
      name: 'widgets_name_no_nul',
      expression: {
        sqlite: 'instr(name, char(0)) = 0',
        postgres: 'true',
      },
    },
  ],
  indexes: [
    {
      name: 'widgets_live_by_owner',
      columns: ['owner_id'],
      where: {
        sqlite: "state = 'live'",
        postgres: "state = 'live' AND enabled = 1",
      },
    },
    { name: 'widgets_name_expr', expressions: ['lower(name)'] },
  ],
  raw: [
    {
      dialect: 'sqlite',
      sql: `CREATE TRIGGER "widgets_touch_updated_at"
  AFTER UPDATE OF "name", "payload" ON "widgets"
BEGIN
  UPDATE "widgets"
     SET "updated_at" = ${nowMsExpression('sqlite')}
   WHERE "owner_id" = OLD."owner_id" AND "slug" = OLD."slug";
END;`,
    },
    {
      dialect: 'sqlite',
      sql: `CREATE VIRTUAL TABLE "widgets_fts" USING fts5(
  "name", "description", "owner_id" UNINDEXED, "slug" UNINDEXED, tokenize = 'unicode61'
);`,
    },
    {
      dialect: 'postgres',
      sql: `CREATE FUNCTION "widgets_touch_updated_at"() RETURNS trigger AS $$
BEGIN
  NEW."updated_at" := ${nowMsExpression('postgres')};
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "widgets_touch_updated_at"
  BEFORE UPDATE OF "name", "payload" ON "widgets"
  FOR EACH ROW EXECUTE FUNCTION "widgets_touch_updated_at"();`,
    },
  ],
};

const widgetTags: TableDef = {
  name: 'widget_tags',
  columns: [
    { name: 'owner_id', type: 'text', notNull: true },
    { name: 'slug', type: 'text', notNull: true },
    { name: 'tag', type: 'text', notNull: true },
  ],
  primaryKey: ['owner_id', 'slug', 'tag'],
  foreignKeys: [
    {
      name: 'widget_tags_widget_fk',
      columns: ['owner_id', 'slug'],
      references: {
        table: 'widgets',
        columns: ['owner_id', 'slug'],
        onDelete: 'cascade',
        onUpdate: 'cascade',
      },
    },
  ],
};

const audit: TableDef = {
  name: 'audit',
  columns: [
    { name: 'id', type: 'int', primaryKey: true, autoIncrement: true },
    { name: 'owner_id', type: 'text', notNull: true },
    { name: 'action', type: 'text', notNull: true },
    { name: 'at', type: 'timestampMs', notNull: true, default: { kind: 'nowMs' } },
    { name: 'ok', type: 'bool01', notNull: true, default: { kind: 'literal', value: true } },
  ],
  indexes: [{ name: 'audit_by_owner_at', columns: ['owner_id', 'at'] }],
  raw: [{ dialect: 'both', sql: 'CREATE INDEX "audit_action_idx" ON "audit" ("action")' }],
};

const kv: TableDef = {
  name: 'kv',
  columns: [
    { name: 'key', type: 'text', primaryKey: true },
    { name: 'value', type: 'text', notNull: true },
  ],
  withoutRowid: true,
};

const KITCHEN_SINK = [owners, widgets, widgetTags, audit, kv];

describe('kitchen-sink schema', () => {
  it('emits deterministic SQLite DDL', () => {
    expect(createSchemaSql(KITCHEN_SINK, 'sqlite')).toMatchSnapshot();
  });

  it('emits deterministic PostgreSQL DDL', () => {
    expect(createSchemaSql(KITCHEN_SINK, 'postgres')).toMatchSnapshot();
  });

  it('is stable across repeated calls', () => {
    const first = createSchemaSql(KITCHEN_SINK, 'sqlite');
    const second = createSchemaSql(KITCHEN_SINK, 'sqlite');
    expect(second).toBe(first);
  });

  it('executes the generated SQLite DDL', () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(createSchemaSql(KITCHEN_SINK, 'sqlite'));
      db.exec(`INSERT INTO "owners" ("id", "name") VALUES ('o1', 'Owner')`);
      db.exec(
        `INSERT INTO "widgets" ("owner_id", "slug", "name", "state")
         VALUES ('o1', 'w1', 'Widget', 'draft')`,
      );
      const owner = db
        .prepare('SELECT "created_at" AS created_at, "active" AS active FROM "owners"')
        .get() as { created_at: number; active: number };
      expect(owner.active).toBe(1);
      expect(owner.created_at).toBeGreaterThan(0);
      const widget = db
        .prepare('SELECT "display_name" AS display_name, "rowid" AS rowid FROM "widgets"')
        .get() as { display_name: string; rowid: number };
      expect(widget.display_name).toBe('widget');
      expect(widget.rowid).toBe(1);
      db.close();
    } catch (error) {
      db.close();
      throw error;
    }
  });

  it('emits table, indexes, then matching raw blocks', () => {
    const statements = createTableSql(widgets, 'sqlite');
    expect(statements).toHaveLength(5);
    expect(statements[0]?.startsWith('CREATE TABLE "widgets"')).toBe(true);
    expect(statements[1]).toContain('CREATE INDEX "widgets_live_by_owner"');
    expect(statements[2]).toContain('CREATE INDEX "widgets_name_expr"');
    expect(statements[3]).toContain('CREATE TRIGGER "widgets_touch_updated_at"');
    expect(statements[4]).toContain('CREATE VIRTUAL TABLE "widgets_fts"');

    const pg = createTableSql(widgets, 'postgres');
    expect(pg).toHaveLength(4);
    expect(pg[3]).toContain('LANGUAGE plpgsql');
    expect(pg.join('\n')).not.toContain('fts5');

    const both = createTableSql(audit, 'postgres');
    expect(both[both.length - 1]).toBe('CREATE INDEX "audit_action_idx" ON "audit" ("action");');
  });
});

describe('logical type mapping', () => {
  const cases: Array<[LogicalType, string, string]> = [
    ['text', 'TEXT', 'TEXT'],
    ['int', 'INTEGER', 'INTEGER'],
    ['bigint', 'INTEGER', 'BIGINT'],
    ['real', 'REAL', 'DOUBLE PRECISION'],
    ['blob', 'BLOB', 'BYTEA'],
    ['json', 'TEXT', 'TEXT'],
    ['bool01', 'INTEGER', 'INTEGER'],
    ['timestampMs', 'INTEGER', 'BIGINT'],
  ];

  for (const [type, sqlite, postgres] of cases) {
    it(`maps ${type}`, () => {
      expect(logicalTypeSql(type, 'sqlite')).toBe(sqlite);
      expect(logicalTypeSql(type, 'postgres')).toBe(postgres);
    });
  }

  it('rejects an unknown type at runtime', () => {
    expect(() => logicalTypeSql('tsvector' as LogicalType, 'postgres')).toThrow(SchemaError);
  });
});

describe('autoIncrement / rowidAlias / withoutRowid', () => {
  it('uses SQLite AUTOINCREMENT and PostgreSQL identity for a primary key', () => {
    const sqlite = createTableSql(audit, 'sqlite')[0] ?? '';
    expect(sqlite).toContain('"id" INTEGER PRIMARY KEY AUTOINCREMENT');
    const postgres = createTableSql(audit, 'postgres')[0] ?? '';
    expect(postgres).toContain('"id" BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY');
  });

  it('hides rowidAlias on SQLite and emits an identity column on PostgreSQL', () => {
    const sqlite = createTableSql(widgets, 'sqlite')[0] ?? '';
    expect(sqlite).not.toContain('"rowid"');
    expect(sqlite).toContain('PRIMARY KEY ("owner_id", "slug")');
    const postgres = createTableSql(widgets, 'postgres')[0] ?? '';
    expect(postgres).toContain('"rowid" BIGINT GENERATED ALWAYS AS IDENTITY');
  });

  it('emits WITHOUT ROWID only for SQLite', () => {
    const sqlite = createTableSql(kv, 'sqlite')[0] ?? '';
    expect(sqlite.endsWith(') WITHOUT ROWID;')).toBe(true);
    const postgres = createTableSql(kv, 'postgres')[0] ?? '';
    expect(postgres.endsWith(');')).toBe(true);
    expect(postgres).not.toContain('WITHOUT ROWID');
  });

  it('rejects invalid autoIncrement/rowidAlias combinations', () => {
    const notSolePk: TableDef = {
      name: 't',
      columns: [
        { name: 'a', type: 'int', autoIncrement: true },
        { name: 'b', type: 'text' },
      ],
      primaryKey: ['a', 'b'],
    };
    expect(() => createTableSql(notSolePk, 'sqlite')).toThrow(/only primary key/);

    const tableLevelPk: TableDef = {
      name: 't',
      columns: [{ name: 'a', type: 'int', autoIncrement: true }],
      primaryKey: ['a'],
    };
    expect(() => createTableSql(tableLevelPk, 'sqlite')).toThrow(/set primaryKey: true/);

    const textAuto: TableDef = {
      name: 't',
      columns: [{ name: 'a', type: 'text', primaryKey: true, autoIncrement: true }],
    };
    expect(() => createTableSql(textAuto, 'sqlite')).toThrow(/integer-like/);

    const rowidPk: TableDef = {
      name: 't',
      columns: [{ name: 'a', type: 'int', primaryKey: true, rowidAlias: true }],
    };
    expect(() => createTableSql(rowidPk, 'sqlite')).toThrow(/cannot be a primary key/);

    const constrainedRowid: TableDef = {
      name: 't',
      columns: [
        { name: 'a', type: 'text', primaryKey: true },
        { name: 'r', type: 'int', rowidAlias: true, check: 'r > 0' },
      ],
    };
    expect(() => createTableSql(constrainedRowid, 'sqlite')).toThrow(/only supports name\/type/);

    const withoutRowidNoPk: TableDef = {
      name: 't',
      columns: [{ name: 'a', type: 'text' }],
    };
    expect(() => createTableSql({ ...withoutRowidNoPk, withoutRowid: true }, 'sqlite')).toThrow(
      /WITHOUT ROWID but has no primary key/,
    );

    const rowidWithoutRowid: TableDef = {
      name: 't',
      columns: [
        { name: 'a', type: 'text', primaryKey: true },
        { name: 'r', type: 'int', rowidAlias: true },
      ],
      withoutRowid: true,
    };
    expect(() => createTableSql(rowidWithoutRowid, 'sqlite')).toThrow(
      /WITHOUT ROWID with rowidAlias/,
    );
  });
});

describe('indexes', () => {
  it('renders PostgreSQL GIN/HNSW methods and operator classes', () => {
    const gin = createIndexSql(
      'docs',
      { name: 'docs_search_gin', columns: ['tsv'], method: 'gin' },
      'postgres',
    );
    expect(gin).toBe('CREATE INDEX "docs_search_gin" ON "docs" USING GIN ("tsv");');

    const hnsw = createIndexSql(
      'docs',
      {
        name: 'docs_embedding_hnsw',
        expressions: ['embedding'],
        method: 'hnsw',
        opclass: 'vector_cosine_ops',
      },
      'postgres',
    );
    expect(hnsw).toBe(
      'CREATE INDEX "docs_embedding_hnsw" ON "docs" USING HNSW (embedding vector_cosine_ops);',
    );
  });

  it('rejects non-btree methods and operator classes on SQLite', () => {
    const index = { name: 'idx', columns: ['a'], method: 'gin' as const };
    expect(() => createIndexSql('t', index, 'sqlite')).toThrow(/does not support index method/);
    expect(() =>
      createIndexSql('t', { name: 'idx', columns: ['a'], opclass: 'x_ops' }, 'sqlite'),
    ).toThrow(/does not support operator classes/);
  });

  it('supports a dialect-specific expression and predicate', () => {
    const sqlite = createIndexSql(
      'conversations',
      {
        name: 'conversations_one_direct_per_bot',
        columns: ['direct_bot_id'],
        expressions: [{ sqlite: '', postgres: "coalesce(owner_principal_id, '')" }],
        unique: true,
        where: { sqlite: "type = 'direct'", postgres: "type = 'direct' AND read_only = 0" },
      },
      'sqlite',
    );
    expect(sqlite).toBe(
      'CREATE UNIQUE INDEX "conversations_one_direct_per_bot" ON "conversations" ' +
        '("direct_bot_id") WHERE type = \'direct\';',
    );

    const postgres = createIndexSql(
      'conversations',
      {
        name: 'conversations_one_direct_per_bot',
        columns: ['direct_bot_id'],
        expressions: [{ sqlite: '', postgres: "coalesce(owner_principal_id, '')" }],
        unique: true,
        where: { sqlite: "type = 'direct'", postgres: "type = 'direct' AND read_only = 0" },
      },
      'postgres',
    );
    expect(postgres).toBe(
      'CREATE UNIQUE INDEX "conversations_one_direct_per_bot" ON "conversations" ' +
        `("direct_bot_id", coalesce(owner_principal_id, '')) WHERE type = 'direct' AND read_only = 0;`,
    );
  });

  it('supports a shared partial-index predicate', () => {
    const sql = createIndexSql(
      'jobs',
      { name: 'jobs_dedupe', columns: ['dedupe_key'], unique: true, where: "status = 'pending'" },
      'sqlite',
    );
    expect(sql).toBe(
      'CREATE UNIQUE INDEX "jobs_dedupe" ON "jobs" ("dedupe_key") WHERE status = \'pending\';',
    );
  });

  it('rejects empty indexes and multi-field operator classes', () => {
    expect(() => createIndexSql('t', { name: 'idx' }, 'postgres')).toThrow(
      /no columns or expressions/,
    );
    expect(() =>
      createIndexSql(
        't',
        { name: 'idx', columns: ['a', 'b'], method: 'hnsw', opclass: 'x_ops' },
        'postgres',
      ),
    ).toThrow(/more than one field/);
  });
});

describe('current time', () => {
  it('renders the SQLite julianday expression by default', () => {
    expect(nowMsExpression('sqlite')).toBe(
      "CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)",
    );
  });

  it('can use the strftime-seconds variant on SQLite', () => {
    expect(nowMsExpression('sqlite', { sqliteNowMs: 'strftime' })).toBe(
      "CAST(strftime('%s', 'now') AS INTEGER) * 1000",
    );
  });

  it('renders the PostgreSQL epoch expression', () => {
    expect(nowMsExpression('postgres')).toBe('(extract(epoch from now()) * 1000)::bigint');
  });

  it('can use clock_timestamp() for per-statement PostgreSQL time', () => {
    expect(nowMsExpression('postgres', { postgresNowMs: 'statement' })).toBe(
      '(extract(epoch from clock_timestamp()) * 1000)::bigint',
    );
    expect(defaultSql({ kind: 'nowMs' }, 'postgres', { postgresNowMs: 'statement' })).toBe(
      '((extract(epoch from clock_timestamp()) * 1000)::bigint)',
    );
    expect(defaultSql({ kind: 'nowMs' }, 'postgres', { postgresNowMs: 'transaction' })).toBe(
      '((extract(epoch from now()) * 1000)::bigint)',
    );
  });

  it('emits nowMs as a column default on both dialects', () => {
    expect(defaultSql({ kind: 'nowMs' }, 'sqlite')).toBe(
      "(CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER))",
    );
    expect(defaultSql({ kind: 'nowMs' }, 'postgres')).toBe(
      '((extract(epoch from now()) * 1000)::bigint)',
    );
  });

  it('picks the dialect arm of a raw SQL default', () => {
    const expr = { kind: 'sql' as const, sqlite: "('x')", postgres: "('y')" };
    expect(defaultSql(expr, 'sqlite')).toBe("('x')");
    expect(defaultSql(expr, 'postgres')).toBe("('y')");
  });
});

describe('literals and identifiers', () => {
  it('quotes identifiers and string literals', () => {
    expect(quoteIdentifier('select')).toBe('"select"');
    expect(quoteIdentifier('a"b')).toBe('"a""b"');
    expect(quoteStringLiteral("it's")).toBe("'it''s'");
    expect(quoteStringLiteral('a\nb')).toBe("'a\nb'");
  });

  it('renders literal defaults', () => {
    expect(literalSql(null)).toBe('NULL');
    expect(literalSql("it's")).toBe("'it''s'");
    expect(literalSql(42)).toBe('42');
    expect(literalSql(-0)).toBe('0');
    expect(literalSql(12n)).toBe('12');
    expect(literalSql(true)).toBe('1');
    expect(literalSql(false)).toBe('0');
  });

  it('rejects NUL, NaN and infinity', () => {
    expect(() => literalSql('a\u0000b')).toThrow(/NUL/);
    expect(() => literalSql(Number.NaN)).toThrow(/finite/);
    expect(() => literalSql(Number.POSITIVE_INFINITY)).toThrow(/finite/);
    expect(() => quoteIdentifier('')).toThrow(/empty/);
    expect(() => quoteIdentifier('a\u0000b')).toThrow(/NUL/);
  });

  it('escapes reserved words and quotes in a rendered table', () => {
    const table: TableDef = {
      name: 'weird table',
      columns: [
        { name: 'select', type: 'text', default: { kind: 'literal', value: "it's" } },
        { name: 'a"b', type: 'int', notNull: true },
      ],
      unique: [['select', 'a"b']],
      indexes: [{ name: 'idx "quoted"', columns: ['select'] }],
    };
    expect(createTableSql(table, 'sqlite')).toEqual([
      'CREATE TABLE "weird table" (\n' +
        "  \"select\" TEXT DEFAULT 'it''s',\n" +
        '  "a""b" INTEGER NOT NULL,\n' +
        '  UNIQUE ("select", "a""b")\n' +
        ');',
      'CREATE INDEX "idx ""quoted""" ON "weird table" ("select");',
    ]);
  });
});

describe('edge cases', () => {
  it('renders an empty schema as an empty string', () => {
    expect(createSchemaSql([], 'sqlite')).toBe('');
    expect(createSchemaSql([], 'postgres')).toBe('');
  });

  it('renders a minimal table with no indexes or raw blocks', () => {
    const table: TableDef = {
      name: 'memo',
      columns: [{ name: 'id', type: 'text', primaryKey: true }],
    };
    expect(createSchemaSql([table], 'postgres')).toBe(
      'CREATE TABLE "memo" (\n  "id" TEXT PRIMARY KEY\n);\n',
    );
  });

  it('rejects duplicate table and index names in one schema', () => {
    const table: TableDef = {
      name: 'dup',
      columns: [{ name: 'id', type: 'text', primaryKey: true }],
    };
    expect(() => createSchemaSql([table, table], 'sqlite')).toThrow(/Duplicate table/);

    const first: TableDef = { ...table, indexes: [{ name: 'same', columns: ['id'] }] };
    const second: TableDef = {
      name: 'dup2',
      columns: [{ name: 'id', type: 'text', primaryKey: true }],
      indexes: [{ name: 'same', columns: ['id'] }],
    };
    expect(() => createSchemaSql([first, second], 'sqlite')).toThrow(/Duplicate index name/);
  });

  it('rejects an empty table and duplicate columns', () => {
    expect(() => createSchemaSql([{ name: 'empty', columns: [] }], 'sqlite')).toThrow(
      /at least one column/,
    );
    expect(() =>
      createSchemaSql(
        [
          {
            name: 'dupe',
            columns: [
              { name: 'id', type: 'text' },
              { name: 'id', type: 'text' },
            ],
          },
        ],
        'sqlite',
      ),
    ).toThrow(/duplicate column/);
  });

  it('rejects mixing table-level and column-level primary keys', () => {
    const table: TableDef = {
      name: 't',
      columns: [{ name: 'id', type: 'text', primaryKey: true }],
      primaryKey: ['id'],
    };
    expect(() => createTableSql(table, 'sqlite')).toThrow(/both table-level primaryKey/);
  });

  it('rejects a foreign key with mismatched target columns', () => {
    const table: TableDef = {
      name: 't',
      columns: [
        { name: 'a', type: 'text' },
        { name: 'b', type: 'text' },
      ],
      foreignKeys: [
        {
          columns: ['a', 'b'],
          references: { table: 'other', columns: ['id'] },
        },
      ],
    };
    expect(() => createTableSql(table, 'sqlite')).toThrow(/2 local column/);
  });

  it('rejects VIRTUAL generated columns on PostgreSQL but accepts them on SQLite', () => {
    const table: TableDef = {
      name: 't',
      columns: [
        { name: 'a', type: 'text' },
        { name: 'b', type: 'text', generated: { expression: 'lower(a)', stored: false } },
      ],
    };
    expect(createTableSql(table, 'sqlite')[0]).toContain(
      '"b" TEXT GENERATED ALWAYS AS (lower(a)) VIRTUAL',
    );
    expect(() => createTableSql(table, 'postgres')).toThrow(/requires STORED/);
  });

  it('rejects DEFAULT and GENERATED on the same column', () => {
    const table: TableDef = {
      name: 't',
      columns: [
        { name: 'a', type: 'text' },
        {
          name: 'b',
          type: 'text',
          default: { kind: 'literal', value: '' },
          generated: { expression: 'lower(a)' },
        },
      ],
    };
    expect(() => createTableSql(table, 'sqlite')).toThrow(/both DEFAULT and GENERATED/);
  });

  it('rejects generated primary keys and rowidAlias references', () => {
    const generatedPk: TableDef = {
      name: 't',
      columns: [
        {
          name: 'id',
          type: 'text',
          primaryKey: true,
          generated: { expression: "'fixed'" },
        },
      ],
    };
    expect(() => createTableSql(generatedPk, 'sqlite')).toThrow(/generated and cannot be part/);

    const rowidUnique: TableDef = {
      name: 't',
      columns: [
        { name: 'id', type: 'text', primaryKey: true },
        { name: 'r', type: 'int', rowidAlias: true },
      ],
      unique: [['r']],
    };
    expect(() => createTableSql(rowidUnique, 'sqlite')).toThrow(/UNIQUE cannot use rowidAlias/);

    const rowidIndex: TableDef = {
      ...rowidUnique,
      unique: undefined,
      indexes: [{ name: 't_r', columns: ['r'] }],
    };
    expect(() => createTableSql(rowidIndex, 'sqlite')).toThrow(/cannot use rowidAlias column/);
  });
});

describe('scope (shared PostgreSQL tables)', () => {
  const scoped: TableDef = {
    name: 'memory_items',
    scope: { column: 'bot_id' },
    columns: [
      { name: 'id', type: 'text', primaryKey: true },
      { name: 'kind', type: 'text', notNull: true },
      { name: 'rowid', type: 'bigint', rowidAlias: true },
    ],
    indexes: [{ name: 'memory_active', columns: ['kind'] }],
  };

  it('omits the tenant column on SQLite and prefixes keys/indexes on PostgreSQL', () => {
    expect(createTableSql(scoped, 'sqlite')).toEqual([
      'CREATE TABLE "memory_items" (\n' +
        '  "id" TEXT PRIMARY KEY,\n' +
        '  "kind" TEXT NOT NULL\n' +
        ');',
      'CREATE INDEX "memory_active" ON "memory_items" ("kind");',
    ]);

    const postgres = createTableSql(scoped, 'postgres');
    expect(postgres[0]).toBe(
      'CREATE TABLE "memory_items" (\n' +
        '  "bot_id" TEXT NOT NULL,\n' +
        '  "id" TEXT,\n' +
        '  "kind" TEXT NOT NULL,\n' +
        '  "rowid" BIGINT GENERATED ALWAYS AS IDENTITY,\n' +
        '  PRIMARY KEY ("bot_id", "id")\n' +
        ');',
    );
    expect(postgres[1]).toBe('CREATE INDEX "memory_active" ON "memory_items" ("bot_id", "kind");');
    expect(createIndexSql(scoped, { name: 'memory_active', columns: ['kind'] }, 'postgres')).toBe(
      'CREATE INDEX "memory_active" ON "memory_items" ("bot_id", "kind");',
    );
  });

  it('rejects unsupported scope types', () => {
    expect(() =>
      createTableSql(
        {
          name: 't',
          scope: { column: 'bot_id', type: 'int' as 'text' },
          columns: [{ name: 'id', type: 'text', primaryKey: true }],
        },
        'postgres',
      ),
    ).toThrow(/scope type must be "text"/);
  });

  it('rejects the scope column as a regular column, key or index field', () => {
    expect(() =>
      createTableSql(
        {
          name: 't',
          scope: { column: 'bot_id' },
          columns: [{ name: 'bot_id', type: 'text' }],
        },
        'postgres',
      ),
    ).toThrow(/declares scope column "bot_id" as a regular column/);

    expect(() =>
      createTableSql(
        {
          name: 't',
          scope: { column: 'bot_id' },
          columns: [{ name: 'id', type: 'text' }],
          primaryKey: ['bot_id'],
        },
        'postgres',
      ),
    ).toThrow(/primary key cannot contain its scope column "bot_id"/);

    expect(() =>
      createTableSql(
        {
          name: 't',
          scope: { column: 'bot_id' },
          columns: [{ name: 'id', type: 'text', primaryKey: true }],
          unique: [['bot_id']],
        },
        'postgres',
      ),
    ).toThrow(/UNIQUE cannot contain its scope column "bot_id"/);

    expect(() =>
      createTableSql(
        {
          name: 't',
          scope: { column: 'bot_id' },
          columns: [{ name: 'id', type: 'text', primaryKey: true }],
          indexes: [{ name: 't_idx', columns: ['bot_id'] }],
        },
        'postgres',
      ),
    ).toThrow(/cannot contain the scope column "bot_id"/);
  });

  it('rejects foreign keys on a scoped table', () => {
    expect(() =>
      createTableSql(
        {
          name: 't',
          scope: { column: 'bot_id' },
          columns: [
            { name: 'id', type: 'text', primaryKey: true },
            { name: 'owner_id', type: 'text', references: { table: 'owners' } },
          ],
        },
        'postgres',
      ),
    ).toThrow(/scope \+ foreign keys are not supported yet/);

    expect(() =>
      createTableSql(
        {
          name: 't',
          scope: { column: 'bot_id' },
          columns: [{ name: 'id', type: 'text', primaryKey: true }],
          foreignKeys: [{ columns: ['id'], references: { table: 'owners' } }],
        },
        'postgres',
      ),
    ).toThrow(/scope \+ foreign keys are not supported yet/);
  });

  it('rejects expression-only indexes and operator classes on a scoped table', () => {
    expect(() =>
      createTableSql(
        {
          name: 't',
          scope: { column: 'bot_id' },
          columns: [{ name: 'id', type: 'text', primaryKey: true }],
          indexes: [{ name: 't_expr', expressions: ['lower(id)'] }],
        },
        'postgres',
      ),
    ).toThrow(/needs at least one column/);

    expect(() =>
      createTableSql(
        {
          name: 't',
          scope: { column: 'bot_id' },
          columns: [{ name: 'id', type: 'text', primaryKey: true }],
          indexes: [{ name: 't_ops', columns: ['id'], opclass: 'text_ops' }],
        },
        'postgres',
      ),
    ).toThrow(/cannot use opclass/);
  });

  it('prefixes inline UNIQUE and moves it to a table constraint on PostgreSQL', () => {
    const table: TableDef = {
      name: 't',
      scope: { column: 'bot_id' },
      columns: [
        { name: 'id', type: 'text', primaryKey: true },
        { name: 'email', type: 'text', unique: true },
      ],
    };
    const sqlite = createTableSql(table, 'sqlite')[0] ?? '';
    expect(sqlite).toContain('"email" TEXT UNIQUE');
    expect(sqlite).not.toContain('UNIQUE ("bot_id"');
    const postgres = createTableSql(table, 'postgres')[0] ?? '';
    expect(postgres).not.toContain('"email" TEXT UNIQUE');
    expect(postgres).toContain('UNIQUE ("bot_id", "email")');
  });

  it('keeps AUTOINCREMENT inline on SQLite and moves the key to table level on PostgreSQL', () => {
    const table: TableDef = {
      name: 't',
      scope: { column: 'bot_id' },
      columns: [{ name: 'id', type: 'int', primaryKey: true, autoIncrement: true }],
    };
    expect(createTableSql(table, 'sqlite')[0]).toContain('"id" INTEGER PRIMARY KEY AUTOINCREMENT');
    const postgres = createTableSql(table, 'postgres')[0] ?? '';
    expect(postgres).toContain('"id" BIGINT GENERATED ALWAYS AS IDENTITY');
    expect(postgres).not.toContain('IDENTITY PRIMARY KEY');
    expect(postgres).toContain('PRIMARY KEY ("bot_id", "id")');
  });
});

describe('per-dialect physical names', () => {
  const meta: TableDef = {
    name: 'meta',
    names: { postgres: 'memory_meta' },
    scope: { column: 'bot_id' },
    columns: [
      { name: 'key', type: 'text', primaryKey: true },
      { name: 'value', type: 'text', notNull: true },
    ],
    indexes: [{ name: 'meta_key', columns: ['key'] }],
  };

  it('uses the physical name in CREATE TABLE and the index ON clause', () => {
    expect(createTableSql(meta, 'sqlite')[0]).toContain('CREATE TABLE "meta"');
    expect(createTableSql(meta, 'sqlite')[1]).toBe('CREATE INDEX "meta_key" ON "meta" ("key");');
    const postgres = createTableSql(meta, 'postgres');
    expect(postgres[0]).toContain('CREATE TABLE "memory_meta"');
    expect(postgres[0]).toContain('PRIMARY KEY ("bot_id", "key")');
    expect(postgres[1]).toBe('CREATE INDEX "meta_key" ON "memory_meta" ("bot_id", "key");');
  });

  it('uses names.sqlite and rejects an empty physical name', () => {
    const sqliteNamed: TableDef = {
      name: 'logical',
      names: { sqlite: 'physical_sqlite' },
      columns: [{ name: 'id', type: 'text', primaryKey: true }],
    };
    expect(createTableSql(sqliteNamed, 'sqlite')[0]).toContain('CREATE TABLE "physical_sqlite"');
    expect(createTableSql(sqliteNamed, 'postgres')[0]).toContain('CREATE TABLE "logical"');
    expect(() =>
      createTableSql(
        {
          name: 't',
          names: { postgres: '' },
          columns: [{ name: 'id', type: 'text', primaryKey: true }],
        },
        'postgres',
      ),
    ).toThrow(/Identifier must not be empty/);
  });

  it('resolves foreign-key targets in createSchemaSql but not in a standalone table', () => {
    const users: TableDef = {
      name: 'users',
      names: { postgres: 'accounts' },
      columns: [{ name: 'id', type: 'text', primaryKey: true }],
    };
    const notes: TableDef = {
      name: 'notes',
      columns: [
        { name: 'id', type: 'text', primaryKey: true },
        { name: 'user_id', type: 'text', references: { table: 'users' } },
      ],
    };
    expect(createSchemaSql([users, notes], 'postgres')).toContain('REFERENCES "accounts"');
    expect(createSchemaSql([users, notes], 'sqlite')).toContain('REFERENCES "users"');
    // A single table cannot know the target's physical name.
    expect(createTableSql(notes, 'postgres')[0]).toContain('REFERENCES "users"');
  });

  it('keeps the logical name for targets outside the schema', () => {
    const table: TableDef = {
      name: 'local',
      columns: [
        { name: 'id', type: 'text', primaryKey: true },
        { name: 'external_id', type: 'text', references: { table: 'external_table' } },
      ],
    };
    expect(createSchemaSql([table], 'postgres')).toContain('REFERENCES "external_table"');
  });

  it('rejects two logical tables mapping to one physical name in the same dialect', () => {
    const first: TableDef = {
      name: 'first',
      names: { postgres: 'shared' },
      columns: [{ name: 'id', type: 'text', primaryKey: true }],
    };
    const second: TableDef = {
      name: 'second',
      names: { postgres: 'shared' },
      columns: [{ name: 'id', type: 'text', primaryKey: true }],
    };
    expect(() => createSchemaSql([first, second], 'postgres')).toThrow(
      /both map to postgres table "shared"/,
    );
    expect(() => createSchemaSql([first, second], 'sqlite')).not.toThrow();
  });

  it('rejects an index whose name collides with a table in the same dialect', () => {
    const plain: TableDef = {
      name: 'plain',
      columns: [{ name: 'id', type: 'text', primaryKey: true }],
      indexes: [{ name: 'other', columns: ['id'] }],
    };
    const other: TableDef = {
      name: 'other',
      columns: [{ name: 'id', type: 'text', primaryKey: true }],
    };
    expect(() => createSchemaSql([other, plain], 'sqlite')).toThrow(
      /Index "other" in table "plain" collides with sqlite table "other"/,
    );
    expect(() => createSchemaSql([plain, other], 'postgres')).toThrow(
      /Index "other" in table "plain" collides with postgres table "other"/,
    );
  });
});

describe('dialect-limited tables', () => {
  const postgresOnly: TableDef = {
    name: 'messages_search',
    dialects: ['postgres'],
    columns: [
      { name: 'message_id', type: 'text', primaryKey: true },
      {
        name: 'tsv',
        type: 'text',
        sqlType: { sqlite: 'TEXT', postgres: 'TSVECTOR' },
        generated: {
          expression: {
            sqlite: 'message_id',
            postgres: "to_tsvector('simple'::regconfig, message_id)",
          },
        },
      },
    ],
    indexes: [{ name: 'messages_search_tsv', columns: ['tsv'], method: 'gin' }],
  };

  it('returns no statements for an excluded dialect and skips its indexes/raw', () => {
    const withRaw: TableDef = {
      ...postgresOnly,
      raw: [{ dialect: 'sqlite', sql: 'CREATE INDEX "never" ON "messages_search" ("message_id")' }],
    };
    expect(createTableSql(withRaw, 'sqlite')).toEqual([]);
    expect(createSchemaSql([withRaw], 'sqlite')).toBe('');
    expect(
      createIndexSql(withRaw, { name: 'messages_search_tsv', columns: ['tsv'] }, 'sqlite'),
    ).toBe('');
    const postgres = createTableSql(withRaw, 'postgres');
    expect(postgres).toHaveLength(2);
    expect(postgres[0]).toContain('"tsv" TSVECTOR');
    expect(postgres[1]).toContain('USING GIN ("tsv")');
  });

  it('validates the dialects array', () => {
    const empty: TableDef = {
      name: 't',
      dialects: [],
      columns: [{ name: 'id', type: 'text', primaryKey: true }],
    };
    expect(() => createTableSql(empty, 'sqlite')).toThrow(/dialects must be a non-empty array/);
    const unknown = {
      name: 't',
      dialects: ['mysql'],
      columns: [{ name: 'id', type: 'text', primaryKey: true }],
    } as unknown as TableDef;
    expect(() => createTableSql(unknown, 'sqlite')).toThrow(/unknown dialect: mysql/);
    const repeated: TableDef = {
      name: 't',
      dialects: ['postgres', 'postgres'],
      columns: [{ name: 'id', type: 'text', primaryKey: true }],
    };
    expect(() => createTableSql(repeated, 'postgres')).toThrow(/repeats dialect "postgres"/);
  });

  it('checks index names per dialect', () => {
    const pgOnly: TableDef = {
      name: 'pg_only',
      dialects: ['postgres'],
      columns: [{ name: 'id', type: 'text', primaryKey: true }],
      indexes: [{ name: 'shared_idx', columns: ['id'] }],
    };
    const sqliteOnly: TableDef = {
      name: 'sqlite_only',
      dialects: ['sqlite'],
      columns: [{ name: 'id', type: 'text', primaryKey: true }],
      indexes: [{ name: 'shared_idx', columns: ['id'] }],
    };
    expect(() => createSchemaSql([pgOnly, sqliteOnly], 'postgres')).not.toThrow();
    expect(() => createSchemaSql([pgOnly, sqliteOnly], 'sqlite')).not.toThrow();

    const duplicate: TableDef = {
      name: 'duplicate',
      columns: [{ name: 'id', type: 'text', primaryKey: true }],
      indexes: [{ name: 'shared_idx', columns: ['id'] }],
    };
    expect(() => createSchemaSql([duplicate, pgOnly], 'postgres')).toThrow(
      /Duplicate index name in postgres schema/,
    );
  });
});

describe('physical type overrides (sqlType)', () => {
  it('uses the override on each dialect', () => {
    const table: TableDef = {
      name: 'docs',
      columns: [
        { name: 'id', type: 'text', primaryKey: true },
        { name: 'embedding', type: 'blob', sqlType: { sqlite: 'BLOB', postgres: 'vector(1536)' } },
      ],
    };
    expect(createTableSql(table, 'sqlite')[0]).toContain('"embedding" BLOB');
    expect(createTableSql(table, 'postgres')[0]).toContain('"embedding" vector(1536)');
  });

  it('requires both arms and rejects identity columns', () => {
    expect(() =>
      createTableSql(
        {
          name: 't',
          columns: [{ name: 'tsv', type: 'text', sqlType: { sqlite: '', postgres: 'TSVECTOR' } }],
        },
        'postgres',
      ),
    ).toThrow(/sqlType of "tsv" \(sqlite\)/);

    const rowid: TableDef = {
      name: 't',
      columns: [
        { name: 'id', type: 'text', primaryKey: true },
        { name: 'rowid', type: 'bigint', rowidAlias: true, sqlType: 'BIGINT' },
      ],
    };
    expect(() => createTableSql(rowid, 'postgres')).toThrow(/only supports name\/type/);

    const auto: TableDef = {
      name: 't',
      columns: [
        { name: 'id', type: 'int', primaryKey: true, autoIncrement: true, sqlType: 'BIGINT' },
      ],
    };
    expect(() => createTableSql(auto, 'postgres')).toThrow(/cannot override sqlType/);
  });
});

describe('SchemaDef and top-level raw', () => {
  it('emits a raw-only schema after (empty) tables', () => {
    const schema = {
      tables: [],
      raw: [
        { dialect: 'sqlite' as const, sql: 'CREATE VIRTUAL TABLE "fts" USING fts5("text")' },
        { dialect: 'postgres' as const, sql: 'CREATE EXTENSION IF NOT EXISTS pg_trgm' },
      ],
    };
    expect(createSchemaSql(schema, 'sqlite')).toBe(
      'CREATE VIRTUAL TABLE "fts" USING fts5("text");\n',
    );
    expect(createSchemaSql(schema, 'postgres')).toBe('CREATE EXTENSION IF NOT EXISTS pg_trgm;\n');
  });

  it('emits tables first, then top-level raw in declaration order', () => {
    const table: TableDef = {
      name: 't',
      columns: [{ name: 'id', type: 'text', primaryKey: true }],
    };
    const sql = createSchemaSql(
      {
        tables: [table],
        raw: [
          { dialect: 'both', sql: 'CREATE INDEX "raw_one" ON "t" ("id")' },
          { dialect: 'both', sql: 'CREATE INDEX "raw_two" ON "t" ("id")' },
        ],
      },
      'postgres',
    );
    expect(sql.indexOf('CREATE TABLE')).toBeLessThan(sql.indexOf('raw_one'));
    expect(sql.indexOf('raw_one')).toBeLessThan(sql.indexOf('raw_two'));
    expect(sql.endsWith('CREATE INDEX "raw_two" ON "t" ("id");\n')).toBe(true);
  });

  it('rejects a schema object without a tables array', () => {
    expect(() =>
      createSchemaSql({ raw: [] } as unknown as Parameters<typeof createSchemaSql>[0], 'sqlite'),
    ).toThrow(/SchemaDef.tables must be an array/);
  });
});

describe('schema-level foreign-key checks', () => {
  const parent: TableDef = {
    name: 'parent',
    columns: [
      { name: 'a', type: 'text', primaryKey: true },
      { name: 'b', type: 'text', primaryKey: true },
    ],
  };

  it('checks a target primary key arity when target columns are omitted', () => {
    const child: TableDef = {
      name: 'child',
      columns: [
        { name: 'id', type: 'text', primaryKey: true },
        { name: 'a', type: 'text' },
      ],
      foreignKeys: [{ columns: ['a'], references: { table: 'parent' } }],
    };
    expect(() => createSchemaSql([parent, child], 'sqlite')).toThrow(/"parent" primary key has 2/);
  });

  it('checks target columns exist and are not rowid aliases', () => {
    const child: TableDef = {
      name: 'child',
      columns: [
        { name: 'id', type: 'text', primaryKey: true },
        { name: 'a', type: 'text' },
      ],
      foreignKeys: [{ columns: ['a'], references: { table: 'parent', columns: ['missing'] } }],
    };
    expect(() => createSchemaSql([parent, child], 'sqlite')).toThrow(
      /unknown column "missing" in table "parent"/,
    );

    const withRowid: TableDef = {
      name: 'with_rowid',
      columns: [
        { name: 'id', type: 'text', primaryKey: true },
        { name: 'r', type: 'bigint', rowidAlias: true },
      ],
    };
    const bad: TableDef = {
      name: 'bad',
      columns: [
        { name: 'id', type: 'text', primaryKey: true },
        { name: 'r', type: 'text' },
      ],
      foreignKeys: [{ columns: ['r'], references: { table: 'with_rowid', columns: ['r'] } }],
    };
    expect(() => createSchemaSql([withRowid, bad], 'sqlite')).toThrow(
      /references rowidAlias column "r"/,
    );
  });

  it('rejects references to a scoped table', () => {
    const scoped: TableDef = {
      name: 'scoped',
      scope: { column: 'bot_id' },
      columns: [{ name: 'id', type: 'text', primaryKey: true }],
    };
    const child: TableDef = {
      name: 'child',
      columns: [
        { name: 'id', type: 'text', primaryKey: true },
        { name: 'target_id', type: 'text', references: { table: 'scoped' } },
      ],
    };
    expect(() => createSchemaSql([scoped, child], 'postgres')).toThrow(
      /references scoped table "scoped"/,
    );
  });

  it('rejects references to a table excluded from the dialect', () => {
    const pgOnly: TableDef = {
      name: 'pg_only',
      dialects: ['postgres'],
      columns: [{ name: 'id', type: 'text', primaryKey: true }],
    };
    const child: TableDef = {
      name: 'child',
      columns: [
        { name: 'id', type: 'text', primaryKey: true },
        { name: 'target_id', type: 'text', references: { table: 'pg_only' } },
      ],
    };
    expect(() => createSchemaSql([pgOnly, child], 'sqlite')).toThrow(/not emitted for sqlite/);
    expect(() => createSchemaSql([pgOnly, child], 'postgres')).not.toThrow();
  });
});

describe('determinism and input immutability', () => {
  it('renders identical SQL twice without mutating the definition', () => {
    const schema = {
      tables: [
        {
          name: 'meta',
          names: { postgres: 'memory_meta' },
          scope: { column: 'bot_id' },
          columns: [
            { name: 'key', type: 'text', primaryKey: true },
            { name: 'value', type: 'text', notNull: true },
          ],
          indexes: [{ name: 'meta_key', columns: ['key'] }],
        } satisfies TableDef,
        {
          name: 'search',
          dialects: ['postgres'] as const,
          columns: [
            { name: 'id', type: 'text', primaryKey: true },
            {
              name: 'tsv',
              type: 'text',
              sqlType: { sqlite: 'TEXT', postgres: 'TSVECTOR' },
              generated: {
                expression: {
                  sqlite: 'id',
                  postgres: "to_tsvector('simple'::regconfig, id)",
                },
              },
            },
          ],
          indexes: [{ name: 'search_tsv', columns: ['tsv'], method: 'gin' }],
        } satisfies TableDef,
      ],
      raw: [{ dialect: 'postgres' as const, sql: 'CREATE EXTENSION IF NOT EXISTS pg_trgm' }],
    };
    const before = JSON.stringify(schema);
    const first = createSchemaSql(schema, 'postgres');
    const second = createSchemaSql(schema, 'postgres');
    expect(second).toBe(first);
    expect(JSON.stringify(schema)).toBe(before);
  });
});
