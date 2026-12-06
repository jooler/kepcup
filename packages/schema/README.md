# @kepcup/schema

Plan A（单一逻辑 schema → SQLite / PostgreSQL DDL）的 S0 基础包：**只做模型与 DDL 文本生成**，不做迁移 ops、bootstrap、parity 检查、迁移文件读写。

- 纯 TypeScript、零运行时依赖、不 import `@kepcup/core`。
- 输入是 `TableDef[]` 或 `SchemaDef`，输出是确定性的 `CREATE TABLE` / `CREATE INDEX` / raw SQL 语句。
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

S0 只提供模型 + DDL emitter + 单元测试。以下留给后续切片：

- 迁移 ops（`ALTER TABLE` / 数据搬迁 / 版本记录）。
- bootstrap（空库建表、在已有库上对齐）。
- parity（SQLite 与 PostgreSQL 的 schema/数据一致性检查，含 `canonicalSql`）。
- 自动从现有 `CREATE TABLE` 反解析（S0b spike 在 `/tmp` 验证）。
- FTS / pgvector 等扩展的模型化封装（目前走 raw）。
