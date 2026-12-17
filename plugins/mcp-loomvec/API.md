# LoomVec 用户态接口对照（API.md）

来源：`/Users/pengfeilee/www/loomvec/openapi.json` 与 `services/api/src/loomvec/api/routes/*.py`（2026-12-03 快照）。

- Base 路径：`<baseUrl>/api/v1`
- 鉴权：`X-API-Key: lv_...`（REST 只认此头；`Authorization: Bearer lv_...` 仅 MCP / `/api/v4` 兼容层接受）
- 错误体：`{"code","message","details"}`
- scope：`read` / `write`；实际 = Key 声明 ∩ 绑定用户角色派生。
- 限流：60 秒固定窗口；Key 默认 600/分、全局默认 300/分；429 无 `Retry-After`。
- 通用工具 `read_loomvec_api` / `call_loomvec_api` 只允许 `/api/v1/`，屏蔽 `/admin`、`/ops`、`/api-keys`、`/auth`、`/oauth`。

## 空间与配额

| 方法 | 路径 | 工具 | 备注 |
|---|---|---|---|
| GET | `/api/v1/spaces` | `list_spaces` | `{items:[...]}` |
| POST | `/api/v1/spaces` | `create_space` | `name` 必填；`space_type` shared / personal / public；`chunk_preset` balanced / fine / long；`chunk_strategy` llm / structural；`graph_extraction` on / off |
| GET | `/api/v1/spaces/{space_id}` | `get_space` | |
| PATCH | `/api/v1/spaces/{space_id}` | `update_space` | 另含 `quota_file_count` / `quota_storage_bytes` / `review_required` |
| DELETE | `/api/v1/spaces/{space_id}` | `delete_space` | 级联，204 |
| GET | `/api/v1/spaces/{space_id}/usage` | `get_space_usage` | |
| GET | `/api/v1/extraction-profiles` | `get_extraction_profiles` | `{default, items:[{key,label,description,...}]}` |
| GET | `/api/v1/spaces/{space_id}/categories` | `get_space_taxonomy`（聚合） | |
| GET | `/api/v1/spaces/{space_id}/tags` | `get_space_taxonomy`（聚合） | |
| GET | `/api/v1/spaces/{space_id}/metadata-fields` | `get_space_taxonomy`（聚合） | |

## 文件夹

| 方法 | 路径 | 工具 | 备注 |
|---|---|---|---|
| GET | `/api/v1/spaces/{space_id}/folders` | `list_folders` | |
| POST | `/api/v1/spaces/{space_id}/folders` | `create_folder` | `name` 必填，`parent_id` 选填 |
| PATCH | `/api/v1/folders/{folder_id}` | `rename_folder` | `{name}` |
| POST | `/api/v1/folders/{folder_id}/move` | `move_folder` | `{parent_id}`；null / 省略 = 根目录 |
| POST | `/api/v1/folders/{folder_id}/copy` | `copy_folder` | 递归含资产；`{parent_id}` |
| DELETE | `/api/v1/folders/{folder_id}` | `delete_folder` | 级联软删，204 |

## 资产、上传与分片

| 方法 | 路径 | 工具 | 备注 |
|---|---|---|---|
| GET | `/api/v1/assets` | `list_assets` | query：`cursor, limit(1..100, 默认20), status, ext, tag_ids(逗号分隔), category_id, review_status, space_id, folder_id(root 哨兵), q`；返回 `{items, next_cursor}` |
| POST | `/api/v1/uploads` | `upload_local_file_asset`（第 1 步） | body `{filename, size, content_type?, space_id?, folder_id?}` → `{key, upload_url, method:"PUT", expires_in}` |
| PUT | 预签名 `upload_url` | `upload_local_file_asset`（第 2 步） | 不带 API Key；`Content-Type` 与签名一致 |
| POST | `/api/v1/assets` | `upload_local_file_asset`（第 3 步） | body `{key, filename, size, content_type?, space_id?, folder_id?}` → AssetOut |
| POST | `/api/v1/assets/text` | `create_text_asset` | body `{name, content, space_id?, folder_id?}` |
| GET | `/api/v1/assets/{asset_id}` | `get_asset` | |
| PATCH | `/api/v1/assets/{asset_id}` | `update_asset` | `name / tags / category_id / unset_category / metadata / folder_id / unset_folder` |
| DELETE | `/api/v1/assets/{asset_id}` | `delete_asset` | 204 |
| POST | `/api/v1/assets/{asset_id}/copy` | `copy_asset` | `{target_space_id?, target_folder_id?}` |
| POST | `/api/v1/assets/{asset_id}/auto-rename` | `auto_rename_asset` | |
| GET | `/api/v1/assets/{asset_id}/preview` | `get_asset_preview` | `{mode, content, url, original_url, parsed_url, page_count}` |
| GET | `/api/v1/assets/{asset_id}/jobs` | `list_asset_jobs` | `[{id, job_type, status, progress, attempts, error, job_meta, started_at, finished_at}]` |
| POST | `/api/v1/assets/{asset_id}/retry` | `retry_asset` | `step` ∈ parse / chunk / graph / embed / index；`chunk_strategy / extraction_profile / graph_extraction` 仅 parse / chunk 起跑生效 |
| GET | `/api/v1/assets/{asset_id}/units` | `list_asset_units` | `limit(1..100) / offset / unit_type / q` → `{items, total}` |
| POST | `/api/v1/assets/{asset_id}/units` | `create_unit` | `{content, title?, keywords?, unit_type?}` |
| PATCH | `/api/v1/assets/{asset_id}/units/{unit_id}` | `update_unit` | `content / title / keywords` |
| POST | `/api/v1/assets/{asset_id}/units/bulk-delete` | `delete_units` | `{unit_ids:[...]}`，204 |
| GET | `/api/v1/assets/{asset_id}/playback` | `get_asset_playback` | 媒体资产 |
| GET | `/api/v1/assets/{asset_id}/subtitles` | `read_loomvec_api` | 返回 `text/vtt` 纯文本 |
| GET | `/api/v1/assets/duplicate-check` | `read_loomvec_api` | 需 write scope；`checksum` 必填 |
| POST | `/api/v1/assets/{asset_id}/review` | `review_asset` | `{action: approve|reject, reason?}`；reject 必填 reason；owner |

## 检索

| 方法 | 路径 | 工具 | 备注 |
|---|---|---|---|
| POST | `/api/v1/search` | `search_knowledge` | `{query, space_id?, top_k(1..50), tag_ids?, category_id?, asset_ids?, unit_types?, rerank?, use_graph?, image_search?}` → `{items, total}`；无副作用 |

## 图谱

| 方法 | 路径 | 工具 | 备注 |
|---|---|---|---|
| GET | `/api/v1/spaces/{space_id}/graph/stats` | `get_graph_stats` | |
| GET | `/api/v1/spaces/{space_id}/graph/entities` | `list_graph_entities` | `q / type / limit(1..200) / offset` → `{items, total}` |
| GET | `/api/v1/spaces/{space_id}/graph/merges` | `list_graph_merges` | `limit / offset` → `{items, total}` |
| POST | `/api/v1/spaces/{space_id}/graph/merge/run` | `run_graph_merge` | owner |
| POST | `/api/v1/spaces/{space_id}/graph/merges/{log_id}/rollback` | `rollback_graph_merge` | owner |
| POST | `/api/v1/spaces/{space_id}/graph/rebuild` | `rebuild_space_graph` | `{reprocess_assets=true}`；低优队列 |

## 知识库（标签）与成员

| 方法 | 路径 | 工具 | 备注 |
|---|---|---|---|
| GET | `/api/v1/spaces/{space_id}/knowledge-bases` | `list_knowledge_bases` | `status` = active / pending |
| POST | `/api/v1/spaces/{space_id}/knowledge-bases` | `create_knowledge_base` | `{name, parent_id?}` |
| PATCH | `/api/v1/spaces/{space_id}/knowledge-bases/{kb_id}` | `update_knowledge_base` | `name / parent_id` |
| POST | `/api/v1/spaces/{space_id}/knowledge-bases/{kb_id}/confirm` | `confirm_knowledge_base` | pending → active |
| POST | `/api/v1/spaces/{space_id}/knowledge-bases/{kb_id}/merge` | `merge_knowledge_bases` | `{target_id}` |
| DELETE | `/api/v1/spaces/{space_id}/knowledge-bases/{kb_id}` | `delete_knowledge_base` | 204 |
| GET | `/api/v1/spaces/{space_id}/knowledge-bases/{kb_id}/members` | `list_knowledge_base_members` | |
| PUT | `/api/v1/spaces/{space_id}/knowledge-bases/{kb_id}/members` | `set_knowledge_base_member` | `{username, role?=viewer}` |
| DELETE | `/api/v1/spaces/{space_id}/knowledge-bases/{kb_id}/members/{user_id}` | `remove_knowledge_base_member` | 204 |
| GET | `/api/v1/spaces/{space_id}/members` | `list_space_members` | |
| POST | `/api/v1/spaces/{space_id}/members` | `add_space_member` | `{username, role?=viewer}` |
| PATCH | `/api/v1/spaces/{space_id}/members/{user_id}` | `change_member_role` | `{role}`（owner / editor / viewer） |
| DELETE | `/api/v1/spaces/{space_id}/members/{user_id}` | `remove_space_member` | 204 |

## 审核、通知、公共空间

| 方法 | 路径 | 工具 | 备注 |
|---|---|---|---|
| GET | `/api/v1/spaces/{space_id}/review/queue` | `get_review_queue` | `{items}` |
| GET | `/api/v1/notifications` | `list_notifications` | `unread_only`、`limit` → `{items, unread_count}` |
| POST | `/api/v1/notifications/{notification_id}/read` | `mark_notifications_read` | 传 `notification_id` |
| POST | `/api/v1/notifications/read-all` | `mark_notifications_read` | 不传 `notification_id`，204 |
| GET | `/api/v1/public-spaces` | `list_public_spaces` | `{items:[{id,slug,name,description,created_at,linked}]}` |
| PUT | `/api/v1/public-spaces/{space_id}/link` | `link_public_space` | `{linked: boolean}` |

## 身份

| 方法 | 路径 | 工具 | 备注 |
|---|---|---|---|
| GET | `/api/v1/me` | `get_connection_context` | `{user_id, username, tenant_id, roles, unread_notifications?, tenant_name?}`；租户 Key 的 `user_id` 以 `apikey:` 开头 |

## 通用工具可触达的其它用户态接口（未做专用工具）

- `/api/v1/agent/*`：projects / sessions / status / workspace tree & file 等 JSON 端点（`POST /agent/sessions/{id}/messages` 是 SSE 流，拒绝；`attachments` 为 multipart，不支持）。
- 其余 openapi 中非 admin / ops / auth / oauth 的 JSON 端点。
- **不可访问**：`/api/v1/admin/*`、`/api/v1/ops/*`、`/api/v1/api-keys*`、`/api/v1/auth/*`、`/api/v1/oauth/*`、`/api/v4/*`（MinerU 兼容层）、`/healthz`、`/readyz`。
