# 02 执行模型

> **D75 重写（2026-10-08）**：Bot 的一次响应拆为**对话轮**（沟通与调度，只读，每〔Bot, 对话〕串行）与**任务**（执行，完整工具面，可并行）两层。本文描述已实现的执行模型；拆分的决策与理由见 [30-supervisor-and-tasks.md](30-supervisor-and-tasks.md)，实现细节见 [dev/02-architecture.md](../dev/02-architecture.md) 与 [dev/04-agent-runtime.md](../dev/04-agent-runtime.md)。标「待确认」的条目是实现期的细化，记在 [dev/DEVIATIONS.md](../dev/DEVIATIONS.md)，尚待用户确认。

## 基本原则

- **两层 loop**：对话轮（`loop_type='turn'`）由消息 / 定时 / 事件 / 任务结算触发，秒级，发完回复即结算；任务（`loop_type='task'`）只由对话轮的 `start_task` 派出，分钟到小时级，多条可并行。**对话轮永不等待任务**——任务结算是一个事件，按宿主的确定性条件唤醒下一个对话轮。
- **职责切分即权限切分**：写操作与长时工作只发生在任务里；对话轮只读，执行期由工具网关硬拒一切写路径（`RUN_READ_ONLY`），不只靠不注册工具。只读任务（`task_writes=false`）同样硬拒写。
- 对话记录与执行过程分离：过程存入执行记录（Run / `run_steps`），只有 Bot 发出的消息进入对话；Bot 与自己任务之间的往返作为**私有条目**进对话消息表，只给该 Bot 看（见「上下文注入」）。
- 工作目录：对话轮与任务都在该 Bot 专属于该对话的 workspace（`{bot_id}/workspaces/{conversation_id}/`）、Bot Home（`{bot_id}/home/`，D154）与绑定的工作目录（workdir）范围内工作；任务的工作目录（`task_cwd`）在派出时确定：缺省为绑定且可用的 workdir，否则 Bot Home，也可由 `start_task({cwd})` 指定 `'workdir' | 'home' | 'workspace'`（**后台写任务缺省始终 Bot Home，即使绑定 workdir**）；**D140-4 起 `isolation:'worktree'` 的任务以隔离树为 `task_cwd`**（命令 cwd 取 `policyInfo.cwd`，主 workdir 对它只读）。
- Loop 框架使用 pi（[09-tech-stack.md](09-tech-stack.md#agent-looppi)）。**对话轮固定走内置引擎**（Bot 的内置主模型）；任务走 Bot 配置的引擎——内置 pi，或外部智能体（D72，`runtime.agent` 即 Bot 的**任务引擎**，见 [28-external-agents-acp.md](28-external-agents-acp.md)）。

## 对话轮与任务

| 项 | 对话轮（turn） | 任务（task） |
|---|---|---|
| 触发 | 用户消息批、`@` / 回复、项目组路由（续接 / 网关）、定时、事件、D71 委派、任务结果 / 失败条目、设置完成后重试 | 对话轮的 `start_task`（唯一入口）；失败任务经设置卡重试、或用户在任务卡上重试失败 / 中断的任务时由宿主派出接续任务 |
| 串行 / 并发 | 每（Bot, 对话）同时最多一个（mailbox） | 对话级 / 全局并发上限（默认 `TASK_CONCURRENCY_PER_CONVERSATION`=6、`TASK_CONCURRENCY_GLOBAL`=8；设置 → 通用 → 任务并发上限 `general.task-concurrency` 可改 1–64）、单个对话轮最多派 `TASK_START_MAX_PER_TURN`（2）个；**写任务默认并行（D140-1）**——内置写任务一律共享写租约，互斥下沉到文件级自动认领；写域（`writes: ['…']`）保留为执行期硬边界与展示（见下文「写互斥」） |
| 引擎 | 固定内置（无内置模型时见「无内置模型的 Bot」） | 内置 pi 或该 Bot 的外部智能体 |
| 轮数 / 时限 | 不设步数上限（`TURN_MAX_TURNS=0`）。提示词要求 Bot 自行估计工作量：轻的直接答，重的用 `start_task`；没派任务也不因步数失败 | 无步数上限（`TASK_MAX_TURNS=0`）；用量默认不设上限，D93 起可开启软预算；`taskLoop.maxWallMinutes`（默认 240 分钟，0 = 不限制；等用户回答问题卡的时间不计入）超限或内置任务超过 `taskLoop.stallTimeoutMinutes` 无活动时由 reaper 强制 `failed`。内置 pi 任务另有自动上下文压缩与空转检测，见 [43](43-task-loop-harness.md) |
| 工具面 | 对话核心 + 只读查询（含只读且免审批的 MCP 工具）+ 任务管理 + 异步托管动作（[dev/04](../dev/04-agent-runtime.md#工具目录)）+ `ask_user`（发问答卡后结束本轮，不阻塞） | 完整工具面，去掉任务管理、跨 Bot 委派与管家提议；`ask_user` 阻塞到用户回答 |
| 最终文本 | 自动作为可见消息发出（D48） | 写入私有 `result` 条目，**不直接发给用户** |
| 深度 | — | 1：任务内 `start_task` 一律拒绝 |

一次完整交互：用户消息 → 对话轮派任务并回复「我去做了」→ 对话轮结算，Bot 立即可以接收新消息 → 任务的中间说明直达对话 → 任务结束写结果条目（执行报告在任务详情页供用户自行查看）→ 唤醒新的对话轮 → 对话轮按结论口径转述（成功默认一句；失败 / 风险才展开）。示例见 [30 §2.3](30-supervisor-and-tasks.md#23-一次完整的交互)。

## 路由：对话轮的决策面

新消息到达时由**下一个对话轮**决定怎么处理（D2 修订），决策是枚举化的工具调用，宿主逐项校验归属与配额：

| 工具 | 作用 | 要点 |
|---|---|---|
| `start_task` | 派出任务：`title`、`instruction`、`source_message_ids`、`writes`、`cwd?`、`continues_task_id?` | 先写 runs 行（`queued` = submitted）与私有 `brief` 条目、再按配额启动；返回 `running` 或 `submitted` + 排队原因；超过本轮起数报 `TASK_LIMIT_REACHED` |
| `inject_task` | 把新指令转给进行中 / 排队中的任务 | 已在跑：经 steering 注入（`delivered`）；尚未启动：并入简报；引擎收不下（外部智能体不支持或异步拒绝 steering、执行已收尾）：条目记为 `queued`（「未送达」），对话轮可改为取消后接续重做 |
| `cancel_task` | 取消 submitted / running 的任务 | 写 `cancel` 条目后当场结算为 `cancelled`；Bot 自己的取消不唤醒对话轮 |
| `list_tasks` | **自己的任务是 Bot 全域（跨全部对话）**：进行中 + `TASK_LIST_SETTLED_WINDOW_MS`（24 小时）内已结算的任务；其它对话里的任务标注来源对话、只读（`可注入：否（其它对话）`）；`include_other_bots?` 追加其它 Bot 的活跃任务；任务轮也注册（只读） | 平时不必调用，`<tasks>` 段已列出本对话进行中的任务（其它对话只给数量，要细节再调它） |

- 「重新执行」= `cancel_task` + `start_task({continues_task_id})`，不设原子的 `restart`（取消在外部智能体上有时延）。
- **路由必须留痕**：派出的任务在对话中有一张任务卡（`kind='card'`，`cardType='task'`），注入、取消、结算都会重绘它（`task.updated`）；对话轮的平台规则要求在回复里说明把消息交给了哪条任务。
- **任务面**：任务需要用户拍板时调用 `ask_user`：对话中出现绑定该任务的问题卡，任务在 `running` 下标 `awaiting_input` 并阻塞等待；用户点选卡上的选项直接注入该任务（`tasks.answer`，不经对话轮）；用户用自由文本回答时由对话轮从 `<tasks>` 段看到「等待用户输入」，用 `inject_task` 转交——对一个正在等问题的任务，注入即回答（带上用户原消息）。等待期间任务让出调度名额（写租约保留；拿回名额之前都不计入任务时限），等待中被取消的任务直接收尾、不再排队拿名额，超过 `TASK_QUESTION_TTL_MS`（24 小时）未答则任务收到「用户未回答」并按自己的判断继续。问题与选项是任务的模型输出：在所有 Bot 的上下文里标明是哪个 Bot 的任务在问，并包在 `<untrusted>` 里。
- **对话轮面**：同一个 `ask_user` 工具（`conversation_question` 事件）在对话轮里**不阻塞**——发出问答卡后本轮立即结束；用户作答（`questions.answer`）时卡片写回已答行、落一条 `questionAnswer` 用户消息并唤醒发问的 Bot，下一轮从回答继续。普通追问仍直接写在回复里；卡片用于需要拍板或一次收集结构化信息的场景。初始化访谈用 `ask_question`（`bot_setup_question`），与这条链路分开。

## 并发与调度

### Mailbox：串行的是对话轮

- 每个「Bot + 对话」一个 mailbox，同一时刻最多一个对话轮。空闲时 `deliver` 新建对话轮（runs 行 `queued`）并提交调度器。
- **对话轮运行中到达的用户新消息直接 steer 进正在执行的思考 Loop**（2027-01-02；orchestrator `#steerIntoRunningTurn` / `#flushStagedSteers`）：Bot 的对话轮还在跑（等模型 / 流式 / 执行工具）时，用户在单聊 / 看板卡片对话里又发来的消息（批 reason 为 `direct`、带用户消息）登记为一条中途注入（`#turnSteerStaged`），在引擎的下一个事件里以 `handle.steer` 交给引擎，并在下一次模型请求里作为一条用户消息出现（正文 = `MID_TURN_STEER_NOTICE` 宿主说明 + 该消息的 `<trigger>` 段）。同一条消息不再缓冲到下一轮；它并入本轮的触发记录（`runs.trigger_message_ids` / `trigger_parts_json`；触发记录随并入立即更新——即使本轮之后没再发出模型请求、这批由释放时交回下一轮，本轮记录里也已含它）、刷新本轮已见的最高 seq（`cutoffSeq`，之后对它的编辑走编辑通知），并重算本轮的投递上下文（定时来源标签不再挂到回复上，语音标记与工具面 `batchMessages` 同步；workbench 批不进 steer，不在此列）；引擎的 `steer` 事件照常落一条 `run_steps`（`type='steer'`，注册在步骤落库监听之后，时间线上不早于触发它的事件）。登记到交给引擎之间撤回或编辑仍然生效：**撤回是作废**（不再投递、也不起下一轮），**编辑是作废并走编辑通知的缓冲路径**；**交给引擎之后（含已进引擎的待消费队列 `#turnPendingSteers`）撤回 / 编辑不再撤回已注入的文本**，模型仍可能看到它。引擎拒收（loop 已收尾）或到释放都没交出去、交给引擎后本轮到结束都没再发过模型请求的批，由 mailbox 释放时交回缓冲、由下一轮处理（不丢消息）。`send_message` 的发送前检查（下条）对「已注入、模型尚未看到」的新消息同样取消发送。不能 steer 的批——非用户批（`scheduled`、`task`、`event`、`bot_chat` 等）、`canShareTurn` 不认可的批（workbench 派发 / 更新、委派批、不同回合批、后台批）、项目组与 Bot 间会话（项目组按轮次排队、Bot 间会话没有用户）、以及引擎尚未启动（对话轮还在排队 / 构建上下文）或已收尾时到达的——仍按下一条缓冲。
- **不能 steer 的批缓冲**：对话轮结算、mailbox 释放时，缓冲的批合并为**一个**批，启动下一个对话轮。合并后每个来源批保留自己的 `reason` 与属性（触发段里各占一个 `<trigger>`），同一条消息只出现一次、取最新内容。多个任务同时结算因此只唤醒一轮。
- **对话轮开始执行时吸收缓冲**：对话轮从创建到真正开始执行之间可能排在调度器里；开始执行时（先让出一个微任务，使同一时刻的投递先落进缓冲）它把 mailbox 里已缓冲、能与它同轮的批并入自己的触发，并重新读取每条触发消息（取最新编辑、去掉已撤回的、去掉已被消费的任务结果），同步更新 runs 行的触发记录（`trigger_parts_json`；吸收了 `@` 触发批时连同回合绑定，熔断阈值照常生效）。不能同轮的批留到下一轮：D71 委派批独占一轮（委派结果就是那一轮的最终回复），绑定到**不同协作回合**的批不同轮（审查批 M1），带用户消息的未绑定批也不与回合批同轮（最终审查 L-5：否则回合暂停会吞掉用户的回答）。此后上下文同步构建，它的上下文里不会出现「下一轮的触发」。
- **发送前新消息检查（D147 P1）**：对话轮在准备发出最终文本（Pi 扩展 `turn_end`）或调用 `send_message` 前，额外查看一次 mailbox 中可与当前轮合并的新到达用户消息、`message_edited` 或 `@` 批；若有则同步吸收并更新当前 runs 记录与回合绑定，阻止发出已过时的草稿/中间消息并触发模型继续生成一轮，由模型基于完整消息改写、补充或 `skip_reply`。非用户向批（`scheduled`、`task` 等）与不同回合批不打断发送，留在缓冲等下一轮。用户新消息如今大多已在中途 steer 进本轮（见上），这条检查仍覆盖：`message_edited` 编辑通知，以及到达时对话轮引擎尚未启动 / 已收尾而缓冲的用户消息与 `@` 批；`send_message` 前若用户消息已注入本轮但模型还没看到（尚未发出下一次模型请求），同样取消这次发送。
- 不做防抖：用户自己决定何时发出，触发发送即直发投递（[01-conversation.md](01-conversation.md#输入与发送)）。
- workspace 的并发写不再由串行 mailbox 兜底，改由写入租约承担（下文）。

### 写互斥：租约，而不是物理隔离

- 只读任务不取租约、不限 cwd 并发（仍受上述配额封顶）。
- 写任务启动前取 cwd 根的写租约并**整个任务持有**（`ensureWriteLease(…, { pin: true })`）；租约键对 workdir 是目录根，对 workspace 是 `ws:{botId}:{conversationId}`，对 Bot Home 是 `home:{botId}`（D154；D29 扩到 workspace，[08-workdir.md](08-workdir.md#并发写入租约)）。**D140-1 修订**：内置引擎写任务取**共享**租约（同根可多个），外部智能体写任务取**独占**整根租约，worktree 任务在树根取**独占**租约（一树一任务）。
- **D140-1 修订：写任务默认并行，互斥下沉到文件级自动认领**。同一 cwd 的多个内置写任务直接启动（任务层不再按写域 / 写租约排队）；任务经网关文件工具首次成功写入某路径即自动认领，同一根下其他任务（跨对话、跨 Bot）写同一路径得到 `WRITE_CLAIMED`，用 `send_to_task` / `wait_for_task` 协调。`bash` 等命令写入、浏览器下载、外部智能体写入不认领（靠 per-run 快照的改动交集在结算时标 `interleaved`）。排队只剩并发额度与「独占租约持有者（外部智能体 run / 宿主 revert 与应用）占用根时的等写入租约」。对一个共享写任务点强制收回 = **停止该任务的写入**（只它失去写权限），同目录其他写任务继续（[30 §5.1](30-supervisor-and-tasks.md#51-规则)）。
- **D123 写域（在 D140-1 下保留为边界，不再是排队依据）**：`start_task.writes` 可声明相对 cwd 的 glob **写域**；内置引擎下文件写工具按写域硬拒域外写入（`WRITE_OUT_OF_DOMAIN`），沙箱命令按声明收紧可写挂载、覆盖不到的部分由 per-run 影子窗口的 `interleaved` 标记兜底；外部智能体仅调度与租约层面生效。任务面另有兄弟任务协调四件（`send_to_task` / `wait_for_task` / `claim` / `release` + `<peer_tasks>` 段）与跨对话生效的路径认领。详见 [59-parallel-tasks-and-coordination.md](59-parallel-tasks-and-coordination.md)。
- workspace 与 Bot Home（D154）没有影子仓库检查点：取消不提供改动摘要与整次回退；workdir 写任务仍有 per-run `run_changes`（任务详情页查看），任务卡不提供改动摘要 / 整次回退（D30 / D140-1）。
- **D140-4 worktree 隔离（opt-in）**：`start_task({ isolation: 'worktree' })` 的写任务在 `<workdir 父>/.worktree/<basename>-<短id>/` 的独立树中执行（起点含未提交改动），命令 cwd = `policyInfo.cwd`（树根），主 workdir 只读；任务结算出「应用到工作目录」卡，批准后三方合并回主工作区。只支持内置引擎 + srt；worktree 任务没有 `run_changes`（[30 §9.1](30-supervisor-and-tasks.md#91-d140-4-修订worktree-隔离作为-opt-in-实施)、DEV-153）。CoW 克隆仍不作为架构依赖。

### 调度器与名额

调度器按厂商限制模型调用并发（默认 4，可在设置中调整），后台 loop 全局并发 2；同优先级先进先出，运行中的作业不被抢占。

| 作业 | 优先级 | 调度键 / 厂商 |
|---|---|---|
| 用户触发的对话轮（任一来源批为 direct / mention / reply / continuation / routed / routed_also / lead_fallback / delegation / task） | 0 | mailbox 键；内置主模型的厂商 |
| 项目组路由判断（续接判断、负责人网关） | 0 | — |
| 定时、事件、协作回合内 `@` 触发的对话轮 | 1 | 同上 |
| 只读任务 | 1 | `task:{id}`；Bot 的任务引擎（外部智能体为 `agent:{id}`） |
| 写任务（已持有租约） | 0（`leaseHeld`） | 同上 |
| 后台 loop | 2 | — |

名额规则（内置厂商，上限 N）：

- **为回复留一个名额**：N > 1 时，只读任务只在占用 < N−1 时启动；已持租约的写任务在占用 < N 且任务合计占用 < N−1 时启动（它挡着等同一租约的其他写入者，不能被回复饿死，但任务合计仍不拿走最后一个名额）。N = 1 时不预留。
- **借用（M3）**：当该厂商被占满、且所有占用都是任务时，一个优先级 0 的回复可以借 1 个名额——配置上限 N 在全被任务占用时实际可到 N+1。任务跑几小时且不可抢占，借用保证回复不被饿死。
- **外部智能体（`agent:{id}`）**：上限取 Agent 的并发（`features.parallelSessions` 不支持即恒为 1）。对话轮从不跑在 Agent 上，所以 Agent 的名额全归任务：**不为回复预留、回复也不借用**（上限是进程能同时服务的会话数，不是可借的额度）。TaskHost 另按 `agent:{id}` 封顶**启动**：超出的任务停在 submitted（「等智能体并发额度」），不占任务名额、不持租约。后台 loop 在 Agent 上限 > 1 时仍为非后台工作留一个。唯一还会落在 `agent:*` 上的优先级 0 作业是经 Agent 的项目组路由判断（`projectMentionOnly` 关掉时）：其超时从**提交**起算，到时按「仅 @ / 回复响应」放行并撤出队列（见 DEV-014）。
- **等租约时让出名额**：作业内的 run 排队等写租约时把调度名额让出，取得租约后先于排队作业拿回名额（`SlotYieldingLeaseService` + `Scheduler.yieldSlotWhile`）。持名额者从不等租约，持租约者只等会前进的作业，二者不会形成持有并等待的死锁。

## 任务的结算

### 状态

任务就是 `loop_type='task'` 的 runs 行，submitted 用现有状态 `queued` 表示：

```text
queued（submitted：等并发额度 / 等写入租约 / 等智能体并发额度）
  → running（可带 awaiting_input）
      → completed    结果已写入私有时间线（skip_reply 时结果为空）
      → failed       执行失败（含结构化 setup 失败、超时 / 超预算 / 无活动被强制结束）
      → cancelled    cancel_task / 用户在卡片上取消 / 关对话 / 删 Bot / 移出项目组 / 更新闸门
      → interrupted  进程退出或崩溃；运行中用户收紧授权或切换浏览器资料（D78，见 30 §7.4）
```

### 「必有结算」

不变量：**每个进入终态的任务，其结果至少被对话轮消费一次；宁可重复一次，不可静默丢失。**

1. **先落盘再启动**：`start_task` 返回前已写入 submitted 行与 `brief` 条目。
2. **结算次序**：终态条目（`result` / `failure`，main.db；「每任务至多一条终态条目」唯一索引保证幂等）→ 任务终态（runs.db）→ 唤醒判定 → 投递。两库不能同一事务，次序固定。条目写不进去而对话仍在时，任务保持非终态、由 reaper 重试结算——永远不会出现没有条目的终态任务。
3. **唤醒判定**（宿主确定性判断）：`completed` 且结果非空、`failed`、`interrupted` 唤醒；用户从任务卡取消（`runs.cancel`）也唤醒（D93，`failure` 条目带 `user_cancelled`）；Bot 自己 `cancel_task`、删除对话 / Bot 的取消、`completed` 但结果为空不唤醒，直接标记消费；`question` 不唤醒。对话已只读 / 删除、Bot 已停用 / 不在对话中时也直接标记消费。任务结果**不受免打扰停放**——它是用户要的交付，不是主动消息。
4. **投递**：条目作为 `reason='task'` 的触发批交给该（Bot, 对话）的 mailbox；对话轮运行中则缓冲，release 时合并。
5. **消费**：触发批里带着该条目的对话轮**处理了这次触发**（引擎已启动、无内置模型的降级路由已执行，或因缺设置失败而设置卡完成后会以同一触发重试）**且**终态为 `completed` 或 `failed`（含 `skip_reply`）时，宿主写任务行的 `result_consumed_at`。启动前被取消、Bot 停用 / 对话只读而放弃、被用户或更新闸门取消、中断的对话轮**不消费**（见 DEV-014）。代价：用户取消正在转述结果的对话轮后，结果会在补投窗口后再出现一次。
6. **对账**：启动时与 reaper（每 `TASK_SETTLE_SWEEP_MS`，60 秒）扫描「终态且未消费」的任务重新投递；已投递但 `TASK_REDELIVER_AFTER_MS`（10 分钟）后仍未被消费的同样重投；Bot 已持有的结果不重投、不计数：正在执行或已创建还排在调度器里的对话轮触发里带着的，以及缓冲在 mailbox 里等下一轮的；投递次数只算真正交给 mailbox 的投递。一个结果至多投递 `TASK_REDELIVER_MAX_ATTEMPTS`（5）次，之后标记消费并在对话里发一条用户可见的提示（明示放弃，不是沉默）。重复消费时对话轮从时间线看得到自己已经说过，通常只会得到「没有新话要说」。

### Reaper

`TaskHost.sweep()` 每 `TASK_SETTLE_SWEEP_MS` 一次：重试写条目失败的结算；超过 `TASK_QUESTION_TTL_MS` 的未答问题按「用户未回答」解除；`running` 超过 `taskLoop.maxWallMinutes` 或内置任务超过 `taskLoop.stallTimeoutMinutes` 无活动的任务先写 `failure` 条目再强制 `failed`；已结算但执行体超过 `TASK_SETTLE_SWEEP_MS` 仍未退场的执行被驱逐（释放名额与写租约，外部智能体会话仍视为在用，不被接续继承）；再做对账；最后清理超过 `CONTINUATION_WINDOW_MS` 未用的任务外部智能体会话（`session/close` + 删行）。宿主主动停下的任务（取消、超时、删除）当场结算，但其执行在退场前仍占名额与写入目标。

## 执行记录（Run）

```text
Run
  id
  bot_id
  conversation_id
  loop_type             -- turn | task | subagent | triage | reflection | ...
  trigger_message_ids[]
  trigger_reason        -- direct | mention | reply | bot_mention | continuation | routing_gate | routed | routed_also | lead_fallback | scheduled | event | background | delegation | task | watch | mail
  trigger_parts         -- 对话轮合并批的各来源段（重试按段重建）
  retry_of_run_id       -- 重试出来的对话轮指向被重试的那一轮
  status
  steps                 -- 工具调用与中间过程
  output_message_ids[]
  summary
  continued_from_run_ids[]  -- 任务：continues_task_id 的回放来源
  task_title / task_writes / task_cwd / origin_run_id / result_consumed_at / awaiting_input  -- 任务列
```

- 每次 loop 结束都会留下执行记录。表结构见 [dev/03-data-model.md](../dev/03-data-model.md#runsp01)。
- 重试失败的对话轮按存下的各来源段重建触发批；它派出的任务与被重试那一轮（及更早的重试链）派出的同名任务视为同一个，不重复派出。
- 失败的任务（典型是缺设置）不进 mailbox 重试：设置卡完成后宿主派出一个接续它的新任务（同一简报、原消息与追加指令，`continues_task_id` 指向原任务）。用户也可以在任务卡上重试失败或中断的任务（`runs.retry`），中断任务的检查闸门见下节。

## 崩溃与恢复

对话轮与任务一律 ephemeral（D49）：不自动续跑。启动恢复次序：

0. **外部副作用台账**（D78）：`tool_effects` 中所有 `executing` 行改为 `uncertain`、等审批的 `intended` 行结为 `denied`（启动时没有活着的 run；先于任务修复，失败摘要据此标注「[结果未知]」）。
1. **修复任务**（先于整批中断）：非终态任务已有终态条目的，按条目补成对应终态；已有 `cancel` 条目的补成 `cancelled`；已启动、无条目的先写 `failure` 条目再标 `interrupted`；submitted 的保留待重排。
2. 其余非终态 run（对话轮等）标 `interrupted` 并在对话中提示一次；待确认审批取消；写租约与会话 token 本在内存中，随进程消失。
3. D71 委派恢复。
4. 重排 submitted 任务，再对账补投未消费的结果 / 失败条目——被中断的任务因此唤醒一个对话轮，由它告诉用户。

D67（durable journal 与工具 replay，[24-durable-execution.md](24-durable-execution.md)）的适用对象改为**任务**；journal 与 replay 未实现，任务一律 ephemeral，已实现的是外部副作用台账（D78，[24 §10](24-durable-execution.md#10-外部副作用台账d78)）。

**中断任务检查后重试**（D78）：被中断的任务（进程退出、运行中收紧授权或切换浏览器资料）不自动续跑，由用户在任务卡上重试；续接链里有已完成 / 结果未知的外部操作时须先在任务卡上核实（「检查后重试」，否则 `REVIEW_REQUIRED`），接续任务的触发段前置 `<effects_before_interrupt>`。见 [30 §7.4](30-supervisor-and-tasks.md#74-崩溃与恢复d49d67)。

## Loop 续接

D56 的自动续接（30 分钟窗口直接回放 + 24 小时内轻量模型仲裁）**已移除**：

- **对话轮之间不续接**：对话轮只读、只沟通，过程性上下文都在任务里；对话层上下文 + `<tasks>` 段 + 私有时间线里的交代与结果已经够用。
- **任务之间显式续接**：`start_task({continues_task_id})` 把来源任务的 `run_steps` 按 `CONTINUATION_REPLAY_TOKEN_BUDGET` 回放进新任务（`<continuation>` 段：读过哪些文件、试过什么、为什么停）。来源任务必须已结束；新任务记 `continued_from_run_ids`，反思据此不重复提取旧任务的事实。外部智能体任务另继承来源任务的会话行（[28 §7](28-external-agents-acp.md)）。

## Bot 如何发消息

正式交付只从对话轮这一个出口出；进度直达。

| 出口 | 内容 | 规则 |
|---|---|---|
| 对话轮的状态（D148） | 带工具调用的回复里、调用工具前的一句短话 | 不落库、不进对话流、不进 Bot 上下文。`assistant_preamble` 先显示，消息结束用全文覆盖；经 `run.progress.narration` 与 `runs.last_progress` 作为本 run 唯一一条状态。没有新文字就保留上一条。`send_message` 仍限直聊 8 / 群聊 4，只用于必须留下的消息 |
| 对话轮的最终回复 | 「这个直接答你」、读完资料后的答案、任务结果的转述 | 发送前检查邮箱中可同轮的新消息（P1）；run 结算时一次性作为可见消息发出；为空时不发送（D48）。状态行随最终消息落库 / run 结束消失 |
| 任务的中间说明 | 带工具调用的回复里的说明文字（D54） | **单一状态通知**（覆盖写，状态行 / 任务卡）；不堆气泡；成功清空、未完成保留；**不进入对话轮 / 任务的模型上下文** |
| 任务的最终文本 | 这件事的交付物 | 写入私有 `result` 条目并作为执行报告展示在任务详情页；唤醒对话轮按结论口径转述（成功默认一句；失败 / 风险才展开；2026-11 修订，不再原文转发进对话） |
| `send_message` | @ 其他成员、发附件、工具执行中途额外发话或主动分多条 | 对话轮与任务都可用；任务不能 @ 项目组成员（无 `mention_bot_ids`）；正文 `@成员名` 与 `mention_bot_ids` 等价；对话轮发前走 P1 新消息检查，P2 下受单轮条数上限约束（`SEND_MESSAGE_MAX_PER_RUN`=8 / 群聊 `4`） |

- 不需要回复时调用 `skip_reply` 结束执行；在任务里等于「没有需要交回的结果」（空结果，不唤醒）。
- @ 其他 Bot 有两条等价通道：`send_message` 的结构化参数（`mention_bot_ids`）与正文里的 `@成员名`（解析只认本项目组成员、排除自己，代码块 / `>` 引用 / 邮箱里的 `@` 不算）；最终回复里的 `@` 同样算一次投递。
- 执行记录保留全部过程；Bot 需要知道某次执行做了什么时用 `list_my_runs` / `get_run`（自己的执行可跨全部对话：`list_my_runs` 支持 `conversation_id` / `all`；团队部署按运行主体过滤。2026-12-30 起 `get_run` / `get_run_steps` / `inspect_task_process` 还可只读查看本 Bot 参与会话内另一名 Bot 的任务执行，见 [27 §结果回读与跨会话读取](27-butler-and-delegation.md#结果回读与跨会话读取)）。

## 缺设置的中断与重试（inline setup）

[18-inline-setup.md](18-inline-setup.md)：

- 对话轮开头检查内置模型（Bot 指定 → 全局默认）：没有时以结构化 `setup={kind:'main-model'}` 失败，设置卡完成后以同一触发重试该对话轮（Bot 配了外部智能体的，见下节降级）。
- 任务开头检查任务引擎：外部智能体门禁不过 → `setup={kind:'agent', …}`；能力模型缺失（如图像生成）→ 工具返回 `SETUP_REQUIRED`，任务以 `capability-model` setup 失败。失败条目照常唤醒对话轮；设置卡完成后**重试该任务**（派出接续任务），而不是重跑整个对话轮。

## 无内置模型的 Bot

只配了外部智能体、没有内置模型的 Bot 跑不了对话轮。目前只实现**第 2 级降级**（见 DEV-011）：对话轮不调模型，宿主确定性路由——结算后发一条「任务已完成，点击任务卡查看执行报告」的短提示、失败 / 中断发一条简短说明；新消息注入进行中的任务（注入未送达时另起任务），没有进行中的任务就派一个（写权限随 Agent 档位）。没有「直接回答」「取消」这类判断，路由留痕只靠任务卡。第 1 级（用 Agent 的 `complete()` 跑对话轮）未实现。

## Loop 类型

| Loop | 触发 | 可写入 | 优先级 |
|---|---|---|---|
| 对话轮 | 用户消息、定时、事件、委派、任务结算 | 消息；任务（派出 / 注入 / 取消）；记忆候选、Wiki 入库请求、定时任务、技能生成请求、应用设置（`settings_search` / `settings_read` / `settings_change`，D89，[38](38-conversational-settings.md)：改设置由宿主按目录与情境裁定档位并出回执卡 / 设置卡，对话轮与任务都有）等异步托管动作；**不可写文件、不可执行命令** | 0 / 1 |
| 任务 | 对话轮 `start_task` | 消息（中间说明）；私有时间线（结果 / 失败 / 提问）；写任务：cwd 内文件与授权范围内的其他路径 | 写任务 0，只读任务 1 |
| SubAgent 子代理 | 任务内调用 `delegate_task`（前台 / 后台分支 / fan-out） | 不写用户消息；只读研究工具；过程落执行记录（`loop_type='subagent'`） | 随父任务 |
| 路由判断 | 项目组里没有 @ 任何 Bot 的用户消息（续接判断、负责人网关；`projectMentionOnly` 开启时不经外部智能体） | 不写，仅返回判断结果 | 0 |
| 反思 | 对话轮或任务 `completed` 后 | 本 Bot 记忆、用户画像提案 | 2 |
| 记忆整理 | 每天 | 本 Bot 记忆 | 2 |
| 画像整理（全局唯一） | 收到画像提案、定期 | 共享用户画像 | 2 |
| Wiki 维护 | 入库队列、定期体检 | 本 Bot Wiki；项目组对话里的入库进项目共享的 Wiki（D92 T1b：项目 wiki） | 2 |
| 技能生成 | 反思建议、`create_skill` | 本 Bot Skills（草稿） | 2 |

- 后台 loop 的工作目录为 `bots/{id}/maintenance/{loop_type}/`，与 `workspaces/` 分属不同命名空间。
- 后台 loop 永远不阻塞对话轮。

## 上下文注入

每个对话轮与任务按四层注入（实现细则见 [dev/04](../dev/04-agent-runtime.md#上下文组装)）：

| 层 | 对话轮 | 任务 |
|---|---|---|
| 系统层 | 对话轮版 `<platform_rules>` + 人设、画像、记忆、我的状态、对话类型 / 成员名片（项目组另注入负责人 / 成员规则与项目 wiki 主题）、workdir、bot_home、workspace、Wiki 目录、Skills | 任务版 `<platform_rules>`，其余同源 |
| 对话层 | 滚动摘要 + 最近消息，**含本 Bot 的私有任务条目**，按 `seq` 交错 | 滚动摘要 + 最近消息，**只含共享行**（不含任何任务的私有往返） |
| 续接 / 任务段 | `<tasks>`：本对话进行中与排队中的任务（标题、状态、读写、派出时间、排队原因、等待用户输入、错误、可否注入；不含过程进度），确定性生成 | `continues_task_id` 时的 `<continuation>` |
| 触发层 | 每个来源批一个 `<trigger reason="…">`；任务结果条目全文进触发段（硬顶 `TASK_TRIGGER_RESULT_MAX_CHARS`，超过给开头并说明报告全文在任务卡里）。D153：后台轮为 `<trigger reason="…" background="true">`，段末附宿主说明「用户看不到过程与最终回复，只有 `send_message` / `ask_user` 能让用户看到」 | `<task_brief>`：标题、`instruction`、`source_message_ids` 指向的**用户原消息原文**（附件与图片照触发批方式带入）、启动前收到的追加指令。D153：后台任务的简报换成后台版（不承诺进度可见、结果只交回后台轮、媒体不自动进对话，见 [66](66-bot-background-transactions.md)） |

- **Bot 私有时间线**：Bot 与任务之间的往返（交代 / 追加 / 取消 / 提问 / 结果 / 失败）记为 `kind='task_event'`、带 `owner_bot_id` 的消息，只进 owner Bot 的上下文，不进用户可见流，也不进项目组里其他 Bot 的上下文；单聊即 UX，项目组即 GX，不另建列表。所有读路径按视角过滤，对话摘要只摘共享行（[30 §2.4](30-supervisor-and-tasks.md#24-上下文与输入bot-私有时间线)）。
- 最近窗口里的任务条目与任务进度按 `TASK_EVENT_CONTEXT_MAX_CHARS` 截断，全文用 `get_messages_around` 取。
- 任务卡在上下文中渲染为一行状态（「任务卡 t_…（Bot）「<untrusted>标题</untrusted>」：进行中，…」；标题是模型起的，按数据对待），不含交代或结果全文。
- 记忆相关的注入细则见 [04-memory.md](04-memory.md#注入方式)。

### 对话上下文自动压缩（D151，已实施：2026-12-03）

> 本篇是方案评估 + 设计；落地计划见 [todo/conversation-auto-compaction.md](../../todo/conversation-auto-compaction.md)。**三处设计取舍已于 2026-12-03 由用户确认；同日审查拍板补齐 5 处实现约束（见「已确认结论」），P0–P4 已实施**；本节其余描述保留实施前的现状对照。

#### 现状与问题

对话层 = 滚动摘要 + 最近窗口：

- **滚动摘要**：`conversations.summary`（prompt/参数描述写 ≤800 字，zod `max(4000)`；轻量模型 `conversation_summary` 单次结构化调用），触发按 `lastSeq - summaryUptoSeq`（**seq 差**，阈值常量名 `SUMMARY_TRIGGER_UNSUMMARIZED`=50；私有行也会抬高 `lastSeq`），`summary_upto_seq` 记覆盖边界；只摘共享行（`owner_bot_id IS NULL`，D75）。D151 改为「用户轮」计数后，seq 差不再直接触发。
- **最近窗口**：`#contextMessages` 取最近 120 行，倒序累计到 `RECENT_MESSAGES_MAX`（30 条）或 `RECENT_MESSAGES_TOKEN_BUDGET`（4000 token）为止，超限整行丢弃。
- **问题**：窗口触顶后每轮「尾部追加 + 头部等量淘汰」，摘要每次更新还会重写前缀——上下文段的开头每轮都在变，缓存（按前缀匹配）每轮作废；同时被淘汰的细节永久离开上下文（800 字摘要装不下决策、路径与未完成事项）。

**目标**：把「头部等比淘汰」换成「分段滚动压缩」——压缩只破坏一次前缀，之后单调追加；上下文保留量不再被 30 条 / 4000 token 卡死，而由压缩阈值决定。

#### 方案评估（用户六条的逐条结论）

| 用户方案 | 结论 |
|---|---|
| ① 阈值 50 轮或上下文 80% | **可行，数据来源要改**：窗口占比用供应商返回的 prompt tokens 判定（见「阈值判定」）；占比阈值取 **0.5**（0.8 太晚：从 80% 压到 40% 那段全在冷缓存里按全价算；0.4 压缩过频，每次压缩都是一次缓存破坏） |
| ② 独立 loop 压缩，允许排除没有结果的轮次 | **可行，需要可判定定义**（见「可压缩段」） |
| ③ 压缩消息单独存表 + 结束标记位 | **可行**；标记位复用 `conversations.summary_upto_seq`（不新增列），每次压缩进新表 |
| ④ 压缩消息 1..n + 最近消息 | **需收敛为单条滚动摘要**，见下 |
| ⑤ 最后一个压缩消息 + 标记位之后的消息 | 与 ④ 同义（前提同上）；这是最终装配口径 |
| ⑥ 缓存收益 + 反查 + 记忆整理 | **部分成立**：反查与「兼作记忆整理」成立；缓存收益有前置条件（系统提示词的易变段，已纳入本期 P0.5 一并下沉） |

**④ / ⑤ 一致性（设计约束，写死）**：两条只有在「每条新压缩 = 上一条摘要 + 标记位之后的新消息 → 重新汇总成一条」时才等价。因此：

- 一个对话**恒只有一条有效摘要**（最新一条压缩记录）；历史压缩记录只作审计与反查索引，**不参与装配**。
- 装配口径 = `<summary>`（最新一条摘要）+ 标记位之后的消息。**绝不把多条摘要顺序拼进上下文**：那会让前缀随压缩次数线性增长，等于把淘汰搬进压缩记录，缓存收益归零。
- 链式定义：第 n 条记录的 `start_seq = 第 n−1 条.end_seq + 1`，`end_seq` = 本次快照内算出的可压缩段终点；摘要输入 = 第 n−1 条 `summary` 全文 + `(start_seq−1, end_seq]` 的消息。
- 标记位推进到 `end_seq`（不是快照的 `last_seq`）：压缩期间新到的消息天然留在尾部。

#### 数据模型（实现时按仓库迁移约定新增）

新表 `conversation_compactions`：

| 列 | 类型 | 语义 |
|---|---|---|
| `id` | TEXT PK | `cc_…` |
| `conversation_id` | TEXT NOT NULL | 所属对话（索引） |
| `seq` | INTEGER NOT NULL | 对话内压缩序号，从 1 递增；`UNIQUE(conversation_id, seq)` |
| `summary` | TEXT NOT NULL | 本次汇总后的**完整滚动摘要**（覆盖 `[1, end_seq]`） |
| `start_seq` / `end_seq` | INTEGER NOT NULL | 本次新增覆盖的消息区间 |
| `start_message_id` / `end_message_id` | TEXT | 区间端点消息 id（人读 / 反查；消息删除后仍保留 id） |
| `rounds` | INTEGER NOT NULL DEFAULT 0 | 区间内用户轮次数（遥测 / 展示） |
| `token_estimate` | INTEGER NOT NULL DEFAULT 0 | 摘要自身 token 估算（装配预算用） |
| `provider` / `model` | TEXT | 压缩所用模型（后台模型链解析结果） |
| `run_id` | TEXT | 执行压缩的 run（runs.db） |
| `status` | TEXT NOT NULL | `ok` / `partial`（区间被截断或含放弃轮次）；失败**不落库** |
| `created_at` | INTEGER NOT NULL | |

**标记位不新建表**：复用 `conversations.summary_upto_seq`（语义改为「压缩边界」），同一事务里把 `conversations.summary` 写成最新摘要——读路径（装配、`unsummarized`）的 SQL 不变，回滚只需停用新表。`conversations.summary` 从此是 `conversation_compactions` 最新行的**镜像**，不是第二事实来源。过渡期无 compaction 行时装配读 `latestCompaction?.summary ?? conversations.summary`。

**幂等与并发**：**单飞只挡重复压缩**（本对话已有 pending/running 压缩 job/run 时不再 enqueue）+ job `dedupeKey = conversation_compaction:<conversationId>`（jobs 只对 `pending` 去重）+ 落库时校验 `end_seq > 当前 marker`，否则丢弃本次结果并记 warn。**不**阻塞新 turn——压缩进行中 turn 可读旧摘要；靠事务幂等收敛。

#### 生命周期

1. **触发判定**（沿用现在 `#maybeEnqueueSummary` 的调用点：setup 失败早退 + 结算主路径；crash catch 不 enqueue；**task settle 也会走**）：轮数或窗口占比任一达标（见「阈值判定」），且本对话没有进行中的压缩 job/run → `jobs.enqueue({ type: 'conversation_compaction', priority: 2 })`。任务在跑不阻塞（边界是 seq 快照）；**不**因压缩挡住新 turn。
2. **取快照**：job 开始读 `last_seq` 作为快照边界，算出可压缩段终点 `end_seq`（见「可压缩段」）。`end_seq ≤ 当前 marker` → 无事可做，正常结束、不推进标记位。
3. **压缩**：独立 run（`loop_type='conversation_compaction'`）一次结构化调用：输入 = 上一条摘要（`latestCompaction?.summary ?? conversations.summary`）+ `(marker, end_seq]` 的共享消息（按上下文同一渲染口径压行），输出 `{ summary }`。区间过大时只压最近 `COMPACTION_MAX_ROUNDS_PER_JOB`（=50）轮之前，更早段落用确定性摘录（逐轮一行）兜底，该次 `status='partial'`。
4. **落库 + 推进**（**同一事务**）：`INSERT conversation_compactions`（仅 `ok` / `partial`）→ `UPDATE conversations SET summary=?, summary_upto_seq=?`。失败不落库、不推进。分开写会出现「摘要已写、边界没推进」（重复压同一段）或「边界推进、摘要没更新」（丢历史）。
5. **反查**：标记位之前的消息**不删除、不隐藏**，仍在 `messages` 与 FTS 里，只是不再进上下文头部。
6. **新消息**：压缩期间落的消息 `seq > end_seq`，留在尾部；下一轮装配直接读到。

#### 上下文装配（切换后）

```text
buildConversationContext:
  1 读摘要：latest = latest_compaction(conversation_id)?.summary
             ?? conversations.summary（过渡期镜像）
  2 读尾部：messages where conversation_id=? and seq > summary_upto_seq（按查看方过滤：
      对话轮 listForBot 含本 Bot 私有条目，任务 listShared 只共享行），排除本次触发批
  3 渲染：<conversation_context>
            <summary>（seq=N，覆盖 msg_a..msg_b）{summary}</summary>
            <recent_messages> 逐行，老的在前 </recent_messages>
          </conversation_context>
  4 尾部**不再按 30 条 / 4000 token 截断**：上限由压缩阈值保证；另留安全硬顶
    COMPACTION_SAFETY_RATIO（0.9 窗口）在装配期兜底裁剪：先丢过程性 task_event 正文 → 再丢最老整轮，并记 warn
    （硬顶用本地 estimateTokens，与阈值供应商口径分离）
```

`<summary>` 内加一行**逐字节稳定**的元信息（不含计数 / 时间）：`（以上压缩覆盖 msg_a..msg_b；更早的细节可用 search_messages / get_messages_around 按 id 查原文）`。

**过渡期**：`summary_upto_seq = 0` 且无 summary → 仅此情况首轮仍按现状 30/4000，第一次压缩后切全量；marker 已有但无 compaction 行 → 沿用 summary 镜像 + marker 后全量尾 + safety，不必等第一次压缩。

#### 阈值判定（用什么数据）

- **窗口占比（runId 写死）**：取该对话**最近一次 turn run** 的供应商口径 prompt tokens：
  ```text
  turnRunId = runs.listByBotInConversation(conv, bot, ['turn'], 1)[0]?.id
  usage = turnRunId ? usageForRun(turnRunId, resolveContextWindow) : null
  ```
  `contextTokens` = 最近一次调用的 `input + cacheRead + cacheWrite`，窗口取同一行 `contextWindow`（`providers.list()` → 该 provider 的 model 目录；`rpc/bindings.ts` 的 `tasks.usage` 已是同一解析口径）。**禁止**传入刚结算的 task/subagent/compaction runId（`usageForRun` 还优先 `loop_type='task'` 行，误用会掺进任务上下文）。无 turn usage 或查不到窗口 → **只按轮数**触发。**不做每轮全量 tokenize**；本地估算只用于摘要自身上限与装配硬顶。
- **轮数**：用户轮计数（`seq > summary_upto_seq`）。「轮」沿用用户口径：一条 `senderType='user'` 消息（含代发 / 委派转交 / 工作台 / 组件 / 分身来源）且其上一条消息不是用户消息 → 新的一轮；卡片、system_event、Bot 消息既不打散也不构成轮次。相对现状「seq 差」触发，这是口径迁移。
- **组合语义**：满足其一即触发（先到先触发）。
- **窗口来源**：模型目录里该 turn run 的 `provider + model` 的 `contextWindow`（由 `models.default-main` / Bot 的 `runtime.model` 决定用哪个模型）。查不到窗口 → 只按轮数触发，**绝不按未知窗口压缩**。

#### 可压缩段与「排除没有结果的轮次」

「没有结果」必须可判定，否则会把正在进行的对话压掉：

- **闭环轮**：该轮 user 消息之后，在快照范围内存在任一终态证据——Bot 文本消息、任务 `result` / `failure` 条目、该轮派出的 run 已是终态（completed / failed / cancelled / interrupted）。
- **未闭环轮**（不压缩，留在尾部）：之后既无 Bot 回复也无终态 run；或有进行中的对话轮；或有问题卡等用户回答（`conversation_question` / `task_question` 无 `answer`）；或任务在跑且该轮是它的交代。
- `end_seq` = 最后一个闭环轮的最后一条消息 seq；再按 `keepRecentRounds`（默认 0）从尾部至少留 N 个闭环轮不压——**只影响压缩终点，不截装配尾**。只要不把某一轮的 user 消息切成两半，端点可以落在轮边界。
- **放弃规则（防永久卡住）**：最早一条未闭环轮超过 `COMPACTION_ABANDONED_ROUND_MS`（建议 24 h，与 `TASK_QUESTION_TTL_MS` 同量级）仍未闭环 → 视为放弃，压缩包含它并在摘要里记一行「该轮无结果（已放弃）」。否则一次失败 / 中断的轮次会永久卡住后续压缩。
- **单次上限**：区间过大时只压最近 `COMPACTION_MAX_ROUNDS_PER_JOB`（=50）轮之前，更早段落确定性摘录（逐轮一行）。

#### 摘要内容规范（不许丢的东西）

提示词 + 结构化输出校验（不合规重试一次）：

- **必须保留**：用户硬约束与明确要求（含「不要 X」）、已做出的决策与结论及理由、未完成事项 / 待办 / 等待用户确认的点、进行中与已结算任务的 task id + 状态、涉及的文件路径 / 命令 / URL / 消息 id、用户纠正过的偏好、关键数字与时间。
- **可以丢弃**：过程性工具输出与试错、纯 UI 通知 / 状态（D150 已不进上下文）、重复客套、已被后续消息推翻的中间结论。
- **格式**：分段小标题（决定 / 未完成 / 事实与路径 / 用户偏好与约束），每条尽量带消息 id 或 task id 便于反查；总长 ≤ `COMPACTION_SUMMARY_MAX_CHARS`（建议 1600）。
- **信任等级**：摘要由模型从对话内容汇总，按现状不加 `<untrusted>`（它是 Bot 自己的记忆），但要求「引用外部内容时保留来源标记（用户转述 / 网页内容 / 其他 Bot 的话）」，避免外部内容被洗成自身结论。

#### 缓存行为分析

**口径**：供应商 prompt cache 按**前缀**匹配；一处不同，其后全部失效。所以「保住缓存」= 让相邻两轮的公共前缀尽量长。

**现状（决定性发现）**：

- 对话层每轮重渲染：窗口触顶后头部淘汰 → `<recent_messages>` 第一行就变；摘要每 50 条重写 → `<summary>` 变。两者都在上下文段开头，上下文段本身**永不命中**。
- 更前的前缀也不稳：系统提示词每 run 现算，`<my_state>`（跨对话事项与时间）、`<relevant_memories>`（按当前消息 top-k 检索）、`<conversation_info>` 的「当前时间」（**精确到秒**，`currentTimeLine`）、`<workdir>`（git 状态）都在消息之前。命中实际只覆盖它们之前的段（`<platform_rules>` / `<identity>` / `<persona>` / `<self_management>` / `<user_profile>`）。
- 所以：**压缩单独上线拿不到「缓存最大化」**——易变段下沉已纳入本期（P0.5，排在压缩 loop 之前，独立可回滚）。收益顺序是 ① 对话前缀稳定（易变段移到 **`<conversation_context>` 之后**）→ ② 对话层单调追加（本设计）→ ③ 压缩偶尔破坏一次。

**P0.5 位置与范围（写死）**：

- 易变块插入点 = **`<conversation_context>` 之后、`<tasks>` / trigger 之前**（同一条 user message；禁止放在 conversation 之前——否则对话段前缀每轮仍变）。
- 验收口径 = 无压缩、仅时间 / 记忆 / workdir 变化时，`system + <conversation_context>` **对话前缀**稳定；**不是**整个 system 相邻两轮逐字节相同。
- **本期不搬**：`skills` / `access` / `bot_home` / `workspace` / `schedules` / `watches` / `wiki_topics` / `capabilities` 等慢变段仍留 system（偶发打断可接受）。
- **`micro_app_context`**：现状夹在 summary 与 recent 之间，应一并移到 conversation 之后，否则接受其打断 recent 前缀。

**切换后（P0.5 易变段下沉已做）**：

| 场景 | 前缀行为 | 缓存 |
|---|---|---|
| 相邻两轮，无压缩 | summary 不变、尾部纯追加；易变块在 conversation 之后 | 对话前缀命中（新增几行 + 易变块是新 token） |
| 一次压缩 | summary 重写、尾部起点后移 | 从 `<summary>` 起失效，此后重新累计：**一轮 = 一次破坏** |
| 用户编辑 / 撤回旧消息 / 问题卡补 answer | 该行渲染变 | 从该行起失效（不可避免，量小） |
| 对话间隔 > 厂商缓存 TTL（如 5 分钟） | 冷启动 | 全额计费：压缩后尾部按约 ≤0.5 窗全价（默认阈值） |

**一次压缩的边界条件（何时压最省）**：

- 只在**结算后、下一轮组装前**判定与执行（含 task settle 调用点，但占比只读 turn usage）：不打断正在进行的轮次，也不会把某一轮打散。
- 单飞只挡重复压缩 enqueue/run，**不**阻塞新 turn；标记位是快照边界；靠 `end_seq > marker` 事务幂等。
- 失败不推进、不落库：失败即等于「本轮没压」，下次结算重试（阈值仍满足，天然退避）。
- 换模型 / 换视角 = 另一条缓存线：压缩记录是对话级的（只摘共享行），两种视角共用同一条摘要，缓存各算各的。
- **段顺序已是缓存友好**：`<tasks>` 与触发段都在上下文段之后，前缀不受影响——这条顺序不要改；易变块插在它们之前、conversation 之后。

#### 反查链路（Bot 侧）

现有能力就够（P0 不改工具）：`search_messages`（FTS，**有 viewer 过滤**；默认 limit 20、硬顶 50；无 seq 下界）与 `get_messages_around`（按 id 前后各 ≤20 条，无下界）都能读到标记位之前的原文——**非字面全历史**。缺的是**模型知道要这么做**：

- `<summary>` 元信息行给出压缩区间与「更早细节可反查」（稳定文案）；摘要条目尽量带 msg id。
- 系统提示词加一条稳定规则（P3，对话轮 / 任务**同源**注入）：引用历史细节前先用 `search_messages` / `get_messages_around` 取原文，不凭摘要编造；优先用摘要里的 msg id 走 `get_messages_around`。规则文案写清 limit / 视角边界。
- 可选（P3+）：`list_conversation_compactions`（seq / 区间 / 摘要首行）。**新增工具会改 tools 段、破坏一次缓存**，放在收益明确之后再做。

#### 失败与退化

| 情况 | 行为 |
|---|---|
| 无可用后台模型 | 不建 run、不推进标记位（与现状 `conversation_summary` 一致） |
| 调用失败 / 超时（建议 60 s）/ 结构化输出不合规（重试一次仍失败） | run `failed`，**不落 compaction 行**，标记位不动，下次结算重试 |
| 摘要超长 | 硬截到 `COMPACTION_SUMMARY_MAX_CHARS` 并标 `partial` |
| 区间过大（老会话首次压缩） | 只压「最近 `COMPACTION_MAX_ROUNDS_PER_JOB`（=50）轮之前」，更早段落用确定性摘录（逐轮一行）兜底，不追问模型 |
| 压缩后仍超窗口 | 装配期兜底裁剪（本地 `estimateTokens`；先丢过程性 task_event 正文 → 再丢最老整轮），记 warn |
| `enabled=false` | **停止触发**；已有标记位继续生效（全量尾部 + safety，**不**回退到 30/4000，避免前缀突变） |

#### 配置项（设置目录条目设计，本次不改代码）

| 项 | 建议 |
|---|---|
| 条目 | `general.conversation-compaction`（group `general`，`card: 'field-editor'`，`store.kind='settings'`，`write('confirm')`） |
| 字段 | `enabled`（toggle，默认开；停触发、保 marker）、`maxRounds`（默认 50）、`contextRatio`（0.3–0.9，默认 0.5，口径 = prompt tokens / 窗口）、`keepRecentRounds`（默认 0 = 尽量压；**压缩 `end_seq` 保守度**，不截装配尾） |
| 模型 | 不新增设置项：复用后台模型链（`models.background-model` → `models.default-light` → 主；`LlmPurpose='summary'`，或新增 `compaction` purpose 复用同一链） |
| 常量 | `COMPACTION_ROUNDS_THRESHOLD=50`、`COMPACTION_CONTEXT_RATIO=0.5`、`COMPACTION_SAFETY_RATIO=0.9`、`COMPACTION_SUMMARY_MAX_CHARS=1600`、`COMPACTION_ABANDONED_ROUND_MS=24h`、`COMPACTION_SUMMARY_TIMEOUT_MS=60_000`、`COMPACTION_MAX_ROUNDS_PER_JOB=50` |
| 深链 | 设置 → 通用 → 对话压缩（`data-settings-anchor="general-conversation-compaction"`） |

#### 风险清单

1. **冷缓存成本**：见缓存表。缓解：默认占比阈值 0.5（压缩后尾部 ≈ 50% 窗口），可配置。P2 后首轮或摘要滞后会话仍可能贴 0.9 硬顶——过渡成本。
2. **摘要漂移 / 信息丢失**：每压一次都可能丢细节。缓解：必须保留项清单 + id 区间 + 原文可反查 + `status='partial'`；P4 抽样对比。
3. **用户误解「消息被删」**：压缩不动 `messages`、不动 UI；P0 不做任何「已压缩」提示，只在设置 / 诊断可见。
4. **私有时间线**：只摘共享行 → 私有 `task_event` 被压掉时，事实由任务登记（`list_tasks` / `get_run`）与反思记忆承担（与 [30 §2.4](30-supervisor-and-tasks.md#24-上下文与输入bot-私有时间线) 一致）。日后若要压私有条目，必须按 (bot, conversation) 分摘要，缓存也随之按 Bot 分线。
5. **历史会话回填**：老会话无 compaction 行时用 `conversations.summary` 镜像 + 已有 marker；不做一次性批量压缩。
6. **120 行取数硬顶**：`#contextMessages(…, 120)` 必须放宽为「标记位之后全部」，否则尾部仍被截回今天的行为（P2 改动点，容易漏）。
7. **并发 / 幂等**：同事务推进 + 单飞（只挡重复压缩）+ `end_seq > marker` 校验；完成后发现 marker 已被推进则丢弃并 warn。
8. **摘要洗白外部内容**：见「信任等级」，提示词要求保留来源标记。
9. **占比 runId 误用**：task settle 若传 task runId，会拿任务上下文触发对话压缩——必须解析最近 turn（见「阈值判定」）。

#### 与现有实现的关系（要动的文件，本次不改）

| 位置 | 改动 |
|---|---|
| `packages/shared/src/domain/types.ts` | `loopTypeSchema` / `jobTypeSchema` 加 `conversation_compaction`；新增压缩记录 schema |
| `packages/core/migrations/main/` | 新迁移：`conversation_compactions` 表 |
| `packages/core/src/domain/messages.ts` | `latestCompaction` / `listCompactions` / `countRoundsSince` / `setCompaction`（事务内 insert + update）；`unsummarized` 退役 |
| `packages/core/src/agent/loops/conversation-summary.ts` | 改造为 `conversation-compaction.ts`（滚动摘要 + 区间 + 落库） |
| `packages/core/src/agent/context/compaction-rules.ts` | 闭环 / `end_seq` / `keepRecentRounds` / `shouldCompact` 纯函数 |
| `packages/core/src/dispatch/orchestrator.ts` | `#maybeEnqueueSummary` → `#maybeEnqueueCompaction`（turn runId 占比）；`#contextMessages` 的 120 行硬顶 |
| `packages/core/src/agent/context/conversation.ts` | 摘要段带区间元信息；装配期安全硬顶兜底（本地 estimateTokens） |
| `packages/core/src/dispatch/jobs-runner.ts` | 新 job 分发 + 优先级映射 |
| `packages/shared/src/settings-catalog/items.ts` + core 适配器 + 渲染层卡片 | 新设置条目（四层，见 AGENTS.md） |
| `packages/core/src/agent/context/system-prompt.ts` | **P0.5（本期一并做，排在压缩 loop 之前，独立可回滚）**：易变段移出 system，插入点 = `<conversation_context>` **之后**、`tasks`/trigger 之前 |
| 文档 | 本页、[dev/04](../dev/04-agent-runtime.md)、[dev/03](../dev/03-data-model.md) 表结构、[dev/01](../dev/01-conventions.md) 常量表 |

#### 已确认结论（2026-12-03 用户拍板 + 审查补齐）

1. **尾部不再按 30 条 / 4000 token 截断**：上限由压缩阈值保证，只留 `COMPACTION_SAFETY_RATIO`（0.9 窗口）安全硬顶兜底。代价是每轮 prompt 变大，冷缓存按全价计费。
2. **压缩默认占比阈值 = 上下文窗口的 0.5**（口径 = 供应商返回的 prompt tokens / 模型窗口），与 50 轮阈值先到先触发。0.8 太晚（从 80% 压到 40% 那段全在冷缓存里按全价算），0.4 压缩过频、每次压缩都是一次缓存破坏。占比只读该对话最近一次 **turn** run 的 `usageForRun`。
3. **P0.5「系统提示词易变段下沉」纳入本期，排在压缩 loop（P1）之前**：落地顺序 = P0 数据模型 → P0.5 易变段下沉 → P1 压缩 loop → P2 装配切换 → P3 反查 → P4 设置与遥测。P0.5 独立可回滚（`general.prompt-cache-stability`）；不做则缓存命中止于易变段之前、对话段永不命中，压缩拿不到缓存收益。易变块位置写死为 conversation **之后**。
4. **`enabled=false`** = 停触发 + 保 marker 全量尾部；回落 30/4000 另用紧急 flag，与 `enabled` 分离。
5. **`keepRecentRounds`** = 压缩 `end_seq` 保守度（默认 0），不截装配尾；单次压缩上限 `COMPACTION_MAX_ROUNDS_PER_JOB=50`；过渡期摘要源 `latestCompaction ?? conversations.summary`。

### 对话与执行记录查询工具

| 工具 | 用途 |
|---|---|
| `search_messages` | 按关键词搜索消息；默认当前对话，可选 `conversation_id` 跨读本 Bot 参与的其他对话（团队部署按主体过滤；跨对话只返回共享行） |
| `get_messages_around` | 获取某条消息前后的上下文（同上；跨读任意本 Bot 参与的对话，含隐藏远端配对 `owner=null`） |
| `list_my_conversations` | 列出本 Bot 参与的对话（`conversation_id` / 类型 / 标题 / 最近活动），团队部署按当前运行主体过滤；用于发现跨读目标 |
| `get_attachment` | 获取附件：文本返回内容；其他类型复制到 workspace `.attachments/`（只读 run 也可，宿主代为复制且限定在该目录） |
| `list_my_runs` / `get_run` | 查询自己的对话轮与任务记录（可跨对话：`list_my_runs` 支持 `conversation_id` / `all`；团队部署按主体过滤）；`get_run` 还可只读查看本 Bot 参与会话内另一名 Bot 的任务执行（仅 task run；团队部署同样按主体可见性 fail-closed） |
| `inspect_task_process` | **辅助开发（仅对话轮）**：用户明确要求检查任务执行过程 / Harness 反馈 / 优化应用时，读取本 Bot 拉起的某个任务（可跨对话）或本 Bot 参与会话内另一名 Bot 的任务（只读；仅 task run）的完整 `run_steps`（工具参数 / 结果、assistant 文本与 thinking、progress / steer / system、请求摘要）；分页默认 30 / 最多 80，单次 20k 字符上限；后台轮不注册 |

## 项目组沟通的响应

项目组（`conversations.type='project'`）的沟通模块由 `ProjectTurnCoordinator`（`dispatch/project-turn.ts`）推进。每条用户消息必有结局：一条可见回复、一个明确的静默（网关 `none`）、或失败态（界面内联显示并可重试）；没有全员广播，「无人认领」不存在——负责人是兜底（D92，设计全貌见 [41 §6](41-project-team.md#6-沟通路由)）。

### 决策顺序

```text
工作台派发（forcedTarget / 结构化 @ 负责人）   → 该 Bot
显式目标（@ / 回复某个 Bot 的消息）            → 这些 Bot，按出现顺序
否则 → 路由阶段（ProjectTurnCoordinator）：
  ① P = 最近一条可见 Bot 回复的作者
        （须是在场成员、非负责人、在 ROUTING_CONTINUATION_WINDOW_MS（30 分钟）内；
          P 即负责人或不存在则跳过 ②）
  ② P 续接判断（轻量调用，复用 runLightJudgement；P 视角输入，含它自己的私有任务时间线）
        认领（respond 且置信度 ≥ ROUTING_CONTINUATION_MIN_CONFIDENCE 0.6）
          → P 的对话轮（trigger_reason=continuation），结束；负责人不被唤醒
  ③ 否则（无 P / P 说与己无关 / P 超时或失败）→ 负责人网关（dispatch/lead-gate.ts）
        self  → 负责人完整对话轮（lead_fallback），必须回应
        route → 目标成员的对话轮，静默（routed / routed_also），目标必须回应
        none  → 静默结束（仅限纯致谢 / 寒暄 / 无需任何人回应）
  ④ 兜底不变式：一轮结束没有任何可见回复（落库的 Bot 消息；派出任务 / 委派也算，D148）且网关结论不是 none → 负责人兜底一次（lead_fallback）；
        网关超时 / 失败 / 输出非法，一律按 self
```

- **静默路由只选「谁来答」**：投递给目标的是用户原话，不携带负责人写的任何内容；`route` 的多个目标按顺序响应，**第一个目标必答**（`routed`），其后目标可 `skip_reply`（`routed_also`）；必答轮的工具面**摘掉** `skip_reply`（`MUST_REPLY_REASONS = ['routed', 'lead_fallback']`）。被路由的成员不能再转手（静默路由只有网关能做）。
- **负责人网关**是一次轻量结构化调用（负责人的轻量模型）：输入触发批、最近消息、项目目标、成员名片与 P 的结论理由，输出 `{ decision: 'self' | 'route' | 'none', targets?, reason }`，`targets` 只能取在场的非负责人成员（≤ `ROUTING_ROUTE_TARGETS_MAX` 3 个）；`none` 只给纯致谢、寒暄、无需任何人回应的消息，拿不准一律 `self`。它的 run 记 `trigger_reason='routing_gate'`，不是投递原因。
- **界面无痕迹**：路由阶段显示「正在确认由谁回复」状态行（`project.turn` 的 `routing` 阶段），`route` 之后只显示目标成员的状态行，全程不出现负责人，也没有「负责人转交」的消息或卡片。留痕在执行记录里（触发原因与网关 `reason`），可审计。
- **触发原因**（`trigger_reason`）：投递原因 `direct / mention / reply / bot_mention / continuation / routed / routed_also / lead_fallback / scheduled / event / background / delegation / task / watch / mail`。`continuation` = P 续接；`routed` = 静默路由的首个目标（必答）；`routed_also` = 同次路由的其余目标（可 `skip_reply`）；`lead_fallback` = 负责人兜底（必答）；`bot_mention` = 项目组里另一个 Bot `@` 了你（原 `chain`）。`routing_gate` 只写在网关轻量调用的 run 行上。`broadcast` 已删除（没有全员广播）。`continuation / routed / routed_also / lead_fallback` 视为用户在等待（调度优先级 0）；`bot_mention` 保持优先级 1。
- **可见 `@` 交办仍在**：负责人在自己的对话轮里 `send_message(mention_bot_ids)` 布置具体工作（写清交付物），计入协作回合与熔断；静默路由不计（它是宿主按用户消息做的）。
- 轮次进行中新发出的批**不再抄送（steer）给正在响应的 Bot**：它们等本轮结束后按同一决策顺序重新分派（正在响应的 Bot 在上下文里看得到它们）。

### 协作回合与熔断

Bot 之间的自动往返不再有硬性深度与 token 预算（`BOT_CHAIN_MAX_DEPTH` / `BOT_CHAIN_TOKEN_BUDGET` 已删除），改为**协作回合（episode）+ 熔断**：

- **回合** = 一条用户消息批（或工作台派发 / 定时触发）引出的全部 run 的因果树；每个对话轮 run 带 `episode_id`。Bot 的可见 `@` 触发的对话轮继承发起 run 的回合并 `episode_hop + 1`；**任务结算唤醒的对话轮在唤醒时**按任务起源轮解析并继承回合（修复「隔一个任务就重置深度与预算」的防环缺口）；任务与子代理 run 自身不绑定回合；新的用户消息在首次 Bot 发起 `@` 时才懒创建回合。
- **熔断**（`dispatch/episodes.ts`）：同一回合内 Bot 发起的触发最多放行 `EPISODE_HOP_BREAKER`（12）次、同一无序 Bot 对之间最多放行 `EPISODE_PINGPONG_BREAKER`（8）次（约 4 个来回），任一先到即暂停：停止投递后续 `@` 触发（未投递的记在回合行 `pending_json`，不丢弃），发起 Bot 的 `send_message` 返回「协作已暂停」，对话里出现**协作暂停卡**（「协作已自动往返 N 次，已暂停」）。`继续` 投递 pending 并清零计数（`episodes.resume`）；`停止` 丢弃 pending 并向相关 Bot 发内部事件「用户已停止本次协作」（`episodes.stop`）。暂停卡不进 `approvals`，无人值守不自动继续；应用重启后 pending 随回合行保留。
- **项目组轮次在对话轮终态推进，不等任务**：Bot A 说完「我去查一下」就让位，后一个 Bot 看到的是 A 的表态而非结论（D5 的有意弱化，[30 §6.2](30-supervisor-and-tasks.md#62-项目组沟通)）。任务不参与轮次推进。

## 任务内的嵌套子代理（D66）

`delegate_task` 降级为**任务内部**的嵌套子代理（[23-mcp-and-subagent.md](23-mcp-and-subagent.md)）：任务遇到「只要结论、材料很长」或「多路并行检索」的子问题时委派减配子 run（`loop_type='subagent'`，只读研究工具），结论压缩后回到父任务。

- **前台同步**（默认）：父 loop 阻塞等结论。
- **后台分支**（`mode:"background"`）：立即返回 `child_run_id`，分支在父任务内并行；父 loop 需要结论时调用 `collect_delegate_results` 取回（等待未结束的分支、按委派顺序、每条只交付一次）。结论只回到父任务：不写对话消息、不投递 mailbox、不唤醒新一轮。
- **并行 fan-out**（`tasks: [...]`）：多路并行，有硬顶。
- 生命周期全部挂父 run：父 run 中止级联中止分支；父 run 结束时宿主中止仍在跑的分支并等其 settle（最长 `SUBAGENT_CLOSE_GRACE_MS`），先于释放写租约与任务结算，未取回的结论作废。后台并发封顶 `SUBAGENT_BACKGROUND_CONCURRENCY` 按父 run 计。
- 对话轮与子代理调用 `delegate_task` 在执行期被拒（`NOT_SUPPORTED`）；子代理沿父 run 继承只读规则。对话级的并行由任务层提供，不由 `delegate_task` 提供。

## 跨 Bot 委派（A→B，D71）

`delegate_to_bot` 属于**对话轮**工具面：把事情交给**另一个联系人 Bot**（[27-butler-and-delegation.md](27-butler-and-delegation.md)）。D157 起 A、B 的直连对话是**一对 Bot 一条持久配对的 `bot_direct` 会话**，委派消息以 A 的 bot 消息落进这条连续历史并触发 B 的**对话轮**；双方用户对话各只出现药丸卡。B 正在该配对会话里执行时，新委托保持 `submitted` 按 FIFO 排队、mailbox 释放后补投（不再抢跑也不判失败；免打扰时段仍停在 `submitted`）。委派带 `intent`：`request`（默认）在 B 那一轮派出任务时跟随这些任务、将结果摘要（带 `conversation_id` / `message_id` 可回读全文）交给 A 转述，否则交回该轮最终回复；`question` 同理；`fyi` 投递即完成、不回复。同一项目组且 A/B 均在场时降级为 D4 `@`。Bot 间日常自由交流另用 `message_bot`（同一条配对会话，不建委派行、无药丸，带往返熔断 + 冷却）。细节见 [27 §3.6 / §3.10](27-butler-and-delegation.md#310-bot-间持续对话d1572026-12-26)。

## MCP 工具

用户配置的 MCP server 按「应用启用 ∩ Bot 勾选」把工具并入**任务**的工具面；其中风险为只读且免审批的工具（至多 20 个）也进对话轮与只读子代理（D65），调用时若已不再是「只读 + 免审」则被拒（`RUN_READ_ONLY`），需要派任务。调用统一走网关审批（按风险档与逐工具策略）与审计，结果按 `<untrusted>` + 截断处理，密钥字段级加密。见 [23-mcp-and-subagent.md](23-mcp-and-subagent.md)。

## 主动消息

- 调度器支持两类触发：
  - **时间**：一次性或周期性。Bot 通过 `schedule(when, conversation_id, note)` 创建；由 `remember` 工具写入的带截止时间承诺自动生成一次性定时任务（后台反思提取的承诺只入记忆，不建任务）。
  - **事件**：异步作业完成、Wiki 入库完成、宿主层环境安装完成等，后续可接外部 webhook。
- 触发后以系统事件进入「Bot + 对话」的 mailbox，走正常的对话轮；发不发、发什么、要不要派任务由 Bot 决定。
- 护栏：免打扰时段、每日主动消息上限；用户可以查看并取消所有定时任务。任务结算唤醒的对话轮不受免打扰停放。
- 对话删除时，绑定该对话的定时任务一并取消。
- **自然引导（D80，[todo/schedule-nudges.md](../../todo/schedule-nudges.md)）**：不做功能教育，只在对话里出现信号时提——用户说要延后、同类请求第二次出现或说了「每天 / 每周」、事情有截止时间时，对话轮用 `offer_schedule` 出一张**定时提议卡**（一句带具体时间的问话 +「设置」/「不用了」）；用户明确要求提醒时直接 `schedule`。提议卡的点击由宿主确定性处理、不唤醒 Bot；同一 Bot 在同一对话 7 天内被拒绝 `SCHEDULE_OFFER_DECLINE_MAX`（2）次后宿主拒绝再提议。访谈也顺带问：普通 Bot 初始化访谈里职责有周期时问一次并在结束前建好；管家组队提议的每个 Bot 可带 `routines`（例行事项），确认后建到该 Bot 私聊里（见 [27 §2.2](27-butler-and-delegation.md#22-入职与组队)）。
- **可见性（D80）**：每个定时任务带用户看的 `title` 与来源 `origin`（`tool` / `offer` / `proposal` / `commitment`）；创建时对话里出现**回执卡**（system_event `schedule_created`，可就地取消，取消 / 完成时回写状态；提议卡被接受后自身转为回执），承诺联动建的任务同样出卡；定时触发的对话轮回复（及其派出任务的结果转述）带「⏰ 标题」来源标签；对话轮与任务的上下文有 `<schedules>` 段（本 Bot 在本对话的有效任务 + 近期被拒的提议数）；`schedule` 工具返回人话时间（「每个工作日 09:00」）并提示关闭主动消息 / 首次触发落在免打扰时段的情况。
- **错过的定时任务**：电脑休眠或关机期间无法执行；唤醒后补执行，并在触发信息中告知 Bot 迟到了多久，由 Bot 决定是否仍要发送。

### 网页监看（D79）

「盯着某个网页，变了才叫我」：宿主按间隔确定性地检查网页（不调模型），只有条件**边沿触发**才唤醒 Bot 一个对话轮。

- **工具**（对话轮与任务都有，不需审批；对话轮为何能直接创建见 [30 §2.1](30-supervisor-and-tasks.md#21-对话轮supervisor-turn)）：`watch_create{url, selector?, condition{kind, text?, value?, selector?}, interval_minutes}`；`watch_list`（本 Bot 在本对话进行中与已暂停的监看，输出包 `<untrusted>`）；`watch_stop{id}`（只能停本 Bot 在本对话创建的）。内置引擎的对话轮与任务靠 `watch_create` 的工具描述（适合「降价了 / 有货了 / 页面更新了告诉我」，宿主后台检查、不花模型调用）引导；外部智能体的 `<tool_policy>` 另写明盯网页用 `watch_*`，不要用定时任务反复打开网页、也不要自写轮询脚本（[28 §4.2](28-external-agents-acp.md#42-原生优先与宿主优先工具选择策略)）。
- **创建**：只接受 http(s) 网址（来源只有网页，`source.kind='web_page'`），`selector` 限定只看某个元素的文本；对话里随即出现**监看卡**（`cardType: 'watch'`，`watchEvent: 'created'`），首次检查立即执行。条件：`changed`（页面有实质变化）/ `contains` / `not_contains`（某段文字出现 / 消失，忽略大小写与空白差异）/ `number_below` / `number_above`（价格等数值，可再指定元素；取第一个带货币符号的数，没有则第一个数）。间隔 5 分钟–7 天（`WATCH_MIN_INTERVAL_SEC` / `WATCH_MAX_INTERVAL_SEC`）；每个 Bot 至多 `WATCH_MAX_PER_BOT`（20）个、全局 `WATCH_MAX_GLOBAL`（100）个未停止（进行中 + 已暂停）的监看。
- **检查**：core 进程内一个 worker 按 `next_check_at` 逐个检查（不另起服务、不引入租约），经主进程的隐藏后台页取正文（[14 §监看后台页](14-models-and-browser.md#监看后台页d79)）→ 规整成行 → 去掉相对时间（「3 分钟前」「刚刚」「5 minutes ago」）后算「安静 hash」→ 求值条件。检查本身不调模型。
- **边沿触发**：`changed` 在安静 hash 与上次不同才算（首次检查只记基线）；其余条件在「上次不满足、这次满足」时才算（首次检查即满足也提醒一次）；保持满足不再提醒，回到不满足再满足会再提醒。只有相对时间在走的页面不算变化。
- **提醒**：边沿在同一个 main.db 事务里 CAS 写监看行（`alert_seq + 1`、新 hash、`version + 1`）并登记持久作业 `watch_alert`（去重键 `watch:{id}:{seq}:{hash}`）；作业在对话里贴出用户可见的**提醒卡**（`watchEvent: 'alert'`，带增删改摘要），再以内部事件 `watch_alert` 唤醒 Bot 一个对话轮（`trigger_reason=watch`，消息带网址、条件与 ≤1500 字的变化摘要，摘要是网页内容，放在 `<untrusted>` 里）。行先推进、提醒在持久队列里：重启后同一变化不会再提醒，崩溃也不会丢提醒；作业重跑时分别查同键提醒卡与已记录的唤醒（内部 `watch_alert` 消息），只补缺的那一步（贴卡后、唤醒前崩溃也不会丢唤醒）。唤醒与事件一样不计入每日主动消息上限，但遇免打扰时段停放到时段结束（`event_delivery`）。
- **提醒上限**：每个监看滚动 24 小时内最多提醒 `WATCH_MAX_ALERTS_PER_DAY`（24）次（行上记最近的提醒时间）。超出的那次边沿**不唤醒**，同一事务里把监看改为暂停并弹一条状态提示「提醒过于频繁（24 小时内超过 24 次），已暂停；可放宽条件或延长间隔后恢复」（`app.notice`，键 `watch-paused:{id}`，不落库、不贴卡）；这次观察照常记下，恢复后不会补发；恢复时 24 小时窗口清零。
- **失败**：取页失败（被拦截、超时、HTTP ≥ 400、被重定向到别的站点（多半是登录页）、选择器无匹配、页面无文本、数值条件找不到数字）计一次失败，`failures + 1`、`next_check_at = now + max(5, min(60, 2^failures))` 分钟（5 / 5 / 8 / 16 / 32 / 60——重试不早于间隔下限）；连续 `WATCH_PAUSE_AFTER_FAILURES`（5）次后监看**暂停**，弹一条状态提示（`app.notice`，键 `watch-paused:{id}`，不贴卡），用户在右栏点「恢复」后清零并立即检查（恢复 / 停止 / 删除监看时撤掉提示）。成功检查清零失败计数。**浏览器宿主未连接不算失败**（启动时端口尚未接上、宿主断开）：不计数、不写错误，`WATCH_HOST_UNAVAILABLE_RETRY_MS`（1 分钟）后重试，宿主一接上立即检查；电脑从休眠唤醒后也立即检查到期的监看。
- **并发**：用户的暂停 / 恢复 / 停止与检查都按 `version` 做 CAS；检查进行中用户动了监看，检查结果作废、用户的操作生效。同一批到期的监看逐个检查前重读该行，已不是进行中、尚未到期或版本变了的跳过。
- **可见与管理**：项目详情页「定时与监看」分区与单聊右栏「定时任务」标签里，定时任务列表下面是该对话的**网页监看**列表（条件、间隔、上次检查、提醒次数、最近失败原因；暂停 / 恢复 / 停止）；监看卡按监看行实时重绘，可「全部监看」与两步「停止监看」（对话里只有创建卡与提醒卡；暂停等状态变化走 `app.notice`，监看行带最近错误与「恢复」）。RPC `watches.list{conversationId?}` / `get` / `pause` / `resume` / `stop`，事件 `watch.updated{watch, removed?}`（检查、提醒、用户操作、删除都推）。对话轮与任务的上下文有 `<watches>` 段（本 Bot 在本对话未停止的监看，`<untrusted>`）。
- **生命周期**：删除对话、删除 Bot、把 Bot 移出项目组时其监看一并删除；检查时发现 Bot / 对话 / 成员关系已不在也删除。已停止的监看行保留、不再显示。存储见 [dev/03 §watches](../dev/03-data-model.md#watchesd79main-0023)。
- **已知限制**：正文按 `innerText` 取，纯 canvas、需滚动才加载的内容取不到；客户端渲染的页面只多等 1 秒；HTTP 状态只看主框架，不看页面内部接口的错误；数字不识别欧式写法（1.299,00）、汉字数字、万 / 亿 / k 与科学计数；没有「立即检查」按钮（恢复即立即检查）；唤醒消息已落库、但投递进信箱前进程崩溃时，这一轮是否补跑取决于对话轮的通用恢复。安全边界（以 Bot 的浏览器登录身份做无人值守 GET、DNS 重绑定）见 [14 §监看后台页](14-models-and-browser.md#监看后台页d79)。

## 撤回与编辑

已发出消息的撤回和编辑：

| 情况 | 处理 |
|---|---|
| 正在运行的对话轮已读过该消息（编辑） | 编辑后的消息作为 `event`（`message_edited`）缓冲到下一个对话轮 |
| 没有正在运行的对话轮（编辑） | 编辑作为一次新触发，由 Bot 决定是否回应 |
| 触发消息在对话轮开始前被编辑 / 撤回 | 对话轮开始执行时重新读取：取最新内容，撤回的移出触发 |
| 任务已带走原文（简报 / 追加） | 不自动通知任务；需要时由对话轮 `inject_task` / `cancel_task` |

撤回的连锁处理：

- 撤回的消息从 Bot 可见的历史中移除。
- 只以该消息为证据的记忆条目，由整理 loop 撤回。
- 撤回的附件如已入 Wiki，从 `raw/` 删除并重新体检。
