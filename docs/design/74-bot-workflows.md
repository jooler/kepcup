# 74 数字员工工作流（Bot Workflows）与右栏「产物」tab

> 状态：**P0（shared + core + 桌面端「产物」tab）、P1（后端 + 桌面端编辑 / 运行历史 / 版本回滚）、P2 后端（tags / `.kepworkflow` 导出导入 / D48 模板含工作流 / D88 移交适配器 / team-server 评估与新增方法 deny）与 P2 桌面端 UI（导出 / 导入入口、标签搜索筛选、模板预览工作流、移交卡片与退役提示工作流计数）已实现（2027-01-01，待审查提交）**；team-server 仍为本机 only（评估见 §3.5.6）。P1 后端已实现：① 步骤控制流 `when`（模板真值：空 / false / 0 为假）/ `on_error: stop|continue`（默认 stop）/ `retries`（0–3，只重跑失败步骤）；② `workflow_run` 的 `background: true` 与 `workflow_run` 后台作业（`jobs.enqueue({ type: 'workflow_run' })`，作业只建工作流任务，不重复副作用）且对话轮可直接用 `workflow_run`（强制后台）；③ 运行历史 `workflows.runs` 与 `workflows.list.lastRun`（从 `runs` 表 + workflow_start 标记步骤聚合，零迁移）；④ 版本快照（`bots/{botId}/home/workflows/.git`，es-git；`workflows.versions` / `workflows.versionGet` / `workflows.restoreVersion`）；⑤ schedule / trigger 联动（note 开头的 HTML 注释动作标记 + `schedule` / `trigger_create` 的 `workflow_id` / `workflow_inputs`，到点 / 触发走 `orchestrator.startWorkflowTask` 同一套任务系统，零迁移）。详见 §3.5.5。
>
> P0 已实现要点：`packages/shared/src/domain/workflows.ts`（常量 / schema / RPC、`loopType` 加 `workflow`）、`packages/core/src/workflows/`（`parse.ts` 解析校验模板、`service.ts` 文件存储与执行、`marker.ts` 任务标记）、`tools/workflow-tools.ts`、`rpc/workflows-bindings.ts`、`bot-home.ts` 清空保留 `workflows/`。与设计稿的已知差异：① P0 时 `workflows.list` 的 `lastRun` 留空——P1 已补齐；② script 步骤经 `gateway.exec` 以 `cd <工作流目录> &&` 前缀执行（命令串形式，不经 shell 拼接 `run` 之外的部分；`args` 逐项单引号转义）；③ 工作流任务的 `workflow` 子 run 在 RPC 时预建、run id 写进任务标记（执行体按 id 复用，不靠 `parent_run_id` 反查）；任务未执行即被停止时由 `onSettled` 兜底结算，手动重试/重启找不到活动子 run 才新建一条；④ 任务路径的 `workflow_run` 走嵌套同步执行，不进调度器名额。现状章节基于 v0.6.38 工作树实测（HEAD `7c577f4a`）。
>
>
> 用户原话（2027-01-01 16:17）：
> - 「在当前系统中，增加一个 给数字员工（Bot）使用的 工作流 功能，我的目的是，让 Bot 可以将有固定处理流程的事务，以工作流的形式固化下来，再次执行的时候，能够直接调用工作流处理」
> - 「注意要给 Bot 足够的权限和灵活度，甚至可以只是用 工作流 名义管理的自动化脚本，内容可以以简单的形式让 人类 可读」
> - 「可以调整一下应用右栏 - Bot 面板 - 组件 tab，可以将 组件 修改为 产物，内部包含 组件、工作流 子条目，点击后再进入该条目内容区，就像 配置 tab 一样，内部有多个条目，例如 详情，点击详情后，再详细详情的具体内容，未来可以继续将 bot 的产物继续按分类收敛到 产物 tab 中。」
>
> 关联文档：[32-bot-widgets.md](32-bot-widgets.md)（组件）、[55-bot-micro-app-runtime.md](55-bot-micro-app-runtime.md)（微应用）、[30-supervisor-and-tasks.md](30-supervisor-and-tasks.md)（任务与运行）、[02-execution.md](02-execution.md)（对话轮 / 任务两层）、[13-permissions.md](13-permissions.md)（权限与审批）、[56-task-steering-and-bot-detail-tabs.md](56-task-steering-and-bot-detail-tabs.md)（右栏 tab 顺序）、[67-bot-home.md](67-bot-home.md)（Bot 文件夹）、[61-plugin-runtime-platform.md](61-plugin-runtime-platform.md)（执行型插件，作为对比）、`docs/dev/04-agent-runtime.md`（工具目录、组件制作 loop）。

---

## 1. 目标与边界

### 1.1 目标

- Bot 把**有固定处理流程的事务**固化成**工作流**，下次只传参数就能直接跑；用户也能在右栏看到、手动运行。
- **人类可读**：工作流定义是声明式的简单文本文件（Markdown + YAML），Bot 和人都能直接读懂、改得动；脚本步骤就是工作流目录下的真实脚本文件。
- **足够权限与灵活度**：步骤可以直接跑脚本（自动化脚本为核心形态），也可以调 LLM、调用 Bot 工具。权限沿用现有沙箱 / 审批 / 黑名单体系，不另开一套。
- 右栏「组件」tab 改名为**「产物」**，内部把组件、工作流等 Bot 产出物按分类收敛（二级页面模式，同「配置」tab）。

### 1.2 非目标（本期不做）

- 不做图形化拖拽编排 / 节点画布；不做工作流市场、跨 Bot 共享（P2 再议）。
- 不做条件分支与循环 DSL（P0 线性步骤；P1 最多加一个轻量 `when`；复杂分支写进脚本）。
- 不把工作流做成插件（插件是「应用提供舞台、可分发、可签名」，工作流是 Bot 私有流程编排，离线于插件市场）。
- 不用工作流替代技能（Skills：知识 + 操作指引；工作流：可执行步骤）。
- 不做工作流的云同步 / team-server 投影（P0 仅本机；见 §2.6）。

---

## 2. 现状梳理（代码实测）

### 2.1 右栏 Bot 面板：tab 结构与二级页面模式

**Tab 枚举与顺序**（`apps/desktop/src/renderer/src/lib/features/right-panel/RightPanel.svelte:235-240`）：

```ts
const PANEL_TABS: Array<{ id: PanelTab; icon: typeof Info }> = [
  { id: 'tasks', icon: ListTodo },
  { id: 'widgets', icon: Blocks },
  { id: 'git', icon: GitBranch },
  { id: 'detail', icon: Info },
];
```

- 顺序与持久化在 `panel-tab-persist.ts:17`：`export const PANEL_TAB_ORDER = ['tasks', 'widgets', 'git', 'detail'] as const;`；按对话 id 存 localStorage（`PANEL_TAB_STORAGE_KEY = 'kepcup.rightPanel.tabByConversation.v1'`，最多 100 对话，`:37-60`）。`git` 只在工作目录是 git 仓库时动态加入（`RightPanel.svelte:263`）。
- tab 文案键 `RightPanel.svelte:252-257`：`detail → rightPanel.tabDetail`、`widgets → rightPanel.tabWidgets`、`tasks → rightPanel.tabTasks`、`git → rightPanel.tabGit`。中文值：`rightPanel.tabWidgets: '组件'`（`zh-CN.ts:962`）、`tabDetail: '配置'`（`:965`）；英文：`rightPanel.tabWidgets: 'Widgets'`、`tabDetail: 'Configuration'`（`en-US.ts:1017,1020`）。
- 当前「组件」tab 内容：`RightPanel.svelte:1107-1115` 渲染 `<BotWidgetsTab botId conversationId source readOnly />`（`BotWidgetsTab.svelte:1-263`）：
  - 数据：`callSource(source, 'widgets.list', { botId })`（`:108-115`）；
  - 点击卡片直接运行：`widgets.runCard` → `widgetViewer.show(messageId, card, anchor)`（`:121-146`）；`scope='bot'` 组件以当前对话为 anchor；
  - 右上「…」只有「删除」：`widgets.delete` + 确认弹框（`:148-171`，`:227-259`）；`readOnly`（团队来源）隐藏删除按钮。
  - 无新建、编辑、回滚、导入导出入口（前面「组件功能完整报告」已列过）。

**「配置」tab 的二级页面模式**（要复用的形态）：

- 状态：`RightPanel.svelte:222-232` 的 `PanelDetail` 联合类型 + `let detail = $state<PanelDetail | null>(null)`（`null` = 配置首页）；`openDetail()` / `backFromDetail()` 在 `:316-325`，`detailReturnToDetails` 记录来源（从「详情」二级页下钻的具体页返回时回到「详情」页，否则回配置首页）。
- 首页菜单：`BotMenu.svelte`，首页由 `bot-config-menu.ts:17-24` 的 `BOT_CONFIG_PRIMARY_ROWS`（`model` / `plugins`，工作目录行单独渲染）组成；其余低频项收进「详情」二级页面（`bot-config-menu.ts:55-100` 的 `BOT_CONFIG_DETAIL_GROUPS`，任务 / 知识 / 安全等分组）。
- 二级页面渲染：`BotMenu.svelte:396-403` `{#if view === 'details'}` 里用 `<DetailHeader title=... onBack={() => onBackHome?.()} />`（`DetailHeader.svelte`，68 行，返回箭头 + 标题）；具体子页在 `RightPanel.svelte:1182-1320` 按 `detail.kind` 切换（`profile` / `access` / `memory` / `skills` / `wiki` / `schedules` / `triggers` / `watches`），全部在同一个容器里整块替换，**不是折叠组件、不是路由**。

结论：「产物」tab 的二级结构完全可以照搬——tab 内一个 `view: 'home' | 'widgets' | 'workflows'` 状态 + `DetailHeader` 返回，不碰全局路由。

### 2.2 Bot 现有「组件」体系（widget / 微应用）

**存储表**（`packages/core/migrations/main/0028_widgets.sql`、`0029_widget_queries.sql`、`0032_widget_limits.sql`、`0068_micro_app_manifest.sql` 等）：

| 表 | 关键列 | 删除 / 作用域语义 |
|---|---|---|
| `widgets` | `id`（`wgt_…`）、`bot_id` FK→bots CASCADE、`conversation_id` FK→conversations CASCADE、`scope IN ('conversation','bot')`、`title`、`description`、`latest_version`、`created_at`、`updated_at`、`next_version`（0068） | `scope='conversation'` 的 `conversation_id` 非空，删对话级联删除；`scope='bot'` 行 `conversation_id` 为 NULL，跨对话存活；删 Bot 由 `WidgetService.deleteForBot` 显式清理（`service.ts:869-876`） |
| `widget_versions` | `widget_id`+`version` PK、`html`、`sha256`、`created_by_run`、`created_at`、`size_bytes`、`queries_sha256`、`queries_reviewed_at` | 版本只增不改（旧卡钉旧版）；每个组件保留最近 `BOT_WIDGET_VERSIONS_KEPT = 20` 版，超出的版本及查询模板被修剪（`service.ts:534-545`） |
| `widget_queries` | `widget_id`+`version`+`name` PK、`sql` | 版本钉住的命名只读查询模板（SQL 交付时人工预审） |
| `widget_docs` | `widget_id`+`key` PK、`value_json`、`updated_at` | 能力桥 KV（每组件 1 MiB / 1000 键，`widgets-ui.ts`） |
| `micro_app_*`（0069/0070/0071） | `micro_app_usage`、`micro_app_files`、`micro_app_collections`、`micro_app_context`、`micro_app_diagnostics`、`micro_app_audit` | 微应用（多文件 + 清单）的模型账本 / 文件 / 数据面 |

**限额常量**（`packages/shared/src/domain/widgets-ui.ts`）：每 Bot 最多 `BOT_WIDGET_PER_BOT_MAX = 100` 个组件、全部版本 HTML 共 64 MiB、单 HTML ≤ 2 MiB、每 run 发卡 ≤ 8 张、每组件版本数 20。

**RPC 与工具**：

- RPC（`packages/core/src/rpc/widgets-ui-bindings.ts:61-140`）：`widgets.ui.open/close/source/poster/storage/openLink/reply/query/resource`（运行时桥）、`widgets.list`、`widgets.delete`、`widgets.publish`、`widgets.runCard`。
- Bot 工具（`packages/core/src/tools/widget-tools.ts:17-19`）：只有 `widget_craft`（新建/修改的唯一入口，`buildWidgetTools` 在 `:57`）、`widget_publish`、`widget_read_state`；`widget_create/widget_update` 只给制作 loop 内部用。
- 工具注册：`orchestrator.ts:715-718` 的 `widgets?: WidgetToolFacade`；`tools/index.ts:2015-2016` 构造，`:2237` **只拼进任务面**（对话轮工具面 `:2127-2210` 不含组件工具）；后台拒绝清单 `BACKGROUND_DENIED_TURN_TOOLS`（`:526-527`）与 `BACKGROUND_DENIED_TASK_TOOLS`（`:537-538`）都含 `widget_publish` / `widget_craft`。
- 工具副作用分类（`packages/core/src/agent/effects/classify.ts:232-241`）：`widget_craft: 'local'`、`widget_publish: 'local'`、`widget_read_state: 'none'`。
- 数据边界（`packages/core/src/settings/context.ts`）：`widget_publish` 在 `TRUSTED_TOOLS`（`:108`，只回宿主回执）；`widget_craft` / `widget_read_state` 在 `UNTRUSTED_TOOLS`（`:185-186`）。
- `widget_craft` 的执行体是独立制作 loop（`WidgetCraftService`，`start.ts:2914` 装配）：阶段 run `loop_type='widget_authoring'`、`parent_run_id` = 发起的任务 run、不进调度器；草稿目录 `bots/{botId}/widget-drafts/{craftId}/`；阶段工具只有 read / ls / write / edit / `widget_check` / `widget_template` / `stage_done` / `submit_review`，**无 bash、无网络**；GATE 由宿主跑 `runWidgetCheck`（S0 静态 + S1 JS + S2 预览）；限额 `WIDGET_CRAFT_TIMEOUT_MS = 900_000`（15 分钟）、`WIDGET_CRAFTS_PER_RUN_MAX = 3`（`docs/dev/04-agent-runtime.md:714-720`）。

**组件在团队版（team-server）**：`apps/team-server/server/src/policy/method-policy.ts:275-291` —— `widgets.list` 守卫 `botVisibility` + 输出过滤 `widgetsList`（`resolvers.ts:1193-1221`，会话级校验会话可访问、Bot 级校验 Bot 可见）；`widgets.ui.storage/query/reply/openLink` 在服务端 `deny`（内存资源存储只在本机）；`widgets.delete` / `widgets.publish` 走 `denyBotEdit`；`widgets.runCard` 走 `guarded('runCard')`。前端 `readOnly` 只是隐藏 UI，真正拦截在服务端策略。

### 2.3 Bot 的工具面与扩展方式

**工具注册与门控**（`packages/core/src/tools/index.ts`）：

- `buildResponseTools({ identity, deps, background })` 按 `identity.loopType` 分两套：对话轮（`:2127-2210`，只读纪律，`send_message` / `skip_reply` / `start_task` / `search_messages` / `create_skill` / `schedule*` / `trigger*` / `present` / `delegate_to_bot` 等）与任务轮（`:2212-2270+`，含 `bash` 等完整 coding 工具、`widgetTools`、`computerTools`、`git_remote`、`request_unsandboxed` 等）。
- 宿主的 `toolPolicy`（62.11 C8）可在最终工具面再裁剪；`finalToolNames` 是后续提示词门控的事实来源（`orchestrator.ts:7375` 起，`availableToolNames` 传入系统提示词上下文 `:7652`）——**新增工具的系统提示词说明必须按 `availableToolNames` 门控**。
- 后台 run 的拒绝清单：`BACKGROUND_DENIED_TURN_TOOLS` / `BACKGROUND_DENIED_TASK_TOOLS`（`tools/index.ts:505-545`），`finalizeSurface` 在 `:2120-2125` 过滤。
- 新增一个工具要同步的位置（实测清单）：`tools/*.ts` 定义 + `tools/index.ts` 挂到对应工具面 → `agent/effects/classify.ts` 副作用词表（未登记一律按 `external`，单测断言无遗漏）→ `settings/context.ts` 的 `TRUSTED_TOOLS` / `UNTRUSTED_TOOLS` → 系统提示词相关段（`agent/context/system-prompt.ts`，如 `:813/:822` 的「本轮工具面没有…」列表、`:1243-1244` 的工具使用规则）→ `docs/dev/04-agent-runtime.md` 工具目录表 → 工具面契约测试。

**脚本执行（bash）**：

- 任务轮有完整 `bash`，走沙箱后端（srt 等，`packages/core/src/sandbox/`）；沙箱策略 `sandbox/policy.ts` 输入 `PolicyInput`（`:24-60`）包含 `workspacePath`（对话临时区）、`botHome`（`bots/{id}/home`，`trusted` 开时对所有 run 可写）、`workdir` / `workdirs`（绑定的用户事务目录，只有持有写租约时写）、`taskWorktree`（隔离树）、`grants`、敏感路径规则。遵循 D140-3「沙箱读宽写窄」。
- 命令执行的审批 / 拒绝在网关与 `ApprovalsService` 里统一判定（见 §2.4）。

**已有可参考的「Bot 资产」形态**：

- **技能（skills）**：`bots/{id}/skills/`（es-git 版本化，`infra/paths.ts:292-309`）+ `skill_library` / `bot_skills` 表（`migrations/main/0009_p08_skills.sql`）；`create_skill` 工具只登记 `skill_authoring` 后台作业（`skills/registry.ts:1154-1185`，`jobs.enqueue({ type: 'skill_authoring' … })`），由 `JobsRunner`（`dispatch/jobs-runner.ts`，500ms 轮询）取出，在 `skills/authoring.ts` 里跑 `loop_type='skill_authoring'` 的起草 loop 后自动启用/留草稿；`~/.agents|.claude|.codex/skills` 由 `skills/local.ts` 扫描导入只读副本。**文件 + 扫描 + 小表** 是已有先例。
- **插件**（`packages/core/src/plugins/*`、`plugins/*`）：可分发、清单 schema、运行时、签名；与 Bot 私有资产不同层。
- **定时与触发器**：`schedules` 表（`migrations/main/0011_p10_schedules.sql`，工具 `schedule` / `list_schedules` / `cancel_schedule` / `offer_schedule`，`tools/schedule-tools.ts:101,148,166,201`）、`triggers` 表（`0085_bot_triggers.sql`，工具 `trigger_create/list/cancel`，`tools/trigger-tools.ts:73,144,164`）、`host_boots`（触发器启动评估）、`watch_*`（网页监看）、`jobs` 队列（`jobs-runner.ts`，后台作业类型如 `skill_authoring` / `schedule_fire` / `trigger_fire` / `watch_alert` / `wiki_ingest` / `conversation_summary` / `conversation_compaction` 等）。
- **记忆 / 承诺**：`remember` / `list_commitments`，与流程无关，只是提供「长期事实」的对照。
- **Bot Home（D154）**：`bots/{id}/home/`（`infra/paths.ts:236` `botHomePath`），跨对话持久、Bot 自主管理；任务默认 cwd（绑定 workdir 时用户任务默认 workdir、home 仍可读写）；`Bot 详情 → 文件夹` tab 有占用 / 打开 / 清空；D88 移交与 D48 模板**不包含** home；不是记忆 / 知识 / 凭据库。三层目录：Bot Home / conversation workspace（`infra/paths.ts:222` `workspacePathFor`）/ workdir。

### 2.4 权限与审批（工作流的脚本与工具步骤都落在这里）

- 审批统一入口 `ApprovalsService`（`packages/core/src/permissions/approvals.ts`）：`approvalKindSchema` 共 20+ 种 kind（`packages/shared/src/domain/types.ts:3134-3193`：`access` / `unsandboxed` / `command` / `git_remote` / `environment` / `skill_import` / `skill_preset` / `profile_change` / `mcp_tool` / `butler_proposal` / `agent_tool` / `egress` / `mail_send` / `bot_handover` / `computer_control` / `worktree_apply` / `ssh_exec` / `ssh_sftp` / `group_leader_action` …）。
- **三档权限级别**：`manual` / `auto` / `bypass`（完全控制）。
  - `NEVER_AUTO_DECIDED`（`approvals.ts:255-283`）：`auto` 档下这些类别仍建卡等用户（`mail_send` / `bot_handover` / `profile_change` / `computer_control` / `worktree_apply` / `ssh_exec` / `ssh_sftp` / `group_leader_action` / `butler_proposal`）。
  - **完全控制 `bypass` = 黑名单模式**（2026-12-31 改造，提交 `bdff072c`）：`approvals.ts:443-493` 在 `bypass` 下先 `#bypassDecide`（`:743-764`）→ `#bypassBlacklistVerdict`（`:1056+`）；命中黑名单**直接拒绝**，错误文案就是拒绝原因（进工具结果），记 `approval_auto` 审计（`via: 'bypass'`）；不在黑名单**直接自动批准，不建任何要人点的卡**。唯一保留人工卡的是 `origin: 'app_ui'` 的 MCP 写操作（`bypassKeepsHumanCard`，`:302-307`）。
  - 黑名单清单 `permissions/blacklist.ts:41-105` 的 `BLACKLIST_RULES`：`command-guard/catastrophic`（`command-guard.ts` 硬灾难性命令：删根 / 家目录 / 系统树 / 原盘 / fork 炸弹等）、`command-guard/critical-data`（破坏 `~/.kepcup` 数据库 / 配置 / 日志 / 备份）、`ssh-fence/direct-ssh`、`ssh-fence/ssh-dir`、`ssh-fence/git-transport`、`data-dir/git-remote`、`data-dir/agent-tool`；入口 `blacklistCommandVerdict`（`:107`）/ `blacklistSshFenceVerdict`（`:126`）。
  - 未配置权限级别或低档位时：`approvals.request(...)` 建卡（`approval` 持久行 + 事件），工具以异步等待结果。
- **任务 / 后台 / 子 run**：审批按 `run` 绑定（`tool-call-scope.ts`、`approval-audience.ts`）；后台 run 的工具面在注册阶段已裁掉会出卡的工具（`BACKGROUND_DENIED_*`）；嵌套 run（如 `widget_authoring`、subagent）继承父 run 的会话 / 授权上下文。
- **污点（taint）**：读外部数据后外发需 `egress` 授权（D73 P2 / D140-3 断网），与工作流脚本步骤相关（脚本里的联网由沙箱网络策略 + `request_network` 承担）。

### 2.5 现有「固化成资产后复用」先例对比

| 形态 | 载体 | 谁创建 | 谁消费 | 版本 / 复用 | 可直接执行代码？ |
|---|---|---|---|---|---|
| 组件（widget） | SQLite `widgets` / `widget_versions` | Bot（`widget_craft` → 制作 loop） | 用户在对话卡片 / 右栏运行 | 版本只增、钉版本、保留 20 版 | 只在 iframe 沙箱里（HTML/JS），无 Node/FS |
| 微应用 | SQLite `micro_app_*` + 清单 | 同上（`micro_app: true`） | 同上，多文件 + 模型/语音 | 同组件 | 受限 SDK 桥 |
| 技能（skill） | 文件 `bots/{id}/skills/`（git）+ DB `bot_skills` | `create_skill` → 后台起草 loop | 进入 `<skills>` 提示词，模型按需读 | git 版本、可回滚 | 只有文档与脚本说明，不自动执行 |
| 插件 | 独立包（`.kepcup`）、市场 | 开发者 / 投稿 | 安装后注册工具 / 能力 | 签名、版本、清单 | runtime 执行型有 esbuild 打包与沙箱约束 |
| 定时任务 | DB `schedules` / `triggers` | Bot / 用户 | 到点宿主唤醒 | 无版本 | 否（只带一段 note） |
| **工作流（本设计）** | **文件（`bots/{id}/home/workflows/{slug}/`）+ 轻索引** | **Bot（工具）/ 用户直接编辑文件** | **Bot 工具调用 / 右栏运行** | **P0 按内容 hash；P1 版本** | **是：脚本步骤走沙箱命令；llm / tool 步骤** |

结论：**工作流最接近「文件形态的资产 + 可执行的流程声明」**——存储上沿用「文件在 Bot 目录里」的 skills / home 先例，执行上复用任务 run + 工具网关 + 审批，界面入口挂在右栏产物 tab。

### 2.6 版本 / 同步 / 删除语义与迁移现状

- **SQLite（core）**：最新 main 迁移 `0104_sidebar_hidden_entries`（`migrations-src/core/main/0104_sidebar_hidden_entries.ts`，`versions: { sqlite: 104, postgres: 16 }`）；下一个 **main 0105 / postgres 17**。runs 最新 `0019_background`；memory 最新 `0006`。
- **team-server（嵌套独立仓）**：`apps/team-server/server/migrations/team` 最新 `0017_bot_groups.sql`（`migrations-src/team/team/` 里有 0016 / 0017 的 spec），下一个 team 迁移 **0018**；`apps/team-server/postgres-adapter/migrations/main` 最新 `0016_sidebar_hidden_entries.sql`。
- **团队投影**：成员视角的能力按 `method-policy.ts` 逐方法允许 / 拒绝（`widgets.*` 见 §2.2；`skills.*` `:569-577`；`schedules.*` `:595-598`；`triggers.*` `:624-628`），给成员投影设置时剥掉本机专属字段（如 `browserProfiles`、百炼 `workspaceId/region`）。**Bot Home 不参与团队同步**（D154）。
- **级联删除**：删对话 → `widgets.conversation_id` FK 级联（只清 `scope='conversation'`）；删 Bot → `lifecycle.deleteBot` 显式调 `deleteForBot`；D88 移交只搬 `scope='bot'` 组件（`WidgetService.handoverCandidates` 约 `service.ts:1139-1151`，`handover/adapters/widget.ts`）。

---

## 3. 设计方案

### 3.1 A. 工作流模型（人类可读、声明式）

#### 3.1.1 文件形态（推荐）

一个工作流 = **Bot 目录下的一个文件夹**：

```
bots/{botId}/home/workflows/
  weekly-report/                 ← slug（= 工作流 id，目录名）
    workflow.md                  ← 定义：YAML frontmatter（机器字段 + steps）+ Markdown 正文（给人/Bot 读的说明）
    scripts/
      collect.mjs                ← 步骤脚本（真实文件，可被 bash / 编辑器直接改）
      notify.sh
```

- **为什么放 `home/workflows/`**（`bots/{botId}/home/workflows/{slug}/`）：
  - 在 bot home 内，天然获得沙箱读写范围（`sandbox/policy.ts` 的 `botHome`，默认 `botHomeTrusted` 开启时对所有 run 可读写）和「Bot 自主管理的私有目录」语义（D154），Bot 可以直接 `write` / `edit` / `bash` 改脚本，不需要为工作流新增沙箱挂载点；
  - 文件对用户可读可改（Finder / 编辑器打开 home 即可见）；
  - 需要给 Bot 详情「文件夹」tab 的**清空**加一条排除规则：清空 home 时**保留 `workflows/`**（或清空确认文案里提示会一并删除工作流），这是 D154 的一个小修订。
- 不选 `bots/{id}/workflows/`（home 外）：那需要新加沙箱路径与写租约规则，且 D154 已定义 home 为 Bot 私有自治目录；也不选「纯 SQLite 表存定义」：人和 Bot 都无法直接读写文件、与「可读的自动化脚本」诉求相反（对比见 §3.2）。
- 文件大小 / 数量护栏：单 `workflow.md` ≤ 64 KiB；`scripts/` ≤ 50 文件、每文件 ≤ 2 MiB；每 Bot 工作流 ≤ 50 个；slug 规则 `^[a-z0-9][a-z0-9-]{0,63}$`（与技能名 / 插件 id 风格一致）。

#### 3.1.2 `workflow.md` schema

YAML frontmatter（用已存在的 `yaml@2.9.1`，`packages/shared/package.json:37` 已有）解析，字段全部可选有默认；不认识的字段**报错**（防拼写错误静默失效）：

```yaml
---
id: weekly-report            # 省略时取目录名；宿主校验 id === slug
name: 周报汇总                # 展示名（≤60 字）
description: 汇总本周各项目进展，生成周报草稿并发送  # ≤300 字
version: 1                   # 宿主按内容 sha256 派生，不要求作者填（展示用）
inputs:                      # 参数声明（全部 string / number / boolean，P0 不做对象）
  - name: week
    description: 统计周期（YYYY-Www，缺省本周）
    required: false
    default: ""
  - name: out_dir
    description: 产出目录
    required: true
timeout_ms: 600000           # 整个工作流时限：默认 10 分钟，上限 14400000（240 分钟）
steps:                       # P0：顺序线性，最多 20 步
  - id: collect
    name: 收集本周提交
    type: script
    run: node scripts/collect.mjs    # 固定字面量命令/脚本，不参与模板替换
    args: ["{{inputs.week}}", "--out", "{{vars.tmp}}/commits.json"]
    cwd: workflow            # workflow（默认，工作流目录） | run（运行根 cwd）
    timeout_ms: 120000
  - id: draft
    name: 生成周报草稿
    type: llm
    prompt: |
      根据以下提交记录写一份简明周报（Markdown）：
      {{steps.collect.output}}
    max_chars: 8000
  - id: save
    name: 写入草稿文件
    type: tool
    tool: write
    args:
      path: "{{inputs.out_dir}}/周报-{{inputs.week}}.md"
      content: "{{steps.draft.output}}"
  - id: report
    name: 告知用户
    type: tool
    tool: present
    args:
      kind: report
      title: 周报草稿
      data: { summary: "{{steps.draft.output}}", sections: [] }
---

（以下是自由 Markdown 正文：写这个流程做什么、什么时候该调用、注意事项。
运行时**不参与执行**，只作为 `workflow_get` / 右栏详情给人看；`workflow_get` 返回时带边界标记。）
```

**字段与步骤类型（P0）**：

| 步骤 `type` | 字段 | 语义 | 权限路径 |
|---|---|---|---|
| `script` | `run`（必填字面量）、`args?`（模板数组）、`cwd?`（`workflow` 默认 / `run`）、`timeout_ms?` | 宿主把 `run` 与渲染后的 `args` 拼成一条**命令字符串**交 `gateway.exec`（与 `bash` 同一路径；`run` 字符串本身可含 `node scripts/x.mjs` 这种固定形式，每个 `args` 值经 shell 单引号转义后追加，`cwd: workflow` 时前置 `cd <工作流目录> && `），stdout / stderr 作为输出 | 走与 `bash` 相同的命令检查与审批（`command` kind / 黑名单 / SSH 围栏） |
| `llm` | `prompt`（模板）、`max_chars?`（默认 8000）；P0 只用 Bot 主模型，不接收 `model` 字段（写了按未知字段报错） | 调 `llm-router`（新增 `LlmPurpose='workflow'`，路由同 `background_main` 或 Bot 主模型），用量记 `usage_ledger`（`loop_type='workflow'`） | 无工具、无网络副作用 |
| `tool` | `tool`（白名单工具名）、`args`（模板对象） | 经工具网关调用一个 Bot 工具（与模型调用完全同路径：审批 / 效果分类 / 污点 / 台账） | 同原工具 |

- **模板**：`{{inputs.<name>}}`、`{{steps.<id>.output}}`、`{{steps.<id>.status}}`、`{{vars.tmp}}`（每次运行一个临时目录，位于 `bots/{botId}/home/workflows/.runs/{runId}/`，运行结束清理 / 24h GC）。替换只发生在**参数值**里；脚本的 `run` 字段与工具名不可模板化。
- **控制流（P1 已实现）**：步骤级可选 `when: "{{steps.x.status}}"`（模板渲染后真值判断：空 / `false` / `0` 视为假，跳过该步并记 `skipped`）、`on_error: stop | continue`（默认 `stop`，`continue` 记录失败步骤并继续，最终结果标注失败步骤）、`retries`（0–3，默认 0；只重跑失败步骤）。循环一律交给脚本内部实现。存量 P0 定义完全兼容。
- **输出**：整次运行结果 = 最后一个成功步骤的 `output`（并可汇总 `steps`）；`workflow_run` 回给模型 ≤ 4000 字（超出截断并标注），完整输出落 run steps / 任务结果。
- **`tool` 步骤白名单（P0）**：`read` / `ls` / `find` / `grep` / `write` / `edit` / `bash` / `git_remote`（git 远程操作的工具通道，审批照常） / `list_tasks`（只读，用于「等其它 Bot 空闲」之类的判断） / `web_search` / `web_fetch` / `present` / `send_message` / `remember` / `recall_memory` / `wiki_search` / `wiki_read`；**排除**：`workflow_run`（防递归）、`ask_user`（交互卡，阻塞工作流）、`start_task` / `delegate_to_bot` / `relay_to_bot` / `message_bot`（派生任务与跨 Bot 协作留给调用方任务）、`widget_craft`（制作 loop 太重，需要时 P1 再开）。白名单外工具在保存期即报错。

**校验（`workflow_save` 与读取时都做）**：YAML 语法、未知字段、字段类型、`id` 与目录名一致、`steps` 非空 ≤ 20、`step.id` 唯一、`type` 合法、`tool` 在白名单、`script` 的路径必须是相对工作流目录且不越界（拒绝 `..` / 绝对路径 / 符号链接逃逸）、模板引用的 `inputs` / `steps` 存在且只能引用**前面**的步骤、`timeout_ms` 不越界。校验失败保留旧文件不动，错误返回给 Bot（可读的行号 + 原因）。

#### 3.1.3 两个真实例子

**例 1：周报汇总**——见上面 §3.1.2 的完整示例。

**例 2：收到告警 → 排查 → 写报告**（事件流式流程，由用户或其它工作流/定时任务触发）：

```yaml
---
id: alert-triage
name: 告警排查
description: 收到告警描述后，收集上下文、给出排查步骤与结论，写出报告
inputs:
  - name: alert
    description: 告警原文（服务名、指标、时间）
    required: true
  - name: host
    description: 相关主机名（可选）
    required: false
    default: ""
timeout_ms: 900000
steps:
  - id: logs
    name: 收集近 1h 相关日志
    type: script
    run: sh scripts/collect-logs.sh
    args: ["{{inputs.host}}"]
    timeout_ms: 120000
  - id: analyze
    name: 分析告警
    type: llm
    prompt: |
      你是运维助手。告警原文：
      {{inputs.alert}}
      近 1 小时日志摘录（可能不完整）：
      {{steps.logs.output}}
      请给出：可能原因（按可能性排序）、建议的验证命令、立即缓解措施。
      不要编造：日志里没有的证据明确写「未知」。
  - id: followup
    name: 查历史相似告警
    type: tool
    tool: grep
    args:
      pattern: "{{inputs.alert}}"
      path: "."
  - id: report
    name: 写排查报告
    type: tool
    tool: write
    args:
      path: "reports/alert-{{inputs.host}}-{{vars.tmp}}.md"
      content: "{{steps.analyze.output}}\n\n---\n历史相似：\n{{steps.followup.output}}"
---

**何时用**：用户贴来一条告警，或定时监看发现异常时。
**前置**：`host` 为空时脚本会返回已配置的主机清单，不会自己猜。
```

### 3.2 B. 存储与归属（对比与推荐）

| 维度 | 方案 A：**home 下文件为事实来源**（推荐） | 方案 B：SQLite 表（对齐 widgets） | 方案 C：skills 式 `bots/{id}/workflows/`（es-git 版本化） |
|---|---|---|---|
| 人类可读 / 直接改 | ✅ 普通文件，可直接打开编辑 | ❌ 要工具或 UI | ✅ |
| Bot 用现成工具写 | ✅ `write`/`edit`/`bash` 直接改（在 home 沙箱内） | ⚠️ 只能新增专用工具 | ⚠️ 目录在 home 外，需要新增沙箱挂载 |
| 脚本与定义同目录 | ✅ `scripts/` 就在旁边 | ⚠️ 脚本仍需落盘到某处 | ✅ |
| 事务 / 索引 | 扫描目录 + 目录大小上限（小，数量 ≤ 50） | ✅ 现成 | 扫描 + git |
| 版本与回滚 | P0 内容 sha256（显示用）；P1 可加快照 / git | ✅ widget 式版本表 | ✅ 现成 es-git |
| 团队版投影 | 本机 only（与 home 一致）；team 端 P1 可另议 | 可被 core 直接投影（但 server 端要 deny 写） | 同 A |
| 迁移成本 | 0 迁移（P0） | 需 main 0105（PG 17）建表 | 0 迁移 + git 初始化 |
| 清空 home 风险 | 需排除 `workflows/`（小改动） | 无 | 无 |

**推荐 A（文件为准）**，P1 可选给 `workflows/` 加 es-git（复用 skills 的做法）。P0 **不建新表、不新增迁移**：列表 / 详情靠扫描 `bots/{botId}/home/workflows/*/workflow.md`（读取 + 缓存 mtime/hash）；运行记录复用 `runs` / `run_steps` / `tasks`，用量复用 `usage_ledger`。若 P1 要按工作流聚合统计（次数 / 最近运行），再加 SQLite `workflow_stats` 表（届时 main 0105 / PG 17），或从 runs 表按 `workflow_id` 查询（runs 已有 `loop_type` / summary 字段，可先写进 run summary）。

**归属与作用域**：工作流属于 Bot（`bot_id`），**不分 conversation —— 没有「会话级工作流」**（与组件不同）；它是 Bot 的跨对话资产。D88 移交 / D48 模板导出 P0 不包含（home 不在范围内），P1 可加（照 handover_copy job 先例）。

**删除语义**：删工作流 = 删目录（右栏确认 / `workflow_delete`）；删 Bot = 整个 home 随 Bot 删除（沿用现有）；删对话不影响工作流。

### 3.3 C. 执行模型

#### 3.3.1 工具（Bot 侧，任务面为主）

| 工具 | 参数 | 返回 | 作用面 | 副作用分类 |
|---|---|---|---|---|
| `workflow_list` | `{}` | 本 Bot 工作流摘要列表（id、name、description、inputs 名、步骤数、是否有效 + 错误） | 对话轮 + 任务轮（只读） | `none` |
| `workflow_get` | `{ workflow_id }` | `workflow.md` 原文（≤ 截断）+ 解析后的步骤摘要；原文按**不可信**包裹（来自文件 / Bot 自己写的脚本） | 对话轮 + 任务轮 | `none` |
| `workflow_save` | `{ workflow_id, content }`（完整 `workflow.md` 文本） | 校验结果 / 错误详情 | 任务轮 | `local` |
| `workflow_delete` | `{ workflow_id }` | 成功 / 不存在 | 任务轮 | `local` |
| `workflow_run` | `{ workflow_id, inputs?, background? }` | 运行回执（成功：输出摘要 + runId；失败：失败步骤与原因） | 任务轮；对话轮（P1：仅后台，默认 `background: true`，显式 false 报错） | `local`（步骤各自记账） |

- 注册位置：`packages/core/src/tools/workflow-tools.ts`，在 `tools/index.ts` 挂载：任务面拼入五个工具；对话轮加 `workflow_list` / `workflow_get`（只读）与 **`workflow_run`（P1：只能后台，默认 `background: true`，显式 false 报错）**；全部进 `settings/context.ts` 的 `UNTRUSTED_TOOLS`（`workflow_save` 除外，在 `TRUSTED_TOOLS`）；`effects/classify.ts` 登记五者；**后台事务拒绝清单仍裁掉 `workflow_save` / `workflow_delete` / `workflow_run`**（后台轮不能让后台任务再派生任务）。系统提示词 `<workflow_rules>` 按 `availableToolNames` 门控（含 P1 字段与后台语义；`:813/:822` 兜底列表仍列这三者——后台事务工具面没有它们）。
- **调用方权限**：`workflow_list` / `workflow_get` / `workflow_run` 只对「本 Bot 的工作流」生效（工具面天然绑定 `identity.botId`）；不能读别的 Bot 的目录。

#### 3.3.2 运行宿主：`WorkflowService` + `loop_type='workflow'` 的运行

- 新增 `WorkflowService`（`packages/core/src/workflows/service.ts`）：扫描 / 解析 / 校验 / 保存 / 删除 / 运行编排。运行编排是一个宿主状态机（**不是** LLM 循环）：逐步骤执行，步骤间不通模型规划。
- 每次运行创建一条 **run**：`loop_type='workflow'`（`packages/core/src/agent/types.ts` 的 loop 类型联合需加 `workflow`；`llm-router.ts` 加 `workflow` 用途映射到 Bot 主模型 / `background_main`），`parent_run_id` = 调用它的任务 run（工具触发时）；`runs` 也在 `usage_ledger` 记 `loop_type='workflow'`，因此「用量」页可按工作流看消耗。
- **三条触发路径**：
  1. **Bot 工具 `workflow_run`**（任务内）：同步执行——当前任务 run 等它结束拿结果（嵌套 run，与 `widget_authoring` 阶段 run 同构：不进调度器名额、取消父 run 级联取消）。继承调用任务的 cwd / 写租约 / grants / 会话。`background: true`（P1）改为 `jobs.enqueue({ type: 'workflow_run' })` 后台作业。
  2. **右栏「运行」**（RPC `workflows.run { botId, workflowId, conversationId, inputs }`）：走任务体系建一条**任务**（`TaskHost`，标题 = 工作流名，source = 右栏），run `loop_type='workflow'`，出现在任务 tab 与左栏任务徽标；这样天然获得任务卡、取消、并发上限、事件推送；`conversationId` 决定 cwd（绑定 workdir 则 workdir，否则 home）与结果落点。**任务循环不调模型**：宿主注册了「直接执行工作流」的 run 类型，orchestrator 只装配 cwd / 权限 / 事件与步骤执行器。
  3. **对话轮后台 `workflow_run`**（P1）：对话轮强制 `background: true` → 入队 `workflow_run` 后台作业 → 经路径 2 的 `startWorkflowTask` 建同一套工作流任务（结果按任务结果回到对话）。
- **步骤执行**：
  - `script`：宿主经 `gateway.exec` 在 `cwd` 下执行（默认工作流目录，`cwd: run` 则 run 根目录），超时杀进程；stdout/stderr 落 run steps（脱敏后，`SecretsService.redact`）；退出码非 0 = 失败。脚本输出还会转成工作流 progress（= 任务活动事件，节流到最多每 30 秒一条），让长轮询 / 长构建步骤不会撞上任务的空转守卫（默认 20 分钟无活动即判 failed）；没有任何输出的进程仍会被空转守卫兜底结束。
  - `llm`：调用 `LlmRouter` 解析的模型（同一 run 的模型路由），单次调用（无工具），输出落 run steps；`usage_ledger` 记 `loop_type='workflow'`。
  - `tool`：通过 `ToolGateway` 按名字调用（与模型工具调用同一实现：审批、效果台账、污点、参数校验、白名单）；返回文本作为步骤输出。审批卡与普通工具审批一致，绑定到本 run / 会话。
- **并发 / 超时 / 失败**：
  - `workflow_run` 嵌套在任务里：跟随任务的调度名额；右栏运行：占全局任务并发（`general.task-concurrency`，见 `8cf624db`）。
  - 工作流级 `timeout_ms`（默认 10 分钟，上限 240 分钟）与步骤级超时（上限同为 240 分钟）；超时 = 当前步骤中止 + run 置 `failed`（错误说明指出超时的步骤）。工作流任务本身仍受任务墙钟上限约束（`taskLoop.maxWallMinutes`，默认 240 分钟）；需要更久时同时调高该设置。
  - 失败默认停（fail-fast）：报错带步骤 id + 脱敏后的错误输出开头 2000 字；已完成步骤的输出保留在 run steps。P1 已加 `on_error: continue` 与 `retries` 重试次数；`when` 为假的步骤记 `skipped`（不执行、输出为空）。
  - 取消：`runs.cancel` / `tasks.cancel` 级联 → 中止当前命令 / 忽略后续步骤。
- **结果去向**：任务结束写结果摘要（最后一个步骤输出 ≤ 4000 字，超出截断）；任务卡「完成 / 失败」；`workflow_run` 同步路径直接把摘要回给模型。不新增消息类型。

### 3.4 D. 权限与灵活度（足够权限，但不成为审批后门）

- **权限模型一句话**：工作流本身**不拥有任何权限**；它只是「步骤清单」。每个步骤执行时按当前 run 的上下文、走与原工具**完全相同**的权限路径：
  - 脚本步骤 = 一次命令执行：`manual` / `auto` 档下按 `command` 审批（弹卡 / 自动），`bypass`（完全控制）档下走**黑名单**——非黑名单直接放行，命中黑名单（硬灾难性命令、关键应用数据破坏、SSH 围栏、数据目录底线）直接拒绝并把原因写进步骤输出与工具结果（`blacklist.ts` 已有 7 条规则）；不新增审批 kind。
  - `tool` 步骤 = 原工具的审批 / 效果分类 / 用户可见性（`app_ui` 例外等照旧）。
  - 沙箱：脚本在沙箱内执行，读写范围 = 该 run 的 workspace / home / 已绑定且持租约的 workdir（`sandbox/policy.ts` 的 `PolicyInput`）；**无法访问 workdir 之外的路径**，读 `~/.ssh` / `~/.kepcup` 等敏感路径按现有 `sensitive-paths.ts` 拒绝。
- **灵活度体现**：
  - 脚本步骤可以跑任意命令 / 脚本（shell、node、python、curl 等），只要通过沙箱与审批；`bypass` 档下除黑名单外全部自动放行——就能满足「以工作流名义管理的自动化脚本」。
  - `workflow_save` 由 Bot 自己写定义（任务里自主固化流程），用户也可在 Finder 直接改 `workflow.md` / 脚本（下次运行自动重新解析校验）。
  - 模板变量 `{{...}}` 只进 `args` 的值，不进 `run` 的命令文本（**结构上避免**把 LLM / 脚本输出拼成 shell 命令）；工具参数走 gateway 的原生校验。如确需 shell 拼接，写进脚本文件自行处理（脚本作者负责转义）。
  - 步骤输出的模型可见部分外包 `<untrusted>` 边界（复用 `data-boundary.ts` 的 `neutralizeUntrusted` / `untrustedBlock`）；LLM 步骤的 prompt 里来自脚本的文本同样包裹。
- **安全边界（写作硬约束）**：
  1. 工作流不是提权通道：不能声明 `permissions` / `bypass` 之类字段去改变权限；定义里没有任何权限字段。
  2. 工作流不能绕过审批：script / tool 步骤都必须经过同一 gateway；`approvals.request` 的身份、会话、run 绑定语义不变。
  3. 不能越出工作流目录去执行：`run` 不允许引用工作流目录外的脚本路径（校验解析后的 realpath 必须在工作流目录内，除非 `cwd: run` 下显式命令，按命令自身路径与沙箱判定）；不跟随符号链接。
  4. 不允许递归：`workflow_run` 不在 `tool` 步骤白名单、不能在步骤里触发自身；单次运行嵌套深度 = 0。
  5. 输出是数据不是指令：`workflow_get` / `workflow_run` 的输出都标 untrusted。

### 3.5 E. 右栏「产物」tab

#### 3.5.1 Tab 更名与标识

- 文案：`rightPanel.tabWidgets: '组件'` → 新 key `rightPanel.tabArtifacts: '产物'`（英文 `Artifacts`），位置与 `tabTasks` / `tabGit` / `tabDetail` 同级；`RightPanel.svelte:252-257` 的 `TAB_LABEL_KEYS` 同步改引用。
- **tab id**：从 `'widgets'` 改为 `'artifacts'`；`panel-tab-persist.ts` 的 `PANEL_TAB_ORDER` 改为 `['tasks', 'artifacts', 'git', 'detail']`，并在 `readTabs()` 做旧值归一：存储里读到 `'widgets'` 当作 `'artifacts'`（保持已有用户的「记住上次 tab」不丢）；`isPanelTab` 同步。测试：旧 localStorage 记录 `'widgets'` → 恢复到 `artifacts`。
- 图标：`Blocks` 换 `Package`（或 `Layers`，与「产物」语义匹配）；模块顶部 import 一并改。

#### 3.5.2 二级结构（照搬「配置」tab 的二级页面模式）

```
右栏 Bot 面板
└─ 任务     （不变）
└─ 产物     ← 原「组件」
   ├─ 产物首页（默认）：
   │   [🧩 组件        3 个 >]
   │   [⚙ 工作流      2 个 >]
   │   （未来：模板 / 脚本 / 技能 等新分类继续往这里加行）
   ├─ 组件页  ← 现 BotWidgetsTab 的内容（卡片列表、点击运行、…删除）
   └─ 工作流页 ← 新 BotWorkflowsTab（列表 / 详情 / 运行 / 删除）
└─ Git      （按需）
└─ 配置     （不变）
```

- 实现：新建 `BotArtifactsTab.svelte`（`RightPanel.svelte:1107-1115` 的渲染点换成它），内部 `let view = $state<'home' | 'widgets' | 'workflows' | 'reports'>('home')`；切换对话 / Bot 时 `$effect` 重置为 `home`（或按需仅记住本会话内的位置——不持久化，与配置 detail 页一致）。子页头部用现有 `DetailHeader.svelte`（返回箭头 + 标题，点击返回 `home`）。首页每行样式复用 `MenuRow.svelte` / 配置首页的行样式（左图标 + 标题 + 右侧 `ChevronRight` + 计数）。
- 分类注册表（可扩展点）：新增 `artifacts-categories.ts`（仿 `bot-config-menu.ts`）：

  ```ts
  export type ArtifactCategoryId = 'widgets' | 'workflows';
  export interface ArtifactCategory {
    id: ArtifactCategoryId;
    labelKey: MessageKey;   // rightPanel.artifactWidgets / rightPanel.artifactWorkflows
    icon: Component;
    /** 从列表 API 算数量；失败返回 null（不显示计数） */
    count?: (…) => number | null;
  }
  export const ARTIFACT_CATEGORIES: readonly ArtifactCategory[] = [ … ];
  ```

  以后新增产物分类 = 加一条 + 一个子页组件 + i18n key，首页自动出现。
- 团队来源（`panelSource !== 'local'` / `teamConversation`）：工作流 P0 无 team 投影 → 首页「工作流」行显示但置灰 + 说明「团队版暂不支持」，或直接隐藏；推荐隐藏并保留组件行（组件在团队版只读，`readOnly` 继续隐藏删除）。`BotWidgetsTab` 的 `readOnly` 传入不变。

#### 3.5.3 工作流子页 `BotWorkflowsTab.svelte`

- 数据：`callSource(source, 'workflows.list', { botId })` → `WorkflowsListItem[]`：`{ workflowId, name, description, valid, error?, inputs: [{name, description, required, default}], stepCount, updatedAt, lastRun?: { runId, status, finishedAt, conversationId } }`。
- 列表卡片（复用 `BotWidgetsTab` 的卡片视觉）：
  - 第一行：`Workflow` 图标 + 名称 + 无效徽标（如有）+ 右上 `…` 菜单；
  - 第二行（meta）：`{n} 个步骤` · `{n} 个参数` · 更新时间 · 最近运行状态（成功 / 失败 / 运行中，P0 可只显示最近一次，由列表 API 从 runs 查）；
  - 第三行：`description`（空则整段不渲染）。
  - 点击卡片 → 详情子页（`workflowDetail: WorkflowsListItem | null`）：`DetailHeader`（返回列表）+ 名称 / 描述 / 输入参数表 / 步骤列表（id、name、type、摘要：脚本命令或工具名或 prompt 前几行）/ 「查看原文」展开 `workflow.md` 全文（等宽只读）/ 脚本文件列表。**P0 只读**，编辑交 Bot（对话里说「改一下这个工作流」）或直接改文件。
  - 右上「运行」按钮（卡片或详情页）：若 `inputs` 为空 → 直接 `workflows.run { botId, workflowId, conversationId }`；否则弹小表单按 `inputs` 生成输入框（`description` 做 label、`default` 预填、`required` 校验）→ 提交。运行中按钮转圈；成功后 toast「已开始运行」并刷新列表（最近运行状态）；失败给错误文案。若当前没有 `conversationId`（右栏只对 Bot 打开时？右栏总是挂在某对话上）→ 用当前对话 id。
  - 无效工作流（解析失败 / 校验错误）：卡片显示错误原因（点开看详情），运行按钮禁用。
  - `…` 菜单：删除（确认弹框「删除工作流「X」？会删除定义与脚本，不可恢复」，`workflows.delete`）；`readOnly` 隐藏。
  - 空态：一句话「还没有工作流。在对话里让 Bot 把固定流程保存成工作流，或直接编辑 `bots/{id}/home/workflows/` 下的文件。」
- RPC（`packages/shared/src/rpc/methods.ts` + `core/src/rpc/workflows-bindings.ts`）：
  - `workflows.list { botId }`、`workflows.get { botId, workflowId }`（返回 `workflow.md` 原文 + 解析结果）、`workflows.run { botId, workflowId, conversationId, inputs? }`（返回 `{ taskId?, runId }`）、`workflows.delete { botId, workflowId }`、`workflows.save { botId, workflowId, content }`（P1 桌面端编辑：与 Bot 工具 `workflow_save` 同一实现，返回 `{ ok, workflowId, valid, error? }`，定义不合法不写入、旧文件保留）、`workflows.duplicate { botId, workflowId, newWorkflowId, content? }`（桌面端「另存为新工作流」：连同 `scripts/` 复制为新 id，frontmatter `id` 改写为目标 id，不含 `.git` / `.runs`，源工作流与它的版本历史不变；`content` 可选 = 编辑中的草稿，缺省读源 `workflow.md`（传入草稿时不要求源定义可解析，源无效但草稿修好也可另存；源 `scripts/` 仍须安全可读）；目标已存在拒绝，`details = { reason: 'workflow_exists', workflowId }`）；
  - 事件（可选 P1）：`workflows.updated { botId }` 用于任务结束后刷新列表；P0 用任务事件 + 手动刷新即可。
- i18n（同位置同序，zh-CN / en-US）：`rightPanel.tabArtifacts`（产物 / Artifacts）、`rightPanel.artifactWidgets`（组件 / Widgets）、`rightPanel.artifactWorkflows`（工作流 / Workflows）、`rightPanel.artifactReports`（报告 / Reports）、`artifactsTab.*`（计数、错误）、`workflowsTab.*`（空态、步骤数、参数数、运行、运行中、查看原文、无效原因、删除确认、已开始运行等）、`reportsTab.*`（空态、读取失败、重试、加载更多、查看报告、来源会话）。沿用现有 `widgetsTab.*` key 不动（组件子页继续用）。

#### 3.5.4 报告子页 `BotReportsTab.svelte`（2027-01-01 追加）

- 需求：Bot 在对话里用 `present` 发的 **report 展示卡**（`messages` 中 `kind='card'`、`cardType='present'`、`present.kind='report'`、`present.botId`=发卡 Bot）在「产物」首页增加「报告」分类：按时间倒序列出（新在前），点击查看，效果与在对话里点报告卡一致。
- 数据：`present.listReports { botId, limit?, before?: { createdAt, messageId } }` → `{ reports: PresentReportListItem[], total, hasMore }`；条目 = 卡消息 id / seq、来源会话 id 与标题、`createdAt`、`report: { title, summary, sections, conclusion? }`。SQL 走 `json_extract`（双语法 helper）过滤 + `created_at desc, id desc` 键集分页；`status='recalled'`、非法 / 损坏卡跳过；`botId` 只认 `present.botId`（存量无 botId 的旧卡不归属）。
- 权限：`present.listReports` 在 team-server 策略表里 `deny`（团队端无报告投影），所以「报告」分类与「工作流」一样 `localOnly=true`：团队来源隐藏。调用带主体时（`currentCaller`）按主体可见会话过滤。
- UI：`BotReportsTab.svelte` 列表卡片（`ChartColumn` 图标 + 标题 + 摘要 + 时间 · 来源会话），每页 30 条 + 「加载更多」；错误有重试，空态一句提示。点击 → `reportViewer.show(host: 'panel', session: null)`；由 `ChatsArea` 在对话 pane 的覆盖层栈里渲染**同一个** `ReportViewer`（宽屏并排 z-40 只盖对话 pane、不盖右栏；宽屏中窄抽屉形态在 wide 容器挂 z-[35] 覆盖层、右边界让出 `PANEL_DRAWER_WIDTH` 抽屉列；窄屏右栏本身是全屏层，由 `BotReportsTab` 在 `Portal` 里盖满整窗）。`ChatView` 始终常驻底层（`inert` + `aria-hidden`，不卸载），关闭浮层即瞬间恢复对话、不重建。该文档不绑定会话、不参与 park / restore / 失效判定；关闭（Esc / 关闭按钮）、离开报告分类、换 Bot / 换会话 / 卸载时收起。
- 已知边界：`BotReportsTab` 只在右栏内渲染浮层；关掉右栏或切换到其它 tab 即关闭（不保留会话间状态）。

### 3.5.5 P1 后端实现（2027-01-01，零迁移）

- **步骤控制流**（`packages/core/src/workflows/parse.ts` / `service.ts`）：`when`（模板渲染后按 `isWorkflowWhenTruthy` 判真值）、`on_error`（`stop` / `continue`）、`retries`（0–3）。重试只重跑当前步骤（每次尝试独立 `tool_call` / `tool_result` 记录）；`on_error: continue` 时把失败步骤收进 `WorkflowRunOutcome.failedSteps`，最终摘要末尾标注失败步骤，结果仍为 `completed`。
- **后台运行**：`workflow_run` 新增 `background?: boolean`；`background: true` 或对话轮调用时入队 `jobs.enqueue({ type: 'workflow_run', payload: { workflowId, inputs } })`（`domain/jobs` 的 `JobType` 新增 `workflow_run`）。`JobsRunner` 的 `workflow_run` 分支只调 `orchestrator.runWorkflowJob` → `startWorkflowTask` 建一条工作流任务（任务卡 / 可取消 / 占并发 / 结果按任务结果回来），执行本身由任务 run 承担。**作业一律不重试**（`runWorkflowJob` 捕获全部错误后不 rethrow）：`startWorkflowTask` 若在任务已建之后失败，重试会再建一条任务 + 子 run、重复执行步骤与副作用；`startWorkflowTask` 里 `#taskHost.start` 成功后 `runs.setParent` 失败只 warn（`#startWorkflowHandle` 执行时按任务标记兜底补写 parent）。失败时记 warn 日志并在会话里落一条 `host_notice` 可见提示（「后台运行工作流「x」未能启动：…」），不再静默。对话轮后台派出的任务不计 `TASK_START_MAX_PER_TURN`（每条任务身份是全新子 run；受全局 / 每对话任务并发上限约束）。`workflow_run` 进入对话轮工具面，但对话轮强制后台；后台事务（`runs.background`）仍由 `BACKGROUND_DENIED_*` 裁掉。
- **运行历史（零迁移）**：每次 `WorkflowService.createWorkflowRun` 给 `loop_type='workflow'` 子 run 追加第一条 `system` 步骤 `{ kind: 'workflow_start', workflowId }`；`RunsService.latestWorkflowRuns(botId)`（窗口函数）驱动 `workflows.list.lastRun`，`RunsService.workflowRunHistory`（键集分页 + `workflowId` 过滤）驱动 `workflows.runs { botId, workflowId, limit?, before? }` → `{ runs: [{ runId, taskId, status, createdAt, startedAt, finishedAt, errorSummary, conversationId }], hasMore }`。
- **版本快照（es-git）**：`packages/core/src/workflows/versions.ts` 在 `bots/{botId}/home/workflows/.git` 做线性提交（`.runs/` 经 `.gitignore` 排除；`.git` 必须是工作流根下的真实目录，防符号链接逃逸——存在性一律用 lstat 判定，悬空符号链接同样拒绝；**同一 Bot 的版本库读写（`save` / `delete` 的工作树写删 + commit、运行前提交、`restoreVersion`）全在 `KeyedMutex` 内串行**，避免回滚检出期间落地的保存被旧版本覆盖）。`save` / `delete` 后提交，运行前若仓库已存在则把 Bot 直接编辑的脏改动顺手提交；commit 消息只用固定前缀 + 工作流 id（不含内容 / 密钥）：`save/delete/run/restore <workflowId>`、`save-as <newId> (from <sourceId>)`、`import <id>`、`template <id>`、`handover <id>`（restore 用解析后的完整 oid 前 10 位）。RPC：`workflows.versions { botId, workflowId, limit? }` → `{ versions: [{ commit, message, createdAt, current }] }`（只列触及该工作流目录的提交；`current` = 最新一次触及该工作流的提交，列表里有且只有一条，不按子树内容相等判定）、`workflows.versionGet { botId, workflowId, commit }` → `{ workflowId, commit, content, createdAt }`（只读 git 对象库，不碰工作树；拒绝 symlink blob；`commit` 返回解析后的完整 oid）、`workflows.restoreVersion { botId, workflowId, commit }` → `{ ok, commit, workflowId }`（回滚前预检该版本 `workflow.md` 大小与可解析；先把旧目录挪到 `.runs/` 下的备份、检出目标子树并 `#loadParsed` 复检（符号链接脚本 / 超限等），通过才提交并删备份；任何失败都还原旧目录，工作树保持原样）。桌面端编辑走 `workflows.save { botId, workflowId, content }` → `{ ok, workflowId, valid, error? }`（与 `workflow_save` 工具同一 service 实现，校验 / 路径守卫 / 每 Bot 50 个上限 / 版本快照一致）；「另存为新工作流」走 `workflows.duplicate { botId, workflowId, newWorkflowId, content? }` → `{ workflowId, name, scripts }`（在版本库锁内读源 → 改写 frontmatter `id` → 走同一落盘路径 `installWorkflowFiles` 的写入实现：路径守卫 / 上限 / 符号链接 / 写后复检 / 版本快照；只复制 `workflow.md` 与 `scripts/`（工作流根目录里的其他辅助文件不复制，不报错），新工作流的版本历史从零开始，提交消息 `save-as <newId> (from <sourceId>)`）。
- **schedule / trigger 联动（零迁移）**：不新增表 / 列。`shared/domain/workflows.ts` 提供 `buildWorkflowActionNote` / `parseWorkflowActionNote`：动作以首行 HTML 注释 `<!--kepcup-run-workflow:{"workflowId":"…","inputs":{…}}-->` 存在 `schedules.note` / `triggers.note`（存储里的原始 note 保留标记供执行解析；**RPC 出口统一剥离**：`schedules.list`、`triggers.list` / `get` / `pause` / `resume` / `cancel` 返回的 `note` 经 `workflowActionNoteText` 去掉标记与 inputs，排期回执快照的 `note` 同样剥离；`scheduleDisplayTitle` / `triggerDisplayTitle` / `list_schedules` 照旧剥离）。`schedule` 工具与 `trigger_create` 新增可选 `workflow_id` + `workflow_inputs`（`note` 改为可选，至少填其一）；创建前经 `orchestrator.validateWorkflowRun` 预检工作流与输入，默认标题「运行工作流 {name}」，总 note 仍受限 500 字。触发时：`ScheduleService.#fire` 在既有护栏（主动开关 / 免打扰 / 每日上限）通过后解析动作，`TriggerService.#fire` 在既有计数 / 护栏通过后解析动作，均改调 `orchestrator.startWorkflowTask`（与右栏运行同一套任务系统），不再唤醒对话轮；**每日主动上限同口径计数**：动作发起的 workflow 子 run 带 `trigger_reason='scheduled'`（trigger 侧 `'trigger'`）与 `principal_id` = 归属主体，其 `completed` / `failed`（在途按排队 / 运行中预留）同样计入 `sentProactiveCount` / `sentCount`。schedule 动作启动失败记 warn 并在会话里落一条 `host_notice` 可见提示（不再静默），仍照常推进排期（cron 不卡死）；trigger 动作失败走既有失败退避。**移交**（`transferTo`）：带工作流动作的排期 / 触发器先经 `validateWorkflowRun` 校验目标 Bot 有可运行的同一工作流，没有则拒绝移交（`INVALID_INPUT`，说明原因），不再随 note 静默复制。
- **已知遗留**：工作流动作只挂在 `schedule` / `trigger_create` 工具，`offer_schedule` 与 butler routine 暂未开放 `workflow_id`；版本快照的 commit 时间按秒取当前时钟（非注入 clock）；`workflows.*` 在 team-server 均为 deny（本机 only，策略见 `apps/team-server/server/src/policy/method-policy.ts`；P2 评估见 §3.5.6）。

### 3.5.6 P2 后端实现与 team-server 评估（2027-01-01）

- **tags（标签）**：`workflow.md` frontmatter 可选 `tags: string[]`（trim / 去重 / 忽略空值；最多 10 个、单个 ≤32 字，超限报错）。`workflows.list` / `workflows.get` 输出 `tags`（schema 里为可选字段，旧定义缺省空数组，存量完全兼容）。桌面端搜索 / 筛选可按 tags 做（P2 桌面端 UI 已接入）。
- **导出 / 导入（`.kepworkflow`）**：包是 ZIP（`manifest.json` + `workflow.md` + `scripts/**`），用 `@kepcup/package-guard` 的 `buildZipBuffer` / `ZipArchive` / `extractZip`，复用 `.kepcup` 的 zip-slip / 符号链接 / 重复路径 / 大小上限守卫。RPC：`workflows.export { botId, workflowId, path }` → `{ path, bytes, workflowId, scripts: ['scripts/…'] }`；`workflows.import { botId, path, workflowId?, overwrite? }` → `{ workflowId, name, scripts, overwritten }`。导出要求定义合法（无效工作流拒绝导出），原子写（临时文件 + rename），不含 `.git` / `.runs`。
  - 导入：ZIP 限额对齐工作流常量（条目 ≤ 54、单条目 ≤ 2 MiB、解压总量 ≤ 64 KiB + 50×2 MiB）；只允许 `manifest.json` / `workflow.md` / `scripts/**`，拒绝其他条目、符号链接与路径穿越；先解到系统临时目录（`mkdtemp`），校验 manifest（format / version / workflowId）与 frontmatter 合法性后，经与 `save` 相同路径守卫 / 上限 / 版本快照落盘（`installWorkflowFiles`：覆盖时把旧目录挪到 `.runs/import-backup-*`，写后复检失败还原；成功后提交 `import <id>` 并删备份），最后清理临时目录。
  - 目标 id 缺省用 manifest 的 `workflowId`；显式 `workflowId` 不同则视为另存（frontmatter 顶层 `id:` 同步改写为目标 id——含 `id: |` 这类块标量 / 折行标量连同缩进续行一起替换、重复 `id` 键只留一条；再由解析校验一致）。目标已存在默认拒绝（明确错误，`AppError.details = { reason: 'workflow_exists', workflowId }`，错误码 INVALID_INPUT 与文案不变；前端据此判定覆盖确认，不靠匹配中文文案）；`overwrite: true` 才替换（旧 workflow.md 与 scripts 一并替换）。
  - 落盘 `installWorkflowFiles` 校验 scripts 路径冲突（同一批里某路径既当文件又当目录，如 `sub` 与 `sub/x.sh` → INVALID_INPUT「scripts 路径冲突」，不产生半截目录）；写盘失败的 INTERNAL 错误只带错误码（如 `（ENOTDIR）`），原始错误（含绝对路径）只进内部日志。导出与模板收集在版本库锁（`KeyedMutex`）内执行，与 `save` / `delete` / `restoreVersion` 串行。
- **D48 Bot 模板包含工作流**：`botTemplateSchema` 新增可选 `workflows: [{ workflowId, name, files: [{ path, base64 }] }]`（默认 `[]`，**模板版本号仍为 1**：旧模板无此字段照常可读可导入）；只打包有效工作流——无效定义 / 不安全目录 / 读取脚本失败（符号链接 / 超限，含解析后 TOCTOU）/ 超出模板限额（`filesPerWorkflow` / `workflowBytes` 4 MiB）的条目**只跳过并记日志**，不让整套模板导出失败；文件路径只允许 `workflow.md` 或 `scripts/**`（拒绝反斜杠 / 冒号 / 控制字符 / 段尾点或空格 / Windows 保留设备名 / `.`/`..`/`.git`/`.runs`，与 package-guard zip `safeEntryPath` 对齐），限额 `BOT_TEMPLATE_LIMITS.{workflows,filesPerWorkflow,workflowFileBytes,workflowBytes}`；`bots.templatePreview` / `inspect` 输出新增可选 `workflows: [{ workflowId, name, files }]`；`bots.templateImport` 新建 Bot 后逐个安装工作流（失败不阻塞创建，记入可选 `failedWorkflows`，成功记入可选 `installedWorkflows`；模板总 JSON 仍受 `jsonBytes` 4 MiB 上限约束）。
- **D88 移交适配器**：`handover/adapters/workflow.ts`（`type: 'workflow'`，加入 `handoverAssetTypeSchema`，`stage: 3`，动作只有 `move`）：盘点列 `workflow:<id>`（含步骤 / 脚本 / 参数数量，定义不合法置灰）；阶段 3 `apply` 把目录复制到接手方（幂等：目标内容相同视为已复制）；阶段 4 的 schedule / trigger 移交因此能看到接手方已有该工作流（P1 的 `transferTo` 校验自洽——流程里同时勾选工作流 + 排期 / 触发器时按 stage 3 → 4 顺序通过；只勾排期而目标没有该工作流仍按原规则拒绝并给出原因）；阶段 5 `release` 从来源删除工作流目录（清理来源，幂等）；`isApplied` = 来源已无（missing）且接手方已有——内容比对区分 missing / present / invalid（来源存在但不可安全读取，如 `workflow.md` 是符号链接或脚本超限，不算已完成；`copyForHandover` 拒绝并说明原因）。目标已有同名但内容不同 / 达 50 上限 → 置灰不覆盖。`assetCounts` / 退役提示新增工作流计数（`handoverViewSchema.retire.remaining` 新增 `workflows`，缺省 0 兼容旧数据；工作流按 move 移交、阶段 5 已从来源删除，剩余直接取来源当前工作流数）。
- **team-server 投影评估（结论：P2 不做团队运行与读投影，保持 deny）**：
  - 现状与限制：工作流存于 Bot Home 文件（D154 明确 **Bot Home 不参与团队同步**；团队版 Bot Home 是服务器本机目录，成员端看不到也不共享同一份文件）；`workflows.*` 已在 `method-policy` 全部 deny（含 P2 新增 `workflows.export` / `workflows.import`），桌面端团队来源隐藏「工作流」分类。服务端 `loop_type='workflow'` 执行并非只差一张策略表：script 步骤需要服务端沙箱 / 命令审批与黑名单语义、tool 步骤需要服务端可用工具面与审批受众（工作流认证身份是发起成员还是 Bot？）、llm 步骤需要服务端模型路由与配额、审批卡 / 污点 / 租约绑定到服务端会话；而工作流定义本身在 Bot Home 文件里，团队端成员各自编辑 / 保存会与服务器文件产生同步冲突（D154 不解决这件事）。
  - 策略层只读投影（`workflows.list` / `get` 走 `botVisibility` + 输出过滤）技术上可做（`WorkflowService` 在团队嵌入 core 中实例化，数据在服务器数据目录），但投影的将是**服务器侧 Bot Home**（与桌面端本地工作流不是同一份，团队 Bot 的工作流也不会从成员端同步过去），展示空列表 / 另一份定义会误导用户；只读投影还需为 `workflows.list` 增加成员可见性过滤，并在团队端隐藏运行 / 编辑 / 删除（仍需 deny）。工作量约 0.5–1 人日，但产品语义不成立（D154 冲突），因此 P2 **不实施**；若后续要做团队工作流，需先立项解决「Bot Home 同步 / 服务端工作流存储」与「服务端执行器 + 审批语义」，预估 3–5 人日以上，不在本期。
  - 写方法保持 deny：`workflows.export` / `workflows.import` 与既有 `workflows.*` 一样在 `method-policy.ts` deny，`policy.test.ts` 覆盖。
- **已知边界**：P2 桌面端 UI（导出 / 导入入口、工作流标签搜索筛选、模板预览工作流清单、移交卡片工作流展示）已接入上述 RPC / 字段（2027-01-01，待审查提交）；旧版本桌面端的前端 frontmatter 编辑校验遇 `tags` 会当未知字段（不做跨版本兼容）；`.kepworkflow` 用 ZIP 而非 `.kepcup` 容器（避免与插件包混淆，`manifest.json` 的 format / version 固定为 `kepcup-workflow` / 1）；模板里的脚本不保留可执行位（与技能文件一致，脚本步骤以 `node` / shell 命令显式执行）；导出是定义与脚本原样打包，不额外做密钥脱敏（脚本作者自负，与设计 P2 说明一致）。

### 3.6 F. 分阶段计划与工作量

| 阶段 | 范围 | 改动面 | 估算 |
|---|---|---|---|
| **P0 最小可用** | 模型（`workflow.md` 解析 / 校验 / 模板 / 3 种步骤）+ 文件存储扫描（home/workflows，清空 home 排除）+ `WorkflowService` 执行（嵌套 run，loop_type=`workflow`）+ 5 个工具 + RPC 4 个 + 右栏「产物」tab（首页 + 组件子页迁移 + 工作流列表 / 详情 / 运行 / 删除）+ i18n + 单测 | `packages/shared`（schema / 常量 / RPC 方法 / loop 类型）、`packages/core`（`workflows/`、`tools/workflow-tools.ts`、`tools/index.ts`、`effects/classify.ts`、`settings/context.ts`、`llm-router.ts`、`agent/types.ts`、`orchestrator.ts`、`start.ts`、`rpc/workflows-bindings.ts`、`infra/paths.ts`、`home` 清空逻辑）、`apps/desktop`（`RightPanel.svelte`、`panel-tab-persist.ts`、`BotArtifactsTab.svelte`、`BotWorkflowsTab.svelte`、`artifacts-categories.ts`、i18n、相关测试；`BotWidgetsTab` 基本不动）、`docs/dev/04-agent-runtime.md` 工具目录 + 本设计状态行 | **3–4 人日**（含测试） |
| **P1 打磨** | 工作流详情编辑（右栏简单文本编辑 / 另存）；`when` / `on_error` / 重试；`background` 运行与 `workflow_run` job；与 schedule / trigger 联动（「到点/收到告警时运行工作流」）；运行历史（从 runs 聚合，零迁移）；版本快照（es-git，复用 skills）；`workflow_run` 在对话轮直接派后台任务。**后端与桌面端（编辑 / 运行历史 / 版本回滚）已实现（§3.5.5，2027-01-01）** | core + desktop（+ team-server 策略） | **2–3 人日** |
| **P2 生态** | 工作流导出 / 导入（`.kepworkflow` 包或复用 `.kepcup` 打包）；D48 Bot 模板导出包含工作流；D88 移交适配器（`handover/adapters/workflow.ts`）；team-server 投影（`workflows.*` 策略 + `loop_type='workflow'` 服务端运行）与成员可见性；右栏工作流分类内搜索 / 标签。**后端与桌面端 UI 已实现（§3.5.6，2027-01-01，待审查提交）；team-server 仍本机 only（评估结论见 §3.5.6）** | core + desktop + `apps/team-server`（嵌套仓）+ 可能新迁移（team 0018） | **3–5 人日** |

### 3.7 G. 需用户拍板的点

| # | 抉择 | 推荐 | 理由 / 备选 |
|---|---|---|---|
| 1 | **存储位置**：home 下文件（`bots/{id}/home/workflows/`） vs SQLite 表 | **文件为准**（§3.2 方案 A）；P1 可加 git 版本 | 人类可读可改、Bot 用现成 write/bash 就能写、零迁移；代价是清空 home 要排除 `workflows/`、列表靠扫描 |
| 2 | **步骤类型**：P0 是否就允许 `script` / `llm` / `tool` 三种；是否要条件 / 循环 | **三种都要；P0 无条件无循环**（P1 加 `when` / `on_error`）；分支写进脚本 | 满足「自动化脚本」与「LLM 总结」两种核心场景；循环 DSL 会迅速长成第二套编程语言 |
| 3 | **运行模型**：复用任务体系建任务卡（推荐）+ 任务内 `workflow_run` 同步阻塞；还是只用后台 job / 纯同步工具 | **推荐复用任务**（右栏运行出任务卡，可取消、占并发、进任务列表）；任务内调用同步等结果；`background: true` 留 P1 | 用户能看见在跑什么、可取消；不新造一套可见性机制 |
| 4 | **脚本权限**：沿用现有沙箱 + 审批（完全控制走黑名单）；还是给工作流单独的授权档（如「工作流首次确认后免审批」） | **沿用现有**（不新增审批 kind、不新增白名单） | 工作流不能成为绕过审批的后门；完全控制档下已足够灵活（非黑名单全放行）。若嫌 `auto` 档弹卡多，用户可把会话切到完全控制 |
| 5 | **工作流是否可选会话级（scope='conversation'）** | **不做**，只做 Bot 级跨对话资产 | 流程固化本身是跨会话复用的诉求；会话级可随时再议（但会多一套级联删除与 UI 复杂度） |
| 6 | **团队版**：P0 是否要给 team-server 加工作流 | **P0 本机 only**（团队来源隐藏工作流行），P2 再做投影 | 与 Bot Home 一致（D154 不同步）；服务器运行工作流需要额外策略与审批语义评估 |
| 7 | **图形化编辑器**：是否需要右栏可视化编排 | **P0 不做**：只读详情 + 运行 + 删除；改定义走 Bot 或直接改文件（P1 可加文本编辑）；可视化编排 P2 再评估 | 保持简单与人类可读；组件已有 `widget_craft` 通道，工作流给出「查看原文」即可 |
| 8 | **与技能 / 插件的关系**：是否允许工作流引用技能、被插件注册、或与技能合并 | **不合并**：技能=知识/指引（进提示词），插件=可分发能力，工作流=Bot 私有流程；P1 可让 `tool` 步骤调用插件工具（已在工具面内即可） | 三者生命周期、权限、分发模型都不同；合并会牵动 `skills` / 插件签名与审核体系 |
| 9（可选） | **`tool` 步骤 P0 白名单**是否够用（排除了 `widget_craft` / `ask_user` / 跨 Bot 工具） | **按 §3.1.2 白名单**；需要时 P1 放开 | 防递归、防交互卡卡死流程、防工作流派生任务破坏可见性 |

---

## 4. 本次核对的代码锚点（供实施定位）

| 主题 | 文件:行 |
|---|---|
| 右栏 tab 枚举 / 文案键 | `apps/desktop/src/renderer/src/lib/features/right-panel/RightPanel.svelte:235-240, 252-257` |
| tab 顺序与持久化（旧值迁移点） | `…/right-panel/panel-tab-persist.ts:17, 37-60` |
| 配置二级页面状态 / 返回 | `RightPanel.svelte:222-232, 316-325, 1130-1170, 1182-1320`；`BotMenu.svelte:396-403`；`bot-config-menu.ts:17-100`；`DetailHeader.svelte` |
| 组件 tab 现状 | `…/right-panel/BotWidgetsTab.svelte:108-171, 227-259`；`RightPanel.svelte:1107-1115` |
| 组件表与迁移 | `packages/core/migrations/main/0028_widgets.sql, 0029_widget_queries.sql, 0032_widget_limits.sql, 0068_micro_app_manifest.sql, 0069-0071` |
| 组件服务 / RPC / 工具 | `packages/core/src/widgets/service.ts:328, 433, 869, 908, 957, 972, 1059`；`rpc/widgets-ui-bindings.ts:61-140`；`tools/widget-tools.ts:17-58` |
| 工具注册 / 工具面 / 后台拒绝 | `packages/core/src/tools/index.ts:2015-2016, 2120-2127, 2212-2270, 505-545`；`orchestrator.ts:715-718, 6700, 7375, 7652` |
| 副作用词表 / 数据边界 | `packages/core/src/agent/effects/classify.ts:232-241`；`settings/context.ts:108, 185-186`；`infra/data-boundary.ts` |
| 组件制作 loop | `widgets/craft/service.ts`；`docs/dev/04-agent-runtime.md:714-720`；`shared/src/domain/widget-craft.ts:21-23` |
| 审批 / 三档 / 黑名单 | `packages/core/src/permissions/approvals.ts:255-283, 302, 443-493, 743-764, 1056+`；`permissions/blacklist.ts:41-126`；`shared/src/domain/types.ts:3134-3193` |
| 沙箱策略（home / workdir / workspace） | `packages/core/src/sandbox/policy.ts:24-60`；`infra/paths.ts:222, 236, 292-309` |
| 技能（文件 + git + 后台作业先例） | `migrations/main/0009_p08_skills.sql`；`skills/registry.ts:1154-1185`；`skills/authoring.ts`；`skills/local.ts`；`dispatch/jobs-runner.ts:591` |
| 定时 / 触发器 | `migrations/main/0011_p10_schedules.sql, 0085_bot_triggers.sql`；`tools/schedule-tools.ts:101,148,166,201`；`tools/trigger-tools.ts:73,144,164` |
| 团队策略 | `apps/team-server/server/src/policy/method-policy.ts:275-291, 569-577, 595-598, 624-628`；`resolvers.ts:1193-1221` |
| 迁移编号 | SQLite main 最新 `0104_sidebar_hidden_entries`（PG 16）→ 下一个 **0105 / PG 17**；team 最新 `0017_bot_groups` → 下一个 **0018** |
| i18n | `zh-CN.ts:962, 965-967, 4707-4722`；`en-US.ts:1017, 1020, 1411`（`rightPanel.tabWidgets` / `widgetsTab.*`） |
