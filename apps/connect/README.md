# KepCup Connect（连接服务，私有仓库，不开源）

> 本 README 同时被宿主公开仓（`jooler/kepcup` 的 `apps/connect/README.md` 占位）与本私有仓跟踪，改动需在两边各提交一次。

> **私有，保留所有权利（Proprietary）**：本仓库为 KepCup 闭源组件，不对外分发，不含任何开源许可；
> 远端仓库 `jooler/kepcup-connect` 必须保持 **private**。详见 [NOTICE](NOTICE)。
> 宿主仓（`jooler/kepcup`）`apps/connect/` 只保留占位 README，本目录是嵌套挂载的私有仓。

KepCup **C 端公共平台**（Go + PostgreSQL + Centrifugo）：面向 C 端用户的账号、真人 IM 与
生态协作服务。它类似一个公网的 team-server，但**不承担**团队 / 成员 / Bot 委派实例能力；
账号自成体系，不与本地实例、team-server、cloud 合并或同步，彼此互不可发现、不互通。

设计文档（宿主仓）：`docs/design/71-connect.md`。契约权威源（宿主仓公开包）：
`packages/shared/src/connect/openapi.yaml`，本仓 `api/openapi.yaml` 是它的逐字节副本。

## 阶段

| 阶段            | 内容                                                                                                                                                                 | 状态   |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| 1 · 步骤 A      | 仓骨架 + 契约与生成链路 + 迁移 0001/0002 + CI                                                                                                                        | 已完成 |
| 1 · 步骤 B      | 短信验证码登录主链路（图形验证码、otp、EdDSA JWT/JWKS、refresh 轮换与重放吊销、设备会话、me、审计、IP 限流与可信代理）+ 复审加固（限流/限次并发安全、迁移 0004）     | 已完成 |
| 1 · 步骤 C      | 第三方登录（微信扫码、GitHub、Microsoft、Google、Apple：start / callback / exchange、PKCE、Apple id_token 验签与通知吊销）+ 身份绑定（link / 短信绑定手机号 / 解绑） | 已完成 |
| 1 · 步骤 D      | 管理员独立账号体系（迁移 0006、CLI 令牌、`admin/*` 4 端点、独立限流）+ Centrifugo connect token + `jobs purges`                                                      | 已完成 |
| 1 · Web Console | `web/`：React 19 + Astryx + Vite 控制台（Cloudflare Dash 风格，明暗双主题），覆盖登录 / 身份绑定 / 设备会话 / 实时令牌 / 管理端 / 设置                               | 已完成 |
| 2               | 真人 IM（Centrifugo 实时提示、多端同步、APNs 推送、审核举报、客户端加密 SQLite 缓存与桌面聊天 UI；已按 Round 1 独立审查报告完成修复）                | 已完成 |
| 3               | 生态协作（公开数字员工目录 + 多真人 + 多端 Bot 协作）                                                                                                                | 已取消 |

## 目录结构

```
apps/connect/
  cmd/connect/          入口：serve / migrate / admin / jobs purges / version
  internal/
    config/            环境变量配置（KEPCUP_CONNECT_*）+ 校验（含 TrustedProxies）
    httpapi/           chi 路由 + oapi-codegen strict-server 绑定（openapi.gen.go 为生成物）
                       + 客户端 IP 解析（仅可信代理采信代理头）/ Bearer 鉴权中间件
    migrations/        嵌入式 SQL 迁移器（schema_migrations + advisory lock + sha256 checksum）
    account/           账号域（步骤 B/C 实现）
    auth/              认证域：EdDSA JWT/JWKS、短信登录、OAuth 流程 / 身份绑定、refresh 轮换与重放吊销、设备会话、me
    oauth/             第三方 provider（授权地址 / 授权码交换 / 用户信息归一化 / PKCE / RS256 JWKS 验签 / Apple 通知）
    sms/               短信通道（log）、图形验证码生成器（dev SVG）、发送限流策略
    realtime/          Centrifugo connect token（HS256 签发 / 校验，频道 user:{userId}）
    admin/             管理端：管理员账号（PBKDF2 密码 / 独立签发令牌 / 会话）、用户管理、审计
    purge/             过期数据清理（jobs purges）
    storage/           pgxpool 连接池
    store/             sqlc 生成物（sqlc generate 写入；不要手改）
  migrations/          0001_accounts（users/identities/devices/sessions/refresh_tokens）
                       0002_auth_flows（auth_flows/auth_codes/otp_codes/audit_log）
                       0003_sms_rate_limits（captcha_challenges + 短信风控索引）
                       0004_auth_hardening（captcha attempts/max_attempts、otp send_status、devices 活跃唯一索引）
                       0005_oauth_bind（auth_flows PKCE verifier/nonce、auth_codes is_new_user、otp bind_user_id、auth_rate_limits）
                       0006_admin（admin_users / admin_sessions：管理员独立账号体系）
                       0007_drop_captcha（移除图形验证码：删除 captcha_challenges）
                       0008_im_core（IM 核心：im_conversations / im_conversation_members / im_messages /
                                    im_user_cursors / im_user_events / im_user_restrictions / im_user_usage_daily / im_reports）
                       0009_im_attachments（IM 附件元数据 im_attachments + im_messages.attachment_id 外键）
                       0010_im_moderation（im_moderation_records + im_reports 幂等增量补齐）
                       0011_im_official_settings（im_official_accounts / im_settings）
                       0012_im_push（im_push_jobs 推送 outbox）
                       0013_ops_hardening（audit_log(created_at) 索引）
                       0014_im_blocked_seq（im_messages.seq 约束改为 seq <> 0：blocked 消息用负数独立序号，不消耗会话 seq）
  db/queries/          sqlc 查询（users/identities/devices/sessions/refresh_tokens/otp/captcha/audit/auth_flows/auth_codes/auth_rate_limits/admin/admin_users/purge）
  api/openapi.yaml     契约副本（权威源在宿主仓 packages/shared/src/connect/openapi.yaml）
  api/oapi-codegen.yaml  Go 代码生成配置
  deploy/              Dockerfile / docker-compose.yml / connect.env.example
  scripts/             sync-openapi.sh（同步契约副本 + 重新生成 Go 绑定）
  web/                 Web Console（独立 npm 工程：React 19 + Astryx + Vite，见 web/README.md）
  .github/workflows/   CI（go vet / build / test + 生成物一致性 + web typecheck / test / build）
```

## 本地开发

```bash
cd apps/connect

# 环境变量（KEPCUP_CONNECT_*），样例见 deploy/connect.env.example
# 注意：KEPCUP_CONNECT_ENV 缺省为 production（fail-closed）；本地开发需显式 KEPCUP_CONNECT_ENV=development。
export KEPCUP_CONNECT_ENV=development
export KEPCUP_CONNECT_DATABASE_URL=postgres://localhost:5432/kepcup_connect_dev?sslmode=disable

# 迁移（嵌入式 SQL；up / down / status）
go run ./cmd/connect migrate status
go run ./cmd/connect migrate up
go run ./cmd/connect migrate down --steps 1

# 启动服务（-migrate 可先自动迁移；默认监听 :8080，GET /healthz 探活）
go run ./cmd/connect serve -migrate

# 管理员与令牌（步骤 D；管理员账号独立于用户体系，密码只存 PBKDF2-HMAC-SHA256 哈希）
go run ./cmd/connect admin create root --password-stdin        # 或省略 --password-stdin 自动生成并只打印一次
go run ./cmd/connect admin list
ADMIN_TOKEN="$(printf '%s\n' "$ADMIN_PASSWORD" | go run ./cmd/connect admin login root --password-stdin)"
# admin login 要求配置 KEPCUP_CONNECT_JWT_PRIVATE_KEY_PATH（与 serve 同一把签名密钥）；token 默认 8h 有效
go run ./cmd/connect admin reset-password root | disable root | enable root | revoke-sessions root

# 过期数据清理（可放 cron；保留期下限 24h，按主键分批删除，幂等）
go run ./cmd/connect jobs purges --retention 24h --batch 1000

# Web Console（另开终端；开发服务器 :5173 代理到 :8080，详见 web/README.md）
cd web && npm ci && npm run dev

# 测试（迁移与 httpapi 集成测试需 KEPCUP_CONNECT_TEST_PG_DSN，未设置自动 skip；
# httpapi 集成测试使用独立 schema httpapi_test，不会与迁移测试冲突）
go vet ./... && go build ./... && go test ./...
KEPCUP_CONNECT_TEST_PG_DSN=postgres://localhost:5432/kepcup_connect_test?sslmode=disable go test ./...
```

## 契约与代码生成

- 改契约：先改宿主仓 `packages/shared/src/connect/openapi.yaml`（并跑宿主仓
  `pnpm --filter @kepcup/shared check:openapi && pnpm --filter @kepcup/shared check:generated`），
  再在本仓执行 `scripts/sync-openapi.sh`（同步 `api/openapi.yaml` 并用 `go tool oapi-codegen`
  重新生成 `internal/httpapi/openapi.gen.go`）。
- 校验：`scripts/sync-openapi.sh --check`（副本 / 生成物过期则非零退出）；CI 的 contract job 也会跑。
- `oapi-codegen` 通过 Go 1.24+ 的 `tool` 指令固定在 `go.mod`（`go tool oapi-codegen -version`）。
- `sqlc`：已用 `go install github.com/sqlc-dev/sqlc/cmd/sqlc@v1.30.0`（`GOPROXY=https://goproxy.cn,direct`）安装；
  改 `db/queries/*.sql` 或迁移后执行 `sqlc generate` 重新生成 `internal/store/*.go` 并一并提交。
- 迁移 0003 起 `identities.phone` 仅允许 `provider='phone'` 写入（CHECK 约束），`sessions.family_id` 必须等于 `id`（CHECK 约束）。
- 迁移 0004 起 `devices` 有活跃设备部分唯一索引 `devices_active_identity_key`（`(user_id, platform, device_name,
COALESCE(device_model, '')) WHERE revoked_at IS NULL`），登录设备改为原子 upsert；`otp_codes.send_status` 区分
  `pending/sent/send_failed`（发送失败保留流水，仅 `sent` 的流水可作为有效验证码）；`captcha_challenges` 带
  `attempts/max_attempts`（默认 5，用尽作废）。
- **迁移 0004 对已有数据不幂等**：`CREATE UNIQUE INDEX devices_active_identity_key` 要求库中不存在重复的活跃设备行；
  已有数据的环境若存在同一用户 `(user_id, platform, device_name, COALESCE(device_model, ''))` 且
  `revoked_at IS NULL` 的重复设备，需先吊销 / 合并去重（保留最新一台）再执行迁移，否则建索引会失败。
- **迁移 0005 `oauth_bind`**：`auth_flows` 加 `provider_code_verifier` / `nonce`；`auth_codes` 加 `is_new_user`；
  `otp_codes` 加 `bind_user_id`（`purpose=bind` 验证码只能绑定到发送它的登录账号）；新增 `auth_rate_limits`
  （OAuth start / callback / exchange / Apple revoke 按 IP 限流，过期行由后续 `jobs purges` 清理）。
- **迁移 0006 `admin`（步骤 D）**：`admin_users` / `admin_sessions`（管理员独立账号体系，与 `users` 互不通用）；
  管理员令牌 issuer / audience 追加 `-admin` 后缀（不与用户令牌混用），`admin_sessions.id` 为 claim `sid` 可吊销。
- **管理端（步骤 D）**：`/api/v1/admin/users`（列表：键集游标分页 + `query` 对显示名 / 邮箱 / 手机号模糊匹配 + `status` 过滤；
  `query` / `status` / `cursor` / `limit` 不合法返回 400 `INVALID_REQUEST`，`details.field` 指出字段）、
  `/api/v1/admin/users/{userId}`（GET 详情 / PATCH 状态与备注）、`/api/v1/admin/users/{userId}/revoke-sessions`（吊销全部会话并
  `security_version + 1`，既有 access token 立即失效）。状态改为 `suspended` / `deleted` 会同时吊销全部会话与 refresh token；
  `PATCH` 体至少需一个非 null 字段（`status` 或 `adminNote`，`null` 与省略等价、视为未提供，单传 `null` 返回 400）。
  管理动作以 `actor_type=admin` 写 `audit_log`，HTTP 触发的写操作带请求 IP 与 User-Agent（CLI 触发的 `admin.created` 等无 HTTP 客户端，留空）。
  管理端独立风控：鉴权失败计数按 IP 固定窗口
  （`KEPCUP_CONNECT_ADMIN_AUTH_FAILURE_LIMIT` 默认 20 / `KEPCUP_CONNECT_ADMIN_AUTH_FAILURE_WINDOW` 默认 5m；上限 `<= 0` 视为关闭该层）+ 已认证管理员
  每分钟请求限流（`KEPCUP_CONNECT_ADMIN_API_RATE_LIMIT_PER_MINUTE` 默认 240），超限 429 `ADMIN_RATE_LIMITED`（`Retry-After`）。
  计数为进程内固定窗口（单实例部署；多实例需换共享存储或以入口网关限流兜底）。管理端 token 由 `admin login` 签发（无 HTTP 登录端点，见设计文档 §8.8）。
- **反向代理部署必配 `KEPCUP_CONNECT_TRUSTED_PROXIES`**：默认为空时忽略 `X-Forwarded-For` / `X-Real-IP`（只用 TCP 来源地址）；
  经反代转发时若未配置，所有请求会共用代理 IP——管理端鉴权失败计数按 IP 合并（20 次坏令牌会让该代理后全部管理员 429 五分钟），
  短信 / OAuth 限流与会话 / 审计日志的 IP 也会记成代理地址。直连部署（无前置代理）保持为空即可。
- **Realtime token（步骤 D）**：`POST /api/v1/realtime/token`（强制用户 Bearer）签发 Centrifugo connect token
  （HS256，密钥 `KEPCUP_CONNECT_CENTRIFUGO_TOKEN_SECRET` 与 Centrifugo `token_hmac_secret_key` 共享；claims `sub` / `channels=[user:{userId}]` /
  `exp` / `iat` / `jti`，带有效 `deviceId` 时额外写入 `device_id`；`wsUrl` = `KEPCUP_CONNECT_CENTRIFUGO_WS_URL`，TTL 默认 1h）。
  可选 `deviceId` 必须属于当前用户且未吊销
  （否则 400 `details.field=deviceId`）。未配置密钥或 WS 地址时 503 `SERVICE_UNAVAILABLE`（fail-closed）。
  阶段 2 待办：订阅声明字段（当前 `channels`，新版 Centrifugo 为 `subs`）需与真实 Centrifugo 版本联调确认，并用 `device_id` 做设备级吊销 / 订阅校验。
- **`jobs purges`（步骤 D）**：`kepcup-connect jobs purges [--retention 24h] [--batch 1000]` 清理 `auth_codes` / `auth_flows` /
  `otp_codes` / `captcha_challenges` / `refresh_tokens`（`expires_at < now - retention`）与 `auth_rate_limits`
  （`created_at < now - retention`）；保留期下限 24h（保护 24 小时限流窗口），`--batch` 1–10000，越界值（含 `0`）在 CLI 层直接拒绝；
  按主键分批删除（短事务）、幂等。已过保留期的旧 refresh token 重放只得到 401 `INVALID_REFRESH_TOKEN`（不触发家族吊销）；
  `admin_sessions` 与 `audit_log` 当前不在清理范围。
- **第三方登录（步骤 C）**：未配置凭据的 provider 自动不可用（`GET /api/v1/auth/oauth/providers` 返回
  `enabled=false` + `reason=not_configured`；Google 在 `region=CN` 返回 `enabled=false` + `reason=region_restricted`，
  仅为客户端展示提示，服务端不强制）。配置项全部可选，统一为 `KEPCUP_CONNECT_OAUTH_<PROVIDER>_*`（`CLIENT_ID` /
  `CLIENT_SECRET` / 端点覆写 / `SCOPES`；Apple 可用 `TEAM_ID` + `KEY_ID` + `PRIVATE_KEY_PATH` 生成 ES256 client_secret），
  样例见 `deploy/connect.env.example`。只配 `CLIENT_ID` 不配密钥会启动报错（fail-closed）。
  - 服务端↔第三方 PKCE 只对公开文档确认支持的 provider 发送（GitHub / Microsoft / Google；Apple 与微信不发送）。
  - Apple Server-to-Server 通知（`POST /api/v1/auth/oauth/apple/revoke`）：按 IP 限流；载荷 `events` 按 Apple 官方形状是单个对象
    （兼容数组 / JSON 字符串），处理 `consent-revoked` / `account-deleted`（兼容旧写法 `account-delete`，归一为 `account-deleted`）；
    签名失败 401 `INVALID_SIGNATURE`，声明无效（iss / aud / exp 或 events 缺失 / 形状错误）401 `INVALID_CLAIMS`；
    上游 Apple JWKS 公钥拉取失败（含节流期内无缓存）或请求 ctx 取消 / 超时 503 `SERVICE_UNAVAILABLE`
    （可重试的服务端依赖故障，不误报验签失败）。
  - `callback` 的 Apple `id_token` 验签在 JWKS 公钥拉取失败时同样返回 503 `SERVICE_UNAVAILABLE`
    （可重试的服务端依赖故障，不误报 401 `OAUTH_ID_TOKEN_INVALID`）。
  - 可选鉴权（`/auth/sms/send`、`/auth/oauth/{provider}/start`）只在 `purpose=bind` / `intent=link` 强制校验 Bearer access token。
- **身份绑定**：`POST /api/v1/me/identities/phone`（`sendSmsCode purpose=bind` 需 Bearer，用一次性绑定验证码）；
  OAuth 绑定用 `startOAuth` 的 `intent=link`（需 Bearer，callback 完成绑定，不返回 exchangeCode）；
  解绑最后一个可登录身份返回 409 `LAST_IDENTITY`；Apple 通知回调 `POST /api/v1/auth/oauth/apple/revoke` 会吊销关联账号全部会话。
- 生产环境 `serve` 启动校验必填：`KEPCUP_CONNECT_JWT_PRIVATE_KEY_PATH`、`KEPCUP_CONNECT_OTP_PEPPER`、
  非 `log` 短信通道、非 `dev` 图形验证码通道、`https` 公网地址（`KEPCUP_CONNECT_PUBLIC_BASE_URL`）、
  第三方登录端点全部 `https`（仅 loopback 例外）、`KEPCUP_CONNECT_CENTRIFUGO_TOKEN_SECRET` 非空与 `wss://` 的
  `KEPCUP_CONNECT_CENTRIFUGO_WS_URL`（步骤 D）；`KEPCUP_CONNECT_ENV` 缺省 `production`。

## 审查 Round 1 修复（阶段 2 硬化，2026-12-29）

- **迁移 `0014_im_blocked_seq`**：`im_messages.seq` 约束改为 `seq <> 0`；审核 block 消息使用负整数独立序号，不再消耗会话 `seq` / 推进 `conversations.last_seq` / 计入未读数。
- **blocked 路径限流与配额**：发送限流（分钟 / 小时）移到审核之前，blocked 消息同样受日发送配额（`im_user_usage_daily.sent_count`）约束。
- **消息快照语义**：`messageSnapshot` 对已下架 / 审核 rejected / blocked / 已撤回消息清空正文、不携带附件并统一写 `recalledAt`（下架 / 拒绝取 `deleted_at`）；客户端据此显示「已撤回」并隐藏撤回 / 附件操作。
- **同步游标**：`GET /api/v1/im/sync` 的 `cursor` 大于服务端当前游标时返回 `resyncRequired=true`（不返回更小游标）。
- **设置跨字段校验**：`im.quota.sync_limit_default <= im.quota.sync_limit_max <= 200`（服务端与 Web 设置页同规则）。
- **附件上传超时**：`POST /api/v1/im/conversations/{id}/attachments` 使用独立超时（按 `ATTACHMENT_MAX_FILE_BYTES` 以 256 KiB/s 换算 + 60s，下限 5 分钟、上限 30 分钟；`http.Server.WriteTimeout` 同步抬高），上传读取每轮检查 ctx。
- **生产配置 fail-closed 补强**：生产要求 `ATTACHMENT_STORE=oss`、`CENTRIFUGO_PROXY_SECRET` 必填、`CENTRIFUGO_ALLOW_UNSIGNED_CLAIMS` 不得开启；OSS / APNs / SMS 端点生产仅允许 https。
- **订阅校验硬化**：`POST /internal/centrifugo/subscribe-check` 仅允许本机回环 / 内网来源（公网来源 403），反向代理不得转发 `/internal/*`；无签名 claims 对象 token 默认拒绝（仅显式 `KEPCUP_CONNECT_CENTRIFUGO_ALLOW_UNSIGNED_CLAIMS=true` 兼容测试 / 旧版代理，生产禁止）。
- **清理与截断加固**：`jobs purges` 附件清理按 `(created_at, id)` 键集游标继续遍历，对象删除持续失败的旧行不阻塞后续行；推送 worker 错误文本按 rune 截断并清洗控制字符（≤500 字节合法 UTF-8）。
- **契约口径**：`createConversation` 429 仅 `IM_QUOTA_EXCEEDED`（创建会话不计消息限流）；`ImConversationMember.lastReadSeq` 仅 1:1 返回真实值，群聊 / 官方会话恒为 0。


## 约定与红线

- **私有**：不添加开源 LICENSE、不抄用公开仓（宿主仓）的开源代码头；不把代码、密钥、内网地址推到公开位置。
- 公开仓 `packages/shared/src/connect/` 只放客户端可见的契约（OpenAPI 声明 / 类型 / 瘦客户端），
  不带服务端实现细节、密钥或内网信息。
- 令牌：用户 access = 15 分钟 EdDSA JWT（claim 带 `sv` 全局吊销版本）；refresh = 不透明随机串、
  只存 SHA-256、30 天滑动、会话绝对上限 90 天，重放即吊销整个会话家族；管理端 access = 独立 issuer / audience 的 EdDSA JWT
  （`KEPCUP_CONNECT_ADMIN_TOKEN_TTL` 默认 8h，由 CLI `admin login` 签发），与用户令牌互不通用；
  两套令牌共用同一把 Ed25519 签名密钥与 `kid`（公钥同样出现在用户 JWKS 中），隔离靠 issuer / audience，验证方必须两者都校验；
  阶段 2 待办：为管理端使用独立密钥或独立 `kid`。
- 上线前合规：手机号实名、文本审核、举报、隐私政策、ICP / 公安备案。
