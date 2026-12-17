# LoomVec 连接

连接你的 **LoomVec** 知识库服务，让 Bot 在授权范围内查询、检索、上传与管理知识库内容：支持添加**多个 LoomVec 连接**条目并分别绑定给不同 Bot；API Key 只保存在本机密钥库，经环境变量注入，任何工具输出与错误消息都不回显 Key。

- 一条连接 = 一个 LoomVec 服务地址（origin）+ 一个 API Key（LoomVec 用户中心创建的 `lv_` 开头 PAT）；
- 覆盖该 API Key 能调用的**全部用户态能力**：空间与配额、检索、资产与分片、文件夹、知识库标签、成员、图谱、审核、通知；
- 常用接口提供 **59 个专用工具**（只读 24 / 写入 25 / 破坏性 10，含 2 个通用接口工具）；
- 写入后可用 `list_asset_jobs` 轮询处理进度；删除类工具与通用写接口在宿主侧按破坏性确认。

## 安装前准备

1. 一个可访问的 LoomVec 服务地址（origin），例如 `http://localhost:38080` 或 `https://kb.example.com`；粘贴带 `/api/v1` 后缀的地址也可以，插件会自动归一化。
2. 在 LoomVec **用户中心 → API Key** 创建一个 API Key（`lv_` 开头）：
   - **同时勾选「读取」与「写入」权限**（只勾「写入」无法读取，调用会 403）；
   - 有效期按需选择（30 / 90 / 365 天或永不），过期或被吊销后调用会返回 401，需要重新创建并更新连接；
   - 建议用**个人 API Key**（租户级 Key 的 `user_id` 以 `apikey:` 开头，个人空间相关接口可能不可用；`get_connection_context` 会给出提示）。
   - API Key 的实际权限 = Key 声明的 scope（`read` / `write`）∩ 绑定用户在 LoomVec 中的角色；auditor 等只读角色即使勾选 write 也无法写。

## 添加连接并绑定给 Bot

1. 安装本插件（推荐在扩展中心安装 `dist/loomvec-0.1.0.kepcup`）。
2. 打开「扩展中心 → 已安装 → LoomVec 连接 → 管理」，点添加条目，每条对应一个 LoomVec 连接：
   - **备注**（选填）：如「公司知识库」「个人空间」；会显示在 Bot 的工具描述前缀「当前连接：<备注>」里，多连接时用于确认目标；
   - **服务地址**（必填）：LoomVec 的访问地址（origin），如 `https://kb.example.com`；
   - **API Key**（必填，敏感字段）：只进本机密钥库，不写入设置或日志；
   - **上传域名白名单**（选填）：LoomVec 对象存储预签名直传使用独立域名时填写允许的上传地址（逗号分隔）：**建议一律带协议**：带协议写完整 origin（如 `https://s3.example.com`，精确匹配协议 + 主机 + 端口）；不带协议的条目按 `host:port` 精确匹配（如 `rustfs.example.net:9000`，不限协议），与带协议条目的语义不一致。留空时只允许与服务地址同源，或同主机名且同协议的地址（如本地对象存储换端口）。
3. 需要多个连接就添加多个条目；每个条目独立注入 Key、独立配置。
4. 到 Bot 详情展开「插件」卡片，勾选要交给这个 Bot 使用的连接条目（可以只绑一个，也可以绑多个让 Bot 按备注区分）。

## Bot 怎么用

绑定后 Bot 会看到 59 个工具，按能力分组（完整清单见下表）：

### 只读（24）

| 工具 | 作用 |
|---|---|
| `get_connection_context` | 当前连接备注 / 服务地址 / 脱敏 Key + `GET /me` 身份与连通性；首次与排障先调用 |
| `list_spaces` / `get_space` / `get_space_usage` | 空间列表、详情、用量与配额 |
| `get_extraction_profiles` / `get_space_taxonomy` | 抽取领域配置；空间分类 + 标签 + 元数据字段聚合 |
| `list_folders` / `list_assets` / `get_asset` / `get_asset_preview` | 文件夹树；资产列表（过滤 + 游标分页）；资产详情；解析预览 |
| `list_asset_jobs` / `list_asset_units` / `get_asset_playback` | 处理任务进度；分片列表（offset 分页）；音视频播放信息 |
| `search_knowledge` | 知识检索（POST /api/v1/search，可限定空间 / 标签 / 分类 / 资产 / 单元类型，可开关重排、图谱、搜图） |
| `get_graph_stats` / `list_graph_entities` / `list_graph_merges` | 图谱统计、实体列表、合并日志 |
| `list_knowledge_bases` / `list_knowledge_base_members` / `list_space_members` | 知识库列表与成员、空间成员 |
| `get_review_queue` / `list_notifications` / `list_public_spaces` | 待审核队列、通知（含未读数）、可见公共空间及链接状态 |
| `read_loomvec_api` | 通用只读：GET 任意 `/api/v1/` 用户态接口（如 `/assets/{id}/subtitles`、`/assets/duplicate-check`、`/agent/*`） |

### 写入（25）

`create_space`、`update_space`、`create_folder`、`rename_folder`、`move_folder`、`copy_folder`、`create_text_asset`、`upload_local_file_asset`、`update_asset`（含移动文件夹）、`copy_asset`、`auto_rename_asset`、`retry_asset`、`create_unit`、`update_unit`、`run_graph_merge`、`create_knowledge_base`、`update_knowledge_base`、`confirm_knowledge_base`、`merge_knowledge_bases`、`set_knowledge_base_member`、`add_space_member`、`change_member_role`、`review_asset`、`link_public_space`、`mark_notifications_read`。

- `upload_local_file_asset`：三步入库 —— `POST /api/v1/uploads` 取预签名 → PUT 直传（**不带 API Key**，Content-Type 与签名一致）→ `POST /api/v1/assets` 登记并触发管线。`file_path` 需为本机绝对路径（支持 `~/…`），返回结果回显解析后的绝对路径与大小；单文件 ≤ 200MB（LoomVec 默认上限）；**来源文件后缀**在本地按 LoomVec 默认白名单强制校验（pdf / docx / pptx / xlsx / txt / md / markdown / 图片 / 音视频），不符合直接拒绝，`name` 只是入库显示名、不能覆盖来源后缀校验也不影响默认 Content-Type；**敏感路径本地拦截**（`~/.ssh`、`~/.aws`、`~/.gnupg`、`~/.kepcup`、`~/.config`、`~/.local`、`~/Library/Application Support`、`~/Library/Caches`、shell 历史 `~/.zsh_history` / `~/.bash_history` / `~/.python_history` 等、`~/.gitconfig`、`.env*`、密钥 / 凭据文件，以及 `/etc`、`/usr`、`/tmp`、`/private/var/tmp`、`/opt` 等系统 / 可写挂载目录；先对字面路径与 realpath 复核，再用 `O_NOFOLLOW` 打开 fd 做 fstat 并直接从同一 fd 读取，防止换链）；预签名 PUT 目标必须与服务地址同源、同主机名且同协议，或精确命中连接条目「上传域名白名单」配置的 origin / host:port。
- `create_text_asset`：文本 / Markdown 直接入库。
- `update_asset` 同时承担「移动资产到文件夹 / 移回根目录」（PATCH 的 `folder_id` / `unset_folder`），因此未单列 move_asset_location。

### 破坏性（10）

`delete_asset`、`delete_folder`（级联）、`delete_space`（级联）、`delete_units`（批量删分片）、`rebuild_space_graph`（重建图谱，默认同时重处理资产）、`delete_knowledge_base`、`remove_space_member`、`remove_knowledge_base_member`、`rollback_graph_merge`，以及通用写接口 `call_loomvec_api`（任意方法，仅限 `/api/v1/` 用户态路径）。

宿主按工具名与注解做风险分级：只读工具默认免确认；写入每次确认；破坏性工具每次确认并显示警示。插件已用 `packages/shared/dist/policy/risk.js` 实测全部 59 个工具分类（见测试）。

### 通用接口工具

- `read_loomvec_api` / `call_loomvec_api` 用于覆盖没有专用工具的用户态能力（如 `/api/v1/agent/*`、`/api/v1/assets/{id}/subtitles`、`/api/v1/assets/duplicate-check`）。
- 只允许 `/api/v1/` 下的路径，并**屏蔽** `/api/v1/admin`（管理域）、`/api/v1/ops`（运营公共空间）、`/api/v1/api-keys`（密钥管理）、`/api/v1/auth`、`/api/v1/oauth`；路径先按与 URL 拼接一致的方式归一化，再在归一化后的 lowercase 路径上做前缀匹配；拒绝 `.` / `..` 段（含 `%2e`、`%252e` 等多次编码形态与全角 / 表意句点 `．` `。` `｡`，每层解码形态先做 NFKC 归一后再判）、`//`、反斜杠、分号矩阵参数、编码斜杠（`%2f` / `%5c`）与空白 / 控制字符；校验与发请求使用同一份归一化路径（请求前在 URL 构造后再复核一次）；`query` 数组按同名重复参数发送。
- SSE 流式接口（`POST /api/v1/agent/sessions/{id}/messages`）与 multipart 会话附件接口（`/api/v1/agent/sessions/{id}/attachments`）不支持，会被明确拒绝（尾斜杠、百分号编码段等变体按每层解码形态同样拒绝）。
- 不跟随 HTTP 重定向：服务端返回 3xx 时直接报错（`LOOMVEC_REDIRECT`），不会把 `X-API-Key` 或预签名 PUT 的文件体转发到重定向目标。

### 典型对话

> 用户：在「公司知识库」里搜一下 RAG 评测方法。
> Bot：`get_connection_context` → `list_spaces` 找到空间 id → `search_knowledge`（space_id + query）→ 引用分片并给出资产名。

> 用户：把这份 PDF 传到「公司知识库」的「论文」文件夹。
> Bot：`list_folders` 找到文件夹 id → `upload_local_file_asset`（本机绝对路径）→ `list_asset_jobs` 轮询直到 `ready` → 汇报资产名与状态。

> 用户：把那个重复的文档删掉。
> Bot：复述资产名与所在空间，用户确认 → `delete_asset`（不可恢复）。

## 限制与已知事项

- **鉴权头**：LoomVec REST 只接受 `X-API-Key`；插件只发这个头（不会发 `Authorization`）。
- **不自动重试**：429 限流、5xx 均不循环重试；429 时等约 1 分钟再试。限流为 60 秒固定窗口（Key 默认 600 次/分、全局默认 300 次/分，无 `Retry-After`）。
- **不跟随重定向**：`fetch` 使用 `redirect: 'manual'`，任何 3xx 响应都直接失败（避免跨域转发 API Key 或上传文件内容）；服务地址如需 http → https 跳转请直接填写最终地址。
- **成功响应统一脱敏**：工具成功返回的文本在回传前统一经过 `redact`，服务端回显的 API Key 也会被替换为 `[REDACTED]`。
- **租户级 Key**：`/me` 返回的 `user_id` 以 `apikey:` 开头表示租户级 Key，部分按用户身份的接口不可用；插件只提示，不阻断。
- **无法自省 scope**：`/me` 不返回当前 Key 的 scopes，权限不足只能在调用时通过 403 体现。
- **上传**：单文件读取进内存后直传（改流式 PUT 会改变预签名直传的 chunked / Content-Length 形态，兼容性风险大，暂保留整读），受 200MB 与宿主约 60 秒工具调用上限约束；上传工具属写入，宿主会先确认；`file_path` 拒绝敏感目录 / 敏感文件 / 可写挂载目录与符号链接指向的敏感目标（并以 `O_NOFOLLOW` fd 读取消除换链），但普通可读文件仍可上传，请只对可信内容使用。对象存储使用独立域名时需在连接条目填写「上传域名白名单」，否则预签名直传会被拒绝；对象存储上传失败（签名过期 / 配置问题）返回 502 类提示。
- **输出截断**：列表 / 长文本默认截断（附 `_truncated` 提示与可用分页参数）；用 `limit` / `offset` / `cursor` / `q` 缩小范围。
- **未提供专用工具的能力**：MinerU 兼容层 `/api/v4/*`（首版不纳入通用工具）、会话附件 multipart 上传、SSE 流式问答；可用 `call_loomvec_api` 触达其余 `/api/v1/agent/*` JSON 端点。
- **尚未真机验证**：本版本的全部自动化测试基于本地 mock LoomVec 接口；尚未对真实 LoomVec 服务做真机冒烟。`upload_local_file_asset` 的直传依赖对象存储预签名行为（Content-Type 与签名一致），建议安装后优先验证连通与上传链路。
- **对比原 openapi 的取舍**：未单列 `get_asset_subtitles`（由 `read_loomvec_api` 返回 WebVTT 文本）、`get_asset_duplicate_check`、`move_asset_location`（并入 `update_asset`），以把工具总数控制在 59（宿主单实例上限 64）。

## 本地开发、构建与测试

```sh
cd plugins/mcp-loomvec
node build.mjs                 # 校验清单一致性 + esbuild 单文件 + 生成 mcp/loomvec.mcpb
node --test test/lib.test.js test/integration.test.js   # 23 个用例（lib 7 + integration 16），用本地 mock，不联网
```

打包 `.kepcup`（仓库根目录执行）：

```sh
node packages/app-validator/dist/cli.js validate plugins/mcp-loomvec
node packages/app-validator/dist/cli.js pack plugins/mcp-loomvec \
  --out plugins/mcp-loomvec/dist/loomvec-0.1.0.kepcup
```

本地安装：KepCup → 扩展中心 → 从本地文件安装 → 选择 `dist/loomvec-0.1.0.kepcup`（本地开发者包会有「未审核」提示）。

- 调试：设置 `LOOMVEC_DEBUG=1` 可把请求方法 / 路径 / 状态写到 stderr（不含 API Key）。
