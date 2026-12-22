# Pi 生态对齐：扩展宿主迁移 · Codemode · MCP 工具面生态化（D145）

> 状态：**已拍板待实现**（2026-11-29）；**同日复核修订**——对照 Pi 1.7.0 的 dist `.d.ts` / docs / examples 与代码现状逐条核实，修订要点见 §0。原则先行：**Loop / Harness 尽量依赖 Pi 生态，生态内没有的再自己实现；自己实现的部分若生态已覆盖则退役；业务定制以 Pi 扩展承载，业务代码对接 Pi，不在业务代码里缝补。**
>
> 背景：内置 Bot 引擎（`PiEngine`）自 0.87.1 起采用「pi-agent-core 裸 `Agent` + 宿主手工管线」的接线——空转检测、输出落盘、副作用台账、路由重启、计划注入、软预算等都缝在 `pi-engine.ts` 内部，而且连 pi-agent-core 自带的 `beforeToolCall` / `afterToolCall` 钩子都没用（靠包装每个工具的 `execute`）。codemode 曾列为非目标（[pi-1x-upgrade-mcp-subagent.md](pi-1x-upgrade-mcp-subagent.md) §4.5「非目标（首期）」）。Pi 1.7 的 **SDK session + 扩展宿主**覆盖了其中大部分缝补点，本方案把引擎接线迁到生态上，并推翻 §4.5 的「Codemode 不做」「deferred tool loading 不做」。
>
> 修订关系：修订 D21（D21 语义保留：业务仍不直连 pi，一律经 PiEngine / `agent/extensions/` 边界；变化在引擎内部从「裸 Agent + 缝补」换成「SDK session + 扩展」）；修订 [docs/dev/04-agent-runtime.md](../docs/dev/04-agent-runtime.md) §pi 的封装中「不使用 pi 的 `createAgentSession` 及其会话存储、设置文件、文件发现」一条（会话存储与文件发现仍不用，`createAgentSession` 改为使用）；推翻 pi-1x §4.5 两条非目标。D65 / D73 / D75 / D91 / D93 / D123 / D140 的决策语义全部保留。

## 0. 复核修订要点（2026-11-29）

初稿的方向（SDK session + 扩展、启用 codemode）符合原则，保留。以下事实与范围经核实后修正，后文各节已按此改写：

1. **Phase A 拆成两步**。kepcup 没有用 pi-agent-core 原生的 `beforeToolCall`（可 block）/ `afterToolCall`（可改写 content / isError / terminate）/ `runToolCall`（嵌套调用走同一套钩子），这本身就是「生态有而没用」。先在现有 `Agent` 上把工具包装层迁到这两个钩子（A0，低风险、可独立合入），再换 SDK session（A1）。SDK 扩展的 `tool_call` / `tool_result` 建在这两个钩子之上，A0 的产物到 A1 基本平移。
2. **`createAgentSession` 没有 `extensionFactories` / `streamFn` / `fetch` 选项**。内联扩展只能经 `DefaultResourceLoader({ extensionFactories })` 或自定义 `ResourceLoader` 提供。kepcup 的 fetch 级重试、路由重启（换模型跟随，见 04-agent-runtime「设置 / Bot 换模型后的行为」）在 SDK 下没有文档化注入点，新增开放决策 O6。缓存亲和 `sessionId` 可以保留：SDK 用 `sessionManager.getSessionId()` 作为请求的 `sessionId`，而 `SessionManager.inMemory(cwd, { id })` 可传入 kepcup 的 `modelSessionId`。
3. **MCP 不是自建协议桥，Phase C 范围重定**。`mcp/service.ts` 已经用 pi-mcp 的 `McpClient` / `StdioTransport` / `StreamableHttpTransport`，OAuth 已经用 `pi-mcp/oauth` 原语（`apps/auth/`），协议层早已在生态上。pi-coding-agent 的 `createMcpExtension` 面向 CLI：连接随 session 建立和关闭（`session_start` 连接、`session_shutdown` 关闭，「每 run 一会话」意味着每轮都要重连、重启 stdio 进程），工具名 `mcp__<server>__<tool>`，不支持 legacy SSE，不渲染 MCP Apps（`ui://` 资源被省略），凭据默认写 `agentDir/mcp-auth.json`，登录走 `/mcp` 交互界面。D73 应用层（`apps/` 约 1.08 万行：目录连接、分级、工具锁定、应用污点、MCP Apps 卡片、重新授权卡、W4 回执）在生态里没有等价物。结论：**连接层保留 `McpService`；MCP / 应用工具以 `registerTool` 接入 Pi 的 exposure / namespace / annotations，让 codemode 与 `tool_search` 能调用到它们**；`createMcpExtension` 不采用（理由与重评条件见 §6.3）。
4. **编码工具已经对齐**。`tools/coding-tools.ts` 已使用 pi 的 `create*ToolDefinition`，并通过 `operations` 注入网关实现。这是 Pi 为宿主设计的接缝，官方示例 `examples/extensions/ssh.ts` 用的就是这种方式。`withFileMutationQueue` 已在 pi 的 write / edit 内部生效。路径闸依赖工具内部解析后的路径、读入内容（fsState 新鲜度）和写成功后的认领（D140-1），不能前移到 `tool_call` 钩子——保持 `operations` 注入，不改。
5. **`ToolUsageTracker` 不是缝补件**。它在 orchestrator 侧消费引擎事件，估算「工具调用与结果进入上下文的 token」；Pi 工具结果的 `usage` 是「工具执行本身的模型用量」，两者不是一回事。生态里没有对应能力 → 保留，只换事件源，并排除嵌套调用（嵌套结果不进上下文）。
6. **`tool-execution.ts` 不能删**。外部智能体（ACP）的宿主 MCP 桥（`agent/external/mcp-bridge.ts`）也在用它；`executeToolSafely` 承载 W2 / W4 副作用台账和 D75「仅这一次」授权的 AsyncLocalStorage 作用域（`permissions/tool-call-scope.ts`），必须包住执行本体。钩子运行在执行之外，承接不了。只有截断 / 图像降级这类纯结果整形可以挪到结果钩子。
7. **审批留在工具执行内部，不迁到 `tool_call` 钩子**。MCP 审批（`gateway.mcpToolCall`）、路径授权（`ensurePathAccess`）依赖上面的作用域、台账和解析后的路径。codemode 的嵌套调用经 `ctx.executeTool` 同样会执行到工具的 `execute`，所以审批照常生效。代价是「preflight 串行、审批卡不洪泛」这个好处拿不到，需要另行处理（§5 B.1）。
8. **压缩换算不是等价平移**。Pi 的阈值是绝对值（`reserveTokens` 16384 / `keepRecentTokens` 20000），kepcup 是比例（`TASK_CONTEXT_COMPACT_RATIO` 0.75 / `KEEP_RECENT_RATIO` 0.3）；Pi 没有 kepcup 的阶段 A（零模型调用裁剪旧工具输出）。另一方面，Pi 有 overflow / `length` 的「压缩后重试」恢复，kepcup 目前没有，这是增益。
9. **codemode 新增风险**：worker 全进程上限 2（`PI_CODEMODE_MAX_WORKERS`），拿不到 worker 等 60 秒就失败；脚本等审批期间一直占着 worker；嵌套结果不能被截断、spill 或 `<untrusted>` 包裹，否则脚本拿不到完整数据；`models` 全局缺省开启；core 打包进 `out/main/core-entry` 后，worker 和 `quickjs.wasm` 的路径（都按 pi 包自身的 `import.meta.url` 解析）会失效。见 §5。
10. **过时与遗漏**：`TURN_MCP_READ_TOOLS_MAX` 已在 D91 改名为 `SUBAGENT_MCP_READ_TOOLS_MAX`；D91 的 `capability_search` / `capability_call` + `<capabilities>` 段与 Pi 的 `tool_search` + `mcp_servers` 段功能重叠，初稿没有覆盖（§6 C.4）；`docs/dev/04-agent-runtime.md` 写的「`beforeToolCall` 只做最后一道校验」与代码不符（代码没用）。
11. **备选路径**：`@earendil-works/pi-codemode` 可以独立使用（`CodemodeSandbox`，README 原话是可用于暴露应用服务），pi-agent-core 的 `runToolCall` 让嵌套调用也走钩子。A1 如果受阻（O6 无解），codemode 可以基于 A0 + 这两件接入，不必卡在 SDK 迁移上。
12. 子代理：Pi 只有 `examples/extensions/subagent`（用子进程跑 pi CLI 的示例），不是可复用的库，「保留 kepcup 实现」的结论不变。

## 1. 目标

1. **引擎接线生态化**：`PiEngine` 从「pi-agent-core `Agent` + 宿主手工管线」迁到「`pi-coding-agent` SDK `createAgentSession` + kepcup 内联扩展」。分两步：A0 在现有 `Agent` 上改用原生工具钩子；A1 换 SDK session。宿主缝补件（空转检测、结果整形、计划注入、软预算、请求记录、压缩）迁为扩展钩子或交给 Pi 内建能力。
2. **Codemode 接入**：官方 `createCodemodeExtension` 直接启用（`mode: "on"`，不隐藏直接工具；`models: false`），配合 `createToolSearchExtension` 承接 deferred 工具；Bot 级开关。
3. **MCP 工具面生态化**：连接层保留 `McpService`（已基于 pi-mcp）；MCP / 应用工具改为以 Pi 工具定义注册（`exposure` / `namespace` / `annotations` / `outputSchema`），codemode 与 `tool_search` 可达；评估 D91 能力两件套向 Pi 机制收敛。
4. **压缩收敛**：D93 `TaskContextCompactor` 评估由 Pi 内建 compaction 替代（阈值按模型窗口逐 run 换算；阶段 A 以 `context` 钩子保留或退役；轻模型路由见 O1）。

## 2. 现状核实（2026-11-29 实证，Pi 1.7.0，非推测）

### 2.1 kepcup 自建件清单

| 模块 | 规模 | 职责 | 对应 Pi 生态能力 / 结论 |
|---|---|---|---|
| `agent/pi-engine.ts` | 1076 行 | 裸 `Agent` 接线 + 手工管线：工具 `execute` 包装（LoopGuard 构造 234-243、前置检查与记录 266-319、`tool_result` 事件发射）、`transformContext` 压缩（348-394 / 490-505）、`prepareRequest` 系统提示逐 run 冻结 + 计划尾部注入（446-488）、`onPayload` 请求记录（507-512）、`finishTurn` token 软预算与轮数上限（514-538）、retrying fetch + `modelSessionId`（407-434）、路由重启（144-216 / 723-774）、触发批图片按模型能力组装、`steeringMode: 'all'` | A0：工具包装 → `beforeToolCall` / `afterToolCall`。A1：SDK session + 扩展事件（`before_agent_start` / `context` / `before_provider_request` / `turn_end` / `tool_call` / `tool_result`）；retry / 路由重启见 O6；`steeringMode` 是 SDK 设置项（缺省 `one-at-a-time`，需显式设 `all`） |
| `agent/loop-guard.ts` | 135 行 | 同参同果空转检测（D93 §5.2） | 检测逻辑保留（阈值是产品参数），挂点改为 `beforeToolCall` / `tool_call`（block）+ `afterToolCall` / `tool_result`（record / warn）；嵌套调用口径见 O7 |
| `agent/tool-usage.ts` | 88 行 | orchestrator 消费引擎事件，估算调用 / 结果进入上下文的 token → `tool_usage_ledger` | **保留**（与 Pi `usage` 语义不同，生态无对应）；改订阅 session 事件，跳过带 `parentToolCallId` 的嵌套调用 |
| `agent/tool-output-spill.ts` | 214 行 | 超限输出落盘到 `<workspace>/.tool-output/<runId>/`、模型只见头尾（D93 P3），受 D123 写域约束 | **保留**（Pi 只有 bash 截断和 MCP 扩展的临时文件落盘，落点在系统临时目录、无写域约束、无脱敏）；嵌套调用的结果不 spill |
| `agent/tool-execution.ts` | 127 行 | `executeToolSafely`（throw → 失败结果、ALS 调用作用域、W2/W4 台账、spill）+ `toolResultBlocks`（截断、按模型能力降级图像） | `executeToolSafely` **保留**，作为 kepcup 注册工具的 `execute` 外壳（ACP 桥共用）；`toolResultBlocks` 的截断 / 降级可迁到结果钩子。Pi 只有全局 `blockImages` 设置，pi-ai 按 `model.input` 过滤图像只覆盖部分 API，按模型能力降级 + 中文提示仍需 kepcup |
| `agent/context/compaction.ts` | 501 行 | D93 压缩：阶段 A 确定性裁剪旧工具输出 → 阶段 B 轻模型摘要 → 失败退化；保留任务简报与计划；`transformContext` 非破坏式 | Pi 内建 compaction（阈值绝对值、`compaction.modelOverrides` 按 `provider/modelId`、`session_before_compact` 可换摘要模型、overflow / length 压缩后重试）；Pi **无阶段 A**；见 §7 |
| `tools/index.ts` | 1861 行 | 40+ 内置工具组装、turn / task / 子代理三个面、MCP 工具混排、`dropBuiltinNameConflicts` 重名兜底 | 扩展 `registerTool`（逐工具 `exposure` / `namespace` / `promptGuidelines` / `executionMode`）；面约束仍由 kepcup 决定注册哪些工具；重名兜底仍需（kepcup 工具与 pi 内建工具同名时以 kepcup 为准，`noTools: 'builtin'`） |
| `tools/coding-tools.ts` | 661 行 | pi `create*ToolDefinition` + `operations` 注入网关（路径闸、fsState 新鲜度、D140-1 认领、bash 沙箱 exec、批量授权卡） | **已对齐**（Pi 设计的接缝）；A1 时以同名 `registerTool` 覆盖内建七件，实现不变 |
| `mcp/service.ts` | 1216 行 | 基于 pi-mcp 的连接管理：懒连接、stdio 崩溃重连预算、tools 缓存 + `list_changed` 失效、`mcp.server_status` 事件、OAuth server 的运行时授权来源（D73）、MCP Apps 能力声明 | **保留**（协议层已在生态上；跨 run 长连接是产品需求；`createMcpExtension` 不采用，见 §6.3） |
| `mcp/tools.ts` | 575 行 | MCP / 应用工具解析与包装：命名（`mcp_{serverId}_{tool}` / `app_{slug}_{tool}`）、D65 风险分档、D73 绑定（分级、工具锁定、污点、Apps 卡片、重新授权卡、step-up 限流）、W4 回执、脱敏 + `<untrusted>`、未审核说明清洗 | **保留业务语义**；工具定义改为带 `exposure` / `namespace`（按 server / 应用分组）/ `annotations` / `outputSchema` 的 Pi 工具定义，供 codemode / `tool_search` 调用 |
| `mcp/sse-transport.ts` | 262 行 | legacy SSE 传输（实现 pi-mcp `McpTransport`） | **保留**（Pi 文档明确不支持 legacy SSE） |
| `mcp/policy.ts` + `risk.ts` | 97 行 | D65 风险分档（annotations + 写动词语义） | 保留，仍在工具执行内部生效；Pi `ToolAnnotations` 语义与 MCP 官方一致，可直接透传给 `registerTool` |
| `apps/`（D73） | ~10.8k 行 | 目录连接、OAuth 流程（`pi-mcp/oauth` 原语 + 本机回调服务器）、令牌金库、分级 / 污点 / 工具锁定 / MCP Apps UI | **保留**（生态无对应；Pi 的 MCP 扩展明确不渲染 MCP Apps） |
| `capabilities/`（D91） | 798 行 | 能力目录、`<capabilities>` 段、对话轮 `capability_search` / `capability_call`（懒解析、冷却、只读 + auto 过滤） | 与 Pi `tool_search` + `mcp_servers` 段、codemode `searchTools` 重叠 → 评估收敛（§6 C.4） |
| `agent/models.ts` | 593 行 | kepcup 模型注册表（settings + 加密 secrets 的 `CredentialStore` + 实例合成，`createModels`） | 保留语义；A1 桥接为 `ModelRuntime.create({ credentials, modelsPath: null, refreshOnCreate: false })` + `registerProvider`（实例合成）——文件路径默认值逐项关掉，实现时核实不落盘 |
| `agent/model-retry.ts` / `model-session-id.ts` | 397 / 110 行 | fetch 级重试（首 token 前、Retry-After、状态行进度、额度 429 不重试）+ 路由重启信号；HMAC 缓存亲和 id | `sessionId` → `SessionManager.inMemory(cwd, { id })`；重试 / 路由重启 → O6 |
| `agent/context/system-prompt.ts` | 1504 行 | kepcup 系统提示（任务 / 轮 / 段落） | 保留；A1 经 `before_agent_start` 返回 `systemPrompt` 注入（处理器可异步，承接现行异步 `buildSystemPrompt`）。Pi 会无条件追加 `cwd` 段，以及 `mcp_servers` 等扩展段，实现时以请求 payload 复核 |
| `agent/subagent.ts` | 906 行 | delegate_task 减配子 run | 保留（§9） |

### 2.2 Pi 1.7 生态能力核实（关键事实，实现时逐条对照）

以下均已在 1.7.0 dist `.d.ts` / docs / examples 核实：

1. **pi-agent-core `Agent`（A0 用）**：`beforeToolCall(ctx) → { block, reason, terminate }`、`afterToolCall(ctx) → { content, details, isError, usage, terminate, structuredContent }`（字段级覆盖）、`toolExecution: "parallel"`（缺省；sibling 调用 preflight 串行、执行并发）、`prepareNextTurn`、`runToolCall(toolCall, { tools, beforeToolCall, afterToolCall, … })`（嵌套调用走同一套校验与钩子，不发事件）。kepcup 当前一个都没用。
2. **SDK 宿主（A1 用）**：`createAgentSession({ cwd, agentDir, modelRuntime, model, thinkingLevel, tools, noTools, excludeTools, customTools, resourceLoader, sessionManager, settingsManager, sessionStartEvent })`，**没有** `extensionFactories` / `streamFn` / `fetch`。内联扩展经 `DefaultResourceLoader({ cwd, agentDir, extensionFactories, noContextFiles, noSkills, noPromptTemplates, noThemes, disabledBuiltinExtensions, systemPrompt, … })`，或自定义 `ResourceLoader`（配合 `loadExtensionFromFactory`）。会话：`prompt()` / `steer()` / `followUp()` / `abort()` / `waitForIdle()` / `subscribe()` / `dispose()`；`bindExtensions()` 触发 `session_start`。`agent_settled` 表示 Pi 不会再自动继续（`agent_end` 之后仍可能有重试 / 压缩 / 排队续跑）。会话事件含 `compaction_start/end`、`auto_retry_start/end`。请求的 `sessionId` = `sessionManager.getSessionId()`；`SessionManager.inMemory(cwd?, { id? }, entries?)`。
3. **扩展钩子**：`tool_call` 可 block（`{ block, reason, terminate }`），`event.input` 可原地改参；`tool_result` 中间件链可改 `content` / `details` / `structuredContent` / `isError` / `usage`（改 `content` 不带 `structuredContent` 会丢掉后者）。另有 `before_agent_start`（可替换本次 `systemPrompt`）、`context`（≈ `transformContext`）、`before_provider_request` / `before_provider_headers`、`turn_end` / `agent_before_settle`（`BoundaryResult`）、`session_before_compact`、`ui_prompt_start/end`。
4. **嵌套调用**：工具 `execute` 的 `ctx.executeTool(name, args)` 走完整管线（校验 + `tool_call` / `tool_result` + 工具自身 `execute`），callId `<parent>/<n>`，事件带 `parentToolCallId`，不进转录；`nestedCalls` 有界记录挂在调用工具的结果消息上（名字、参数、状态、耗时、错误，**不含结果**；单次调用参数超过 8 KiB、或同一工具结果内参数合计超过 32 KiB 时省略参数，最多 256 条，有缺失时标 `complete: false`）。
5. **工具暴露**：`exposure` 五档——`direct`（声明且可被调用）/ `model-only`（声明、**不可**被其他工具调用，用于编排类 / 交互类工具）/ `codemode` / `deferred` / `hidden`；`namespace`（aliases / description / instructions）、`annotations`（MCP 官方语义）、`outputSchema`（codemode 收到 `structuredContent`）、`executionMode`（逐工具串行）、`prepareLoadout`、`reachesTools`、`defaultActive`。
6. **codemode**：`createCodemodeExtension({ mode, inlineBudget, models })`，`models` 缺省 `true`（向脚本暴露模型目录与分类 / 生图模型）；QuickJS 沙箱（无 fs / net / timer），VM 256 MB；`tools.<name>` / `searchTools` / `describeTool` / `describeNamespace` / `ALL_TOOLS`；`store` / `load` 按分支持久（session custom entry）；bash 结构化返回（output 上限 1 MiB）；脚本输出缺省 10k token；**全进程 worker 上限 2**（`PI_CODEMODE_MAX_WORKERS`，每次调用时读取），排队超过 60 秒未拿到 worker 即失败；worker 入口与 `quickjs.wasm` 按 pi 包自身的 `import.meta.url` 解析。SDK 不自动加载，需要放进 `extensionFactories` 并经 `defaultTools: ["+codemode"]` 激活。
7. **MCP 扩展（评估后不采用，事实留档）**：`createMcpExtension({ loadConfig, createTransport, credentials, openUrl, updateConfig, startupWaitMs })`——配置、传输、凭据、浏览器都可注入，但连接生命周期绑定 session（`session_start` 连、`session_shutdown` 关）；工具名 `mcp__<server>__<tool>`；不支持 legacy SSE；省略 `ui://` / MCP App 资源；>20 KB 文本中段裁剪、全文写系统临时文件；缺省读取 agentDir 与受信任项目的 `mcp.json`，同名文件配置优先于 `registerMcpServer`。
8. **压缩**：阈值 `contextTokens > contextWindow - reserveTokens`（缺省 16384）、`keepRecentTokens` 缺省 20000、`compaction.modelOverrides` 按精确 `provider/modelId`；摘要序列化时工具结果截到 2000 字符；overflow / 早停 `length` 触发一次压缩后重试；`session_before_compact` 可返回自定义 `compaction`（examples/extensions/custom-compaction.ts 换摘要模型）。
9. **文件写并发**：`withFileMutationQueue()` 已在 pi write / edit 内部按 realpath 串行化——kepcup 用的就是这两个工具定义，现状已生效。
10. **独立 codemode**：`@earendil-works/pi-codemode` 的 `CodemodeSandbox({ tools, workerUrl, wasm, acquireWorker, … })` 不依赖 pi 其他包。

### 2.3 对照结论

- **替代（退役宿主缝补）**：工具 `execute` 包装中的 LoopGuard 挂点与 `tool_result` 发射（→ 原生钩子）、`prepareRequest` / `transformContext` / `onPayload` / `finishTurn` 的手工接线（→ SDK 扩展事件）、`TaskContextCompactor` 的阈值判定与摘要主体（→ Pi compaction，§7）、D91 能力两件套中与 `tool_search` 重叠的部分（评估）。
- **保留为 kepcup 扩展 / 工具外壳（业务语义）**：`executeToolSafely`（W2/W4 台账、D75 调用作用域、spill）、路径写域与认领闸（`operations` 注入）、`request_access` / `request_network` 审批、MCP 风险分档审批（工具执行内）、审计、secrets 脱敏、LoopGuard 检测逻辑、`ToolUsageTracker`、图像按模型能力降级。
- **保留为 kepcup 业务实现（非引擎面）**：模型注册表、系统提示、`McpService` 连接层与 D73 应用层、子代理 / 委派、任务编排（TaskHost / quiet hours / mailbox）、外部智能体 ACP、技能（已用 `loadSkillsFromDir` / `formatSkillsForPrompt`）。

## 3. 目标架构

```
业务层（orchestrator / TaskHost / 对话轮）          ← 不变，仍只对接 PiEngine（D21）
        │ RunSpec / events
PiEngine（薄壳）                                    ← A1 重写为 SDK 会话壳
        │ 每个 run = 一个 AgentSession（SessionManager.inMemory(cwd, { id: modelSessionId })）
pi-coding-agent SDK                                 ← Loop / Harness 生态层
  ├─ 工具管线（校验 → tool_call → execute → tool_result）
  ├─ codemode + tool_search（官方扩展）
  ├─ compaction / steering / 会话事件（retry 见 O6）
  └─ kepcup 内联扩展（src/agent/extensions/）
      ├─ kepcup-tools：registerTool 承载业务工具与编码七件（pi 工厂 + operations 注入），
      │                 execute 外壳 = executeToolSafely（台账 / 调用作用域 / spill / 工具内审批）
      ├─ kepcup-mcp：McpService 已解析的 MCP / 应用工具以 registerTool 注册
      │               （exposure / namespace / annotations / outputSchema），连接仍由 McpService 跨 run 持有
      ├─ run-guard：tool_call（LoopGuard block、工具集校验）/ tool_result（LoopGuard warn、截断与图像降级，
      │             嵌套调用不整形）/ turn_end（token 软预算、轮数上限）
      └─ run-context：before_agent_start（冻结的 kepcup 系统提示）/ context（计划尾部注入、压缩阶段 A）
                      / before_provider_request（run_steps request 记录）
转录事实来源仍是 runs.db（step-persistence 订阅 session 事件），不用 pi session 文件。
```

关键取舍：

- **不用 pi session 文件**：转录事实来源维持 runs.db（桌面 / 团队服务器 / 多端产品语义依赖）。每 run 用 `SessionManager.inMemory()`，`session.messages` 只服务当前 run 的上下文。现行触发批是若干条 user 消息（含图片，见 `buildUserMessageContent`）；进入 session 的方式（`inMemory(…, entries)` 预置前 N-1 条再 `prompt` 最后一条，或 `sendUserMessage`）实现时定，要求与现行「`continue()` 不重复追加」等价。
- **每 run 一会话**：任务 run、对话轮 run、子代理 run 各一个 `AgentSession`，run 终态结算时 `dispose`。MCP 连接**不**随会话建立和关闭（`McpService` 持有），这是不采用 `createMcpExtension` 的主因之一。
- **`startRun` 同步 / 会话创建异步**：`createAgentSession` 是异步的，`AgentEngine.startRun` 返回同步 `RunHandle`。RunHandle 内部要缓冲会话就绪前的 `steer` / `abort`，事件时序以测试锁定。
- **系统提示冻结**：Pi 把系统提示拆成段落，变化时以追加消息补丁（`diffSystemPromptSections`），不改写前缀，与现行「首请求冻结 + 尾部追加」同向。kepcup 提示整段经 `before_agent_start` 给出，`cwd` 段由 Pi 追加；以请求 payload 复核前缀逐字节稳定。
- **审批不走 `ctx.ui`、不前移到 `tool_call`**：审批留在工具执行内部（§0 第 7 条）。SDK 模式下 `ctx.hasUI` / `ctx.mode` 取值实现时复核，确保 Pi 内建扩展不会尝试弹 TUI 对话框。
- **隔离宿主文件发现**：`agentDir` 指向 kepcup 私有空目录；`noContextFiles` / `noSkills` / `noPromptTemplates` / `noThemes`；不加载 `builtin:mcp` / `builtin:llama.cpp`。workdir 里用户自带的 `.pi/`、`AGENTS.md`、`.pi/mcp.json` 一律不被 Pi 读取（kepcup 对 workdir 配置有自己的处理）。

## 4. Phase A — 引擎接线迁移

### 4.1 A0：在现有 `Agent` 上改用原生工具钩子（前置，低风险）

- [ ] `pi-engine.ts`：工具 `execute` 只保留 `executeToolSafely` 调用与结果组装；LoopGuard 检查移到 `beforeToolCall`（block 时 `reason` = 现行文案，fatal 仍走 `handle.fail(LOOP_DETECTED)`），记录 / warn 后缀移到 `afterToolCall`；`tool_result` 事件发射改在 `afterToolCall` 或 `tool_execution_end` 订阅里。
- [ ] `beforeToolCall` 补上「工具属于本 loop 工具集」校验（04-agent-runtime 声称有、代码实际没有），或把 04 的这一行改成与代码一致。
- [ ] 行为等价：`loop-guard.test.ts`、pi-engine 相关单测全绿；被 block 的调用在 run_steps 中的表现（`errorCode: LOOP_DETECTED`）不变。
- [ ] 文档：`docs/dev/04-agent-runtime.md` §pi 的封装「工具网关」行按新挂点改写。

### 4.2 A1：换 SDK session（最大）

- [ ] `packages/core/src/agent/pi-engine.ts` 重写：`startRun` → `createAgentSession`（`SettingsManager.inMemory({ steeringMode: 'all', compaction: …, retry: …, defaultTools: [...] })`、`SessionManager.inMemory(cwd, { id: modelSessionId })`、`DefaultResourceLoader`（§3 隔离项 + `extensionFactories` = kepcup 扩展 + `createCodemodeExtension` + `createToolSearchExtension`）、`noTools: 'builtin'`）；`RunHandle`（events / steer / abort / 终态结算）映射到 `subscribe` / `steer` / `abort` / `agent_settled`。
- [ ] `agent/extensions/` 新目录：`kepcup-tools.ts`（`registerTool` 承载业务工具与编码七件；逐工具 exposure：对话轮面照 D91 只注册允许的工具，交互 / 编排类工具 `model-only`，见 §5）、`kepcup-mcp.ts`（MCP / 应用工具注册，§6）、`run-guard.ts`、`run-context.ts`。
- [ ] 计划注入：现行 `prepareRequest` 在计划变化时追加尾部 user 消息 → `context` 事件（只影响本次请求、不进 session）；保持「只在变化时追加、不改前缀」。
- [ ] 请求记录：`onPayload` → `before_provider_request`（只读观察，不改 payload）。
- [ ] 软预算与轮数：`finishTurn` → `turn_end` 处理器 + `session.steer()`；`maxTurns > 0`（子代理 `SUBAGENT_MAX_TURNS`）的结束方式用 `turn_end` 的 `BoundaryResult` 或 `abort` 实现，实现时核实语义。
- [ ] 模型：`models.ts` → `ModelRuntime` 桥（kepcup `CredentialStore` 原样复用；实例合成走 `registerProvider`；核实 `modelsPath: null` / `modelsStore` 下不读写文件）。`complete()` 一次性调用可继续用 pi-ai `Models`。
- [ ] 重试 / 路由重启 / 缓存亲和：按 O6 决策实现；`sessionId` 用 `inMemory(cwd, { id })` 传入 `modelSessionId`（路由切换跨供应商时的 id 口径一并定）。
- [ ] runs.db 桥接：step-persistence 订阅 session 事件（`message_end` / `tool_execution_*`（含嵌套，带 `parentToolCallId`）/ `compaction_*` / `auto_retry_*`）写 `run_steps`；保留「订阅者 await 写库 = 屏障」语义（SDK 订阅是否同样 await，实现时核实）；`get_run_steps` 语义不变。
- [ ] 终态结算：`#settle` 的分支（failed / cancelled / route 失败 / aborted / error / length → `OUTPUT_TRUNCATED` / 非正常 stopReason / skip_reply）逐一映射。Pi 的 overflow / length 压缩后重试会让一部分现行失败变成恢复，作为允许的差异记录在案。
- [ ] 退役：`TaskContextCompactor` 主体（Phase D 收口，A1 期间以开关并存）；pi-engine 内的手工接线。**不退役** `tool-execution.ts`、`tool-usage.ts`、`tool-output-spill.ts`、`loop-guard.ts`（逻辑保留，挂点迁移）。
- [ ] 测试迁移：pi-engine 相关单测改为对新管线断言（行为等价口径，见 §8）；`settings` / `secrets` 注入路径不变。
- [ ] 文档：`docs/dev/04-agent-runtime.md` §pi 的封装整表改写；D21 表述同步。

### 4.3 验收口径

1. A0、A1 各自全量回归绿；审批 / 写域 / 认领 / 空转 / 台账 / 脱敏 / spill 行为等价测试全部保留并通过。
2. 现有 bot 全对话场景 smoke：对话轮 / 任务 / 子代理 / 续接 / steer / 注入 / 换模型 / 终态结算不变。
3. 请求 payload 对拍：同一 run 连续请求的系统提示前缀与工具声明逐字节稳定（缓存命中不回退）。
4. `pnpm --filter @kepcup/core typecheck` + orchestrator 集成测试。

### 4.4 风险

- **最高风险阶段是 A1**：管线语义差异（截断口径、图像降级、isError 映射、事件时序、`agent_end` 与 `agent_settled` 之间的自动续跑）逐一以测试锁定。
- O6 若无解（SDK 下无法保留 fetch 级重试 / 路由重启），A1 不应以丢失 04 已承诺的换模型行为为代价合入；codemode 改走备选路径（§0 第 11 条）。
- 嵌套调用不进转录：runs.db 步骤页对嵌套调用的展示（挂在 codemode 步骤下）需在渲染层确认。

## 5. Phase B — Codemode + tool_search 接入

### 5.1 改动清单

- [ ] 扩展：`createCodemodeExtension({ mode: 'on', models: false })`（kepcup 的分类 / 生图走 media 网关，不向脚本暴露 Pi 模型目录）；`createToolSearchExtension()` 只在存在 deferred 工具时激活。
- [ ] 设置目录（按 AGENTS.md「设置：只走设置目录」）：新条目 `bot.codemode`——`scope: 'bot'`、`store: { kind: 'bot', paths: ['runtime.codemode_enabled'] }`、`card: 'bot-config'`、`deepLink: { surface: 'bot-panel', section: 'profile', anchor: 'bot-codemode' }`、`maxMode` 不得为 `direct`；`widensPermission` 按 [38 号设计](../docs/design/38-conversational-settings.md) §1.1 判定（嵌套调用走同一套闸，倾向不算放权）。core 适配器并入 `settings/contributions/bot.ts`，渲染层 `BotConfigCard` 加分支，设置页加 `data-settings-anchor`。缺省值：任务面开、对话轮不注册（O2）。改完跑 AGENTS.md 列出的四个定向测试。
- [ ] 工具暴露审定：交互 / 编排 / 终止类工具标 `model-only`，脚本不可调用——至少包括 `ask_user`、`request_access`、`request_network`、`acquire_workdir_write`、`skip_reply`、`update_plan`、`start_task` / `inject_task`、`delegate_task`、`send_message`；其余逐个过一遍并在 04-agent-runtime 工具目录标注。
- [ ] 结果钩子对嵌套调用的口径：带 `parentToolCallId` 的结果**不**截断、不 spill、不加 `<untrusted>` 包裹（这些结果进脚本，不进上下文）；secrets 脱敏仍然执行；codemode 自身的输出（进上下文）照常截断 / spill / 包裹。
- [ ] 并发审批：脚本 `Promise.all` 并发调用需审批的工具会同时出多张卡（审批在执行内部，不享受 preflight 串行）。处理方式二选一，实现时定：需审批的工具声明 `executionMode: 'sequential'`（需核实对 `ctx.executeTool` 嵌套调用是否生效），或在 approvals 服务里按 run 排队。
- [ ] worker 资源：启动时设置 `PI_CODEMODE_MAX_WORKERS`（按并行任务上限取值）；脚本等审批期间占用 worker，验收覆盖「多个并行任务同时等审批」场景。
- [ ] 打包：core 并入 `out/main/core-entry` 后，codemode worker 入口与 `quickjs-wasi/quickjs.wasm` 的解析路径需按 `stdio-proxy.mjs` 先例处理（`asarUnpack` + 路径映射），打包产物真机验证；团队服务器产物同样核实。
- [ ] 系统提示加 codemode 使用引导（批量独立调用 `Promise.allSettled`、链式调用、大结果过滤后再返回——采用 pi 官方 guidelines 语义，kepcup 场景化）。
- [ ] `store` / `load`：custom entry 写进 `SessionManager.inMemory`，跨 run 不持久——kepcup 场景可接受，跨 run 状态走记忆工具，写进工具引导。
- [ ] 文档：`docs/dev/04-agent-runtime.md` 工具目录加 codemode 行；`docs/design/23-mcp-and-subagent.md` 非目标段解除。

### 5.2 验收口径

1. 真机任务：「批量读取 N 个文件汇总」「grep 结果过滤汇总」「MCP 工具批量调用」三类脚本任务跑通；脚本内嵌套调用的审批卡 / 台账 / 审计均生效（`parentToolCallId` 归因）。
2. 并行写域场景：脚本并发 write 经 `operations` 内的写域闸 + D140-1 文件认领，无绕过。
3. 嵌套结果完整到达脚本（无截断标记 / 无 `<untrusted>` 包裹），codemode 输出照常整形；`tool_usage_ledger` 只记 codemode 调用本身。
4. Bot 开关关闭时 codemode 不在工具面；打包产物里 codemode 可运行。

## 6. Phase C — MCP 工具面生态化

### 6.1 改动清单

- [ ] **C.1 注册方式**：`mcp/tools.ts` 的包装结果改为 Pi 工具定义经 `kepcup-mcp` 扩展 `registerTool`——`namespace` 按 server / 应用分组（`description` / `instructions` 取 server 说明；developer 分级的说明照旧清洗）、`annotations` 透传、`outputSchema` 透传（codemode 拿到 `structuredContent`）。命名保持 `mcp_{serverId}_{tool}` / `app_{slug}_{tool}`，**不**改成 `mcp__server__tool`——工具锁定、审批去重、台账、历史 run_steps 都以现名为键。
- [ ] **C.2 exposure 映射**：任务面缺省 `codemode`（脚本可达、不占声明预算）；用户在 Bot 配置里显式勾选的高频工具 `direct`；大型 server 可选 `deferred`（交给 `tool_search`）。子代理只读面沿用 `SUBAGENT_MCP_READ_TOOLS_MAX`。工具描述里的风险档 / 审批提示保留。
- [ ] **C.3 业务语义不动**：风险分档、`gateway.mcpToolCall` 审批（once / task / conversation，D75 / D140）、污点、MCP Apps 卡片、重新授权卡、W4 回执、脱敏 + `<untrusted>` 全部留在工具 `execute` 内（经 `executeToolSafely`）。
- [ ] **C.4 D91 能力两件套收敛评估**：`capability_search` / `capability_call` 与 Pi `tool_search`（deferred 工具按需声明）、codemode `searchTools` / `describeNamespace` 功能重叠。评估点：D91 的「对话轮不连服务器、首次搜索才懒解析、失败冷却、只读 + auto 过滤」能否用 `deferred` exposure + `reachesTools`（在 `tool_call` 时完成懒注册）承接。能承接 → 对话轮改用 `tool_search`、`<capabilities>` 段并入或对齐 Pi 的 `mcp_servers` 段；不能 → 记录差距并保留。结论写回 D91。
- [ ] `mcp/service.ts`、`mcp/sse-transport.ts`、`apps/` 不动；团队服务器 / 设置页 MCP 区块 UI 不动（状态事件口径不变）；`settings-adapters-coverage` 等定向测试照常。

### 6.2 验收口径

1. stdio / streamable HTTP / SSE / OAuth 四类服务器真机连通（与现状一致）；exposure 三档（codemode / direct / deferred）行为正确；审批三档时长生效。
2. 脚本经 codemode 调 MCP 工具：完整 `structuredContent` 可达脚本，审批与 W4 回执照常。
3. 应用连接（D73）的污点、工具锁定、MCP Apps 卡片、重新授权卡回归通过。

### 6.3 `createMcpExtension` 不采用的理由与重评条件

不采用：① 连接随 session 生灭，与「每 run 一会话」组合起来就是每轮重连、重启 stdio 进程，D65 的长连接、重连预算、`mcp.server_status` 语义无从挂接；② 工具名 `mcp__server__tool` 与 kepcup 现名不兼容；③ 不支持 legacy SSE；④ 省略 `ui://` / MCP App 资源，与 D73 P3 冲突；⑤ OAuth 登录走 `/mcp` 交互界面，凭据缺省落文件，而 kepcup 已有基于 `pi-mcp/oauth` 的流程和令牌金库；⑥ >20 KB 全文落系统临时目录、不经脱敏，与 secrets 脱敏口径冲突。这些能力 kepcup 已经在 pi-mcp 之上实现，并不违背「生态优先」。

重评条件（任一成立即重评）：Pi 提供可跨 session 复用的连接池 / 宿主托管连接的注入点；kepcup 改为长生命周期 session（多 run 共用）；Pi MCP 扩展支持 MCP Apps。

## 7. Phase D — 压缩与输出治理收敛

- [ ] `TaskContextCompactor` 退役 → Pi 内建 compaction：每 run 按当前模型窗口换算 `reserveTokens` = `contextWindow × (1 − TASK_CONTEXT_COMPACT_RATIO)`、`keepRecentTokens` = `contextWindow × TASK_CONTEXT_KEEP_RECENT_RATIO`，写进该 run 的 in-memory settings（模型由 kepcup 注册表动态合成，不用静态 `modelOverrides`）；对话轮 `compaction.enabled: false`（现行只对 task / subagent 压缩）。
- [ ] 阶段 A（零模型调用裁剪旧工具输出）：Pi 没有。保留为 `context` 事件处理器，或实测 Pi 的 compaction + overflow 恢复已足够后退役——O3。
- [ ] 任务简报与计划锚定：现行压缩恒定保留首条任务简报，摘要提示带 `<current_plan>`。迁移后经 `session_before_compact` 自定义摘要（保留简报 + 计划）承接，否则会丢失 D93 的保留承诺。
- [ ] 轻模型路由（D93）：按 O1，参照 custom-compaction 示例以扩展承接。
- [ ] spill：维持 kepcup 实现（§2.1），不收敛到 Pi——Pi 没有对等的写域约束和脱敏口径。
- [ ] `get_run_steps` / 续接摘要（continuation.ts）：压缩事实经 `compaction_*` 事件入 runs.db，续接摘要沿用 kepcup 逻辑；kepcup 不读 pi session 文件。

## 8. 行为等价测试口径（A–D 通吃）

| 行为 | 现行锚点 | 迁移后断言 |
|---|---|---|
| 空转检测 warn→stop→fatal | `loop-guard.test.ts` | block 语义等价，`LOOP_DETECTED` 错误码不变；嵌套调用按 O7 口径 |
| 写域 / 认领 | D123 / D140 系列 | `WRITE_OUT_OF_DOMAIN` / `WRITE_CLAIMED` 不变；codemode 嵌套写同样受闸（闸在 `operations` 内） |
| 审批（once / task / conversation） | D75 / D140 | 仍在工具执行内出卡；脚本并发调用按 §5 处理方式无洪泛 |
| 台账 / 审计 / 脱敏 | W2 / W4 / BR-P02-003 | `tool_effects` / `tool_usage_ledger` / 审计行口径不变；`tool_usage_ledger` 不记嵌套调用 |
| 输出截断 / spill | D93 P3 | `TOOL_OUTPUT_MAX_CHARS` 口径不变；嵌套结果不整形 |
| 压缩 | D93 | 阈值按窗口换算；简报 / 计划保留；overflow 恢复为允许的差异，记录在案 |
| 换模型 / 重试 | 04-agent-runtime「设置 / Bot 换模型后的行为」 | 按 O6 决策；不得静默退化 |
| 缓存亲和 | `model-session-id.ts` | 请求 `sessionId` 与现行一致 |
| 沙箱 / 污点断网 | D140-2 / 3 | bash `operations` 实现不变，语义零改动 |

## 9. 非目标

- 外部智能体（ACP）路径不动（与 pi 扩展宿主无关；`tool-execution.ts` 与它共用，保持兼容）。
- 子代理 / 委派业务（subagent.ts、delegate-tools）不动——Pi 只有子进程示例，没有可复用实现，且属产品语义。
- 会话持久化迁到 pi session 文件不做（runs.db 是事实来源，见 §3）。
- MCP 连接层迁到 `createMcpExtension` 不做（§6.3，附重评条件）。
- pi RPC / CLI 模式、主题 / TUI、prompt templates / themes 资源发现不接入（kepcup 自有 UI 与提示体系）。
- 不追 Pi nightly：继续精确锁版本（D21），升级节奏沿用既有流程。

## 10. 开放决策（实现前拍板）

| # | 决策 | 建议 |
|---|---|---|
| O1 | 压缩轻模型路由去留 | 保留（custom-compaction 扩展）；实测 Pi 缺省（用任务自身模型）可接受再退役 |
| O2 | codemode 对话轮是否开放 | 不开放（任务面 only，与浏览器工具同口径；对话轮只读，脚本化收益小） |
| O3 | 压缩阶段 A（确定性裁剪）去留 | 先保留为 `context` 处理器；Pi compaction + overflow 恢复实测足够再退役 |
| O4 | MCP 缺省 exposure | 任务面 `codemode`；`direct` 仅用户显式勾选；`deferred` 按 server 体量选 |
| O5 | LoopGuard 迁移形态 | 逻辑不动，挂点改原生钩子（A0）/ 扩展钩子（A1），阈值仍为 shared 常量 |
| O6 | SDK 下的 fetch 级重试与路由重启 | 候选：(a) 改用 Pi `retry` 设置（agent 级重试 + `auto_retry_*` 事件出进度），路由重启改为在 `auto_retry_start` 时 `session.setModel()`——需实测能否在退避中切换、额度 429 不重试能否保持；(b) 向 `session.agent.streamFunction` 注入 kepcup streamFn——未文档化（`AgentSession` 用 WeakMap 判定鉴权路径），升级易碎，不建议；(c) 向上游提需求（SDK 暴露 `streamFn` / `fetch`）。建议先做 (a) 的实测，结论决定 A1 能否合入 |
| O7 | 嵌套调用是否计入 LoopGuard | 计入但单独计数窗口（脚本内合法的重复读与模型空转不同），或只看顶层调用；实测后定 |
| O8 | D91 能力两件套收敛 | 按 §6 C.4 评估；能被 `tool_search` + `reachesTools` 承接则收敛 |

## 11. 里程碑

- **M0（A0）**：原生工具钩子替换 `execute` 包装，回归全绿，独立合入。
- **M1（A1）**：SDK session 迁移 + 行为等价回归全绿；前置条件 = O6 拍板。核心包改动集中在 `pi-engine.ts` 与新增 `agent/extensions/`，是本项目近期最大的单笔引擎改动，独立分支推进，全量收口后才允许合入。
- **M2（Phase B）**：codemode 真机三类脚本任务验收 + 打包产物验证。
- **M3（Phase C）**：MCP / 应用工具以 Pi 工具定义注册，三档 exposure 真机验收；D91 收敛结论。
- **M4（Phase D）**：压缩收敛 + 缝补件清理完毕，`docs/dev/PROGRESS.md` 收口。

依赖关系：M0 → M1 → M2 / M3（可并行）→ M4。O6 无解时：M0 → M2'（基于 `pi-codemode` + `runToolCall` 的 codemode）/ M3，M1 搁置待上游。

## 12. 执行记录（主代理调度日志）

### 12.1 开工检查与基线（2026-11-29）

- 工作区核实：此前会话的 docs / plugins 改动已在 610e3143 等提交，未提交改动仅剩 D145 基线三件（本方案、design/README D145 行、pi 1.6.1→1.7.0 升级）。
- 基线提交策略（用户拍板：拆两笔）：`d5b8a3b0` docs(design) 本方案 + D145 行；`0f56feb9` chore(deps) pi 三方包 1.7.0（core typecheck 通过后提交）。
- 分支策略（用户拍板）：基线与 M0（A0，可独立合入）直接在 `v0.6.5` 推进；M1（A1）届时从 v0.6.5 切独立分支，全量收口后才允许合入；PR 目标 main。

### 12.2 开放决策拍板（O1–O8）

| # | 结论 | 依据 / 状态 |
|---|---|---|
| O1 | 压缩轻模型路由**保留（终裁）**：M4 以 `session_before_compact` 处理器承接（`completeForCompaction` 平移），未退役 | §10 建议，拍板；M4 终裁 |
| O2 | codemode **对话轮不开放（终裁）**（任务面 only，与浏览器工具同口径；对话轮只读） | §10 建议，拍板；M2 落地 |
| O3 | 压缩阶段 A **并存为长期形态（M4 终裁关闭）**：pi 投影估算不感知阶段 A、机制无重叠、零模型调用 + 不依赖摘要模型可用是独有价值；门槛改为保留窗口（30%）即门槛，详见 §12.8 | §10 建议，拍板；M4 终裁 |
| O4 | MCP 缺省 exposure：任务面 `codemode`；`direct` 仅用户显式勾选；`deferred` 按 server 体量选 | §10 建议，拍板 |
| O5 | LoopGuard 逻辑不动（阈值仍为 shared 常量），挂点迁移：A0 原生钩子、A1 扩展钩子 | §10 建议，拍板 |
| O6 | **(a) 部分可行，拍板按 (a) 实施**（spike 实测，Pi 1.7.0）：退避中 `setModel()` 换模型跟随**实测成立**（重试续跑时才读 `agent.state.model`）；额度 fail-fast 靠 agent 层 non-retryable pattern（`insufficient_quota` / billing / Zhipu 1308 原生）+ **kepcup 扩展守卫补 Zhipu 1310/1113**（pi 不认识，实测会被重试满预算）；缓存亲和 sessionId 经 `SessionManager.inMemory(cwd, { id })` **实测无损**；`provider.maxRetries` 维持 0（上游建议），Retry-After 遵循视为放弃并记录。允许差异：退避无抖动、流中断整轮重放（转录留失败 attempt 部分输出，工具副作用无重放风险）、Retry-After 超 cap 后 agent 层多打若干次（quota 守卫缓解）、逐 attempt 日志粒度下降。**关键实现细节**：`abortRetry()` 在 `auto_retry_start` 处理器内同步调用是 no-op（emit 先于 `_retryAbortController` 创建），必须 `setTimeout(…, 0)` 延迟调用。结论 = M1 走主路线，备选路径（§11 M2'）不启用；(b) `streamFunction` 注入实测中等易碎（WeakMap 摘要鉴权语义无契约），不采用 | spike 完成，详见 §12.3 |
| O7 | 留待 M2 实测后拍板（嵌套调用单独计数窗口 vs 只看顶层） | §10「实测后定」 |
| O8 | 留待 M3 按 §6 C.4 评估拍板 | §10 建议 |

### 12.3 O6 spike 实测记录（2026-11-29，Pi 1.7.0）

spike 脚本在会话临时目录（本地 node:http 假服务器，无真实网络 / key），结论要点：

1. **Pi 重试是两层**：provider 层（pi-ai `retryProviderRequest`，= kepcup 现行 fetch 级语义：分类 / Retry-After / 退避全同口径，`x-should-retry` 优先；开关 `retry.provider.maxRetries` **缺省 0**，静默无事件）与 agent 层（AgentSession 自动重试：整轮重试，`auto_retry_start/end` 事件，缺省 3 次，`baseDelayMs × 2^(attempt-1)` cap 60s **无抖动**，对 `errorMessage` 字符串正则分类——可重试含 overloaded / rate.?limit / 429 / 5xx / connection error 等，不可重试含 insufficient_quota / billing / quota exceeded / Zhipu 1308）。
2. **换模型跟随实测成立**（t1）：`auto_retry_start` 处理器里 `session.setModel(modelB)` → 重试请求打到 B（新 key / 新 baseUrl）。`createLoopConfig()` 在 continue 时才读 `agent.state.model`。
3. **额度 429**：`insufficient_quota` 体在 provider 缺省 0 次时 1 个请求立即失败（与 kepcup 口径一致）；throttle 429 正常退避重试。**缺口**：Zhipu 1310 / 1113 不在 pi 的 non-retryable pattern（实测 1310 重试满 3 次才失败）→ A1 在 `auto_retry_start` 处理器跑 kepcup 同源 quota 正则，命中则延迟 `abortRetry()`。
4. **流中途断连会整轮重放**（t5：200 + 部分 SSE 后杀 socket → auto_retry → 完整重发）：与 kepcup「200 后不重试」不同，作为允许差异记录（失败 attempt 的部分输出留在转录；工具副作用不会重放——错误发生在任何 tool call 之前）。
5. **overflow / length 压缩后重试**与 retry 预算互斥独立（`_overflowRecoveryAttempted` 限 1 次，不占 retry 次数、不受 `retry.enabled` 影响）。
6. **缓存亲和**：请求 sessionId = `sessionManager.getSessionId()`，`inMemory(cwd, { id: modelSessionId(…) })` 接受 kepcup id，亲和头照发（实测）。路由切换跨供应商后 id 不随 provider 换码（现行逐请求派生）——差异极小，记录在案（run 起始派生值）。
7. **A1 形态**（实施时以此为准）：`SettingsManager.inMemory({ retry: { enabled: true, maxRetries: 10, baseDelayMs: 2000, maxAgentDelayMs: 60000, provider: { maxRetries: 0, maxRetryDelayMs: 300_000 } } })`（kepcup 的 `KEPCUP_MODEL_RETRY_*` env 改为构造 settings 时读入）；`auto_retry_start` 处理器 = 路由监听（`currentModelRef()` 对比 + 重建注册表 + `setModel`，超 MAX_ROUTE_RESTARTS(3) / 不可用 / fixed-route → 延迟 `abortRetry()`）+ quota 守卫（1310/1113）+ 进度（复用 `retryProgressText` 从事件字段拼回）。M1 实现时须在 kepcup 管线内以测试复验 t1/t2/t9 三个关键行为（换模型生效、quota fail-fast、延迟 abortRetry）。

### 12.4 M0（A0）执行记录（2026-11-29）

- 流程：编码代理 → 独立审查代理（全新上下文，只审不改）→ 问题清单回炉 → 主代理验收。审查结论「可进入验收」，无 P0/P1；两条 P2（补批内混排 / `acceptsImages=false` warn 重建用例、测试断言移出同步监听器）已交回编码代理修复。
- **DEV-155**：`docs/dev/04-agent-runtime.md` §pi「beforeToolCall 只做最后一道校验」与代码不符（旧代码从未设置该钩子）。实证：pi 1.7.0 `prepareToolCall`（agent-loop.js:488-495）本就校验工具集（找不到直接 `Tool <name> not found` 错误结果，发生在钩子之前）→ 按 §4.1 第 2 条选「不改代码、回写文档」，新增用例锁定 ghost 工具零触发（本体 / 钩子 / 台账 begin）。
- **DEV-156（A0 允许差异清单，可观察面 = 模型可见文本 / kepcup 事件 / run_steps / 结算，均不变）**：
  1. blocked 结果在 pi 转录层 `isError: false → true`（pi block 机制隐含）。下游核实：pi-ai Anthropic 渲染带 `is_error` 标记（文本不变，语义更准确）；**compaction 三处**（`compaction.ts:205/237/262`）把被 block 的调用在摘要 / 确定性摘录里标「失败」（旧标 ok——旧标注失真，被阻止的调用确实没执行成功）；kepcup 持久化面（run_steps / tool_effects / 续接 / ToolUsageTracker / UI）零变化（事件 payload 不含 isError，`step-persistence.ts:273-297`、`continuation.ts:151-190` 只读 ok/errorCode/outcome）。
  2. fatal block 的 pi 内存转录编码为 "Operation aborted"（`handle.fail` 的 abort 先于 pi 的 aborted 检查）——run 结算 failed 用 `#failure` 真实文案、run_steps 用钩子里 emit 的真实文案、run 已死不再有请求，不可观察。
  3. 批内混排时序：fatal block 从 execute 内提前到 preflight 后，同批兄弟调用不再启动执行（旧代码已启动的兄弟会真的执行、记台账、事后 settle uncertain）。审查判定**可接受且更优**：fatal LOOP_DETECTED 后还放行新副作用是旧挂点的伪影，审计面更真实；run 均结算 failed、错误码 / 文案不变；check/record 的相对时序由「thunk 启动即 check」变确定性 preflight 串行，语义等价且消除竞态。
  4. blocked 的 `tool_result` 相对同批兄弟步骤的先后随批内位置变化（preflight 内即时发）——下游（step-persistence 按 toolCallId 配对、continuation 孤儿结果分支、未返回调用分支）均容忍交错（逐一核实）。
- 其余审查已核项：`executedResults` Map 无「写而不消」路径、无无界增长（条目活到同批 finalize，持有 spill 后内容）；warn 重建 blocks 逐字节一致（`truncateToBudget` 纯函数确定、图像块顺序保持、kepcup 工具结果从无 structuredContent/details，不触发 pi「改 content 丢 structuredContent」行为）；钩子 try/catch 降级只会少记一条（方向安全）；§8 红线全部未触碰。
- **验收（主代理亲验，2026-11-29）**：定向单测 4 文件 23 例 + 集成 5 文件 38 例全绿（含新增 8 用例：warn→block→fatal 全链、steer reset、事件字段口径、ghost 工具零触发、批内混排 preflight 时序、`acceptsImages=false` warn 重建、warn+terminate 保活、降级路径）；`pnpm --filter @kepcup/core typecheck` 通过；阶段收口全量 `pnpm test` **10457 通过 / 6 失败 / 45 跳过**——6 例失败全部为宿主网络环境根因（本机 DNS 处于 fake-ip 模式，外部域名解析进 198.18.0.0/16 保留段，core 的 SSRF 守卫按设计拒绝）：`plugin-host.test.ts` ×4（百炼域名 → 198.18.0.135）、`reports.test.ts` ×1、`web-tools.test.ts` ×1（→ 198.18.0.141），nslookup 实证三个文件均不经过本次改动的引擎工具钩子路径，**失败集合不含 M0 相关用例，判定通过**。此为 macOS 宿主全量的环境基线，供 M1–M4 收口对照。

### 12.5 M1（A1）执行记录（2026-11-29，分支 feat/d145-pi-sdk-session）

- 流程：编码代理（一次配额中断后续跑）→ 独立审查（全新上下文；结论「可进入验收」，无 P0/P1）→ 修正裁决回炉 → 全量首跑暴露 6 例基线外真回归 → 第二轮根因修复 → 收口重验全量归零。
- **DEV-157**：`startRun` 不再同步抛（模型解析失败等改为 bootstrap → failed outcome，AppError code 保留）。六个调用方逐一核实（orchestrator / subagent / wiki / skills / widgets / mailbox hooks）：唯一 try 包裹的 subagent.ts 只有 finally，失败统一走结构化 failed 分支——判定为改进。
- **DEV-158**：agent 层重试落地（§12.3 形态）后的允许差异：失败 attempt 的 assistant 步骤**现在进 run_steps**（下游逐一核实：step-persistence 原样落、continuation 渲染「（出错）」行、任务卡渲染 error 字段）；全零 usage 行不记账；逐 attempt 日志 = `model request retry scheduled (agent-level)`。
- **DEV-159**：计划注入语义以测试钉住的旧行为为准——旧管线 `prepareRequest` 返回上下文**替换滚动 currentContext**（agent-loop.js:136-138），计划消息追加一次后跨请求持续；新管线每请求从 session state 重建，故口径为「plan 非空时**每请求**尾部追加恰好一条」（每请求 1 块、无堆叠、保持最后一条 user）。**todo §4.2「只影响本次请求」表述与旧行为不符，以本条为准**。
- **DEV-160**：testkit/mock 适配（非引擎语义）：unscripted 分支保持 500 + `x-should-retry: false`（fail loudly once——引擎侧语义已由 DEV-162 恢复）；`lastUserText` 与测试 helper 对数组 content 取 text block 拼接（SDK prompt() 形态）。
- **DEV-161**：嵌套调用（parentToolCallId）M1 不发 kepcup 事件 / 不进 run_steps（M1 无 codemode 路径不可达，源码层 run-guard 已防御）；「含嵌套写 run_steps」随 M2 展示方案落地。
- **DEV-162（审查发现 → 根因修复）**：agent 层重试丢弃 `x-should-retry: false` 头语义（agent 层只对 errorMessage 正则分类）——经 `after_provider_response` 事件记录标记、`auto_retry_start` 先读后清延迟 `abortRetry()` 恢复；恰 1 请求立即失败 + 无头正常重试双测试锁定。
- **P2 修复轮**：P2-1 空 text block 契约（`splitUserMessageContent` 归一 + 单测）；P2-3 退避中换模型跟随延迟（多一次旧供应商请求 + 多一轮退避）**记录为允许差异**；P2-4 测试 mock 重复键。
- **全量首跑 6 例真回归（全部根因修复，第二轮回炉）**：① prompt-cache 计划注入（见 DEV-159）；② tasks abort 契约——旧管线 preflight abort 是 no-op、slot 由 reaper 驱逐（M0 worktree 实证对照），新实现改为**优雅取消**：`agent_start` 前 abort 只置标记（不打断、不早结算，run 照常启动执行、结果作废），`agent_start` 后保持立即 `session.abort()`；③ 附件直注 ×3——pi `images.autoResize` 缺省把小图省略为说明文本，破坏 kepcup 字节级图片契约，引擎 settings 加 `images: { autoResize: false }`；④ tasks-interrupt 测试 helper（同 DEV-160）。附带：P3-7 `agent_start` 硬化与优雅取消语义协同（探针实证不挂死）。
- **P3-2 实证冲突裁决（主代理）**：审查称旧压缩估算不含系统提示；读 dist 实证 `prepareRequest`（agent-loop.js:128-148）先于 `streamAssistantResponse`（:265-269 `messages = context.messages`）——transformContext 看到的正是含冻结提示的请求副本，**旧估算已含全文，新旧口径一致（合成头 = 等价重建），无漂移**。审查判定不采纳。
- **MODEL_ONLY_TOOLS**：§5 必列 10 个全中 + 审定追加 14 个（M1 无 codemode，exposure 无功能差，dist `_isDeclarable` 证实）；**M2 补审清单**（审查 P3-4 移交）：ask_question、settings_change、propose_profile_change、delegate_to_bot、collect_delegate_results、wait_for_task、send_to_task、cancel_delegation、update_delegation、offer_schedule / cancel_schedule、suggest_route、watch_* 等按 §5 逐个过一遍。
- **验收（主代理亲验）**：定向单测 107 + 集成 85 + 扩面 50 = 242 例全绿；payload 对拍测试真锁逐字节稳定（messages[0] 深相等 + tools JSON 全等，仓根目录含 AGENTS.md 下仍稳定 = 隔离项生效）；`pnpm --filter @kepcup/core typecheck` 通过；收口全量 `pnpm test` **10468 通过 / 5 失败**——失败集合为 DNS fake-ip 环境基线子集（plugin-host ×4 + web-tools ×1；reports 本轮自愈），**零基线外失败，判定通过**。O6 三行为管线内测试复验通过（换模型跟随 ×2、quota fail-fast 1310/1113 ×2、延迟 abortRetry ×1）。
- 遗留风险（备忘）：`agent.finishTurn` 链式包装依赖公开字段可覆写（升级留意）；会话级 steer 在 `_isEmittingAgentSettled` 窗口的微竞态（极窄，大多被 `hasQueuedMessages()` 兜住）；路由重启只重建最后一条触发消息（多消息批 + 首条带图组合当前不可达）；/tmp 共享目录 Linux 多用户风险极低。
- **并行决策**：M2 → M3 **串行**执行（文档允许并行，但两者共享 extensions/wiring 与 tools 组装文件域，且 M3 验收项「脚本经 codemode 调 MCP 工具」依赖 M2 的 codemode 扩展，串行即依赖序）。

### 12.6 M2（Phase B）执行记录（2026-11-29，分支 v0.6.5）

- 流程：编码代理（一次配额中断续跑）→ 独立审查（1×P0、1×P1、2×P2 + 8×P3，结论「需修正后复验」）→ 修正轮回炉 → 收口全量 4 例基线外失败二轮回炉 → 重验归零。
- **O7 拍板：嵌套调用不计入 LoopGuard（只看顶层）**。实证：缺省阈值下脚本内 8 次同参同果嵌套调用零触发（嵌套在 run-guard 两钩子提前返回，根本不进 LoopGuard）；脚本内合法重复读与模型空转语义不同，病态脚本由脚本 timeout + wall-clock 兜底。
- **P0（审查发现，编码代理再进一步）**：`PI_BUNDLED_NODE` 是 pi dist **模块加载期 const**，run 内置位恒无效（external import 先于内联模块求值，flag 模块内联也不行）——按 stdio-proxy.mjs 先例把 flag 模块 **external 化**（dist.mjs 拷贝到 bundle 同目录、core-entry 第一条 import）；`ensureCodemodeWorkerRuntime` 死代码删除。两层自动化锁定：子进程时序契约 + 与 dist.mjs 同形态的最小 esbuild bundle 断言（含防退化对照）。
- **P1（审查发现）**：codemode 自身输出（进上下文）补 `truncateToBudget` + `<untrusted>` 包裹（事件 / run_steps / 模型上下文一致；LoopGuard 仍记未包裹原文）。**spill 允许差异**：codemode 输出不走 kepcup spill——pi 的溢出写它自己的 output files（系统临时目录）并带路径入正文，不经 workspace 写域落点；04 文档按事实改写。
- **P2-3（主代理裁决升级）**：嵌套失败置 `isError: true`（推翻我先前的「只改措辞」，采纳审查根因修法）——脚本侧 reject 语义与 pi 对齐，`Promise.allSettled` 建议成真；影响面仅脚本可见语义 + codemode details record.status。顶层 kepcup 语义不变（ok:false 仍是不打断 loop 的普通结果）。
- **P2-4**：`ask_question`（访谈卡 + terminate）、`call_inkcop_agent`（任务面可达的编排移交）补入 MODEL_ONLY_TOOLS（40 个）。
- **并发审批选 (b)（approvals 按 run 排队）**，审查核证通过：dedupe / auto-decide / egress 单卡 / P06 非阻塞均不入队；`executionMode:'sequential'` 被否（dist 实证会串行整批顶层）。**允许差异**：同 run 并发人决卡从「同时出」变「依次出」（§5 授权目标）。**收口全量补丁**：宿主 / UI lane（空 runId，`origin:'app_ui'`）不入队——排队器曾把 D73 P3 的每对话 3 卡 fail-fast 限流串行化（mcp-apps-ui-approvals 超时暴露）；新断言锁定「排队不吞 fail-fast」。
- **收口全量 4 例失败（二轮回炉）**：wiki ×3 = 测试直调 `execute(params)` 无 ctx，新增 `ctx.nested` 读取抛 TypeError（工具侧统一 `ctx?.nested` 防御 ×19 处；生产两路径恒传 ctx 不受影响）；mcp-apps-ui-approvals ×1 = 上述排队误吸收。
- **MODEL_ONLY 审定**：§5 必列 10 + M1 追加 14 + M2 补审 14 + 差集 2 = 40 个；`watch_list` / `settings_search/read` / `list_*` / `claim` / `release` 等保持 direct（只读或闸在网关）。
- **worker**：`PI_CODEMODE_MAX_WORKERS = TASK_CONCURRENCY_GLOBAL(8)`（pi 每次调用读 env，缺省 2；同 run 批内并发两 codemode 调用理论需 16——60s 排队兜底，可 env 覆写）。
- **验收（主代理亲验）**：AGENTS.md 四设置测试 93 例 + codemode 16 例 + 引擎/审批批次全绿；P0-1 接线（core-entry 首条 import / dist.mjs external + 拷贝）亲核；core/desktop typecheck、eslint 零错误；收口全量 **10485 通过 / 6 失败**——恰为 DNS fake-ip 环境基线集合，零基线外，判定通过。
- **手工项（移交 PROGRESS / 用户）**：① 打包安装包真机跑一段 codemode 脚本（自动化已覆盖：dist.mjs 预拷 / pack-hooks asar 双断言 / data-URL 机制 smoke / 时序 bundle 断言）；② 三类脚本任务真机验收（mock LLM 集成已覆盖同型）；③ 团队服务器产物打包形态复核（当前按 node 非 asar 处理，smoke 已过）。
- **记 M3**：P3-5 嵌套登记 parent→children 加固（当前无可达伪造路径，纯防御）；P3-6 五处整形点（computer/image/plugin/schedule/watch）接嵌套放行；deferred exposure → `createToolSearchExtension` 激活。

### 12.7 M3（Phase C）执行记录（2026-11-29，分支 v0.6.5）

- 流程：编码代理（子代理执行）→ 定向回归两轮（首轮暴露 D73 直调面回归，见 DEV-163）→ 收口。未 git 提交（移交主代理）。
- **C.1 注册方式**：`mcp/tools.ts` 包装结果携带 `ToolDefinition.pi`（`agent/types.ts` 新增 `PiToolExtras`）——`namespace` 按 server / 应用分组（`mcp_{serverId}` / `app_{slug}`；description：自定义 MCP 用 D91 用途说明 `server.description`，应用连接用「应用名（账号 …）」；`developer` 分级照旧 `sanitizeDisplayText`）、`annotations` 只透传四个 MCP 官方 boolean 提示（与 pi 官方 MCP 扩展同口径）、`outputSchema` 恒声明（pi-mcp `createMcpResultSchema` 的 CallToolResult 形）。kepcup-tools 的 `registerTool` 按字段透传；execute 返回 `structuredContent` = CallToolResult 去 `_meta` 整包（secrets 脱敏经 JSON 往返统一替换，替换破坏结构时省略、脚本回退文本取值；含 isError 结果——pi MCP 语义是脚本拿到带 isError 标记的结果自己判断）。工具名不改。
- **C.2 exposure 映射（O4）**：`wrapMcpToolEntries` 新增 `exposure` 选项，只有任务面传入（orchestrator `taskCodemodeActive` = 任务面 + 内置引擎 + Bot 开关，与 `RunSpec.codemode` 同源）。映射：缺省 `codemode`；用户逐工具显式策略（`decision.approvalSource === 'policy'`——勾选/授权面的核实结论：自定义 MCP = `settings.mcpServers[].toolPolicies[name]`，应用连接 = 工具锁定 `getUserPolicy`，两者都汇入该判定）→ `direct`；codemode 激活且所属 server 已启用（本 run 过滤后）工具数 > `MCP_DEFERRED_TOOLS_SERVER_THRESHOLD`（20 = `EXTERNAL_TOOLS_INLINE_MAX`(40)/2，一个 server 独占声明预算过半即大型）→ `deferred`。codemode 关闭 → 全部 direct（M2 行为；含大型 server——P3-2 审查裁决：deferred 只在有脚本可达兜底时有意义）。子代理只读面（`SUBAGENT_MCP_READ_TOOLS_MAX` 口径）与懒解析包装不传 exposure（direct）。tool_search 激活与 codemode 开关解耦：存在 deferred 即激活（`tools: ['+tool_search']`）。`<capabilities>` 任务版补稳定规则行（`capabilities/prompt.ts` `taskCodemode`），纠正「已挂上」的直调暗示。
- **O8（C.4）拍板建议：两件套保留，不收敛**。dist 证据与探针见 04-agent-runtime「能力按需发现」的收敛评估结论（① pi 在连接完成后才 registerTool、tool_search 只搜已注册工具；② 无冷却 / 不可达报告——探针 `pi-mcp-exposure.test.ts` C.4 probe；③ authRequired → 重连卡链路无对应概念；④ deferred 加载即直调，绕过「先查后调」+ 执行期 `RUN_READ_ONLY` 双闸）。声明面预算问题已由 C.2 承接。
- **P3-5**：`wiring.nestedToolCalls` 由 flat Set 改 `NestedToolCalls`（flat `ids` O(1) 查 + parent→children 归组）；run-guard 顶层 `tool_result` 收尾即 `releaseGroup` 整组清理。防御测试：脚本 fire-and-forget 慢子调用 → 父先收尾 → 模型伪造同 id（provider 可控 toolCallId 字符串，子 id 形如 `call_1/1`）顶层调用——断言照常截断 + spill（反证验证：临时禁用 `releaseGroup` 测试变红）。
- **P3-6**：六处整形点接 `ctx?.nested` 放行（不截断、不包裹，与 browser `snapshotResult` / mail-tools 同风格）：computer `renderSnapshot`（快照，经 invoke 包装透传）、`computer_list_apps`、image `understand_image`、plugin `plugin_search`、schedule `list_schedules`、watch `watch_list`。`computer_list_windows` 同文件同型（窗口标题同样来自本机 OS）未在本期清单，留作后续对齐候选（DEV-166）。
- **DEV-163（首轮回归发现，D73 直调面）**：O4 缺省映射下任务面 MCP 工具不声明给模型，16 个锁定直接调用面语义的集成测试（mock 脚本按工具名直调、等 `mcp_tool` 审批卡）超时失败：mcp-apps-ui、mcp-apps-ui-approvals、mcp-loop、app-tools-e2e、connected-apps-p2-egress、connected-apps-e2e、tool-effects、connected-apps-runtime、connected-apps-p2-stepup-discovery、app-tool-lock、connected-apps-p1-gate、tasks-interrupt、app-exposure-e2e、approvals、local-connectors、task-subagent-read-only。裁决：这批测试锁的是 D73/W5 业务语义（审批 / 污点 / 锁定 / Apps 卡 / 撤销中断），不是 exposure 行为——给测试 Bot 显式关 codemode（testkit `makeBot` 新增第三参 `{ runtime: { codemode_enabled: false } }`，`mcp-apps-ui-env.ts` 共享 env 同改），文件头注明口径；exposure 三档行为由新测试覆盖。**遗留提示（移交用户复核 O4 缺省的激进度）**：codemode 开启（产品缺省）时任务面 MCP 工具全部转为脚本可达——真实模型的 MCP 直调习惯依赖 codemode 引导与 `<capabilities>` 规则行；若体验不可接受，备选是把缺省映射改为 direct 并把 codemode 缺省留给显式开启 codemode 的 Bot（一行改动 + 测试口径反转）。
- **测试（编码代理如实记录，命令 = `node scripts/run-tests.mjs run …`；收口前按最终状态重跑的十批）**：新 `pi-mcp-exposure.test.ts` 6 例（codemode 脚本可达 + structuredContent 整包 + 不声明；direct 声明 + 直调；deferred 经 tool_search 加载后声明 + 直调；无 deferred 无 tool_search；C.4 probe）+ `mcp-tools.test.ts` 19 例（三档映射 + 勾选面 + 阈值 + namespace/annotations/outputSchema/structuredContent + 审批拒绝无 structuredContent）。十批合计 891 例全绿：① 引擎/exposure/codemode/持久化/子代理 16 文件 142 例；② mcp/capabilities/settings 单元 15 文件 214 例（含 settings-adapters-coverage）；③ 关键集成 6 文件 51 例；④ D73 回归 9 文件 57 例；⑤ ACP/外部智能体 5 文件 36 例；⑥ testkit 工程 58 例；⑦ 应用/目录/OAuth 集成 16 文件 169 例；⑧ 能力挂载/任务中断 7 文件 53 例；⑨ 直调面补扫 4 文件 59 例；⑩ 无关候选核验 5 文件 52 例。`pnpm --filter @kepcup/core typecheck` 通过；改动源文件 eslint 零输出；未跑全量（主代收口跑）。
- **审查修正轮（独立审查 1×P1 + 2×P2 + 3×P3，全部采纳）**：
  - **P1（structuredContent 脱敏漏 JSON 转义形态 secret，node 复现）**：旧实现 `redact(JSON.stringify(...))` 对含引号 / 换行的 secret 会被转义形态绕过、原样泄漏到脚本侧。修根因：`redactDeep` 在序列化前递归遍历、逐字符串叶子 `redact`（结构恒不破坏，「破坏结构时省略」死分支删除）；`mcp-tools.test.ts` 补多行 PEM / 含引号 / JSON envelope（内层明文）用例，断言原值与序列化残留都不出现。
  - **P2-1**：`computer_get_app_state` 直调 `renderSnapshot` 漏传 nested——补 `{ nested: ctx?.nested === true }`；`computer-tools.test.ts` 补嵌套原文放行 + 顶层包裹对照用例。
  - **P2-2**：O8 结论写回 `docs/design/40-capability-mounting.md` §3 修订注 + `docs/design/README.md` D91 行（指向 04 证据段）。
  - **P3-1**：`pi-mcp-exposure.test.ts` 补「server isError + structuredContent → 脚本 resolve 且带 isError」（M2 P2-3 有意例外的行为锁）。
  - **P3-2**：deferred 分支 gate 在 `codemodeActive === true`（codemode 关闭时大型 server 落 direct）；映射测试补大型 server 关闭 case。
  - **P3-3**：04 文档 deferred 阈值行改为「所属 server 已启用（本 run 过滤后）工具数 > 20」。
  - **收口全量 2 例安全用例集失败（根因归类：DEV-163 同源的测试形态问题，非安全回归）**：`security/connected-apps-tokens.test.ts`（`tool_result` 步骤查找 undefined——缺省 codemode 开启 → `mcp_oapp_leak` 不声明 → mock 直调被 pi prepareToolCall 拒，无 kepcup 步骤）与 `security/mcp-apps-ui-tokens.test.ts`（`mcp_app` 卡 30s 超时——UI 工具不声明 → 无工具调用 → 无卡）。修法：两安全文件经 `makeBot` 第三参关 codemode + 文件头注明口径——锁定的是**直接调用面**下的「令牌零明文」边界（W2/W4/BR-P02-003 的脱敏断言、UI 卡 / 事件扫描零改动，照旧在直接调用路径上跑）；暴露映射行为由 pi-mcp-exposure / mcp-tools 覆盖。**EXP 备忘**：DEV-163 的直调面扫描当时只覆盖了 `test/integration` 与 `test/unit` 目录，漏掉 `test/security/`——本轮以「makeBot 无 override + replyToolCall mcp_/app_」谓词重扫 security 目录，其余 4 文件（apikeys / memory-pollution / catalog-connect-tokens / encrypted-db）无直接 MCP 调用不受影响。
- **§8 红线自查**：`mcp/service.ts` / `sse-transport.ts` / `apps/` / 团队服务器 / 设置页 MCP UI / 子代理只读面 / `SUBAGENT_MCP_READ_TOOLS_MAX` / 审批 / 污点 / 锁定 / Apps 卡 / 重新授权卡 / W4 / 脱敏语义零改动（diff 仅 mcp/tools.ts 包装层附加字段与 kepcup-tools 透传）；工具名 / McpService 连接层 / 审批位置（工具执行内部）不变；pi 锁 1.7.0；无新依赖。
- **验收（主代理亲验）**：P1 修法 `redactDeep` 亲核（序列化前逐叶子脱敏、`_meta` 先剥、undefined 口径与 stringify 一致）；两安全文件失败主代理独立取证定根（DEV-163 同源、非安全回归）后编码代理复核一致；收口全量 `pnpm test` **10505 通过 / 6 失败**——5 例 DNS fake-ip 环境基线（plugin-host ×4 + web-tools ×1）+ 1 例 `team-server` console-api 审计过滤用例为**负载偶发**（M3 零触碰 team-server；单跑 41/41 复核通过，与 05-testing 记录的负载偶发类别一致），**零基线外实现失败，判定通过**。
- **O8 拍板（主代理，终裁）：保留能力两件套，不收敛**——审查逐条复核四项 dist 证据属实，与 §6 C.4「能承接则收敛」判据对齐；结论已写回 `docs/design/40-capability-mounting.md` §3 与 design/README D91 行。
- **手工项（移交 PROGRESS / 用户）**：真机四类服务器连通验收（stdio / streamable HTTP / SSE / OAuth——自动化以 testkit 假服务器覆盖）；**真机观察项：codemode 缺省开启时任务面 MCP 工具不再声明给模型**（O4 口径）——真实模型直调习惯依赖 codemode 引导与 `<capabilities>` 规则行，若真机体验不可接受，备选「缺省映射改 direct + codemode 留显式开启」已记录（一行改动 + 测试口径反转）。

### 12.8 M4（Phase D）执行记录（2026-11-29，分支 v0.6.5）

- 流程：编码代理（一次配额中断续跑）→ 独立审查（结论「可进入验收」，无 P0/P1/P2，4×P3）→ P3 清理 → 收口。
- **内建 compaction 启用**：每 run 按当前模型窗口换算——`reserveTokens = ceil(窗口 × (1 − TASK_CONTEXT_COMPACT_RATIO))`（多预留保守）、`keepRecentTokens = floor(窗口 × TASK_CONTEXT_KEEP_RECENT_RATIO)`（少保留保守）；窗口 ≤ 0 / NaN → null → 禁用（绝不按未知窗口压缩）。对话轮恒禁用、task / subagent 启用；路由重启在退避期 `settingsManager.applyOverrides` 重算覆写（dist 核证 `getCompactionSettings` 每次现读；单测差分锁定）。
- **锚定摘要（O1 拍板：轻模型路由保留）**：`session_before_compact` 处理器——摘要提示带 `<task>` 简报（clip 4000）、`<current_plan>` 全文、`<previous_summary>`；首次压缩摘要正文恒带 `<task_brief>` 锚（D93 简报保留承诺——pi 把摘要区间移出上下文，锚必须进摘要正文）；轻模型走 `completeForCompaction`（compaction.modelRef / engine / isRouteCurrent / onUsage 原样平移，30s 超时）；轻模型空 / 失败 / 超时 → `deterministicHistory` 退化（带锚，单测锁定）；处理器异常 → pi 缺省摘要兜底。P3-3 硬化：`composeAnchoredSummary` 纯函数——链式 `previousSummary` 不含锚时补锚（防 pi 缺省摘要进链后锚丢失）、NOTE 追加判重。
- **阶段 A 终裁（O3 关闭）：与 pi 内建压缩并存为长期形态**。实测证据：pi 投影估算不感知阶段 A、机制无重叠、零模型调用 + 不依赖摘要模型可用的裁剪是独有价值；占位块只存在于请求视图（structuredClone + session 分支），永不进 pi 摘要区间、不影响切点估算。门槛从 D93 的 75% 阈值改为保留窗口（30%）即门槛——30%–75% 区间旧工具输出从全文变占位（模型可见面变化；占位行保留字符数 / 成败 / 工具名，`get_run_steps` 可取回全文）——design/43 修订注已补记。**2026-12-22 修订**：该门槛导致 1M 窗口在 ~380k（远未达 75% 压缩阈值）即每次请求反复裁剪并刷「上下文已压缩」进度，已恢复为 D93 同口径的 75% 阈值门槛（`phaseATrimBudgetForWindow`），并区分进度文案（「已省略较早的工具输出（约 X → Y token）」）与同阈值区间去重；详见 docs/dev/04-agent-runtime.md 阶段 A 条。
- **DEV-167（发现 → 已修复）**：pi overflow/length 恢复在无可摘要区间时不重试、失败 attempt 被 `_omitRecoveryAttempt` 移出投影 → kepcup settle 从 `agent.state.messages` 反推得空集 → **静默 completed（空文本）**（`tasks-auto-retry` 4 例超时暴露；D93 记录过的「空 completed 被静默消费」风险的 Phase D 新形态）。修法：`#lastAssistant` 按事件时序记录最后 assistant 停止面，settle 以它判定——恢复成功继续（增益）/ 恢复不可用按原错误失败（OUTPUT_TRUNCATED / provider error，旧契约）；双分支测试锁定。
- **DEV-168（裁决：允许差异）**：pi 防误压缩——切点落在 user 消息自身（摘要区间空）时放弃压缩；单条 user 消息承载全部上下文（kepcup 触发批形态）且无工具输出老化的任务越 75% 阈值后不压缩。correctness 由 overflow 恢复兜底（omission 切点推进使触发批以 turn prefix 进入摘要区间；唯一不可恢复形态 = 可见内容不足 keepRecent → OUTPUT_TRUNCATED，与旧管线同形）；75%–100% 区间为成本 / 延迟差异非正确性差异。04 文档边界句已记。
- **退役面**：TaskContextCompactor 类 / CacheState / serializeForSummary / compactedMessage / 阈值判定全部移除（compaction.ts 501→约 230 行）；死导出三处清理（`toolSchemaReserveTokens` / `TASK_CONTEXT_MIN_MESSAGES` / `TASK_CONTEXT_TOOL_SCHEMA_RESERVE_TOKENS`，审查 P3-1）；`CompactionUsage` 保留为 wiring 契约。spill / 子代理面 / McpService 零改动。
- **增益（已启用，允许差异）**：overflow / length 压缩后恢复——一次、不占 retry 预算、独立于 retry.enabled；恢复失败发 `compaction_end(errorMessage)` → 「上下文压缩失败」分支真实可达；压缩进度（开始 / 已压缩约 X → Y / 中止 / 失败）以非 transient progress 落 run_steps。continuation.ts 零改动（digest 读 runs.db，与压缩后上下文形态无关）。
- **验收（主代理亲验）**：换算数值断言（128k→32000/38400、8191→2048/2457）亲核；`composeAnchoredSummary` 与 DEV-167 修复亲读；定向 226 例 + P3 后 88 例全绿；typecheck（core + shared）通过、eslint 零输出；收口全量 `pnpm test` 结果见下（主代理补记）。
- **手工项（移交 PROGRESS / 用户）**：真机长任务观察压缩进度与 `get_run_steps` 展示；真机 overflow 任务观察恢复行为。
