# 30 对话轮与任务（Supervisor + Tasks）

今天 Bot 的一次响应既是**对话轮次**又是**执行单元**：用户发消息 → 起一个 loop → loop 既干活又说话 → loop 结束才算这一轮结束。由此派生三个问题：

1. **对话被执行阻塞**。长任务期间 Bot 不是「在忙」，而是「不在」——它的唯一 loop 正在跑工具，用户说什么都只能作为注入塞进那个 loop，由那个 loop 顺手处理。
2. **新指令只有一种处理方式**。`mailbox.deliver` 对运行中的 loop 一律 steer（`packages/core/src/scheduler/mailbox.ts` `deliver`），Bot 没有机会决定「这该打断当前任务」「这是另一件事，并行做」「这要等当前任务结束」。
3. **并行能力几乎没有**。每个（Bot, 对话）同时最多一个 loop，这是 workspace 不冲突的保证，但也是并行的上限。

本文把这两个角色拆开：**对话轮（supervisor turn）负责沟通与调度，任务（task）负责执行**。决策：D75。设计上这是对 D66（SubAgent）、D71（委派）、D72（外部引擎）三套机制的**归并与化简**，不是第四套机制。

执行方案与实施记录见 [todo/supervisor-and-tasks.md](../../todo/supervisor-and-tasks.md)。**已实现**（2026-10-08，W0–W4 与审查修复；执行模型的现行描述见 [02-execution.md](02-execution.md)）。实现期对本文的细化已折入下文，凡标「（见 DEV-0xx）」的条目记在 [dev/DEVIATIONS.md](../dev/DEVIATIONS.md)，2026-10-08 经用户确认；第 1 节的「现有实现」与第 10 节的改动指路保留为实施前的分析。

相关：D2（执行中注入，本文修订）、D5（项目组顺序响应，本文修订）、D29/D30（写入租约与检查点，本文扩展；D123 细化租约粒度到写域）、D37（授权有效期，本文收紧）、D48/D54/D55（Bot 发消息、中间说明、状态行）、D49/D67（中断与 durable，本文改适用对象）、D56（Loop 续接，本文修订）、D58（对话内设置）、D66（SubAgent，本文降级其定位）、D70/D71（管家与跨 Bot 委派，本文照搬其状态机与回贴范式）、D72（外部智能体引擎，本文化简其让渡面）、D123（并行写任务与任务间协调，本文 §5 / §9.3 / §2.2 / §2.4.5 的「D123 修订」处由其修订）、D147（Bot 发言模型整理：P1 发送前吸收保留；P2 的 `ack` 由 D148 状态覆盖取代）、[01-conversation.md](01-conversation.md)「消息原则」（内部事务，本文扩展为按 Bot 归属的私有条目）。

## 决策

- **D75 对话轮与任务分治**：
  1. **两层 loop，寿命差一个数量级**。**对话轮**（`loop_type='turn'`）由消息 / 定时 / 事件触发，秒级，发完消息立即结算；**任务**（`loop_type='task'`）由对话轮显式派出，分钟到小时级，多条可并行。对话轮**永不等待任务**——任务结算是一个事件，事件唤醒下一个对话轮。
  2. **职责切分即权限切分**：**写操作与长时工作只发生在任务里，对话轮只读**。对话轮的工具面 = 对话核心 + 只读上下文查询 + 任务管理 + 异步托管动作（委派、定时、Wiki 入库、管家提议）；任务的工具面 = 现有完整工具面。由此对话轮不需要写租约、不需要沙箱升级、不需要命令审批，跑得勤也不危险。
  3. **串行的是对话轮，不是执行**。每个（Bot, 对话）同时最多一个对话轮（mailbox 不变，D2 的「执行中收到新消息」语义由「无条件注入当前 loop」改为「进入下一个对话轮，由 Bot 决定」）；任务在对话轮之外，受对话级与全局并发封顶。
  4. **路由决策是枚举化的工具调用**，不是自由文本：`start_task` / `inject_task` / `cancel_task` / `list_tasks`，宿主逐项校验归属与配额。「重新执行」= `cancel_task` + `start_task({continues_task_id})`，不设独立原语。
  5. **写互斥用租约，不用物理隔离**（**D140-1 / D140-4 修订**）：~~同一 cwd 同时最多一个写任务~~——内置写任务改为**共享写租约**（同一 cwd 可多个），互斥下沉到文件级自动认领；只保留外部智能体整根 run 与宿主操作（revert / 应用）的独占租约。~~git worktree 隔离明确不做~~——D140-4 起 worktree 作为 **opt-in** 实施（§9.1 已重写），默认路径仍是共享租约 + 认领；任务模型只留 `cwd` 这一个口子，日后换隔离策略不动执行模型。
  6. **可靠性的全部是「任务必有结算」**：任务先落盘再启动；结果条目是结算的事实来源——**先写私有结果 / 失败条目（main.db），再写任务终态（runs.db）**，两库不能同一事务，靠「每任务至多一条终态条目」的唯一索引幂等 + 启动修复补齐；唤醒对话轮按 at-least-once 投递，对话轮终态时标记消费，启动对账 + reaper 补投未消费的结果（宁可重复一次，不可静默丢失）。拆分后最严重的用户可见故障不是慢，而是沉默——整个状态机围绕消除沉默设计。
  7. **消息所有权：进度直达，结果经对话轮总结，报告在任务卡里**（2026-11 修订）。任务的中间说明是一条覆盖更新的状态通知（状态行 / 任务卡，§6.1），不进对话气泡；任务的最终结果**不直接发给用户、也不进对话**，而是写入 Bot 的私有时间线（§2.4）并唤醒对话轮：执行报告全文只在任务详情页里由用户自己查看，对话轮结合历史**按结论口径转述**（成功默认一句结论；失败 / 风险才展开，§6.1）。对话里永远不出现长报告原文，不需要「不要复述」之类的补救指令。**对话轮被唤醒是宿主确定性判断**（§3.3）。
  8. **路由必须留痕**：`start_task` / `inject_task` / `cancel_task` 在对话中生成并重绘任务卡。无声路由是禁止的——用户发出的指令去了哪里，必须看得见。
  9. **对 D72 的化简**：**对话轮固定走内置引擎，外部 Agent 只作任务引擎**。`runtime.agent` 的语义从「Bot 的引擎」变为「Bot 的任务引擎」。人设 / 记忆 / 路由 / 审批 / 项目组沟通 / 委派 / 提示词逐轮刷新不再让渡；「`delegate_task` 不提供」这条让渡消失（并行由宿主任务层提供，不依赖 Agent 自身支持）。无内置模型的用户按 §8.4 两级降级，并显式承认那是降级。
  10. **深度 1**：任务不能再派任务（同 D71 单跳理由——链式结算是真正难的部分）。任务内部照常可用 D66 `delegate_task` 或外部 Agent 自带的子代理。
  11. **Bot 私有时间线（UX / GX）= 同一张消息表上的一层归属**：Bot 与任务之间的往返（交代、追加、取消、提问、结果、失败）作为 `kind='task_event'` 的消息写进对话本身的消息表，带 `owner_bot_id`——只进该 Bot 的上下文，不进用户可见流，也不进项目组里其他 Bot 的上下文。Bot 看到的历史 = 对话可见消息 ∪ 自己的私有往返，按 `seq` 天然交错成一条时间线：单聊即 UX，项目组即 GX，**不另建列表**。任务内部的工具调用与模型往返仍只在 `run_steps`。现有内部事务（wiki / 环境 / 技能 / 调度 / 凭据）保持对话共享，不改归属。



## 1 现状与归并关系



### 1.1 已有的零件

拆分所需的机制大部分已经存在，只是被摆成了另一个形状（下表为 **D75 实施前**的代码；实施后 `SubagentHost`、`#pendingSteers` / `#steerRunningRun`、`#injectDelegateFollowUp` 均已删除，职责分别归 `dispatch/tasks.ts` `TaskHost`、任务注入 `TaskRunControl` 与 mailbox 缓冲）：


| 本文需要                    | 现有实现                                                                   | 位置                                                                     |
| ----------------------- | ---------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| 对话轮串行器                  | 每（Bot, 对话）一个 mailbox，同时最多一个 loop                                       | `packages/core/src/scheduler/mailbox.ts`                               |
| 向运行中执行体注入               | `RunHandle.steer()`；落不下时缓冲 `#pendingSteers`                            | `packages/core/src/dispatch/orchestrator.ts` `#steerRunningRun`        |
| 任务注册表 / 并发计数 / abort 入口 | `SubagentHost`（对话级后台子 run 锚点、`runningCount`、`abortForConversation`）    | `packages/core/src/agent/subagent.ts` `SubagentHost`                   |
| 结算后回注对话                 | 后台子 run settle → `onFollowUp` → `#injectDelegateFollowUp`              | `packages/core/src/dispatch/orchestrator.ts` `#injectDelegateFollowUp` |
| 任务状态机 + settle 钩子 + 结果卡      | D71 委派：`submitted/working/completed/failed/cancelled` + `onRunSettled` | `packages/core/src/dispatch/delegation.ts`                             |
| 执行体 = 可审计单元             | `runs` 表（`loop_type` / `engine` / `continued_from_run_ids`）            | `packages/core/src/domain/runs.ts`                                     |
| 写互斥 + 排队 + 前后快照         | `ensureWriteLease` / `waiting_lease` / 影子仓库检查点                         | `packages/core/src/workdir/service.ts`                                 |
| 任务过程回放                  | D56 的 `buildRunDigest`                                                 | `packages/core/src/agent/context/continuation.ts`                      |
| Bot 私有时间线的形状           | 同一张消息表两条读路径：Bot 上下文读 `list()`（含内部事务），用户 UI 读 `listVisible()`，内部事务不推 `message.created` | `packages/core/src/domain/messages.ts` `isVisibleToUser` / `listVisible`；orchestrator `#appendSystemMessage` |


**结论：这是重新接线，不是新栈。** 真正新增的只有「对话轮」这一层薄的、只读的、枚举化决策的 loop，以及任务层的结算对账。

### 1.2 与 D66 / D71 的定位关系


|     | D66 `delegate_task`   | D71 `delegate_to_bot`   | D75 任务             |
| --- | --------------------- | ----------------------- | ------------------ |
| 执行者 | 同 Bot 的减配子 run（只读研究集） | 另一个联系人 Bot 的对话轮（及其为此派出的任务） | 同 Bot 的完整执行体       |
| 发起者 | 执行中的 loop（任务内部）       | 对话轮                     | 对话轮                |
| 消息  | 不写用户消息                | B 私聊出现代发消息              | 中间说明在状态行 / 任务卡；结果进 Bot 私有时间线 |
| 回传  | 压缩结论进父 loop           | 对话轮回复或各任务结果拼接，截断贴回 A 为卡 + follow-up | 私有结果条目 → 对话轮按结论口径转述；报告在任务卡 |
| 并发  | 后台 / fan-out，对话级封顶    | 异步单跳                    | 对话级封顶，1 写 N 读      |


**D66 降级为「任务内部的嵌套子代理」**：它的三种模式（前台 / 后台 / fan-out）仍然有用——任务内部「只要结论、材料很长」的子问题照旧——但「后台委派 + 对话级锚点 + follow-up 注入」这一组职责**移交任务层**，不再由 `delegate_task` 承担（否则有两套对话级并发计数与两套结算路径）。实现：`SubagentHost` 删除，任务层 `TaskHost` 承担对话级的注册、并发与结算；`delegate_task` 的后台模式退回「父任务内的并行分支」，结论由父 loop 调 `collect_delegate_results` 取回，从不进对话、不唤醒新一轮（[23-mcp-and-subagent.md](23-mcp-and-subagent.md)）。

**D71 不变**：它本来就是异步 + 结果卡 + 禁止复述的范式，本文照搬其**状态机与 settle 钩子**；「禁止复述」不沿用——D75 的任务结果经对话轮转述，天然只有一个出口（§6.1）。`delegate_to_bot` / `cancel_delegation` / `propose_`* / `suggest_route` 归入**对话轮**工具面——它们正是「立即返回、宿主干活」的那一类（`list_bots` 是只读名片，对话轮与任务都有）。

**跨 Bot 委派的结果**：B 被委派触发的是对话轮，需要动手时派任务；按 intent 取结果与跟随任务的规则见 [27 §3.6](27-butler-and-delegation.md#36-intent-与跟随任务)。

## 2 两层模型



### 2.1 对话轮（supervisor turn）


| 项           | 规定                                               |
| ----------- | ------------------------------------------------ |
| `loop_type` | `'turn'`（替代今天的 `'response'`）                     |
| 触发          | 用户消息批、`@` / 回复、项目组路由（续接 / 网关）通过、定时、事件、D71 委派、任务结果 / 失败条目（§2.4）、设置完成续跑、网页监看条件满足（D79，`watch`） |
| 并发          | 每（Bot, 对话）同时最多一个（mailbox 不变）；调度优先级沿用今天的响应 run 规则 |
| 引擎          | **固定内置 pi**（§8.4 降级除外）                           |
| 轮次上限        | 不设（`TURN_MAX_TURNS=0`）。提示词要求 Bot 自行估计工作量并立量化线：超简单的（一两次只读查询能收口的）直接答，预计超过一两次只读查询才能收口的与一切要动手的用 `start_task`；没派任务也不因步数失败 |
| 可写          | 消息；任务（派出 / 注入 / 取消）；记忆候选、Wiki 入库请求、定时任务、网页监看、技能生成请求、应用设置（异步托管动作）  |
| 不可写          | 文件写入、改状态的命令、浏览器、媒体生成、技能安装、环境安装——一律经任务（只读文件与只读命令例外，见下）                  |
| 结束          | 最终回复自动发送（D48 不变）；无话可说时 `skip_reply`              |


**工具面**：


| 组        | 工具                                                                                                                                              |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| 对话核心     | `send_message`、`skip_reply`（任务报告不在对话里转发，用户在任务卡查看，§6.1）                                                         |
| 只读查询     | `search_messages`、`get_messages_around`、`get_attachment`、`list_my_runs`、`get_run`、workspace / workdir / Bot Home 只读读取（read / ls / grep / find）与**只读命令**（`bash` 经 `isReadOnlyCommand` 闸门，非只读命令直接拒绝并提示拉任务）；该 Bot 风险为只读且免审批的 MCP 工具（至多 `TURN_MCP_READ_TOOLS_MAX` 个，D65，见 [23](23-mcp-and-subagent.md)） **D91 修订**：这一项改为只读两件套 `capability_search` / `capability_call`（Bot 的外部能力清单在系统提示的 `<capabilities>` 段，对话轮不再逐个挂 MCP / 应用工具、run 开头不再连服务器），见 [40](40-capability-mounting.md) §3、§5。 |
| 任务管理     | `start_task`、`inject_task`、`cancel_task`、`list_tasks`                                                                                           |
| 辅助开发（只读） | `inspect_task_process`：仅在用户明确要求检查任务执行过程 / Harness 反馈 / 优化应用，或核对本 Bot 参与会话内另一名 Bot 的任务执行时，读取该任务的完整 `run_steps`（含工具参数 / 结果、assistant 文本与 thinking、progress / steer / system、请求摘要；跨 Bot 仅 task run、只读并保留团队主体隔离）；普通对话与后台轮不调用，见 §2.4.1 的 2026-12 增补。 |
| 异步托管动作   | `delegate_to_bot`、`cancel_delegation`、定时任务、网页监看（`watch_create` / `watch_list` / `watch_stop`，D79）、Wiki 入库请求、应用设置（`settings_search` / `settings_read` / `settings_change`，D89：档位由宿主裁定，写入与出设置卡均由宿主确定性执行，见 [38](38-conversational-settings.md)）、记忆候选（`propose_profile_change` 在对话轮里非阻塞提交）、技能生成请求（`create_skill`，只登记 `skill_authoring` 后台作业，生成、验证、启用都在后台 loop 里完成；见 DEV-013）；管家另有 `propose_bot` / `propose_bots` / `propose_project` / `suggest_route`；`list_bots` |
| 轻量检索（可选） | `web_search` / `web_fetch`，按 Bot 配置开关；不设步数上限（见 DEV-017）                                                                                       |


**网页监看（D79）在对话轮工具面**：创建监看只是登记一个由宿主确定性执行的只读检查（取页在宿主的隐藏后台页里完成，不操作页面），与定时任务同属异步托管动作，对话轮可直接 `watch_create`；任务的工具面也有这三个工具。监看本身见 [02 §网页监看](02-execution.md#网页监看d79)。

对话轮只读这条**在执行期校验**，不只靠不注册工具：与 D71 单跳同理——注册期摘除是让模型少看到无用工具的优化，工具网关按 `loop_type='turn'` 硬拒一切写路径（`RUN_READ_ONLY`）才是保障。对话轮的工具面里没有完整 `bash`——只有只读命令（`buildCodingTools` 的 `readOnlyBash`：`isReadOnlyCommand` 判为只读的 `git status` / `log` / `diff` / `branch` 列出、`ls` / `cat` / `grep` / `rg` / `find` 等直接执行，其余命令当场拒绝并提示拉任务），也没有浏览器、媒体生成、写入 / 需确认的 MCP 工具（网关调用时再校验，不符 → `RUN_READ_ONLY`）、`install_skill`、`request_environment`、`request_access`、`delegate_task`；`install_skill`（会落盘）只在任务里。

**对话轮永不等用户**（见 DEV-014）：阻塞审批会占住（Bot, 对话）的 mailbox，用户再说什么都只能排队。因此 `propose_profile_change` 在对话轮里改为非阻塞提交——审批卡不随对话轮结束而取消，用户决定后以内部事件 `profile_change_result` 唤醒下一轮（任务里仍阻塞）；对话轮的 read / ls / find / grep 越界时当场失败（`PATH_OUT_OF_SCOPE`，提示派任务、在任务里 `request_access`），不发起访问审批，已有授权覆盖的路径照常可读。

### 2.2 任务（task）


| 项           | 规定                                                                                                                   |
| ----------- | -------------------------------------------------------------------------------------------------------------------- |
| `loop_type` | `'task'`                                                                                                             |
| 触发          | 对话轮的 `start_task`（唯一入口）                                                                                              |
| 并发          | 对话级 / 全局并发上限（默认 `TASK_CONCURRENCY_PER_CONVERSATION`=6 / `TASK_CONCURRENCY_GLOBAL`=8；设置 → 通用 → 任务并发上限条目 `general.task-concurrency` 可改 1–64）；单个对话轮最多起 `TASK_START_MAX_PER_TURN`（建议 2）个 |
| 引擎          | 内置 pi 或该 Bot 配置的外部 Agent（§8）                                                                                         |
| 工具面         | 现有完整响应工具面（文件、命令、浏览器、媒体、MCP、连接应用、技能、`delegate_task` / `collect_delegate_results`、交互执行、`send_message`），外加 `ask_user`（§2.4.6）；去掉任务管理、`delegate_to_bot` / `cancel_delegation` 与管家提议；`send_message` 不能 @ 群成员 **D91 修订**：外部能力（MCP、连接应用）不再整批挂——只挂 `start_task.capabilities` 声明的能力（声明工具总数 > `EXTERNAL_TOOLS_INLINE_MAX`=40 则不内联），其余能力经 `capability_search` / `capability_call` 两件套兜底；邮件工具按绑定门控（[35](35-mail-channel.md)），见 [40](40-capability-mounting.md) §4。**D123 修订**：任务面另加兄弟任务协调四件——`send_to_task`（定向消息，steer 投递）、`wait_for_task`(等兄弟任务终态）、`claim` / `release`（写域内路径互斥认领，写工具撞认领即拦）与只读的 `<peer_tasks>` 视野段；仍深度 1，`start_task` / `inject_task` / `cancel_task` 在任务内一律拒绝。见 [59](59-parallel-tasks-and-coordination.md) §4–§5。 |
| 可写          | 状态行（`runs.last_progress`，不堆气泡）；私有时间线（最终结果 / 失败 / 提问条目，§2.4）；`cwd` 内文件、授权范围内的其他路径 |
| 寿命          | 默认 ephemeral（D49）；可标 durable（D67）——长任务才是 journal 的真实适用对象                                                             |
| 上限          | `taskLoop.maxWallMinutes`（默认 240 分钟，0 = 不限制；等用户回答问题卡的时间不计入，§2.4.6）；用量默认不设上限，D93 起可选软预算与无活动看门狗（见 [43](43-task-loop-harness.md)）                                                          |
| 深度          | 1：任务内不得 `start_task`（执行期按 `loop_type` 校验）                                                                            |

**任务 Loop Harness（D93）**：内置 pi 任务在上表工具面之外，另有 `update_plan`（结构化计划）、自动上下文压缩、任务软预算、空转检测与无活动看门狗；4 小时墙钟改为可配置 `maxWallMinutes`。`<current_plan>` 在计划变化后随请求尾部（user 消息）注入，不写系统提示词（保 prompt cache 前缀稳定），计划与压缩进度落 `run_steps`；异常停止 / 用户取消 / 强制停止都写 failure 条目并唤醒 Bot。外部智能体任务沿用其原生压缩 / todo，不注入 `update_plan`，也不叠加宿主无活动看门狗。阈值在「设置 → 通用 → 任务 Loop」可配。详见 [43-task-loop-harness.md](43-task-loop-harness.md)。




### 2.3 一次完整的交互

```text
用户：把这个工作目录的测试补全
  → 对话轮 #1（内置引擎，几秒）
      同一条回复先说：「好，我拉起一个任务去补测试，要一会儿，有结果告诉你」 → 临时状态（不落库，D148；模型开始写工具调用时就显示）
      start_task({ title:'补全测试', instruction:…, source_message_ids:[m_101], writes:true })
          → task A（submitted → running）；私有时间线记「你→任务 A（交代）」
      start_task 成功即结束本轮（D148，原生 terminate）：没有第二次模型请求，也就没有「已派出」的收尾回复 → 对话里只有任务卡
    对话轮 #1 结算。Bot 此刻空闲，可接收新消息。

用户：顺便看一下 README 有没有过期的地方
  → 对话轮 #2
      <tasks> 段里看到 task A 正在跑
      判断：这是另一件事，且只读
      同一条回复先说：「README 我另起一条看，补测试那边继续」            → 临时状态（不落库）
      start_task({ title:'检查 README', writes:false })  → task B（并行）
      start_task 成功即结束本轮：没有「已另起一条」的收尾 → 对话里多一张任务卡
    对话轮 #2 结算。

task A 的中间说明「先跑一遍现有测试，看看覆盖率」               → 状态行 / 任务卡（覆盖更新，不进对话气泡）
task B 完成 → 私有时间线记「任务 B→你（结果）」（先于终态写入）→ 唤醒对话轮
  → 对话轮 #3（触发 = 这条结果条目）
      结合时间线：用户问的是「过期的地方」，结果列了 3 处
      最终回复：「README 有 3 处过期（详情与逐条建议见任务卡）；要我顺手改掉吗？」

用户：算了，测试先别补了，先把 CI 修好
  → 对话轮 #4
      判断：与 task A 冲突
      同一条回复里一起调用 cancel_task(A, '用户改变主意') 与 start_task({ title:'修 CI', writes:true })
      cancel_task 不终止，这一批不结束本轮
      最终回复：「补测试我停了（改动可回退），转去修 CI」                 → 可见消息
```

### 2.4 上下文与输入：Bot 私有时间线

把 Bot 当成一个真人 X：X 记得自己和用户 U 说过什么（UX），也记得自己交代过任务什么、任务回了什么；在项目组里，X 另有一份（GX）。X 收到新消息时，结合这份历史决定直接回复、派活、追加还是取消。本节规定这份历史怎么存、怎么读。

**结论：不另建列表。** UX / GX 就是对话消息表在「Bot X」视角下的读法：

```text
UX / GX(X) = 对话中对用户可见的消息（用户发言、Bot 回复、任务卡、卡片）
           ∪ 归属 X 的私有条目（X 与任务之间的往返）
           按 seq 排序
```

**现有机制已经是这个形状**：消息表本来就有两条读路径——用户 UI 走 `listVisible()`（内部事务在 SQL 层排除），`#appendSystemMessage` 对 `internal` 消息不推 `message.created`；Bot 读上下文走 `list()`，内部事务照常进入（[01-conversation.md](01-conversation.md)「消息原则」，`packages/core/src/domain/messages.ts` `isVisibleToUser`）。本节只把「只给 Bot 看」从「不给用户看、所有 Bot 都看」细化为「只给某一个 Bot 看」。

一张表、一个 `seq` 的好处是具体的：用户的话、Bot 的回复、Bot 交代任务的话、任务交回的结果天然按真实发生顺序交错，不需要合并两份列表；最近窗口、token 预算、`search_messages`、`get_messages_around`、对话删除级联全部复用。

#### 2.4.1 写入什么

| 条目 | 方向 | 写入时机 | 内容 |
|---|---|---|---|
| 交代（`brief`） | X → 任务 | `start_task` 写 `submitted` 行之后、返回 task_id 之前（两库各自写，见 §3.2） | 标题、`instruction`、`source_message_ids`、`writes`、`continues_task_id` |
| 追加（`inject`） | X → 任务 | `inject_task` | 文本、`source_message_ids`、`attachment_paths?`（上传后 claim 到条目）、`delivered` / `queued` |
| 取消（`cancel`） | X → 任务 | `cancel_task` | 理由；取消不提供改动摘要与整次回退 |
| 提问（`question`） | 任务 → X | 任务需要用户输入（提问、凭据、setup） | 问题、对应可见问题卡的消息 id |
| 结果（`result`） | 任务 → X | 任务 `completed`，**先于**终态写入（§3.2） | 最终结果全文（`skip_reply` 时为空；前台任务正文为空时写入兜底说明，见 §3.3） |
| 失败（`failure`） | 任务 → X | 任务 `failed` / `cancelled` / `interrupted`，先于终态写入 | 状态、错误、最后几步的摘要（`buildRunDigest`） |

**不写入**：任务内部的工具调用与模型往返——那是过程，留在 `run_steps`，需要时经 `get_run` 查；任务的中间说明——它在状态行 / 任务卡上覆盖更新（§6.1），不进消息表。

> **2026-12 增补**：对话轮新增辅助开发工具 `inspect_task_process`（仅在用户明确要求检查任务执行过程 / Harness 反馈 / 优化应用，或核对本 Bot 参与会话内对方 Bot 的任务执行时使用），可按任务 id 读取本 Bot 拉起的任务或本 Bot 参与会话内对方 Bot 的任务（只读；仅 task run）的完整 `run_steps`（团队对话按 principal 隔离，无主体 fail-closed）；普通对话与后台轮不调用，日常仍用 `get_run` 的步骤概要。

#### 2.4.2 数据模型

- `messages` 增列 `owner_bot_id TEXT NULL`：`NULL` = 对话共享（现有全部行）；非空 = 仅该 Bot 可见。
- `messages` 增列 `task_id TEXT NULL`（`task_event` 与任务卡、任务问题卡填）：按任务查条目，并建唯一索引 `(task_id) WHERE kind='task_event' AND json_extract(content_json, '$.phase') IN ('result','failure')`（表达式部分索引，加密构建下可用）保证**每个任务至多一条终态条目**（`result` / `failure`），供 §3.2 的幂等写入与启动修复使用。
- `messages.kind` 增 `'task_event'`（表级 CHECK 需重建表，早期阶段可接受）。内容 `{ taskId, phase: 'brief'|'inject'|'cancel'|'question'|'result'|'failure', text, sourceMessageIds?, status?, error? }`，`sender_type='system'`。
- 可见的任务进度消息：`textContentSchema` 增 `origin: 'task'` + `taskId`（照 D71 `origin: 'delegation'` 的先例落 `content_json`，免加列）。
- **范围**：`owner_bot_id` 只用于 `task_event`。现有内部事务（wiki / 环境 / 技能 / 调度 / 凭据）保持对话共享、不迁移——它们多数影响项目组共享的 workdir / 环境，不是某个 Bot 的思考过程。

#### 2.4.3 读取：按视角的统一读法，所有读路径都走它

| 视角 | 规则 |
|---|---|
| 用户（UI 列表、实时推送、未读数、会话预览） | `owner_bot_id IS NULL` 且非内部事务；`task_event` 一律不推送 `message.created` |
| Bot X（上下文、触发、工具查询） | `owner_bot_id IS NULL OR owner_bot_id = X`；另排除转发的任务结果原文行（只供用户阅读，§6.1 2026-11 修订） |

必须覆盖的读路径：上下文构建（`list` → `listForBot`）、`search_messages`（FTS 查询 join `messages` 按 `owner_bot_id` 过滤，FTS 表结构不变）、`get_messages_around`、外部 Agent 会话增量（`buildConversationDelta`）、路由判断输入、反思输入、会话列表预览与未读数。**任何一处漏掉都是 Bot 间泄露**——项目组里 Y 用 `search_messages` 就能搜出 X 与任务的往返。因此加一组契约测试：构造多 Bot 项目组对话，断言每条私有条目在 owner 以外的所有视角、所有读路径下都不可见。

**对话滚动摘要只摘共享行**（`owner_bot_id IS NULL`）：摘要是对话级的一份、群里所有 Bot 共用，摘进私有条目就等于泄露。私有条目滑出最近窗口后，历史任务的事实由任务登记（`list_tasks` / `get_run`）与反思记忆承担（§12 第 3 点）。

#### 2.4.4 渲染

Bot X 的上下文里，三类与任务相关的行分别渲染为：

```text
[m_201 | 10:02 | 你→任务 t_7f3a（交代）] 补全测试：为 src/parser 补单测，覆盖率到 80%…
[m_215 | 10:15 | 你（任务 t_7f3a）] 先跑一遍现有测试，看看覆盖率          ← 可见的任务进度
[m_240 | 10:40 | 任务 t_7f3a→你（结果）] 新增 14 个用例，覆盖率 62% → 83%…
```

- 最近窗口里的任务进度与较早的结果条目按 `TASK_EVENT_CONTEXT_MAX_CHARS` 截断，全文用 `get_messages_around` 取——否则一份长报告加几条进度就能把用户的话挤出最近窗口（30 条 / 4000 token）。
- **触发本轮的结果条目全文进触发段**（受硬顶约束，§12 第 6 点）：对话轮要据此转述，不能只看截断版。

#### 2.4.5 任务看到什么

任务不读 X 的完整时间线，只读与自己相关的部分：

- **系统层**：人设、画像、记忆、Wiki 目录、Skills、workdir / bot_home / workspace 信息——与对话轮同源；
- **对话层**：共享行（摘要 + 最近窗口），**不含**其他任务的私有往返（任务之间互不干扰；需要别的任务的结论，由对话轮写进交代。**D123 修订**：「互不干扰」在文件层面由写域与 claim 保证，兄弟任务另经 `send_to_task` / `wait_for_task` 显式协调——私有往返仍互不可见，协调一律经工具留痕，见 [59](59-parallel-tasks-and-coordination.md) §4）；
- **简报**：本任务的交代条目——`instruction` 加上 `source_message_ids` 指向的**用户原消息原文**，附件与图片（D61）原样带入。`instruction` 是对话轮的转述，转述会丢细节，原文兜底；
- 本任务后续的追加条目同样带原文；`continues_task_id` 时按 D56 预算回放来源任务的过程（§7.1）。

#### 2.4.6 任务向用户提问

- 任务调用 `ask_user({ question, options })`（只在任务工具面；1～6 个候选答案）：宿主写一张可见问题卡（`system_event`，`event='task_question'`，绑定 `task_id`）与一条私有 `question` 条目，任务在 `running` 下标 `awaiting_input`，`<tasks>` 段与任务卡可见；这次工具调用阻塞到有回答为止，同一任务同时只能有一个未答的问题。`question` 不唤醒对话轮。每个候选答案不超过 `ASK_USER_OPTION_MAX_CHARS`（200）字。问题卡的条目先于卡片推送写入；条目写不进去时卡片作废（显示「提问没有成功，问题作废」），不会留下一张没人在等的可点卡片。
- **等待不占资源也不计时**（审查批 E）：阻塞期间任务经 `Scheduler.yieldSlotWhile` 让出 provider 名额（与等租约同一机制，回答后优先拿回），等待时间——直到拿回名额为止——不计入 `taskLoop.maxWallMinutes`；等待期间被取消的任务不再排队拿名额，直接收尾（当场放掉写租约与位置，最终审查 M-1）；超过 `TASK_QUESTION_TTL_MS`（24 小时）没有回答，任务收到「用户未回答，按你自己的判断继续」并继续，问题卡显示「（超时未回答）」，私有时间线记一条追加条目。写租约**保留**：任务的文件改到一半，中途换别的写者会在半成品上工作；用户可以在任务卡上取消。
- **问题卡在上下文里归属提问的任务**（审查批 E H1）：问题与选项是任务的模型输出（可能被它读到的内容带偏），所有 Bot 的上下文、路由判断输入、外部 Agent 增量与对话摘要里都渲染为「Bot X（任务 t_…）向用户提问」并整段包在 `<untrusted>` 里（含提问方自己），不是「系统」行。
- 用户点选卡上的选项（RPC `tasks.answer`）→ 答案**直接注入该任务**，不经对话轮（与审批卡同理），记为一条 `inject` 条目，卡片显示所选答案。
- 用户用自由文本回答 → 进对话轮，对话轮从 `<tasks>` 看到哪个任务在等输入，用 `inject_task` 转交（带 `source_message_ids`）：对一个正在等问题的任务，`inject_task` 就是回答——它解除阻塞并作为 `ask_user` 的返回值交给任务，而不是作为 steering 注入；转交的文本带上 `source_message_ids` 指向的用户原消息（附件行等，与普通追加相同），问题卡上只显示转交的文本。
- 任务被取消 / 结束时未答的问题作废。外部智能体任务没有 `ask_user`（不在任何宿主能力包内）。
- **对话轮提问（2026-12-03）**：同一个 `ask_user` 也注册在对话轮工具面（初始化访谈用 `ask_question`，不重复挂；`bot_direct` 交换会话 / D157 配对会话不挂，执行中的提问走任务归属映射）。对话轮**不阻塞**：宿主写一张共享时间线上的提问卡（`system_event`，`event='conversation_question'`，`questionBotId` = 发问 Bot），工具立即返回 `terminate`，本轮结束；用户作答（RPC `questions.answer`）时卡片写回 `answer`，落一条带 `questionAnswer` 标记的用户消息（UI 不渲染气泡，由卡片展示已答行），按会话类型唤醒发问的 Bot（项目组点名发问者；直聊 / 看板卡片对话投递 mailbox）。多选 / 表单与任务卡共用 `checkAskUserAnswer`。普通追问仍直接写在回复里，卡片只用于拍板或一次收集结构化信息。

## 3 任务状态机与「必有结算」



### 3.1 状态

照搬 D71 语义，不另造一套：

```text
submitted   行已落盘，尚未启动（等写租约 / 等并发额度 / 等 Agent 进程）
  → running
      → completed    正常结束（结果已写入私有时间线；skip_reply 时结果为空；前台任务空正文写兜底说明）
      → failed       执行失败（含结构化 setup 失败，D58）
      → cancelled    对话轮 cancel_task / 用户在卡片上取消 / 关对话 / 删 Bot
      → interrupted  进程退出或崩溃（D49）；运行中用户收紧授权或切换浏览器资料（D78 / D77，§7.4）
```

- **先落盘再启动**：`start_task` 工具在返回 task_id 之前就写入 `submitted` 行。崩在工具返回之前 = 没有任务；崩在之后 = 有一行 `submitted`，重启后重新排队（它还没开始，重排是安全的）。不存在「幽灵任务」这个中间态。
- `submitted` 的任务对用户与模型都可见（任务卡 + `<tasks>` 段），显示排队原因。
- 终态不可逆。任务的终态是**事实来源**，对话中的卡片与 UI 列表都是它的投影。



### 3.2 结算通知（可靠性核心）

**不变量：每个进入终态的任务，其结果至少被对话轮消费一次；宁可重复一次，不可静默丢失。** 投递次数有上限（`TASK_REDELIVER_MAX_ATTEMPTS`，5 次）：超过仍未被消费的，标记消费并在对话里发一条用户可见的提示（「任务「…」…没能交给 Bot 处理（已尝试 N 次），已停止重试」）——放弃是明示的，不是沉默（审查批 E，DEV-018）。

拆分前「loop 结束 ⇒ 必有消息」是天然成立的，用户不可能被静默忽略。拆分后这个保证必须显式构造。私有时间线（§2.4）让构造变得简单：**结果条目本身就是持久化的通知**，也是结算的事实来源，不需要另一张通知表或「已通知」标记。

- **写**：`runs` 在 runs.db、`messages` 在 main.db，是两个 SQLite 文件，**不能同一事务**。次序固定为：**先写终态条目（`result` / `failure`，main.db），再写任务终态（runs.db）**。终态条目受「每任务至多一条」唯一索引约束，重复写入按冲突忽略（幂等）。
- **修复**：启动时对每个非终态任务先查有无终态条目——**有**，按条目把任务行补成对应终态（`result` → `completed`，`failure` → 条目记录的状态），不是 `interrupted`；**没有**，才按 D49 标 `interrupted` 并补写 `failure` 条目。两步之间任意一处崩溃都收敛到一致状态。
- **投**：事务提交后，把该条目作为触发批交给该（Bot, 对话）的 mailbox（`TriggerBatch.reason='task'`）。条目是一条真实消息，`mailbox.deliver` 对空批的直接返回不会吞掉它。对话轮运行中到达的条目进 mailbox 缓冲，release 时合并为下一轮的一个批——多个任务同时结算只唤醒一轮；一个对话轮开始执行时还会把创建之后才缓冲进来的批一并吸收（它可能在调度器里排过队），重新投递的一批结果因此也只唤醒一轮。吸收与合并只发生在「能同轮」的批之间（审查批 E / M1 / M2）：D71 委派批独占一个对话轮（被委派的对话轮不吸收别的批，委派批也不被吸收进别的轮——委派结果就是那一轮的最终回复）；绑定到不同协作回合的批不同轮；带用户消息（含编辑通知）的未绑定批不与回合批同轮（否则回合暂停会吞掉用户的回答，最终审查 L-5；任务结果、事件等系统批可以）；吸收了回合批的对话轮把回合绑定（`episode_id` / `episode_hop`，同一回合取最深 hop）写到 run 行，熔断阈值照常生效。**任务结算唤醒的对话轮在唤醒时**按任务起源轮（`origin_run_id`）解析并继承其协作回合（D92：发起任务的那一轮可能在任务启动之后才首次 `@`、才建立回合；起源轮没有回合则被唤醒的轮也不绑定）。不能同轮的批留在缓冲里，下一轮处理。已被消费的结果条目在吸收时丢弃（重试的对话轮自己的触发除外）。
- **消费**（见 DEV-014）：触发批里含该条目的对话轮**处理了这次触发**（引擎已启动；或 §8.4 降级已确定性路由；或因缺设置失败、设置卡完成后会以同一触发重试）**且**终态为 `completed` / `failed`（含 `skip_reply`）时，宿主写任务行的 `result_consumed_at`。启动前被取消、Bot 停用 / 对话只读而直接返回、被用户或更新闸门取消、中断、引擎启动前崩溃的对话轮**不消费**，由对账按 at-least-once 补投——它们根本没有处理这条结果，就此标记消费等于静默丢失。代价：用户取消正在转述结果的对话轮后，结果会在补投窗口后再出现一次。
- **对账**：启动时与 reaper 周期（`TASK_SETTLE_SWEEP_MS`）扫描「终态 AND `result_consumed_at IS NULL`」且应唤醒（§3.3）的任务，重新投递其结果条目；已投递、但 `TASK_REDELIVER_AFTER_MS` 内仍未被消费的不重复投递，超过即重投；Bot 已持有的结果不补投：已开始执行、或已创建但还排在调度器里的对话轮触发里带着的结果，以及缓冲在该 mailbox 里等下一轮的结果（它们会被消费；补投会让下一轮再转述一遍）——持有期间也不计数、不放弃。每次真正交给 mailbox 的投递计数（记在终态条目上；投递时抛错的不算），达到上限按上文放弃（最终审查 L-3）。

**结果消费门（P1，2026-12-31；2026-12-31 审查 I-2 / I-3 收紧）**：投递后并非一律消费。触发批携带终态结果、且（a）该任务是多步链的接续任务（`continuedFromRunIds` 非空）或（b）这批与其它批 / 消息合并成同一轮（**或是同批携带多条终态结果**——对账把多个终态条目合成一批时不再是「纯单条结果批」，`isPureTaskResultBatch` 要求单 part 且恰好一条 result / failure）时，轮末 `TaskHost.releaseTurnTaskResults` 只在两种情况下写 `result_consumed_at`：① 本轮以 `start_task({continues_task_id})` 接续了该任务链（本轮新建任务的 `continuedFromRunIds` 命中链上任务）；② 本轮可见输出（最终回复 / `send_message`；后台轮取最后一条助手文本）显式宣告了该任务——提到任务 id（含链根 / 前序任务），或提到任务标题（**≥ 4 字且不是泛词**：2 字通用标题「审查」「调研」「修复」与「代码审查」这类泛词标题不难作为凭据，避免普通回复误命中），或含明确放弃 / 终止措辞（须点到任务，且命中词前 4 字内没有否定词——「不要取消任务」不算）。判定为纯函数 `isTaskDeclaredInOutput`。都不满足则暂缓消费（日志 `task result left unconsumed by consumption gate`），由对账在 `TASK_REDELIVER_AFTER_MS` 后重投一次提醒（**计时自暂缓时刻起算**）；同一任务已暂缓 `TASK_RESULT_GATE_MAX_DEFERRALS`（1）次仍不满足时强制消费并记 warn（`deferral limit reached`），不进入反复重投。普通单次任务、未合并批照旧直接消费。

**任务来源与未收尾任务链（P0-A / P0-B，2026-12-31）**：终态条目（`result` / `failure`）在结算时由宿主确定性写入来源元数据：`title`、`continuesTaskId`、`chainRootId`、`sourceMessageIds`、`originRunId`、`originSourceText`（链根用户原话，或无用户原话时为链根任务交代）、`originRunDigest`（拉起本任务的来源轮摘要：thinking / 说明 / 工具调用参数，`TASK_ORIGIN_*` 预算裁剪）。渲染层把 `trigger` / `full` 模式渲染成有预算的 `<task_origin>` 块（来源原话 + 来源轮摘要约 700–900 token；`context` 模式用紧凑预算），旧条目无元数据时逐行输出不变。压缩规则（`compaction-rules.ts`）另加 `isRoundPinnedByActiveTask`：若某轮的来源轮（`originRunId` 或接续任务的 `chainOriginRunId`）仍挂着非终态任务，该轮不压缩、也不按放弃阈值移出；任务链终态后恢复可压缩。**钉住有上限（审查 I-1 / I-4，`agent/context/task-pin.ts`）**：超过 `TASK_PIN_MAX_AGE_MS`（与 `COMPACTION_ABANDONED_ROUND_MS` 同口径，24 h）或其后再出现超过 `TASK_PIN_MAX_ROUNDS`（20）轮即释放，按普通轮判定——否则长任务（尤其长期排队）期间会话永远压不了、上下文线性膨胀到超窗；释放后任务来源仍由常驻 `<task_chain>` 段与 `<task_origin>` 兜底。full 尾安全裁剪（整轮丢弃）也不越过未收尾任务链的根用户消息（`pinnedMessageIds`，由 `TaskHost.taskChainInfo` 带 `botId` / `conversationId` 条件下推到 `runs.listTasks` 实时算出），同样受这两个上限约束；被钉住的消息行先按 `TASK_PIN_LINE_MAX_TOKENS`（600）裁剪（保留行头与消息 id，完整原文可用 `get_messages_around` 回查），超长根用户消息不会把上下文顶出模型窗口。

| 故障 | 处置 |
|---|---|
| 写完终态条目、任务行未写终态时崩溃 | 启动修复按条目补齐任务终态，再走对账补投 |
| 任务终态已写、投递前崩溃 | 对账补投（条目已在库里） |
| 对话轮消费途中崩溃 | `result_consumed_at` 仍为空 → 对账补投；对话轮可能已说过一部分，重复一次可接受 |
| 任务在对话轮运行期间结算 | 进 mailbox 缓冲，release 时排空（**不是**丢弃） |
| 任务长时间没有活动（Agent 无响应、工具卡住） | D93 无活动看门狗：`running` 且无引擎活动超过 `taskLoop.stallTimeoutMinutes` → 强制 `failed`（`stalled`）；作为普通失败先入自动重试（§3.2 失败自动重试），用尽档位才写 `failure` 条目结算 |
| 任务超过最长运行时间 | reaper 按 `taskLoop.maxWallMinutes`（默认 240 分钟，0 = 不限制）→ 强制 `failed`（`wall_timeout`）；同上，先走自动重试再结算 |
| 对话轮反复在处理触发之前失败（例如构建上下文时抛错） | 不消费、按 at-least-once 补投，至多 `TASK_REDELIVER_MAX_ATTEMPTS` 次，之后标记消费并在对话里明示放弃 |
| 免打扰时段 | 任务结果**不停放**：任务由用户发起，交付结果不是主动消息（`deliverEventToBot` 的 quiet-hours 停放不适用） |

实现次序固定为：**终态条目（main.db）→ 任务终态（runs.db）→ 投递 → 对话轮终态时标记消费**。语义是 at-least-once；重复消费时对话轮从时间线看得到自己已经转述过（上一条回复就在那里），通常只会得到「没有新话要说」。反过来（先标记再投递）会把丢失变成沉默，禁止。

**失败自动重试（先重试、后提示）。** 普通执行失败（`failed` 且无结构化 setup——缺 setup 的失败由设置卡接管续跑，§7.5；`interrupted` / `cancelled` 涉及用户决定或外部副作用，永不自动重试）不立即结算：任务写回 `submitted`（`queued`），按固定退避档位依次重试——第 N 次失败等 `TASK_AUTO_RETRY_DELAYS_MS[N-1]`（1/2/3/5/8/13/21/34 分钟），共 8 次重试、连同首跑 9 次执行；**用尽档位的最后一次失败才按上文正常结算**（failure 条目 + 唤醒），条目注明「此前已自动重试 N 次仍未成功」。等待期对用户静默——不写条目、不唤醒、不弹横幅，只有任务卡状态行显示「第 N 次执行失败，约 X 分钟后自动重试」（走 `queueReason` 通道）。**唯一的例外是模型额度 / 余额耗尽**：失败文本命中 `isQuotaExhaustedMessage`（Zhipu 1310/1113、OpenAI `insufficient_quota`、OpenCode Go `GoUsageLimitError` / `usage limit reached` 等）时结算把 `errorReason` 记为 `quota_exhausted`，退避排队期间 `TaskView.queueCode = 'quota_exhausted'`；渲染层据此把通知放进独立的固定通知堆叠（右下角、窄屏顶部居中；不占用也不受限于通用 sonner Toaster 的 `visibleToasts` 条数切片，并按堆叠实测高度给通用 Toaster 让位）：每条独立红色卡片（标题「模型额度已用尽，任务排队中」+ 任务标题与原因），无自动关闭计时（只能点 × 手动关）、多条按任务向下叠加（容器封顶可滚动防溢出）、同一 `taskId` 只弹一次且手动关闭后不再弹（桌面前端 `task-quota-notices.svelte.ts` + `TaskQuotaNoticeStack.svelte`）。重试成功 `completed` 时上一轮失败写入的 `error` / `errorReason`（含 `quota_exhausted`）一并清空。已重试次数与下次重试时刻持久化在 run 行（`task_retry_attempts` / `task_retry_at`，runs/0016），重启后由启动 `resume` 与 reaper 的 `#pump` 按持久化时刻兜底推进（进程内定时器只是加速，不承担正确性）。重试复用同一 run 行与任务卡（不新建卡片）；退避中的任务不到点不启动（`#pump` 闸），不占并发额度；中途被取消 / 中断 / 删除对话即按原语义处理，重试计划作废。

### 3.3 唤醒条件（宿主确定性判断，不是模型判断）

| 情况 | 唤醒对话轮 |
|---|---|
| 任务 `completed` 且结果非空 | **是**——结果要经对话轮转述（§6.1） |
| 任务 `failed`（自动重试用尽后的最终失败，§3.2）/ `interrupted` | 是 |
| 任务 `cancelled`（对话轮 `cancel_task`） | 否——Bot 自己的决定，`failure` 条目照写，直接标记消费 |
| 任务 `cancelled`（用户在卡片上取消，`runs.cancel`） | **是（D93）**——写 `failure` 条目（`errorReason='user_cancelled'`）并唤醒 Bot，明确告知不要自行重派。委派取消 / 更新闸门取消不算用户任务卡取消，不唤醒 |
| 任务 `cancelled`（关对话 / 删 Bot / 移出群） | 否——没有可唤醒的对象 |
| 任务写入 `question` | 否——可见问题卡已出现，用户的回答才触发下一步（§2.4.6） |
| 任务 `completed` 且正文为空、有未露面文件产物（不在条目 `shownAttachments` 里，文件名按 `artifactNameKey` 归一化比较） | **是**——纯文件产出唤醒对话轮落文件卡；前台任务的结果条目写兜底说明（「任务已完成，但模型没有输出文字总结；共产出 N 个文件…」），后台任务除外（不写兜底、不因纯文件产出唤醒）；本轮已用 `send_message` / 媒体投递向对话交付过可见内容时不写兜底，且文件已全部露面（都在 `shownAttachments` 里）时不再唤醒（避免消费轮只看到空结果又落一条空正文文件卡消息） |
| 任务 `completed` 且正文为空、无文件产物（正常 stop） | **是**——前台任务结果条目写兜底说明（「任务已完成，但模型没有输出文字总结。」）后按「结果非空」唤醒；后台任务除外；本轮已交付过可见内容（`send_message` / 媒体投递）时不写兜底、不唤醒（避免多跑一轮转述） |
| 任务 `completed` 且结果为空（`skip_reply` 等 terminate 工具 / 控制标记） | 否，直接标记消费（terminate 工具由引擎级静默标记判定 `skipReply`，不靠最后一条 assistant 的 `stopReason` 反推——`maxTurns` 到点结束不是 `skip_reply`） |
| 任务无工具调用、正常 stop 但没有任何输出 | 不产生 `completed`：引擎零输出守卫按 `failed`（`AGENT_FAILED`）结算并唤醒（§3.2） |
| 对话已只读 / 删除，Bot 已停用 / 不在对话中 | 否，直接标记消费 |

成本：每个产出结果的任务多一次对话轮（「对话轮 + 任务 + 转述轮」三次调用），这是「正式交付统一出口」的代价，已接受。缓解：同一时刻结算的多个任务合并成一轮；长报告留在任务卡里由用户点开查看，对话轮按结论口径只写一句结论（成功时；§6.1），不占对话上下文。

**D153 补充（后台任务）**：标记为 `background` 的任务（`start_task.background: true`，或由后台轮强制）**无任务卡、无状态行、无结算转述**——它照常执行并受写域 / 并发 / 审批约束，但结果只交回唤醒的后台轮，由后台轮决定是否 `send_message`；后台任务结算唤醒后台轮；对账按 (botId, conversationId, 后台位) 分组，**前台组先唤醒**、后台组随后，只有调用方直接传入混合批时才按**前台**处理（D153-7 防御语义，不能吞掉用户期待的报告）；后台写任务默认 `cwd:'home'`（D154，即使绑定 workdir 也不落到 workdir），允许显式 `cwd:'workspace'`，禁 `workdir`、`isolation:'worktree'` 与 glob 写域；后台轮不推进项目组轮次。细节见 [66](66-bot-background-transactions.md)（D153 / D154）。

### 3.4 落盘

任务就是 `runs` 行（`loop_type='task'`），不另建 `tasks` 表——否则 run 的状态、步骤、用量、引擎、续接来源要在两处维护。新增列：


| 列                     | 用途                                           |
| --------------------- | -------------------------------------------- |
| `task_title`          | 卡片与 `<tasks>` 段的标题（由 `start_task` 给出）        |
| `task_writes`         | 是否写任务（决定租约与网关裁决）                             |
| `task_cwd`            | 执行根目录（`workspace` / `home` / `workdir` / 任务私有子目录的解析结果） |
| `origin_run_id`       | 派出它的对话轮                                      |
| `result_consumed_at` | §3.2 的消费标记：触发批含其结果条目、且处理了这次触发的对话轮到达 `completed` / `failed` 时写入 |
| `awaiting_input`     | 任务在 `running` 下等用户回答问题卡（§2.4.6） |


`continued_from_run_ids` 复用（`start_task({continues_task_id})` 的回放来源）。对话轮另有 `trigger_parts_json`（合并批的各来源段，重试按段重建）与 `retry_of_run_id`（重试出来的对话轮不重复派出被重试那一轮已派出的同名任务），runs 迁移 0008。

## 4 路由：对话轮的决策面



### 4.1 工具契约


| 工具            | 参数                                                                       | 宿主校验                                                                   | 返回                                                        |
| ------------- | ------------------------------------------------------------------------ | ---------------------------------------------------------------------- | --------------------------------------------------------- |
| `start_task`  | `title`、`instruction`、`source_message_ids`、`writes`、`cwd?`、`continues_task_id?`、`engine?`、`capabilities?`（D91） | 本轮起数未超 `TASK_START_MAX_PER_TURN`；对话级并发未满；`source_message_ids` 属于本对话；`loop_type='turn'`（任务内调用一律拒绝） | `task_id` + 初始状态（`running` 或 `submitted` 及排队原因） |
| `inject_task` | `task_id`、`text?`、`source_message_ids?`、`attachment_paths?`（≤8，三项至少一项非空；只带原消息 / 附件时 text 可省略） | task 属于本（Bot, 对话）且在 `running`；附件路径走网关可读校验（任务可申请授权，对话轮快速失败），失败回收已上传附件 | `delivered`（已注入当前轮）/ `queued`（Agent 不支持 steering，任务结束后生效） |
| `cancel_task` | `task_id`、`reason`                                                       | 同上，允许 `submitted` / `running`                                          | 取消确认；取消不提供改动摘要与整次回退                                           |
| `list_tasks`  | `include_other_bots?`（`true` 时追加其它 Bot 正在执行的任务，带所属 Bot 名称与 `bot_id`）                                   | —                                                                      | **自己的任务是 Bot 全域（跨全部对话）**：Bot 作为独立主体返回它在所有对话里的任务（进行中 + 窗口内已结算；id、标题、状态、启动时间、错误、是否可注入；进度不进模型）；不在当前对话里的任务标注 `来源对话：…`（类型 + 标题 / 对方 Bot 名 + conversation_id）且只读（`可注入：否（其它对话）`，`inject_task` / `cancel_task` 等写操作仍只认本对话）；标题 / 错误 / 进度 / 来源标签压成单行并剔除控制符与 bidi 覆写（不伪造额外任务行）；团队部署（`principalScoped`）下其它对话按调用方主体 `conversations.accessibleBy` 过滤（失败按不可见；无主体不列任何其它对话，本对话自身照旧），桌面单用户不过滤；空态「你当前没有任务。」。跨 Bot：只列进行中 / 排队中、排除后台任务，不可注入、只给工作状态（无错误 / 进度 / 写域 / cwd / 认领路径），调用方有主体时只列其可访问会话里的任务；团队部署中无主体的调用（`card` / `bot_direct` 轮次等）不列任何其它 Bot 任务。**任务轮也注册 `list_tasks`（只读、同一跨对话语义，不注册 start / inject / cancel 写操作）**          |


> **D91 修订（`start_task.capabilities`）**：可选 `string[]`（取 `<capabilities>` 段里的能力 id，如 `app:github` / `mcp:{serverId}`；去重后 ≤ `TASK_CAPABILITIES_MAX`=8）。宿主按该 Bot 当前能力目录校验，不存在的 id → `INVALID_INPUT` 并列出可用 id；状态非 `ready` 的能力允许声明但结果里会说明不会挂上。校验通过后落库 `runs.task_capabilities`（JSON 数组，非任务为 NULL），任务简报（brief 事件）与 `TaskView` 带 `capabilities`，任务卡与 `<tasks>` 行可见；`continues_task_id` 取被接续任务能力与本次声明的并集；`runs.retry` 沿用行上已存的声明；宿主自己派的任务（§8.4 降级）不声明。任务启动时只解析、只挂「声明 ∩ 当前目录且 ready」的能力，未声明的能力仍可经任务面两件套取用。详见 [40](40-capability-mounting.md) §4。

路由决策集合就是这四个（2026-11 修订移除了原文转发动作：报告在任务卡里看）。「重新执行」= `cancel_task` 然后 `start_task({continues_task_id})`：宿主按 D56 预算把被取消任务的 `run_steps` 回放进新任务上下文（读过哪些文件、试过什么、为什么停），避免重新踩坑。不设 `restart` 原语——它会要求「取消与启动原子化」，而取消在外部 Agent 上有不可忽略的时延（§8.3）。

> **2026-12-31 增补（任务追加附件）**：`inject_task` 新增 `attachment_paths?`（≤8，三项至少一项非空）与 `send_to_task` 同理；上传到当前对话后走既有 `attachmentIds` claim 路径绑定到注入 / `peer_message` 条目，图片进视觉通道；`inject_task.source_message_ids` 源消息里的图片附件也并入视觉通道；源消息须未撤回（已撤回拒绝）。`peer_message` 折进简报时正文已自带附件行与源消息原文（`buildPeerMessage`），简报渲染不再重复。`send_to_task` 的附件在运行中 steer 直接带图，未启动目标由启动简报 `#brief` 回读（`peer_message` 的 `sourceMessageIds` 与附件都折进 injects）。见 [56](56-task-steering-and-bot-detail-tabs.md) / [59](59-parallel-tasks-and-coordination.md) §4.2。

> **D115 修订（用户直注入口）**：用户在任务详情页（[42](42-task-run-view.md) 注入坞）对**非终态**任务的自由文本经新 RPC `tasks.inject` 直达 `TaskHost.injectById`（从 run 行组装 identity 复用 `inject()`），语义与 `inject_task` 完全一致（等问即回答、运行中 steer、未启动并入简报、外部 Agent 不支持 `queued`），注入条目照旧写本节私有 `task_event`——Bot 在时间线与 `<tasks>` 段感知用户插话。用户直注与 `runs.cancel`（`cancelById`）同为绕过对话轮的用户任务入口，不产生对话消息；任务卡注入行（§4.3）对用户直注同样生效；纯附件注入不出注入行（卡上不展示附件，见 [56](56-task-steering-and-bot-detail-tabs.md) §1.2）。见 [56](56-task-steering-and-bot-detail-tabs.md) §1。

### 4.2 `<tasks>` 上下文段

对话轮的上下文在现有分层（系统 / 对话 / 续接 / 触发，[02-execution.md](02-execution.md#上下文注入)）之外插入一段，确定性生成、零额外模型调用：

```text
<tasks>
  [t_7f3a] 补全测试        running   启动 12 分钟前   最近：正在运行 pnpm test   可注入：是
  [t_91cc] 检查 README     submitted 排队中（等写入租约：t_7f3a 持有）
  [t_a210] 部署预览环境     running   等待用户输入（问题卡 m_388）
</tasks>
```

只列**进行中与排队**的任务——它们的状态是可变的，时间线里的条目是不可变的历史。已结算任务的交代与结果已经作为条目躺在时间线里（§2.4），不重复列。模型不必每轮先调 `list_tasks`；`list_tasks` 保留给需要更多细节的场景。

跨对话（Bot 是独立主体）：本对话的进行中任务仍是明细；若该 Bot 在**其它对话**里还有进行中 / 排队中的任务，段尾只追加一行数量摘要（`（你在其它对话里另有 N 条进行中 / 排队中的任务；需要时用 list_tasks 查看）`）——不带其它对话任务的标题 / 对话名（群聊、项目组上下文不泄私聊细节），需要细节时由 Bot 自己调 `list_tasks`。本对话没有进行中任务、其它对话有时仍给出该段。`<peer_tasks>`（任务轮）不变。

#### 4.2.1 `<task_chain>`（P0-A 未收尾任务链段）

对话轮在 `<tasks>` 之后、`<trigger>` 之前另注入一段由 DB 实时拼装的 `<task_chain>`（`TaskHost.taskChainInfo` → `buildTaskChainSegment`），不写摘要、不参与窗口裁剪与压缩边界；链收尾（或终态结果被消费）后自然消失。只读当前 Bot 在本对话的任务（按 `botId` / `conversationId` 过滤，不泄其它 Bot 私有内容），沿 `continuedFromRunIds` 归并成任务链；每条链列出链根标题 / 链根用户原话（摘要裁剪，无用户原话时退到任务交代）、当前任务标题与状态（含排队原因、终态未消费时标「结果待处理」）、上一任务一行结果、当前待处理结果与链路（多步时）。模型标题与结果都包 `<untrusted>`；覆盖直聊 / 项目组 / `bot_direct` 配对会话（任务轮仍只有 `<peer_tasks>`）。段首提示：多步计划未完成时用 `start_task` 接续当前任务，完成 / 放弃时在最终回复里点明任务 id 或标题。上限常量 `TASK_CHAIN_MAX_SHOWN` / `TASK_CHAIN_TITLE_MAX_CHARS` / `TASK_CHAIN_TEXT_MAX_CHARS`；`tasks-segment.ts` 另有段内字符硬顶 `TASK_CHAIN_SEGMENT_MAX_CHARS`（4000，超出的链不列并注明条数）与 `链路` 行只展示最近 `TASK_CHAIN_LINK_MAX_STEPS`（5）步并注明省略步数（审查 S-5）；插入文本全量尖括号中和（与 `task-origin` 的 angleSafe 同口径，`</task_chain >` 这类变体同样被中和，审查 S-4）。

### 4.3 路由留痕（强制）


| 动作            | 对话中的呈现                                                  |
| ------------- | ------------------------------------------------------- |
| `start_task`  | 任务卡（`kind='card'`）：标题、状态、进度行（卡上两行截断，悬停 / 聚焦 tooltip 展示完整进度文本）、取消按钮；随 `task.updated` 事件重绘 |
| `inject_task` | 卡片上追加一行「已把新指令转给此任务」（含被转的指令摘要）                           |
| `cancel_task` | 卡片转 `cancelled`；取消不提供改动摘要与整次回退（workdir 的 `run_changes` 在任务详情页查看） |
| 任务结算          | 卡片转终态；执行报告写入任务详情页（用户自行查看），对话轮按结论口径转述（成功一句；失败 / 风险展开） |


卡片的上下文渲染是一行状态，不含交代或结果全文（`renderOptions.renderCard` 对 `cardType='task'` 单独处理，否则会按 `approvalId` 查审批而渲染成「（审批记录已清理）」，与 D71 委派卡是同一个坑）：

```text
[m_230 | 10:03 | 系统] 任务卡 t_7f3a（Alice）「<untrusted>补全测试</untrusted>」：进行中
[m_231 | 10:03 | 系统] 任务卡 t_91cc（Alice）「<untrusted>检查 README</untrusted>」：排队中，等写入租约（任务 t_7f3a 持有）
```

标题是模型在 `start_task` 里起的，包在 `<untrusted>` 里（审查批 E L1）。状态取 排队中 / 进行中 / 已完成 / 失败 / 已取消 / 已中断；排队中附排队原因，等待用户回答时附「等待用户回答」。任务卡由 `start_task`（与失败 / 中断任务的重试）写入，是共享行（`kind='card'`、`cardType='task'`，`task_id` = 任务），所有 Bot 与用户都看得到。`inject_task` 的追加行在卡片上标出注入状态，引擎没收下的显示「未送达」。

**无声路由是禁止的。** 用户发出的新指令究竟进了哪条任务、还是另起了一条，必须在对话里看得见；否则这套机制比今天的无条件注入更让人不安。D148：派出时用调用前的状态句说明打算（临时显示，不留在对话里），任务卡即时出现，派出成功即结束本轮（同一批工具全带 `terminate` 才结束）。`inject_task` 转入成功同样结束本轮，痕迹在任务卡的注入行上，不必再落「已转给哪条」的气泡；没能转入、填了 `continue_turn`、或工作台事项更新轮时不结束。`cancel_task` 仍在最终回复里告诉用户停掉了哪条；和 `start_task` 放在同一条回复里时，取消不终止，最终回复仍会发出。分成前后多次调用时给会终止的工具填 `continue_turn`，否则先成功的那次会把后面的调用和说明丢掉。排队原因在任务卡上，不为排队继续本轮。

### 4.4 派单规则（教训固化）

以下四条来自一次「一行 `git checkout -b` 膨胀成 14 轮模型调用 / 14 次工具调用」的复盘。它们约束的是**对话轮写 `start_task` 的方式**与**任务自身的核验/汇报**，与 §4.1 的工具契约互补（契约是硬约束，这四条是质量约束）。

1. **最小化派单**：只派必要的范围。`instruction` 写清目标、涉及范围、约束与验收标准即可，不夹带无关需求、不把「顺手也做一下」塞进同一单；能划清「各改哪一块」的独立子任务才拆并行写域，边界不清就保持 `writes=true` 串行。范围越小，任务越不会为无关分支花轮次。
   `writes` 必须显式设置：普通任务省略等同 `writes=false`（只读），接续任务（`continues_task_id`）省略继承来源任务声明，写任务被按只读派出后执行到写入会被 `RUN_READ_ONLY` 硬拒，只能取消重派——会改文件、跑改状态的命令、提交、安装依赖、构建产出、生成 / 写入媒体、改配置或任何不只纯读取的操作都要显式 `writes: true`（或写域数组），拿不准按写任务派，纯只读调研才 `writes: false`（试产中发现模型高频误派只读任务，对话轮 `TURN_PLATFORM_RULES` 与 `start_task` 描述已写明，见 [04-agent-runtime §对话轮版](../dev/04-agent-runtime.md#系统提示词模板)）。
2. **坑随单走**：已知的坑随 `instruction` 一并交代——环境怪癖（如某目录被沙箱拒、临时目录须指向 workspace）、已定位的失败点与根因、相关路径限制、已试过且无效的做法。任务不必从零重新发现这些，复盘里「近半轮次花在防御性核验」正是坑没随单走的代价。`continues_task_id` 回放 `run_steps` 是同一目的的另一入口（§4.1）。
3. **按风险配核验**：核验强度与改动风险匹配。改一处小逻辑就跑定向测试 + 该包 typecheck，不无谓跑全量、不对同一事实反复交叉验证；只有改了跨包公共部分、迁移或配置才升级到更重的核验。既定的基线以记录为准，不每轮重建。
4. **汇报压短**：任务结果一次性、结论先行——成功时默认只给一句结果结论（改了什么、是否验证通过），不罗列改动文件、自检明细与验证证据；只有失败 / 未完成、有风险或需要用户决定 / 补充信息时，才写清原因、关键证据、剩余风险与未做项。不复述过程、不逐条罗列无关细节。对话轮按同一口径转述，用户明确要报告 / 失败分析 / 多方案对比等确实需要长文时才用 `present` 的 `report` 承载。

> 这四条在系统提示里以 `TURN_PLATFORM_RULES` / `CODING_TURN_RULES` 的派单条款落地（活体生效需重启应用）。本条与 §4.1 的量化线（超简单直接答 / 超过一两次只读查询 + 一切要动手 → `start_task`）同源，互为补充。

## 5 并发与写互斥



### 5.1 规则

- **只读任务**：不取租约，受对话级与全局并发封顶。
- **写任务**：启动前取 `cwd` 根的写租约，**整个任务持有**（与 D72 外部 Agent 的 `pin` 语义一致）；取不到就停在 `submitted`，在卡片与 `<tasks>` 段中显示排队原因。**D140-1 修订**：内置引擎的写任务一律取**共享写租约**，同一根可多个任务并存；外部智能体写任务仍取**独占**整根租约；worktree 任务在**自己的树根**上取独占租约（一树一任务）。
- **写任务默认并行，互斥下沉到文件级自动认领（D140-1 修订，取代本条的 D123 形态）**：内置写任务不再按写域排队（`TaskHost` 派发预拦截只剩并发额度与 `agent:{id}` 引擎名额）。任务经网关文件工具首次成功写入某路径即自动认领，同一根下其他任务（跨对话、跨 Bot）写同一路径得到 `WRITE_CLAIMED`，用 `send_to_task` / `wait_for_task` 协调；主动 `claim` 可整块占用自己写域内的区域。租约因此只有两态：共享（内置写任务）与独占（外部智能体 run、宿主 revert / 应用、非任务 `acquire_workdir_write`）——共享 × 共享并存，其余冲突。`start_task.writes` 的 glob 写域保留为执行期硬边界（域外写入 `WRITE_OUT_OF_DOMAIN`）与展示，不再决定谁先跑。判定、认领与执行期强制见 [59](59-parallel-tasks-and-coordination.md) §3 / §5。
- **任务层不再有写域 / 写租约排队（D140-1）**：内置写任务在并发额度内直接启动，只在**独占租约持有者**（外部智能体写任务、宿主 revert / 应用）持有整根时等「等写入租约」。看板卡片对话里的任务就是这张卡的任务，卡面据此显示「排队中 · {queueReason}」（[50](50-project-board.md) §6.4）。任务在等用户回答（`ask_user`）时，卡面另有「等你回答」。
- **强制收回 = 停止该任务的写入（D140-1 修订）**：收回时优先挑本对话的一个内置共享写任务，只让**它**失去写权限（记入「租约已被收回」，之后的文件工具 / 命令可写挂载 / 子代理写入都以 `RUN_READ_ONLY` 拒绝，任务照常跑完、可以读并交回结果），同目录其他写任务继续；本对话没有可停的共享写任务、而等待者被独占持有者挡住时，才直接收回该独占持有者。界面文案是「停止该任务的写入」。
- **强制收回的统一效果**：收回立刻关掉持有方的租约窗口（改动记录只含它自己的改动），被收回的 run **不会**在下一次写入时悄悄重新取得租约。只钉住的租约（写任务、D72 外部 Agent 的 run）如此；不钉住的执行（宿主伪身份等）收回后再写会开新窗口，其改动记录跨窗口累积（`run_changes` 每个文件记首个窗口前 / 末个窗口后的快照，回退恢复前者、按后者检测冲突；别人夹在两个窗口之间改过的文件按冲突处理）。
- 工具网关对 `task_writes=false` 的任务**硬拒写路径**（执行期校验，不只靠不注册工具）。



### 5.2 租约要扩到 workspace

今天 `#leaseTarget` 只认 workdir：不涉及 workdir 的路径直接抛「该路径不涉及 workdir，无需写入租约」（`packages/core/src/workdir/service.ts` `#leaseTarget`）。串行 mailbox 一直在替它兜底——自由对话里同一时刻只有一个 loop，所以 workspace 没有并发写。拆分后这个兜底消失，必须补：

- 新增租约键 `ws:{botId}:{conversationId}`，对应 `bots/{botId}/workspaces/{conversationId}/`。
- `waiting_lease` 状态、`lease.waiting` 事件、排队 UI 全部复用。
- workspace 与 Bot Home（D154）没有影子仓库检查点（那是 workdir 的能力）；取消不提供改动摘要与整次回退，不要假装有回退。



### 5.3 调度名额（实现期细化）

任务跑几分钟到几小时、不可抢占，调度器（`scheduler/scheduler.ts`）必须保证它们饿不死对话轮，也不与写租约形成死锁：

| 规则 | 内置厂商（上限 N） | 外部智能体（`agent:{id}`） |
|---|---|---|
| 为回复留名额 | N > 1 时只读任务只在占用 < N−1 时启动；已持租约的写任务（`leaseHeld`，优先级 0）在占用 < N 且任务合计占用 < N−1 时启动；N = 1 不预留 | **不预留**：对话轮固定走内置引擎，Agent 的名额全归任务（上限随 `features.parallelSessions`，不支持即 1） |
| 借用 | 厂商被占满且全部被任务占用时，优先级 0 的回复可借 1 个名额——配置上限 N 实际可到 N+1 | **不借用**：上限是进程能同时服务的会话数，不是可借的额度 |
| 启动封顶 | 对话级 / 全局（读设置 `general.task-concurrency`，默认 6 / 8）/ 每对话轮起数（**D140-1 起不再有「同 cwd 一个写任务」**：内置写任务一律共享租约，互斥在文件级认领） | 另按 `agent:{id}` 封顶启动：超出的任务停在 `submitted`（「等智能体并发额度」），不占任务名额、不持租约 |

- **等租约时让出名额**：run 在作业内排队等写租约期间把调度名额让出，取得租约后先于排队作业拿回（`SlotYieldingLeaseService` + `Scheduler.yieldSlotWhile`，同一作业的并行等待按深度计数）。持名额者从不等租约，持租约者只等会前进的作业。写任务在提交调度器**之前**取租约（等待期间行仍是 `queued`），被取消时当场释放租约与位置。
- **顺序约束**：「`agent:*` 不预留、不借用」只在对话轮从不跑在 Agent 上时成立。唯一还落在 `agent:*` 上的优先级 0 作业是经 Agent 的项目组路由判断（`projectMentionOnly` 关掉时）：其超时从**提交**起算，到时按「仅 @ / 回复响应」放行并撤出队列（见 DEV-014）。将来若有对话轮再跑在 Agent 上（§8.4 第 1 级），必须恢复 Agent 的回复预留名额。

### 5.4 为什么不是物理隔离

并行写同一目录的「正确」解法看起来是给每个任务一份独立工作区（worktree / CoW 克隆 / 拷贝）。本文**不以物理隔离为默认方案**（理由见 §9.1），但 **D140-4 起 worktree 作为 opt-in 补充实现**：显式 `isolation:'worktree'` 的任务在独立树里执行，默认路径仍是共享租约 + 文件级认领。租约方案的取舍是明确的：

- 代价：~~两个写任务不能真并行，第二个排队~~（**D123 修订**：写域不相交可并行；**D140-1 修订**：内置写任务一律共享租约、默认并行，互斥在文件级认领——安全默认从「串行」变为「共享 + 认领」）。
- 收益：零新概念、不碰用户的 git（除非显式选 worktree）、检查点与回退语义不变、三平台行为一致、没有归并步骤要设计。

而且**并行需求的大头本来是只读的**——研究、分析、读代码、review、查资料。D66 把后台子 agent 定成只读研究集不是偷懒，是同一个判断。先把「只读无限并行 + 写串行」做扎实，并行能力的收益已经拿到大部分；写并行由 D140-1 以共享租约 + 认领补上，物理隔离由 D140-4 以 opt-in worktree 提供。

## 6 消息、项目组与界面



### 6.1 谁是 Bot 的嘴

折中方案：**进度直达，结果经对话轮转述**。

| 出口 | 内容 | 规则 |
|---|---|---|
| 对话轮回复 | 「这个我直接答你」「README 有 3 处过期，要改吗？」 | D48 不变（D147 P1 增发送前新消息检查）。D148：带工具调用的文字是临时状态，不是这条回复；任务结果的正式交付仍只从最终回复出 |
| 对话轮状态 | 「我先看一下文档」「我拉个任务，有结果告诉你」 | D148：本 run 唯一一条状态，不落库；下一条覆盖，没有文字则保留上一条；最终回复落库后消失 |
| 任务中间说明 | 过程叙事（D54） | **单一状态通知**（覆盖写 `runs.last_progress` → 状态行 / 任务卡）；**不堆聊天气泡**；成功交付后清空，取消 / 失败 / 中断保留最后一条；**不进对话轮模型上下文**（未完成停住时 `list_tasks` 可带「停在：…」；结果 / 失败经私有条目唤醒）。D148 把同一语义推广到对话轮，任务侧不变 |
| 任务最终结果 | 这件事的交付物 | **不发给用户、也不进对话**：写入私有时间线并作为**执行报告**展示在任务详情页（用户点任务卡查看）→ 唤醒对话轮 → 对话轮结合历史按结论口径转述（成功一句；失败 / 风险展开） |

**D153 后台任务**：`background` 任务照常写私有结果条目，可从 Bot 任务 tab 进入任务详情页，但不落任务卡、不进对话状态行；结算唤醒的是后台轮，后台轮默认不转述（用户看不到），需要用户知道时由后台轮 `send_message`。对账唤醒按 (botId, conversationId, 后台位) 分组、前台组先唤醒；只有调用方直接传入混合批时才按前台处理（D153-7 防御语义）。

**为什么结果要经对话轮**：对话轮是唯一看得到全局的一层——它知道用户这期间又说了什么、别的任务在干什么、这份结果是否回答了用户真正问的问题。结果直接发出，用户会看到两个声音（任务的交付 + 对话轮的衔接），必须靠「不要复述」这类事后补救指令压住重复；经对话轮转述则天然只有一个出口，不需要补救。

**为什么进度不经对话轮**：进度的价值在实时；每条进度都过一次对话轮，长任务会多出成倍的模型调用与延迟，换来的只是措辞统一。

**执行报告在任务详情页（2026-11 修订，不再提供原文转发）**：长报告、代码清单、表格直接留在任务卡里——用户点已完成的任务卡（入口文案「任务已完成，点击查看执行报告」）打开详情页，页面顶部是折叠的「执行过程」，下方直接展示终态条目的报告全文。`forward_task_result` 已移除：它会把整份报告灌进对话，既膨胀消息列表、又让 Bot 读同一份结果三遍（私有结果条目 + 原文行 + 自己的总结）。报告全文经 `tasks.get` / `task.updated` 的 `TaskView.result` 提供（渲染端只看这份投影，不读私有条目）。

**对话轮回复按结论口径转述**：报告不在对话里，转述就是用户在对话里看到的全部。成功时默认只给一句结果结论，不罗列改动文件、自检明细与验证证据；失败、中断、有风险或需要用户决定 / 跟进时，才写清原因、关键信息与下一步。既不整段复述报告，也不只写「详情见任务卡」这类衔接语。（无内置模型的降级路径已随 2026-11 修订移除，见 §8.4。）旧版本留下的原文转发行（`origin:'task'`、`run_id` 是转发它的对话轮）仍由存储层 `forwardedResultExcludeFilter` 挡在所有 Bot 读路径之外。

### 6.2 项目组沟通

- 项目组轮次（D5「按顺序执行，后执行者能看到前者回复并可放弃」）在**对话轮**终态推进，不等任务；推进由 `ProjectTurnCoordinator` 负责（[02](02-execution.md#项目组沟通的响应)）：显式 `@` / 回复直接定目标；没有 `@` 的用户消息走「上一位回话者续接判断 → 负责人网关（self / 静默 route / none）→ 兜底不变式」，不再做全员轻量判断。
- 取舍要显式记录：Bot A 的对话轮说完「我去查一下」就让位给 Bot B，此时 A 的任务还没出结果，B 看到的只是 A 的表态而非结论。这弱化了 D5 的「看到前者回复」语义。本文接受这个弱化——替代方案是项目组轮次等任务，那等于把阻塞搬回沟通。
- 任务不参与项目组轮次，不充当项目组成员（与 D66 / D71 一致）；**任务结算唤醒的对话轮在唤醒时继承协作回合**（§3.2「投」），回合的 Bot 间 `@` 触发受熔断约束（`EPISODE_HOP_BREAKER` 12 / `EPISODE_PINGPONG_BREAKER` 8，暂停卡）。
- **GX**：项目组里每个 Bot 的私有往返只进它自己的上下文（§2.4）；其他 Bot 看到的是它的任务进度与对话轮的转述——与真人在项目组里说「我去查一下」→「查到了，是这样」一致。



### 6.3 界面

- 对话内：任务卡（标题、状态、排队原因、等待用户输入、最近进度、注入行〔含「未送达」〕、取消按钮；进度行在卡上是两行截断（`TaskView.lastProgress`，120 字口径）；悬停 / 键盘聚焦时始终用块级 tooltip 展示完整进度文本（`TaskView.lastProgressFull`，core 保留至 `INTERIM_TEXT_MAX_CHARS`；旧 core 缺失时回退卡面文本；不判断是否被截断；限宽、限高可纵向滚动、长 URL 折行）；取消不提供改动摘要与整次回退（home / workspace 无影子检查点；workdir 的 `run_changes` 在任务详情页查看）；失败或中断的任务可重试——中断且续接链有已完成 / 结果未知的外部副作用时为「检查后重试」，§7.4；缺设置的交给对话内设置卡）与任务问题卡（§2.4.6）。点击任务卡（或卡上的「查看执行过程」）打开任务执行过程页，原对话以 `display: none` 隐藏，改看该任务的 `run_steps` 消息列表、工具调用与 metadata，见 [42](42-task-run-view.md)。**已实现**。
- 状态行（D55）：对话轮保留自己的一行；进行中的任务合并为另一行——一个任务显示标题 + 当前活动，多个任务显示条数 + 最近活动、可展开；排队中的写任务在**租约层**等待时保留「强制收回」按钮（任务层排队不给，见 §5.1）。任务过程只保留**一条**状态通知（状态行 / 任务卡 `lastProgress`，覆盖写；成功清空、未完成保留）。**已实现**。
- Bot 详情栏 / 对话头部：进行中任务数。**未实现**。（D116 部分落实：Bot 详情「任务」tab 触发器显示该 Bot 进行中任务数，见 [56](56-task-steering-and-bot-detail-tabs.md) §2；对话头部仍无。）
- 执行记录页：任务与对话轮分列（`loop_type` 已有），任务详情显示 `origin_run_id` 与 `continues_task_id` 的链路。**未实现**（任务卡已显示接续关系；D116 落实其任务部分——Bot 详情「任务」tab 为每 Bot 任务的集中列表，跨对话全集、进行中 / 已完成分组，点击开任务详情页；对话轮分列仍无）。



## 7 对既有机制的影响



### 7.1 D56 Loop 续接：从「默认自动」改为「显式派活」

续接机制解决的是「上一轮的过程性上下文不进新 loop」。拆分后这个问题变形了：

- **对话轮之间**：对话轮只读、只沟通，过程性上下文都在任务里，对话层上下文（摘要 + 最近消息）+ `<tasks>` 段已经够用 → **自动续接（L1 窗口 + L2 仲裁）对对话轮关闭**。省掉每轮的回放预算与最坏 10s 的仲裁延迟。
- **任务之间**：改为**显式**——`start_task({continues_task_id})` 时按 D56 预算回放来源任务的 `run_steps`。任务是被派出来的，派活的时候就知道要不要接着上一条，不需要模型猜。
- 对话轮与任务的往返已作为私有条目留在时间线里（§2.4）：对话轮知道上次交代过什么、拿回了什么，这是它不再需要自动续接的另一半原因。
- `continued_from_run_ids` 落盘与反思去重注记不变。

这是对 D56 的实质修订，方向是让系统更可预测：回放只在被明确要求时发生。

### 7.2 反思与记忆（D-memory）

- 反思的主要输入 = **任务**的过程记录 + 该任务的私有往返（交代、追加、结果）+ 派出它的对话轮（用户原话在那里）。反思 job 在任务结算时登记；读私有条目时只读 owner Bot 自己的。
- 纯对话轮（没派活，例如闲聊里透露了偏好）仍需产生记忆：按去抖窗口登记，不是每轮一次——拆分后对话轮数量显著增加，逐轮反思会把后台队列压垮。
- D71 的既有约束不变：`origin=delegation` 的代发消息不作为用户证据；D149 的 `origin=relay` 同理（文字由另一个 Bot 组织，不是用户本人写的话）。
- 反思产出的 **wiki 建议**（`wikiSuggestions` → `wiki_suggestion` job）落进哪个 wiki，由会话决定（D92 T1b 收口）：反思发生在**项目组对话**里且该 Bot 仍是项目成员时进**项目共享的 wiki**，否则进它自己的 wiki——群聊里沉淀的知识留在项目 wiki，不散落到成员的个人 wiki。



### 7.3 授权与审批（D37 收紧）

- 对话轮只读 → 不触发审批。这是拆分的直接收益：**任务在等审批时，用户仍可以和 Bot 正常说话**。实现上对话轮**永不等用户**（见 DEV-014）：越界读取当场失败而不发起访问审批，`propose_profile_change` 非阻塞提交（§2.1）。
- 审批卡仍绑任务 run。阻塞审批阻塞任务，不阻塞对话。
- **D37「仅这一次」的语义收紧**：今天 once-grant 随 run 结束才过期（`grants.expireForRun`），在 2 分钟的 run 里近似「一次」，在 3 小时的任务里就变成「整个任务一直允许」。改为：「仅这一次」= **单次工具调用**；需要整任务有效的用「本对话内一直允许」。另给一次性授权加绝对时限 `GRANT_ABSOLUTE_TTL_MS`（10 分钟）兜底。
- **「单次工具调用」的落法**（见 DEV-009）：= **使用该授权的那一次工具调用**。文件工具越界当场批准的授权归批准它的那次调用，调用结束即撤销；`request_access` 的预授权不绑定申请那次调用，在被用到前不属于任何调用，由**随后第一次真正用到它的调用认领并消费**（文件工具命中，或并入某条命令的沙箱策略）；同一 run 内并行的工具调用不共享 once 授权。`bash` 把它看得见的 once 授权（自己的 + 可认领的）全部并入策略并消费——命令实际碰了哪些挂载不可观测，挂进策略即视为使用，代价是预授权之后、重跑之前若先跑了一条无关命令，预授权会被它用掉。外部智能体的权限请求「仅这一次」不落授权（批准即回答那一条请求）。所有 once 授权另受绝对时限与 run 结束兜底；自动撤销经 `grant.changed` 推送给界面。
- 权限档位：自动授权（`auto`）下 `NEVER_AUTO_DECIDED` 类别仍建卡等用户；完全控制（`bypass`）为黑名单模式（2026-12-31 起，全局无人值守模式已移除），除黑名单外全部免卡自动批准，见 [13](13-permissions.md)「完全控制的黑名单模式」。MCP 工具在 `auto` / `bypass` 档所有风险档自动批准（去重门拦下或带提示的重复调用除外，见下一条）、审计记风险档（D65，见 [13](13-permissions.md#完全控制的黑名单模式2026-12-31)）。
- 同一任务链里重复的外部操作经审批去重门处理（不建卡 / 带提示建卡），见 [13 §审批去重与执行回执](13-permissions.md#审批去重与执行回执d78)。
- 用户在任务运行中收紧授权（路径授权、MCP 设置）或切换 Bot 的浏览器资料会立即中断受影响的任务，见 §7.4 与 [13](13-permissions.md#授权)。



### 7.4 崩溃与恢复（D49/D67）


| 对象  | 规则                                                                                                             |
| --- | -------------------------------------------------------------------------------------------------------------- |
| 对话轮 | ephemeral，崩溃 → `interrupted`，不自动恢复，重启后提示一次                                                                     |
| 任务  | 默认 ephemeral（同上）；可标 durable（D67 journal + 工具 replay）——**D67 的适用对象由「响应 run」改为「任务」**，这比原来更贴切：需要 journal 的本来就是长任务。D67 的 journal 与 replay 未实现，任务目前一律 ephemeral；外部副作用台账（D78）已实现，中断任务可检查后重试，见下 |


启动恢复次序：

0. 外部副作用台账（D78，[24 §10](24-durable-execution.md#10-外部副作用台账d78)）里所有 `executing` 行 → `uncertain`，等审批的 `intended` 行 → `denied`；
1. 非终态的对话轮 → `interrupted`；非终态的任务按 §3.2「修复」处理：已有终态条目的补齐为对应终态，没有的先写 `failure` 条目再标 `interrupted`；
2. 释放写租约、取消挂起审批、撤销会话 token；
3. `submitted` 的任务重新排队；
4. 对账扫描「终态 AND `result_consumed_at IS NULL`」且应唤醒的任务，补投其结果 / 失败条目。

**中断任务检查后重试（D78）**：

- `runs.retry` / `TaskHost.retry(taskId, { reviewed? })` 接受 `failed` 与 `interrupted` 的任务，派出接续它的新任务（同一简报，幂等：已有接续任务直接返回）。`interrupted` 且续接链（`effects.list`，含子代理子 run）有 `completed` / `uncertain` / `executing` 台账行时，不带 `reviewed:true` 抛 `REVIEW_REQUIRED`、不建任务；只有 `failed` / `denied` 行或没有台账行时直接重试。同一判定以 `TaskView.reviewRequired` 给渲染端。
- 只有用户能传 `reviewed`：任务卡在需要检查时显示「检查后重试」，展开外部操作清单（已完成 / 结果未知 / 失败 / 已拒绝，注明「沙箱内执行的命令不在此清单中，请查看执行记录」），勾「我已核实」后才可重试。模型没有重试工具：对话轮的 `start_task({continues_task_id})` 不经这道闸门（那是用户在对话里要求的），但因收紧授权或切换浏览器资料而中断的任务，失败条目都告诉 Bot 不要自行重新派出或接续、由用户在任务卡上检查后重试。
- 接续一个未完成（失败 / 取消 / 中断）的任务时——无论经用户重试还是 `continues_task_id`——宿主在任务触发段的 `<task_brief>` 前加 `<effects_before_interrupt>`：逐行列出 completed / uncertain 的外部操作（摘要包 `<untrusted>`），写明 completed 的不要重做、uncertain 的先核实；放在触发段而非上下文段，复用会话的外部智能体也能收到。续接回放与失败摘要中，没有返回或结果不确定的外部调用标「[结果未知]」。

**运行中收紧授权 → 立即中断（D78）**：

- 触发源与受影响范围见 [13 §授权](13-permissions.md#授权)「撤销即中断」：撤销路径授权、MCP 设置收紧、切换 Bot 的浏览器资料（D77）。只有用户主动操作才算；自动失效、到期、任务自然结束、无关设置保存不算。
- 机制：撤销 RPC（`grants.revoke`、`settings.update`、`bots.update`、`browserProfiles.delete`）在 core 内同步发出撤销事件（`permissions/revocations.ts`，`scope` 为 `path` / `mcp` / `browser_profile`），`TaskHost.interruptForRevocation` 对受影响的 `running` / `waiting_approval` / `waiting_lease` 任务调用 `interrupt(taskId, reason)`：中止执行 → 取消任务与子 run 的待决审批（这些审批对应的台账行结为 `denied`）→ 其余 `executing` 台账行改 `uncertain`、`intended` 行结为 `denied` → 先写 `failure` 条目再结算 `interrupted`。原因 `permission_revoked`（浏览器资料切换为 `browser_profile_changed`），`error_json.reason` 与失败条目同记。已终态的忽略（幂等）；排队中的任务不中断；对话轮不中断。被唤醒的对话轮照常收到失败条目；渲染端收到 `tasks.interrupted { count, reason, scope }` 后提示「已中断 N 个进行中的任务」。
- `browser_profile` 范围只中断「用过浏览器」的任务：任务或其子 run 的 `run_steps` 有 `browser_*` 的 tool_call（tool_call 在执行前落盘，在途调用也算）；接续任务不继承源任务的用过与否。之后关闭该 Bot 的全部页面。



### 7.5 D58 对话内设置

- 任务因缺配置失败（结构化 `setup`）→ 设置卡在对话中呈现 → 完成后**重试该任务**（而不是重跑整个对话轮）。
- 对话轮自身因无可用模型失败的路径不变（无内置模型见 §8.4）。



## 8 外部智能体引擎（D72 的化简与约束）



### 8.1 对话轮固定内置，外部 Agent 作任务引擎

D72 现有的框架是「换掉 Bot 的整个 loop」，代价写在它的让渡表里（[28-external-agents-acp.md](28-external-agents-acp.md#1-可行性结论)）。拆分后外部 Agent 只负责「做事」，这更合身：


| D72 原让渡                    | D75 下                                                  |
| -------------------------- | ------------------------------------------------------ |
| `delegate_task`（D66）不提供    | **消失**：并行由宿主任务层提供，不依赖 Agent 自身能力                       |
| 每次请求前刷新系统提示词 → 降级为每 run 一次 | **仅任务内降级**；对话轮（人设 / 画像 / 记忆 / Wiki 目录 / Skills 注入）逐轮刷新 |
| durable 恢复不提供              | 不变（外部 Agent 任务一律 ephemeral）                            |
| 文件 / 命令工具让渡给 Agent 自身沙箱    | 不变（这是外部引擎的固有代价）                                        |
| 费用核算降级                     | 不变                                                     |
| 无 API key 用户的后台 loop       | 见 §8.4                                                 |


`runtime.agent` 的语义随之改变：从「这个 Bot 的引擎」变为「这个 Bot 的**任务引擎**」。设置界面文案与 D72 P4 的入口需同步。

### 8.2 provider 能力决定降级方式

外部 Agent 之间差异很大，任务层必须按 `provider.features` 分别处置，不能假装一致：


| 能力                                                              | 支持           | 不支持时                                                                                                             |
| --------------------------------------------------------------- | ------------ | ---------------------------------------------------------------------------------------------------------------- |
| steering（`_session/steering` + `idleBehavior:'promptRequired'`） | Claude、Codex | `inject_task` 返回 `queued`（沿用现有 pending steer，任务结束后生效）；对话轮据此可改用 `cancel_task` + `start_task({continues_task_id})` |
| 同进程并行会话（`features.parallelSessions`，D72 已加，按适配器源码实证取值） | 见 D72 适配矩阵「并行会话」列 | 该 Agent 在**全局**（跨 Bot、跨对话）只能有一个进行中的 prompt：`agent:{id}` 并发钳为 1，任务排队；不参与后台任务。注意「每会话同时只有一个 prompt」是所有 ACP Agent 的共性，按任务分会话（§8.5）后不再构成限制，真正的约束是同一进程能否同时服务多个会话 |
| 会话复用（`resume` / `load`）                                         | 见 D72 适配矩阵   | `cancel + restart` 只能新建会话                                                                                        |


`ExternalAgentEngine.steer()` 已在 D72 P5 落地（`_session/steering`，被拒 / 出错经 `onSteerRejected` 交还；prompt 发出前到达的消息并入下一个 prompt）。不支持 steering 的 Provider 同步返回 `false`，任务层据此走 `queued` 分支；异步拒绝走 `onSteerRejected`，任务层要把它映射为同一个 `queued` 结果。

### 8.3 取消与重启不是廉价操作

外部 Agent 的冷启动有实测代价（DeepSeek Harness npx 冷启约 77s / 约 760MB；Antigravity 安装体积约 1 GB，见 D72 适配矩阵）。因此：

- `cancel_task` → `session/cancel`，**不杀进程**；进程按 `AGENT_IDLE_SHUTDOWN_MS` 自行空闲退出。
- `start_task({continues_task_id})`：**新任务继承被取消 / 已结算任务的会话行**（§8.5）——旧任务释放后把该行的 `task_id` 改为新任务，指纹一致才复用，不一致或旧任务仍在释放则新建会话；不再是「按（Bot, 对话, Agent）找唯一会话」。
- 取消有时延，所以不提供「取消与启动原子化」的 `restart` 原语（§4.1）：新任务取租约时旧任务可能还在释放，排队语义已经正确处理了这个窗口。



### 8.4 没有内置模型的用户（D72 的原始动机；**2026-11 修订：已移除**）

这类用户拿不到通用 `base_url` / `api_key`，跑不了内置 pi 对话轮。D72 期曾设计两级降级（`backgroundAgentId` 的 `complete()` 跑对话轮——未实现，见 DEV-011；与「关闭路由判断」的宿主确定性路由——曾实现，任务结算发「点击任务卡查看执行报告」短提示、新消息注入进行中任务或派新任务），**2026-11 修订后随「对话与后台恒内置」一并移除**：应用必须配置默认主模型（onboarding 强制），没有内置模型的 Bot 无法对话，走既有的主模型设置卡；外部 Agent 只驱动任务，不替代对话模型。

### 8.5 外部 Agent 会话按任务分（修订 D72 的会话复用）

D72 P5 的会话复用是为**串行 run** 设计的：`agent_sessions` 唯一索引为 `(bot_id, conversation_id, agent_id)`（main 迁移 0017），设计 28 §7 规定「每个（Bot, 对话, Agent）至多一个会话」，`sessionKey = bot:conv:agent`（orchestrator 两处构造），桥 token、已见消息记录、保留会话匹配都挂在这个键上。D72 本身安全——邮箱保证同一（Bot, 对话）同时只有一个响应 run，后台 run 用一次性键（`bg:` / `complete:`）不进 `agent_sessions`。但任务并行后两个外部 Agent 任务会抢同一行：`AgentSessionsStore.upsert` 的 `on conflict (bot_id, conversation_id, agent_id)` 会让任务 B 覆盖任务 A 的行，`get(bot, conv, agent)` 的指纹复用会把任务 B 的增量塞进任务 A 的会话，已见记录与桥 token 也会串。因此：

- **键加任务**：`agent_sessions` 增加 `task_id`（main 迁移 0019；`''` = 非任务 run 的会话行，让这类行仍按三元组唯一），唯一索引改为 `(bot_id, conversation_id, agent_id, task_id)`。每个任务独占自己的会话行、桥 token 与已见记录（已按行 id 存，不变）。**会话键随会话行而不是任务 id**（见 DEV-010）：任务行的 `sessionKey = bot:conv:agent:task:{会话行 id}`——每个任务新建的会话各有一行，等价于按任务分；继承只改行的 `task_id`、行 id 不变，键与桥 token 随行沿用，引擎的保留会话匹配与桥都不用改；指纹变化换新行即换新键。非任务 run 的键保持 `bot:conv:agent`。
- **不用并行槽位会话池**：池化会让不同任务的上下文在同一会话里接力，增量与已见记录失去「同一条任务谱系」的含义；只有 `continues_task_id` 这种显式接续才值得复用。
- **继承**：`start_task({continues_task_id})` 在旧任务释放后（D72 的「占有后才 await / 忙碌会话不可复用」已保证不会与旧任务并用）把旧行的 `task_id` 改为新任务（单条 `UPDATE … WHERE task_id = 旧`，失败即新建）；指纹不一致照旧新建。
- **生命周期**：任务结算后会话行保留 `CONTINUATION_WINDOW_MS` 供接续，超时由 reaper `session/close` + 删行；删除对话 / Bot / 移出群的级联已按行遍历（`listByConversation` / `listByBot` 逐行 `session/delete` + 删行），一对话多行无需改；进程崩溃仍保留行、下次 resume / load。
- **并发**：任务并发 = `min(任务并发上限（设置 general.task-concurrency，默认 TASK_CONCURRENCY_*=6/8）, agent:{id} 并发)`；`agent:{id}` 并发缺省由 `features.parallelSessions` 决定（不支持 → 1，见 §8.2）。对话轮固定内置，Agent 的名额全归任务、不为回复预留（§5.3）；后台 loop 在上限 > 1 时仍为非后台工作保留一个。经 Agent 的项目组路由判断从提交起计超时、到时按「仅 @ / 回复响应」放行，不会排在长任务后面几小时（见 DEV-014）。
- **迁移**：项目早期不保留旧行（D72 期的行直接清空，下次新建会话）；迁移编号见 [dev/03 §迁移](../dev/03-data-model.md#迁移)（D73 从 main 的下一个空号起编号）。
- **改动面**：迁移、`domain/agent-sessions.ts`（`upsert` 冲突键、`get` 按任务）、orchestrator 两处 `sessionKey` 与 `#agentRunSetup` / `#recordAgentSession`、engine 的保留会话匹配与 `discardSession`、`mcp-bridge` 的 token 键、`lifecycle.ts`；估 **+0.5–1 周，计入 T5**。

## 9 非目标

> **D140-4 修订（2026-11）**：§9.1 的 worktree 隔离已从「明确不做」改为「opt-in 实施」，标题与四条理由的处置已重写；本节其余条目仍是非目标。worktree 仍**不是默认方案**。

### 9.1 D140-4 修订：worktree 隔离作为 opt-in 实施

「每个任务一个 worktree」曾被列为明确不做（四条理由）。**D140-4 没有把它变成默认方案，而是作为 opt-in 实施**：`start_task({ isolation: 'worktree' })` 的写任务在 `<workdir 父目录>/.worktree/<basename>-<短id>/` 的 detached worktree 中执行，宿主在建树 / 应用 / 回收三处受控介入；默认路径仍是共享写租约 + 文件级认领。四条理由逐条处置：

1. **它要写用户的 `.git`** → **部分推翻并接受**。`git worktree add / remove` 由宿主在**沙箱外**执行，只写 `<git-common-dir>/worktrees/<name>/` 与 `<git-common-dir>/objects/`（后者是 linked worktree 内 `git add` / `commit` 的必需项，DEV-152）；`.git/config`、`.git/hooks`、主仓库 `.git/index`、refs 在沙箱内仍不可写（真沙箱用例钉住），树是 detached HEAD、不建分支 / ref。原来的不变量「Nothing is ever written inside the workdir」对**沙箱内**仍然成立，对**宿主建 / 删树**改为「只允许精确的 worktree 元数据子目录与对象库」——这是一次明确的、记录在案的安全让渡。影子仓库仍不往工作目录写 gitlink。
2. **整套路径门禁锚在单个 `workdir.path` 上** → **已改造**。栈从「workdir = 一个路径」改为「**一个 workdir + 可选 worktree 根**」：沙箱策略双根（树根与两个 `.git` 子树可写、主 workdir 只读）、网关 `checkPath` 先判树根再判主目录（worktree 任务写主目录被拒）、租约键 = 树根、`denyReadGlobs` 以树根为前缀重锚（`.env` 等保护规则在副本上仍生效）、命令 cwd = `policyInfo.cwd`、`.worktree/` home 对绑定该 workdir 的所有 run 读禁而本任务树精确重开。原担心的「漏一处是一个洞」由定向用例覆盖（含指针被篡改时失去挂载）。
3. **检查点与回退 UX 对不上** → **已替换**。worktree 任务没有 `run_changes`（影子窗口要求 `task_cwd` 在主 workdir 内，DEV-153 ①），改动面用 `git diff <baseOid> --numstat` 得出（文件、增删行）；应用时在**私有索引副本**上做三方合并（用户未暂存改动被正常合并、真实 index 不改写；`--no-renames` 使冲突如实呈现），失败逐字节还原工作区、保留树。改动记录以「应用到工作目录」卡与 `task.applyState` 为准；主工作区任务仍走影子仓库记录 `run_changes`（任务卡不再提供改动摘要 / 整次回退）。
4. **新 worktree 开箱即废** → **以 `.worktreeinclude` + 如实告知应对**。`.worktreeinclude`（gitignore 语法）把列出的被忽略文件复制进树；起点用 `git stash create` 的 oid，**用户工作区里未提交的已跟踪改动会被带入**（原理由中「未提交改动不在里面」已被这一条解决）。`node_modules` 不自动复制、不做 setup 脚本——任务可能需要在树里自行安装依赖，这是接受的代价，在文档与任务面如实告知。

次级问题：**残留 prune / reaper** → 已实现孤儿回收（启动时一次 + 每日）（无对应非终态任务、mtime 超过 7 天、非已注册挂载才删；`git worktree remove --force` + prune，写 `worktree_reaped` 审计）；**归并一等公民** → 已实现 `worktree_apply` 卡（自动授权档不自动批准、建卡等用户；完全控制档按黑名单模式免卡放行；approve → 合并并删树、conflict → 工作区还原且保留树、拒绝 → `kept`；工作目录已换绑或正被任务写入时如实拒绝并保留树）。

**定位不变：仍非默认方案。** 代价真实存在（依赖要自带、改动要归并、写用户 `.git`、只支持内置引擎 + srt），所以默认是共享租约 + 认领；worktree 是用户 / 模型显式选择的隔离手段，不是每个写任务的默认执行根。

**留的口子**：任务模型里的 `task_cwd` 已支持换成隔离树；日后若出现更便宜的隔离（CoW 克隆），按「独立子目录 → CoW → worktree」继续演进，只换 cwd 提供者 + 归并步骤，不动执行模型。

### 9.2 CoW 目录克隆（不作为架构依赖）

`cp --reflink=auto` / APFS clonefile 能瞬时复制包含 `node_modules` 与未跟踪文件的完整工作区，且不碰 `.git`——比 worktree 更贴合需求。但它依赖文件系统：macOS APFS 原生支持，Linux 要 btrfs / XFS（ext4 不支持，WSL2 默认即 ext4），Windows NTFS 不支持。三平台一致性拿不到，因此只能作为**锦上添花的优化**，不能作为架构依赖。

### 9.3 其他

- ~~真·并行写同一目录（§5.4）~~（**D140-1 修订：已放开**——内置引擎写任务一律共享写租约，同一 cwd 可多个任务并行，互斥下沉到文件级自动认领（`WRITE_CLAIMED`）；只保留外部智能体整根 run 与宿主操作（revert / 应用）的独占租约。见 [59](59-parallel-tasks-and-coordination.md) §3 / §5）。
- 任务依赖图、任务树面板（~~任务间通信~~ **D123 修订**：最小协调面——`send_to_task` / `wait_for_task` / claim——由 [59](59-parallel-tasks-and-coordination.md) 建立；依赖图与树面板仍非目标）。
- 任务再派任务（深度 > 1）：需要链式结算语义，与 D71 单跳同理，超出本期。
- 对话轮跑外部 Agent（§8.4 的降级除外）。
- 把任务做成群成员或独立联系人——那是 D70 / D71 的事。
- 自动续接对话轮（§7.1）。



## 10 影响与修订清单



### 10.1 设计文档

> 状态（2026-10-08，W5）：02 已整篇重写；01 / 04 / 08 / 12 / 13 / 23 / 24 / 27 / 28 的 D75 修订注已按实现更新；`docs/dev/*` 已同步。


| 文档                                                         | 需要的改动                                                                                                                                                                                                                |
| ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [02-execution.md](02-execution.md)                         | **实现期整篇重写**（本文为准）：「每一次响应都是一个独立 loop」整句替换；「并发：每个 Bot + 对话一个串行队列」改为「对话轮串行、任务并行」，并移除「串行队列是 workspace 不冲突的真正保证」这一论断（改由租约承担）；Loop 类型表新增 `turn` / `task`；「Bot 如何发消息」补任务出口（进度直达、结果经对话轮转述）；「上下文注入」加 `<tasks>` 段与私有时间线；「Loop 续接」按 §7.1 改写。本期先加修订指针 |
| [23-mcp-and-subagent.md](23-mcp-and-subagent.md)           | D66 定位修订：`delegate_task` 降为「任务内的嵌套子代理」；后台模式与 fan-out 的对话级锚点、并发计数、follow-up 结算职责移交任务层                                                                                                                                 |
| [27-butler-and-delegation.md](27-butler-and-delegation.md) | D70/D71 本身不变；补一句：`delegate_to_bot` / `cancel_delegation` / `propose_*` / `suggest_route` / `list_bots` 属于**对话轮**工具面；§3.5 投递闸门的「B 邮箱空闲」判定对象是 B 的对话轮（D157 修订：同一对 Bot 共用持久配对会话 mailbox，忙时委派 `submitted` 按 FIFO 补投；新增 `message_bot` 自由对话） |
| [28-external-agents-acp.md](28-external-agents-acp.md)     | §1 让渡表三行修订（§8.1）；`runtime.agent` 语义改为任务引擎；P5 的 steering / 并发条目与任务层对齐；§7「每个（Bot, 对话, Agent）至多一个会话」改为按任务分会话 + `continues_task_id` 继承（§8.5）；`features.parallelSessions` 已在 D72 落地，任务层沿用；P6 的后台 loop 降级链补对话轮 |
| [24-durable-execution.md](24-durable-execution.md)         | D67 适用对象由「响应 run」改为「任务」                                                                                                                                                                                              |
| [04-memory.md](04-memory.md)                               | 反思登记时机（§7.2）                                                                                                                                                                                                         |
| [13-permissions.md](13-permissions.md)                     | D37「仅这一次」收紧为单次工具调用 + 绝对时限（§7.3）                                                                                                                                                                                      |
| [12-ui-layout.md](12-ui-layout.md)                         | 任务卡、任务列表、状态行语义（§6.3）                                                                                                                                                                                                 |
| [08-workdir.md](08-workdir.md)                             | D29 写租约适用面扩到 workspace（§5.2）                                                                                                                                                                                         |
| [01-conversation.md](01-conversation.md) | 「消息原则」扩展：`task_event` 私有条目（`owner_bot_id`）只进 owner Bot 的上下文；现有内部事务保持对话共享；所有读路径按视角过滤，对话摘要只摘共享行（§2.4） |


| `docs/dev/*` | 实现期同步：`02-architecture.md` 的接口块（`AgentEngine` / `RunSpec` / 新增 `TaskHost`）、`03-data-model.md` 的 `runs` 表与 `loop_type` 枚举、`04-agent-runtime.md` 的 loop 规范与提示词分段（新增对话轮版与 `<tasks>` 段）、`05-testing.md` 的任务层用例（结算对账、租约排队、只读任务拒写）；`DEVIATIONS.md` 记录实现偏差 |

### 10.2 代码（指路，不是改动清单）

> 下表是实施前的指路；实施结果已写进相关行（2026-10-08）。


| 位置                                                | 性质                                                                                                                                                                                             |
| ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/core/src/scheduler/mailbox.ts`          | 仍是对话轮串行器；对话轮运行中到达的**用户新消息**经 `hooks.steer` 直接注入正在执行的思考 Loop（2027-01-02，见 02-execution.md §Mailbox），其余批（非用户批 / `canShareTurn` 不认可 / 引擎尚未启动或已收尾）缓冲，在 release 时合并为下一轮的一个批；对话轮开始执行时先吸收已缓冲的批（`takeBuffered` / `mergeTriggerBatches`） |
| `packages/core/src/dispatch/orchestrator.ts`      | 已改为 `#startTurn` + 共用执行骨架 `#executeRun(runId, RunExecution)`（`kind: 'turn' \| 'task'`）+ `#startTask`，任务层在新的 `dispatch/tasks.ts`；`#steerRunningRun` / `#pendingSteers` 已删除，任务的注入经 `TaskRunControl` |
| `packages/core/src/agent/subagent.ts`             | `SubagentHost` 已删除（任务层 `TaskHost` 在 `dispatch/tasks.ts` 新写）；`delegate_task` 的后台模式改为父 run 内的并行分支 + `collect_delegate_results` |
| `packages/core/src/dispatch/delegation.ts`        | 状态机、settle 钩子、结果卡的**参照实现**（禁止复述 follow-up 不沿用） |
| `packages/core/src/workdir/service.ts`            | `#leaseTarget` 支持 workspace 键                                                                                                                                                                  |
| `packages/core/src/agent/external/engine.ts`      | `steer()`（D72 P5，已落地）的异步拒绝映射为 `queued`；保留会话匹配与 `discardSession` 按任务键（§8.5）；`features.parallelSessions`（D72 已加）决定 `agent:{id}` 并发 |
| `agent_sessions`（main 迁移）+ `domain/agent-sessions.ts` + `mcp-bridge.ts` + `domain/lifecycle.ts` | 加 `task_id`、唯一索引与 `upsert` 冲突键含任务；`sessionKey` / 桥 token 按任务键（删除级联已逐行处理，§8.5） |
| `packages/core/src/agent/context/continuation.ts` | 自动续接（L1 窗口 + L2 仲裁）已整体移除，只留 `buildRunDigest`；`continues_task_id` 的回放经 `dispatch/tasks.ts` `buildTaskReplaySegment` |
| runs 迁移                                           | `loop_type` 枚举（`response` → `turn`，新增 `task`）+ §3.4 新列：runs 0006（任务列）、0007（改名）、0008（`trigger_parts_json` / `retry_of_run_id`）；main 0020 把 `usage_ledger` 的 `response` 改为 `turn` |
| main 迁移（`messages`） | 增 `owner_bot_id`、`task_id` 与终态条目唯一索引；`kind` 增 `task_event`（重建表） |
| `packages/core/src/domain/messages.ts` | `list` → `listForBot(conversationId, botId)`；`listVisible` / `search` / `around` / `unsummarized` / 预览与未读按视角过滤；新增 `appendTaskEvent`（终态条目按唯一索引冲突忽略，返回已存在的条目）、`terminalTaskEvent(taskId)`（启动修复用） |
| `packages/core/src/agent/context/conversation.ts` | `renderMessageLine` 增 `task_event` 与 `origin: 'task'` 分支；任务行截断；触发段全文 |
| `packages/core/src/tools/index.ts` | `search_messages` / `get_messages_around` 按 Bot 视角；对话轮新增任务管理工具 |
| `packages/core/src/agent/loops/conversation-summary.ts` | 只摘共享行 |
| shared types | `textContentSchema.origin` 增 `'task'`（+ `taskId`）；`messageKindSchema` 增 `task_event`；`TriggerBatch.reason` 增 `'task'` |
| shared constants                                  | `TURN_MAX_TURNS`（0 = 对话轮不设步数上限）、`TASK_MAX_TURNS`（0 = 任务不设步数上限）、`TASK_CONCURRENCY_PER_CONVERSATION`、`TASK_CONCURRENCY_GLOBAL`（默认值；范围常量 `TASK_CONCURRENCY_MIN` / `TASK_CONCURRENCY_MAX`，设置条目 `general.task-concurrency` 可改 1–64）、`TASK_START_MAX_PER_TURN`、`TASK_MAX_WALL_MS`、`TASK_SETTLE_SWEEP_MS`、`TASK_EVENT_CONTEXT_MAX_CHARS`、`GRANT_ABSOLUTE_TTL_MS`；实现期新增 `TASK_REDELIVER_MAX_ATTEMPTS`、`TASK_QUESTION_TTL_MS`、`ASK_USER_OPTION_MAX_CHARS`、`SUBAGENT_CLOSE_GRACE_MS`（见 DEV-018） |


项目处在早期开发阶段，不需要向后兼容、不需要迁移旧数据，因此 `loop_type='response'` 直接改名而不保留别名。

## 11 实施顺序


| 阶段           | 内容                                                                       | 为什么在这个位置                 |
| ------------ | ------------------------------------------------------------------------ | ------------------------ |
| **T1 地基**    | `runs` 迁移、`messages` 迁移（`owner_bot_id` / `task_event`）、任务状态机、`submitted` 先落盘、终态条目先写 + 唯一索引幂等 + 启动修复、`result_consumed_at` 消费标记、启动对账、reaper | 可靠性先行：先保证「任务必有结算」，再谈谁来决策 |
| **T2 对话轮**   | `loop_type='turn'`、精简提示词、只读工具面（执行期校验）、`<tasks>` 段、四个任务管理工具；**按 Bot 视角的统一读法 + 多 Bot 泄露契约测试**、`task_event` 渲染、任务简报带原文（私有时间线约 +0.5–1 周，分摊在 T1/T2） | 有了地基才有可派的任务 |
| **T3 写互斥**   | 租约扩到 workspace、并发封顶、网关对只读任务硬拒写                                           | 并行开闸前必须先有互斥              |
| **T4 消息与界面** | 任务进度的归属标记与截断渲染、结果转述链路与条件唤醒、问题卡直注任务、任务卡 + `task.updated` 事件、状态行改造 | 用户可见面，依赖 T1–T3 的状态 |
| **T5 外部引擎**  | 外部 Agent 作任务引擎、**按任务分会话 + `continues_task_id` 继承（§8.5，+0.5–1 周）**、按 `features.parallelSessions` 定并发、steering 异步拒绝 → `queued`、§8.4 降级链    | 依赖 D72 P5；在宿主侧语义稳定后接     |
| **T6 文档与清理** | 02 整篇重写、D56/D66/D67/D37/D72 修订落字、`DEVIATIONS.md` 记录实现偏差                  | 收口                       |


每阶段的验收口径与改动清单在执行方案（`todo/supervisor-and-tasks.md`）中展开。

## 12 开放决策点

1. **对话轮是否允许** `web_search` **/** `web_fetch`：允许则「我先查一下再答你」不必起任务，体验更顺；但对话轮的时间预算会被不可控的网络调用撑开。倾向：允许。不设步数硬上限；工作量由 Bot 在提示词里自行估计，决定直接查还是 `start_task`。
2. **纯对话轮的反思去抖窗口取值**：对话轮数量显著增加后，逐轮反思不可行；窗口太长则偏好类记忆捕捉变慢。当前默认 10 分钟 / 最多 6 轮（`REFLECTION_TURN_DEBOUNCE_MS` / `REFLECTION_TURN_DEBOUNCE_MAX_RUNS`），任务结算会提前冲刷窗口。
3. **私有条目是否进入摘要**：本稿规定对话摘要只摘共享行，私有往返滑出最近窗口后靠任务登记与反思记忆。若长对话里对话轮频繁需要回看早期任务的往返，再考虑按（Bot, 对话）维护一份私有摘要。
4. **任务私有子目录（**`workspaces/{conv}/tasks/{id}/`**）是否在 T3 就提供**，还是等到确有并行写需求再加。倾向：先不提供，租约排队已经正确。
5. **对话轮的模型档位**：固定主模型，还是允许 Bot 配置为轻量模型（路由判断对模型要求不高，但对话轮要以 Bot 的人设说话）。倾向：主模型——它是对用户说话的那一层。
6. **`TASK_EVENT_CONTEXT_MAX_CHARS` 取值与触发段全文的硬顶**：超长结果（整份报告）进触发段也要有上限，超过时触发段给开头，并说明报告全文在任务卡里、由用户自行查看。
