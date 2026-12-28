# 05 Wiki 与 Skills

## Wiki：Bot 的大脑

每个 Bot 挂载一个自己维护的 LLM Wiki，采用 Karpathy 提出的 LLM Wiki 模式。项目组另有一个**项目共享的项目 wiki**（同引擎、所有者是项目，D92 T1b，见下节）——项目组对话里的沉淀默认落在它那里。

```text
wiki/                  -- git 管理（内嵌 git 库，只存文本），每次维护提交一次，可回滚
  SCHEMA.md            -- 维护规范：页面类型、命名、链接、引用格式
  index.md             -- 目录，每页一行摘要
  log.md               -- 只追加的变更日志
  raw/                 -- 原始资料：文本类原件，只增不改（仅「删除资料」可移除）
    _assets/           -- 资产清单（每份资料一条，含 sha256 与来源，指向原件）
    _derived/          -- 派生文本（全文 / 描述 / 转写），对维护 loop 只读
  pages/               -- LLM 维护的知识页面（实体、概念、主题……）
wiki-store/            -- 仓外内容存储（不进 git）：二进制原件、关键帧、派生实时状态
```

`raw/` 的来源：用户给的文档、抓取的网页、有价值的执行产出。复杂文档与媒体经**宿主派生管线**入库：文本类原件进 `raw/`，二进制原件与关键帧存仓外 `wiki-store/`（git 只留 `raw/_assets/` 清单），可读文本进 `raw/_derived/`（PDF/Office→MinerU Markdown，图片→多模态描述，音视频→分段转写+关键帧描述），派生在独立 `wiki_derive` 通道完成后再由维护 loop 写 `pages/`（见 [36-wiki-multimodal-ingest.md](36-wiki-multimodal-ingest.md)，D85）。对话中分页读 PDF 仍可用预置 MinerU 技能（见 [17-mineru-document-parsing.md](17-mineru-document-parsing.md)）。

### 读写规则

- **单一写入者**：响应 loop 对 Wiki 只读，通过 `wiki_search`、`wiki_read` 查询；需要入库时调用 `wiki_enqueue(source, note)` 排队，由独立的 Wiki 维护 loop 串行执行。**入库的目标 wiki 由会话决定**（D92 T1b）：项目组对话里落进共享的**项目 wiki**，其它对话落进 Bot 自己的 wiki（见下方「项目 wiki」的 `scope` 行）。
- Wiki 中不得出现用户的个人信息（那是记忆的职责），体检时检查这一条。
- Bot 之间的 Wiki **完全隔离**（D9）。唯一的跨 Bot 写入是用户确认过的资产移交（D88 P2，[37](37-bot-asset-handover.md) §3.2）：按页 / 目录把页面连同引用的原件**复制**进接手方的 Wiki（接手方的维护锁内落盘、同路径不覆盖、一次提交、之后排一次体检），来源不变。项目内的共享知识不走 Bot wiki，走下一节的**项目 wiki**——它是项目内唯一被许可的共享通道，且**项目组对话里的沉淀默认就落在它这里**（不散落到各成员的个人 wiki）。

### 项目 wiki（D92 T1b）

项目组有一个项目所有的共享知识库，复用上面的引擎（git 布局、维护 loop、体检）；所有者是项目（`WikiOwner = bot | project`），随项目删除而删除，成员变动不影响它。

| 项 | 规则 |
|---|---|
| 存储与索引 | `projects/{id}/wiki/`（git）、`projects/{id}/wiki-store/`；FTS 是**项目级** `projects/{id}/wiki.db`（加密 sqlite，仅 `wiki_fts`），不进任何成员的 `memory.db` |
| 来源台账 | `raw/_assets/{assetId}.json` 对齐 D85 结构并增 `createdBy: { kind: 'user' \| 'bot', id }`；本期落地的是文本子集（`sources[].type` 含 `text`，`storage:'git'`），二进制 / 派生仍按 [36](36-wiki-multimodal-ingest.md) 未实施；Bot 个人 wiki 暂不启用台账。来源资产 id = `ast_` + 内容 sha256 前 24 位十六进制 |
| 单写入队列 | 每个项目 wiki 一个串行维护队列（互斥键 `project:{id}`）；多个成员同时 `wiki_enqueue` 只是入队 |
| 执行者付费 | 成员入库的维护 loop 以**该成员**身份运行（模型、用量与后台预算记其名下）；用户添加的来源与定期体检以**负责人**身份运行 |
| 删除来源 | 成员只能删自己创建的来源（`wiki_remove_source`，经 job 异步执行）；用户与负责人管理全部。Bot 被删后其来源保留（创建者显示为 id） |
| 工具 `scope` | 项目对话里 `wiki_search { scope: 'mine' \| 'project' \| 'all' }`（默认 `all`，结果带 `[project]` / `[mine]` 前缀且项目在前）、`wiki_read { scope }`（**默认先读项目 wiki、该页不在项目 wiki 时回落到自己的 wiki**；显式传 `scope` 则不回落）、`wiki_enqueue { scope }`（**默认 `project`**——项目组对话里沉淀的东西留在共享的项目 wiki；只有纯个人经验才显式传 `scope=mine`）；`wiki_remove_source { source_id, scope? }` 所有对话注册：项目组对话默认 `scope=project`（`source_id` 为 `ast_…`，按台账 ACL），其它对话默认 `scope=mine`（`source_id` 为 raw 文件名，删除自己 wiki 的 raw 原件）。看板卡片对话与项目组对话同一口径（`projectScopeOf` → 所属项目） |
| 归属（谁选目标 wiki） | ① 对话轮里 Bot 调 `wiki_enqueue`：不传 `scope` 时按会话取——项目对话 → 项目 wiki，其它对话 → 自己的 wiki；显式 `scope` 按显式值。② **反思 loop 提出的 wiki 建议**（`wiki_suggestion` job）：反思发生在项目对话里且该 Bot 仍是成员时同样进项目 wiki，否则进它自己的 wiki。③ 用户从界面添加来源：进项目 wiki，执行者为负责人 |
| 可信度 | 用户创建的来源可信；Bot 创建的来源及其参与的页面，其他 Bot 读取时整段包进 `<untrusted source="project_wiki">` 并标注提交者；页面全部出处为用户才原样返回 |
| 提示词 | 项目对话注入项目 wiki 主题段 `<project_wiki_topics>`（取自项目 `index.md`，**不设预算**）；Bot 个人主题段仍受 `WIKI_TOPICS_TOKEN_BUDGET` 约束 |
| 移交（D88） | 项目 wiki **不在**移交范围；Bot wiki 的移交不变 |

### 维护操作

- **入库（ingest）**：读取一份原始资料，更新或新建多个页面，同时更新 `index.md` 和 `log.md`。
- **体检（lint）**：定期检查矛盾、过时内容、孤立页面、缺失的引用、个人信息。
- **删除**：整页不再需要时，维护 loop 用 `delete` 工具删除页面（限 `pages/` 下的文件）并同步更新 `index.md`；用户也可以在界面上删除页面。页面删除都是追加式的 git 新提交，历史不改写，随时可回滚恢复。
- **删除资料**（用户操作，`wiki.deleteAsset`，D85）：移除一份原始资料及其派生文本与清单，并登记体检清理悬空引用。**例外**：仓外的二进制原件与关键帧被物理删除，回滚无法恢复——这正是「删除即真删除」的目的；派生文本与页面一样仍留在 git 历史中（见 36 §6）。

### 触发来源

- 用户要求，例如“学一下这份文档”
- Bot 在工作中认为某样东西值得沉淀
- 反思 loop 提出建议
- 定时体检

入库、体检、整理都是 **Bot 自己的知识库事务**（项目组对话里则是**项目共享的**知识库事务，见上）：完成与进展不进入对话，不向用户播报（“你给的文档我读完了”这类汇报已废弃）；入库成功后 Bot 直接通过检索引用新内容。终态失败（重试耗尽）以内部事件触发 Bot，由 Bot 用自己的话向用户交代一句。唯一的另一例外是**派生阻塞**（缺 ffmpeg / MinerU 或未配置所需能力模型，D85）：同一份资料同一原因只触发一次内部事件，由 Bot 在对话里发起安装卡或设置卡；条件满足后自动续跑，不再播报。

## Skills：Bot 的工具

### 格式

采用 Agent Skills 标准，与 Claude Code、Codex 的技能生态一致，可直接导入：

```text
{skill}/
  SKILL.md        -- frontmatter 含 name、description，正文为使用说明
  scripts/
  references/
  assets/
```

### 来源与作用域

- **公共**：扩展中心的 Skills 分组（原「技能市场」，随应用分发的预置目录）安装，落入 `public_skills`——**一次安装，所有 Bot 都能发现并调用**；启停与卸载是全局的，从任意 Bot 的技能面板操作。预置目录内允许出现 **vendored 条目**（逐字引入的上游官方技能，如 MinerU，见 [17-mineru-document-parsing.md](17-mineru-document-parsing.md)）：不改写、用同步脚本跟随上游，NOTICE.md 记录来源与许可。未安装的预置技能对模型可见（`<recommended_skills>` 段），模型可经 `install_skill` 请求用户授权安装——文件识别技能路由见 [22-file-skill-routing.md](22-file-skill-routing.md)。
- **私有**：从 git 仓库导入，锁定到具体 commit 或内容哈希，按 Bot 独立安装（需审批确认）；统一存放在用户级只读技能库中，Bot 的 `bot_skills` 行只记录引用和版本。
- **自建**：由 Bot 的技能生成 loop 产出，属于该 Bot。

**遮蔽规则**：某 Bot 拥有同名私有技能时，公共版本对该 Bot 隐藏（列表、提示词、可读目录均不见），其他 Bot 不受影响——Bot 自己的技能优先。

### 自建流程

- 触发条件（D97）：反思 loop 认为同一类工作已成功完成，且能指出**至少 2 次**成功的出处（输入里出现过的 run id / 消息 id，`skillSuggestion.evidenceRefs`）时提交技能建议；**次数由代码算**——入队处把每条引用解析成该 Bot 的**已完成** turn / task run，按**不同 run** 计数，≥ `SKILL_AUTHOR_REPEAT_THRESHOLD`（2）才入队：编造的 id、重复引用、同一 run 的多条消息、他人 / 失败 run 都不算；不足即丢弃该建议并记日志，不影响反思的其余产出（「同类」由模型判断、代码只数真实的不同 run，不建任务分类学）。用户说“以后都这样做”走 `create_skill` 登记，不受此门槛约束；两个来源都还要通过下一节的「何时该建」判定。
- 流程（D100）：草稿 → 沙箱试跑 → 验证通过后按任务来源（作业类型）分流：**用户意图**（`create_skill` → `skill_authoring` 作业）通过即**自动启用**；**反思意图**（`skill_suggestion` 作业）promote 后停在**未启用**态——技能面板可见、标注「反思生成，待你启用」，由用户一键启用（自建的授权方向与外部安装一致：导入 / 预置都要用户点头）。反思改进一个已启用的技能时维持启用（与失败路径「上一版保持 active」同一取向；历史与回滚照旧）。生成完成与成败都**不在对话中播报**（消息原则，见 01-conversation.md；无「我整理了一个新技能」这类通知），技能面板由 `skills.changed` 事件驱动。
- 用户可以随时停用。

### 何时该建（判定标准，2026-12-02）

技能是**可复用的「怎么做」**：有触发条件、步骤稳定、含非显而易见的 know-how（顺序、判断分支、踩过的坑），且不依赖当前会话上下文。业内口径一致：只收「反复粘贴的同一套指令 / 清单 / 多步流程」，以及 `CLAUDE.md` 里长成流程而非事实的内容；描述写清「做什么 + 何时使用」（第三人称、含触发词），正文精简、细节放 references / 脚本（progressive disclosure）。

- **该建**：同一类任务已独立成功 ≥2 次（反思门槛，见上），或用户明确要求固化流程；先查 `<skills>`，现有技能能覆盖就补充它而不是新建。
- **不该建**：一次性任务；单次功能改动的具体做法（属仓库文档 / 提交信息，可由代码与 `git log` 直接得到）；仓库、`AGENTS.md` 或现有技能已写明的流程；事实、偏好、单条结论（走记忆 / Wiki）。
- **优先级**：补充 / 合并现有技能 > 写进项目文档 > 新建技能。被动上下文（`AGENTS.md`、项目文档）在技能路由不可靠或内容漂移时通常更可靠，技能只在该类流程确实反复出现、且窄而当前时才建。

落地（同一口径三处）：`create_skill` 的工具描述带反例边界；系统提示词 `<skill_criteria>` 段（对话轮与任务轮同一份，紧随 `<notes>`，ACP 不注入）给出完整判定；反思 loop 的 `skillSuggestion` 提示明确「一次性任务、单次改动的具体做法」不构成建议。没有新增代码门禁：重复建议按技能名在生成 loop 里与现有技能合并（同名自建技能走「产出改进后的完整新版本」路径）。

来源：

- Claude Code Skills 文档：*Create a skill when you keep pasting the same instructions, checklist, or multi-step procedure into chat, or when a section of CLAUDE.md has grown into a procedure rather than a fact.*（<https://docs.claude.com/en/docs/claude-code/skills>）
- Skill authoring best practices：description = 做什么 + 何时使用、第三人称、≤1024 字符、关键词；模型已足够聪明，只补它没有的上下文。（<https://docs.claude.com/en/docs/agents-and-tools/agent-skills/best-practices>）
- Anthropic Engineering《Equipping agents with Agent Skills》：三级渐进披露，启动只加载 name + description。（<https://www.anthropic.com/engineering/equipping-agents-for-the-real-world-with-agent-skills>）
- 记忆 vs 技能：短小的全局规则放记忆，多步流程 / 判断放技能。（<https://www.jdhwilkins.com/getting-started-with-agent-skills>）
- 文档 vs 技能：技能内容漂移或路由不可靠时，`AGENTS.md` / 项目文档更可靠；技能要窄、当前、经真实任务验证。（<https://rmax.ai/notes/docs-vs-skills-agent-context-delivery>）

### 修改规则

- 导入的技能不原地修改。Bot 想改进时，先复制一份成为自建技能再改。
- 自建技能用 git 管理版本。

### 加载方式

渐进式加载（该 Bot 的私有技能 + 未被遮蔽的公共技能）：

1. 平时只注入技能的名字和描述
2. 需要时调用 `load_skill(name)` 读取全文
3. 脚本只在沙箱中执行

### 兼容性

- 外部技能默认宿主环境提供 Bash、Read、Write、Edit、Grep 等基础工具。运行时需在沙箱中提供**同名、同语义**的工具，导入的技能才能直接运行。
- 依赖宿主专有能力（特定 MCP 服务器、Claude 专有的子代理工具等）的技能，在安装时通过静态扫描标记为“不兼容”或“部分兼容”。

### 依赖与环境

- 安装技能时解析其依赖（运行时、依赖包、命令行工具、所需沙箱级别）。
- 缺少的宿主层环境通过环境管理器申请安装，需用户确认，见 [07-local-runtime.md](07-local-runtime.md#两层配置职责)。
- 当前机器无法满足依赖时，技能标记为不可用并说明原因。

### 安全

- 导入需要用户确认。
- 技能需声明所需权限（网络、凭据）。
- 安装前扫描脚本。
