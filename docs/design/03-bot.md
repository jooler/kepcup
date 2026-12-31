# 03 Bot 的构成

数字员工就像一个真人：

- **Profile**：它是谁（由用户定义）
- **记忆**：它记得谁、记得发生过什么
- **Wiki**：它懂什么（它的大脑）
- **Skills**：它会做什么（它的工具）

| 组成 | 作用 | 写入者 | 范围 |
|---|---|---|---|
| Profile | 身份、人格、职责、边界、运行配置 | 用户 | 每个 Bot 一份 |
| 自己的记忆 | 与用户的关系、承诺、经验教训 | 该 Bot 的后台 loop | 每个 Bot 私有 |
| 用户画像（共享记忆） | 用户是谁、有什么偏好 | 全局唯一的画像整理 loop | 所有 Bot 可读 |
| Wiki | 领域知识 | 该 Bot 的 Wiki 维护 loop | 每个 Bot 私有；项目组另有一个项目共享的**项目 wiki**（D92 T1b，所有者是项目，项目内唯一被许可的共享通道） |
| Skills | 做事的方法 | 扩展中心 Skills 分组（原技能市场；公共，所有 Bot 可用）、该 Bot 的技能生成 loop 或用户 git 导入（私有） | 公共 / 每个 Bot 私有 |
| Bot Home（文件夹） | Bot 自己的工作文件：脚本、工具、缓存、数据集、长期草稿 | 该 Bot 的任务（`cwd:'home'`） | 每个 Bot 私有，跨对话持久（D154） |
| Workspace | 某个对话中的临时区：附件副本、生成媒体、工具输出溢出、一次性产物 | 该对话的宿主 / 响应 loop / 任务 | 按“Bot + 对话” |

核心原则：**每类数据只有一个写入者，响应 loop 基本只读，写入交给后台的独立 loop。**

## 三类长期存储的边界

- **记忆记“人和事”**：用户是谁、我们约定过什么、我做错过什么。
- **Wiki 记“世界是怎样的”**：概念、资料、领域知识。
- **Skill 记“事情怎么做”**：可重复执行的流程。

示例：

- “用户是后端工程师，偏好 Go” → 用户画像
- “Go 的泛型怎么用” → Wiki
- “给这个用户写周报的固定流程” → Skill

## Profile

```yaml
identity:    { name, avatar, bio }            # bio 用于群成员名单和群聊判断
persona:     { personality, tone, style, values, sample_dialogues }
role:        { expertise, responsibilities }  # 群聊判断“归不归我”主要依据
boundaries:  [不做的事]
behavior:    { proactive: true, quiet_hours, max_proactive_per_day }
runtime:     { model, light_model, network_policy, budget,
               agent: { id, model, effort, permission, capabilities } }   # 模型配置见 14-models-and-browser.md；agent.id 为空=内置引擎，否则为外部智能体，见 28-external-agents-acp.md
```

- **强调色不在 Profile 里**：Bot 的腔调色是独立列 `bots.accent_color`（0064，取值见 shared `BOT_ACCENT_COLOR_IDS`），写入口 `bots.accent.color`，与头像形状 / 是否上传头像无关。读侧回退链：显式列 → 预置头像串 `preset:{shape}:{color}` 的内嵌色 → `mono`。它统一驱动预置头像填充、名字 / @ 提及、输入框发送键、看板脸、工作台执行者色与用户气泡着色；`bots.update`（整份 Profile 三方合并）不碰它。

- Profile 由用户掌控，Bot 不能修改自己的核心人格，防止人格漂移。
- Bot 对自己的新认识写入自己记忆中的“自我笔记”。
- Bot 可以提出 Profile 修改建议（`propose_profile_change` 提交审批卡，非阻塞；字段限白名单 `PROFILE_CHANGE_FIELDS`，用户批准后自动写入生效）。
- 用户明确纠正 Bot 的语气、职责、专长或性格时（如「你太啰嗦了」「这不是你该管的事」「你懂这个」），Bot 应**主动**提议对应字段的修改（D98）：提议必须引用用户原话作为依据（reason 里写出处），一次只提议被纠正涉及的字段、不趁机改别的；用户没有纠正就不要提，同一话题只提议一次，被拒绝或未响应后不再重提。白名单与审批卡路径不变，不新增任何能改平台规则的工具。这条只写在**对话轮**的平台规则里（用户在对话轮发话、提交非阻塞）；任务 / 外部智能体里用户不在场、提交会阻塞到用户决定，仍是被动措辞。
- 其他 Bot 只能看到名片：`name`、`bio`、职责、分类（`kind`）。

## 生命周期

### 管家（Butler，D70）

- 系统角色 `system_role='butler'`：全局唯一、通讯录置顶、**不可删除**（与下方「删除 Bot」流程互斥）。
- 负责组队提议、意图路由与跨 Bot 委派入口；细节见 [27-butler-and-delegation.md](27-butler-and-delegation.md)。
- Profile 内 `role.{expertise,responsibilities}` 仍是人设字段，与 `system_role` 不是同一列。

### 可发现性与访谈收口（2026-12-28）

- **发现 / 协作资格**：`isBotDiscoverable(bot)` = `setupState !== 'interviewing'`，或 `interviewing` 但画像非空壳（`hasValidBotProfile(profile)`，与 `isSparseBotProfile` 同字段口径；对未经 zod 解析的残缺形状缺字段按空壳防御）。`list_bots`、委派 / 代发 / 跨实例委派与 `message_bot` 目标解析、`propose_handover` 目标校验、项目组 @ 提及候选、`list_tasks(include_other_bots)`、`teamDelegation.localBots` 上报与团队端 `remoteDelegate` / `remoteMessage` 目标校验统一按此判定——有效 profile 的 interviewing Bot 同等可发现 / 可协作，仅 interviewing 空壳占位隐藏 / 拒绝（拒绝文案沿用「还在初始化访谈中」）。可发现性不绕过目录闸门：闸门仅对 `setup_state='interviewing'` 且非管家、且本会话已发出首问卡（`interview.start` / `beginSetupInterview`）的会话生效；未发出首问卡的会话（如 `bots.create` / `bots.update` 在目录卡作答前写出有效 profile）与管家访谈不设闸（详见 19）。
- **访谈机制本体不变**：`bots.setup_state='interviewing'` 仍是 setup 工具注册、`bots.interview.*`、`answerSetupQuestion` / `answerSetupPath`、访谈提示词与目录闸门的唯一依据。
- **漏调 `finish_setup` 的确定性收口**：非管家 Bot 在单聊的对话轮正常完成（`turn` + `completed`）、由用户本人的直聊文本触发（`triggerReason='direct'` 且触发批各段均为 `direct`、每条触发消息是用户文本，不含代发 `relay` / 事件 / 任务唤醒等其他来源）、画像已非空壳、本轮没有新发 `bot_setup_question` 卡且有可见的最终文本回复时，宿主直接 `bots.finishSetup` 并广播 `bot.updated`（失败只 warn，不影响结算）。多主体部署（会话归属主体 `ownerPrincipalId` 非空）下还要求每条触发消息的 `senderPrincipalId` 与会话 `ownerPrincipalId` 一致（都为空 = 单用户桌面；发送主体缺失按不一致保守跳过），且本会话已发出过首问卡（即访谈所在会话）——其他成员与共享 Bot 的直聊不替发起者结束访谈。项目组、管家、空壳画像、失败 / 取消 run、静默结束（`skip_reply`）不触发；没有触发消息无法判定本轮边界时保守不处理。

### Bot id

- 每个 Bot 拥有全局唯一的 id，**删除后永不复用**。
- 删除后保留一条仅含 id 与删除时间的记录，用于在历史消息中显示发送者，并占用该 id。
- 新建的 Bot 即使与已删除的 Bot 同名，也是新的 id，不继承任何数据。

### Bot 分类（`kind`）

- 顶层字段（0059），与 Profile、`system_role` 都不是同一层：初始化访谈中由 LLM 根据用户回答通过 `save_profile` 的 `kind` 参数设置。
- 内置分类是稳定 id（`shared/domain/bot-kind.ts`）：`coding`（编程与开发）、`writing`、`data`、`marketing`、`research`、`design`、`operations`、`life`、`general`；内置都不合适时允许一个自定义短分类（如「法务」「招聘」）。
- `NULL` = 未分类（旧数据、管家提议等非访谈路径；模板导入保留模板带来的 `kind`，旧模板缺项仍为 `NULL`）。消费方优先看 `kind`，未分类时回退画像关键词（例如 `<coding_rules>` 的注入判断）。
- `bot.kind` 是**领域分类**（用于提示词 / 能力判断，`<identity>` 里写「领域分类」），与**左栏对话分组**（`sidebar_sections`，见下）是两套独立概念，不互相读写；`list_bots` / 成员名片 / 团队目录透出的不是 `kind`，而是左栏分组（`group`）。
- 访谈结束后模型不再改 `kind`；删除 Bot 时清空。用户侧不提供 `kind` 编辑入口（此前误加的 `bots.kind.set` 与右栏分类编辑行已移除）。

### 分组负责人（分组大管家）

- **分组 = 左栏对话分组**（`sidebar_sections` / `conversation_sidebar`，design/12「对话分组」），**不是** `bot.kind`（领域分类）、也不是团队端 `member_groups`。旧实现误按 `bot.kind` 做，2026-12-29 整体纠偏并从旧迁移移除 `bots.group_leader` / `bots_one_active_group_leader`。
- **Bot 所在分组** = 它与用户的单聊（`conversations.type='direct' AND direct_bot_id=bot.id AND read_only=0 AND owner_principal_id IS NULL`）在 `conversation_sidebar.section_id`；无行或 `unassigned` → 「未指定」。其他会话拖进分组不改变 Bot 归属。
- **数据**：`sidebar_sections.leader_bot_id`（可空；main 0099）+ 部分唯一索引 `sidebar_sections_leader`（`leader_bot_id IS NOT NULL`，一个 Bot 至多负责一组）。只有命名分组（`id != 'unassigned'`）可设负责人；一个命名分组至多一个负责人，指定新人即替换旧人（同事务 UPDATE，返回 `replacedBotId`）。
- **设置入口**：右栏「配置」首页的「设为分组负责人」开关（2026-12-31 从「详情 → 安全与授权」提升一级）→ `sidebar.setBotLeader({botId, enabled}) → {layout, replacedBotId?}`（本机 RPC，不进 `APP_METHODS`；`sidebar.botGroup({botId})` 查归属）。开启要求：Bot 是 active、非管家、不在初始化访谈中、其单聊就在一个命名分组里；未指定 / 管家 / 访谈中 / 已删除 / 不存在的 Bot 拒绝并给中文原因。负责人徽标在左栏头像右上角（`group-leader-badge`；与待确认权限卡同屏时让到其左侧），渲染层读 `sidebar_layout.leaders`（sectionId → botId）或 `sidebar.botGroup`。
- **清理规则**：`sidebar.assign` / `sidebar.unassign` 把负责人的单聊移出所在分组 → 清旧分组 `leader_bot_id`（不跟组跳，也不会自动成为新组负责人）；删除该 Bot（`BotsService.markDeleted`）或删除其与用户的单聊（`Lifecycle.deleteConversation`）同样清掉；删除分组删行即可；归档会话保留负责人。
- **职责**：负责本分组（左栏命名分组）的维护工作。对**同一分组的成员**（两人单聊在同一命名分组、两侧 active、非管家、非自己、均不在初始化访谈中）：
  - 修改 Profile：`propose_profile_change` 支持可选 `bot_id`（仍走 `profile_change` 审批卡；同分组负责人 / 管家可用，其他人传 `bot_id` 被拒）；
  - 设置类设置：`settings_read` / `settings_change` 带 `bot_id` 指向成员（同分组负责人与管家同样放行；仍至少 confirm，放宽 / user-only 项不放开）；
  - 指定工作目录：`set_member_workdir`（任务面；成员有进行中任务时失败）；
  - 启用 / 调整插件：`set_member_plugins` / `enable_member_plugin`（仅已安装插件）；
  - 新建本组成员：`create_group_member`（新建成员不改 `kind`，其单聊自动归入负责人所在分组）；删除本组成员：`delete_group_member`（不能删自己 / 管家 / 项目负责人）。
  - 确认方式按操作类型分：组员管理（建 / 删成员、指定工作目录、改插件）提交 `group_leader_action` 确认卡（阻塞等待用户决定；`NEVER_AUTO_DECIDED`，自动授权档不自动批准；完全控制档按黑名单模式免卡自动批准，2026-12-31 起），批准后由宿主确定性执行；改 Profile 走 `profile_change` 审批卡（任务里阻塞、对话轮非阻塞，同样 `NEVER_AUTO_DECIDED`；提交前先按目标校验权限，跨成员载荷带目标 `botId` / `botName`，卡片与上下文行显示目标成员）；设置类走设置目录的设置卡（非阻塞，跨 Bot 至少 confirm）。`group_leader_action` 工具面只在分组负责人的**任务** loop 注册；后台任务面不注册这五个工具。
- **边界**：负责人**不能**指定 / 更换分组负责人（没有任何相关工具或参数）；不能修改成员的分组归属；不能跨组；不能创建 / 删除管家；不能删除项目负责人。负责人身份只能由用户在右栏开关操作。
- **分组透出（名片）**：`list_bots`、项目组成员名片（`<conversation_info>` 成员名片与 lead-gate 成员名册）、跨实例团队目录（`teamDirectoryBotCardSchema.group`，nullable optional，trim 1~40）与本机名册上报（`teamLocalBotCardSchema.group`，optional strict 兼容旧客户端）都带左栏分组名 `group`；未指定不带（团队契约可 null）。`list_bots` 每行输出 `分组：{名|未指定}`；成员名片 / lead-gate 名册仅在命名分组时拼 `；分组：…`。兼容旧团队端：桌面端名册上报遇 `INVALID_INPUT` 时去掉 `group` 重试一次并记住降级（重连后重置）。
- **提示词**：`<group_leader_rules>` 按负责人所在左栏分组名注入（非管家，访谈期间不注入），权限文案按本轮实际工具面门控（对话轮不点名任务面才有的管理工具，后台任务同理）；orchestrator 另行按左栏分组查出其他 member 摘要注入 `<group_members>`（名称 / bot_id / 简介 / 擅长 / 职责，不含负责人自己与管家；上限 30 名、名称 80 字、其余字段 120 字、正文总预算 4000 字，超出注明未列出数量；访谈中成员标「初始化访谈中，暂不能管理」）；分组名与成员字段经单行清洗（去掉 `<` `>`、控制字符与换行）；并附克制的主动提醒规则（发现组员结构错误 / 冲突可提醒用户；建议增员或调整职责须克制、同一问题只提一次；取得用户同意后才用 `propose_profile_change` 带 `bot_id` 修改组员 Profile；提醒口径按循环 / 会话类型分支：任务轮写进任务结果由对话轮转述，`bot_direct` 在回复里告知对方转达）。与 `<project_lead_rules>` 的「不能改其他员工的设置」冲突以 `<group_leader_rules>` 为准。
- 本机 `sidebar.*` 写入（含 `setBotLeader` / 内部清理）广播 `sidebar.changed`（`{ layout }`，完整投影）。

### 删除 Bot 时的数据处理

删除前弹框提醒，列出将被清理的内容并说明不可恢复。交互表现见 [01-conversation.md](01-conversation.md#删除-bot)。

清理：

- Profile（仅保留 id 记录）
- 私有记忆
- Wiki
- Skills：自建技能全部删除；导入技能的引用移除，技能库中不再被任何 Bot 或公共技能（public_skills）引用的版本可被回收（公共技能不随单个 Bot 删除）
- 所有 workspace 与后台 loop 工作目录
- Bot Home（`bots/{id}/home/`，随 `bots/{id}` 整个目录删除；删除预览列出占用）
- 浏览器会话数据
- 该 Bot 的执行记录

保留：

- 对话中的消息与附件（属于对话）
- 它为共享用户画像贡献的条目（这些是关于用户的事实，证据来自用户本人的消息）
