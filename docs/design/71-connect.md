# 71 KepCup Connect（注册用户与官方服务的运维控制台 + 服务后台）

> 状态：**阶段 1 · 步骤 A–D 已实施（2026-12-27/28，分支 v0.6.32）**；阶段 1 收尾按 2026-12-28 定位纠偏调整（见 §10）——控制台去 C 端化、只给运维使用；阶段 2 官方 IM 服务 + 客户端聊天与本地缓存 + 运营管理面已实施（阶段 2 步骤 1–8 全部完成，2026-12-29；详细方案与实施记录见 §11）；原规划的阶段 3（多真人 + 多端 Bot 协作）已于 2026-12-29 取消，不再实施。
>
> 命名决定（2026-12-27）：服务正式名为 **connect（连接服务）**——连接真人、连接其它实例、连接官方服务；
> 2026-12-28 已整体改名（目录 `apps/connect`、Go module `github.com/jooler/kepcup-connect`、公开契约
> `packages/shared/src/connect`、环境变量前缀 `KEPCUP_CONNECT_*`、远端仓库 `jooler/kepcup-connect`），步骤 D 起沿用新名。
> 定位：KepCup 注册用户与官方服务的服务后台 + 运维控制台——对 KepCup 客户端提供注册 / 登录（短信验证码、OAuth 5 家、令牌）
> 与官方服务 API（阶段 2 官方 IM 服务：单聊 / 群聊 / 图片文件消息，见 §11）；Web Console 只给运维人员使用（管理注册用户、官方服务运营与审计），不做 C 端 Web 界面。
> 技术栈：Go + PostgreSQL + Centrifugo。
> **私有仓库、不开源**：代码与部署工件在私有嵌套仓 `apps/connect/`（远端 `jooler/kepcup-connect`，必须保持 private），
> 公开仓只保留占位 README 与客户端可见契约。

## 1. 概念与边界

| 名称 | 定位 | 代码位置 |
| --- | --- | --- |
| **cloud**（KepCup 云） | B 端商业化云产品（盈利来源）：云 API、Console 运维工作台、Portal 企业用户管理界面、Worker | 私有嵌套仓 `apps/cloud/` |
| **connect**（连接服务，本设计） | KepCup 注册用户与官方服务的服务后台 + 运维控制台：单一公共实例，对 KepCup 客户端提供注册 / 登录与官方服务 API，Web Console 只给运维人员使用；**不承担** team-server 的团队 / 成员 / Bot 委派实例能力 | 私有嵌套仓 `apps/connect/` |
| **team-server** | 企业自托管团队服务器（内嵌 core 引擎 + 成员 / 可见性 / 委派） | 私有嵌套仓 `apps/team-server/` |
| **本地客户端** | 桌面 / 移动端 KepCup 实例 | 本仓 `apps/desktop`、`apps/mobile`、`packages/core` |

- **账号自成体系**：connect 用户资料由用户经 KepCup 客户端调用 API 独立设置，**不**与本地实例、team-server、cloud 合并、
  绑定或同步；管理端账号（`admin_users`）与普通用户账号独立、互不互通。
- **控制台只给运维**：Web Console 仅用于管理 KepCup 注册用户、官方服务运营与审计，不提供普通用户注册 / 登录 / 个人资料等
  C 端页面；普通用户只在 KepCup 客户端内通过后端 API 注册 / 登录。
- **C 端免费引流 B 端**：C 端用户不收费，留人靠官方服务与客户端体验（阶段 2 官方 IM 等）；B 端 cloud 是核心盈利来源。
- **私有红线**：connect 为闭源私有仓库——不加任何开源 LICENSE、不抄用公开仓的开源代码头、不向公开位置推送代码；
  公开仓 `packages/shared/src/connect/` 只放客户端可见的契约（OpenAPI 声明 / 生成类型 / 瘦 fetch 客户端），
  不带服务端实现细节、密钥或内网信息。

## 2. 分期

| 阶段 | 内容 |
| --- | --- |
| **1 · 账号中心与运维控制台** | 用户侧后端 API：6 种登录（短信验证码、微信扫码、GitHub、Microsoft、Google、Apple）、设备 / 会话、refresh 轮换、管理员与风控；运维侧 Web Console：管理员账号密码登录、注册用户管理（列表 / 详情 / 状态 / 备注 / 吊销会话）、审计日志查看、管理员账号管理。步骤 A 仓骨架与契约 / 步骤 B 短信登录主链路 / 步骤 C 第三方登录 / 步骤 D 管理员与风控 + Centrifugo connect token / 收尾：控制台去 C 端化 + 管理端登录 / 管理员 / 审计 API（见 §10） |
| **2 · 官方 IM 服务 + 客户端聊天 + 运营管理面** | 服务端即时通讯能力供 KepCup 客户端使用：单聊、群聊（成员 / 角色 / 公告 / 系统消息）、文本 / 图片 / 文件消息、附件上传与预签名 URL 直连 OSS 下载、PG 持久化 + 每账号单调游标、Centrifugo 实时提示、多端同步、离线推送（APNs）、审核与举报；KepCup 客户端（宿主仓）实现聊天界面与本地缓存（SQLite 存消息文本与元数据，图片 / 文件落盘保存路径、不进数据库）；控制台做 IM 运营页（会话 / 消息查询、附件查看、禁言 / 封禁、举报与内容审核、官方账号、服务开关与配额），不做 C 端聊天界面（详细方案见 §11） |

后续阶段不再预设：遇到具体需求时再单独出方案立项。原规划的阶段 3（多真人 + 多端 Bot 协作）已于 2026-12-29 取消，不再实施。

## 3. 阶段 1 技术方案

- **独立私有嵌套仓** `apps/connect/`（`jooler/kepcup-connect`），Go module `github.com/jooler/kepcup-connect`；
  不进宿主仓 pnpm workspace / 根 vitest / 根 CI（宿主仓 `.gitignore` 忽略 `apps/connect/*`，仅跟踪占位 README）。
- 技术栈：Go 1.27 + chi/v5 + pgx/v5 + sqlc（查询骨架）+ 自研约 200 行 embed 迁移器；
  Centrifugo 为独立进程（阶段 1 只定死接口与频道命名，阶段 2 接真实 IM）。
- 契约**先行为权威源**：`packages/shared/src/connect/openapi.yaml`（OpenAPI 3.1.0）
  → `openapi-typescript` 生成 TS 类型 + 手写瘦 fetch 客户端（`packages/shared/src/connect/client.ts`）；
  Go 侧用 `oapi-codegen`（chi-server + strict-server）生成 `internal/httpapi/openapi.gen.go`，通过 Go 1.24+ `tool` 指令固定版本。
- 目录结构（`apps/connect`）：`cmd/connect`（serve / migrate / admin / jobs purges / version）、
  `internal/{config,httpapi,migrations,account,auth,sms,realtime,admin,storage,store}`、
  `migrations/`、`db/queries/`、`api/`、`deploy/`、`scripts/sync-openapi.sh`、自带 `.github/workflows/ci.yml`。

### 3.1 令牌模型

- **access token**：15 分钟 EdDSA（Ed25519）JWT；claim 带 `sv`（用户 `security_version` 全局吊销版本，
  管理员强制下线 / 冻结时 +1，旧 access token 立即失效）；公钥经 `/.well-known/jwks.json` 发布，支持 `kid` 轮换。
- **refresh token**：不透明随机串，服务端只存 SHA-256；**30 天滑动**有效期，**会话绝对上限 90 天**；
  每次刷新旋转（`used_at` / `replaced_by_id`），已用 token 再次提交视为重放 → **吊销整个会话家族**。
- 第三方登录回调后签发**一次性 exchange code**（60 秒、用后即焚，只存哈希），由 `/api/v1/auth/exchange` 换令牌对。
- 管理端 access token 使用独立签发主体（`AdminBearerAuth`）：与用户令牌共用同一把 Ed25519 签名密钥与 `kid`
  （公钥同样出现在用户 `/.well-known/jwks.json` 中，**不是**独立管理端密钥），靠 issuer / audience 追加 `-admin` 后缀隔离、
  有效期取 `KEPCUP_CONNECT_ADMIN_TOKEN_TTL`（默认 8h）；claim `sid` = `admin_sessions.id`；
  逐请求核对管理端会话未吊销未过期、管理员 active、`sv == admin_users.security_version`；与用户令牌互不通用
  （验证方必须同时校验 issuer 与 audience）；阶段 2 待办：为管理端使用独立密钥或独立 `kid`。
  阶段 1 收尾新增管理端登录会话端点 `POST /api/v1/admin/session`（用户名密码换 admin token，见 §10），控制台走 HTTP 登录；
  运维 CLI `kepcup-connect admin login` 保留用于初始化 / 应急（需要与 serve 同一把 `KEPCUP_CONNECT_JWT_PRIVATE_KEY_PATH`）。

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
- 管理端账号（独立体系）由步骤 D 的 `0006` 迁移补入（0004 为步骤 B 复审加固，0005 为步骤 C OAuth / 身份绑定扩展）。
- **0005 `oauth_bind`**：`auth_flows` 加 `provider_code_verifier`（服务端↔第三方 PKCE verifier）与 `nonce`（Apple）；
  `auth_codes` 加 `is_new_user`；`otp_codes` 加 `bind_user_id`（`purpose=bind` 验证码只能绑定到发送它的登录账号）；
  新增 `auth_rate_limits`（OAuth start / callback / exchange 按 IP 限流事件，步骤 D 清理任务清过期行）。
- **0006 `admin`**（步骤 D）：`admin_users`（`username` 唯一且必须为小写格式 `^[a-z0-9][a-z0-9._-]{2,63}$`、
  `password_hash` 只存 PBKDF2-HMAC-SHA256 哈希、`display_name`、`status` active|disabled、`security_version`、
  `last_login_at` / `disabled_at` / `password_changed_at`）、`admin_sessions`（`admin_id` FK 级联、`status` active|revoked、
  `issued_at` / `expires_at` / `revoked_at` / `revoked_reason` / `last_used_at`）。管理员账号独立于 `users`，不与普通用户互通。

### 3.3 登录方式

| 方式 | 要点 |
| --- | --- |
| 短信验证码 | 手机号 / IP 双重限流；同号码重发间隔 60 秒；验证码只存哈希、限次（默认 5 次）。开发环境走 `log` 通道不真发（图形验证码已于 2026-12-28 移除，见文末） |
| 微信扫码 | openid + unionid 身份（`provider_union_id` 唯一索引）；同 unionid 登录同一 user（不重复建身份） |
| GitHub / Microsoft / Google | OAuth2 标准授权码流程 + 服务端 PKCE（S256；三家公开文档均支持 code_challenge / code_verifier） |
| Google | 国区不可用：`GET /auth/oauth/providers?region=CN` 返回 `enabled=false` + `reason=region_restricted`，客户端按 region 隐藏（仅展示提示：服务端不在 start / callback 强制校验 region） |
| Apple | `id_token` RS256 验签（JWKS 缓存 5 分钟、强制刷新有节流窗口 + singleflight，出站拉取与请求 ctx 解耦、失败归可重试 503，见 §7.5 / §7.6）+ nonce；隐藏邮箱（private relay，`identities.profile.emailPrivateRelay=true`）；接受 Apple Server-to-Server 通知并吊销关联账号全部会话与令牌。通知载荷按 Apple 官方解码形状：`events` 为单个事件对象（同时兼容对象数组与 JSON 字符串），处理 `consent-revoked` / `account-deleted`（兼容旧写法 `account-delete` 并归一），`email-enabled` / `email-disabled` 等忽略 |

- 桌面端 OAuth 统一 **PKCE（S256）+ loopback / 自定义 scheme**；`POST /auth/oauth/{provider}/callback` 同时服务桌面与 Web SPA。
  服务端与第三方之间另用独立 PKCE（服务端保管 verifier；**仅 GitHub / Microsoft / Google 等支持 PKCE 的 provider 发送** `code_challenge` / `code_verifier`，微信与 Apple 不发送、走 client_secret 流程）；Apple 流程另带 nonce 并在 `id_token` 回显校验。
- **客户端 scopes**：`start` 传入的 `scopes` 只能是该服务商已配置 scope 的子集（含未配置的 scope → 400 `details.field=scopes`）。
- **可选鉴权**：`/auth/sms/send`、`/auth/oauth/{provider}/start` 只在 `purpose=bind` / `intent=link` 强制校验 Bearer access token；
  其它用途（`purpose=login` / `intent=login`）携带无效 / 过期的 Bearer 按匿名处理（不拦已登录但 token 过期的客户端发起登录）。
- 所有客户端（桌面 / Web / 移动）走同一套 `start → callback → exchange` 流程，服务端不接受载荷里的主体字段。
- **身份绑定**（步骤 C）：
  - 第三方：`startOAuth` 带 `intent=link` + Bearer，callback 完成绑定（不签发 exchangeCode）；不能绑定已被其它账号占用的身份。
  - 手机号：`sendSmsCode` `purpose=bind`（需 Bearer）+ `POST /api/v1/me/identities/phone` 校验一次性绑定验证码。
  - 解绑：`DELETE /api/v1/me/identities/{identityId}`，最后一个可登录身份不可解绑（409 `LAST_IDENTITY`）。
- **一次性与限流**：state 一次性消费（成功 / 失败 / 绑定冲突 / 任意业务错误均置 `failed`，完成或失败时清空 `provider_code_verifier` / `nonce`）；exchangeCode 60 秒一次性只存 SHA-256；
  OAuth start / callback / exchange 与 Apple 通知（revoke）各自按 IP 小时限流（429 `OAUTH_RATE_LIMITED` + `Retry-After`）；回调 / 换取写审计（不含令牌明文）。

### 3.4 契约与生成链路

- 权威源：`packages/shared/src/connect/openapi.yaml`（覆盖 health、JWKS、登录与令牌、me / identities / devices / sessions、
  realtime token、admin 用户管理，以及阶段 1 收尾新增的管理端会话 / 管理员账号 / 审计日志端点，见 §10；契约规模以该文件为准）。
- TS：`pnpm --filter @kepcup/shared generate:openapi` 生成 `src/connect/generated/openapi.ts`；
  `check:openapi`（结构校验：OpenAPI 版本、operationId 唯一、路径参数声明、本地 $ref 可解析）、
  `check:generated`（生成物最新）、`check:connect-spec`（`apps/connect/api/openapi.yaml` 与权威源逐字节一致，公开仓无嵌套仓时跳过）。
  宿主仓根脚本 `pnpm connect:contracts:check` 串起三项。
- Go：`apps/connect/scripts/sync-openapi.sh` 同步副本并 `go tool oapi-codegen -config api/oapi-codegen.yaml api/openapi.yaml`
  重新生成 strict-server 绑定；`--check` 校验副本与生成物最新（CI 同样校验）。

## 4. 安全与合规（上线前必须完成）

- 手机号实名、文本审核、举报（UGC）、隐私政策、ICP 备案与公安备案；
  面向国内公众提供即时通讯还可能需要额外的安全评估 / 内容审核要求，上线前逐项确认。
- 审计日志不保存消息正文与令牌明文；密钥只经部署环境注入（`KEPCUP_CONNECT_JWT_PRIVATE_KEY_PATH` 等），不入库不入仓。
- 生产环境启动校验（`ValidateForServe`；`KEPCUP_CONNECT_ENV` 缺省为 `production`）：必须配置
  `KEPCUP_CONNECT_DATABASE_URL`（任何环境都必填）、生产 `https` 公网地址 `KEPCUP_CONNECT_PUBLIC_BASE_URL`、
  `KEPCUP_CONNECT_JWT_PRIVATE_KEY_PATH`、`KEPCUP_CONNECT_OTP_PEPPER`、非 `log` 短信通道
  （`KEPCUP_CONNECT_SMS_PROVIDER`）、
  `KEPCUP_CONNECT_CENTRIFUGO_TOKEN_SECRET` 非空与 `wss://` 的 `KEPCUP_CONNECT_CENTRIFUGO_WS_URL`（步骤 D，realtime token fail-closed）。
- 第三方登录按需配置：未配置凭据的服务商自动不可用（`enabled=false`，`reason=not_configured`）；
  只配 `CLIENT_ID` 而不配密钥（或 Apple 的 team/key/p8 私钥组合）启动校验直接报错（fail-closed）。
  生产环境强制 `KEPCUP_CONNECT_OAUTH_<PROVIDER>_*_URL` 使用 `https`（仅 loopback `127.0.0.1` / `localhost` / `::1` 例外，
  防止 client_secret / 授权码明文出网）。
  凭据与端点只走 `KEPCUP_CONNECT_OAUTH_<PROVIDER>_*` 环境变量，不入库不入仓。

## 5. 阶段 1 · 步骤 A 交付（2026-12-27）

- `apps/connect` 私有仓骨架：`go.mod`（chi/v5、pgx/v5、oapi-codegen/runtime，`tool` 固定 oapi-codegen v2.9.0）、
  配置加载与校验（`internal/config`）、chi 路由 + strict-server 适配（`/healthz` 实测，其余契约端点返回 501 JSON）、
  日志 / request id / panic 恢复 / 超时中间件、embed 迁移器（`schema_migrations` + advisory lock + sha256 checksum）、
  迁移 0001/0002、`sqlc.yaml` + `db/queries/users.sql` 骨架、`deploy/`（Dockerfile / compose / env 样例）、CI、NOTICE（私有声明）。
- 契约包 `packages/shared/src/connect/`：`openapi.yaml`、生成类型、`ConnectClient` + `ConnectApiError` + 类型导出（子路径 `@kepcup/shared/connect`）。
- 验证：Go `vet/build/test` 通过；本地 PG 18 上迁移 up → down → up 往返与约束测试通过；`/healthz` 冒烟通过；
  shared typecheck、契约 checked（`check:openapi` / `check:generated` / `check:connect-spec`）与 12 例单测通过。
- 待办：sqlc 生成物（步骤 B 已接入并提交 `internal/store`）；步骤 B 短信登录主链路（见 §6）；步骤 C 第三方登录；步骤 D 管理端、风控、Centrifugo token。

## 6. 阶段 1 · 步骤 B 交付（2026-12-27）

- **契约**（`packages/shared/src/connect/openapi.yaml`，同步生成 TS 与 Go 绑定）：新增
  `POST /api/v1/auth/captcha`（`createCaptcha` → `CaptchaChallenge`：captchaId / imageSvg / expiresInSec / provider）
  解决图形验证码机制无法表达的问题；`captchaToken` 约定为 `<captchaId>:<answer>`；`sendSmsCode` 写清 400/429 错误码
  （`INVALID_REQUEST` / `CAPTCHA_REQUIRED`+`details.captchaRequired` / `CAPTCHA_INVALID` / `SMS_RESEND_TOO_SOON` /
  `SMS_RATE_LIMITED`，429 带 `Retry-After` 响应头与 `details.retryAfterSec`）；`verifySmsCode` 写清
  `INVALID_CODE` / `CODE_EXPIRED` / `TOO_MANY_ATTEMPTS` / `ACCOUNT_SUSPENDED`。
- **短信与风控**（`internal/sms` + `internal/auth`）：dev `log` 通道 + dev SVG 算术图形验证码生成器（生产配置校验
  拒绝 `log` / `dev`，接口可插拔）；验证码 6 位密码学随机、HMAC-SHA256（域分隔 + 可选 `KEPCUP_CONNECT_OTP_PEPPER`）
  只存哈希、默认 5 分钟、限次 5 次、一次性消费；图形验证码答案同样只存 HMAC 哈希、一次性、默认 5 分钟。
  限流：同手机号重发间隔 60s；手机号 / IP 各小时 / 日上限（默认 5 / 10 / 20 / 60）；同手机号 24 小时发送达到
  `CAPTCHA_AFTER_SENDS`（默认 3）后要求图形验证码；图形验证码按 IP 每小时上限（默认 60，`CAPTCHA_RATE_LIMITED`）。
- **令牌**（`internal/auth`）：access 15 分钟 EdDSA（Ed25519）JWT，header 带 `kid`，claim 含 `sub` / `sid` / `did` /
  `sv` / `jti`；公钥经 `/.well-known/jwks.json` 发布，`KEPCUP_CONNECT_JWT_ADDITIONAL_PUBLIC_KEYS=kid=path[,...]`
  支持只验签旧公钥轮换；生产必须配置 PKCS#8 私钥 PEM（开发环境进程内临时密钥）。refresh 256-bit 不透明串
  只存 SHA-256，30 天滑动 / 会话上限 90 天取小，每次刷新旋转（`used_at` + `replaced_by_id`）；已用 token 重放
  → 吊销整个会话家族（`refresh_token_reuse`）并返回 401 `REFRESH_TOKEN_REUSED`；刷新校验账号状态、会话状态 /
  绝对上限、设备吊销。
- **鉴权中间件**：`/api/v1/me*` 强制 Bearer，`/api/v1/auth/logout` 可选 Bearer；验签 / kid / 过期 / iss / aud
  后逐请求核对会话未吊销未过期、设备未吊销、账号 active、`sv == users.security_version`（401 错误码
  `TOKEN_EXPIRED` / `INVALID_TOKEN` / `SESSION_REVOKED` / `SESSION_EXPIRED` / `DEVICE_REVOKED` /
  `ACCOUNT_SUSPENDED` / `TOKEN_REVOKED`）。
- **真实客户端 IP（P2-1）**：移除 chi `middleware.RealIP`；新增 `KEPCUP_CONNECT_TRUSTED_PROXIES`（CIDR 列表，默认空）
  与 `requestMetaMiddleware`——只有 TCP 来源命中可信代理时才解析 `X-Forwarded-For`（从右往左首个非可信地址）/
  `X-Real-IP`，否则一律用 `RemoteAddr`，防止伪造 IP 绕过短信限流或污染审计日志 / 会话 IP。
- **端点**：`/healthz`、`/.well-known/jwks.json`、`/auth/captcha`、`/auth/sms/send`、`/auth/sms/verify`、
  `/auth/refresh`、`/auth/logout`、`/me`（GET/PATCH）、`/me/identities`（GET + DELETE，最后一个身份 409
  `LAST_IDENTITY`）、`/me/devices`（GET + DELETE，吊销设备连带其会话与 refresh token）、`/me/sessions`
  （GET + DELETE）；`audit_log` 记录验证码发送 / 校验失败 / 登录 / 刷新 / 重放吊销 / 登出 / 资料更新 /
  身份解绑 / 设备与会话吊销（不含令牌与验证码明文）。
- **迁移**：`0003_sms_rate_limits`（`captcha_challenges` 表 + `otp_codes(ip, created_at)` 等索引）；
  未发布的 `0001_accounts` 补两条约束：`identities.phone` 仅允许 `provider='phone'` 写入（OAuth 身份不写该列）、
  `sessions.family_id = id`；手机号统一 E.164 校验归一（`NormalizePhone`），避免同号异写绕过唯一索引。
- **HTTP 加固（P3）**：请求体上限 1 MiB（超限 413 `PAYLOAD_TOO_LARGE`）；`RequestErrorHandlerFunc` 返回通用文案
  「invalid request body or parameters」（不透出解码细节）；请求超时返回 504 `TIMEOUT`；`serve` 的 `http.Server`
  补 `ReadTimeout` / `WriteTimeout` / `IdleTimeout`；`migrate` 改用 `ValidateForMigrate`（只要求 DB URL）；
  迁移器在持锁连接上开事务执行迁移 SQL（避免 `MaxConns<=1` 自锁死），`migrate status` 标记 checksum 不一致。
- **sqlc**：已安装 sqlc v1.30.0，`db/queries/*.sql` 生成 `internal/store/*.go` 一并提交。
- **部署样例**：`docker-compose.yml` 的 `postgres:18` 卷挂 `/var/lib/postgresql`（PG18 镜像 PGDATA 变更）；
  新增 `.dockerignore`；`connect.env.example` 补齐新配置项。
- **测试**：纯逻辑单测（JWT 签发 / 验签 / 过期 / kid 轮换 / JWKS、OTP 与 captcha 哈希 / 归一化、refresh token
  生成与哈希、限流策略、客户端 IP 解析、请求体上限 / 超时 / 错误结构）+ 真实 PostgreSQL 集成测试
  （独立 schema `httpapi_test`，`KEPCUP_CONNECT_TEST_PG_DSN`）：短信发送 → 限流 → 校验 → 令牌 → me / 资料 /
  身份 / 设备 / 会话 → refresh 旋转 → 重放吊销 → 登出（当前 / 全部 / 仅 refresh）→ 设备与会话吊销 →
  图形验证码流程 → 手机 / IP 限流窗口 → OTP 过期与限次 → `sv` 吊销与冻结 → 滑动 / 会话上限 →
  并发 refresh 重放 → 伪造 XFF 不生效 / 可信代理生效。

### 6.1 步骤 B 复审加固（2026-12-27）

- **短信发送限流并发安全（P1-1）**：`SendSMS` 把「读计数 → 判重发间隔 / 手机号与 IP 配额 / 图形验证码风控 →
  写 `otp_codes`」放进同一事务，并对同一手机号与同一 IP 取事务级 advisory lock（按键值升序获取，避免死锁）
  串行化；事务提交后才调用短信通道发送。发送失败（含未配置通道）时保留流水并把 `otp_codes.send_status`
  标为 `send_failed`（成功标 `sent`），重发间隔与配额继续生效（不再删除行）。`GetLatestOTPForPhone` 只接受
  `send_status = 'sent'` 的流水（`pending` 与 `send_failed` 一律排除，见 §6.2）。
- **OTP 尝试次数原子占位（P2-1）**：校验前先 `UPDATE ... SET attempts = attempts + 1 WHERE consumed_at IS NULL
  AND expires_at > now AND attempts < max_attempts RETURNING attempts, max_attempts`（`ReserveOTPAttempt`），
  占位失败按行现状返回 `CODE_EXPIRED` / `TOO_MANY_ATTEMPTS` / `INVALID_CODE`；并发猜测无法突破
  `max_attempts`。`ConsumeOTPCode` 条件改为 `attempts <= max_attempts`（允许占位到上限的正确验证码完成登录）。
- **首次登录并发建号（P3-9）**：`VerifySMS` 事务内对同一手机号取 advisory lock 串行化 `CreateUser` /
  `CreateIdentity`；另对唯一键冲突（23505）兜底重试一次，避免并发首登返回 500。
- **图形验证码试答限次与 IP 绑定（P2-2）**：`captcha_challenges` 新增 `attempts` / `max_attempts`
  （`KEPCUP_CONNECT_CAPTCHA_MAX_ATTEMPTS` 默认 5）；答案错误或请求 IP 与获取挑战时 IP 不一致都计一次失败尝试，
  达到上限即整张挑战作废（`consumed_at`），需重新获取；按 IP 的图形验证码小时频次改为「新建挑战 + 失败尝试」
  事件合计（`CAPTCHA_RATE_LIMITED` + `Retry-After`）；创建挑战、校验（含 `SendSMS` 内的校验）与 `SendSMS` 的
  IP 维度限流在事务内共用同一 IP advisory lock 命名空间（`captcha_ip`，多键按数值升序获取），同一 IP 的
  「新建挑战」与「校验失败尝试」并发时事件数不会超过 `CAPTCHA_IP_HOURLY_LIMIT`。
- **契约偏差注明（P2-3）**：`SmsSendRequest.purpose` 的 `bind` 保留在 enum（契约稳定），但在 OpenAPI 描述、
  `sendSmsCode` 错误列表与 `UNSUPPORTED_PURPOSE` 中写明「步骤 C 实现前返回 400」；`UpdateMeRequest` 的
  `avatarUrl` / `bio` 注明当前 `null` 等价于「未传」、无法清空（清空语义待后续三态类型设计）。
- **通用错误响应补入契约（P3-10）**：新增 component responses `PayloadTooLarge`（413 `PAYLOAD_TOO_LARGE`，
  带请求体的端点）、`BadGateway`（502 `SMS_SEND_FAILED`，仅 `sendSmsCode`）、`ServiceUnavailable`
  （503 `SERVICE_UNAVAILABLE`）、`GatewayTimeout`（504 `TIMEOUT`），并在 info.description 说明 500 `INTERNAL`；
  `refreshToken` / `logout` 补 400 `BadRequest`。
- **登出可选鉴权降级（P3-1）**：`/auth/logout` 带无效 / 过期 access token 时降级为匿名继续（仍可凭
  `refreshToken` 登出），只有令牌有效才注入主体；Authorization 头格式非法仍 401。
- **事务加锁顺序统一（P3-2）**：`Refresh` 先在事务内按 hash 查 refresh token（不加锁）→ `FOR UPDATE` 锁
  `sessions` 行 → 再 `FOR UPDATE` 锁 `refresh_tokens` 行；`RevokeDevice` 改为 sessions → refresh_tokens →
  devices，与 `Logout` / `RevokeSession` 一致，消除并发死锁。
- **会话鉴权过滤软删账号（P3-3）**：`GetSessionAuthContext` 增加 `u.deleted_at IS NULL`。
- **配置 fail-closed（P3-4/5）**：`KEPCUP_CONNECT_ENV` 默认值由 `development` 改为 `production`（开发 / 测试
  需显式设置）；生产环境 `ValidateForServe` 强制要求 `KEPCUP_CONNECT_OTP_PEPPER` 非空。
- **其他 P3**：UA 按 rune 截断（不再按字节切出非法 UTF-8）；额外验签公钥只接受 `PUBLIC KEY` PEM
  （拒绝 `PRIVATE KEY`）；`devices` 活跃设备唯一索引 + `UpsertActiveDevice` 原子 upsert（迁移 0004，
  唯一键 `(user_id, platform, device_name, COALESCE(device_model, '')) WHERE revoked_at IS NULL`）。
- **迁移 `0004_auth_hardening`**：`captcha_challenges` 加 `attempts/max_attempts`；`otp_codes` 加
  `send_status`（`pending/sent/send_failed`）；`devices_active_identity_key` 部分唯一索引。
  该唯一索引不幂等：**已有数据的环境**若存在同一用户 `(platform, device_name, COALESCE(device_model, ''))`
  重复且 `revoked_at IS NULL` 的活跃设备行，`CREATE UNIQUE INDEX` 会失败，需先吊销 / 合并去重后再执行迁移。
- **测试补充**：并发发送限流（同手机号 10 并发仅 1 条通过、同 IP 并发受配额限制）、并发猜验证码不突破
  `max_attempts`、并发首登同号不重复建号 / 不 500、图形验证码失败限次 / IP 绑定 / 失败计入 IP 频次、
  短信通道失败保留流水并计入重发间隔、过期 access token 登出降级、软删账号拒绝、UA rune 截断、
  公钥 PEM 拒绝私钥、设备并发 upsert 唯一。

### 6.2 步骤 B 复审修复的复审遗留 P3（2026-12-27）

- **502 文案与实现对齐**：`sendSmsCode` 的 502 `SMS_SEND_FAILED` 不带 `Retry-After`（仅 429 带）；契约（`openapi.yaml`
  与生成 TS）改为写明「该次发送流水保留并仍计入重发间隔与限流；重发间隔内再次请求返回 429 `SMS_RESEND_TOO_SOON`，
  带 `Retry-After` 响应头与 `details.retryAfterSec`」，与实现一致。
- **图形验证码与短信发送共用 IP 锁命名空间**：`SendSMS` 的 IP 锁键由 `sms_send_ip` 改为 `captcha_ip`，与
  `CreateCaptcha` / `verifyCaptchaToken` 共用；多键仍按数值升序获取（`advisoryXactLock`），不引入死锁环
  （`CreateCaptcha` 仅持该单键，`VerifySMS` 只持 `sms_verify_phone`）；补并发测试验证同 IP 新建挑战与校验失败
  并发时事件数不超过 `CAPTCHA_IP_HOURLY_LIMIT`。
- **`pending` 行不再被当作有效验证码**：`MarkOTPCodeSent` / `MarkOTPCodeSendFailed` 改用
  `context.WithoutCancel(ctx)` + 5 秒独立超时落库，客户端中途断开（请求 ctx 取消）也能可靠写 `sent` / `send_failed`；
  校验侧只接受 `send_status = 'sent'` 的流水（`GetLatestOTPForPhone` 过滤 `send_status = 'sent'`，`VerifySMS` /
  `classifyOTPReserveFailure` 对非 `sent` 一律返回 `INVALID_CODE`）。
- **迁移 0004 幂等提示**：`apps/connect/README.md` 与本文 §6.1 注明已有重复活跃设备数据的环境需先去重。
- **设计文档 §4 同步生产必填项**：补齐 `KEPCUP_CONNECT_OTP_PEPPER` 与非 `dev` 图形验证码通道，与
  `config.ValidateForServe` 实际校验一致。
- **清理小冗余**：`Refresh` 去掉恒假的 `row.SessionID != probe.SessionID` 分支（`probe` 与加锁行同由 hash 唯一确定）；
  `SendSMS` 的 `provider` 只计算一次。

## 7. 阶段 1 · 步骤 C 交付（2026-12-27）

### 7.1 契约扩展（宿主仓 `packages/shared/src/connect/openapi.yaml`，同步 TS / Go 生成物）

- `GET /api/v1/auth/oauth/providers?region=`：实现（按 region 与部署配置裁剪；`reason` 取值 `not_configured` / `region_restricted`）。
- `POST /api/v1/auth/oauth/{provider}/start`：`OAuthStartRequest` 新增 `intent`（`login|link`，默认 `login`），端点改为可选 Bearer
  （`intent=link` 必须带有效 access token）；桌面端必须带 PKCE `codeChallenge`（S256）；错误码补充 401 `UNAUTHORIZED`、
  404 `PROVIDER_NOT_AVAILABLE`、429 `OAUTH_RATE_LIMITED`。
- `POST /api/v1/auth/oauth/{provider}/callback`：`OAuthCallbackResponse` 的 `intent` 变为必填、`exchangeCode` 仅登录流程返回
  （`intent=link` 不返回）；错误码补充 `INVALID_STATE` / `OAUTH_EXCHANGE_FAILED` / `OAUTH_ID_TOKEN_INVALID` /
  409 `IDENTITY_IN_USE` / `IDENTITY_ALREADY_BOUND` / 429 `OAUTH_RATE_LIMITED`。
- `POST /api/v1/auth/exchange`：实现（一次性 exchangeCode + 可选 PKCE `codeVerifier`）；错误码 `INVALID_EXCHANGE_CODE` /
  `EXCHANGE_CODE_EXPIRED` / `PKCE_VERIFICATION_FAILED` / `ACCOUNT_SUSPENDED` / `ACCOUNT_UNAVAILABLE` / 429 `OAUTH_RATE_LIMITED`。
- `POST /api/v1/auth/sms/send`：`purpose=bind` 真实实现（需 Bearer，验证码绑定 `bind_user_id`）；契约补 401 `UNAUTHORIZED`。
- 新增 `POST /api/v1/me/identities/phone`（`bindPhoneIdentity`）：登录态下校验绑定验证码并绑定手机号身份，返回 `MeResponse`；
  409 `IDENTITY_IN_USE` / `IDENTITY_ALREADY_BOUND`。
- 新增 `POST /api/v1/auth/oauth/apple/revoke`（`appleRevokeNotification`）：Apple Server-to-Server 通知回调（签名 JWT），204 幂等。

### 7.2 实现要点

- **provider 抽象（`internal/oauth`）**：5 家 provider 的端点 / scope 均为配置（默认官方地址，可用环境变量覆写指向测试/私有部署）；
  统一 `AuthorizeURL` + 授权码交换 + 用户信息归一化（`Profile{Subject, UnionID, Username, Email, EmailVerified,
  EmailPrivateRelay, DisplayName, AvatarURL}`）。未配置凭据即不可用；只配 client_id 不配 secret 启动报错。
- **PKCE**：客户端↔服务端（桌面必填，callback 之后 `/auth/exchange` 校验 `codeVerifier`）与服务端↔第三方（服务端生成 verifier，
  存 `auth_flows.provider_code_verifier`，授权地址带 S256 challenge）。**是否发送 provider PKCE 按各家公开文档**（`oauth.SupportsPKCE`）：
  GitHub（2025-07-14 起支持，仅 S256）、Microsoft identity platform v2.0、Google OAuth Web Server 流程支持；微信扫码与
  Sign in with Apple REST API 未声明支持 PKCE，既不发送 `code_challenge` 也不发送 `code_verifier`（走 client_secret 流程）。
- **Apple**：`id_token` RS256 验签（JWKS 缓存 5 分钟；未知 kid 允许强制刷新，但同一 URL 两次出站尝试至少间隔 15 秒（失败也计入）、
  并发合并为一次 singleflight，网络请求期间不持锁；出站拉取用 `context.WithoutCancel` + 独立超时（10s）在后台完成，
  发起方 / 等待者取消不影响共享拉取与节流窗口；校验 iss / aud / exp / nonce）；
  `is_private_email` / `email_verified` 写入 `identities.profile`；`client_secret` 可用静态配置或 p8 私钥（ES256 JWT，
  配了 `PRIVATE_KEY_PATH` 时自动生成）；`POST /auth/oauth/apple/revoke` 按 IP 限流后验签，吊销该 Apple 身份所属账号全部会话 / refresh token
  并递增 `security_version`，未知 sub 幂等 204。错误语义：载荷非 JWT → 400 `INVALID_REQUEST`；签名失败 → 401 `INVALID_SIGNATURE`；
  声明无效（iss / aud / exp 或 events 缺失 / 形状错误）→ 401 `INVALID_CLAIMS`；上游 JWKS 拉取失败（`ErrKeyFetch`）→ 503 `SERVICE_UNAVAILABLE`
  （可重试的服务端依赖故障，不误报验签失败）；事件类型兼容旧写法 `account-delete`（归一为 `account-deleted`）。
- **微信 unionid**：登录顺序先 `(provider, provider_subject)` 再 `(provider, provider_union_id)`；同 unionid 不同 openid 登录同一 user
  （受 `identities_provider_union_id_key` 唯一索引约束，不重复建身份）。
- **登录 / 建号 / 绑定**：callback 内按 `(provider, subject)` advisory lock 串行化，唯一键冲突重试一次；
  登录已有身份时刷新 profile（邮箱 / 昵称 / 头像）；新用户设置显示名与头像；绑定流程校验冲突后建身份并写审计。
  state 一次性：成功 → `completed` → exchange 后 `consumed`；provider 交换失败 → `failed`；过期 → `expired`；绑定冲突也置 `failed`。
  flow 收尾写入（failed / expired）统一走 `failAuthFlow` / `expireAuthFlow`：`context.WithoutCancel` + 5s 超时，
  客户端断开或 ctx 取消时仍能收尾并清空 verifier / nonce（不让 flow 停在 pending 直到 TTL）。
- **exchangeCode**：256-bit 随机串只存 SHA-256（`auth_codes`），60 秒一次性；校验 PKCE 失败不消费 code（可重试正确 verifier），
  成功时原子消费 code + flow 并签发设备 / 会话 / refresh / access token（与短信登录共用 `issueSession`）。
- **限流与审计**：`auth_rate_limits` 按 `bucket(oauth_start|oauth_callback|oauth_exchange|oauth_apple_revoke) + IP` 小时计数（advisory lock 串行化），
  超限 429 `OAUTH_RATE_LIMITED`（`Retry-After` + `details.retryAfterSec`）；写审计 `auth.oauth_started`、
  `auth.oauth_callback_completed`、`auth.oauth_callback_failed`、`auth.login_oauth`、`account.identity_linked`、
  `account.identity_bound`、`auth.apple_revoked`、`auth.apple_revoke_unknown`（均不含令牌 / 验证码明文）。
- **手机号绑定**：`sendSmsCode purpose=bind` 需登录态（otp 记 `bind_user_id`）；`POST /me/identities/phone` 只能消费本账号发出的
  bind 验证码（一次性 + 原子占位尝试次数），绑定失败也写审计（`account.phone_bind_failed`）。
- **配置项**（`KEPCUP_CONNECT_OAUTH_*`，全部可选）：`FLOW_TTL`（10m）、`START_IP_HOURLY_LIMIT`（60）、
  `CALLBACK_IP_HOURLY_LIMIT`（120）、`EXCHANGE_IP_HOURLY_LIMIT`（120）、`REVOKE_IP_HOURLY_LIMIT`（120）；每家 `<PROVIDER>_CLIENT_ID` / `_CLIENT_SECRET` /
  `_AUTHORIZE_URL` / `_TOKEN_URL` / `_USERINFO_URL` / `_EMAILS_URL`（GitHub）/ `_JWKS_URL`（Apple）/ `_SCOPES`；
  Apple 另有 `_TEAM_ID` / `_KEY_ID` / `_PRIVATE_KEY_PATH` / `_ISSUER`。示例见 `apps/connect/deploy/connect.env.example`。
- **迁移 0005 `oauth_bind`**：`auth_flows` 加 `provider_code_verifier` / `nonce`；`auth_codes` 加 `is_new_user`；
  `otp_codes` 加 `bind_user_id` + 部分索引；新增 `auth_rate_limits` 表与两个索引。
- **步骤 B 遗留 3 条 P3**：§6.1 `GetLatestOTPForPhone` 措辞改为只接受 `sent`（见 §6.2）；`verifyCaptchaToken` 注明依赖调用方持
  `captcha_ip` advisory lock 前置条件；`Service.audit` 统一脱离请求取消（`context.WithoutCancel` + 5s 超时），客户端断开不丢审计。

### 7.3 验证

- `gofmt -l .` 干净；`go vet ./...`、`go build ./...` 通过；`go test -count=1 ./...`（真实 PostgreSQL 集成测试，临时库用后 DROP）全绿。
  新增：oauth 纯逻辑单测（PKCE / redirectUri / 授权地址 / RS256 JWKS 验签 / Apple p8 client_secret）、config 单测；
  httpapi 集成测试（mock provider 假服务端，不访问外网）：GitHub 全链路 + PKCE 失败可重试 + state / exchangeCode 重放、
  Google OIDC、微信 unionid 同 user 与 link、Apple private relay + nonce + revoke 吊销、providers region 裁剪、
  OAuth start 限流、短信绑定手机号（bind_user_id 隔离 / 重复绑定 / 被占用 / 绑定码不能登录）、审计。
- `apps/connect/scripts/sync-openapi.sh --check`、`pnpm connect:contracts:check`、shared typecheck 与 `connect-contract.test.ts`、
  eslint / prettier 通过。

### 7.4 与契约的偏差 / 遗留

- 契约偏差：无新增未声明行为；`OAuthCallbackResponse.exchangeCode` 在 `intent=link` 时不返回（已在契约注明）。
- 真实短信 / 图形验证码供应商仍未接入（保持 dev 实现与 production fail-closed），见 §6。
- OAuth 仅用 mock provider 假服务端验证，未对真实服务商凭据联调；上线前需为每家注册应用并配置回调地址
  （回调地址由客户端发起 start 时传入，需在各 provider 控制台登记允许的 loopback / 自定义 scheme / Web 域名），
  并用真实凭据逐家冒烟（重点：GitHub / Microsoft / Google 的 provider PKCE 参数是否被接受、Apple Web 流程 `nonce` 是否在
  `id_token` 回显、Apple S2S 通知的真实载荷回放、微信扫码 unionid 行为）。
- `auth_rate_limits` 过期行清理（`DeleteAuthRateLimitEventsBefore` 查询已备）留给步骤 D 的 `jobs purges`（已在 §8 实现）。
- `PATCH /me` 的 nullable 字段清空语义偏差仍在（见 §6.1）。

## 7.5 步骤 C 独立复审意见修复（2026-12-28）

对步骤 C 提交（私有仓 `fe3a246` / 宿主仓 `f254e057`）做独立只读复审后修复 1 个 P1 + 1 个 P2 + 10 条 P3：

- **P1-1 Apple S2S 通知载荷形状**：按 Apple 官方文档《Processing changes for Sign in with Apple accounts》，`events` 是单个事件对象
  （不是数组），账号删除事件为 `account-deleted`（带 d）。`VerifyAppleNotification` 改为对象按单事件、数组按多事件、
  内容为 JSON 的字符串再解一层；白名单 `consent-revoked` / `account-deleted`（`email-enabled` / `email-disabled` 忽略）；
  events 缺失 / 形状错误返回 `ErrInvalidClaims`（HTTP 映射 401 `INVALID_CLAIMS`，与签名失败的 401 `INVALID_SIGNATURE` 区分）。
- **P2-1 revoke 限流 + JWKS 刷新加固**：`POST /auth/oauth/apple/revoke` 复用 `consumeOAuthRateLimit`（新桶 `oauth_apple_revoke`，
  配置 `KEPCUP_CONNECT_OAUTH_REVOKE_IP_HOURLY_LIMIT`，默认 120，契约补 429）；`jwksCache` 强制刷新加 15 秒节流窗口
  （成功 / 失败都计入）、并发拉取 singleflight、网络请求不持 `sync.Mutex`（节流期内未知 kid 用已缓存公钥判定失败，
  窗口过后仍可刷新，不挡正常轮换）。
- **P3 逐条**：
  1. 可选鉴权（`/auth/sms/send`、`/auth/oauth/{provider}/start`）只在 `purpose=bind` / `intent=link` 强制校验 Bearer；
     其余携带无效 / 过期 token 时按匿名处理（中间件把错误记进上下文，由处理器决定是否返回 401）。
  2. 契约补 `callback` 404 `PROVIDER_NOT_AVAILABLE`；Apple 声明类错误改 401 `INVALID_CLAIMS`（文案不再写 signature verification failed）。
  3. Google 国区限制仅为客户端展示提示（契约 `listOAuthProviders` / `startOAuth` 与 §3.3 注明服务端不强制）。
  4. `start` 传入的 `scopes` 必须为该服务商已配置 scope 的子集（否则 400 `details.field=scopes`）；授权地址 scope 不会被扩大。
  5. 生产环境强制第三方登录端点 `https`（loopback `127.0.0.1` / `localhost` / `::1` 例外），`ValidateForServe` 校验。
  6. 补测试：并发 exchangeCode 消费、同 state 并发 callback、并发 link 冲突、并发手机号绑定冲突、Microsoft provider 全链路、
     callback / exchange / Apple revoke IP 限流、JWKS 未知 kid 强制刷新节流 / 失败计入节流 / 并发 singleflight / 不持锁。
  7. `BindPhone` 创建身份撞唯一键（23505）映射 409 `IDENTITY_IN_USE`（不再落 500；补阻塞式并发测试）。
  8. callback 任意失败都把 flow 置 `failed`（不再停在 pending 直到过期；已非 pending 时是 no-op）。
  9. `CompleteAuthFlow` / `FailAuthFlow` / `ExpireAuthFlow` 同时清空 `provider_code_verifier` 与 `nonce`（sqlc 生成物同步）。
  10. provider PKCE 只对确认支持的 provider 发送（GitHub / Microsoft / Google；Apple 与微信不发）；见 §7.2 与 §7.4 的真实凭据冒烟清单。

## 7.6 步骤 C 复审修复的独立复审遗留 5 条 P3（2026-12-28）

对步骤 C 复审意见修复提交（私有仓 `0c57af5` / 宿主仓 `da527e83`）再复审后遗留 5 条 P3，逐条补实现：

1. **JWKS 拉取失败不误报 401**：`internal/oauth` 新增哨兵 `ErrKeyFetch`，`jwksCache` 的拉取失败 / 节流期内无缓存都用它包住；
   `VerifyAppleRevocation` 按哨兵分流（`ErrMalformedToken` → 400、`ErrInvalidClaims` → 401 `INVALID_CLAIMS`、
   `ErrInvalidSignature` → 401 `INVALID_SIGNATURE`、`ErrKeyFetch` 与请求 ctx 取消 / 超时 → 503 `SERVICE_UNAVAILABLE`）；
   `appleProfile` 不再把 `ErrKeyFetch` 包成 `OAUTH_ID_TOKEN_INVALID`，callback 的 `mapOAuthExchangeError` 对 `ErrKeyFetch`
   同样返回 503 `SERVICE_UNAVAILABLE`（补 `TestOAuthAppleCallbackJWKSFetchFailureReturns503`）；契约同步（`callback` 与
   `apple/revoke` 的 503 说明）。
2. **JWKS 出站拉取与发起方 ctx 解耦**：`getKeys` 用 `context.WithoutCancel(ctx)` + 10s 超时在后台 goroutine 完成拉取，
   发起方取消只让自己提前返回 `ctx.Err()`，不取消共享拉取（不毒化 singleflight 等待者）；不再在拉取开始前预占节流时间戳，
   仅在成功或非 `context.Canceled` 失败时写入 `attempted`，取消不占 15s 节流窗口。补测试：
   `TestJWKSInitiatorCancelDoesNotPoisonSharedFetchOrThrottle`、`TestJWKSFetchFailureWrapsErrKeyFetchAndThrottlesWithoutCache`、
   `TestAppleRevokeJWKSFetchFailureReturns503`。
3. **flow 收尾脱离请求 ctx**：`OAuthCallback` 的 4 处 `FailAuthFlow` / `ExpireAuthFlow` 改走 `failAuthFlow` / `expireAuthFlow`
   （`context.WithoutCancel` + 5s 超时，失败记 warn 日志）。补测试：`internal/auth` 集成测试
   `TestFailAndExpireAuthFlowSurviveCanceledContext`（已取消 ctx 仍收尾 + 幂等），以及 httpapi
   `TestOAuthCallbackCanceledRequestStillFinalizesFlow`（第三方换取期间取消请求 ctx，flow 仍置 failed 并清空 verifier / nonce）。
4. **兼容旧写法 `account-delete`**：`VerifyAppleNotification` 白名单同时接受 `account-delete` 并归一为官方 `account-deleted`
   （未知类型仍 fail-closed 忽略）；补 oauth 单测与 httpapi 集成断言（审计 metadata `event=account-deleted`）。
5. **测试细节**：`TestBindPhoneUniqueViolationMapsToConflict` 的子 goroutine 不再调用 `doJSON(t, ...)`（改为自行构造请求、只回传响应）；
   等锁轮询改用 `query ILIKE '%INSERT INTO identities%'`（原 `'INSERT INTO identities%'` 因 sqlc 的 `-- name:` 注释前缀永远匹配不到），
   并明确在约 3 秒内未观测到锁等待时 `t.Fatalf` 失败而非静默放行。

## 7.7 步骤 C 复审修复（P3 补充）再复审遗留 4 条非阻断观察项（2026-12-28）

对 5 条 P3 补齐提交（私有仓 `4256e6e` / 宿主仓 `280f52ca`）再复审后遗留 4 条非阻断观察项，逐条补实现（行为与错误码不变）：

1. **README 同步行为**：`apps/connect/README.md` 补写明 Apple S2S 通知兼容旧事件名 `account-delete`（归一为 `account-deleted`），
   以及 Apple JWKS 公钥拉取失败（含节流期内无缓存）→ 503 `SERVICE_UNAVAILABLE`（`apple/revoke` 与 `callback` 的 Apple `id_token` 验签；
   可重试的服务端依赖故障，不误报验签失败）。
2. **`finishFetch` 的 `context.Canceled` 分支加注**：该分支是防御性代码——`fetchCtx` 由 `context.WithoutCancel` + 10s 超时构造，
   发起方取消不会传到出站拉取，正常只会以 `DeadlineExceeded` 失败；仅当 HTTP 客户端 / 传输层自身返回 `context.Canceled` 时命中，
   保留不计入节流窗口的行为。
3. **`ErrKeyFetch` 注释**：注明调用方 ctx 取消 / 超时错误由调用方单独处理、不包装为 `ErrKeyFetch`（`getKeys` 直接返回原始 `ctx.Err()`），
   新增调用方需同时识别 `context.Canceled` / `context.DeadlineExceeded`。
4. **`mapOAuthExchangeError` 兜底文案中性化**：默认分支（原始错误，如请求 ctx 取消 / 超时、传输层错误）仍返回 503 `SERVICE_UNAVAILABLE`，
   文案改为 `oauth callback exchange is temporarily unavailable, please retry later`（不再误称认证服务未配置）；
   属内部兜底文案，契约无需改动；补单测 `internal/auth` `TestMapOAuthExchangeError` 覆盖各分支。

## 8. 阶段 1 · 步骤 D 交付（2026-12-28）

阶段 1 最后一步：管理员独立账号体系与 `admin/*` 4 个端点、管理端独立风控、Centrifugo connect token、`jobs purges`。

### 8.1 契约扩展（宿主仓 `packages/shared/src/connect/openapi.yaml`，同步 TS / Go 生成物）

- `POST /api/v1/realtime/token`：补 400 `BadRequest`（非法 `clientType` / `deviceId` 不属于当前用户或已吊销）；
  描述写明 HS256 connect token（与 Centrifugo `token_hmac_secret_key` 共享密钥）、claims（`sub` / `channels=[user:{userId}]` /
  `exp` / `iat` / `jti`；带有效 `deviceId` 时额外写入 `device_id`）、未配置密钥 503 `SERVICE_UNAVAILABLE`（fail-closed）。
- `/api/v1/admin/*` 4 个端点：补 429 `TooManyRequests`（管理端独立限流，错误码 `ADMIN_RATE_LIMITED`，带 `Retry-After` 响应头与
  `details.retryAfterSec`）；`adminListUsers` 补 400 `BadRequest`（`query` / `status` / `cursor` / `limit` 不合法，`details.field` 指出字段）；
  `AdminBearerAuth` 写明独立签发主体（issuer / audience 追加 `-admin` 隔离；与用户令牌共用同一把签名密钥与 `kid`，
  公钥同样出现在用户 JWKS 中，验证方必须同时校验 issuer 与 audience）；
  `adminUpdateUser` 的 `status` / `adminNote` 与 `adminRevokeUserSessions`、`AdminUserDetail` 的 `activeSessions` 等补语义描述；
  已知偏差：`AdminUpdateUserRequest.adminNote` 的 `null` 与省略等价（视为未提供、无法清空备注，同 `PATCH /me` 的偏差）；
  请求体至少需一个非 null 字段（`status` 或 `adminNote`），单传 `null` 没有其他字段返回 400 `INVALID_REQUEST`。
- 无新增 path / operation / schema（24 paths / 26 operations / 44 schemas）。

### 8.2 管理员账号与令牌（`internal/admin`）

- **迁移 0006 `admin`** + sqlc 查询（`db/queries/admin.sql`、`admin_users.sql`、`purge.sql` → `internal/store`）。
- **密码**：PBKDF2-HMAC-SHA256（Go 标准库 `crypto/pbkdf2`；600,000 次迭代、16 字节随机盐、32 字节派生密钥；
  格式 `pbkdf2_sha256$<iter>$<b64salt>$<b64key>`，校验常量时间比较）；用户名去空白后归一为小写并须匹配
  `^[a-z0-9][a-z0-9._-]{2,63}$`；密码 12–128 字符且不能全为空白；用户名不存在时做一次等价派生（等时，防耗时枚举用户名）。
- **令牌**：与用户令牌共用同一把 Ed25519 签名密钥与 `kid`（公钥同样出现在用户 `/.well-known/jwks.json` 中，
  **不是**独立的管理端密钥），但 issuer / audience 追加 `-admin` 后缀、TTL 取 `KEPCUP_CONNECT_ADMIN_TOKEN_TTL`（默认 8h）；
  隔离完全依赖 issuer / audience（验证方必须两者都校验）；阶段 2 待办：为管理端使用独立密钥或独立 `kid`（见 §8.8）。
  claim `sid` = `admin_sessions.id`、`sv` = 管理员 `security_version`；
  逐请求核对会话 active 未过期、管理员 active、`sv` 一致（错误码：`TOKEN_EXPIRED` / `INVALID_TOKEN` / `SESSION_REVOKED` /
  `SESSION_EXPIRED` / `ADMIN_DISABLED` / `TOKEN_REVOKED`），并 best-effort 更新 `admin_sessions.last_used_at`。
- **生命周期**：停用 / 重置密码 / 吊销会话都会吊销该管理员全部管理端会话并递增 `security_version`；停用状态不能登录
  （`ADMIN_DISABLED`）；密码错与用户名不存在同为 `INVALID_CREDENTIALS`。
- **CLI**（`cmd/connect admin`）：`create <username> [--display-name] [--password-stdin]`、`login <username> [--password-stdin]`、
  `list`、`reset-password <username> [--password-stdin]`、`disable|enable <username>`、`revoke-sessions <username>`。
  `create` / `reset-password` 未带 `--password-stdin` 时生成 24 位随机密码并只打印一次；`login` 从 stdin 读取一行密码、向
  stdout 打印管理端 access token（过期时间写 stderr），要求配置 `KEPCUP_CONNECT_JWT_PRIVATE_KEY_PATH`（与 serve 同一把密钥，
  开发环境未配私钥时 serve 用进程内临时密钥，CLI 签发无法互通，因此 fail-closed 报错）。CLI 写审计
  `admin.created` / `admin.password_reset` / `admin.disabled` / `admin.enabled` / `admin.sessions_revoked`（`actor_type=system`）。
- **审计**：`admin.login`（`actor_type=admin`）、`admin.login_failed`（`actor_type=anonymous`，不含密码）、管理端 4 个端点写
  `admin.user_updated` / `admin.user_sessions_revoked`（`actor_type=admin`，metadata 不含备注正文、密码、令牌）。
  HTTP 触发的管理员写操作会把请求元信息写入 `audit_log.ip`（可信代理判定后的客户端 IP）与 `user_agent`（经
  `admin.Principal.ClientIP` / `UserAgent` 由 `adminMiddleware` 回填）；CLI 触发的 `admin.created` / `admin.password_reset` /
  `admin.disabled` / `admin.enabled` / `admin.sessions_revoked` 没有 HTTP 客户端，`ip` / `user_agent` 留空。

### 8.3 管理端端点（4 个）与独立风控（`internal/httpapi`）

- **`adminListUsers`**：键集分页（`created_at DESC, id DESC`；游标 = base64(`unixNano|uuid`)，非法游标 400 `details.field=cursor`）；
  `query` 对显示名 / 邮箱 / 手机号 / 第三方用户名 ILIKE 模糊匹配（`% _ \` 转义为字面量，≤100 字符）；`status` 过滤；
  `limit` 默认 20（1–100）；多取一条判断 `nextCursor`；`providers` 去重、`lastSeenAt` = `GREATEST(max(devices.last_seen_at), max(sessions.last_used_at))`。
  参数不合法（`query` 超长 / `status` 非法 / `cursor` 无法解码 / `limit` 越界）一律 400 `INVALID_REQUEST`（`details.field` 指出字段），
  契约已补 400；处理器与其余三个 admin 端点一致地做 `requireAdminPrincipal` 防御性校验（中间件已注入，缺主体则 401）。
- **`adminGetUser`**：用户资料 + 身份（手机号掩码，复用与 `/me/identities` 相同的脱敏规则）+ 设备（`current=false`）+
  `activeSessions`（`status=active` 且未过期未吊销）+ `adminNote`；含软删账号可见（`status=deleted`）；不存在 404 `NOT_FOUND`。
- **`adminUpdateUser`**：至少提供一个非 null 字段（`status` 或 `adminNote`；JSON 的 `null` 与省略等价，都视为未提供，
  单独 `{"adminNote": null}` 返回 400 `INVALID_REQUEST`）；`status` ∈ `active|suspended|deleted`；改为 `suspended` / `deleted` 时同事务吊销该用户
  全部会话与 refresh token 并 `security_version + 1`（既有 access token 立即失效）；`deleted` 写 `deleted_at`，恢复 `active` 清空；
  `adminNote` 去首尾空白且 ≤500 字符；审计 `admin.user_updated`（metadata 记状态迁移与会话吊销，不记备注正文）。
- **`adminRevokeUserSessions`**：吊销全部活跃会话 + refresh token + `security_version + 1`；幂等返回 204；不存在 404；
  审计 `admin.user_sessions_revoked`（metadata 含吊销会话数与新 `security_version`）。
- **中间件**（`adminMiddleware`，仅拦截 `/api/v1/admin` 与 `/api/v1/admin/*`）：① 鉴权失败计数按 IP 固定窗口
  （`KEPCUP_CONNECT_ADMIN_AUTH_FAILURE_LIMIT` 默认 20 / `KEPCUP_CONNECT_ADMIN_AUTH_FAILURE_WINDOW` 默认 5m），达到上限后该 IP
  直接 429 `ADMIN_RATE_LIMITED`，成功鉴权清零；上限 `<= 0` 视为关闭该层风控（零值配置不会把全部管理端请求打成 429；正常加载的配置经 `Validate` 保证为正）；
  计数维度保持 IP——鉴权失败时拿不到可信的管理员身份，若按令牌里未验签的 claim 分桶，攻击者换 claim 即可绕过；
  ② 已认证管理员每分钟请求限流（`KEPCUP_CONNECT_ADMIN_API_RATE_LIMIT_PER_MINUTE` 默认 240），超限 429 `ADMIN_RATE_LIMITED`
  （`Retry-After` + `details.retryAfterSec`）。
  计数为进程内固定窗口（单实例部署；多实例需换共享存储，见 §8.8）。
  **反向代理部署必配 `KEPCUP_CONNECT_TRUSTED_PROXIES`**：默认为空时只信 TCP 来源地址，所有经反代转发的管理端请求会共用代理 IP
  （出现 20 次坏令牌会让全员 429 五分钟，限流与审计 IP 也不准）；
  鉴权通过后 `adminMiddleware` 把解析后的客户端 IP / User-Agent 回填到 `admin.Principal`，供审计使用。
- 用户令牌访问管理端 / 管理端令牌访问用户端点都 401 `INVALID_TOKEN`（issuer / audience 隔离）。
- `authMiddleware` 把 `POST /api/v1/realtime/token` 纳入强制用户 Bearer 的路径。

### 8.4 Realtime token（`internal/realtime`）

- `POST /api/v1/realtime/token`：强制用户 Bearer（会话 / 设备吊销、账号停用、`security_version` 递增后一律拒绝）；
  `clientType` 必须合法；可选 `deviceId` 必须属于当前用户且未吊销（否则 400 `INVALID_REQUEST`，`details.field=deviceId`）。
- 签发 HS256 JWT（`crypto/hmac` + SHA-256），与 Centrifugo `token_hmac_secret_key` 共享 `KEPCUP_CONNECT_CENTRIFUGO_TOKEN_SECRET`；
  claims：`sub`=userId、`channels`=[`user:{userId}`]、`exp`=now+`KEPCUP_CONNECT_CENTRIFUGO_TOKEN_TTL`（默认 1h）、`iat`、`jti` 随机 uuid；
  请求带校验通过的 `deviceId` 时额外写入 `device_id` claim（不带则省略该字段）；
  响应 `token` / `wsUrl`（`KEPCUP_CONNECT_CENTRIFUGO_WS_URL`）/ `expiresAt` / `channels`。
- fail-closed：WS 地址或密钥为空时不构造签发器 → 503 `SERVICE_UNAVAILABLE`；生产 `ValidateForServe` 要求密钥非空且 WS 地址以
  `wss://` 开头。`Issuer.Verify` 供测试与阶段 2 订阅校验复用。

### 8.5 `jobs purges`（`internal/purge` + `cmd/connect jobs purges`）

- `kepcup-connect jobs purges [--retention 24h] [--batch 1000]`：删除 `auth_codes` / `auth_flows` / `otp_codes` /
  `captcha_challenges` / `refresh_tokens` 中 `expires_at < now - retention` 的行，以及 `auth_rate_limits` 中
  `created_at < now - retention` 的行。
- `--retention` 下限 24h（OTP / 图形验证码的 24 小时限流窗口依赖这些流水）；`--batch` 1–10000；每批按主键子查询 `DELETE`
  固定行数、单条语句自动提交（短事务），循环至清空；条件走已有 `expires_at` / `created_at` 索引；幂等；任一批失败立即返回已完成
  统计与错误（已提交批次不回滚，重跑幂等）。输出每表删除行数、批次数与总数。
- CLI 层显式校验 `--retention`（< 24h 拒绝）与 `--batch`（1–10000，`0` / 负数 / 超上限拒绝），不再依赖 `purge.Run` 的零值默认
  （库层把 `0` 当默认值，会让 `--batch 0` / `--retention 0s` 静默变成默认值而不是报错），错误信息直接指出允许范围；
  `purge.Run` 作为库仍拒绝越界值（`TestRunRejectsBadOptions`）。
- 说明：`refresh_tokens` 清理后，已过保留期的旧 refresh token 重放只得到 401 `INVALID_REFRESH_TOKEN`，
  不会再触发会话家族吊销（行已被删）；`admin_sessions` 与 `audit_log` 当前不在清理范围（体量小、审计需留痕），后续按需补。

### 8.6 配置项（`KEPCUP_CONNECT_*`）

- 新增：`ADMIN_TOKEN_TTL`（默认 8h）、`ADMIN_API_RATE_LIMIT_PER_MINUTE`（240）、`ADMIN_AUTH_FAILURE_LIMIT`（20）、
  `ADMIN_AUTH_FAILURE_WINDOW`（5m）；已有的 `CENTRIFUGO_WS_URL` / `CENTRIFUGO_TOKEN_SECRET` / `CENTRIFUGO_TOKEN_TTL`（1h）
  在步骤 D 生效。示例见 `apps/connect/deploy/connect.env.example`。
- `TRUSTED_PROXIES` 在反向代理后是**生产必配**（`apps/connect/deploy/connect.env.example`、README 与本节均已标明）：
  默认空时忽略 `X-Forwarded-For` / `X-Real-IP`，所有经代理的请求共享代理 IP，会让短信 / OAuth / 管理端失败计数按代理 IP 合并，
  且审计 / 会话记录写的是代理 IP；直连部署（无前置代理）保持为空即可。
- `Validate` 校验上述新增项为正、非空的 `CENTRIFUGO_WS_URL` 必须是合法 `ws://` / `wss://` URL；生产 `ValidateForServe`
  新增 `CENTRIFUGO_TOKEN_SECRET` 非空与 `CENTRIFUGO_WS_URL` 必须 `wss://`。

### 8.7 验证

- `gofmt -l .` 干净；`go vet ./...`、`go build ./...` 通过；`go test -count=1 ./...`（真实 PostgreSQL 18.6，临时库用后 DROP）全绿；
  `-race` 跑 `internal/admin` / `internal/realtime` / `internal/purge` / `internal/httpapi` 通过；真实二进制冒烟
  （`migrate up` → `admin create` / `admin login` → `serve` → `admin/users` / `realtime/token` / `jobs purges`）。
- 新增测试：`internal/admin` 单测（PBKDF2 往返与非法格式、密码策略、随机密码、管理员 / 用户令牌互不通用、游标与 LIKE 转义）；
  `internal/realtime` 单测（签发 / 校验 / 过期 / 篡改 / 换密钥 / 未配置 fail-closed）；`internal/purge` 集成测试（各表清理、分批、
  幂等、保留期下限与自定义保留期）；`internal/httpapi` 集成测试（用户管理全流程与审计、软删 / 恢复、管理端鉴权生命周期、
  限流与失败计数、realtime token 签发与吊销 / 停用联动、未配置 fail-closed）；`internal/migrations` 补 0006 表与约束断言；
  `internal/config` 补新配置项与生产校验。
- `apps/connect/scripts/sync-openapi.sh --check`、`pnpm connect:contracts:check`、`@kepcup/shared` typecheck 与测试、prettier 通过。

### 8.8 与契约的偏差 / 遗留

- 契约偏差：`AdminUpdateUserRequest.adminNote` 传 `null` 与省略等价（无法清空备注，已在契约注明）；管理端**没有**登录 HTTP 端点
  （步骤 D 的契约未包含），管理端 access token 由运维 CLI `admin login` 签发（阶段 1 收尾已补管理端登录会话 / 管理员账号 / 审计日志端点，见 §10；CLI 保留）。
- 管理端限流与鉴权失败计数为进程内固定窗口（单实例部署）；多实例部署时每个实例独立计数，需换共享存储（Redis / PG），或以入口网关限流作为生产兜底。
- 管理端令牌与用户令牌共用同一把 Ed25519 签名密钥与 `kid`，隔离依赖 issuer / audience（不是独立密钥，公钥同样出现在用户 JWKS 中）。
- Centrifugo 仅签发连接令牌（HS256）并以单元测试校验签名 / claims，未部署真实 Centrifugo 进程联调；阶段 2 接入真实 IM 频道与订阅校验。
- 真实短信 / 图形验证码供应商仍未接入（同 §6 遗留）；OAuth 仅 mock provider 验证（同 §7.4）。

### 8.9 步骤 D 复审遗留 10 条 P3 补充（2026-12-28）

步骤 D 的独立只读复审（由外层派发的独立复审任务完成）结论为「可提交，无 P0/P1/P2」，遗留 10 条 P3，逐条落实如下：

1. **`adminListUsers` 防御性校验**：处理器补 `requireAdminPrincipal`（与其余三个 admin 端点一致；缺主体返回 401 `UNAUTHORIZED`）。
2. **契约补 400**：`adminListUsers` 补 400 `BadRequest` 与 description（`query` / `status` / `cursor` / `limit` 不合法时返回 400
   `INVALID_REQUEST`，`details.field` 指出字段），实现与契约对齐；TS / Go 生成物与副本同步。
3. **`adminNote: null` 语义**：`{"adminNote": null}` 单独提交时与省略等价（视为未提供）→ 因缺少非 null 字段返回 400 `INVALID_REQUEST`；
   契约 `AdminUpdateUserRequest` 写明「至少一个非空字段、省略或 null 视为未提供」；补集成测试。
4. **管理端写操作审计带 IP / UA**：`admin.Principal` 新增 `ClientIP` / `UserAgent`，由 `adminMiddleware` 用可信代理解析后的
   请求元信息回填；`admin.user_updated` 与 `admin.user_sessions_revoked` 的 `audit_log.ip` / `user_agent` 不再留空；
   补集成断言。CLI 触发的 `admin.created` 等无 HTTP 客户端，保持留空（见 §8.2）。
5. **`TRUSTED_PROXIES` 运营放大风险**：在 README、`deploy/connect.env.example`、本节 §8.6 明确反代后生产必配；
   失败计数维度保持 IP 并写明理由（见 §8.3：鉴权失败拿不到可信身份，按未验签 claim 分桶可被绕过）。
6. **零值配置 `AuthFailureLimit <= 0`**：`adminMiddleware` 改为仅当 `limit > 0` 时检查失败计数（零值配置不再全员 429）；
   补单测（`limit=0` 时连续坏令牌均 401；`limit>0` 仍按上限 429）。
7. **管理端令牌共用密钥的表述**：§8.1 / §8.2 / OpenAPI `info.description` 与 `AdminBearerAuth` 统一改为准确表述
   （同一签名密钥与 `kid`、公钥同样出现在用户 JWKS、隔离靠 issuer / audience、验证方必须两者都校验）；
   阶段 2 待办记入 §8.8（管理端独立密钥或独立 `kid`）。
8. **realtime token 的 `deviceId`**：校验通过的设备 id 写入 connect token 的 `device_id` claim（未带则省略）；
   契约 description 同步；阶段 2 待办记入 §8.8（基于设备 claim 的设备级吊销与订阅校验）。
9. **CLI 与注释 / 文档收口**：`jobs purges --batch 0` / 越界与 `--retention < 24h` / `0s` 在 CLI 层显式拒绝并给出清晰报错
   （`parsePurgeFlags` + 单测 `cmd/connect/main_test.go`）；`router.go` 清理「501 NOT_IMPLEMENTED」过时注释；
   §8.5 补说明（refresh token 过保留期重放只 401、不触发家族吊销；`admin_sessions` / `audit_log` 不在清理范围）；
   §8.8 阶段 2 待办补「Centrifugo connect token 订阅声明字段（`channels` 或新版 `subs`）需与真实 Centrifugo 版本联调确认」。
10. **事实一致**：`docs/dev/PROGRESS.md` 与本条记录修正为「外层派发的独立只读复审任务」（非任务内子代理），并记录本次 P3 补充提交。

阶段 2 待办（累计记入 §8.8）：① 管理端独立签名密钥或独立 `kid`；② connect token 订阅声明字段（`channels` / 新版 `subs`）与真实
Centrifugo 版本联调确认；③ 把 `device_id` 用于设备级吊销与订阅校验；④ `admin_sessions` / `audit_log` 清理策略按需补。
（以上 4 项均已由阶段 2 步骤 8 落地，见 §11.12 步骤 8 实施记录。）

## 9. 阶段 1 · Web Console（运维控制台，2026-12-28）

阶段 1 收尾（见 §10）后为纯运维控制台：只给运维人员使用，不提供普通用户注册 / 登录 / 个人资料等 C 端界面；
位于私有嵌套仓 `apps/connect/web/`（随私有仓管理，不对外分发），完整使用与部署说明见 `apps/connect/web/README.md`。
宿主仓仅通过本设计文档与占位 README 说明其存在。

### 9.1 技术与形态

- React 19 + TypeScript 5.9 + Vite 8 + React Router 7 + `@astryxdesign/core` 0.7.36（`theme-neutral` 经 `defineTheme`
  扩展为 `connectTheme`）+ lucide-react；契约类型由 `openapi-typescript` 从 `apps/connect/api/openapi.yaml` 生成
  `src/api/schema.d.ts`（`npm run check:api` 校验同步）。
- 布局参考 Cloudflare Dash：左栏分组导航（⌘K / Ctrl+K 导航搜索、可折叠、移动端抽屉）+ 细顶栏（健康状态轮询、主题切换、
  当前管理员 / 退出）+ 卡片内容区；完整适配浅色 / 深色 / 跟随系统。
- 会话与令牌：只使用管理端令牌（admin token），存当前标签页 `sessionStorage`
  （`kepcup.connect.console.admin-token.v1`）；不保存任何用户令牌、不做用户 token 刷新。`/login` 为运维管理员账号密码登录
  （`POST /api/v1/admin/session`），收到 401（令牌过期 / 会话被吊销 / 管理员被停用）时清理令牌并回登录页；退出调用
  `DELETE /api/v1/admin/session`。
- 阶段 1 收尾删除：全部普通用户页面（短信 / OAuth 登录、第三方 OAuth 回调、账号资料、身份与绑定、设备、会话、实时令牌、
  用户概览）及前端用户令牌会话 / refresh 轮换 / 跨标签锁逻辑；OAuth 区域判定随之删除。
- 图形验证码已移除（见文末「图形验证码移除」）。

### 9.2 能力覆盖（运维面）

| 路由 | 页面 | 覆盖能力 |
| --- | --- | --- |
| `/login` | 管理员登录 | 用户名 + 密码登录（`POST /api/v1/admin/session`），登录后进入控制台 |
| `/` | 概览 | `GET /healthz`、当前管理员信息（`GET /api/v1/admin/me`）与常用入口 |
| `/users` | 用户管理 | 注册用户列表（搜索 / 状态过滤 / 游标分页；请求带 `AbortController` 与序号防竞态） |
| `/users/:userId` | 用户详情 | `GET` / `PATCH`（状态 active / suspended / deleted 与备注）/ `revoke-sessions`；`activeSessions` 缺省按 0 兜底 |
| `/audit-logs` | 审计日志 | `GET /api/v1/admin/audit-logs`（游标分页 + 过滤，具体字段以契约为准） |
| `/admins` | 管理员账号 | 管理员列表 / 创建 / 禁用 / 启用 / 重置密码 / 吊销会话（`/api/v1/admin/admins` 系列） |
| `/settings` | 设置 | 主题模式、接口基址与本地联调提示、退出登录 |

可访问性：移动端侧栏抽屉支持 Esc 关闭、打开时焦点移入抽屉并圈定 Tab 焦点、遮罩为可聚焦语义的关闭按钮（`aria-label`）；
折叠侧栏时快捷键先展开再聚焦搜索框；快捷键标签按平台显示 ⌘K / Ctrl+K。

### 9.3 部署约束

- **必须同源部署**：Go connect 服务未实现 CORS。静态站点与 `/api/`、`/.well-known/`、`/healthz` 置于同一 origin，
  由反向代理（Nginx / Caddy 等）转发到 connect 服务；SPA 未命中路由回退到 `index.html`。
- 构建期环境变量：`VITE_CONNECT_API_BASE`（默认留空表示同源，不可指向跨源地址）。开发 / 预览由 Vite 代理到
  `KEPCUP_CONNECT_DEV_TARGET`（默认 `http://localhost:8080`）。
- 控制台只服务运维人员：建议置于内网或加访问控制（IP 白名单 / 反代鉴权），不直接对公网开放；无普通用户注册入口。

### 9.4 验证

- 收尾调整完成后需跑：`npm run check:api`、`npx tsc --noEmit`、`npm test`、`npx prettier --check .`、
  `npx astryx doctor`、`npm run build` 全绿。
- 单元测试覆盖：管理员登录 / 登出 / 401 清理令牌、用户列表与详情操作、审计日志分页过滤、管理员账号管理、客户端副本
  parity、`CONSOLE_APP_VERSION` 与 `package.json` 一致性。

### 9.5 遗留 / 待办

- 多标签页与移动端抽屉焦点行为尚未做真机浏览器实测（单测在 Node 环境以 fake storage / 手动触发 `storage` 事件覆盖）。
- CI 的 `astryx doctor` 步骤需在 `apps/connect/.github/workflows/ci.yml` 补上（本包 `package.json` 已提供
  `npm run doctor`）。
- 阶段 1 服务端已知限制同 §8.8；阶段 2 再补官方 IM 服务运营管理页面（见 §11）。

---

## 10. 阶段 1 收尾：定位纠偏与去 C 端化（2026-12-28）

阶段 1 复核发现偏差：Connect 原设计为「C 端公共平台」，控制台做成了任何人都能注册登录的用户中心。按用户明确目标修正：
Connect 是**管理 KepCup 注册用户与官方服务的运维控制台 + 服务后台**；控制台只给运维人员使用，不需要普通用户登录；
普通用户的注册 / 登录 API 保留，供 KepCup 客户端注册登录（用户已拍板）。

### 10.1 边界

- **保留**：普通用户侧后端 API 全部保留（`/api/v1/auth/*` 短信验证码、OAuth 5 家、令牌交换 / 刷新 / 登出，
  `/api/v1/me/*` 资料 / 身份绑定 / 设备 / 会话，`/api/v1/realtime/token`），供 KepCup 客户端调用；用户侧契约不变。
- **移除**：Web Console 中全部普通用户界面（短信 / OAuth 登录、OAuth 回调、账号资料、身份绑定、设备、会话、实时令牌、
  用户概览）及前端用户令牌会话逻辑。
- **新增 / 强化**：控制台只走管理端令牌（admin token）；`/login` 改为运维管理员账号密码登录；控制台补审计日志查看与
  管理员账号管理。
- **不做**：不做 C 端 Web 界面、不做普通用户自助门户；图形验证码已整条移除（见文末），用户登录只保留短信验证码 /
  OAuth / 令牌。

### 10.2 后端管理端 HTTP 端点（补齐，与契约同步）

- `POST /api/v1/admin/session`：用户名 + 密码换 admin access token（写 `admin.login` / `admin.login_failed` 审计，
  纳入管理端限流）。
- `GET /api/v1/admin/me`：当前管理员信息（用户名、显示名、会话过期时间等，不含密码哈希）。
- `DELETE /api/v1/admin/session`：登出并撤销当前管理端会话（`admin_sessions` 置 revoked）。
- `GET /api/v1/admin/audit-logs`：审计日志查询，游标分页 + 过滤（动作 / 操作者 / 时间范围等，具体字段以契约为准）。
- `/api/v1/admin/admins` 系列：管理员列表、创建、禁用、启用、重置密码、吊销会话（需已认证管理员；权限边界以契约为准）。
- 既有 4 个用户管理端点（`adminListUsers` / `adminGetUser` / `adminUpdateUser` / `adminRevokeUserSessions`）保留。
- 运维 CLI `kepcup-connect admin ...` 保留，用于首次初始化管理员（无管理员时无法经 HTTP 登录）与应急操作。

### 10.3 Web Console 去 C 端化

- 删除普通用户相关页面、路由、组件与 hooks；删除前端用户令牌存储 / 刷新 / 跨标签锁与 OAuth 区域判定逻辑；
  契约生成类型仍保留用户侧 schema（供客户端使用，控制台不引用）。
- 保留并强化运维能力：管理员登录（`/login`）、注册用户管理（列表 / 详情 / 状态 / 备注 / 吊销会话）、审计日志、
  管理员账号管理、设置。页面与能力见 §9.2。
- 仍同源部署、无 CORS；建议内网或加访问控制，不直接对公网开放。

### 10.4 后续阶段重定

- **阶段 2 官方 IM 服务 + 客户端聊天 + 运营管理面**：服务端提供单聊 / 群聊（成员、角色、公告、系统消息）/ 图片文件附件 /
  投递 / 多端同步 / 离线推送 / 审核举报；KepCup 客户端（宿主仓）实现聊天界面与本地缓存（SQLite 存消息文本与元数据、
  附件落盘）；控制台只做 IM 运营页（会话 / 消息查询、附件查看、禁言 / 封禁、举报与内容审核、官方账号、服务开关与配额），
  不做 C 端聊天界面；详细方案见 §11。
- **阶段 3 已取消**：原规划的阶段 3（多真人 + 多端 Bot 协作）已于 2026-12-29 取消，不再实施（与 §2 一致）。
- **后续阶段按具体需求再立项**：本轮起不再预设其它阶段；遇到具体需求时再单独出方案（数据模型、契约与实施拆分）。

---

## 图形验证码移除（2026-12-28）

阶段 1 复核确认：短信登录 / 手机号绑定链路已有手机短信验证码，图形验证码属于重复校验，整条链路移除。

- 后端：删除 `/api/v1/auth/captcha`、`CAPTCHA_REQUIRED` / `CAPTCHA_INVALID` / `CAPTCHA_RATE_LIMITED` 错误码与 `details.captchaRequired`、`CaptchaGenerator` / `DevCaptchaGenerator`、captcha 相关配置项（`KEPCUP_CONNECT_SMS_CAPTCHA_PROVIDER`、`KEPCUP_CONNECT_CAPTCHA_TTL`、`KEPCUP_CONNECT_CAPTCHA_MAX_ATTEMPTS`、`KEPCUP_CONNECT_SMS_CAPTCHA_AFTER_SENDS`、`KEPCUP_CONNECT_CAPTCHA_IP_HOURLY_LIMIT`）与 `captcha_challenges` 清理任务；`SendSMS` 只受重发间隔、手机号 / IP 小时与日配额约束，IP advisory lock 命名空间改为 `sms_send_ip`（与 `sms_send_phone` 多键按数值升序获取）。
- 迁移：新增 `0007_drop_captcha` 删除 `captcha_challenges` 表及其索引（`down` 恢复 0004 之后的结构）；0003 / 0004 历史迁移不改。
- 契约：权威源 `packages/shared/src/connect/openapi.yaml` 移除 `/api/v1/auth/captcha`、`CaptchaChallenge` 与 `sendSmsCode` 的 `captchaToken` 字段（当前 23 paths / 25 operations / 43 schemas）；同步重新生成宿主 `generated/openapi.ts`、Go `internal/httpapi/openapi.gen.go` 与 Web `src/api/schema.d.ts`。
- Web Console：登录页与身份绑定页移除图形验证码输入 / 图片 / 刷新 / 错误提示与 `captchaToken` 传参；删除 `CaptchaImage`、`lib/captcha.ts`、相关单测与样式；同步 `apps/connect/README.md`、`web/README.md`、`deploy/connect.env.example`。
- 验证：`go build ./...`、`go vet ./...`、`go test ./...`（含临时 PostgreSQL 集成测试）、`scripts/sync-openapi.sh --check`、Web `check:api` / `typecheck` / `test` / `build` / `format:check` 通过；dev 环境应用迁移 0007 后 `POST /api/v1/auth/captcha` 返回 404、`POST /api/v1/auth/sms/send` 返回 202，Playwright 实测登录页 / 身份绑定页无图形验证码元素且短信发送流程正常。

---

## 阿里云短信通道（Aliyun Dysmsapi，2026-12-28）

桌面端「设置 → 个人资料」新增 KepCup Connect 手机验证码登录入口（已存在账号即登录，不存在则创建后登录），
验证码服务由阿里云短信服务提供；Connect 后端补齐 `KEPCUP_CONNECT_SMS_PROVIDER=aliyun` 通道
（此前 `internal/sms` 只有开发用 `log` 通道）。

### 配置（`internal/config`）

- `KEPCUP_CONNECT_SMS_PROVIDER`：`log`（默认，开发）/ `aliyun`；其它值启动校验报错。生产环境不得为 `log`（既有约束不变）。
- provider=`aliyun` 时必填（缺失直接启动校验报错，**所有环境 fail-closed**）：
  - `KEPCUP_CONNECT_SMS_ALIYUN_ACCESS_KEY_ID`
  - `KEPCUP_CONNECT_SMS_ALIYUN_ACCESS_KEY_SECRET`
  - `KEPCUP_CONNECT_SMS_ALIYUN_SIGN_NAME`
  - `KEPCUP_CONNECT_SMS_ALIYUN_TEMPLATE_CODE`
- 可选：`KEPCUP_CONNECT_SMS_ALIYUN_REGION_ID`（默认 `cn-hangzhou`）、
  `KEPCUP_CONNECT_SMS_ALIYUN_ENDPOINT`（默认 `https://dysmsapi.aliyuncs.com/`，仅测试 / 私有代理时覆写，须为 http(s) URL）。
- 校验错误只列环境变量名，不回显密钥值。AK / Secret 只经部署环境变量注入，不入库、不入仓、不写入日志。

### 账号内可用签名与模板（2026-12-28 只读查询）

使用阿里云 OpenAPI 工具在 `cn-hangzhou` 只读查询 `QuerySmsSignList`（RequestId `01A2BD6D-0D8F-5DF1-BD1C-D6E30C59563B`）
与 `QuerySmsTemplateList`（RequestId `01A2BD6D-10D9-5F04-B743-686A6AEBC7D5`）：

- 签名（均 `AUDIT_STATE_PASS`，业务类型「通用类型」）：「上海万拓教育科技」、「万拓教育」。
- 模板（均 `AUDIT_STATE_PASS`，`TemplateType=2` 验证码，变量统一为 `${code}`）：
  - 登录 / 注册通用候选：`SMS_174880668`（登录确认验证码：`验证码${code}，您正在登录，若非本人操作，请勿泄露。`）、
    `SMS_174880669`（身份验证验证码：`验证码${code}，您正在进行身份验证，打死不要告诉别人哦！`）、
    `SMS_174880666`（用户注册验证码：`验证码${code}，您正在注册成为新用户，感谢您的支持！`）。
  - 其它可用：`SMS_208640769`（绑定手机号）、`SMS_174880667`（登录异常）、`SMS_174880665`（修改密码）、`SMS_174880664`（信息变更）。
- 配置示例（值仅为示例，密钥用环境注入）：
  `KEPCUP_CONNECT_SMS_PROVIDER=aliyun`、`KEPCUP_CONNECT_SMS_ALIYUN_SIGN_NAME=上海万拓教育科技`、
  `KEPCUP_CONNECT_SMS_ALIYUN_TEMPLATE_CODE=SMS_174880668`、`KEPCUP_CONNECT_SMS_ALIYUN_REGION_ID=cn-hangzhou`。

### 请求参数映射与签名（`internal/sms/aliyun.go`）

- `AliyunSender` 实现 `Sender` 接口，`Name()` 返回 `aliyun`；`sms.NewSender(Options)` 按 provider 构造（`log` / `aliyun`）。
- 调用 `SendSms`（Dysmsapi `2017-05-25`，RPC 风格，`POST` 到端点，`application/x-www-form-urlencoded`）：
  `Action=SendSms`、`Version=2017-05-25`、`Format=JSON`、`AccessKeyId`、`SignatureMethod=HMAC-SHA1`、
  `SignatureNonce`（随机）、`Timestamp`（UTC `2006-01-02T15:04:05Z`）、`SignatureVersion=1.0`、`RegionId`、
  `PhoneNumbers`、`SignName`、`TemplateCode`、`TemplateParam={"code":"<验证码>"}`、`Signature`。
- 签名：Go 标准库实现 HMAC-SHA1（不引入新依赖）。参数按 key 升序，key / value 按阿里云 RFC 3986 规则编码
  （仅 `A-Z a-z 0-9 - _ . ~` 不编码，空格编码 `%20`，UTF-8 字节 `%XX` 大写）；`StringToSign = POST&%2F&percentEncode(canonicalQuery)`，
  `Signature = Base64(HMAC-SHA1(AccessKeySecret + "&", StringToSign))`。
- **手机号格式转换**：Connect 内部手机号为 E.164（`+8613800000000`）；按官方 `PhoneNumbers` 文档（国内接受 `+`/`+86`/`0086`/`86`/无前缀，
  国际为区号+号码），发送前去掉前导 `+` 并校验纯数字 6–15 位，国内 / 国际统一为 `8613800000000` / `85212345678`。
- 响应判定：HTTP 200 且 JSON `Code == "OK"` 为成功（读取 `BizId` / `RequestId`）；否则返回错误，包含
  HTTP 状态、`Code` / `Message` / `RequestId`，不含 AccessKey、Secret 与签名。HTTP 超时默认 10s，可注入 `http.Client` / 端点便于测试。
- **日志与脱敏**：成功日志只记脱敏手机号（`MaskPhone`，如 `+86 138****0000`）、用途、签名、模板、`BizId`、`RequestId`，
  不记验证码明文、完整手机号、AccessKey / Secret / 签名；请求错误清洗掉带 URL 查询的 `*url.Error` 外层，避免泄露凭据。
- 测试：`internal/sms` 覆盖签名 / 编码确定性断言、httptest 假端点入参（含 `TemplateParam`、手机号转换、`Signature`）、
  成功 / `Code != OK` / HTTP 500 / 非法 JSON / 超时 / 构造期配置缺失；`internal/config` 覆盖默认值、覆盖项、缺项 fail-closed、
  未知 provider、非法端点、生产 `SMS_PROVIDER` 规则。

---

## 11. 阶段 2 设计：官方 IM 服务 + 客户端聊天与本地缓存 + 运营管理面（已实施）

> 实施状态（2026-12-29）：步骤 1（服务端 IM 核心 + 用户侧 IM API）、步骤 2（附件存储与上传下载）、步骤 3（审核 / 举报 / 官方账号 / 运营 admin API）、步骤 4（实时投递 + 多端同步 + 离线推送）、步骤 5（Web Console 运营页）、步骤 6（客户端加密 SQLite 缓存与同步层）、步骤 7（客户端聊天 UI 与本地联调）、步骤 8（阶段 1 遗留硬化 + 真实 Centrifugo 联调 + 迁移 `0013_ops_hardening`）均已完成——阶段 2 步骤 1–8 全部完成（步骤 8 见下方实施记录）。

> 目标：在阶段 1 用户账号管理的基础上，提供类似微信的即时通讯能力——单聊 + 群聊、文本 / 图片 / 文件消息；聊天数据权威保存在服务端，KepCup 客户端本地缓存消息并保存文件（SQLite 管理消息文本与元数据，图片 / 文件存本地路径、不进数据库）；Web Console 提供只给运维人员使用的 IM 运营管理面。
> 交付范围：① 服务端（`apps/connect`）IM 全套 API 与存储（含附件、实时提示、推送、审核举报、运营 API）；② KepCup 客户端（宿主仓 `apps/desktop` / `apps/mobile` + 共享包）聊天界面与本地存储 / 同步层——本文档只定服务端契约与客户端本地存储 / 同步约定，聊天 UI 交互细则另出设计；③ Web Console 运营页。
> 方案基于阶段 1 现状（迁移 0001–0007、`internal/{httpapi,auth,admin,realtime,config,purge,store}`、`api/openapi.yaml`、`web/src` 路由 `/admin*` 与 `/settings`）细化。

### 11.1 边界与复用

**服务端交付（`apps/connect`）**

- 用户侧 IM API `/api/v1/im/*`（Bearer 用户令牌，纳入 `authMiddleware` 强制鉴权路径；群头像公开读取端点 `GET .../avatar` 除外）：单聊（direct）、群聊（group，含建群 / 邀请与移除成员 / 退群 / 群主与管理员角色 / 群主转让 / 改群名头像公告 / 群头像上传与公开读取 / 系统消息）、文本 / 图片 / 文件消息、附件上传与鉴权换取预签名下载 URL、撤回、已读位、多端同步、举报、设备推送令牌。
- 管理侧 IM API `/api/v1/admin/im/*`（管理端令牌，纳入 `adminMiddleware` 的鉴权 / 限流 / 审计 IP·UA）：会话与消息查询 / 下架、附件元数据查看与鉴权换取预签名下载 URL、举报审核、审核记录、禁言 / 封禁、官方账号、服务开关与配额。
- 实时：复用 `internal/realtime`（HS256 connect token）与 Centrifugo 作为**同步提示**投递通道；权威状态（消息正文、会话、成员、游标）永远在 PostgreSQL，附件二进制在阿里云 OSS（`local` 仅本地 dev / 测试），**绝不入 PostgreSQL**。
- 复用阶段 1：`users` / `devices`（已有 `push_token` / `push_token_updated_at` 列与活跃设备唯一索引 `devices_push_token_key`）/ `audit_log` / `admin_users` / `admin_sessions`、access token 的 `did` claim（发送设备）、可信代理解析后的 IP 与审计 actor 体系。
- 新增模块：`internal/im`（会话 / 成员 / 群聊 / 消息 / 同步 / 限流配额服务）、`internal/blob`（附件二进制存储抽象，正式实现为阿里云 OSS，本地目录仅用于 dev / 测试）、`internal/moderation`（文本审核 provider，一期仅 `local` 关键词规则）、`internal/push`（推送 provider 与 worker）；`db/queries/im_*.sql` + `sqlc generate`。

**客户端交付（宿主仓 KepCup 桌面端 / 移动端，不在 `apps/connect`）**

- 聊天 UI（会话列表、聊天窗口、图片 / 文件消息、系统消息、撤回 / 已读 / 失败重试、下载进度等）另行设计；本方案只约定客户端本地存储结构、缓存与同步协议、发送 / 接收 / 附件下载流程（见 §11.11）。
- 本地以 SQLite 管理会话 / 消息 / 游标 / outbox（只存文本与元数据）；图片 / 文件落盘到应用数据目录，SQLite 只存相对路径与元数据，**不存 BLOB**（2026-12-29 用户明确要求）。
- 客户端只调用 Connect 公开 API 与 Centrifugo 提示通道，不直连数据库；附件下载凭 Connect 鉴权签发的短时效预签名 URL 直连阿里云 OSS（见 §11.3）。

**Web Console**：只做运维页面（见 §11.10），不提供任何 C 端聊天界面，也不能以普通用户身份发消息。

**本期不做**：音视频 / 语音消息、端到端加密、全员广播、多租户 / 团队角色、消息编辑 / 转发 / 朋友圈、客户端直传对象存储（上传仍经 connect 中转；预签名 URL 仅用于下载）；后续按具体需求再立项。

**IM 与账号状态的关系**：IM 封禁 / 禁言只作用于 IM 写操作，不改变 `users.status`、不影响登录与令牌；管理员仍可另行 `suspended` 账号（阶段 1 能力，会吊销会话使 IM 的 Bearer API 一并失效）。IM 读取与 `GET /im/sync` 在封禁 / 禁言时仍可用（历史可读、可同步）；发送消息、上传附件、创建会话、拉人入群、改群信息被拒（举报与附件下载保留可用）。

### 11.2 数据模型（迁移从 `0008` 起）

约定沿用 0001–0007：uuid 主键 `gen_random_uuid()`、`timestamptz`、`text` 状态列 + CHECK、`set_updated_at()` 触发器、部分唯一索引、每张表配 `.down.sql`；改库后跑 `sqlc generate` 并提交 `internal/store`。

**迁移 `0008_im_core`**（步骤 1）

| 表 | 关键字段 | 约束 / 索引 | 说明 |
| --- | --- | --- | --- |
| `im_conversations` | `id`, `type` ∈ direct/group/official, `direct_key`, `title`, `avatar_url`, `announcement text`（群公告，≤500 字符，可空）, `owner_user_id`, `status` ∈ active/dissolved, `last_seq bigint`, `last_message_at`, `last_message_id`, `member_count` | 部分唯一索引 `(direct_key) WHERE type IN ('direct','official')`；索引 `(status, last_message_at DESC)` | `direct_key`：direct 为 `min(uuid):max(uuid)`，official 为 `official:{accountId}:{userId}`；会话内消息序号由事务内 `UPDATE ... SET last_seq = last_seq + 1 RETURNING` 分配；群聊 `title` / `avatar_url` / `announcement` 由 owner / admin 修改并产生 system 消息（见 §11.2 群聊规则） |
| `im_conversation_members` | `conversation_id`, `user_id`, `role` ∈ owner/admin/member, `status` ∈ active/left/removed, `last_read_seq bigint NOT NULL DEFAULT 0`, `last_read_at`, `joined_at`, `left_at`, `muted_until` | PK `(conversation_id, user_id)`；索引 `(user_id, status)` | 未读数 = `GREATEST(last_seq - last_read_seq, 0)`；入群时 `last_read_seq` 置为当前 `last_seq` |
| `im_messages` | `id`, `conversation_id`, `seq bigint`, `sender_type` ∈ user/official/system, `sender_user_id`, `sender_official_account_id`, `message_type` ∈ text/image/file/system, `body text`（text 正文；image/file 可选 caption），`attachment_id uuid`（image/file 必填，FK `im_attachments`），`payload jsonb`（仅 system：`{event, ...}` 结构化字段，body 为空）, `client_msg_id`, `sender_device_id`, `reply_to_id`, `audit_status` ∈ pending/passed/blocked/rejected, `recalled_at`, `recalled_by`, `deleted_at`, `deleted_by_admin_id`, `created_at` | 唯一 `(conversation_id, seq)`；部分唯一 `(conversation_id, sender_user_id, client_msg_id) WHERE client_msg_id IS NOT NULL`；部分唯一 `(attachment_id) WHERE attachment_id IS NOT NULL`（一条附件只被一条消息引用）；索引 `(conversation_id, seq DESC)`、`(sender_user_id, created_at DESC)`、`(created_at)` | 发送幂等靠 `client_msg_id`；`system` 只能服务端生成（不能经用户 API 发送）；`audit_status=blocked` 的行只给运维看、不扇出；`deleted_at` 为管理员下架 / 用户撤回软删；撤回 / 下架时同步将附件置 `deleted`（见 §11.3） |
| `im_user_cursors` | `user_id PK`, `last_seq bigint NOT NULL DEFAULT 0`, `updated_at` | — | 每账号单调游标（同步事件序号分配器，事务内 `UPDATE ... RETURNING`） |
| `im_user_events` | `user_id`, `seq bigint`, `event_type` ∈ message.created / message.recalled / conversation.updated / conversation.member_changed / conversation.read, `conversation_id`, `message_id`, `payload jsonb`, `created_at` | PK `(user_id, seq)`；索引 `(user_id, seq)`、`(created_at)` | 每账号按序事件流（多端同步源）；消息扇出时在同一发送事务内为全部 active 成员（含发送者本人账号）各分配一条；多成员分配按 `user_id` 升序加锁避免死锁 |
| `im_user_restrictions` | `user_id PK`, `mute_until`, `mute_reason`, `banned_at`, `banned_until`（NULL 且 `banned_at` 非空 = 永久）, `ban_reason`, `updated_by_admin_id`, `updated_at` | FK `users(id) ON DELETE CASCADE` | 账号级禁言 / 封禁；到期按时间即时失效，不需定时任务 |
| `im_user_usage_daily` | `user_id`, `day date`, `sent_count`, `group_created_count`, `uploaded_bytes bigint NOT NULL DEFAULT 0`, `attachment_count int NOT NULL DEFAULT 0`, `updated_at` | PK `(user_id, day)` | 日配额计数（发送、建群、附件上传字节数与附件数），发送 / 上传事务内 upsert 原子递增 |

- 并发约束：1:1 / official 会话创建靠 `direct_key` 部分唯一索引 + 23505 冲突回查（与阶段 1 同号建号兜底一致）。

**群聊能力（服务端规则，步骤 1 落地）**

- 建群：`POST /im/conversations {type:group, title, memberUserIds}`，创建者为 `owner`，初始成员（含创建者）≤ 成员上限（默认 200）；写入一条 `system` 消息（`payload.event=group_created`）；受日建群配额与 `im.group_create_enabled` 约束。
- 成员：`POST .../members` 邀请（owner / admin；受成员上限与目标账号状态 / 封禁校验，成功写 `member_joined` system 消息并初始化入群者 `last_read_seq = 当前 last_seq`）；`DELETE .../members/{userId}` 移除（owner / admin，不能移除 owner；成功写 `member_removed` system 消息并给被移除者扇出 `conversation.member_changed`）；`DELETE /conversations/{id}` 退群（owner 退群时自动把 owner 转给最早加入的 active 成员并写 `owner_transferred` + `member_left` system 消息；无其它成员则会话 `dissolved` 并写 `conversation_dissolved`）。
- 角色：`owner` / `admin` / `member`；群主可任命 / 撤销管理员、转让群主（`PUT .../members/{userId}/role {role}`，转让 owner 同事务将原 owner 降为 member）；owner / admin 才能改群名 / 头像 / 公告、拉人、移除成员；管理员不能撤消群主、不能操作其它管理员（仅 owner 可）。角色变更写 `role_changed` system 消息。
- 群信息：`PATCH /conversations/{id}` 可改 `title`（1–64）/ `avatarUrl` / `announcement`（≤500，可置空），每次修改写对应 system 消息（`group_renamed` / `group_avatar_updated` / `group_announcement_updated`）。群头像上传：`POST /api/v1/im/conversations/{conversationId}/avatar`（multipart 字段 `file`，按内容嗅探仅 PNG / JPEG，宽高 ≤2048，单文件上限沿用附件图片 `KEPCUP_CONNECT_ATTACHMENT_MAX_IMAGE_BYTES` 默认 10MiB），仅 group owner / admin；对象存独立前缀 `im/avatars/{conversationId}/avatar`（确定性 key 覆盖旧对象），`avatar_url` 写公开地址 `GET /api/v1/im/conversations/{conversationId}/avatar?v=<版本>`，写 `group_avatar_updated` system 消息并扇出 `conversation.updated`；公开 `GET` 无需 Bearer；会话解散后由 `jobs purges` 删除头像对象并置空 `avatar_url`。
- 系统消息：`message_type=system`、`sender_type=system`，`body` 为空，`payload` 存结构化字段（事件类型与必要参数），与业务变更同事务分配会话 `seq`、写入 `im_messages`、扇出 `im_user_events`（事件 type `message.created`）；默认不写离线推送 job（避免入口 / 退群类噪声，客户端前台拉取即可）；不可撤回、不参与文本审核。

**迁移 `0009_im_attachments`**（步骤 2）

| 表 | 关键字段 | 约束 / 索引 | 说明 |
| --- | --- | --- | --- |
| `im_attachments` | `id`, `uploader_user_id` FK users, `conversation_id` FK im_conversations, `message_id` FK im_messages（可空，绑定时回填）, `object_key text NOT NULL`, `file_name text NOT NULL`（去路径，≤255）, `mime text NOT NULL`, `size_bytes bigint NOT NULL CHECK (size_bytes > 0)`, `sha256 text NOT NULL`, `width int`, `height int`（图片可选）, `status` ∈ uploaded/bound/deleted, `created_at`, `bound_at`, `deleted_at` | 唯一 `(object_key)`；部分唯一 `(message_id) WHERE message_id IS NOT NULL`；索引 `(conversation_id, created_at DESC)`、`(uploader_user_id, created_at DESC)`、`(status, created_at)` | 二进制绝不入 PostgreSQL，只存对象 key 与元数据；上传时即绑定会话（校验成员资格与禁言）；发送消息时置 `bound` 并回填 `message_id`（消息侧写 `attachment_id`）；超过 `ATTACHMENT_ORPHAN_TTL`（默认 24h）未绑定为孤儿由 `jobs purges` 清理；`deleted` 先删对象再删行（失败下轮重试） |

**迁移 `0010_im_moderation`**（步骤 3）

- `im_reports`：`id`, `reporter_user_id`, `conversation_id`, `message_id`, `target_user_id`, `category` ∈ spam/porn/violence/fraud/harassment/other, `description`, `message_snapshot jsonb`（举报时快照，防撤回 / 删除后无法判定；附件消息快照含 `attachmentId` / `fileName` / `mime` / `sizeBytes`）, `status` ∈ pending/reviewing/action_taken/dismissed, `resolution_note`, `resolved_by_admin_id`, `resolved_at`, `created_at`, `updated_at`；索引 `(status, created_at)`、`(target_user_id, created_at DESC)`；部分唯一索引 `(reporter_user_id, message_id) WHERE status IN ('pending','reviewing')` 防重复待处理举报。
- `im_moderation_records`：`id`, `message_id`, `conversation_id`, `provider`（一期仅 `local`，字段保留供未来自建审核 provider 使用）, `phase` ∈ pre/post, `decision` ∈ pass/review/block, `labels text[]`, `reason`, `latency_ms`, `raw jsonb`（脱敏）, `created_at`；索引 `(message_id)`、`(decision, created_at DESC)`、`(created_at)`。

**迁移 `0011_im_official_settings`**（步骤 3）

- `im_official_accounts`：`id`, `name`（唯一）, `avatar_url`, `description`, `status` ∈ active/disabled, `created_by_admin_id`, `created_at`, `updated_at`。
- `im_settings`：`key text PK`, `value jsonb`, `updated_by_admin_id`, `updated_at`——运行期开关与配额覆盖（`im.enabled`、`im.group_create_enabled`、`im.official_messaging_enabled`、`im.push_enabled`、`im.moderation.pre_check_enabled`、`im.quota.*` 等）；生效值 = DB 覆盖 ?? 环境变量默认，读路径 5 秒本地缓存。

**迁移 `0012_im_push`**（步骤 4）

- `im_push_jobs`（推送 outbox）：`id`, `user_id`, `device_id`, `message_id`, `conversation_id`, `payload jsonb`, `status` ∈ pending/sent/failed/dropped, `attempts int`, `next_attempt_at`, `last_error`, `created_at`, `sent_at`；索引 `(status, next_attempt_at)`、`(created_at)`。发送事务提交后落表，worker 用 `FOR UPDATE SKIP LOCKED` 取批（多实例可并行）。
- 设备推送令牌复用 `devices.push_token` / `push_token_updated_at`，不新增表。

**迁移 `0013_ops_hardening`**（步骤 8）

- `audit_log (created_at)` 索引（按时间清理与时间范围查询）；`admin_sessions` 已有 `expires_at` 索引可直接复用。

### 11.3 附件（图片 / 文件）存储与分发

**存储抽象（`internal/blob`）**：现有 `internal/storage` 只有 PostgreSQL 连接池（pgxpool），无对象 / 文件存储抽象；本期新增 `internal/blob`：

```go
type Store interface {
    Put(ctx context.Context, key string, r io.Reader, size int64) error
    Open(ctx context.Context, key string) (io.ReadSeekCloser, int64, error) // 供读取与 Range（本地测试 / 校验用）
    Delete(ctx context.Context, key string) error
    Check(ctx context.Context) error // 启动 / 健康检查根目录或桶可访问
    PresignGet(ctx context.Context, key string, ttl time.Duration, opts PresignOptions) (url string, expiresAt time.Time, err error) // 短时效预签名下载 URL
}

type PresignOptions struct {
    FileName    string
    Mime        string
    Disposition string // inline | attachment
}
```

> `PresignOptions` 映射到 OSS `GetObject` 的 `response-content-disposition` / `response-content-type` 覆写参数（图片 `inline`，其它文件强制 `attachment`，并带 `filename*=UTF-8''...`）。

- `oss`（正式 / 生产实现）：阿里云 OSS，Go 官方 SDK `github.com/aliyun/aliyun-oss-go-sdk/oss`；配置 `KEPCUP_CONNECT_ATTACHMENT_OSS_ENDPOINT` / `_BUCKET` / `_REGION` / `_ACCESS_KEY_ID` / `_ACCESS_KEY_SECRET` / `_PREFIX` / `_PUBLIC_DOMAIN`（凭据只经部署环境注入，不入库不入仓；`_PUBLIC_DOMAIN` 可空，为预签名下载 URL 使用的 OSS 自定义公网域名，规范化为 `scheme://host`，仅 `store=oss` 生效，生产仅允许 `https://`，未配置沿用桶默认域名）；`store=oss` 时缺项构造期 fail-closed；Bucket 必须私有读写（不开放公共读、不配置公开访问），`Check` 校验桶可访问；对象 key 为 `im/<yyyy>/<MM>/<attachmentId>`（不含扩展名，配置 `_PREFIX` 时加前缀，展示名仅存元数据）。
- `local`（仅本地 dev 与自动化测试）：根目录 `KEPCUP_CONNECT_ATTACHMENT_LOCAL_DIR`（默认 `./data/attachments`）；对象 key 同上；写入先落同目录临时文件 `.tmp-<uuid>` → fsync → rename 原子落地，文件 0600、目录 0700；启动校验根目录可写（`Check` 失败则 fail-closed）；`local` 不提供预签名 URL（`PresignGet` 返回 `ErrPresignUnsupported`，下载端点据此返回 503 `ATTACHMENT_STORE_UNAVAILABLE`），下载链路的自动化测试用 `local` 存储验证上传 / 清理 + mock presigner / OSS 适配器单测覆盖签名参数。

**配置项**（`KEPCUP_CONNECT_ATTACHMENT_*`，`internal/config` 校验为正数 / 合法时长）：

- `ATTACHMENT_STORE=oss|local`（默认 `oss`；生产与本地 dev 均用 `oss`，`local` 仅自动化测试 / 无桶调试）；`ATTACHMENT_LOCAL_DIR`（默认 `./data/attachments`，仅 `local`）。
- OSS：`KEPCUP_CONNECT_ATTACHMENT_OSS_ENDPOINT` / `_BUCKET` / `_REGION` / `_ACCESS_KEY_ID` / `_ACCESS_KEY_SECRET` / `_PREFIX`（可空）/ `_PUBLIC_DOMAIN`（可空，预签名下载 URL 使用的 OSS 自定义公网域名，接受裸域名或 `http(s)://` 域名并规范化为 `scheme://host`，拒绝 path/query/userinfo，生产仅允许 https）；`ATTACHMENT_STORE=oss` 时缺任一必填项构造期 fail-closed；Bucket 必须私有读写。
- `KEPCUP_CONNECT_ATTACHMENT_DOWNLOAD_URL_TTL`（默认 300s，校验 30s–3600s）。
- `ATTACHMENT_MAX_IMAGE_BYTES`（默认 10 MiB = 10485760）、`ATTACHMENT_MAX_FILE_BYTES`（默认 50 MiB = 52428800）。
- `ATTACHMENT_ALLOWED_IMAGE_MIME`（默认 `image/jpeg,image/png,image/webp,image/gif`）；`ATTACHMENT_ALLOWED_FILE_EXTENSIONS`（默认 `pdf,doc,docx,xls,xlsx,ppt,pptx,txt,md,csv,zip,rar,7z,mp3,mp4,mov`，不区分大小写；可执行 / 脚本 / 网页类不在白名单内）。
- `ATTACHMENT_DAILY_BYTES_PER_USER`（默认 100 MiB）、`ATTACHMENT_MAX_PENDING_PER_USER`（默认 20，未绑定附件数上限）、`ATTACHMENT_ORPHAN_TTL`（默认 24h）。

**上传**：`POST /api/v1/im/conversations/{conversationId}/attachments`，`multipart/form-data`（字段 `file`，文件名取 `filename`）。

- 校验顺序：`im.enabled` → 成员资格（`active`）→ 禁言 / 封禁 / 会话状态 → 声明类型与大小 → 流式读取（路由层对该路径禁用常规 JSON `maxRequestBodyBytes`，改用 `http.MaxBytesReader` 按类型上限封顶；超限立即 413 并清理临时文件）→ 边写边算 SHA-256 与字节数。
- 类型校验：图片按 `ATTACHMENT_ALLOWED_IMAGE_MIME` + `http.DetectContentType` 嗅探一致，并解析宽高（JPEG / PNG / GIF / WebP 头，解析失败不阻断但宽高留空）；文件按扩展名白名单，`mime` 仅作元数据记录；下载时（预签名参数）统一 `application/octet-stream` + `Content-Disposition: attachment`（防 HTML / 脚本在浏览器执行）。
- 配额：每用户日上传字节数（`im_user_usage_daily.uploaded_bytes`）与未绑定附件数（`attachment_count`）原子校验与递增，超限 429 `ATTACHMENT_QUOTA_EXCEEDED`。
- 上传仍经 connect 中转（multipart 流式校验 → 写 OSS `PutObject` → 落库 `im_attachments`），**不做客户端直传 OSS**：类型嗅探 / 宽高解析 / SHA-256 / 配额 / 成员资格与禁言校验 / 孤儿清理集中在 connect，避免直传绕过校验或产生未登记对象。
- 落对象成功后插 `im_attachments`（`status=uploaded`，`conversation_id` 已绑定）；DB 写入失败尽力删除已上传 OSS 对象；返回元数据（不含 `object_key` 等服务端存储细节）：`{id, fileName, mime, sizeBytes, width?, height?, sha256}`。

**下载（鉴权换取预签名 URL，直连 OSS）**：`GET /api/v1/im/attachments/{attachmentId}`，Bearer 用户令牌。

- 该端点保留为**鉴权换签名接口**，不代理二进制流量：鉴权通过后返回短时效预签名 GET URL，JSON：`{url, expiresAt, fileName, mime, sizeBytes, sha256}`。
- 鉴权：附件存在且 `status ∈ uploaded/bound`（`deleted` 与不存在均 404 `ATTACHMENT_NOT_FOUND`，避免泄露存在性）；请求者是该会话 `conversation_members.status='active'` 成员，或为上传者本人（可预览自己刚上传未发送的附件）；否则 403 `NOT_CONVERSATION_MEMBER`。被移出群聊后不可再换取历史附件 URL（与微信一致），但已落盘到本地的附件不受影响。
- 预签名参数：TTL 默认 300s（`KEPCUP_CONNECT_ATTACHMENT_DOWNLOAD_URL_TTL`，可配 30s–3600s）；签名带 `response-content-disposition`（图片 `inline; filename*=UTF-8''...`，其它文件强制 `attachment`，防 HTML / 脚本在浏览器执行）与 `response-content-type`（图片为校验后的 mime，其它文件 `application/octet-stream`）；`expiresAt = 签发时间 + TTL`（ISO 8601）。
- 客户端拿到 URL 后**直连 OSS 下载**（支持 `Range` 续传，下载完成后校验 `sizeBytes` 与 `sha256`）；URL 过期（OSS 403）时重新调用本接口换取新 URL 续传。connect 不代理下载二进制流量。
- **桌面端例外（只针对媒体播放 / 原图查看）**：预签名 URL 不交给渲染层，改由主进程 `kepcup-chat:` 协议代理换取并转发取流（§11.15），服务端「鉴权换签名 + 预签名直连 OSS」语义不变。
- 安全边界：非成员 / 已撤回 / 已下架 / 已删除仍由本接口签发前返回 403/404；OSS Bucket 私有读写、对象不公开，已签发 URL 的泄露窗口 = TTL；撤回 / 下架后不再签发新 URL，已签发的 URL 最迟在 TTL 内失效（如需即时失效，后续在 OSS 侧删除对象或改 ACL）。
- 管理端：`GET /api/v1/admin/im/attachments/{attachmentId}` 同样经鉴权换取预签名 URL（响应结构同上），写审计 `admin.im_attachment_downloaded`（metadata 记录 attachmentId / conversationId / messageId / urlExpiresAt）；消息详情返回附件元数据。

**消息引用与清理**

- `POST .../messages` 发 `image` / `file` 消息时体带 `attachmentId`：校验附件存在、属于同一会话、`uploader_user_id` 为发送者、`status=uploaded`（幂等重试同一 `clientMessageId` 返回既有消息，不重复绑定）；同事务将附件置 `bound`、回填 `message_id`，消息写 `attachment_id`；`attachmentId` 已被其它消息绑定返回 409 `ATTACHMENT_ALREADY_BOUND`。
- 撤回 / 管理员下架 / 审核拒绝时：附件行置 `deleted`，后续换取下载 URL 404；OSS 对象由 `jobs purges` 异步物理删除（先删对象成功再删行，失败下轮重试）。
- 孤儿清理（`jobs purges` 新增）：删除 `status='uploaded'` 且 `created_at < now - ATTACHMENT_ORPHAN_TTL` 的附件；删除 `status='deleted'` 超过 24h 的行与对象。
- 审核：一期文本审核覆盖 text 正文与 image / file 的 caption 文案，图片 / 文件内容靠举报人工处置；`moderation.Provider` 预留可选 `CheckImage`（后续按需接入自建审核服务）。

**错误码（附件）**：`ATTACHMENT_TOO_LARGE`（413）、`ATTACHMENT_TYPE_NOT_ALLOWED`（415）、`ATTACHMENT_QUOTA_EXCEEDED`（429，`details.quota` / `resetAt`）、`ATTACHMENT_NOT_FOUND`（404）、`ATTACHMENT_ALREADY_BOUND`（409）、`ATTACHMENT_STORE_UNAVAILABLE`（503）。

### 11.4 契约（`packages/shared/src/connect/openapi.yaml`）

同步链路不变：改权威源 → 宿主 `generated/openapi.ts` → `apps/connect/scripts/sync-openapi.sh`（副本 + oapi-codegen）→ Web `check:api` 更新 `schema.d.ts`。新增 tag `IM`（用户侧）并扩展 `Admin` tag；`authMiddleware` 强制 Bearer 路径加入 `/api/v1/im` 前缀，`adminMiddleware` 覆盖 `/api/v1/admin/im`；沿用 `{code, message, details}` 错误结构与 401/403/404/409/413/415/429/503 通用响应。

**用户侧 API（Bearer 用户令牌）**

| 方法 路径 | operationId | 请求 / 响应要点与错误码 |
| --- | --- | --- |
| `POST /api/v1/im/conversations` | `createConversation` | 体 `{type: direct\|group, targetUserId?, title?, memberUserIds?}`；direct 幂等（已存在返回 200 + `created=false`，新建 201）；group 需 title（1–64 字符）且成员 ≤ 上限；返回会话摘要。错误 400 `INVALID_REQUEST`、403 `IM_MUTED`(`details.muteUntil`) / `IM_BANNED` / `IM_GROUP_DISABLED` / `TARGET_RESTRICTED`、404 `USER_NOT_FOUND`、429 `IM_RATE_LIMITED` / `IM_QUOTA_EXCEEDED` |
| `GET /api/v1/im/conversations` | `listConversations` | 键集分页（`last_message_at DESC, id DESC`），`cursor` / `limit`（默认 20，1–100）；项含 `type` / `title` / `lastMessage` 摘要 / `lastSeq` / `lastReadSeq` / `unreadCount` / `mutedUntil` / `status` |
| `GET /api/v1/im/conversations/{conversationId}` | `getConversation` | 会话详情 + active 成员（`role` / `lastReadSeq`；不返回手机号等敏感字段）；非成员 403 `NOT_CONVERSATION_MEMBER`，不存在 404 `CONVERSATION_NOT_FOUND` |
| `PATCH /api/v1/im/conversations/{conversationId}` | `updateConversation` | 群聊改 `title`（1–64）/ `avatarUrl` / `announcement`（≤500，可置空）（owner / admin），写对应 system 消息；1:1 与 official 不允许（400 `INVALID_REQUEST` / 403 `NOT_GROUP_ADMIN`） |
| `POST /api/v1/im/conversations/{conversationId}/avatar` | `uploadConversationAvatar` | `multipart/form-data` 字段 `file`；仅群聊 owner / admin；PNG / JPEG（宽高 ≤2048，≤ `KEPCUP_CONNECT_ATTACHMENT_MAX_IMAGE_BYTES` 默认 10MiB）；存 `im/avatars/{conversationId}/avatar`（覆盖旧对象）并更新 `avatarUrl` 为公开地址、写 `group_avatar_updated` system 消息与 `conversation.updated` 事件；错误 400 `INVALID_REQUEST`、401、403 `NOT_CONVERSATION_MEMBER` / `NOT_GROUP_ADMIN` / `IM_MUTED` / `IM_BANNED`、404 `CONVERSATION_NOT_FOUND`、409 `CONVERSATION_DISSOLVED`、413 `ATTACHMENT_TOO_LARGE`、415 `ATTACHMENT_TYPE_NOT_ALLOWED`、503 `ATTACHMENT_STORE_UNAVAILABLE` / `IM_DISABLED` |
| `GET /api/v1/im/conversations/{conversationId}/avatar` | `getConversationAvatar` | 公开读取群头像二进制（无需 Bearer，供客户端 `<img>` 直接加载）；未上传 404 `NOT_FOUND`；im 关闭 503 `IM_DISABLED` |
| `DELETE /api/v1/im/conversations/{conversationId}` | `leaveConversation` | 退出群聊（1:1 不可退，400）；owner 退出自动转给最早加入的 active 成员（写 `owner_transferred` + `member_left` system 消息），无其他成员则会话 `dissolved` |
| `POST /api/v1/im/conversations/{conversationId}/members` | `addConversationMembers` | 体 `{userIds[]}`；owner / admin；超上限 409 `CONVERSATION_FULL`；拉入被封禁用户 403 `TARGET_RESTRICTED`；成功写 `member_joined` system 消息 |
| `DELETE /api/v1/im/conversations/{conversationId}/members/{userId}` | `removeConversationMember` | owner / admin 移除成员（不能移除 owner；成员可移除自己，owner 需先转让）；写 `member_removed` system 消息与 `conversation.member_changed` 事件 |
| `PUT /api/v1/im/conversations/{conversationId}/members/{userId}/role` | `updateConversationMemberRole` | 体 `{role: owner\|admin\|member}`；owner 可任命 / 撤销 admin、转让 owner（原 owner 同事务降为 member）；admin 不可调角色；非法 400 `INVALID_REQUEST`、非群主 403 `NOT_GROUP_OWNER`、目标非成员 404；写 `role_changed` / `owner_transferred` system 消息 |
| `POST /api/v1/im/conversations/{conversationId}/attachments` | `uploadImAttachment` | `multipart/form-data` 字段 `file`；返回 201 `Attachment` 元数据 `{id, fileName, mime, sizeBytes, width?, height?, sha256}`；错误 413 `ATTACHMENT_TOO_LARGE`、415 `ATTACHMENT_TYPE_NOT_ALLOWED`、429 `ATTACHMENT_QUOTA_EXCEEDED` / `IM_RATE_LIMITED`、403 `NOT_CONVERSATION_MEMBER` / `IM_MUTED` / `IM_BANNED`、409 `CONVERSATION_DISSOLVED`、503 `ATTACHMENT_STORE_UNAVAILABLE` / `IM_DISABLED` |
| `GET /api/v1/im/attachments/{attachmentId}` | `downloadImAttachment` | 鉴权换取短时效预签名下载 URL（不代理二进制）：会话 active 成员或上传者本人；返回 200 `ImAttachmentDownloadUrl {url, expiresAt, fileName, mime, sizeBytes, sha256}`（TTL 默认 300s，客户端凭 URL 直连 OSS 下载，过期后重新换取）；错误 404 `ATTACHMENT_NOT_FOUND`、403 `NOT_CONVERSATION_MEMBER`、503 `ATTACHMENT_STORE_UNAVAILABLE` |
| `POST /api/v1/im/conversations/{conversationId}/messages` | `sendMessage` | 体 `{clientMessageId (uuid, 幂等), messageType?: text\|image\|file（默认 text，不可为 system）, text?, attachmentId?, replyToId?}`；text 消息 `text` 1–2000 字符；image/file 必带 `attachmentId`，`text` 可作 caption（≤500 字符）；成功 201 `Message`（重复 `clientMessageId` 返回既有消息 200；`Message` 含 `attachment?` 元数据）；发送前审核；错误 400 `INVALID_REQUEST` / `MESSAGE_BLOCKED`(`details.labels` / `recordId`)、403 `IM_MUTED` / `IM_BANNED` / `NOT_CONVERSATION_MEMBER`、409 `CONVERSATION_DISSOLVED` / `ATTACHMENT_ALREADY_BOUND`、429 `IM_RATE_LIMITED`(`Retry-After` + `details.retryAfterSec`) / `IM_QUOTA_EXCEEDED`、503 `IM_DISABLED` |
| `GET /api/v1/im/conversations/{conversationId}/messages` | `listMessages` | `beforeSeq` / `afterSeq` 二选一（都缺按最新）+ `limit`（默认 50，1–100）；按 seq 返回（消息含 `attachment?` 元数据）；普通用户看不到 `audit_status='blocked'` 与已删除正文 |
| `POST /api/v1/im/conversations/{conversationId}/messages/{messageId}/recall` | `recallMessage` | 发送者 2 分钟内（可配）撤回：保留行、清空正文、写 `recalled_at`、发 `message.recalled` 事件；超时 409 `RECALL_WINDOW_EXPIRED` |
| `POST /api/v1/im/conversations/{conversationId}/read` | `markConversationRead` | 体 `{seq}`；`last_read_seq = GREATEST(last_read_seq, seq)` 且不超过会话 `lastSeq`；向本人账号发 `conversation.read` 事件（多端同步）；204 |
| `GET /api/v1/im/sync` | `syncImEvents` | `cursor`（缺省只返回当前游标与空事件） + `limit`（默认 100，1–200）；返回 `{events[], cursor, hasMore, resyncRequired}`，事件按 `seq` 升序；`cursor` 早于事件保留期下限时 `resyncRequired=true`（客户端回退会话列表 + 消息分页全量重建） |
| `POST /api/v1/im/reports` | `createReport` | 体 `{messageId, category, description?}`；只能举报自己可见的消息；重复待处理 409 `REPORT_DUPLICATE`；201 返回举报 id 与状态 |
| `GET /api/v1/im/reports/{reportId}` | `getMyReport` | 仅举报人本人可查（否则 404）；返回状态与结论（不含内部备注） |
| `PUT /api/v1/me/devices/{deviceId}/push-token` | `updatePushToken` | 体 `{token}`；设备须属于当前用户且未吊销；一个 token 只绑一台活跃设备（同事务清旧绑定）；204；错误 400 `INVALID_REQUEST`、404 `NOT_FOUND` |

**管理侧 API（Bearer 管理端令牌，写操作带 IP / UA 审计）**

| 方法 路径 | operationId | 请求 / 响应要点 |
| --- | --- | --- |
| `GET /api/v1/admin/im/conversations` | `adminListImConversations` | 过滤 `query`（会话 id / title）、`type`、`status`；游标分页（默认 20，1–100） |
| `GET /api/v1/admin/im/conversations/{conversationId}` | `adminGetImConversation` | 会话 + 成员 + 最近 N 条消息 + 状态；不存在 404 |
| `GET /api/v1/admin/im/messages` | `adminListImMessages` | 过滤 `conversationId`、`senderUserId`、`auditStatus`、`query`（正文 ILIKE，转义同 `adminListUsers`）、`from` / `to`、游标分页 |
| `GET /api/v1/admin/im/messages/{messageId}` | `adminGetImMessage` | 消息详情（含附件元数据）+ 审核记录 + 关联举报数 |
| `DELETE /api/v1/admin/im/messages/{messageId}` | `adminDeleteImMessage` | 体 `{reason}`；软删（`deleted_at`）+ 关联附件置 `deleted` + `message.recalled` 事件 + 审计 `admin.im_message_deleted`（metadata 不含正文） |
| `GET /api/v1/admin/im/attachments/{attachmentId}` | `adminDownloadImAttachment` | 运维查看 / 下载附件：同样换取短时效预签名 URL（响应结构同上），写审计 `admin.im_attachment_downloaded`（metadata 记 attachmentId / conversationId / messageId / urlExpiresAt）；不存在或已删 404 `ATTACHMENT_NOT_FOUND`、503 `ATTACHMENT_STORE_UNAVAILABLE` |
| `GET /api/v1/admin/im/reports`、`GET .../{reportId}` | `adminListImReports` / `adminGetImReport` | 过滤 `status` / `category` / `targetUserId` / 时间；详情含 `message_snapshot` 与审核记录 |
| `POST /api/v1/admin/im/reports/{reportId}/resolve` | `adminResolveImReport` | 体 `{result: action_taken\|dismissed, note, deleteMessage?, restriction?: {muteMinutes? \| ban?: {until?}}}`；单事务完成状态、可选下架、可选限制、审计 `admin.im_report_resolved`；已终结 409 `REPORT_ALREADY_RESOLVED` |
| `GET /api/v1/admin/im/moderation-records` | `adminListImModerationRecords` | 过滤 `decision` / `provider` / `messageId` / `conversationId` / 时间；游标分页 |
| `GET /api/v1/admin/im/restrictions` | `adminListImRestrictions` | 当前与历史限制（含用户显示名、脱敏手机号）；过滤 `active` / `userId` |
| `POST /api/v1/admin/im/users/{userId}/mute`、`DELETE .../mute` | `adminMuteImUser` / `adminUnmuteImUser` | 禁言体 `{durationMinutes (1–43200), reason}` → 写 `mute_until`；解除幂等 204 |
| `POST /api/v1/admin/im/users/{userId}/ban`、`DELETE .../ban` | `adminBanImUser` / `adminUnbanImUser` | 封禁体 `{reason, until?}`（缺省永久）；解除幂等 204 |
| `GET /api/v1/admin/im/official-accounts`、`POST`、`PATCH .../{officialAccountId}` | `adminListImOfficialAccounts` / `adminCreateImOfficialAccount` / `adminUpdateImOfficialAccount` | 列表 / 创建（name 唯一）/ 更新（名称、头像、描述、启停） |
| `POST /api/v1/admin/im/official-accounts/{officialAccountId}/messages` | `adminSendImOfficialMessage` | 体 `{targetUserIds[] (1–500), text}`；逐目标懒建 official 会话并写入官方消息、扇出事件、推送；返回逐目标结果；受 `im.official_messaging_enabled` 约束；账号停用 403 `OFFICIAL_ACCOUNT_DISABLED` |
| `GET /api/v1/admin/im/settings`、`PATCH .../settings` | `adminGetImSettings` / `adminUpdateImSettings` | 返回生效值 + 来源（env / db）；PATCH 写 `im_settings` 覆盖并审计 `admin.im_settings_updated` |

错误码统一：`INVALID_REQUEST` / `UNAUTHORIZED` / `NOT_FOUND` / `ADMIN_RATE_LIMITED`（沿用）；新增 `IM_DISABLED`（503）、`IM_MUTED` / `IM_BANNED` / `TARGET_RESTRICTED` / `NOT_CONVERSATION_MEMBER` / `NOT_GROUP_ADMIN` / `NOT_GROUP_OWNER`（403）、`CONVERSATION_NOT_FOUND` / `REPORT_NOT_FOUND` / `ATTACHMENT_NOT_FOUND`（404）、`CONVERSATION_FULL` / `CONVERSATION_DISSOLVED` / `RECALL_WINDOW_EXPIRED` / `REPORT_DUPLICATE` / `REPORT_ALREADY_RESOLVED` / `ATTACHMENT_ALREADY_BOUND`（409）、`MESSAGE_BLOCKED`（400）、`IM_RATE_LIMITED` / `IM_QUOTA_EXCEEDED` / `ATTACHMENT_QUOTA_EXCEEDED`（429）、`IM_GROUP_DISABLED`（403）、`ATTACHMENT_TOO_LARGE`（413）、`ATTACHMENT_TYPE_NOT_ALLOWED`（415）、`ATTACHMENT_STORE_UNAVAILABLE`（503）。

### 11.5 实时（Centrifugo）

**部署环境**：当前本地 dev 用 `deploy/docker-compose.yml` 起 `centrifugo/centrifugo:v6` 调试（含 HTTP API key）；生产计划部署在阿里云轻量应用主机（单机）上，Centrifugo 配置与 `KEPCUP_CONNECT_CENTRIFUGO_HTTP_API_URL` / `_HTTP_API_KEY` 仍走部署环境变量注入，不引入额外托管服务。

**频道与连接令牌**

- 频道命名：只用个人频道 `user:{userId}`（阶段 1 既有命名），不建按会话的频道——群聊事件扇出到成员各自个人频道，避免 token 订阅列表随群数量膨胀；群成员上限（默认 200）使扇出可控。
- 订阅声明字段（步骤 8 真实 Centrifugo v6.10.5 联调后定稿）：**connect token 不再声明 `channels` / `subs`**。原因：Centrifugo 的 subscribe proxy 不代理「token 声明频道」的订阅（见 Centrifugo 文档 Subscribe proxy），且 proxy 请求不携带连接令牌；因此改为客户端连接成功后显式订阅个人频道 `user:{userId}`（`/realtime/token` 响应仍返回 `channels: ["user:{userId}"]` 供客户端订阅），Centrifugo 每次订阅回调 `channel.proxy.subscribe` → `POST /internal/centrifugo/subscribe-check`。连接身份声明 `device_id` / `sv` / `sid` 同时写入 connect token 顶层 claim 与 Centrifugo 连接元数据 claim `meta`，Centrifugo 侧 `channel.proxy.subscribe.include_connection_meta: true` 把 `meta` 转发给校验端点；校验端点兼容 `{client, user, channel, meta}`（真实 Centrifugo 形态）、原始 token 字符串与 claims 对象。命名空间配置：`channel.namespaces` 定义 `name: "user"`（频道名按 `:` 划分命名空间）且 `subscribe_proxy_enabled: true`；proxy 共享密钥通过 `channel.proxy.subscribe.http.static_headers`（环境变量 `CENTRIFUGO_CHANNEL_PROXY_SUBSCRIBE_HTTP_STATIC_HEADERS`）注入 `Authorization: Bearer <KEPCUP_CONNECT_CENTRIFUGO_PROXY_SECRET>`。旧令牌里的 `channels` / `subs` 仍兼容解析（Centrifugo 只按顶层 `sub` 验签，不因多出字段失败）。
- 阶段 1 遗留 `device_id` 落地：
  - `POST /api/v1/realtime/token` 的 `deviceId` 仍为可选（兼容阶段 1），但**IM 订阅要求 token 带 `device_id`**；无 `device_id` 的 token 不能通过 IM 提示频道订阅校验（fail-closed）。
  - 订阅校验：connect token 增加 `sv`（`users.security_version`）与 `sid`（`sessions.id`）claim（阶段 2 扩展，`Issuer` 签发时写入）；Centrifugo 配置 `proxy_subscribe`（或 `connect_proxy`）回调 connect 的新内部端点 `POST /internal/centrifugo/subscribe-check`（共享密钥 `KEPCUP_CONNECT_CENTRIFUGO_PROXY_SECRET`，`Authorization: Bearer <secret>` 鉴权，未配置时 fail-closed 拒绝；不入 OpenAPI 公开契约），核对：① 频道归属 `sub`（只允许 `user:{sub}`）；② token 的 `device_id` 对应设备属于该用户且 `revoked_at IS NULL`；③ 用户 `status='active'` 且当前 `security_version` 等于 `sv`；④ `sid` 对应会话 `status='active'` 且未过期。拒绝即拒绝订阅。
  - 设备级吊销即时生效：`DELETE /api/v1/me/devices/{deviceId}`、`DELETE /api/v1/me/sessions/{sessionId}`、`POST /admin/users/{userId}/revoke-sessions`、账号 `suspended` 时，除现有 DB 吊销外，若配置了 Centrifugo HTTP API（`KEPCUP_CONNECT_CENTRIFUGO_HTTP_API_URL` + `_HTTP_API_KEY`）调用 `disconnect` 断开该用户连接；未配置时靠订阅校验 DB 查询与短 TTL（1h）令牌兜底。

**消息投递流程**（权威状态在 PG，Centrifugo 只发提示）

1. `POST /api/v1/im/conversations/{id}/messages` → Bearer 鉴权（阶段 1 已校验会话 / 设备 / `sv` / `users.status`）→ IM 服务：`im.enabled` 开关 → 成员与权限 → 禁言 / 封禁 → 限流与日配额 → 长度校验与发送前审核。
2. 同一 PG 事务：会话 `last_seq` 递增 → 插入 `im_messages` → 为全部 active 成员（含发送者账号）按 `user_id` 升序分配 `im_user_events` 序号并插入事件 → COMMIT。
3. 提交后 best-effort（`context.WithoutCancel` + 短超时，失败只记日志，不影响响应）：向各成员 `user:{id}` 发布 Centrifugo 消息 `{"type":"sync","cursor":<该用户最新 seq>}`（配置了 HTTP API 时）；写 `im_push_jobs`（跳过发送者发起设备、无 `push_token` 或已吊销设备）；若启用发送后审核则异步执行。
4. 客户端收到提示后调 `GET /api/v1/im/sync?cursor=` 增量拉取；没有提示时在前台 / 重连 / 定时兜底拉取（Centrifugo 不可用时 IM 仍可用，只是降级为轮询）。
5. 提示 payload 不含消息正文（仅 cursor），正文只经 API 拉取，避免正文经过实时通道与第三方推送服务留存。

### 11.6 多端同步与已读位

- **每账号单调游标**：`im_user_cursors.last_seq` 为账号级严格递增序号，分配与 `im_user_events` 插入同事务；事件对所有 active 成员扇出（含发送者本人账号，供同账号其它设备同步；事件 payload 带 `senderDeviceId`，发起设备可按 message id 去重）。
- **增量拉取**：`GET /api/v1/im/sync?cursor=N&limit=100` 返回 `seq > N` 的事件（升序）与下一 `cursor`（无更多时为当前最大序号）；`cursor` 缺省只回当前游标与空事件——新设备历史通过会话列表 + 消息分页拉取，不重放全量事件。事件保留 `IM_EVENT_RETENTION`（默认 30 天）；`cursor` 早于保留期下限时返回 `resyncRequired=true`（客户端回退「会话列表 + 每会话最近消息」全量重建）。消息类事件 payload 含消息快照（含 `messageType` 与附件元数据摘要，不含二进制），客户端无需再拉详情即可展示占位。
- **两套序号**：`im_messages.seq`（会话内）与 `im_user_events.seq`（账号内）互不混用，客户端各自维护；一致性以 `im_messages` 为准，事件 payload 尽量放完整消息 / 会话快照，减少额外查询。
- **已读回执**：只做成员级已读位（`im_conversation_members.last_read_seq`）。`POST /read {seq}` 单调推进（`GREATEST`，不超过会话 `lastSeq`），并向本人账号发 `conversation.read` 事件同步其它设备；会话列表 `unreadCount = GREATEST(last_seq - last_read_seq, 0)`。不做群聊逐条已读 / 「谁已读」列表（后续按需）；1:1 会话详情可返回对方 `lastReadSeq` 作为已读回执。

### 11.7 离线推送（APNs）

- **Provider 接口**（`internal/push`）：`type Provider interface { Name() string; Send(ctx, Notification) error }`；`Notification{DeviceToken, Platform, Title, Body, Badge, CollapseID, ThreadID, Payload map[string]any}`；哨兵错误 `ErrUnregistered`（APNs 410 / BadDeviceToken / Unregistered → 清除 `devices.push_token` 并丢弃任务）。
- **实现**：`noop`（默认，只记 debug 日志）+ `apns`（HTTP/2 + ES256 JWT：p8 私钥、Key ID、Team ID、topic=bundle id、`production|sandbox`；可注入 `http.Client` / 端点用于单测，与 `internal/oauth` 的 Apple p8 实现同思路）。构造期缺凭据即报错（fail-closed）。
- **配置**：`KEPCUP_CONNECT_PUSH_PROVIDER=none|apns`（默认 `none`）；`KEPCUP_CONNECT_APNS_KEY_ID` / `_TEAM_ID` / `_PRIVATE_KEY_PATH` / `_TOPIC` / `_ENVIRONMENT`（默认 production）/ `_ENDPOINT`（可选，测试 / 私有代理覆写）；`KEPCUP_CONNECT_PUSH_PREVIEW`（默认 `false`，推送只带「你收到一条新消息」，payload 仅含 `conversationId` / `messageId` / `cursor` 供点击跳转；为 `true` 时摘要截断并脱敏）；`KEPCUP_CONNECT_PUSH_WORKER_ENABLED`（默认 true）、`KEPCUP_CONNECT_PUSH_MAX_ATTEMPTS`（默认 5）。
- **无凭据时禁用降级**：`PUSH_PROVIDER=none`（或未配置）时启动不报错、不写 `im_push_jobs`，IM 离线仅靠实时 + 拉取；`PUSH_PROVIDER=apns` 时四项凭据缺失在 `ValidateForServe` / 构造期直接报错。
- **投递**：消息提交后为每个接收者（排除发送者发起设备；群聊为其他成员）的活跃且带 `push_token` 的设备写 `im_push_jobs`（`system` 消息默认不写）；worker 每 2 秒批量取 `status='pending' AND next_attempt_at <= now()`（`FOR UPDATE SKIP LOCKED`，批 100），成功置 `sent`，失败按指数退避（2^n 秒）重试到 `PUSH_MAX_ATTEMPTS`，超限置 `failed`；`ErrUnregistered` 置 `dropped` 并清空该设备 `push_token`。已终态记录保留 24h 由 `jobs purges` 清理。
- **附件消息的推送文案**：`PUSH_PREVIEW=false`（默认）统一「你收到一条新消息」；为 `true` 时图片显示 `[图片]`、文件显示 `[文件] <fileName 截断/脱敏>`（不推送文件内容与图片 URL）。

### 11.8 文本审核与举报

- **审核 Provider**（`internal/moderation`）：`type Provider interface { Name() string; Check(ctx, Input) (Result, error) }`；`Input{Text, SenderUserID, ConversationID, MessageID}`；`Result{Decision pass|review|block, Labels []string, Reason string, Raw jsonb}`。
- **默认本地规则**（`local`）：关键词 / 正则规则集，配置 `KEPCUP_CONNECT_MODERATION_LOCAL_KEYWORDS`（逗号分隔）或 `_KEYWORDS_FILE`（每行 `动作:词`，动作 pass/review/block，默认 block）；文本先归一化（全角转半角、大小写折叠、去空白 / 变体符号）再匹配。命中 `review` 的消息可见但进审核记录待复核，命中 `block` 直接拦截。默认内置一组基础占位规则，上线前由运营配置并复核。
- **不使用阿里云内容安全（2026-12-29 已确认）**：不做 `aliyun` 适配器；`KEPCUP_CONNECT_MODERATION_PROVIDER` 一期只实现 `local`（其它值构造期报错）。`moderation.Provider` 接口保持开放，未来按需接入自建审核服务；超时 `KEPCUP_CONNECT_MODERATION_TIMEOUT`（默认 3s）与调用失败降级开关 `KEPCUP_CONNECT_MODERATION_FAIL_OPEN`（默认 `true` 降级到本地规则并记 warn；设 `false` 则 503 `MODERATION_UNAVAILABLE`）保留供未来 provider 使用。
- **发送前 / 发送后与处置**：
  - 发送前（同步，开关 `im.moderation.pre_check_enabled`，默认开）：审核输入为 text 消息正文或 image/file 消息的 caption（无 caption 则不送审）；`block` → 不扇出，写 `im_messages`（`audit_status='blocked'`、`deleted_at` 置位，仅运维可见）、关联附件置 `deleted`，写 `im_moderation_records(phase=pre)`，返回 400 `MESSAGE_BLOCKED`（details 只给 labels / reason，不透出规则明细）；`review` / `pass` 正常发送，`review` 另记审核记录并标待复核。图片 / 文件内容审核一期不做，靠举报人工处置（`Provider` 预留可选 `CheckImage`）。
  - 发送后（异步，可选）：对 `review`（或全量）消息复核；判定违规则置 `audit_status='rejected'`、软删、向成员发 `message.recalled` 事件（reason=audit），并写 `im_moderation_records(phase=post)`。
  - 审核记录只存脱敏判定字段，不存凭据、不存 AccessKey / Secret；自动处罚本期不做（命中只拦截 / 标记，由举报处置或管理员操作）。
- **举报状态机**：`pending`（用户提交，固化 `message_snapshot`）→ `reviewing`（管理端认领，可选）→ `action_taken` | `dismissed`（终态）；`pending` 可直接到终态。管理端 `POST /admin/im/reports/{id}/resolve` 在单事务内更新举报、可选下架消息（软删 + 事件）、可选禁言 / 封禁目标用户，并写审计 `admin.im_report_resolved`（metadata 含 reportId / result / 是否下架 / 限制类型，不含正文）。终态后重复处理 409 `REPORT_ALREADY_RESOLVED`。

### 11.9 运营能力

**禁言 / 封禁状态机**（账号级，`im_user_restrictions`）

- 正常 → 禁言（`mute_until`，到期自动恢复）→ 正常（管理员解除）；正常 → 封禁（`banned_at`，`banned_until` 可空 = 永久，到期自动恢复）→ 正常（管理员解除）。禁言与封禁可并存，封禁优先。
- 执行点：发消息、建会话、加成员、改群信息；读、`sync`、举报仍允许。错误 403 `IM_MUTED`（`details.muteUntil`）/ `IM_BANNED`（`details.bannedUntil`）/ `TARGET_RESTRICTED`（拉被封禁用户入群）。
- 每次操作必须带 `reason`（≤500 字符），写 `audit_log`：`admin.im_user_muted` / `admin.im_user_unmuted` / `admin.im_user_banned` / `admin.im_user_unbanned`（metadata 含 userId / reason / until）。
- IM 封禁不改 `users.status`；需同时禁止登录时管理员另行 `suspended` 账号（阶段 1 能力）。

**官方账号**

- `im_official_accounts` 为独立于 `users` 的官方身份（消息 `sender_type=official`，`sender_official_account_id`），只能经 `POST /api/v1/admin/im/official-accounts/{id}/messages` 由管理员发起。
- 发送方式：给定 `targetUserIds`（1–500 / 次），为每个目标懒创建 `type=official` 会话（`direct_key = official:{accountId}:{userId}`），同样走会话 `last_seq`、`im_messages`、`im_user_events`、实时提示与推送；官方消息默认记审核记录但不拦截（`im.moderation.official_strict` 可切换为同样拦截）。不做官方群聊 / 频道、不做全员广播（后续按需另设计）。
- 官方账号停用后历史会话可读，不可再发新消息（403 `OFFICIAL_ACCOUNT_DISABLED`）。

**服务开关与配额**

- 环境变量默认（`KEPCUP_CONNECT_IM_*`，`internal/config` 校验为正数 / 合法时长）：`IM_ENABLED`（默认 `false`，上线时显式打开，或 DB 开关覆盖）、`IM_MAX_GROUP_MEMBERS`（200）、`IM_MESSAGE_MAX_LENGTH`（2000）、`IM_SEND_RATE_PER_MINUTE`（30）、`IM_SEND_RATE_PER_HOUR`（500）、`IM_DAILY_MESSAGE_LIMIT`（2000）、`IM_GROUP_CREATE_PER_DAY`（10）、`IM_RECALL_WINDOW`（2m）、`IM_SYNC_LIMIT_DEFAULT`（100）/ `IM_SYNC_LIMIT_MAX`（200）、`IM_HISTORY_LIMIT_MAX`（100）、`IM_EVENT_RETENTION`（720h = 30 天）、`IM_OFFICIAL_MAX_TARGETS`（500）；附件配置见 §11.3（`KEPCUP_CONNECT_ATTACHMENT_*`）；另新增 `KEPCUP_CONNECT_CENTRIFUGO_HTTP_API_URL` / `_HTTP_API_KEY`（可选，未配置时实时提示降级为轮询）。
- 运行期覆盖（`im_settings`，管理端 `/admin/im/settings`）：`im.enabled`、`im.group_create_enabled`、`im.official_messaging_enabled`、`im.push_enabled`、`im.moderation.pre_check_enabled`、`im.quota.*`；生效值 = DB 覆盖 ?? env 默认，5 秒缓存；写审计 `admin.im_settings_updated`。`im.enabled=false` 时用户侧 IM API 统一 503 `IM_DISABLED`（管理端查询与开关仍可用）。
- 限流实现：分钟 / 小时级用进程内固定窗口（与 §8.3 管理端一致，单实例；多实例需共享存储）；日配额用 `im_user_usage_daily` 事务内原子递增；超限 429 `IM_RATE_LIMITED`（`Retry-After` + `details.retryAfterSec`）或 `IM_QUOTA_EXCEEDED`（`details.quota` / `resetAt`）。

**清理策略（扩展 `jobs purges`）**

- 既有 5 张表逻辑不变（`--retention` 默认 24h、下限 24h）。
- 新增 `admin_sessions`：按 `expires_at < now - retention` 分批删除（阶段 1 遗留项，随 `--retention` 清理）。
- 新增 `audit_log`：单独保留期 `--audit-retention`（默认 180 天，下限 30 天；不随 24h `--retention` 清空）；按 `created_at`（走 0013 索引）分批删除。
- 新增 IM 表：`im_user_events`（`created_at < now - IM_EVENT_RETENTION`，默认 30 天）、`im_push_jobs`（终态且 `created_at < now - 24h`）、`im_moderation_records`（按 `audit-retention`）、`im_user_usage_daily`（`day < current_date - 90` 可选）、`im_attachments`（未绑定孤儿超 `ATTACHMENT_ORPHAN_TTL`（默认 24h）、`status='deleted'` 超 24h：先删 OSS 对象（`local` 删本地文件）成功再删行，失败下轮重试）；`im_messages` / `im_reports` 默认不清理（留证，后续按合规策略定）。

**审计动作**（`audit_log`，`actor_type=admin`，带 IP / UA，metadata 不含消息正文与令牌）：`admin.im_message_deleted`、`admin.im_attachment_downloaded`、`admin.im_report_resolved`、`admin.im_user_muted` / `unmuted` / `banned` / `unbanned`、`admin.im_official_account_created` / `updated`、`admin.im_official_message_sent`、`admin.im_settings_updated`；用户侧 `im.report_created`（`actor_type=user`）、`im.message_blocked`（`actor_type=user` / `system`，只记 messageId / labels，不记正文）。消息本体存 `im_messages`，不逐条写 `audit_log`。

### 11.10 Web Console 运营页（`apps/connect/web`）

沿用 React 19 + `@astryxdesign/core` + React Router 7 + `src/api` 瘦客户端与 `schema.d.ts`（`npm run check:api`）、明暗主题、`AbortController` + 序号防竞态、确认弹窗、游标分页、移动端抽屉；只使用管理端令牌。

| 路由 | 页面 | 能力（对应 API） |
| --- | --- | --- |
| `/im/conversations`、`/im/conversations/:conversationId` | 会话查询 | 列表（类型 / 状态 / 关键词过滤）与详情（成员与角色、公告、最近消息含 system 消息、状态、跳转消息查询） |
| `/im/messages` | 消息查询 | 按会话 / 发送者 / 消息类型（text/image/file/system）/ 审核状态 / 时间 / 正文关键词过滤；详情；下架（原因 + 确认弹窗）；附件消息展示附件元数据，经管理端换取预签名 URL 后直连 OSS 查看 / 下载并记审计 |
| `/im/reports`、`/im/reports/:reportId` | 举报审核 | 队列（状态 / 分类过滤）；消息快照、举报人与被举报人；处置（`action_taken` / `dismissed`，可勾选删除消息、禁言时长、封禁与备注） |
| `/im/moderation` | 审核记录 | `adminListImModerationRecords` 过滤（decision / provider / 会话 / 时间）与详情 |
| `/im/restrictions` | 禁言与封禁 | 当前与历史限制列表；从用户详情或举报处置跳转；解除操作 |
| `/im/official` | 官方账号 | 列表 / 创建 / 编辑 / 启停；按用户列表发官方消息（目标、正文、确认与逐目标结果） |
| `/im/settings` | 服务开关与配额 | 生效值（标注 env / db 来源）、开关切换与配额覆盖表单、保存确认 |
| `/admin/users/:userId`（扩展） | 用户详情 | 新增「IM 限制」区块：当前禁言 / 封禁状态、快捷禁言 / 解禁 / 封禁 / 解封（写原因） |

- 左栏导航新增「IM 运营」分组（会话 / 消息 / 举报 / 审核记录 / 禁言与封禁 / 官方账号 / IM 设置）；沿用 `AppShellLayout` 分组与 ⌘K 搜索。
- 不新增聊天界面、不以普通用户身份调用 `/api/v1/im/*`；所有写操作走确认弹窗并展示结果。

### 11.11 客户端本地存储与同步（KepCup 客户端约定，宿主仓实施）

> 客户端代码在宿主仓（`apps/desktop` / `apps/mobile` + 共享包），不在 `apps/connect`；本节只定本地存储结构、缓存与同步协议、发送 / 接收 / 附件下载约定，聊天 UI 交互细则另出设计。

**存储布局与账号隔离**

- 应用数据目录下按账号隔离：`<appData>/kepcup-chat/<userId>/`（桌面端 Electron `app.getPath('userData')`，移动端沙盒应用数据目录），其下：
  - `chat.db`（SQLite + SQLCipher 加密，WAL 模式，`foreign_keys=ON`，`user_version` 管理 schema 版本；`chat.db` 明文不落盘，首次创建即加密）；
  - `attachments/<yyyy>/<MM>/<attachmentId>.<ext>`（图片 / 文件原文件，扩展名取自服务端 `fileName` 并白名单化，无扩展名则省略）。
- **本地 SQLite 必须加密（2026-12-29 用户已确认）**：使用 SQLCipher 4 / SQLite3 Multiple Ciphers 兼容的加密实现（步骤 6 已选定 `better-sqlite3-multiple-ciphers` 13.2.0，`cipher='chacha20'`，已覆盖桌面 Electron；移动端需原生加密 SQLite 插件，详见 §11.12 步骤 6 实施记录）；每账号一个 32 字节随机库密钥，打开库必带 `PRAGMA key`，WAL / 临时文件同样加密（不留明文 `chat.db-wal` / `chat.db-shm`）；密钥由操作系统安全存储保管（桌面 Electron `safeStorage` / iOS Keychain / Android Keystore），不以明文落盘、不进日志；迁移 / 升级沿用同一密钥；「清除本地聊天记录」时连密钥一起删除，下次登录重新生成新库。
- SQLite 只存文本、元数据与附件**相对路径**（相对账号目录，不存绝对路径，避免路径迁移 / 沙盒容器变化失效）；**不存 BLOB / 图片 / 文件二进制**（2026-12-29 用户明确要求）。
- 账号间物理隔离：切换账号只打开对应 `userId` 目录的库与附件目录，不跨库查询；**退出登录不清理本地聊天数据（2026-12-29 用户已确认）**：保留该账号本地缓存（重新登录同账号复用），退出仅清除内存态与令牌（令牌仍由主进程 `safeStorage` 保管，沿用桌面端现有实现）；设置提供手动「清除本地聊天记录」（删该账号目录下 `chat.db*`、`attachments/`，并删除安全存储中的库密钥）。本地库文件权限 0600、目录 0700。
- 若重装 / 清数据 / 库损坏：丢弃目录并删除安全存储中的库密钥即可，重新登录后生成新密钥与新库并从服务端重建（见下「接收与同步」）。

**SQLite 表设计草案**（字段可按实现微调，约束与索引保留）

| 表 | 关键字段 | 约束 / 索引 | 说明 |
| --- | --- | --- | --- |
| `local_meta` | `key text PK`, `value text`, `updated_at` | — | `schema_version`、`user_id`、`account_cursor`（账号级 `im_user_events.seq`）、`last_sync_at` |
| `conversations` | `conversation_id text PK`, `type`, `title`, `avatar_url`, `owner_user_id`, `announcement`, `status`, `last_seq`, `last_message_at`, `last_message_id`, `last_read_seq`, `unread_count`, `muted_until`, `synced_seq`, `updated_at` | 索引 `(last_message_at DESC)`、`(status)` | 会话列表与未读数；`synced_seq` 为该会话最近一次消息分页 / 增量拉取到的 `im_messages.seq` |
| `members` | `conversation_id`, `user_id`, `role`, `status`, `last_read_seq`, `joined_at` | PK `(conversation_id, user_id)` | 成员快照（用于展示昵称 / 头像，只存非敏感字段） |
| `messages` | `local_id text PK`（客户端生成 UUID）, `message_id text UNIQUE`（服务端 id，发送中 / 失败为空）, `client_msg_id text`, `conversation_id`, `seq integer`（服务端会话内序号，回执前为空）, `sender_type`, `sender_user_id`, `sender_official_account_id`, `message_type` ∈ text/image/file/system, `body text`, `payload_json text`（system 事件）, `reply_to_id`, `attachment_id`, `status` ∈ pending/sending/sent/failed, `error_code`, `created_at_client`, `created_at_server`, `recalled_at`, `deleted_at`, `updated_at` | 唯一部分索引 `(conversation_id, seq) WHERE seq IS NOT NULL`；唯一部分索引 `(sender_user_id, client_msg_id) WHERE client_msg_id IS NOT NULL`；索引 `(conversation_id, seq DESC)`、`(conversation_id, created_at_client DESC)`、`(status) WHERE status IN ('pending','sending','failed')` | 本地权威缓存；`message_id` 用于服务端 upsert 去重，`client_msg_id` 用于发送幂等与回执关联；`status` 只有本账号发出的消息会处于 pending/sending/failed |
| `attachments` | `attachment_id text PK`, `conversation_id`, `message_id`, `file_name`, `mime`, `size_bytes`, `width`, `height`, `sha256`, `remote_status` ∈ none/uploading/uploaded/failed, `local_status` ∈ none/downloading/ready/failed, `local_rel_path`（相对 `<userId>/`）, `downloaded_bytes`, `last_access_at`, `created_at` | 索引 `(conversation_id)`、`(local_status, last_access_at)` | 上传 / 下载状态与本地路径；`local_status=ready` 才把 `local_rel_path` 交给 UI 展示；不存二进制 |
| `outbox` | `client_msg_id text PK`, `conversation_id`, `message_type`, `body text`, `reply_to_id`, `attachment_id`, `attempt_count`, `next_attempt_at`, `last_error`, `created_at` | 索引 `(next_attempt_at)` | 待发送队列（文本 / 图片 / 文件），断网离线或失败重试；成功即删除 |
| `pending_actions` | `id text PK`, `action_type` ∈ read/recall/report, `conversation_id`, `payload_json`, `attempt_count`, `next_attempt_at`, `last_error`, `created_at` | 索引 `(next_attempt_at)` | 离线已读上报、撤回、举报等幂等操作的待发队列（最小实现可先只落 read 位） |

- 桌面端由主进程（或专用 utilityProcess）独占 SQLite 与附件文件读写，renderer 经 IPC 调仓储接口（与阶段 1 主进程保管令牌一致）；移动端同一仓储层单进程使用；仓储层放宿主共享包供两端复用。
- 迁移：线性 `PRAGMA user_version` 迁移脚本；升级前备份 `chat.db.bak`（仍为同密钥加密库，不落明文）；版本高于客户端支持的库拒绝打开并提示升级 App。

**发送流程（先本地可见，后服务端确认）**

1. 文本消息：生成 `clientMsgId`（UUID v4）→ 事务内插入 `messages(status=pending)` 并写 `outbox` → UI 立即展示「发送中」。
2. 图片 / 文件：选文件后落盘到 `attachments/<yyyy>/<MM>/<本地临时名>`（记录 `local_rel_path`，`local_status=ready`）→ 插 `attachments(remote_status=none)` 与 `messages(status=pending)`、`outbox`；UI 用本地路径立即预览 / 展示文件卡片与进度。
3. 网络线程取 `outbox` 按 `next_attempt_at <= now` 顺序发送：有附件先 `POST .../attachments` 上传（拿到 `attachmentId` 回填 `attachments` 与 `messages`，`remote_status=uploaded`），再 `POST /conversations/{id}/messages` 带 `clientMsgId`、`messageType`、`text` / `attachmentId`、`replyToId`；服务端以 `clientMsgId` 幂等，重试不产生重复消息。
4. 收到 201 / 200 回执：事务内按 `client_msg_id` 更新为 `status=sent`、写 `message_id`、`seq`、`created_at_server`，删除 `outbox` 行，更新会话 `last_seq` / `last_message_at` / `last_message_id`。
5. 失败：4xx 业务错误（`MESSAGE_BLOCKED` / `IM_MUTED` / `ATTACHMENT_TYPE_NOT_ALLOWED` 等）置 `failed` 并记 `error_code`，UI 提示可重试或删除；5xx / 断网 / 超时保持 `pending`，指数退避（1s → 2s → … 上限 60s），前台恢复 / 网络恢复立即重试。
6. 离线：`outbox` 持久化，断网期间可读历史、可继续写待发消息，联网后自动补发；撤回 2 分钟窗口以服务端 `created_at` 为准，本地时间仅展示。

**接收与同步（服务端为准，本地可丢弃重建）**

- 权威序号：会话内 `im_messages.seq` + 账号级 `im_user_events.seq`（`account_cursor`），两套互不混用。
- 实时提示：Centrifugo 只用于提示（payload 仅 cursor，不含正文）；客户端收到提示或处于前台 / 重连 / 每 30s 定时兜底时调 `GET /api/v1/im/sync?cursor=<account_cursor>&limit=100` 增量拉取事件，循环直到 `hasMore=false` 并推进 `account_cursor`。事件 payload 带会话 / 消息快照的，按 `message_id`（无则按 `conversation_id + seq`）upsert 到 `messages`（本地同一 `client_msg_id` 的 pending / failed 行先合并回执再更新）；`message.recalled` / `conversation.updated` / `conversation.member_changed` / `conversation.read` 分别更新对应行与会话摘要。
- 会话列表与历史：登录 / 新设备 / 本地为空时先 `GET /im/conversations` 分页拉会话列表 upsert；进入会话按 `GET /im/conversations/{id}/messages?beforeSeq=` 向上翻页缓存；本地有缺口时按 `afterSeq = synced_seq` 补拉。
- 超期回退：`/im/sync` 返回 `resyncRequired=true` 时，清空会话消息缓存（保留本地 `failed` / `pending` 与 `outbox`），按「会话列表 + 每会话最新 N 条（默认 50）分页」全量重建。
- 撤回 / 删除：按事件把 `recalled_at` / `deleted_at` 置位并清空正文，UI 显示「已撤回」或隐藏；本地缓存不保留已撤回正文。
- 幂等与并发：所有 upsert 在单 SQLite 写事务内按主键 / 唯一索引 `ON CONFLICT DO UPDATE`；消息到达与发送回执竞争时以 `message_id` / `client_msg_id` 合并，不产生重复行。
- 已读：进入会话 / 看到最新消息后更新本地 `last_read_seq`（`GREATEST`）、清零本地未读，异步 `POST /read {seq}`，失败进 `pending_actions` 重试；其它设备通过 `conversation.read` 事件同步。

**附件下载（懒下载 + 预签名 URL 直连 OSS + 本地缓存）**

- 收到图片 / 文件消息时只在 `attachments` 插一行（`local_status=none`），UI 显示占位（图片灰块 / 文件卡片名称与大小）；进入可视区域或用户点开时按 `attachmentId` 调 `GET /api/v1/im/attachments/{attachmentId}`（Bearer 令牌，鉴权换取短时效预签名 URL，`{url, expiresAt, fileName, mime, sizeBytes, sha256}`），随后**客户端直连 OSS 下载**（支持 `Range` 续传）写入 `attachments/<yyyy>/<MM>/<attachmentId>.<ext>.part`，校验 `sizeBytes` 与 `sha256` 通过后原子 rename 到正式路径，回填 `local_rel_path`、`local_status=ready`、`last_access_at`。
- URL 过期（OSS 403）时重新调用换取接口拿新 URL，从已下载字节数续传；同一 `attachmentId` 并发请求去重（单飞）；下载失败置 `failed` 可重试；换取接口 404（已撤回 / 已删除 / 已非成员）标为不可用并提示「文件已失效」；预签名 URL 与 sha256 不写日志。
- 桌面端媒体播放 / 原图查看不把预签名 URL 交给渲染层：主进程按 `kepcup-chat:` 协议代理取流（Range 透传，预签名过期重换一次，不落盘不写日志）；`getAttachmentUrl` 只返回协议 URL。本地缓存不因换取签名 403/404 被标为失效（已缓存文件仍可离线查看）。
- 打开：图片读本地路径展示（大图可选本地生成缩略图缓存，不与 SQLite 混存）；文件用系统默认应用打开本地路径，不经过服务端。

**容量与清理**

- 附件本地缓存上限默认 2 GiB / 设备（设置项可调），按 `last_access_at` LRU 淘汰 `local_status=ready` 且未被 outbox / pending 引用的本地文件（原图与缩略图 / 预览图变体合并统计与排序；原图记 `attachmentId`，变体记 `attachmentId:variant`）；淘汰后 `local_status=none`、保留元数据，再次查看重新下载。启动时清理 `attachments/.tmp/` 未完成 `.part` 文件。
- 消息本地保留：默认不自动删除（与微信一致，用户可手动「清空该会话本地记录」）；服务端仍是权威，本地删除不影响其它设备。清空会话只删该会话消息与未被其它会话引用的附件文件。
- 附件不计入 `chat.db`（只存路径），`chat.db` 可按需手动 / 启动低峰 `VACUUM`。

**版本与兼容**

- 服务端消息 schema 以 OpenAPI 为准；客户端遇到未知 `messageType` 或 system `event` 按占位（「不支持的消息类型」）渲染，不丢弃行。
- 本地 schema 只增不改字段语义；升级脚本幂等；支持旧库升级与无库新建两条路径。

### 11.12 实施拆分与验证标准

| 步骤 | 内容 | 验证标准 |
| --- | --- | --- |
| **1 · 服务端核心数据 + 用户侧 IM 核心 API（已完成 2026-12-29）** | 迁移 `0008_im_core`（含群公告字段、`message_type` ∈ text/image/file/system、`payload`、usage 表附件列）+ `db/queries/im_*.sql` + `sqlc generate`；`internal/im`（会话、群聊完整能力：建群 / 邀请 / 移除 / 退群 / 角色与群主转让 / 改群名头像公告 / 系统消息；消息、撤回、已读、sync、限流 / 日配额）；契约用户侧端点（会话 / 群成员与角色 / 消息 / 撤回 / 已读 / sync / 举报 / push-token；附件消息在步骤 2 接入前返回 400，审核先默认放行、举报落表）；`authMiddleware` 纳入 `/api/v1/im` | `gofmt -l .` 空；`go vet ./...`、`go build ./...`、`go test ./...`（真实 PG 集成：1:1 幂等、群权限与群主转让 / 成员上限 / 系统消息、并发同会话 `seq` 不重复、`clientMessageId` 幂等、游标增量与多端、已读位单调、日配额）；`sqlc generate` 后 `git diff --exit-code internal/store`；`scripts/sync-openapi.sh --check`；宿主 `pnpm --filter @kepcup/shared check:openapi && pnpm --filter @kepcup/shared check:generated`；Web `npm run check:api && npm run typecheck` |
| **2 · 服务端附件存储与上传下载（已完成 2026-12-29）** | 迁移 `0009_im_attachments`；`internal/blob`（`oss` 正式实现，SDK `github.com/aliyun/aliyun-oss-go-sdk/oss`；`local` 仅本地 dev / 测试）与 `KEPCUP_CONNECT_ATTACHMENT_*` 配置（OSS endpoint / bucket / region / prefix / 凭据、下载 URL TTL 默认 300s；`store=oss` 缺项构造期 fail-closed）；上传端点经 connect 中转（multipart 流式校验 → OSS `PutObject` → 落库 `im_attachments`；大小 / 类型 / 嗅探 / 宽高 / SHA-256 / 配额）；鉴权换预签名 URL 端点（成员校验 → 短时效预签名 GET URL，带 `response-content-disposition` / `response-content-type`，返回 `{url, expiresAt, fileName, mime, sizeBytes, sha256}`）；发送消息引用 `attachmentId` 绑定、撤回 / 下架联动、`jobs purges` 孤儿清理；错误码 | 集成测试（`local` 存储 + mock presigner）：上传 → 发送绑定 → 成员换取 URL 200（校验 URL / TTL / disposition）/ 非成员 403 / 上传者本人可预览 / 超限 413 / 类型 415 / 配额 429 / 重复绑定 409 / 撤回或下架后换取 404；`oss` 适配器单测（mock OSS：Put / Delete / Check / PresignGet 参数与签名字段、缺配置 fail-closed）；`jobs purges` 孤儿超期清理且 OSS 对象被删；断言 PostgreSQL 不含二进制（对象在 blob 存储，非数据库）；`go vet ./... && go build ./... && go test ./...`；`scripts/sync-openapi.sh --check`；Web `check:api && typecheck` |
| **3 · 审核 / 举报 / 官方账号 / 运营 admin API（已完成 2026-12-29）** | 迁移 `0010_im_moderation`、`0011_im_official_settings`；`internal/moderation`（仅 `local` 关键词规则，不做 `aliyun` 内容安全适配器）；发送前 / 后审核（含 caption）；举报状态机与处置；禁言 / 封禁；官方账号与发送；`/api/v1/admin/im/*` 全部端点（含附件查看：换取预签名 URL 并审计）；开关 / 配额生效值与缓存 | 集成测试：审核 block / review / post 复核（含附件消息 caption）、举报状态机与重复举报、禁言封禁到期与 403 错误码、官方账号懒建会话与发送、settings 开关与审计、管理端附件下载换取预签名 URL 与审计（metadata 含 urlExpiresAt）、用户令牌与管理端令牌互不通用；`go vet ./... && go build ./... && go test ./...`；`scripts/sync-openapi.sh --check`；宿主契约检查；Web `check:api && typecheck && npm test && npm run build` |
| **4 · 实时投递 + 多端同步 + 离线推送（已完成 2026-12-29）** | 迁移 `0012_im_push`；Centrifugo HTTP API 客户端（publish 提示 / disconnect，未配置降级）、订阅校验端点 `POST /internal/centrifugo/subscribe-check` 与 token `sv` / `sid` claim、订阅声明字段兼容（`subs` / `channels`）；推送 provider 接口 + `noop` / `apns` + worker（附件消息文案）；设备吊销触发断开；`updatePushToken` 落地 | `go test -race ./internal/im ./internal/push ./internal/httpapi ./internal/realtime`；httptest 假 Centrifugo / 假 APNs（发布失败不阻断、提示 payload 不含正文与附件 URL、推送指数退避、410 清 token、无凭据 noop、system 消息不推送）；`go vet ./... && go build ./... && go test ./...`；`scripts/sync-openapi.sh --check`；Web `check:api && typecheck` |
| **5 · Web Console 运营页（已完成 2026-12-29）** | §11.10 路由 / 页面 / API 封装 / 单测 / 导航（含消息附件元数据查看下载）；`npm run check:api` 同步 schema | Web `npm run check:api`、`typecheck`、`npm test`、`npm run format:check`、`npx astryx doctor`、`npm run build` 全绿；本地 dev（15173 / 后端 8080）实测会话查询、消息与附件查看下载、下架、举报处置、禁言封禁、官方账号发送、开关保存 |
| **6 · 客户端 SQLite 缓存与同步层（宿主仓）（已完成 2026-12-29）** | 共享仓储包（如 `packages/chat-store`）：加密 `chat.db`（SQLCipher 4 / SQLite3 Multiple Ciphers 兼容实现，打开必带 `PRAGMA key`、WAL 加密、明文库不落盘；每账号 32 字节随机密钥由 `safeStorage` / Keychain / Keystore 保管，清除本地聊天记录时连密钥一起删）与 `user_version` 迁移、conversations / members / messages / attachments / outbox / pending_actions、发送与重试幂等流水线、`/im/sync` 增量拉取与超期全量重建、附件下载（调换取接口拿预签名 URL → 直连 OSS 下载 / 校验 / 续传 / URL 过期重换）/ LRU、账号目录隔离与清除；退出登录不清理本地聊天数据（仅清内存态与令牌）；桌面主进程 IPC 接口与移动端接入 | 宿主 `typecheck` / `lint` / `test` 全绿；单测用临时目录 + 真实加密 SQLite：迁移幂等、库密钥不以明文落盘 / 进日志、磁盘文件非明文（无 SQLite 明文头）、WAL 加密、无密钥打不开、清除本地记录后密钥一并删除；离线发送重试与幂等回执、回执与同步竞争去重、事件增量与 `resyncRequired` 全量重建、预签名 URL 过期重换与 Range 续传校验、LRU 淘汰、账号切换隔离、退出登录保留本地缓存、断言库内无 BLOB（表结构 / 文件大小） |
| **7 · 客户端聊天 UI 与联调（宿主仓）（已完成 2026-12-29）** | 会话列表、聊天窗口、文本 / 图片 / 文件发送与预览下载、system 消息、撤回 / 已读 / 失败重试、离线与重连提示；对本地 connect dev（web 15173 / 后端 8080，附件配 OSS 测试桶）+ Centrifugo 联调 | **桌面端**端到端实测（移动端聊天 UI 因缺少 Capacitor 加密 SQLite 原生插件尚未接入，见步骤 6/7 实施记录）：两账号单聊与群聊发文本 / 图片 / 文件（预签名 URL 直连 OSS 下载与过期重换）、断网发送重连补发、多设备同步、附件落盘路径正确且 `chat.db` 无 BLOB 且为加密库、清本地缓存后从服务端重建；宿主构建与现有测试全绿 |
| **8 · 阶段 1 遗留硬化 + 真实 Centrifugo 联调（已完成 2026-12-29）** | 管理端独立签名密钥或独立 `kid`（`KEPCUP_CONNECT_ADMIN_JWT_PRIVATE_KEY_PATH` / `_KEY_ID`，生产必填）；真实 Centrifugo v6 进程联调（本地 `deploy/docker-compose.yml` 启用 `centrifugo/centrifugo:v6` + `centrifugo/config.json` 样例；生产计划部署在阿里云轻量应用主机单机，Centrifugo 配置与 `KEPCUP_CONNECT_CENTRIFUGO_HTTP_API_URL` / `_HTTP_API_KEY` 走部署环境变量，补充轻量主机部署说明）；订阅校验端点与 `disconnect` 联调；迁移 `0013_ops_hardening` + `jobs purges` 清理 `admin_sessions` / `audit_log`（`--audit-retention`）/ `im_user_events` / `im_push_jobs` / `im_attachments` 孤儿与 deleted 对象 | 真实 Centrifugo 进程联调（签发 token → ws 连接 → 订阅 `user:{id}` → 发消息收到 `sync` 提示 → 拉取增量；吊销设备 / 移除成员后连接被断开或订阅被拒；附件消息端到端：换取预签名 URL → 直连 OSS 下载校验）；`go test -race ./...` 全绿；`scripts/sync-openapi.sh --check`；宿主 `check:openapi`；Web `check:api` |

**步骤 6 实施记录（2026-12-29，宿主仓）**

- **选型与理由**：新建共享包 `packages/chat-store`（`@kepcup/chat-store`）；加密 SQLite 复用 `better-sqlite3-multiple-ciphers` 13.2.0（SQLite3 Multiple Ciphers，`PRAGMA cipher='chacha20'` + 32 字节 raw key；与 `@kepcup/core` / 桌面 `team-cache` 同款，仓库已为 Electron 编译，不需要新装 / 编译原生绑定）。实测主库与 `chat.db-wal` 均无 `SQLite format 3` 明文头、正文不以明文出现在 wal / db，关闭时 `wal_checkpoint(TRUNCATE)` 清掉 `-wal` / `-shm`（`-shm` 仅为页号 / 校验共享内存索引，无正文）。**移动端阻塞（如实说明）**：`better-sqlite3-multiple-ciphers` 是 Node 原生模块，无法在 Capacitor WebView 加载；现仓没有带 SQLCipher / SQLite3MC 的 Capacitor SQLite 插件且当前环境无法安装新原生依赖。已提供移动端密钥适配器 `SecureBridgeChatKeyStore`（接到 iOS Keychain / Android Keystore 原生插件，禁止 localStorage / Preferences）与 `packages/chat-store/README.md` 接入说明；移动端运行时 SQLite 适配待原生插件补齐，不在本轮假绿。
- **实现要点**：`ChatStore` 每账号一库 `<appData>/kepcup-chat/<userId>/chat.db`（目录 0700、库 / wal / shm / 附件文件 0600），打开必带 `PRAGMA key`、`journal_mode=WAL`、`foreign_keys=ON`、`temp_store=MEMORY`；有库无密钥抛 `CHAT_KEY_MISSING`、密钥错 / 损坏抛 `CHAT_DB_UNREADABLE`，绝不悄悄重建；每账号 32 字节随机密钥经 `ChatKeyStore` 注入（桌面 `SafeStorageChatKeyStore` 用 Electron `safeStorage` 密文落 `<appData>/kepcup-chat-keys/<userId>.key`，不可用 fail-closed；密钥不入库、不进日志）；线性 `user_version` 迁移（升级前 checkpoint 并复制同密钥加密的 `chat.db.bak`）；表 `local_meta` / `conversations` / `members` / `messages` / `attachments` / `outbox` / `pending_actions`（全部 TEXT / INTEGER，无 BLOB 列，附件只存相对路径）；未知 messageType / 未知 system event 原样保留行。
- **发送 / 同步 / 附件**：outbox 先本地 pending 再发送（附件先上传并迁移本地附件 id 为服务端 id，再发消息；`clientMessageId` 幂等；回执与 `message.created` 事件按 `message_id` / `client_msg_id` / `(conversation_id, seq)` 合并去重，任一路径先到都清 outbox；4xx 业务错误置 failed 可手动重试，429 按 `retryAfterSec`、5xx / 网络按 1s→2s→…60s 退避，`status=sending` 重启回退 pending）。`syncOnce` 首次无游标先取当前游标再全量重建（会话列表 + 每会话最新 N 条），有游标按 `GET /im/sync` 循环增量应用并持久化 `account_cursor`；`resyncRequired` 清空服务端消息缓存（保留本地 pending / failed 与 outbox）后重建；`fillConversationGap` 按 `afterSeq` 补缺口、`loadOlderMessages` 按 `beforeSeq` 翻页。附件下载调换取接口拿短时效预签名 URL 后直连下载（不记日志、不落盘）：支持 403 过期重换、`.part` Range 续传与 Content-Range 校验、大小 + sha256 校验、同一 attachmentId 单飞、404/403 标失效；落 `attachments/<yyyy>/<MM>/<attachmentId>.<ext>`；默认 2 GiB LRU 按 `last_access_at` 淘汰 ready 附件（保留元数据、保护 outbox / pending 引用文件）。`clearLocalData` 删账号目录并删 KeyStore 密钥；清空会话只删该会话消息与无引用附件文件。
- **客户端接入**：桌面主进程新增 `ChatIpcHost` 并注册 `platform:chat:*`（`packages/chat-store/src/ipc.ts`、`apps/desktop/src/main/index.ts`）；preload 暴露 `platform.chat.*`（`apps/desktop/src/preload/index.ts` / `shim.d.ts`）；令牌仍只在主进程，由 `ConnectAccount` 提供 access token / 401 轮换；`@kepcup/shared/connect` 的 `ConnectClient` 补齐阶段 2 用户侧 IM 方法（会话 / 群成员与角色 / 消息 / 撤回 / 已读 / sync / 举报 / push-token），`createChatApiFromConnectClient` 复用；退出登录只关库句柄（保留本地数据与密钥），`clearLocalData` 才清数据与密钥。聊天 UI 与真实链路联调属步骤 7，未在本轮实现。
- **验证**：`packages/chat-store/test/` 4 个测试文件 32 个单测（真实加密 SQLite + 临时目录）覆盖迁移幂等 / 旧库升级备份 / 密钥不明文落盘不进日志 / 非明文库 + WAL 加密 / 无密钥与错密钥打不开 / 清除后密钥一并删除 / 离线重试与幂等回执 / 回执与同步竞争去重 / 事件增量与 resyncRequired 重建 / 预签名过期重换与 Range 续传 / sha256 校验 / LRU / 账号隔离 / 退出保留 / 无 BLOB 列；宿主仓 `pnpm typecheck` 全绿、变更文件 eslint / prettier 通过、`pnpm --filter @kepcup/desktop run build` 通过；`pnpm test` 中 chat-store / shared / 桌面 connect-account 与 pack-hooks 等全部通过，仓库基线另有 7 个既有失败（schema parity / core 迁移与工具注册表 / wiki-text-source / agent-capabilities 工具数）与本步无关；根 `pnpm lint` 对嵌套仓 `apps/connect/web`、`apps/desktop/release|resources`、`apps/team-server/deploy-out` 等既有文件报错，本轮变更文件 lint 全绿。

**步骤 7 实施记录（2026-12-29，宿主仓）**

- **实现范围**：桌面端渲染层是 Svelte 5（非 React；React 19 只用于 `apps/connect/web` 运维控制台），聊天 UI 按现有桌面风格放在 `apps/desktop/src/renderer/src/lib/features/connect-im/`：`connect-im.svelte.ts`（状态与同步 / 发送 / 附件下载 / 刷新）、`ConnectImView.svelte`（会话列表、新建单聊 / 群聊、清除本地记录确认、鉴权 / 错误态）、`ConnectChatWindow.svelte`（消息流、加载更早、离线 / 重连 / 同步 / 待发提示、输入框与附件选择）、`ConnectMessageItem.svelte`（text / image / file / system / 未知类型占位、撤回、发送中 / 失败重试、已读）、`ConnectAttachment.svelte`（图片懒下载 + 进度 + 预览灯箱、文件下载 / 打开 / 在文件夹中显示 / 重试）、`connect-im-format.ts`（标题 / 摘要 / 系统事件文案 / 撤回窗口）。全部经 preload `platform.chat.*` 调主进程加密 SQLite，不在渲染层直连库或网络。
- **入口与开关**：左栏 Connect IM 混排与初始化自 §11.24 起在桌面端点**始终启用**（原 `feature-flag.ts` 的 `connectEntryVisible()` 开发环境开关已移除）；设置 → KepCup Connect（2027-01-01 起为顶层设置分区，位于个人资料下方）同样不受环境限制（桌面端点且 `platform.connectAccount` 可用时始终显示）。
- **主进程 / IPC 扩展**：`packages/chat-store` 新增 `createConversation`（返回归一后的 `ConversationRecord`）、`refreshConversation`（`getConversation` 拉取成员并 upsert，用于 1:1 对端显示名）、`getAttachment`、`readAttachment`（本地附件 base64，≤16 MiB，仅供预览）；`platform:chat:*` 与 preload/shim 同步补齐。`ConnectAccount` 从登录 / 刷新响应持久化 `deviceId` / `sessionId`（旧会话文件通过 `/api/v1/me/sessions` 的 `current` 补全），新增仅主进程可用的 `mainProcessRealtimeToken()`（401 刷新一次重试）。主进程新增 `ConnectRealtime`（依赖 `centrifuge@5.9.1` 官方客户端，Node 全局 WebSocket），申请 token 后连接 Centrifugo，收到 `{"type":"sync","cursor":N}` 仅通过 IPC 事件 `chat:sync-hint` 通知渲染层触发 `/im/sync`；token 与 WebSocket 均在主进程，不暴露给渲染层。**Centrifugo 实测要点**（已被步骤 8 取代）：connect token 已含 `subs` 声明，Centrifugo 会建立 server-side subscription，客户端应监听 client 级 `publication`（再次 `newSubscription().subscribe()` 会返回 105 already subscribed）；频道 `user:{userId}` 含命名空间分隔符 `:`，Centrifugo 配置必须定义名为 `user` 的 channel namespace（否则连接验签 102 unknown channel）——供步骤 8 真实 Centrifugo 配置采用。**已被步骤 8 取代**：真实 Centrifugo v6 的 subscribe proxy 不代理 token 声明的订阅，connect token 不再写 `channels` / `subs`（改为写 `meta`），客户端按响应 `channels` 显式订阅 `user:{userId}`，见步骤 8 实施记录。
- **同步策略**：实时提示 → 渲染层 `chat.sync()` 增量；未连上 / 未配置 Centrifugo 时前台每 30s 轮询兜底；`online` / `focus` / `visibilitychange` 恢复时立即 flush outbox + pending_actions + sync；收到新消息且当前会话打开时自动推进已读；离线发送失败保留 pending / outbox 并在 2s 定时重试，`retried>0` 显示网络异常提示，恢复后自动补发并清除提示。
- **联调实测（临时脚本，已删除）**：独立测试 PostgreSQL 库 + 本地构建 connect（端口 18080 / 18081）+ `centrifugo/centrifugo:v6.10.5` 容器（token secret 与 Connect 共享、HTTP API 发布提示）+ Electron 打包（`pnpm --filter @kepcup/desktop build`）由 Playwright 驱动真实桌面端，B 账号走真实 Connect API。验证结果：
  - 双账号单聊：A UI 发文本 → B API 可见；B API 发文本 → A 经 Centrifugo 实时提示到达（实测 19–50ms，远快于 30s 轮询），实时状态 `connected`。
  - 附件（`ATTACHMENT_STORE=oss` + 本机 mock OSS HTTP 端点，无真实阿里云凭据）：A UI 发图片 / 文件 → B 换取预签名 URL 并下载字节一致；B 发图片 → A 自动下载并显示预览，本地落盘 `attachments/<yyyy>/<MM>/<attachmentId>.<ext>` 且内容/大小一致；B 发文件 → A 点击下载落盘内容一致；`chat.db` 文件头非明文 SQLite、库与 WAL 不含消息明文、migration 无 BLOB 列。
  - 群聊：A UI 建群（系统消息「群聊已创建」+ 成员数）、A/B 双向文本、A 撤回成功并显示「已撤回」/ 列表摘要更新。
  - 断网补发：停止 connect 服务后 A 发送进入 pending 并显示待发与网络异常提示；重启服务后自动补发为 sent，B API 可见，提示消失。
  - 多端同步：同一账号在两个独立桌面实例（不同 device / userData）登录；设备 2 打开即从服务端重建历史并看到设备 1 消息，设备 2 发送后设备 1 经实时提示在约 40ms 内收到，双端本地 `chat.db` 均加密。
  - 清本地缓存：清除后重新建库（新 inode）、旧本地数据与密钥删除，会话列表与消息从服务端重建。
  - local 存储模式（端口 18080，`ATTACHMENT_STORE=local`）：上传 / 发送 / 发送方本地预览与落盘路径正常；**发现服务端契约缺口（未改 connect 仓）**：`local` 实现不提供预签名 URL，接收方 `GET /api/v1/im/attachments/{id}` 返回 503 `ATTACHMENT_STORE_UNAVAILABLE`，因此纯 `local` 模式无法完成接收方下载 / 图片预览联调；附件下载链路已用 `oss` 适配器 + 本机 mock OSS 端点验证，真实阿里云 OSS 桶与真实预签名仍待用户提供桶与凭据后联调（§11.13 #13）。
- **未覆盖 / 遗留**：① 真实阿里云 OSS 桶（无凭据）、真实 APNs 推送（noop 降级）、真实 Centrifugo `proxy_subscribe` 订阅校验（属步骤 8，本地 Centrifugo 未启用 proxy）；② 移动端聊天 UI 未接入（Capacitor 缺少加密 SQLite 原生插件，见步骤 6 记录，本步仅桌面端实测，复用 `connect-im-format`/平台接口需补移动端 SQLite 运行时）；③ 未知 messageType / system event 占位由 `connect-im-format.svelte.test.ts` 与静态守卫覆盖，未向服务端注入未知类型行做真机渲染；④ `chat.db` 加密通过文件头 / 明文检索与 migration 断言验证，未用 SQLCipher CLI 解密核对表结构。
- **验证**：`pnpm --filter @kepcup/chat-store run build`、`pnpm --filter @kepcup/chat-store test`（4 文件 33 测试通过）、`pnpm --filter @kepcup/desktop run typecheck`、`pnpm --filter @kepcup/desktop run build` 通过；新增桌面单测 `connect-realtime.test.ts`、`connect-account.test.ts`（19 通过）、`connect-im-format.svelte.test.ts`（6 通过）、`platform-chat.test.ts`、`connect-im-ui.test.ts`、`locales.test.ts` 全部通过；`desktop` / `desktop-svelte` 两个测试项目全绿（`sidebar-active-class.test.ts` 计数随新增入口更新）；改动文件 eslint / prettier 通过。根 `pnpm typecheck` 全绿；全仓 `pnpm test` 为 15380 passed / 9 failed（8 文件），均为仓库既有基线（schema parity、core 迁移与工具注册表、wiki-text-source、agent-capabilities 工具数等），与本步无关。

**步骤 8 实施记录（2026-12-29，connect 仓 + 宿主仓）**

- **管理端独立签名密钥**：config 新增 `AdminJWTConfig`（`KEPCUP_CONNECT_ADMIN_JWT_PRIVATE_KEY_PATH` / `KEPCUP_CONNECT_ADMIN_JWT_KEY_ID`，默认 kid `kepcup-connect-admin-1`）；生产 `ValidateForServe` 必填（缺项 fail-closed），dev 兜底进程内临时密钥；`Validate` 拒绝与用户 JWT 同 kid 或同私钥路径；`admin.AdminJWTConfig` 改用管理端独立私钥 / kid 且不继承 `JWT_ADDITIONAL_PUBLIC_KEYS`（管理端公钥不发布到用户 JWKS）；`admin login` CLI 改需 `KEPCUP_CONNECT_ADMIN_JWT_PRIVATE_KEY_PATH`。测试覆盖缺项 fail-closed、用户/管理端令牌双向不通用、kid 不一致拒绝、token header kid。
- **迁移 `0013_ops_hardening`**：`audit_log (created_at)` 索引（`admin_sessions` 复用 0006 的 `expires_at` 索引）；`migrations/migrate_test.go` 更新版本数 / 版本断言 / 索引存在与 down 回退断言。
- **`jobs purges` 扩展**（`internal/purge` + `db/queries/purge.sql` + `sqlc generate`）：新增清理 `admin_sessions`（过期超 `--retention`）、`audit_log` 与 `im_moderation_records`（按 `--audit-retention`，默认 180d、下限 30d；支持 `180d` / 小时写法）、`im_user_events`（按 `--im-event-retention`，缺省取 `KEPCUP_CONNECT_IM_EVENT_RETENTION`=30 天）、`im_push_jobs`（仅终态 sent/failed/dropped 且超 24h）、`im_user_usage_daily`（`day < current_date - 90`）；附件孤儿 / deleted 清理逻辑不变（对象删除失败下轮重试）。单测 + 真实 PG 集成测试覆盖各表过期 / 未过期边界、幂等与越界参数。
- **Centrifugo v6 部署配置**：新增 `deploy/centrifugo/config.json` 样例（`channel.namespaces` 的 `user` 命名空间 + `subscribe_proxy_enabled: true`；`channel.proxy.subscribe` + `include_connection_meta: true`；`client.token.hmac_secret_key` / `http_api.key` 由环境注入）；`deploy/docker-compose.yml` 增加 `profiles: ['realtime']` 的 `centrifugo/centrifugo:v6.10.5` 服务（`CENTRIFUGO_CHANNEL_PROXY_SUBSCRIBE_HTTP_STATIC_HEADERS` 注入 `Authorization: Bearer <proxy secret>`）；connect README 增加本地 compose 与阿里云轻量应用主机单机部署说明（含必须环境变量，不含真实凭据）。
- **token / 订阅校验调整（真实 Centrifugo 实测结论）**：v6 实测确认 ① `channel.proxy.subscribe` 只对未在连接 token 里声明、且命名空间开启 `subscribe_proxy_enabled` 的订阅生效（token 声明 `subs` / `channels` 的订阅直接放行、不回调 proxy）；② subscribe proxy 请求体为 `{client, transport, protocol, encoding, user, channel, meta?}`，不含连接令牌；`meta` 来自连接 JWT 的 `meta` claim（须配置 `include_connection_meta: true`）；③ 代理 HTTP header 用 `channel.proxy.subscribe.http.static_headers`（`http_headers` 是另一套透传字段，不是静态头）。据此：connect token 不再写 `channels` / `subs`，改为写 `meta: {device_id, sv, sid}`（顶层 claim 保留兼容）；`internal/realtime/subscribe_check.go` 支持 `meta` 形态（无 token 时以 `user` + `meta` 核对，缺两者拒绝 `missing_token_or_meta`）；宿主桌面端 `ConnectRealtime`（`apps/desktop/src/main/connect-realtime.ts`）改为按 `/realtime/token` 响应的 `channels` 显式 `newSubscription(channel).subscribe()`，监听订阅级 `publication`（保留 client 级兼容），`stop()` 退订。`/realtime/token` 契约未变（无 OpenAPI 改动）。
- **真实 Centrifugo v6 联调（临时测试库 / 进程 / 容器 / 脚本均已清理）**：`centrifugo/centrifugo:v6.10.5` + 本地构建 connect（18080）+ mock OSS HTTP 端点。实测结果：ws 连接 → 显式订阅 `user:{id}` 经 proxy_subscribe 回调（日志 4 次 subscribe-check 均 200）→ 发消息收到 `{"type":"sync","cursor":1}`（无正文）→ `/api/v1/im/sync` 拉到增量事件；越权订阅他人 `user:{A}` 被 proxy 拒绝（客户端收到 `403 channel_not_allowed`）；移除群成员后不再收到该群消息 sync 提示且增量同步不含该消息；`DELETE /me/devices/{id}` 后在线连接被 disconnect（ws 关闭）、旧 access token 换 token 401、旧 connect token 直接调 subscribe-check 与真实 Centrifugo 订阅均被拒（`403 device_revoked`）；附件端到端（`ATTACHMENT_STORE=oss` + mock OSS）：上传 → 发 file 消息 → 接收方换预签名 URL（`kepcup-test.localhost:19000`，含 `Signature` / `Expires` / `response-content-disposition` / `response-content-type`）→ 直连下载 200 与 Range 206、字节与 sha256 一致；管理端 CLI `admin create` / `admin login` 使用独立私钥签发（header kid `kepcup-connect-admin-*`），管理端 API 200 / 用户 API 401，用户 token 调管理端 API 401，未配 `ADMIN_JWT_PRIVATE_KEY_PATH` 时 `admin login` 直接报错。
- **验证**：`gofmt -l .` 空；`go vet ./...`、`go build ./...`、`go test -race ./...`（真实 PG：`kepcup_connect_test`）全绿；`sqlc generate` 后 `internal/store` 无差异；`scripts/sync-openapi.sh --check` 通过；宿主 `pnpm --filter @kepcup/shared check:openapi && check:generated` 通过；Web `npm run check:api && npm run typecheck` 通过；宿主变更文件 eslint / prettier 通过、`apps/desktop` typecheck 与 `connect-realtime.test.ts` 通过。
- **未覆盖 / 风险**：真实阿里云 OSS 桶对象上传下载（无凭据，继续以 mock OSS 端点验证预签名换取与下载校验）；真实 APNs（无凭据，`PUSH_PROVIDER=none` noop 降级）；阿里云轻量应用主机上的实际部署与 `wss://` TLS 终接（交付配置样例 + 部署说明，本地已实测 `ws://`）；迁移后的存量 `realtime` 旧 token（带 `subs`）在 TTL 1h 内仍会被 Centrifugo 按 token 授权订阅（无 proxy 校验），属令牌轮换窗口。
- **涉及文件**：connect 仓（`internal/config`、`internal/admin`、`internal/realtime`、`internal/purge`、`internal/httpapi`、`migrations/0013_*`、`db/queries/purge.sql`、`internal/store/purge.sql.go`、`cmd/connect`、`deploy/centrifugo/config.json`、`deploy/docker-compose.yml`、`deploy/connect.env.example`、`README.md` 及相关测试）；宿主仓（`apps/desktop/src/main/connect-realtime.ts` + 测试、`docs/design/71-connect.md`）。

**Round 1 独立审查修复记录（2026-12-29，connect 仓 + 宿主仓）**

- **流程约定**：每个阶段完成后由 KepCup审查专员独立审查、实施方按报告逐条修复（含自检与补测）后再交付；Round 1 审查 19 条（P1 2、P2 7、P3 10，无 P0）已全部修复。
- **服务端（connect 仓）**：C-02/C-07 发送限流移到审核之前、blocked 消息同样受日配额约束；迁移 `0014_im_blocked_seq` 让 blocked 消息用负整数独立序号（不消耗会话 seq / 不推进 last_seq / 不计未读）；C-04 `messageSnapshot` 对下架 / rejected / blocked / 已撤回消息清空正文、不携带附件并写 `recalledAt`；C-08 `sync_limit_default <= sync_limit_max <= 200` 跨字段校验（Web 设置页同规则）；C-09 附件上传独立超时（按附件上限换算，下限 5 分钟 / 上限 30 分钟，`WriteTimeout` 同步抬高，读取每轮检查 ctx）；C-10 生产 `ValidateForServe` 强制 `ATTACHMENT_STORE=oss`、`CENTRIFUGO_PROXY_SECRET`、OSS/APNs/SMS 端点 https、禁止 `CENTRIFUGO_ALLOW_UNSIGNED_CLAIMS`；C-11 订阅校验内部端点仅 loopback / 内网来源（公网 403，反代不得转发 `/internal/*`）、无签名 claims 对象 token 默认拒绝（仅显式开关兼容测试）；C-12 `cursor > current` 返回 `resyncRequired=true`；C-13 附件清理按 `(created_at, id)` 键集游标继续遍历（失败旧行不阻塞后续行）；C-14 推送错误按 rune 截断并清洗控制字符；C-19 `createConversation` 429 仅 `IM_QUOTA_EXCEEDED`、群聊 / 官方会话成员 `lastReadSeq` 恒为 0（契约描述同步）。
- **客户端（宿主仓）**：C-01 `ConnectAccount` 刷新单飞（并发 401 只提交一次 refresh token）+ 持久化串行化；C-05 refresh 429/5xx 按可重试保留会话（仅 400/401/403 等终态清会话）；C-16 冷启动 `#ensureLoaded` 单飞；C-15 实时仅在订阅 `subscribed` 后上报 connected，订阅被拒 / 退订降级 disconnected；C-06 `platform:chat:open` / `clearLocalData` / API 调用绑定当前登录 Connect 账号（userId 随会话落盘），跨账号拒绝（`CHAT_ACCOUNT_MISMATCH`），删除 `sourcePath` 任意文件分支（仅接受 `bytesBase64`）；C-03 客户端 `pending_rebuild` 标志 + 重建成功后才提交游标（重建失败下次仍重建）；C-04 客户端 `message.recalled` 缺 `recalledAt` 时按事件时间置位并清空附件引用；C-17 本人被移出 / 退出群聊在本地标记 left / removed 并从会话列表隐藏。
- **文档（C-18）**：`apps/connect/README.md` 阶段表（阶段 2 已完成、阶段 3 已取消）与迁移列表（补 0007–0014）；`docs/design/README.md` 迁移口径；步骤 7 历史记录加「已被步骤 8 取代」标注、验收口径与移动端现状对齐。
- **验证**：connect 仓 `go build ./...`、`go vet ./...`、`go test ./...`（含 `KEPCUP_CONNECT_TEST_PG_DSN` 真实 PostgreSQL 集成测试）全绿；`scripts/sync-openapi.sh --check` 通过；Web Console `typecheck` 通过、`npm test` 49/50（1 个既有失败：`client-parity.test.ts` 为 `web/src/api/client.ts` 与共享客户端的既有漂移，非本次引入）；宿主 `packages/shared` / `packages/chat-store` / `desktop` typecheck 通过，chat-store 38、desktop connect 相关 35、shared 契约 16 测试通过。

每步结束同步更新 `apps/connect/README.md`、`deploy/connect.env.example`（新配置项）与本文对应小节；契约改动先改宿主仓权威源再 `sync-openapi.sh`。

### 11.13 待确认 / 需要用户提供

| # | 事项 | 推荐默认 / 已确认结论 | 需要你决定 / 提供 |
| --- | --- | --- | --- |
| 1 | 真实 Centrifugo 部署与联调环境 | **已确认（2026-12-29）**：当前本地用 docker compose 调试 `centrifugo/centrifugo:v6`；未来生产部署在阿里云轻量应用主机（单机）；配置与 `KEPCUP_CONNECT_CENTRIFUGO_HTTP_API_URL` / `_HTTP_API_KEY` 仍走部署环境变量注入，不引入额外托管服务 | 已确认，无需再提供（轻量主机部署说明在步骤 8 补齐） |
| 2 | 管理端独立签名密钥 | **已按推荐默认实现（2026-12-29 步骤 8）**：`KEPCUP_CONNECT_ADMIN_JWT_PRIVATE_KEY_PATH`（Ed25519 PKCS#8 PEM）与 `KEPCUP_CONNECT_ADMIN_JWT_KEY_ID`（默认 `kepcup-connect-admin-1`）；生产 `ValidateForServe` 必填；与用户私钥同路径 / 同 kid 在配置校验拒绝；本地 dev 可留空用进程内临时密钥（`admin login` CLI 仍需私钥路径） | 生产部署时生成并注入（与 `JWT_PRIVATE_KEY_PATH` 同方式），不入库不入仓 |
| 3 | 文本审核服务 | **已确认（2026-12-29）**：不使用阿里云内容安全（不做 `aliyun` 适配器）；一期只用 `local` 关键词规则（覆盖文本正文与图片 / 文件 caption，图片 / 文件内容靠举报人工处置）；`moderation.Provider` 接口保持开放，未来按需接入自建审核服务 | 已确认；后续需要自建审核服务时另行立项 |
| 4 | APNs 推送凭据 | **尚未确认**，按推荐默认继续：无凭据时 `PUSH_PROVIDER=none` 禁用降级（实时 + 拉取正常）；提供 `.p8` + Key ID + Team ID + bundle topic 后启用 `apns` | 是否有现成 APNs Auth Key 与 iOS bundle id；凭据注入方式 |
| 5 | 官方账号语义 | **尚未确认**，按推荐默认继续：运维创建的独立官方身份，仅支持按用户列表（≤500 / 次）发 1:1 官方消息；不做群聊内官方账号、不做全员广播 | 是否需要官方群 / 频道 / 全员广播（需要则另行扩展模型） |
| 6 | 参数与保留策略默认 | **尚未确认**，按推荐默认继续：群成员上限 200、单条文本 ≤2000 字符、事件 30 天、审计 180 天、消息默认永久保留、举报与审核记录随审计保留期、`IM_ENABLED` 默认关闭上线时开启；附件：图片 10 MiB / 文件 50 MiB、单用户日上传 100 MiB、未绑定附件 20 个、孤儿 24h 清理 | 如需调整（群上限、消息清理、审核保留期、附件大小 / 配额等）直接告知 |
| 7 | 服务端附件存储 | **已确认（2026-12-29）**：使用阿里云 OSS 为正式实现（`ATTACHMENT_STORE=oss`，Go SDK `github.com/aliyun/aliyun-oss-go-sdk/oss`），`local` 仅本地 dev / 自动化测试；Bucket 私有读写；对象 key `im/<yyyy>/<MM>/<attachmentId>`；上传仍经 connect 中转校验；附件二进制不入 PostgreSQL | 步骤 2 开始前提供 OSS 桶名、endpoint、region、前缀（可选）与具备该桶读写权限的 RAM AccessKey（部署环境注入，不发聊天） |
| 8 | 附件下载鉴权方式 | **已确认（2026-12-29）**：下载直连 OSS——`GET /api/v1/im/attachments/{id}` 鉴权后返回短时效预签名 GET URL（TTL 默认 300s，可配），带 `response-content-disposition` / `response-content-type`；客户端直连 OSS 下载（支持 Range、校验 sha256），URL 过期重新换取；connect 不代理二进制流量 | 已确认，无需再提供 |
| 9 | 每条消息附件数与单条限制 | **尚未确认**，按推荐默认继续：一期每条消息 1 个附件（图片或文件），多图连发多条；image/file 支持 caption ≤500 字符 | 是否需要单条多附件（如最多 9 张图片）；需要则改为 `attachmentIds[]` |
| 10 | 客户端本地附件缓存与清理 | **已确认（2026-12-29 用户修正）**：默认 2 GiB / 设备容量上限，按最近访问 LRU 淘汰已下载附件（**容量上限淘汰，不是按时间清理**；淘汰后可重新下载）；消息默认不自动删除，用户可手动清空会话本地记录；附件文件落 `<appData>/kepcup-chat/<userId>/attachments/<yyyy>/<MM>/`，SQLite 只存相对路径与元数据。**30 天删原文件只在服务端执行**（阶段 A 保留期口径）；客户端不做任何按时间的自动清理，本地缓存由用户自行决定是否清除 | 缓存上限是否调整 |
| 11 | 客户端本地库是否加密 | **已确认（2026-12-29）**：本地 SQLite 必须加密——采用 SQLCipher 4 / SQLite3 Multiple Ciphers 兼容实现（步骤 6 选定依赖）；每账号 32 字节随机库密钥由系统安全存储（桌面 `safeStorage` / iOS Keychain / Android Keystore）保管，不以明文落盘、不进日志；打开必带 `PRAGMA key`、WAL 加密、明文库不落盘；清除本地聊天记录时连密钥一起删除 | 已确认，无需再提供 |
| 12 | 客户端本地缓存与退出登录策略 | **已确认（2026-12-29）**：账号目录按 `userId` 隔离；退出登录不清理本地聊天数据（重新登录同账号复用本地缓存），仅清内存态与令牌；设置提供手动「清除本地聊天记录」入口 | 已确认，无需再提供 |
| 13 | OSS 桶与凭据 | OSS 桶名、endpoint、region、前缀（可选）与具备该桶读写权限的 RAM AccessKey 需由用户提供；只经部署环境注入（可写入 `home/connect-web-dev/connect.env` 或部署环境），不写入仓库与聊天 | 步骤 2 开始前提供 |

已确认 / 已落地项（#1、#2、#3、#7、#8、#11、#12）已写入 §11.3 / §11.5 / §11.8 / §11.11 或由阶段 2 步骤 8 落地（#2 管理端独立签名密钥）；未确认项（#4、#5、#6、#9、#10）按推荐默认继续，不阻塞实施；OSS 桶名 / endpoint / RAM 凭据（#13）仍需用户提供后做真实 OSS 联调（只经部署环境注入，不入仓库与聊天）。

### 11.14 阶段 D：左栏混排与分组标记（2026-12-29，宿主仓）

**范围**：把 Connect 真人会话（1v1 / 群聊 / 官方）与本地 Bot 对话按左栏分组混排，加类型标记与右键移动到分组，并写入「30 天清理仅服务端」口径；不涉及服务端媒体管线（阶段 A）与桌面媒体渲染（阶段 B）。

**数据模型（main 0100，SQLite 100 / PG 12）**

- 新表 `connect_conversation_sidebar`：`connect_conversation_id` 主键（对应 `chat-store` 的 `conversation_id`）、`section_id` FK→`sidebar_sections(id)` `ON DELETE SET DEFAULT`（删分组回落「未指定」）、`item_kind`（`human` / `bot` / `official`）、`title` / `last_preview` / `unread_count` / `last_active_at` 最小展示元数据、`created_at` / `updated_at`；索引 `(section_id)`。
- **不触碰** `conversation_sidebar.conversation_id -> conversations(id)` 外键，也不把 Connect 会话投影进 `conversations`；Connect 聊天数据仍只存在 `chat-store` 加密 SQLite。
- 迁移 spec `migrations-src/core/main/0100_connect_conversation_sidebar.ts` 生成 SQLite 与团队端 PG 迁移（`0012_connect_conversation_sidebar.sql`）；同步 `packages/core/schema/model.ts` 与 `docs/dev/03-data-model.md`。
- PG 侧补 `sidebar_sections` 的 `unassigned` 内置种子行（PG 基线 `0001_init.sql` 由模型生成不带 INSERT，0100 spec 里加一条 postgres-only 幂等 `INSERT ... ON CONFLICT DO NOTHING` 进 `0012`），否则 PG 模式下新表默认值与 `assignConnect(null)` 会撞外键。

**RPC 与投影**

- `sidebar.get` / 每次 `sidebar.*` 写入返回的 `SidebarLayout` 增加 `connectItems: SidebarConnectItem[]`（`conversationId` / `sectionId` / `itemKind` / `title` / `lastPreview` / `unreadCount` / `lastActiveAt`；缺省 `[]` 兼容旧载荷）。
- `sidebar.connect.sync { items }`：渲染层从本地聊天库读出会话后上报类型标记与最小元数据；upsert 已有行时**保留 `section_id`**，新会话默认「未指定」。任务里的读取接口若取不到标题 / 摘要则字段为 `null` / `0`（界面回落本地实时数据或会话 id 前 8 位）。
- `sidebar.connect.assign { conversationId, sectionId | null }`：移动 Connect 会话到分组（`null` = 未指定），目标分组折叠时自动展开，目标不存在拒绝；与本地会话 `sidebar.assign` 同语义。

**桌面左栏**

- 入口位置：**设置 → KepCup Connect 顶层分区**（2027-01-01 起独立为设置顶层条目，位于「个人资料」下方；桌面端点 + `platform.connectAccount` 可用即显示，窄屏设置同样出现，不再限开发环境）——内部左右布局，左栏条目「账户」（第一，登录 / 账号资料）、「我的插件」（第二，原扩展中心「我的」页签已移除，此处为唯一入口）；左栏不设 Connect 入口项（`connect-im-nav` 已移除）；左栏只混排 Connect 会话条目。
- `features/sidebar/sidebar-connect.ts`（纯逻辑）：`buildConnectSidebarViews` 从 `chat-store` 会话 + 映射表构造视图；`layoutMixedSidebarSections` 将 Connect 会话按映射表 `sectionId` 归入同一批分组，与本地对话按「置顶优先、其次最后活跃时间倒序」混排（同时刻本地在前）；`connectSidebarSyncItems` 生成同步载荷。
- 类型标记：`itemKind` 在展开态渲染为名字左侧的小图标（真人 `User` / 数字员工 `Bot` / 官方 `BadgeCheck`，无底色 / 阴影），图标模式为头像左下角角标；`data-testid="connect-kind-badge"`、`data-connect-kind` 供测试。
- 类型标记范围：只有 Connect 条目带显式 `itemKind`（`human` / `bot` / `official`；`bot` 目前为前向预留，取决于服务端是否提供 Bot 会话）；本地对话行不落库标记，只按会话类型在渲染层归类，并在条目根节点加低成本的 `data-item-kind` 属性（`bot`：Bot 对话，含 `direct` / `bot_direct` / `card` / `remote_delegation`；`user`：团队成员 `dm`；`group`：项目组 `project`），供后续按类型处理与测试定位。
- 右键 Connect 会话：「移动到」复用本地会话的同一子菜单（列出全部分组、当前组打勾、就地新建分组），写 `sidebar.connect.assign`；下方另有「从对话列表移除」（`connect-context-remove-conversation`）——只记本地隐藏键 `connect:<conversationId>`（`sidebarHidden`，IndexedDB `kepcup.sidebar-hidden`），不删聊天库 / 映射表任何数据；正在看的就是它时顺带收起 Connect 聊天页并清掉选中；从通讯录「发送消息」或全局搜索打开该会话时（`connectIm.selectConversation` 入口）清掉隐藏键，条目回到左栏；该会话收到别人的新消息时也自动清隐藏键回到左栏（`#applyIncomingMessages` 按新入站 seq 判定；本人消息 / 系统消息 / 撤回 / 旧 seq 不触发，普通刷新与重连不恢复隐藏条目；`selfUserId` 未就绪或会话不在列表里（`lastSeq` 基线未知）时保守不恢复）。列表侧过滤在 `sidebarListConnectViews(views, isHidden)`（官方会话与隐藏会话都不进列表，完整视图仍用于同步上报与官方通知）。点击条目经 `shell.openConnectIm(conversationId)` 打开聊天页并一次性消费目标选中会话。菜单登记 Esc 层（与本地会话 / 分组菜单同一套关闭逻辑；`sidebar-menu.ts` 现枚举本地 / 分组 / Connect / team-server 四类）、打开时焦点进首项，方向键 / Home / End 与分组菜单共用 `sidebar-menu.ts` 的焦点逻辑。
- `sidebar.connect.sync` 载荷在渲染层做 300ms 防抖合并（只发窗口内最新一份，相同载荷不重置计时；离开就绪态 / 卸载时取消待发，回到就绪态后由同一 `$effect` 按最新状态重新调度）。超过 500 条会话时只上报最近活跃的 500 条：较早会话暂不新建映射行（界面仍按「未指定」分组展示，进入前 500 或手动 `sidebar.connect.assign` 后落库）；标题 / 摘要在 UTF-16 长度口径内截断（≤500），避免单条超限被 zod 整批拒绝。`sidebar.connect.assign` 的 `conversationId` 与 sync 同口径限长 128。
- Connect 状态 `restart()` 用代次代号（generation token）串行化：并发 restart / 晚到的旧 init / 旧 sync / 旧 flushOutbox / 旧 loadCurrentMessages / 旧 markSelectedRead / 旧 flushPendingActions 在 await 之后发现代次过期即退出；restart 清理期间并发调用的 `init()` 等待清理完成、由该 restart 统一重新 `init`（不抢先 open，也不会被重置回 idle）；旧代次 `chat.open` 尚未落地时 restart 先等它完成再 `logout`，避免 open 晚到重新打开旧库；离开 Connect 页（`shell.showChats()`）清掉一次性待打开目标。
- Connect 状态改为应用级常驻（离开聊天页不再 `dispose`），登录 / 退出后 `restart()` 重建；左栏通过 `sidebar.connect.sync` 同步展示元数据（同签名去重、写入串行）。

**保留期与本地缓存口径（用户修正，必须遵守）**

- **30 天删除原始图片 / 视频文件只在服务端执行**（阶段 A 的清理任务），服务端保留文字消息与占位缩略图，用户查看已过期图片仍能看到大致轮廓。
- 客户端**不做任何按时间的自动清理**（不按保留期删除本地消息或附件），本地缓存与附件由用户自行决定是否清除（「清除本地聊天记录」等手动入口保留）。客户端仅保留既有 **2 GiB 容量 LRU**：这是容量上限淘汰（把原图与缩略图 / 预览图变体合并统计，超出上限时按最近访问淘汰可重新下载的 ready 文件），**不是按时间清理**。阶段 A 的服务端实现只需保证「删原图后仍能返回占位符 / 预览并带已过期标记」，不需要客户端配合清理。

**验证与遗留**

- 宿主侧：`connect-sidebar.test.ts`（迁移表结构 / FK / CHECK、sync 保留归属、assign 展开与回落、删分组回落未指定、不动 `conversations` 与 `conversation_sidebar`）、`sidebar-rpc.test.ts`（两个新 RPC 绑定与落库）、`sidebar-contracts.test.ts`（契约与缺省兼容、assign/sync 限长）、`sidebar-connect.svelte.test.ts`（视图 / 混排 / 归一 / sync 截断与 500 条上限 / 防抖调度 / 本地行 itemKind）、`sidebar-menu.test.ts`（Esc 层与菜单焦点导航）、`sidebar-sections-store.svelte.test.ts`（乐观写入、串行、去重、失败重试、sync 与 assign 交错）、`connect-im.svelte.test.ts`（restart / init 并发代次）、`connect-sidebar-wiring.test.ts`（左栏混排 / 标记 / 右键 / 会话常驻接线）；`apps/team-server` 侧 `postgres-adapter/test/connect-sidebar-migration.test.ts` 在真实 PostgreSQL 应用迁移 `0012` 并验证 `sidebar_sections.unassigned` 种子行与 `connect_conversation_sidebar` 默认外键（`section_id` 缺省落 `unassigned`、未知分组被拒）。
- 遗留：Connect 会话的「置顶」列未建，混排排序只按本地置顶与活跃时间；Connect 会话的未读角标不联动左侧通知/全局搜索（后续阶段按需扩展）；移动端左栏混排未做（Capacitor 加密 SQLite 原生插件未补）；左栏 Connect 混排的开发环境开关已在 §11.24 移除（桌面端点始终显示）。

### 11.15 阶段 B：桌面媒体渲染与输入工具栏（2026-12-29，宿主仓）

**范围**：在阶段 A 服务端媒体管线与阶段 D 左栏混排基础上，补齐客户端媒体缓存与渲染（图片缩略图 / 预览 / 原图、视频封面与播放、语音时长与播放、语音转写展示）以及输入工具栏（表情、语音输入、发语音）；截图原生小应用按阶段 E 后置，本轮不做。

**本地仓储（`packages/chat-store`，schema v2）**

- 迁移 `version: 2`：`messages.duration_ms`；`attachments` 新增 `media_type`、`variant_status`、`original_expires_at`、`original_deleted_at`、`thumb_*` / `preview_*` 元数据；`outbox.payload_json`；新表 `attachment_variants(attachment_id, variant ∈ thumb|preview, mime/size/width/height/sha256, local_status, local_rel_path, downloaded_bytes, last_access_at, local_error, created_at)`，`ON DELETE CASCADE`。旧 v1 库升级前沿用加密备份；旧消息 / 旧附件缺省字段按 null / `none` 读取。
- `KNOWN_MESSAGE_TYPES` 增 `video`、`voice`；`sendAttachmentMessage` 支持 `image|video|voice|file`，voice 校验 `durationMs` 1–60000ms 并写 `payload_json` / `duration_ms` / outbox `payload_json`；flush 时 voice 以 `messageType=voice` + `payload:{durationMs}` 发送，视频带匹配 `mediaType` 附件。
- 变体下载：`downloadAttachment(api, id, {variant})` 按 `attachmentId:variant` 单飞，并在换取签名确定实际变体后按 `attachmentId:resolvedVariant` 加锁串行落盘（不同请求变体降级到同一变体时不并发写同一 `.part`）；缩略图 / 预览图落 `attachments/<yyyy>/<MM>/<variant>/<id>.<ext>`（原图路径不变）；服务端返回降级变体（`state=placeholder` / `degraded` / `variant` 与请求不同）时按实际返回变体落盘，不伪造原图缓存；响应中的 `originalExpiresAt` / `originalDeletedAt` / 变体元数据回写本地缓存。`readLocalAttachment` / `getLocalAttachmentPath` 支持 `variant`；新增 `getAttachmentUrl` 换取短时效播放 URL（不下载字节、URL 不落库不进日志）；`getAttachmentUrl` 的 IPC 出口只下发 `kepcup-chat://attachment/<id>?variant=<resolvedVariant>` 协议 URL（含 `variants` 内层 URL 也替换为协议 URL），预签名远程 URL 仅在主进程内部使用。
- **不按时间清理，只有容量上限 LRU**：按用户口径 30 天原文件清理只在服务端；客户端不新增任何按时间自动删除本地缓存（原图 / 缩略图 / 预览图）的逻辑，仅保留既有 2 GiB 容量 LRU（原图 + 缩略图 / 预览图变体合并统计与淘汰，原图或任一衍生变体落盘后都立即按上限淘汰；容量上限淘汰不是时间清理）与用户手动「清除本地聊天记录」。`rebuildCache({clearServerCache:true})` 删除待清理附件时同步删除原图与变体磁盘文件，不留孤儿 `.webp`。
- **本地缓存命中**：`downloadAttachment` 命中缓存时按服务端降级规则判断（`original`：原图 → 原图已删时 `thumb→preview`；`thumb` / `preview`：服务端元数据存在该变体时只认该变体，缺失时原图未删只回退 `original`、原图已删回退另一衍生变体），命中非请求变体返回 `resolvedVariant=实际变体`、`degraded=true`、`state` 按 `originalDeletedAt`。换取签名阶段除 404 / 403（按不可用处理、不改本地已有缓存）外的失败与下载阶段一致按请求变体标记 `failed`。
- **签名换取失败不动本地状态**：`getAttachmentUrl` 遇上游 403/404 只抛 `CHAT_ATTACHMENT_UNAVAILABLE`，不把 `local_status` / 变体状态改成 `failed`，本地已缓存文件仍可离线读取并计入容量。
- IPC：`platform:chat:sendAttachment` 支持 `video|voice|file` 与 `durationMs`；`downloadAttachment` / `getAttachmentLocalPath` / `readAttachment` 支持 `variant`；新增 `platform:chat:getAttachmentUrl`；preload / shim / `platform-chat.ts` 同步。

**桌面渲染与输入工具栏（`apps/desktop`）**

- 消息类型：`ConnectMessageItem` 识别 `video` / `voice`；`ConnectAttachment` 新增视频分支与图片变体分支；新增 `ConnectVoiceMessage`（时长、播放/暂停、转写文本 `message.body`、错误提示）。
- 图片：变体可用时先加载 `thumb` 作模糊占位，再加载 `preview` 默认展示；点击打开灯箱（打开后焦点移到对话框，Esc / 背板关闭），可按需「查看原图」（经 `getAttachmentUrl` 得到 `kepcup-chat:` 协议 URL，主进程代理取流）；`originalDeletedAt` 非空或 `state=placeholder` 时显示「原图已过期」提示并继续展示缩略图 / 预览图，不报错；仅缩略图成功而预览图失败时在缩略图下方显示错误条与重试。旧服务端 / 无变体元数据时回落原有原图本地缓存流程。
- 视频：挂载即自动换取 `original` 短时效签名 URL（不要求先点击占位按钮），拿到后直接展示 ArtPlayer 播放器（`ArtVideoPlayer`，默认暂停态、点击即播放，不自动起播）；解析结果经 `resolvePlaybackKind` 判定——`state=placeholder` / 非原图 / 空 URL 一律显示「原视频已过期」态（保留缩略图 + 过期提示，不再误判成可播放后一直失败）；解析失败或播放失败显示错误卡与重试；播放器控制项保留播放/暂停、进度、时间、音量与直达倍速按钮（默认 1x 档按钮只显示速表图标（内联 SVG，currentColor 跟随控制条前景色）、不显示 1x 文字，非 1x 显示当前倍速文字，按钮宽度固定避免切换抖动，aria-label / title 始终包含当前倍速；菜单条目始终是文字倍速，1x 仍显示为 1x；支持键盘聚焦并用 Enter / Space 开合，点击直接弹出常用档位 0.5 / 0.75 / 1 / 1.25 / 1.5 / 2 列表并高亮当前档位，打开时聚焦当前档位、方向键 / Home / End 移动、Enter / Space 选中，点选即生效并关闭；选中档位、Esc、指针移出播放器或再次点击按钮关闭时焦点回到按钮，点外部、Tab 或销毁关闭时不抢焦点（Tab 不拦截默认导航，待浏览器完成焦点移动后再收起菜单），Esc 只关弹层不退出窗口全屏，菜单文案随应用语言（中 / 英）切换；不启用 ArtPlayer 自带设置面板与倍速二级菜单，默认 1x），全屏只保留 ArtPlayer 窗口全屏（`fullscreenWeb`，fixed 铺满窗口，接入全局 Esc 层级且优先级高于媒体灯箱；窗口全屏按钮两态图标为自定义内联 SVG，`currentColor` 跟随控制条前景色：进入态为向外展开的对角箭头（渲染 15.3px），退出态为向内收缩的四角箭头（按内容占比较正为 18.1px），两态视觉尺寸一致、切换不跳动），移除画中画与浏览器原生全屏（并关闭双击触发原生全屏），右上角不再叠加放大 / 全屏悬浮按钮。
- 语音：显示时长（`duration_ms` / `payloadJson.durationMs`）与播放控件；本地已有原文件时读成 `blob:` URL 播放（不使用 `data:`），否则经协议 URL 播放并经 `resolvePlaybackKind` 判定过期 / 不可用；停止 / 切换 / 销毁时 `revokeObjectURL`；有转写正文时展示转写文本。
- 输入工具栏：新增表情面板（基础 emoji，经 Composer 导出方法 `insertText` 按光标 / 选区插入）、语音输入（`sensors` → `voice-recorder` 录音 → `core.call('media.transcribeSpeech')` → 插入输入框光标处）、发语音（录音 → `sendVoice` 上传 WAV 附件 + `durationMs`，60 秒自动停止、10MiB 上限、过短丢弃；取消录音释放麦克风）；超限 / 缺 ASR 配置 / 权限被拒均有中文 / 英文 toast。视频上限 100MiB 在发送前校验；文件类型与服务端默认白名单对齐（图片 `png/jpg/jpeg/webp/gif`、视频 `mp4/m4v/mov/webm` 及服务端允许的文件扩展名），不在范围提前提示「不支持的文件类型」。
- **主进程媒体代理（`kepcup-chat:`）**：`registerAppsUiScheme` 注册特权协议 `kepcup-chat`（`standard + secure + stream + supportFetchAPI`，`corsEnabled: false`）；默认 session 的协议处理器（`apps/desktop/src/main/chat-media*.ts`）只接受 GET，解析 `kepcup-chat://attachment/<id>?variant=...`（附件 id 只接受 `[A-Za-z0-9_-]{1,128}`）后经 `ChatIpcHost.resolveAttachmentMedia` 做与其它入口一致的账号 / 库校验并换取预签名地址，再用 `net.fetch` 转发并原样回传 `200/206/416`、`content-range`、`content-length`、`content-type`、`accept-ranges`（416 无响应体：取消上游流并去掉 `content-length`）；上游 403（签名过期）重新换取一次并保留 `Range` 重试；响应体流式返回，不落盘、不写日志、不保存 URL；错误映射（404 文件不可用、403 账号不匹配、400 参数非法、502 上游失败）。渲染层 CSP 只在 `img-src` / `media-src` 增加 `kepcup-chat:`，不向 `media-src` 放开远程来源。
- **30 天口径**：客户端只展示服务端返回的保留期 / 已清理状态与缩略图、预览图，不实现任何客户端按时间的清理；本地缓存只受 2 GiB 容量 LRU（容量上限，非时间清理）与用户手动清除约束。

**验证**

- `packages/chat-store`：新增 `media.test.ts`（v1→v2 迁移与旧行兼容、video/voice 元数据与撤回、voice/video 发送与 outbox payload、变体分目录下载与缓存单飞、原图过期降级落盘、`getAttachmentUrl` 元数据回写与 URL 不落盘、404 仅标记失败变体、重新打开不清理本地缓存，以及复审修复：换取 403 不改本地状态、变体并入 LRU 与容量统计、rebuildCache 清理变体文件、本地降级命中、并发降级到同一变体串行落盘）与 `media-url.test.ts`；`ipc.test.ts` 断言 `getAttachmentUrl` 只返回 `kepcup-chat:` 协议 URL 且 `resolveAttachmentMedia` 不注册到 IPC；chat-store 全量 6 文件 59 例通过（含本地降级命中矩阵）；`pnpm --filter @kepcup/chat-store typecheck/build` 通过。
- 桌面：`connect-im-media.test.ts`（白名单文件分类、100MiB / 10MiB / 60s 上限、`resolvePlaybackKind` 过期判定、语音时长解析与格式、光标插入、base64 解码）；`connect-im-format` 覆盖 video/voice 摘要；`connect-im-ui` 静态守卫补新组件 / 测试点 / 文案 key / CSP `kepcup-chat:`；`platform-chat` 补 `getAttachmentUrl`；`apps/desktop/src/main/chat-media-policy.test.ts` 覆盖协议 URL 解析 / Range 透传 / 200·206·416 / 上游 403 重换 / 404·403·400 错误映射 / 空 URL；`chat-media.test.ts` 覆盖特权注册与 `net.fetch` 转发；`pnpm --filter @kepcup/desktop run typecheck`（含 svelte-check）0 错 0 警告。

**遗留 / 风险**

- 截图原生小应用（阶段 E）按规划后置，本轮无半成品入口；
- 视频 / 语音播放与灯箱原图经主进程 `kepcup-chat:` 代理取流（服务端预签名 TTL 仍为 300s，由主进程在 403 时重换一次；仍失败时 UI 显示过期 / 失败并可重试）；渲染层不再直连预签名 URL；
- 本地缓存容量 LRU 已把原图与缩略图 / 预览图变体合并统计与淘汰（任一类别落盘后触发，不新增按时间自动清理）；
- `kepcup-chat:` 协议处理器挂在默认 session，未按请求方 frame 区分：当前靠 `corsEnabled: false` + 渲染层 CSP（`connect-src` 不放行 `kepcup-chat:`）兜底，后续若有其它预览 origin 放开 CSP 需重新评估；
- 真实 OSS 图片变体（OSS 处理）与视频首帧封面的端到端联调依赖真实 OSS 桶凭据（阶段 A 遗留同项）。

### 11.16 阶段 C：服务端用户搜索 / 公开名片与群管理对齐（2026-12-29，apps/connect + 宿主契约）

**范围**：为真人 1v1 开聊提供用户搜索与公开名片能力，并把群管理接口 / 契约说明与既有实现对齐；不改消息与附件管线。

**提交**：`apps/connect` 私有仓 `693e3a8`（`internal/im/users.go`、`db/queries/im_users.sql`、`internal/httpapi/im_handlers.go`、`router.go`、`config.go`、`api/openapi.yaml` 等）；宿主仓 `de3a6e3c`（`packages/shared/src/connect/openapi.yaml` + `generated/openapi.ts`）。

**用户搜索与名片**

- `GET /api/v1/im/users/search?q=&limit=&cursor=`（`searchImUsers`，Bearer）：`q` trim 后 2–32 个 Unicode 码点；`limit` 1–50（默认 20）；键集分页（`(lower(display_name), id)` 不透明游标）。
- 匹配规则：昵称不区分大小写子串；手机号支持 `+` 开头 E.164 精确匹配，或纯数字（允许空格 / 连字符 / 括号 / 点分隔）且数字 ≥ 4 位时按后缀匹配；只返回 active 用户、排除请求者本人；结果仅含公开字段 `{userId, displayName, avatarUrl, phoneMasked?}`（手机号脱敏）。
- 限流：每用户每分钟 `KEPCUP_CONNECT_IM_SEARCH_RATE_PER_MINUTE`（默认 30）次，超限 429 `IM_RATE_LIMITED`。
- `GET /api/v1/im/users/{userId}`（`getImUserProfile`）：精确 userId 公开名片，不存在 / 非 active / 已删除返回 404 `USER_NOT_FOUND`。
- 联系人口径：**搜索即可开聊，不建好友关系模型**（2026-12-30 起新增好友请求模型，见 §11.23）；1v1 仍用 `POST /api/v1/im/conversations {type:direct, targetUserId}` 的 `direct_key` 幂等创建。

**群管理契约对齐（服务端已具备能力）**

- 建群 / 成员 / 角色 / 退群端点保持不变：`POST/PATCH/DELETE /im/conversations/{id}`、`POST /members`、`DELETE /members/{userId}`、`PUT /members/{userId}/role`；成员列表随会话详情 `members[]` 返回（含 `displayName` / `avatarUrl` / `role`），无独立成员列表端点。
- 权限语义：owner / admin 可改群名 / 头像 / 公告、邀请、移除成员（owner 不能移除自己需先转让，admin 只能移除普通成员）；仅 owner 可任命 / 撤销管理员、转让群主（原 owner 同事务降为 member）；owner 退群自动转给最早加入的 active 成员，无其他成员则会话 `dissolved`；1v1 不可退群。
- 群头像本期仅 `PATCH` 的 `avatarUrl` 字符串（≤1024）；独立群头像上传端点后续在 §11.18 补充（`POST /api/v1/im/conversations/{conversationId}/avatar`）。

**验证**：`apps/connect` 随提交新增 `im_users_integration_test.go`（搜索匹配 / 掩码 / 排除本人 / 游标分页 / 限流 / 名片 404 等）；宿主 `packages/shared` 的 `check:openapi` / `check:generated` 通过。

### 11.17 阶段 C 桌面端：用户搜索开聊与群管理 UI（2026-12-29，宿主仓）

**范围**：把阶段 C 服务端的用户搜索 / 名片接入桌面端，新建单聊与建群改为搜索选人，并补齐群聊管理面板；不动左栏混排与媒体渲染。

**数据通道**

- `packages/shared/src/connect/client.ts`：`ConnectClient` 新增 `searchImUsers(query)`、`getImUserProfile(userId)`，为普通类方法，统一走 `request()`；`request()` 内把 `fetchImpl` 取出以普通函数调用（`3653df85` 修复浏览器 `Illegal invocation`）。
- `packages/chat-store`：`ConnectImClientLike` / `ChatApi` 新增 `searchImUsers`、`getImUserProfile`、`updateConversation`、`leaveConversation`、`addConversationMembers`、`removeConversationMember`、`updateConversationMemberRole`（均带 401 重试包装）；`ChatStore.markConversationLeft` 在本人退群 / 被移出时本地标记成员与会话为 `left` 并从列表隐藏。
- `ChatIpcHost` 新增 IPC：`platform:chat:searchImUsers`、`getImUserProfile`、`updateConversation`、`addConversationMembers`、`removeConversationMember`、`updateConversationMemberRole`、`leaveConversation`；变更成功后刷新会话详情（失败时回落本地快照），本人被移出 / 退群直接标记本地 `left` 不再拉详情、返回的 `members` 只保留 `active` 成员；`searchImUsers` 在 IPC 边界校验 `q` trim 后 2–32 个 Unicode 码点、`limit` 1–50；preload / `shim.d.ts` / `platform-chat.ts` 同步。
- `platform-chat.ts`：阶段 2 已有方法为必需能力；阶段 C 新增 7 个方法按可选能力探测（旧 preload / 主进程未重启时缺方法只隐藏 / 禁用相关入口，不再把整个 Connect IM 判不可用），`ConnectImState` 暴露 `searchUsersAvailable` / `userProfileAvailable` / `groupManagementAvailable`。

**渲染层（`apps/desktop/src/renderer/src/lib/features/connect-im/`）**

- `connect-im-users.ts`：搜索词 trim / 码点长度校验（2–32）、手动 UUID 解析与合并去重、多选切换 / 移除、`preventSearchSubmitOnEnter`（搜索框 Enter 不提交外层表单），以及 `groupPermissions` 群管理权限矩阵（owner / admin / member / 非群聊 / 非 active 成员）与 `memberActionsFor`（成员行按钮可见性）。
- `connect-im-user-search.svelte.ts`：`UserSearchController` 状态机（idle / too-short / too-long / searching / results / empty / error），输入 300ms 防抖、新查询立即清空上一轮结果、代次号丢弃过期响应、`retry`、`loadMore` 去重追加、`dispose` 释放定时器与迟到结果；`UserProfileLookup`（手动 UUID 的公开名片预览，400ms 防抖、代次丢弃过期响应）。
- `ConnectUserSearch.svelte`：可复用用户搜索选择器（单选 / 多选），展示昵称、头像占位、脱敏手机号与已选标记，支持错误重试、加载更多、排除已在群成员；输入框 Enter 拦截默认提交。
- `connect-im-new-form.svelte.ts` + `ConnectImView.svelte`：`NewConversationForm` 控制器承载新建单聊 / 建群表单——单聊搜索选人与手动 UUID 互斥清空（输入 / 展开手动输入清已选，选人清手动输入），手动 UUID 防抖预览公开名片；群聊多选 + 已选标签 + 手动 UUID 兜底（`memberUserIds` 去重合并）；搜索能力不可用时隐藏搜索、直接展示手动输入并提示重启。
- `connect-im-group-panel.svelte.ts` + `ConnectGroupPanel.svelte` + `ConnectChatWindow.svelte`：群聊头部「群聊管理」按钮（仅 active 群聊且 `groupManagementAvailable`），打开时主动 `refreshConversationDetail` 一次；`GroupPanelController` 承载草稿、邀请选人、确认条与串行动作——同一会话的远端更新只回填未修改（非 dirty）草稿，保存发 patch；切换会话 / 面板销毁使在途动作失效不再弹 toast；面板为 `role="dialog"`，挂载聚焦、关闭后焦点回归、Esc 先取消确认条再关闭；群聊解散 / 能力缺失自动关闭面板。编辑群名（1–64 码点）/ 群公告（≤500 码点，owner / admin）、成员列表与角色徽标、设为 / 取消管理员、转让群主、移除成员、搜索邀请成员（排除已在群内）、确认条、退出群聊。
- `connect-im.svelte.ts`：`searchUsers` / `getUserProfile` / `updateGroupInfo` / `addGroupMembers`（去重校验）/ `removeGroupMember`（移除自己走退群）/ `setMemberRole` / `transferGroupOwner` / `leaveGroup`，错误码映射本地化提示（限流 / 额度用尽 `IM_QUOTA_EXCEEDED` / 附件额度 `ATTACHMENT_QUOTA_EXCEEDED` / 群聊禁用 `IM_GROUP_DISABLED` / 未找到 / 非管理员 / 非群主 / 群满等）；变更后重载本地会话与当前消息并触发同步。
- 成员水合：群成员 / 单聊对端名片只在 `getConversation` 返回（会话列表与增量事件不含 `members`）——`loadLocal` 对 active 会话缺成员时补拉一次（失败不标记、后续重试）；预览每次只取 1 条；系统消息按会话水位扫描：首次加载（或 `resynced` 后）看最近 20 条窗口，之后 `lastSeq` 变化时用 `afterSeq` 从 `#lastScannedSeq` 分页扫完水位之后的全部增量（单页 100 条、单次最多 10 页；超过上限时提交已扫到的部分水位，下次 `loadLocal` 从该水位续扫，不跳过未扫段），新增超过 20 条也不会漏掉系统消息；扫描到未处理过的系统消息（不再只看最后一条）时失效重拉，刷新成功后才提交系统消息水位（失败下次继续重试）；非活跃会话出现新系统消息时不推进扫描水位，恢复 active 后即使没有新消息也会补拉详情；`selectConversation`（群聊且能力可用）与打开群管理面板时主动 `refreshConversationDetail`；`loadLocal` 用详情代次防止旧快照覆盖期间 `refreshConversationDetail` 拉到的新成员 / 新群信息，已删除会话的簿记随之清理；`resynced` 后清空已尝试记录。`loadCurrentMessages` / `markSelectedRead` / `flushPendingActions` 同样做代次校验，旧账号响应不写回新代次状态。
- 文案：`zh-CN.ts` / `en-US.ts` 补齐用户搜索、选择器状态、名片预览、群管理、角色、确认提示与错误码文案等 key（`connect-im.svelte.ts` 不再硬编码中文错误）。

**验证**

- `packages/shared/test/unit/connect-contract.test.ts`：用户搜索查询参数 / 加密路径段与 Bearer 鉴权。
- `packages/chat-store/test/ipc.test.ts` + `fake-api.ts`：搜索 / 名片及 `q` 2–32 / `limit` 1–50 边界、修改群信息、邀请（空数组拒绝）、角色调整（非法角色拒绝）、移除成员、移除自己（`markConversationLeft` 后会话 / 成员置 `left`、返回成员只含 active）、退群后本地隐藏。
- 桌面：`connect-im-users.test.ts`（词长 / UUID 合并 / 多选 / 权限矩阵 / 按钮可见性 / 搜索框 Enter 拦截）、`connect-im-user-search.svelte.test.ts`（防抖 / 新查询清空旧结果 / 过期响应 / 错误重试 / 分页去重 / dispose + `UserProfileLookup`）、`connect-im-new-form.svelte.test.ts`（模式切换重置 / 选人与手动 UUID 互斥 / 成员合并）、`connect-im-group-panel.svelte.test.ts`（草稿随远端同步与 dirty 保留 / 保存群信息 / 邀请 / 角色 / 移除·转让·退群确认 / busy 串行 / 切换与销毁后在途动作失效）、`connect-im.svelte.test.ts`（搜索与名片、群信息校验与错误码映射、邀请去重、移除自己走退群、角色 / 转让 / 退群、群成员水合与系统消息失效重拉 / 重试 / 超过 20 条增量与分页扫描 / 非活跃会话恢复 active 补拉、可选能力探测、restart / init 串行与旧 open 等待、跨代次响应丢弃）、`connect-im-escape.svelte.test.ts`（灯箱与群管理面板 Esc 行为）、`platform-chat.test.ts`（基础必需 + 阶段 C 可选能力）、`connect-im-ui.test.ts`（静态接线、testid 不重复与双语文案 key 守卫）。
- `pnpm --filter @kepcup/shared typecheck`、`@kepcup/chat-store typecheck/build`、`@kepcup/desktop typecheck`（含 svelte-check 0 错 0 警告）、eslint、prettier 通过。

**复审修复（同日）**

- P1：群成员数据自动水合——见上文「成员水合」；本地无 members 的群会话在加载 / 选中 / 打开群管理面板后能拿到成员列表，普通成员可退出群聊。
- P2：搜索框 Enter 拦截默认提交（`preventSearchSubmitOnEnter`），不再误提交建群 / 建单聊。
- P3：搜索中清空旧结果；单聊手动 UUID 与搜索选人互斥；群面板可访问性（`role="dialog"` / 焦点管理 / Esc / 关闭提醒）与生命周期（解散自动关闭、在途动作不弹过期 toast）；草稿非 dirty 时随远端同步；全部错误文案走 i18n 并补 `IM_QUOTA_EXCEEDED` 等额度 / 禁用错误码；手动 UUID 接入 `getUserProfile` 名片预览；IPC 边界校验搜索参数、移除自己返回 active 成员并补测试；`platform-chat` 阶段 C 方法改为可选能力探测；`connect-im-group-members` 与 `connect-im-group-manual-members` testid 去重；补齐上述行为测试。

**二轮复审 P3 清理（同日）**

- 系统消息水位：`#lastSystemPreview` 只在 `refreshConversation` 成功后提交，失败时下次 `loadLocal` 继续重试；判断窗口扩到最近 20 条并回溯找最新系统消息，系统消息之后紧跟普通消息也能识别；仅在会话 `lastSeq` 变化（`#lastScannedSeq`）时扫窗口，未变化时只取 1 条预览，避免每次 `loadLocal` 对全部会话放大 IPC。
- 并发保护：`#detailRevision` 按会话递增，`loadLocal` 提交前比对代次，不用加载初期的旧快照覆盖 `refreshConversationDetail` 刚拉到的新成员 / 新群信息；已不在会话列表中的会话清理 `#detailAttempted` / `#lastSystemPreview` / `#detailRevision` / `#lastScannedSeq`。
- `UserProfileLookup.reset()` 真正清空状态（取消防抖、递增代次丢弃在途响应、回到 idle 并清空名片 / 错误）。
- 旧 preload 降级提示：`groupManagementAvailable === false` 时群聊头部显示重启应用提示；群管理面板邀请区在 `searchUsersAvailable === false`（有邀请权限时）显示同样提示。
- Esc 仲裁：图片灯箱与群管理面板的 Esc 层收口到 `connect-im-escape.ts`（`registerConnectLightboxEscape` / `registerConnectGroupPanelEscape`，优先级分别为 `ESCAPE_PRIORITY.lightbox` / `overlay`，群管理面板有确认条时先取消确认条）；灯箱背板设 `aria-hidden="true"`（不与关闭按钮共用「关闭预览」可访问名）。行为由 `connect-im-escape.svelte.test.ts` 用真实 `EscapeLayerStack` 覆盖：两层同开时一次 Esc 只关灯箱、确认条优先、关闭后注销层级。

**遗留 / 风险**

- 群头像暂只能经 `updateGroupInfo` 的 `avatarUrl` 写入 URL，面板未提供头像上传；
- 用户搜索结果未渲染远端 `avatarUrl`（渲染层 CSP `img-src` 未放开远端域名，当前统一用昵称首字占位）；
- 真实多账号端到端联调与截图原生小应用（阶段 E）仍待后续轮次。

### 11.18 群头像上传端点（2026-12-29，apps/connect + 宿主契约）

**范围**：为群会话提供头像图片上传 / 更换与公开读取端点，并接入既有 `im_conversations.avatar_url`、群信息更新事件与 `jobs purges` 清理；不改用户头像与 IM 附件协议。

**端点**

- `POST /api/v1/im/conversations/{conversationId}/avatar`（`uploadConversationAvatar`，Bearer）：`multipart/form-data` 字段 `file`；仅群聊（direct / official 返回 400 `INVALID_REQUEST`）且 owner / admin（普通成员 403 `NOT_GROUP_ADMIN`，非成员 403 `NOT_CONVERSATION_MEMBER`，不存在 404 `CONVERSATION_NOT_FOUND`，已解散 409 `CONVERSATION_DISSOLVED`，禁言 / 封禁 403 `IM_MUTED` / `IM_BANNED`）；按内容嗅探仅接受 PNG / JPEG（与用户头像一致），声明为图片时须与嗅探一致，宽高 ≤2048，单文件上限复用 `KEPCUP_CONNECT_ATTACHMENT_MAX_IMAGE_BYTES`（默认 10MiB）；成功 200 返回更新后的 `ImConversation`。
- `GET /api/v1/im/conversations/{conversationId}/avatar`（`getConversationAvatar`，公开无需 Bearer，`authMiddleware` 单独放行该 GET 路径）：返回头像二进制（`image/png` / `image/jpeg`，`Cache-Control: public, max-age=3600`）；未上传 404 `NOT_FOUND`；存储不可用 503 `ATTACHMENT_STORE_UNAVAILABLE`；`im.enabled=false` 时 503 `IM_DISABLED`。
- 存储与字段：对象 key 为确定性 `im/avatars/{conversationId}/avatar`（覆盖旧对象，无逐次变更孤儿）；成功后 `avatar_url` 写 `{PUBLIC_BASE_URL}/api/v1/im/conversations/{conversationId}/avatar?v=<毫秒时间戳>`，同事务写 `group_avatar_updated` system 消息并扇出 `conversation.updated`（与 `PATCH` 的 `avatarUrl` 同一链路；`PATCH` 任意 ≤1024 字符串字段保持兼容）。
- 清理：`jobs purges` 新增 `im_conversation_avatars` 步骤——对 `type=group AND status='dissolved' AND avatar_url IS NOT NULL AND updated_at < now - retention` 的会话先删确定性头像对象，成功后置空 `avatar_url`（不再重复扫描）；对象删除失败计入 `Failed` 留待下轮重试。
- 错误码沿用 IM 附件约定：413 `ATTACHMENT_TOO_LARGE`（details.maxBytes）、415 `ATTACHMENT_TYPE_NOT_ALLOWED`、503 `ATTACHMENT_STORE_UNAVAILABLE`；`PATCH` 校验 / 行为不变。

**测试与验证**

- `internal/httpapi/im_conversation_avatar_integration_test.go`：owner / admin 上传与覆盖更新、公开读取与缓存头、会话 `avatarUrl` / 系统消息 / `conversation.updated` 事件落库、普通成员 / 非成员 / 不存在 / 单聊 / 已解散错误码、缺字段 / 伪装图片 / 类型不一致 / 超限、IM 关闭 503、存储不可用 503。
- `internal/purge/purge_test.go`：`TestRunPurgesDissolvedConversationAvatars` 覆盖已解散过期会话头像对象删除与 `avatar_url` 置空、active / 未到期会话保留、无 blob 报错、删除失败下轮重试。
- 契约与生成物：宿主 `packages/shared/src/connect/openapi.yaml` / `client.ts`（`uploadConversationAvatar`）/ `generated/openapi.ts`，`apps/connect/api/openapi.yaml` + `internal/httpapi/openapi.gen.go`，Web `web/src/api/schema.d.ts`。
- **未做**：Web Console 群头像上传入口（当前仅官方账号表单有 `avatarUrl` 输入）；桌面端 / 移动端群头像上传 UI 未接入本端点。

### 11.19 自我会话与联系人备注 / 标签 / 拉黑 / 删除（2026-12-29，apps/connect + 宿主契约）

**范围**：新增 Saved Messages 类自我会话与用户私有通讯录关系（备注、标签、拉黑、删除联系人）；不改既有 direct / group / official 会话语义与附件存储。

**迁移**

- `0017_im_self_conversations`：`im_conversations.type` 增加 `self`（CHECK `direct|group|official|self`）；`direct_key` 允许 `self` 且唯一索引覆盖 `('direct','official','self')`；`self` 会话 `direct_key=self:{userId}`，成员仅本人且 `role=owner`，`member_count=1`。down 删除所有 self 会话并恢复旧 CHECK / 索引。
- `0018_im_contact_meta`：`im_contact_meta(user_id, contact_user_id, remark text NOT NULL DEFAULT '', tags text[] NOT NULL DEFAULT '{}', blocked_at, deleted_at, created_at, updated_at)`，PK `(user_id, contact_user_id)`，CHECK `user_id <> contact_user_id`，部分索引 `(user_id) WHERE deleted_at IS NULL`，`set_updated_at()` 触发器；回填既有 active direct 会话双方互为联系人。down 删除表。
- `0023_im_contact_remark_avatar`：`im_contact_meta` 新增 `remark_avatar text NOT NULL DEFAULT ''`（当前用户视角的联系人私有备注头像 data URL，空串表示未设置）。down 删除该列（联系人其它字段保留）。

**自我会话（Saved Messages）**

- `POST /api/v1/im/conversations/self`（`getOrCreateSelfConversation`，Bearer）：幂等获取 / 创建自我会话，返回 `ImConversation`；首次 201，已存在 200；`type=self`、`title=""`、`memberCount=1`、`ownerUserId=当前用户`、`members=[{userId: 当前用户, role: owner, lastReadSeq: 0}]`。
- 既有链路对自我会话生效：发送文本 / 图片 / 视频 / 语音 / 文件消息与附件上传下载、撤回、已读位推进、账号级事件流与 Centrifugo 同步提示、会话列表（按 `COALESCE(last_message_at, created_at) DESC, id DESC` 排序，未读 = `lastSeq - lastReadSeq`）与 `jobs purges`；不产生离线推送 job（`self` 消息只推实时同步提示）。群管理类端点（PATCH / DELETE / members / avatar）对 self 返回 400 `INVALID_REQUEST`，`LEAVE` 不可用；管理员会话查询 `type` 过滤支持 `self`。
- `ImConversationType` 枚举：`[direct, group, official, self]`。

**联系人 / 备注标签 / 拉黑 / 删除**

- 联系人关系语义：每个 `(user_id, contact_user_id)` 一行；1:1 会话创建（含幂等重入）自动为双方 upsert 联系人（恢复已软删联系人）；设置备注 / 备注头像 / 标签或拉黑也会创建 / 恢复联系人；`deleted_at` 非空表示已从当前用户通讯录删除（软删，清空 remark / remark_avatar / tags / blocked）。
- `GET /api/v1/im/contacts`（`listImContacts`，Bearer）：返回 `{items: ImContact[]}`；第一项恒为当前用户自己（`isSelf=true`、`remark=""`、`remarkAvatar=null`、`tags=[]`、`blocked=false`、`updatedAt=null`），其后为 `deleted_at IS NULL` 的联系人（按 `lower(displayName) ASC, userId ASC`）；条目字段 `{userId, displayName, avatarUrl, remark, remarkAvatar, tags, blocked, isSelf, updatedAt}`，同时作为批量 meta 同步接口。`remark` / `remarkAvatar` / `tags` / `blocked` 仅当前用户可见，不改对方公开资料（`remarkAvatar` 是「当前用户方便自己识别」的私有备注头像，不是对方 `avatarUrl`）。
- `PUT /api/v1/im/contacts/{userId}/meta`（`updateImContactMeta`，Bearer）：PUT 全量替换，body `{remark?: string, remarkAvatar?: string | null, tags?: string[]}`；`remark` trim 后 ≤64 字符（空串 / 省略视为清除）；`remarkAvatar` 仅接受 `data:image/(png|jpeg|webp);base64,<data>`，payload 严格 base64，解码后 1–128 KiB（字符串约 ≤175 KiB），省略 / 空串 / `null` 视为清除，不合法返回 400 `INVALID_REQUEST`（`details.field=remarkAvatar`）；`tags` 逐项 trim、去重，最多 20 个、单个 1–20 字符（空项 / 超限 400 `INVALID_REQUEST`，details.field）；`remark` / `remarkAvatar` / `tags` 均为空时仅清除已有 meta、不新建联系人；目标为自己 400 `INVALID_REQUEST`；目标不存在 / 已删除 404 `USER_NOT_FOUND`；成功 200 返回 `ImContact`（`remarkAvatar` 无值为 `null`）。
- `DELETE /api/v1/im/contacts/{userId}/meta`（`clearImContactMeta`，Bearer）：清空 remark / remarkAvatar 与 tags（保留联系人与拉黑状态），204；幂等；自己 400；目标不存在 404 `USER_NOT_FOUND`。
- `DELETE /api/v1/im/contacts/{userId}`（`deleteImContact`，Bearer）：软删联系人并清空备注 / 备注头像 / 标签 / 拉黑，204 幂等；删除自己 400 `INVALID_REQUEST`；目标不存在 404 `USER_NOT_FOUND`。**已有 1:1 会话与历史消息保留**（不删除会话、不隐藏历史），重新发起 1:1 会话 / 设置 meta / 拉黑可恢复联系人。
- `POST /api/v1/im/contacts/{userId}/block`（`blockImContact`，Bearer）：拉黑（幂等；恢复已软删联系人；`blocked=true`），200 返回 `ImContact`；自己 400 `INVALID_REQUEST`；目标不存在 404 `USER_NOT_FOUND`。
- `DELETE /api/v1/im/contacts/{userId}/block`（`unblockImContact`，Bearer）：解除拉黑（幂等：联系人存在但未拉黑也返回 200 `blocked=false`）；联系人不存在 / 已删除 404 `CONTACT_NOT_FOUND`；自己 400；目标不存在 404 `USER_NOT_FOUND`。
- 拉黑后 IM 层拦截（仅 direct）：被拉黑方向拉黑方发送消息 / 上传附件返回 403 `CONTACT_BLOCKED`；被拉黑方 `POST /api/v1/im/conversations {type:direct, targetUserId: 拉黑方}` 返回 403 `CONTACT_BLOCKED`（会话已存在或不存在均拦截）；拉黑方仍可查看通讯录、解除拉黑与正常发消息；self / group / official 不受影响。
- `ImConversationMember.lastReadSeq` 说明更新：仅 direct 返回真实值，self / group / official 恒为 0。

**测试与验证**

- `internal/httpapi/im_contacts_integration_test.go`：自我会话首个 201 / 重复 200 幂等、只含本人成员、与非本人隔离（详情 / 发送 403）、群管理操作 400、文本 / 图片附件 / 列表排序与未读 / 事件流 / 撤回、既有 direct 不受影响、IM 关闭 503 / 未登录 401；联系人初始仅自己（`isSelf=true`）、1:1 自动互为联系人、meta trim / 去重 / 全量替换 / 清除 / 私有性（对方与其他用户不可见、公开名片不泄露）、非法输入与不存在 404、拉黑 / 解除拉黑 / 删除（含删除自己 400、幂等、历史会话保留、重新建聊或设 meta 恢复、拉黑拦截发送 / 上传 / 创建 1:1 返回 403 `CONTACT_BLOCKED`）。
- `internal/im/contacts_test.go`：备注 / 标签归一化与长度 / 数量边界单测。
- `internal/migrations/migrate_test.go`：迁移计数 / 表覆盖 / up-down-up 往返与 0017 self 清除、0018 表删除检查。
- 契约与生成物：宿主 `packages/shared/src/connect/openapi.yaml` + `generated/openapi.ts`，`apps/connect/api/openapi.yaml` + `internal/httpapi/openapi.gen.go`；`check:openapi` / `check:generated` / `scripts/sync-openapi.sh --check` 通过。
- 验证命令：`gofmt -l`、`go build ./...`、`go vet ./...`、带 `KEPCUP_CONNECT_TEST_PG_DSN` 的 `go test ./internal/im ./internal/migrations ./internal/purge ./internal/httpapi` 全绿。

**未做 / 待桌面端接入**

- 宿主 `packages/shared/src/connect/client.ts` 与 `packages/chat-store` / 桌面端 UI 的接入不在本轮（已由 §11.20 通讯录改造与 §11.21 自我会话入口补齐）；Web Console 未增加联系人运维页。


### 11.20 通讯录改造：tab 分组、列表化、字母索引与真人联系人编辑（2026-12-29，宿主仓）

**范围**：设置「通讯录」分区（features/contacts/ContactsSection.svelte，宽屏设置页与窄屏底部通讯录 tab 共用）改为列表 + 顶级 tab 分组 + 字母索引；接入 Connect 通讯录（真人联系人）的备注 / 标签 / 删除 / 拉黑与自我会话显示。不改 Connect 服务端契约，不改项目组设置页与右栏详情组件本体。

**客户端接入（宿主仓）**

- packages/shared/src/connect/client.ts：新增 listImContacts / updateImContactMeta / clearImContactMeta / deleteImContact / blockImContact / unblockImContact / getOrCreateSelfConversation（Bearer，路径按 §11.19）。
- packages/chat-store：types.ts 增 ImContact / ImContactListResult / UpdateImContactMetaInput 与 ChatApi 可选方法；connect-api.ts（ConnectImClientLike / createChatApiFromConnectClient / withRetryOnUnauthorized）与 ipc.ts（platform:chat:listImContacts / updateImContactMeta / clearImContactMeta / deleteImContact / blockImContact / unblockImContact）补齐；preload / shim.d.ts / platform-chat.ts 同步（可选能力探测，旧 preload 缺方法时真人 tab 显示不可用提示）。

**通讯录 UI（apps/desktop/src/renderer/src/lib/features/contacts/）**

- 顶级 tab（contacts-tabs.ts 的 buildContactTabs）：员工（Bot）/ 真人联系人（Connect 通讯录）/ 项目组三个类别各一个 tab；每个团队服务器端点一个 tab（web 团队端点 team:local + 桌面融合切片 team:<serverHash>，保留原有好友栏 / 团队 Bot / 团队项目组内容）。
- 列表化：卡片改列表行，移除所有「发消息」按钮（chatAction / MessagesSquare 删除）；点击条目进入编辑界面（**2026-12-30 起点击改为原地「联系人详情」、不再直接进会话，见 §11.22**）：
  - Bot → chat.openDirect 选中该 Bot 直聊后 shell.openBotPanel('detail') 展开右栏详情（RightPanel 配置页签；窄屏为 BotDetailOverlay 全屏覆盖层）——复用现成组件，不复制实现；
  - 项目组 → chat.select 后 shell.openProjectSettings('overview')（复用项目组设置页，已归档先恢复）；
  - 真人联系人 → 通讯录内原地切换联系人编辑页（ContactEditView.svelte，带返回）。
- 字母索引（contacts-index.ts）：手机通讯录规则——拉丁字母按首字母（NFKD 去变音符）、汉字按拼音首字母（GB2312 一级汉字拼音序区间，表外生僻字回退 Intl.Collator('zh-Hans-CN') 边界比较）、数字 / 符号 / emoji 归 #；分组按 A–Z 后 #，无该字母时不出现空分组。右侧 ContactsLetterNav.svelte：A–Z 固定展示（无该字母置灰不可点），有 # 分组时追加 #；按下即跳转（`pointerdown` 直接按字母或坐标选中，不依赖会被 `setPointerCapture` 重定向吞掉的 `click`；按钮 `onclick` 只处理键盘 / 辅助技术触发的 `detail===0`），按住拖动连续选中，抬起后再按同一字母仍可跳转（状态机见 contacts-letter-nav.ts）；滚动高亮当前可见分组（data-contact-letter 头标 + 最近滚动容器），切 tab / 删除末条后不残留已禁用字母。
- 真人联系人（connect-contacts.svelte.ts）：platform.chat.listImContacts 拉取通讯录（第一项恒为自己 isSelf）；未登录 Connect → 「登录 KepCup Connect 后显示」并带重试按钮（登录后切回 tab 会重新拉取）、旧版本缺方法 → 「重启应用后再试」、失败 → 错误 + 重试；`load()` 带请求序号，过期响应（旧 GET 晚返回 / 旧失败）直接丢弃，写操作成功后使在途 load 失效（已删联系人不复活、备注 / 拉黑不回退），进 tab 的静默重拉失败保留旧列表；列表行显示备注名优先、原显示名、标签、灰色「已拉黑」徽标，自己条目带「我」徽标。
- 真人联系人编辑页（ContactEditView.svelte）：备注名（trim 后按码点 ≤64）+ 标签（逗号 / 顿号 / 换行分隔，去重，≤20 个、单个 ≤20 字；标签草稿没改过时保留服务端原标签，含逗号的标签再保存不被拆）经 PUT .../meta 保存并原地刷新；保存 / 删除 / 拉黑在途禁用输入防重复点击，失败 toast、成功后列表原地更新（删除后回到列表）；「拉黑联系人」/「解除拉黑」（blocked 状态）与「删除联系人」均有二次确认；自己条目只展示资料与提示——不渲染备注 / 标签 / 删除 / 拉黑，控制器 canAct 对自己恒为 false（双保险，不会误删 / 误拉黑自己）。
- 自我会话显示：connect-im-format.ts 的 conversationTitle 对 type='self' 自 §11.24 起返回当前用户自己的用户名（成员表里的本人 displayName 优先，其次账号 displayName，都没有时才回落「我自己」）；新建自我会话入口 / 搜索与手输命中自己 / 通讯录自己条目入口由 §11.21 补齐。

**测试**：contacts-index.test.ts（拼音首字母 / 拉丁 / 数字符号 emoji→#、分组排序与无空分组、字母导航禁用态、同名按 id 兜底）、contacts-tabs.test.ts（tab 生成与失效回落）、contact-edit.test.ts（标签解析与校验、含逗号原标签保留、显示名、草稿）、contacts-actions.test.ts（Bot / 项目组编辑导航次序）、contacts-letter-nav.test.ts（按下即选中 / 拖动连续选中 / 键盘触发 / 抬起后重按）、connect-contacts.svelte.test.ts（加载 / 未登录 / 不可用 / 失败、乱序响应丢弃、写操作使在途 load 失效、保存 / 删除 / 拉黑 / 解除拉黑、自己不可操作、在途防重）、connect-self-chat.svelte.test.ts（通讯录自己条目入口：连点防重、初始化中等待不误报、超时未就绪提示、未登录 / 错误分支）、contacts-ui.test.ts（静态守卫：发消息按钮移除、tab / 字母导航 / 编辑页接线、自己分支无删除拉黑、双语文案齐备）；contacts-cards-compositing.test.ts 同步改列表行；connect-im-format.svelte.test.ts 增 self 标题；packages/chat-store/test/ipc.test.ts 增通讯录 IPC 六通道；packages/shared/test/unit/connect-contract.test.ts 增通讯录与自我会话客户端方法；e2e narrow-layout.spec.ts 通讯录用例改为点条目进 Bot 编辑界面（未在本轮跑 Electron e2e）。

**未做**：团队端点 tab 暂未加字母索引（保留原有好友栏 / 团队名册结构，团队项目组条目仍为点进会话而非设置页）；多音字姓氏按 GB2312 默认音（与部分手机规则不同）；移动端同步未改；Web Console 联系人运维页未做。

### 11.21 桌面端自我会话入口 UI（2026-12-30，宿主仓）

**范围**：把 Connect 自我会话（Saved Messages）接进桌面端，包括 chat-store / preload / platform-chat 链路、Connect 视图入口与通讯录自己条目的入口；不改 Connect 服务端契约。

**链路接入**

- packages/chat-store：types.ts 的 ChatApi 增可选 `getOrCreateSelfConversation(signal?) → ServerConversation`；connect-api.ts（ConnectImClientLike / createChatApiFromConnectClient / withRetryOnUnauthorized）与 ipc.ts 新增 `platform:chat:getOrCreateSelfConversation`（调用服务端幂等端点，写回本地会话库并返回 `{ conversation }`，返回记录为本地 `ConversationRecord`）。
- apps/desktop：preload / shim.d.ts / platform-chat.ts 同步可选方法 `getOrCreateSelfConversation`；旧 preload 缺方法时 `selfConversationAvailable=false`，运行期调用仍断言并提示重启。
- connect-im.svelte.ts：`#applyCapabilities` 探测 `selfConversationAvailable`；新增 `openSelfConversation()`（`#chat` 未连接 / 缺方法 / 服务异常分别映射本地化提示；成功后 `loadLocal` + `selectConversation` 选中该会话，已存在时复用同一会话不重复创建）；`#errorText` 增 `CHAT_NOT_OPEN` 登录引导提示。

**UI 入口**

- Connect 视图（ConnectImView.svelte）：左栏标题栏新增「给自己发消息」图标按钮（`data-testid=connect-im-self-chat`）；新建单聊表单顶部新增同样的「给自己发消息」入口行（`connect-im-direct-self`）；两处均只在 `connectIm.selfConversationAvailable` 为真时渲染（旧 preload 能力探测为 false 不渲染，不靠点击后报错；`openingSelf` 在途禁用）。
- 新建单聊搜索 / 手动输入：选中或输入的用户是自己（`userId === connectIm.selfUserId`）时改走自我会话，不创建普通 1:1；旧 preload 缺能力时直接提示重启，不发请求。
- 通讯录真人联系人：「自己」条目编辑页（ContactEditView）顶部资料卡片右侧提供纯 icon 的「发送消息」按钮（`contact-edit-send-message`，`aria-label` / `title` 为「发送消息」，仅 `MessageSquareText` 图标；原底部全宽「给自己发消息」按钮 `contact-edit-self-message` 与其专属文案 `connectIm.selfChatEntry` 已移除），仅 `connectIm.selfConversationAvailable` 为真时渲染并在在途中禁用（`selfMessagePending`）；动作由 `ConnectSelfChatOpener`（contacts/connect-self-chat.svelte.ts）承担——单次只允许一个在途（连点忽略），idle 先 `init()`、loading 等 `waitForConnectImReady()` 就绪，未登录 → 登录引导、error → 具体错误、等待超时仍未就绪 → 「Connect 尚未就绪，请稍后重试」（新增 `connectIm.selfChatNotReady`，不再误报「尚未连接」），就绪后 `openSelfConversation()` 并 `shell.openConnectIm(conversationId)` 进入会话。自己条目仍无备注 / 标签 / 删除 / 拉黑入口。
- 自我会话在会话列表展示：自 §11.24 起标题直接显示自己的用户名（不再用「我自己」占位），左栏条目显示自己的头像（成员表本人头像优先，缺失回退账号头像；都没有时用 icon 占位）、不显示类型徽标；详情窗口不显示群管理入口，消息收发复用 Composer（§11.24）。
- 文案：新增 `connectIm.errChatNotOpen`（未连接登录引导）；自己条目的发送图标复用 `contacts.sendMessage`（原 `connectIm.selfChatEntry` 随底部按钮移除）。

**测试**：packages/chat-store/test/ipc.test.ts（`platform:chat:getOrCreateSelfConversation` 幂等、写回本地库）；connect-im.svelte.test.ts（`openSelfConversation` 幂等获取并选中、旧 preload 缺方法时 `selfConversationAvailable=false` 并提示重启）；connect-im-ui.test.ts（入口 testid、能力探测 false 时两处入口不渲染的模板守卫、双语文案）；connect-self-chat.svelte.test.ts（连点只发一次、初始化中等待不误报、超时未就绪提示、未登录 / 错误分支）；contacts-ui.test.ts（自己编辑页入口、能力隐藏与在途禁用守卫）。

### 11.22 通讯录详情页与「发送消息」/ 删除入口调整（2026-12-30，宿主仓）

**范围**：通讯录条目点击从「进入编辑界面 / 进会话」改为原地打开「联系人详情」；数字员工详情复用右栏「配置 → 详情」内容，项目组详情复用项目组设置组件内容，真人详情右上角加「更多」菜单承载删除联系人；数字员工 / 项目组详情顶部卡片右侧加「发送消息」图标（= 原点击条目的进会话行为）；数字员工列表条目的删除按钮移除（详情里的「移除员工」承担删除）。不改 Connect 服务端契约。

**联系人详情（features/contacts/）**

- 条目点击（三者共用原地详情，不直接进会话；点 tab 回到列表）：
  - 数字员工（含 team-server 端团队 Bot）→ BotContactDetail.svelte：顶部返回 + 名称 / 简介卡，内容直接复用右栏「配置 → 详情」同一组件 BotMenu（`view="details"`，新增 `hideDetailsHeader` 由详情页自绘返回头）——分组、行摘要、移除员工入口与右栏一致；团队来源传 `source = team:<hash>`、`teamConversation = true`（web 团队端点 tab 下为 `local` + teamContext.active）。分组负责人开关与右栏同套（BotGroupLoader + sidebarSections.setBotLeader）；右栏已把该开关提升到配置首页，详情页复用传 `groupLeaderInDetails` 保留这一行。
  - 项目组（含 team-server 端）→ ProjectContactDetail.svelte：复用 ProjectSettingsContent.svelte（从 ProjectSettingsPage 抽出的导航 + 分区内容本体，ProjectSettingsPage 改为同一内容的聊天区包装）——概览 / 成员 / 插件 / 授权 / 定时任务·触发器·网页监看 / 危险区；成员名册按 conversationId 经会话来源拉取（`conversations.members`），成员变更后重拉；「授权」分区按会话加载（`permissions.loadForConversation(id, { foreground: false })`，ProjectSettingsGrants 支持显式 conversationId 用 `permissions.grantsOf`）；ProjectMembersEditor 支持显式 members / leadBotId / onChanged（缺省仍取 chat.current，聊天区设置页行为不变）。
  - 真人联系人 → ContactEditView.svelte（不变）：删除联系人从页面动作区收进右上角「更多」下拉菜单（bits-ui DropdownMenu，键盘可操作、Esc / 外点关闭；菜单项 → 既有二次确认 → 删除），页面动作区只留拉黑 / 解除拉黑；自己条目无「更多」菜单（不提供删除）。
- 「发送消息」= 原点击条目的进会话行为（contacts-actions.ts），按钮统一放在详情顶部卡片右侧：只显示 `MessageSquareText` 图标（`aria-label` / `title` 为「发送消息」），底部旧按钮已移除；真人联系人详情（含自己条目）的顶部卡片右侧同样有该图标（自己条目与其它真人共用同一按钮与 testid，仅触发动作不同）：
  - Bot：`sendBotMessage` —— closeSettings + 会话来源入口（本机 `chat.openDirect`；团队 `openTeamBotChat`），testid `bot-detail-send-message`；
  - 项目组：`sendProjectMessage` —— closeSettings + 已归档先 `restoreConversation`（团队走 `callSource(source,'conversations.unarchive')`）+ 选中会话（团队走 `chat.select({ source, id })`），顶部卡片含项目头像堆叠 / 名称 / 目标，testid `project-detail-send-message`；
  - 真人联系人：`ConnectContactChatOpener`（与 `ConnectSelfChatOpener` 同套就绪判定 / 防重入）调 `connectIm.createDirect(userId)` 后 `shell.openConnectIm(conversationId)`，testid `contact-edit-send-message`；自己条目走同一顶部图标按钮（`showSendMessage` / `sendMessageBusy` 按 `isSelf` 切换 onSelfMessage / onSendMessage），点击由 `ConnectSelfChatOpener` 打开自我会话（§11.21）。
- 顶部卡片布局：三种详情页顶部都是 `rounded-xl border p-4` 卡片（头像 / 名称 / 简介或目标 + 右侧发消息图标）；Bot 详情卡片与右栏一致复用 `BotMenu view="details"`。
- 详情里的配置行点击 → 复用右栏下钻（`jumpToBotDetailRow`）：先进入该 Bot 会话（同「发送消息」），再 `shell.openBotPanel` —— 配置条目（人设 / 职责 / InkCop / 网络 / 浏览器资料）走锚点（新增 `bot-role` 锚点 → role；BotProfileForm 职责区块补 `data-settings-anchor="bot-role"`），其余条目（记忆 / Skills / Wiki / 安全与授权 / 定时任务 / 触发器 / 网页监看）走右栏页签请求下钻（panel-tab-request.ts 的详情下钻目标扩到 memory / wiki / access / watches）。
- 列表条目：数字员工行的删除按钮（Trash2 / `bot-delete-<id>`）移除——删除在详情的「移除员工」行：本机走既有 `bot-delete-dialog` 预览确认（contacts.remove），团队（canDelete 且非管家）新增确认框（`bot-team-delete-dialog`，`teamBots.deleteBot`）；团队 hasEdit 铅笔、已归档恢复按钮保留。项目组行的归档（从对话列表移除）/ 恢复按钮全部移除，只保留「发送消息」图标（本机 `project-send-<id>`、团队 `team-project-send-<hash>-<id>`，行为=进会话，已归档先恢复；删除项目在详情危险区里）。点赞当前高亮 tab 也会清空详情回到列表（`selectTab` 先清详情状态再早退）。
- 团队来源（`source !== 'local'`）写边界：ProjectSettingsContent 按 `readOnlyWrites = source !== 'local'` 展示一句只读提示（`project-settings-readonly-hint`），禁用依赖本机 core 的写控件——概览改名 / 改目标 / 工作目录选择、Bot 成员增删 / 设负责人、插件授权开关（显示只读提示）、危险区删除；授权读 / 撤销传 `source` 给 `permissions.grantsOf(id, source)` / `revokeGrant(id, source)`；定时任务 / 网页监看 / 触发器面板透传 `source` 走来源连接；人类成员面板 `ProjectHumanMembers` 接受显式 `source`，团队来源下即使当前聊天会话不是该项目组也经团队连接渲染实时名册与加人 / 移出 / 转交负责人。
- 复审修复：`BotMenu` 的「安全与授权」摘要支持 `accessCount`（undefined=右栏当前会话镜像；null=通讯录详情无当前会话上下文显示「—」；数字=显式计数），不把别的 Bot / 会话的授权数张冠李戴；`ProjectContactDetail` 成员拉取加错误态 + 重试（`project-contact-members-error` / `project-contact-members-retry`）与请求序号（旧响应丢弃）；`contacts.delete` 无引用 i18n key 删除；分组负责人接线抽成 `BotGroupLeaderController`（`features/right-panel/bot-group-leader.svelte.ts`，RightPanel 与 BotContactDetail 共用）；新增 `bot-role` 锚点在设置目录登记 `bot.role` 条目（via `propose_profile_change`，深链 bot-panel/profile/bot-role）；设置 → 个人资料 KepCup Connect 条目移除开发环境判断，始终可见。

**文案**：新增 `contacts.botDetailTitle` / `contacts.projectDetailTitle` / `contacts.moreActions` / `contacts.sendMessage`（中英齐备）。

**测试**：contacts-actions.test.ts（发送消息进会话、已归档项目先恢复、配置行 → 右栏下钻目标）；panel-tab-request.test.ts（memory / wiki / access / watches 下钻，其余归位首页）；contacts-ui.test.ts（条目点击只开详情、发送消息 / 更多菜单 / 移除员工接线、条目删除按钮移除、自己条目无更多菜单、双语文案）；bot-config-sections.test.ts（锚点契约）；e2e narrow-layout / direct-chat / browser 用例改为「点条目进详情 → 详情里发送消息 / 移除员工」（未在本轮跑 Electron e2e）。

**边界**：team-server 项目组的设置组件里依赖本机 core 的写入在团队来源下禁用并提示（见上）；插件 / 具名分组面板、定时与监看走来源连接（支持就保留）；改名 / 改目标、Bot 成员增删、插件授权、危险区删除受现有团队能力限制。数字员工详情里「安全与授权」行摘要显示「—」（无当前会话上下文），不沿用右栏 `permissions.grants` 镜像。

### 11.23 好友请求（添加好友）（2026-12-30，apps/connect + 宿主契约）

**范围**：新增好友请求能力（发送 → 对方待处理 → 同意建立联系人关系 / 拒绝关闭），复用 `im_contact_meta` 联系人关系（不改变拉黑 / 备注 / 标签 / 删除语义），并补充待处理计数与实时事件；不改既有会话 / 消息链路。

**迁移**

- `0019_im_friend_requests`：新增 `im_friend_requests(id uuid PK, requester_user_id, addressee_user_id, message text NOT NULL DEFAULT '', status pending|accepted|rejected, created_at, updated_at, responded_at)`；约束 `requester_user_id <> addressee_user_id`、`char_length(message) <= 200`、pending 时 `responded_at IS NULL` / 已处理时非空；唯一部分索引 `(requester_user_id, addressee_user_id) WHERE status='pending'`（同向最多一条待处理，拒绝后可重新发送），收件箱 / 已发部分索引按 `(..., created_at DESC, id DESC)`；`set_updated_at()` 触发器。`im_user_events.event_type` CHECK 扩展 `friend_request.created` / `friend_request.accepted` / `friend_request.rejected`。down 删表、删除新增事件并恢复原事件类型约束。

**接口契约**（Bearer；IM 关闭 503 `IM_DISABLED`；未登录 401 `UNAUTHORIZED`）

- `GET /api/v1/im/friend-requests`（`listImFriendRequests`）：`ImFriendRequestListResponse {received: ImFriendRequest[], sent: ImFriendRequest[], pendingCount}`；仅 `status=pending`，按 `createdAt DESC, id DESC`；`received` 为我收到的，`sent` 为我发出的，`pendingCount = received.length`（客户端轮询计数）。
- `ImFriendRequest`：`{id, requester, addressee, message, status: pending|accepted|rejected, createdAt, updatedAt, respondedAt}`；`requester` / `addressee` 为 `ImFriendRequestUser {userId, displayName, avatarUrl}`；`message` trim 后 ≤200 字符、未填为空串。
- `POST /api/v1/im/friend-requests`（`createImFriendRequest`，body `CreateImFriendRequestRequest {targetUserId, message?}`）：
  - 201 新建待处理请求（写 `friend_request.created` 事件 + Centrifugo 同步提示）；200 同向待处理请求已存在时幂等返回既有请求（不写事件）；200 对方已向我发过待处理请求时自动互相同意（对方那条 pending 直接置为 accepted、不新建同向请求行，建立双方联系人、写 `friend_request.accepted` 事件，返回对方那条已 accepted 请求）。
  - 边界：向自己 / 缺 `targetUserId` / `message` 超长 400 `INVALID_REQUEST`；双方任一方向存在生效拉黑 403 `CONTACT_BLOCKED`；发送者 403 `IM_BANNED` / `IM_MUTED`、目标受限 403 `TARGET_RESTRICTED`；目标不存在 / 非 active 404 `USER_NOT_FOUND`；请求方通讯录已存在目标（`deleted_at IS NULL`）409 `ALREADY_CONTACTS`。
- `POST /api/v1/im/friend-requests/{requestId}/accept`（`acceptImFriendRequest`）：仅接收方可操作；200 返回已 accepted 的 `ImFriendRequest`；同意用 `EnsureImContact` 双向写入 / 恢复联系人（保留既有备注 / 标签 / 拉黑语义，不覆盖对方私有 meta）；幂等（已 accepted 再同意返回 200 不重复事件）；403 `NOT_FRIEND_REQUEST_ADDRESSEE`（发起方）/ `CONTACT_BLOCKED`（生效拉黑，请求保持 pending）；404 `FRIEND_REQUEST_NOT_FOUND`（不存在或无关用户）；409 `FRIEND_REQUEST_ALREADY_HANDLED`（已拒绝）。
- `POST /api/v1/im/friend-requests/{requestId}/reject`（`rejectImFriendRequest`）：仅接收方；200 返回已 rejected 的 `ImFriendRequest`；不建立联系人、拒绝后可重新发送（新行）；幂等（已 rejected 再拒绝返回 200）；403 `NOT_FRIEND_REQUEST_ADDRESSEE`；404 `FRIEND_REQUEST_NOT_FOUND`；409 `FRIEND_REQUEST_ALREADY_HANDLED`（已同意）。
- `GET /api/v1/im/contacts` 响应 `ImContactListResponse` 增加必填 `pendingRequestCount`（收到待处理数，低成本轮询角标）。
- 账号事件流（`GET /api/v1/im/sync`）：`ImEventType` 新增 `friend_request.created` / `friend_request.accepted` / `friend_request.rejected`；payload `{requestId, request: ImFriendRequest 快照}`（含 requester / addressee / message / status / 时间），事件写入双方账号流（多端同步；发起方其它设备也能刷新「已发送」/ 已同意状态），事务提交后 best-effort 向双方发布 Centrifugo `{"type":"sync","cursor":N}`。

**实现 / 并发**

- 发送、同意、拒绝均在事务内对用户对 `hashtextextended('im_friend:' + 排序 pair key, 0)` 加 `pg_advisory_xact_lock`，串行化双向同时发送 / 与同意并发，避免互相等待与重复 pending；`im_friend_requests` 部分唯一索引兜底。
- 新增 `internal/im/friend_requests.go`、`internal/httpapi/im_friend_requests_handlers.go`、`db/queries/im_friend_requests.sql`（sqlc 生成 `internal/store/im_friend_requests.sql.go`）；`ListImContacts` 返回 `pendingRequestCount`。

**测试与验证**

- `internal/im/friend_requests_test.go`：验证消息 trim / 长度 / UTF-8 校验、事件快照字段单测。
- `internal/httpapi/im_friend_requests_integration_test.go`（真实 PostgreSQL）：发送 / 列表 / 计数 / 幂等重发 / 同意 / 拒绝 / 重新发送、互发自动同意、保留既有备注标签、拉黑双向拦截与同意拦截、自己 / 不存在 / 非接收方 / 无关用户 / 超长 / 已处理错误码、事件流与 Centrifugo 同步提示、IM 关闭 503 / 未登录 401。
- `internal/migrations/migrate_test.go`：迁移计数 / 表覆盖 / up-down-up 往返（0019 新增表、事件约束扩展与回退）。
- 验证命令：`gofmt -l`、`go vet ./...`、`go build ./...`、带 `KEPCUP_CONNECT_TEST_PG_DSN` 的 `go test ./...` 全绿；宿主 `pnpm --filter @kepcup/shared run generate:openapi` 更新 `generated/openapi.ts`。

**未做 / 待后续**

- 宿主 `packages/shared/src/connect/client.ts`、chat-store 与桌面端 UI（搜索 / 添加好友、请求列表、角标与实时刷新）接入已由 §11.25 完成。
- 好友请求列表仅返回 pending；历史 accepted / rejected 记录保留在表内供审计 / 后续扩展，暂无查询端点。


### 11.24 真人对话界面调整：左栏条目、单栏聊天、复用 Composer、全局搜索（2026-12-30，宿主仓）

**范围**：桌面端 Connect 真人 IM 界面调整——真人会话（1v1 / 群聊 / 自我会话）作为条目出现在应用左栏并始终可见；主体移除 Connect 自己的会话列表栏，直接显示聊天窗口；输入区直接复用数字员工对话的 Composer（connect 模式，标准两态布局与右侧标准渲染，见 §11.31、§11.32）；应用左栏全局搜索增加真人成员 / 群聊名称检索；自我会话条目显示自己的用户名。不改 Connect 服务端与契约。

**左栏真人会话条目（AppSidebar / sidebar-connect.ts）**

- 桌面端点始终混排：`connectImVisible = ENDPOINT_KIND === 'desktop'`，`onMount` 始终 `connectIm.init()`；删除 `features/connect-account/feature-flag.ts`（`connectEntryVisible`）及对应测试（§11.22 的个人资料 Connect 条目仍始终显示）。
- 条目样式与本地数字员工条目不变量一致（同一套 `Sidebar.MenuButton`：`h-auto … rounded-lg p-1` + `SIDEBAR_ROW_ACTIVE_CLASS`、48px 头像位 `size-12`、名字 `text-sm` + 预览 `text-xs text-muted-foreground`、未读徽标 / hover / 选中态同源）。
- 头像：有头像（群 / 官方会话头像 `conversation.avatarUrl`，单聊取对端成员 `avatarUrl`）显示图片；**没有头像用 icon 占位**（`size-12` 圆形 `bg-muted` + lucide 图标：群聊 `Users` / 官方 `BadgeCheck` / 数字员工类型 `Bot` / 真人 `User`），不再用首字母占位；`buildConnectSidebarViews` 的 `avatarUrl` 按会话类型回填。
- 自我会话（type=self）：标题为当前用户自己的用户名（`conversationTitle` 取成员表本人 `displayName`，其次 `connectIm.account.displayName`，都没有才回落 `connectIm.selfConversation`）；左栏条目（展开态与图标态）与其它条目一样走 `connectAvatar`：`avatarUrl` 取成员表本人 `avatarUrl`，缺失时回退 `connectIm.account?.avatarUrl`，都没有时为 null 由 `connectAvatar` 的 `User` icon 占位；**不显示类型徽标**，`data-connect-self="true"` 供守卫测试。

**单栏 Connect 视图（ConnectImView / ConnectChatWindow）**

- ConnectImView 不再渲染 `connect-im-conversation-list` 会话列表栏与列表底部「清除本地聊天记录」；状态分支（加载 / 未登录 / 错误重试）保留，就绪后只渲染 `ConnectChatWindow` + 浮层。
- 原列表栏头部的动作（给自己发消息 `connect-im-self-chat` / 新建单聊 `connect-im-new-direct` / 新建群聊 `connect-im-new-group` / 同步 `connect-im-refresh` / 清除本地记录 `connect-im-clear-local`）以 snippet `headerActions` 传给 ConnectChatWindow，渲染在聊天窗口头栏右侧（头栏恒渲染：无会话时标题为 `connectIm.title`）；新建表单（`connect-im-new-form`）与清除确认（`connect-im-clear-confirm-panel`）改为右上角浮层卡片且**互斥打开**（打开一个即关闭另一个），表单内容 / testid 不变。**以上头栏动作、连接状态、新建表单与清除确认已在 §11.26 全部移除**，头栏右上角只保留群管理按钮与「+」（建群 / 拉人）。
- 无选中会话时空态引导 `connect-im-empty-chat`（新增文案 `connectIm.emptyChatHint`）。

**输入区复用 Composer（connect 模式，Composer.svelte + composer-connect.ts）**

- 新增可选 prop `connect?: ConnectComposerAdapter | null`（`conversationId` / `isCurrent` / `sendText` / `sendAttachment` / `onAsrUnavailable`）、`leadingTools?: Snippet`、`connectHostVoiceBusy?: boolean` 与 `onConnectVoiceInputBusyChange?: (busy: boolean) => void`；传入即进入 connect 模式，不碰对话会话 / 草稿 / presence / 共享草稿 / @ 提及 / 语音对话模式（各项 effects 与事件回调以 `connectMode` 短路；提示词沿用对话 composer 的输入组件，不另写一套 textarea）；connect 模式不渲染协作在线条（`!connectMode && !oneOnOneDm`）。
- 布局：**标准两态**（§11.31 修订：不再强制 connect 恒为两行，改为与数字员工对话同一套 `stacked = multiline || pendingUploads.length > 0` 与 `measureMultiline`——单行时左侧工具组与右侧按钮同行；内容换行后沉底（输入占满整宽，左侧工具组落左下、右侧按钮沉底两角）；connect 附件直发不攒待发送队列，pendingUploads 恒为空）：左侧「+」键 `composer-attach`（点击打开下拉菜单：选择本地文件 / emoji，见 §11.30；connect 模式发出即消息，不走对话附件上传管道；原表情按钮 `connect-im-emoji-button` 与自建面板已移除，统一走 Composer 的「+」菜单 emoji）；右侧按钮组按 **§11.32** 统一为数字员工对话的同一份标准渲染，最前为 connect 宿主经 `leadingTools` 传入的发语音键 `connect-im-voice-send-button`（Speech 幽灵描边圆，与语音对话入口同款；§11.33 从左侧移至右侧组最前）：填充圆形 AudioLines 语音键 `connect-im-voice-input-button` 点击录音 / 录音中原位变胶囊 `connect-im-voice-recording`，停止后经 `media.transcribeSpeech` 转写填入光标处，ASR 未配置 / 失败走 `adapter.onAsrUnavailable` → Connect toast；发送 `connect-im-send`（ArrowUp / 在途转圈）有内容才显示，testid 在 connect 下保留 `connect-im-*` 变体）。
- 发送：Enter 发送 / Shift+Enter 换行（空内容按 Enter 不产生空行）；取编辑器纯文本（`getText`），发出前清空、失败回填并 toast；附件（+ 键 / 粘贴 / 拖入）当前文本作 caption 调 `connectIm.sendAttachment`，成功后清空；超长粘贴不转 .md 附件（回退单文本节点）；emoji 经「+」菜单 emoji 行 / 完整选择器 → 组件导出方法 `insertText` 插入光标处；发语音录音（60s 自动停 / 10MiB / 过短丢弃 / 取消释放麦克风）保留在 ConnectChatWindow，走 `connectIm.sendVoice`。
- 发送竞态与语音互斥（复审修复，见 `composer-connect.ts` 纯函数与 `composer-connect.test.ts`）：适配器固定发起时的 `conversationId` 并带 `isCurrent()`，发送前校验目标仍是当前会话；文本发送与附件发送共用一个在途闸（`connectSending || connectAttaching`，附件在途按 Enter 不会把 caption 再发一遍）；多文件附件逐条发送、caption 只随第一条发出，途中切会话立即中止剩余文件并 toast；失败回填只在仍停留在发起会话时执行（切走后丢弃，不落进新会话输入框）。两路录音共用互斥：ConnectChatWindow 发语音录音 / 发送在途经 `connectHostVoiceBusy` 禁用 Composer 语音输入键（AudioLines）并阻断开始录音；Composer 语音输入（录音 / 转写）经 `onConnectVoiceInputBusyChange` 禁用发语音按钮并阻断开始录音。
- 对话 / 任务直注模式行为不变（`connect` 未传时全部走原分支）；`composer-inject.test.ts` 中 sharedDraft 隔离断言同步为 `injectMode || connectMode`。

**全局搜索增加真人对话（GlobalSearchDialog + search/connect-search.ts）**

- 新增分组「真人对话」：**成员** = 本地会话成员表匹配（含当前用户自己 `isSelf`，字段取 displayName，按 userId 去重 + 回填已有 1:1 会话 id）+ 服务端 `connectIm.searchUsers` 远程结果（`ConnectUserSearchController`：250ms 防抖，trim 后按 Unicode 码点 2–32 字符才发（emoji 计 1），代次丢弃旧响应，失败静默为空，合并后上限 6 条；远程命中已有 1:1 时经 `buildDirectConversationMap` 同样回填 `conversationId`）；**群聊名称** = `connectIm.conversations` 里 type=group 的标题匹配（上限 6 条）。
- 点击跳转：成员 → 自己走 `connectIm.openSelfConversation()`、已有 1:1 直接 `shell.openConnectIm(conversationId)`、否则 `connectIm.createDirect(userId)`（幂等）后 `shell.openConnectIm`；群聊 → `shell.openConnectIm(conversationId)`。查询 / 待搜索状态与原有消息搜索并行，任一 pending 时显示加载态（空结果时为整块加载占位，已有本地结果时在结果上方显示加载提示）。
- **消息内容**：已接入 Connect 服务端消息内容搜索（apps/connect 提交 `f6e6855`，契约见 `packages/shared/src/connect/openapi.yaml` 的 `searchImMessages` / `ImMessageSearchHit` / `ImMessageSearchResponse`）。
  - 链路：`packages/shared/src/connect/client.ts` 的 `searchImMessages` → chat-store（`ImMessageSearchHit` / `ImMessageSearchResult` 类型、`connect-api` 映射与 401 重试、IPC `platform:chat:searchImMessages` 校验 q trim 后 1–100 码点 / limit 1–50 / cursor 空串视同缺省）→ preload / shim / `platform-chat.ts`（可选能力）→ `connectIm.searchMessages`。
  - 全局搜索「真人对话」分组在成员 / 群聊之后追加消息命中（最多 20 条）：显示会话标题（`conversationTitle` 优先，空串回退本地会话标题）、会话类型徽标（单聊 / 群聊 / 官方账号 / 自我会话）、发送者、时间与高亮片段；`ConnectMessageSearchController` 250ms 防抖、trim 后按 Unicode 码点 1–100 字校验（`+` 前缀不改写）、代次丢弃旧响应；空查询立即清空。发起前先过 `connectMessageSearchGate(connectIm.status, connectIm.searchMessagesAvailable)`（封装在公共回调 `connectMessageSearchRequest`，组件与单测共用）：Connect 未就绪（`idle` / `loading` / `unauthenticated` / `error`）→ `skip`，静默返回空结果、不调用 `searchMessages`、不显示错误条（与成员远程搜索一致，未登录不误报「请重启」）；仅 `ready` 但旧 preload 缺 `searchImMessages` 能力 → `unavailable`（抛 `CHAT_NO_API`）提示重启应用。搜索 effect 同时依赖 `connectIm.status`：弹框已开且已有查询时状态变为 `ready` 会自动重跑当前查询（仍走防抖与代次丢弃）。超长 / 429 / 旧 preload 缺方法 / 通用失败在结果区显示可读错误条（`global-search-connect-error`），不静默吞掉；加载态纳入 `connectMessageSearchPending`。
  - 点击命中：`shell.openConnectIm()` + `connectIm.jumpToMessage(conversationId, messageId, seq)`：会话不在本地时先 `refreshConversation` + `loadLocal`；chat-store 新增 `loadMessagesAround` / `getMessagesAround`（IPC 要求 `seq` 正整数；按 `beforeSeq = seq + 1` 与 `afterSeq = seq` 各拉一页并入库，**直接合并本次前后两页**去重并按 `joinedSeq` 下界过滤作为返回窗口，不再反查本地；`hasMore` 按 before 页满页且仍存在可见更早消息计算）→ 替换消息列表并滚到目标消息居中，短暂高亮约 4s 淡出（`bg-accent/60 ring-1 ring-accent` 主题 token，亮暗主题可读）；目标已被撤回 / 删除 / 在入群前返回 `not-found`（toast 提示），被切换会话或新跳转取代返回 `stale` 不报错。
  - 跳转窗口为游离态（`connectIm.jumpWindowSeq`）：sync / 30s 轮询 / 实时提示 / flush 触发的重载不覆盖当前消息窗口与高亮（只更新预览 / 未读等状态）；消息列表下方提供「回到最新消息」按钮（`connect-im-return-latest`），点击清位并加载最新，滚底键纳入游离态（`connectChatBottomKey`，跳转窗口末条即最新消息时也能滚到底），加载中（`loadingMessages`）滚底 effect 直接跳过，等窗口到达后再按最终键与高亮决定；游离态下「加载更早消息」向前补页拼到窗口前（不调用 `loadCurrentMessages` 回最新；chat-store `loadOlderMessages` 显式 `beforeSeq` 返回更早一页而非本地最新页，`hasMore` 并入服务端分页信息并按 `joinedSeq` 可见下界复核，连续补页到可见历史开头前不会误判已到顶）；切换会话、继续发送、本人发起的群变更（`#afterConversationMutation`）、retry / recall、本人 `joinedSeq` 增大或退出群聊时清位恢复常规行为。游离态下新消息到达仍会由 `markSelectedRead` 按会话最新 `lastSeq` 标记已读；`jumpToMessage` 的非有限或非正 `seq` 直接返回 `not-found`，不进入游离态。
  - 服务端口径（不变）：`GET /api/v1/im/messages/search?q=<query>&limit=<1-50>&cursor=<opaque>`（Bearer；401 `UNAUTHORIZED` / 503 `IM_DISABLED` / 400 `INVALID_REQUEST` / 429 `IM_RATE_LIMITED`，`q` 1–100 字、`self` 仅本人可见、排除已撤回 / 已删除 / 审核不通过、不产生实时事件）；实现见 `internal/im/message_search.go`、迁移 `0020_im_message_search`。

**team-server 真人联系人复用调研**

- 直接复用：**发送组件**——团队端点真人 DM 与数字员工对话走同一 `features/chats/Composer.svelte`（ChatView / CardChat 同源）；本轮 Connect 输入区也改为复用同一个 Composer（connect 模式），不再另写 textarea。
- 无法直接复用的部分与原因：
  - 对话组件 / 消息列表（`ChatView.svelte` + `MessageList.svelte`）：绑定 `getChatSession()` / `chat` store 与 core 的 `MessageView` 模型（RunStatusLine / 权限卡 / messageVisibility / 协作草稿 / 附件 RPC 等）；Connect IM 的消息是本地加密 SQLite（@kepcup/chat-store 的 `MessageRecord`）经 `platform.chat.*` 独立同步，附件走 Connect 媒体变体管线，数据层与生命周期都不同，直接套用需重写数据适配层，本轮保留 `ConnectMessageItem` / `ConnectChatWindow` 消息流，仅复用其输入组件。
  - 联系人顶部「搜索好友」（ContactsSection.svelte 的 `friendsLane` snippet + `team/friends.svelte.ts`）：状态切片与动作绑定团队服务器 `team.friends.* / team.members.search / friend.*` 事件（经 `connections.get(source)`），Connect 侧对应 `/api/v1/im/friend-requests` + `searchImUsers` + 账号事件流，协议与来源模型不同，不能直接套用 `friendsLane` 的 `slice {friends, incoming, outgoing, blocked}` 状态模型；通讯录真人 tab 的「搜索 / 添加好友」与好友请求条目已在 §11.25 接入（列表顶部右侧圆形「+」打开搜索注册用户对话框 + 结果行加好友 + 请求条目 同意 / 拒绝），客户端 / chat-store / IPC 链路同步补齐。

**测试**：connect-im-ui.test.ts（列表栏已移除的静态守卫；Composer connect 模式接线 / 标准两态布局（单行↔沉底按内容切换、两侧按钮不重复）/ 右侧语音输入 + 发送 / 左侧「+」菜单 + 右侧组最前 leadingTools（发语音，Speech 图标）；新 testid 清单；加成员对话框遮罩与关闭按钮按标签名边界定位）、connect-im-format.svelte.test.ts（自我会话标题 = 自己用户名 / 账号名回落 / 无名字才回落「我自己」）、sidebar-connect.svelte.test.ts（自我会话标题；成员表缺名回落账号名；对端 / 群 / 自我头像回填与自我头像回退：成员表本人头像优先、缺失回退账号头像、都没有为 null）、connect-sidebar-wiring.test.ts（桌面端始终显示、无 connectEntryVisible、自我会话显示用户名与头像（无头像 icon 占位）且不显示类型徽标）、connect-search.svelte.test.ts（成员 / 群聊本地匹配、自己命中、合并去重封顶、远程命中回填 1:1 conversationId、远程搜索防抖 / 短查询与超 32 码点清空 / emoji 按码点计 / 乱序丢弃 / 失败空结果；`ConnectMessageSearchController` 消息内容防抖 / 1 码点即可发 / `+` 前缀保留 / 超 100 码点 too-long / 慢响应丢弃 / 429 与能力缺失归类；`connectMessageSearchGate` 四态 skip / ready 缺能力 unavailable / ready 有能力 search，及经公共回调 `connectMessageSearchRequest` 门控下未就绪静默为空不调 search、状态变为 ready 后再次调用正常搜索；错误码提取与命中标题回归）、global-search-connect-wiring.test.ts（全局搜索真人成员 / 群聊 / 消息检索接线、消息搜索经 `connectMessageSearchRequest` 门控回调与状态依赖的门控断言、错误条、加载态与跳转）、connect-im-scroll.test.ts（滚底键含游离态，末条不变时「回到最新」换键）、connect-im.svelte.test.ts（`searchMessages` 参数与错误映射、`jumpToMessage` 窗口加载 / 会话不在本地先拉详情 / 高亮 4s 淡出 / not-found / 非有限及非正 seq 不置游离位 / 并发跳转 stale、游离态向前补页（mock 按真实 IPC 契约返回前一页与 `hasMore`，连续两页保持可补页）、旧 preload 能力缺失）、platform-chat.test.ts（新增可选方法 `searchImMessages` / `getMessagesAround` 不进入 required）、chat-store `ipc.test.ts` / `joined-seq.test.ts`（消息搜索 IPC 校验与 `getMessagesAround` 窗口；`loadMessagesAround` 入群下界；`loadOlderMessages` 显式 `beforeSeq` 返回更早一页并沿用服务端 `hasMore`（连续补页 / 到顶 / 入群下界收口）；`seq` 类型守卫与 upsert 预览指针重算）、`packages/shared` connect-contract.test.ts（`searchImMessages` 请求 URL 与鉴权）、composer-connect.test.ts（Connect 发送闸 / 失败回填不串会话 / 多文件 caption 与切会话中止 / 两路录音互斥）、composer-inject.test.ts（sharedDraft 隔离断言同步 `injectMode || connectMode`）；`connect-account/feature-flag.test.ts` 随 feature-flag 删除。

**未做 / 待后续**：通讯录真人联系人 tab 的「搜索 / 添加好友」、好友请求列表与角标已由 §11.25 接入；e2e / 真机视觉未在本轮运行。

### 11.25 桌面端好友请求接入与未看角标（2026-12-30，宿主仓）

**范围**：桌面端接入 §11.23 好友请求能力——通讯录「真人联系人」tab 顶部右侧「+」搜索注册用户 / 添加好友与好友请求条目（收到的同意 / 拒绝、已发出的等待同意），左栏左下角头像按钮与「通讯录」条目的未看数量角标；不改 Connect 服务端。

**客户端链路**

- packages/shared/src/connect/client.ts：新增 `listImFriendRequests` / `createImFriendRequest` / `acceptImFriendRequest` / `rejectImFriendRequest`（Bearer；create 同时覆盖 201 新建 / 200 幂等 / 200 互发自动同意，调用方以返回 `request.status === 'accepted'` 判定自动同意）。
- packages/chat-store：types.ts 新增 `ImFriendRequestUser` / `ImFriendRequest` / `ImFriendRequestListResult` / `CreateImFriendRequestInput`，`ImContactListResult` 同步必填 `pendingRequestCount`，ChatApi 增可选四个好友请求方法；connect-api.ts（ConnectImClientLike / createChatApiFromConnectClient / withRetryOnUnauthorized）与 ipc.ts 新增 `platform:chat:listImFriendRequests` / `createImFriendRequest`（message 按码点校验 ≤200）/ `acceptImFriendRequest` / `rejectImFriendRequest`，`listImContacts` 透传 `pendingRequestCount`；preload / shim.d.ts / platform-chat.ts 同步（可选能力探测，旧 preload 不影响既有链路）。
- connect-im.svelte.ts：同步成功后自增 `syncRevision`（供好友请求状态在 Centrifugo 同步提示 → `triggerSync` 后刷新）。

**状态与 UI**

- connect-friend-requests.svelte.ts（ConnectFriendRequestsState）：拉取 / 静默刷新（请求序号丢弃过期响应；`refresh()` 同一时刻只保留一个在途请求，并发调用复用同一 promise，写操作成功使在途 load / refresh 作废）、`sendRequest` / `acceptRequest` / `rejectRequest`（按请求 id / 目标 userId 防重复在途）、错误码中文映射（ALREADY_CONTACTS / CONTACT_BLOCKED / TARGET_RESTRICTED / IM_BANNED / IM_MUTED / NOT_FRIEND_REQUEST_ADDRESSEE / FRIEND_REQUEST_NOT_FOUND / FRIEND_REQUEST_ALREADY_HANDLED 等；`CONTACT_BLOCKED` 按动作区分：发送用 `contacts.errRequestBlocked`，同意用 `contacts.errAcceptBlocked`）；未看角标 = `received` 中 id 不在本地已看集合（localStorage `kepcup.connect.friendRequests.seen.v1`；服务端暂无已读端点）；`markSeen()` 记录当前收到请求并与既有已看记录合并（列表瞬间为空不清空历史；最新 id 排尾，超过 200 条保留最新一批）并隐藏角标，列表未加载时挂起、加载后补记；重启后已看过的不再亮起，新请求 id 重新亮起并只计未看数量；`listsRevision` 在收到的 / 已发出的请求 id 集合变化（初次加载只记基线）时自增。
- ConnectFriendsSection.svelte（真人联系人列表顶部）：列表顶部右侧为圆形 icon-only 「+」按钮（`connect-friends-search-open`，`rounded-full` + `Plus`，aria-label / title 为「添加好友」），点击打开搜索注册用户对话框（`connect-friends-search-dialog`）；交互逻辑在 `connect-friends.svelte.ts` 的 `ConnectFriendsController`（`searchOpen` / `searchDialogOpen`、`openSearch` / `closeSearch`，排除自己 / 已是联系人、发送 / 同意 / 拒绝流程与 toast），组件只做呈现与连线；搜索输入框抢占提示「输入用户名或手机号搜索注册用户」（`contacts.friendSearchPlaceholder`），防抖（UserSearchController，≥2 字符）并排除自己与已是联系人者，结果行右侧「加好友」按钮（已发送置灰）点击弹出好友申请对话框（`connect-friend-request-dialog`，可选验证消息 ≤200 字按码点校验）；发送成功关闭搜索对话框并清空查询，返回 accepted 时按互发自动同意处理并刷新通讯录；搜索对话框与好友申请对话框同一时刻只开一个（申请对话框打开时搜索让位，取消 / Esc 后回到搜索结果，避免嵌套 modal 焦点 / Esc 冲突）；好友请求条目位于真人联系人列表顶部——收到的显示昵称 / 验证消息 / 时间 + 同意 / 拒绝（在途禁用），已发出的显示「已向 {name} 发送好友请求」+ 等待同意（服务端无取消端点，不提供撤回）；首次加载有轻量加载占位（`connect-friends-loading`）；同意 / 拒绝成功后原地移除并静默重拉，同意后刷新通讯录。通讯录列表接口单独失败 / 未登录时好友请求区仍渲染（通讯录区只显示自身的加载 / 错误态）。
- 同步后联系人自动刷新：`refreshFriendRequestsAndContacts()` —— 同步事件刷新好友请求后，若 `listsRevision` 变化（例如对方同意了我的请求 → 已发出条目消失，或我在其它终端同意了 → 收到条目消失）且通讯录已就绪，就静默重拉通讯录，新联系人立即出现，无需切走 tab 再切回（沿用通讯录自身的请求序号 / 写操作失效保护）。
- 角标：左栏左下角头像按钮右上角（`user-menu-friend-request-badge`）、设置页左栏「通讯录」导航条目（`settings-nav-contacts-friend-badge`，展开 / 图标模式）、用户菜单「通讯录」项（`menu-contacts-friend-badge`）与窄屏底部「通讯录」tab（`narrow-tab-friend-request-badge`）显示同一份未看数量（>99 收敛为 `99+`）；点击头像按钮、设置页左栏「通讯录」导航条目（`selectSettingsSection('contacts')`，已停留在通讯录分区时再点也会隐藏）、用户菜单「通讯录」项、窄屏通讯录 tab 或进入 contacts 分区（`ContactsSection` 挂载）时 `markSeen()` 隐藏；AppSidebar / NarrowTabBar / ContactsSection 在 Connect 就绪与每次 `syncRevision` 变化后刷新（并发 refresh 由状态层合并为一次请求）。

**顺带清理（0ef02c0e 复审 5 条建议）**

- e2e narrow-layout 注释改为「顶部卡片发送消息图标」；ProjectSettingsPlugins `openStore()` 加 `if (readOnly) return;` 防御，注释改为只读提示与读取错误并存显示；contacts-ui 断言 `{#if !readOnly}` 出现 2 处；bot-group-leader 运行时用例补 `botId: null` 分支。

**测试**：packages/shared/test/unit/connect-contract.test.ts（4 个好友请求端点路径 / 编码 / Bearer / body）；packages/chat-store/test/ipc.test.ts（4 个 IPC 通道、超长 message 校验、`listImContacts` 的 `pendingRequestCount`）；apps/desktop connect-friend-requests.svelte.test.ts（加载规范化 / 状态机 / 乱序丢弃 / 发送 trim 与自动同意 / 错误映射（含同意场景 `CONTACT_BLOCKED` 文案）/ 同意拒绝在途防重 / 角标持久化与 `markSeen` 挂起与合并保留最新 / 损坏 localStorage 回退 / 并发 refresh 合并 / `listsRevision` 与 `refreshFriendRequestsAndContacts` 自动静默刷新通讯录 / 发送防重）；connect-friends.svelte.test.ts（`ConnectFriendsController`：搜索排除自己与联系人、已发出置灰、验证消息码点校验、发送成功 / 互发自动同意 / 失败 toast、同意 / 拒绝成功与失败 toast 及通讯录静默刷新、搜索对话框与好友申请对话框互斥切换与关闭清理）；contacts-ui.test.ts（搜索 / 请求条目 / 角标 / 同步联动 / 加载占位 / 设置左栏通讯录条目 markSeen / 双语文案静态守卫）；bot-group-leader.svelte.test.ts（`botId: null` 用例）。

**未做 / 说明**：好友请求的「已发出」条目仅展示（服务端无取消端点）；未看角标为本机本地状态（服务端无已读端点，不跨终端同步已读）；e2e / 真机视觉未运行。

---

### 11.26 真人对话组件调整、建群 / 拉人入口与入群历史过滤（2026-12-30，宿主仓）

**范围**：桌面端 Connect 真人 IM 界面收口——移除聊天头栏右上角的旧动作与连接状态、移除输入区上方分割线、消息容器 / 气泡与数字员工对话对齐；1:1 与群聊右上角新增「+」：1:1 选择真人就地创建新群（原 1:1 保留、新群从头开始），群聊选择真人拉入当前群；新成员仅能看到入群之后的新消息（按成员 `joinedSeq` 过滤本地缓存历史）；顺带修复录音互斥的异步启动窗口与 0696d816 复审的 3 条小项。不改 Connect 服务端实现（`joinedSeq` 为服务端后续契约字段，客户端已按可选字段对接）。

**1. 头栏动作与分割线移除（ConnectImView / ConnectChatWindow）**

- 移除头栏右侧的「连接状态」（`connect-im-realtime-status`）、「给自己发消息」（`connect-im-self-chat`）、「新建单聊 / 新建群聊」（`connect-im-new-direct` / `connect-im-new-group`）、「同步 / 重试」（`connect-im-refresh`）、「清除本地记录」（`connect-im-clear-local`）按钮；`headerActions` snippet、新建表单（`connect-im-new-form` 及 `NewConversationForm` / `connect-im-new-form.svelte.ts`）、清除确认浮层（`connect-im-clear-confirm-panel`）、手动 UUID 名片预览（`UserProfileLookup`）、`connectIm.getUserProfile` / `userProfileAvailable` / `connectIm.clearLocalData` 等仅服务这些入口的状态与 i18n 文案一并删除（`connectIm.createGroup` / `createDirect` 等仓储能力保留，供本页「+」/ 通讯录 / 全局搜索调用）。
- ConnectImView 仅保留状态分支（加载 / 未登录 / 错误重试）与 `ConnectChatWindow`；头栏保留会话标题、群成员数、解散提示、群管理按钮（`connect-im-group-manage-button`）与「+」（`connect-im-add-members-button`）。
- 输入区（`footer`）移除顶部 `border-t` 分割线，横向内缩改 `px-4` 与消息列对齐（`pt-2 pb-3`）。

**2. 消息容器与气泡对齐数字员工对话（ConnectChatWindow / ConnectMessageItem）**

- 消息列表滚动容器与 `MessageList.svelte` 同构：`scrollbar-gutter: stable; overflow-anchor: none; padding-inline-end: calc(1rem - var(--chat-scrollbar-width))`，内层内容列 `chat-column-width mx-auto flex w-full min-w-0 flex-col`（最大宽度 `--chat-column-max-width` = 48rem + 200px）。
- 消息气泡列：`chat-flow-width`（`min(78%, 37.44rem)`），手机形态（`narrowLayout.narrow || NATIVE_SHELL`）改 `max-w-[calc(100%-48px)]`；气泡容器复用 `$lib/uiConfig` 的 `uiConfig.messageBubble` + `messageBubbleStyle(metrics, merge, align)`（常规圆角由行高与内边距推导、连排收 6px 角；padding 8×12、字号 14px、行高 21px；媒体消息沿用 6px 内边距）。
- 配色与数字员工一致：自己的气泡 `bg-primary text-primary-foreground`（右对齐），对方气泡 `bg-muted text-foreground`（左对齐），移除旧 `rounded-2xl border ...`；自己/对方文本消息相邻且同发送者时按 `chainKeys` 连排（仅 text）。群聊 / 官方会话保留对方 28px 首字母头像（单聊不显示头像），发送者名 `mb-0.5 text-[11px]`；系统消息改为 `chat-flow-width rounded-full bg-muted` 与数字员工系统提示一致。
- 系统消息、时间 / 重试 / 撤回 / 已读等原有特性保持不变。

**3. 右上角「+」：1:1 建群与群聊拉人（ConnectChatWindow / ConnectAddMembersDialog / connect-im-users.ts）**

- 显示条件（`addMembersModeFor`）：1:1 active 且能解析到对端 → `create-group`；群聊 active、当前用户是群主 / 管理员且群管理能力可用 → `add-members`；自我会话 / 官方会话 / 已解散 / 普通群成员不显示。候选排除（`addMembersExcludeIds`）= 自己 + 当前会话 active 成员（含 1:1 对端）；被移出 / 退群成员不排除，可从「+」重新邀请（服务端重新加入时重新记录 `joined_seq` 并再次隔离入群前历史）。
- 弹窗 `ConnectAddMembersDialog.svelte`：复用 `ConnectUserSearch`（**至少再选 1 人，可多选**，弹窗内提示 `connectIm.memberPickHint`；1:1 建群同样可多选，不限于 3 人群），支持已选标签移除、取消、确认（确认在途禁用防重）；接入统一 Esc 仲裁（`registerConnectOverlayEscape`，提交在途不关闭）与遮罩按钮关闭（`connect-im-add-members-backdrop`）。
- 1:1 建群：`connectIm.createGroup(defaultGroupTitle([对端名, ...所选真人名]), [对端 userId, ...所选 userId])` → 服务端 `POST /api/v1/im/conversations`（`type=group`，创建者由服务端作为 owner 加入）；默认群名用「、」连接并截断 64 码点（空回落「群聊」）。**原 1:1 会话不删除、不迁移**，新群新 conversationId 无历史消息（仅有服务端 `group_created` 系统消息），创建后 `createGroup` 选中并进入新群，左栏混排自动出现新群条目。
- 群聊拉人：`connectIm.addGroupMembers(conversationId, userIds)` → `POST /api/v1/im/conversations/{id}/members`，成功后静默刷新成员并继续同步。

**4. 新成员只看入群后消息（joinedSeq）**

- 服务端契约（按用户指定字段名先接）：`ImConversationMember.joinedSeq`（成员入群时的会话 seq 水位；缺省 / 未下发时按 null 不过滤）。
- chat-store：`ServerConversationMember.joinedSeq?` / `MemberRecord.joinedSeq?`；`normalizeConversation` 透传；本地 `members` 表迁移 v3 新增 `joined_seq` 列并落库（`CHAT_SCHEMA_VERSION = 3`）；成员快照未下发 `joinedSeq` 时保留上次已知水位。读取路径按当前账号在该会话的 `joined_seq` 加下界兜底：`listMessages` 的 latest / `beforeSeq` / `afterSeq` 三种分页均只返回 `seq > joinedSeq` 的消息（`hasMore` 按可见范围）；`loadOlderMessages` 默认 `beforeSeq` 取可见最小 seq；本地待发（`seq=null`）不受影响。新增 `pruneMessagesUpToSeq(conversationId, maxSeq)`（IPC `platform:chat:pruneMessages`）删除 `seq <= maxSeq` 的旧缓存消息并清理不再被 messages / outbox 引用的附件（含本机文件与变体，与 `clearConversation` 同口径）；下界夹到本人 `joinedSeq`（不删可见消息），裁剪后按剩余可见消息重算会话 `last_message_id` / `last_message_at`（无可见消息置空）；写路径（`applyServerMessage` / 分页拉取 / `rebuildCache`）兜底丢弃 `seq <= joinedSeq` 的服务端消息（本地待发 `seq = null` 保留）。
- 桌面端 `connect-im-format.ts`：`selfJoinedSeq(members, selfUserId)` / `visibleMessagesForMember(messages, joinedSeq)`（`seq <= joinedSeq` 丢弃、`seq === null` 本地待发保留）/ `increasedSelfJoinedSeq` / `memberSetChanged`；`connectIm.loadCurrentMessages` 按当前用户成员 `joinedSeq` 过滤本地缓存历史，`messagesHasMore` 仅在最早可见 `seq > joinedSeq + 1` 时为 true；默认 `limit` 取 `max(60, 当前已加载条数)`（上限 200），重载不丢弃已加载的更早页；请求序号 `#messagesLoadSeq` 只允许最新一次写回（旧响应 / 切换会话 / 重载更早页不互相覆盖）。
- 本人 `joinedSeq` 增大清理：`loadLocal` 与 `refreshConversationDetail` 检测到本人 `joinedSeq` 较上次增大（含未知 → >0）时调用 `chat.pruneMessages({ conversationId, maxSeq })` 裁剪本地旧缓存（旧 preload 缺方法时跳过，store 读取下界仍兜底），并重载选中会话消息（保留已加载条数）；`loadLocal` 同时按加入后成员下界重取预览 / 过滤旧预览；系统消息增量扫描（`#lastScannedSeq` 路径）同样走受下界约束的 `getMessages`。`refreshConversationDetail` 仅在成员集合（userId + status）或本人 `joinedSeq` 变化时重载当前消息，否则不改动已加载历史（避免打开群管理面板 / 首次刷新晚到导致回退最新 60 条）。
- 明细：`loadLocal` 对首次无成员记录但已有 `joinedSeq > 0` 的会话也会触发一次幂等裁剪；新成员本地不回填入群前缓存，群成员变化后的历史对未入群者不可见。

**5. 复审小项（0696d816 / 65c7404d）**

- I1 录音互斥异步启动窗口：Composer 新增 `voiceStarting`（`startRecording` 在 `await acquireRecording` 前置位、finally 复位，`onConnectVoiceInputBusyChange` 上报含 `voiceStarting`，语音输入键（AudioLines）禁用 / `canStartVoiceInput` 计入 `starting`）；ConnectChatWindow 新增 `voiceStarting`（`startVoiceMessage` 在 `await ensureAccess / open / startVoiceRecording` 前置位、finally 复位，并检查会话切换，`connectHostVoiceBusy` 含 `voiceStarting`、发语音禁用 / `canStartVoiceMessage` 计入 `starting`）。`composer-connect.ts` 的 `canStartVoiceInput` / `connectVoiceInputDisabled` / `canStartVoiceMessage` / `connectVoiceMessageButtonDisabled` 支持 `starting`。
- S1：`GlobalSearchDialog.svelte` 注释改为 `searchImMessages` 已实现、桌面端待接入。
- S2：`connect-search.ts` 控制器复用 `connectSearchQueryLength`（码点计数口径唯一）。
- S4：`Composer.sendConnectFiles` 多文件批次切会话中止且 `sent > 0` 时，仅当编辑器文本仍等于发出时 caption 快照才清空，避免残留 caption 被误发到切换后的会话。

**6. 复审整改（f9265039 / 74ab3bff / cd1cfbf5 / a5b48adb 复审，2026-12-30）**

- I-1 / I-2 见上文第 4 点：chat-store 读取下界 + `pruneMessagesUpToSeq` / IPC；桌面端 `loadLocal` / `refreshConversationDetail` 检测 `joinedSeq` 增大触发裁剪与重载；`refreshConversationDetail` 仅在成员集合或本人 `joinedSeq` 变化时重载，且默认加载条数保留已加载更早页。
- S-1：1:1 建群对话框与本节统一为「至少再选 1 人，可多选」（仍允许多选创建 4+ 人群，非严格 3 人）。
- S-2：`ConnectAddMembersDialog` 接入 `registerConnectOverlayEscape`（Esc 关闭，提交在途不关闭）与遮罩按钮（`connect-im-add-members-backdrop`）。
- S-4：`ConnectChatWindow.chainKey` 对已撤回消息返回 null（与 `MessageList` 一致）；`ConnectMessageItem` 自己气泡上的已撤回 / 未知类型 / 附件失败提示改用 `text-primary-foreground/70`（亮暗主题对比度协调）。
- S-6：`addMembersExcludeIds` 只排除 active 成员，被移出 / 退群成员可从「+」重新邀请。
- S-5（测试卫生）：删除 `connect-im.svelte.test.ts` 中已无用的 `getImUserProfile` mock。
- 文档：服务端 §11.26 改号为 §11.27，原 §11.27 资料刷新顺延为 §11.28。

**测试**：connect-im-ui.test.ts（头栏动作 / 连接状态 / 新建表单 / 清除确认已移除与上下分割线移除；消息容器 / 气泡对齐 uiConfig / chat-flow-width / chat-column-width；已撤回不连排与气泡内对比色；「+」按钮与 AddMembersDialog 接线、Esc / 遮罩 / 提示文案；i18n key 存在性）、connect-im-users.test.ts（`addMembersModeFor` 1:1 / 群主管理员 / 普通成员 / 自我 / 官方 / 已解散与 `addMembersExcludeIds` 只排除 active 成员）、connect-im-format.svelte.test.ts（`selfJoinedSeq` / `visibleMessagesForMember` / `increasedSelfJoinedSeq` / `memberSetChanged` / `defaultGroupTitle`）、connect-im.svelte.test.ts（`createGroup` 建群参数与选中断言 / 原 1:1 保留 / 新群空历史；`loadCurrentMessages` 按 `joinedSeq` 过滤与 `messagesHasMore`；`refreshConversationDetail` 未变不重载 / 成员变化按已加载条数重载 / 本人 `joinedSeq` 增大裁剪并重载；`loadLocal` 增大裁剪 / 重取预览 / 重载选中会话且不重复裁剪；`loadCurrentMessages` 并发只写回最新；`applyAccountProfile` 等）、connect-im-user-search.svelte.test.ts（只保留 UserSearchController）、connect-im-escape.svelte.test.ts（灯箱 / 群管理面板 / 通用覆盖层 Esc）、composer-connect.test.ts（`starting` 异步启动窗口互斥）、platform-chat.test.ts（`pruneMessages` 可选方法）；chat-store `crypto-db.test.ts` 迁移版本 3、`joined-seq.test.ts`（成员水位保留 / `listMessages` 三分页下界 / `pruneMessagesUpToSeq` 删消息与孤儿附件 / `loadOlderMessages` 不返回入群前消息）、`ipc.test.ts`（`platform:chat:pruneMessages` 往返与参数校验、`getMessages` 下界）。i18n 新增 `connectIm.addMembers` / `connectIm.memberPickHint` / `selectGroupMembersTitle` / `addMembersTitle`，移除 `clearLocal*` / `newDirect` / `newGroup` / `targetUserId*` / `groupMembers*` / `manualUserIdToggle` / `userProfileLoading` / `realtimeConnected` / `realtimePolling` / `inputUserId`，更新 `emptyChatHint`。

**未做 / 说明**：`joinedSeq` 依赖 Connect 服务端实现与契约同步，服务端未下发前客户端按 null 不过滤；e2e / 真机视觉未运行。

### 11.27 群聊建群 / 拉人与新成员历史隔离（joined_seq，2026-12-30，服务端）

**用户流程与能力**：真人在 1:1 对话右上角 + 选择真人确认后，建 3 人新群（原 1:1 会话保留，新群 `lastSeq` 从 `group_created` 系统消息起，左栏以群聊条目出现）；群聊详情右上角 + 继续拉人。新拉入的真人只能看到入群之后的新消息，入群前历史不可见；被移出 / 退出后重新加入再次隔离。

**接口契约**（权威源 `packages/shared/src/connect/openapi.yaml`；Connect 仓 `api/openapi.yaml` / `internal/httpapi/openapi.gen.go`、Web `schema.d.ts`、本仓 `packages/shared/src/connect/generated/openapi.ts` 已同步）
- `POST /api/v1/im/conversations`：`type=group` 时必填 `title`，`memberUserIds[]` 可一次指定多位初始成员（例如原 1:1 对端 + 新选真人；创建者自动为 owner，成员上限 `im.quota.max_group_members` 默认 200）。初始成员（含创建者）`joinedSeq=0`，可见建群起全部消息；写 `group_created` 系统消息并向全部初始成员发布 Centrifugo 同步提示。
- `POST /api/v1/im/conversations/{conversationId}/members`：体 `{userIds[]}`（去重；已 active 成员忽略）。仅群 owner / admin（否则 403 `NOT_GROUP_ADMIN`），调用者禁言 / 封禁 403 `IM_MUTED` / `IM_BANNED`；会话非 active 409 `CONVERSATION_DISSOLVED`；超成员上限 409 `CONVERSATION_FULL`；目标不存在 / 非 active 404 `USER_NOT_FOUND`，目标被封禁 403 `TARGET_RESTRICTED`。成功写 `member_joined` 系统消息（payload `userIds` / `byUserId`），把新成员 / 重新加入成员的 `joined_seq` 设为加入前会话 `lastSeq`（`member_joined` 的 seq = `joined_seq + 1`，对入群者可见）、`last_read_seq` 置为入群后 `lastSeq`（不形成未读）；向 active 成员扇出 `message.created` 与 `conversation.member_changed`（`change=joined`，每个入群者一条，payload `{conversationId, userId, change, conversation}`）事件，并在事务提交后向全部 active 成员发布 Centrifugo 同步提示。拉黑校验仍仅作用于 1:1 建会话 / 发消息 / 传附件（群拉人不因拉黑拒绝，沿用既有语义）。
- 响应字段：`ImConversation.joinedSeq`（当前用户在该会话的入群起始 seq；可选字段，服务端始终返回）与 `ImConversationMember.joinedSeq`（每名成员）。新成员 / 重新加入成员在 `conversation.member_changed`（`change=joined`）与同步提示后应重拉会话详情或 `/im/sync`；本人重新加入时客户端应按返回的 `joinedSeq` 清理本地该会话 `seq <= joinedSeq` 的旧缓存消息。

**数据模型与迁移**：迁移 `0021_im_group_joined_seq` 给 `im_conversation_members` 增加 `joined_seq bigint NOT NULL DEFAULT 0 CHECK (joined_seq >= 0)`；既有成员回填 0（不截断历史）。新建群初始成员 / direct / official / self 均为 0；移除 / 退出保留原值，重新加入时覆盖为新的加入前 `lastSeq`。

**过滤语义（全部读取路径仅可见 `seq > joined_seq`，老成员 joined_seq=0 行为不变）**：
- `GET /api/v1/im/conversations/{conversationId}/messages`：latest / `beforeSeq` / `afterSeq` 三种分页均加 `seq > joined_seq` 下界；`beforeSeq` / `afterSeq` 传更小值不能突破下界，`hasMore` 按可见范围计算。
- `GET /api/v1/im/messages/search`：`SearchImMessages` 增加 `m.seq > cm.joined_seq`，入群前历史不命中。
- `GET /api/v1/im/sync`：`listImUserEventsAfter` 对 `message.created` / `message.recalled` 事件按当前成员 `joined_seq` 过滤（`msg.seq <= joined_seq` 不下发）；新成员不会收到入群前消息事件，被移出后重新加入的成员也不会经事件流回放过往历史消息事件。
- `GET /api/v1/im/conversations` / `GET /api/v1/im/conversations/{conversationId}`：`lastMessage` 只取 `seq > joined_seq` 的最新可见消息（无则 `null`）；`unreadCount = max(0, lastSeq - max(lastReadSeq, joinedSeq))`；`joinedSeq` 随会话返回。入群时 `last_read_seq` 已置为入群后 `lastSeq`，新成员初始未读为 0。
- 按 messageId 直接访问：`recallMessage`（seq <= joined_seq → 404 `NOT_FOUND` message not found）、`createReport`（同上 404 `NOT_FOUND`）、`sendMessage` 的 `replyToId`（不可见 → 400 `INVALID_REQUEST`）、`downloadImAttachment`（绑定消息 seq <= joined_seq → 404 `ATTACHMENT_NOT_FOUND`；上传者本人重新加入后同样拒绝）。`markConversationRead` 的 `seq` 以 `joined_seq` 为下界对齐，未读不含入群前消息。管理端 `/api/v1/admin/im/*` 不受 joined_seq 过滤（运维可见全量）。

**测试与验证**：`internal/migrations/migrate_test.go`（21 个迁移、0021 列 / 默认值 / CHECK / down / 往返）；`internal/httpapi/im_group_joined_seq_integration_test.go`（真实 PostgreSQL：3 人建群初始 joinedSeq=0；拉人后新成员三种分页 / 搜索 / sync / lastMessage / unread / 撤回 / 举报 / 回复 / 附件 / 已读全部隔离且老成员不受影响；移除后重新加入重新记录 joined_seq 再次隔离，含上传者旧附件拒绝与事件流不回放）。桌面端需按上文对接：`conversation.member_changed(change=joined)` 时本人重拉会话并清除 `seq <= joinedSeq` 本地缓存。

---

### 11.28 账号资料更新后桌面端即时刷新（2026-12-30，宿主仓）

**问题**：设置 → KepCup Connect → 账户 修改昵称 / 头像（`PATCH /api/v1/me`、`POST /api/v1/me/avatar`）只更新了设置面板本地状态；`connectIm.account` 仅在 `init()` 读取一次 `/me`，本地 SQLite `members` 表里的本人 `display_name` / `avatar_url` 快照、通讯录「自己」条目都不会随之刷新，导致应用左栏自我会话条目、对话标题 / 群成员列表里的自己仍显示旧昵称与旧头像（重启后旧成员快照仍会覆盖新资料）。

**修复链路（桌面端，不改服务端）**

- `packages/chat-store`：新增 `ChatStore.updateSelfProfile({ displayName?, avatarUrl? })`（仅 `update members set display_name/avatar_url where user_id = 当前账号`，不动角色 / 状态 / 入群水位 / 已读等字段；空 displayName 拒绝、avatarUrl 支持 null 清空）；IPC 通道 `platform:chat:updateSelfProfile`（参数校验 + 返回 `{ updated }`）；`platform-chat.ts` / `preload/index.ts` / `shim.d.ts` 暴露为可选方法（旧 preload 缺失时跳过本地回写，内存态仍刷新）。
- `connect-im.svelte.ts`：新增 `profileRevision` 与 `applyAccountProfile(user)` —— 更新 `account`（左栏自我会话条目标题 / 头像、对话标题、全局搜索立即刷新）；昵称 / 头像变化时自增 `profileRevision`，同步改写 `membersByConversation` 中本人成员快照（群成员列表 / 标题同步刷新），并异步回写本地 SQLite；不同账号的过期结果忽略，仅改 bio 不触发重刷。`init()` 在 `open` 之后、`loadLocal` 之前用 `/me` 最新资料调用 `updateSelfProfile` 校准本地成员表，`loadLocal` 从本地库读成员时本人字段以 `account` 覆盖（服务端详情刷新成功则信任服务端），保证重启 / 换终端后不再被旧快照覆盖。
- `ConnectAccountPanel.svelte`：`updateProfile` / `uploadAvatar` 成功后调用 `connectIm.applyAccountProfile(user)`；打开面板 `status()` 成功后也应用最新资料（另一终端改过资料时打开设置即可同步）。
- `ConnectAccountPanel.svelte` 头像区：有 `avatarUrl` 显示图片（加载失败 `onerror` 回退占位），无头像显示 `User` icon 占位（不再用首字母）；移除右侧「更换头像」按钮，改为悬停 / 键盘聚焦（`group-hover` / `group-focus-within` / `focus-visible`，无 hover 的触屏环境 `[@media(hover:none)]` 始终显示）时在头像上叠加编辑 icon 按钮（`Pencil`，上传中变 `LoaderCircle` 并禁用），点击走隐藏 `<input type="file">` → `AvatarCropper` → `api.uploadAvatar`，成功后 `applyAccountProfile` 即时刷新。已移除头像上方的「已登录账号」标题与右侧的「支持 PNG / JPEG，裁成正方形后上传」提示文案，对应 i18n key `settings.profileConnectAccountTitle` / `settings.profileConnectAvatarHint` 一并从 zh-CN / en-US 删除。
- `ContactsSection.svelte`：监听 `connectIm.profileRevision`，通讯录已就绪时静默 `connectContacts.load({ silent: true })`，真人联系人列表 / 详情里的「自己」条目的昵称与头像即时更新。

**测试**：`apps/desktop/src/main/chat-self-profile.test.ts`（IPC + 本地库：只更新当前账号成员、跨会话、清空头像、参数校验、未开库 CHAT_NOT_OPEN）；`connect-im.svelte.test.ts`（`applyAccountProfile` 更新账号 / 成员快照 / 左栏自我条目并通过 IPC 回写；`init` 用 `/me` 校准旧成员快照；不同账号忽略、只改 bio 不重刷）；`platform-chat.test.ts` 可选方法列表；`connect-account-panel.test.ts` / `contacts-ui.test.ts` 静态守卫。

**未验证 / 说明**：Connect 服务端未新增资料变更实时事件，其它终端在线时不会主动收到推送，需重启或打开设置面板 / 重新加载会话详情后刷新；e2e 与真机视觉未运行。

---

### 11.29 通讯录各分组启动预载与 tab 计数（2026-12-30，宿主仓）

**问题**：设置 → 通讯录顶部 tab 栏的「真人联系人」计数来自 `connectContacts.contacts.length`，而通讯录只在选中「真人联系人」tab 后才拉取（好友请求也只由左栏在 Connect 就绪后刷新）；首次进入通讯录时列表为空 → 计数显示 0，点一次该 tab 才变成正确值。员工 / 项目组名册在 `contacts.refresh()` 返回前同样是空数组，会先显示 0。

**修复（不改服务端契约）**

- **启动预载（真人联系人 / 好友请求）**：新增 `features/contacts/contacts-preload.ts` 的 `preloadContactGroups()`，并行触发 `connectContacts.refresh()` 与 `connectFriendRequests.refresh()`（各自沿用请求序号 / 在途刷新合并，单组失败由该组状态机承接、不影响另一组，也不抛出）。只对状态为 `idle` 或 `unauthenticated` 的分组发请求（`contactGroupNeedsPreload`），已就绪 / 加载中 / 不可用不重复打扰；`error` 不在每次同步事件时自动重试（由对应 tab 内重试按钮或切 tab 重拉；登录 / 登出 / 切账号时账号复位回 `idle`，届时重新预载）。
- **预载时机**：`App.svelte` 启动 effect（`ENDPOINT_KIND === 'desktop'`）挂载即调用 `preloadContactGroups()`（内部 `prepare()` 会触发 `connectIm.init()`）；另有 `$effect` 监听 `connectIm.status === 'ready'` 与 `syncRevision`，在用户启动后才登录 / 切账号 / 同步后补齐 `idle` / `unauthenticated` 的分组。员工（本机 Bot）与项目组由 `contacts.refresh()` 拉取，团队端点分组由 connections / friends / contacts.start 的连接接线预载（既有行为），无需额外触发。
- **账号切换 / 登出复位（`3b4aa924` 复审 I-1）**：`connectIm.restart()`（登录 / 登出 / 切账号统一入口）开头调用 `features/connect-im/connect-account-reset.ts` 的 `resetConnectAccountScopedState()`，`connectContacts.reset()` / `connectFriendRequests.reset()` 把状态置回 `idle`、清空列表与错误 / 在途动作、作废在途加载与在途刷新合并（账号代次递增，旧账号在途写操作完成后也不再写回）。效果：登出后真人联系人计数隐藏（`status !== 'ready'`）、旧账号数据不残留；切到新账号后 `ready` effect 触发预载时两个 store 已是 `idle`，重新拉取新账号数据（不再被旧 `ready` 跳过）。好友请求的本地已看集合 `seen` 按请求 id 记录（跨账号 id 不重复），复位时保留以免重新登录后已看过的请求再次亮角标。
- **计数不显示误导性的 0**：`contacts-tabs.ts` 新增 `contactTabCount(ready, count)`（未就绪返回 `undefined` → `buildContactTabs` 不带 `count`，tab 不渲染数字；已就绪时 0 是真实计数照常显示）。`ContactsSection` 的 counts 改为：员工 `contacts.botsLoaded`（`ContactsState` 新增 `botsLoaded`，`refresh()` 成功 `bots.list` 后置真；`bots.list` 失败保持 false → 隐藏）、真人 `connectContacts.status === 'ready'`、项目组 `contacts.rosterLoaded`（`conversations.all` 成功或失败都置真：失败按「暂无项目组」显示 0，不无限隐藏计数）。
- **既有保护不变**：`connectContacts.load()` 请求序号 / 写操作作废在途 load、`connectFriendRequests` 并发 `refresh()` 合并、`selectTab` 静默重拉与失败保留旧列表、`refreshFriendRequestsAndContacts` 同步后补齐均保留；`ContactsSection` 里「进入真人 tab 才拉」的两个 effect 保留为兜底（已预载后状态非 `idle`，不会重复发请求）。

**测试**：`contacts-preload.svelte.test.ts`（需预载状态集合、并行触发且两组都完成前不 settle、跳过已就绪 / 加载中 / 失败、单组失败不影响另一组、默认目标为共享实例）、`contacts-account-switch.svelte.test.ts`（`connectIm.restart()` 复位、登出隐藏计数、A→B 切号预载重拉并换成 B 的数据、并发预载不重复请求、复位登记处单回调抛错隔离）、`contacts-tabs.test.ts`（`contactTabCount` 就绪 / 未就绪、未就绪不渲染 count 键）、`contacts-ui.test.ts`（App 启动预载与 connectIm 就绪 effect、ContactsSection 计数门控、`botsLoaded` 标志静态守卫）、`connect-contacts.svelte.test.ts` / `connect-friend-requests.svelte.test.ts`（`reset()` 清空状态并作废在途加载 / 写操作）、`stores/contacts.svelte.test.ts`（`botsLoaded` 成功置真 / 失败保持 false；`rosterLoaded` 失败置真）。

**说明**：真人联系人 / 好友请求的计数在 Connect 未登录（`unauthenticated`）、旧 preload 不支持（`unavailable`）或首次加载失败（`error`）时隐藏数字；对应 tab 内 `unauthenticated` / `error` 有重试按钮，`unavailable` 只显示不可用文案（无重试按钮）。登录 Connect 后（`connectIm.status → ready`）自动补齐；登录 / 登出 / 切账号会先把两个 store 复位再按新账号重新预载。


---

### 11.30 公用消息输入组件（Composer）场景配置与「+」下拉菜单 / emoji 选择（2026-12-30，宿主仓）

**范围**：把数字员工对话底部的消息输入组件（`apps/desktop/src/renderer/src/lib/features/chats/Composer.svelte`，已被 ChatView / ConnectChatWindow / TaskInjectDock / CardChat 共用）正式作为公用组件，以场景配置控制各按钮可见 / 禁用 / 提示，并把左下「+」按钮从「直接弹文件框」改为下拉菜单（选择本地文件 / emoji）。不改 Connect 服务端与依赖。

**场景配置（`composer-config.ts`）**
- 类型：`ComposerScene = 'bot' | 'project' | 'team-dm' | 'connect' | 'task-inject'`；按钮 id：`attach | emoji | voiceInput | voiceChat | send`；`ComposerButtonsOverride` 提供每个按钮的 `visible / disabled / hint`。
- 三层合成 `resolveComposerButtons(scene, runtime, overrides)`：场景预设（`SCENE_BUTTON_VISIBILITY`）→ 运行时硬状态（只读 / 无附件能力 / 任务直注缺会话 / Connect 宿主录音互斥 / 在途发送 / 内容为空）→ 调用方 overrides。规则：`disable` = 运行时硬禁用 OR override.disabled（override 不能解除硬禁用）；`hint` override 优先，其次运行时原因；`visible` 缺省由预设与运行时硬可见性决定，override 可显式覆盖。
- 场景预设：`bot` / `team-dm` 全开（含语音对话）；`project` / `connect` / `task-inject` 无语音对话（`voiceChat: false`），其余按钮保留（Connect 语音输入、任务直注 ASR 语音输入按运行时能力决定）。`resolveComposerScene` 按 `injectMode / connectMode / conversationType=project / source≠local 且 dm → team-dm` 推导默认场景；`scene` prop 可显式覆盖。
- 接线：`ChatView` 传 `scene={composerScene}`（`project` / `team-dm` / `bot`）；`ConnectChatWindow` 传 `scene="connect"` + `connect={composerAdapter}`；`TaskInjectDock` 传 `scene="task-inject"`；`CardChat` 走自动推导（`bot`）。原有发送竞态、语音互斥、语音对话（VoiceModeBar）、Connect 发语音（leadingTools）行为均保留并改由 `composerButtons.*` 驱动按钮状态。

**「+」下拉菜单（Composer.svelte + composer-plus-menu.ts + ComposerEmojiPicker.svelte + emoji-data.ts）**
- 触发：`composer-attach`（Plus）点击改为切换下拉菜单（`aria-haspopup="menu"` / `aria-expanded`）；按钮与菜单项状态由场景配置决定；打开后焦点落到首个可用项（键盘可达），Esc 走全局 Escape 仲裁器 `ESCAPE_PRIORITY.popover` 分层：先关 emoji 下级容器（焦点回「>」）、再关菜单（焦点回「+」）；点击菜单与触发键之外任意位置收起；切换会话 / 只读 / 进入语音模式时自动收起。状态机 `composer-plus-menu.ts`：`togglePlusMenu / toggleEmojiPicker / pickFileFromPlusMenu / closePlusMenu / escapePlusMenu`。
- 第一项「选择本地文件」`composer-pick-file`：点击后关闭菜单并走原 `pickFiles()`（对白会话 / 任务直注预检 / Connect 附件发送语义不变）。
- 第二项 emoji 条目 `composer-emoji-row`：左侧 `QUICK_EMOJIS`（8 个常用 emoji）按钮 `composer-emoji-quick-item` 点击即经 `insertText` 插入输入框光标位置（`onpointerdown` preventDefault 保持编辑器选区不丢，菜单保持打开可连续点）；右侧「>」按钮 `composer-emoji-more` 切换下级完整选择器（`aria-haspopup="dialog"` / `aria-expanded`）。
- 完整选择器 `ComposerEmojiPicker.svelte`：内置 `emoji-data.ts`（8 个分类、200+ 去重 emoji，每条带中英文关键词；纯渲染层无第三方依赖——仓库现有依赖里没有可复用的 emoji 数据包，离线 / CSP 也不适合远程资源，故不引入 emoji-mart 之类重型库）；顶部搜索框按关键词（大小写无关、多词 AND）过滤，分类 tab（`role="tablist"` / `role="tab"` / `aria-selected`）切换，网格 `composer-emoji-grid` 点击 emoji 经 `onpick` → `insertText` 插入光标处，无匹配显示空态。
- 移除 Connect 自建表情：`ConnectChatWindow` 的 `connect-im-emoji-button` / `connect-im-emoji-panel` / `connect-im-emoji-item` 与 `insertEmoji` 删除；`connect-im-media.ts` 的 `BASIC_EMOJIS` 与对应 i18n key `connectIm.emoji` / `connectIm.emojiPanel` 一并删除；Connect 的 `leadingTools` 只保留「发语音」按钮。

**测试**：`composer-config.test.ts`（场景预设 / 三层合成 / 硬禁用不可解除 / override 覆盖 / `resolveComposerScene`）、`composer-plus-menu.test.ts`（打开关闭、emoji 下级容器、选文件收起、Esc 分层）、`emoji-data.test.ts`（分类与去重、常用 emoji 来自内置数据、中英文关键词搜索 / 多词交集 / 空结果）、`composer-plus-menu-wiring.test.ts`（Composer / Picker 接线、各场景传 scene、菜单与选择器 testid / aria / 点击插入 / pointerdown 保焦点）、`connect-im-ui.test.ts`（Connect 不再含 emoji 面板与 `BASIC_EMOJIS`、仍复用 Composer 的 connect 模式与语音输入 / 发语音）、`composer-inject.test.ts`（任务直注按钮状态改经场景配置）；i18n `locales.test.ts` 校验双语 key 一致。

---

### 11.31 真人对话输入区改为标准 Composer 两态布局（2026-12-30，宿主仓）

**问题**：Connect 真人对话复用 Composer 后，connect 模式仍被写死为两行（`stacked = $derived(connectMode || …)`，`measureMultiline` 开头 `if (connectMode) return;`），与数字员工对话现在的标准两态布局（单行＝附件键｜输入｜右侧按钮同行；内容换行或有待发送附件时沉底）不一致。

**修复（Composer.svelte，只改 connect 的布局接线）**

- `stacked = $derived(multiline || pendingUploads.length > 0)`（去掉 `connectMode ||`）；`measureMultiline()` 去掉 `if (connectMode) return;`——connect 与数字员工对话同一套单行 / 沉底判定与宽度测量（connect 附件直发、不攒待发送队列，`pendingUploads` 恒为空，只看 `multiline`）。
- 左侧工具组抽成 `{#snippet leftTools()}`（`attachButton`；`connectMode` 时的 `leadingTools` 发语音键在 §11.33 移到右侧组最前），单行分支（`{#if !stacked}`）与沉底分支（`{#if stacked}`）各渲染一次同一份 snippet——不重复也不漏渲染。单行时左侧是「+」附件键，输入居中，右侧按钮同行；沉底时左侧同上、右侧按钮沉底两角。**右侧按钮组随后由 §11.32 统一为数字员工对话的同一份标准渲染**（connect 专属右侧分支已删除，语音输入键由旧幽灵描边 Mic 改为标准填充圆形 AudioLines，录音胶囊 / 发送 testid 沿用 `connect-im-*`）。
- 右侧按钮组两个分支共用同一位置，单行与沉底都渲染在同一处（各 testid 全文件只出现一次；§11.32 后为 `connectMode ? 'connect-im-*' : 'composer-*'` 三元）。
- 外层内边距（connect `px-0 pb-0`，由 ConnectChatWindow footer 的 `px-4 pt-2 pb-3` 承担）不变，避免双重 padding。
- 既有行为不变：Connect 语音输入（点击录音 / 转写填回）、发语音 `leadingTools` 与语音输入互斥（`connectHostVoiceBusy` / `onConnectVoiceInputBusyChange`，含启动中窗口）、发送竞态防护、附件直发（`pickFiles`）、emoji 菜单、「+」菜单、readOnly；`voiceChat` 对 connect 仍为 `false`（语音对话入口不出现）；数字员工对话 / 项目组 / team-DM / 任务直注的布局与按钮不受影响（connect 分支以外的模板未改）。

**测试**：`connect-im-ui.test.ts` 更新为静态守卫——connect 不再强制两行（`stacked` 与数字员工对话同一公式、`measureMultiline` 不含 `connectMode` 短路）、`leftTools` snippet 只含 `attachButton`（`leadingTools` 于 §11.33 移至右侧组最前）且 `{#if !stacked}` / `{#if stacked}` 两个互斥分支各渲染一次（`attachButton` / `leadingTools` 全文件各只渲染一次）、右侧语音输入键（AudioLines）/ 录音胶囊 / 发送各只出现一次且位于共用右组；`composer-multiline.test.ts` 的单行↔沉底判定与滞回不变。

---

### 11.32 真人对话输入区右侧统一为数字员工对话的标准渲染（2026-12-30，宿主仓）

**问题**：§11.31 只统一了布局（单行 / 沉底），右侧按钮仍是 connect 专属的一套（`{#if connectMode}` 分支）：幽灵描边圆形 Mic（`connect-im-voice-input-button`，常显）+ 始终显示的发送键（`connect-im-send`，空输入为禁用灰箭头），录音胶囊也重复实现一份；外观与两态切换都和数字员工对话不一致。

**修复（只改 `apps/desktop/src/renderer/src/lib/features/chats/Composer.svelte`）**

- 删除模板右侧的 `{#if connectMode} … {:else}` 专属分支：connect 与数字员工对话共用同一份标准右侧渲染——`{@render voiceModeEntry()}`（connect 场景 `voiceChat` 预设为 `false`，不渲染 Speech 键）→ 录音胶囊（标准 `composer-recording` 形态：时间 + 动态点）→ `rightAction === 'voice' && composerButtons.voiceInput.visible` 时的填充圆形语音键（`AudioLines`，无 Bot 强调色时用 `bg-foreground text-background`）→ `{@render sendButton()}`（有内容才显示；空输入不显示禁用箭头）。
- `sendButton()` 承接 connect 在途态：`connectMode && connectSendBusy` 时显示 `Loader2` 转圈（disabled / hint 仍由 `composerButtons.send` 合成）；`connectSendBusy` 期间仍显示（被禁用、转圈）发送键、不让位给语音键，发送失败回填 / 竞态防护等原有行为不变。`aria-label` 统一为 `t('composer.send')`（connect 专属文案 `connectIm.send` 不再用于按钮）。
- `data-testid` 在 connect 下保留原值，避免无谓改测试：`data-testid={connectMode ? 'connect-im-voice-input-button' : 'composer-voice-start'}`、`… 'connect-im-voice-recording' : 'composer-recording'`、`… 'connect-im-send' : 'composer-send'`（每个只在三元里出现一次，源码里不再有重复的 connect 分支）。
- 保留项：`leadingTools` 的「发语音」键（`connect-im-voice-send-button`，ConnectChatWindow 传入；§11.33 起在右侧组最前）与 `composer-config.ts` 的 connect 预设不动；connect 无 Bot 强调色（`botAccentPaint` 为 `null`）→ 发送键走主题 primary、语音键走前景色。
- 清理：`Mic` 图标 import 删除；未使用的 `connect-im-voice-recording` / `connect-im-send` 旧模板删除；注释同步。
- 审查建议补齐（同轮）：语音输入键补 `disabled:cursor-default disabled:pointer-events-none disabled:opacity-50`（裸 button 恢复禁用态视觉反馈）；发送键 `title` 兜底改为 `composer.send`，删除中英文死 key `connectIm.send`；发送在途时发送键条件补 `connectMode && connectSendBusy`（录音胶囊与在途转圈并存，转圈不被挤掉）；`connectMode && connectSendBusy` 的 `hasContent` 计入在 `rightAction`。

**测试**：`connect-im-ui.test.ts` 同步静态守卫——不再有 `t('connectIm.send')` / `<Mic`（`connectIm.send` 双语 key 已删），`{@render sendButton()}` 与 `{@render voiceModeEntry()}` 各只出现一次，`connect-im-voice-input-button` / `connect-im-voice-recording` / `connect-im-send` 各只在完整 `connectMode ? … : …` 三元里出现一次，并断言在途优先级、禁用态样式与花括号配平分枝切片；`composer-config.test.ts` 的 connect 预设（`voiceChat: false`）不变。

---

### 11.33 真人对话「发语音」键移到右侧组最前并统一 Speech 图标（2026-12-30，宿主仓）

**问题**：Connect 真人对话的「发语音」键（`connect-im-voice-send-button`，经 `leadingTools` 传入）原来渲染在左侧工具组、`+` 附件键之后，与 Bot 对话右侧语音触发入口位置不一致，图标也是 `AudioLines`，用户误以为是另造了一套输入组件。

**修复（继续复用 Composer，不另造组件）**
- `Composer.svelte`：`leftTools` snippet 只保留 `attachButton`；`leadingTools`（保持 prop 名，改为右侧等位插入）移到右侧按钮组最前，在 `{@render voiceModeEntry()}` 之前——单行与沉底两种布局共用这一处右侧组，只渲染一次。
- `ConnectChatWindow.svelte`：`connect-im-voice-send-button` 图标 `AudioLines` → `Speech`（与 Composer `voiceModeEntry` 同款幽灵描边圆 `size-8 rounded-full border-border text-muted-foreground hover:text-foreground`），保留 recording 激活态（`border-destructive text-destructive`）、`disabled`、`aria-label` / `title`、`data-testid` / `data-active`；清理不再使用的 `AudioLines` import。标准语音输入键（`AudioLines` 填充圆）与发送键（`ArrowUp`）不变。
- 注释同步：`Composer.svelte` 的 `connect` / `leadingTools` JSDoc 与两态布局注释、`composer-config.ts` 的 connect 场景说明、`ConnectChatWindow.svelte` 顶部复用说明。

**测试**：`connect-im-ui.test.ts` — `leftTools` snippet 不含 `leadingTools`；`{@render leadingTools?.()}` 只出现一次且位于输入区之后、`{@render voiceModeEntry()}` 之前、`{@render sendButton()}` 之前；`chatWindow` 不再含 `<AudioLines`、含 `<Speech` 且保留幽灵描边圆样式。

---

### 11.34 真人对话顶栏拖拽、消息组件复用与右栏真人资料（2026-12-30，宿主仓）

**范围**：桌面端 Connect 真人对话收口——顶栏接入窗口拖拽 + 真人名称药丸；消息组件向数字员工对话对齐（可复用部分抽成共用组件、Connect 专属数据组件对齐外观）；聊天头药丸打开右栏，1:1 显示对端基础资料 + 当前用户私有备注（备注名 / 标签），自我会话显示自己在 KepCup Connect 上的账号资料（`ConnectAccountPanel`，可改 Connect 头像 / 昵称 / 简介）。输入区沿用 §11.31–11.33 的标准 Composer（无新增改动）。不改 Connect 服务端。

**1. 顶栏拖拽与真人名称药丸（ConnectChatWindow）**

- `connect-im-chat-header` 挂 `app-drag`（整条顶栏可拖动窗口，与 ChatView 顶部 / 其它页面同一机制）与 `wco-inset-end`（Windows / Linux 原生 caption 三键让位，与 ProjectHeader 同款，mac 无感）；右侧动作组与药丸显式 `app-no-drag`（按钮本身也由 app.css 的自动 no-drag 兜底），不吞点击。标题 / 成员数 / 解散提示保留。
- 1:1 与自我会话的标题改为**真人名称药丸** `connect-im-contact-pill`（与数字员工对话 `dm-header` 同款描边圆药丸）：`MemberAvatar`（对端公开头像 / 自己头像；无头像首字母占位）+ 名称（1:1 优先当前用户设置的备注名，否则会话标题），`aria-expanded` 反映右栏开合，点击 `shell.toggleRightPanel()` 开合右栏。左栏条目与气泡展示口径不变。
- 药丸备注名依赖通讯录（`connectContacts`）：选中 1:1 会话时按需 `load()`（idle 时），`connectIm.syncRevision` 变化时静默刷新（同 ConnectContactPanel 口径）；群聊 / 官方 / 无会话仍显示原 `h2` 标题（`connect-im-chat-title` 保留在药丸名称与 `h2` 上）。
- 1:1 对端解析统一走 `connect-im-format.ts` 的 `directPeerOf(conversation, members, selfUserId)`（active 非本人优先，其次任意非本人；非 1:1 返回 null）——聊天头药丸、右栏资料、1:1 建群共用。

**2. 右栏（ConnectImView / ConnectRightPanel / ConnectContactPanel）**

- `ConnectImView` 承载右栏布局：与 ChatsArea 同一套 pane 机制——宽屏并排 `Resizable.PaneGroup`（对话 pane + Handle + 右栏 pane，`minSize=20%`、可折叠）；中窄宽（`sidebarLayout.panelAsDrawer`）改 420px 覆盖抽屉 + 遮罩（`connect-right-panel-backdrop`，Esc 走 `registerEscapeLayer` 关闭）；开合状态与数字员工对话共用 `shell.rightPanelCollapsed`，宽度沿用 `loadRightPanelSize / saveRightPanelSize`（`kepcup.rightPanel.size`，拖拽 / 键盘调宽落存储）与 `wideRightPanelDefaultResizePercent` 默认宽度。
- 右栏只在 1:1 与自我会话挂载（`panelSupported`）；群聊 / 官方 / 无会话自动收起，群聊仍沿用聊天窗内的 `ConnectGroupPanel`（群管理面板，现状不变）。
- `ConnectRightPanel`：与 RightPanel 同款顶栏（`app-drag` + 圆形描边关闭钮 `connect-right-panel-hide` → `shell.rightPanelCollapsed = true`；按钮组位置按 `IS_MAC_DESKTOP` 分支：mac 贴右 `justify-end`，win/linux 移到左侧 `justify-start`，避开原生 caption 三键，与 RightPanel 一致），内容按会话 id 重挂载后交给 `ConnectContactPanel`。
- `ConnectContactPanel`：
  - 1:1：对端基础资料（大头像优先展示备注头像、否则对端公开头像、都无则首字母占位；显示名 = 备注名优先否则对端显示名；设置备注名后下方显示原显示名；拉黑徽标；标签 chips；备注头像说明与「移除备注头像」按钮）+ 「备注」区：备注名（≤64 码点）、标签（逗号 / 顿号 / 换行分隔，≤20 个、单个 ≤20 字）输入 + 保存，走 `connectContacts.saveMeta`（`PUT /api/v1/im/contacts/{userId}/meta`，仅当前用户可见，显式携带 `remarkAvatar: contact.remarkAvatar ?? null` 避免 PUT 全量替换误清）复用 `contact-edit.ts` 的校验 / 草稿口径（`parseContactRemarkInput` / `resolveContactTagsDraft` / `formatContactTagsInput`）；保存成功 toast 并刷新草稿基线，失败 toast 错误文案。草稿基线键按「联系人 + 服务端备注 / 标签」计算：只上传备注头像（`updatedAt` 变化但备注 / 标签未变）不重置输入框草稿。大头像复用公用 `AvatarEditButton`：点击圆形头像 → 选本地图片 → `AvatarCropper` 裁切弹框（`maxBytes=128 KiB`）→ 确认后立即 `connectContacts.saveRemarkAvatar(id, dataUrl)`（`remarkAvatar` 为 `null` 时清除、回落公开头像；失败 toast 并保留弹框可重试）。进面板确保通讯录已加载（idle → `load()`；sync 变化时静默刷新），加载失败显示错误 + 重试（`connectContacts.load()`）；`connectContacts.status === 'unauthenticated'` 显示未登录提示 + 「去设置登录」入口（`connect-contact-unauthenticated` / `connect-contact-go-settings`）；非联系人（已从通讯录删除）显示提示不可编辑。`saveMeta` 先校验 `connectContacts.canAct(id)`（不在联系人 / 有动作在途直接返回，不弹上次残留的 `lastError`）。
  - 自我会话（`type='self'`）：右栏展示自己在 KepCup Connect 上的账号资料，复用 设置 → KepCup Connect → 账户 的 `ConnectAccountPanel`（头像悬停裁切上传、昵称 ≤60 码点、简介 ≤500 字；走 `platform.connectAccount.updateProfile / uploadAvatar`，保存后 `connectIm.applyAccountProfile` 同步左栏 / 头部药丸 / 成员快照；含脱敏手机号、用户 id 与退出登录），不渲染联系人备注。不再嵌 KepCup 应用的 `ProfileSection`（那是给 Bot 用的应用个人资料）。
- **联系人私有备注头像（remarkAvatar，服务端 + 客户端已实现）**：`im_contact_meta.remark_avatar`（迁移 0023）+ `ImContact.remarkAvatar: string | null` + `UpdateImContactMetaRequest.remarkAvatar?: string | null`（仅本人可见的 data URL，不是对方 `avatarUrl`）：PUT 全量替换（省略 / 空串 / `null` 清除），`DELETE /meta` 与删除联系人一并清空，拉黑 / 解除拉黑保留；校验 `data:image/(png|jpeg|webp);base64,...` 且解码后 ≤128 KiB，否则 400 `INVALID_REQUEST`（`details.field=remarkAvatar`）。chat-store `ImContact` / `UpdateImContactMetaInput` 与 IPC、desktop preload / `PlatformChatApi` 已透传 `remarkAvatar`。
  - **桌面端 UI**：公用 `lib/avatars/AvatarEditButton.svelte`（点击圆形头像 → 选本地图片 → `AvatarCropper` 裁切弹框 → 确认回调）复用于通讯录 `ContactEditView` 与真人对话右栏 `ConnectContactPanel`（非 `isSelf`；自己条目 / 自我会话不提供备注头像编辑，自我会话右栏仍展示 Connect 自己的账号资料，不受备注头像影响）。`AvatarCropper` 支持 `maxBytes`：由 `upload-image.ts` 的 `canvasToCompressedAvatarPayload` 按 `avatarCompressionAttempts` 迭代（先无损 PNG，超限后逐级降 WebP/JPEG 质量并缩小边长，JPEG 铺白底，最小 64px）压到解码后 ≤128 KiB，输出 `png/jpeg/webp` data URL；`contact-edit.ts` 的 `isValidRemarkAvatarDataUrl` / `remarkAvatarBase64DecodedBytes` 与服务端同口径校验（严格 base64、1–128 KiB）。`connectContacts.saveRemarkAvatar` 用已保存的备注名 / 标签拼齐 PUT 其余字段（不带未保存文字草稿），`saveMeta` 省略 `remarkAvatar` 时在状态下层兜底保留已存值，非法 data URL 本地拦下不发请求。
  - **展示回落**：`contactAvatarUrl` 统一口径——备注头像（非 `isSelf`）→ 对方公开头像 → 调用方兜底（会话成员快照）；应用到通讯录列表条目头像（`contact-card-avatar`）、联系人编辑页顶部卡片、真人对话右栏大头像、真人对话顶栏药丸头像、真人对话消息气泡对端头像（含群聊里对已添加联系人的发送者）、左栏真人会话条目（`buildConnectSidebarViews` 新增 `contacts` 参数，AppSidebar 传 `connectContacts.contacts`）；无头像时仍用反色圆形首字母 / 原占位。文案（`contacts.remarkAvatarHint` 等）中英齐备。
  - **备注名贯穿**：`contact-edit.ts` 新增 `contactRemarkNameForUser` / `contactDisplayNameForUser` / `contactInitial`（`isSelf` 永不应用备注、自己的条目忽略备注）；`conversationTitle` / `memberDisplayName` 接受可选 `contacts` 参数，1:1 左栏标题、消息发送者名与 `MemberAvatar` 首字符占位（`Array.from` 按码点，emoji 不截半）、群成员面板 / 用户搜索 / 好友请求 / 全局搜索真人成员与消息命中发送者，均统一走备注名优先；真人无头像占位首字符（通讯录卡片 / 编辑页 / 右栏 / 消息 / 药丸 / 全局搜索）也取该备注名优先的显示名，左栏 1:1 会话头像无头像时同样用该首字符占位。
  - **旧服务端兜底**：`connectContacts.saveMeta` 发送非空 `remarkAvatar` 后若回包该字段不一致（旧 Connect 忽略未知字段仍 200），返回 `false` 并给出 `contacts.errRemarkAvatarNotSaved` 错误提示，不假装保存成功；需部署含迁移 0023 的 Connect 服务端才能持久化备注头像。

**3. 消息组件复用（MessageTextBubble / ConnectMessageItem / ConnectVoiceMessage / ConnectAttachment）**

- 新增共用组件 `features/chats/MessageTextBubble.svelte`：文本消息气泡外壳（`uiConfig.messageBubble` + `messageBubbleStyle` 圆角 / 连排收角、用户 `bg-primary text-primary-foreground` 或 Bot 强调色填充 + 对比前景、`data-user-markdown`、Bot 气泡 `bg-muted`）+ Markdown 正文（`Markdown.svelte` 同一条 streamdown/shiki/katex 懒加载管线，带纯文本兜底）。`MessageBody.svelte` 重构为调用该组件（用户 / Bot 两条正文分支；`userStyle` / 提及 / 表面 / 表格全屏参数原样透传），行为不变；Connect 的 `ConnectMessageItem` 同样用它渲染正文与附件说明（tone 用户 / 对方，`tableFullscreen="app"`：Connect 不在 ChatSession 子树内，表格全屏走 streamdown 自带浮层）；Connect 文本按用户消息同一口径转 markdown（`composerTextToMarkdown(body, [])`：段内单换行补硬换行，保留用户输入的 markdown，不解析 @提及）。
- `ConnectMessageItem` 对齐数字员工对话行结构：`flex w-full gap-2 py-0.5`（`py-0.5` 与 ChatMessageRow 外层一致，相邻消息间距 4px，去掉时间行后不会变成 0 间距）+ 左右方向 + 气泡列 `chat-flow-width`（手机形态 `calc(100%-48px)`）；**双方消息都显示头像**（己方右侧 / 对方左侧，复用 `MemberAvatar`：己方取账号资料、对方取联系人资料，均回落成员快照，无头像首字母兜底；连排 `merge.above` 的后续条不重复渲染头像，给 `mt-0.5 size-7 shrink-0` 等宽占位）；群聊对方消息发送者名只在首条显示（`showSender && !own && !merge.above`）；**附件在气泡上方**（与 MessageAttachments 同位，`connect-im-attachments`），文本 / 说明走 `MessageTextBubble`（传 `testId="connect-im-message-text"` 保留旧定位钩子）；已撤回 / 未知类型改为灰色斜体小字（与 MessageBody 撤回文案同款，不再套气泡）；已撤回不连排。**消息不再显示时间**（移除 `formatClock` / `visibleAt`），元数据行只保留 Connect 特有状态：发送中 / 失败重试（加 `CircleAlert` 图标）/ 已读 / 撤回，沿用原 testid 与弱化文字样式；撤回窗口、失败重试、搜索高亮等行为不变。
- `ConnectVoiceMessage` 对齐数字员工 `VoiceMessageBubble`：药丸形气泡（自己 `bg-primary text-primary-foreground` / 对方 `bg-muted text-foreground`，`h-11 w-64 rounded-full`）+ 播放 / 暂停圆钮 + 波形（`voiceWaveformProfile(message.localId)`，播放进度着色）+ 时长；转写正文作为 caption 在气泡下方（`text-[13px] text-muted-foreground`），错误在下方红字。音频加载仍走 Connect 媒体变体管线（本地 Blob / 主进程媒体代理 URL）。
- `ConnectAttachment` 图片缩略图对齐数字员工 MessageAttachments：86px 方形缩略图（`size-[86px] rounded-xl border-border/50`，`object-cover`；加载 / 占位同尺寸），原图过期徽标保留；视频仍为 ArtVideoPlayer 内联；文件卡片保留原有打开 / 显示位置 / 下载能力。
- **无法直接复用（保留 Connect 专属数据组件）**：`MessageList` / `ChatMessageRow` / `MessageBody` 绑定 `getChatSession()` 与 core 会话视图（RunStatusLine / 权限卡 / 协作草稿 / 附件 RPC / reactions / 隐藏与便签等），Connect 消息是本地加密 SQLite（`MessageRecord`）经 `platform.chat.*` 独立同步、附件走 Connect 媒体变体管线，直接套用需重写整层数据适配（同 §11.24 结论）；`MessageAttachments` / `VoiceMessageBubble` 绑定 core 附件存储与 TTS 声道，亦不直接复用——改为共用气泡外壳 + Markdown 管线并对齐外观。

**测试**：`connect-im-ui.test.ts`（消息容器 / 气泡共用 `MessageTextBubble`（MessageBody 同源）/ 行结构与 MemberAvatar / 附件在上方 / 撤回灰字 / 顶栏 `app-drag` + `app-no-drag` + 药丸 `connect-im-contact-pill` toggle 右栏 / 右栏 pane 布局与抽屉 / ConnectRightPanel 关闭钮 / ConnectContactPanel 自我会话复用 ConnectAccountPanel（非 ProfileSection）、saveMeta、校验与 testid、remarkAvatar 展示与 AvatarEditButton 复用）、`connect-im-format.svelte.test.ts`（`directPeerOf`）、`composer-inject.test.ts`（发送键条件同步含 connect 在途）、`code-block-surface-style.test.ts`（`MessageTextBubble` 用户气泡带 `data-user-markdown` + surface、Bot 气泡不传；MessageBody 经其渲染）、`table-viewer-wiring.test.ts`（MessageBody 仍声明 `tableFullscreen="pane"`）、联系人备注头像：`contact-edit.test.ts`（严格 base64 / 128 KiB 边界 / `contactAvatarUrl` 回落与 `isSelf` 忽略备注头像）、`upload-image.test.ts`（`avatarCompressionAttempts` 顺序 / 尺寸 / 质量递减）、`connect-contacts.svelte.test.ts`（`remarkAvatar` 透传、省略保留已存值、非法拦截、`saveRemarkAvatar` 拼齐其余字段与清除 null）、`contacts-ui.test.ts`（编辑页复用 `AvatarEditButton`、列表 / 右栏 testid 与 i18n 键）、`sidebar-connect.svelte.test.ts`（左栏单聊备注头像优先 / 自我会话忽略）。`pnpm --filter @kepcup/desktop typecheck` 通过。

**未做 / 说明**：消息时间已移除，状态元数据行只保留 Connect 特有状态（发送中 / 失败 / 已读 / 撤回）；群聊右栏沿用群管理面板；e2e / 真机视觉未运行。


### 11.35 真人对话左栏未读数字红点（2026-12-31，宿主仓）

**需求**：真人对话收到消息后，左栏真人会话条目上显示带数字的红色未读角标；当前打开的会话不计未读，打开 / 切到该会话即清零。

- 左栏 `connectRow` 未读角标沿用既有 `connect-unread` 位置（预览行左侧），改为红底白字数字（`bg-destructive text-white`，与主题 destructive 红色一致），`connectUnreadBadgeText` 统一文案：1–99 原样，>99 显示 `99+`，0 不渲染。
- 未读数来源沿用本地库 `conversations.unreadCount`（chat-store 以 `lastSeq - lastReadSeq` 维护：收到别人消息递增、本人发出的消息推进 lastReadSeq 不计未读、服务端会话快照 / `conversation.read` 事件同步其它端已读；重启 / 重载后与主进程 SQLite 一致）。`connectUnreadCountFor` 再叠加两个 UI 口径：正在查看的会话强制 0、负数 / 非有限值收敛为 0。
- 「正在查看」由聊天页挂载态决定：状态新增 `viewActive`（`ConnectImView` onMount `setViewActive(true)` / onDestroy `setViewActive(false)`），`isViewingConversation` 要求已选中该会话 + 页面挂载 + 文档可见；`markSelectedRead` 在此之前直接 no-op——修复离开 Connect 页（如去看 Bot 对话 / 打开设置 / 应用在后台）时同步仍把上次选中会话标已读、导致新消息不出现未读红点的问题。回到聊天页时 `resumeViewing()` 重新加载最新消息并上报已读。
- 左栏视图 `buildConnectSidebarViews` 新增 `viewingConversationId` 参数（`connectViewingConversationId(viewActive, selectedConversationId)`），AppSidebar 传入后该条目未读恒为 0；`sidebar.connect.sync` 上报仍用真实未读数。
- **测试**：`sidebar-connect.svelte.test.ts`（`connectUnreadCountFor` 正在查看清零 / 负数与非有限值收敛、`connectUnreadBadgeText` 99+ 边界、`connectViewingConversationId`、`buildConnectSidebarViews` 传 viewingConversationId 时归零 / 其它会话保留未读）、`connect-im.svelte.test.ts`（离开页面时 `triggerSync` 不调用 `markRead` 且 unreadCount 保留；`setViewActive(true)` 后标记已读并清零）、`connect-sidebar-wiring.test.ts`（`connect-unread` 红底、`connectUnreadBadgeText`、viewActive 接线）。

---

### 11.36 真人对话发送乐观更新、增量消息合并与去闪烁（2026-12-31，宿主仓）

**需求**：真人对话发送消息后不再整表重取 / 重整消息列表导致画面闪烁；只原地更新新发送与本次收到的消息（含左栏预览 / 未读）。

- **chat-store 增量回执（`packages/chat-store`）**：`messages` 相关写路径收集本次实际触碰的消息 `localId`（含会话快照 `lastMessage` 入库），新增 `syncOnceWithChanges` / `flushOutboxWithChanges` / `processPendingActionsWithChanges`（`WithChanges` 返回 `messages: MessageRecord[]`，`syncOnceWithChanges` 另带 `metadataChanged`：非消息事件、`resynced`、本地未知会话（`message.created` / `message.recalled` 建占位），或 `message.created` 携带的会话快照改动了本地元数据字段（标题 / 类型 / 状态 / 头像 / 公告 / 群主 / 静音 / 己端已读水位 / 成员）时为 true）；旧入口 `syncOnce` / `flushOutbox` / `processPendingActions` 返回形状不变。IPC `ChatIpcHost` 的 `sync` / `flushOutbox` / `flushPendingActions` 改走 `WithChanges`；desktop preload 与 `PlatformChatApi` 把 `messages` / `metadataChanged` 声明为可选（旧主进程可能缺省），渲染层据此判断新旧主进程。
- **渲染层纯逻辑 `connect-im-messages.ts`**：`mergeMessages` 按 `localId → messageId → clientMessageId` 匹配原地替换（未变对象保留引用；匹配项由 `seq=null` 变为数字且顺序冲突时按有序位置重插；新服务端消息按 `seq` 升序插在本地待发之前；早于窗口下界的旧消息忽略；`detached` 时只更新已有消息）。合并带单调守卫：已有 `seq !== null` 的已确认消息不被 `seq === null` 的待发 / 陈旧内存快照降级，已撤回不被未撤回快照复活，其余记录按 `updatedAt` 取新（同时间戳允许覆盖）；`nextPreviewForMessage` 同口径，避免陈旧快照把左栏预览回退。`applyMessageToConversation` / `applyMessagesToPreviews` 按消息增量更新会话摘要（`lastSeq` / `lastReadSeq` / `unreadCount` / `lastMessageId` / `lastMessageAt` / `syncedSeq`）与左栏预览；`reuseConversationList` / `reusePreviews` / `reuseMemberList` 复用未变化的引用。
- **状态层（`connect-im.svelte.ts`）**：发送文本 / 附件 / 语音在本地落库后立即以「发送中」插入当前列表（`withInFlightStatus`），网络发送交 outbox，回执原地替换该条；`flushOutbox` 的增量分支只合并消息并仍调用 `markSelectedRead`，`flushPendingActions` 有增量回执只合并消息；旧主进程缺 `messages` 或 `sync` 返回 `resynced=true` 时退回整表加载 `loadLocal` + `loadCurrentMessages`。发送成功时若处于搜索跳转游离窗口（`jumpWindowSeq !== null`），先退出游离回到最新窗口再并入新消息（避免消息发出但界面停在旧窗口）；退出加载失败时保留游离态与当前窗口，不把待发消息拼进旧窗口。`retryMessage` / 失败回退同时同步左栏预览；预览键只写本地已存在的会话（未知会话等会话级刷新后再写）。
- **同步不再整表刷新**：`triggerSync` 增量分支（有 `messages` 且未 `resynced`）不再每轮 `loadLocal`，只合并变动消息；仅当主进程报告 `metadataChanged`、变动消息属于本地未知会话或为系统消息（群成员 / 群名变更）时补一次会话级刷新，且刷新后不再二次回放同一批旧 `messages`；未触发 `loadLocal` 时单独 `refreshUsage()` 保持用量 / 待发计数更新。`loadLocal` 内部对未变化的会话 / 预览 / 成员复用原对象引用。
- **在途读取合并**：`loadCurrentMessages` 返回时把页面结果与当前内存合并（`mergeMessages(visible, memory)`），内存只补待发（`seq=null`）、页面 `seq` 范围之后的新消息或页面内已有消息的更新；空页（`pageMaxSeq === null`）只保留待发消息，不复活旧服务端消息；迟到返回的旧页面不会抹掉在途期间的乐观插入 / 增量回执。
- **并发与串行**：`flushOutbox` 单飞期间再次触发记为 `#flushQueued`，当前轮结束后自动续跑（不依赖 2s 定时器）；失败后单飞状态复位，`restart` 重置单飞与续跑标记。
- **测试**：`packages/chat-store/test/changes.test.ts`（WithChanges 回执与 `metadataChanged`、`message.created` 快照改名 / 快照 `lastMessage` / 未知会话 `message.recalled`）、`connect-im-messages.test.ts`（增量合并、乱序重插、陈旧快照不降级已确认 / 不复活已撤回、引用复用）、`connect-im.svelte.test.ts`（乐观上屏与回执、游离窗口发送与退出失败保留游离态、在途读取合并、空页只保留待发、旧主进程缺 `messages` 回退、语音 / 附件乐观发送、可重试失败回执、非选中会话预览未读、sync 与 outbox 并发、发送中切会话、flush 续跑与失败 / restart 复位、增量同步刷新条件与 usage 刷新、陈旧 pending 快照不降级、`loadLocal` 引用复用）。

---

### 11.37 未读判定收紧、左栏好友请求入口与官方会话只读（2026-12-31，宿主仓）

**需求 1（未读判定）**：真人对话收到消息后，必须打开对应真人对话才判定已读，否则左栏条目显示未读统计。
- 复查发现仅靠 `viewActive`（聊天页挂载）+ `document.visibilityState` 仍会在窗口失焦（被其它应用盖住 / 切走应用但未最小化，`visibilityState` 仍为 `visible`）时把新消息标已读。状态新增 `windowFocused` / `documentVisible`（`window` blur / focus 与 `document` visibilitychange 维护，注册时按 `document.hasFocus()` 初始化），`isViewingConversation` 要求：已选中该会话 + `viewActive` + 文档可见 + 窗口聚焦；两个事件字段是唯一来源（不在派生逻辑里再实时读 `document.hasFocus()` / `visibilityState`）。
- 新增 `viewingConversationId` getter：仅真正在查看时返回当前会话 id（否则 null）。AppSidebar 不再用 `connectViewingConversationId(viewActive, selected)`，改用 `connectIm.viewingConversationId` 构造左栏视图——未打开 / 离开页面 / 文档隐藏 / 窗口失焦时当前选中会话照常显示未读；`connectUnreadCountFor` 只对正在查看的这一个会话清零。窗口回到前台（focus / visibilitychange）时 `markSelectedRead` 立即上报已读并触发同步；后台期间收到的消息保留未读累积。
- **测试**：`connect-im.svelte.test.ts`（未打开会话收到消息不标已读且未读累积、打开才标已读清零；窗口失焦 / 文档隐藏不标已读，回前台后清零；stub `window` / `document` 派发 blur / focus / visibilitychange 实测监听注册、事件回调与 restart 成对解绑）、`connect-sidebar-wiring.test.ts`（`connectIm.viewingConversationId` 接线）。

**需求 2（左栏好友请求入口 + 叠加卡片弹框）**：收到好友请求时在左栏顶部只显示一个「收到好友请求」条目，点击后以弹框叠加卡片展示收到的所有好友请求，处理一个移除一张直到处理完。
- 左栏 `AppSidebar` 顶部（非设置页时、工作台 / 分组列表之上）渲染单个条目 `sidebar-friend-requests`：显示条件为收到的待处理请求数 > 0（`pendingReceivedRequests` / `friendRequestEntryCount`，只算 `status === 'pending'`），与 `markSeen()` / `unseenCount` 的已看角标无关——点过通讯录不会让入口消失，处理完才消失。展开态显示图标圆 + 文案「收到好友请求」+ 红底数字角标（`pendingCardCountLabel`，>99 → `99+`）；图标折叠态为 52px 圆钮 + 右上角数字角标 + tooltip。点击调用 `markSeen()` 并打开弹框。
- 新增 `ConnectFriendRequestCardsDialog.svelte`（`batch-dialog` 形态，`bind:open`）：弹框标题「好友请求」+ 待处理数（复用 `contacts.friendRequestsBadge`）；卡片堆叠容器（顶层卡可操作 + 最多 2 层装饰卡 `connect-friend-request-stack-layer`，`friendRequestStackLayers`）。顶层卡显示请求者头像（`MemberAvatar`，头像取备注头像优先 / 公开头像回落）、名称（备注名优先，`friendRequestRequesterView` + `contactDisplayNameForUser`）、验证消息（空时显示 `contacts.friendRequestNoMessage`）、接受 / 拒绝按钮。接受 / 拒绝走 `connectFriendRequests.acceptRequest` / `rejectRequest`（成功后列表移除该请求、下一张成为顶层；全部处理完 `pending.length === 0` 自动关闭弹框）；在途按钮禁用防重复点击，失败 toast 错误（`lastError` / `contacts.errFriendRequestFailed`）并保留卡片可重试；同意后静默刷新通讯录。
- 纯逻辑 `connect-friend-request-stack.ts`：`pendingReceivedRequests` / `friendRequestEntryCount` / `shouldShowFriendRequestsEntry` / `friendRequestStackLayers` / `friendRequestStackSnapshot`（待处理列表 / 顶层卡 / 装饰层 / 顶层卡在途）/ `friendRequestDialogShouldAutoClose`（打开且待处理清空时自动关闭）/ `friendRequestRequesterView`；弹框渲染与关闭条件直接使用这两个快照 / 关闭函数。
- 保留通讯录「真人联系人」tab 内既有好友请求区块不变。
- **测试**：`connect-friend-request-stack.test.ts`（过滤 / 计数 / 堆叠层数 / 快照顶层卡与在途 / 自动关闭条件 / 备注名与备注头像优先）、`connect-friend-requests.svelte.test.ts`（叠加卡片状态：处理一张换下一张、最后一张处理完自动关闭、失败保留当前卡可重试、在途禁用与入口清陈旧错误）、`connect-sidebar-wiring.test.ts`（入口按待处理数显示、文案与 testid、弹框接线）。

**需求 3（官方会话只读）**：Connect 官方会话不允许回复，隐藏对话组件内的消息发送组件。
- `ConnectChatWindow.svelte` 识别 `conversation.type === 'official'`（`officialReadOnly`），整块不渲染 `<footer data-testid="connect-im-composer">`（含录制条、`Composer` 输入框、+ / 语音 / 发送按钮），也不留空 footer 占位挤出空白；1:1 / 群聊 / 自我会话不变。
- 状态层 `connect-im.svelte.ts` 新增 `#assertConversationWritable`：`sendText` / `sendAttachment` / `sendVoice`（以及 `retryMessage` 所属会话）遇到官方会话直接抛 `connectIm.officialReadOnly`（「官方消息暂不支持回复」），不调用发送 IPC、不写本地 outbox；找不到会话（无法确认可写性）同样 fail-closed 拒绝（`connectIm.errConversationNotFound`）；`connectIm.officialReadOnly` 已加入 zh-CN / en-US 同位置 key。官方会话的历史失败消息也不显示重试入口（`canRetryMessage`，`ConnectMessageItem` 据此隐藏按钮）。
- chat-store `flushOutbox`（`#processOutboxRow`）遇到官方会话的逗留待发行（升级前留下的 pending / failed outbox 行）不再重试提交：标 `failed` + `errorCode=IM_OFFICIAL_READ_ONLY` 并删掉 outbox 行（回执带该消息，左栏 / 消息状态同步失败）。
- **测试**：`connect-im.svelte.test.ts`（官方会话四种发送入口拒绝且不触发 IPC / 不产生本地消息、未知会话 fail-closed 拒绝）、`connect-im-ui.test.ts`（官方会话隐藏输入区整块 footer / Composer 的静态守卫 + 状态层守卫）、`connect-im-format.svelte.test.ts`（`canRetryMessage` 官方会话不可重试）、`packages/chat-store/test/send-sync.test.ts`（官方会话 outbox 行不再重试、标失败并清理）。

---

### 11.38 Composer「+ → 截图」：屏幕框选并插入输入组件（2026-12-31，宿主仓；同日增强：预热常驻 + 微信式选区/标注/钉图）

**需求**：公用 Composer 的「+」下拉菜单增加「截图」，点击调用桌面端截屏能力，框选屏幕区域后把图片直接插入输入组件（与选择本地文件同一附件链路）。此前只把「截图原生小应用」记为阶段 E 规划、无半成品代码；本轮用 Electron 内置 `desktopCapturer` 从零实现，不引入第三方原生依赖。同日增强：后台预热常驻以消除点击等待、悬停应用窗口自动选区、8 控制点、标注工具栏（矩形 / 椭圆 / 箭头 / 画笔 / 文字 / 纯色遮挡 / 颜色 / 撤销）、保存为图片、钉在桌面最上层。

- **入口（Composer.svelte / composer-plus-menu.ts）**：菜单项 `composer-pick-screenshot` 位于「选择本地文件」之后、emoji 之前；可见 / 禁用与本地文件共用 `composerButtons.attach` 门控（只读、无附件能力、任务直注缺会话时不可用；emoji 展开态与本地文件一起隐藏），截屏在途显示加载态并防重复触发。点击先关菜单（`pickScreenshotFromPlusMenu`）→ `window.kepcup.captureScreenshot()`；用户取消（Esc / 右键）静默返回；失败 toast，macOS 权限缺失带「打开系统设置」动作（复用 `computerPermissionOpen('screen-recording')`）；i18n 中英同序（`composer.pickScreenshot` / `screenshotOverlayHint` / `screenshotFailed` / `screenshotPermissionDenied` / `screenshotOpenSettings` / `screenshotBusy` / `screenshotUnavailable` + 工具栏 / 保存 / 钉图等 `composer.screenshot*`）。
- **主进程（`apps/desktop/src/main/screenshot-capture.ts` 纯逻辑 + `screenshot-host.ts` 装配 + `screenshot-windows.ts` 窗口枚举）**：IPC `screenshot:capture`（invoke，返回 `{ ok:true, dataUrl, width, height }` / `{ ok:false, canceled:true }` / `{ ok:false, canceled:false, errorCode, message }`）、`screenshot-overlay:init`（overlay 拉当前会话配置 `{ dataUrl, imageWidth, imageHeight, displayId, displayBounds, displayScaleFactor }`）、`screenshot-overlay:begin`（主进程 → overlay 推送新会话）、`screenshot-overlay:ready`（overlay 首帧就绪 → 主进程再 show，另有 350ms 兜底显示）、`screenshot-overlay:end`（会话结束复位隐藏）、`screenshot-overlay:done`（overlay 回传选区裁剪结果或取消）、`screenshot-overlay:windows`（悬停吸附窗口列表，全局 DIP）、`screenshot-overlay:save`（原生保存对话框写 PNG）、`screenshot-overlay:pin`（新建置顶钉图窗）、`screenshot-pin:init` / `screenshot-pin:close`（钉图窗取图与关闭）。`desktopCapturer.getSources({ types:['screen'], thumbnailSize })` 按每块屏 `display.size × scaleFactor` 的物理像素抓取（同物理尺寸的屏共用一次调用，不同尺寸并行），源匹配优先 `display_id`，其次同数量按序 / `Screen N` 名称 / 同下标兜底。**预热常驻**：主窗口 `ready-to-show` 后空闲 1.5s 调 `ScreenshotHost.prewarm()`——注册显示器增删 / 缩放监听（`capture()` 也会兜底注册一次）、预热抓屏子系统（macOS 仅在已授权 `granted` 时预抓，避免启动就弹权限框）、预热窗口枚举、按显示器预创建隐藏 overlay 窗口并加载一次渲染入口；每次截图复用同屏的预热窗口，只推新截图 + show（失败自动降级按需创建；显示器移除销毁对应窗口、新增补建、缩放变化同步 bounds；`dispose()` 销毁全部池窗口 / 钉图窗 / 监听）。overlay / 钉图窗 `webPreferences` 设 `backgroundThrottling: false`，隐藏态不节流；overlay 在 `img.decode()` 后最多再等一帧绘制（50ms 与 rAF 竞速）即发 `screenshot-overlay:ready`，不再以两帧 rAF 为硬前提（350ms 仅作兜底）。主进程兜底 show 后若 5s 内仍未收到 ready（渲染层未进入 active），按 `overlay-failed` 提前收口并归还主窗口焦点（不再挂黑窗等 60s 会话超时）；渲染层 Esc / 右键 / 取消在未 finished 时无条件回 `cancel`（不要求 active）。保存截图前临时隐藏发起保存的 overlay（`screen-saver` 级置顶窗会盖住保存面板），保存框返回后无论成功 / 取消 / 失败都恢复显示（先比对仍是发起保存时的那个会话——池窗口跨会话复用，旧保存框不抢新会话的显示）。钉图窗 `did-fail-load` / `render-process-gone` 立即关窗并回收钉图名额，不按 1.5s 兜底显示成关不掉的黑框。安全约束不变：`screenshot:capture` 只接受主窗口来源（组件窗口 / Bot 独立窗口 / overlay 等返回 `unsupported`）；overlay 禁止导航 / 新窗口；同一时刻只允许一次截图（并发返回 `busy`）；会话 60s 超时、`render-process-gone` / `did-fail-load` 按 `overlay-failed` 收口并释放 busy；所有 overlay 回传载荷（选区、保存 / 钉图）都在主进程校验（PNG base64 字符集与长度上限、签名 + IHDR 宽高与声明一致、`rect` 与裁剪结果一致、选区不越出截屏尺寸），保存 / 钉图 / 窗口列表只接受当前活跃 overlay 窗口。主进程不隐藏 KepCup 主窗口；截图先于 overlay 显示，不会把框选界面截进去。
- **悬停应用窗口自动选区（`screenshot-windows.ts` + `screenshot-selection.ts`）**：macOS 用系统自带的 `osascript -l JavaScript`（JXA）调 `CGWindowListCopyWindowInfo`（在屏 layer 0、alpha > 0，缺 layer 的条目丢弃；按标题排除截图工具自身窗口 `KepCup Screenshot`（overlay / 钉图窗创建时对 `page-title-updated` 调 `preventDefault` 锁定标题，否则渲染入口的 `<title>KepCup</title>` 会把标题改成与主窗口同名；两窗层级非 0 也会被 layer 过滤兜底），但**保留 KepCup 主窗口**作为正常候选——悬停主窗口区域显示主窗口自身选区，与抓屏像素一致；排除 Dock / Window Server 等系统进程、最小边 24 DIP），结果缓存 2000ms（覆盖 overlay 1000ms 轮询周期）并单飞、失败静默返回空列表并退避 5s；Windows / Linux 暂不枚举（返回空），overlay 自动降级为仅手动拖拽。窗口列表为全局 DIP 坐标（与 Electron `screen` 同空间），overlay 按 `displayBounds` 换算到本屏视口，`pickHoverCandidate` 取最上层覆盖鼠标的窗口并显示绿色候选框 + 尺寸标签（悬停候选按矩形值去重，不重复触发重绘），在候选区内单击即确认该选区；直接拖拽仍为手动框选。
- **框选 overlay（`features/screenshot/ScreenshotOverlayApp.svelte` + `screenshot-geometry.ts` + `screenshot-selection.ts` + `screenshot-annotations.ts` + `screenshot-compose.ts`）**：整窗铺满屏幕截图 + 暗色遮罩；开始态悬停窗口候选 / 拖拽手动框选（任意方向、夹到视口内）；选中后显示绿色边框、尺寸标签（物理像素如 `1711 × 963`）与 8 个控制点（四角 + 四边中点，命中半径 9px，拖拽缩放带最小尺寸 4px 且夹在视口内；无工具时拖动选区内部可整体移动；选区外重新按下即重新框选并清空标注）。工具栏位于选区下方居中（放不下自动翻到上方 / 贴边避让）：矩形、椭圆、箭头、画笔、文字（点击落点输入，Enter/失焦确认、Esc 取消）、纯色遮挡、颜色切换（6 色循环）、撤销（按钮 / Cmd·Ctrl+Z）、保存、钉图、✗ 取消、✓ 确认。标注只落在选区内部（点夹到选区，实时画在按 DPR 缩放的覆盖 canvas 上）；确认 / 保存 / 钉图时 `composeSelectionPng` 按 `computeCompositeTransform` 把选区裁剪到物理像素，再以同一套 `drawAnnotations` 以 CSS→物理像素变换合成，导出尺寸 = 选区物理像素且与 `rect` 一致；确认结果经 `screenshotOverlayDone` 回传。Esc（文字编辑中先退出编辑）/ 右键取消；选区限定在单块屏内（任一块屏完成 / 取消即收口其余屏）。
- **保存与钉图（主进程）**：保存弹原生保存对话框（默认「图片」目录 + `screenshot-YYYYMMDD-HHmmss.png`，缺 `.png` 自动补全），弹框前临时隐藏 overlay、返回后恢复显示，写文件成功 / 失败在 overlay 底部气泡提示；钉图 `computePinWindowBounds` 按截图缩放比换算 DIP 尺寸（超过工作区 70% 等比缩小）、放在光标附近并夹在工作区、多张按 24px 阶梯错开；同时最多 16 张钉图（超限拒绝并报错）；钉图窗为无边框置顶小窗（`?kcWindow=screenshot-pin` → `ScreenshotPinApp.svelte`），整窗 `-webkit-app-region: drag` 可拖动，Esc / 关闭按钮关闭，图像解码绘制后由渲染层发 `screenshot-pin:ready` 再显示（主进程 1.5s 兜底显示，避免先露背景闪烁），支持多张同时钉，图像走内存配置不落盘，`dispose()` 随应用退出清理。
- **插入附件（`screenshot-attach.ts` + Composer `uploadFiles`）**：PNG data URL → `File`（`screenshot-YYYYMMDD-HHmmss.png`，`image/png`）→ 走与选择本地文件 / 粘贴相同的 `uploadFiles`：数字员工对话 / 项目组 / 任务直注进入 `composerDrafts` 待发送附件，Connect 真人对话走既有附件直发（当前输入文本作为 caption）；不改变现有草稿与光标。任务直注沿用 `injectAttachAction` 预检（需配看图模型时弹配置卡）。
- **权限 / 平台**：macOS 先查 `systemPreferences.getMediaAccessStatus('screen')`，`denied` / `restricted` 直接返回 `permission-denied`；`not-determined` 首次调用可能触发系统授权弹窗，若抓到的缩略图为空也按 `permission-denied` 处理；预热在 `not-determined` 时跳过抓屏（只建隐藏窗口）。Windows / Linux 不做权限预检；Wayland 抓屏走 Electron / portal，可能无源或失败（返回 `capture-failed`）。错误码：`permission-denied` / `busy` / `unsupported` / `capture-failed` / `overlay-failed`。web 端点垫片 `captureScreenshot` 返回 `unsupported`，入口随附件能力（`local-file-dialog`）置灰；新增 overlay / 钉图方法在 web 垫片均为安全空实现。
- **已知未做 / 平台限制**：跨显示器拉框（选区限定单屏）；截图时主窗口保持可见并作为悬停候选（不隐藏主窗口）；剪贴板写入（确认只插入输入组件）；非 macOS 平台的应用窗口悬停吸附（降级为手动框选）；钉图窗口不支持的滚轮缩放 / 右键菜单；文字标注不支持富文本 / 字号调整；已钉图片（`floating` 层级）不进悬停候选，但会被下一次整屏抓屏拍进像素——悬停在已钉图片上时候选框指向底层应用窗口、与像素不一致，属已知限制；真实多屏混合缩放、屏幕录制权限弹窗、真实 Electron 下悬停窗口命中、保存对话框与置顶钉图窗需真机验证。
- **测试**：`apps/desktop/src/main/screenshot-capture.test.ts`（物理像素尺寸、overlay / 钉图目标 dev/prod、显示器源匹配、overlay 回传校验（含 base64 / PNG 头 / 截屏边界）、PNG 载荷校验、钉图窗口尺寸、来源窗口判定、错误/取消结果）、`apps/desktop/src/main/screenshot-windows.test.ts`（JXA 输出解析、过滤 / 排序 / 边界、缓存与单飞、失败降级、非 darwin 空列表）、`apps/desktop/src/main/screenshot-host.test.ts`（mock electron：来源窗口拒绝、渲染进程崩溃 / 超时后收口并释放 busy、合法与越界选区、dispose 短路、预热状态机（pool 复用 / 显示器变化 / dispose 清理 / 预热失败降级）、窗口列表与保存 / 钉图 IPC 校验）、`features/screenshot/screenshot-geometry.test.ts`（选区归一化 / 反向拖拽 / 夹边界、Retina 与非整数缩放映射、最小选区）、`screenshot-selection.test.ts`（8 控制点命中 / 缩放 / 移动 / 工具栏与标签避让 / 悬停候选换算）、`screenshot-interaction.test.ts`（指针按下 / 移动 / 抬起分支、文字提交、工具切换、撤销、悬停去重）、`screenshot-pin-state.test.ts`（钉图配置 / 关闭幂等 / Esc 判定）、`screenshot-annotations.test.ts`（图形创建 / 画笔采样 / 撤销 / 绘制调用 / 合成变换）、`screenshot-attach.test.ts`（data URL → File / 文件名、错误码提示映射、overlay / 钉图位置识别）、`screenshot-wiring.test.ts`（主进程 / preload / renderer 入口 / overlay / 钉图 / web 垫片 / Composer 静态接线）、`composer-plus-menu.test.ts`（截图收起状态）、`composer-plus-menu-wiring.test.ts`（菜单项与插入链路注入守卫）。

---

## 设置 → KepCup Connect 独立分区（2027-01-01）

- **位置**：从「设置 → 个人资料」里的入口条目提升为设置页**顶层分区**（桌面端点 `platform.connectAccount` 7 个必需方法齐备时显示，宽屏位于「个人资料」正下方；窄屏设置列表同样出现，不再跟个人资料一起藏进「我」tab；web 端点不出现）。
- **布局**：分区内部左右两栏——左侧条目列表（图标 + 名称 + 选中态，由 `connect-settings-entries.ts` 注册表驱动，后续可继续追加条目），右侧对应内容。
- **条目**（当前两项）：
  1. **账户**（第一项，默认选中）：原个人资料里的 Connect 登录与账号资料展示 / 修改，复用 `ConnectAccountPanel.svelte`（手机验证码 + 第三方 OAuth 登录、头像裁切上传、昵称 / 简介编辑、退出登录；RPC 与主进程 `platform.connectAccount` 不变）。
  2. **我的插件**（第二项）：复用原扩展中心「我的」组件 `ExtensionMine.svelte`（已上架 / 审核中 / 待投稿 / 失败四个页签、本地预审、投稿与审核轮询）；扩展中心「我的」页签已于 2027-01-01 移除，本条目为唯一入口。
- **文案**：分区名与条目名走 i18n（`settings.navConnect` = KepCup Connect、`settings.connectEntryAccount` = 账户、`settings.connectEntryMyPlugins` = 我的插件）；提示文案中的旧路径「设置 → 个人资料 → KepCup Connect」统一更新为「设置 → KepCup Connect → 账户」。
