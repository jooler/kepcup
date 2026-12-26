import { beforeAll, describe, expect, it } from 'vitest';
import type { TestContext } from 'vitest';
import {
  checkPgTestEnv,
  createPsqlExecutor,
  isPgTestAvailable,
  testPgDsn,
  withPgSchema,
  type PgExecutor,
} from '@kepcup/testkit';
import {
  createMigrationSql,
  type CopyMapping,
  type MigrationSpec,
  type Operation,
  type TableDef,
} from '../src/index.js';

/**
 * Real PostgreSQL execution of the generated migration SQL. Every case runs in
 * a throwaway schema (testkit `withPgSchema`) and is skipped when no test
 * database is reachable; an explicitly set `KEPCUP_TEST_PG_DSN` that cannot be
 * reached fails instead of skipping, matching the testkit policy.
 */

const DB_TIMEOUT = 30_000;

let skipNote: string | undefined;

beforeAll(async () => {
  await isPgTestAvailable();
}, DB_TIMEOUT);

/** The psql-backed executor, or `ctx.skip(...)` when PostgreSQL is unavailable. */
async function pgOrSkip(ctx: TestContext): Promise<PgExecutor> {
  await isPgTestAvailable();
  const env = await checkPgTestEnv();
  if (!env.available) {
    const note = `PostgreSQL test database unavailable, skipping: ${env.reason}`;
    if (skipNote === undefined) {
      skipNote = note;
      console.warn(`[schema] ${note}`);
    }
    ctx.skip(note);
  }
  return createPsqlExecutor(testPgDsn());
}

function spec(operations: Operation[]): MigrationSpec {
  return {
    name: 'postgres_ops_test',
    versions: { sqlite: 91, postgres: 4 },
    store: 'main',
    operations,
  };
}

async function columnNames(db: PgExecutor, table: string): Promise<string[]> {
  const result = await db.query(
    `select column_name from information_schema.columns ` +
      `where table_schema = current_schema() and table_name = '${table}' ` +
      `order by ordinal_position`,
  );
  return result.rows.map((row) => String(row.column_name));
}

async function indexNames(db: PgExecutor, table: string): Promise<string[]> {
  const result = await db.query(
    `select indexname from pg_indexes ` +
      `where schemaname = current_schema() and tablename = '${table}' order by indexname`,
  );
  return result.rows.map((row) => String(row.indexname));
}

const widgets: TableDef = {
  name: 'widgets',
  columns: [
    { name: 'id', type: 'text', primaryKey: true },
    { name: 'name', type: 'text', notNull: true },
  ],
  indexes: [{ name: 'widgets_name', columns: ['name'] }],
};

describe('real PostgreSQL: addColumn / dropColumn / renameColumn / renameTable / indexes', () => {
  it('applies the generated ALTER statements and reflects them in information_schema', async (ctx) => {
    const exec = await pgOrSkip(ctx);
    await withPgSchema(exec, async (scope) => {
      const db = createPsqlExecutor(scope.dsn);
      await db.query(
        createMigrationSql(spec([{ kind: 'createTable', table: widgets }]), 'postgres'),
      );

      const sql = createMigrationSql(
        spec([
          { kind: 'addColumn', table: 'widgets', column: { name: 'note', type: 'text' } },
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
          { kind: 'renameColumn', table: 'widgets', from: 'name', to: 'label' },
          {
            kind: 'createIndex',
            table: 'widgets',
            index: { name: 'widgets_label', columns: ['label'] },
          },
          { kind: 'dropIndex', name: 'widgets_name' },
          { kind: 'dropColumn', table: 'widgets', column: 'note' },
          { kind: 'renameTable', from: 'widgets', to: 'gadgets' },
        ]),
        'postgres',
      );
      await db.query(sql);

      expect(await columnNames(db, 'gadgets')).toEqual(['id', 'label', 'score']);
      // PostgreSQL keeps the constraint/index names of the old table name.
      expect(await indexNames(db, 'gadgets')).toEqual(['widgets_label', 'widgets_pkey']);

      await db.query("insert into gadgets (id, label) values ('g1', 'Gamma')");
      const rows = await db.query("select id, label, score from gadgets where id = 'g1'");
      expect(rows.rows).toEqual([{ id: 'g1', label: 'Gamma', score: 0 }]);

      await db.query(
        createMigrationSql(spec([{ kind: 'dropTable', table: 'gadgets' }]), 'postgres'),
      );
      const remaining = await db.query(
        `select count(*)::int as count from information_schema.tables ` +
          `where table_schema = current_schema() and table_name = 'gadgets'`,
      );
      expect(remaining.rows).toEqual([{ count: 0 }]);
    });
  });

  it('accepts PostgreSQL-only ADD COLUMN shapes (identity, generated, references, unique)', async (ctx) => {
    const exec = await pgOrSkip(ctx);
    await withPgSchema(exec, async (scope) => {
      const db = createPsqlExecutor(scope.dsn);
      const parents: TableDef = {
        name: 'parents',
        columns: [{ name: 'id', type: 'text', primaryKey: true }],
      };
      const logs: TableDef = {
        name: 'logs',
        columns: [{ name: 'message', type: 'text' }],
      };
      await db.query(
        createMigrationSql(
          spec([
            { kind: 'createTable', table: parents },
            { kind: 'createTable', table: widgets },
            { kind: 'createTable', table: logs },
          ]),
          'postgres',
        ),
      );
      await db.query(
        createMigrationSql(
          spec([
            {
              kind: 'addColumn',
              table: 'logs',
              column: { name: 'ident', type: 'int', primaryKey: true, autoIncrement: true },
            },
            {
              kind: 'addColumn',
              table: 'widgets',
              column: {
                name: 'lower_name',
                type: 'text',
                generated: { expression: 'lower(name)' },
              },
            },
            {
              kind: 'addColumn',
              table: 'widgets',
              column: {
                name: 'parent_id',
                type: 'text',
                references: { table: 'parents', columns: ['id'], onDelete: 'cascade' },
              },
            },
            {
              kind: 'addColumn',
              table: 'widgets',
              column: { name: 'slug', type: 'text', unique: true },
            },
            {
              kind: 'addColumn',
              table: 'widgets',
              column: {
                name: 'note',
                type: 'text',
                notNull: true,
                default: { kind: 'literal', value: '' },
              },
            },
          ]),
          'postgres',
        ),
      );

      const columns = await db.query(
        `select column_name, is_identity, is_generated, column_default
           from information_schema.columns
          where table_schema = current_schema() and table_name = 'widgets'
          order by ordinal_position`,
      );
      expect(columns.rows).toEqual([
        { column_name: 'id', is_identity: 'NO', is_generated: 'NEVER', column_default: null },
        { column_name: 'name', is_identity: 'NO', is_generated: 'NEVER', column_default: null },
        {
          column_name: 'lower_name',
          is_identity: 'NO',
          is_generated: 'ALWAYS',
          column_default: null,
        },
        {
          column_name: 'parent_id',
          is_identity: 'NO',
          is_generated: 'NEVER',
          column_default: null,
        },
        { column_name: 'slug', is_identity: 'NO', is_generated: 'NEVER', column_default: null },
        {
          column_name: 'note',
          is_identity: 'NO',
          is_generated: 'NEVER',
          column_default: "''::text",
        },
      ]);

      const constraints = await db.query(
        `select c.contype from pg_constraint c
           join pg_class t on c.conrelid = t.oid
           join pg_namespace n on t.relnamespace = n.oid
          where n.nspname = current_schema() and t.relname = 'widgets'
            and c.contype <> 'n'
          order by c.contype`,
      );
      expect(constraints.rows.map((row) => row.contype).sort()).toEqual(['f', 'p', 'u']);

      // An identity column can only be added as the table's primary key.
      const logsColumns = await db.query(
        `select column_name, is_identity, is_nullable
           from information_schema.columns
          where table_schema = current_schema() and table_name = 'logs'
          order by ordinal_position`,
      );
      expect(logsColumns.rows).toEqual([
        { column_name: 'message', is_identity: 'NO', is_nullable: 'YES' },
        { column_name: 'ident', is_identity: 'YES', is_nullable: 'NO' },
      ]);
      await db.query("insert into logs (message) values ('hello')");
      const log = await db.query('select ident, message from logs');
      expect(log.rows).toEqual([{ ident: 1, message: 'hello' }]);

      await db.query("insert into widgets (id, name, parent_id) values ('w1', 'Alpha', null)");
      const row = await db.query("select lower_name, note from widgets where id = 'w1'");
      expect(row.rows).toEqual([{ lower_name: 'alpha', note: '' }]);
    });
  });
});

describe('real PostgreSQL: rebuildTable escape hatch', () => {
  const docs: TableDef = {
    name: 'docs',
    columns: [
      { name: 'id', type: 'text', primaryKey: true },
      { name: 'title', type: 'text', notNull: true },
      { name: 'legacy', type: 'text' },
      { name: 'updated_at', type: 'timestampMs', notNull: true },
    ],
    indexes: [{ name: 'docs_title', columns: ['title'] }],
  };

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

  it('applies the explicit postgres operations without dropping the table', async (ctx) => {
    const exec = await pgOrSkip(ctx);
    await withPgSchema(exec, async (scope) => {
      const db = createPsqlExecutor(scope.dsn);
      await db.query(createMigrationSql(spec([{ kind: 'createTable', table: docs }]), 'postgres'));
      await db.query(
        'insert into docs (id, title, legacy, updated_at) values' +
          " ('d1', 'One', 'x', 1), ('d2', 'Two', 'y', 2), ('d3', 'Three', 'z', 3)",
      );

      const sql = createMigrationSql(
        spec([
          {
            kind: 'rebuildTable',
            table: rebuiltDocs,
            copy,
            postgres: [
              { kind: 'dropColumn', table: 'docs', column: 'legacy' },
              {
                kind: 'addColumn',
                table: 'docs',
                column: {
                  name: 'status',
                  type: 'text',
                  notNull: true,
                  default: { kind: 'literal', value: 'active' },
                },
              },
              { kind: 'dropIndex', name: 'docs_title' },
              {
                kind: 'createIndex',
                table: 'docs',
                index: { name: 'docs_status', columns: ['status'] },
              },
            ],
          },
        ]),
        'postgres',
      );
      await db.query(sql);

      expect(await columnNames(db, 'docs')).toEqual(['id', 'title', 'updated_at', 'status']);
      expect(await indexNames(db, 'docs')).toEqual(['docs_pkey', 'docs_status']);

      const rows = await db.query('select id, title, status, updated_at from docs order by id');
      expect(rows.rows).toEqual([
        { id: 'd1', title: 'One', status: 'active', updated_at: 1 },
        { id: 'd2', title: 'Two', status: 'active', updated_at: 2 },
        { id: 'd3', title: 'Three', status: 'active', updated_at: 3 },
      ]);

      await db.query("insert into docs (id, title, updated_at) values ('d4', 'Four', 4)");
      const fourth = await db.query("select status from docs where id = 'd4'");
      expect(fourth.rows).toEqual([{ status: 'active' }]);
    });
  });
});
