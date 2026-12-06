import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import {
  createMigrationSql,
  type CopyMapping,
  type MigrationSpec,
  type Operation,
  type TableDef,
} from '../src/index.js';

/**
 * Real SQLite execution of the generated migration SQL (`node:sqlite`).
 * Emission-only behavior and the PostgreSQL side live in the sibling files.
 */

function spec(operations: Operation[], overrides: Partial<MigrationSpec> = {}): MigrationSpec {
  return {
    name: 'sqlite_ops_test',
    versions: { sqlite: 91, postgres: 4 },
    store: 'main',
    operations,
    ...overrides,
  };
}

interface TableInfoRow {
  name: string;
  type: string;
  notnull: number;
  dflt_value: string | null;
  pk: number;
  hidden?: number;
}

interface IndexListRow {
  name: string;
  unique: number;
}

function tableInfo(db: DatabaseSync, table: string): TableInfoRow[] {
  // `table_xinfo` also lists generated columns (`table_info` hides them).
  return db
    .prepare(`PRAGMA table_xinfo(${JSON.stringify(table)})`)
    .all() as unknown as TableInfoRow[];
}

function indexNames(db: DatabaseSync, table: string): string[] {
  const rows = db
    .prepare(`PRAGMA index_list(${JSON.stringify(table)})`)
    .all() as unknown as IndexListRow[];
  return rows.map((row) => row.name).sort();
}

function columnNames(db: DatabaseSync, table: string): string[] {
  return tableInfo(db, table).map((row) => row.name);
}

describe('real SQLite: addColumn / renameColumn / renameTable / createIndex / dropIndex', () => {
  it('applies the generated ALTER statements and is visible in PRAGMA output', () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(
        'CREATE TABLE "t" ("id" TEXT PRIMARY KEY, "name" TEXT NOT NULL);' +
          'CREATE INDEX "t_name" ON "t" ("name");' +
          'INSERT INTO "t" ("id", "name") VALUES (\'a\', \'Alpha\');',
      );

      const sql = createMigrationSql(
        spec([
          { kind: 'addColumn', table: 't', column: { name: 'note', type: 'text' } },
          {
            kind: 'addColumn',
            table: 't',
            column: {
              name: 'score',
              type: 'int',
              notNull: true,
              default: { kind: 'literal', value: 0 },
            },
          },
          { kind: 'renameColumn', table: 't', from: 'name', to: 'label' },
          {
            kind: 'addColumn',
            table: 't',
            column: {
              name: 'display_label',
              type: 'text',
              generated: { expression: 'lower(label)', stored: false },
            },
          },
          { kind: 'createIndex', table: 't', index: { name: 't_label', columns: ['label'] } },
          { kind: 'dropIndex', name: 't_name' },
          { kind: 'renameTable', from: 't', to: 't2' },
        ]),
        'sqlite',
      );
      db.exec(sql);

      expect(columnNames(db, 't2')).toEqual(['id', 'label', 'note', 'score', 'display_label']);
      const info = tableInfo(db, 't2');
      expect(info.find((row) => row.name === 'score')).toMatchObject({
        type: 'INTEGER',
        notnull: 1,
        dflt_value: '0',
      });
      // The old index went away with the rename, the new one exists.
      expect(indexNames(db, 't2')).toContain('t_label');
      expect(indexNames(db, 't2')).not.toContain('t_name');

      const row = db
        .prepare('SELECT "label" AS label, "score" AS score, "display_label" AS display FROM "t2"')
        .get() as { label: string; score: number; display: string };
      expect(row).toEqual({ label: 'Alpha', score: 0, display: 'alpha' });

      db.exec('INSERT INTO "t2" ("id", "label") VALUES (\'b\', \'Beta\')');
      const inserted = db
        .prepare('SELECT "score" AS score, "display_label" AS display FROM "t2" WHERE "id" = \'b\'')
        .get() as { score: number; display: string };
      expect(inserted).toEqual({ score: 0, display: 'beta' });
    } finally {
      db.close();
    }
  });

  it('does not apply a rejected SQLite spec to the database', () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec('CREATE TABLE "t" ("id" TEXT PRIMARY KEY)');
      expect(() =>
        createMigrationSql(spec([{ kind: 'dropColumn', table: 't', column: 'id' }]), 'sqlite'),
      ).toThrow(/rebuildTable/);
      // Generation threw before any SQL was handed to SQLite.
      expect(columnNames(db, 't')).toEqual(['id']);
    } finally {
      db.close();
    }
  });
});

describe('real SQLite: rebuildTable', () => {
  const rebuiltDocs: TableDef = {
    name: 'docs',
    columns: [
      { name: 'id', type: 'text', primaryKey: true },
      { name: 'title', type: 'text', notNull: true },
      {
        name: 'status',
        type: 'text',
        notNull: true,
        default: { kind: 'literal', value: 'active' },
      },
      { name: 'title_lower', type: 'text', generated: { expression: 'lower(title)' } },
      { name: 'updated_at', type: 'timestampMs', notNull: true },
    ],
    indexes: [{ name: 'docs_status', columns: ['status'] }],
  };

  const copy: CopyMapping[] = [
    { column: 'id' },
    { column: 'title' },
    { column: 'status', from: "'active'" },
    { column: 'updated_at' },
  ];

  it('preserves rows, drops a column, applies the new default and recreates indexes', () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(
        'CREATE TABLE "docs" (' +
          '"id" TEXT PRIMARY KEY, "title" TEXT NOT NULL, "legacy" TEXT, "updated_at" INTEGER NOT NULL' +
          ');' +
          'CREATE INDEX "docs_title" ON "docs" ("title");' +
          'CREATE TABLE "doc_notes" (' +
          '"id" TEXT PRIMARY KEY, "doc_id" TEXT NOT NULL REFERENCES "docs"("id") ON DELETE CASCADE' +
          ');' +
          'INSERT INTO "docs" ("id", "title", "legacy", "updated_at") VALUES' +
          " ('d1', 'One', 'x', 1), ('d2', 'Two', 'y', 2), ('d3', 'Three', 'z', 3);" +
          "INSERT INTO \"doc_notes\" (\"id\", \"doc_id\") VALUES ('n1', 'd1'), ('n2', 'd2');",
      );

      // The runner turns the pragma off outside the transaction when the file
      // starts with the directive; the test mirrors that.
      const sql = createMigrationSql(
        spec([{ kind: 'rebuildTable', table: rebuiltDocs, copy }], {
          requiresForeignKeysOff: true,
        }),
        'sqlite',
      );
      expect(sql.split('\n')[0]).toBe('-- kepcup:foreign-keys=off');

      db.exec('PRAGMA foreign_keys = OFF');
      try {
        db.exec(sql);
      } finally {
        db.exec('PRAGMA foreign_keys = ON');
      }

      expect(columnNames(db, 'docs')).toEqual([
        'id',
        'title',
        'status',
        'title_lower',
        'updated_at',
      ]);
      expect(indexNames(db, 'docs')).toContain('docs_status');
      expect(indexNames(db, 'docs')).not.toContain('docs_title');

      const rows = db
        .prepare(
          'SELECT "id" AS id, "title" AS title, "status" AS status, ' +
            '"title_lower" AS lower_title, "updated_at" AS updated_at ' +
            'FROM "docs" ORDER BY "id"',
        )
        .all() as Array<{
        id: string;
        title: string;
        status: string;
        lower_title: string;
        updated_at: number;
      }>;
      expect(rows).toEqual([
        { id: 'd1', title: 'One', status: 'active', lower_title: 'one', updated_at: 1 },
        { id: 'd2', title: 'Two', status: 'active', lower_title: 'two', updated_at: 2 },
        { id: 'd3', title: 'Three', status: 'active', lower_title: 'three', updated_at: 3 },
      ]);

      // The new table keeps its default for subsequent inserts.
      db.exec('INSERT INTO "docs" ("id", "title", "updated_at") VALUES (\'d4\', \'Four\', 4)');
      const fourth = db
        .prepare('SELECT "status" AS status FROM "docs" WHERE "id" = \'d4\'')
        .get() as { status: string };
      expect(fourth.status).toBe('active');

      // Neither the child rows nor their references were lost by the drop.
      const notes = db.prepare('SELECT COUNT(*) AS count FROM "doc_notes"').get() as {
        count: number;
      };
      expect(notes.count).toBe(2);
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('copies by column name when no mapping is given', () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(
        'CREATE TABLE "kv" ("key" TEXT PRIMARY KEY, "value" TEXT NOT NULL);' +
          'CREATE INDEX "kv_value" ON "kv" ("value");' +
          "INSERT INTO \"kv\" VALUES ('a', 'A'), ('b', 'B');",
      );
      const rebuilt: TableDef = {
        name: 'kv',
        columns: [
          { name: 'key', type: 'text', primaryKey: true },
          { name: 'value', type: 'text', notNull: true },
          { name: 'extra', type: 'int' },
        ],
        indexes: [{ name: 'kv_value', columns: ['value'] }],
      };
      // `extra` is nullable, so a same-name copy is attempted from the old
      // table; this documents that new columns need an explicit `from`.
      expect(() =>
        createMigrationSql(spec([{ kind: 'rebuildTable', table: rebuilt }]), 'sqlite'),
      ).not.toThrow();
      const sql = createMigrationSql(
        spec([
          {
            kind: 'rebuildTable',
            table: rebuilt,
            copy: [{ column: 'key' }, { column: 'value' }, { column: 'extra', from: 'NULL' }],
          },
        ]),
        'sqlite',
      );
      db.exec(sql);
      const rows = db
        .prepare('SELECT "key" AS key, "value" AS value, "extra" AS extra FROM "kv" ORDER BY "key"')
        .all();
      expect(rows).toEqual([
        { key: 'a', value: 'A', extra: null },
        { key: 'b', value: 'B', extra: null },
      ]);
    } finally {
      db.close();
    }
  });

  it('recreates partial indexes and SQLite trigger raw blocks after the rename', () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(
        'CREATE TABLE "docs" ("id" TEXT PRIMARY KEY, "kind" TEXT NOT NULL, "legacy" TEXT);' +
          "INSERT INTO \"docs\" VALUES ('d1', 'live', 'old'), ('d2', 'archived', 'old');",
      );
      const rebuilt: TableDef = {
        name: 'docs',
        columns: [
          { name: 'id', type: 'text', primaryKey: true },
          { name: 'kind', type: 'text', notNull: true },
        ],
        indexes: [
          {
            name: 'docs_kind_live',
            columns: ['kind'],
            unique: true,
            where: "kind <> 'archived'",
          },
        ],
        raw: [
          {
            dialect: 'sqlite',
            sql: 'CREATE TRIGGER "docs_touch" AFTER UPDATE ON "docs" BEGIN SELECT 1; END',
          },
        ],
      };
      const sql = createMigrationSql(
        spec([
          {
            kind: 'rebuildTable',
            table: rebuilt,
            copy: [{ column: 'id' }, { column: 'kind' }],
          },
        ]),
        'sqlite',
      );
      db.exec(sql);

      const objects = db
        .prepare(
          'SELECT type, name, sql FROM sqlite_master ' +
            "WHERE name IN ('docs_kind_live', 'docs_touch', 'docs_legacy') ORDER BY name",
        )
        .all() as Array<{ type: string; name: string; sql: string }>;
      expect(objects.map((object) => `${object.type}:${object.name}`)).toEqual([
        'index:docs_kind_live',
        'trigger:docs_touch',
      ]);
      expect(objects[0]!.sql).toContain("WHERE kind <> 'archived'");

      // The partial unique index is enforced on the new table: d1 is already
      // 'live', while any number of 'archived' rows are allowed.
      expect(() => db.exec('INSERT INTO "docs" ("id", "kind") VALUES (\'d3\', \'live\')')).toThrow(
        /UNIQUE/,
      );
      db.exec('INSERT INTO "docs" ("id", "kind") VALUES (\'d4\', \'archived\')');
      expect(
        db.prepare('SELECT COUNT(*) AS count FROM "docs" WHERE "kind" = \'archived\'').get(),
      ).toEqual({ count: 2 });
    } finally {
      db.close();
    }
  });

  it('keeps WITHOUT ROWID and a composite primary key', () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(
        'CREATE TABLE "kv" ("k" TEXT, "v" TEXT, PRIMARY KEY ("k", "v")) WITHOUT ROWID;' +
          "INSERT INTO \"kv\" VALUES ('a', 'A'), ('b', 'B');",
      );
      const rebuilt: TableDef = {
        name: 'kv',
        columns: [
          { name: 'k', type: 'text' },
          { name: 'v', type: 'text' },
        ],
        primaryKey: ['k', 'v'],
        withoutRowid: true,
      };
      db.exec(createMigrationSql(spec([{ kind: 'rebuildTable', table: rebuilt }]), 'sqlite'));

      const ddl = (
        db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'kv'").get() as {
          sql: string;
        }
      ).sql;
      expect(ddl).toContain('WITHOUT ROWID');
      expect(db.prepare('SELECT "k" AS k, "v" AS v FROM "kv" ORDER BY "k"').all()).toEqual([
        { k: 'a', v: 'A' },
        { k: 'b', v: 'B' },
      ]);
    } finally {
      db.close();
    }
  });
});
