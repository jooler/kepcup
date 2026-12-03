# 对话消息自动压缩实施计划（D151）

> 写于 2026-12-03。状态：**已实施（P0–P4 完成，2026-12-03）**。P4 的设置卡未做 GUI 手测，设置目录 / 适配器 / 卡片 / RPC 由自动化测试与类型检查覆盖。
>
> 关联文档：
> - 设计：[docs/design/02-execution.md](../docs/design/02-execution.md)（D151 节）
> - 运行时细则：[docs/dev/04-agent-runtime.md](../docs/dev/04-agent-runtime.md)
> - 数据模型：[docs/dev/03-data-model.md](../docs/dev/03-data-model.md)、常量：[docs/dev/01-conventions.md](../docs/dev/01-conventions.md)
> - 相关既有设计：D75（对话轮 + 任务、私有时间线）、D93（任务 Loop Harness 压缩）、D145（Pi 内建 compaction 承接任务侧）、D150（上下文准入）

## 0 结论（先看这段）

**方案可行**，主线保留；审查补齐后按下列约束落地：

1. **「压缩消息 1..n + 最近消息」收敛为「单条滚动摘要」**：只有每次把「上一条摘要 + 新段」重新汇总成一条，§4 与 §5 才等价；多条摘要顺序拼进上下文会让前缀随压缩次数线性增长，缓存收益归零。
2. **阈值数据用供应商返回的 prompt tokens**，不要每轮本地 tokenize：`usageForRun(turnRunId, resolveWindow).contextTokens / contextWindow`（与 `tasks.usage` 同一口径）。**`turnRunId` 必须是该对话最近一次 turn run**——禁止用刚结算的 task/subagent/compaction runId；无 turn usage → 只按轮数触发。占比阈值默认 **0.5**（0.8 太晚；0.4 压缩过频，见 §4.1）。
3. **「缓存最大化」另有前置**：系统提示词每个 run 现算，`<my_state>` / `<relevant_memories>` / `<conversation_info>` 的当前时间（到秒）/ `<workdir>` 状态都在消息之前 → 现状下缓存命中止于它们之前。只做压缩拿到的是「完整上下文 + 反查」，不是高命中率。要让缓存真正生效，需把易变段移到尾部消息（P0.5，已确认纳入本期、排在 P1 之前，独立可回滚）。**易变块必须放在 `<conversation_context>` 之后、`tasks`/trigger 之前**——放在之前则对话段前缀每轮仍变，压缩的单调追加对缓存无效。

**已确认的 3 件事（2026-12-03 用户拍板）**：

- [x] 「尾部不再按 30 条 / 4000 token 截断」：接受，只留 `COMPACTION_SAFETY_RATIO`（0.9 窗口）安全硬顶；代价是每轮 prompt 变大，冷缓存按全价计费。
- [x] 压缩默认阈值：50 轮 / 窗口占比 **0.5**（先到先触发）。
- [x] 一并做「系统提示词易变段移出」：纳入本期，排在 P1 之前（P0.5，独立可回滚）。

**审查拍板（2026-12-03，开发前写死）**：

- [x] P0.5 易变块位置：`<conversation_context>` **之后**、`tasks`/trigger **之前**；验收 = 对话前缀稳定（非整个 system 逐字节相同）。
- [x] 占比阈值只读最近 **turn** run 的 `usageForRun`；task settle 不得用 task runId。
- [x] `enabled=false` = 停触发 + 保 marker 全量尾部（**不**回落 30/4000）；回落窗口另用紧急 feature flag。
- [x] `keepRecentRounds` = 压缩 `end_seq` 保守度（尾部至少留 N 个闭环轮不压），**不**截装配尾。
- [x] 过渡期：`latestCompaction ?? conversations.summary`；`COMPACTION_MAX_ROUNDS_PER_JOB=50`。

## 1 现状事实（已核对代码，2026-12-03；审查勘误同日）

| 事实 | 位置 |
|---|---|
| 对话层 = `<summary>` + `<recent_messages>`，放在同一条用户消息的最前面；summary 与 recent 之间可插 `<micro_app_context>`（D112） | `packages/core/src/agent/context/conversation.ts` `buildConversationContext` |
| 尾巴上限 30 条 / 4000 token，从 120 行倒序取，超限整行丢弃 | `packages/shared/src/constants.ts` `RECENT_MESSAGES_MAX` / `RECENT_MESSAGES_TOKEN_BUDGET`；`dispatch/orchestrator.ts` `#contextMessages(…, 120)` |
| 滚动摘要：prompt/参数描述写 ≤800 字，zod `max(4000)`；触发按 `lastSeq - summaryUptoSeq`（**seq 差**，私有行也会抬高 `lastSeq`，与 `unsummarized()` 共享行数可能不一致）；轻量模型单次结构化调用，只摘共享行 | `packages/core/src/agent/loops/conversation-summary.ts`；`SUMMARY_TRIGGER_UNSUMMARIZED`；`MessagesService.unsummarized` / `setSummary` |
| 标记位现已存在：`conversations.summary_upto_seq`（+ `summary` 文本），多张会话表迁移里都有该列 | `migrations/main/0002_p01_direct_chat.sql` 起；`domain/messages.ts:1390` |
| 触发点：`#maybeEnqueueSummary`——setup 失败早退 + 结算主路径（含非 setup 失败；**crash catch 不 enqueue**）；**task settle 也会走**同一路径；`dedupeKey: conversation_summary:<conv>` | `dispatch/orchestrator.ts:6669` / `:6706` / `:7748` |
| job 去重只对 `pending` 生效 | `domain/jobs.ts` `enqueue`（partial unique index） |
| 上下文用量已有供应商口径：`contextTokens`（最近一次调用 `input+cacheRead+cacheWrite`）+ `contextWindow`（调用方按 provider/model 解析）；`usageForRun` **优先取 `loop_type='task'` 行** | `domain/usage.ts` `usageForRun`；解析先例 `rpc/bindings.ts` 的 `tasks.usage` |
| 反查能力已够：`search_messages`（FTS，**有 viewer 过滤**；默认 limit 20、硬顶 50）/ `get_messages_around`（按 id，无 seq 下界，`n≤20`）——可反查 marker 之前原文，**非字面全历史** | `tools/index.ts:673` / `:702` |
| 系统提示词易变段在消息之前（当前时间到秒） | `agent/context/system-prompt.ts` `currentTimeLine`（≈`:904`）与 `buildSystemPrompt` 段顺序（≈`:968` / `:1172` 起） |
| 任务侧压缩已由 pi 内建承接（对话轮不启用），与本方案不冲突 | `agent/context/compaction.ts`、`agent/pi-engine.ts`、design 43 / dev 04 |

**触发口径迁移（实现时注意）**：现状是 seq 差；D151 改为「用户轮」计数（见 design「阈值判定」）。私有行抬 seq 不再直接触发压缩。

## 2 阶段拆分

落地顺序：**P0 → P0.5 → P1 → P2 → P3 → P4**。P0 / P0.5 / P1 / P2 必做且顺序固定（P0.5 独立可回滚），P3 / P4 在其后独立排期。每个阶段单独可交付、可回滚。

### P0 数据模型与迁移（不改行为）

- [x] `packages/shared/src/domain/types.ts`：`loopTypeSchema` / `jobTypeSchema` 加 `'conversation_compaction'`；新增压缩记录 schema（`conversationCompactionSchema`）。
- [x] 新迁移 `packages/core/migrations/main/00xx_conversation_compactions.sql`（编号按当前最大值顺延）：
  - `conversation_compactions(id, conversation_id, seq, summary, start_seq, end_seq, start_message_id, end_message_id, rounds, token_estimate, provider, model, run_id, status, created_at)`
  - `unique(conversation_id, seq)`、`index(conversation_id, seq desc)`
  - `status` 只落 `ok` / `partial`（失败**不落库**、不推进 marker；与 design 失败表一致——不写 `failed` 行）
  - 不新增标记位列（复用 `conversations.summary_upto_seq`）。
- [x] `packages/core/src/domain/messages.ts`：`latestCompaction(conversationId)` / `listCompactions(conversationId, limit?)` / `countRoundsSince(conversationId, afterSeq)` / `setCompaction({conversationId, seq, summary, startSeq, endSeq, ids, model, provider, runId, status})`。
  - `setCompaction` 必须是**一个事务**：`insert conversation_compactions` + `update conversations set summary=?, summary_upto_seq=?`；且校验 `end_seq > 当前 summary_upto_seq`（否则返回 false，不写）。
  - 读摘要源：`latestCompaction(conversationId)?.summary ?? conversations.summary`（过渡期无 compaction 行时沿用镜像）。
- [x] 验收：
  - 新迁移测试（仿 `packages/core/test/unit/card-conversations-migration.test.ts`）：空库迁移 → 插入 → 读回；`summary_upto_seq` 与镜像 `summary` 同事务一致。
  - `setCompaction` 并发/幂等用例：`end_seq <= marker` 时不写；重复调用第二条 `seq` 校验。
  - 命令：`node scripts/run-tests.mjs run packages/core/test/unit/<新测试>.test.ts`；`pnpm --filter @kepcup/core typecheck`；`pnpm --filter @kepcup/shared typecheck`。
- [x] 回滚：删表 + 撤 enum 值；因为行为未改，回滚无副作用。

### P0.5 系统提示词易变段下沉（本期一并做，排在 P1 之前；独立可回滚）

- [x] 不做则缓存命中止于易变段之前、对话段永不命中，压缩拿不到缓存收益。
- [x] **目标（写死）**：无压缩、仅时间 / 记忆 / workdir 变化时，`system + <conversation_context>` **对话前缀**稳定可命中；**不是**整个 system「相邻两轮逐字节相同」（skills / access / workspace / schedules / watches 等慢变段本期不搬，偶发打断可接受）。
- [x] **位置（写死，禁止「之前」）**：把 `<my_state>` / `<relevant_memories>` / `<conversation_info>` 的「当前时间」/ `<workdir>` 的 git 状态移出 system，放进同一条用户消息里一个固定顺序的块，标签名稳定；插入点 = **`<conversation_context>` 之后、`<tasks>` / trigger 之前**。`buildSystemPrompt` 的段序与预算逻辑保持其余部分不变。
- [x] **本期不搬（列明）**：`skills` / `access` / `workspace` / `schedules` / `watches` / `wiki_topics` / `capabilities` 等仍留 system；工具描述与各段文案不动（变更会额外破坏一次缓存）。
- [x] **`micro_app_context`**：现状夹在 summary 与 recent 之间，微应用一更新就打断 recent 前缀。P0.5 一并移到 `conversation_context` 之后（与易变块同区或紧邻），否则接受其打断 recent 缓存。
- [x] 影响面：所有 `buildSystemPrompt` 调用方与快照测试（`system-prompt-*.test.ts` 一批）、ACP 版 `buildAgentSessionPrompt`（若同源）。ACP 路径本期不启用下沉（其 run 段已带易变段，且会话在 Agent 进程内单调追加），保持旧拼法。
- [x] 验收：无压缩、仅易变输入变化时，`system + <conversation_context>` 前缀两次构建相等；变化只出现在 conversation 之后的易变块；现有 system prompt 快照测试按新位置更新（直接调用 `buildSystemPrompt` 的既有快照保持旧拼法，orchestrator 新布局由 `system-prompt-prefix-stability` 单测与 `prompt-cache` 集成测试覆盖）。
- [x] 回滚：顶层设置 `promptCacheStability`（默认 `true`；内部回滚开关，本阶段不登记设置目录、无 UI），关闭即回到现拼法（P0.5 与 P1/P2 解耦，可单独撤回）。与 `general.conversation-compaction.enabled` **分离**——前者管易变段位置，后者管是否触发压缩。

### P1 压缩 loop 与触发（写入但装配未切换）

- [x] `packages/core/src/agent/loops/conversation-compaction.ts`（由 `conversation-summary.ts` 改造，保留确定性 fallback）：
  - 输入：上一条摘要（`latestCompaction?.summary ?? conversations.summary`）+ `(marker, end_seq]` 共享消息（复用上下文渲染口径压行，`renderForSummary` 沿用并补 `status='partial'` 场景）。
  - **区间过大**：只压「最近 `COMPACTION_MAX_ROUNDS_PER_JOB`（=50）轮之前」；更早段落用确定性摘录（逐轮一行）兜底，不追问模型；该次 `status='partial'`。
  - 输出：`{ summary }`，结构化 schema，`≤ COMPACTION_SUMMARY_MAX_CHARS`；提示词含「必须保留 / 可丢弃」清单与来源标记要求；schema/文案与硬上限对齐（告别现状 800 vs zod 4000 不一致）。
  - 落库：`setCompaction(...)`（仅 `ok` / `partial`）；失败不落库、不推进（run `failed`）。
  - 用量记 `loop_type='conversation_compaction'`。
- [x] `packages/core/src/agent/context/compaction-rules.ts`（纯函数，便于单测）：
  - `isRoundClosed(...)` / `computeCompactEnd(snapshot, messages, marker, now, keepRecentRounds)`：闭环判定 + 放弃规则（`COMPACTION_ABANDONED_ROUND_MS`）+ **`keepRecentRounds` 保守度**（`end_seq` 至少留给尾部 N 个闭环轮不压；默认 0 = 尽量压；**不**影响装配尾部截断）。
  - `shouldCompact({ roundsSinceMarker, contextTokens, contextWindow })`：轮数或占比任一达标。
- [x] **占比阈值 runId（写死）**：
  ```text
  turnRunId = runs.listByBotInConversation(conv, bot, ['turn'], 1)[0]?.id
  usage = turnRunId ? usageForRun(turnRunId, resolveWindow) : null
  // 无 turn usage 或 contextWindow 未知 → 只按轮数；禁止传入 task/subagent/compaction runId
  ```
  - `#maybeEnqueueCompaction` 在 turn **与** task settle 都会被调用时，仍必须解析最近 turn——不得用「刚结算的 runId」。
- [x] `packages/core/src/dispatch/orchestrator.ts`：`#maybeEnqueueSummary` → `#maybeEnqueueCompaction`（阈值 + 单飞）。
  - **单飞范围（写死）**：只挡「本对话已有 pending/running 压缩 job/run」的重复 enqueue；**不**阻塞新 turn。压缩中 turn 可读旧摘要；靠 `end_seq > marker` 事务幂等。
  - 旧 `conversation_summary` enqueue 下线。
- [x] `packages/core/src/dispatch/jobs-runner.ts`：新 job 类型分发 + 优先级映射（priority 2，同摘要）。
- [x] 常量：`COMPACTION_ROUNDS_THRESHOLD=50`、`COMPACTION_CONTEXT_RATIO=0.5`、`COMPACTION_SUMMARY_MAX_CHARS=1600`、`COMPACTION_ABANDONED_ROUND_MS=24h`、`COMPACTION_SUMMARY_TIMEOUT_MS=60_000`、`COMPACTION_MAX_ROUNDS_PER_JOB=50`、`COMPACTION_SAFETY_RATIO=0.9`（`packages/shared/src/constants.ts` + dev/01 表）。
- [x] 验收（定向）：
  - `compaction-rules` 单测：闭环 / 未闭环（进行中 run、提问卡待答、无终态 run）、放弃阈值、轮数计数（代发 / 委派 / 工作台 / 组件 / 分身消息都算用户消息）、`keepRecentRounds` 影响 `end_seq`。
  - 阈值：task settle 达标时仍读 last turn；无 turn usage 时不按占比触发。
  - loop 单测：失败不推进 marker、不落 `failed` 行；`end_seq <= marker` 直接正常结束；摘要超长截断标 `partial`；超 `COMPACTION_MAX_ROUNDS_PER_JOB` 走确定性摘录。
  - 集成：结算后达标 → job 入队（仿摘要既有测试）；重复结算不产生两个 pending job；压缩进行中仍可开新 turn。
  - 命令：`node scripts/run-tests.mjs run packages/core/test/unit/<新测试>.test.ts` + `pnpm --filter @kepcup/core typecheck`。
- [x] 回滚：停用 job 类型（保留表与数据），装配仍读 `summary`/`summary_upto_seq`（现状等价）。

### P2 上下文装配切换

- [x] `packages/core/src/agent/context/conversation.ts` `buildConversationContext`：
  - 摘要源：`latestCompaction?.summary ?? conversations.summary`；`<summary>` 内加**稳定**元信息行（「本次新增覆盖 `msg_a..msg_b`」+ 反查提示；`start` / `end` 是本次新增区间，摘要覆盖 `[1, end]`），不加计数 / 时间；legacy 回滚分支不加元信息行（逐字节旧 `<summary>`）。
  - 尾部：按 `seq > marker` 全量渲染（不再 30 条 / 4000 token），保留「安全硬顶」`COMPACTION_SAFETY_RATIO`（0.9 窗口）兜底裁剪：先丢过程性 `task_event` 正文 → 再丢最老整轮。
  - **安全硬顶口径（写死）**：装配期用本地 `estimateTokens`，与阈值判定的供应商 `contextTokens` **分离**；阈值绝不本地 tokenize，硬顶不读 usage_ledger。
- [x] `packages/core/src/dispatch/orchestrator.ts`：`#contextMessages(…, 120)` 的 120 行硬顶改为「marker 之后全部」（分页读取，避免一次拉全量长会话；建议 500 行/页循环到 marker）。
- [x] **过渡期装配（写死）**：
  - `summary_upto_seq = 0` 且无压缩记录、无 summary → 无摘要 + 全量尾部；为避免一次性拉爆，**仅此情况**在第一次压缩落库前仍按现状 30/4000 窗口渲染（不是只首轮），第一次压缩落库后切换为全量。
  - marker 已有（`summary_upto_seq > 0`）但尚无 `conversation_compactions` 行 → 沿用 `conversations.summary` 镜像 + marker 后全量尾 + safety；**不必**等第一次压缩才切换。
- [x] 验收：
  - `context-assembly` / `context-admission` 既有用例全绿（新口径下更新期望）。
  - 新增：尾部超过 30 条仍全量渲染；安全硬顶裁剪顺序正确；摘要元信息行逐字节稳定（两次构建相等）；无 compaction 行但有 summary 镜像时装配正确。
  - 命令：`node scripts/run-tests.mjs run packages/core/test/unit/context-assembly.test.ts packages/core/test/unit/context-admission.test.ts`。
- [x] **回滚矩阵（写死，与 design 对齐）**：
  | 开关 | 行为 |
  |---|---|
  | `general.conversation-compaction.enabled=false` | **停触发**；已有 marker / summary **继续生效**（全量尾部 + safety），**不**回落 30/4000（避免前缀突变） |
  | 紧急 feature flag（如 `general.conversation-compaction.legacyWindow=true`，或独立回滚开关） | 装配回落到 30 条 / 4000 token；保留该分支代码到 P4 稳定后 |
  | `general.prompt-cache-stability=false` | 仅撤回 P0.5 易变段下沉，与压缩开关无关 |

### P3 反查与提示词

- [x] 系统提示词加一条**稳定**规则（对话轮与任务**同源**注入，文案按 loop 微调可见性即可）：上下文被压缩过时，回答历史细节前先 `search_messages` / `get_messages_around` 取原文，不凭摘要编造；优先用摘要里的 msg id 走 `get_messages_around`。
- [x] 规则文案写清能力边界：反查有 viewer 过滤与 limit（search 默认 20 / 硬顶 50；around `n≤20`），不是字面全历史。
- [x] 评估是否需要 `list_conversation_compactions`（seq / 区间 / 摘要首行）：**新增工具会改 tools 段、破坏一次缓存**，先不做，等 P4 数据说明有需要再加。
- [x] 验收：提示词快照测试；工具面无变化（断言工具表未变）。

### P4 设置项与遥测

- [x] 设置目录条目 `general.conversation-compaction`（四层：`items.ts` → core 适配器 → `cards/index.ts` + `SettingCardEmbed.svelte` → 设置页锚点 `general-conversation-compaction`）：
  - 字段：`enabled`（停触发，保 marker）、`maxRounds`、`contextRatio`、`keepRecentRounds`（压缩保守度，见 P1；默认 0）。
  - 走 `store.kind='settings'` + `card:'field-editor'`（AGENTS.md 优先项；顶层标量走 generic 适配器，无需自定义适配器与新增卡片分支）。
  - 紧急回落窗口开关与 `enabled` 分离（见 P2 回滚矩阵）；可同条目下另字段或独立 flag，命名勿叫 `enabled`。
- [x] 遥测（只读汇总，不新建表）：基于 `usage_ledger` 的 `loop_type='conversation_compaction'` 与既有 `usageForRun().cacheHitRate`，在诊断里输出：每次压缩的输入/输出 token、压缩前后 `contextTokens`、最近 7 天命中率曲线（实现为 `usage.compaction` RPC + 用量页只读卡片）。
- [x] 验收：`settings-adapters-coverage.test.ts` 通过；`pnpm --filter @kepcup/core typecheck`。设置卡 GUI 手测未执行（本轮无桌面交互测试，设置目录 / 适配器 / 卡片 / RPC 由自动化测试覆盖）。
- [ ] 指标（上线判断）：连续会话的 `cacheHitRate` 明显上升；`contextTokens` 呈锯齿（压缩后回落）而非线性到顶；单轮成本不超过现状 3 倍（冷缓存场景单列观察）。——上线后观察，不属于开发任务。

## 3 测试与验证清单（按阶段跑，不要提前全量）

- 单测：`node scripts/run-tests.mjs run packages/core/test/unit/<file>`
- 类型：`pnpm --filter @kepcup/shared typecheck`、`pnpm --filter @kepcup/core typecheck`
- 全量只在阶段收口跑一次：`pnpm test`
- 需要新增的测试文件（建议名）：
  - `packages/core/test/unit/conversation-compaction-migration.test.ts`
  - `packages/core/test/unit/compaction-rules.test.ts`
  - `packages/core/test/unit/conversation-compaction-loop.test.ts`
  - `packages/core/test/unit/conversation-context-compaction.test.ts`（装配口径 + 安全硬顶 + 稳定性）

## 4 风险与回滚

### 4.1 成本模型变化（最重要）

| 场景 | 现状 | 切换后 |
|---|---|---|
| 相邻两轮（缓存热） | 上下文段 ≈ 6k，基本不命中 | 命中长前缀，新增几行按新 token 计 |
| 一次压缩 | — | 从 `<summary>` 起重算一遍 |
| 冷缓存（间隔 > TTL、换模型） | 6k 全价 | 最大可达窗口占比（默认 50%）全价 |
| P2 后首轮 / 摘要滞后会话 | — | 仍可能贴 0.9 安全硬顶（过渡成本，单列观察） |

→ 默认占比阈值取 0.5 窗口（0.8 太晚：从 80% 压到 40% 那段全在冷缓存里按全价算；0.4 压缩过频），并保留 `COMPACTION_SAFETY_RATIO` 兜底；设置项允许用户调回更激进的留存。

### 4.2 其他风险与回滚

- **摘要漂移**：必须保留项清单 + id 区间 + 原文可反查；`status='partial'` 可见；抽样对比在 P4。
- **摘要洗白外部内容**：提示词要求保留来源标记（用户转述 / 网页 / 其他 Bot）。
- **私有时间线**：只摘共享行，私有 `task_event` 被压掉后靠任务登记（`list_tasks` / `get_run`）与反思记忆；若日后要压私有条目，摘要必须按 (bot, conversation) 分维度，缓存也随之分线。
- **长会话首次压缩过大**：只压「最近 `COMPACTION_MAX_ROUNDS_PER_JOB`（50）轮之前」，更早段落用确定性摘录（逐轮一行）兜底。
- **回滚**：P0 删表即可；P1 停 job 类型；P2 用紧急 feature flag 回退到窗口分支（`enabled=false` **不**回退窗口，见 P2 回滚矩阵）。任何阶段都不改动 `messages` 数据，故回滚无数据损失。

## 5 范围边界（本次不做）

- 不做 UI 上的「已压缩」提示与折叠查看（P4 后在设置 / 诊断里可见即可）。
- 不做历史会话的批量回填压缩（老会话按过渡期装配，等自然触发）。
- 不动任务侧压缩（D93 / D145 pi 内建）。
- 不新增反查工具（`list_conversation_compactions`）直到有数据支持。
- 不把私有任务条目纳入摘要（与 design 30 §2.4 一致）。
- 不改 `<tasks>` / 触发段顺序（缓存友好）。
- 不搬 skills / access / workspace 等慢变 system 段（P0.5 列明残留）。

## 6 已确认（2026-12-03 用户拍板 + 审查补齐）

- [x] §0 的三条：尾部不截断、占比阈值 0.5、P0.5 纳入本期并排在 P1 之前。
- [x] 阈值默认值：0.5（可经设置项 `general.conversation-compaction.contextRatio` 调整，范围 0.3–0.9）。
- [x] P0.5 与 P1/P2 同批推进，顺序在 P1 之前。
- [x] 审查 Top 5：易变块在 conversation 之后；占比只读 turn run；`enabled=false` 保 marker；`keepRecentRounds` 为压缩保守度；过渡期 summary 镜像 + `COMPACTION_MAX_ROUNDS_PER_JOB=50`。
