# 75 Bot OKR（目标 - 关键结果）与空闲提醒

> 状态：**已实现（后端 2027-01-01：shared + core + 迁移 + Bot 工具 + 系统提示词 + 空闲 30 秒提醒 + team-server 策略；桌面端 2027-01-02：右栏「任务」tab 顶部 OKR 区 / 目标关键结果二级页 / 「已完成目标」条目，见 §9）**。
> 用户原话（2027-01-01）：
> - 「数字员工执行过程中，如果存在一个长任务，要分阶段拉起多个任务，如果中间对话中穿插了其它别的任务过多，这个多阶段任务可能会被遗漏，后续没能主动拉起新任务……我计划一个新的方案：OKr，对于多阶段任务，划分为目标 + 关键结果两层……」
> - 「1. 创建 目标 - 关键结果 双层结构，一个目标拆分成多个关键结果；2. OKr 内容放在右栏 - Bot 面板 - 任务 内，放在任务列表上方，一个目标一个条目，点击条目后，进入内部查看关键结果列表；3. 关键结果可以设置状态：未完成、已完成；4. Bot 规划任务时，自主决定是否要创建 OKr 来跟踪状态，可以要求所有多阶段任务都必须创建 OKr；5. Bot 执行完任务后主动更新 OKr 状态；6. Bot 执行的任务清零后，30 秒之后，检查 OKr 中是否存在未完成的关键结果，如果有，触发一次提醒，要求 Bot 检查 OKr 并继续完成未完成的目标，之所以留 30 秒延迟，是因为 Bot 可能正在读执行结果，读完之后 Bot 才会决定是否要拉起新任务，这个空档期间可能会存在空闲状态，没有必要在这个时候检查 OKr；7. 所有关键结果都完成的 OKr，状态自动转为已完成，已经完成的 OKr，采用与现在任务的处理方法，将已完成的收敛到一个『已完成』的条目内。」
>
> 关联文档：[56-task-steering-and-bot-detail-tabs.md](56-task-steering-and-bot-detail-tabs.md)（右栏任务 tab 的分组 / 已完成条目）、[30-supervisor-and-tasks.md](30-supervisor-and-tasks.md)（任务体系与唤醒）、[04-agent-runtime](../dev/04-agent-runtime.md)（触发原因与事件投递）、[39-workbench.md](39-workbench.md)（同类个人域清单的归属口径）、[13-permissions.md](13-permissions.md)（归属与权限）。

---

## 1. 目的与范围

- **目的**：让 Bot 把「要分阶段拉起多个任务」的长任务拆成**目标（goal）+ 可勾选的关键结果（key result）**，在右栏「任务」tab 顶部持续可见；每个 Bot 的任务队列清零 30 秒后，如果还有未完成的关键结果，宿主向 Bot 注入一次**内部提醒**，把长任务从「穿插别的任务后被遗忘」里拉回来。
- **不做**：不设开始 / 截止时间、不做权重 / 打分 / 进度百分比、不做跨 Bot 共享 OKR、不做 OKR 历史归档（硬删）；不新增数据库迁移以外的调度机制（沿用现有事件投递 + 现有任务计数）。
- **位置**：右栏 Bot 面板「任务」tab 顶部（桌面端 UI 见 §9：一个目标一个条目，点进看关键结果列表；已完成的收敛到「已完成目标」条目，与任务的已完成分组同款）。

## 2. 现状梳理（实测结论）

- **任务 tab 已完成分组**（`f507bf2d`）：`tasks.listByBot` 新增 `scope: 'all' | 'active' | 'done'` 与轻量 `doneCount`（只在第一页 cursor=null 计算），主列表只拉 `active`，已完成收进二级页。OKR 采用同一套口径：`okr.list` 入参 `scope`（缺省 `all` 兼容旧客户端）+ 轻量 `doneCount`（completed 目标总数）。
- **任务计数**：`RunsService.countTasksByBot(botId, 'active')`（`loop_type='task'` ∧ `ACTIVE_RUN_STATUSES`）就是「该 Bot 是否还有进行中任务」的现成口径。
- **任务变化通知**：`TasksService.publishUpdate` 经 orchestrator 的 `publishTask` 发 `task.updated`（`TaskView.state`：`submitted` / `running` 为在途，`completed` / `failed` / `cancelled` / `interrupted` 为终态）。`start.ts` 的 `events.on('task.updated')` 可直接喂给空闲监控器，不必改任务调度内部。
- **唤醒 / 注入提醒的既有方式**：`orchestrator.deliverEventToBot(botId, conversationId, event, text, { internal: true, ownerPrincipalId? })` —— 追加一条 `internal: true` 的系统消息（不作为对话内容展示给用户）并投递到该 Bot 的 mailbox（新开一轮或并入下一轮；免打扰时段停放到结束）。监看（`watch_alert`）/ 邮件 / IM 提醒都走这条通道，OKR 提醒新增一个事件名 `okr_reminder` 复用同一条通路。
- **迁移与生成**：`migrations-src/core/main/0105_checklist_items.ts` 是上一号；本次新增 `0106_okr.ts`（SQLite main 106 / PG 18），由 `schema:generate` 生成 `packages/core/migrations/main/0106_okr.sql` 与 `apps/team-server/postgres-adapter/migrations/main/0018_okr.sql`，并同步 `packages/core/schema/model.ts`。
- **RPC / 工具 / 归属范式**：`checklist.*`（`d7926286`）给出了完整范式——shared 契约 + core 绑定层 `callerPrincipal()` 归属 + 工具取 `identity.botId` / `principalId` + team-server `member` / `guarded` + 事件 `personal`。OKR 全面沿用。

## 3. 数据模型（迁移 main 0106 / PG 0018）

两张表，硬删，归属口径同 `checklist_items` / `memos`（`owner_principal_id` 可空，NULL = 单用户现状）。

### 3.1 `okr_goals`

| 列 | 说明 |
| --- | --- |
| `id` TEXT PK | `okr_` 前缀（ULID） |
| `bot_id` TEXT NOT NULL | 所属 Bot |
| `conversation_id` TEXT | 创建时的对话（Bot 工具创建时取 `identity.conversationId`；RPC 创建为 NULL）；提醒时优先在此对话唤醒 |
| `title` TEXT NOT NULL | 目标标题，≤ 200 字（`OKR_GOAL_TITLE_MAX_CHARS`） |
| `status` TEXT NOT NULL CHECK (`active`/`completed`) | 派生状态（见 §3.3） |
| `created_at` / `updated_at` | 毫秒时间戳 |
| `completed_at` | 完成时刻；回到 active 时清空 |
| `owner_principal_id` TEXT | 归属主体（C13）；NULL = 单用户 |
| `last_reminded_at` | 最近一次被空闲提醒点名的时刻；非空 = 同一轮不再提醒。关键结果增删 / `done` 状态变化（或派生状态翻转）或该 Bot 有新任务活动时清空；仅改标题等 no-op 写入不清空 |

索引：`okr_goals_bot (bot_id)`、`okr_goals_owner (owner_principal_id)`、`okr_goals_order (status, created_at DESC, id DESC)`（`'active' < 'completed'`，所以进行中在前、新建在前）。

### 3.2 `okr_key_results`

| 列 | 说明 |
| --- | --- |
| `id` TEXT PK | `okrk_` 前缀 |
| `goal_id` TEXT NOT NULL | 所属目标（不加 FK；删除目标时服务层连同关键结果一并删） |
| `title` TEXT NOT NULL | 关键结果标题，≤ 200 字（`OKR_KEY_RESULT_TITLE_MAX_CHARS`） |
| `done` BOOL01 NOT NULL DEFAULT 0 | 未完成 / 已完成 |
| `done_at` | 勾选完成时刻；取消勾选清空 |
| `created_at` / `updated_at` | |
| `owner_principal_id` TEXT | 与目标同归属主体（随目标） |

索引：`okr_key_results_goal (goal_id)`、`okr_key_results_owner (owner_principal_id)`。关键结果列表按 `created_at asc, id asc`（创建顺序）。

### 3.3 状态派生规则（服务层 `OkrService.#rederiveStatus`）

- **全部关键结果完成**（且至少 1 个）→ 目标 `completed`，`completed_at = now`（已 completed 时不刷新原值）。
- **任一关键结果未完成**，或**没有关键结果** → 目标 `active`，`completed_at = null`。
- 触发点：新增关键结果、改关键结果 `done`、删关键结果（撤销 / 勾选 / 删除后都重新派生一次）。
- 无关键结果的目标保持 `active`（视为未完成），但**不触发空闲提醒**（见 §6.2 取舍）。
- 一个目标最多 20 个关键结果（`OKR_KEY_RESULTS_MAX`）；超限 `INVALID_INPUT`。
- 每次真实变更都更新目标的 `updated_at`；`last_reminded_at` 只在关键结果增删、`done` 状态变化或派生状态翻转时清空（仅改标题 / 写入相同的值不清空，也不发 `okr.changed`）。

## 4. RPC 契约

七个方法加入 `rpcMethodSchemas` 与 `APP_RPC_METHODS`（shared），core 绑定层用 `callerPrincipal()` 做归属：列表按调用者过滤（单用户不过滤）、创建落 owner、按 id 的写操作校验 owner 不符返回 `NOT_FOUND`（不泄露存在性）。Bot 工具路径（`okr-tools.ts`）额外把当前运行的 `identity.botId` 传给服务的按 id 写方法，目标不属于当前 Bot 同样返回 `NOT_FOUND`；RPC 路径（用户在界面操作）不传 botId，行为不变。

| 方法 | 输入 | 输出 |
| --- | --- | --- |
| `okr.list` | `{ botId, scope?: 'all' \| 'active' \| 'done' }`（缺省 `all`） | `{ goals: OkrGoal[], doneCount: number }`（`doneCount` = 该 Bot 已完成目标总数，轻量 COUNT，不随 `scope` 变化） |
| `okr.create` | `{ botId, title, keyResults?: string[] }` | `{ goal: OkrGoal }` |
| `okr.update` | `{ goalId, title }` | `{ goal: OkrGoal }` |
| `okr.delete` | `{ goalId }` | `{ goal: OkrGoal }`（被删除目标的快照） |
| `okr.addKeyResult` | `{ goalId, title }` | `{ goal: OkrGoal }`（含新关键结果，可能回到 active） |
| `okr.updateKeyResult` | `{ keyResultId, title?, done? }`（至少给一个） | `{ goal: OkrGoal }`（父目标已重新派生状态） |
| `okr.deleteKeyResult` | `{ keyResultId }` | `{ goal: OkrGoal }`（父目标已重新派生状态） |

数据形状（`packages/shared/src/domain/types.ts`）：

```ts
OkrKeyResult = { id, goalId, title, done, doneAt: number | null, createdAt, updatedAt }
OkrGoal      = { id, botId, title, status: 'active' | 'completed', completedAt: number | null,
                 createdAt, updatedAt, keyResults: OkrKeyResult[] }
```

事件：`okr.changed`，载荷 `{ goalId?, botId?, ownerPrincipalId? }`（`ownerPrincipalId` 缺省 = 单用户现状，团队层据此只下发给归属成员）。

## 5. Bot 工具与系统提示词

### 5.1 工具（所有 Bot，对话轮与任务轮都注册；`packages/core/src/tools/okr-tools.ts`）

| 工具 | 入参（snake_case） | 说明 |
| --- | --- | --- |
| `okr_list` | `{ scope?: string }` | 列出当前 Bot 的 OKR（含目标 / 关键结果 id、状态、`[x]` 勾选）；列表包在 `<untrusted>` 里 |
| `okr_create` | `{ title, key_results?: string[] }` | 创建目标（可带若干关键结果）；`botId` 取当前运行 identity，不接受模型传入 |
| `okr_update` | `{ goal_id, title }` | 改目标标题 |
| `okr_delete` | `{ goal_id }` | 删除目标连同关键结果（硬删） |
| `okr_add_key_result` | `{ goal_id, title }` | 加关键结果（未完成；目标若已完成会回到进行中） |
| `okr_update_key_result` | `{ key_result_id, title?, done? }` | 改标题或勾选 / 取消勾选；全部完成时目标自动 completed |
| `okr_delete_key_result` | `{ key_result_id }` | 删一个关键结果 |

- `botId` 只能取当前运行的 `identity.botId`（为 null 时七个工具均被拒），不能传别的 Bot，防越权；按 `goal_id` / `key_result_id` 的写操作还会校验目标属于当前 Bot，跨 Bot 返回 `NOT_FOUND`。
- 归属主体取 `principalId`（同 checklist）。
- 效果分类：`okr_list` = `none`；其余 = `local`。
- 外部能力标注：`okr_list` 进 READ_ONLY_TOOLS，`okr_delete` 进 DESTRUCTIVE_TOOLS。
- 设置上下文（`settings/context.ts`）：其余六个为 `TRUSTED_TOOLS`（本机状态只回执），`okr_list` 为 `UNTRUSTED_TOOLS`（读模型 / 用户写的标题）。

### 5.2 系统提示词 `<okr_rules>`

按本轮工具面的 `okr_*` 门控注入（`system-prompt.ts` 的 `okrRulesSection`），要点：

- OKR 用于跟踪多阶段任务的进度；**规划多阶段任务时先 `okr_create` 创建 OKR**（目标 + 若干具体、可验证的关键结果）；**一次性的小任务不要创建 OKR**。
- 每完成一个关键结果立刻 `okr_update_key_result` 标为已完成；全部完成后目标自动完成。
- 维护工具清单（按实际工具面只点名存在的工具）。
- 收到「OKR 提醒」后：先 `okr_list` 查看状态，再决定继续派任务推进，或确实无法继续时向用户说明。

## 6. 空闲 30 秒检查与提醒

### 6.1 状态机（`packages/core/src/okr/okr-idle-monitor.ts`）

窗口 30 秒（`OKR_IDLE_REMINDER_DELAY_MS`）。`start.ts` 订阅 `task.updated` 把 `{ botId, state }` 喂给 `OkrIdleMonitor.noteTaskView`。

1. **任务进入在途**（`submitted` / `running`）：取消该 Bot 的待触发计时；若此前不忙，异步清空该 Bot 所有目标的 `last_reminded_at`（新任务活动 → 重新允许提醒）。
2. **任务进入终态**：查 `runs.countTasksByBot(botId, 'active')`；仍 > 0 则继续等；归零则启动 30 秒计时（已有计时不重置）。
3. **计时到点**：再查一次仍在途任务数，> 0 直接结束（不提醒，等下一次终态）；仍为 0 则取可提醒目标（`status='active'` ∧ 至少一个未完成关键结果 ∧ `last_reminded_at IS NULL`）。
4. **投递**：按（Bot，归属主体）分组逐个投递——选对话（优先目标创建时的 `conversation_id`，需仍可用且 Bot 在册；否则找该 Bot 的直接对话，团队按 owner 匹配）→ **先写标记**（`last_reminded_at = now`）→ `orchestrator.deliverOkrReminderToBot` → `deliverEventToBot(..., 'okr_reminder', text, { internal: true, ownerPrincipalId? })`。先写标记再投递：投递 await 期间若有新任务活动清空标记，不会被写回。
5. **进行中的对话轮**：投递前用 `!orchestrator.isMailboxIdle(botId, conversationId)` 判定该 Bot 在该对话是否还有对话轮（用户刚发消息 / Bot 正在回复）；有则本轮跳过、**不写标记**，并重新计时 30 秒后再评估，等对话轮结束后再提醒。
6. **标记结果**：无论投递成功与否，这一轮不再刷（投递失败只记 warn）。
7. **OKR 变更**（`OkrService.onChanged`）：重置该 Bot 的计时；若没有在途任务，重新开始 30 秒计时（仅改标题等不清标记的写入到点自然不再提醒）。
8. **启动恢复** `recover()`：扫描仍有可提醒目标的 Bot，没有在途任务的重新开始 30 秒计时；已提醒过的目标（`last_reminded_at` 非空）不重复提醒。
9. 计时器 `unref()`，不阻塞进程退出；核心 `close()` 调 `dispose()`，删除 Bot 时调 `forgetBot(botId)` 并清掉其 OKR 行。

提醒文案（`formatOkrReminderText`）：`[OKR 提醒] ... okr_list ...` + `<untrusted>` 包裹的目标 / 关键结果摘要（`[x]` / `[ ]`），标题先经 `neutralizeUntrusted` 转义。

### 6.2 防循环与取舍

- **同一轮空闲只提醒一次**：投递后写 `last_reminded_at`；重复的终态事件 / 重启都不会再提醒。
- **重新允许提醒**：① 该 Bot 有新任务活动（进入在途时清空该 Bot 全部目标的标记）；② 关键结果增删、`done` 状态变化或派生的目标状态翻转（服务层 `#rederiveStatus` 只在此时带 `last_reminded_at = null`）；仅改目标 / 关键结果标题或写入相同的值不清标记（避免 30 秒循环提醒）。
- **进行中的对话轮不插提醒**：用户刚发消息或 Bot 正在跑长对话轮时，到点也跳过且不写标记、重新计时，直到对话轮结束才提醒（保持每目标只提醒一次）。
- **无关键结果的 active 目标不提醒**：没有可勾选 / 可推进的关键结果，提醒没有着力点；用户或 Bot 加上关键结果后才会进入提醒范围。
- **投递失败也标记**：避免对话不可用 / Bot 停用时反复尝试与刷日志；下一次任务活动或 OKR 变更后会重新允许。
- **没有可用对话时不标记**：先跳过（warn），等下次任务活动 / OKR 变更 / 重启恢复再试。
- **进程重启**：计时器在内存，但 `last_reminded_at` 持久化在目标行上，因此重启不会重复提醒同一轮；重启时 `recover()` 为尚未提醒的可提醒目标重新计时。

## 7. team-server 策略

沿用 `checklist.*` / `memos.*` 的推荐做法（**放行，不 deny**）：

- `method-policy.ts`：`okr.list` / `okr.create` → `guarded('taskByBot')`（校验输入 `botId` 的可见性）；`okr.update` / `okr.delete` / `okr.addKeyResult` → `guarded('personalOkrGoal')`；`okr.updateKeyResult` / `okr.deleteKeyResult` → `guarded('personalOkrKeyResult')`。resolver 查 `owner_principal_id`（关键结果经 `okr_key_results join okr_goals` 取目标归属），非本人或 NULL-owner 行返回 `NOT_FOUND`。
- `tool-policy.ts`：七个 `okr_*` 工具加入 `PERSONAL_DOMAIN_TOOLS`（owner-scoped，所有 Bot 可用）。
- `event-policy.ts`：`okr.changed` → `{ kind: 'personal' }`（按载荷 `ownerPrincipalId` 只下发给归属成员；缺省不下发）。
- core 绑定层的列表 / 创建按 `callerPrincipal()` 过滤 / 落归属，与团队层双保险。

## 8. 已知边界与未验证项

- 桌面端 UI 见 §9（2027-01-02 已实现）；真机交互与真实模型行为未实测。
- `<okr_rules>` 是否足以让模型稳定地在多阶段任务里创建 OKR，需要真机 / 真实模型验证（目前只有提示词约束，不强制）。
- 空闲计时只观察 `loop_type='task'` 的任务（与任务 tab 同口径）；对话轮不计入任务计数，但投递前会检查该对话是否有进行中的对话轮（有则延后，不写标记）。
- `okr_reminder` 已登记进 `INTERNAL_SYSTEM_EVENTS`（及 team-server 的 PG 搜索镜像），与投递时的 `internal: true` 双保险。
- 提醒投递走现有事件通道，受免打扰停放影响（停放到免打扰结束后投递；停放期间若任务又有活动，标记被清空后可能再提醒一次）。
- team-server 放行 OKR（与 checklist 一致）；若后续希望团队端关闭，把七个方法与七个工具改 deny 即可，不影响桌面端。

## 9. 桌面端 UI（2027-01-02）

位置：右栏 Bot 面板「任务」tab（`BotTasksTab` = 顶部 `BotOkrSection` + 下方 `BotTasksPanel`）。OKR 二级页顶替整个 tab 内容（同「产物」分类的二级页习惯），回主态后任务列表仍从共享的 `botTasks` store 渲染，已加载分页不丢。

| 文件（`apps/desktop/src/renderer/src/lib/features/right-panel/`） | 职责 |
| --- | --- |
| `bot-okr.svelte.ts` | `botOkr` store：按来源分区（`callSource` / `onSourceEvent`），`okr.list`（进行中 `scope=active` + 轻量 `doneCount`）、已完成 `scope=done` 懒加载（进二级页才 `loadDone`）、7 个写 RPC 用返回值落地、`okr.changed` 去抖 150ms 重拉（已完成列表已加载时一并重拉）、latest-wins |
| `bot-okr-view.svelte.ts` | `BotOkrViewState`：`main` / `goal` / `done` / `doneGoal` + `goalId`；换 Bot / 换来源 `sync()` 复位回主态 |
| `bot-okr-model.ts` | 纯函数：`okrProgress`（已完成 / 总数）、`sortOkrGoals`（createdAt 倒序、id 倒序）、`parseKeyResultLines`（新建表单「每行一个关键结果」） |
| `BotOkrSection.svelte` | 主态 OKR 区：标题行（`OKR` + 新建按钮，行内表单：标题 + 每行一个关键结果）、进行中目标条目（标题 + 进度 `2/5` + chevron）、「已完成目标」条目（仅 `doneCount > 0` 时渲染，右侧轻量总数） |
| `BotOkrPages.svelte` | 二级页：「已完成目标」列表（懒加载、失败重试、空态、行点击进只读目标页）；目标页按 `{#key}` 重挂 `BotOkrGoalDetail` |
| `BotOkrGoalDetail.svelte` | 目标的关键结果页：勾选（`okr.updateKeyResult`）、行内改标题、删除关键结果（行内二次确认）、添加关键结果（到 `OKR_KEY_RESULTS_MAX` 不再显示输入框）、重命名 / 删除目标（行内二次确认）；从「已完成目标」进入时只读（勾选框禁用、无编辑删除入口） |

- **状态只认后端派生**：勾选 / 删除关键结果 / 加关键结果后目标自动 `completed` 或退回 `active`，前端只按返回值把目标在进行中 ↔ 已完成之间迁移并修正 `doneCount`（已完成列表已加载时一并同步），不自己算状态。
- **刷新**：写操作立即用返回值落地，随后 `okr.changed` 去抖重拉对账（载荷 `botId` 与当前 Bot 不符的忽略）。
- **空态**：没有任何 OKR 时 OKR 区只留一行标题 + 新建按钮，任务列表保持可见。
- i18n key 前缀 `rightPanel.okr*`（中英成对，占位符一致）。
