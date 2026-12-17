---
name: loomvec
description: LoomVec 知识库连接：查看空间与用量、检索知识（search_knowledge）、浏览或预览资产与分片、上传本机文件或文本入库、管理文件夹 / 知识库 / 成员 / 图谱 / 审核与通知；支持多个 LoomVec 连接分别绑定不同 Bot。用户提到 LoomVec、知识库、空间、检索、上传文档入库、资产、图谱、知识库管理时使用。
---

# LoomVec 连接

通过本插件访问用户绑定的 LoomVec 知识库服务。每条连接对应一个 LoomVec 服务地址 + 一个 API Key；一个 Bot 可以绑定多个连接。

## 多连接：先确认目标，不要混淆

- 每个连接的**备注**会出现在所有工具描述的前缀「当前连接：<备注>」里；`get_connection_context` 也会返回当前连接的备注、服务地址与脱敏 Key，并调用 `/me` 返回当前身份。
- 每次开始操作前先调用 `get_connection_context`；如果 Bot 绑定了多个连接而用户没有说明用哪个，先向用户确认（列出备注），不要猜。
- 给用户的汇报里带上「连接：<备注>」。

## 标准流程

1. **确认连接**：`get_connection_context`。若返回 `status: "unauthorized"`，把 401 的指引告诉用户（到 LoomVec 用户中心 → API Key 检查 / 重新创建 Key 并更新连接条目）；若 `warnings` 提示是租户级 Key，提醒用户改用个人 API Key。
2. **找空间**：`list_spaces` 找到目标空间的 `id`（名称、类型、我的角色）→ 需要详情 / 用量用 `get_space` / `get_space_usage`；需要分类、标签、元数据字段用 `get_space_taxonomy`。
3. **检索与阅读**：
   - 问答 / 找资料：`search_knowledge`（query 必填，可限定 `space_id`、`tag_ids`、`category_id`、`asset_ids`、`unit_types`、`top_k`、`rerank`、`use_graph`）；
   - 浏览资产：`list_assets`（按 `space_id` / `folder_id` / `q` / `status` / `ext` 过滤；分页用 `next_cursor` → `cursor`）；
   - 看单个资产：`get_asset`、`get_asset_preview`（解析预览）、`list_asset_units`（分片，offset / limit 翻页）、`list_asset_jobs`（处理进度）、`get_asset_playback`（音视频）。
4. **写入**：
   - 上传本机文件：`upload_local_file_asset`（提供本机绝对路径；调用前向用户复述解析后的绝对路径与文件大小；拒绝 `~/.ssh`、`~/.aws`、`~/.gnupg`、`~/.kepcup`、`~/.config`、`~/.local/share`、`~/Library/Application Support`、shell 历史、`~/.gitconfig`、`.env*`、密钥 / 凭据文件、系统目录与 `/tmp`、`/opt` 等敏感路径；来源文件后缀必须在白名单内，否则改用 `create_text_asset`，`name` 只是显示名、不能绕过来源后缀校验）；
   - 直接写入文本 / Markdown：`create_text_asset`；
   - 整理：`create_folder` / `rename_folder` / `move_folder` / `copy_folder`；`update_asset`（改名、标签、分类、元数据、移动到文件夹）；`copy_asset` / `auto_rename_asset`；
   - 处理失败或想重跑：`retry_asset`（step：parse / chunk / graph / embed / index）；
   - 手动补片 / 改片：`create_unit` / `update_unit`。
5. **入库后轮询**：资产写入后 `status` 依次为 `pending` → `processing` → `ready` / `failed`；用 `list_asset_jobs` 查看各步骤状态与失败原因（任务状态：pending / running / succeeded / failed）。`ready` 之后才能被检索到。
6. **知识库 / 成员 / 审核 / 图谱**：按需使用 `list_knowledge_bases`、`create_knowledge_base`、`confirm_knowledge_base`、`merge_knowledge_bases`、`list_knowledge_base_members`、`set_knowledge_base_member`；`list_space_members`、`add_space_member`、`change_member_role`；`get_review_queue` + `review_asset`（approve / reject，驳回必须给 reason）；`get_graph_stats`、`list_graph_entities`、`list_graph_merges`、`run_graph_merge`、`rollback_graph_merge`。

## 破坏性操作：先向用户确认

以下工具会删除或大面积变更数据，**调用前必须向用户复述对象（空间 / 资产 / 文件夹名称、影响范围）并取得明确同意**：

- `delete_asset`（同时删除分片与索引）、`delete_folder`（级联子文件夹与其中资产）、`delete_space`（级联空间全部内容）、`delete_units`（批量删除分片）、`rebuild_space_graph`（清空并重建图谱，耗时较长）、`delete_knowledge_base`、`remove_space_member`、`remove_knowledge_base_member`、`rollback_graph_merge`。
- `call_loomvec_api` 可发起任意写请求（含 DELETE），同样只在用户明确要求时使用。

## 通用接口工具（覆盖没有专用工具的能力）

- `read_loomvec_api`（只读）：GET 任意 `/api/v1/` 下的用户态接口。
- `call_loomvec_api`（需确认）：任意方法 + `/api/v1/` 路径 + JSON body。
- 限制：只允许 `/api/v1/`；**禁止** `/api/v1/admin`、`/api/v1/ops`、`/api/v1/api-keys`、`/api/v1/auth`、`/api/v1/oauth`；path 会先归一化再校验，禁止 `.` / `..` 段（含 `%2e` / `%252e` 等编码形态与全角 / 表意句点）、`//`、反斜杠、分号参数、编码斜杠与 `?` 查询串（参数放 `query`）；不支持 SSE 流式接口（`POST /api/v1/agent/sessions/{id}/messages`）和 multipart 上传（`/api/v1/agent/sessions/{id}/attachments`）；服务端 3xx 重定向会被直接拒绝（检查连接条目的「服务地址」）。
- 典型用法：`read_loomvec_api` 读 `/api/v1/assets/{id}/subtitles`（返回 WebVTT 文本）、`/api/v1/assets/duplicate-check?checksum=...`、`/api/v1/agent/*` 等。

## 错误与限制

- **401**：API Key 无效、过期或已吊销 → 让用户到 LoomVec 用户中心 → API Key 重新创建并更新连接条目；不要反复重试。
- **403**：权限不足。API Key 的 scope 只有 `read` / `write` 两类，实际权限 = Key 声明 ∩ 绑定用户角色；**创建 Key 时必须同时勾选「读取」和「写入」**（只勾写入无法读取）；另外确认用户在目标空间角色（owner > editor > viewer）足够。
- **429 限流**：LoomVec 按 Key（默认 600 次 / 分钟）和全局（默认 300 次 / 分钟）做 60 秒固定窗口限流，无 Retry-After。**被限流后等待约 1 分钟再试，不要连续重试**。
- **422**：参数校验失败，按消息里的 `字段路径: 说明` 修正参数。
- **404**：资源不存在或无权访问；核对 id。
- **502 / 500**：上游或服务内部错误，可以稍后再试一次；持续失败请用户联系 LoomVec 管理员。
- 列表类工具默认只返回有限条数，分页参数：资产列表用 `cursor`（上一页的 `next_cursor`），其余用 `offset` / `limit`；返回里的 `_truncated` 表示部分长字段 / 长列表已截断。
- 任何情况下都不要把 API Key 写进回复、日志或文件里；插件输出只给脱敏值（如 `lv_****1234`）。
