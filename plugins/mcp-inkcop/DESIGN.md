# `mcp-inkcop` 插件设计文档

插件 id：`io.kepcup/mcp-inkcop` ｜ 版本：`0.1.0` ｜ 目录：`plugins/mcp-inkcop/`

用内嵌本地代理连接 InkCop 应用内置的接口服务（只监听 `127.0.0.1`、Bearer 令牌），把该服务开放的全部工具镜像给 KepCup Bot；支持添加多个连接条目并分别绑定给不同 Bot。

---

## 1. 需求梳理

> 用户原话（2026-12-17）：「我需要增加对 InkCop MCP 的支持，你可以同 @InkCop开发主力 商量如何对接，InkCop 内可以自己启动 MCP 服务、设置开放的工具等，你对接完毕以后，来实现这个插件，Logo 位置：/Users/pengfeilee/www/inkcop/app/public/logo.png；同样要求能连接多个目标」

| # | 需求 | 落点 |
|---|---|---|
| R1 | 对接 InkCop 内置接口服务 | `src/upstream.mjs` 直连 `POST 127.0.0.1:<port>/mcp`，`Authorization: Bearer <token>`；协议子集与错误格式按 InkCop 源码实现 |
| R2 | 支持多个目标连接 | `instances: ['mcp']` + mcpb 实例模板：一条实例 = 一个 InkCop 服务接口地址 + 一个访问令牌（+ 选填备注）；宿主原生实例管理 + Bot 勾选绑定，互不共享令牌 |
| R3 | 镜像 InkCop 服务开放的全部工具 | 每次 `tools/list` 向 InkCop 现拉工具清单；直接镜像最多 62 个 + 2 个通用工具（`read_inkcop_tools` / `call_inkcop_tool`），≤ 宿主单 server 64 上限；未直接镜像的仍可经通用工具调用 |
| R4 | 只读 / 确认语义 | 上游 annotations 只用于收紧；只读白名单注入 `readOnlyHint: true`（外呼 7 工具额外 `openWorldHint: true`）；名单外一律显式 `readOnlyHint: false`，宿主默认取严 |
| R5 | 凭据安全 | 访问令牌 `sensitive: true` 字段 → 宿主密钥库 → 环境变量 `INKCOP_TOKEN` → 仅进程内存；所有外显文本经脱敏；不重定向、不打日志 |

## 2. 形态与清单

- 同构样板：`plugins/mcp-loomvec`（内嵌 MCPB + 实例字段 + 单文件 esbuild + `node --test` + validator）。
- `plugin.json`：`instances: ['mcp']`，一份 `kind: 'mcpb'` 贡献（`mcp/inkcop.mcpb`）与 `skills/inkcop`；`engines.kepcup: ">=0.6.14"`（`instances: ['mcp']` + MCPB 实例模板需 ≥0.6.8，敏感实例字段需 ≥0.6.5；与 `wechat-mp-post` / `mcp-loomvec` 一致）。
- 图标：`icon.png`，取自 `/Users/pengfeilee/www/inkcop/app/public/logo.png`（300×303，25 KB < 64 KiB 市场内联上限）。
- 打包：`build.mjs` 校验 `plugin.json` ↔ `mcp/manifest.json` 的字段 / 版本 / env 三向一致后用 esbuild 打单文件 ESM（`src/main.mjs`，无第三方运行时依赖），再把 `manifest.json` + `server.mjs` 打成确定性 `mcp/inkcop.mcpb`；构建缓存用 `os.tmpdir()` 唯一目录并清理。

### 2.1 实例字段（`instanceFields` 与 `user_config` 镜像）

| 字段 | key | 类型 | 必填 | 敏感 | 注入 env | 说明 |
|---|---|---|---|---|---|---|
| 备注 | `note` | string | 否 | 否 | `INKCOP_NOTE` | 写在所有工具描述前缀「当前连接：<备注>。」；未填时用 `host:port` |
| 接口地址 | `endpoint` | string | 是 | 否 | `INKCOP_ENDPOINT` | 归一化为 `http(s)://127.0.0.1:<port>/mcp`；拒绝非本机地址、userinfo、非 http/https、查询串/片段、非 `/mcp` 路径；空路径补 `/mcp`；`localhost` / `[::1]` 改写为 `127.0.0.1` |
| 访问令牌 | `token` | string | 是 | **是** | `INKCOP_TOKEN` | 去首尾空白、容错去掉 `Bearer ` 前缀；只进进程内存，不回显、不写日志 |

- 可选「粘贴客户端配置整段 JSON」字段未实现（填入接口地址 + 令牌两步已足够，减少解析歧义）；`user_config` 不含任何 `default`（尤其敏感字段不能有 default）。
- `build.mjs` 额外校验 `description` 一致（比 LoomVec 更严），并检查源码读取的环境变量集合与清单注入集合一致（`INKCOP_DEBUG` 为本地调试变量，列在 `localOnlyEnv`）。

## 3. InkCop 侧契约（调研结论，均以 `/Users/pengfeilee/www/inkcop` 源码为准）

- **监听与 Host 校验**：服务只绑 `127.0.0.1`（`app/qt-src/mcp/mcphttpserver.cpp:72-105`）；所有请求要求 `Host` 头为 `localhost` / `127.0.0.1` / `[::1]` / `::1`，否则 421（`mcphttpserver.cpp:187-215, 408-416`）。代理把接口地址统一归一化为 `127.0.0.1`，Node fetch 自动带 `Host: 127.0.0.1:<port>`。
- **鉴权**：强制 `Authorization: Bearer <token>`，无令牌 / 空令牌列表一律 401 / fail closed（`mcphttpserver.cpp:418-422, 469-476`）；令牌按服务存在 `inkcop.db` 的 `mcp_service_tokens`（`app/qt-src/library/core.cpp:1159-1175`）。新服务默认端口 45600、自动递增到 46000（`McpServiceDialog.vue:120-160`）；服务可设 `autostart`，应用启动后自动启动（`mcpServiceManager.ts:246` 等）。
- **端点**：仅 `POST /mcp`（或 `/mcp/...` 前缀）承载单条 JSON-RPC 2.0；`GET /mcp` 返回 405；其它路径 404；无 SSE、无 `Mcp-Session-Id`、无状态、响应 `Connection: close`（`mcphttpserver.cpp:424-509`）。
- **协议**：`initialize` 固定返回 `protocolVersion: "2024-11-05"`、`serverInfo: { name: "InkCop", version: "1.0.0" }`、`capabilities: { tools: {} }`（`mcphttpserver.cpp:647-651`）；支持 `initialize` / `tools/list` / `tools/call` / `ping`；有 `method` 无 `id` 的消息回 202（`mcphttpserver.cpp:643-712`）；未知方法 -32601。
- **工具清单**：`tools/list` 返回服务启动时注入的 `m_tools`（`mcphttpserver.cpp:654-657`）；每项 `name / description / inputSchema`（`app/src/mcp/toolConverter.ts:49-68`），**当前不含 annotations**。修改开放工具后需重启该服务（`mcpServiceManager.ts` 启动时调用 `buildServiceTools`）。
- **工具调用超时**：服务端固定 30 秒，超时返回 JSON-RPC error `{ code: -32000, message: "Request timeout" }`（`mcphttpserver.cpp:676-690`）；请求体上限 16 MiB；并发连接上限 64（`mcphttpserver.h`）。
- **工具错误格式**：前端 `executeMcpToolCall` 返回 `{ content: [{type:'text', text}], isError }`（`toolConverter.ts:100-140`）；`isError=true` 时 Qt 侧调用 `sendJsonRpcError(..., -32000, resultJson, 200)`（`mcphttpserver.cpp:521-555`），即 **JSON-RPC 错误消息是工具结果 JSON 串**；代理在 `#decodeToolErrorAsResult` 中识别还原为 `{ content, isError: true }`。
- **工具清单来源**：`getAllMcpTools()` = `getToolsWithFlows()`（`toolConverter.ts:70-85`）→ 内置工具 schema 全量；服务按用户勾选过滤（`mcpServiceManager.ts` `buildServiceTools`）。当前全量约 150 个工具名（分类表见 `app/src/utils/toolCategories.ts`，风险表见 `app/src/llm/tools/types/toolMeta.ts`）。

## 4. 代理实现

### 4.1 请求流程（`src/main.mjs`）

- stdio 换行分隔 JSON-RPC 2.0；并发请求独立处理，`notifications/cancelled` 通过 `AbortController` 中止对应上游 fetch。
- 启动不访问上游；首次 `tools/list` 或 `tools/call` 时向上游发 `initialize`（`protocolVersion: '2024-11-05'`）+ `notifications/initialized`（通知，期望 202），成功后缓存已初始化状态（失败不缓存，下次重试）。
- `tools/list`：向 InkCop 现拉 `tools/list`（不缓存超过本次调用；列表刷新超时 5s）→ `buildToolPlan` 生成镜像工具 + 2 个通用工具，按 `[...mirrored, read_inkcop_tools, call_inkcop_tool]` 返回。上游失败 / 配置无效时仍返回 2 个通用工具（不把动态错误写进工具描述，避免触发宿主工具锁定反复重审），调用时给出可操作错误。
- `tools/call`：`read_inkcop_tools` / `call_inkcop_tool` 本地处理；其余工具名原样转发上游 `tools/call`（参数对象透传）。

### 4.2 工具镜像计划（`buildToolPlan`，`src/lib.mjs`）

- 去重（按名称，保留首次出现）；只接受对象且 `name` 为非空字符串。
- 直接镜像条件：名称只含 `[A-Za-z0-9_-]`、长度 ≤ **43**（宿主 `mcp_plg_<12 位十六进制>_` 前缀 21 字符 + 工具名 ≤ 64）、不与两个通用工具重名、不与已镜像工具冲突；按上游顺序最多取 **62** 个。
- 镜像工具：`name` 原样；`description` = `当前连接：<备注>。` + 上游说明（无说明用「（该工具没有说明）」；均经脱敏）；`inputSchema` 归一化为 `{ type: 'object', properties: {...} }` 并递归脱敏；`annotations` 由 `pickAnnotations` 生成。
- `read_inkcop_tools` 基于同一 `buildToolPlan` 结果列出**全部**上游工具（包括未直接镜像的），`direct` 字段标出能否直接调用。

### 4.3 只读白名单与风险分级

- 上游工具注解只可用于收紧，不得放宽：
  - `readOnlyHint: true` 只与插件只读白名单取交集；名单外工具（即使上游声明 `readOnlyHint: true`、或名字以 `get_` / `list_` / `search_` 开头）一律显式注入 `{ readOnlyHint: false }`，宿主 `classifyRiskDetailed` 判为 destructive（避免 `get_current_library` 这类首次写默认库的工具被宿主按名字判为 read 而免确认）。
  - 上游 `readOnlyHint: false` 或 `destructiveHint: true` 会收紧白名单工具（置 `readOnlyHint: false`）；`destructiveHint: true` 原样带上；其余放宽类注解（`destructiveHint: false`、`openWorldHint: false`、`idempotentHint`）一律丢弃。
- 只读白名单（54 个）内：注入 `{ readOnlyHint: true }`；纯本地工具不标 `openWorldHint`。
- **外呼白名单（7 个）**：`web_search`、`web_fetch`、`sciverse_semantic_search`、`sciverse_read_content`、`sciverse_get_paper_relations`、`search_papers`、`get_paper_fulltext` 额外注入 `openWorldHint: true`（上游 `openWorldHint: true` 也透传）。宿主 gateway 对自定义 MCP 工具只在 `risk === 'read' && openWorldHint === true` 时走 egress 确认通道（`packages/core/src/gateway/index.ts:2593-2598`），这样它们不会在已读入不可信内容的会话里免确认外发；纯本地只读工具不触发。
- 插件自身通用工具：`read_inkcop_tools` → `{ readOnlyHint: true }`（宿主判 read）；`call_inkcop_tool` → `{ readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }`（宿主判 destructive，每次调用确认）。
- 白名单逐条依据 InkCop handler 源码核对（无法确认不列入）；用 `packages/shared/dist/policy/risk.js` 的 `classifyRiskDetailed` 实测全部白名单项为 `read`、名单外典型（含 `get_current_library`）为 `destructive`（见测试）。

- **只读工具白名单（54）**：`list_libraries`、`get_file_tree`、`search_folders`、`search_documents`、`read_document`、`large_document_reader`、`search_text`、`get_document_info`、`has_pending_changes`、`list_document_revisions`、`list_document_nodes`、`list_surrounding_nodes`、`read_node`、`list_citations`、`search_knowledge`、`search_knowledge_by_title`、`get_knowledge_document`、`get_knowledge_bases_blueprint`、`get_folder_contents`、`base_data_reader`、`index_data_reader`、`candidate_entity_finder`、`research_atom_reader`、`check_knowledge_document_import_status`、`search_papers`、`get_paper_fulltext`、`sciverse_semantic_search`、`sciverse_read_content`、`sciverse_get_paper_relations`、`ppt_get_spec_lock`、`ppt_get_svg_page`、`ppt_get_plan_page`、`ppt_get_presentation`、`browser_get_content`、`browser_screenshot`、`browser_list_profiles`、`web_search`、`web_fetch`、`todo_read`、`get_skills_list`、`read_skills`、`get_references_list`、`get_references`、`use_skill`、`list_tools`、`get_conversation_history`、`get_thread_detail`、`get_pi_conversation_history`、`list_agents`、`get_agents`、`search_memories`、`list_document_memories`、`get_inkcop_manual`、`poster_get_reference`。

**未列入白名单的典型（保守取舍）**：
- `deep_search_document_threads`：会拉起后台子任务并调用模型（非纯查询）；
- `poster_render_html`：无 taskId 时会持久化结果文件；
- `get_current_library`：首次会写入当前库默认值；
- `browser_scroll` / `browser_go_back` / `browser_evaluate` / `browser_navigate` / `browser_close_session` / `browser_click` / `browser_fill` 等：改变浏览器会话或页面状态；
- `ask_user` / `notify_user`：有 UI 交互副作用；
- `browser_screenshot` / `read_skills` / `get_references` / `candidate_entity_finder` / `search_knowledge` 虽列入白名单，但存在轻微附加动作（截图落盘到工作区 `user/images/playwright/`、异步递增技能 / 参考资料使用计数、写入会话级内存白名单、上报知识检索完成用量统计，`searchKnowledgeHandler.ts:63` / `getReferencesHandler.ts:82`），均不修改用户文档 / 知识库 / 配置；
- `search_papers` / `sciverse_semantic_search` 会写入会话级论文检索缓存 `paperStore.searchResults`（`searchPapersHandler.ts:408-436` / `sciverseSemanticSearchHandler.ts:107-109`），不修改用户文档 / 知识库 / 配置；
- `get_paper_fulltext` 会写入 `window.__paper_fulltext_cache`（`getPaperFulltextHandler.ts:43-52`、`:227/:254/:300/:332`）并调用 `appendFileReadHint`（`:281`、`:328`），不修改用户文档 / 知识库 / 配置；
- `read_document` / `large_document_reader` / `sciverse_read_content` 会经 `state.recordFileRead` 记录会话内读取次数（`fileReadCacheHelper.ts:92`；`readDocumentHandler.ts:234,253` / `largeDocumentReaderHandler.ts:109` / `sciverseReadContentHandler.ts:150`），不修改用户文档 / 知识库 / 配置；
- 其余写入 / 删除 / 配置 / 技能变更 / 记忆变更 / 智能体变更工具一律不标只读。

### 4.4 两个通用工具

- **`read_inkcop_tools`**（只读）
  - 参数：`query?: string`（名称 / 说明关键词，不区分大小写）、`full?: boolean`（默认 false；true 时附完整 `input_schema`）。
  - 返回紧凑 JSON：`connection: { note, endpoint, token_configured, total_tools, directly_listed, via_call_tool, direct_tool_limit }`、`matched`、`total`、`tools: [{ name, description, read_only, direct, input_schema? }]`（说明默认截断 200 字、`full` 时 1000 字），以及必要的 `note` 提示。不返回令牌或任何令牌片段。
- **`call_inkcop_tool`**（破坏性确认）
  - 参数：`tool_name: string`（必填，`[A-Za-z0-9][A-Za-z0-9_.-]{0,127}`，拒绝递归调用两个通用工具名）、`arguments?: object`（默认 `{}`；非对象报错）。
  - 调用上游 `tools/call`，结果统一脱敏后返回。

### 4.5 错误映射（`src/upstream.mjs`）

| 情况 | 消息要点（中文、不含令牌） |
|---|---|
| 连接失败（拒绝连接等） | 无法连接 InkCop 服务（origin）→ 确认 InkCop 运行、该服务已启动、接口地址与端口正确 |
| 本地等待超时（列表 5s / 调用 40s） | 调用 InkCop 服务超时 → 确认运行、启动与弹窗；再试一次 |
| 3xx 重定向（`redirect: 'manual'`） | 不跟随重定向以防令牌泄露；直接填写最终接口地址 |
| 401 | 访问令牌被删除 / 重新生成 → 到 InkCop 服务页检查并更新连接条目令牌；不重试 |
| 403 | 该服务未开放对应工具或令牌不属于该服务 |
| 421 | 接口地址须为 `127.0.0.1` 与正确端口 |
| 404 / 405 | 接口地址应为 `http://127.0.0.1:<端口>/mcp` |
| 413 | 请求超过约 16 MiB → 缩小或拆分 |
| 5xx | InkCop 服务内部错误 → 稍后重试一次或重启 InkCop |
| JSON-RPC `-32000 "Request timeout"` | InkCop 工具调用超时（30 秒上限）→ 拆小步骤或处理弹窗 |
| JSON-RPC `-32000` 且 message 为含 `content` 的 JSON 串 | 还原为 `{ content, isError: true }` 透传（上游工具失败格式） |
| `-32601` / `-32602` / `-32700` / `-32603` | 对应可操作提示（不支持的操作 / 参数不合法 / 无法解析 / 内部错误） |
| 本地参数错误 | `INVALID_ARGS` 中文提示（缺少 `tool_name`、`arguments` 不是对象、递归通用工具名等） |
| 配置缺失 / 非法 | 指向「扩展中心 → 已安装 → InkCop 连接 → 管理」填写接口地址 / 访问令牌 |

所有错误消息在发往宿主前经 `redactSecrets`（含原始、URL 编码、JSON 转义、`\/` 转义形态）；成功结果经 `sanitizeToolResult` 递归脱敏。

## 5. 安全与凭据边界

- 访问令牌来自实例字段 `sensitive: true`，宿主只经环境变量注入；插件不落盘任何状态、不写日志文件；`INKCOP_DEBUG=1` 只输出方法 / 状态码 / 耗时。
- 不向用户或 Bot 展示令牌（连末 4 位也不展示，`read_inkcop_tools` 只给 `token_configured: true`）。
- 所有外显内容（`tools/list` 的工具名外的说明 / schema、`tools/call` 结果、错误、`read_inkcop_tools` 输出）都经过脱敏。`tools/list` 的镜像描述与 inputSchema 在构建计划时脱敏；通用工具与镜像调用结果在出口前再次 `sanitizeToolResult` 兜底。
- 接口地址限制为本机回环（归一化 `127.0.0.1`）：避免把 Bearer 令牌发往任意外部主机；仅允许 http/https。
- `fetch` 使用 `redirect: 'manual'` 并对任何 3xx 报错，避免跨域转发 `Authorization`；请求体超 16 MiB 本地直接拒绝。
- 不自动重试 401 / 403 / 429 / 5xx（InkCop 侧无 429，但保持不重试原则）。

## 6. 测试

- `test/lib.test.js`：`normalizeEndpoint`（localhost/[::1] 改写、空路径补 /mcp、拒绝非本机 / 非 http(s) / userinfo / 查询串 / 错误路径 / 空值）、`normalizeToken`（trim、去 Bearer、空值）、`redactSecrets` / `redactDeep`（原形、URL 编码、JSON 转义、`\/`）、`pickAnnotations`（白名单交集 / 非白名单显式 false / 上游只能收紧 / 外呼 openWorldHint）、`buildToolPlan`（保留顺序、去重、长度与字符限制、保留名、62 上限、schema 归一化与脱敏）、`buildConnectionPrefix`、`sanitizeToolResult`、白名单全部被宿主判 read、宿主风险 / egress 判定。
- `test/integration.test.js`：本地 `http.createServer` mock 1:1 复刻 InkCop 端口行为 + `@modelcontextprotocol/sdk` Client / StdioClientTransport 拉起 esbuild 后的 `server.mjs`（唯一临时构建目录、结束清理）：
  1. 工具镜像（名称 / 描述前缀 / 白名单只读 / 名单外显式非只读 / 外呼 openWorldHint / 上游收紧 / 宿主名长度 ≤64 / 无令牌泄露）；
  1b. 注解策略与宿主风险 / egress 判定（名单外 `get_current_library` 等判 destructive、上游 `readOnlyHint:true` 不放宽、仅 7 个外呼白名单满足 egress 条件）；
  2. >62 工具：返回 64 个（62 镜像 + 2 通用），`read_inkcop_tools` 列出全部并标 `direct`，第 63 个之后可用 `call_inkcop_tool` 调用；
  3. 0 工具：只返回 2 个通用工具；
  4. 镜像调用：参数透传、Bearer 头、Host 为 `127.0.0.1:<port>`、结果脱敏、`isError` 透传；
  5. 上游 `isError=true`（-32000 + 结果 JSON 串）还原；
  6. `-32000 "Request timeout"` → 超时提示、只请求一次；
  7. 401（不重试、不泄露令牌）/ 403 / 421 / 404 / 405 / 413 / 500 映射；
  8. 连接失败（端口关闭）提示；
  9. 3xx 重定向：不跟随、第二个 origin 零请求；
  10. 通用工具参数校验、`query` / `full` 过滤、递归调用拒绝；
  11. 配置缺失 / 地址非法：工具清单仍返回 2 个通用工具，调用给出可操作错误且零上游请求；
  12. 工具清单现拉（上游变更后下次 `tools/list` 立即生效）；
  13. 多连接隔离（不同备注 / 地址 / 令牌）；
  14. 文档与清单一致性（`plugin.json` ↔ `mcp/manifest.json` ↔ 字段键、README/DESIGN 的 62/64/2 与 54 白名单、SKILL 必含规则、用户可见文案不含禁用协议术语）。
- `node packages/app-validator/dist/cli.js validate plugins/mcp-inkcop`：0 error / 0 warning。
- 构建可复现：`node build.mjs` 两次产物 sha256 一致。

## 7. 已知限制与后续项

1. **未真机验证**：全部测试基于 mock；真实 InkCop 版本差异（如字段 / 错误文案）需真机冒烟确认。
2. **只读白名单静态维护**：InkCop 工具清单不带 annotations；新增工具默认显式非只读（取严），需要时再核对补充；上游未来若返回 annotations 也只用于收紧，不会放宽名单外工具。
3. **接口地址限本机 127.0.0.1**：只适用于 InkCop 同机运行；InkCop 服务只监听回环，无法接入远程 InkCop（需要端口转发到本机回环才可用，属预期限制）。
4. **>62 工具与长工具名**：未直接镜像的工具只能经 `call_inkcop_tool` 调用（宿主固定确认），这是宿主单服务器 64 工具上限的取舍。
5. **工具清单变化触发宿主复核**：宿主工具锁定会在新增 / 定义变化时要求用户复核，属宿主设计（防 rug-pull）。
6. **`browser_screenshot` / `read_skills` / `get_references` / `candidate_entity_finder` / `search_knowledge` / `search_papers` / `sciverse_semantic_search` / `get_paper_fulltext` / `read_document` / `large_document_reader` / `sciverse_read_content` 的轻微附加动作**见 §4.3；如需严格零副作用可从白名单移除。
