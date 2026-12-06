# @kepcup/schema

Plan A（单一逻辑 schema → SQLite / PostgreSQL DDL）的基础包：模型与 DDL 文本生成（S0）+ 迁移操作模型与双方言 emitter（S2）+ 迁移生成器 / parity / 冻结清单工作流（S3）。`src/**` 保持零运行时依赖；生成器与 parity 的驱动侧代码在 `scripts/**`（见 [Migration workflow](#migration-workflows3)）。

- 纯 TypeScript、零运行时依赖、不 import `@kepcup/core`。
- 输入是 `TableDef[]` 或 `SchemaDef`，输出是确定性的 `CREATE TABLE` / `CREATE INDEX` / raw SQL 语句；迁移 ops 输出 `ALTER TABLE` / rebuild SQL。
- 生成的 SQL 是构建产物，不手改；历史迁移保持不动。
- 作者只写“单租户视角”的定义；PostgreSQL 共享表用 `scope` 表达租户列，SQLite 每租户一个文件时不出现该列。

## 快速开始

```ts
import { createSchemaSql, nowMsExpression, type TableDef } from '@kepcup/schema';

const owners: TableDef = {
  name: 'owners',
  columns: [
    { name: 'id', type: 'text', primaryKey: true },
    { name: 'name', type: 'text', notNull: true },
    { name: 'created_at', type: 'timestampMs', notNull: true, default: { kind: 'nowMs' } },
  ],
};

const widgets: TableDef = {
  name: 'widgets',
  columns: [
    { name: 'owner_id', type: 'text', notNull: true },
    { name: 'slug', type: 'text', notNull: true },
    { name: 'payload', type: 'json', notNull: true, default: { kind: 'literal', value: '{}' } },
    { name: 'enabled', type: 'bool01', notNull: true, default: { kind: 'literal', value: true } },
    { name: 'created_at', type: 'timestampMs', notNull: true, default: { kind: 'nowMs' } },
    { name: 'rowid', type: 'bigint', rowidAlias: true },
  ],
  primaryKey: ['owner_id', 'slug'],
  foreignKeys: [
    {
      columns: ['owner_id'],
      references: { table: 'owners', columns: ['id'], onDelete: 'cascade' },
    },
  ],
  indexes: [
    { name: 'widgets_live_by_owner', columns: ['owner_id'], where: 'enabled = 1' },
  ],
};

const sqlite = createSchemaSql([owners, widgets], 'sqlite');
const postgres = createSchemaSql([owners, widgets], 'postgres');
```

共享 PostgreSQL 表（SQLite 侧无 `bot_id`）：

```ts
const memoryMeta: TableDef = {
  name: 'meta',                        // 逻辑名（SQLite 物理名）
  names: { postgres: 'memory_meta' },  // PostgreSQL 物理名
  scope: { column: 'bot_id' },         // PostgreSQL 自动加 bot_id + 键前缀
  columns: [
    { name: 'key', type: 'text', primaryKey: true },
    { name: 'value', type: 'text', notNull: true },
  ],
};
```

## 模型（`src/model.ts`）

| 类型 | 关键字段 |
| --- | --- |
| `LogicalType` | `text` `int` `bigint` `real` `blob` `json` `bool01` `timestampMs` |
| `ColumnDef` | `name` `type` `sqlType?` `notNull` `primaryKey` `autoIncrement` `unique` `default` `check` `references` `generated` `rowidAlias` |
| `DefaultExpr` | `{kind:'literal',value}` / `{kind:'nowMs'}` / `{kind:'sql',sqlite,postgres}` |
| `IndexDef` | `name` `columns` `expressions` `unique` `where` `method` `opclass` |
| `ForeignKeyDef` | `name?` `columns`（本地列）`references: ForeignKeyRef` |
| `ForeignKeyRef` | `table`（逻辑名）`columns?` `onDelete?` `onUpdate?` `name?` |
| `CheckDef` | `name?` `expression` |
| `RawDef` | `dialect: 'sqlite' \| 'postgres' \| 'both'` `sql` |
| `TableDef` | `name` `names?` `dialects?` `scope?` `columns` `primaryKey?` `unique?` `foreignKeys?` `checks?` `indexes?` `withoutRowid?` `raw?` |
| `SchemaDef` | `tables: TableDef[]`（可为空）`raw?: RawDef[]` |

`DialectExpression = string | {sqlite, postgres}`：`where`、`check`、`generated.expression`、`default` 的 `kind: 'sql'`、`sqlType` 支持双方言写法；`RawDef` 用 `dialect` 字段选择目标方言。

### 主键与自增

- 单列主键：列上 `primaryKey: true`（内联 `PRIMARY KEY`）。
- 复合主键：`TableDef.primaryKey: string[]`（表级 `PRIMARY KEY (...)`）。
- 两种写法不能混用。
- `autoIncrement: true` 要求该列上 `primaryKey: true`，是**唯一**主键列，且为 `int` / `bigint`：
  - SQLite：`"id" INTEGER PRIMARY KEY AUTOINCREMENT`
  - PostgreSQL：`"id" BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY`
  - 在 `scope` 表上，PostgreSQL 的主键变成表级 `(bot_id, id)`，identity 列不再内联 `PRIMARY KEY`。
- `rowidAlias: true`：逻辑列在 SQLite DDL 中**不出现**（使用隐式 rowid），在 PostgreSQL 中生成 `BIGINT GENERATED ALWAYS AS IDENTITY` 非主键列。每表最多一个，不能是主键 / 自增列，只允许 `name` / `type`，也不能出现在 `unique` / `foreignKeys` / 索引列中（隐式 rowid 本身已经唯一且非空，其他引用在 SQLite 侧会静默失效）。
- `withoutRowid: true`：SQLite 追加 `WITHOUT ROWID`（要求有主键）；PostgreSQL 忽略。不能与 `autoIncrement` / `rowidAlias` 同用。

### 共享 PostgreSQL 表（`scope`）

```ts
scope?: { column: string; type?: 'text' };
```

语义是“作者只写单租户视角”：

- SQLite：完全不出现该列，主键 / UNIQUE / 索引按作者写法原样输出。
- PostgreSQL：列列表最前合成 `"bot_id" TEXT NOT NULL`；`primaryKey`、每个表级 / 列级 `unique`、每个索引的 `columns` 自动加租户前缀。
- 列级 `unique: true` 在 PostgreSQL 会转成表级 `UNIQUE (bot_id, col)`（内联 UNIQUE 无法表达复合键）。
- `scope` 与 `rowidAlias` 可共存：PostgreSQL 得到 `bot_id` 与 `rowid` 两个额外列，`bot_id` 始终在最前。
- 校验：
  - `scope.column` 不得出现在 `columns`、`primaryKey`、`unique`、`indexes.columns` 中；
  - `scope` 表声明外键（列级或表级）→ `SchemaError`；其他表引用 `scope` 表也会在 `createSchemaSql` 报错（第一版不支持，等真实用例）；
  - 只有 `expressions`、没有 `columns` 的索引无法加前缀 → `SchemaError`；
  - `opclass` 与租户前缀组合会变成多字段 → `SchemaError`。

### 每方言表名（`names`）

```ts
names?: { sqlite?: string; postgres?: string };
```

`TableDef.name` 始终是逻辑名（外键 `references.table` 的引用键）。`createTableSql` / `createSchemaSql` / `createIndexSql(TableDef, ...)` 在 `CREATE TABLE` 和索引 `ON` 子句使用物理名。

- `createSchemaSql` 会把外键目标的逻辑名解析为该方言的物理名；目标不在 schema 中（外部表）时按逻辑名原样输出。
- 单独调用 `createTableSql(table, dialect)` 时没有全 schema 信息，外键目标按逻辑名输出；需要改名解析时用 `createSchemaSql`。
- 同一方言下两个逻辑表映射到同一物理名 → `SchemaError`。
- 索引名唯一性按方言校验：只在一个方言存在的表不参与另一个方言的索引重名检查。

### 方言限制（`dialects`）与物理类型（`sqlType`）

```ts
dialects?: Dialect[];                    // TableDef：只在列出的方言生成
sqlType?: DialectExpression;             // ColumnDef：覆盖逻辑类型的物理类型
```

- `dialects` 未提供时双方言都生成；数组必须非空且值只能是 `'sqlite' | 'postgres'`。
- 表未列出的方言：`createTableSql` 返回空数组，`createSchemaSql` 跳过该表及其索引 / raw；`createIndexSql(TableDef, ...)` 返回空字符串。
- `sqlType` 用于 `TSVECTOR`、`vector(1536)` 等没有逻辑类型的物理类型。两侧都必须非空（同一列在双方言都可能被 emit）；只有单方言存在的表用 `dialects` 排除另一侧。
- `sqlType` 不能与 `autoIncrement` / `rowidAlias` 同用（identity 必须是整数）。

## 方言映射（`src/dialects.ts`）

| LogicalType | SQLite | PostgreSQL |
| --- | --- | --- |
| `text` | `TEXT` | `TEXT` |
| `json` | `TEXT` | `TEXT` |
| `int` | `INTEGER` | `INTEGER` |
| `bool01` | `INTEGER` | `INTEGER` |
| `bigint` | `INTEGER` | `BIGINT` |
| `timestampMs` | `INTEGER` | `BIGINT` |
| `real` | `REAL` | `DOUBLE PRECISION` |
| `blob` | `BLOB` | `BYTEA` |

`bool01` 的 `literal` 默认值在双方言都渲染为 `1` / `0`（PG 侧是 integer flag，不是 boolean）。

### 时间

`nowMs` 输出 UTC 毫秒表达式：

- PostgreSQL 默认（事务开始时间）：`((extract(epoch from now()) * 1000)::bigint)`。
- `createSchemaSql(tables, 'postgres', { postgresNowMs: 'statement' })` 使用语句时间：`((extract(epoch from clock_timestamp()) * 1000)::bigint)`。长事务里写 `updated_at`、或触发器语义需要“当前时刻”时用这个模式。
- SQLite 默认（与现有触发器一致）：`(CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER))`。
- SQLite 可切换为 `strftime` 形式（整秒精度）：
  `createSchemaSql(tables, 'sqlite', { sqliteNowMs: 'strftime' })`。

`nowMsExpression(dialect, options)` 可直接拼进 raw 触发器 SQL。

## 输出规则（`src/emit.ts`）

- 标识符一律双引号包裹，内部 `"` 翻倍；字符串字面量单引号包裹，内部 `'` 翻倍；NUL 直接报错。
- 每列一行、2 空格缩进、关键字大写；约束顺序固定：主键、UNIQUE、FOREIGN KEY、CHECK。
- `createTableSql(table, dialect)` 返回 `[CREATE TABLE, ...indexes, ...raw]`：先表，再按声明顺序的索引，最后是匹配方言的 raw 块；表被 `dialects` 排除时返回 `[]`。
- `createIndexSql(tableNameOrDef, index, dialect)`：
  - 传 `TableDef` 时使用该方言物理名；`scope` 表自动加租户前缀。传字符串时保持原行为（无 scope / 物理名解析）。
  - `columns` 是列名（会被引用）；`expressions` 是原样 SQL（例如 `lower(name)`、`seq desc`）。
  - 索引字段 = `columns` + `expressions`。表达式对象某一方言为空字符串时，该方言跳过这个字段（用于 PG 独有的 `coalesce(...)` 字段）。
  - SQLite：只支持默认 btree；`method: 'gin' | 'hnsw'` 或 `opclass` 会抛 `SchemaError`（改用 `dialect: 'postgres'` 的 raw）。
  - PostgreSQL：`method: 'gin' | 'hnsw'` 输出 `USING GIN` / `USING HNSW`；`opclass` 只能用于单字段索引。
  - `where` 支持字符串或双方言对象，输出 `WHERE ...`。
- `createSchemaSql(schema, dialect)`：
  - 接受 `SchemaDef` 或 `TableDef[]`；表按传入顺序输出（调用方负责依赖顺序），顶层 raw 在全部表之后按声明顺序输出。
  - 每张表一组语句，组间空行，末尾一个换行；空 schema 输出空字符串。
  - 解析外键目标表的物理名；校验同方言物理表名冲突、索引重名、目标列存在性 / 主键列数。
- 相同输入多次调用输出完全一致，且不修改输入对象。

## SchemaDef 与顶层 raw

FTS5 虚拟表这类没有普通列、无法用 `TableDef.columns` 建模的对象放在顶层 `raw`：

```ts
import type { SchemaDef } from '@kepcup/schema';

const schema: SchemaDef = {
  tables: [messages, jobs],
  raw: [
    {
      dialect: 'sqlite',
      sql: `CREATE VIRTUAL TABLE "messages_fts" USING fts5(
  "segmented_text", "message_id" UNINDEXED, "conversation_id" UNINDEXED, tokenize = 'unicode61'
);`,
    },
    { dialect: 'postgres', sql: 'CREATE EXTENSION IF NOT EXISTS pg_trgm;' },
  ],
};
createSchemaSql(schema, 'sqlite');   // 表之后输出 sqlite raw
createSchemaSql(schema, 'postgres'); // 表之后输出 postgres raw
```

## raw 逃生口

FTS5 虚拟表、触发器、`tsvector` 生成列、扩展等无法用可移植模型表达的构造，用 `RawDef`：

```ts
raw: [
  { dialect: 'sqlite', sql: 'CREATE VIRTUAL TABLE ...' },
  {
    dialect: 'postgres',
    sql: `CREATE INDEX "docs_tsv" ON "docs" USING GIN ("tsv");`,
  },
];
```

raw 块按声明顺序跟在表和索引之后；调用方可用同一 `TableDef.raw` 数组表达“先 ALTER TABLE 再加触发器”等多语句块。raw 是原文输出，**不会**被 `names` / `scope` 改写，里面手写的表名 / 列名由作者负责。

## 校验

emitter 在生成前做结构校验，非法定义抛 `SchemaError`，例如：

- 空表 / 重复列名 / 重复索引名 / 重复表名（`createSchemaSql`）。
- 空索引、索引引用不存在的列、未知索引方法、表达式索引在目标方言下没有字段。
- `autoIncrement` 不是唯一整数主键；`rowidAlias` 是主键、带其他约束或与 `withoutRowid` 同用。
- 同时使用 `DEFAULT` 与 `GENERATED`；PostgreSQL 的 `VIRTUAL` 生成列。
- 复合外键本地列与目标列数量不一致；`createSchemaSql` 还会校验目标列存在、目标主键列数，以及引用是否指向被 `dialects` 排除或带 `scope` 的表。
- `scope` 列重复出现在 columns / 主键 / UNIQUE / 索引；`scope` + 外键；`scope` 表只有表达式的索引。
- `dialects` 为空或含非法值；同一方言物理表名冲突；同一方言索引重名；索引名与同方言表名冲突（SQLite / PostgreSQL 的 relation 命名空间是共用的）。
- `NaN` / `Infinity` 字面量、含 NUL 的标识符或字符串、`sqlType` 某一侧为空。

## 与真实基线的 parity 等价规则

bootstrap / parity 检查应**按列名与约束结构对比，不按 DDL 文本**。以下差异是已知且可接受的，写对比工具时必须 canonical 化：

1. **PK 上的 `NOT NULL`**：PostgreSQL 的 `PRIMARY KEY` 隐含 `NOT NULL`，emitter 不会给 PK 列额外写 `NOT NULL`；SQLite 历史 DDL 里 `TEXT PRIMARY KEY` 也常没有 `NOT NULL`。比较时把 PK 列的显式 `NOT NULL` 视为等价；新表建议作者显式 `notNull: true`（SQLite 非 INTEGER 主键允许 NULL，是历史怪癖）。
2. **`IF NOT EXISTS`**：PostgreSQL 迁移里有，emitter 不输出；新建库无影响，比较时去掉。
3. **显式 `ASC` / `DESC`**：模型没有结构化的排序字段，写在 `expressions`（如 `'seq desc'`、`'position ASC'`）原样输出；比较时保留表达式文本，不要按普通列处理。
4. **列顺序**：无语义。已知例子 `memory_items.source_principal_id` 在 SQLite 因 `ALTER TABLE ADD COLUMN` 位于末尾，在 PostgreSQL 位于 `confidence` 前；比较按列名。
5. **`rowid` 位置**：`rowidAlias` 在 emitter 里位于声明的列位置；PostgreSQL baseline 对带表级主键的 `plugin_items` / `bot_handover_items` 把 identity 写在 `PRIMARY KEY (...)` 之后。语义等价，按列名比较。另注意 PostgreSQL `select *` 会多一个 `rowid` 属性，SQLite 没有。
6. **标识符引号**：emitter 全部加双引号，`sqlite_master` 大多不加；比较前统一去引号。
7. **注释**：`sqlite_master.sql` 保留历史注释（如 `-- ok | denied ...`）以及 `ALTER TABLE` 留下的不规则换行 / 逗号；比较前剥注释、折叠空白。
8. **`schema` / `search_path`**：emitter 输出不带 schema 限定名，执行器必须在正确的 `search_path` / 数据库下运行。

## 已知限制

- `scope` + 外键暂不支持：`scope` 表声明外键、或其他表引用 `scope` 表都会报错，等真实用例定义“本地列与目标列都加前缀”的语义后再实现。
- 带外键的每方言改名：`createSchemaSql` 会解析目标物理名；单独 `createTableSql` 没有全 schema 信息，按逻辑名输出。目标表不在 schema 中时按逻辑名原样输出。
- 索引排序（`ASC` / `DESC`）写进 `expressions`，没有结构化的 `IndexColumn.order`。
- SQLite 的非 `INTEGER` 主键允许 NULL（历史怪癖）；emitter 不会自动补 `NOT NULL`。
- PostgreSQL `select *` 对 `rowidAlias` 表多一个 `rowid` 列，不能依赖精确列集合。
- `scope` 表的索引必须至少有一个 `columns` 项；`opclass` 与租户前缀不能同时使用。
- 索引名只有一份（没有每方言索引名）；同一方言内索引名必须唯一。
- FTS5 虚拟表、`vec0`、PG 的 `*_search` 动态向量表（`memory_vectors_<dim>`）仍走 raw / 运行时创建。
- 暂不支持 `DEFERRABLE`、`COLLATE`、`NULLS NOT DISTINCT`、`UNIQUE ... INCLUDE`、`EXCLUDE`、分区、`ON CONFLICT`、`REFERENCES ... MATCH`、列顺序变更；需要时先扩模型或走 raw。

## 命令

```bash
pnpm --filter @kepcup/schema build
pnpm --filter @kepcup/schema typecheck
pnpm --filter @kepcup/schema test    # 根 runner，project = schema
```

## 范围与后续

S0 提供模型 + DDL emitter + 单元测试；S2 追加迁移 ops；S3 追加生成器、parity 与冻结清单（见下）。一次性 bootstrap 抽取脚本 `scripts/bootstrap/extract-core-model.mjs` 已随 S1 提交，但只输出候选结构（无语义 overlay）、不参与 CI，也不能覆盖 `model.ts`。仍未实现：

- 空库 bootstrap / 已有库对齐的正式入口（当前新库回放历史迁移）。
- FTS / pgvector 等扩展的模型化封装（目前走 raw）。

## 迁移 ops（S2）

S2 增加“迁移操作模型”：一份逻辑操作列表 → SQLite / PostgreSQL 两个方言的确定性 SQL。文件读写、版本排序与 `--check` 在生成器（`scripts/**`）里（见 [Migration workflow](#migration-workflows3)）；本章只覆盖 `createMigrationSql`。

```ts
import { createMigrationSql, type MigrationSpec } from '@kepcup/schema';

const migration: MigrationSpec = {
  name: 'widgets_add_status',
  versions: { sqlite: 91, postgres: 4 },
  store: 'main',
  operations: [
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
    {
      kind: 'createIndex',
      table: 'widgets',
      index: { name: 'widgets_status', columns: ['status'] },
    },
  ],
};

createMigrationSql(migration, 'sqlite');
createMigrationSql(migration, 'postgres');
```

### spec 是不可变快照

`createTable` / `rebuildTable` 内联完整的 `TableDef`，**不要**指向之后还会变化的 live model 对象。迁移文件是历史取证：模型以后新增列/改索引，不能让旧迁移重新 emit 出不同的 SQL。作者应把当时的表定义复制进 spec；生成器只渲染 spec 里的内联定义，不会从 live model 自动快照。

### 输出格式

- 每个操作前一行注释：`-- <kind>: <table>`。`renameTable` 写成 `-- renameTable: old -> new`，`dropIndex` 用索引名，`raw` 用 `both` / `sqlite` / `postgres`。
- 语句之间（包括同一操作内的多条语句和两个操作之间）空一行；整份输出末尾恰好一个 `\n`。
- `requiresForeignKeysOff: true` 时，SQLite 输出第一行是 `-- kepcup:foreign-keys=off`，空行后接操作；PostgreSQL 忽略该字段。
- 顺序严格按 `operations`，不自动合并、不重排（作者负责依赖顺序）。
- 同一 spec + dialect 两次调用字符串完全相等；不修改输入。
- 操作在当前方言没有语句时（表被 `dialects` 排除、raw 属于另一方言）整块省略；全为空返回空字符串。

### 操作语义

| kind | SQLite | PostgreSQL |
| --- | --- | --- |
| `createTable` | 复用 `createTableSql`（表 + 索引 + raw） | 同左 |
| `dropTable` | `DROP TABLE "x";`（索引随表删除） | 同左 |
| `addColumn` | `ALTER TABLE "t" ADD COLUMN ...`，受下面的 SQLite 限制 | `ALTER TABLE "t" ADD COLUMN ...` |
| `dropColumn` | **拒绝**，要求 `rebuildTable` | `ALTER TABLE "t" DROP COLUMN "c";` |
| `renameColumn` | `ALTER TABLE "t" RENAME COLUMN "a" TO "b";` | 同左 |
| `renameTable` | `ALTER TABLE "a" RENAME TO "b";` | 同左 |
| `createIndex` | 复用 `createIndexSql`（只支持 btree） | 复用 `createIndexSql`（GIN / HNSW / opclass） |
| `dropIndex` | `DROP INDEX "name";` | 同左（PG 索引在 schema 内，不带表名） |
| `rebuildTable` | 12 步重建（见下） | 默认报错；可用 `postgres: Operation[]` 逃生口 |
| `raw` | `dialect` 为 `sqlite` / `both` 时原样输出 | `dialect` 为 `postgres` / `both` 时原样输出 |

`createIndex.table` 只是表名字符串（没有 `TableDef`），因此 **不会**自动加 `scope` 租户前缀；带 `scope` 的表需要作者按方言分别写 raw，或显式把租户列写进 `columns`（SQLite 侧会失败，通常应改用 raw）。

### SQLite `addColumn` 限制

SQLite 的 `ALTER TABLE ADD COLUMN` 比模型窄，emitter 在渲染前逐条检查并抛 `SchemaError`：

- 不能加 `PRIMARY KEY`（含 `autoIncrement`）。
- 不能加 `UNIQUE`；需要唯一约束时另建唯一索引。
- 不能加 `rowidAlias`（SQLite 的隐式 rowid 不是可新增的列）。
- `notNull` 必须带非 `NULL` 默认值（`default` 缺省或 `literal: null` 都拒绝）。
- 不能加 `generated.stored !== false` 的 STORED 生成列；`stored: false`（VIRTUAL）允许。
- `default: { kind: 'nowMs' }` 是非恒定表达式，SQLite 不接受；请用 `rebuildTable`。
- `default: { kind: 'sql' }` 由作者保证是常量（SQLite 版本间行为不同，emitter 不猜测）。
- 带 `references` 的列必须使用 `DEFAULT NULL`（缺省或 `literal: null`）：SQLite 文档要求 foreign keys 开启时如此；非 NULL 默认值会插入违反外键的行（SQLite 3.53 已不直接拒绝该 `ALTER`，但数据仍然不可用）。
- `CHECK` 可以加在新增列上，但 SQLite **不会回扫旧行**：已有数据可能不满足约束，后续更新/插入才校验。需要验证存量数据时用 `rebuildTable` + 数据检查。

PostgreSQL 没有这些限制；`UNIQUE` 会隐式建索引，`PRIMARY KEY` / identity 列也可以直接加。注意 `addColumn` 的 identity 总会渲染 `PRIMARY KEY`，因此只能用于**尚无主键**的表；已有主键的表新增 identity 列需要 raw（`ADD COLUMN ... GENERATED ... AS IDENTITY`，不带 PK）。

### 方言差异与运行时语义

emitter 只生成 SQL，不执行、不推断数据库现状；以下差异由作者负责：

- **PostgreSQL `ADD COLUMN ... NOT NULL` 无默认值**：表里已有行时执行失败（`column contains null values`）。要么给 `default`，要么先加可空列、回填、再 `SET NOT NULL`（raw）。
- **`ALTER TABLE ... RENAME`**：SQLite 默认（`legacy_alter_table=OFF`，`runMigrations` 不开启）会同步改写视图/触发器/外键里的引用；开启 legacy 模式时行为不同。迁移只按默认模式编写。
- **`DROP TABLE`**：PostgreSQL 在被其他表的外键引用时失败（不带 `CASCADE`，本 API 不生成 `CASCADE`）；SQLite 在 `foreign_keys=ON` 时对被引用表执行隐式删除并触发级联。重建/删表前先处理依赖。
- **`DROP INDEX`**：只适用于显式 `CREATE INDEX` 的索引；主键/UNIQUE 约束隐式创建的索引随约束存在，PostgreSQL 用 `DROP CONSTRAINT`，SQLite 需要 `rebuildTable`。
- **`rebuildTable` 的 `copy` 缺省**：按**同名列**复制。如果新表有一个旧表不存在的列，`SELECT "新列" FROM "旧表"` 会在执行时报 `no such column`；这种列必须显式给 `copy`（`from: 'NULL'`、常量或表达式）。emitter 看不到旧表定义，不能自动推断。
- **`createMigrationSql` 只校验目标方言**：SQLite 的 `addColumn` 限制在 emit PostgreSQL 时不会触发。生成时应同时产出两侧文件（`pnpm schema:generate` 生成 SQLite + 挂载时的 PostgreSQL），让两侧校验都生效。

### SQLite `rebuildTable`（12 步重建）

输出五段（顺序固定）：

1. `CREATE TABLE "<name>__kepcup_new" (...)`：新定义的表结构（含生成列、表级约束），不含索引/raw。
2. `INSERT INTO "<name>__kepcup_new" (<新列>) SELECT <旧表达式> FROM "<name>";`
3. `DROP TABLE "<name>";`
4. `ALTER TABLE "<name>__kepcup_new" RENAME TO "<name>";`
5. 按声明顺序重建新定义的索引，再输出 `TableDef.raw` 中匹配 `sqlite` / `both` 的块（触发器、FTS 等）。

细节与边界：

- **临时表名**：`<SQLite 物理名>__kepcup_new`（`names.sqlite` 优先），确定性；同一 spec 内两个 rebuild 生成同名、或与 spec 中提到的任何真实表名冲突 → `SchemaError`。
- **`copy` 缺省**：新表所有“可复制列”按同名复制。可复制列 = 非生成列、且不是 `rowidAlias`。
- **`copy` 显式给出**：必须覆盖所有可复制列、不得重复、不得引用不存在的新列，也不能引用生成列 / `rowidAlias`。`from` 是旧表 raw SQL 表达式（`NULL`、`0`、`CASE ...` 都可以）；缺省 `from` 用同名列。
- **列顺序**：INSERT 列与 SELECT 表达式都按 `table.columns` 的声明顺序输出，不受 `copy` 数组顺序影响。
- **生成列**：不参与 COPY，重建后由 SQLite 重新计算。
- **`rowidAlias`**：SQLite 侧是隐式 `rowid`，不参与 COPY，重建后 rowid 会重新分配。需要保留旧 rowid 时目前只能用 raw 手写 `INSERT INTO ... ("rowid", ...) SELECT "rowid", ...`。
- **旧索引 / 旧触发器**：随 `DROP TABLE` 消失；新定义没写的不会恢复。新索引名与库里其他表冲突由作者负责（emitter 没有全库信息）。
- **外键**：其他表引用被重建的表时，`DROP TABLE` 在 `foreign_keys=ON` 下会级联删行。spec 必须设 `requiresForeignKeysOff: true`（`runMigrations` 在事务外关 pragma、事后 `foreign_key_check`）；emitter 不会自动推断。
- 自引用外键写在 `TableDef.foreignKeys` 里，临时表定义保留 `REFERENCES "<旧名>"`；rename 回原名后仍指向自己。
- 重建后的表如果是 `WITHOUT ROWID` / 复合主键等，全部来自新 `TableDef`。

### `rebuildTable` 的 PostgreSQL 规则

选择 **默认报错（b）**：不提供 `postgres` 数组时，`createMigrationSql(spec, 'postgres')` 抛 `SchemaError`。理由：PG 侧自动 drop/recreate 会清空线上数据，且索引/约束/FK 的差异无法从表定义安全推断。

逃生口（a）：`postgres: Operation[]` 按序输出这些 ALTER（每条仍带 `-- <kind>: <table>` 注释）。例如：

```ts
{
  kind: 'rebuildTable',
  table: rebuiltWidgets,
  copy: [{ column: 'status', from: "'active'" }, { column: 'id' }, { column: 'name' }],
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
    { kind: 'dropIndex', name: 'widgets_name' },
    { kind: 'createIndex', table: 'widgets', index: { name: 'widgets_status', columns: ['status'] } },
  ],
}
```

`postgres` 数组不能为空；SQLite 侧忽略它。

### 校验

- `name` 匹配 `^[a-z0-9_]+$`；`versions.sqlite` / `versions.postgres` 为正整数；`operations` 非空；`store` ∈ `main | runs | memory | wiki | team`。
- `createTable` / `rebuildTable` 的 `TableDef` 复用 `analyzeTable` 全套校验；索引复用 `createIndexSql` 的校验（含方言限制）。
- `CopyMapping` 的覆盖/重复/未知列/生成列/rowidAlias 校验见上。
- `raw` 空 SQL（trim 后）报错；方言只能是 `sqlite | postgres | both`。
- 非法 spec / 操作抛 `SchemaError`；所有校验在返回任何 SQL 之前完成，不会输出半份迁移。

### 限制

- 不扫描目录、不分配版本、不做 `--check`（这些在 `scripts/generate.mjs`，见 [Migration workflow](#migration-workflows3)）。
- SQLite 没有 `dropColumn` / 通用 `ALTER COLUMN`，一律走 `rebuildTable`。
- `dropTable` / `addColumn` / ... 的 `table` 是当前方言的**物理名**字符串；同一逻辑表两侧物理名不同（`names`）时不能靠一份 spec 同时表达，需要按方言拆 spec 或写 raw。
- `rebuildTable` 的建表语句里外键目标按 `TableDef` 的逻辑名原样输出（单表 ops 没有全 schema，无法解析其他表的 `names`）。
- `rebuildTable` 只做“按映射复制”，不会自动回填新列的默认值：新列要么在 `copy.from` 里给表达式，要么允许 `SELECT` 同名列（旧表必须有该列）。
- 不处理 `PRAGMA foreign_keys` 的切换本身，只输出首行指令。
- `createIndex` 不接受 `TableDef`，带 `scope` 的表没有自动租户前缀。

## Migration workflow（S3）

单一逻辑模型是唯一事实来源；历史迁移是冻结的取证记录；`migrations-src/**` 是两者之间的不可变输入。

| 命令 | 作用 | 退出码 |
| --- | --- | --- |
| `pnpm schema:typecheck` | `migrations-src`（spec）+ `scripts/lib/parity.ts` 类型检查 | 0 / 1 |
| `pnpm schema:generate` | spec → SQLite/PostgreSQL 迁移文件（先 build 本包） | 0 / 1（安全/渲染/版本错误） / 2（用法或 dist 缺失） |
| `pnpm schema:generate:check` | 不写盘：内容漂移、孤儿文件、版本跳号/冲突、历史覆盖 | 0 / 1 / 2 |
| `pnpm schema:generate:team` | 只扫闭源 team spec（`apps/team-server/migrations-src`），公开 + 私有清单一起校验；公开 checkout 打印 SKIP 并 exit 0 | 0 / 1 / 2 |
| `pnpm schema:frozen` | 校验 frozen manifest 的 sha256 与版本区间 | 0 / 1 / 2 |
| `pnpm schema:parity` | 回放真实迁移，与模型结构对比（SQLite 4 store；PG 3 schema，闭源挂载时） | 0 / 1 / 2 |
| `pnpm schema:parity --team` | 追加 team SQLite/PG 对比；team 未挂载时 SKIP（`--require-pg` 时失败） | 0 / 1 / 2 |

生成器 / parity / frozen 的 `--manifest` 都可重复（或逗号分隔）；不传时用 `packages/core/schema/frozen-migrations.json`。每个清单独立校验，生成时按 `area/dialect/store` 跨清单合并 `through`，同一 key 内容冲突 → 失败。`frozen --update` 只接受恰好一个 manifest。生成器另有 `--src <dir>`（可重复，替换 spec 扫描根）与 `--team`（闭源便捷开关：私有 spec 根 + 公开/私有双清单 + 只扫 team 孤儿）。

目录与映射：

| 输入（不可变） | SQLite 输出 | PostgreSQL 输出（闭源挂载时） |
| --- | --- | --- |
| `migrations-src/core/main/NNNN_name.ts` | `packages/core/migrations/main/NNNN_name.sql` | `apps/team-server/postgres-adapter/migrations/main/NNNN_name.sql` |
| `migrations-src/core/runs/...` | `packages/core/migrations/runs/...` | `.../postgres-adapter/migrations/runs/...` |
| `migrations-src/core/memory/...` | `packages/core/migrations/memory/...` | `.../postgres-adapter/migrations/memory/...` |
| `wiki` store | 无（运行时 `WIKI_FTS_DDL`） | 无 |
| `team` store | `apps/team-server/server/migrations/team/`（闭源仓） | `apps/team-server/server/migrations/team-pg/`（闭源仓） |

规则：

- **版本**：spec 的 `versions.<dialect>` 必须是该 store/dialect 现有最大版本 + 1；重新生成时必须命中已存在的同版本同 `name` 文件。一次运行多个连续 spec 时按版本升序逐个推进（已计划的写入视为虚拟新文件），SQLite / PostgreSQL 各自编号。两个 spec 用同一版本、或跳号 → 生成失败。
- **文件名**：`NNNN` 必须是 SQLite 版本，即 `NNNN === spec.versions.sqlite`；PostgreSQL 版本可以和文件名不同（例如 SQLite 0091 / PostgreSQL 0003）。
- **历史**：目标文件已存在但没有 `@generated` 头 → 拒绝覆盖。冻结区间（版本 ≤ frozen manifest 的 `through`）不允许新建文件；已有冻结文件只允许原样重新生成（内容不同即失败），因此保留 spec 后 `--check` 仍能长期验证已发布历史。`--check` 发现“有 `@generated` 头但无对应 spec”的文件 → 孤儿错误；孤儿扫描只读已配置且已挂载的目标目录。
- **生成头**：第一行（FK-off 迁移是第二行，第一行必须是 `-- kepcup:foreign-keys=off`）为
  `-- @generated by @kepcup/schema; source: migrations-src/...` 与 `-- 请勿手改：pnpm schema:generate`。生成 SQL 是构建产物，不要手改；改 spec 后重新生成。
- **公开 CI**：没有私有 clone 时 PostgreSQL 输出/parity 自动跳过（打印 `SKIP`），不失败。`schema:parity` 默认不可达 PG 也 exit 0；`--require-pg` 时不可达 exit 1。

parity 的规范化等价规则（与 S1 审查一致）：列顺序、显式 `IF NOT EXISTS`、`rowid` 位置、主键隐含的 `NOT NULL` 不算差异；单引号字面量逐字比较，双引号标识符保留大小写；`AUTOINCREMENT`、生成列表达式/STORAGE、`WITHOUT ROWID`、`STRICT`、CHECK、部分索引谓词、FK 动作、触发器 SQL、FTS 虚表 DDL 都参与比较。

完整开发者流程见 [docs/dev/08-schema.md](../../docs/dev/08-schema.md)。
