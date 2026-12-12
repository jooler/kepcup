# 海报生成 API 使用记录（poster_generator 账号接口）

> 记录时间：2026-12-12 · 对应插件版本：0.2.0
>
> 插件**独立使用 poster_generator 自己的用户体系**：邮箱 + 密码登录，拿 `pg_session`
> Cookie；随后用同一账号的 AI 生成、参考图与导出接口。与实研派 / 其他应用无关，
> 也不使用 poster_generator 的合作方 API（`/api/partner/*`）。
> 上游没有公开文档与版本承诺，以下为当前代码与实测记录。

## 1. 基础约定

| 项 | 值 |
|---|---|
| Base URL | `https://poster.kepcup.app` |
| 登录 | `POST /api/auth/login`（邮箱 + 密码） |
| 会话 | `Set-Cookie: pg_session=<JWT>; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=604800` |
| 后续鉴权 | `Cookie: pg_session=<JWT>`（所有 `/api/*` 接口；**不支持** `Authorization: Bearer`） |
| JSON 请求头 | `Content-Type: application/json` |
| 错误包络 | `{"error":"<code>"}` + 对应 HTTP 状态 |
| 会话有效期 | 7 天；过期后重新登录 |
| 时间 / 配额 | 按 UTC 日界计数 |

插件里可用环境变量覆盖上游地址（只用于联调 / 自建）：

- `POSTER_GENERATOR_BASE`：海报服务，默认 `https://poster.kepcup.app`
- `POSTER_GENERATOR_STATE_DIR`：本地凭据 / 图片 / job 目录（测试）
- `POSTER_GENERATOR_DEBUG=1`：stderr 调试日志

## 2. 登录

### 2.1 邮箱 + 密码登录

```http
POST /api/auth/login
Content-Type: application/json

{"email":"user@example.com","password":"********"}
```

成功：

```http
HTTP/1.1 200 OK
Set-Cookie: pg_session=<JWT>; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=604800

{"user":{"id":"usr_xxx","email":"user@example.com","nickname":"...","enabled":true,...}}
```

失败：

| HTTP | `error` | 说明 |
|---|---|---|
| 400 | `invalid_email` | 邮箱格式不合法 |
| 401 | `invalid_credentials` | 邮箱或密码错误 |
| 403 | `account_disabled` | 账号被停用（密码正确也拒绝） |
| 429 | `rate_limited` | 5 次失败 / 15 分钟 / IP + 邮箱；`Retry-After` |

- 注册入口可能被服务端关闭（`REGISTRATION_DISABLED`）；插件假设用户已有账号。
- 登录成功后的 cookie 是 HttpOnly JWT；插件从 `Set-Cookie` 里取出 token 值自己保存，
  不走浏览器 Cookie 存储。

### 2.2 当前账号

```http
GET /api/auth/me
Cookie: pg_session=<JWT>
```

`{"user":{id,email,username,nickname,isAdmin,enabled,role,consoleRoutes}}`。
401 表示会话失效 / 账号停用，插件会清掉本地 token 并提示重新登录。

### 2.3 本地凭据文件

- 目录：`{KEPCUP_HOME:-~/.kepcup}/plugin-data/io.kepcup/poster-generator/`（0700）；
- 文件：`session-<sha256(邮箱) 前 24 位>.json`（0600，原子写入）：
  `{ version, token, savedAt, account: { id, nickname } }`；
- **不保存邮箱 / 密码**；密码由宿主 secrets 保存，只在登录时注入临时进程；
- `POSTER_GENERATOR_STATE_DIR` 可覆盖目录（测试 / 联调）。

## 3. AI 生成（SSE）

```http
POST /api/ai/generate-template
Content-Type: application/json
Cookie: pg_session=<JWT>

{
  "theme": "必填，≤120 字",
  "copy": "可选，≤50000 字",
  "style": "可选，≤60 字",
  "sizePreset": "xhs-vertical 等，必须是 SIZE_PRESETS 的键",
  "purpose": "可选，≤60 字",
  "instruction": "可选，≤1000 字",
  "referenceId": "可选，本人上传的参考图 id"
}
```

> 服务端 `instruction` 可选；**本插件强制要求 `requirement`（映射到 instruction）**，
> 用于保证 Bot 先与用户确认画面要求。这是插件层规则，不是服务端限制。

成功返回 `text/event-stream`，事件 `data:` 为 JSON：

```jsonc
{"stage":"queued"}
{"stage":"searching","query":"..."}   // 开启联网检索时
{"stage":"generating"}
{"stage":"validating"}
{"stage":"done","templateId":"tpl_xxx","html":"<!doctype html>...","imageDropped?":true,"referenceId?":"ref_xxx"}
{"stage":"failed","error":"generation_invalid"}
```

- `done` 的 `html` 是 poster_generator 的 DSL 设计稿（≤64KB），`templateId` 是该账号下的
  私有模板草稿 id；可在编辑器里继续修改。
- 服务端会写 `ai_generations` 生成记录 / AI 审计（含主题、文案、补充要求与模型交互），
  按服务端策略保留。
- 超时：单次模型请求 120s、最多 3 次校验重试；插件把整条 SSE 的预算设为 15 分钟。

错误：

| HTTP | `error` | 说明 |
|---|---|---|
| 400 | `bad_request` | 主题为空 / >120、缺 `sizePreset` |
| 400 | `bad_size` | `sizePreset` 不在尺寸表 |
| 400 | `bad_reference` | 参考图不存在 / 不属于当前账号 |
| 401 | `unauthorized` | 会话失效 |
| 429 | `quota_exceeded` | 当日 20 次 AI 生成已用完 |
| 429 | `model_busy` | 模型并发闸门已满；`Retry-After` |
| 503 | `model_gate_unavailable` | 并发控制不可用 |
| 503 | `llm_not_configured` | 服务端未配置模型 |

SSE `failed` 的 `error` 可能是稳定码（`generation_invalid` / `generation_provider_failed` /
`generation_failed` 等）或服务端兜底中文；插件原样映射为可操作提示。

## 4. 参考图

```http
POST /api/ai/reference-images
Content-Type: multipart/form-data
Cookie: pg_session=<JWT>

file=<png|jpg|webp，≤4MB>
```

成功 `201`：

```json
{"id":"ref_xxx","url":"/assets/file/references/...","mime":"image/png","width":1080,"height":1440,"bytes":12345}
```

- 只接受 png / jpg / webp，单张 ≤4MB；
- 生成请求带 `referenceId` 后，服务端把图片字节直接传给模型作为视觉参考；
- 未被设计稿关联的参考图由服务端在 24 小时后机会式清理；
- `DELETE /api/ai/reference-images/:id` 只能删除未关联的图（已关联返回 409）。

## 5. 导出

### 5.1 提交导出

```http
POST /api/export
Content-Type: application/json
Cookie: pg_session=<JWT>

{"html":"<AI done 返回的 html>","scale":1,"format":"png"}
```

成功：

```http
HTTP/1.1 202 Accepted
{"taskId":"exp_xxx"}
```

- 也支持 `{designId}` 代替 `html`；
- `scale` 只能是 1 / 2 / 3；`format` 只能是 `png` / `jpg`；插件固定 `1 + png`；
- HTML 必须过 poster_generator 的 DSL 校验，且 ≤64KB；
- 配额：20 次导出 / 天 / 账号（与 AI 生成分开计数）。

错误：`400 bad_request`、`400 html_too_large`、`400 invalid_html`、`401 unauthorized`、
`404 not_found`（designId 不属于当前账号）、`429 quota_exceeded`。

### 5.2 轮询导出

```http
GET /api/export/tasks/<taskId>
Cookie: pg_session=<JWT>
```

响应：

```jsonc
{"status":"queued"}
{"status":"running"}
{"status":"succeeded","url":"/assets/file/exports/<taskId>.png"}
{"status":"failed","error":"render_failed"}
```

- `url` 是**公开静态文件**，不需要 Cookie；插件只允许下载海报服务自身 origin；
- 服务端 Browser Rendering 单次渲染超时 30s；插件最多轮询 5 分钟；
- 导出任务没有删除 / 取消端点。

## 6. 尺寸预设

| `sizePreset` | 尺寸 | 适用 |
|---|---|---|
| `xhs-vertical` | 1080×1440 | 小红书 / 竖版海报（默认） |
| `xhs-note` | 1242×1660 | 小红书笔记长图 |
| `square-1080` | 1080×1080 | 方形海报 / 朋友圈 |
| `video-cover` | 1920×1080 | 视频封面 / B 站 |
| `classic-4-3` | 1200×900 | 文章封面 / 发布页 |
| `wechat-cover` | 900×383 | 公众号头图 |

## 7. 配额与并发

| 项 | 限制 |
|---|---|
| AI 生成 | 20 次 / 天 / 账号（UTC） |
| 图片导出 | 20 次 / 天 / 账号（UTC） |
| 参考图 | 4MB / 张；png / jpg / webp |
| 模型并发 | 由服务端 `providerConcurrency` 闸门控制；忙时 `429 model_busy` |
| 渲染并发 | 服务端全局闸门（当前 1）；忙时任务排队 |
| 插件本地 job | 最多 3 个同时跑 |

## 8. 插件本地的 job / 图片

- 账号分区：`{插件数据目录}/accounts/<邮箱 sha256 前 16 位>/`；
- job：`accounts/<scope>/jobs/<jobId>.json`（0600），保存输入、阶段、`templateId`、
  `html`、`exportTaskId`、`savedFileName`、错误；终态保留 7 天；
- 图片：`accounts/<scope>/posters/<jobId>-<时间>.<png|jpg|webp|gif>`（0600）+ 同名 `.json`
  sidecar；
- 进程重启后：
  - 还在 AI 生成阶段的 job 无法续跑，标记失败；
  - 已拿到 `html` 的 job 继续轮询导出并保存；
- `generate_poster` 先在后台启动 job，最多等 `wait_seconds`（默认 30s，最大 35s）；
  返回 `pending` 时用 `get_poster_status` 按 jobId 继续，不会重复提交。

## 9. 与桌面端「合作方 API」的区别

| 项 | 桌面端合作方 API | 本插件 |
|---|---|---|
| 鉴权 | 实研派成员 JWT（合作方 `ptr_shiyanpai` 外置鉴权） | poster_generator 自己的邮箱 + 密码 + `pg_session` |
| 生成 | 合作方一站式任务（AI + 渲染） | 先 `generate-template`（SSE）再 `export` |
| 参数 | title / content / requirement / ratio | theme / copy / instruction / style / sizePreset / purpose / referenceId |
| 参考图 | 不支持 | 支持（≤4MB） |
| 配额 | 3 并发 / 50 次/天（合作方口径） | 20 次 AI + 20 次导出/天（用户口径） |
| 产物 | 合作方临时任务，30 分钟过期 | 导出公开静态文件 + 插件立即保存到本机 |

## 10. 已知限制

- 没有公开 API 文档 / 版本承诺；平台升级可能改路径、字段或校验规则。
- 会话 7 天过期且没有 refresh；插件在 401 时清 token 并提示重新登录。
- 导出没有取消端点；`cancel_poster` 只中止本地轮询，服务端可能仍会完成。
- 失败任务也会消耗 AI 配额；不要自动重试 POST `/api/ai/generate-template`。
- 生成内容会写入账号的生成记录 / 审计；参考图会上传并最多保留 24 小时（未关联时）。
- 插件只把会话 token 保存在本机（0600），不要在日志 / 对话 / 工具输出里回显。
