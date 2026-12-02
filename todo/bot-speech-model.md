# Bot 说话模型：回复 / 承诺确认 / 旁白（D48 / D54 修订，规划稿，待审查）

> 状态：**D148 已实现，待终审**（2026-12-02）。D147 的 P0 / P1 保留；P2（`ack` + `speechModelV2`）已按 §10 删除。以下 §1–§9 保留为 D147 的设计记录，与 §10 冲突处以 §10 为准。**取代**同日更早的《显式发送契约》草稿（`todo/explicit-send-contract.md`，已删除）：用户给出两个典型场景后复查，结论是「`send_message` 作为对话轮唯一出口」过度修正，见 §2。
> 决策编号暂记 **D147**（合入前以 `docs/design/README.md` 实况为准；当前最大为 D146）。
> 修订对象：D48（Bot 发消息的方式）、D54（中间过程投送，**对话轮部分**）、D75 §4.4 / §6.1 中与「先回应再行动」相关的规则。
> **不修订**：双 Loop 的权限切分（对话轮只读、永不阻塞，写与长时工作在任务里并行）、「任务必有结算」、Bot 私有时间线、对话轮「最终文本即回复」、**任务卡与状态行的进度展示（用户 2026-12-02 确认维持现状，见 §3.6）**。

## 1. 目标场景与原则

用户原话整理，是本稿的验收标准：

- **场景一**：Bot 判断凭已有知识就能答，**直接回复**。
- **场景二**：Bot 判断要查资料 / 执行任务才能完成：**先说一句**「我需要 XXX，有结果后回复你」→ **拉起任务**（Bot 自己不执行，任务 Loop 执行）→ Bot 此时**继续接收并处理新输入** → 任务 Loop 出结果交给 Bot → **Bot 再把结果反馈给用户**。
- **整个过程用户是在跟一个真人对话**：Bot 的思考、拉任务的过程、任务的执行过程都**不向用户展示**；Bot 只在**关键时机**说话——直接答、要等很久之前先说它打算怎么做、有结果时反馈结果。

由此得到唯一的设计原则：**说话是稀少而有意的行为**。一个回合里 Bot 有三种产出——想（不可见）、做（工具）、说（可见）；说只发生在三个时机，每个时机有且只有一个通道，其余一律不外发。

## 2. 复查：现状与上一版草稿对场景的满足度

| 要求 | 现状 | 上一版草稿（显式发送为唯一出口） |
|---|---|---|
| 场景一：直接答，一次模型调用 | ✔ 最终文本直发 | ✘ **变差**。回复必须经 `send_message`：要么多一次「工具结果 → 再请求」往返（调用数翻倍），要么给它加终止语义；模型天然把答案写成文本，回合结束契约会被频繁触发，提醒 / 兜底成了常态 |
| 场景二：先确认再拉任务 | ✔ 靠工具调用旁的文字（`assistant_preamble`，`toolcall_start` 即投出） | △ 确认要等整条消息写完才执行（`pi-engine.ts` 572–574），且仍无结构保证 |
| 场景二：拉任务后 Bot 空闲、能接新输入 | ✔ 对话轮短、任务并行、新消息立即开新轮 | ✔（同现状；小缺口：运行中的轮看不到新消息，由发送前检查补） |
| 场景二：结果经 Bot 反馈 | ✔ 结果条目 → 唤醒对话轮 → Bot 总结 | ✔ |
| 不展示思考 | ✔ thinking 块只进 `run_steps` | ✔ |
| **不展示拉任务 / 执行的过程** | ✘ ① 带工具调用的文字都会发出（直聊最多 8 条、群聊 4 条，仅靠提示词约束 Bot 少说）；② 任务卡的「最近进度」与状态行「正在调用工具 X…」实时展示过程 | △ 只处理了①，且手段过重；②没碰 |

结论：**现状的骨架已经满足两个场景**（直答、先确认、并行、结果经 Bot 转述）。偏离目标的有两处：**过程在被展示**（①②），以及**「先确认」没有结构保证、靠模型习惯 + 文字外发**。上一版草稿用「所有外发都走 `send_message`」去解决，代价过大且伤到场景一，撤销。

本稿的处置：①（工具旁文字外发）与「先确认没有结构保证」由 §3.1 / §3.3 解决；②（任务卡进度与状态行工具名）经用户确认**维持现状**（§3.6），不在本稿范围——这是有意保留的偏离：它们是环境性状态指示，不是 Bot 在对话里的发言；若日后要收紧，备选见 §3.6。

## 3. 设计

### 3.1 三个说话时机，各一个通道

| 时机 | 通道 | 规则 |
|---|---|---|
| ① **回复**：直接答（场景一）、转述任务结果（场景二末尾）、追问、说明路由结果 | 回合的**最终文本** | 与现状一致：非空即发，空 = 不说话；`skip_reply` = 显式沉默。零额外模型调用 |
| ② **承诺确认**：要让用户等的时候先说一句（场景二开头） | 随动作一起说：`start_task.ack` / `delegate_to_bot.ack` | 必填（有用户在等时），由宿主在动作落地时发出，见 §3.3 |
| ③ **旁白**：回合中途再多说一句、发附件、@成员 | `send_message` | 保留但降级，不用于汇报进度，见 §3.5 |

**除此之外，带工具调用的那条回复里的文字一律视为思考：只进 `run_steps`，不发给用户。** 这一条取代 D54 对话轮的「带工具调用的说明文字自动投送」（任务的状态行路径另见 §3.7）。

### 3.2 为什么不是「`send_message` 唯一出口」（不考虑现状也一样）

1. **回复是回合的自然终点**：回答就是回合最后说的话。让它多走一次工具调用，没有收益，只有一次额外往返或一套终止语义；这是所有聊天模型训练出来的行为，逆着它要靠提醒 / 兜底机制补，等于绕回「最终文本直发」。
2. **需要显式的只有「要等之前先说」那一次**，它的触发点本来就是一个动作（派任务 / 委派）。把说话绑在动作上比另设一个独立工具更强：不会忘（必填）、不会说了没做（原子）、不多一次调用。
3. **多通道可控的前提是通道少且各有语义**。三个通道对应三个时机，不是三个随便的出口；每个通道的护栏写在自己那一处。

### 3.3 `ack`：与「让用户等」的动作绑在一起

适用工具：`start_task`、`delegate_to_bot`（二者都意味着「结果稍后才有」）。`inject_task` / `cancel_task` 是瞬时动作，Bot 在随后的最终回复里说明即可，不加参数。

参数：`ack: string`，对用户说的一句话（≤ 300 字），描述写成「你要去做什么、大概要多久、有结果会告诉他；像同事说话，不复述任务全文」。

**必填判定**（宿主执行期校验，不只靠 schema）：触发里含用户消息（`direct` / `mention` / `reply` / `continuation` / `routed` / `routed_also` / `lead_fallback`）且本 run 还没有任何可见输出 → `ack` 不能为空，否则工具返回 `INVALID_INPUT`「用户在等你，请在 ack 里先对他说一句」，**任务不启动**。定时 / 事件 / 触发器 / 任务结果唤醒的轮（没有用户在等）可留空——静默地在后台干活是合理的。同一 run 里已说过话（第二个任务、已发过旁白）也可留空。

**发送时点与原子性**：
- 默认（P2a）：宿主在任务行已落盘、**任务卡写入之前**发出 `ack`；校验失败（`TASK_LIMIT_REACHED`、队列等）不发——修正今天「先说了要拉任务、实际没派出去」的错位（D54 的开场白在工具执行前就已发出）。对话里的顺序是「确认气泡 → 任务卡」。
- 可选（P2b，按度量决定）：为抵消「要等 `instruction` 写完」的几秒延迟，在 `ack` 字段写完的那一刻就早发。`ack` 放在参数表第一位；pi-ai 有流式 JSON 解析（`utils/streaming-json`），`toolcall_delta` 的 `partial` 应带已解析的部分参数（**实现期用测试确认**）。早发前宿主先做廉价预检（对话级并发 / 本轮起数），预检不过则不早发、留给执行期处理，把错位降到最低。

**护栏**：每个 run 至多发 `ACK_MAX_PER_RUN` 条（建议 2：一次派任务 + 一次委派）；超出的 `ack` 不发，并在工具结果里告诉模型「本轮已确认过」（不静默丢）。`ack` 带与最终回复相同的来源标记（语音 `origin:'voice'`、定时 / 工作台标签）。最终文本若与本轮 `ack` 逐字相同则不再发第二遍（沿用 `repeatedFinal` 同款的精确去重）。

### 3.4 回复：最终文本（不变）与发送前检查（P1）

最终文本语义不变：非空即发、空即不说、`skip_reply` 显式沉默、必答轮无 `skip_reply`。新增的只有**发送前新消息检查**——解决「运行中的轮看不到新消息、回复发出时已过时」：

- 触发点：最终文本即将落库前（pi `finishTurn` / `getFollowUpMessages` 钩子，Pi 扩展承载，与 `kepcup-run-guard` 同层）与 `send_message` 执行时。
- 规则：取 mailbox 缓冲里**能同轮**（`canShareTurn`）、本轮尚未见过、且会让 Bot 改口的批——用户消息、消息编辑通知、`bot_mention`；系统批（定时 / 事件 / 任务结果）不算。有则**吸收**（`takeBuffered`，同步 `trigger_parts_json` 与回合绑定，与开场吸收同一机制）并把新消息交给模型：最终文本经 `followUp` 续跑一步，`send_message` 本次不发并在工具结果里说明。同一批只提示一次；吸收后不再留在缓冲，下一轮不会对已读过的消息重复回复。不能同轮的批（D71 委派、不同协作回合等）不吸收。
- 不检查 `ack`：它是随动作做出的承诺，不是一句可改的话。

### 3.5 `send_message` 的新定位

保留，不删：它是「回合中途想再说一句」「发附件」「@ 成员」的通用显式通道，且任务里也在用（附件）。

- 描述改为：「在回合中途再对用户说一句话，或发附件 / @成员。回合的最终回复直接写成文字，不要用本工具；不要用它汇报进度。」
- 对话轮提示词中现有的「中间进展不要用 send_message 发」保留并与描述对齐（消除今天描述写「用于同步进展」、提示词写「不要用」的矛盾，`tools/index.ts` 463–465 与 `system-prompt.ts` 613）。
- 条数上限：沿用 8 / 4 量级（常量改名 `SEND_MESSAGE_MAX_PER_RUN[_GROUP]`），超限时**工具报错并告诉模型**，不再静默丢。
- 典型用途：一轮里要先读好几份资料才答（超过几秒）时，先 `send_message` 说一句；正常的重活走 `start_task` + `ack`。

### 3.6 任务的执行过程：维持现状（用户已确认）

场景表述是「做的过程没必要汇报，有了结果只反馈结果」。现状有两处展示过程（§2）：

1. 对话轮工具旁文字外发 → 由 §3.1 解决（这是 Bot 在**对话气泡里**说的话，属于「说」，要收紧）。
2. 任务卡的「最近进度」与状态行的「正在调用工具 X…」→ **经用户确认维持现状（2026-12-02，选项 C）**。它们是环境性的状态指示，不属于 Bot 在对话里的「说」；本稿不改动。

后续若要收紧，备选保留在此、不在本期：**A** 保留紧凑任务卡但去掉实时进度与工具名；**B** 消息流里不放任务卡，只留状态指示与任务面板入口（会失去内联取消与「路由留痕」，后者改由 `ack` 承担）。

### 3.7 任务侧

- 任务的最终文本 → 私有结果条目 → 唤醒对话轮 → Bot 总结：**不变**（这正是「任务 Loop 有结果后反馈给 Bot，Bot 再反馈给用户」）。
- 任务的中间说明：继续覆盖写状态行 / 任务卡（不变）。`createInterimTexts` 因此**不删除**，瘦身为任务专用：对话轮分支（额度、开场白、`repeatedFinal`）移除，`repeatedFinal` 的精确去重改由 `ack` 去重承担。
- 候选（不在本期）：「任务有要事时喊 Bot」（`notify_owner`）与「Bot 延后回复」（`defer_reply`），见 §8。

### 3.8 场景走查（新方案）

**场景一**：用户消息 → 对话轮 1 次模型请求 → 最终文本直发。无工具调用、无额外往返。

**场景二**：
1. 用户消息 → 对话轮请求 1：thinking（不可见）+ `start_task({ ack: "这个要查一下……大概几分钟，有结果告诉你", … })`。
2. 宿主：任务落盘 → 发出 `ack`（气泡）→ 写入任务卡 → 工具结果返回。
3. 对话轮请求 2：最终文本为空（行动前说过了、没有新情况）→ 回合结束，Bot 空闲。共 2 次请求，与现状相同。
4. 任务 Loop 在后台跑；对话里没有任何 Bot 发言，只有任务卡与状态行的状态指示（§3.6，维持现状）。期间用户发新消息 → 立即开新轮：直答、`inject_task`、`cancel_task` 或再派任务，均由 Bot 判断。
5. 任务结算 → 结果条目 → 唤醒对话轮 → Bot 读结果、结合对话历史 → 最终文本只讲结论与注意事项（长内容用 `present` 的 report 卡）→ 发送。

全程用户可见的 Bot 发言只有：确认一句、（可能的）对新消息的回复、结果一句。

## 4. 阶段

| 阶段 | 内容 | 行为变化 |
|---|---|---|
| **P0 基线与清理** | 消除 `send_message` 描述与提示词的矛盾；度量与特征化测试 | 无 |
| **P1 发送前新消息检查** | §3.4，仍是现行的最终文本直发 | 运行中来了新消息时，Bot 发出前会看到 |
| **P2 承诺确认 + 工具旁文字不外发**（内部开关） | §3.1 / §3.3 / §3.5；P2a 执行期发送，P2b 早发按度量决定 | 开关开：工具旁文字不外发；`start_task` / `delegate_to_bot` 需带 `ack` |
| ~~P3 过程可见性~~ | **搁置**：待决策点 1 已选「维持现状」，任务卡与状态行不改（§3.6） | — |

P0、P1 与现状兼容且各自有独立价值；P2 起才改行为。上一版草稿的 P2（回合结束契约、提醒 / 兜底、对话轮文本全不外发）与 P3（默认开启并清理）**撤销**。

## 5. 改动清单

P0
- [x] `tools/index.ts` 463–465：`send_message` 描述按 §3.5 改；`skip_reply` 描述补「已回应过且没有新情况」
- [x] 度量（结构化日志 + `run_steps` 事件 `speech`）：`visible_messages_per_run`、`interim_dropped`、`ack_latency_ms`（run 开始 → 第一条可见消息）、`silent_wait`（用户在等、派了任务却没发出任何确认）、`duplicate_reply`（同一用户消息被两个轮分别回复）
- [x] 特征化测试（钉住现状）：直答 / 派任务带开场白 / `send_message` / `skip_reply` / 必答轮 / 委派轮 / 工作台轮 / 语音轮 / 定时轮的可见消息序列（testkit `replyTextAndToolCall`）

P1
- [x] `mailbox.ts`：只读视图「能与当前批同轮的缓冲批」与吸收回执（`isPreSendInterruptBatch`、`peekShareable`、`takeBufferedWhere`）
- [x] `orchestrator.ts`：吸收点抽成可复用方法（`#absorbFromMailbox`，开场吸收 `#absorbIntoTurn` + 发送前吸收 `#absorbPreSend` 共用，含 `!mailbox.isRunning || !this.#activeRuns.has(runId)` 竞态守卫与 `cutoffSeq` 更新）
- [x] `agent/extensions/` 新增扩展（`pre-send-check.ts`，与 `run-guard.ts` 同层）：最终文本前在 Pi `turn_end`（`BoundaryResult` 传 `continue: true` + `messages` 注入 `custom_message` 触发续跑，保留扩展边界）
- [x] `tools/index.ts`：`send_message` 对话轮分支接入 `beforeSendMessage` 检查（含取消本条待发文字消息、不打断任务轮 `send_message`）
- [x] 测试（`pre-send-check.test.ts`、`supervisor-turn.test.ts`、`response-loop.test.ts`、`supervisor-turns.test.ts`、`supervisor-review-fixes.test.ts` 等）：发送前来新消息 → 改写 / 补发 / 不发；吸收后下一轮不重复回复；不可同轮的批不吸收；编辑通知；项目组回合绑定 `episodeHop` 合并与撤回消息过滤

P2
- [x] `task-tools.ts`（`start_task`）与 `delegation-tools.ts`（`delegate_to_bot`）：在 `speechModelV2` 开启时于参数表首位增加 `ack`，落实 `planTurnAck` 必填判定（仅 `userWaiting && 无可见输出` 必填，≤ `ACK_MAX_CHARS`=300）、写行后卡片前发送时点（`ack.seq < card.seq`）与 `ACK_MAX_PER_RUN`=2 护栏；更新工具描述与参数提示
- [x] `dispatch/tasks.ts` & `dispatch/delegation.ts`：`TaskHost.start` / `DelegationHost.delegate` 在行落盘后、写卡前经 `speechAck.emit` 发 `ack`（保留语音 `voiceMode` / 定时 `scheduleSource` / 工作台 `todoSource` 标记）；校验失败（超上限 / 缺工作目录 / 重复委派 / 找不到对象）绝不发 `ack`
- [x] `orchestrator.ts` `#deliverInterimTexts`（`speechModelV2` 开时对话轮 `max = 0` 并累计 `interim_dropped`）与 `pi-engine.ts`（`RunSpec.suppressTurnPreamble`：对话轮不发 `assistant_preamble`，任务轮保留并刷新单一状态行）；现保持内部开关（`CoreServicesOptions.speechModelV2` / `KEPCUP_SPEECH_MODEL=1|true`，默认关），待 §9 / 切默认时再行删除对话轮旧分支与瘦身 `interim-texts.ts`
- [x] `TURN_PLATFORM_RULES`（`system-prompt.ts` `turnPlatformRules(speechModelV2)`）与 `voiceConversationRules`（中/英双语）：确认走 `ack`、转交 / 取消在最终回复里说、工具旁的话不会发给用户
- [x] 最终文本与已发出 `ack`（`ackTexts`）逐字相同时去重；`send_message` 对话轮护栏按私聊 `SEND_MESSAGE_MAX_PER_RUN`=8 / 群聊 `SEND_MESSAGE_MAX_PER_RUN_GROUP`=4 在超限时明确返回 `INVALID_INPUT` 错误
- [x] 下游核对：`delegation.ts#finalReply`、`workbench` `todoSource` 与 `#trackTodoDelivery`、`project-turn.ts` `outputMessageIds`、`voiceMode` / `scheduleSource` 与多组下游集成测试（`delegation`、`task-cards`、`tasks`、`workbench`、`voice-mode`）
- [x] 测试：`speech-p2.test.ts` + `speech-characterization.test.ts`（`P2 dual-mode characterization`）+ `speech-metrics.test.ts`、`interim-texts.test.ts`、`pi-engine-preamble.test.ts`、`supervisor-turn.test.ts`、`system-prompt-voice.test.ts`、`voice-mode.test.ts`（覆盖开关开/关双模式）
- [ ] （P2b）`toolcall_delta` 解析 `ack` 完成即早发 + 预检 —— **按度量暂缓（实测结论）**：对照 P0 特征化测试（静默 `start_task` 导致 `silent_wait=true, ack_latency_ms=null`），P2a 已在行落盘后、任务卡写入前与工具后 LLM 回合前确定性发出确认，`ack_latency_ms >= 0` 且结构性消除 `silent_wait`；相比早发流式 JSON 解析与 `TASK_LIMIT_REACHED` / 缺工作目录 / setup 重试撤销复杂度，先以 P2a 收集线上 `ack_latency_ms` p95，触发 §6 门槛（> +2s）再开 P2b

文档同步（与实现同批完成，[12-ui-layout.md](../docs/design/12-ui-layout.md) 未改动）：[x] `docs/design/README.md`（D48 / D54 修订与 D147）、`docs/design/02-execution.md`、`docs/design/01-conversation.md`、`docs/design/30-supervisor-and-tasks.md`、`docs/design/53-voice-conversation.md`、`docs/dev/04-agent-runtime.md`。

## 6. 度量与门槛

| 指标 | 门槛（提议） |
|---|---|
| `silent_wait`（用户在等、派了任务却没有确认） | 0（由 `ack` 必填保证；非 0 即缺陷） |
| `ack_latency_ms` p95 | 相对 P0 基线增加 ≤ 2s，否则做 P2b 早发 |
| `ack` 因缺失被拒后重试的比例 | < 3%（高于此说明描述 / 提示词要调） |
| `duplicate_reply`（P1 目标） | 不高于基线，应下降 |
| 额外模型调用 | P2 为 0（`ack` 是参数）；P1 仅在发送前确有新消息时 +1 |

## 7. 风险

| 风险 | 对策 |
|---|---|
| 模型仍把确认写成文字、`ack` 填得敷衍 | `ack` 必填 + 执行期校验；文字不外发所以不会双发；度量 `ack` 重试率，调描述 |
| 工具旁文字不外发后，某些轮（先读好几份资料再答）长时间无声 | 提示词：超过几秒的先 `send_message` 说一句；重活本就应走 `start_task`；度量 `ack_latency_ms` 与无声时长 |
| 确认延迟 | P2a 在执行期发（要等参数写完）；P2b 早发 + 预检，按度量决定 |
| 早发与校验失败错位 | 早发前预检；P2a 默认不早发 |
| 开关期两套行为并存 | 开关期短；特征化测试两种模式都跑 |
| 吸收与 mailbox `release()` 竞态 | 二者同步、同一事件循环内串行；加竞态用例 |
| 弱模型漏填必填参数 | 校验失败返回可读错误，模型重试；度量重试率 |

## 8. 候选（不在本期，另立决策）

- **延后回复** `defer_reply({ until })`：本轮不回，满足条件或有新消息再唤醒；解决用户连发多条被拆开回复（当前「不做防抖」）。需先用 P0 的 `duplicate_reply` 数据证明价值。
- **任务向 Bot 升级要事** `notify_owner`：任务显式上报重要节点（阻塞、重大发现）唤醒对话轮，由 Bot 决定怎么对用户说；常规进度仍不展示。

## 9. 待决策点

1. ~~**任务过程的可见性**（§3.6）~~：**已定（2026-12-02）：C 维持现状**。
2. **`ack` 必填强度**：**已按本稿默认实现**——仅「用户在等且本 run 尚无可见输出」时必填。
3. **早发（P2b）**：**已定**——先做 P2a，按线上 `ack_latency_ms` p95 决定是否做早发（门槛见 §6）。
4. **`ACK_MAX_PER_RUN` 与 `send_message` 条数上限**：**已按 2 与 8 / 4 实现**。
5. **开关形态**：**已定**——内部 feature flag（`speechModelV2` / `KEPCUP_SPEECH_MODEL`），不进设置目录；稳定后删除旧分支。
6. **候选两项**（§8）：本期不实现，通过后另开决策。

## 10. 修订 2：状态覆盖模型（D148 草案，取代 D147 P2）

> 来源：用户 2026-12-02 重新审视后的目标——① Bot 像真人一样交互；② 对话数据只留核心信息（用户提问 + 最终结果），拟人的即时反馈与状态提醒「让人看到了、感受到了」即可，不必留存。
> 维持不变：双 Loop 切分、任务卡与任务状态行、任务结果 → 唤醒对话轮 → Bot 转述、最终文本即回复、P0 度量骨架、P1 发送前新消息检查。

### 10.1 规则

- **带工具调用的 LLM 消息，其文字视为「状态」**，不落库、不进对话流、不进 Bot 上下文（仍进 `run_steps`），只作为本 run 唯一的一条状态提示显示在状态行位置，带流光效果。
- **一个对话轮里只有一个状态**：下一条带工具调用的消息的文字覆盖它；后续工具消息没有文字时**保留上一条 Bot 状态**，直到被新文字替换（已定，不退回「正在调用工具 X…」）。
- 不带工具调用的消息 = 最终回复，状态移除；最终回复仍在 run 结算时一次性落库（现状）。`send_message` 保留，只用于必须留下的持久消息 / 附件 / @成员。
- 用户感知序列：用户消息 → 「请稍等…」→ 第一条带工具消息出现 → 流光状态 → 状态逐条变化 → 最终回复出现、状态消失。
- 任务轮已是这套语义（`createInterimTexts(Infinity)` + `deliverStatus` + `runs.last_progress`），本修订把它推广到对话轮。

### 10.2 决策（2026-12-02 已定）

| 决策 | 结论 |
|---|---|
| `ack` 参数机制 | **删除**（连同 `speechModelV2` 开关，默认关、无线上行为依赖）；承诺的持久载体改由任务卡承担 |
| 语音模式 | 状态文字**直接 TTS 朗读、不落库**（音频本身即瞬时） |
| IM（微信）转发 | **首期不处理**，记为后续（候选：首条状态超过 N 秒仍无最终回复时转发一条，同样不落库） |
| 后续工具消息无文字 | **保留上一条 Bot 状态**，直到被新文字替换 |

### 10.3 与现状冲突、必须补的点（代码证据）

1. **前端会清掉 LLM 状态文字**：`chat-session.svelte.ts` `#applyProgress` 在收到 `toolName` 时 `entry.progress = ''`，而事件时序是 `toolcall_start`（文字）→ `message_end` → `tool_execution_start`（toolName）。需要独立字段 `ActiveRunView.narration`，优先级：租约 / 排队 > `narration` > 工具自报 > 工具动词 > 请稍等。
2. **没有流光样式**：状态行现为绿点 + `animate-pulse`。新增 shimmer（`background-clip:text`，`prefers-reduced-motion` 降级）；`12-ui-layout.md` 焦点二「只保留绿点装饰」同步改。
3. **刷新 / 重开会话丢状态**：`ActiveRunView` 以 `progress: ''` 重建；`TaskHost.recordStatus` 只认 `task`。对话轮需把 `runs.last_progress` 的写入泛化。
4. **提示词方向相反**：现行规则「只在第一次工具调用附文字，之后不必再附」；新规则要求**每条带工具调用的消息附一句短话**（单行、简短、不是回复、不保留）；V2 的 `ack` 规则整体作废；`voiceConversationRules` 同步。
5. **长度**：状态单行展示，折叠空白、取单行、CSS 截断（`recordStatus` 现有 120 字截断可复用口径）。
6. **远程 / web 的 `run.progress` 合流会吞掉状态句**（终审发现，已修）：`RemoteHub`（`packages/core/src/remote/hub.ts`）与 web 会话中枢（`apps/server/src/session-hub.ts`）把 `run.progress` 按 `${event}:${runId}` 合流成 ≤10Hz、**整条替换保留最新**；状态句在 `toolcall_start` 发出，几毫秒内紧跟一帧 `toolName`，状态句会被顶掉（本机桌面直连不经合流，不受影响）。修法：shared 新增 `mergeCoalescedRunProgress`，后帧缺 `narration` 时沿用前帧的，两个中枢共用；测试见 `remote-hub.test.ts` 与 `shared/test/unit/run-progress-coalesce.test.ts`。
7. **流光 CSS 不能加 `background-repeat: no-repeat`**（终审发现，已修）：位置滚到 0% 以下时背景不再覆盖文字，整行会变透明（冻结相位实测：75% 相位只剩尾部、95% 相位全空）；默认平铺 + 首尾同色，100% → -100% 恰好一个周期、首尾无缝。
8. **项目组「只派任务」被判成没回应 → 误触发 `lead_fallback`**（评估报告提出、已核实、已修）：`project-turn.ts#onRunSettled` 用 `outputMessageIds.length > 0` 判定成员是否回应；任务卡是 `senderType:'system'` 的卡片消息、不进本 run 的 `outputMessageIds`，状态句又不落库，于是成员「只 `start_task`、最终回复为空」在被路由 / 续接的（guarded）轮里会被当成沉默，负责人把同一条消息再答一遍。以前靠开场白气泡计数掩盖了。修法：`ProjectTurnDeps.startedAsyncWork`（orchestrator 用 `hasTasksOriginatingFrom` + `delegations.hasFromRun` + `TaskHost.deliveredInjectFrom`），派出任务 / 委派 / 转入成功都算已回应；测试 `project-turn.test.ts` c2 / c3。工作台侧 `#onProjectRoundEnded` 本来就这样判（`silent` + 有任务则不算 unclaimed）。
9. **状态文字剥 Markdown**（评估报告提出、已采纳）：`formatNarrationText` **先按原文脱敏**（含换行的 PEM / service-account JSON 折叠后对不上），再去代码块 / 图片 / 链接 / 行内代码 / `**加粗**` / 行首标题引用列表记号并折叠空白，**再脱敏一次**（归一化后可能露出的变体），截 120；不碰 `_` 与单个 `*`（`snake_case`、`__init__`、`2*3` 不误伤）。
10. **「答案写在工具旁被当状态丢掉」的防线**（评估报告提出、已采纳）：提示词明写「所有回答、结论、转交 / 取消的告知必须写在不带工具调用的最后一条回复里，写在工具旁的会被丢掉」；度量新增 `started_async_work` 与 `status_only`（有状态句、无气泡、没派任务 / 委派；含合法 `skip_reply`，是上界信号）。**暂不加宿主兜底**（把最后一条状态句升格为回复）：卡片类产出（提醒、展示卡）也没有气泡，启发式会误判；先用 `status_only` 的线上占比决定。
11. **派出后那句「我已经拉起了任务……」仍会落库**（用户实测、已修）：`start_task` 返回后框架还会发起第二次模型请求，模型必写一句不带工具调用的收尾，它按规则就是最终回复；提示词压不住。修法：`start_task` / `delegate_to_bot` / `inject_task`（转入成功）返回 pi 原生 `terminate: true`（与 `skip_reply` 同机制，引擎侧无需改动：以 toolUse 结束的 run，`finalTextOf` 为空串、run 照常 `completed`），没有第二次请求，顺带省一次模型调用。pi 只在**同一批全部工具**都带 terminate 时才结束，混了别的工具整批不终止。不终止的例外：`continue_turn: true`（逃生口）、`notReadyCapabilities` 非空、任务已同步结束（要读结果）、调用失败、inject 没转入（queued）、工作台事项更新轮；排队仍终止（原因任务卡上显示）。残余风险（静默丢失）：同一轮里**逐条**派多个任务会丢后面的（对策：说明里写「同一条回复里一起调用」+ `continue_turn`）；同一条消息里还有要直接回答的部分会丢（对策：先 `send_message`）。被委派的 B 派任务后空文本结束与委派结算兼容（`#settle` 对 request / question 看 `rootTasks` 转 `awaiting_tasks`，「已派出」本来就不算结果）。测试：testkit 的 `replyToolCall` 对这三个工具缺省补 `continue_turn: true`（既有脚本保持「派出后还有一次请求」的形状），要脚本真实默认行为写 `continue_turn: false`；`task-start-terminates-turn.test.ts`、speech-characterization ②⑥、speech-p2「派出后的本轮收尾」与 inject 转入。审查补差：平台规则里「排队也要在最终回复补充」「转交告知必须写在最后一条回复」，以及委派唤醒说明「派出后再写我去做」，和终止语义冲突——会逼模型填 `continue_turn` 把收尾写回来，或在逐条调用时丢掉取消说明。规则改为：同一批里还有不终止的工具则本轮不结束；取消与派出放在同一条回复，或给会终止的工具填 `continue_turn`；排队只看任务卡；被委派方派出成功即结束，不再要求写「我去做」。

### 10.4 风险

| 风险 | 对策 |
|---|---|
| `start_task` 后状态只闪一下（估计 1–3 秒）、承诺不留在对话里 | 任务卡必须有清晰的「处理中」状态（现状已有）；Bot 上下文里由任务卡行承担 |
| 状态切换过快读不到（快工具轮估计每 1–3 秒一变，甚至 < 500ms） | UI 最短停留（约 0.8–1s）的小队列，积压 > 2 条时跳到最新 |
| 最终回复生成期（最后一次工具之后到落库）状态停在上一条 | 可接受；不流式显示最终回复，维持现状 |
| 模型不写文字 / 把推理独白写出来 | 单行截断限制影响面；新度量 `narration_coverage`（带工具消息中有文字的占比）、`first_status_ms` 调提示词；无文字时回落到现有工具动词 |
| 语音模式需要状态朗读通道 | 语音订阅 `run.progress` 的 narration 事件，同一文字去重；不依赖消息落库 |
| IM 用户在长任务期间无任何反馈 | 首期接受，列入后续 |

### 10.5 阶段与改动清单

保留：P0 特征化测试与度量骨架（断言按新行为改）、P1 `pre-send-check`、`send_message` 描述修正、任务轮全部行为。

- [x] **S1 后端**：`orchestrator.ts` `#deliverInterimTexts` 对话轮分支改为发状态（复用 `deliverStatus`，不依赖 `taskHost`）：`run.progress` 带 `narration`，并泛化 `last_progress` 写入；`pi-engine.ts` 去掉对话轮 `suppressTurnPreamble`；外部 Agent 引擎走消息结束路径，无需特殊处理。
- [x] **S2 前端**：`ActiveRunView.narration`；`#applyProgress` 分离 `toolName` 与 `narration`；`RunStatusLine` 优先级 + shimmer + 最短停留队列；重开会话恢复。
- [x] **S3 语音**：语音轮状态文字走 TTS，去重，不落库、不标 `origin:'voice'` 消息。
- [x] **S4 提示词**：`turnPlatformRules` 与 `voiceConversationRules`（中 / 英）按 §10.1 重写。
- [x] **S5 清理**：删除 `ack`（`task-tools` / `delegation-tools` / `dispatch/tasks` / `dispatch/delegation` / `planTurnAck` / `ACK_MAX_PER_RUN` / `ackTexts` 去重 / 提示词）、`speechModelV2` 开关与 `KEPCUP_SPEECH_MODEL`、对话轮的 `INTERIM_TEXT_MAX_*` 与 `createInterimTexts` 轮内分支 / `repeatedFinal`；度量去掉 `silent_wait` / `interim_dropped`，加 `narration_coverage` / `first_status_ms`。
- [x] **S6 测试**：改 `speech-characterization`（可见消息序列不再含工具旁气泡）、删 / 改 `speech-p2`、`interim-texts`、`pi-engine-preamble`、`system-prompt-voice`、`voice-mode` 相关用例；前端补 `chat-session` 与 `RunStatusLine` 用例。
- [x] **S7 文档**：`docs/design/README.md` 新增 D148（修订 D54 / D147，D48 不变）；同步 `12-ui-layout.md` 焦点二、`02-execution.md`、`01-conversation.md`、`30-supervisor-and-tasks.md`、`53-voice-conversation.md`、`docs/dev/04-agent-runtime.md`。
