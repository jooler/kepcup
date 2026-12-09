# D153 Bot 独立个体与后台事务：执行方案

> 设计依据：[03-bot](../docs/design/03-bot.md)、[02-execution](../docs/design/02-execution.md)（D75 对话轮 / 任务）、[30-supervisor-and-tasks](../docs/design/30-supervisor-and-tasks.md)、[51-plugin-system §15.8](../docs/design/51-plugin-system.md)、[38-conversational-settings](../docs/design/38-conversational-settings.md)、[04-agent-runtime](../docs/dev/04-agent-runtime.md)。设计与本文冲突时以本文 §3 的 D153 决策为准；其余细节仍以设计文档为准。
> 状态：**P0–P3、P5、P6 已实施；P4（后台定时 / 触发器）延后**（2026-12-08）。决策号 **D153**（D152 已被 SSH 运维占用）。设计文档 [66-bot-background-transactions](../docs/design/66-bot-background-transactions.md) 已建立，README 索引与决策表已同步登记。
> 本文只规定**怎么做、改哪里、怎么验收**，不重复设计文档的背景论证。

## 0. 给执行代理的规则（必读）

1. 开始前读：[AGENTS.md](../AGENTS.md)、[docs/dev/01-conventions.md](../docs/dev/01-conventions.md)、[docs/dev/02-architecture.md](../docs/dev/02-architecture.md)、[docs/dev/04-agent-runtime.md](../docs/dev/04-agent-runtime.md)、[docs/dev/05-testing.md](../docs/dev/05-testing.md)、设计 30 全文与 51 §15.8。
2. **一次性完成 P0–P3；P4 可独立延后**。遇到本文未写明的决策点，按「长期收益最大化 + 不破坏既有语义」自行选择，并在 §8 实施记录写明选择与理由。
3. 主智能体只做调度；每波派 1–2 个开发子代理，完成后派独立审查子代理（只给范围、改动文件与验收口径），审查者直接修正发现的问题，主代理提交前跑该波定向测试。
4. 测试：迭代中只跑定向（`node scripts/run-tests.mjs run <文件或目录>`，可加 `-t "用例名"`；单包 `pnpm --filter @kepcup/<包> test`）。全量 `pnpm test` 只在收口跑**一次**。改 shared 契约先 `pnpm --filter @kepcup/shared build`；类型检查按包 `pnpm --filter @kepcup/<包> typecheck`。
5. 涉及数据库：严格按 [docs/dev/08-schema.md](../docs/dev/08-schema.md) 的「最小改表流程」——先改 `packages/core/schema/model.ts`，再写不可变 spec `migrations-src/core/runs/0019_background.ts`，`pnpm schema:generate`，`pnpm schema:generate:check`、`pnpm schema:parity`。**历史迁移冻结，绝不手改**；不要用 `schema:frozen --update` 掩盖哈希差异。PG 版本号 = 私有挂载当前 core PG 最大 + 1（公开 checkout 无 PG 目录时自动 `SKIP`，不是错误）。
6. 文案：代码与标识符英文；界面文案进 `apps/desktop/src/renderer/src/lib/i18n/locales/`，zh-CN 与 en-US 同步补齐。
7. 提交：Conventional Commits（`feat(core):` / `feat(shared):` / `feat(desktop):` / `docs(design):` / `test(...)`），中文摘要，一个提交可构建。闭源 `apps/team-server/` 只读；如 shared 契约改动导致私有仓需要跟进，写进 §8 遗留，不在公开仓引用私有路径。
8. 设计冲突无法就地解决时写 [docs/dev/DEVIATIONS.md](../docs/dev/DEVIATIONS.md)（下一条 **DEV-153** 起），继续不受影响的部分，不停。
9. 红线（任何情况下不放宽）：
   - 权限 / 审批语义不变：后台事务不自动批准任何操作，审批卡照常弹出。
   - 后台任务照常受写域、租约、沙箱、并发、预算约束；不得为「静默」绕开任何安全门。
   - 不得静默丢失任务结果：后台任务的终态条目、消费标记、对账与 at-least-once 投递保持现状。
   - Key / 密码 / token 只进 keystore；日志与遥测不得包含消息正文或凭据。

## 1. 需求与目标

用户要求（2026-12-08）：

> Bot 是独立的个体：自行管理自己的记忆、Wiki、任务等，与用户是合作关系；需要告知用户的内容在与用户的对话中反馈，自我维护、检查的任务不需要向用户展示。为此：① Bot 拉起的任务要能标记为后台任务，后台任务静默运行，在与用户的对话中不做任何反馈，除非出现状况需要用户协助或决策，Bot 再主动发消息；② 应用触发的 Bot 事务（例如修改 Bot 的插件配置后主动触发 Bot 了解插件状态）要标记为后台事务，Bot 在思考、拉任务时都静默，并明确告知 Bot 当前事务是后台的，除非 Bot 主动发消息，用户看不到任何反馈。

目标：

| 编号 | 目标 | 验收口径 |
|---|---|---|
| **G1** | 全局提示词明确「独立个体 + 合作关系 + 汇报边界」 | 提示词有稳定段落；前台轮、任务轮的既有输出逐字节不变（除该段） |
| **G2** | 任务可标记后台；后台任务静默 | 用户对话里没有任务卡、没有状态行、没有结算汇报；数据库 / 任务 tab 仍可查 |
| **G3** | 宿主事务可标记后台；整轮静默 | 思考、状态句、最终回复、任务卡都不出现；除非显式 `send_message` / `ask_user` |
| **G4** | 显式升级通道清晰 | 后台事务只能通过 `send_message`（轮）/ `ask_user` / 审批卡让用户看到；其余工具面被裁剪 |
| **G5** | 状态可持久、可恢复 | 重启 / 重试 / 对账后后台属性不丢 |

非目标（本期不做）：

- 不改审批、授权、无人值守、沙箱与写租约语义。
- 不做「后台事务可视化面板」（P4 之后另议）。
- 不改变前台任务的现有交互（任务卡、状态行、结算一句结论）。
- 不为 MCP server 配置变化新增「了解状态」通报；本期只把已有通报路径（插件 / 环境 / 设置卡落定）标为后台。需要时另立决策。
- 不把团队服务器的闭源 schema 改动纳入公开仓；只保证 shared 契约向后兼容（缺省 `false`）。

**术语（必须统一）**：

- 本文的**后台事务 / 后台任务** = `background = true` 的 run，**静默、不给用户任何反馈**。
- 现有代码 / 设置里的「后台任务模型」（reflection / summary / consolidation 等整理 loop 的模型）不是本概念，保持原名，不在本期改名。
- 现有 `start_task` 描述把**异步任务**也叫「后台任务」（`task-tools.ts:518`、`system-prompt.ts:654,707`）；实施时把这些表示「异步执行、不阻塞本轮」的措辞改成「任务 / 异步任务」，把「后台任务」留给本决策，避免模型把两者混为一谈。

## 2. 现状（代码核对，行号以 2026-12-08 工作树为准）

### 2.1 全局提示词

- 唯一装配点 `buildSystemPrompt()`：`packages/core/src/agent/context/system-prompt.ts:1058`；turn / task 两套 `<platform_rules>` 分别在 `:700-743`（`TURN_PLATFORM_RULES`）与 `:524-551`（`PLATFORM_RULES`）。段落顺序见 `:1208-1323`。
- 已有身份定位段 `<self_management>`（`SELF_MANAGEMENT_RULES`，`:453-462`）：
  - `:454`「你是独立的个体，不是被动应答的工具…」
  - `:455`「你的资产由用户赋予、由你打理：人设与职责…记忆、Wiki、技能、插件、定时任务…」
  - `:461`「自主动闭环…到点自检并汇报…」——注意这里仍然要求「汇报」，与本次「自我维护不打扰用户」冲突，必须改。
- 报告义务（本轮要覆盖/改写的关键句）：
  - `:687`「你的最终回复是本轮最后一次对用户说的话，会作为一条聊天消息发出并保留」
  - `:689`「所有回答、结论…必须写在不带工具调用的最后一条回复里」
  - `:717`「任务结束后…按结论规则转述：成功时默认一句结论…这句结论是结果在对话里唯一的记录」
  - `:733` 在任务结果规则里要求「成功默认一句结论」，任务 `send_message` 被限定为「只用于发附件或主动分多条消息」（`:531`、`:695`）。
- 任务侧：`PLATFORM_RULES:529` 明确「你的最终回复不会直接发给用户，而是作为任务结果交回给对话中的你」；任务简报 `buildTaskBriefSegment()` 重复同一契约，并写着「工作中简短的进度说明会直接显示给用户」（`packages/core/src/dispatch/tasks.ts:806-814`）。
- 提示词按 run 冻结一次（`agent/extensions/run-context.ts:48-69`）；`promptCacheStability` 为真时易变段下沉到 user message 的 `<run_context>`（`buildRunVolatileContext`，`system-prompt.ts:964-986`；orchestrator 固定顺序 `<conversation_context>` → `<run_context>` → continuation → `<tasks>` → trigger）。
- ACP 外部智能体只跑任务，用 `buildAgentSessionPrompt` + `buildAgentRunContext`（`system-prompt.ts:1680-1791`），**不使用** `buildSystemPrompt`，因此后台语义需在宿主层保证，不依赖 ACP 提示词。
- 触发段 `buildTriggerSegment()`（`packages/core/src/agent/context/conversation.ts:1130-1163`）支持 `extraAttributes`，目前没有「后台」标记。

### 2.2 任务

- 任务就是 `runs` 表里 `loop_type='task'` 的行，没有独立的 tasks 表。
- `start_task` 工具：`packages/core/src/tools/task-tools.ts:505-644`，参数只有 `title / instruction / source_message_ids / writes / cwd / isolation / continues_task_id / capabilities / continue_turn`；**没有 background / silent 参数**。
- `TaskHost.start()`：`packages/core/src/dispatch/tasks.ts:1013-1195`。顺序：先落 `queued` 行（`:1145-1160`）→ 写私有 `brief` 条目（`:1162-1173`）→ **追加用户可见任务卡**（`#appendCard`，`:1174`，实现 `:2433-2447`）→ `#pump()` 启动。
- 进度：任务说明文字只覆盖 `runs.last_progress` 并经 `task.updated` 推给界面（`recordStatus`，`tasks.ts:2184-2201`；`orchestrator.ts:8188-8230` 的 `#deliverInterimTexts` 对任务还会发 `run.progress`），不落聊天消息。
- 结算：终态条目（`result` / `failure`，私有 `task_event`）→ run 终态 → 唤醒（`tasks.ts:2475-2647`、`#afterTerminal` `:4054-4074`、`#shouldWake` `:4076-4086`、`#deliver` `:4088-4130`）。唤醒批 `reason='task'`（`orchestrator.ts:2418-2438`），由下一个对话轮转述。任务结果**不受免打扰时段约束**（设计 30 §3.2；代码无 quiet-hours 检查）。
- 自动重试对用户静默（`tasks.ts:2697-2742`）；用尽档位后才写 `failure` 并唤醒。
- 用户可见旁路（不止任务卡）：
  - `send_message` 任务分支：落用户可见 text（`packages/core/src/tools/index.ts:619-643`）；
  - 生成媒体自动投递：`packages/core/src/tools/media-delivery.ts:156-172`，产物作为 Bot 消息附件直接进对话；
  - `present` 展示卡（`tools/present-tools.ts`）；
  - `ask_user` 提问卡（允许，见 §3）；
  - 审批卡（允许）；
  - `worktree` 结算的「应用到工作目录」卡（`orchestrator.ts:1066-1075`）；
  - 投递重试超限的 `task_result_undelivered` 系统事件（`tasks.ts:4193-4216`）。
- UI：
  - 对话任务卡由 `MessageBubble.svelte:69-74,299` 识别 `cardType:'task'` 渲染；任务状态行 `MessageList.svelte:224-237`；
  - 左栏 Bot「进行中任务」徽标 `tasks.activeByBot`（`runs.listActiveTaskBots`，`runs.ts:742-749`；UI `bot-active-tasks.ts`）；
  - Bot 详情任务 tab `tasks.listByBot`、项目任务页 `tasks.listByProject`、任务详情页 `TaskRunView.svelte`；
  - `Run` / `TaskView` **没有** background / silent / visibility 字段（`packages/shared/src/domain/types.ts:2413-2513`、`:4404-4490`）。

### 2.3 宿主程序化触发

- 统一入口 `Orchestrator.deliverEventToBot()`：`packages/core/src/dispatch/orchestrator.ts:2537-2608`。options 只有 `internal / settingResolved / ownerPrincipalId`；`internal:true` 仅让**触发消息**在用户读路径不可见（`#appendSystemMessage` 不推 `message.created`），**它触发的对话轮仍是普通前台轮**：状态句会显示、最终回复会自动落成聊天消息（除非模型自己 `skip_reply`）。
- 免打扰：事件在 `quiet_hours` 内被停放为 `event_delivery` job（`orchestrator.ts:2580-2608`；重投 `:2610-2644`），payload 目前没有后台标记。
- 触发源与现状：

| 触发源 | 代码 | 触发消息 | 当前行为 | 目标 |
|---|---|---|---|---|
| 插件启用 / 绑定变化（用户点开插件配置等） | `plugins/bot-notice.ts:1-20,178` → `start.ts:3784-3786` | `internal:true` 的 `plugin_activation_changed`，30 秒去抖 | 普通前台轮；注释与事件文案要求「全部就绪 → skip_reply 静默；有遗漏 → 主动提醒」 | **后台事务** |
| 环境安装 / 下载 / 技能导入 | `start.ts:4285-4298` → environment notifier | 多为 `internal` 事件 | 前台轮 | **后台事务**（需要用户操作时由 Bot `send_message`） |
| 设置卡落定后唤醒（含应用 / 关闭 / 重开会话自动复查） | `settings/host.ts:100-104` → `start.ts:2846-2852` | `internal` + `settingResolved` | 前台轮，用于续跑 | **后台事务** |
| Profile 修改结果 | `orchestrator.ts:5807-5822` | `internal` | 前台轮，要求「可以简短告诉用户」 | 保持前台 |
| 任务缺设置卡被用户关闭 | `orchestrator.ts:2740-2761` | `internal` | 前台轮，要求解释现状 | 保持前台 |
| 管家提议结果 / 移交结果 | `dispatch/butler.ts:455-464`、`dispatch/handover.ts:1783-1801` | `internal` 事件 + 可见结果卡 | 前台轮 | 保持前台 |
| 委派结果回到发起方 A | `dispatch/delegation.ts:1610-1626` | `internal` | 前台轮，A 转述给用户 | 保持前台 |
| 网页监看 | `orchestrator.ts:2671-2689` | 用户可见监看卡 + `internal` alert | 前台轮 | 保持前台 |
| 邮件 / IM | `orchestrator.ts:2691-2718` | 可见卡 + `internal` alert | 前台轮 | 保持前台 |
| 定时任务 / 承诺到期 | `orchestrator.ts:2767-2803` | `internal` `schedule_fired` | 前台轮 | 保持前台 |
| Bot 自建触发器（app_start） | `orchestrator.ts:2811-2841` | `internal` `trigger_fired` | 前台轮 | P4 再定（见 §5） |
| 宿主唤醒（team resolution） | `principal/ops.ts:298-307` | `host_wake`（**可见**） | 前台轮 | 保持前台 |
| 消息编辑 | `orchestrator.ts:2143-2168` | `message_edited` | 前台轮 | 保持前台 |
| 工作台派发 / 委派 / 代发 | mailbox / delegation | 用户可见消息或药丸 | 前台轮 | 保持前台 |

补充：

- `plugins.changed` 监听只通知当前 `plugin_ids` 仍包含该插件的 Bot（`start.ts:4270-4278`）；卸载会先把 id 从 Bot profile 去掉，因此**卸载本身可能不产生通报**，安装 / 更新 / 配置 / 全局启停会产生。这是现状，不在本期修改。
- **MCP server 配置变化目前没有等价的「了解状态」通报**：新增 / 改配置不会唤醒 Bot；只有删除 / 停用 / 策略收紧导致运行中任务被中断时，才经 `task` 失败结算唤醒（`dispatch/tasks.ts:3274-3305`）。本期不扩展新的触发源；如需要，另立决策。
- `todo/bot-triggers.md` 的 `event / condition / webhook` 源尚未实现（MVP 只有 `app_start`），与本期无关。

### 2.4 既有「静默」机制

| 机制 | 位置 | 作用层 | 能否满足本次需求 |
|---|---|---|---|
| `isVisibleToUser` / `userVisibleFilter` | `packages/core/src/domain/messages.ts:485-542` | 消息读路径 | 只隐藏指定消息；不阻止轮的状态句 / 最终回复 / 任务卡 |
| `internal:true` / `INTERNAL_SYSTEM_EVENTS` | `packages/shared/src/constants.ts:357-373`；`orchestrator.ts:3389-3425` | 消息 | 同上：只隐藏触发消息 |
| `task_event` + `owner_bot_id` | `messages.ts:499,526` | 任务私有时间线 | 任务卡 / 状态 / 结果仍会以卡片和唤醒轮形式出现 |
| `interim:true` | `messages.ts:501` | 任务进度气泡 | 不适用于轮 |
| `skip_reply` | `tools/index.ts:652-662` | 轮 | **依赖模型自觉**；模型不调用就会发消息 |
| 免打扰停放 | `orchestrator.ts:2580-2608` | 事件唤醒 | 只延迟，不静默 |
| `MUST_REPLY_REASONS` | `shared/constants.ts:327` | 轮 | 只约束 routed / lead_fallback |

结论：**没有 run 级的「后台」概念**。现有机制都停在消息层，无法保证「用户前台完全静默」。

### 2.5 缺口清单

| 编号 | 缺口 | 影响 |
|---|---|---|
| **G1** | `runs` / `Run` / `TaskView` 没有 background 字段 | 无法持久化、重试和对账后无法恢复 |
| **G2** | `start_task` 没有 background 参数 | Bot 无法声明后台任务 |
| **G3** | 任务卡无条件追加 | 后台任务一派出就露脸 |
| **G4** | 任务结算无条件唤醒前台轮 | 结果会被转述成聊天消息 |
| **G5** | 轮的最终回复默认发送 | 后台轮只要模型不 skip_reply 就发消息 |
| **G6** | 轮的状态句 / `run.progress` 默认推给界面 | 后台思考过程可见 |
| **G7** | 合并规则允许后台批与前台批同轮 | 后台内容可能被前台回复带出 |
| **G8** | 宿主事件没有后台标记 | 插件配置等事务仍走前台 |
| **G9** | 提示词没有任何后台规则；现有规则反着要求「汇报」 | 模型行为与目标相反 |
| **G10** | 任务存在多条用户可见旁路（send_message / present / 媒体自动投递 / worktree 卡 / widget） | 静默不可保证 |
| **G11** | 左栏任务徽标、对话状态行、run 列表仍展示后台活动 | 前台不静默 |
| **G12** | 免打扰停放 job 不携带后台标记 | 跨安静时段后丢标记 |
| **G13** | Bot 自建的定时任务 / 触发器仍产生用户可见回执卡 | 自我跟进会打扰用户（P4） |

### 2.6 用户可见副作用全表（实施时逐项处理）

| 通道 | 现有实现 | 后台轮 | 后台任务 | 处置 |
|---|---|---|---|---|
| 轮最终回复 | `orchestrator.ts:7069-7114` | ✗ | — | 后台轮不落库 |
| 轮状态句 / `run.progress.narration` | `orchestrator.ts:8188-8265` | ✗ | — | 不发送、不写 `last_progress` |
| 任务卡 | `tasks.ts:2433-2447` | — | ✗ | 不追加 |
| 任务进度（卡 / 状态行） | `recordStatus` + `run.progress` | — | ✗ 用户侧 | 保留 `last_progress`，不推 `run.progress` |
| `send_message` | `tools/index.ts:489-643` | ✓（唯一升级通道） | ✗ | 后台轮改描述；后台任务不注册 |
| `present` | `tools/present-tools.ts` | ✗ | ✗ | 不注册 |
| 生成媒体自动投递 | `tools/media-delivery.ts` | — | ✗ | 抑制投递，返回路径给任务 |
| `ask_user` | `tools/task-tools.ts:259-423` | ✓ | ✓ | 保留（用户决策） |
| 审批卡 | `gateway` / `approvals` | ✓ | ✓ | 不变 |
| `schedule` / `offer_schedule` 回执 | `tools/schedule-tools.ts` | ✗（P4 静默版） | ✗ | P0 不注册 |
| `delegate_to_bot` / `relay_to_bot` | `tools/delegation-tools.ts` | ✗ | — | 不注册 |
| `propose_handover` | `tools/handover-tools.ts` | ✗ | ✗ | 不注册 |
| `widget_publish` / `widget_craft` | `tools/widget-tools.ts` | ✗ | ✗ | 不注册 |
| `settings_change` 回执卡 | `settings/host.ts` | ✗ | ✗ | 不注册（只读设置工具保留） |
| `propose_profile_change` | `memory-tools` | ✓ | ✓ | 保留（需要用户决定） |
| worktree「应用」卡 | `orchestrator.ts:1066-1075` | — | ✗ | 后台任务禁止 `isolation:'worktree'` |
| 投递超限 `task_result_undelivered` | `tasks.ts:4193-4216` | — | ✓（最后兜底） | 保留为最后一道可见告警 |
| 左栏任务徽标 / 状态行 | `runs.ts:742-749`、`MessageList.svelte` | — | ✗ | 过滤 background |
| 任务 tab / 详情页 | `tasks.listByBot` / `TaskRunView` | — | ✓（+「后台」标记） | 保留可查（透明性） |

## 3. 目标模型（D153）

### 3.1 三个概念

1. **后台事务（background run）**：`runs.background = 1` 的 turn / task。它照常执行、照常占并发与预算，但**不产生任何面向用户的输出**。
2. **显式升级（escalation）**：后台事务唯一能让用户看到的通道——对话轮的 `send_message` / `ask_user`、任务的 `ask_user`、审批卡。它们是 Bot 的主动选择，不是系统反馈。
3. **前台事务**：现有行为，逐字节不变。

### 3.2 不变量

| 编号 | 不变量 |
|---|---|
| **I1** | 后台 run 默认不产生用户可见消息、不推状态、不显示任务卡；界面看不到它「正在思考 / 正在执行」。 |
| **I2** | 只有显式升级通道能让用户看到；其余工具在后台 run 里不注册（§4.7）。 |
| **I3** | 后台轮里 `start_task` 只能派后台任务；**不允许降级为前台**。需要用户知道时用 `send_message`。 |
| **I4** | 后台批与前台批**永不同轮**（合并、吸收、缓冲都适用）。 |
| **I5** | 后台任务结算唤醒后台轮；前台任务结算唤醒前台轮；**混合批前台优先**（不能吞掉用户期待的报告）。 |
| **I6** | 审批卡、`ask_user` 提问卡永远可见（用户必须操作）。 |
| **I7** | `background` 持久化在 run 行；重试、续接、对账、重启后不丢。 |
| **I8** | 权限 / 审批 / 沙箱 / 写域 / 并发语义完全不变；后台不是「特权模式」。 |
| **I9** | 任务结果仍 at-least-once；后台任务不因静默而跳过消费标记与对账。 |
| **I10** | 默认前台：所有未显式标记的 run / 批 / 任务行为与今天一致。 |

### 3.3 关键决策

| 编号 | 决策 | 理由 |
|---|---|---|
| **D153-1** | 字段名用 `background: boolean`，落在 `runs` 行；不用 `visibility` 枚举 | 二态足够；迁移与类型改动最小 |
| **D153-2** | `internal`（消息级）与 `background`（run 级）**正交**，不互相推导 | 监看 / 邮件 / IM 是 internal 但必须前台回复；插件通报是 internal 且后台 |
| **D153-3** | 前台轮里的 `start_task` 默认 `background:false`；后台轮强制 `true` | 用户交代的事必须可见；自我维护默认静默 |
| **D153-4** | 后台轮不注册 `present` / `schedule` / `offer_schedule` / `delegate_*` / `relay_*` / `propose_handover` / `widget_*` / `settings_change` | 这些都会直接产生用户可见卡片；需要用户决定时用 `ask_user` / `propose_profile_change` |
| **D153-5** | 后台任务不注册 `send_message` / `present` / `schedule` / `widget_*` / `settings_change`，并抑制生成媒体自动投递 | 任务的结果只交回后台轮；媒体留在 workspace，由结算轮决定是否 `send_message` |
| **D153-6** | 后台任务结算唤醒后台轮；成功但结果为空（`skip_reply`）照旧不唤醒 | 保留「必有结算」不变量，又不打扰用户 |
| **D153-7** | 混合唤醒批（对账一次捞到前台 + 后台结果）按**前台**处理 | 前台的用户期待优先；后台结果被一起转述是可接受的 |
| **D153-8** | 后台属性不改变免打扰语义：事件仍按现状在 `quiet_hours` 内停放（恢复后保留 `background`），任务结算仍不停放；后台任务本身照常启动 | 免打扰针对「主动打扰」，不是「后台算力」；不引入第二套调度规则 |
| **D153-9** | 后台任务允许 `ask_user`；后台轮允许 `ask_user` / `propose_profile_change` | 这两类本质是「需要用户决策」，符合用户要求 |
| **D153-10** | 后台任务的「后台」属性在任务详情 / 任务 tab 可见（带标记），只是不进对话 | 保留透明性与可取消能力，不违背「不反馈」 |
| **D153-11** | 后台任务**不得写用户工作目录**：`writes` 非 false 时只允许 `cwd:'workspace'`（Bot 自己的草稿区）；`cwd:'workdir'` 或默认落到 workdir 的写任务直接拒绝 | 自我维护不应悄悄改用户代码；需要改代码时后台事务用 `send_message` 告知，由用户在对话里派前台任务 |
| **D153-12** | 后台轮只能 `inject_task` / `cancel_task` **后台任务**；对前台任务操作返回 `INVALID_INPUT` | 否则后台事务会悄悄改用户看得见的任务卡，违背静默与预期 |

## 4. 契约（P0 必须原样落成）

### 4.1 shared 类型

`packages/shared/src/domain/types.ts`：

- `runSchema` 增 `background: z.boolean().default(false)`（放在 `triggerReason` 附近）。
- `taskViewSchema` 增 `background: z.boolean().default(false)`。
- `.default(false)` 让解析输入可省略，但 `z.infer` 的输出是必填 `boolean`：shared build 后按 typecheck 报错给测试工厂 / 手工构造的 `Run` / `TaskView` 字面量补 `background: false`（优先改共享工厂，避免每处散改）。
- `taskSummarySchema`（`list_tasks` 的工具结果，若已有）可增可选 `background?: boolean`；不强制。
- 不新增 `triggerReason` 值：后台是 run 属性，不是触发原因。`'background'` 这个既有 reason 仍只用于后台 loop / subagent。

### 4.2 runs 表与领域层

- `packages/core/schema/model.ts` 的 `runs` 表增列：
  `{ name: 'background', type: 'bool01', notNull: true, default: { kind: 'literal', value: 0 } }`
- 新 spec：`migrations-src/core/runs/0019_background.ts`
  - `store: 'runs'`，`versions: { sqlite: 19, postgres: <私有挂载当前 core PG 最大 + 1> }`
  - `operations: [{ kind: 'addColumn', table: 'runs', column: { name: 'background', type: 'bool01', notNull: true, default: { kind: 'literal', value: 0 } } }]`
- 生成：`pnpm schema:generate` → `packages/core/migrations/runs/0019_background.sql`（带 `@generated` 头，不手改）。
- `packages/core/src/domain/runs.ts`：
  - `RunRow` 增 `background: number`；`rowToRun` 映射 `background: row.background === 1`。
  - `create()` 入参增 `background?: boolean`（缺省 false），INSERT 写列。
  - `update()` patch 增 `background?: boolean`（内部使用，不暴露 RPC）。
  - `listActiveTaskBots()` SQL 增 `and background = 0`（后台任务不进左栏徽标）。
- 私有 PG / team：公开 checkout 无目录时跳过；shared 缺省 `false` 保证旧行可读。团队服务器自己的 run 投影若构造 `Run` 字面量，需补 `background: false`；写进 §8 遗留，不在公开仓引用私有路径。

### 4.3 邮箱与触发批

`packages/core/src/scheduler/mailbox.ts`：

- `TriggerBatch` 增 `background?: boolean`（缺省 / `false` = 前台）。
- `canShareTurn(a, b)`：在现有规则最前面加
  `if ((a.background === true) !== (b.background === true)) return false;`
- `mergeTriggerBatches()`：合并后的批 `background: first.background === true`（调用方只合并同类；防御性取 first）。
- `batchFromParts()` / `refreshTriggerBatch()` / `reopen` 等重建批的路径都保留 `background`。
- 不新增 `TriggerPart.background`：整批同质。

### 4.4 orchestrator

`packages/core/src/dispatch/orchestrator.ts`：

1. `deliverEventToBot` options 增 `background?: boolean`：
   - 免打扰停放 job 的 payload 增 `background: true`（仅 true 时写，保持旧 payload 兼容）；`deliverParkedEvent` 读取并透传。
   - `#deliverEventMessage(..., attribution)` 增 `background`，传给 `mailbox.deliver({ ..., background })`。
2. `#startTurn(batch)`：`runs.create({ ..., background: batch.background === true })`。
3. 失败轮重试（`orchestrator.ts:2333-2367`）：重建批时 `background: original.background`。
4. `#executeRun`：
   - 计算 `const backgroundRun = isTask ? run.background === true : batch.background === true;`
   - 传给 `buildSystemPrompt({ background: backgroundRun })`、`buildTriggerSegment({ background })`、工具装配 `buildTools({ background })`。
   - 最终回复落库条件加 `!backgroundRun`（`orchestrator.ts:7069-7114`）。
   - `#deliverInterimTexts`：`backgroundRun && taskId === null` 时 `show()` 直接返回（不推状态、不写 `last_progress`），但仍订阅事件以保留 D147 语音遥测计数；`backgroundRun && taskId !== null` 时仍 `recordStatus`（任务详情可见），但不 `publish('run.progress')`。
5. 调度优先级（`orchestrator.ts:3844-3856`）：后台批按 1（与 scheduled / event 同级），不与用户消息争 0。
6. `#wakeWithTaskEntries`：查 entries 对应 run，`background = entries.every(run.background === true)`；混合时为 `false`（D153-7）。把 `background` 放进 `mailbox.deliver`。
7. 对账分组（`TaskHost` 的 `#reconcile` / `#flushPendingWakes`，`tasks.ts:4133-4160`）：分组 key 加后台位（`${botId}\0${conversationId}\0${background ? 1 : 0}`），避免后台条目混进前台组；`wakeBatch` 的 entries 同质。
8. 后台任务禁止 worktree：`TaskHost.start` 校验 `background && isolation === 'worktree'` → `INVALID_INPUT`（或直接不允许组合）。

### 4.5 TaskHost

`packages/core/src/dispatch/tasks.ts`：

- `StartTaskInput`（`tools/task-tools.ts:36-58`）增 `background?: boolean`。
- `TaskHost.start`：
  - 持久化 `background: input.background === true`；
  - `background` 时**不调用** `#appendCard(task)`；
  - `background && isolation === 'worktree'` → 拒绝（`INVALID_INPUT`）；
  - `background && writes !== undefined && writes !== false`：在解析出 cwd 之后校验，只允许 `cwd` 是 workspace；解析结果落在 workdir（显式 `cwd:'workdir'` 或省略且有绑定）→ 拒绝，错误文案说明「后台任务不能写用户工作目录；需要改文件请先告知用户，由对话轮派前台任务」（D153-11）。
- `TaskHost.retry`：新任务继承 `background: task.background`，并重新过上面的写目录校验（原任务若因规则变化不再合法，按普通失败结算并说明）。
- `#appendCard` 入口再加防御：`if (task.background) return;`。
- 终态条目、消费标记、对账、`deliveries` 计数不变。
- `task.updated` / `TaskView` 增 `background`：`view()`（`tasks.ts:2206-2330`）返回 `background: task.background`；`activeByBot` 已在 SQL 过滤。
- 投递超限的 `task_result_undelivered` 保留（最后兜底）；文案可注明「后台任务」。

### 4.6 提示词

`packages/core/src/agent/context/system-prompt.ts`：

1. `SystemPromptInput` 增 `background?: boolean`。
2. `SELF_MANAGEMENT_RULES` 改写（文案可微调，语义不变）：
   - 首条改为「你是独立的个体，与用户是合作关系，不是被动应答的工具：有自己的职责范围、长期积累与判断…」。
   - 新增/改写三条：
     - 「你的记忆、Wiki、任务、技能、插件、定时任务、组件是你自己的资产，由你管理和维护；用户赋予它们，但不替你操心。」
     - 「需要用户知道、决定或协助的事，在对话里说清楚（结论 + 需要他做什么）；自我维护、自检、巡视、整理这类事务自己做，过程与结果都不必向他展示，除非出现异常、风险或需要他拍板。不要把「我在检查 / 已更新记忆」当作对话内容。」
     - 「值得用户知道的结论要回到对话里说，不要只写进记忆或 Wiki 就算完成。」
   - 把 `:461`「到点自检并汇报」改为「到点自检；有值得用户知道的结论才在对话里说，否则静默处理」。
   - 说明：`SELF_MANAGEMENT_RULES` 由 turn / task 共用；任务本来就不能直接对用户说话，「不打扰」约束的是**主动发消息**，不改变「任务结果要写清楚交回对话轮」的既有契约。
3. 新增两段静态文案（放 `<self_management>` 之后，前台 run 整段省略，保证前台逐字节不变）：
   - `BACKGROUND_CONTEXT_TURN`：
     ```
     宿主上下文：本轮是后台事务。
     - 这是由应用或你自己的安排触发的一轮，用户没有在等你回复，也看不到本轮的过程、状态与最终回复（最终回复不会发送）。
     - 不要写面向用户的状态句、进度说明或汇报；不要用 present。
     - 只有需要用户知道结论、协助或做决定时，才用 send_message 主动发一条（只写结论和需要他做什么），或用 ask_user 提问；其他情况直接做完、直接结束。
     - 后台任务失败时先判断能否自行修复 / 重试；需要用户处理（配置、权限、环境）或可能影响用户时，用 send_message 说明现状与下一步。
     - 不作面向用户的展示（present / 组件 / 定时回执都不可用）；需要稍后跟进的事写进记忆或交给后台任务，等下一次前台轮处理。
     - 自我维护（记忆 / Wiki / 技能 / 状态检查 / 整理）是你自己的事，不要打扰用户。
     ```
   - `BACKGROUND_CONTEXT_TASK`：
     ```
     宿主上下文：这是一项后台任务。
     - 用户看不到任务卡、过程状态与结果；不要写面向用户的汇报，也不要用 send_message / present。
     - 需要用户协助或决定时用 ask_user；其余情况把结论写进任务结果即可（结果只交回给后台的对话轮）。
     - 没有需要交回的内容时用 skip_reply。
     ```
4. `section('background_context', input.background === true ? (isTurn ? ... : ...) : '')`，位置在 `<self_management>` 之后；前台输出逐字节不变。
5. `buildTriggerSegment()`（`conversation.ts`）增 `background?: boolean`：`<trigger reason="..." background="true">`，并在正文追加一行宿主说明：
   「（宿主说明：本轮是后台事务——用户看不到你的过程与最终回复。需要用户知道或决定时才用 send_message / ask_user 主动说一句；其余直接完成并结束。）」
6. `buildTaskBriefSegment()`（`tasks.ts:770-815`）按 `brief.task.background` 切换两行：
   - 前台：保持现状（「工作中简短的进度说明会直接显示给用户…」）。
   - 后台：「这是后台任务：用户看不到任务卡、过程状态与结果；不要写进度说明或面向用户的汇报。结果只交回给后台的对话轮；需要用户决定时用 ask_user。」
7. ACP 任务：不新增 ACP 提示词段；宿主已抑制任务卡、媒体投递与结算轮，ACP 的最终文本本来就只进私有结果。

### 4.7 工具面

`packages/core/src/tools/index.ts`：

- `buildTools` 入参增 `background?: boolean`。
- 后台**轮**（`identity.loopType === 'turn'`）不注册：`present`、`schedule`、`offer_schedule`、`delegate_to_bot`、`relay_to_bot`、`propose_handover`、`widget_publish`、`widget_craft`、`settings_change`。
  - 保留：`send_message`（升级通道）、`ask_user`、`propose_profile_change`、`start_task` / `inject_task` / `cancel_task` / `list_tasks`、只读设置工具、记忆 / Wiki / 技能、能力两件套、`skip_reply`。
  - `inject_task` / `cancel_task` 在后台轮里只接受 `background === true` 的目标任务；前台任务返回 `INVALID_INPUT`（D153-12）。`list_tasks` 仍可列出全部（只读）。
- 后台**任务**不注册：`send_message`、`present`、`schedule`、`offer_schedule`、`widget_publish`、`widget_craft`、`settings_change`、`propose_handover`。
  - 保留：`ask_user`、`propose_profile_change`、`remember` / Wiki / 技能、`generate_*`（投递被抑制）、正常执行工具。
- `start_task` 增参数：
  ```ts
  background?: boolean
  ```
  描述：「你自己发起的维护 / 检查 / 整理，用户不需要看到过程与结果时填 true：不出现任务卡，过程与结果都不进对话，结算也在后台完成。用户交代的事不要填 true。需要用户知道时在后台轮用 send_message 主动说。」
  - 后台轮里 `background` 强制为 `true`；显式传 `false` 忽略（或返回说明「后台事务只能派后台任务，需要用户知道请用 send_message」）。
- `send_message`（后台轮）描述替换为：「后台事务中这是唯一能主动告知用户的通道：只有需要用户知道结论、协助或决定时才用；只写结论和需要他做什么，不要写过程。」后台轮的 `send_message` 不提供 `mention_bot_ids`，正文里的 `@` 按普通文本处理、不触发其他 Bot（避免后台事务悄悄拉起跨 Bot 链）。
- `skip_reply`（后台轮 / 后台任务）描述可补一句「后台事务结束用本工具」。
- `PRESENT_TOOLS` 等装配点加 `background` 门控；`BACKGROUND_DENIED_TOOLS` 常量集中列出，测试钉住。
- **术语清理**：`task-tools.ts:518`、`system-prompt.ts:654,707` 等把异步任务称作「后台任务」的文案改为「任务 / 异步任务」；`后台任务` 只表示 `background:true`（见 §1 术语）。
- **提示词旗标与工具面一致**：`buildSystemPrompt` 的 `hasPresentTool` / `hasSettingsTools` / `hasSettingsChangeTool` / `hasPluginTools` / `hasAskUserTool` / `hasCodemodeTool` 等必须按裁剪后的实际工具面传值；后台轮不要出现「用 present / schedule」的规则（§4.6 的后台段同时显式覆盖）。

### 4.8 生成媒体

`packages/core/src/tools/media-delivery.ts`：

- `GeneratedMediaDeliveryDeps` 增 `background?: boolean`（由工具装配按 run 传入）。
- 后台任务：`send()` 不落消息，返回 `{ delivered: [], suppressed: true, failed: [] }`，由工具结果告知模型「后台任务不自动发图；文件在 <path>，需要让用户看到时在结果里写明路径」。
- 前台行为逐字节不变；测试覆盖。
- `MediaDeliveryOutcome` 增可选 `suppressed?: boolean`；所有调用方按新字段切换文案。

### 4.9 宿主触发源

| 位置 | 改动 |
|---|---|
| `packages/core/src/plugins/bot-notice.ts` + `start.ts:3784-3786` | `deliverEventToBot(..., { internal: true, background: true })`；同步改注释与发给模型的通报表文（`bot-notice.ts:202-234`：不再要求「全部就绪 → skip_reply」，改为「后台事务：有遗漏才用 send_message 提醒」） |
| `start.ts:4285-4298` environment notifier | `deliverEventToBot(..., { ...opts, background: true })`；`opts.internal` 保留 |
| `start.ts:2846-2852` 设置卡落定 | `{ internal: true, background: true, settingResolved }` |
| `orchestrator.ts:5807-5822` Profile 结果 | 不变（前台） |
| `orchestrator.ts:2740-2761` setup dismissed | 不变（前台） |
| watch / mail / im / scheduled / trigger / host_wake | 不变（前台）；P4 再评估 trigger |
| 事件投递失败日志 | 增加 `background` 字段，便于排查 |

### 4.10 渲染层

- `apps/desktop/src/renderer/src/lib/features/chats/MessageList.svelte:110-113`：`turnEntries` / `taskEntries` 过滤 `entry.run.background !== true`；语音模式条 `VoiceModeBar.svelte:43` 的「正在思考」同样只看前台 run（在 `chat-session` 暴露 `visibleActiveRuns`，`MessageList` / `VoiceModeBar` 用它）。
- `RunStatusLine` / `TaskStatusLine` 不再收到后台条目；`TaskCard` 不会出现（后端不落卡）。
- `WorkdirSelector` / `BotMenu` 等安全控制仍用完整 `activeRuns`：后台写任务确实在写同一个 workdir 时，切换仍应禁用（这是控制，不是反馈）。
- 左栏徽标：`tasks.activeByBot` 后端过滤（§4.2）；渲染层 `bot-active-tasks.ts` 的 `applyTaskUpdate` 也要忽略 `background === true` 的 `task.updated`（否则增量事件会把后台任务重新加回台账），`ActiveTaskRef` / `ActiveTaskUpdate` 增可选 `background`。
- 看板卡片的 attention 徽标（`board-service.ts:826-844`）：后台任务不计入 running / queued 徽标；`awaitingInput` 仍计入（提问卡是用户要处理的升级）。
- 任务 tab / 项目任务页 / 任务详情：`TaskView.background` 为真时显示「后台」小标记（i18n `task.backgroundBadge`，zh-CN「后台」/ en-US「Background」）；任务详情顶部说明「这是 Bot 自己发起的后台任务，过程不影响对话」。
- `tasks.get` / `tasks.listByBot` / `tasks.listByProject` 返回 `background`；不新增 RPC。
- 不需要新增设置开关：后台是 Bot / 宿主的行为，用户无需配置。

### 4.11 遥测

- 后台轮最终文本被抑制时记结构化日志：`{ event: 'background_suppressed_final_text', runId, chars }`（不含正文）。
- 后台任务媒体被抑制时记 `{ event: 'background_suppressed_media', taskId, files: n }`。
- 不新增 RPC / 设置条目。

## 5. 分阶段实施

### P0 契约与持久化（地基）

文件：`packages/shared/src/domain/types.ts`、`packages/core/schema/model.ts`、`migrations-src/core/runs/0019_background.ts`、`packages/core/migrations/runs/0019_background.sql`、`packages/core/src/domain/runs.ts`、`packages/core/src/scheduler/mailbox.ts`、`packages/core/src/dispatch/orchestrator.ts`（deliverEventToBot / startTurn / retry / wake 仅落字段）。

验收：`pnpm schema:generate` / `schema:generate:check` / `schema:parity` 通过；runs 映射与 create/update 单测；mailbox `canShareTurn` / `mergeTriggerBatches` 单测；shared build + typecheck。行为与今天一致（全量不新增失败）。

建议提交：`feat(core): D153 后台事务契约与 runs.background（0019）`

### P1 运行时静默（轮 / 任务 / 提示词 / 工具）

文件：`system-prompt.ts`、`conversation.ts`、`tasks.ts`、`tools/index.ts`、`tools/task-tools.ts`、`tools/media-delivery.ts`、`orchestrator.ts`（execute / 最终回复 / narration / 工具装配）。

验收：
- 前台轮 / 前台任务的段落顺序与其余文本逐字节不变；只有 `<self_management>` 文案及其快照按 §4.6 更新。
- 后台轮：无状态句、无最终消息、`send_message` 能发、`start_task` 只能后台。
- 后台任务：无卡、无 `run.progress`、无媒体投递、`ask_user` 可用、结算唤醒后台轮；后台写 workdir 被拒。
- 重试 / 重启后 `background` 保留。

建议提交：`feat(core): D153 后台事务运行时与提示词`

### P2 宿主事务标记

文件：`plugins/bot-notice.ts`、`start.ts`、`settings/host.ts`（如需）、`orchestrator.ts`（quiet-hours payload）、相关测试。

验收：插件配置变化触发的轮完全静默；有未绑定账号时 Bot 能用 `send_message` 发一条提醒；设置卡落定后的续跑不产生消息；免打扰停放后标记不丢。

建议提交：`feat(core): D153 插件与环境事务转为后台`

### P3 渲染层静默与可见性

文件：`MessageList.svelte`、`VoiceModeBar.svelte`、`TaskCard.svelte` / `TaskRunView.svelte`（后台标记）、`bot-tasks.svelte.ts` / `ProjectTasksView`（如有列表项）、`packages/core/src/board/board-service.ts`（attention 过滤）、i18n、renderer 测试。

验收：对话里完全看不到后台活动；任务 tab 可见并带「后台」标记；左栏徽标不增加；前台行为不变。

建议提交：`feat(desktop): D153 后台任务静默与标记`

### P4 自我维护资产（可独立延后）

- `schedules` 增 `background`（main 迁移 0092 + `origin` 之外的新列）：后台事务里创建的定时任务不产生用户可见回执卡，到点唤醒后台轮。
- `triggers` 同理（Bot 自建 app_start 触发器）。
- `schedule` / `offer_schedule` 在后台轮里重新注册（静默版），更新提示词。
- 这是完整实现「自我维护不打扰用户」的闭环；P0–P3 先解决任务与宿主事务。

建议提交：`feat(core): D153 后台定时与触发器`

### P5 文档与收口

- 新建设计 `docs/design/66-bot-background-transactions.md`（D153），更新 `docs/design/README.md` 索引与决策表、`docs/dev/04-agent-runtime.md`（提示词段、触发段、后台语义）、设计 30 / 51 §15.8 的交叉引用。
- 更新 `todo/` 本文状态与 §8 实施记录。
- 全量 `pnpm test` 一次；`pnpm -r typecheck`；`pnpm lint`。

## 6. 测试与验收

### 6.1 定向测试清单

| 层 | 文件 / 命令 |
|---|---|
| shared | `pnpm --filter @kepcup/shared build`；`packages/shared/test/unit/...`（run / taskView schema 默认值） |
| 迁移 | `pnpm schema:generate:check`、`pnpm schema:parity`；`packages/core/test/unit/runs-tasks.test.ts` |
| 邮箱 | `packages/core/test/unit/mailbox*.test.ts`（若不存在，新增 `mailbox-background.test.ts`）：后台与前台不共轮、合并保留 background |
| 提示词 | `packages/core/test/unit/context-assembly.test.ts`（`:227` 现有断言 `你是独立的个体，不是被动应答的工具` 需按 §4.6 改为新首句）、`system-prompt-reply-style.test.ts`、`system-prompt-prefix-stability.test.ts`：前台逐字节、后台段出现 / 缺席、task 版文案 |
| 任务 | `packages/core/test/integration/task-cards.test.ts`（后台不落卡）、`task-timeline-visibility.test.ts`、`supervisor-turns.test.ts`、`task-awaiting-input.test.ts` |
| 后台运行 | 新增 `packages/core/test/integration/background-runs.test.ts`：后台轮不落最终消息 / 不推状态；`send_message` 可见；后台任务结算唤醒后台轮；混合批前台优先；重试保留；后台轮不能写 workdir / 不能改前台任务 |
| 宿主事务 | `packages/core/test/integration/plugin-activation-notice.test.ts`：后台轮静默、有遗漏时 `send_message` |
| 媒体 | `packages/core/test/unit/media-delivery*.test.ts`（若无则新增）：后台抑制、前台不变 |
| 渲染 | `apps/desktop/src/renderer/src/lib/features/chats/*.test.ts`、`tasks/*.test.ts`、`sidebar/bot-active-tasks.svelte.test.ts` |

### 6.2 手工验收场景

1. 用户让 Bot 做一件事 → 前台任务：任务卡出现、状态行更新、结算一句结论（与今天完全一致）。
2. 插件配置变化（启用一个需要绑定的插件）→ 后台轮：对话无任何新消息；Bot 若发现未绑定，用 `send_message` 发一条提醒（可见）。
3. Bot 自己派后台任务（如「整理本周记忆」）→ 无任务卡、无状态行、无结算消息；任务 tab 可见「后台」标记；记忆已写入。
4. 后台任务需要拍板 → `ask_user` 提问卡出现在对话；用户回答后任务继续。
5. 后台任务失败 → 不弹失败横幅、不出现消息；结算后台轮决定重试或 `send_message` 告知。
6. 后台任务生成图片 → 不自动发到对话；任务结果里带路径；后台轮需要时用 `send_message` 发附件。
7. 后台任务运行中用户发消息 → 用户消息得到正常前台回复；后台结果不与前台回复同轮、不污染。
8. 重启应用 → 后台任务恢复执行 / 对账后仍是后台，结算不打扰用户。
9. 后台轮里尝试 `present` / `schedule` → 工具不存在（模型收到工具面缺失），不会产生卡片。
10. 审批：后台任务触发写权限审批 → 审批卡照常出现；批准后继续，拒绝后任务收到拒绝。

### 6.3 回归口径

- 所有现有前台测试不改断言即通过（除 `<self_management>` 文案测试需要按新文案更新）。
- 全量只在 P5 跑一次；偶发失败单跑复核。
- 不新增 `SKIP`；私有 PG 不可达时按既有规则 `SKIP postgres`。

## 7. 风险、边界与不做

| 风险 | 处置 |
|---|---|
| 模型在后台轮仍写最终文本 | 宿主硬抑制（不落库）+ 遥测 + 提示词；不依赖模型自觉 |
| 模型把该告诉用户的事也静默了 | 提示词明确「值得用户知道的结论要在对话里说」；后台段给出 `send_message` 唯一通道；P1 验收覆盖 |
| 后台任务无限自我续派、烧 token | 现有并发 / 每轮派单上限 / 任务时长与预算继续生效；P0 不新增自动链；P4 可加预算与频率上限 |
| 后台任务产生的文件用户不知道 | 任务 tab / 详情页可查；`send_message` 可带附件；结果里写路径 |
| 免打扰期间后台轮 `send_message` 打扰 | P0 保持既有模型判断；P4 可加宿主级免打扰门（不在本期） |
| 团队服务器 / 远程客户端不认识 `background` | shared 缺省 `false`，旧行与旧客户端按前台处理；私有仓投影补字段（§8 遗留） |
| 后台任务投递超限的最后告警可见 | 有意保留（宁可一次可见告警，不可静默丢失） |

明确不做：

- 不做「用户可配置后台任务开关」。
- 不做「后台事务单独的执行记录页面」。
- 不做后台事务的独立预算 / 配额（沿用现有 run / task 限制）。
- 不改变 `internal` 的语义与既有使用方。
- 不改变 quiet hours 对事件唤醒的停放。

## 8. 实施记录

| 日期 | 阶段 | 内容 / 决策 / 验收 |
|---|---|---|
| 2026-12-08 | 立项 | 完成现状梳理（提示词 / 任务 / 宿主触发 / UI），产出本文；未改动代码。 |
| 2026-12-08 | P0 | 契约与持久化完成：`runSchema` / `taskViewSchema` 增 `background: z.boolean().default(false)`；runs 模型加 `background bool01 NOT NULL DEFAULT 0`，spec `migrations-src/core/runs/0019_background.ts`（sqlite 19 / pg 3）经 `schema:generate` 生成 `packages/core/migrations/runs/0019_background.sql`；`RunsService` 的 RunRow / rowToRun / create / update / `listActiveTaskBots` 过滤落地；`TriggerBatch.background` + `canShareTurn` 首条异质即 false + merge / batchFromParts / refresh 保留；orchestrator 的 `deliverEventToBot`（含免打扰 payload 仅 true 写入与 `deliverParkedEvent` 透传）、`#startTurn`、`retryRun`、`#wakeWithTaskEntries`（全部任务后台才后台，混合为前台）、`#submitTurn` 优先级 1 全部透传。**偏差**：为满足 `taskViewSchema` 必填输出，P0 顺带在 `TaskHost.view()` 增加一行 `background` 只读投影（落卡 / 唤醒静默仍属 P1）。验收：`schema:generate:check`（1 文件 / 114 冻结哈希）与 `schema:parity`（main/runs/memory/wiki OK，PG SKIP）通过；定向 59 文件 735 例、core 单测 423 文件 5024 例、`@kepcup/core` typecheck 通过；独立审查无 P0/P1/P2 问题。 |
| 2026-12-08 | P1 | 运行时静默完成。提示词：`SELF_MANAGEMENT_RULES` 改写（合作关系 / 资产自我管理 / 汇报边界 / 结论回到对话 / 到点自检静默），新增 `BACKGROUND_CONTEXT_TURN` / `BACKGROUND_CONTEXT_TASK` 段（`<self_management>` 后，前台整段省略），`<trigger background="true">` + 宿主说明，任务简报后台版（无进度承诺、媒体不自动进对话）；**术语清理**：`CODING_TURN_RULES` / turn 平台规则里「派成后台任务」改为「任务（异步执行）」——这是除 `SELF_MANAGEMENT_RULES` 外前台提示词唯一的有意文本变化。工具面：`BACKGROUND_DENIED_TURN_TOOLS` / `BACKGROUND_DENIED_TASK_TOOLS` + `finalizeSurface`（策略与宿主 / MCP 合并之后过滤），后台轮 `send_message` 无 `mention_bot_ids` / 不解析正文 @，`skip_reply` 说明，`start_task.background`（后台轮强制 true、显式 false 忽略并说明），`inject_task` / `cancel_task` 仅后台任务（前台目标 `INVALID_INPUT`）。任务宿主：持久化 background、start / retry 不落卡、`#appendCard` 防御、后台写任务只允许 workspace（显式 / 默认 workdir 与 worktree 均拒绝）、retry 继承并重校验。编排：`backgroundRun` 驱动 prompt / trigger / 工具面；最终回复不落库并记 `background_suppressed_final_text`（仅长度）；narration / `last_progress` / 工具 `run.progress` 全抑制（后台任务仍写 `recordStatus` 供详情页）；`ProjectTurnCoordinator` 不再让后台轮推进项目组轮次。媒体：`suppressed` 结果 + `background_suppressed_media` 日志 + 不登记可见文件卡。验收：定向 15 文件 171 例、core typecheck、集成 188 文件 1403 例（审查者）；审查直接修正上述术语与项目组两处 P1。**记录未修（P3）**：§4.4.7 对账分组 key 未加后台位（混合批按 D153-7 前台合并）；静态平台规则仍点名已裁剪工具；媒体 `buildResponseTools → delivery.background` 仅单测覆盖；inkcop bridge 当前无编排调用点。 |
| 2026-12-08 | P2 | 宿主事务转为后台：插件启用 / 绑定变化通报 `{ internal: true, background: true }`（`bot-notice.ts` 正文改为「有未完成前置步骤才 send_message；全部就绪 / 已提醒过直接结束」）；环境安装 / 下载 / 技能导入 notifier `{ ...opts, background: true }`（`internal` 保留）；设置卡落定唤醒 `{ internal: true, background: true, settingResolved }`；看板 `start.ts` 的 `activeOf` 映射补 `background: view.background`（P3 指出的唯一生产接线缺口）。Profile / setup dismissed / watch / mail / im / scheduled / trigger / host_wake / handover 保持前台。验收：插件后台轮静默、缺失前提时唯一 `send_message` 可见、`skip_reply` 无可见消息 / 无 `run.progress`、免打扰停放后 payload 保留 background 且恢复仍后台；设置卡续跑只唤醒一轮；环境事件仍 internal 不可见且触发段 `background="true"`；看板经真实 start.ts 装配的后台任务不计数。定向 7 文件 63 例、core typecheck 通过；审查修正旧注释、恢复「只唤醒一轮」断言并补免打扰停放用例。 |
| 2026-12-08 | P3 | 渲染层静默与可见性：`visibleActiveRuns`（`task-view.ts` 纯函数 + `ChatSession` getter）只含前台 run，MessageList 的 turn/task 状态行与 VoiceModeBar「正在思考」改用它；`activeRuns` 保持完整，WorkdirSelector / BotMenu 安全控制未改。左栏徽标 `bot-active-tasks` 快照与 `task.updated` 增量均忽略 `background === true`。看板 `taskProjection` 后台任务不计 running / queued（`awaitingInput` 仍计入，全后台无提问返回 null）。任务详情 / Bot 任务 tab / TaskCard 加「后台」标记与说明；i18n zh-CN / en-US 同步。**遗留**：`start.ts` 的看板 `activeOf` 映射尚未透传 `background`（P2 补）；项目任务页行内标记与侧栏绿点未纳入本阶段（记录于 §8 遗留）。验收：desktop 113 例 + desktop-svelte 65 例 + core board 22 例通过；svelte-check 0 error；独立审查无 P0/P1/P2。 |
| 2026-12-08 | P4 | **延后（未实施）**：`schedules.background` / `triggers.background`、后台轮静默版 `schedule` / `offer_schedule`、Bot 自建 `app_start` 触发器的静默回执。原因：需要新的 main 迁移（公开清单冻结到 0090，下一条是 **0091**，不是执行文档预估的 0092）并联动 schedule / trigger 服务、工具重新注册与提示词，是「自我维护闭环」的独立切片；P0–P3 已覆盖任务与宿主事务的静默闭环，P4 可按本文 §5 P4 原方案在下一迭代直接实施。 |
| 2026-12-08 | P5 | 文档收口：新建 [docs/design/66-bot-background-transactions.md](../docs/design/66-bot-background-transactions.md)（D153：问题 / 决策 / 三概念 / I1–I10 / D153-1…12 / 模型 / 运行时 / 宿主事务 / 渲染层 / 遥测 / 术语 / 边界 / 风险 / 实现状态 / 修订）；design README 索引与决策表加 D153；dev/04 提示词模板（`<background_context>`）、上下文组装、Bot 如何发消息与术语；dev/02 Mailbox / 调度 / runs / TaskHost；dev/08 与 migrations-src/README 的 0019 现状与下一版本号（runs 0020 / PG 4）；design 02 上下文注入表、30 §3.3、38 §5.1、51 §15.8 交叉引用。P4 延后（理由见上）。最终验证：`pnpm typecheck` 通过、`pnpm lint` 通过、全量 `pnpm test` **1011 文件通过 / 3 跳过（1014）、11288 例通过 / 51 跳过（11339）**。**跨仓遗留**：闭源团队服务器 / 远程客户端若构造 `Run` / `TaskView` 字面量需补 `background: false`（shared 默认 false 保证旧行 / 旧 payload 可解析，旧客户端按前台处理）。 |
| 2026-12-08 | P6 | 遗留修复：① 对账分组 key 加后台位（`PendingWake.background`），`#flushPendingWakes` 前台组先唤醒、后台组随后；D153-7 收窄为「只有调用方直接传入混合 entries 才按前台」的防御语义。② `<background_context>` turn / task 两版显式列出被裁剪工具（turn 9 个 / task 8 个），并要求平台规则点名处按「不可用」处理。③ 侧栏 `runningBotIds` 在 core（`ActiveRunEntry.background`）与渲染层增量（`chat.svelte.ts` `#applyRunning` / `chat-team.svelte.ts` `applyRunning`）都过滤后台 run；后台终态不误删同 Bot 的前台标记。④ 项目任务页行内「后台」标记（复用 `task.backgroundBadge` / `task.backgroundHint`）。⑤ 新增 `buildResponseTools({ background }) → generate_image → delivery` 接线测试：后台 0 append / 0 upload / 0 onBotMessage + `background_suppressed_media`，前台对照真实投递。⑥ `delegation-tools` / `dispatch/delegation` / `project-turn` 注释的泛称「后台任务」清理为「任务（异步执行）/ 异步任务」。⑦ 后台 glob 写域在 `start` / `retry` 显式 `INVALID_INPUT`（含接续任务省略 `writes` 时继承来源写域），`start_task.writes` 描述同步；后台写任务只允许 `writes: true` + `cwd: 'workspace'`。⑧ 审查发现并修复既有 P1：`checkWritable` 异步门未 `await`，生成图片 / 语音的 D123 写域 / 只读 / claim 门可能晚于落盘；类型改为 `void | Promise<void>` + 落盘前 `await`，补 `media-tools` 异步拒绝测试。`inkcop bridge` 为同步 handoff，不产生 run / 批次，确认无需 background 编排改动。**偏差**：retry 拒绝语义与执行方案不同、后台 glob 写域不可用，记入 [DEVIATIONS DEV-160](../docs/dev/DEVIATIONS.md)。验收：定向 10 文件 **149 例通过**、`@kepcup/core` typecheck、`@kepcup/desktop` typecheck、根 `pnpm typecheck`、`pnpm lint` 通过；全量 `pnpm test` **1016 文件（1008 通过 / 5 失败 / 3 跳过）、11354 例（11293 通过 / 10 失败 / 51 跳过）**，10 例失败均为 5s 测试超时（`settings-mode` 1、`browser` 3、`memory` 2、`watch` 2、`permission-bridge` 2），与本次改动无调用关系；按约定单跑这 5 个文件 **90/90 通过**，判定为满载并发（1016 workers）下的环境抖动。独立审查无 P0/P1/P2；P3 记录：跨对账轮次 mailbox FIFO、提示词列表未由常量派生、`recordFile` 同类异步错配、工作台忙闲复用 `runningBotIds`、`#wakeWithTaskEntries` 混合批防御无直接测试。 |
