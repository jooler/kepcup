# 66 Bot 独立个体与后台事务（Background Transactions）

> 状态：**P0–P3、P5 与 P6 遗留修复已实施；P4（后台定时 / 触发器）延后（2026-12-08）** · 决策：**D153** · 设计依据：[02 执行模型](02-execution.md)、[03 Bot](03-bot.md)、[30 对话轮与任务](30-supervisor-and-tasks.md)（§3.3 / §6.1）、[38 对话内设置](38-conversational-settings.md)（§5.1）、[51 插件系统](51-plugin-system.md)（§15.8）、[dev/04 Agent 运行时](../dev/04-agent-runtime.md) · 执行方案：[todo/bot-independence-and-background-transactions.md](../../todo/bot-independence-and-background-transactions.md)
>
> **D154 修订（2026-12-11）**：Bot 有了跨对话持久的 Bot Home（[67](67-bot-home.md)）。D153-11 的后台写任务规则改为默认 `cwd: 'home'`、允许显式 `cwd: 'workspace'`，仍禁 workdir / worktree / glob 写域；§7.3 / §8 的 workspace-only 措辞按此理解。

**定位**：把「Bot 是独立个体」从提示词里的态度落成运行时语义——`runs.background = 1` 的事务照常执行、照常占并发与预算、照常受审批 / 沙箱 / 写租约约束，但对用户**在对话里完全静默**；只有 Bot 显式升级（`send_message` / `ask_user` / 审批卡）才会出现在对话里。默认前台：未显式标记的 run / 批次 / 任务运行时行为不变（提示词中 `SELF_MANAGEMENT_RULES` 与派单术语按要求改写，见 §7.1）。

## 1 问题

用户 2026-12-08 的要求（原话要点）：

> Bot 是独立的个体：自行管理自己的记忆、Wiki、任务等，与用户是合作关系；需要告知用户的内容在与用户的对话中反馈，自我维护、检查的任务不需要向用户展示。① Bot 拉起的任务要能标记为后台任务，后台任务静默运行，在与用户的对话中不做任何反馈，除非出现状况需要用户协助或决策，Bot 再主动发消息；② 应用触发的 Bot 事务（例如修改 Bot 的插件配置后主动触发 Bot 了解插件状态）要标记为后台事务，Bot 在思考、拉任务时都静默，并明确告知 Bot 当前事务是后台的，除非 Bot 主动发消息，用户看不到任何反馈。

现有「静默」机制都停在**消息层**，没有 run 级的后台概念：

| 机制 | 作用层 | 缺口 |
|---|---|---|
| `internal: true` / `INTERNAL_SYSTEM_EVENTS` | 只隐藏触发消息 | 它触发的对话轮仍是普通前台轮：状态句会显示，最终回复会自动落成聊天消息（除非模型自己 `skip_reply`） |
| `skip_reply` | 轮 / 任务 | **依赖模型自觉**；模型不调用就会发消息 |
| `isVisibleToUser` / `userVisibleFilter` | 消息读路径 | 只过滤指定消息，不阻止状态句、最终回复、任务卡 |
| `task_event` + `owner_bot_id` | 任务私有时间线 | 任务卡、状态行、结算唤醒仍会露脸 |
| 免打扰停放（`quiet_hours`） | 事件唤醒 | 只延迟，不静默 |
| `task.updated` / `run.progress` | 界面推送 | 后台活动的思考与执行过程照样可见 |

后果是自我维护、自检、整理这类事务会以任务卡、状态行、进度和结算消息打扰用户；宿主事件（插件配置变化、环境安装、设置卡落定）也会触发一轮前台回复。反过来，`<self_management>` 原有文案还要求「到点自检并汇报」，与「自我维护不打扰」方向相反。

## 2 决策

**后台是 run 级属性 `background: boolean`，不是新的 `triggerReason`，与消息级 `internal` 正交；默认前台。**

- `runs.background = true` 的 turn / task 照常执行、照常占并发与预算，但不产生任何面向用户的输出。
- `internal`（触发消息是否展示）与 `background`（整轮是否静默）互不推导：监看 / 邮件 / IM 是 internal 但必须前台回复；插件通报是 internal 且后台。
- 既有 `trigger_reason = 'background'` 不变，仍只用于后台 loop / subagent，与本文的 `background` 列无关。

## 3 三个概念

| 概念 | 定义 |
|---|---|
| **后台事务（background run）** | `runs.background = 1` 的 turn / task。照常执行、照常占并发与预算，但不产生任何面向用户的输出：无状态句、无任务卡、无进度、无最终消息、无结算转述。 |
| **显式升级（escalation）** | 后台事务唯一能让用户看到的通道：对话轮的 `send_message` / `ask_user`、任务的 `ask_user`、审批卡。它是 Bot 的主动选择，不是系统反馈。 |
| **前台事务** | 现有行为：任务卡、状态行、结算转述、媒体自动投递等，逐字节不变。 |

## 4 不变量

| 编号 | 不变量 |
|---|---|
| **I1** | 后台 run 默认不产生用户可见消息、不推状态、不显示任务卡；对话区看不到它「正在思考 / 正在执行」（侧栏绿点与项目任务页的处理见 §7.4 / §7.3）。 |
| **I2** | 只有显式升级通道能让用户看到；其余会产生用户可见卡片的工具在后台 run 里不注册。 |
| **I3** | 后台轮里 `start_task` 只能派后台任务；**不允许降级为前台**。需要用户知道时用 `send_message`。 |
| **I4** | 后台批与前台批**永不同轮**（合并、吸收、缓冲都适用）。 |
| **I5** | 后台任务结算唤醒后台轮；前台任务结算唤醒前台轮；对账按后台位分组、前台组先唤醒；只有调用方直接给出混合批时才按前台（D153-7 防御语义，不能吞掉用户期待的报告）。 |
| **I6** | 审批卡、`ask_user` 提问卡永远可见（用户必须操作）。 |
| **I7** | `background` 持久化在 run 行；重试、对账、重启后不丢（`continues_task_id` 接续是新任务行，后台位由派单方重新指定）。 |
| **I8** | 权限 / 审批 / 沙箱 / 写域 / 并发语义完全不变；后台不是「特权模式」。 |
| **I9** | 任务结果仍 at-least-once；后台任务不因静默而跳过消费标记与对账。 |
| **I10** | 默认前台：所有未显式标记的 run / 批 / 任务行为与今天一致。 |

## 5 关键决策

| 编号 | 决策 | 理由 |
|---|---|---|
| **D153-1** | 字段名用 `background: boolean`，落在 `runs` 行；不用 `visibility` 枚举 | 二态足够；迁移与类型改动最小。 |
| **D153-2** | `internal`（消息级）与 `background`（run 级）**正交**，不互相推导 | 监看 / 邮件 / IM 是 internal 但必须前台回复；插件通报是 internal 且后台。 |
| **D153-3** | 前台轮里的 `start_task` 默认 `background: false`；后台轮强制 `true` | 用户交代的事必须可见；自我维护默认静默。 |
| **D153-4** | 后台轮不注册 `present` / `schedule` / `offer_schedule` / `delegate_to_bot` / `relay_to_bot` / `message_bot` / `cancel_delegation` / `update_delegation` / `list_delegations` / `propose_handover` / `widget_publish` / `widget_craft` / `settings_change` / `inspect_task_process` | 这些都会直接产生用户可见卡片或跨 Bot 链；需要用户决定时用 `ask_user` / `propose_profile_change`。 |
| **D153-5** | 后台任务不注册 `send_message` / `present` / `schedule` / `offer_schedule` / `widget_publish` / `widget_craft` / `settings_change` / `message_bot` / `delegate_to_bot` / `relay_to_bot` / `cancel_delegation` / `update_delegation` / `list_delegations` / `propose_handover` 及分组负责人写操作（`create_group_member` / `delete_group_member` / `set_member_workdir` / `set_member_plugins` / `enable_member_plugin`），并抑制生成媒体自动投递 | 任务的结果只交回后台轮；媒体留在 workspace，由结算轮决定是否 `send_message`；跨员工工具与阻塞确认卡的写操作一并防御性摘除。 |
| **D153-6** | 后台任务结算唤醒后台轮；成功但结果为空（`skip_reply`）照旧不唤醒 | 保留「必有结算」不变量，又不打扰用户。 |
| **D153-7** | 对账唤醒按 (botId, conversationId, background) 分组，**前台组先唤醒**、后台组随后；只有调用方直接给出混合 entries（不再由对账分组产生）时才按**前台**处理 | 前台结果不能被后台静默轮拖后；防御路径下前台的用户期待优先，后台结果被一起转述是可接受的。 |
| **D153-8** | 后台属性不改变免打扰语义：事件仍按现状在 `quiet_hours` 内停放（恢复后保留 `background`），任务结算仍不停放；后台任务本身照常启动 | 免打扰针对「主动打扰」，不是「后台算力」；不引入第二套调度规则。 |
| **D153-9** | 后台任务允许 `ask_user`；后台轮允许 `ask_user` / `propose_profile_change` | 这两类本质是「需要用户决策」，符合用户要求。 |
| **D153-10** | 后台任务的「后台」属性在任务详情 / 任务 tab 可见（带标记），只是不进对话 | 保留透明性与可取消能力，不违背「不反馈」。 |
| **D153-11** | 后台任务**不得写用户工作目录**：`writes` 非 false 时默认 `cwd: 'home'`（Bot 自己的文件夹，D154），允许显式 `cwd: 'workspace'`；`cwd: 'workdir'`、worktree 与 glob 写域直接拒绝 | 自我维护不应悄悄改用户代码；需要的脚本 / 缓存留在 Bot Home，需要改代码时后台事务用 `send_message` 告知，由用户在对话里派前台任务。 |
| **D153-12** | 后台轮只能 `inject_task` / `cancel_task` **后台任务**；对前台任务操作返回 `INVALID_INPUT` | 否则后台事务会悄悄改用户看得见的任务卡，违背静默与预期。 |

## 6 模型

### 6.1 `runs.background`

- 逻辑 schema（`packages/core/schema/model.ts` 的 `runs` 表）新增列：

  ```ts
  { name: 'background', type: 'bool01', notNull: true, default: { kind: 'literal', value: 0 } }
  ```

- 不可变 spec：`migrations-src/core/runs/0019_background.ts`（`versions: { sqlite: 19, postgres: 2 }`，`addColumn`）。生成物 `packages/core/migrations/runs/0019_background.sql` 带 `@generated` 头，不手改。这是 `migrations-src` 的第一条真实 spec；下一次 runs SQLite 迁移是 0020、PostgreSQL 是 3。
- 领域层（`packages/core/src/domain/runs.ts`）：`RunRow.background: number`，`rowToRun` 映射为 `background: row.background === 1`；`create()` 入参含 `background?: boolean`（缺省 false）；`update()` patch 含 `background?: boolean`（内部使用，不暴露 RPC）。
- 左栏徽标查询 `listActiveTaskBots()` 加 `and background = 0`：后台任务不计入 Bot 的「进行中任务数」。

### 6.2 邮箱与触发批

- `TriggerBatch` 增 `background?: boolean`（缺省 / false = 前台）。不新增 `TriggerPart.background`：整批同质。
- `canShareTurn(a, b)` 的第一条规则：`(a.background === true) !== (b.background === true) → false`；后台批与前台批在合并、吸收、缓冲三条路径上都不共轮（I4）。
- `mergeTriggerBatches()` / `batchFromParts()` / `refreshTriggerBatch()` / 重试重建批都保留 `background`。

### 6.3 投影与生命周期

- `Run.background: boolean`、`TaskView.background: boolean`（shared 的 `runSchema` / `taskViewSchema` 均为 `z.boolean().default(false)`，解析输入可省略、输出必填）。
- **持久化**：`background` 是 run 行列，不是内存标记。
- **重试 / 续接**：失败轮重试重建批时取 `background: original.background`；任务重试继承 `task.background` 并重新过写目录 / worktree / 写域校验。`continues_task_id` 接续会新建任务行，`background` 由派单方决定（后台轮强制 `true`，前台轮缺省 `false`），不从来源任务继承。
- **免打扰 payload**：`deliverEventToBot(..., { background: true })` 在 `quiet_hours` 内停放时只写 `background: true`（旧 payload 无该字段按前台），恢复投递时透传。
- **对账**：任务终态条目仍按原 at-least-once 语义投递 / 消费；对账按 (botId, conversationId, background) 分组，前台组先唤醒、后台组随后，每组批次携带自己的 `background`。只有调用方直接传入混合 entries（不再由对账分组产生）时，唤醒批的 `background` 才取「所有结算任务都是后台」——任一前台任务即前台（D153-7 防御语义）。
- **兼容**：旧行、旧客户端、团队服务器旧投影缺字段时一律按 `false`（前台）解析。

## 7 运行时

> 本节按运行时职责分节；执行方案的 §4.4 / §4.5 / §4.6 / §4.7 / §4.9 依次对应本文 §7.4 / §7.3 / §7.1 / §7.2 / §7.5（代码注释里引用的「设计 66 §4.7」即工具面一节）。

### 7.1 提示词

| 位置 | 内容 |
|---|---|
| `<background_context>`（`system-prompt.ts`，位置在 `<self_management>` 之后、`<user_profile>` 之前） | turn / task 两版。turn 版说明「本轮是后台事务、用户看不到过程 / 状态 / 最终回复；不发状态句、不用 present；需要用户知道 / 协助 / 决定时才 `send_message` / `ask_user`；失败先自行修复；自我维护不打扰」；task 版说明「用户看不到任务卡 / 过程 / 结果；不写汇报、没有 `send_message` / `present`；需要决定用 `ask_user`；无内容交回时 `skip_reply`」。两版都**显式列出本工具面没有的工具**（turn：`message_bot` / `delegate_to_bot` / `relay_to_bot` / `cancel_delegation` / `update_delegation` / `list_delegations` / `propose_handover` / `inspect_task_process` / `present` / `schedule` / `offer_schedule` / `widget_publish` / `widget_craft` / `settings_change`；task：`send_message` / `message_bot` / `delegate_to_bot` / `relay_to_bot` / `cancel_delegation` / `update_delegation` / `list_delegations` / `propose_handover` / `present` / `schedule` / `offer_schedule` / `widget_publish` / `widget_craft` / `settings_change`），并要求平台规则里点名这些工具的地方按「不可用」处理；静态平台规则本身不裁剪，靠该段覆盖。**前台 run 整段省略（其余段不受影响）。** |
| `<self_management>` 改写 | 首条改为「你是独立的个体，与用户是合作关系，不是被动应答的工具」；补「资产由用户赋予、由你打理」「需要用户知道 / 决定 / 协助的事在对话里说清楚；自我维护、自检、巡视、整理自己做，过程与结果不必展示」「值得用户知道的结论要回到对话里说」；「到点自检并汇报」改为「到点自检；有值得用户知道的结论才在对话里说，否则静默处理」。turn / task 共用。 |
| 触发段 | `buildTriggerSegment({ background })` 输出 `<trigger reason="…" background="true">`，段末追加宿主说明：「本轮是后台事务——用户看不到你的过程与最终回复。需要用户知道或决定时才用 send_message / ask_user 主动说一句；其余直接完成并结束。」 |
| 任务简报 | `buildTaskBriefSegment` 按 `brief.task.background` 切换：后台版不承诺进度可见，明确「用户看不到任务卡、过程状态与结果；结果只交回后台对话轮；需要决定用 `ask_user`；生成媒体不会自动进对话，文件留在 workspace，需要用户看到时在结果里写路径」。前台版保持原文。 |
| 工具面旗标 | `hasSettingsTools` / `hasSettingsChangeTool` / `hasPluginTools` / `hasAskUserTool` / `hasCodemodeTool` / `hasMailSetup` 等由 orchestrator 按裁剪后的 `finalToolNames` 推导；`present` 没有单独的提示词旗标（可用性由工具面本身表达）。 |

ACP 外部智能体走自己的 `buildAgentSessionPrompt` / `buildAgentRunContext`（不注入 `<background_context>`）；后台任务的无卡、无媒体投递、静默结算由**宿主层**保证，不依赖 ACP 提示词。

### 7.2 工具面

装配点 `buildResponseTools({ identity, deps, background })`，在宿主工具合并与策略过滤之后由 `finalizeSurface` 统一过滤；常量 `BACKGROUND_DENIED_TURN_TOOLS` / `BACKGROUND_DENIED_TASK_TOOLS` 集中列出并由测试钉住。

| | 后台轮（turn） | 后台任务（task） |
|---|---|---|
| 不注册 | `present`、`schedule`、`offer_schedule`、`delegate_to_bot`、`relay_to_bot`、`message_bot`、`cancel_delegation`、`update_delegation`、`list_delegations`、`propose_handover`、`widget_publish`、`widget_craft`、`settings_change`、`inspect_task_process` | `send_message`、`present`、`schedule`、`offer_schedule`、`widget_publish`、`widget_craft`、`settings_change`、`message_bot`、`delegate_to_bot`、`relay_to_bot`、`cancel_delegation`、`update_delegation`、`list_delegations`、`propose_handover`、`create_group_member`、`delete_group_member`、`set_member_workdir`、`set_member_plugins`、`enable_member_plugin` |
| 保留 | `send_message`（唯一升级通道）、`ask_user`、`propose_profile_change`、`start_task` / `inject_task` / `cancel_task` / `list_tasks`、只读设置工具（`settings_search` / `settings_read`）、记忆 / Wiki / 技能、能力两件套、`skip_reply` | `ask_user`、`propose_profile_change`、`remember` / Wiki / 技能、只读设置工具（`settings_search` / `settings_read`）、`generate_*`（投递被抑制）、`skip_reply`、正常执行工具 |

- 提示词同步：`<background_context>` 的 turn / task 两版显式列出上表工具，并声明平台规则里点名它们的地方按「不可用」处理；静态平台规则不裁剪，由该段覆盖（见 §7.1）。
- `send_message`（后台轮）：描述改为「后台事务中这是唯一能主动告知用户的通道：只有需要用户知道结论、协助或决定时才用；只写结论和需要他做什么，不要写过程。」不提供 `mention_bot_ids`，正文里的 `@` 按普通文本处理、不触发其他 Bot（避免后台事务悄悄拉起跨 Bot 链）。
- `start_task` 增 `background?: boolean`。描述：「你自己发起的维护 / 检查 / 整理，用户不需要看到过程与结果时填 true……用户交代的事不要填 true。需要用户知道时在后台轮用 send_message 主动说。」后台轮里强制 `true`；显式传 `false` 被忽略并在工具结果里说明。`writes` 的描述注明后台任务不支持 glob 写域，只能 `writes: true` + `cwd: 'home'`（默认，D154）或 `'workspace'`（见 §7.3）。
- `inject_task` / `cancel_task` 在后台轮里只接受 `background === true` 的目标任务；前台任务返回 `INVALID_INPUT`（D153-12）。`list_tasks` 仍可列出全部（只读）。
- 后台任务的生成媒体（`generate_*`）：`media-delivery` 返回 `suppressed: true`，不落消息、不登记可见文件卡，工具结果告诉模型「文件在 `<path>`，需要用户看到时在结果里写明路径」。
- 术语清理：`start_task` 描述与派单相关的平台规则里把「异步执行、不阻塞本轮」说成「后台任务」的措辞改为「任务 / 异步执行」；`delegation-tools`（`delegate_to_bot` / `cancel_delegation`）与 `dispatch/delegation.ts` 的委派文案、`dispatch/project-turn.ts` 的注释也已按同一口径清理；「后台任务」只表示 `background: true`。

### 7.3 任务

- `TaskHost.start` 持久化 `background`；后台任务**不追加任务卡**（`#appendCard` 入口再有防御 `if (task.background) return;`）。
- 后台**写任务**：默认 `cwd: 'home'`（D154），允许显式 `cwd: 'workspace'`；显式 `cwd: 'workdir'`、worktree、或默认解析落到 workdir 的写任务直接拒绝，错误文案说明「后台任务不能写用户工作目录；需要改文件请先告知用户，由对话轮派前台任务」（D153-11；写任务按 `declaration.writes === true` 判定，glob 写域在后台单独拒绝）。写域（glob）任务在后台不可用：D123 的写域要求任务 cwd 为绑定工作目录，与后台只允许 home / workspace 冲突；`start` / `retry` 对后台 + glob 写域直接返回 `INVALID_INPUT`，文案明确「后台任务不支持写域（writes 传 glob 数组）……请改用 writes: true + cwd: "home" / "workspace"，或由对话轮派前台任务」，`start_task` 的 `writes` 描述也注明该限制（见 [dev/DEVIATIONS.md](../dev/DEVIATIONS.md) DEV-160）。
- 后台任务**禁止 `isolation: 'worktree'`**：worktree 结算的「应用到工作目录」卡是用户可见旁路。
- `TaskHost.retry` 继承 `background` 并重新校验上面的写目录 / worktree / 写域规则；新规则下不再合法时直接返回 `INVALID_INPUT`（不创建新任务），由调用方在前台重新派单。这是对执行方案「按普通失败结算并说明」的有意偏差（让调用方拿到明确错误、不制造一个必然失败的任务），记在 [dev/DEVIATIONS.md](../dev/DEVIATIONS.md) DEV-160。
- 终态条目、消费标记、对账、`deliveries` 计数、`task_result_undelivered` 最后告警全部不变。后台任务的状态仍写 `runs.last_progress`（任务详情页可查），只是不推 `run.progress`、不进对话。
- `TaskView.background` 随 `tasks.get` / `tasks.listByBot` / `tasks.listByProject` / `task.updated` 返回；不新增 RPC。
- 项目任务页（项目组「任务」页）照常列出后台任务，并在每行标题后显示「后台」标记（`isBackgroundTask` + i18n `task.backgroundBadge`，悬停说明 `task.backgroundHint`），与 Bot 任务 tab 的行内标记同款；说明文案与任务详情页一致。

### 7.4 编排

- `#executeRun` 计算 `backgroundRun = isTask ? exec.task.background === true : batch.background === true`，驱动系统提示词、触发段与工具面。
- **最终回复**：后台轮不落库；即使模型仍写了最终文本，宿主硬抑制并记结构化日志 `background_suppressed_final_text`（只记 runId / 字符数，不记正文）。前台轮行为不变。
- **状态 / 进度**：后台轮运行中不推 `run.progress.narration`、不写 `runs.last_progress`（结算时按对话轮既有规则清空）；后台任务仍 `recordStatus` 供详情页，但不 `publish('run.progress')`。D147 语音遥测的事件订阅保留，只抑制展示。
- **项目组**：后台轮不推进项目组轮次（`ProjectTurnCoordinator.onRunSettled` 对 `background` 直接返回），不计入「已回应」，避免宿主事务让其他成员的回合被误判为已回答。
- **调度优先级**：后台批按 1（与定时 / 事件同级），不与用户消息争 0。
- **侧栏运行指示**：`Orchestrator.runningBotIds` 跳过 `background` 的 active run；渲染层的 `run.status` 增量（`chat.svelte.ts` 的 `#applyRunning` / `chat-team.svelte.ts` 的 `applyRunning`）同样忽略后台 run（含其终态，避免误删同 Bot 的前台标记）；后台事务进行中不亮侧栏绿点（用户不在等它）。工作台忙闲复用同一 `runningBotIds`（`workbench-model.ts` 的 `runningBotSet` → `TodoPane`），后台事务同样不计入。
- **结算唤醒**：`#wakeWithTaskEntries` 查每个结算条目的任务行，全部 `background` 才以 `background: true` 投递。对账（`#reconcile` / `#flushPendingWakes`）按 (botId, conversationId, background) 分组，前台组先唤醒、后台组随后；只有调用方直接传入混合 entries（不再由对账分组产生）时，才按「任一前台即前台」处理（D153-7 防御语义）。对账重投沿用同一规则。
- **签收 / 重试**：失败轮重试重建批保留 `background`；后台轮重试仍是后台轮。

### 7.5 宿主事务（P2）

| 触发源 | D153 处置 |
|---|---|
| 插件启用 / 绑定变化通报（`plugins/bot-notice.ts` → `start.ts`） | `deliverEventToBot(..., { internal: true, background: true })`；通报正文改为「有遗漏才用 `send_message` 提醒；全部就绪直接结束」 |
| 环境安装 / 下载 / 技能导入通报（`start.ts` environment notifier） | `{ ...opts, background: true }`（`internal` 保留） |
| 设置卡落定后唤醒（`settings/host.ts` → `start.ts`，含应用 / 关闭 / 重开会话自动复查） | `{ internal: true, background: true, settingResolved }`；续跑静默，需要用户知道时由 Bot `send_message` |
| Profile 修改结果、任务缺设置卡被关闭、管家 / 移交 / 委派结果、网页监看、邮件 / IM、定时任务、宿主唤醒、消息编辑 | 保持前台 |

免打扰停放 job 的 payload 增可选 `background: true`（仅 true 时写入，旧 payload 兼容）；恢复投递时透传。投递失败日志带 `background` 字段便于排查。

### 7.6 渲染层（P3）

- `visibleActiveRuns`（`task-view.ts` 纯函数 `visibleActiveRunsOf` + `ChatSession` getter）只含前台 run；`MessageList` 的对话轮 / 任务状态行与 `VoiceModeBar` 的「正在思考」用它。`activeRuns` 保持完整：`WorkdirSelector` / `BotMenu` 等安全控制仍按完整集合禁用（这是控制，不是反馈）。
- 左栏 Bot「进行中任务」徽标：后端 `listActiveTaskBots` 过滤；渲染层 `bot-active-tasks` 的快照与 `task.updated` 增量都忽略 `background === true`。
- 看板 `board-service` 的 attention：后台任务不计 running / queued；`awaitingInput` 仍计入（提问卡是用户要处理的升级），全后台且无提问时返回 null。
- 任务 tab / 任务详情：`TaskView.background` 为真时显示「后台」标记（i18n `task.backgroundBadge`，zh-CN「后台」/ en-US「Background」）与说明「这是 Bot 自己发起的后台任务，过程不影响对话」；`TaskCard` 也对旧对话里残留的后台任务卡显示同一防御性标记。
- 不新增设置开关：后台是 Bot / 宿主的行为，用户无需配置。

### 7.7 遥测

- `{ event: 'background_suppressed_final_text', runId, chars }`：后台轮最终文本被抑制时记录，不含正文。
- `{ event: 'background_suppressed_media', taskId, files }`（`files` 是数量）：后台任务媒体投递被抑制时记录。
- 不新增 RPC / 设置条目；不把消息正文或凭据写入日志。

## 8 术语

- **后台任务 / 后台事务**：`background = true` 的 run，静默、不给用户任何反馈。
- **「后台任务模型」不变**：reflection / summary / consolidation 等整理 loop 用的模型仍叫「后台任务模型」，不在本次改名。
- **异步任务不再称后台任务**：`start_task` 表示「异步执行、不阻塞本轮」时统一写「任务 / 异步执行」；「后台任务」只留给本决策（`background = true`），避免模型把两者混为一谈。提示词、`start_task` 描述、`delegation-tools`（`delegate_to_bot` / `cancel_delegation`）、`dispatch/delegation.ts` 的委派文案与 `dispatch/project-turn.ts` 的注释已按此口径清理；其余「后台任务」均指本决策的 `background = true` 或既有「后台任务模型」（模型层术语，不改名）。

## 9 边界与非目标

- **不改审批 / 授权 / 无人值守 / 沙箱 / 写租约**：后台事务不自动批准任何操作，审批卡照常弹出；写域、租约、并发、预算照常生效。
- **后台不是特权模式**：不因静默绕开任何安全门。
- **不改变免打扰**：`quiet_hours` 对事件唤醒的停放不变；任务结算仍不受停放约束。
- **不做**：后台事务可视化面板、后台事务独立预算 / 配额、用户可配置的后台开关。
- **不改 `internal` 语义**与既有使用方。
- **P4 延后**：`schedules.background` / `triggers.background`、后台轮重新注册静默版 `schedule` / `offer_schedule`、Bot 自建 `app_start` 触发器的静默回执。本期只覆盖任务与宿主事务。
- **ACP**：不给外部智能体新增提示词段；无卡、无媒体、静默结算由宿主保证。

## 10 风险与处置

| 风险 | 处置 |
|---|---|
| 模型在后台轮仍写最终文本 | 宿主硬抑制（不落库）+ 遥测 + 提示词；不依赖模型自觉。 |
| 模型把该告诉用户的事也静默了 | 提示词明确「值得用户知道的结论要在对话里说」；后台段给出 `send_message` 唯一通道；验收覆盖「有遗漏时主动提醒」。 |
| 后台任务无限自我续派、烧 token | 现有并发 / 每轮派单上限 / 任务时长与预算继续生效；本期不新增自动链；P4 可加预算与频率上限。 |
| 后台任务产生的文件用户不知道 | 任务 tab / 详情页可查；`send_message` 可带附件；任务结果里写路径。 |
| 免打扰期间后台轮 `send_message` 打扰 | 本期保持既有模型判断；P4 可加宿主级免打扰门（不在本期）。 |
| 团队服务器 / 远程客户端不认识 `background` | shared 缺省 `false`，旧行与旧客户端按前台处理；若其代码手工构造 `Run` / `TaskView` 字面量，需补 `background: false`（见 §11 已知遗留）。 |
| 后台任务投递超限的 `task_result_undelivered` 可见 | 有意保留：宁可一次可见告警，不可静默丢失。 |

## 11 实现状态

| 阶段 | 状态 | 内容 |
|---|---|---|
| **P0 契约与持久化** | 已实施 | shared `background` 默认 false；runs 0019（SQLite 19 / PG 2）与生成 SQL；`RunRow` / `rowToRun` / `create` / `update` / `listActiveTaskBots`；`TriggerBatch.background` + `canShareTurn` + 合并 / 重建保留；`deliverEventToBot`（含免打扰 payload）、`#startTurn`、失败重试、`#wakeWithTaskEntries`、调度优先级透传。 |
| **P1 运行时静默** | 已实施 | `SELF_MANAGEMENT_RULES` 改写；`BACKGROUND_CONTEXT_TURN` / `BACKGROUND_CONTEXT_TASK`；`<trigger background="true">` + 宿主说明；任务简报后台版；`BACKGROUND_DENIED_*` + `finalizeSurface`；`start_task.background`；后台轮 `send_message` 无 mention / 不解析 `@`；`inject_task` / `cancel_task` 仅后台任务；任务无卡、写目录与 worktree 限制、retry 继承；最终回复 / narration / `last_progress` / `run.progress` 抑制；后台轮不推进项目组轮次；媒体抑制与两条遥测。 |
| **P2 宿主事务标记** | 已实施 | 插件激活通报、环境通报、设置卡落定唤醒改为 `background: true`；免打扰 payload 保留标记；看板 `activeOf` 透传 `background`。 |
| **P3 渲染层** | 已实施 | `visibleActiveRuns` 过滤状态行 / 语音模式；左栏徽标快照与增量忽略后台；看板 attention 过滤；任务详情 / 任务 tab「后台」标记与说明；i18n 双语。 |
| **P4 后台定时 / 触发器** | **延后** | `schedules.background` / `triggers.background`、后台轮静默版 `schedule` / `offer_schedule`、Bot 自建 `app_start` 触发器静默回执。 |
| **P5 文档与收口** | 已实施 | 本文、README 索引与决策表、dev/02、dev/04、dev/08、design/02 上下文注入表、30 / 38 / 51 §15.8 交叉引用、migrations-src/README 示例版本。 |
| **2026-12-08 遗留修复（P6）** | 已实施 | 对账唤醒按 (botId, conversationId, background) 分组、前台组先唤醒，D153-7 收窄为直接混合 entries 的防御语义；`<background_context>` turn / task 两版显式列出本工具面没有的工具并要求平台规则点名处按「不可用」处理；侧栏 `runningBotIds` 在 core 与渲染层增量（`chat.svelte.ts` / `chat-team.svelte.ts`）都过滤后台 run（绿点不因后台事务亮），项目任务页补行内「后台」标记；`delegation-tools` / `dispatch/delegation` 的泛称「后台任务」清理为「任务（异步执行）/ 异步任务」；后台 glob 写域在 `start` / `retry` 补明确拒绝文案与 `start_task.writes` 描述；retry 的既有拒绝语义（直接 `INVALID_INPUT`、不创建新任务）与执行方案的偏差记录为 DEV-160。 |

**关键文件**

- 契约与存储：`packages/shared/src/domain/types.ts`、`packages/core/schema/model.ts`、`migrations-src/core/runs/0019_background.ts`、`packages/core/migrations/runs/0019_background.sql`、`packages/core/src/domain/runs.ts`、`packages/core/src/scheduler/mailbox.ts`。
- 运行时：`packages/core/src/dispatch/orchestrator.ts`、`packages/core/src/dispatch/tasks.ts`、`packages/core/src/dispatch/delegation.ts`、`packages/core/src/dispatch/project-turn.ts`、`packages/core/src/agent/context/system-prompt.ts`、`packages/core/src/agent/context/conversation.ts`、`packages/core/src/tools/index.ts`、`packages/core/src/tools/task-tools.ts`、`packages/core/src/tools/delegation-tools.ts`、`packages/core/src/tools/media-delivery.ts`。
- 宿主事务与看板：`packages/core/src/plugins/bot-notice.ts`、`packages/core/src/start.ts`、`packages/core/src/settings/host.ts`、`packages/core/src/board/board-service.ts`。
- 渲染层：`apps/desktop/src/renderer/src/lib/features/tasks/task-view.ts`、`apps/desktop/src/renderer/src/lib/stores/chat.svelte.ts` / `chat-team.svelte.ts`（侧栏绿点的增量过滤）、`apps/desktop/src/renderer/src/lib/stores/chat-session.svelte.ts`、`apps/desktop/src/renderer/src/lib/features/chats/MessageList.svelte`、`apps/desktop/src/renderer/src/lib/features/chats/VoiceModeBar.svelte`、`apps/desktop/src/renderer/src/lib/features/sidebar/bot-active-tasks.ts` / `bot-active-tasks.svelte.ts`、`apps/desktop/src/renderer/src/lib/features/tasks/TaskCard.svelte` / `TaskRunView.svelte`、`apps/desktop/src/renderer/src/lib/features/project/ProjectTasksView.svelte`、`apps/desktop/src/renderer/src/lib/features/right-panel/BotTasksPanel.svelte`。

**已知遗留**（不改变本决策的结论）

- **后台写域（glob）仍不可用**：D123 的写域要求任务 cwd 为绑定工作目录，与 D153-11「后台写任务只写 Bot 自己的 home / workspace」冲突。`start` / `retry` 已对后台 + glob 写域返回带处置建议的 `INVALID_INPUT`，`start_task` 的 `writes` 描述也写明限制；后台写任务只能 `writes: true` + `cwd: 'home'`（默认）或 `'workspace'`。这是有意保留的边界，记在 [dev/DEVIATIONS.md](../dev/DEVIATIONS.md) DEV-160。
- **retry 的拒绝语义与执行方案不同**：执行方案写「按普通失败结算并说明」，实现改为新规则下不再合法时直接返回 `INVALID_INPUT`、不创建新任务（由调用方在前台重新派单）。有意偏差，理由见 [dev/DEVIATIONS.md](../dev/DEVIATIONS.md) DEV-160。
- **跨仓字面量**：闭源团队服务器 / 远程客户端若手工构造 `Run` / `TaskView` 字面量，仍需补 `background: false`；这些仓不在公开 checkout，公开仓无法验证或修改（shared 的 `z.boolean().default(false)` 只覆盖解析输入可省略的情形）。

## 12 后果与修订

- **修订 [30](30-supervisor-and-tasks.md) §3.3 / §6.1**：任务可标记 `background`，无卡、静默、结算唤醒后台轮；对账按后台位分组、前台组先唤醒（只有直接传入混合批时才按前台，D153-7 防御语义）；后台写任务禁 workdir / worktree；后台轮不推进项目组轮次。§3.3 补「D153 补充」段落，§6.1 补后台任务的交付说明。
- **修订 [38](38-conversational-settings.md) §5.1**：设置卡落定后的唤醒改为后台事务，续跑静默；需要用户知道时由 Bot `send_message`。
- **修订 [51](51-plugin-system.md) §15.8**：插件激活通报投递改为 `{ internal: true, background: true }`；Bot 侧规则由「全部就绪 → `skip_reply`」改为「有遗漏才 `send_message`；全部就绪直接结束」。
- **修订 [dev/04](../dev/04-agent-runtime.md)**：系统提示词模板补 `<background_context>`；上下文组装补触发段 / 任务简报 / 工具面 / 输出抑制；「Bot 如何发消息」补后台轮不落库、`send_message` 唯一升级通道、后台任务媒体不自动投递；主要术语清理为「任务 / 异步执行」（委派与 dispatch 泛称已一并清理）。
- **配套**：[design/02](02-execution.md) 的上下文注入表（触发层 `background` 标记与任务简报后台版）；[dev/02](../dev/02-architecture.md) 的 Mailbox / 调度 / runs 与任务卡说明；[dev/08](../dev/08-schema.md) 的 migrations-src 现状与下一次版本号。
