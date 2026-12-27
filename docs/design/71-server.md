# 71 KepCup Server（C 端公共平台）

> 状态：**阶段 1 · 步骤 A 已实施（2026-12-27，分支 v0.6.32）**；步骤 B/C/D 待开始。
> 定位：面向 C 端用户的公共平台（账号 + 真人 IM + 生态协作），Go + PostgreSQL + Centrifugo。
> **私有仓库、不开源**：代码与部署工件在私有嵌套仓 `apps/server/`（远端 `jooler/kepcup-server`，必须保持 private），
> 公开仓只保留占位 README 与客户端可见契约。

## 1. 概念与边界

| 名称 | 定位 | 代码位置 |
| --- | --- | --- |
| **cloud**（KepCup 云） | B 端商业化云产品（盈利来源）：云 API、Console 运维工作台、Portal 企业用户管理界面、Worker | 私有嵌套仓 `apps/cloud/` |
| **server**（KepCup Server，本设计） | C 端公共平台：单一公共实例，有账号与通讯能力，但**不承担** team-server 的团队 / 成员 / Bot 委派实例能力 | 私有嵌套仓 `apps/server/` |
| **team-server** | 企业自托管团队服务器（内嵌 core 引擎 + 成员 / 可见性 / 委派） | 私有嵌套仓 `apps/team-server/` |
| **本地客户端** | 桌面 / 移动端 KepCup 实例 | 本仓 `apps/desktop`、`apps/mobile`、`packages/core` |

- **账号自成体系**：server 用户资料由用户本人在 server 上独立设置，**不**与本地实例、team-server、cloud 合并、
  绑定或同步；彼此互不可发现、互不通信。
- **C 端免费引流 B 端**：C 端不收费，留人靠生态（多真人 + 多端 Bot 协作，阶段 3）；B 端 cloud 是核心盈利来源。
- **私有红线**：server 为闭源私有仓库——不加任何开源 LICENSE、不抄用公开仓的开源代码头、不向公开位置推送代码；
  公开仓 `packages/shared/src/server/` 只放客户端可见的契约（OpenAPI 声明 / 生成类型 / 瘦 fetch 客户端），
  不带服务端实现细节、密钥或内网信息。

## 2. 分期

| 阶段 | 内容 |
| --- | --- |
| **1 · 账号中心** | 6 种登录（短信验证码、微信扫码、GitHub、Microsoft、Google、Apple）、设备 / 会话、refresh 轮换、管理员与风控。步骤 A 仓骨架与契约 / 步骤 B 短信登录主链路 / 步骤 C 第三方登录 / 步骤 D 管理员与风控 + Centrifugo connect token |
| **2 · 真人 IM** | 1:1、群聊、PG 持久化 + 每账号单调游标、Centrifugo 实时投递、多端同步、离线推送（APNs）、文本审核、举报 |
| **3 · 生态协作** | 公开数字员工目录 + 多真人 + 多端 Bot 协作（需单独出方案） |
| **4 · 增值与同步（按需）** | 配置同步、数据同步、配额计量与商业化探索 |

## 3. 阶段 1 技术方案

- **独立私有嵌套仓** `apps/server/`（`jooler/kepcup-server`），Go module `github.com/jooler/kepcup-server`；
  不进宿主仓 pnpm workspace / 根 vitest / 根 CI（宿主仓 `.gitignore` 忽略 `apps/server/*`，仅跟踪占位 README）。
- 技术栈：Go 1.27 + chi/v5 + pgx/v5 + sqlc（查询骨架）+ 自研约 200 行 embed 迁移器；
  Centrifugo 为独立进程（阶段 1 只定死接口与频道命名，阶段 2 接真实 IM）。
- 契约**先行为权威源**：`packages/shared/src/server/openapi.yaml`（OpenAPI 3.1.0）
  → `openapi-typescript` 生成 TS 类型 + 手写瘦 fetch 客户端（`packages/shared/src/server/client.ts`）；
  Go 侧用 `oapi-codegen`（chi-server + strict-server）生成 `internal/httpapi/openapi.gen.go`，通过 Go 1.24+ `tool` 指令固定版本。
- 目录结构（`apps/server`）：`cmd/server`（serve / migrate / admin / jobs purges / version）、
  `internal/{config,httpapi,migrations,account,auth,sms,realtime,admin,storage,store}`、
  `migrations/`、`db/queries/`、`api/`、`deploy/`、`scripts/sync-openapi.sh`、自带 `.github/workflows/ci.yml`。

### 3.1 令牌模型

- **access token**：15 分钟 EdDSA（Ed25519）JWT；claim 带 `sv`（用户 `security_version` 全局吊销版本，
  管理员强制下线 / 冻结时 +1，旧 access token 立即失效）；公钥经 `/.well-known/jwks.json` 发布，支持 `kid` 轮换。
- **refresh token**：不透明随机串，服务端只存 SHA-256；**30 天滑动**有效期，**会话绝对上限 90 天**；
  每次刷新旋转（`used_at` / `replaced_by_id`），已用 token 再次提交视为重放 → **吊销整个会话家族**。
- 第三方登录回调后签发**一次性 exchange code**（60 秒、用后即焚，只存哈希），由 `/api/v1/auth/exchange` 换令牌对。
- 管理端 access token 使用独立签发主体（`AdminBearerAuth`），与用户令牌互不通用。

### 3.2 库表（迁移 0001 / 0002）

- **0001 `accounts`**：`users`（display_name / avatar_url / bio / locale / status / `security_version`）、
  `identities`（`provider` ∈ phone/wechat/github/microsoft/google/apple + `provider_subject` 唯一，另有 union_id / email / phone / profile）、
  `devices`（platform / device_name / push_token / last_seen_at / revoked_at）、
  `sessions`（会话家族：`family_id` 唯一、status、`expires_at` 绝对上限、revoked_at / reason）、
  `refresh_tokens`（session_id / family_id / `token_hash` 唯一 / parent / replaced_by / used_at / revoked_* / expires_at）。
- **0002 `auth_flows`**：`auth_flows`（provider / intent login|link / `state` 唯一 / PKCE `code_challenge` / redirect_uri /
  client_type / status / expires_at）、`auth_codes`（flow_id / user_id / `code_hash` 唯一 / consumed_at）、
  `otp_codes`（phone / purpose / `code_hash` / `request_id` 唯一 / attempts + max_attempts / expires_at）、
  `audit_log`（actor_type / actor_id / action / target / metadata / created_at）。
- 管理端账号（独立体系）在步骤 D 以 `0003` 迁移补入。

### 3.3 登录方式

| 方式 | 要点 |
| --- | --- |
| 短信验证码 | 图形验证码按风控触发 + 手机号 / IP 双重限流；同号码重发间隔 60 秒；验证码只存哈希、限次（默认 5 次）。开发环境走 `log` 通道不真发 |
| 微信扫码 | openid + unionid 身份（`provider_union_id` 唯一索引） |
| GitHub / Microsoft | OAuth2 标准授权码流程 |
| Google | 国区不可用：`GET /auth/oauth/providers?region=CN` 返回 `enabled=false`，客户端按 region 隐藏 |
| Apple | 处理隐藏邮箱（private relay）；接受 Apple token revoke 回调时吊销关联会话 |

- 桌面端 OAuth 统一 **PKCE（S256）+ loopback / 自定义 scheme**；`POST /auth/oauth/{provider}/callback` 同时服务桌面与 Web SPA。
- 所有客户端（桌面 / Web / 移动）走同一套 `start → callback → exchange` 流程，服务端不接受载荷里的主体字段。

### 3.4 契约与生成链路

- 权威源：`packages/shared/src/server/openapi.yaml`（21 paths / 23 operations，覆盖 health、JWKS、登录与令牌、
  me / identities / devices / sessions、realtime token、admin 用户管理）。
- TS：`pnpm --filter @kepcup/shared generate:openapi` 生成 `src/server/generated/openapi.ts`；
  `check:openapi`（结构校验：OpenAPI 版本、operationId 唯一、路径参数声明、本地 $ref 可解析）、
  `check:generated`（生成物最新）、`check:server-spec`（`apps/server/api/openapi.yaml` 与权威源逐字节一致，公开仓无嵌套仓时跳过）。
  宿主仓根脚本 `pnpm server:contracts:check` 串起三项。
- Go：`apps/server/scripts/sync-openapi.sh` 同步副本并 `go tool oapi-codegen -config api/oapi-codegen.yaml api/openapi.yaml`
  重新生成 strict-server 绑定；`--check` 校验副本与生成物最新（CI 同样校验）。

## 4. 安全与合规（上线前必须完成）

- 手机号实名、文本审核、举报（UGC）、隐私政策、ICP 备案与公安备案；
  面向国内公众提供即时通讯还可能需要额外的安全评估 / 内容审核要求，上线前逐项确认。
- 审计日志不保存消息正文与令牌明文；密钥只经部署环境注入（`KEPCUP_SERVER_JWT_PRIVATE_KEY_PATH` 等），不入库不入仓。
- 生产环境启动校验：必须配置数据库、https 公网地址、JWT 私钥路径与非 `log` 短信通道。

## 5. 阶段 1 · 步骤 A 交付（2026-12-27）

- `apps/server` 私有仓骨架：`go.mod`（chi/v5、pgx/v5、oapi-codegen/runtime，`tool` 固定 oapi-codegen v2.9.0）、
  配置加载与校验（`internal/config`）、chi 路由 + strict-server 适配（`/healthz` 实测，其余契约端点返回 501 JSON）、
  日志 / request id / panic 恢复 / 超时中间件、embed 迁移器（`schema_migrations` + advisory lock + sha256 checksum）、
  迁移 0001/0002、`sqlc.yaml` + `db/queries/users.sql` 骨架、`deploy/`（Dockerfile / compose / env 样例）、CI、NOTICE（私有声明）。
- 契约包 `packages/shared/src/server/`：`openapi.yaml`、生成类型、`ServerClient` + `ServerApiError` + 类型导出（子路径 `@kepcup/shared/server`）。
- 验证：Go `vet/build/test` 通过；本地 PG 18 上迁移 up → down → up 往返与约束测试通过；`/healthz` 冒烟通过；
  shared typecheck、契约 checked（`check:openapi` / `check:generated` / `check:server-spec`）与 12 例单测通过。
- 待办：sqlc 生成物（需安装 sqlc 二进制）；步骤 B 短信登录主链路；步骤 C 第三方登录；步骤 D 管理端、风控、Centrifugo token。
