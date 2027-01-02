# 56 任务直注与 Bot 详情三栏

Bot 拉起的任务（D75）本质是一个 coding-agent session，但用户对它的掌控通道是间接的：自由文本只能发回对话、由 Bot 决定 `inject_task` 转交（不支持 steering 的外部 Agent 还会排队「未送达」），对任务列表也没有集中的视图。本篇补齐「掌控感」：用户在任务详情页直接插话；Bot 详情栏升级为三 tab（详情 / 组件 / 任务），任务 tab 集中列出该 Bot 拉起的所有任务并可直接打开；组件 tab 卡片化、点击直接运行组件本体。

决策：D115（任务直注）、D116（Bot 详情三栏 + 任务列表）、D117（组件直接运行）。执行方案与实施记录见 [todo/task-steering-and-bot-tabs.md](../../todo/task-steering-and-bot-tabs.md)。**已实施**（2026-11-06）。**2026-11-12 修订**：Bot 详情新增第四个 tab「便签」（仅私聊），见 §2.1；tab 选择按对话记忆并跨重启恢复，见 §2.3。**2026-12-11 修订（D154）**：新增第五个 tab「文件夹」，展示 Bot Home（`bots/{id}/home/`，见 §2.2 与 [67](67-bot-home.md)）。**2026-12-15 修订**：工作目录是 git 仓库时动态增加「Git」tab，见 §2.4。**2026-12-17 修订**：tab 顺序改为「任务 / 组件 / Git / 便签 / 配置」（任务第一位、组件第二位、配置仍在末位）；原首位的「详情」tab 改名「配置」；配置页只保留高频三项（工作目录 / 模型与智能体 / 插件），其余配置收进「详情」入口行点击进入的二级页面（§2.5）；没有记录时默认落在第一个可用 tab（任务）。**2026-12-31 移除**：「便签」tab 整功能下线（UI、notes.* RPC、core 服务与 i18n 全量清理；仅保留 `conversation_notes` 表与历史迁移不删），当前 tab 为「任务 / 组件 / Git（按需）/ 配置」。**2027-01-02 修订（任务 tab 按状态拆分）**：主列表只列进行中任务（`scope='active'`，无条件全部加载、不再显示「没有更多了」），已完成任务收进底部「已完成」条目——右侧显示服务端轻量总数 `doneCount`，点击进入面板内二级列表才按 `scope='done'` 懒加载并 keyset 分页（到底才显示「没有更多已完成任务了」）；`doneCount` 只在第一页（无游标）统计一次，翻页响应省略；老 core / 未升级的 team-server 不返回 `doneCount` 时降级为单流本地分组。

相关：D75（任务机制，本文不改其任何语义，只加用户入口）、[30](30-supervisor-and-tasks.md) §4.1 / §6.3（用户直注入口修订；「Bot 详情栏进行中任务数」就此落实）、[42](42-task-run-view.md)（任务详情页新增注入坞）、[32](32-bot-widgets.md)（Bot 详情「组件」入口从菜单行升级为 tab 卡片直运行）、[12](12-ui-layout.md)（右栏结构）。

## 决策

- **D115 任务直注**：任务详情页对**非终态**任务提供注入坞（输入框 + 发送），经新 RPC `tasks.inject`（`{taskId, text ≤ TASK_INSTRUCTION_MAX_CHARS, attachmentIds? ≤ 8}`；text 与附件至少一项 → `{delivery}`）直达 `TaskHost`。core 新增 `injectById(taskId, text, attachmentIds?)`：从 run 行取 `botId / conversationId` 组装 identity 后复用既有 `inject()`——等问即回答、运行中即 steer、未启动并入简报、外部 Agent 不支持返回 `queued`，全部语义零改动；注入条目照旧写 Bot 私有 `task_event`（Bot 因此感知用户插话）。终态任务抛 `RUN_ALREADY_FINISHED`（UI 隐藏注入坞）。用户直接注入是 `runs.cancel`（`cancelById`，userInitiated）之外第二个绕过对话轮的用户任务入口，不产生对话消息。
- **D116 Bot 详情三栏**：右栏 Bot 详情在头部资料卡下设三个 tab——**任务**（默认首个 tab）、**组件**（D117）、**配置**（原「详情」二级菜单，组件条目移出；2026-12-17 起改名并移至末位）；tab 条手写（`components/ui/tabs` 的 bits-ui `data-state` 与样式变体不匹配，沿用 ProjectTabs 的取向）。任务 tab 经新 RPC `tasks.listByBot`（`{botId, limit ≤ 200}` → `TaskView[]`，created_at 倒序，跨对话全集）列出该 Bot 拉起的所有任务，分「进行中 / 已完成」两组（**2027-01-02 修订**：主列表只列进行中任务并全部加载，「已完成」收进条目右侧显示轻量总数、点入二级列表才按需分页，详见头部修订说明）；行点击经既有 `tasks.openDetail` 打开任务详情页（归属其它对话的任务同样可开，详情页已有 homeSession 归属映射）；tab 触发器显示进行中数量。这落实 30 §6.3 的「Bot 详情栏进行中任务数」与「执行记录页」的任务部分（对话轮分列不在本期）。用户手动创建任务（在 Bot 名下新建 session）本期不做，待需求验证后再议。
- **D117 组件直接运行**：组件 tab 的条目是**组件卡片**（无分组标题；底部说明 section 展示 `description`；右上「…」下拉：发到当前对话 / 详情与管理 / 删除）。点击卡片**直接运行组件本体**——新 RPC `widgets.runCard`（`{botId, widgetId, conversationId?}` → `{messageId, card}`）：core 以 publish 同款列投影构建卡片描述符（**不落消息行**），存入内存**虚拟卡片登记表**（合成 id `bot-widget:{widgetId}:{conversationId|none}`），`cardOf()` 先查登记表。于是既有链路全部在无消息卡场景下自然工作：`open`（挂载 / 审查门 / 生效版本）、`source`（查看源码审查）、`poster`、`storage`（命名空间 = widgetId）、`query`（版本模板）、`reply`（落 anchor 对话）与新窗口打开（载荷 `{messageId, card}`，窗口内再解析走登记表）。iframe 运行时（WidgetRuntime / WidgetViewer）零改动——不做双运行时。scope='bot' 的组件 anchor 到当前对话（回复落进去）；scope='conversation' 的组件 anchor 到它自己的对话。

## 1 任务直注（D115）

### 1.1 入口与可见性

- 注入坞固定在任务详情页最底部（提问卡、审批条之下，最后一位），仅非终态任务渲染（`isActiveTask`：submitted / running，含等待审批 / 等租约 / 等提问的运行中形态）。
- 任务在等提问（`awaiting_input`）时注入坞照常可用，且显示提示行「任务在等你回答：发送的内容将作为回答」——与提问卡并存，自由文本走注入（`inject()` 内部转 `#resolveQuestion`），结构化选项走提问卡。
- 文本上限 `TASK_INSTRUCTION_MAX_CHARS`（8000）；Enter 发送、Shift+Enter 换行。
- **输入组件直接复用对话的 `Composer`**（用户要求「直接复用 Bot 对话组件中的输入组件」，不再自带 Textarea）：`<Composer injectTaskId={taskId}>` 的注入模式，上下文隔离判定收敛在 `features/chats/composer-inject.ts` 的纯函数里。
  - 不进会话：不读 `chatSession` 的 replyTo / 协作 presence / 共享草稿 / 撤回回填 / `composerInsertion`，不注册 `@` 提及与「选择文件」动作项；草稿用独立键 `task:<taskId>`（与 `conversationId` 同库不同键，互不串台），任务切换靠 `{#key taskId}` 重挂载（编辑器扩展集在挂载时确定）。
  - 右侧按钮位：录音胶囊 > 空输入的语音键 > 发送键。输入为空显示语音键（点击采集→转写填入）；有内容显示发送键；`asr` 能力未就绪时不显示语音键，直接给发送键且空输入时禁用。**不提供语音对话模式**（Speech 入口 / 播报 / barge-in 在注入模式下不渲染）。
  - `+` 附件键可用（D115 附件直注）：附件先上传到任务所在会话，`tasks.inject` 收 `attachmentIds`（≤8）挂到注入条目；任务卡不展示附件 chip（见 §1.2 2026-12 定稿），详情页的 steer 行仍带附件元数据。
  - **Bot 侧入口（2026-12-31）**：`inject_task` / `send_to_task` 增 `attachment_paths?`（≤8，与用户直注同一 `attachmentIds` claim / 视觉通道语义；只带附件时 `inject_task.text` 可空）；`inject_task.source_message_ids` 源消息里的图片也并入视觉通道（与直注合并去重，≤4 张 / ≤5MB）。
  - 文本上限仍为 `TASK_INSTRUCTION_MAX_CHARS`，由编辑器层 `CharacterCount({ limit })` 拦截（等价旧 Textarea 的 `maxlength`）；Enter 发送、Shift+Enter 换行、IME 组字不抢 Enter、发送中防重入、失败回填均沿用 Composer 既有实现。

### 1.2 结果反馈

- `delivery='delivered'`：toast「已追加到任务」；运行中任务的时间线随即出现右对齐「追加指令」气泡（既有 steer 行），未启动的任务并入简报（启动后可见）。
- `delivery='queued'`：toast 警示「未送达：这条指令将在任务结束后生效」。queued 有两种成因（外部 Agent 拒绝 steer / 任务已在收尾），`task_event` 条目只存二值 delivery、渲染端无法区分，故用中性文案（两种成因下「任务结束后生效」都成立；任务卡注入行的「未送达」是既有口径，不动）。
- **2026-12 定稿**：任务卡只承载状态与控制，不再渲染任何文件 / 附件内容——注入直带的附件仍照常投递给任务（wire 能力不变），但卡上不再显示附件 chip；注入文本行保留。
- 失败（任务刚好结算等）toast 错误原文。

### 1.3 RPC

- `tasks.inject`：input `{ taskId, text (0..8000), attachmentIds? (1..8 个已上传附件 id) }`（text 与 attachmentIds 至少一项非空），output `{ delivery: 'delivered' | 'queued' }`。binding 调 `orchestrator.tasks.injectById(taskId, text, attachmentIds)`。任务不存在 / 非 task loop / 无 Bot 上下文 → `NOT_FOUND`；终态 → `RUN_ALREADY_FINISHED`。
- `tasks.listByBot`（D116；**2027-01-02 修订**）：input `{ botId, limit? (默认 100，≤200), cursor?, scope? ('all' 缺省 \| 'active' \| 'done') }`，output `{ tasks: TaskView[], hasMore, nextCursor, doneCount? }`——`doneCount` 是该 Bot 已完成任务总数（轻量 COUNT，只在第一页 / 无游标时返回；团队端按成员可见会话重算）。domain 新增 `listTasksByBotRecent(botId, limit)`（`loop_type='task' and bot_id=?`，created_at desc）；`TaskHost.listByBotViews` 逐行 `view()`。

## 2 Bot 详情三栏（D116）

- tab 条在头部资料卡（头像 / 名称 / 简介，点按直编不变）之下，**横向居中**，每项带图标（任务 = ListTodo、组件 = Blocks、Git = GitBranch、配置 = Info，顺序固定为任务 / 组件 / Git〔动态〕/ 配置）；各 tab 共用下钻状态机：**配置** tab（原「详情」，内部 id 仍为 `detail` 以兼容已持久化记录）承载原 `PanelDetail`（配置条目 / 记忆 / Skills / Wiki / 授权 / 定时 / 监看的下钻行为不变，含 `EgressSummary`）；**组件** tab 无下钻（2026-11-06 精简，见 §3.2）；**任务** tab 无下钻（点击任务开主区详情页，右栏不动）。
- 深链兼容：`shell.rightPanelTabRequest`（'skills' / 'schedules'）与 `shell.botPanelAnchor`（设置卡锚点）一律归位**配置** tab 再下钻；换对话时按该对话上次停留的 tab 恢复（§2.3），没有记录时回默认第一个可用 tab（任务）。
- 任务列表行：状态徽标（复用 `task.state.*` 文案与配色）、标题（空标题回退任务 id）、创建时间、写 / 只读标记；进行中的行内联 `queueReason` / 等输入提示。`task.updated` 事件按 `botId` 过滤续期，tab 激活时重拉。
- 任务详情页的占位（D116 修订）：任务详情与委派详情视图同属**中间对话区视图**——只替换对话区（中间 pane），**右栏保持可见**；窄屏仍是全屏详情层（42 号「布局」同步修订）。

### 2.1 便签 tab（已移除，2026-12-31）

原第四个 tab「便签」（2026-11-12 加入，仅私聊提供）已整功能移除：右栏 tab、`NotesTab` / `NoteCard` / `note-append`、消息选中工具栏与右键菜单的「追加到便签」、「notes.list / create / update / delete」RPC与 core `ConversationNotesService`、i18n 键均已删除。数据层面保留 `conversation_notes` 表与迁移 0074（不新增删表迁移，既有数据不迁移不改写）；该 feature 从未有 LLM 工具或提示词入口。

### 2.2 Bot 文件夹 tab（已移除）

「文件夹」tab 已移除（见 [67](67-bot-home.md)）；以下保留为底层能力记录：

- **内容**：完整路径 + 复制；占用大小 / 文件数 / 最近修改（扫描截断时显示「约」）；顶层条目列表（名称、类型、大小、修改时间；符号链接不跟随）；空状态说明首次使用时创建。
- **操作**：打开目录（桌面主进程 `shell.openPath`；web / 移动端只显示路径）；刷新；清空（二次确认，有非终态 `cwd:'home'` 任务时禁用）。清空只删 home 内容，不影响 workdir、对话与记忆，写 `bot_home_cleared` 审计。
- **契约**：`bots.home.info` / `bots.home.clear`（schema 在 `packages/shared/src/rpc/methods.ts`）；团队版按 `bot-edit` 权限控制清空。
- **设置目录**：Bot 文件夹是 Bot 的工作数据不是设置，登记在 `EXCLUDED_SETTING_LOCATIONS`（`bot-panel-tab: files`）。
- **tab 记忆**：按对话记忆；`PanelTab` 曾增加 `'files'`，随后随 tab 移除从 `panel-tab-persist.ts` 删除。

### 2.3 tab 记忆（2026-11-12 修订）

右栏当前 tab 按**对话**记忆，每个对话记住自己上次打开的 tab：

- **持久化**：渲染层本机偏好，localStorage 单键 `kepcup.rightPanel.tabByConversation.v1`（对话 id → tab 的映射，最多 100 个对话，超出按最近访问淘汰；损坏 / 非法值丢弃）。不进 core 用户数据，与上次会话、侧栏宽度同层。
- **恢复时机**：应用重启、右栏收起后重新展开（组件重挂载）、切回该对话都恢复上次停留的 tab；没有记录时默认**第一个可用 tab（任务）**。
- **右栏开合状态**（2026-12-30 修订）：右栏展开 / 收起同样持久化到 localStorage 单键 `kepcup.rightPanel.collapsed.v1`（`'collapsed'` / `'expanded'`，缺失 / 无法识别 / 存储异常按默认收起）。前端 reload 或应用重启后由 `shell` 初始化读回，不再一律重置为收起；当前会话由 `chat.restoreLast` 还原，该对话的 tab 按上一节恢复，没有可恢复会话（空态）时回到默认收起。
- **有效性**：已移除的旧 tab（如 `notes` / `files`）持久化值读出为无效，恢复时退回**第一个可用 tab（任务）**。
- **覆盖**：深链（§2 上一节）显式归位配置 tab 并写入该对话的记录；用户点亮任一 tab 即写入当前对话。

### 2.4 Git tab（2026-12-15 修订；高保真 VS Code 源代码管理面板）

当对话绑定的工作目录是一个 git 仓库（含父仓库内的子目录，状态、历史与差异限定在该工作目录子树内）时，Bot 详情 tabs 中动态增加「Git」（位于「组件」与「配置」之间；不是仓库 / 无工作目录 / 探测失败时不显示，正在看的 Git tab 退回第一个可用 tab）。调研依据见 [docs/reports/2026-12-15-vscode-git-panel-research.md](../reports/2026-12-15-vscode-git-panel-research.md)。

**布局**：右栏内贴边渲染，上下两段可独立滚动的 VS Code 风格视图——**Changes 视图**（占上方剩余高度，提交区 + 资源分组，超出组列表内部滚动）与 **Graph 视图**（底部定高，默认占容器高度 46%，分隔线可拖拽调整高度并记住上次高度/折叠状态，提交列表内部滚动）。Graph 折叠时收缩为底部标题栏、把剩余空间全部留给 Changes，再次展开恢复上次高度；Changes 资源分组折叠只隐藏自身行内容，不改变 Graph 的高度、挂载状态与滚动/展开状态。Changes 资源分组头与 Graph 标题栏使用统一的折叠控件样式（20px 折叠槽、相同左缩进、箭头颜色与字重，仅 pointer 光标，无 hover 背景/文字变化）。

- **Changes 视图**：
  - 紧凑标题栏：`更改` + 当前分支/短 SHA 与更改摘要（悬停显示领先/落后）+ 提交（✓）、刷新、更多菜单（暂存全部 / 取消暂存全部 / 放弃全部）。
  - **Commit 输入框**：1~10 行自适应高度（超出内部滚动），placeholder 按 VS Code 规则生成 `提交信息 (⌘Enter 提交到 "branch")`（Windows/Linux 为 `Ctrl+Enter`；游离 HEAD 用 8 位短 SHA；无分支时去掉 on 部分），`⌘/Ctrl+Enter` 提交、`Esc` 清空（两者均做 IME 组字保护，组合输入中不触发）。草稿、提交中状态与刷新计数按 conversationId + workdirId 存在跨挂载共享的进程内存状态中：切换 tab / 重挂载恢复草稿，提交在切走后完成也会清空草稿并通知新实例刷新 status 与 Graph；4s status 轮询绝不覆盖草稿。
  - **Commit 按钮**：蓝色主按钮 + 下拉箭头（提交 / 提交全部更改）；空消息、无更改、存在未解决冲突或提交中时禁用。主按钮在有暂存更改时提交暂存区；无暂存但有未暂存/未跟踪更改时弹出「没有已暂存的更改，是否暂存全部更改并直接提交？」确认（对应 VS Code suggestSmartCommit），确认后 `stageAll`。提交成功清空输入、恢复焦点、刷新 status 并重载 Graph 第一页；失败保留输入并在按钮下方展示 git stderr 摘要。
  - **资源分组**：合并更改 / 已暂存的更改 / 更改（未跟踪并入更改，`U`）；空组默认隐藏，存在其他更改时保留「更改 0」。分组头显示折叠箭头、名称、右侧蓝色圆形计数，hover/focus 出现行内动作（已暂存：取消暂存全部；更改：放弃全部已跟踪更改 / 暂存全部）。文件行 22px 紧凑高度、无圆角/行间距，文件类型图标（README/Svelte/TS/JSON/图片等）、文件名 + 灰色目录尾部省略、右侧状态字母（M/A/D/R/C/T/U/!，语义 token 上色，删除加删除线）；hover/focus 出现动作（已暂存：取消暂存；更改：放弃已跟踪文件 / 暂存；未跟踪只可暂存）。取消暂存带走条目的 `originalPath`，staged rename/copy 会把新旧两侧一并从 index 还原。放弃更改必须模态确认，只还原 tracked 文件的工作区到 index 版本（保留 staged 更改），未跟踪文件不删除。
  - 干净仓库不渲染自创空态卡片：保留输入框 + 禁用的 Commit 按钮，下方直接显示 Graph。超过 `GIT_STATUS_MAX_FILES` 时截断提示。
  - **点击文件行**在主区打开全屏 diff 详情页（同任务详情页范式：宽屏右栏保持可见，窄屏/抽屉先收起覆盖层；返回 / Esc 回焦；按会话缓存，切回该会话恢复，返回或关闭会话才丢弃——见 [12](12-ui-layout.md)「会话内二级视图与状态缓存」），按 staged 取 index↔HEAD 或工作区↔index diff。
- **Graph 视图**：
  - 标题栏：折叠、分支过滤（自动 = HEAD + upstream；全部 = 显式 `--branches --remotes --tags`，不包含 stash/notes 引用）、定位当前提交、刷新、更多菜单（复制 HEAD 哈希 / 当前分支名）。仓库根 workdir 不加 pathspec（避免 history simplification 隐藏 merge/空提交或改写父关系）；子目录 workdir 才用 `-- .` 限定子树。
  - **提交图**：纯函数 `buildGitGraphRows` 移植 VS Code `scmHistory` 泳道模型（行高 22、泳道宽 11、5 色循环 palette `--git-graph-1..5`）；第一父继承泳道颜色，其余父/新分支 tip 分配新泳道；多 lane 汇聚到同一提交时曲线并入；HEAD 双环、merge 环形节点；refs 胶囊随节点泳道色着色（当前本地分支 Target 图标、本地分支 GitBranch、远程 Cloud、tag Tag，当前行加粗，>2 个折叠 +N）。
  - 提交行显示完整单行 subject（尾部省略）+ 右侧 refs 胶囊，hover 显示复制哈希按钮，title 含完整消息、作者、时间。单击提交行原地展开/折叠文件列表（懒加载 `git.commitFiles`，带状态字母），点击展开后的文件在主区打开该提交版本的 diff 详情页（`GitDiffView` 支持 `kind: 'commit'`，scope 显示 `提交 {shortHash}`）。列表每页 50 条，独立维护服务端 skip 并按 commit hash 去重续页（避免历史增长时重复 key），滚动到底或点击「加载更多」续页；到达 `GIT_LOG_MAX_SKIP` 或输出截断时显示提示并停止加载；空仓库/无提交显示空态文案。
- **只读降级**：团队会话（`teamConversation`）、`conversation.readOnly` 或非桌面端点（web/PWA，`ENDPOINT_KIND !== 'desktop'`）时隐藏提交输入框/按钮与全部写操作，在 Changes 顶部显示一行低调的只读提示（团队会话 / 非桌面端 / 只读会话）；Changes 文件浏览与 Graph 仍可用，且各来源经 `connections.get(source)` 访问对应连接。写操作 RPC 仅本机桌面可用：团队端 method-policy 显式 `denyWorkdirPick` 拒绝；remote hub 的 `LOCAL_ONLY_METHODS` 不暴露这些方法；core 在远程调用上下文（`currentRemoteSource()`）与 `conversation.readOnly` 下同样拒绝（最终防线，不依赖 UI 隐藏）；读 RPC 继续 `guarded('conversation')`。
- **刷新**：tab 挂载即读 status；每 4s 轮询（页面隐藏跳过）与窗口聚焦只刷新 status，与 in-flight 请求合并（慢仓库不堆积 git 进程），不重置输入草稿、分组折叠与 Graph 状态；Graph 只在挂载、过滤切换、手动刷新、提交成功与窗口刷新按钮时重拉第一页。仓库探测随 `workdir.updated` 事件与窗口聚焦重新判定；workdir 消失/非仓库时 bot tab 回退第一个可用 tab（任务）。
- **契约**：
  - 读：`git.status`、`git.diff`、`git.log`（`{conversationId, limit=50, skip=0, filter:'auto'|'all'}` → `{commits, hasMore, truncated, head, currentRef, upstream, detached}`，提交含 hash/shortHash/parents/authorName/authorEmail/authoredAt/subject/message/refs）、`git.commitFiles`（`{conversationId, commit, parent?}` → `{files, truncated}`）、`git.commitDiff`（`{conversationId, commit, parent?, path, originalPath?}` → `GitDiffResult`）。
  - 写（仅本地桌面）：`git.stage` / `git.discard`（`{conversationId, paths[]}`）、`git.unstage`（`{conversationId, files: [{path, originalPath?}][]}`）、`git.commit`（`{conversationId, message, stageAll}` → `{hash, subject}`）；core 按 workdir 串行化写操作并在持写租约期间执行（有 Bot/任务占用时返回 `LEASE_HELD`）；子目录 workdir 发现 index 中存在工作目录外 staged 路径时拒绝提交；路径校验复用 `normalizeRepoPath`；未跟踪文件不支持面板内放弃删除（不静默永久删除）。
  - 所有 git 命令直接 argv 调用系统 git、禁用 external diff / textconv（含未跟踪文件的 `--no-index` diff）、`-c core.fsmonitor=false` 禁用仓库 fsmonitor 钩子、清理环境 Git 变量（含 `GIT_CONFIG_*` / `GIT_EXTERNAL_DIFF` 等）、`GIT_TERMINAL_PROMPT=0`、`GIT_LITERAL_PATHSPECS=1`；读命令 `GIT_OPTIONAL_LOCKS=0`；写命令子进程独立进程组、超时/截断时杀进程树并立即结算，commit 消息走 stdin（不进 argv）。常量 `GIT_STATUS_MAX_FILES` / `GIT_DIFF_MAX_BYTES` / `GIT_LOG_DEFAULT_LIMIT` / `GIT_LOG_MAX_LIMIT` / `GIT_LOG_MAX_SKIP` / `GIT_COMMIT_FILES_MAX` / `GIT_MUTATION_MAX_PATHS` / `GIT_COMMIT_MESSAGE_MAX_CHARS` 在 `packages/shared/src/constants.ts`。
- **设置目录**：Git tab 是工作数据视图不是设置，登记在 `EXCLUDED_SETTING_LOCATIONS`（`bot-panel-tab: git`）。
- **tab 记忆**：`PanelTab` 增加 `'git'`，`panel-tab-persist.ts` 的合法值同步；仓库探测完成前保留恢复的 git 选择，探测为非仓库后回退第一个可用 tab（任务）。

### 2.5 配置 tab（2026-12-17 修订）

- **改名与位置**：原首位的「详情」tab 改名「配置」（英文 Configuration），tab 顺序调整为「任务 / 组件 / Git / 配置」（任务第一位、组件第二位，`PANEL_TAB_ORDER = ['tasks', 'widgets', 'git', 'detail']`；便签 tab 已于 2026-12-31 移除）；内部 id 保持 `detail`，已持久化的旧选择（包括 `detail`）继续正常恢复，设置目录排除表与深链锚点不断裂。
- **默认落点**：没有记录 / 记录失效 / Git 不可用都落到第一个可用 tab（「任务」），打开右栏不再默认停在配置页；`shell.openBotPanel` 的设置深链仍显式归位配置 tab 并下钻 / 滚到锚点。
- **高频三项**：配置首页只保留工作目录（本机 / 团队成员面行不变）、模型与智能体、插件三行，摘要 / 图标 / 下钻行为不变；`EgressSummary` 条件告警仍在配置首页顶部。
- **「详情」二级页面**：其余配置项（人设与语气、职责与边界、记忆、Skills、Wiki、InkCop〔启用时〕、定时任务、触发器、网页监看、网络访问、浏览器资料、有效授权、**分组负责人开关**、移除员工〔可移除时〕）按原分组收进配置首页的一条「详情」入口行（与设置条目同样式，右侧 chevron-right）；点击后整个容器切换为二级页面——顶部返回导航（返回按钮 + 标题「详情」）+ 下方全部剩余配置项（不再折叠），点返回回到配置首页（高频三项）。二级页面里每行仍下钻到原详情页并返回本页；行摘要依赖的 store 加载与页面切换共用同一实例，不丢摘要、不重复拉取。
- **安全与授权新增一行**（2026-12-28，2026-12-29 纠偏）：分组负责人开关在安全与授权分组内，只在桌面单用户可用（团队会话 / 所在左栏分组为「未指定」/ 管家 / 访谈中 / 非 active 禁用并提示；同组已有负责人时提示将替换），写 `sidebar.setBotLeader({botId, enabled})`；左栏分组归属由拖拽管理（`sidebar.assign`），不再有分类编辑行（`bots.kind.set` 已移除）。

## 3 组件直接运行（D117）

### 3.1 core：虚拟卡片登记表

- `runCard({botId, widgetId, conversationId?})`：组件必须存在且属于该 Bot；scope='bot' 时 `conversationId` 必传（anchor = 发卡落点），scope='conversation' 时用组件自己的会话；生效版本解析与 publish 同款（latest_version 列投影 + `microAppCardFields`）。登记表以合成 id 为键（同键幂等覆盖），返回 `{ messageId, card }`。
- `cardOf(messageId)`：先查登记表（命中返回轻量 `{ id, conversationId }` 形态的消息），未命中走原消息卡路径。core 重启即失效，渲染端每次点击现调 `runCard` 再展示，天然自愈。
- 审查门不变：带未审查查询模板的版本 `open` 照抛 `WIDGET_REVIEW_REQUIRED`，渲染端「查看源码」走 `source(虚拟 id)` 完成审查后重试。

### 3.2 渲染端：组件卡片

- 卡片：标题行（Blocks 图标 + 标题 + scope 徽标）+ **metadata 行**（`v{version}` · 版本数 · 体积 · 更新时间 · 查询模板数〔>0 时〕· 自检状态——2026-11-06 精简：原组件详情页的信息行移到卡片上）+ 底部说明 section（`description`，空则整段不渲染）+ 右上「…」下拉菜单。
- 点击卡片主体 → `widgets.runCard` → `widgetViewer.show(messageId, card, conversationId)`（既有全局组件覆盖层，按会话缓存：切回该会话恢复、显式关闭或会话消失才丢弃）。
- 「…」下拉只留**删除**（对话框确认后 `widgets.delete`；2026-11-06 精简：原「发到当前对话」「详情与管理」移除——组件详情页 `BotWidgetDetail` 仅比卡片多 metadata 与微应用管理段，随精简下线；发卡仍可由 Bot 经 `widget_publish` 工具发起，`widgets.publish` RPC 保留）。

## 4 实现位置

- 契约：`packages/shared/src/rpc/methods.ts`（tasksInject / tasksListByBot / widgetsRunCard 与 git.* schema 与登记）、`packages/shared/src/domain/git.ts`（Git 状态 / 提交图 / 写操作 schema）（`conversation-notes.ts` 已随便签 tab 移除）。
- core：`packages/core/src/dispatch/tasks.ts`（injectById / listByBotViews）、`packages/core/src/domain/runs.ts`（listTasksByBotRecent）、`packages/core/src/widgets/service.ts`（runCard + 虚拟登记表）、`packages/core/src/workdir/git-workspace.ts`（git status / diff / log / commitFiles / commitDiff 与本地 stage / unstage / discard / commit）、`packages/core/src/workdir/service.ts`（写操作按 workdir 串行队列）、`packages/core/migrations/main/0074_conversation_notes.sql`（表保留，功能已移除）、`packages/core/src/rpc/bindings.ts` 与 `packages/core/src/rpc/widgets-ui-bindings.ts`。
- 渲染层：`apps/desktop/src/renderer/src/lib/features/tasks/TaskRunView.svelte` + 新 `TaskInjectDock.svelte`、`lib/stores/tasks.svelte.ts`；`lib/features/right-panel/RightPanel.svelte`（tab 重构 / Git tab 探测）、`BotMenu.svelte`（移除组件组）、新 `BotWidgetsTab.svelte`、新 `BotTasksPanel.svelte`、新 `BotGitTab.svelte` / `GitGraphView.svelte` / `GitFileRow.svelte` / `GitFileIcon.svelte` / `git-tab.ts` / `git-graph.ts`（Git tab 高保真面板）、`panel-tab-persist.ts`（tab 按对话记忆，§2.3）、新 `lib/features/git/GitDiffView.svelte` / `GitDiffContent.svelte` 与 `lib/stores/git-diff.svelte.ts`（全屏 diff 详情，支持工作区与提交两种目标）。
- 文案：`lib/i18n/locales/zh-CN.ts` 与 `en-US.ts`（`task.run.inject*`、`rightPanel.tab*` 与任务列表键、`widgetsTab` 卡片键）。
