# `mcp-loomvec` 插件设计文档

插件 id：`io.kepcup/mcp-loomvec` ｜ 版本：`0.1.0` ｜ 目录：`plugins/mcp-loomvec/`

让 KepCup Bot 通过 LoomVec 用户中心创建的 API Key 访问 LoomVec 知识库服务的全部用户态能力。支持添加多个 LoomVec 连接条目并分别绑定给不同 Bot；API Key 只保存在宿主密钥库并通过环境变量注入进程。

---

## 1. 需求梳理（用户原话 → 拆解）

> 用户原话（2026-12-17）：
> 「我需要增加一个插件，来打通与 loomvec 之间的协作，项目位置是 /Users/pengfeilee/www/loomvec，你可以与 @loomvec开发主力 沟通来共同协作，loomvec 的用户，可以在自己的用户中心创建 API Key，拿到 key 以后如何交互，你可以自行探索源码或者与 @loomvec开发主力 沟通，我需要插件中可以配置多个 loomvec 连接，可以指定不同连接给不同的 bot，能够调用 key 可以调用的所有能力。帮我实现这个插件」

| # | 需求 | 落点 |
|---|---|---|
| R1 | 打通与 LoomVec 的协作（用户中心创建 API Key） | REST 直连 `<baseUrl>/api/v1/...`，只发 `X-API-Key: lv_...` 请求头（`Bearer lv_...` 在 /api/v1 REST 上会被当 OAuth 令牌 → 401） |
| R2 | 可配置多个 LoomVec 连接 | `instances: ["mcp"]` + mcpb 实例模板，每条实例 = 一个连接（备注 / 服务地址 / API Key）；工具描述前缀与 `initialize.instructions` 带「当前连接：<备注>」 |
| R3 | 可指定不同连接给不同 Bot | 宿主原生「实例 → Bot 勾选绑定」机制（一个实例一个独立 MCPB 进程，互不共享 Key） |
| R4 | 调用 Key 能调用的**所有能力** | 59 个工具：24 只读 + 25 写入 + 10 破坏性，含 2 个通用接口工具（`read_loomvec_api` / `call_loomvec_api`）；覆盖用户态 REST 全部类别（空间 / 资产 / 分片 / 文件夹 / 知识库 / 成员 / 图谱 / 审核 / 通知 / agent JSON 端点） |
| R5 | 凭据安全 | `apiKey` 字段 `sensitive: true` → secrets → env `LOOMVEC_API_KEY`；只存在进程内存；错误消息与调试日志都经 `redactSecrets` 脱敏；只发 `X-API-Key` |

---

## 2. 方案结论

### 2.1 插件形态

**`instances: ["mcp"]` + `contributions.mcp` 的 mcpb 实例模板（node/stdio） + `contributions.skills`（`skills/loomvec`）**

- 同构成品：`plugins/wechat-mp-post`（零第三方运行时依赖、手写 stdio JSON-RPC、esbuild 单文件、build.mjs 三向校验）、`plugins/shiyanpai-post`、`plugins/mcp-aliyun-ops`。
- 不依赖宿主新能力，**未改 core / 框架**；`engines.kepcup: ">=0.6.14"`（与 wechat-mp-post 一致）。
- 打包产物：`mcp/loomvec.mcpb`（`manifest.json` + 单文件 `server.mjs`，约 25KB）与 `dist/loomvec-0.1.0.kepcup`。

### 2.2 连接字段

| 字段 | key | 类型 | 必填 | 敏感 | env | 说明 |
|---|---|---|---|---|---|---|
| 备注 | `note` | string | 否 | 否 | `LOOMVEC_NOTE` | 工具描述前缀「当前连接：<备注>」；未填时用服务地址 host |
| 服务地址 | `baseUrl` | string | 是 | 否 | `LOOMVEC_BASE_URL` | 填 LoomVec origin（`http://localhost:38080` / `https://kb.example.com`）；归一化：去尾 `/`、容错粘贴 `/api/v1...` 后缀、只接受 http / https、拒绝内嵌账号密码 |
| API Key | `apiKey` | string | 是 | **是** | `LOOMVEC_API_KEY` | `lv_` 开头 PAT；回显只给脱敏值 `lv_****末4位` |

`plugin.json.instanceFields` ↔ `mcp/manifest.json.user_config` ↔ `server.mcp_config.env` ↔ 源码读取的 `LOOMVEC_*` 环境变量由 `build.mjs` 做一致性校验（缺一项构建失败）。本地调试变量 `LOOMVEC_DEBUG=1` 不来自 user_config，列在 `localOnlyEnv`。

### 2.3 工具清单与风险分级（59 个）

工具注解：只读 `{readOnlyHint:true, openWorldHint:true}`；写入 `{readOnlyHint:false, destructiveHint:false, idempotentHint:false, openWorldHint:true}`；破坏性 `{readOnlyHint:false, destructiveHint:true, idempotentHint:false, openWorldHint:true}`。

用 `packages/shared/dist/policy/risk.js` 的 `classifyRiskDetailed` 实测（测试内断言）：

- **read 24**：`get_connection_context`、`list_spaces`、`get_space`、`get_space_usage`、`get_extraction_profiles`、`get_space_taxonomy`、`list_folders`、`list_assets`、`get_asset`、`get_asset_preview`、`list_asset_jobs`、`list_asset_units`、`search_knowledge`、`get_graph_stats`、`list_graph_entities`、`list_graph_merges`、`list_knowledge_bases`、`list_knowledge_base_members`、`list_space_members`、`get_review_queue`、`list_notifications`、`list_public_spaces`、`get_asset_playback`、`read_loomvec_api`
- **write 25**：`create_space`、`update_space`、`create_folder`、`rename_folder`、`move_folder`、`copy_folder`、`create_text_asset`、`upload_local_file_asset`、`update_asset`、`copy_asset`、`auto_rename_asset`、`retry_asset`、`create_unit`、`update_unit`、`run_graph_merge`、`create_knowledge_base`、`update_knowledge_base`、`confirm_knowledge_base`、`merge_knowledge_bases`、`set_knowledge_base_member`、`add_space_member`、`change_member_role`、`review_asset`、`link_public_space`、`mark_notifications_read`
- **destructive 10**：`delete_asset`、`delete_folder`、`delete_space`、`delete_units`、`rebuild_space_graph`、`delete_knowledge_base`、`remove_space_member`、`remove_knowledge_base_member`、`rollback_graph_merge`、`call_loomvec_api`

工具名避开宿主写动词表（`publish / merge / delete / update / ...` 等按段匹配），只读工具均不含写动词（`list_graph_merges` 用复数避免命中 `merge`）。总数 59 ≤ 60 设计上限 ≤ 宿主 `MCP_TOOLS_PER_SERVER_MAX=64`（超出会被 `tools.slice(0, cap)` 静默丢弃）。最长工具名 + 宿主前缀 `mcp_plg_<12 位哈希>_`（21 字符）后 ≤ 36+21=57 ≤ 64（测试断言）。

**相对建议清单的取舍（为控制 ≤60 工具）**：

- 未单列 `get_asset_subtitles`：`GET /api/v1/assets/{id}/subtitles` 返回 `text/vtt`，`read_loomvec_api` 已支持非 JSON 文本响应并返回 `content_type + text`；
- 未单列 `get_asset_duplicate_check`：`GET /api/v1/assets/duplicate-check?checksum=...` 可用 `read_loomvec_api`；
- 未单列 `move_asset_location`：`PATCH /api/v1/assets/{id}` 本身支持 `folder_id` / `unset_folder`，并入 `update_asset`；
- `mark_notifications_read` 合并「单条已读」与「全部已读」两个接口（可选参数 `notification_id`）。

### 2.4 关键流程

- **检索**：`get_connection_context` → `list_spaces` → `search_knowledge`（POST /api/v1/search）→ 引用 `asset_name / unit_id / text / score`。
- **文件入库**：本地校验（绝对路径 / 普通文件 / 0 < size ≤ 200MB）→ `POST /api/v1/uploads`（带 `filename / size / content_type / space_id / folder_id`）→ `PUT` 预签名地址（**不带 API Key**，`Content-Type` 与签名时一致）→ `POST /api/v1/assets` → `list_asset_jobs` 轮询（asset.status：`pending → processing → ready / failed`）。
- **文本入库**：`POST /api/v1/assets/text` → `list_asset_jobs`。
- **删除**：宿主破坏性确认（每次）→ `DELETE` / `bulk-delete` / `rebuild`；SKILL 要求调用前向用户复述对象。

---

## 3. LoomVec API 调研结论（摘要；详见 `API.md`）

- **鉴权**：REST 只认 `X-API-Key` 头；`Authorization: Bearer lv_...` 在 `/api/v1/*` 上会被当 OAuth 令牌（401）。预签名 PUT 由对象存储校验签名，不带 Key。
- **路径**：用户态路由全部带 `/api/v1` 前缀；服务地址填 origin，插件拼 `/api/v1/...`。管理域（`/admin/*`）、运营域（`/ops/*`）、密钥（`/api-keys`）、登录 / OAuth（`/auth/*`、`/oauth/*`）不可由 PAT 使用，通用工具显式屏蔽。
- **scope**：只有 `read` / `write` 两类（默认 `["read"]`）；实际权限 = Key 声明 ∩ 绑定用户角色派生（auditor 拿不到 write）。`/me` 不返回 scopes，无法自省。
- **错误体**：`{"code","message","details"}`。401 `unauthenticated`（无效 / 过期 / 吊销 / 绑定用户不可用）、403 `permission_denied`（常带 `required_scope` / `required_role`）、404、409、422 `validation_error`（`details.errors`）、429 `rate_limited`、502 `upstream_unavailable`、500。
- **限流**：两层 60 秒固定窗口 —— Key 级默认 600 次/分（`rate_limit_per_min`），全局默认 300 次/分；429 无 `Retry-After`，Redis 故障 fail-open。插件不自动重试。
- **上传**：`POST /uploads` 返回 `{key, upload_url, method:"PUT", expires_in}`；预签名把 `ContentType` 纳入签名（服务端取 `body.content_type` 或按后缀推断），故 PUT 必须带同一 `Content-Type`。默认上限 200MB；默认后缀白名单 `.pdf .docx .pptx .xlsx .txt .md .markdown .jpg .jpeg .png .webp .gif .bmp .mp4 .mov .webm .mkv .mp3 .wav .m4a .flac`。
- **列表过滤**：`GET /assets` 的 `tag_ids` 是**逗号分隔字符串**（不是重复参数），`folder_id` 支持 `root` 哨兵；`GET /assets` 用 `cursor` / `next_cursor` 游标分页，其余列表用 `offset` / `limit`。
- **状态枚举**：asset.status = pending / processing / ready / failed；review_status = pending_review / approved / rejected；job.status = pending / running / succeeded / failed；retry step ∈ parse / chunk / graph / embed / index。
- **租户级 Key**：`/me` 的 `user_id` 以 `apikey:` 开头；`get_connection_context` 给出改用个人 Key 的提示。
- **未纳入**：`/api/v4/*` MinerU 兼容层（首版不做）、SSE 流式 `POST /agent/sessions/{id}/messages`（明确拒绝并提示去网页端）、会话附件 multipart 上传。

---

## 4. 安全与凭据边界

- API Key 来自实例字段 `sensitive: true`，宿主只经环境变量注入；不落盘（本插件没有本地状态文件）、不写日志、不回显。
- 所有对外文本（工具结果、错误消息）经 `redactSecrets` 替换 Key 原文与 URL 编码形态为 `[REDACTED]`：`main.mjs` 对成功响应统一兜底 `api.redact(content)`，错误路径同样 `api.redact`；`get_connection_context` 只显示 `lv_****末4位`。
- 只发 `X-API-Key` 头；不发 `Authorization`；预签名 PUT 不携带任何 Key。
- **不跟随 HTTP 重定向**：`LoomvecApi.#send` 统一 `redirect: 'manual'`，`request` 与 `putPresigned` 共用；任何 3xx（含 `opaqueredirect`）直接抛 `LOOMVEC_REDIRECT`，避免跨域转发 `X-API-Key` 或把预签名 PUT 文件体重放到非白名单 origin。
- 通用工具路径守卫（`normalizeUserApiPath`）：只允许 `/api/v1/`，按段屏蔽 `admin / ops / api-keys / auth / oauth`（大小写不敏感），拒绝 `..` / `.` 点段（每层解码形态均先 NFKC 归一，另显式拒绝全角 / 表意句点 `．` `。` `｡`）、百分号编码穿越、`//`、反斜杠、空白 / 控制字符、`?` / `#`；SSE `POST agent/sessions/{id}/messages` 与 multipart 会话附件 `/agent/sessions/{id}/attachments` 对每层解码形态显式拒绝并容忍尾斜杠；拒绝数组 / 非对象 query、query 值类型校验。被拒路径不发出任何网络请求（测试断言）。
- 路径参数（`space_id` 等）经 `requireIdArg` 校验（仅字母数字与 `_.:-`，禁止 `..`）并 `encodeURIComponent` 后拼入 URL。
- `upload_local_file_asset` 只接受本机绝对路径：工具属写入、宿主会先确认；不接受远程 URL，不下载。本地做来源文件后缀白名单（`path.extname(realpath(file_path))` 必须在 EXT_TO_MIME 内；`name` 仅是入库显示名，不能覆盖来源后缀校验，也不影响默认 Content-Type）、敏感路径黑名单（`~/.ssh` / `~/.aws` / `~/.gnupg` / `~/.kepcup` / `~/.config` / `~/.local` / `~/Library/Application Support` / `~/Library/Caches`、shell 历史、`~/.gitconfig`、`.env*`、密钥凭据、系统目录与 `/tmp`、`/private/var/tmp`、`/opt` 等可写挂载 + realpath 复核）；`realpath` 后用 `O_NOFOLLOW` 打开 fd、对 fd 做 `fstat` 并直接从同一 fd 读取（消除换链 TOCTOU，ELOOP 拒绝）；预签名 URL 须与服务地址同源或同主机名且同协议，或在 `uploadOrigins` 精确命中（带 scheme 的条目只匹配 origin；无 scheme 的条目只匹配 `host:port` 且不限协议——S10 取舍：保留无 scheme 写法兼容 `rustfs.example.net:9000`，字段说明里注明「建议一律带协议」）；结果回显绝对路径与大小。文件整读进内存后单次 PUT，受 200MB 与宿主约 60 秒工具调用上限约束（流式 PUT 会改变预签名 chunked / Content-Length 形态，暂不改）。
- 不自动重试（429 / 5xx），避免放大限流与重复副作用。
- 超时：普通请求 45s（`DEFAULT_TIMEOUT_MS`），上传 PUT 55s（`UPLOAD_TIMEOUT_MS`），均低于宿主 `MCP_CALL_TIMEOUT_MS = 60_000`；超时转 `LOOMVEC_TIMEOUT`，取消转 `CANCELLED`。

---

## 5. 输出瘦身

- 所有工具返回紧凑 JSON（无缩进）；`jsonResult` 经 `slimValue` 递归限制：字符串默认 ≤2000 字符（按工具可调 500–4000）、数组默认 ≤50 项、嵌套 ≤8 层，截断时附 `_truncated: { paths, note }`（`paths` 标出被截字段，`note` 提示用 `limit / offset / cursor / q` 或通用工具）。
- 分页提示：`list_assets` 回传 `next_cursor` 并提示翻页；`list_asset_units` / `list_graph_entities` / `list_graph_merges` 回传 `total`，`list_asset_units` 在未取完时提示调整 `offset / limit`。
- 各异构写工具返回关键对象（`asset` / `space` / `folder` / `knowledge_base` / `job` / `unit` 等）与必要 `note`（入库后轮询 `list_asset_jobs`）。

---

## 6. 测试

- `test/lib.test.js`（7 用例）：`normalizeBaseUrl`（去斜杠 / 容错 `/api/v1` / 子路径 / 拒非 http(s) / 拒内嵌凭据）、`maskApiKey` / `redactSecrets`（含 URL 编码）、`normalizeUserApiPath`（允许 / 拒绝清单 + 点段 / 全角句点 / SSE 与附件变体）、`describeLoomvecError`（401/403/422/429/502/500/未知）、`slimValue` / `jsonResult`、参数读取（ID 校验、整数范围）、`LoomvecApi`（`redirect: 'manual'` + 3xx 拒绝、上传域名精确白名单）。
- `test/integration.test.js`（16 用例）：本地 `http.createServer` mock LoomVec + `@modelcontextprotocol/sdk` Client / StdioClientTransport 拉起打包后的 `server.mjs`：
  1. 工具清单 59 个、逐工具 `classifyRiskDetailed` 与预期一致（read 24 / write 25 / destructive 10）、描述前缀与宿主名长度、无 Key 泄露；
  2. `initialize.instructions` 内容；
  3. `get_connection_context`：`X-API-Key`、无 `Authorization`、`/me`、脱敏、租户级 Key 警告；
  4. 配置缺失 / 非法地址：结构化状态与可执行指引、不发请求；
  5. `baseUrl` 带 `/api/v1/` 后缀不重复拼接；
  6. 错误映射：401（上游回显 Key → `[REDACTED]`、只请求 1 次）、403（`required_scope` 提示读写）、422（字段级错误）、429（不重试、只 1 次）、404、502、500；
  7. **全部 24 个只读工具**逐一调用成功，且只发 GET（`search_knowledge` 为 POST `/api/v1/search`），无写请求、无 `Authorization`；
  8. 通用工具：13 个管理域 / 密钥 / 穿越路径逐一拒绝且零请求、SSE 拒绝、文本响应（WebVTT）、完整 URL 容错、query 数组重复参数、POST body、204 处理、GET 带 body 拒绝；
  9. 全部写入工具的方法 / 路径 / body 断言（含缺字段校验、枚举校验、`reject` 必填 `reason`）；
  10. `upload_local_file_asset` 三步直传：预签名请求体、PUT 不带 Key 且 Content-Type 一致、登记请求体；非绝对路径 / 不存在 / 目录本地拦截；敏感路径（含 `~/.config` / `~/.local/share` / `~/Library/Application Support` / shell 历史 / `~/.gitconfig` / `/tmp` / `/private/var/tmp` / `/opt`）/ 敏感文件 / 符号链接 / 未知后缀 / 跨域 upload_url 本地拒绝且零请求；`name` 只影响显示名（来源后缀决定校验与 Content-Type，`name` 不能绕过）；
  11. 全部破坏性工具的请求与默认值（`rebuild_space_graph.reprocess_assets=true`）；
  12. 输出瘦身：预览 / 分片 / 检索长文本截断与 `_truncated`、游标提示、`limit` 默认值、`tag_ids` 逗号拼接、非法 ID 拦截、未知工具；
  13. 多连接：两个实例各自备注与 Key，互不混淆；
  14. 重定向：普通接口与预签名 PUT 返回 307 时失败，第二个 origin 零请求；
  15. 成功响应统一脱敏（服务端回显的 Key → `[REDACTED]`）；
  16. README / DESIGN / plugin.json / mcp manifest 清单与工具清单一致。
- `node packages/app-validator/dist/cli.js validate plugins/mcp-loomvec`：PASS（0 error / 0 warning）。
- 风险分级：测试内用 `packages/shared/dist/policy/risk.js` 实测（不另建脚本）。

---

## 7. 已知限制与待决定项

1. **未做真机冒烟**：本机没有可用的 LoomVec PAT；自动化测试全部基于 mock。`upload_local_file_asset` 的三步直传对对象存储预签名行为（Content-Type 与签名一致、PUT 的 Content-Length 处理）建议真机优先验证。
2. **通用工具能否触达 `/api/v1/agent/*`**：目前允许（除 SSE 与 multipart 外），以便覆盖「Key 能调用的所有能力」；如希望更保守，可加白名单或屏蔽 `/api/v1/agent`。
3. **是否把 MinerU 兼容层 `/api/v4/*` 或 agent 非 SSE 端点做成专用工具**：首版未做；`/api/v4` 不在通用工具允许前缀内。
4. **上传文件大小与超时**：读入内存 + 单次 PUT，200MB 上限与宿主 60s 工具调用上限可能先触发；如需更大文件需要分片上传（multipart）支持。
5. **本地文件路径限制**：MCPB 进程拿不到用户工作目录，上传路径采用敏感目录 / 文件名黑名单（含用户配置、应用数据、shell 历史与 `/tmp`、`/opt`）+ 系统目录限制 + realpath 复核 + `O_NOFOLLOW` fd 读取，未限定在某个工作目录内；整文件读入内存（流式 PUT 暂未做，避免改变预签名 PUT 的请求形态）。
6. **PG / SQLite 无本地状态**：插件不落盘任何数据。
