# 71 KepCup Connect（注册用户与官方服务的运维控制台 + 服务后台）

> 状态：**阶段 1 · 步骤 A–D 已实施（2026-12-27/28，分支 v0.6.32）**；阶段 1 收尾按 2026-12-28 定位纠偏调整（见 §10）——控制台去 C 端化、只给运维使用；阶段 2 官方 IM 服务 + 运营管理面待开始。
>
> 命名决定（2026-12-27）：服务正式名为 **connect（连接服务）**——连接真人、连接其它实例、连接官方服务；
> 2026-12-28 已整体改名（目录 `apps/connect`、Go module `github.com/jooler/kepcup-connect`、公开契约
> `packages/shared/src/connect`、环境变量前缀 `KEPCUP_CONNECT_*`、远端仓库 `jooler/kepcup-connect`），步骤 D 起沿用新名。
> 定位：KepCup 注册用户与官方服务的服务后台 + 运维控制台——对 KepCup 客户端提供注册 / 登录（短信验证码、OAuth 5 家、令牌）
> 与后续官方服务 API（IM、生态协作、同步等）；Web Console 只给运维人员使用（管理注册用户、官方服务运营与审计），不做 C 端 Web 界面。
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
- **C 端免费引流 B 端**：C 端用户不收费，留人靠生态（多真人 + 多端 Bot 协作，阶段 3）；B 端 cloud 是核心盈利来源。
- **私有红线**：connect 为闭源私有仓库——不加任何开源 LICENSE、不抄用公开仓的开源代码头、不向公开位置推送代码；
  公开仓 `packages/shared/src/connect/` 只放客户端可见的契约（OpenAPI 声明 / 生成类型 / 瘦 fetch 客户端），
  不带服务端实现细节、密钥或内网信息。

## 2. 分期

| 阶段 | 内容 |
| --- | --- |
| **1 · 账号中心与运维控制台** | 用户侧后端 API：6 种登录（短信验证码、微信扫码、GitHub、Microsoft、Google、Apple）、设备 / 会话、refresh 轮换、管理员与风控；运维侧 Web Console：管理员账号密码登录、注册用户管理（列表 / 详情 / 状态 / 备注 / 吊销会话）、审计日志查看、管理员账号管理。步骤 A 仓骨架与契约 / 步骤 B 短信登录主链路 / 步骤 C 第三方登录 / 步骤 D 管理员与风控 + Centrifugo connect token / 收尾：控制台去 C 端化 + 管理端登录 / 管理员 / 审计 API（见 §10） |
| **2 · 官方 IM 服务 + 运营管理面** | 服务端即时通讯能力供 KepCup 客户端使用：1:1、群聊、PG 持久化 + 每账号单调游标、Centrifugo 实时投递、多端同步、离线推送（APNs）、文本审核、举报；控制台做 IM 运营页（会话 / 消息查询、禁言 / 封禁、举报与内容审核、官方账号、服务开关与配额），不做 C 端聊天界面 |
| **3 · 生态协作（运维侧）** | 公开数字员工目录与多真人 + 多端 Bot 协作的服务端能力（需单独出方案）；控制台做目录审核与运营管理（审核、上架 / 下架、运营配置） |
| **4 · 增值与同步（按需）** | 配置同步、数据同步等服务端能力；配额计量以控制台展示与配置为主 |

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
- 阶段 1 服务端已知限制同 §8.8；阶段 2 再补官方 IM 服务运营管理页面（见 §10）。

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

- **阶段 2 官方 IM 服务 + 运营管理面**：消息 / 投递 / 群聊 / 多端同步 / 离线推送 / 审核举报等服务端能力保留给
  KepCup 客户端；控制台做 IM 运营页（会话 / 消息查询、禁言 / 封禁、举报与内容审核、官方账号、服务开关与配额），
  不做 C 端聊天界面。
- **阶段 3 生态协作**：改为运维侧的目录审核与运营管理（公开数字员工目录的审核、上架 / 下架、运营配置）。
- **阶段 4 增值与同步**：配额计量以控制台展示与配置为主；同步能力仍为服务端 API + 控制台配置。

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
