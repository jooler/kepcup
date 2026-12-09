# Schema：单一逻辑模型与迁移工作流（Plan A）

本文面向后续 Agent / 开发者：改数据库结构、写迁移、跑 parity 时按这里执行。
设计背景见 [docs/design/63-closed-source-team-server.md](../design/63-closed-source-team-server.md) 与 Plan A 各切片报告；
本文只讲可执行的工作流与规则。

## 1. 唯一事实来源

| 位置 | 内容 | 归属 |
| --- | --- | --- |
| `packages/core/schema/model.ts` | core 的单一逻辑 schema（`CORE_SCHEMA`：main / runs / memory / wiki） | 公开仓 |
| `apps/team-server/schema/model.ts` | team 的逻辑 schema（`TEAM_SCHEMA`） | 闭源私有仓 |
| `packages/schema/src/**` | 模型校验、SQLite/PostgreSQL DDL emitter、迁移 ops（`createMigrationSql`） | 公开仓，零运行时依赖 |
| `packages/schema/scripts/**` | 生成器、parity、冻结清单、双方言驱动接线 | 公开仓 |
| `migrations-src/**` | 不可变迁移输入（TS spec），由生成器消费 | 公开仓 |
| `packages/core/migrations/**` | core SQLite 历史/新迁移 SQL（生成物 + 冻结历史） | 公开仓 |
| `apps/team-server/postgres-adapter/migrations/**` | core PostgreSQL 迁移 SQL | 闭源私有仓 |

模型只描述“单租户视角”的结构；SQLite 每租户一个文件，PostgreSQL 共享表用 `scope` 表达租户列。

当前规模（回放真实迁移 + parity 取证）：

| 方言 | 范围 | 表 | 显式索引 | 触发器 | FTS5 虚表 |
| --- | --- | ---: | ---: | ---: | ---: |
| SQLite | main | 80 | 80 | 1 | 2 |
| SQLite | runs | 3 | 8 | 0 | 0 |
| SQLite | memory | 2 | 2 | 0 | 2 |
| SQLite | wiki（项目 wiki 库） | 0 | 0 | 0 | 1 |
| SQLite | team（团队库，闭源挂载时） | 22 | 17 | 0 | 0 |
| SQLite 合计 | 逻辑表 / 显式索引 | **107** | **107** | 1 | 5（含项目 wiki） |
| PostgreSQL | main | 82 | 84 | 1 | — |
| PostgreSQL | runs | 3 | 8 | 0 | — |
| PostgreSQL | memory | 5 | 6 | 0 | — |
| PostgreSQL | team（闭源挂载时） | 22 | 17 | 0 | — |
| PostgreSQL 合计 | 逻辑表 / 显式索引 | **112** | **115** | 1 | — |

team 行只在私有 clone 挂载时参与本仓的生成/parity（公开 checkout 自动跳过）；team 库没有
scope、rowidAlias、FTS 或触发器，22 张表全部是共享表。SQLite/PG 合计是该口径下
（含 team）的总数；不带 team 的公开口径仍是 S3 的 85 张表 / 90 个索引。

5 张 PostgreSQL-only 表：`messages_search`、`profile_search`（main）、`memory_search`、`wiki_search`、`memory_vector_state`（memory）——`dialects: ['postgres']`，SQLite 侧完全跳过。

## 2. 历史迁移冻结

历史迁移是取证记录，**永远不改**：

- 公开清单：`packages/core/schema/frozen-migrations.json`
  - `core.sqlite.main`：through 90（90 个文件）
  - `core.sqlite.runs`：through 18（18 个文件）
  - `core.sqlite.memory`：through 6（6 个文件）
  - 共 114 个 sha256。
- 私有清单：`apps/team-server/schema/frozen-migrations.json`（闭源挂载时存在）
  - `core.postgres.main`：through 2（2 个文件）
  - `core.postgres.runs`：through 1（1 个文件）
  - `core.postgres.memory`：through 3（3 个文件）
  - `team.sqlite`：through 15（15 个文件）
  - `team.postgres`：through 2（2 个文件）
  - 共 23 个 sha256；与公开清单合计 **137** 个。
  - `team.sqlite` / `team.postgres` 是方言级条目，自带 `"dir"`（相对仓库根，
    分别为 `apps/team-server/server/migrations/team` 与 `.../team-pg`）；
    `core.postgres.*` 走默认映射（`apps/team-server/postgres-adapter/migrations/<store>`）。
- 私有清单与公开清单格式同构：`{ area: { dialect: { store: { through, sha256 } } } }`；
  没有默认目录映射的 area/dialect（如 `team.sqlite`）在条目里加 `"dir"`（相对仓库根），
  或在 `packages/schema/scripts/lib/targets.mjs` 注册输出目录。

校验：

```bash
pnpm schema:frozen
# 可重复或逗号分隔；跨清单查找 core.sqlite.main / core.postgres.main / team 等
pnpm schema:frozen --manifest packages/core/schema/frozen-migrations.json \
  --manifest apps/team-server/schema/frozen-migrations.json
```

退出码：0 全部匹配；1 哈希/区间不一致（列出文件、期望/实际哈希）；2 用法或清单不可读。
`--manifest` 可给多个：每个清单独立校验；同一 `area/dialect/store` 在两个清单里内容不同会报冲突。
`--update` 只在**用户明确**要冻结新文件时执行；它只重写 `core.sqlite.{main,runs,memory}` 段并保留其他段，绝不用来“修复”已发布历史的哈希。`--update` **只接受恰好一个 manifest**（一次只重写一个文件）；公开 store 的迁移目录缺失时拒绝更新（不会把 `through` 清零）。私有清单的 `core.postgres` / `team.*` 段由闭源仓的维护流程重建后人工核对（公开脚本不写这些段）。

生成器在写盘前自动跑同一套校验：冻结区间内不允许**新建**文件；已有冻结文件只能被原样重新生成（内容不同即拒绝，`--check` 仍会逐字节验证）。

## 3. 改表流程

1. **改模型**：在 `packages/core/schema/model.ts` 修改/新增 `TableDef`；team 表改
   `apps/team-server/schema/model.ts`（私有仓）。
2. **写 spec**：在 `migrations-src/core/<store>/<NNNN>_<name>.ts`（team 在
   `apps/team-server/migrations-src/team/team/`）新建不可变 spec：
   - 只允许 `import type { MigrationSpec } from '@kepcup/schema'`；运行时不 import 任何包。
   - `createTable` / `rebuildTable` **内联完整 `TableDef`**，不要引用 `model.ts` 的变量（模型以后会变，历史不能变）。
   - 版本：SQLite 是 `packages/core/migrations/<store>`（team 是 `server/migrations/team`）当前最大版本 + 1；PostgreSQL 同理（对私有 adapter / `server/migrations/team-pg` 目录）。两个方言各自编号。一次提交多个连续 spec 时按文件里的版本升序逐个推进（前一个视为已生成），仍必须连续、不能重复。
   - 文件名数字 = **SQLite 版本**，生成器强制 `NNNN` 与 `spec.versions.sqlite` 相等；PostgreSQL 版本可以和文件名不同。`spec.name` = 文件名中的 `<name>`。
   - 详见 [migrations-src/README.md](../../migrations-src/README.md) 与闭源仓
     `apps/team-server/migrations-src/README.md`。
3. **生成**：

   ```bash
   pnpm schema:generate            # 公开 core spec
   pnpm schema:generate:team       # team spec（同时校验公开 + 私有冻结清单）
   ```

   先 build `@kepcup/schema`，再把 spec 渲染成 SQLite + PostgreSQL（私有 clone 存在时）文件；生成头带 `@generated`。
4. **parity**：

   ```bash
   pnpm schema:parity              # core；PG 在私有 clone + 数据库可用时也必须全绿
   pnpm schema:parity --team       # 追加 team SQLite + PG
   ```

5. **提交**：生成的两侧 SQL 分别提交（公开仓 / 私有仓）；`migrations-src` 的 spec 与模型改动一起提交。team 的模型、spec、生成 SQL 与私有清单全部只在私有仓提交，不要复制进公开仓。

新增表只改模型、不写 spec 时，parity 会报 `table only in model`——这是预期保护，不是 parity 的 bug。

## 4. 生成器

```bash
pnpm schema:generate          # 写盘
pnpm schema:generate:check    # 不写盘，逐字节比较
pnpm schema:generate:team     # 只扫 team spec，公开 + 私有清单一起校验
node packages/schema/scripts/generate.mjs --check \
  --manifest packages/core/schema/frozen-migrations.json \
  --manifest apps/team-server/schema/frozen-migrations.json   # 多清单
node packages/schema/scripts/generate.mjs --src <dir> --src <dir>  # 多个 spec 根
```

退出码：0 成功；1 安全/渲染/版本/漂移/孤儿错误；2 用法错误或 `dist` 未构建。
`--manifest` 可重复（也可逗号分隔）；不传时默认公开清单。每个清单都会校验，生成时按 `area/dialect/store` 跨清单合并 `through`，同一 key 内容冲突即失败。
`--src` 可重复/逗号分隔，替换默认的 `migrations-src` 扫描根（不影响输出目录映射）。
`--team` 是闭源便捷开关：只在 `apps/team-server/server/package.json` 存在时生效，扫描
`apps/team-server/migrations-src`、只检查 team 输出目录的孤儿，并自动同时校验公开清单与
私有清单；公开 checkout 打印 `SKIP team: closed-source apps/team-server is not mounted`
并 exit 0（不是堆栈）。

输出映射（`packages/schema/scripts/lib/targets.mjs` 是唯一路径表）：

| spec.store | SQLite | PostgreSQL |
| --- | --- | --- |
| main / runs / memory | `packages/core/migrations/<store>/` | `apps/team-server/postgres-adapter/migrations/<store>/`（闭源挂载时） |
| wiki | 无（运行时 `WIKI_FTS_DDL`） | 无 |
| team（area `team`） | `apps/team-server/server/migrations/team/`（闭源挂载时） | `apps/team-server/server/migrations/team-pg/`（闭源挂载时） |

生成文件头：

```sql
-- @generated by @kepcup/schema; source: migrations-src/core/main/0091_x.ts
-- 请勿手改：pnpm schema:generate
```

`requiresForeignKeysOff: true` 的 SQLite 文件第一行必须是 `-- kepcup:foreign-keys=off`，生成头在第二行；PostgreSQL 没有该指令。某一方言渲染结果为空（例如只有 PostgreSQL 的 raw）时仍生成合法的“仅生成头 + 一个空行”文件，SQLite 执行器接受空内容。

`--check` 会检测并 exit 1：

- 生成文件缺失或内容漂移（打印 `diff -u` 风格摘要）；
- 有 `@generated` 头但没有对应 spec 的孤儿文件（头部必须精确匹配生成头所在行；注释里顺带提到该字符串不算）；
- 版本跳号、两个 spec 同版本冲突、文件名数字与 `versions.sqlite` 不一致、spec 声明的版本与目录现状不符；
- 目标文件没有 `@generated` 头（历史文件）却被要求覆盖；
- frozen manifest 哈希/区间不一致或跨清单 key 冲突。

孤儿扫描只读取 `targets.mjs` 里已配置、已挂载且属于本次计划区域的目录（默认 `core`；
`--src` 会自动带上其 spec 的区域，`--team` 固定为 `team`）；公开 checkout 不会读私有
PostgreSQL/team 目录。

没有私有 clone 时 PostgreSQL 输出自动跳过（`skip ...: postgres target is not mounted`），`--check` 不因此失败。

当前 `migrations-src` 有一条真实 spec：`core/runs/0019_background.ts`（D153 的 `runs.background`，SQLite runs 19 / PostgreSQL runs 3）；下一次 runs 迁移是 SQLite 0020、PostgreSQL 4。main / memory 仍无真实 spec（下一条 SQLite main 0091 / memory 0007；PG main 0003 / memory 0004）；team 也没有真实 spec（下一条 SQLite 0016、PostgreSQL 0003）。`--check` 仍校验公开 114 个冻结哈希（`--team` 时 137 个）并扫描孤儿。

## 5. parity

```bash
pnpm schema:parity                 # SQLite 全部 + 可用时 PG 全部
pnpm schema:parity --store main    # 单个 store（可重复）
pnpm schema:parity --team          # 追加 team（SQLite + PG）
pnpm schema:parity --require-pg    # PG 不可达 / 闭源未挂载 → exit 1
pnpm schema:parity --require-pg --team   # team 未挂载也失败
pnpm schema:parity --manifest packages/core/schema/frozen-migrations.json \
  --manifest apps/team-server/schema/frozen-migrations.json   # 多清单
```

`--manifest` 可重复或逗号分隔；每个清单独立校验，同一 key 冲突报错。

行为：

- SQLite：每个 store 在临时目录新建数据库，按 `NNNN_` 顺序、逐文件事务回放迁移（FK-off 指令在事务外切换 pragma、`foreign_key_check` 后提交、写 `user_version`），用 `PRAGMA table_xinfo` / `foreign_key_list` / `index_list` + `sqlite_master` 解析，与 `describeExpected(CORE_SCHEMA[store], 'sqlite')` 对比。
- wiki：临时库执行 `WIKI_FTS_DDL`（直接 import `packages/core/src/data/sqlite-schema.ts`，不复制常量），再对比。
- PostgreSQL：闭源 adapter 挂载（存在 adapter `package.json`）且 DSN 可达时，每个 store 建两个随机 schema——一个回放基线迁移（含 `schema_migrations` 记录，对比时剔除该内部表及其 PK 约束），一个执行 `createSchemaSql(model, 'postgres')`——两边都用 PostgreSQL 自身 introspect 后对比。必须这样做：PostgreSQL 会重写 CHECK、给默认值加 cast、格式化生成列，模型侧文本无法与 `pg_get_*` 逐字比较；回放模型 DDL 同时证明 emitter 与基线一致。每个临时 schema 无论迁移/introspection 成功或抛错都会 `DROP SCHEMA ... CASCADE`；清理失败不会掩盖原始错误（只在没有原始错误时作为失败抛出）。
- team（`--team`）：同一套函数，SQLite 回放 `server/migrations/team/0001..0015` 后与
  `TEAM_SCHEMA` 对比；PG 回放 `server/migrations/team-pg/0001..0002`（0001 的 seed 行
  与 `schema_migrations` 一样不参与结构对比）后与模型 DDL 对比。team 未挂载打印
  `SKIP team: ...`；`--require-pg --team` 时退出 1。只有一份 team 模型
  （`apps/team-server/schema/model.ts`），比较器仍是本节的 `parity.ts`。
- PG 不可达：默认打印 `SKIP postgres: ...` 并 exit 0（公开 CI）；`--require-pg` 时 exit 1。
- 差异按 `store.table.column: property baseline vs model` / `index "name" ...` 输出；任何差异 exit 1。用法错误 exit 2。

规范化等价规则（比较器与 S1 审查一致）：

- 允许：列顺序、显式 `IF NOT EXISTS`、`rowid` 列位置、主键隐含的 `NOT NULL`。
- 逐字：单引号字符串字面量（`'[]'` ≠ `'[ ]'`）；双引号标识符保留大小写。
- 参与比较：物理类型、NOT NULL、默认值、生成列表达式与 STORED/VIRTUAL、`AUTOINCREMENT`、`WITHOUT ROWID`、`STRICT`、PK/UNIQUE/FK（含 ON DELETE/UPDATE）、CHECK 表达式、索引（名称/唯一/字段/部分谓词）、触发器 SQL、FTS 虚表 DDL。FTS shadow 表（`_data`/`_idx`/…）只在对应虚表前缀下跳过。

比较器只有一份实现：`packages/schema/scripts/lib/parity.ts`（只允许 `import type`，驱动注入）。
`packages/core/test/helpers/schema-parity.ts` 是薄适配器，CLI 与测试共用同一套解析/比较。

## 6. 类型 overlay 规则

模型用逻辑类型表达语义，物理类型由 `@kepcup/schema` 的 `logicalTypeSql` 决定：

| 逻辑类型 | SQLite | PostgreSQL | 说明 |
| --- | --- | --- | --- |
| `text` | TEXT | TEXT | 普通字符串 |
| `json` | TEXT | TEXT | 仍是 TEXT，调用方解析 |
| `int` | INTEGER | INTEGER | **32 位**：端口、版本号、坐标、dimensions 等 |
| `bigint` | INTEGER | BIGINT | 64 位计数/字节/时长/令牌 |
| `timestampMs` | INTEGER | BIGINT | UTC 毫秒 |
| `bool01` | INTEGER | INTEGER | 0/1 标志；`literal true/false` 渲染为 1/0 |
| `real` | REAL | DOUBLE PRECISION | |
| `blob` | BLOB | BYTEA | |

硬规则：

- **毫秒时间戳绝不能用 `int`**：PG BIGINT → 逻辑 `int` 会 32 位溢出。按 PG 基线的 `BIGINT` + 时间语义（`*_at`、`run_after`、`expires_at`…）选 `timestampMs`。
- PG 基线是 `INTEGER` 的列不要标 `bigint`（S1 有测试守护逐列类型）。
- `bool01` 只用于 0/1；不带 CHECK 的列由命名与 store 代码确认。
- `json` 列名带 `_json` 时优先 `json`，便于后续方言扩展。
- `sqlType` 覆盖必须同时给两个方言（如 `{ sqlite: 'TEXT', postgres: 'TSVECTOR' }`）。

## 7. `scope` / `names` / `dialects` / `sqlType` / `rowidAlias` / `raw`

- **`scope: { column: 'bot_id' }`**：仅 PostgreSQL 合成 `bot_id TEXT NOT NULL` 首列，并把 PK/UNIQUE/索引前缀加上租户列；SQLite 不出现该列。当前用于 `memory_items`、`meta`（PG 名 `memory_meta`）。
- **`names`**：每方言物理表名（如 `meta` → PG `memory_meta`）；FK 目标写逻辑名，`createSchemaSql` 负责解析。
- **`dialects: ['postgres']`**：该表及其索引/raw 在 SQLite 侧完全不输出；其他表引用被排除的表会报错。
- **`sqlType`**：物理类型覆盖（`TSVECTOR` 等）；emitter 不校验自定义类型是否存在。
- **`rowidAlias`**：SQLite 的隐式 `rowid`（不输出列）；PG 输出 `BIGINT GENERATED ALWAYS AS IDENTITY`。当前 6 张表：`usage_ledger`、`conversation_compactions`、`jobs`、`plugin_items`、`bot_handover_items`、`env_installs`。PG `select *` 比 SQLite 多一列，查询不得依赖精确列集合；重建迁移不能复制它。
- **`generated`**：SQLite 支持 STORED/VIRTUAL；PostgreSQL 只支持 STORED（VIRTUAL 会报错）。
- **索引**：`columns` 是列名（自动加引号），`expressions` 是 raw SQL（`ifnull(...)` / `coalesce(...)` / `seq desc`）；`where` 可双方言；`method: 'gin'` 仅 PG；方言对象里空串表示该方言跳过该字段。带 `scope` 的表索引自动加租户前缀。
- **必须 raw**：
  - FTS5 虚表：`messages_fts` / `profile_fts`（main）、`memory_fts` / `wiki_fts`（memory）、项目 wiki `wiki_fts`；
  - `messages` 触发器（SQLite / PostgreSQL 各一段）；
  - `memory_search → memory_items` 的复合 FK：scope 表不能被声明式 FK 引用（scope + FK 尚未支持），用 PostgreSQL `ALTER TABLE … ADD FOREIGN KEY` raw 补齐；
  - 运行时创建的向量结构：SQLite `memory_vec`（`vec0`，维度运行时决定）、PostgreSQL `memory_vectors_<dim>` + HNSW（维度运行时决定）；
  - 扩展（vector / pg_trgm）由测试库预装，迁移不创建。
- **team 不用这些能力**：`TEAM_SCHEMA` 没有 scope、`names`、`dialects`、`sqlType`、
  `rowidAlias`、生成列或 raw；22 张表全部双方言同构。所有 id 是 repo 生成的
  `TEXT` ULID，单例行用 `INTEGER PRIMARY KEY CHECK (id = 1)`，时间/计数/标志的
  逻辑类型按 PG 基线反推（见 `apps/team-server/schema/README.md`）。

## 8. 失败处理

| 现象 | 处理 |
| --- | --- |
| `schema:generate:check` 报内容漂移 | 跑 `pnpm schema:generate` 重新生成并提交；不要手改生成文件 |
| 报孤儿生成文件 | 恢复对应 spec / 重新生成；确认不再需要时手动删除该生成文件并说明 |
| 报版本跳号 / 冲突 | 改成当前最大版本 + 1；同一 store/dialect 一版一 spec；一次提交多个连续 spec 时版本必须连续 |
| 报文件名数字与 `versions.sqlite` 不一致 | 文件名 `NNNN` 是 SQLite 版本；按实际 SQLite 版本重命名文件并保持 `spec.name` 同步 |
| 报历史文件无 `@generated` 头 | 说明 spec 版本撞上历史迁移：改版本，历史不可改 |
| `schema:frozen` 哈希不一致 | **不要** `--update` 掩盖；用 `git diff` 查历史文件是否被改，恢复原文 |
| `schema:frozen` 报跨清单冲突 | 同一 `area/dialect/store` 只能有一个定义；删掉重复或让两个清单内容一致 |
| `--update` 报只接受一个 manifest | 明确要更新公开清单还是私有清单，一次只传一个 |
| parity 报 `table only in model` | 模型加了表但没写 spec（或 spec 未生成）；补 spec 并 generate |
| parity 报 `missing from model` | 基线有、模型缺；补模型（或说明该对象是内部表并加入忽略，当前只有 PG `schema_migrations`） |
| PG `SKIP` | 公开 checkout 正常；需要真库时挂载私有 clone 并用 `KEPCUP_TEST_PG_DSN` |
| `SKIP team`（generate/parity） | 公开 checkout 正常（没有 `apps/team-server/server/package.json`）；team 相关工作在私有 clone 里跑 |
| `--require-pg` 失败 | 检查私有 clone 与 DSN（默认 `postgres://kepcup:kepcup@127.0.0.1:55432/kepcup_test`）；`--team` 还需私有 clone 挂载 |

## 9. 已知限制

- 公开 CI 只跑 SQLite parity；PostgreSQL adapter 在闭源仓，公开 checkout 自动跳过。PG parity 需在挂载私有 clone 且 PostgreSQL 可达的环境（本地真库）执行；`--require-pg` 在不可达时强制失败。
- team schema、team 生成/冻结/parity 全部在私有仓（`apps/team-server/schema/` 与
  `apps/team-server/migrations-src/`）；公开仓只保留 `scripts/lib/targets.mjs` 的路径扩展点、
  `--team` / `--src` 接线与“目录不存在则跳过”的规则。公开 CI 不跑 team parity。
- `migrations-src` 已有第一条真实 spec：`core/runs/0019_background.ts`（SQLite runs 19 / PG runs 3，D153）；历史版本仍由 frozen manifest 保护。main / memory 的首个真实迁移仍从 SQLite 0091 / 0007、PG 0003 / 0004 起，team 从 SQLite 0016 / PG 0003 起；runs 的下一条是 SQLite 0020 / PG 4。
- team 的结构取证在私有仓测试 `apps/team-server/server/test/schema-model.test.ts`
  （SQLite 回放 0001..0015 + 模型 DDL 双 introspect；PG 0001..0002 同法；0 差异）。
- `memory_search` 的 FK 是唯一的 raw 降级点（scope + FK 未支持）；未来扩展 emitter 后可收回。
- 一次性 bootstrap 抽取脚本（`packages/schema/scripts/bootstrap/extract-core-model.mjs`）只做候选模型，不参与 CI，也不能覆盖 `model.ts`。
- `rebuildTable` 的 rowidAlias 不参与复制；SQLite 需要保留旧 rowid 时只能 raw。
- `describeExpected(..., 'postgres')` 只是结构描述；PG parity 必须走“回放模型 DDL + 双方 introspect”，因为 PG 会重写表达式。
