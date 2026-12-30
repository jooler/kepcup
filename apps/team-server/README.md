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
pnpm --filter @kepcup/team-server test    # 团队端全量（含 license 授权闸门/golden vectors/Key 轮换/席位/CLI/审计测试）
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

## 团队端 License 授权（契约 1.3.0）

团队服务端内置签名 license 校验与授权闸门（详见 [server/README.md](server/README.md) 与
[docs/design/64-license-gate.md](docs/design/64-license-gate.md)）：

- 只认 `<dataDir>/instance.json` / `license.lic` / `license-state.json`（0600）+ `.license.lock` 互斥；
  ECDSA P-256 + SHA-256（DER）、RFC 8785 JCS canonical payload、`lastHash = sha256(compact token)`。
- `POST /api/license`（JSON ≤64 KiB、按 IP 限流默认 10/min 可配）接收门户推送/安装 token；`GET /healthz`
  公开返回 `licensed/serverTime` 等诊断字段；未授权时拒绝业务客户端（`/api/auth/*` 与 `/rpc` 返回 503
  `LICENSE_UNAVAILABLE`，已有成员 WS 30s 内以 `4403 license_unavailable` 关闭），但**不阻断管理面**：管理台
  （`/console`、`/api/console/*` 登录与全部管理能力）、安装向导（`/api/setup/*`）、环回管理 API 与
  `POST /api/console/license/install` 均可用；恢复后立即可用。
- 席位上限：活跃成员数不得超 license `seats`（管理员/Bot/禁用成员不占），管理台/环回/CLI 共用同一
  `AdminActions` 检查，并以 SQLite `BEGIN IMMEDIATE` / PostgreSQL 事务内 advisory lock 原子串行化
  计数+写入（并发/多进程不超限）；超限 409 `SEAT_LIMIT_REACHED` 并写 `license.seat-limit` 审计。
- 锁文件 `.license.lock` 带 owner token 与 ref'd 等待计时器（超时 `LICENSE_LOCK_TIMEOUT` 非零退出 /
  JSON `{ok:false,error}`），release 仅删除自己的锁，死 PID/损坏锁原子 rename tombstone 回收，活锁不抢。
- CLI：`license status|install|verify|instance-id [--json]`；`install` 原子落盘（运行中服务热加载无需重启，
  失败非零退出不写盘）；`verify` 只验签不写盘；`instance-id` 生成/打印部署 ID。
- 管理台新增「授权」页（`console/src/pages/LicensePage.tsx`）展示状态/企业/席位/到期/宽限/serial/机器码（部署 ID，可复制）/
  来源/警告；已登录管理员始终可上传/粘贴 license 完成安装（`POST /api/console/license/install`，校验通过后热生效无需重启），
  CLI `license install` 保留兜底。
- 公钥内置在 `server/src/license/keys.ts` 的 `PRODUCTION_LICENSE_KEYS`（当前为 Vault Transit 签名密钥
  `kepcup-license` 对应的 `kid=lic-2026-01`，闸门 fail-closed 生效：未安装有效 license 的部署业务客户端 API 返回 503，
  `/healthz` 的 `licenseEnforced=true`；测试 fixture 密钥仅存在于 `server/test/` 并显式注入）。轮换：先升级团队端支持新
  kid → 启用新 kid 签发并保留旧 kid 验签（单签名，不支持双签）→ 旧 token 退役后移除/revoked 旧 key。
- 共享 golden vectors 镜像在 `server/test/fixtures/license-vectors.json`（21 用例，digest
  `3c6db49e51d02a3a13f1eaa68adc64732d2a7c4e51c1f2fd36bd3fe05beee1db`），测试经真实 HTTP 逐例校验。
- 测试：`node scripts/run-tests.mjs run apps/team-server/server/test/license-*.test.ts`；PG 用例需设置
  `KEPCUP_TEST_PG_DSN`（如临时 PostgreSQL 18），否则自动 skip。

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
