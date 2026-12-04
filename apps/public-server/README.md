# apps/public-server — 闭源组件（KepCup Public Server）

本目录承载 KepCup 的**闭源商业组件**：公共服务端与管理台。开源仓（本仓）只保留
这一个说明文档；真实代码在私有仓 [jooler/kepcup-public-server](https://github.com/jooler/kepcup-public-server)
中，本地以**嵌套仓**形式挂载在本路径下。

## 这是什么

公共服务端是「Go 单二进制 + Node Core Worker」：

- **Go 单二进制**（`go-server/cmd/kepcup-public-server`）：HTTP/WS 网关、方法策略、
  PostgreSQL 存储、安装向导与运维 CLI，`go:embed` 内嵌成员端 web、管理台与
  PostgreSQL 迁移；
- **Node Core Worker**（`server/dist/worker-entry.js`）：在独立 Node 进程里运行
  开源 `@kepcup/core` 引擎与团队层（成员账号、认证、方法策略、可见性、项目决议、
  用量分摊）；Go 网关通过本地 socket / 命名管道与它通信。

| 私有仓子目录 | 内容 | 宿主 workspace 包名 |
|---|---|---|
| `go-server/` | Go 公共服务端：网关 / PostgreSQL store / 安装向导 / CLI / 内嵌静态资源与迁移 | —（独立 Go module `github.com/kepcup/public-server`） |
| `server/` | Core Worker（`@kepcup/public-server`）：嵌入 `@kepcup/core`，不再提供 HTTP server；产物只保留 `dist/worker-entry.js`、`dist/worker/**`、`dist/team/usage.js`、`dist/policy/tool-policy.js` | `apps/public-server/server` |
| `console/` | 独立管理台前端（`@kepcup/public-console`）：Astryx + React，构建产物由 Go 二进制内嵌并在 `/console/` 同源托管 | `apps/public-server/console` |
| `docs/design/62-public-server/` | 公共服务端设计文档（62 号系列，内部） | — |
| `todo/public-server/` | 执行方案与任务记录（T0–T11，内部） | — |

**为什么闭源**：团队层是 KepCup 的商业化边界（自托管多成员、按席位授权）；开源的
是客户端（desktop）与共享契约（`packages/shared/src/team/`），以及
`packages/core` 中默认休眠的「主体缝」。设计决策见开源仓
[docs/design/63-closed-source-team-server.md](../../docs/design/63-closed-source-team-server.md)。

## 本地开发（有私有仓访问权限的协作者）

```bash
# 1. clone 开源宿主仓（jooler/kepcup）后，把私有仓嵌套 clone 到挂载根：
gh repo clone jooler/kepcup-public-server apps/public-server

# 2. 在宿主仓根执行（依赖安装/测试/构建都在宿主根；apps/public-server 里
#    只跑开发编排，不做安装）：
pnpm install
pnpm --filter @kepcup/public-server test    # Core Worker 单测
pnpm --filter @kepcup/public-console build  # 管理台构建 → console/dist/
pnpm test                                  # 根 vitest 会自动注册 team 项目

# 3. 起 PostgreSQL（Go 服务器必需；镜像自带 pgvector / pg_trgm）：
docker compose -f go-server/deploy/docker-compose.pg.yml up -d
export KEPCUP_PUBLIC_PG_DSN='postgres://kepcup:kepcup_dev_password@127.0.0.1:5432/kepcup_public?sslmode=disable'

# 4. 开发模式（在 apps/public-server 内）：同时起 [go]（go run，8643）、
#    [console]（vite HMR，localhost:5173/console/，/api 代理到 8643）与
#    [web]（渲染层 web 客户端 vite HMR，localhost:5274/，/api 与 /rpc 代理到
#    8643；需宿主仓 apps/desktop 在位——独立 checkout 自动跳过）。
#    未设置 KEPCUP_PUBLIC_PG_DSN 时脚本直接提示并退出。
cd apps/public-server && pnpm dev
```

Go 服务首次启动只提供安装向导：访问根路径或任何成员页都会跳转到 `/init`
（`/console/` 同样进入向导），依次完成
**协议 → 服务设置 → 数据目录 → 超级管理员 → 完成**。`install_state.stage = done`
之后才会启动 Core Worker 并创建 `core/` / `workdirs/` / `members/`。

产出可部署产物（回到宿主仓根执行；产物在 `apps/public-server/deploy-out/` 与
`apps/public-server/release/*.tar.gz`）：

```bash
pnpm build --public-server --target linux-arm64
```

产物是 Go 单二进制 + Worker 依赖闭包：

```
kepcup-public-server        Go 二进制（内嵌 web / 管理台 / PostgreSQL 迁移）
server/dist/              worker-entry.js、worker/**、team/usage.js、policy/tool-policy.js
server/node_modules/      Core Worker 生产依赖（pnpm deploy --prod --legacy）
server/package.json       ESM 标记
README.md / DEPLOY.md / .build-platform
```

- 没有 `migrations/`、`web/`、`console/` 目录：迁移与静态资源已经编进 Go 二进制。
- Go 二进制在宿主交叉编译（`CGO_ENABLED=0`）；Linux 产物的 Worker
  `node_modules` 与平台绑定，在 macOS 上会进 Docker 跑 `pnpm install` +
  `pnpm deploy`，然后由宿主组装。**不要在宿主执行 `pnpm install` 来产出 Linux
  依赖**，也不要在 `apps/public-server/` 里安装。
- 目标机需要 Node.js ≥ 22.19（启动 Core Worker）与 PostgreSQL 16+
  （`pgvector` / `pg_trgm`）。手工部署步骤见产物内 `DEPLOY.md`；镜像样例见
  [`server/deploy/Dockerfile`](server/deploy/Dockerfile)（消费 `deploy-out/`）。

- 闭源改动：在 `apps/public-server/` 内提交并 `git push`（remote 指向私有仓 `main`）。
- 开源改动：在宿主仓根提交推送。
- 根 `README.md` 同时被宿主仓与本仓跟踪（双用途：公开说明 + 内部指引），改动需在
  两边各提交一次。
- **勿对宿主仓跑 `git clean -x`**：会把整个嵌套私有仓（含 `.git`）删掉。
- CI / lockfile：公开 checkout 中本目录没有 `package.json`，根 vitest 项目按
  存在性条件注册自动跳过，`scripts/prune-lockfile-importers.mjs` 在 CI install
  前剪除本目录相关的 lockfile importer；本地开发时两者自动恢复，行为不变。
