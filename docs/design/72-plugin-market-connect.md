# 72 插件市场迁入 Connect（一期索引迁移 + 二期投稿 / 加密分发 / 托管年费）

> 状态：方案与契约已定，地基已落（迁移 0022、OpenAPI 契约、`internal/pluginmarket` 骨架与加密容器实现）；业务实现待并行补齐。
> 用户拍板（2026-12-30，2026-12-31 修订域名策略）：
> 1. 信任根：由 Connect 直接下发索引，不再使用 Ed25519 签名索引。
> 2. 加密包格式：外层 AES-256-GCM 分块容器（不用 ZIP AES），格式由本设计定。
> 3. 插件包上限 200MiB（209715200 字节），客户端经预签名 PUT 直传 OSS，不经 Connect 中转。
> 4. 「我的」tab 与「设置」同组、位于 tab 条右端相邻展示（DOM 顺序与方向键循环仍在「设置」左侧；客户端改动）。（2027-01-01 变更：扩展中心「我的」tab 已移除，内容迁到 设置 → KepCup Connect → 我的插件）
> 5. 本期不做注册用户认证：投稿按注册用户主体，官方插件 `tier=verified`、社区投稿 `tier=community`，不提供认证标记。

## 1. 现状与目标

- 迁入前官方市场现状：`https://dl.kepcup.com/plugins/v1/index.json` + `index.json.sig`（Ed25519），内容寻址包 `{downloadUrl}` 在 Cloudflare R2；无后端服务、无下载统计、无 README / 截图分发；客户端每日拉取索引并验签、防回滚。迁入后该地址保留冻结的最后一版（不更新），新版客户端直连 Connect。
- 迁入 Connect 的目标：
  - 一期：Connect 直接下发索引 / 详情 / 包下载 / 媒体，**新版客户端直接切换到 Connect 域名**（不再经过旧域名 / 反代），旧 `dl.kepcup.com/plugins/v1/` 保留冻结运行一段时间只服务旧版客户端（不再更新）；已安装插件 `endpointId` 以别名兼容；导入既有官方条目。
  - 二期：注册用户在「我的」页签投稿、编辑、撤回投稿、自主下架、投稿新版本（2027-01-01 起该入口为 设置 → KepCup Connect → 我的插件，扩展中心不再有「我的」tab）；管理员审核上架 / 下架 / 销毁；加密插件（密码解锁）；README 与截图媒体服务端转存 OSS + 临时令牌访问；加密分发插件收 300 元/年托管年费（Jeepay）。
- Connect 现状缺口（已核对代码）：无插件 / 投稿 / 订单表与接口；扩展中心无「我的」tab，市场卡片仍有直接安装按钮，详情页不展示 README。

## 2. 关键约束与兼容性

### 2.1 官方端点、`endpointId` 与旧服务冻结

- **新版客户端直连 Connect**：`PLUGIN_INDEX_BASE_URL = https://connect.yihu.team/api/v1/plugins`，索引 `{base}/index`（即 `/api/v1/plugins/index`），详情 `{base}/{encodeURIComponent(id)}`。官方端点不验签、不拉 `index.json.sig`，保留 `generatedAt` 严格递增棘轮（见 §2.2）。
- **旧服务端保留但冻结**：`https://dl.kepcup.com/plugins/v1/` 维持为纯静态托管，继续提供最后一版签名索引 `index.json` + `index.json.sig`，**不再更新**，只服务仍指向旧域名的旧版客户端（≤ v0.6.35 仍验签；v0.6.36 直连旧域名且不验签，看到的也只是冻结的旧条目；v0.6.37 起直连 Connect）。`dl.kepcup.com` Worker 不承担插件市场反代，恢复为纯静态资源。
- **`endpointId` 兼容别名**：已安装官方插件行的 `marketplace` 曾记录旧域名 `https://dl.kepcup.com/plugins/v1`。新版 `endpointId()` 返回 Connect 基址；`matchesEndpointId(stored)` 在官方端点下把旧域名值视为当前官方端点的别名（自建端点不享受别名），保证升级后已装插件的更新检查、撤销、更新与重装正常。旧行不改写，下一次更新写入新 endpointId；官方端点判断只认这两个值，其它地址仍按「另一个市场」处理。
- 客户端 `SignedIndexSync` 有 `generatedAt` 严格递增棘轮：新索引 `generatedAt` 必须 **大于** 本地已采纳值，否则被拒绝。
  - Connect 生成索引时 `generatedAt = now_ms`，并保证严格大于 `plugin_market_state.last_generated_at`（单行表）；任何一次发布/下架/审核通过都会推进 `generatedAt`。
  - 从旧静态索引切换时：先导入线上最后一条 `index.json` 的条目，把 `last_generated_at` 初始化为线上最后一条的 `generatedAt`，Connect 首次下发必须晚于它（`max(now_ms, last_generated_at + 1)`）。
- 一期索引不允许条目版本回滚：同一插件的新版本必须 semver 递增（见 §4.3）。

### 2.2 信任根改为 Connect 直接下发（客户端改造）

Connect 不再签发 `index.json.sig`，索引响应直接为 JSON，且不再校验 Ed25519 签名。客户端需要改：

1. 官方端点（`official`）直连 Connect：索引请求 `{PLUGIN_INDEX_BASE_URL}/index`，详情请求 `{PLUGIN_INDEX_BASE_URL}/{encodeURIComponent(id)}`；跳过 `index.json.sig` 拉取与验签，但 **保留 `generatedAt` 严格递增棘轮**（这是防回滚的关键，不可删）；自定义端点仍走 `{base}/index.json` 签名索引，逻辑不变。
2. 索引 envelope 保持 `{version:1, generatedAt, entries, revoked}`，Connect 额外返回 `keyId: "connect-direct"` 仅用于兼容旧 Zod 解析（`keyId` 客户端改为可选并忽略；不再读 `PLUGIN_INDEX_PUBLIC_KEYS` 验签）。
3. 条目新增 `encrypted: boolean`（默认 `false`）；旧客户端不识别该字段时按未加密处理（需要客户端发版支持加密包，见 §7）。
4. 索引 HTTP 响应头：`Cache-Control: public, max-age=300`；客户端拉取失败按现有 1 小时重试、3 天算过期。索引体积 / 条目上限沿用 `PLUGIN_INDEX_MAX_BYTES=8MiB` / `PLUGIN_INDEX_MAX_ENTRIES=5000`。
5. 官方端点 `downloadUrl` 统一指向 Connect：`/api/v1/plugins/{id}/versions/{version}/package`（绝对 URL 使用 `KEPCUP_CONNECT_PUBLIC_BASE_URL`，未配置时同源相对路径）。非加密包该端点 302 到 OSS 预签名；加密包需先 unlock。客户端下载通道必须跟随这条跨源 302（`createSafeFetch({ allowCrossOriginRedirects: true })`，只对下载通道开启：每一跳仍校验 https / 公网地址，只限 GET / HEAD，跨源那一跳剥离 `authorization` / `cookie` / `proxy-authorization`），否则会被 SSRF 守卫拒为 `OAUTH_INSECURE_ENDPOINT`。错误文案里的地址一律只留 origin + path（预签名 / 解锁令牌的 query 不进提示与会话）。

### 2.3 数据导入

- 提供一次性导入脚本/命令（实现阶段落 `cmd/connect` 或运维脚本）：读取线上 `index.json`，将每个条目写入 `plugins` / `plugin_versions`，官方条目 `owner_user_id=NULL`、`tier='verified'`、`status='published'`，包从原 R2 地址抓取后写入 Connect OSS（`plugins/{pluginId}/{version}/{sha256}.kepcup`）；同步 `revoked` 名单到 `plugin_market_revocations` 或 `plugins.revoked_*`。
- 导入时校验 `sha256` 与 `size`；`generatedAt` 棘轮初值按 §2.1 初始化。

## 3. 接口契约（详见 `packages/shared/src/connect/openapi.yaml`）

标签：公开接口 `Plugins`；用户接口 `Plugins`（BearerAuth）；管理端 `Admin`（AdminBearerAuth）。错误响应沿用现有 `ErrorResponse` 信封与 `BadRequest/Unauthorized/Forbidden/NotFound/Conflict/TooManyRequests/ServiceUnavailable/GatewayTimeout` 组件。

### 3.1 公开端点

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/v1/plugins/index` | 市场索引：`{version, generatedAt, keyId, entries, revoked}`；`Cache-Control: public, max-age=300`。条目对齐现有 `PluginIndexEntry`，新增 `encrypted`。 |
| GET | `/api/v1/plugins/search?q=…&limit=…` | 市场搜索（已上架 `published` 插件）：`q` 必填 1–100 字符，按空白分词全部命中（大小写不敏感子串，匹配 id / 名称 / 描述 / 作者 / 能力摘要）；`limit` 默认 20、上限 50；返回 `{entries: PluginIndexEntry[]}`（`updatedAt` 降序、`id` 升序）；`Cache-Control: public, max-age=60`；空白 / 超长 / 越界 `limit` 返回 400 `INVALID_REQUEST`。服务端侧对已上架集做短 TTL（15s）内存快照后过滤，连续 / 并发搜索不重复全量读表。 |
| GET | `/api/v1/plugins/{pluginId}` | 详情：`summary`、作者、`latestVersion`、`versions[]`（`version/encrypted/size/sha256/publishedAt/changelog`）、`readmeMarkdown`、`media[]`（`key/kind/mime/width/height/url`，`url` 带临时令牌）。 |
| GET | `/api/v1/plugins/{pluginId}/media/{mediaKey}?token=` | 校验媒体临时令牌（HMAC，默认 15 分钟）后 302 到 OSS 预签名 GET；令牌无效/过期 403 `PLUGIN_MEDIA_TOKEN_INVALID`。 |
| GET | `/api/v1/plugins/{pluginId}/versions/{version}/package?unlockToken=` | 非加密包 302 到 OSS 预签名 GET；加密包无/无效 `unlockToken` → 403 `PLUGIN_UNLOCK_REQUIRED`。 |
| POST | `/api/v1/plugins/{pluginId}/versions/{version}/unlock` | 请求 `{password}`；限流（按 IP + 插件版本，如 10 次/10 分钟）；成功返回 `{url, token, expiresAt}`（`url` 为带 `unlockToken` 的短时效下载 URL，TTL 300s）；密码错误 403 `PLUGIN_PASSWORD_INVALID`，未购买托管年费 402/403 `PLUGIN_HOSTING_REQUIRED`（见 §6）。 |

### 3.2 用户端点（Bearer）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/v1/me/plugins` | 本人投稿 / 已上架插件列表（含状态、审核中版本、托管到期时间）。 |
| POST | `/api/v1/me/plugins/uploads` | 申请直传：`{pluginId, version, fileName, sizeBytes, sha256, encrypted?}` → 201 `{uploadId, uploadUrl, uploadMethod:"PUT", uploadHeaders?, expiresAt}`；校验 ≤200MiB、id/版本格式、sha256 64 hex。`uploadUrl` 为 OSS 预签名 PUT，对象写入暂存前缀 `plugins/uploads/{uploadId}`。 |
| POST | `/api/v1/me/plugins` | 用 `uploadId` 提交新插件投稿：`{uploadId, encrypted?, password?, readmeMarkdown?}` → 201 投稿记录（进入 `pending_review`）。服务端校验暂存包 sha256/size、ZIP 结构、manifest；加密时服务端流式加密写入最终对象并保存 verifier。 |
| PATCH | `/api/v1/me/plugins/{pluginId}` | 修改简介 / README / 图标等可编辑字段。 |
| POST | `/api/v1/me/plugins/{pluginId}/withdraw` | 撤回待审核投稿（仅 `pending_review`；否则 409 `PLUGIN_STATE_CONFLICT`）。 |
| POST | `/api/v1/me/plugins/{pluginId}/unpublish` | 自主下架已上架插件；加密插件已交年费不退（见 §6.5）。 |
| POST | `/api/v1/me/plugins/{pluginId}/versions` | 投稿新版本：`{uploadId, encrypted?, password?, releaseNotes?}`；版本不可回退、已存在 409 `PLUGIN_VERSION_EXISTS`。 |

### 3.3 管理端端点（Admin Bearer）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/v1/admin/plugins/reviews` | 审核单列表（`status` / `cursor` / `limit`）。 |
| GET | `/api/v1/admin/plugins/reviews/{reviewId}` | 审核单详情（含包元数据、manifest、预审结果、提交者摘要）。 |
| POST | `/api/v1/admin/plugins/reviews/{reviewId}/approve` | 通过并上架（写审计）。 |
| POST | `/api/v1/admin/plugins/reviews/{reviewId}/reject` | 拒绝（`{reason}`）。 |
| GET | `/api/v1/admin/plugins` | 全部插件列表（状态 / tier / 作者 / 托管到期）。 |
| POST | `/api/v1/admin/plugins/{pluginId}/unpublish` | 管理端强制下架。 |
| POST | `/api/v1/admin/plugins/{pluginId}/destroy` | 销毁：下架 + 删除 OSS 包与媒体 + 标记 `destroyed`（不可恢复，写审计）。 |
| GET | `/api/v1/admin/plugins/orders` | 托管年费订单列表（占位）。 |
| POST | `/api/v1/plugins/hosting/orders` | 占位：创建托管年费支付单（`{pluginId, wayCode}`），Jeepay 实现阶段补齐。 |
| POST | `/api/v1/plugins/hosting/jeepay/notify` | 占位：Jeepay 支付结果回调（`application/x-www-form-urlencoded`，保留 raw body 验签，ack 固定 `200 text/plain success`）。 |

## 4. 行为规则

### 4.1 索引生成

- 只包含 `status='published'` 且最新已发布版本合法的插件；`revoked` 来自被下架 / 销毁 / 安全撤销记录。
- `entry` 字段：`id`、`version`（最新已发布版本）、`tier`（`verified`/`community`）、`sha256`、`size`、`downloadUrl`、`engines?`、`platforms?`、`categories`、`capabilitySummary?`、`runtimeScan?`、`summary{name, description, author, icon}`、`updatedAt`、`encrypted`。
- `icon` 沿用 data URI 内联（≤ 上限），无图标为 `null`；`categories` 由包内贡献推导，至多 6 类。

### 4.2 详情与媒体

- 详情只返回已上架插件（作者本人 / 管理员通过对应接口查看待审内容）。
- README 为服务端转存的 markdown（长度上限 64KiB），客户端渲染时按现有 markdown 消毒规则；截图媒体服务端转存 OSS（`plugins/{pluginId}/media/{mediaKey}`），不代理原图直链，`GET media` 使用临时令牌 + 302 预签名 URL（TTL 300s）。

### 4.3 包与版本校验

- 上限 200MiB（`209715200` 字节）；`sha256` 必须与上传内容一致；必须是合法 `.kepcup` ZIP 且含合法 `plugin.json`（复用服务端现有插件校验逻辑，如无则新建最小校验器）。
- ~~「单文件 ≤5000 行」~~：**已移除该限制（2027-01-01）**——打包后的插件源码文件普遍超过 5000 行，服务端与客户端预审都不再按源码行数拒稿。
- 客户端投稿只接受「已打包好的 `.kepcup` 插件包文件」（不允许选择文件夹 / 源码目录；文件选择器限定 `.kepcup` 后缀）。本地预审：静态预检（ZIP 结构 / manifest schema / 清单声明的包内文件存在性，路径与服务端口径一致）后，把 `.kepcup` 解压到系统临时目录（`os.tmpdir()` 下的 `kepcup-plugin-submission-*` 专属目录；无论成功 / 失败 / 拦截都在 finally 清理，不修改用户所选文件），再由独立预审 agent（复用内置 pi loop，只读 read/ls/grep，无写/执行/联网）按内置预审标准检查解包源码是否含恶意代码，结构化结论 `pass` / `block`；block 级发现抛 `PLUGIN_REVIEW_BLOCKED`，模型不可用 / 调用失败 / 无有效结论抛 `PLUGIN_REVIEW_FAILED`（均 fail-closed 禁止投稿）。
  - 客户端不再从源码目录打包（打包由作者的 `kepcup-app pack` 完成）；`kepcup-app pack` 的排除规则（`.git` / `node_modules` / `.DS_Store` / `*.kepcup` / `.kepcup-ignore`；顶层 `dist/` 视为打包产物目录默认忽略，仅当 `plugin.json` 的 `runtime.entry` 位于 `dist/` 之下时保留；包内只写文件条目、不写目录条目；不执行插件目录内构建脚本）保持不变。
  - ZIP 目录条目（尾斜杠，如 `dist/`；第三方 / 构建方打包的 `.kepcup` 常见）：本地预审与服务端（`submission_package.go` `normalizeZipEntryPath`）都容忍并跳过，不报 `PLUGIN_PACKAGE_INVALID`——仍先做路径安全校验（`..` / 绝对路径 / 反斜杠 / NUL / 空路径段 / `.` 段与普通文件同口径拒绝）与重复路径、文件与目录同名冲突检测；目录条目不计入文件数、解压体积与清单声明文件存在性。`./` 前缀服务端会先剥离放行、本地预审拒绝（本地更严，既有口径）。KepCup 自带两个打包器仍不写目录条目。
  - 预审校验范围与 `kepcup-app pack` 的差异：客户端不强制 `plugin.icon`，也不产出 warn / info 报告，完整市场规则由 `kepcup-app validate --plugin` 与服务端复审兜底。
  - 解压体积上限：解包走 `@kepcup/package-guard` 的默认硬上限（解压后总量 500MiB、单条目 200MiB、20000 条目），高于 200MiB 的包体上限——压缩包解压后大于包体属正常，一刀切到 200MiB 会误杀合法包；临时目录始终在 finally 清理。
  - 强杀残留与清理：进程被强杀 / 断电时可能留下 `kepcup-plugin-submission-*` 目录（权限 0700），下一次预审会在创建新目录前顺手清理其中超过 24h 的过期残留（只动本前缀）；强杀瞬间的短时残留属已知限制。
  - 预审 agent 隔离与限额：每次运行生成随机 nonce 的 `<\untrusted_…>` 边界标签并转义不可信文本里的闭合标签前缀，manifest 字段用 JSON 编码；`submit_review` 首次提交定局（同轮后续调用忽略）；grep 累计扫描预算 5000 文件 / 64MiB，超限 fail-closed 中止；60 轮 / 300 秒超时。
  - 投稿上传票据的 `fileName` 使用预审返回的所选 `.kepcup` 文件名，不再退化为 `<sha256>.kepcup`。
- 同一插件同一版本不可重复；新版本必须大于当前 latest（semver 比较，禁止回滚）。
- 加密包：服务端在提交时把暂存明文流式加密为 `.kepcup.enc` 容器写入最终对象，删除暂存对象；只保存 `password_verifier` 与容器 header，不保存密码和明文密钥（详见 §5）。
- 失效清理：过期未提交的 `plugin_uploads` 与暂存对象由 `jobs purges` 清理（新增清理项，TTL 默认 24h）。

### 4.4 审核与状态机

- 插件状态：`pending_review`（新投稿待审）→ `published`（已上架）/ `rejected`（已拒绝）；`published` → `unpublished`（自主/管理下架，可重新投稿审核）；任何状态 → `destroyed`（管理销毁，终态）。
- 版本状态：`pending_review` → `published` / `rejected` / `withdrawn`；已发布版本可被下架（`unpublished`）。
- 审核单 `plugin_reviews.kind`：`new_plugin` / `new_version`；`status`：`pending` / `approved` / `rejected` / `withdrawn`。
- 管理员通过：写 `published` 相关字段、清空拒绝原因、推进索引 `generatedAt`、写审计日志（`admin.plugin_review_approved` 等）。
- 撤回投稿：仅 pending 审核单可撤回，撤回后插件可删除或保留草稿。

### 4.5 限流与审计

- unlock、上传申请、投稿提交按用户 / IP 固定窗口限流（复用 `windowCounter` 模式）；超限 429 `PLUGIN_RATE_LIMITED`（带 `Retry-After`）。
- 所有管理端操作写 `audit_log`（复用现有审计表，actor=admin，action 前缀 `admin.plugin_*`）。

## 5. 加密容器格式（AES-256-GCM 分块）

### 5.1 总体结构（全部整数大端）

```
header (60 字节) || chunk_0_ct||tag_0 || chunk_1_ct||tag_1 || ... || chunk_{N-1}_ct||tag_{N-1}
```

- 每个 chunk 明文大小 = `chunkSize`（最后一块可更短；空明文 = 1 块 0 字节明文，密文只有 16 字节 tag）。
- 密文块大小 = 明文块大小 + 16 字节 GCM tag；`chunkCount = ceil(plaintextSize / chunkSize)`，空文件 `chunkCount = 1`。
- 上限：`chunkCount ≤ 512`；默认 `chunkSize = 1048576`（1MiB）；`chunkSize` 允许范围 16..4MiB（下限仅用于测试向量，生产固定 1MiB，客户端不接受服务端之外的 chunkSize）。

### 5.2 Header（60 字节）

| 偏移 | 长度 | 字段 | 值 |
| --- | --- | --- | --- |
| 0 | 8 | magic | ASCII `KCUPPKG1`（`4b435550504b4731`） |
| 8 | 1 | version | `0x01` |
| 9 | 1 | kdf | `0x01` = scrypt |
| 10 | 2 | reserved | `0x0000`（解析时必须为 0） |
| 12 | 4 | chunkSize | uint32，默认 `1048576` |
| 16 | 4 | chunkCount | uint32，≥1，≤512 |
| 20 | 4 | scryptN | uint32，默认 `32768`（2^15），须为 2 的幂，范围 [1024, 2^20] |
| 24 | 4 | scryptR | uint32，默认 `8`，范围 [1, 32] |
| 28 | 4 | scryptP | uint32，默认 `1`，范围 [1, 16] |
| 32 | 16 | salt | 随机 16 字节 |
| 48 | 12 | baseNonce | 随机 12 字节 |

- KDF：`key = scrypt(UTF8(password), salt, N=32768, r=8, p=1, keyLen=32)`；Node 内置 `crypto.scryptSync(password, salt, 32, {N: 32768, r: 8, p: 1, maxmem: 128*1024*1024})`（注意默认 maxmem 64MiB 不够，需显式调大），Go 用 `golang.org/x/crypto/scrypt`（已加入 `go.mod`）。
- 密码限制：UTF-8 合法，按字节长度 8..128。
- 服务端只保存 `password_verifier = HMAC-SHA256(key, "kepcup-plugin-unlock-v1")`（32 字节，hex 存储）与容器 header（或从容器 header 读取的 salt/KDF 参数）；不保存密码、key 与明文。解锁时重新派生并用常量时间比较。

### 5.3 每块 nonce 与 AAD

- `nonce_i`（12 字节）= `baseNonce`（12 字节）拷贝，其后 8 字节与 `uint64_be(i)` 逐字节异或（前 4 字节不变）：

  ```
  idx = uint64_be(i)            // 8 bytes
  nonce[4..12] = baseNonce[4..12] XOR idx[0..8]
  nonce[0..4]  = baseNonce[0..4]
  ```

- `AAD_i = header(60 字节原始字节) || uint64_be(i) || finalFlag(1 字节)`；`finalFlag = 0x01` 当且仅当 `i == chunkCount - 1`，否则 `0x00`。前 60 字节必须是发送方原样写出的 header 字节（禁止重排 / 截断 / 篡改 chunk 顺序与末尾）。
- 加密：`ciphertext_i || tag_i = AES-256-GCM(key, nonce_i, AAD_i).Seal(plaintext_i)`，tag 16 字节。

### 5.4 测试向量（Go / TS 必须逐字节一致）

参数：

- password: `kepcup-test-password`
- scrypt: N=1024, r=8, p=1（仅向量用小 N；生产默认 N=32768）
- chunkSize: 16；salt: `000102030405060708090a0b0c0d0e0f`；baseNonce: `101112131415161718191a1b`
- plaintext（43 字节，UTF-8）: `kepcup-plugin-market-test-vector-0123456789`（3 块：16 + 16 + 11）

期望值：

```
headerHex =
4b435550504b4731010100000000001000000003000004000000000800000001000102030405060708090a0b0c0d0e0f101112131415161718191a1b

containerHex =
4b435550504b4731010100000000001000000003000004000000000800000001000102030405060708090a0b0c0d0e0f101112131415161718191a1bc975a5088850d9faecbadce87c638e81234bd93e3c6afeffddd7b5c690074dba8ee5518af997f82f6e6158df4d166556d6442f7c821d621822efb5775afda03342b196e90b30d895fff9d8aef56f30754d53469bad297230c04558

container sha256 =
f9ebfb226ac5dae6bcb91c6d6784f409e7635f853933c66753371ed4c3231a75
```

Go 侧参考实现与断言：`apps/connect/internal/pluginmarket/crypto.go` / `crypto_test.go`（`TestCryptoVector`）。
注意：header 的 `chunkCount=3`、`chunkSize=0x10`、`scryptN=0x400` 均已体现在 headerHex 中。

### 5.5 客户端解密流程

1. 下载完整容器（或流式读取）；先校验 60 字节 header（magic/version/kdf/reserved/范围）。
2. 用密码 + header 的 salt/scrypt 参数派生 key（TS 用 `crypto.scryptSync`，在 worker 中执行避免阻塞主线程）。
3. 逐块读取 `chunkSize + 16` 字节（最后一块读剩余全部），按 §5.3 构造 nonce/AAD，GCM 解密并校验 tag；任何失败视为密码错误或包损坏，不输出半成品。
4. 解出明文后按现有 `.kepcup` ZIP 校验与安装流程处理；明文不落长期缓存（安装完成后清理临时文件）。

## 6. 托管年费订单（加密分发插件，300 元/年，Jeepay）

### 6.1 业务规则

- 仅加密插件需要购买托管年费：300 元/年（`amount=30000` 分，CNY）。未购买或已过期的加密插件：可正常上架与展示，下载解锁返回 403 `PLUGIN_HOSTING_REQUIRED`（由谁付费：插件作者/发布者承担托管年费；购买主体 = `plugins.owner_user_id`）。
- 续费顺延（`period_end` 从当前到期日或支付日起算 +1 年）；自主下架或管理员下架不退费（明确提示）；订单仅支持年付。
- 一期不做自动续费 / 退款入口（退款走管理端手动处理，后续可接 Jeepay `/api/refund/refundOrder`）。
- Jeepay 支付结果回调必须幂等、先落事件再改状态；所有回调（含失败/未知单/重复）写 `plugin_hosting_webhook_events`。

### 6.2 Jeepay 协议要点（来自 Cloud 侧已核对实现，Connect 侧独立实现）

- 下单：`POST {JEEPAY_BASE_URL}/api/pay/unifiedOrder`，`application/x-www-form-urlencoded`，超时 15s。
  - 公共参数：`mchNo`、`appId`、`version=1.0`、`reqTime`（13 位毫秒）、`signType=MD5`、`sign`。
  - 业务参数：`mchOrderNo`（Connect 本地订单号，如 `pho_<uuid>`）、`amount`（整数分，300 元=30000）、`currency=CNY`、`wayCode`（生产仅 `ALI_PC` / `WX_NATIVE`；`WX_JSAPI` 缺 openid 不启用）、`subject`（如 `KepCup 插件托管年费 {pluginId}`）、`body`、`notifyUrl`、`returnUrl`、`extParam`（透传如 `order:{orderId}`）、`expiredTime`（秒数差）、`clientIp`、`channelExtra`（JSON 字符串：`ALI_PC/ALI_WAP` → `{"payDataType":"payUrl"}`；`WX_NATIVE` → `{"payDataType":"codeUrl"}`）。
  - 签名：除 `sign` 外的非空参数按 key 字典序拼 `k1=v1&k2=v2...`，末尾追加 `&key=<API_KEY>`，MD5 十六进制大写；验签同法（忽略大小写比较）。参考向量与单测在 `apps/cloud/packages/payments/test/jeepay-live-protocol.test.ts`。
  - 响应 `{code,msg,data}`，`code=0` 成功；`data` 含 `payOrderId`（渠道单号落库）、`amount`（须与请求一致）、`payDataType`、`payData`（`payUrl` 跳转 / `codeUrl` 二维码内容；`form` 拒绝）。
  - 幂等坑：重复 `mchOrderNo` 下单会报「商户订单已存在」；首次下单结果（payData / payOrderId）必须缓存复用（`plugin_hosting_orders.pay_session_json`），不要重复下单。
- 回调：`POST {NOTIFY_URL}`，仅 `application/x-www-form-urlencoded`（保留 raw body 验签），body ≤64KB，按 IP 限流。
  - 字段：`mchNo/appId/mchOrderNo/payOrderId/channelOrderNo/amount/currency/state/successTime/sign` 等；渠道交易号取 `channelOrderNo ?? payOrderId`。
  - 验签 → 校验 `mchNo/appId` 常量时间比较 → 必填字段 → 订单存在 → 金额/币种一致 → 状态映射：`state=2` → succeeded，`3/4/6` → failed，`0/1` → pending。
  - 幂等：以渠道交易号唯一索引（`plugin_hosting_orders.provider_trade_no`）防重复；重复/已终态回调返回成功 ack 并记事件。
  - 响应：处理成功（含 pending / 重复 / 已终态失败）必须 HTTP 200、`Content-Type: text/plain`、body 固定 `success`；验签失败 / 金额或币种不符返 4xx（不改订单状态）并落事件表。
- 查单 / 关单 / 退款：`POST /api/pay/query`（`payOrderId` 或 `mchOrderNo`）、`POST /api/pay/close`、`POST /api/refund/refundOrder`、`POST /api/refund/query`；Jeepay 无商户订单列表 API，对账只能逐笔查单；退款回调 Connect 固定 501，不依赖。
- 配置键（仅键名，值只走部署环境 / 密钥管理；Connect 沿用 `KEPCUP_CONNECT_` 前缀）：`KEPCUP_CONNECT_JEEPAY_BASE_URL`、`KEPCUP_CONNECT_JEEPAY_MCH_NO`、`KEPCUP_CONNECT_JEEPAY_APP_ID`、`KEPCUP_CONNECT_JEEPAY_API_KEY`、`KEPCUP_CONNECT_JEEPAY_SIGN_TYPE`（必须 MD5）、`KEPCUP_CONNECT_JEEPAY_NOTIFY_URL`、`KEPCUP_CONNECT_JEEPAY_RETURN_URL`、`KEPCUP_CONNECT_JEEPAY_ENABLED_WAY_CODES`；插件市场 TTL / 上限 / 解锁令牌密钥用 `KEPCUP_CONNECT_PLUGIN_*`。Connect 侧使用独立 appId 与独立 `notifyUrl`（如 `https://<connect-host>/api/v1/plugins/hosting/jeepay/notify`）；非 dev/test 必须 `https://`；密钥不进日志。

### 6.3 表结构（托管年费）

- `plugin_hosting_orders`：`id uuid pk`、`plugin_id`、`owner_user_id`、`mch_order_no unique`、`provider text='jeepay'`、`app_id`、`way_code`、`amount_fen int`（30000）、`currency 'CNY'`、`subject`、`status`（`pending|succeeded|failed|closed|refunded`）、`provider_order_id`、`provider_trade_no`（唯一，幂等键）、`pay_session_json jsonb`、`pay_url`、`paid_at`、`period_start`、`period_end`、`expires_at`、`created_at`、`updated_at`。
- `plugin_hosting_subscriptions`：`id uuid pk`、`plugin_id`、`owner_user_id`、`status`（`active|expired|revoked`）、`period_start`、`period_end`、`source_order_id`、`created_at`、`updated_at`；唯一 `plugin_id` 当前有效订阅。
- `plugin_hosting_webhook_events`：`id uuid pk`、`provider`、`event_type`、`mch_order_no`、`provider_order_id`、`provider_trade_no`、`raw_body_hash`、`raw_body`（脱敏/限量）、`sign_valid`、`result_code`、`result_message`、`source_ip`、`created_at`。

### 6.4 待验证项

- Cloud 侧 Jeepay 实现基于官方文档，尚未在真实商户下做过实付 / 回调联调；Connect 上线前需小额实付（如 0.01 元测试单或真实 300 元年费单）验证下单、回调验签、幂等重放与查单一次。
- `signType` 必须 MD5，非 MD5 启动 fail-closed；JSAPI wayCode 当前无 openid 入参，生产只用 `ALI_PC` / `WX_NATIVE`。

### 6.5 下架与退费

- 加密插件自主下架 / 管理下架：已支付年费不退，托管订阅保持到 `period_end` 或标记 `revoked`（设计选择：下架后订阅保留到期时间，重新上架无需重复付费；销毁则订阅 `revoked`，不退费）。重新上架需审核且订阅有效。

## 7. 客户端改造清单（后续由客户端任务完成）

1. 官方市场索引：跳过 `index.json.sig` 与 Ed25519 验签；保留 `generatedAt` 严格递增棘轮；`keyId` 改为可选忽略；解析新增的 `encrypted`。
2. 「我的」页签：展示本人插件（投稿中 / 已上架 / 被拒绝 / 已下架）、投稿入口、编辑、撤回投稿、自主下架、投稿新版本。（2027-01-01 变更：该页签先随扩展中心并在「设置」左侧，随后整体迁至 设置 → KepCup Connect → 我的插件；扩展中心不再保留「我的」tab）
3. 市场卡片：移除直接安装按钮（改为详情页内操作），详情页展示 README markdown 与截图媒体（通过 media 临时令牌 URL）。
4. 加密插件：详情页增加「输入密码解锁下载」；下载容器后按 §5 用 `crypto.scryptSync` + AES-256-GCM 分块解密（worker 内执行）；解密失败提示密码错误 / 包损坏；安装完成后清理明文临时文件。
5. 预审（「单文件 ≤5000 行」检查已于 2027-01-01 移除）；投稿只接受已打包好的 `.kepcup` 文件（不允许选择文件夹），静态预检后解压到系统临时目录并跑独立预审 agent（pi loop 只读防恶意代码审查，结论 `pass` / `block`，失败或拦截都禁止投稿）；通过后计算 `sha256`、大小并用所选文件路径走直传（预签名 PUT，≤200MiB）。
6. 包大小上限从 512MiB 下调至 200MiB（`PLUGIN_PACKAGE_MAX_BYTES = 209715200`），与服务端一致。
7. 取消对旧签名公钥的依赖（可保留常量但官方端点不再使用）。
8. 官方市场基址改为 Connect 插件 API（`https://connect.yihu.team/api/v1/plugins`，索引 `/index`）；旧官方 `endpointId`（`https://dl.kepcup.com/plugins/v1`）按官方端点别名兼容已装插件，更新时自动改写为 Connect endpointId。
9. 市场默认展示全部已上架插件（含审核通过的社区投稿；顶部开关可收起社区、只看认证插件），列表与搜索同口径。
10. 市场 tab 搜索同时请求 `GET /api/v1/plugins/search`（输入防抖 250ms）：服务端命中而本地索引没有的条目由 core 并入本地条目视图（后续 list / 安装 / 详情可用），并由渲染层并入本地市场列表；服务端搜索失败不阻断本地搜索结果。仅官方 Connect 端点发搜索请求（自建签名端点 / 市场关闭不发请求、返回空）；搜索命中只内存合并、不落盘，下一次成功的索引同步后清空（索引是唯一事实来源，已下架 / 销毁的条目随之移除），本地索引已有同 id 时以索引为准。

## 8. 数据库表结构（迁移 `migrations/0022_plugin_market.up.sql`）

- `plugins`：`id text pk`（pluginId）、`owner_user_id uuid null references users(id) on delete set null`（null=官方）、`tier text check (verified|community)`、`status text check (pending_review|published|rejected|unpublished|destroyed)`、`name text`、`description text`、`author text`、`icon_data_uri text`、`categories text[]`、`capability_summary text`、`readme_markdown text`、`latest_version text`、`latest_encrypted bool`、`runtime_scan jsonb`、`reject_reason text`、`published_at`、`unpublished_at`、`unpublished_reason text`、`destroyed_at`、`created_at`、`updated_at`。
- `plugin_versions`：`id uuid pk`、`plugin_id references plugins on delete cascade`、`version text`、`sha256 char(64)`、`size_bytes bigint`、`encrypted bool`、`container_header bytea null`（60 字节，未加密为 null）、`password_verifier text null`（hex HMAC）、`object_key text`（OSS key）、`engines jsonb`、`platforms text[]`、`release_notes text`、`status text check (pending_review|published|rejected|withdrawn|unpublished)`、`created_at`、`updated_at`、`published_at`、unique(plugin_id, version)。
- `plugin_reviews`：`id uuid pk`、`plugin_id`、`version text null`、`submitter_user_id uuid`、`kind text check (new_plugin|new_version)`、`status text check (pending|approved|rejected|withdrawn)`、`upload_id uuid null`、`note text`、`reject_reason text`、`reviewer_admin_id uuid null`、`created_at`、`updated_at`、`decided_at`。
- `plugin_uploads`：`id uuid pk`（uploadId）、`user_id uuid`、`plugin_id text`、`version text`、`file_name text`、`size_bytes bigint`、`sha256 char(64)`、`encrypted bool`、`status text check (pending_upload|uploaded|consumed|expired)`、`staging_object_key text`、`upload_expires_at`、`consumed_at`、`created_at`。
- `plugin_media`：`id uuid pk`、`plugin_id`、`media_key text`、`kind text check (screenshot|icon)`、`object_key text`、`mime text`、`size_bytes bigint`、`width int null`、`height int null`、`sha256 char(64)`、`sort_order int`、`created_at`、`deleted_at`、unique(plugin_id, media_key)。
- `plugin_hosting_orders` / `plugin_hosting_subscriptions` / `plugin_hosting_webhook_events`：按 §6.3。
- `plugin_market_revocations`：`id uuid pk`、`plugin_id`、`version null`、`action check (warn|disable)`、`reason`、`revoked_by_admin_id`、`created_at`；供索引 `revoked` 名单与数据导入使用。
- `plugin_market_state`：单行（`id smallint pk default 1`、`last_generated_at bigint not null default 0`、`updated_at`），用于索引 `generatedAt` 单调递推进。

## 9. 错误码（新增）

| HTTP | code | 场景 |
| --- | --- | --- |
| 400 | `INVALID_REQUEST` | 参数 / 包校验失败（沿用现有码，details 带 field） |
| 400 | `PLUGIN_PACKAGE_INVALID` | 上传包不是合法 `.kepcup` ZIP / manifest 缺失 |
| 400 | `PLUGIN_PACKAGE_LINE_LIMIT` | 已移除该限制（2027-01-01 起不再返回） |
| 401 | `UNAUTHORIZED` | 未登录 / 令牌无效（沿用） |
| 403 | `PLUGIN_FORBIDDEN` | 非投稿人或管理员执行操作 |
| 403 | `PLUGIN_PACKAGE_ENCRYPTED` | 加密包需先解锁（下载入口提示） |
| 403 | `PLUGIN_UNLOCK_REQUIRED` | 缺少或失效的 unlockToken |
| 403 | `PLUGIN_PASSWORD_INVALID` | 解锁密码错误 |
| 403 | `PLUGIN_HOSTING_REQUIRED` | 加密插件未购买 / 年费已过期 |
| 403 | `PLUGIN_MEDIA_TOKEN_INVALID` | 媒体临时令牌无效 / 过期 |
| 404 | `PLUGIN_MEDIA_NOT_FOUND` | 插件媒体不存在 |
| 404 | `PLUGIN_NOT_FOUND` | 插件不存在 / 未上架 |
| 404 | `PLUGIN_VERSION_NOT_FOUND` | 版本不存在 |
| 404 | `PLUGIN_UPLOAD_NOT_FOUND` | 直传会话不存在 / 过期 / 已消费 |
| 404 | `PLUGIN_REVIEW_NOT_FOUND` | 审核单不存在 |
| 409 | `PLUGIN_STATE_CONFLICT` | 当前状态不允许该操作（非 pending 撤回等） |
| 409 | `PLUGIN_VERSION_EXISTS` | 版本已存在 |
| 413 | `PLUGIN_PACKAGE_TOO_LARGE` | 插件包超过 200MiB |
| 413 | `PAYLOAD_TOO_LARGE` | 请求体超限（沿用） |
| 429 | `PLUGIN_RATE_LIMITED` | 解锁 / 上传 / 投稿限流（带 Retry-After） |
| 503 | `PLUGIN_SERVICE_UNAVAILABLE` | 插件市场未配置 / 对象存储不可用（含 local 不支持预签名） |
| 501 | `NOT_IMPLEMENTED` | 骨架占位（实现完成后移除；支付相关端点暂为占位） |

## 10. 服务端骨架与并行开发边界

- `internal/pluginmarket/`：
  - `crypto.go`：容器加解密、header 解析、KDF、verifier、测试向量（已完成）。
  - `errors.go`：领域哨兵错误（已完成）。
  - `validate.go`：pluginId / version / sha256 / 文件名 / 大小 / README 长度校验与常量（`MaxPackageBytes=209715200` 等）。
  - `market.go`：`Service` 结构与索引 / 详情 / 包下载 / 解锁 / 媒体令牌（待实现）。
  - `submission.go`：直传票据、投稿、编辑、撤回、下架、新版本（待实现）。
  - `media.go`：媒体上传转存与临时令牌（待实现）。
  - `billing.go`：托管年费订单、Jeepay 客户端与回调、订阅判定（待实现）。
- `internal/httpapi/`：`plugins_market.go`、`plugins_submission.go`、`plugins_admin.go`、`plugins_billing.go`（严格 handler 遵循生成接口，骨架期返回 501；`Server.Options.PluginMarket` 注入服务）。
- `blob.Store` 增加 `PresignPut`（OSS 用预签名 PUT，local 返回 `ErrPresignUnsupported`）；插件包与媒体使用独立对象前缀（`plugins/...`）。
- 迁移与生成物：`migrations/0022_plugin_market.*`、`db/queries/plugin_*.sql`、`internal/store/plugin_*.sql.go`。
- 自检：`go build ./...`、`go test ./internal/pluginmarket/...`、`scripts/sync-openapi.sh --check`。
