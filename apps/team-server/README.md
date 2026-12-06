# apps/team-server — 闭源组件（KepCup 团队服务器）

本目录承载 KepCup 的**闭源商业组件**：团队服务器与管理台。开源仓（本仓）只保留
这一个说明文档；真实代码在私有仓 [jooler/kepcup-team-server](https://github.com/jooler/kepcup-team-server)
中，本地以**嵌套仓**形式挂载在本路径下。

## 这是什么

| 私有仓子目录                  | 内容                                                                                                                               | 宿主 workspace 包名                 |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------- |
| `server/`                     | 团队服务器（`@kepcup/team-server`）：嵌入开源 `@kepcup/core` 引擎 + 团队层（成员账号、认证、方法策略、可见性、项目决议、用量分摊） | `apps/team-server/server`           |
| `console/`                    | 独立管理台前端（`@kepcup/team-console`）：Astryx + React，由 server 在 `/console/` 同源托管                                        | `apps/team-server/console`          |
| `postgres-adapter/`           | 私有 PostgreSQL 适配器（`@kepcup/postgres-adapter`）：core 的 PG provider、三套 schema 迁移、FTS 与 pgvector                       | `apps/team-server/postgres-adapter` |
| `docs/design/62-team-server/` | 团队服务器设计文档（62 号系列，内部）                                                                                              | —                                   |
| `todo/team-server/`           | 执行方案与任务记录（T0–T11，内部）                                                                                                 | —                                   |

**为什么闭源**：团队层是 KepCup 的商业化边界（自托管多成员、按席位授权）；开源的
是客户端（desktop）与共享契约（`packages/shared/src/team/`），以及
`packages/core` 中默认休眠的「主体缝」。设计决策见开源仓
[docs/design/63-closed-source-team-server.md](../../docs/design/63-closed-source-team-server.md)。

## 本地开发（有私有仓访问权限的协作者）

> **命令根目录**：`pnpm install`、`pnpm --filter ... test/build`、`pnpm build --team-server`、根 `pnpm test` 都在**宿主仓根**（`apps/team-server/` 的上一级）执行；只有开发编排 `pnpm dev` 在 `apps/team-server/` 内执行。私有仓目录里**不要**单独 `pnpm install`。

```bash
# 1. clone 开源宿主仓（jooler/kepcup）后，把私有仓嵌套 clone 到挂载根：
gh repo clone jooler/kepcup-team-server apps/team-server

# 2. 在宿主仓根执行（依赖安装/测试/构建都在宿主根；apps/team-server 里
#    只跑开发编排，不做安装）：
pnpm install
pnpm --filter @kepcup/team-server test    # 团队端全量（当前 43 文件 / 539 用例）
pnpm --filter @kepcup/team-console build  # 管理台构建 → console/dist/
pnpm test                                  # 根 vitest 会自动注册 team 项目

# 3. 开发模式（在 apps/team-server 内）：同时起 server（node --watch，8643）、
#    console（vite HMR，localhost:5173/console/，/api 代理到 8643）与渲染层
#    web 客户端（vite HMR，localhost:5274/，/api 与 /rpc 代理到 8643；需宿主
#    仓 apps/desktop 在位——独立 checkout 自动跳过）
cd apps/team-server && pnpm dev
```

产出可部署产物（回到宿主仓根执行；产物在 `apps/team-server/deploy-out/` 与
`apps/team-server/release/*.tar.gz`；原生模块与平台绑定，部署 Linux 时显式给
`--target linux-x64|linux-arm64`，macOS 上会走 Docker 构建）：

```bash
pnpm build --team-server --target linux-arm64
```

## 运行构建产物

`pnpm build --team-server` 产出 `apps/team-server/deploy-out/`（自包含：`dist/` + `node_modules/` + `console/` + `web/` + `migrations/`）与 `apps/team-server/release/*.tar.gz`。运行目录是产物根，不是宿主仓根：

```bash
cd apps/team-server/deploy-out
node dist/cli.js run
# 首次启动默认 dataDir=~/.kepcup-team-server、SQLite、system keystore；
# 浏览器/SSH 隧道打开 http://127.0.0.1:8643/init

# 无系统钥匙串 / 容器里用 file keystore：
node dist/cli.js run --data-dir /var/lib/kepcup-team --keystore file \
  --host 0.0.0.0 --port 8643
```

发布包解压后同样是产物根：

```bash
mkdir -p /opt/kepcup-team
tar -xzf apps/team-server/release/kepcup-team-server-*.tar.gz -C /opt/kepcup-team
cd /opt/kepcup-team
node dist/cli.js run --data-dir /var/lib/kepcup-team --keystore file
```

- 产物自带 console/web 静态文件与迁移，`/init` 直接可用，不需要额外 `--console-dir`。
- PG 在向导「数据目录」步骤选择；完成后写配置文件，后续 `node dist/cli.js run` 不带参数即可复现同一实例。
- Docker 见 `server/deploy/Dockerfile` 与 `server/deploy/docker-compose*.yml`，容器内命令为 `kepcup-team-server run`。

- 闭源改动：在 `apps/team-server/` 内提交并 `git push`（remote 指向私有仓 `main`）。
- 开源改动：在宿主仓根提交推送。
- 根 `README.md` 同时被宿主仓与本仓跟踪（双用途：公开说明 + 内部指引），改动需在
  两边各提交一次。
- **勿对宿主仓跑 `git clean -x`**：会把整个嵌套私有仓（含 `.git`）删掉。
- CI / lockfile：公开 checkout 中本目录没有 `package.json`，根 vitest 项目按
  存在性条件注册自动跳过，`scripts/prune-lockfile-importers.mjs` 在 CI install
  前剪除本目录相关的 lockfile importer；本地开发时两者自动恢复，行为不变。
