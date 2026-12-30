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
| 1 · 步骤 B      | 短信验证码登录主链路（otp、EdDSA JWT/JWKS、refresh 轮换与重放吊销、设备会话、me、审计、IP 限流与可信代理）+ 复审加固（限流/限次并发安全、迁移 0004）     | 已完成 |
| 1 · 步骤 C      | 第三方登录（微信扫码、GitHub、Microsoft、Google、Apple：start / callback / exchange、PKCE、Apple id_token 验签与通知吊销）+ 身份绑定（link / 短信绑定手机号 / 解绑） | 已完成 |
| 1 · 步骤 D      | 管理员独立账号体系（迁移 0006、CLI 令牌、`admin/*` 4 端点、独立限流）+ Centrifugo connect token + `jobs purges`                                                      | 已完成 |
| 1 · Web Console | `web/`：React 19 + Astryx + Vite 控制台（Cloudflare Dash 风格，明暗双主题），覆盖登录 / 身份绑定 / 设备会话 / 实时令牌 / 管理端 / 设置                               | 已完成 |
| 2 · 步骤 1      | 服务端 IM 核心：迁移 `0008_im_core`（会话 / 成员 / 消息 / 账号级事件 / 配额 / 举报）、`internal/im`、用户侧 `/api/v1/im/*`（会话 / 群聊与角色 / 消息 / 撤回 / 已读 / 增量同步 / 举报 / push-token）与真实 PG 集成测试 | 已完成 |
| 2 · 步骤 2      | 附件存储与上传下载：迁移 `0009_im_attachments`、`internal/blob`（OSS 正式 / local 测试）、上传（multipart 流式校验 / MIME 嗅探 / 宽高 / SHA-256 / 配额）、鉴权换预签名下载 URL、消息绑定与撤回联动、`jobs purges` 孤儿附件清理 | 已完成 |
| 2 · 步骤 3      | 审核 / 举报 / 官方账号 / 运营 admin API：迁移 `0010_im_moderation` / `0011_im_official_settings`；`internal/moderation` local 关键词规则（归一化、block/review/pass、失败降级）；发送前 / 发送后审核（含 caption）；举报状态机与处置；禁言 / 封禁；官方账号 CRUD 与逐目标发送；`im_settings` 运行期生效值与 5 秒缓存；`/api/v1/admin/im/*` 全部运维端点与审计 | 已完成 |
| 2 · 步骤 5      | Web Console 运营页：`/im/conversations`、`/im/messages` 等 9 条 IM 路由 + 用户详情「IM 限制」区；会话 / 消息查询与下架、举报认领与处置、审核记录、禁言封禁与解除、官方账号 CRUD/启停/按目标发送、服务开关与配额设置；消息附件经管理端换取预签名 URL 直连 OSS 查看 / 下载；`src/api/im.ts` 封装与 401 会话清理；新增 23 个逻辑 / API 单测 | 已完成 |
| 2 · 步骤 8      | 阶段 1 遗留硬化与运行期清理：管理端独立 Ed25519 签名密钥（生产必填）；迁移 `0013_ops_hardening`（`audit_log(created_at)` 索引）；`jobs purges` 新增 `admin_sessions` / `audit_log`（`--audit-retention`）/ `im_user_events` / `im_push_jobs` / `im_moderation_records` / `im_user_usage_daily`；真实 Centrifugo v6 联调（`deploy/centrifugo/config.json` + compose profile、subscribe proxy + 连接 meta 订阅校验、设备吊销 disconnect/订阅拒绝、mock OSS 附件端到端） | 已完成 |
| 2               | 真人 IM（Centrifugo 实时提示、APNs、客户端 SQLite 缓存与桌面聊天 UI；已按 Round 1 独立审查报告完成修复）                | 已完成 |
| 2 · 阶段 C      | 真人 IM 用户搜索 / 通讯录 API：`GET /api/v1/im/users/search`（昵称不区分大小写子串 + 手机号 E.164 精确 / 至少 4 位后缀，LIKE 通配符转义，排除自己 / 非 active / 已删除，公开字段 + 脱敏手机号，键集游标分页，每用户每分钟限流 `im.quota.search_rate_per_minute` 默认 30）与 `GET /api/v1/im/users/{userId}` 公开名片；群管理能力复核无缺口（契约补全群上限 / 权限 / 禁言封禁与消息类型说明） | 已完成 |
| 2 · 阶段 A      | 真人 IM 服务端媒体管线：迁移 `0016_im_media_variants`（`video` / `voice` 消息类型、`im_attachments` 媒体类型 / 缩略图 / 预览图 / `variant_status` / `original_deleted_at`、`im_settings.im.retention.image_original_days`）；图片预生成 24px 缩略图 + 1280px 预览图（失败标记 failed 原图降级）、视频首帧封面尝试；下载按 `variant=thumb\|preview\|original` 签发并在原图清理后返回 `state=placeholder` / `degraded=true`；`jobs purges` 按保留天数删图片 + 视频原对象保留缩略图 / 预览图；Web 设置页暴露保留天数 | 已完成 |
| 2 · 联系人/自我会话 | 迁移 `0017_im_self_conversations`（`im_conversations.type` 新增 `self`，`direct_key=self:{userId}` 唯一）、`0018_im_contact_meta`（联系人关系 / 备注 / 标签 / 拉黑 / 软删，回填既有 1:1 双方）与 `0023_im_contact_remark_avatar`（`im_contact_meta.remark_avatar` 联系人私有备注头像 data URL，≤128 KiB，仅本人可见）；`POST /api/v1/im/conversations/self`（幂等获取 / 创建自我会话，支持文本 / 附件 / 撤回 / 已读 / 实时同步 / 会话列表 / 不产生离线推送）；`GET /api/v1/im/contacts`（首项为自己 `isSelf=true`，含 `remarkAvatar`）、`PUT/DELETE /api/v1/im/contacts/{userId}/meta`（备注 / 备注头像 / 标签全量替换）、`DELETE /api/v1/im/contacts/{userId}`、`POST/DELETE /api/v1/im/contacts/{userId}/block`（备注 / 备注头像 / 标签仅本人可见；拉黑后对方 1:1 建会话 / 发消息 / 传附件返回 403 `CONTACT_BLOCKED`） | 已完成 |
| 2 · 好友请求    | 迁移 `0019_im_friend_requests`（好友请求表、同向 pending 唯一、账号事件流新增 `friend_request.created` / `accepted` / `rejected`）；`GET/POST /api/v1/im/friend-requests`、`POST /api/v1/im/friend-requests/{requestId}/accept`、`POST /api/v1/im/friend-requests/{requestId}/reject`（同向重发幂等、互发自动同意、同意双向写入联系人并保留备注 / 标签 / 拉黑、拒绝后可重发）；`GET /api/v1/im/contacts` 增加 `pendingRequestCount`；同意 / 拒绝 / 新建均写账号事件流并 best-effort 发布 Centrifugo 同步提示 | 已完成 |
| 2 · 群聊历史隔离 | 迁移 `0021_im_group_joined_seq`（`im_conversation_members.joined_seq bigint NOT NULL DEFAULT 0`，既有成员回填 0）；新加入 / 重新加入成员 `joined_seq = 加入前会话 lastSeq`（`member_joined` 系统消息 seq = joined_seq + 1 对入群者可见），`last_read_seq` 置为入群后 lastSeq；消息列表（latest / beforeSeq / afterSeq）、消息搜索、账号事件流（`message.created` / `message.recalled`）、会话 `lastMessage` / `unreadCount` 与按 messageId 的撤回 / 举报 / 回复 / 附件下载均按 `seq > joined_seq` 过滤（入群前历史 404 `NOT_FOUND` / `ATTACHMENT_NOT_FOUND`，回复 400）；`ImConversation.joinedSeq` 与 `ImConversationMember.joinedSeq` 暴露给客户端；拉人写 `member_joined` + `conversation.member_changed`（`change=joined`）并发布 Centrifugo 同步提示，建群也向初始成员发布同步提示 | 已完成 |
| 3               | 生态协作（公开数字员工目录 + 多真人 + 多端 Bot 协作）                                                                                                                | 已取消 |

## Web Console IM 运营页（阶段 2 步骤 5）

- 页面与路由：`/im/conversations`、`/im/conversations/:conversationId`、`/im/messages`、`/im/reports`、
  `/im/reports/:reportId`、`/im/moderation`、`/im/restrictions`、`/im/official`、`/im/settings`，以及
  `/admin/users/:userId` 的「IM 限制」区块；左栏新增「IM 运营」分组（沿用 AppShellLayout 分组与 ⌘K 搜索）。
- 只使用管理端令牌调用 `/api/v1/admin/im/*`，不提供聊天界面、不调用用户侧 `/api/v1/im/*`。
- 所有写操作（下架、举报认领 / 处置、禁言 / 解封 / 封禁 / 解封、官方账号创建 / 编辑 / 启停 / 发送、设置保存）走确认弹窗并展示结果/审计提示；
  分页使用游标；消息附件经管理端换取短时效预签名 URL 直连 OSS 查看 / 下载（`local` 存储下换取返回 503）。
- 封装与单测：`web/src/api/im.ts`（401 清空管理员会话）、`web/src/lib/im.ts`（筛选 / 游标分页 / 请求体校验 / 设置差异 / 确认摘要等纯逻辑）与对应 `*.test.ts`。
- 验收：Web `check:api`、`typecheck`、`npm test`、`format:check`、`npx astryx doctor`、`build` 全绿；本地 dev（15173 / 8080）实测会话查询、消息与附件、下架、举报处置、禁言封禁、官方账号发送、设置保存与 401 跳转。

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
    sms/               短信通道（log / 阿里云 Dysmsapi）、发送限流策略
    realtime/          Centrifugo connect token（HS256 签发 / 校验，频道 user:{userId}）
    admin/             管理端：管理员账号（PBKDF2 密码 / 独立签发令牌 / 会话）、用户管理、审计
    im/                IM 核心：会话 / 群聊与系统消息 / 消息发送与撤回 / 附件上传下载与消息绑定 / 已读位 / 增量同步 / 举报与处置 / 审核（发送前 + 发送后）/ 禁言封禁 / 官方账号 / 运行期设置 / push-token / 限流配额
    blob/              附件对象存储抽象：oss（阿里云 OSS 正式实现，私有桶）/ local（本地目录，仅 dev / 测试）
    moderation/        文本审核 Provider 接口与 local 关键词规则（归一化 / block / review / pass；不做 aliyun 内容安全适配器）
    purge/             过期数据清理（jobs purges，含 im_attachments 孤儿 / deleted 对象清理与图片 / 视频原文件 30 天清理）
    storage/           pgxpool 连接池
    store/             sqlc 生成物（sqlc generate 写入；不要手改）
  migrations/          0001_accounts（users/identities/devices/sessions/refresh_tokens）
                       0002_auth_flows（auth_flows/auth_codes/otp_codes/audit_log）
                       0003_sms_rate_limits（历史：captcha_challenges + 短信风控索引；captcha 表已由 0007 删除）
                       0004_auth_hardening（历史：captcha attempts/max_attempts、otp send_status、devices 活跃唯一索引）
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
                       0015_im_recent_idx（管理端 recent 消息查询排序 / 分页复合索引）
                       0016_im_media_variants（video/voice 消息类型、附件媒体类型 / 衍生图 / variant_status / original_deleted_at；
                                               im.retention.image_original_days env 默认 30 天、im_settings DB 覆盖）
                       0017_im_self_conversations（im_conversations.type 新增 self；direct_key=self:{userId} 唯一）
                       0018_im_contact_meta（im_contact_meta：联系人备注 / 标签 / 拉黑 / 软删除，回填既有 1:1 双方）
                       0019_im_friend_requests（im_friend_requests：好友请求 pending/accepted/rejected + im_user_events 事件类型扩展）
                       0020_im_message_search（消息内容搜索部分索引 im_messages_text_search_idx）
                       0021_im_group_joined_seq（im_conversation_members.joined_seq：群聊新成员历史隔离，既有成员回填 0）
                       0022_plugin_market（插件市场表）
                       0023_im_contact_remark_avatar（im_contact_meta.remark_avatar：联系人私有备注头像）
  db/queries/          sqlc 查询（users/identities/devices/sessions/refresh_tokens/otp/audit/auth_flows/auth_codes/auth_rate_limits/admin/admin_users/purge/im_*）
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

# Web Console（另开终端；开发服务器 :15173 代理到 :8080，详见 web/README.md）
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
  `pending/sent/send_failed`（发送失败保留流水，仅 `sent` 的流水可作为有效验证码）。图形验证码机制已整体移除，
  `captcha_challenges` 表由迁移 0007 删除（保留 0003/0004 历史迁移不改）。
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
  管理端 access token 使用独立 Ed25519 签名密钥与独立 `kid`（`KEPCUP_CONNECT_ADMIN_JWT_PRIVATE_KEY_PATH`（PKCS#8 PEM）+ `KEPCUP_CONNECT_ADMIN_JWT_KEY_ID`（默认 `kepcup-connect-admin-1`）；生产 `ValidateForServe` 必填，本地 dev 可留空用进程内临时密钥，`admin login` CLI 需配置私钥路径；与用户私钥同路径或同 kid 启动校验直接报错；管理端公钥不发布到用户 JWKS）。
- **反向代理部署必配 `KEPCUP_CONNECT_TRUSTED_PROXIES`**：默认为空时忽略 `X-Forwarded-For` / `X-Real-IP`（只用 TCP 来源地址）；
  经反代转发时若未配置，所有请求会共用代理 IP——管理端鉴权失败计数按 IP 合并（20 次坏令牌会让该代理后全部管理员 429 五分钟），
  短信 / OAuth 限流与会话 / 审计日志的 IP 也会记成代理地址。直连部署（无前置代理）保持为空即可。
- **Realtime token（步骤 D / 阶段 2 步骤 4 / 步骤 8 定稿）**：`POST /api/v1/realtime/token`（强制用户 Bearer）签发 Centrifugo connect token
  （HS256，密钥 `KEPCUP_CONNECT_CENTRIFUGO_TOKEN_SECRET` 与 Centrifugo `token_hmac_secret_key` 共享；claims `sub` / `exp` / `iat` / `jti` /
  `sv`（`users.security_version`）/ `sid`（`sessions.id`），带有效 `deviceId` 时额外写入 `device_id`；并把 `device_id` / `sv` / `sid`
  同步写进连接元数据 claim `meta`（供 subscribe proxy 的 `include_connection_meta` 转发给订阅校验）；`wsUrl` = `KEPCUP_CONNECT_CENTRIFUGO_WS_URL`，TTL 默认 1h）。
  **connect token 不再声明 `channels` / `subs`**：真实 Centrifugo v6 的 subscribe proxy 不代理「token 声明频道」的订阅，
  改由客户端连接后显式订阅 `user:{userId}`（响应里的 `channels` 仍返回个人频道用于订阅）以触发 `proxy_subscribe` 订阅校验；旧令牌里的
  `channels` / `subs` 仍兼容解析。可选 `deviceId` 必须属于当前用户且未吊销
  （否则 400 `details.field=deviceId`）。未配置密钥或 WS 地址时 503 `SERVICE_UNAVAILABLE`（fail-closed）。
  订阅校验内部端点与设备级 disconnect 见下「IM 实时投递与离线推送」。
- **`jobs purges`（步骤 D / 步骤 2 / 步骤 8 / 阶段 A 扩展）**：`kepcup-connect jobs purges [--retention 24h] [--batch 1000] [--audit-retention 180d] [--im-event-retention] [--image-original-retention 720h]`
  清理 `auth_codes` / `auth_flows` / `otp_codes` / `refresh_tokens`（`expires_at < now - retention`）、`auth_rate_limits`（`created_at < now - retention`）
  与 `admin_sessions`（`expires_at < now - retention`）；保留期下限 24h（保护 24 小时限流窗口），`--batch` 1–10000，越界值（含 `0`）在 CLI 层直接拒绝；
  按主键分批删除（短事务）、幂等。已过保留期的旧 refresh token 重放只得到 401 `INVALID_REFRESH_TOKEN`（不触发家族吊销）；
  `audit_log` 与 `im_moderation_records` 按独立 `--audit-retention`（默认 180 天，下限 30 天，支持 `180d` / `4320h`）按 `created_at` 分批清理；
  `im_user_events` 按 `--im-event-retention`（默认取 `KEPCUP_CONNECT_IM_EVENT_RETENTION`=30 天）；`im_push_jobs` 只清终态（sent / failed / dropped）且超 24h；
  `im_user_usage_daily` 清 `day < current_date - 90`；
  `im_attachments`：未绑定（`status=uploaded`）超过 `ATTACHMENT_ORPHAN_TTL`（默认 24h）的孤儿与 `status=deleted` 超过 24h 的记录，
  先删对象存储对象（原文件 + 缩略图 + 预览图）成功再删行，删对象失败留待下轮重试（`Failed` 计数）；无对象存储配置且存在待清理附件时报错。
  `im_attachment_originals`（阶段 A）：对 `status=bound` 的图片 / 视频附件按保留天数（优先 DB `im_settings.im.retention.image_original_days`，
  其次 `--image-original-retention` / `KEPCUP_CONNECT_ATTACHMENT_IMAGE_ORIGINAL_RETENTION`=720h，默认 30 天，下限 1 天）清理原文件对象，
  成功写 `original_deleted_at`，保留元数据行、缩略图与预览图；失败计入 `Failed` 留待下轮重试，幂等可重跑。
  `im_messages` / `im_reports` 默认不清理（留证）。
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
- **短信通道（阿里云 Dysmsapi）**：`KEPCUP_CONNECT_SMS_PROVIDER=aliyun` 时通过阿里云短信服务 `SendSms`
  （API Version `2017-05-25`，RPC 风格 HMAC-SHA1 签名，Go 标准库实现，无新依赖）发送验证码；
  `KEPCUP_CONNECT_SMS_PROVIDER=log`（默认，仅开发）只打日志不真发。provider=aliyun 时必填
  `KEPCUP_CONNECT_SMS_ALIYUN_ACCESS_KEY_ID` / `KEPCUP_CONNECT_SMS_ALIYUN_ACCESS_KEY_SECRET` /
  `KEPCUP_CONNECT_SMS_ALIYUN_SIGN_NAME` / `KEPCUP_CONNECT_SMS_ALIYUN_TEMPLATE_CODE`，可选
  `KEPCUP_CONNECT_SMS_ALIYUN_REGION_ID`（默认 `cn-hangzhou`）与 `KEPCUP_CONNECT_SMS_ALIYUN_ENDPOINT`
  （默认 `https://dysmsapi.aliyuncs.com/`）；任一项缺失启动校验直接报错（fail-closed，所有环境）。
  内部 E.164 手机号去掉前导 `+` 后传给 `PhoneNumbers`（如 `+8613800000000` → `8613800000000`）；
  模板变量固定 `code`（模板内容须含 `${code}`，签名与模板均需审核通过）。日志只记录脱敏手机号与 BizId / RequestId，
  不记录验证码、AccessKey 或签名；接口错误信息只包含 `Code` / `Message` / `RequestId`。
- 生产环境 `serve` 启动校验必填：`KEPCUP_CONNECT_JWT_PRIVATE_KEY_PATH`、`KEPCUP_CONNECT_ADMIN_JWT_PRIVATE_KEY_PATH`、`KEPCUP_CONNECT_OTP_PEPPER`、
  非 `log` 短信通道、`https` 公网地址（`KEPCUP_CONNECT_PUBLIC_BASE_URL`）、
  第三方登录端点全部 `https`（仅 loopback 例外）、`KEPCUP_CONNECT_CENTRIFUGO_TOKEN_SECRET` 非空与 `wss://` 的
  `KEPCUP_CONNECT_CENTRIFUGO_WS_URL`（步骤 D）；`KEPCUP_CONNECT_ENV` 缺省 `production`。

## IM（阶段 2 步骤 1）

- **开关与配置**：`KEPCUP_CONNECT_IM_ENABLED` 默认 `false`（关闭时用户侧 `/api/v1/im/*` 统一返回 503 `IM_DISABLED`）；
  其余上限 / 配额见 `internal/config/config.go` 与 `deploy/connect.env.example`（`IM_MAX_GROUP_MEMBERS=200`、
  `IM_MESSAGE_MAX_LENGTH=2000`、`IM_SEND_RATE_PER_MINUTE=30` / `IM_SEND_RATE_PER_HOUR=500`（进程内固定窗口，单实例）、
  `IM_DAILY_MESSAGE_LIMIT=2000`、`IM_GROUP_CREATE_PER_DAY=10`、`IM_RECALL_WINDOW=2m`、
  `IM_SYNC_LIMIT_DEFAULT=100` / `IM_SYNC_LIMIT_MAX=200`、`IM_HISTORY_LIMIT_MAX=100`、`IM_EVENT_RETENTION=720h`、
  `IM_GROUP_CREATE_ENABLED=true`、`IM_OFFICIAL_MAX_TARGETS=500`、`IM_SEARCH_RATE_PER_MINUTE=30`）。
- **迁移 `0008_im_core`**：会话（`direct` / `group` / `official`，`direct_key` 部分唯一索引保证 1:1 幂等）、成员
  （role / status / `last_read_seq` / `muted_until`）、消息（会话内 `seq` 唯一、`client_msg_id` 幂等唯一、`attachment_id`
  唯一（附件表与上传下载在步骤 2 接入））、账号级事件游标与事件流、账号级限制、日配额（预留附件字节 / 个数列）、举报
  （`message_snapshot` 快照 + 重复待处理唯一索引）。
- **用户侧端点**（强制用户 Bearer，`/api/v1/im` 前缀纳入 `authMiddleware`）：
  `POST/GET /api/v1/im/conversations`、`GET/PATCH/DELETE /api/v1/im/conversations/{conversationId}`、
  `POST /api/v1/im/conversations/{conversationId}/members`、`DELETE .../members/{userId}`、`PUT .../members/{userId}/role`、
  `POST/GET /api/v1/im/conversations/{conversationId}/messages`、`POST .../messages/{messageId}/recall`、
  `POST .../read`、`GET /api/v1/im/sync`、`POST /api/v1/im/reports`、`GET /api/v1/im/reports/{reportId}`、
  `GET /api/v1/im/users/search`、`GET /api/v1/im/users/{userId}`、`PUT /api/v1/me/devices/{deviceId}/push-token`。
- **行为要点**：1:1 创建幂等（已存在返回 200 `created=false`）；群聊创建 / 邀人 / 移除 / 退群 / 角色与群主转让 /
  改群名头像公告都会写 `system` 消息（`payload.event`）并同事务扇出 `im_user_events`；群成员上限默认 200；
  owner 退群自动转给最早加入的 active 成员，无其它成员则会话 `dissolved`；发送消息按 `clientMessageId` 幂等（重复返回 200 既有消息），
  会话内 `seq` 由事务内 `UPDATE ... last_seq = last_seq + 1 RETURNING` 分配（并发不重复），发送者本人 `last_read_seq` 随发送推进；
  撤回窗口默认 2 分钟（超时 409 `RECALL_WINDOW_EXPIRED`，撤回清空正文并保留行）；已读位 `GREATEST` 单调且不超过 `lastSeq`，
  向本人账号发 `conversation.read` 事件（多端同步）；`/im/sync` 游标缺省返回当前游标与空事件，`cursor` 早于事件保留期或存在
  序号缺口时返回 `resyncRequired=true`；举报落 `im_reports` 并写 `im.report_created` 审计（不含正文）；`push-token` 同事务清旧绑定。
- **步骤 1 边界**：文本审核 Provider 默认放行（`internal/moderation.PassProvider`），步骤 3 接入本地关键词规则；
  官方账号 / 管理端 IM 接口 / Web 运营页 / 实时投递 / 离线推送 / 客户端 SQLite 缓存在后续步骤实现。
- **集成测试**：`internal/httpapi/im_integration_test.go`（真实 PostgreSQL，需 `KEPCUP_CONNECT_TEST_PG_DSN`）覆盖 1:1 幂等、
  群权限与群主转让 / 成员上限 / 系统消息、并发同会话 `seq` 不重复、`clientMessageId` 幂等、游标增量与多端、已读位单调、
  日配额与限流、举报落表、推送令牌、禁言 / 封禁、撤回窗口与附件消息。

## IM 用户搜索与名片（阶段 C）

- **端点**：`GET /api/v1/im/users/search?q=&limit=&cursor=`（operationId `searchImUsers`）与
  `GET /api/v1/im/users/{userId}`（operationId `getImUserProfile`）；均要求用户 Bearer，`im.enabled=false` 时 503 `IM_DISABLED`。
- **匹配**：`q` trim 后 2–32 字符（否则 400 `INVALID_REQUEST`）；昵称 `displayName` 不区分大小写子串匹配（`ILIKE`，`%` `_` `\` 按字面量转义）；
  `q` 只含数字（可带前导 `+` 及空格 / 连字符 / 括号 / 点分隔）且数字 ≥ 4 位时参与手机号匹配——`+` 开头按 E.164 精确，纯数字按手机号后缀
  （至少 4 位，如后 4 位）。只返回 `status=active` 且 `deleted_at IS NULL` 的用户并排除请求者本人。
- **响应**：`{items: [{userId, displayName, avatarUrl, phoneMasked?}], nextCursor}`；`phoneMasked` 沿用 `Identity.phoneMasked` 脱敏格式
  （如 `+86 138****1234`，无手机号省略）；不返回手机号原文 / 邮箱 / bio。名片不存在 / 非 active / 已删除 404 `USER_NOT_FOUND`。
- **分页**：稳定排序 `lower(display_name) ASC, id ASC` + 不透明 `cursor`（键集）；`limit` 默认 20（1–50）；非法 cursor 400 `INVALID_REQUEST`。
- **限流**：每用户每分钟 `im.quota.search_rate_per_minute`（默认 30，`KEPCUP_CONNECT_IM_SEARCH_RATE_PER_MINUTE`，进程内固定窗口，单实例），
  超限 429 `IM_RATE_LIMITED` + `Retry-After` + `details.retryAfterSec`。
- **群管理复核**：建群 / 群改名头像公告 / 邀请 / 移除 / 角色与群主转让 / 退群 / 群上限 200 / 系统消息均已实现且与契约对齐
  （本阶段补齐契约中的群成员上限、权限与禁言封禁错误说明，以及 `sendMessage` 的 video / voice 说明）；未新增群管理端点。
- **集成测试**：`internal/httpapi/im_users_integration_test.go`（真实 PostgreSQL）覆盖昵称 / 手机号搜索与掩码、LIKE 通配符转义、
  `q` / `limit` / cursor 校验、排除自己与 suspended / deleted、游标分页不重不漏、限流 429 与 `im_settings` 覆盖、名片 404 / 无手机号省略、未登录 401、IM 关闭 503。

## IM 附件（阶段 2 步骤 2）

- **存储配置**（`KEPCUP_CONNECT_ATTACHMENT_*`，见 `deploy/connect.env.example`）：`ATTACHMENT_STORE=oss|local`（默认 `oss`；
  正式与本地 dev 用 `oss`，`local` 仅自动化测试 / 无桶调试）。`store=oss` 必填 `ATTACHMENT_OSS_ENDPOINT` / `_BUCKET` / `_REGION` /
  `_ACCESS_KEY_ID` / `_ACCESS_KEY_SECRET`（`_PREFIX` 可空），缺项在 `ValidateForServe` 与构造期 fail-closed，错误只列环境变量名；
  `ATTACHMENT_OSS_PUBLIC_DOMAIN`（可空）为预签名下载 URL 使用的 OSS 自定义公网域名（接受裸域名或 `http(s)://` 域名，规范化为 `scheme://host`；
  拒绝 path/query/userinfo，生产仅允许 https；未配置沿用桶默认域名，仅 `store=oss` 生效）；
  Bucket 必须私有读写（`Check` 校验 ACL 为 private）；对象 key `im/<yyyy>/<MM>/<attachmentId>`（不含扩展名，加 `_PREFIX`）。
  `local` 根目录 `ATTACHMENT_LOCAL_DIR`（默认 `./data/attachments`，写临时文件 → fsync → rename、文件 0600 目录 0700），
  不提供预签名 URL（下载端点返回 503 `ATTACHMENT_STORE_UNAVAILABLE`）。
  其余默认：`DOWNLOAD_URL_TTL=300s`（30s–3600s）、`MAX_IMAGE_BYTES=10MiB`、`MAX_FILE_BYTES=50MiB`、
  `KEPCUP_CONNECT_IM_MAX_VIDEO_BYTES=100MiB`、`KEPCUP_CONNECT_IM_MAX_VOICE_BYTES=10MiB`、
  `ATTACHMENT_IMAGE_ORIGINAL_RETENTION=720h`（原图 / 原视频保留期，默认 30 天，下限 24h 且须为整天 / 24h 整数倍；可被 DB 设置覆盖）、
  `ALLOWED_IMAGE_MIME=image/jpeg,image/png,image/webp,image/gif`、
  `ALLOWED_FILE_EXTENSIONS=pdf,doc,docx,xls,xlsx,ppt,pptx,txt,md,csv,zip,rar,7z,mp3,mp4,mov,webm,m4v,wav,m4a,ogg,aac`、
  `DAILY_BYTES_PER_USER=100MiB`、`MAX_PENDING_PER_USER=20`、`ORPHAN_TTL=24h`。
- **迁移 `0009_im_attachments` + `0016_im_media_variants`**：`im_attachments` 只存元数据与对象 key（`uploader_user_id` / `conversation_id` / 可空 `message_id` /
  `object_key` 唯一 / `file_name` / `mime` / `size_bytes` / `sha256` / `width` / `height` / `status` ∈ uploaded|bound|deleted；
  0016 新增 `media_type` ∈ image|video|audio|file、`thumb_*` / `preview_*` 衍生对象元数据、`variant_status` ∈ none|pending|ready|failed、
  `original_deleted_at`），`message_id` 部分唯一；`im_messages.attachment_id` 补外键到 `im_attachments`；二进制绝不入 PostgreSQL。
- **上传** `POST /api/v1/im/conversations/{conversationId}/attachments`（multipart 字段 `file`，经 connect 中转）：
  校验 `im.enabled` → 成员 / 禁言封禁 / 会话 active → 文件名去路径与类型预判 → 分钟 / 小时限流 → 流式读取到临时文件
  （`http.MaxBytesReader` 按类型封顶 + 服务层限额，超限 413 `ATTACHMENT_TOO_LARGE`）并计算 SHA-256 → 图片嗅探与
  `ALLOWED_IMAGE_MIME` 一致并解析宽高（JPEG / PNG / GIF / WebP）或文件扩展名白名单（不符 415 `ATTACHMENT_TYPE_NOT_ALLOWED`）→
  写对象存储 → 单事务原子校验 / 递增日上传字节与未绑定附件数（超限 429 `ATTACHMENT_QUOTA_EXCEEDED`）并落 `im_attachments`
  （`media_type`：image / video / audio / file；`variant_status`：image / video 先 pending，其余 none）；落库失败尽力删除已上传对象。
  图片按 OSS 在线处理（`GetObject` + `x-oss-process=image/resize,m_lfit,w_24,h_24/format,webp/quality,q_50` 与
  `w_1280,h_1280/format,webp/quality,q_80`，读取处理结果后 `PutObject` 落盘，不依赖 `sys/saveas`）预生成
  `…/<id>.thumb` / `…/<id>.preview` 两份衍生对象；视频尝试 `video/snapshot,t_1000,f_jpg,w_480,h_480` 在线截帧后 `PutObject`
  存首帧封面；local 实现用纯 Go 缩放图片（统一 jpeg）、不支持视频截帧。上传时写入对象 `Content-Type` 元数据。
  衍生生成超时 / 失败只回滚衍生对象并把 `variant_status` 标为 `failed`，上传仍成功并按原图直链降级。
- **下载** `GET /api/v1/im/attachments/{attachmentId}?variant=thumb|preview|original`：鉴权换取短时效预签名 GET URL（不代理二进制），
  会话 active 成员或上传者本人；默认 `original`。返回兼容字段 `{url, expiresAt, fileName, mime, sizeBytes, sha256}` 及
  `{variant, mediaType, state: full|placeholder, degraded, originalExpiresAt, originalDeletedAt, variants: {thumb?, preview?, original?}}`；
  预签名仅附 `response-content-disposition`（图片 / 视频 / 音频 `inline`，其它文件 `attachment`；真实 OSS 桶会以
  400 拒绝 `response-content-type` 覆写，响应 Content-Type 由上传时写入的对象元数据提供；OSS 默认域名对 image/* 响应会
  附加 `x-oss-force-download: true` 强制下载，属 OSS 安全策略，需自定义域名才可浏览器内联预览）；
  `deleted` / 不存在统一 404 `ATTACHMENT_NOT_FOUND`，非成员 403 `NOT_CONVERSATION_MEMBER`；请求变体不存在且无可降级对象
  404 `ATTACHMENT_VARIANT_NOT_FOUND`。原图已由服务端清理后：`state=placeholder`、`degraded=true`、`originalDeletedAt` 有值、
  `variants.original` 省略，保留的 `thumb` / `preview` 仍签发（请求 `original` 时 `url` 降级为 thumb / preview，绝不返回 500；
  无衍生对象时返回占位符元数据）。衍生生成失败（`variant_status=failed`）请求 `thumb` / `preview` 时降级原图直链 `degraded=true`。
- **消息绑定**：`sendMessage` 支持 `messageType` ∈ text / image / video / voice / file / system（用户只能发前五类）；
  `image` / `video` / `voice` / `file` 必带 `attachmentId`（`text` 可作 caption / 转写文本 ≤500 字符），且附件 `media_type` 必须匹配
  （image→image、video→video、voice→audio、file 任意）；`voice` 可带 `payload={durationMs}`（1–60000 ms，存 `im_messages.payload` 并在消息 / 同步事件返回）。
  校验同会话、上传者本人、`status=uploaded`；同事务 `im_attachments` 置 `bound` 并回填 `message_id`，重复绑定 409 `ATTACHMENT_ALREADY_BOUND`；
  消息列表 / 详情 / 同步事件返回 `attachment` 元数据（含 `mediaType`、`variantStatus`、`originalExpiresAt`、`originalDeletedAt`、`thumb` / `preview`）；
  撤回时附件置 `deleted`（后续换取下载 URL 404，原文件 + 衍生对象由 `jobs purges` 物理删除）。
- **测试**：`internal/httpapi/im_attachment_integration_test.go`（local 存储 + mock 预签名：上传 → 绑定 → 成员换取 200 / 非成员 403 /
  上传者预览 / 413 / 415 / 429 / 409 / 撤回后 404 / 孤儿清理删除对象 / PostgreSQL 不含二进制）；
  `internal/blob/*_test.go`（mock OSS 验证 Put / Delete / Exists / PresignGet 参数与签名、缺配置 fail-closed、local 原子写入）。

## IM 群会话头像

- **端点**：`POST /api/v1/im/conversations/{conversationId}/avatar`（operationId `uploadConversationAvatar`，Bearer，`multipart/form-data` 字段 `file`）上传 / 更换群头像，成功 200 返回更新后的 `ImConversation`（含最新 `avatarUrl`）；`GET /api/v1/im/conversations/{conversationId}/avatar`（operationId `getConversationAvatar`，公开无需 Bearer，`authMiddleware` 放行该 GET 路径）直接回源头像二进制（`image/png` / `image/jpeg`，`Cache-Control: public, max-age=3600`）。
- **权限与校验**：仅群聊（direct / official 400 `INVALID_REQUEST`）的 owner / admin（普通成员 403 `NOT_GROUP_ADMIN`，非成员 403 `NOT_CONVERSATION_MEMBER`，不存在 404 `CONVERSATION_NOT_FOUND`，已解散 409 `CONVERSATION_DISSOLVED`，禁言 / 封禁 403 `IM_MUTED` / `IM_BANNED`）；按内容嗅探仅接受 PNG / JPEG（与用户头像一致，声明的图片 Content-Type 须与嗅探一致），宽高 ≤2048，单文件上限复用 `KEPCUP_CONNECT_ATTACHMENT_MAX_IMAGE_BYTES`（默认 10MiB）；错误码沿用 IM 附件约定：413 `ATTACHMENT_TOO_LARGE`（`details.maxBytes`）、415 `ATTACHMENT_TYPE_NOT_ALLOWED`、503 `ATTACHMENT_STORE_UNAVAILABLE` / `IM_DISABLED`。
- **存储与事件**：对象 key 为确定性 `im/avatars/{conversationId}/avatar`（重复上传覆盖旧对象，无逐次变更孤儿）；成功后 `im_conversations.avatar_url` 写公开地址 `{PUBLIC_BASE_URL}/api/v1/im/conversations/{conversationId}/avatar?v=<毫秒时间戳>`，同事务写 `group_avatar_updated` system 消息并扇出 `conversation.updated` 事件（与 `PATCH` 的 `avatarUrl` 同一链路；`PATCH` 的 ≤1024 字符串字段保持兼容）。`im.enabled=false` 时公开读取同样 503 `IM_DISABLED`。
- **清理**：`jobs purges` 新增 `im_conversation_avatars` 步骤：对 `type=group`、`status=dissolved`、`avatar_url` 非空且 `updated_at < now - retention` 的会话先删除确定性头像对象，成功后置空 `avatar_url`；删除失败计入 `Failed` 留待下轮重试。
- **未做**：Web Console 暂无群头像上传 / 设置入口（仅官方账号表单有 `avatarUrl` 输入）。
- **测试**：`internal/httpapi/im_conversation_avatar_integration_test.go`（上传 / 更新 / 公开读取 / 权限 / 校验 / 已解散 / IM 关闭 / 存储不可用）与 `internal/purge/purge_test.go`（`TestRunPurgesDissolvedConversationAvatars`）。

## IM 审核 / 举报 / 官方账号 / 运营管理（阶段 2 步骤 3）

- **迁移**：`0010_im_moderation` 新增 `im_moderation_records`（provider / phase pre|post / decision pass|review|block / labels / reason / latency_ms / 脱敏 raw）并对 `0008` 已建的 `im_reports` 做幂等增量补齐（`message_snapshot` / `resolved_*` / 重复待处理唯一索引，不重复建表）；`0011_im_official_settings` 新增 `im_official_accounts`（name 唯一）与 `im_settings`（运行期覆盖键值，jsonb）。
- **审核配置**（`KEPCUP_CONNECT_MODERATION_*`，见 `deploy/connect.env.example`）：一期仅 `MODERATION_PROVIDER=local`（其它值构造期报错，不做 `aliyun` 内容安全适配器）。规则来源：内置基础占位规则 + `LOCAL_KEYWORDS`（逗号分隔，`动作:词` 或 `词` 默认 block）+ `LOCAL_KEYWORDS_FILE`（每行 `动作:词`，动作 pass/review/block，`#` 注释）。文本先归一化（全角转半角、大小写折叠、去空白 / 标点 / 变体符号）再匹配；多规则命中取最高严重级（block > review > pass）。`MODERATION_TIMEOUT` 默认 3s；`MODERATION_FAIL_OPEN` 默认 true（调用失败降级到内置本地规则并记 warn），设 false 返回 503 `MODERATION_UNAVAILABLE`。
- **发送前 / 发送后审核**：开关 `im.moderation.pre_check_enabled`（默认开，来自生效设置）；输入为 text 正文或 image/file 的 caption（无 caption 不送审）。`block` 不扇出：写 `im_messages`（`audit_status=blocked`、`deleted_at` 置位、仅运维可见、不推进会话 lastMessage）、关联附件置 `deleted`、写 `im_moderation_records(phase=pre)` 与 `audit_log` `im.message_blocked`（metadata 只含 messageId / labels，不记正文），返回 400 `MESSAGE_BLOCKED`（`details` 只含 `labels` / `reason`）。`review` 正常发送（`audit_status=pending`）并记 pre 审核记录待人工复核；提交后异步执行 post 复核（自动化测试可同步）：命中 block 置 `audit_status=rejected`、软删、附件置 deleted、向成员扇出 `message.recalled`（`reason=audit`，快照正文清空）并写 post 记录；命中 pass 标记 passed；仍为 review 则保持 pending。`im.moderation.official_strict` 控制官方消息命中 block 是否同样拦截。
- **举报状态机**：用户举报仍写 `im_reports`（快照含消息正文与附件元数据 fileName / mime / sizeBytes）；管理端 `POST .../reports/{id}/claim` `pending → reviewing`（幂等），`POST .../reports/{id}/resolve` 在单事务内更新为 `action_taken|dismissed`（`pending` / `reviewing` 均可直达终态）、可选下架消息（软删 + 附件 deleted + `message.recalled` 事件）、可选禁言 / 封禁目标用户，写 `admin.im_report_resolved`（metadata 不含正文）；终态后再处理 409 `REPORT_ALREADY_RESOLVED`；重复待处理举报 409 `REPORT_DUPLICATE`。
- **禁言 / 封禁**：账号级 `im_user_restrictions` 状态机（`mute_until` / `banned_at` / `banned_until` 可空 = 永久；到期按时间即时恢复，封禁优先），执行点覆盖发消息、建会话、加成员、上传附件、改群信息；错误 403 `IM_MUTED`（details.muteUntil）/ `IM_BANNED`（details.bannedUntil）/ `TARGET_RESTRICTED`（拉被封禁用户入群 / 建会话）。管理端 mute / ban 体必须带 `reason`（≤500），写审计 `admin.im_user_muted` / `banned`（metadata 含 userId / reason / until）与 `admin.im_user_unmuted` / `unbanned`（幂等 204）；IM 封禁不改 `users.status`。
- **官方账号**：`/api/v1/admin/im/official-accounts` 列表 / 创建（name 唯一，重名 409 `OFFICIAL_ACCOUNT_NAME_TAKEN`）/ 更新（名称、头像、描述、启停）；`POST .../{id}/messages` 按 `targetUserIds`（去重，1–`IM_OFFICIAL_MAX_TARGETS`=500）逐目标懒创建 `type=official` 会话（`direct_key = official:{accountId}:{userId}`），写入消息（`sender_type=official`、`sender_official_account_id`）、会话 `last_seq`、`im_user_events` 与实时提示预留钩子，返回逐目标结果；账号停用 403 `OFFICIAL_ACCOUNT_DISABLED`；`im.official_messaging_enabled=false` 403 `OFFICIAL_MESSAGING_DISABLED`；官方消息默认记 pre 审核记录但不拦截（`im.moderation.official_strict=true` 时 block 拦截为 blocked 消息不投递）；用户不能向 official 会话发消息（400 `INVALID_REQUEST`）；审计 `admin.im_official_account_created` / `updated` / `admin.im_official_message_sent`（metadata 只含计数与账号 id）。
- **服务开关与配额**：环境变量 `KEPCUP_CONNECT_IM_*` 为默认值；管理端 `GET/PATCH /api/v1/admin/im/settings` 读写 `im_settings` 覆盖并返回生效值 + 来源（env / db；`PATCH` 审计 `admin.im_settings_updated`）。键：`im.enabled`、`im.group_create_enabled`、`im.official_messaging_enabled`、`im.push_enabled`、`im.moderation.pre_check_enabled`、`im.moderation.official_strict`、`im.quota.max_group_members` / `message_max_length` / `send_rate_per_minute` / `send_rate_per_hour` / `daily_message_limit` / `group_create_per_day` / `official_max_targets` / `search_rate_per_minute` / `history_limit_max` / `sync_limit_default` / `sync_limit_max`、`im.retention.image_original_days`（原图 / 原视频保留天数，默认 30，下限 1）；生效值 = DB 覆盖 ?? env 默认，读路径 5 秒本地缓存（写入后立即失效）。`im.enabled=false` 时用户侧 `/api/v1/im/*` 统一 503 `IM_DISABLED`，管理端仍可用。`KEPCUP_CONNECT_CENTRIFUGO_HTTP_API_URL` / `_HTTP_API_KEY` 已在步骤 4 接入（见下节）。
- **管理端 IM 端点**（`AdminBearerAuth`，全部写操作写 `audit_log` 带 IP / UA）：会话列表 / 详情（含成员与最近消息）、消息列表 / 详情（含附件元数据 / 审核记录 / 关联举报数）/ 下架（软删 + 附件 deleted + 事件 + `admin.im_message_deleted`）、附件查看换取预签名 URL（`admin.im_attachment_downloaded`，metadata 含 attachmentId / conversationId / messageId / urlExpiresAt）、举报列表 / 详情 / 认领 / 处置、审核记录列表、禁言封禁列表与解除、官方账号 CRUD 与发送、设置读写。用户令牌与管理端令牌互不通用。
- **测试**：`internal/httpapi/im_moderation_admin_integration_test.go`（真实 PostgreSQL）覆盖审核 block / review / post 复核（含附件 caption）、举报状态机与重复举报、禁言封禁到期与 403 错误码、官方账号懒建会话与发送、settings 开关与审计、管理端附件下载换取预签名 URL 与审计（metadata 含 urlExpiresAt）、附件下架联动 deleted、用户 / 管理端令牌互不通用；`internal/moderation/local_test.go` 覆盖规则归一化 / 文件与 env 解析 / 非法配置 fail-closed。

## IM 实时投递与离线推送（阶段 2 步骤 4）

- **迁移 `0012_im_push`**：`im_push_jobs`（推送 outbox：`id` / `user_id` / `device_id` / `message_id` / `conversation_id` / `payload jsonb` / `status` ∈ pending|sent|failed|dropped / `attempts` / `next_attempt_at` / `last_error` / `created_at` / `sent_at`；索引 `(status, next_attempt_at)`、`(created_at)`）；设备推送令牌复用 `devices.push_token` / `push_token_updated_at`。
- **Centrifugo HTTP API 客户端**（`internal/realtime`）：`KEPCUP_CONNECT_CENTRIFUGO_HTTP_API_URL` + `_HTTP_API_KEY`（`Authorization: apikey <key>`，3s 短超时）。`publish` 向 `user:{userId}` 发同步提示 `{"type":"sync","cursor":N}`（不含正文与附件 URL）；`disconnect` 按 user（可选 device_id / session_id）断开连接。未配置 URL 或 KEY 时降级 noop、不报错；调用失败只记日志不阻断主流程。
- **Centrifugo v6 配置与订阅校验链路**（步骤 8 实测）：`deploy/centrifugo/config.json` 提供配置样例（compose 的 `centrifugo` 服务用 `profiles: ['realtime']` 可选启用）：频道命名空间 `user`（`user:{userId}` 按 `:` 划分命名空间）需 `subscribe_proxy_enabled: true`；`channel.proxy.subscribe` 指向 connect 的 `/internal/centrifugo/subscribe-check`（compose 内 `http://connect:8080/...`，同机部署 `http://127.0.0.1:8080/...`），`include_connection_meta: true` 把连接 `meta`（`device_id` / `sv` / `sid`）转发给校验端点，`http.static_headers` 注入 `Authorization: Bearer <KEPCUP_CONNECT_CENTRIFUGO_PROXY_SECRET>`（compose 用环境变量 `CENTRIFUGO_CHANNEL_PROXY_SUBSCRIBE_HTTP_STATIC_HEADERS`）。客户端连接后显式订阅个人频道 → Centrifugo 回调订阅校验 → 允许后建立订阅并投递同步提示；吊销设备 / 会话后旧 token 再订阅被拒（如 `device_revoked`），在线连接由 HTTP API `disconnect` 立即断开。
- **消息提交后 best-effort 投递**（`internal/im`，`context.WithoutCancel` + 5s 超时）：向各 active 成员账号发布 sync 提示；当 `PUSH_PROVIDER!=none` 且 `im.push_enabled` 为真时，为接收者的活跃且带 `push_token` 设备写 `im_push_jobs`（排除发送者发起设备；群聊排除发送者账号；`system` 消息不写；无 token / 已吊销设备不写）。
- **订阅校验内部端点** `POST /internal/centrifugo/subscribe-check`（不入公开 OpenAPI；共享密钥 `KEPCUP_CONNECT_CENTRIFUGO_PROXY_SECRET`，`Authorization: Bearer <secret>`，未配置时 fail-closed 503）：支持原始 connect token 字符串、claims 对象，以及真实 Centrifugo subscribe proxy 的形态 `{client, user, channel, meta}`（`meta` 来自连接 JWT 的 `meta` claim，含 `device_id` / `sv` / `sid`，无 `token` 时以 `user` + `meta` 核对；两者都缺返回 403 `missing_token_or_meta`）；核对 ① 频道归属 `sub`（只允许 `user:{sub}`）② `device_id` 对应设备属于该用户且未吊销（缺失即拒）③ 用户 `active` 且 `security_version` 等于 `sv` ④ `sid` 会话 `active` 且未过期。允许返回 `{"result":{}}`，拒绝返回 HTTP 200 + `{"error":{"code":403,"message":"<reason>"}}`（Centrifugo 将 reason 作为订阅错误返回客户端，如 `channel_not_allowed` / `device_revoked`）。
- **吊销即时断开**：`DELETE /api/v1/me/devices/{deviceId}`、`DELETE /api/v1/me/sessions/{sessionId}`、`POST /api/v1/admin/users/{userId}/revoke-sessions`、账号 `suspended` / `deleted` 在 DB 吊销提交后 best-effort 调 Centrifugo `disconnect`（未配置降级）。
- **离线推送**（`internal/push`）：`Provider` 接口（`Notification`、`ErrUnregistered`）、`none`（默认 noop）与 `apns`（HTTP/2 + ES256 provider JWT，`.p8` 私钥 / Key ID / Team ID / topic / environment，可注入 HTTP client 与时钟；缺凭据构造期 fail-closed；410 / BadDeviceToken / Unregistered 映射 `ErrUnregistered`）。配置：`KEPCUP_CONNECT_PUSH_PROVIDER=none|apns`、`_PUSH_PREVIEW`（默认 false：统一「你收到一条新消息」；true：摘要截断脱敏，图片 `[图片]`、文件 `[文件] <fileName>`）、`_PUSH_WORKER_ENABLED`（默认 true）、`_PUSH_MAX_ATTEMPTS`（默认 5）、`KEPCUP_CONNECT_APNS_KEY_ID` / `_TEAM_ID` / `_PRIVATE_KEY_PATH` / `_TOPIC` / `_ENVIRONMENT`（默认 production）/ `_ENDPOINT`（可选）。
- **推送 worker**：随 `serve` 启停；每 2 秒 `FOR UPDATE SKIP LOCKED` 批取 100，成功 `sent`，失败按 2^n 秒指数退避重试到 `MAX_ATTEMPTS`，超限 `failed`，`ErrUnregistered` → `dropped` 并清空该设备 `push_token`；终态（sent / failed / dropped）且超 24h 的记录由 `jobs purges` 清理。
- **测试**：`internal/realtime/centrifugo_test.go`（httptest 假 Centrifugo：publish / disconnect 请求与失败降级、noop）、`internal/push/push_test.go`（noop / 凭据 fail-closed / ES256 JWT 校验 / 410 映射）、`internal/push/worker_test.go`（真实 PostgreSQL：指数退避与 max attempts、410 清 token、成功 payload 仅含 id 与 cursor、跳过已吊销设备）、`internal/httpapi/im_realtime_push_integration_test.go`（真实 PostgreSQL + 假 Centrifugo：sync 提示不含正文与 URL、发布失败不阻断、provider=none 不写任务、群聊排除发送者与预览规则（文本 / 图片 / 文件）、subscribe-check 全部分支、四类吊销触发 disconnect）。

## 阶段 2 步骤 8：阶段 1 遗留硬化与运行期清理（2026-12-29）

- **管理端独立签名密钥**：`KEPCUP_CONNECT_ADMIN_JWT_PRIVATE_KEY_PATH`（Ed25519 PKCS#8 PEM）+ `KEPCUP_CONNECT_ADMIN_JWT_KEY_ID`（默认 `kepcup-connect-admin-1`）；生产 `ValidateForServe` 必填（缺项 fail-closed），本地 dev 可留空（进程内临时密钥，`admin login` CLI 仍需显式配置私钥路径）；与用户私钥同路径或同 kid 在配置校验期直接拒绝；`admin.AdminJWTConfig` 不继承用户 `JWT_ADDITIONAL_PUBLIC_KEYS`。
- **迁移 `0013_ops_hardening`**：`audit_log (created_at)` 索引（`admin_sessions` 复用 0006 `admin_sessions_expires_at_idx`）。
- **`jobs purges` 扩展**（`--audit-retention` 默认 180d / 下限 30d；`--im-event-retention` 默认取 `KEPCUP_CONNECT_IM_EVENT_RETENTION`）：
  `admin_sessions`（过期超 `--retention`）、`audit_log` 与 `im_moderation_records`（超 `--audit-retention`）、`im_user_events`（超 IM 事件保留期）、
  `im_push_jobs`（终态且超 24h）、`im_user_usage_daily`（`day < current_date - 90`）、`im_attachments`（孤儿 / deleted 对象删除逻辑不变）。
- **真实 Centrifugo v6 联调（`centrifugo/centrifugo:v6.10.5`，临时环境已清理）**：
  - 签发令牌 → ws 连接 → 显式订阅 `user:{id}`（经 `proxy_subscribe` 回调 `/internal/centrifugo/subscribe-check`，连接 `meta` 核对设备 / sv / 会话）→ 发消息收到 `{"type":"sync","cursor":N}` 提示 → `/api/v1/im/sync` 拉取增量；
  - 越权订阅他人频道被 proxy 拒绝（403 `channel_not_allowed`）；吊销设备后在线连接被 HTTP API `disconnect` 断开，旧 connect token 重新连接后订阅被拒（403 `device_revoked`）；移除群成员后不再收到该群消息的 sync 提示与增量事件；
  - 附件端到端（`ATTACHMENT_STORE=oss` + 本机 mock OSS 端点，无真实阿里云凭据）：上传 → 发送 file 消息 → 接收方换取预签名 URL（`kepcup-test.*` 桶域名、Signature / Expires / response-content-disposition / response-content-type）→ 直连下载 200 / Range 206、字节与 sha256 一致；
  - 管理端：CLI `admin create` + `admin login` 用独立密钥签发（header kid `kepcup-connect-admin-*`），管理端 API 200、用户 API 401；用户 token 调管理端 API 401。
- **未覆盖**：真实阿里云 OSS 桶对象上传下载（无凭据，仍用 mock OSS 端点验证）；真实 APNs（无凭据，noop 降级）；Centrifugo 在阿里云轻量应用主机上的实际部署与 wss TLS 终接（仅提供配置样例与部署说明，本地 compose 实测）。

## Centrifugo 部署（本地 compose / 阿里云轻量应用主机）

- **本地调试**：`cd deploy && docker compose --profile realtime up --build`（`centrifugo/centrifugo:v6.10.5`，配置 `deploy/centrifugo/config.json`，HTTP 8000）。connect 侧配置
  `KEPCUP_CONNECT_CENTRIFUGO_WS_URL=ws://localhost:8000/connection/websocket`、`KEPCUP_CONNECT_CENTRIFUGO_TOKEN_SECRET`、
  `KEPCUP_CONNECT_CENTRIFUGO_HTTP_API_URL=http://localhost:8000/api`、`KEPCUP_CONNECT_CENTRIFUGO_HTTP_API_KEY`、`KEPCUP_CONNECT_CENTRIFUGO_PROXY_SECRET`（与 compose 中的 `CENTRIFUGO_*` 占位值一致，真实环境替换为随机密钥）。
- **生产（阿里云轻量应用主机单机）**：Centrifugo 与 connect 同机部署（或容器网络互通），对客户端暴露 `wss://`（前置 TLS 终止 / 反代 WebSocket）。以 `deploy/centrifugo/config.json` 为基础，通过环境变量注入（不要在仓库里写真实密钥）：
  - `CENTRIFUGO_CLIENT_TOKEN_HMAC_SECRET_KEY` = connect `KEPCUP_CONNECT_CENTRIFUGO_TOKEN_SECRET`
  - `CENTRIFUGO_HTTP_API_KEY` = connect `KEPCUP_CONNECT_CENTRIFUGO_HTTP_API_KEY`
  - `CENTRIFUGO_CHANNEL_PROXY_SUBSCRIBE_ENDPOINT=http://127.0.0.1:8080/internal/centrifugo/subscribe-check`
  - `CENTRIFUGO_CHANNEL_PROXY_SUBSCRIBE_HTTP_STATIC_HEADERS={"Authorization":"Bearer <KEPCUP_CONNECT_CENTRIFUGO_PROXY_SECRET>"}`
  - `CENTRIFUGO_CHANNEL_PROXY_SUBSCRIBE_INCLUDE_CONNECTION_META=true`（配置样例已含 `include_connection_meta: true`）
  - connect 侧：`KEPCUP_CONNECT_CENTRIFUGO_WS_URL=wss://<realtime 域名>/connection/websocket`（生产 `ValidateForServe` 要求 wss://）、
    `KEPCUP_CONNECT_CENTRIFUGO_HTTP_API_URL=http://127.0.0.1:8000/api`、`KEPCUP_CONNECT_CENTRIFUGO_HTTP_API_KEY`、`KEPCUP_CONNECT_CENTRIFUGO_PROXY_SECRET`
  - 注意：`channel.namespaces` 的 `user` 命名空间需 `subscribe_proxy_enabled: true`（样例已配置）；Centrifugo 仅转发提示、不做持久化，单机内存引擎即可；配置与密钥只走部署环境注入，不入库不入仓。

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
  管理端 access token 使用独立 Ed25519 签名密钥与独立 `kid`（`KEPCUP_CONNECT_ADMIN_JWT_PRIVATE_KEY_PATH` / `_KEY_ID`，管理端公钥不进用户 JWKS），
  issuer / audience 也追加 `-admin` 后缀，与用户令牌双重隔离。
- 上线前合规：手机号实名、文本审核、举报、隐私政策、ICP / 公安备案。
