import { describe, expect, it } from 'vitest';
import {
  createMigrationSql,
  SchemaError,
  type CopyMapping,
  type MigrationSpec,
  type Operation,
  type TableDef,
} from '../src/index.js';

/** A small table used by most operation cases. */
const widgets: TableDef = {
  name: 'widgets',
  columns: [
    { name: 'id', type: 'text', primaryKey: true },
    { name: 'name', type: 'text', notNull: true },
  ],
  indexes: [{ name: 'widgets_name', columns: ['name'] }],
};

/** The new definition a SQLite rebuild switches to (drops `legacy`, adds two columns). */
const rebuiltWidgets: TableDef = {
  name: 'widgets',
  columns: [
    { name: 'id', type: 'text', primaryKey: true },
    { name: 'name', type: 'text', notNull: true },
    { name: 'status', type: 'text', notNull: true, default: { kind: 'literal', value: 'active' } },
    { name: 'display_name', type: 'text', generated: { expression: 'lower(name)' } },
  ],
  indexes: [{ name: 'widgets_status', columns: ['status'] }],
};

const rebuiltCopy: CopyMapping[] = [
  { column: 'status', from: "'active'" },
  { column: 'id' },
  { column: 'name' },
];

function spec(operations: Operation[], overrides: Partial<MigrationSpec> = {}): MigrationSpec {
  return {
    name: 'test_migration',
    versions: { sqlite: 91, postgres: 4 },
    store: 'main',
    operations,
    ...overrides,
  };
}

function expectSchemaError(fn: () => unknown, pattern: RegExp): void {
  expect(fn).toThrow(SchemaError);
  expect(fn).toThrow(pattern);
}

describe('createMigrationSql: spec validation', () => {
  it('rejects a non-snake_case or empty name', () => {
    expectSchemaError(
      () =>
        createMigrationSql(
          spec([{ kind: 'dropTable', table: 't' }], { name: 'Bad-Name' }),
          'sqlite',
        ),
      /snake_case/,
    );
    expectSchemaError(
      () => createMigrationSql(spec([{ kind: 'dropTable', table: 't' }], { name: '' }), 'sqlite'),
      /snake_case/,
    );
  });

  it('rejects non-positive and non-integer versions', () => {
    const drop: Operation = { kind: 'dropTable', table: 't' };
    expectSchemaError(
      () => createMigrationSql(spec([drop], { versions: { sqlite: 0, postgres: 1 } }), 'sqlite'),
      /sqlite version must be a positive integer/,
    );
    expectSchemaError(
      () =>
        createMigrationSql(spec([drop], { versions: { sqlite: 1, postgres: 1.5 } }), 'postgres'),
      /postgres version must be a positive integer/,
    );
  });

  it('rejects an unknown store and an empty operation list', () => {
    const drop: Operation = { kind: 'dropTable', table: 't' };
    expectSchemaError(
      () =>
        createMigrationSql(spec([drop], { store: 'other' as MigrationSpec['store'] }), 'sqlite'),
      /unknown store/,
    );
    expectSchemaError(() => createMigrationSql(spec([]), 'sqlite'), /at least one operation/);
  });

  it('rejects malformed operations', () => {
    expectSchemaError(
      () => createMigrationSql(spec([null as unknown as Operation]), 'sqlite'),
      /must be an object/,
    );
    expectSchemaError(
      () => createMigrationSql(spec([{ kind: 'explode' } as unknown as Operation]), 'sqlite'),
      /unknown operation kind/,
    );
    expectSchemaError(
      () =>
        createMigrationSql(
          spec([{ kind: 'addColumn', table: 't' } as unknown as Operation]),
          'sqlite',
        ),
      /needs a column definition/,
    );
    expectSchemaError(
      () => createMigrationSql(spec([{ kind: 'dropTable', table: '' }]), 'sqlite'),
      /must not be empty/,
    );
  });

  it('rejects a non-boolean requiresForeignKeysOff', () => {
    expectSchemaError(
      () =>
        createMigrationSql(
          spec([{ kind: 'dropTable', table: 't' }], {
            requiresForeignKeysOff: 'yes' as unknown as boolean,
          }),
          'sqlite',
        ),
      /must be a boolean/,
    );
  });
});

describe('createMigrationSql: layout and determinism', () => {
  it('puts a comment before each operation, a blank line between statements and one final newline', () => {
    const sql = createMigrationSql(spec([{ kind: 'createTable', table: widgets }]), 'sqlite');
    expect(sql).toBe(
      '-- createTable: widgets\n' +
        'CREATE TABLE "widgets" (\n' +
        '  "id" TEXT PRIMARY KEY,\n' +
        '  "name" TEXT NOT NULL\n' +
        ');\n' +
        '\n' +
        'CREATE INDEX "widgets_name" ON "widgets" ("name");\n',
    );
    expect(sql.endsWith('\n')).toBe(true);
    expect(sql.endsWith('\n\n')).toBe(false);
    expect(sql.split('\n')[0]).toBe('-- createTable: widgets');
  });

  it('renders the same SQL twice and does not mutate the spec', () => {
    const operations: Operation[] = [
      { kind: 'createTable', table: widgets },
      { kind: 'addColumn', table: 'widgets', column: { name: 'note', type: 'text' } },
      { kind: 'renameTable', from: 'widgets', to: 'gadgets' },
      {
        kind: 'rebuildTable',
        table: rebuiltWidgets,
        copy: rebuiltCopy,
        postgres: [{ kind: 'dropColumn', table: 'widgets', column: 'legacy' }],
      },
      { kind: 'raw', dialect: 'both', sql: 'ALTER TABLE "gadgets" ADD COLUMN "extra" TEXT' },
    ];
    const migration = spec(operations, { requiresForeignKeysOff: true });
    const before = JSON.stringify(migration);
    const sqlite = createMigrationSql(migration, 'sqlite');
    const secondSqlite = createMigrationSql(migration, 'sqlite');
    const postgres = createMigrationSql(migration, 'postgres');
    expect(secondSqlite).toBe(sqlite);
    expect(JSON.stringify(migration)).toBe(before);
    expect(postgres.length).toBeGreaterThan(0);
  });

  it('combines create, alter, index and raw operations deterministically', () => {
    const migration = spec(
      [
        { kind: 'createTable', table: widgets },
        {
          kind: 'addColumn',
          table: 'widgets',
          column: {
            name: 'enabled',
            type: 'bool01',
            notNull: true,
            default: { kind: 'literal', value: true },
          },
        },
        {
          kind: 'createIndex',
          table: 'widgets',
          index: { name: 'widgets_enabled', columns: ['enabled'] },
        },
        { kind: 'raw', dialect: 'both', sql: 'ALTER TABLE "widgets" ADD COLUMN "raw_col" TEXT' },
        {
          kind: 'raw',
          dialect: 'sqlite',
          sql: 'CREATE TRIGGER "widgets_touch" AFTER UPDATE ON "widgets" BEGIN SELECT 1; END',
        },
        {
          kind: 'raw',
          dialect: 'postgres',
          sql: 'CREATE INDEX "widgets_extra" ON "widgets" ("name")',
        },
      ],
      { requiresForeignKeysOff: true },
    );
    expect(createMigrationSql(migration, 'sqlite')).toMatchSnapshot();
    expect(createMigrationSql(migration, 'postgres')).toMatchSnapshot();
  });
});

describe('createMigrationSql: requiresForeignKeysOff', () => {
  const migration = spec([{ kind: 'dropTable', table: 't' }], { requiresForeignKeysOff: true });

  it('puts the directive on the first line of SQLite output only', () => {
    const sqlite = createMigrationSql(migration, 'sqlite');
    expect(sqlite.split('\n')[0]).toBe('-- kepcup:foreign-keys=off');
    expect(sqlite).toBe('-- kepcup:foreign-keys=off\n\n-- dropTable: t\nDROP TABLE "t";\n');

    const postgres = createMigrationSql(migration, 'postgres');
    expect(postgres).not.toContain('kepcup:foreign-keys');
    expect(postgres.split('\n')[0]).toBe('-- dropTable: t');
  });

  it('returns an empty string when no operation applies to the dialect', () => {
    const onlyPostgres = spec([{ kind: 'raw', dialect: 'postgres', sql: 'SELECT 1' }], {
      requiresForeignKeysOff: true,
    });
    expect(createMigrationSql(onlyPostgres, 'sqlite')).toBe('');
  });
});

describe('createMigrationSql: createTable / dropTable', () => {
  it('emits CREATE TABLE plus its indexes on both dialects', () => {
    const migration = spec([{ kind: 'createTable', table: widgets }]);
    const sqlite = createMigrationSql(migration, 'sqlite');
    expect(sqlite).toContain('CREATE TABLE "widgets"');
    expect(sqlite).toContain('CREATE INDEX "widgets_name" ON "widgets" ("name");');

    const postgres = createMigrationSql(migration, 'postgres');
    expect(postgres).toContain('CREATE TABLE "widgets"');
    expect(postgres).toContain('"id" TEXT PRIMARY KEY');
    expect(postgres).toContain('CREATE INDEX "widgets_name" ON "widgets" ("name");');
  });

  it('uses the per-dialect physical name and resolves second-dialect exclusions', () => {
    const table: TableDef = {
      name: 'meta',
      names: { postgres: 'memory_meta' },
      columns: [{ name: 'key', type: 'text', primaryKey: true }],
    };
    expect(createMigrationSql(spec([{ kind: 'createTable', table }]), 'sqlite')).toContain(
      'CREATE TABLE "meta"',
    );
    expect(createMigrationSql(spec([{ kind: 'createTable', table }]), 'postgres')).toContain(
      'CREATE TABLE "memory_meta"',
    );

    const postgresOnly: TableDef = {
      ...table,
      name: 'pg_only',
      names: undefined,
      dialects: ['postgres'],
    };
    const sqlite = createMigrationSql(
      spec([{ kind: 'createTable', table: postgresOnly }]),
      'sqlite',
    );
    expect(sqlite).toBe('');
  });

  it('rejects an invalid table definition before emitting', () => {
    const invalid: TableDef = { name: 't', columns: [] };
    expectSchemaError(
      () => createMigrationSql(spec([{ kind: 'createTable', table: invalid }]), 'sqlite'),
      /at least one column/,
    );
  });

  it('drops a table identically on both dialects', () => {
    const migration = spec([{ kind: 'dropTable', table: 'widgets' }]);
    expect(createMigrationSql(migration, 'sqlite')).toBe(
      '-- dropTable: widgets\nDROP TABLE "widgets";\n',
    );
    expect(createMigrationSql(migration, 'postgres')).toBe(
      '-- dropTable: widgets\nDROP TABLE "widgets";\n',
    );
  });
});

describe('createMigrationSql: addColumn', () => {
  const plain = spec([
    { kind: 'addColumn', table: 'widgets', column: { name: 'note', type: 'text' } },
  ]);

  it('emits a plain nullable column on both dialects', () => {
    expect(createMigrationSql(plain, 'sqlite')).toBe(
      '-- addColumn: widgets\nALTER TABLE "widgets" ADD COLUMN "note" TEXT;\n',
    );
    expect(createMigrationSql(plain, 'postgres')).toBe(
      '-- addColumn: widgets\nALTER TABLE "widgets" ADD COLUMN "note" TEXT;\n',
    );
  });

  it('supports NOT NULL with a default on both dialects', () => {
    const migration = spec([
      {
        kind: 'addColumn',
        table: 'widgets',
        column: {
          name: 'score',
          type: 'int',
          notNull: true,
          default: { kind: 'literal', value: 0 },
        },
      },
    ]);
    expect(createMigrationSql(migration, 'sqlite')).toContain(
      'ALTER TABLE "widgets" ADD COLUMN "score" INTEGER NOT NULL DEFAULT 0;',
    );
    expect(createMigrationSql(migration, 'postgres')).toContain(
      'ALTER TABLE "widgets" ADD COLUMN "score" INTEGER NOT NULL DEFAULT 0;',
    );
  });

  it('allows UNIQUE on PostgreSQL but rejects it on SQLite', () => {
    const migration = spec([
      {
        kind: 'addColumn',
        table: 'widgets',
        column: { name: 'email', type: 'text', unique: true },
      },
    ]);
    expect(createMigrationSql(migration, 'postgres')).toContain(
      'ALTER TABLE "widgets" ADD COLUMN "email" TEXT UNIQUE;',
    );
    expectSchemaError(() => createMigrationSql(migration, 'sqlite'), /UNIQUE cannot be added/);
  });

  it('renders a PostgreSQL identity column that SQLite rejects', () => {
    const migration = spec([
      {
        kind: 'addColumn',
        table: 'widgets',
        column: { name: 'id', type: 'int', primaryKey: true, autoIncrement: true },
      },
    ]);
    expect(createMigrationSql(migration, 'postgres')).toContain(
      'ALTER TABLE "widgets" ADD COLUMN "id" BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY;',
    );
    expectSchemaError(
      () => createMigrationSql(migration, 'sqlite'),
      /AUTOINCREMENT is not allowed/,
    );
  });

  it('allows a VIRTUAL generated column on SQLite and a STORED one on PostgreSQL', () => {
    const virtual = spec([
      {
        kind: 'addColumn',
        table: 'widgets',
        column: {
          name: 'display_name',
          type: 'text',
          generated: { expression: 'lower(name)', stored: false },
        },
      },
    ]);
    expect(createMigrationSql(virtual, 'sqlite')).toContain(
      'ADD COLUMN "display_name" TEXT GENERATED ALWAYS AS (lower(name)) VIRTUAL',
    );
    // PostgreSQL has no VIRTUAL generated columns.
    expectSchemaError(() => createMigrationSql(virtual, 'postgres'), /requires STORED/);

    const stored = spec([
      {
        kind: 'addColumn',
        table: 'widgets',
        column: { name: 'display_name', type: 'text', generated: { expression: 'lower(name)' } },
      },
    ]);
    expect(createMigrationSql(stored, 'postgres')).toContain(
      'ADD COLUMN "display_name" TEXT GENERATED ALWAYS AS (lower(name)) STORED',
    );
    expectSchemaError(
      () => createMigrationSql(stored, 'sqlite'),
      /STORED generated columns are not allowed/,
    );
  });

  it('rejects SQLite ADD COLUMN restrictions', () => {
    const cases: Array<[Operation, RegExp]> = [
      [
        { kind: 'addColumn', table: 't', column: { name: 'id', type: 'int', primaryKey: true } },
        /PRIMARY KEY cannot be added/,
      ],
      [
        { kind: 'addColumn', table: 't', column: { name: 'email', type: 'text', unique: true } },
        /UNIQUE cannot be added/,
      ],
      [
        {
          kind: 'addColumn',
          table: 't',
          column: { name: 'rowid', type: 'bigint', rowidAlias: true },
        },
        /rowidAlias is the implicit SQLite rowid/,
      ],
      [
        {
          kind: 'addColumn',
          table: 't',
          column: { name: 'x', type: 'text', notNull: true },
        },
        /NOT NULL requires a non-NULL DEFAULT/,
      ],
      [
        {
          kind: 'addColumn',
          table: 't',
          column: {
            name: 'x',
            type: 'text',
            notNull: true,
            default: { kind: 'literal', value: null },
          },
        },
        /NOT NULL requires a non-NULL DEFAULT/,
      ],
      [
        {
          kind: 'addColumn',
          table: 't',
          column: { name: 'x', type: 'text', generated: { expression: 'lower(name)' } },
        },
        /STORED generated columns are not allowed/,
      ],
      [
        {
          kind: 'addColumn',
          table: 't',
          column: { name: 'at', type: 'timestampMs', default: { kind: 'nowMs' } },
        },
        /non-constant expression/,
      ],
      [
        {
          kind: 'addColumn',
          table: 't',
          column: {
            name: 'owner_id',
            type: 'text',
            references: { table: 'owners', columns: ['id'] },
            default: { kind: 'literal', value: 'owner-1' },
          },
        },
        /REFERENCES column requires DEFAULT NULL/,
      ],
    ];
    for (const [operation, pattern] of cases) {
      expectSchemaError(() => createMigrationSql(spec([operation]), 'sqlite'), pattern);
    }
  });
});

describe('createMigrationSql: dropColumn / renameColumn / renameTable', () => {
  it('emits DROP COLUMN on PostgreSQL and refuses it on SQLite', () => {
    const migration = spec([{ kind: 'dropColumn', table: 'widgets', column: 'legacy' }]);
    expect(createMigrationSql(migration, 'postgres')).toBe(
      '-- dropColumn: widgets\nALTER TABLE "widgets" DROP COLUMN "legacy";\n',
    );
    expectSchemaError(() => createMigrationSql(migration, 'sqlite'), /rebuildTable/);
  });

  it('renames a column identically on both dialects', () => {
    const migration = spec([{ kind: 'renameColumn', table: 'widgets', from: 'name', to: 'label' }]);
    const expected =
      '-- renameColumn: widgets\nALTER TABLE "widgets" RENAME COLUMN "name" TO "label";\n';
    expect(createMigrationSql(migration, 'sqlite')).toBe(expected);
    expect(createMigrationSql(migration, 'postgres')).toBe(expected);
  });

  it('renames a table identically on both dialects', () => {
    const migration = spec([{ kind: 'renameTable', from: 'widgets', to: 'gadgets' }]);
    const expected =
      '-- renameTable: widgets -> gadgets\nALTER TABLE "widgets" RENAME TO "gadgets";\n';
    expect(createMigrationSql(migration, 'sqlite')).toBe(expected);
    expect(createMigrationSql(migration, 'postgres')).toBe(expected);
  });
});

describe('createMigrationSql: createIndex / dropIndex', () => {
  const index = {
    name: 'widgets_live',
    columns: ['status'],
    where: "status = 'live'",
  };

  it('creates an index on both dialects', () => {
    const migration = spec([{ kind: 'createIndex', table: 'widgets', index }]);
    expect(createMigrationSql(migration, 'sqlite')).toBe(
      '-- createIndex: widgets\n' +
        'CREATE INDEX "widgets_live" ON "widgets" ("status") WHERE status = \'live\';\n',
    );
    expect(createMigrationSql(migration, 'postgres')).toBe(
      '-- createIndex: widgets\n' +
        'CREATE INDEX "widgets_live" ON "widgets" ("status") WHERE status = \'live\';\n',
    );
  });

  it('rejects a PostgreSQL-only index method on SQLite', () => {
    const migration = spec([
      {
        kind: 'createIndex',
        table: 'docs',
        index: { name: 'docs_gin', columns: ['tsv'], method: 'gin' },
      },
    ]);
    expect(createMigrationSql(migration, 'postgres')).toContain('USING GIN ("tsv")');
    expectSchemaError(
      () => createMigrationSql(migration, 'sqlite'),
      /does not support index method/,
    );
  });

  it('drops an index identically on both dialects', () => {
    const migration = spec([{ kind: 'dropIndex', name: 'widgets_name' }]);
    expect(createMigrationSql(migration, 'sqlite')).toBe(
      '-- dropIndex: widgets_name\nDROP INDEX "widgets_name";\n',
    );
    expect(createMigrationSql(migration, 'postgres')).toBe(
      '-- dropIndex: widgets_name\nDROP INDEX "widgets_name";\n',
    );
  });
});

describe('createMigrationSql: rebuildTable on SQLite', () => {
  it('emits the 12-step rebuild with a full copy mapping, index and raw recreation', () => {
    const table: TableDef = {
      ...rebuiltWidgets,
      raw: [
        {
          dialect: 'sqlite',
          sql: 'CREATE TRIGGER "widgets_touch" AFTER UPDATE ON "widgets"\nBEGIN\n  SELECT 1;\nEND',
        },
      ],
    };
    const sql = createMigrationSql(
      spec([{ kind: 'rebuildTable', table, copy: rebuiltCopy }], { requiresForeignKeysOff: true }),
      'sqlite',
    );
    expect(sql).toBe(
      '-- kepcup:foreign-keys=off\n' +
        '\n' +
        '-- rebuildTable: widgets\n' +
        'CREATE TABLE "widgets__kepcup_new" (\n' +
        '  "id" TEXT PRIMARY KEY,\n' +
        '  "name" TEXT NOT NULL,\n' +
        '  "status" TEXT NOT NULL DEFAULT \'active\',\n' +
        '  "display_name" TEXT GENERATED ALWAYS AS (lower(name)) STORED\n' +
        ');\n' +
        '\n' +
        'INSERT INTO "widgets__kepcup_new" ("id", "name", "status") ' +
        'SELECT "id", "name", \'active\' FROM "widgets";\n' +
        '\n' +
        'DROP TABLE "widgets";\n' +
        '\n' +
        'ALTER TABLE "widgets__kepcup_new" RENAME TO "widgets";\n' +
        '\n' +
        'CREATE INDEX "widgets_status" ON "widgets" ("status");\n' +
        '\n' +
        'CREATE TRIGGER "widgets_touch" AFTER UPDATE ON "widgets"\n' +
        'BEGIN\n' +
        '  SELECT 1;\n' +
        'END;\n',
    );
  });

  it('defaults the copy mapping to same-name columns in table order', () => {
    const table: TableDef = {
      name: 'docs',
      columns: [
        { name: 'id', type: 'text', primaryKey: true },
        { name: 'title', type: 'text', notNull: true },
        { name: 'title_lower', type: 'text', generated: { expression: 'lower(title)' } },
      ],
    };
    const sql = createMigrationSql(spec([{ kind: 'rebuildTable', table }]), 'sqlite');
    expect(sql).toContain(
      'INSERT INTO "docs__kepcup_new" ("id", "title") SELECT "id", "title" FROM "docs";',
    );
  });

  it('uses names.sqlite for the physical and temporary table names', () => {
    const table: TableDef = {
      name: 'widgets',
      names: { sqlite: 'widget_rows' },
      columns: [{ name: 'id', type: 'text', primaryKey: true }],
    };
    const sql = createMigrationSql(spec([{ kind: 'rebuildTable', table }]), 'sqlite');
    expect(sql).toContain('CREATE TABLE "widget_rows__kepcup_new"');
    expect(sql).toContain(
      'INSERT INTO "widget_rows__kepcup_new" ("id") SELECT "id" FROM "widget_rows";',
    );
    expect(sql).toContain('ALTER TABLE "widget_rows__kepcup_new" RENAME TO "widget_rows";');
  });

  it('rejects invalid copy mappings', () => {
    const migration = (copy: CopyMapping[]): MigrationSpec =>
      spec([{ kind: 'rebuildTable', table: rebuiltWidgets, copy }]);

    expectSchemaError(
      () => createMigrationSql(migration([{ column: 'id' }, { column: 'name' }]), 'sqlite'),
      /missing column\(s\): status/,
    );
    expectSchemaError(
      () =>
        createMigrationSql(
          migration([{ column: 'id' }, { column: 'id' }, { column: 'name' }, { column: 'status' }]),
          'sqlite',
        ),
      /repeats column "id"/,
    );
    expectSchemaError(
      () =>
        createMigrationSql(
          migration([
            { column: 'id' },
            { column: 'name' },
            { column: 'status' },
            { column: 'nope' },
          ]),
          'sqlite',
        ),
      /unknown column "nope"/,
    );
    expectSchemaError(
      () =>
        createMigrationSql(
          migration([
            { column: 'id' },
            { column: 'name' },
            { column: 'status' },
            { column: 'display_name' },
          ]),
          'sqlite',
        ),
      /cannot copy generated column "display_name"/,
    );
    expectSchemaError(
      () =>
        createMigrationSql(
          migration([{ column: 'id' }, { column: 'name' }, { column: 'status', from: '   ' }]),
          'sqlite',
        ),
      /empty from expression/,
    );
  });

  it('rejects a copy of a rowidAlias column', () => {
    const table: TableDef = {
      name: 'audit',
      columns: [
        { name: 'id', type: 'text', primaryKey: true },
        { name: 'rowid', type: 'bigint', rowidAlias: true },
      ],
    };
    expectSchemaError(
      () =>
        createMigrationSql(
          spec([{ kind: 'rebuildTable', table, copy: [{ column: 'id' }, { column: 'rowid' }] }]),
          'sqlite',
        ),
      /cannot copy rowidAlias column "rowid"/,
    );
  });

  it('rejects a table excluded from SQLite and a table with no copyable columns', () => {
    const postgresOnly: TableDef = {
      name: 'pg_only',
      dialects: ['postgres'],
      columns: [{ name: 'id', type: 'text', primaryKey: true }],
    };
    expectSchemaError(
      () =>
        createMigrationSql(
          spec([
            {
              kind: 'rebuildTable',
              table: postgresOnly,
              postgres: [{ kind: 'dropTable', table: 'pg_only' }],
            },
          ]),
          'sqlite',
        ),
      /excluded from SQLite/,
    );

    const noCopy: TableDef = {
      name: 'generated_only',
      columns: [{ name: 'constant', type: 'text', generated: { expression: "'x'" } }],
    };
    expectSchemaError(
      () => createMigrationSql(spec([{ kind: 'rebuildTable', table: noCopy }]), 'sqlite'),
      /no copyable columns/,
    );
  });

  it('rejects duplicate temporary table names and collisions with real tables', () => {
    const rebuild: Operation = { kind: 'rebuildTable', table: widgets };
    expectSchemaError(
      () => createMigrationSql(spec([rebuild, rebuild]), 'sqlite'),
      /Temporary table "widgets__kepcup_new".*already generated/,
    );

    const tempTable: TableDef = {
      name: 'widgets__kepcup_new',
      columns: [{ name: 'id', type: 'text', primaryKey: true }],
    };
    expectSchemaError(
      () =>
        createMigrationSql(
          spec([
            { kind: 'createTable', table: widgets },
            rebuild,
            { kind: 'createTable', table: tempTable },
          ]),
          'sqlite',
        ),
      /collides with a table named/,
    );
  });

  it('ignores PostgreSQL-only tables when reserving temporary names for SQLite', () => {
    const postgresOnly: TableDef = {
      name: 'widgets__kepcup_new',
      dialects: ['postgres'],
      columns: [{ name: 'id', type: 'text', primaryKey: true }],
    };
    const sql = createMigrationSql(
      spec([
        { kind: 'createTable', table: postgresOnly },
        { kind: 'rebuildTable', table: widgets },
      ]),
      'sqlite',
    );
    expect(sql).toContain('CREATE TABLE "widgets__kepcup_new"');
    expect(sql).toContain('ALTER TABLE "widgets__kepcup_new" RENAME TO "widgets"');
  });
});

describe('createMigrationSql: rebuildTable on PostgreSQL', () => {
  it('requires an explicit postgres operation list', () => {
    expectSchemaError(
      () =>
        createMigrationSql(
          spec([{ kind: 'rebuildTable', table: rebuiltWidgets, copy: rebuiltCopy }]),
          'postgres',
        ),
      /needs an explicit "postgres" operation list/,
    );
  });

  it('emits the postgres operations in order with nested comments', () => {
    const migration = spec([
      {
        kind: 'rebuildTable',
        table: rebuiltWidgets,
        copy: rebuiltCopy,
        postgres: [
          { kind: 'dropColumn', table: 'widgets', column: 'legacy' },
          {
            kind: 'addColumn',
            table: 'widgets',
            column: {
              name: 'status',
              type: 'text',
              notNull: true,
              default: { kind: 'literal', value: 'active' },
            },
          },
          { kind: 'raw', dialect: 'postgres', sql: 'ALTER TABLE "widgets" DROP COLUMN "name_old"' },
        ],
      },
    ]);
    expect(createMigrationSql(migration, 'postgres')).toBe(
      '-- rebuildTable: widgets\n' +
        '-- dropColumn: widgets\n' +
        'ALTER TABLE "widgets" DROP COLUMN "legacy";\n' +
        '\n' +
        '-- addColumn: widgets\n' +
        'ALTER TABLE "widgets" ADD COLUMN "status" TEXT NOT NULL DEFAULT \'active\';\n' +
        '\n' +
        '-- raw: postgres\n' +
        'ALTER TABLE "widgets" DROP COLUMN "name_old";\n',
    );
  });

  it('rejects an empty postgres operation list', () => {
    expectSchemaError(
      () =>
        createMigrationSql(
          spec([{ kind: 'rebuildTable', table: rebuiltWidgets, copy: rebuiltCopy, postgres: [] }]),
          'postgres',
        ),
      /postgres must not be empty/,
    );
  });
});

describe('createMigrationSql: raw', () => {
  it('emits a both-dialect block once per dialect and normalizes the semicolon', () => {
    const migration = spec([
      { kind: 'raw', dialect: 'both', sql: 'ALTER TABLE "t" ADD COLUMN "c" TEXT' },
    ]);
    const expected = '-- raw: both\nALTER TABLE "t" ADD COLUMN "c" TEXT;\n';
    expect(createMigrationSql(migration, 'sqlite')).toBe(expected);
    expect(createMigrationSql(migration, 'postgres')).toBe(expected);
  });

  it('skips raw blocks that belong to the other dialect', () => {
    expect(
      createMigrationSql(spec([{ kind: 'raw', dialect: 'postgres', sql: 'SELECT 1' }]), 'sqlite'),
    ).toBe('');
    expect(
      createMigrationSql(spec([{ kind: 'raw', dialect: 'sqlite', sql: 'SELECT 1' }]), 'postgres'),
    ).toBe('');
  });

  it('rejects empty raw SQL and unknown dialects', () => {
    expectSchemaError(
      () => createMigrationSql(spec([{ kind: 'raw', dialect: 'both', sql: '  ' }]), 'sqlite'),
      /raw SQL must not be empty/,
    );
    expectSchemaError(
      () =>
        createMigrationSql(
          spec([{ kind: 'raw', dialect: 'mysql' as 'both', sql: 'SELECT 1' }]),
          'sqlite',
        ),
      /unknown dialect/,
    );
  });
});

describe('createMigrationSql: comment sanitization', () => {
  it('keeps a newline in an identifier from breaking the comment line', () => {
    const table: TableDef = {
      name: 'weird\ntable',
      columns: [{ name: 'id', type: 'text', primaryKey: true }],
    };
    const sql = createMigrationSql(spec([{ kind: 'createTable', table }]), 'sqlite');
    expect(sql.split('\n')[0]).toBe('-- createTable: weird table');
    expect(sql).toContain('CREATE TABLE "weird\ntable"');
  });
});
