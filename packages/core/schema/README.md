# Core logical schema (`CORE_SCHEMA`)

`packages/core/schema/model.ts` is the single logical source of the core
database. It is plain data (types only from `@kepcup/schema`) and describes the
current final structure of all stores:

| store | SQLite | PostgreSQL | source of truth |
| --- | --- | --- | --- |
| `main` | `main.db` | `${prefix}_main` schema | 80 shared tables + 2 PG-only search tables + 2 FTS5 tables + the `messages` trigger |
| `runs` | `runs.db` | `${prefix}_runs` | 3 tables |
| `memory` | `memory.db` | `${prefix}_memory` | 2 shared tables (`memory_items`, `meta` → `memory_meta`) + 3 PG-only tables + 2 FTS5 tables |
| `wiki` | per-project wiki db | reuses `memory` (`wiki_search`) | one FTS5 table (`wiki_fts`) |

The SQLite side of core does **not** import `@kepcup/schema` at runtime; the
model is type-checked by `tsc -p schema/tsconfig.json`, which is chained from
`pnpm --filter @kepcup/core typecheck`.

## Where the model came from

The initial model was generated from the frozen migrations and then reviewed
per table:

1. replay `packages/core/migrations/{main,runs,memory}` into empty
   databases (the final `sqlite_master` is the SQLite baseline);
2. parse the PostgreSQL baseline in
   `apps/team-server/postgres-adapter/migrations/{main,runs,memory}`;
3. derive the logical type per column from the PostgreSQL physical type
   (the only place `int` vs `bigint` is observable);
4. add the hand-written overlays below.

`packages/schema/scripts/bootstrap/extract-core-model.mjs` reproduces step 1
and prints a candidate `SchemaDef` skeleton. **It has no semantic overlay** —
do not copy its output over `model.ts`.

## Historical migrations are frozen

`packages/core/migrations/**` and the postgres-adapter migrations are
historical artifacts: they are never edited again. The model is the source of
the next changes:

| store | next SQLite migration | next PostgreSQL migration |
| --- | --- | --- |
| `main` | `0091_…` | `0003_…` |
| `runs` | `0019_…` | `0002_…` |
| `memory` | `0007_…` | `0004_…` |

The migration generator (Plan A S3) turns a model change into those files. Do
not add a table, column or index by editing an old migration.

## How to change the model

- **Add a table**: append it after its foreign-key targets (the emitter does
  not topologically sort) with `name`, `columns` and the constraints. Run the
  SQLite and PostgreSQL parity tests before generating a migration.
- **Change a column**: keep the historical `notNull` value — SQLite's
  `id TEXT PRIMARY KEY` is nullable in the DDL and the emitter must not
  silently “fix” it. The parity helper treats `NOT NULL` on a primary key as
  equivalent (PostgreSQL implies it).
- **Add an index**: `columns` are quoted identifiers; `expressions` are raw SQL
  (use them for `seq DESC`, `ifnull(...)`, …). `where` is a partial-index
  predicate; use `{ sqlite, postgres }` when the predicate is not portable.
- **Dialect-specific constructs**: `scope`, `names`, `dialects`, `sqlType`,
  `raw` (see below) live in the model, not in the SQLite or PostgreSQL store.

## Type overlay

SQLite's declared type cannot express the application's intent. The model uses
the PostgreSQL baseline to recover it; the test
`packages/core/test/unit/schema-model.test.ts` fails if an emitted PG column
does not match the baseline:

| logical type | SQLite | PostgreSQL | used for |
| --- | --- | --- | --- |
| `text` | TEXT | TEXT | strings |
| `json` | TEXT | TEXT | JSON-encoded text (`*_json`, e.g. `content_json`, `payload_json`, `evidence_json`) |
| `int` | INTEGER | INTEGER | 32-bit counters/positions that the PG baseline keeps as `INTEGER` |
| `bool01` | INTEGER | INTEGER | 0/1 flags (some carry `CHECK (x IN (0,1))`, others are confirmed by store code; still integer in PG because core compares `=== 1`) |
| `bigint` | INTEGER | BIGINT | 64-bit counters, byte sizes, token counts, durations, `rowidAlias` |
| `timestampMs` | INTEGER | BIGINT | UTC milliseconds (`*_at`, `run_after`, `valid_until`, …) |
| `real` | REAL | DOUBLE PRECISION | floating point |
| `blob` | BLOB | BYTEA | binary |

Current distribution (85 shared tables, 806 logical columns): 488 `text`, 53
`json`, 160 `timestampMs`, 28 `int`, 46 `bigint` (40 counters + 6 `rowid`
aliases), 9 `real`, 18 `bool01`, 4 `blob`. The five PostgreSQL-only tables add
21 `text`, 1 `int` and 1 `timestampMs` column.

Rule of thumb: **if PostgreSQL says BIGINT, the logical type must be
`bigint` or `timestampMs`, never `int`** (a millisecond timestamp overflows
32-bit INTEGER); if PostgreSQL says INTEGER, use `int`/`bool01`, not `bigint`.

## Shared PostgreSQL tables (`scope`)

`memory_items` and `meta` exist once per Bot in SQLite (one file per bot) and
once for all bots in PostgreSQL. The model keeps the single-tenant view:

```ts
{ name: 'memory_items', scope: { column: 'bot_id' }, … }
{ name: 'meta', scope: { column: 'bot_id' }, names: { postgres: 'memory_meta' } }
```

- SQLite: the column is absent; keys and indexes are unchanged.
- PostgreSQL: `bot_id TEXT NOT NULL` is prepended and every PK / UNIQUE /
  index column list gets the prefix.
- `scope` cannot be combined with foreign keys in the emitter yet. The one PG
  baseline case, `memory_search → memory_items(bot_id, id)`, is therefore an
  `ALTER TABLE … ADD FOREIGN KEY` raw block on `memory_search`.

All other tables already carry their own `bot_id` column (main is a per-install
schema, not a per-bot one).

## `rowidAlias`

Six tables are paginated with `ORDER BY rowid` in core, so PostgreSQL needs a
visible identity column: `usage_ledger`, `conversation_compactions`, `jobs`,
`plugin_items`, `bot_handover_items`, `env_installs`. On SQLite the column is
implicit and contributes no DDL. A `rowidAlias` column supports only
`name`/`type`; it cannot be a key, unique, indexed or foreign-key column.

Note: PostgreSQL `select *` returns an extra `rowid` property for these
tables; queries must not depend on an exact column set.

## PostgreSQL-only tables

Four full-text search tables and the vector state table exist only in
PostgreSQL and are modelled with `dialects: ['postgres']`:

- `main`: `messages_search`, `profile_search` (stored `tsv TSVECTOR`
  generated column + GIN index + btree);
- `memory`: `memory_search`, `wiki_search`, `memory_vector_state`.

`ColumnDef.sqlType` supplies `TSVECTOR`; `generated.expression` is
`to_tsvector('simple'::regconfig, segmented_text)`; `IndexDef.method: 'gin'`
emits `USING GIN`. SQLite uses the FTS5 raw blocks instead.

Runtime-created objects are **not** in the static model:

- SQLite `memory_vec` (`vec0`, dimension known only when the embedding model is
  configured);
- PostgreSQL `memory_vectors_<dim>` + its HNSW index.

## Raw blocks

`raw` is the escape hatch, kept in the model so the parity tests can compare
the real objects:

| object | dialect | location |
| --- | --- | --- |
| `messages_fts`, `profile_fts` | sqlite | `main.raw` |
| `memory_fts`, `wiki_fts` (per-Bot memory db) | sqlite | `memory.raw` |
| `wiki_fts` (project wiki db) | sqlite | `wiki.raw`; text is identical to `WIKI_FTS_DDL` in `src/data/sqlite-schema.ts` (asserted by the test) |
| `messages` AFTER trigger | sqlite | `TableDef.raw` of `messages` |
| `messages` BEFORE trigger + function | postgres | `TableDef.raw` of `messages` |
| `memory_search` FK to the scoped `memory_items` | postgres | `TableDef.raw` of `memory_search` |

FTS shadow tables (`*_data`, `*_idx`, …) are managed by SQLite and never
appear in the model.

## Parity tests

`packages/core/test/unit/schema-model.test.ts` builds both real schemas and
compares them structurally:

- SQLite: replays the 90/18/6 migrations with `runMigrations`, applies
  `createSchemaSql(..., 'sqlite')` to another database, and compares
  `sqlite_master` / pragmas: 85/85 tables, 90/90 explicit indexes, 1/1 trigger,
  4/4 FTS5 tables. The comparison includes `AUTOINCREMENT`, `WITHOUT ROWID`,
  `STRICT`, generated columns (expression + VIRTUAL/STORED) and CHECK text,
  which the pragmas do not expose; those are parsed from `sqlite_master`.
- PostgreSQL: applies the postgres-adapter migrations and the model DDL into
  throwaway schemas, then compares `information_schema` / `pg_catalog`:
  `main` 82, `runs` 3, `memory` 5 tables; `main` 84, `runs` 8, `memory` 6
  explicit indexes; 1 trigger. Skipped when no test database is reachable or
  when the closed-source `apps/team-server/postgres-adapter` checkout is absent.

The comparator lives in `packages/core/test/helpers/schema-parity.ts`. It
normalizes the differences listed in `packages/schema/README.md` (column order,
`IF NOT EXISTS`, `rowid` position, `NOT NULL` on a primary key, identifier
quoting) and reports failures as `store.table.column: property expected vs
actual`. Sort order (`DESC` / `ASC`) stays in the index field text and is
compared. `compareSqliteDdl` drives the same comparator over two in-memory
databases so the test suite can prove it rejects real differences (extra
columns/indexes, AUTOINCREMENT, generated columns, defaults).
