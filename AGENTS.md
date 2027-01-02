# KepCup 编程 Agent 约定

开发流程与规范见 [docs/dev/README.md](docs/dev/README.md)；测试细则见 [docs/dev/05-testing.md](docs/dev/05-testing.md#开发中如何跑测试)。

## 执行型插件（D125）

- 给插件加 `runtime` 段或编写携带代码的插件时，开发约定见 [packages/plugin-sdk/README.md](packages/plugin-sdk/README.md)（SDK / esbuild 单文件打包 / `host` 命名空间 / 实例字段与凭据注入 / 静态扫描约束）；设计与现状见 [docs/design/61-plugin-runtime-platform.md](docs/design/61-plugin-runtime-platform.md)。

## 新建插件

- 从零新建插件先读 [plugins/HOW-TO-CREATE-A-PLUGIN.md](plugins/HOW-TO-CREATE-A-PLUGIN.md)（形态选择 / 最小骨架 / 清单 schema 与各贡献契约 / 凭据注入 masked+env / 校验试装 / 上架门槛，以 `plugins/skill-mineru-api` 为全流程实例；规范性细节已全部并入该文），开发目录与发布流程见 [plugins/README.md](plugins/README.md)。

## 测试：先定向、后全量

- 迭代中只跑与改动相关的测试：`node scripts/run-tests.mjs run <测试文件或目录>`（可加 `-t "用例名"`），或单包 `pnpm --filter @kepcup/<包> test`；类型检查同理用 `pnpm --filter @kepcup/<包> typecheck`。
- 全量 `pnpm test` 只在三种情况跑：阶段收口或最终交付前跑**一次**；改了跨包公共部分（shared 契约、testkit、迁移、vitest 配置）；用户明确要求。发版任务按 [docs/dev/06-release.md](docs/dev/06-release.md) 首节约定执行，不跑本地全量、最多跑 lint。
- 不做连续多轮全量；偶发失败只单跑该文件复核。改动前不重跑全量建基线，引用已记录的基线。
- PROGRESS.md 里「连续 N 轮全绿」是历史取证记录，不是要照做的流程。

## 设置：只走设置目录

- 任何需要用户配置的新能力，先在 `packages/shared/src/settings-catalog/items.ts`（或拆分后的 `items/`）登记目录条目。设置目录是唯一事实来源：Bot 工具、设置卡、设置页、测试都从它读，不要另建设置清单。
- 新增条目按层补齐：目录条目（id / fields / write / card / deepLink / store）→ core 适配器（`packages/core/src/settings/contributions/` 加贡献或并入现有组；实现在 `adapters.ts`）→ 渲染层卡片（`apps/desktop/src/renderer/src/lib/features/settings-card/cards/index.ts` 加一条 + `SettingCardEmbed.svelte` 加分支）→ 设置页 `data-settings-anchor`。漏适配器会让 `settings-adapters-coverage.test.ts` 失败；确实不需要适配器的条目只能在 `contributions/index.ts` 的 `EXPLICIT_ADAPTER_FALLBACK` 里登记并写明理由，没有静默兜底（漏登记读 `unknown`）。
- 简单全局标量设置优先用 `store: { kind: 'settings', generic: true }` + `card: 'field-editor'`（字段用 `path` 指到 settings 顶层键）：不改 core、不改卡片，Bot 即可搜读写、`FieldEditorCard` 自动出卡；设置页入口用一行 `SettingsCatalogFields itemIds={[...]}`（锚点由页面静态写）。复杂设置才写专用适配器和卡片。
- `direct` 只能加进 `DIRECT_ITEM_IDS`，新条目默认 `maxMode` 不得为 `direct`。敏感字段（secret / oauth / account）只能由用户在卡片里填，永不出现在 `settings_change.values` 或 Bot 可读快照里。
- 改设置相关代码后至少跑定向测试：`node scripts/run-tests.mjs run packages/shared/test/unit/settings-catalog.test.ts packages/core/test/unit/settings-item-writes.test.ts packages/core/test/unit/settings-adapters-coverage.test.ts apps/desktop/src/renderer/src/lib/features/settings-card/card-components.test.ts`；涉及 shared 契约先 `pnpm --filter @kepcup/shared build`。
- 设计细节以 `docs/design/38-conversational-settings.md` 和 `todo/settings-catalog-registry.md` 为准。

## 数据库：SQLite / PostgreSQL 双支持（Plan A）

- core 同时支持 SQLite（桌面 / 个人版）与 PostgreSQL（团队服务端），团队端两种都支持。完整工作流与规则以 [docs/dev/08-schema.md](docs/dev/08-schema.md) 为准；本节只列后续 Agent 必须遵守的硬约束。
- PostgreSQL 适配器与 team schema 是闭源组件：`apps/team-server/postgres-adapter/`、`apps/team-server/schema/`、`apps/team-server/migrations-src/`。公开 checkout 没有这些目录时，生成 / parity 自动跳过（打印 `SKIP` / `skip`）并 exit 0，不是错误。
- **唯一事实来源**：core 逻辑 schema 只在 `packages/core/schema/model.ts`（`CORE_SCHEMA`：main / runs / memory / wiki）；team 只在 `apps/team-server/schema/model.ts`（`TEAM_SCHEMA`）。`packages/schema/src/**` 是模型校验与双方言 DDL emitter（零运行时依赖），`packages/schema/scripts/lib/targets.mjs` 是唯一输出路径表。
- 模型只描述“单租户视角”：SQLite 每租户一个文件；PostgreSQL 共享表由 `scope` 合成租户列。
- **迁移目录（不要手改）**：`packages/core/migrations/**`（core SQLite）、`apps/team-server/postgres-adapter/migrations/**`（core PG）、`apps/team-server/server/migrations/team` 与 `team-pg`（team）。由 spec 生成的 SQL 带 `@generated` 头；已有历史文件是冻结的手写迁移（没有 `@generated`），同样不可修改。
- **历史迁移冻结，永远不改**：公开清单 `packages/core/schema/frozen-migrations.json`（core SQLite，114 个 sha256）；私有清单 `apps/team-server/schema/frozen-migrations.json`（core PG + team，闭源挂载时存在）。`pnpm schema:frozen` 校验；哈希不一致时用 `git diff` 查历史文件并恢复原文，**绝不用 `--update` 掩盖**（`--update` 只在用户明确要求冻结新文件时用）。
- **最小改表流程（必须按序）**：
  1. 改模型：core 改 `packages/core/schema/model.ts`；team 改 `apps/team-server/schema/model.ts`。
  2. 写不可变 spec：`migrations-src/core/<store>/<NNNN>_<name>.ts`；team 在 `apps/team-server/migrations-src/team/team/`。只允许 `import type`；`createTable` / `rebuildTable` 内联完整 `TableDef`；版本 = 该 store 当前最大 + 1（文件名数字 = SQLite 版本），PG 版本独立编号。
  3. 生成：`pnpm schema:generate`，team 用 `pnpm schema:generate:team`；校验同步用 `pnpm schema:generate:check` / `pnpm schema:generate:team --check`（不写盘、逐字节比较）。
  4. parity：`pnpm schema:parity`（core；私有 clone + 真库可用时自动含 PG）；team / 强约束用 `pnpm schema:parity --require-pg --team`。新增表只改模型不写 spec 会报 `table only in model`——预期保护。
  5. 分仓提交：模型 + spec + 公开生成的 SQLite SQL 在仓库根提交；PG / team 的生成 SQL 与私有清单只在 `apps/team-server` 内提交；混合改动分别提交。
- spec 格式、FK-off 指令与目录约定的细节见 [migrations-src/README.md](migrations-src/README.md) 与 `apps/team-server/migrations-src/README.md`。
- **类型规则（错标会 32 位溢出或语义丢失）**：UTC 毫秒时间戳必须 `timestampMs`（PG `BIGINT`）；`int` 是 PG `INTEGER`（32 位：端口、版本号、坐标、dimensions）；计数 / 字节 / rowid 用 `bigint`；0/1 标志用 `bool01`；JSON 文本用 `json`。绝不能让时间戳落 `int`。
- **特殊构造**：`scope`（PG 租户列）、`names`（每方言表名）、`dialects`（单方言表）、`sqlType`（`TSVECTOR` 等）、`rowidAlias`、`generated` 的语义与限制，以及 FTS5 / 触发器 / 运行时向量表必须 raw 的边界，见 08 文档 §6–§7。
- team 模型双方言同构：不用 `scope` / `names` / `dialects` / `sqlType` / `rowidAlias` / `raw`（见 08 文档 §7）。
- **CI 边界**：公开 CI 只跑 `schema:typecheck`、`schema:generate:check`、`schema:parity`；PostgreSQL 不可达时 `SKIP postgres` 且 exit 0。PG parity 在私有 clone / 本地真库用 `--require-pg`（team 加 `--team`）取证；公开 CI 不跑 team。
- 类型检查：`pnpm schema:typecheck`（`migrations-src` + schema 脚本）。
- **失败处理**：生成物漂移 → 重新 generate 并提交；frozen 哈希不一致 → 查 `git diff`；parity 报 `missing from model` → 补模型（`schema_migrations` 等内部表已忽略）；完整失败表见 08 文档 §8。
- **禁止**：
  - 修改历史迁移文件（含在冻结区间内新建“历史”文件）。
  - 手改任何带 `@generated` 头的文件。
  - 绕过模型直接改 PostgreSQL 迁移或生成 SQL。
  - 把私有仓的表名 / 列名 / SQL / 哈希复制或引用进公开仓文件（公开仓只保留挂载路径与通用逻辑）。
  - 让公开 CI 依赖私有目录。
- **安全不变**：Key / 密码 / token 只进 keystore，绝不进数据库 / 日志 / 审计 / 响应。

## 闭源目录：apps/team-server（嵌套私有仓）

- `apps/team-server/` 是闭源仓 [jooler/kepcup-team-server](https://github.com/jooler/kepcup-team-server) 的嵌套 clone（挂载根）：`server/` = `@kepcup/team-server`、`console/` = `@kepcup/team-console`，**Node 版团队服务器，面向小团队 / 内网**。`docs/`、`todo/` 为内部文档。`.gitignore` 整目录忽略 `apps/team-server/`；`README.md`（闭源说明）是私有仓 clone 之前就已提交的**已跟踪文件**——gitignore 不影响已跟踪文件，所以它是公开仓在该路径保留的唯一文件，也不会被当成 gitlink。
- PostgreSQL 适配器在 `apps/team-server/postgres-adapter/`；改表 / 生成 / parity 流程见上一节「数据库：SQLite / PostgreSQL 双支持（Plan A）」。
- 该仓的闭源改动在目录内 git 提交/推送（remote 指向私有仓 `main`）；开源改动在仓库根提交。混合改动分别提交，**不要把私有仓内容复制或引用进公开仓文件**（私有仓里的 `apps/team-server/...` 路径在公开 checkout 不存在）。
- 子包都在宿主 workspace（`pnpm-workspace.yaml` 显式登记 `apps/team-server` 的 `server|console`，并排除私有仓根）：`pnpm --filter @kepcup/team-server test`、根 vitest、typecheck 照常使用。**pnpm 安装/测试/构建只在仓库根执行**，不要在私有仓目录里做安装（依赖由宿主 workspace 解析）；唯一例外是开发编排 `cd apps/team-server && pnpm dev`（dev.mjs 同时起服务、console vite 与渲染层 web vite，bin 从宿主根探测）。
- 根 vitest 的 `team-server`/`team-console` 项目按 `server/package.json` 存在性条件注册：公开 checkout 自动跳过，私有 clone 就位后自动恢复。公开 CI 在 `pnpm install` 前跑 `scripts/prune-lockfile-importers.mjs` 剪除无 package.json 目录的 lockfile importer。
- 打包：`pnpm build --team-server [...]`（Node 版），委托 `apps/team-server/scripts/pack-server.mjs`。
- **不要对宿主仓跑 `git clean -x`（含 `-fdx`）**：会把嵌套私有仓连同 `.git` 一起删掉（内容可从私有仓重新 clone，但本地未推送提交会丢）。
- 公网服务端已从本仓移除，未来单独立项；设计与流程见 [docs/design/63-closed-source-team-server.md](docs/design/63-closed-source-team-server.md)。
