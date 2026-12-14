# D154 Bot 文件夹（Bot Home）：执行方案

> 设计依据：[docs/design/67-bot-home.md](../docs/design/67-bot-home.md)（已实施，以它为准）
> 状态：**已实施（2026-12-11）** · 决策：**D154** · 分支：先提交本轮设计文档，再从当前 HEAD（`v0.6.17`）新建 `feat/bot-home`；阶段提交，不 push
> 执行方式：**编码主代理只调度、不写业务代码**；每阶段「编码子代理 → 独立审查 → 修正 → 阶段提交」循环

## 0. 给执行代理的规则（必读）

1. 开始前读：[AGENTS.md](../AGENTS.md)、[docs/dev/01-conventions.md](../docs/dev/01-conventions.md)、[docs/dev/02-architecture.md](../docs/dev/02-architecture.md)、[docs/dev/04-agent-runtime.md](../docs/dev/04-agent-runtime.md)、[docs/dev/05-testing.md](../docs/dev/05-testing.md)、设计 [67](../docs/design/67-bot-home.md) 全文，以及与改动相关的 [03](../docs/design/03-bot.md) / [06](../docs/design/06-isolation-and-storage.md) / [08](../docs/design/08-workdir.md) / [10](../docs/design/10-sandbox.md) / [11](../docs/design/11-storage.md) / [13](../docs/design/13-permissions.md) / [66](../docs/design/66-bot-background-transactions.md)。
2. **主代理只做调度、读 diff、跑测试、跑 git、更新本文件的进度 / 决策记录，不写业务代码。** 每个阶段先派编码子代理实现；完成后派**独立上下文**的审查子代理（不能是刚写代码的那个）审查；审查发现的问题交 fixer 修完，再由同一审查子代理复审，直到没有 P0 / P1；主代理跑阶段验收命令，全绿后阶段提交，再进入下一阶段。
3. **可以并行多个子代理**，但只在文件所有权完全不相交时并行；同一文件 / 同一 RPC 注册表 / 同一迁移目录不要并行写。建议并行点见各阶段。
4. **决策原则：长期收益最大化。** 遇到本文未写明的实现决策，按「安全 fail-closed、最小权限、显式优于隐式、可撤销、可审计、不引入隐藏旁路、不新增运营债务」自行选择，不要停下来等用户；决策写进阶段 commit message 与本文件 §6「进度与决策」。只有设计本身变化才改 `docs/design/67-bot-home.md`，且只写新方案，不写历史。
5. **现阶段没有运营债务**：不考虑旧数据，不考虑向后兼容，不用旧方案兜底。具体到本期：
   - 不迁移旧 workspace 到 Bot Home；
   - 不为旧任务行 / 旧 prompt / 旧客户端保留 fallback 分支；
   - 不保留“无 workdir 时默认 workspace”的旧默认，直接改为 Bot Home；
   - 不做“home 不存在时退回 workspace”的静默兜底；home 不存在就在首次使用时创建，创建失败按错误处理；
   - 旧数据里的 `cwdKind` 缺省值、旧任务 `task_cwd` 按新模型解释，不额外写兼容代码。
6. 测试：迭代中只跑定向（`node scripts/run-tests.mjs run <文件或目录>`，可加 `-t "用例名"`；单包 `pnpm --filter @kepcup/<包> test`）。全量 `pnpm test` 只在阶段 5 收口跑**一次**。改 shared 契约先 `pnpm --filter @kepcup/shared build`；类型检查按包 `pnpm --filter @kepcup/<包> typecheck`。
7. 数据库：本设计**零迁移**。若实现中发现必须加表 / 列，严格按 [docs/dev/08-schema.md](../docs/dev/08-schema.md) 的最小改表流程；否则不加。不要手改带 `@generated` 的 SQL，不改历史迁移 / frozen 哈希。
8. 文案：代码与标识符英文；界面文案进 `apps/desktop/src/renderer/src/lib/i18n/locales/`，zh-CN 与 en-US 同步补齐。
9. 提交：Conventional Commits（`feat(core):` / `feat(shared):` / `feat(desktop):` / `docs(design):` / `test(...)`），中文摘要，一个提交可构建。闭源 `apps/team-server/` 只读；如 shared 契约改动导致私有仓需要跟进，写进 §6 遗留，不在公开仓引用私有路径。**新增 `bots.home.info` / `bots.home.clear` 会进入 `APP_METHODS`；若本机有私有仓 clone，team-server 的 method-policy 需要把 `bots.home.info` 归入可见性 / 只读查看、把 `bots.home.clear` 归入 `bot-edit`，在私有仓内单独提交；公开仓不复制私有表名 / 路径。**
10. 红线（任何情况下不放宽）：
    - Key / 密码 / token 只进 keystore，不进 Bot Home、日志、审计、响应。
    - 其他 Bot 的 Bot Home 永远不可访问；应用数据目录红线不因本功能放宽。
    - 权限 / 审批 / 沙箱 / 写租约语义不变；不得为“方便”绕开任何安全门。
    - 文档、简报、结果里不出现私有仓表名 / 列名 / SQL / 哈希。

## 1. 需求与目标

用户要求（2026-12-11）：

> 给每个 Bot 一个默认目录，这个目录完全由 Bot 自行管理；再指定新的工作目录时，原默认目录也不会被隐藏，新的工作目录只是用户给 Bot 设置的某个事务目录，目录还是用户的，只是用户让 Bot 协助管理；原来的默认目录是 Bot 自己的目录，Bot 自行组织和管理，自己决定创建什么文件，甚至自己创建一个 SQLite 来管理数据。

设计结论（D154）：Bot Home 是 Bot 自己的工作文件目录；workdir 是用户的事务目录；conversation workspace 是对话临时区。三者并存。

| 编号 | 目标 | 验收口径 |
|---|---|---|
| **G1** | 每个 Bot 有跨对话持久的 Bot Home | `bots/{id}/home/` 首次使用创建，0700；删除 Bot 删除，删除对话保留 |
| **G2** | 默认执行根符合定位 | 无 workdir → 任务默认 home；有 workdir → 用户任务默认 workdir；`cwd:'home'` 始终可选 |
| **G3** | Bot 能读写自己的 home，其他 run / 其他 Bot 不能 | 对话轮 / 非 home 任务只读；home 任务可写；其他 Bot 拒绝 |
| **G4** | 沙箱与 ACP 全后端覆盖 | srt / WSL2 / Lima / Podman 策略测试；ACP 读 home、cwd=home 时可写 |
| **G5** | 并发安全 | `home:{botId}`：内置引擎 home 任务共享写租约 + 文件级认领；外部智能体 home 任务独占；同文件第二次写 `WRITE_CLAIMED` |
| **G6** | 用户可见、可控 | Bot 详情「文件夹」tab：路径 / 占用 / 顶层条目 / 打开 / 清空；清空阻止运行中的 home 任务 |
| **G7** | 全局提示词适配 | `<bot_home>` 段、SELF_MANAGEMENT、workspace 文案、平台规则、notes、start_task、ACP 全部更新；快照测试钉住 |
| **G8** | 生命周期与数据边界 | 删除预览含 home；移交 / 模板不包含；零数据库迁移 |

非目标（本期不做）：

- 不做按成员 / 按项目的 home 分区；团队版 `bots.home.info` 按可见性（只读查看）、`bots.home.clear` 按 `bot-edit`；成员特定数据不写入 home。
- 不做 home 的自动备份 / 导出 / 移交。
- 不做内置文件浏览器（只做顶层摘要 + 系统文件管理器）。
- 不做 home 的 git 版本管理 / 检查点 / 整次回退。
- 不做配额硬限制（只展示占用；配额另立决策）。
- 不做旧 workspace 到 home 的迁移。
- 不改 D148 状态行语义（用户明确保留这些消息提示）。

**术语（必须统一）**：

- **Bot Home / Bot 文件夹**：`bots/{id}/home/`，Bot 的工作文件目录，跨对话持久。
- **conversation workspace / 对话临时区**：`bots/{id}/workspaces/{conversationId}/`，宿主附件副本 / 生成媒体 / 溢出文件 / 一次性产物，随对话删除。
- **workdir / 工作目录**：用户绑定到对话的事务目录，用户拥有，Bot 协助管理。
- **home 任务**：`start_task({ cwd: 'home' })` 的写任务；它是唯一能写 home 的任务形态。

## 2. 现状（代码核对，行号以 2026-12-11 工作树为准）

### 2.1 路径与生命周期

- workspace 路径：`packages/core/src/infra/paths.ts:150-153`（`workspacePathFor` = `bots/{botId}/workspaces/{conversationId}`）。
- 所有 workspace 根：`packages/core/src/infra/paths.ts:333-335`（`botWorkspacesRoot`）。
- 删除对话删所有 Bot 在该对话的 workspace：`packages/core/src/domain/lifecycle.ts:391-403`。
- 删除 Bot 删整个 `bots/{id}`：`packages/core/src/domain/lifecycle.ts:586`。
- 删除预览只有对话 / 消息 / 记忆 / Wiki / Skills / 负责项目：`packages/core/src/domain/lifecycle.ts:716-744`；输出 schema `packages/shared/src/rpc/methods.ts:1383-1391`。
- 没有 Bot Home 路径、没有 `bots.home.*` RPC、没有「文件夹」tab。

### 2.2 访问控制与沙箱

- 网关 workspace 路径：`packages/core/src/gateway/index.ts:411-415`；`ensureWorkspace` `:473-477`。
- `checkPath` 顺序：SSH 围栏 → 只读写禁 / 写域 / 认领 → workspace（`:709-725`）→ worktree → 数据目录拒绝（`:806-816`）→ 其他。
- 相对路径基准：`checkPath` 用 `taskWorktree ?? boundWorkdir ?? workspace`（`packages/core/src/gateway/index.ts:642-655`）。
- 工作区租约键：`packages/core/src/workdir/service.ts:108-115`（`ws:{botId}:{conversationId}`）；`ensureWriteLease` 识别 workdir / workspace / grant（`:536` 起、`:1388-1400`）。
- 沙箱策略：`packages/core/src/sandbox/policy.ts:121-122`（`readWrite = [workspacePath, ...cacheDirs]`），workdir `:168` 起；`denyRead = [paths.home, ...sensitivePaths]` `:156` 起。
- 网关构造沙箱策略：`packages/core/src/gateway/index.ts:1508` 起。
- WSL / Podman 挂载从策略推导：`packages/core/src/sandbox/wsl/mounts.ts`（`role: 'workspace'` 等）；Lima 是 `~` 同径挂载 + VM 内 srt（`packages/core/src/sandbox/lima/yaml.ts`）。
- ACP 权限桥：`packages/core/src/agent/external/permission-bridge.ts:401-414`（`isolationFor` 的 allowRead / denyWrite）、`:642-700`（路径优先级 cwd + workspace）、`:842-849`（`exemptDirs`）、`:1078-1093`（`#roots`）。

### 2.3 任务语义与提示词

- `StartTaskInput.cwd` 只有 `'workspace' | 'workdir'`：`packages/core/src/tools/task-tools.ts:48-49`；工具 schema / 校验 `:529`、`:576-579`、`:628-630`。
- `resolveCwd` 缺省 workdir，否则 workspace：`packages/core/src/dispatch/orchestrator.ts:1058-1072`；`TaskHost` 依赖类型 `packages/core/src/dispatch/tasks.ts:353-359`。
- 后台写任务只允许 workspace：`packages/core/src/dispatch/tasks.ts:1186-1201`（start）、`:2926-2950`（retry）；glob 写域拒绝 `:1120-1130`、`:2921-2936`。
- `TaskView.cwdKind` 只有 `workdir | workspace | worktree`：`packages/shared/src/domain/types.ts:4523`；`describeCwd` 只区分 workdir / workspace：`packages/core/src/dispatch/orchestrator.ts:8684-8695`。
- 编码工具相对路径 / bash 基准 = workdir 或 workspace：`packages/core/src/tools/coding-tools.ts:448-453`、`:271-285`（bash cwd）。
- 提示词 `<workspace>` 段：`packages/core/src/agent/context/system-prompt.ts:1133-1152`；ACP 版 `:1829-1848`；`SELF_MANAGEMENT_RULES` `:471-484`；`NOTES_RULES_*` `:527-537`；平台规则 `PLATFORM_RULES :569` 起、`TURN_PLATFORM_RULES :788` 起、`AGENT_PLATFORM_RULES :1493` 起；volatile 段 `:1116` 起。
- 任务简报 cwd：`packages/core/src/dispatch/tasks.ts` 的 `buildTaskBriefSegment`；`docs/dev/04-agent-runtime.md:497` 示例。
- 系统提示词快照测试：搜索 `system-prompt` / `prompt-snapshot` / `prompt-cache`（`packages/core/test/integration/prompt-cache.test.ts`、`packages/core/test/unit/system-prompt*.test.ts` 等，实施时以 `rg` 为准）。

### 2.4 UI 与设置目录

- Bot 详情 tab：`apps/desktop/src/renderer/src/lib/features/right-panel/RightPanel.svelte:150-180`（`PANEL_TABS` / `TAB_LABEL_KEYS`）、`:820-900`（渲染分支）。
- tab 持久化：`apps/desktop/src/renderer/src/lib/features/right-panel/panel-tab-persist.ts`（`PANEL_TAB_IDS`）。
- 删除预览 UI：`apps/desktop/src/renderer/src/lib/features/contacts/ContactsSection.svelte:1000-1045`；`RetireBotButton.svelte:131-165`；`RightPanel.svelte:1069-1103`。
- 联系人 store 删除预览类型：`apps/desktop/src/renderer/src/lib/stores/contacts.svelte.ts:425-440`。
- 设置目录排除：`packages/shared/src/settings-catalog/coverage.ts:28-80`（已有 `bot-panel-tab: memory / detail / widgets / tasks / notes / wiki`）。
- 桌面打开路径：`apps/desktop/src/preload/index.ts:230`（`openPath`）、`apps/desktop/src/main/index.ts:639-646`。
- `bots.*` RPC：`packages/shared/src/rpc/methods.ts:3306-3345`、`APP_METHODS:4296-4316`；绑定 `packages/core/src/rpc/bindings.ts:1087-1310`。

## 3. 目标架构（实施口径）

### 3.1 路径

```ts
// packages/core/src/infra/paths.ts
export function botHomePath(paths: AppPaths, botId: string): string {
  return path.join(paths.home, 'bots', botId, 'home');
}
```

- 首次使用 `mkdirSync(home, { recursive: true, mode: 0o700 })`；已存在不改权限。
- 唯一路径事实来源；其他模块不得拼接。

### 3.2 三层目录

| 层 | 路径 | 默认 cwd | 写权限 | 生命周期 |
|---|---|---|---|---|
| Bot Home | `bots/{id}/home/` | 无 workdir 时；后台写任务始终（即使有 workdir） | 仅 `cwd:'home'` 的写任务 | 随 Bot |
| Workspace | `bots/{id}/workspaces/{conv}/` | 不默认 | 任务可写（D75 语义） | 随对话 |
| Workdir | 用户目录 | 有可用 workdir 时 | 持写租约 | 用户 |

### 3.3 租约

- `botHomeLeaseKey(botId) = home:{botId}`。
- **内置引擎** home 写任务取**共享**租约（`shared: true`），与 D140-1 一致；同根多任务并行，文件级自动认领。
- **外部智能体** home 写任务仍取**独占** `home:{botId}`（与 D140-1 对外部智能体整根独占一致），避免外部智能体写入不走认领、与内置任务互相覆盖。共享 × 共享 = 并行；共享 × 独占 / 独占 × 独占 = 串行。
- home 任务没有影子仓库窗口 / `run_changes`；取消时列出文件工具写过的文件。
- 非 home 任务对 home 只读；要写 home 必须另派 `cwd:'home'` 任务。

### 3.4 路径基准

- 任务的相对路径 / bash cwd = `task.taskCwd`（workdir / home / workspace）。
- 对话轮 = 绑定的 workdir，否则本对话 workspace。
- 网关 `checkPath`、编码工具、子代理工具、ACP 权限桥同一口径。
- 这是对现有“相对路径一律以 workdir 为基准”的修正；显式 `cwd:'workspace'` 的任务不再被 workdir 抢基准。

### 3.5 错误码

| 错误码 | 场景 | 文案要点 |
|---|---|---|
| `BOT_HOME_READ_ONLY` | 非 `cwd:'home'` 的 run 写 home | 「Bot 文件夹只允许在 cwd:'home' 的写任务里修改；要写请另派一个 home 任务」 |
| `BOT_HOME_BUSY` | 清空时有非终态 home 任务 | 「有任务正在使用这个文件夹，先停止后再清空」 |
| `BOT_HOME_INVALID` | home 自身是符号链接 / canonical 不在 bots/{id} 下 | 「Bot 文件夹路径不安全，拒绝操作」 |

错误码只用于结构化 AppError；UI 按 code 显示 toast，不解析文案。

## 4. 阶段

### Phase 0：shared 契约 + 路径 / 租约键基础（可并行 0A / 0B）

**目标**：跨包类型、RPC schema、常量、路径 helper、租约键就位；不实现行为。

**0A shared 契约**

- `packages/shared/src/domain/types.ts`
  - `taskViewSchema.cwdKind` 增加 `'home'`（`:4523` 附近）。
  - 新增 Bot Home 契约：`botHomeEntrySchema`（`name` ≤ 255、`kind: 'file' | 'dir' | 'link' | 'other'`、`bytes` ≥ 0、`modifiedAt` 用 UTC 毫秒）、`botHomeInfoSchema`（`path`、`exists`、`bytes`、`files`、`truncated`、`entries` ≤ `BOT_HOME_ENTRY_LIST_MAX`、`updatedAt` 用 UTC 毫秒）。
- `packages/shared/src/errors.ts`
  - `ERROR_CODES` 增加 `BOT_HOME_READ_ONLY`、`BOT_HOME_BUSY`、`BOT_HOME_INVALID`。
- `packages/shared/src/rpc/methods.ts`
  - `botsHomeInfoInputSchema` / `botsHomeInfoOutputSchema`；输入与现有 `bots.*` 统一用 `{ id }`（若现有 `botIdInputSchema` 已是 `{ id }` 就直接复用），输出见上。
  - `botsHomeClearInputSchema`（`{ id, confirm: true }`）/ `botsHomeClearOutputSchema`（`{ ok, bytes, files }`）。
  - `botsDeletionPreviewOutputSchema` 增加 `homeBytes: number`、`homeFiles: number`、`homeTruncated: boolean`（`:1383-1391`）。
  - 注册 `'bots.home.info'` / `'bots.home.clear'`，并加入 `APP_METHODS`（`:4296` 附近）。
- `packages/shared/src/constants.ts`
  - `BOT_HOME_SCAN_MAX_FILES`（建议 50_000）、`BOT_HOME_SCAN_MAX_MS`（建议 2_000）、`BOT_HOME_ENTRY_LIST_MAX`（建议 100）。`0700` 是 core 文件系统细节，放 core 常量，不进 shared。
- `packages/shared/src/settings-catalog/coverage.ts`
  - 排除表增加 `{ kind: 'bot-panel-tab', id: 'files', reason: 'Bot 文件夹是 Bot 的工作数据，不是设置' }`。
- 测试：`packages/shared/test/unit/rpc-methods.test.ts`（若有）、`settings-catalog.test.ts`、`botsDeletionPreview` schema 测试。

**0B 路径 / 租约键**

- `packages/core/src/infra/paths.ts`
  - `botHomePath(paths, botId)`。
- `packages/core/src/workdir/service.ts`
  - `botHomeLeaseKey(botId)`；`ensureWriteLease` 的 home 分支（Phase 1 接）。
- 测试：`packages/core/test/unit/paths.test.ts`（若有）、`workdir-lease` 相关单测。

**并行**：0A 与 0B 文件不相交，可并行。

**验收**：`pnpm --filter @kepcup/shared build`；定向 shared / core 单测；类型检查。

---

### Phase 1：核心访问控制（网关 / 沙箱 / 租约）

**目标**：Bot 在自己 home 内可读；只有 `cwd:'home'` 的写任务可写；其他 Bot / 其他 run 被拒；沙箱各后端一致。

**1A BotHomeService（core domain）**

- 新增 `packages/core/src/domain/bot-home.ts`：
  - `pathFor(botId)`（调 `botHomePath`）。
  - `assertPath(botId)`：home 已存在时 `lstat` 必须是目录且不是符号链接；`realpath(home)` 必须**精确等于**预期的 `{dataHome}/bots/{botId}/home`；否则 `BOT_HOME_INVALID`，不扫描、不删除、不 fallthrough。
  - `ensure(botId)`：先 `assertPath`，再创建 0700；只由 `TaskHost` 在解析出 `cwd = Bot Home` 的任务（读或写）启动时 / 显式 home 写入时调用。`resolveCwd` 只解析路径不创建；对话轮、`info` 不创建。
  - `info(botId)`：先 `assertPath`（不存在则 `exists:false`，不创建）；递归扫描，遵守 `BOT_HOME_SCAN_MAX_FILES` / `BOT_HOME_SCAN_MAX_MS` / `BOT_HOME_ENTRY_LIST_MAX`；`lstat`，不跟随符号链接；`truncated` 如实；顶层条目按名称排序。
  - `clear(botId)`：home 不存在 → no-op；检查非终态 `cwd:'home'` 任务（查 runs 表 `task_cwd` 在 home 下且 status 非终态）；有则 `BOT_HOME_BUSY`；否则删除 home 下所有子项（不跟随符号链接），重建 0700；审计 `bot_home_cleared`（botId、files、bytes；不记文件名）；删除前再复查一次活动任务。
  - 失败路径：路径越界、权限失败 → 结构化错误；不静默。
- `packages/core/src/start.ts` 装配 `BotHomeService`，注入 RPC / lifecycle。**网关也复用 `assertPath`**（见 1B），不要复制一份 lstat 逻辑。

**1B 网关**

- `packages/core/src/gateway/index.ts`
  - 新增 `botHomePath(identity): string | null`（`identity.botId === null` 时 null）。
  - 新增 `ensureBotHome(identity)`：仅供解析出 `cwd = Bot Home` 的任务（读或写）启动 / 显式 home 写入调用，先 `assertPath` 再创建；**gateway 的 `checkPath` 与 `resolveCwd` 不调用它**，对话轮读取 home 不创建目录。
  - `checkPath`：
    - **开头词法守卫**：用 `path.resolve(base, expanded)` 得到的 `absolute`（未 realpath）判断是否位于 `botHomePath(identity)`；是则先调 `BotHomeService.assertPath`，再 `resolveStandingPath` 并继续。这样 home 自身是指向 `wiki/`、其他 Bot home 或数据目录外的符号链接时，`resolved` 会变成目标路径，但词法路径仍在 home 下，守卫能命中并返回 `BOT_HOME_INVALID`，不会绕过。不要对无关路径全局跑守卫。
    - 在 workspace 分支之后增加 home 分支；其他 Bot 的 home 落入数据目录拒绝。
    - `isInsidePath` + `canonicalPath`；硬链接有外部条目拒绝；`.git` 控制文件走 `#gitControlDecision`。
    - 敏感文件名：套用 `WORKDIR_DEFAULT_PROTECT_RULES.denyRead`（`.env*`、`*.pem`、`*.key` 等）读写拒绝；home 的 denyWrite 显式等于 denyRead 列表（默认 denyWrite 为空）。
    - 写：**只调用新增的 `homeWriteDenial(identity, resolvedPath)`**；home 写只允许 `cwd:'home'` 的写任务及其子代理，其他 run（turn / 非 home 任务 / 只读任务 / 非 home 任务的子代理）返回 `BOT_HOME_READ_ONLY`。不要改 run 级 `writeDenial`。
  - 相对路径基准：改为 `taskWorktree ?? taskCwd ?? boundWorkdir ?? workspace`；需要从 workdir runtime 取当前 task 的 `task_cwd`（新增依赖方法或复用 `owningTask`）。
  - `workspaceTopLevel` 旁加 `botHomeTopLevel`（Phase 4 UI 用；或 BotHomeService 提供）。不要新增“每个 run 开头 ensure home”的调用。
- `packages/core/src/permissions/approvals.ts:634`
  - **D155 更新**：命令类数据目录底线（`commandReachesDataHome`）已删除；沙箱外命令的 home 豁免改由网关静态守卫判定——home 任务 `owningTask.taskCwd === botHomePath(botId)` 且命令 cwd 在 home 内，信任开启且 home 形状安全时任何 cwd。此处只保留 `agent_tool` 的数据目录底线，不涉及命令。
  - `agentToolTouchesDataDir`（`:681-686`）的 `commandExemptDirs` 同样按 cwd 判定，不无条件扩。
  - 测试：workdir 任务写 home 仍被网关关键数据守卫拒绝；home 任务 / 信任模式可写自己的 home；agent_tool 的底线正反两侧。

**1C 租约 / 写拒绝**

- `packages/core/src/workdir/service.ts`
  - `ensureWriteLease` 识别 home 路径，返回 `{ key: home:{botId}, workdir: null }`；是否 `shared: true` 由调用方按引擎决定（内置共享、外部智能体独占）。
  - **`writeDenial` 保持 run 级只读语义，不加路径判定**（它没有路径参数，且 `checkPath` 在路径分支之前调用；按字面加“cwd != home 拒绝”会拒掉所有 workdir / workspace 写入）。
  - 路径感知的 home 写判定放在网关 `homeWriteDenial(identity, resolvedPath)`（1B）：`cwd:'home'` 的写任务及其子代理放行；turn / 只读任务 / workdir / workspace 任务 / 非 home 任务的子代理写 home 返回 `BOT_HOME_READ_ONLY`；`ensureWriteLease` 不承担这个判定。
  - `holdsLease` / `leaseTarget` 的 home 分支。
- `packages/core/src/dispatch/tasks.ts` / `orchestrator.ts` 的写任务启动：`cwd:'home'` 时 `ensureWriteLease(..., { shared: 内置引擎, pin: true })`；外部智能体 home 任务 `shared: false`；租约键 `home:{botId}`。
- 测试：`packages/core/test/unit/gateway-bot-home.test.ts`（新）、`packages/core/test/integration/workdir-lease`（补 home）、`packages/core/test/unit/sandbox-policy-bot-home.test.ts`（新）。
  - 三组路径测试：home 任务写 home 允许；workdir / workspace 任务写 home 拒绝；只读任务写 home 拒绝；home 任务的子代理写 home 允许，非 home 任务的子代理写 home 拒绝。

**1D 沙箱**

- `packages/core/src/sandbox/policy.ts`
  - `PolicyInput` 增加 `botHomePath: string`（或 `botHome?: { path, writable }`）。
  - `readWrite`：`cwd:'home'` 的写任务加入 home；其余不加。
  - `readOnly`：所有 run 加入 home（只读）。
  - `denyRead`：按 home 重开（deny-then-allow）；同时在 home 内重新 deny 默认敏感文件名 glob（`.env*`、`*.pem`、`*.key` 等），与 workdir 的 protect-rule globs 同款。**srt / Lima 内 srt 生效；WSL / Podman 是整目录挂载，逐文件 glob 不适用**——只保证 home 整体只读 / 读写，文档与验收按实际能力写。
- `packages/core/src/gateway/index.ts:1508` 构造策略时传入 home 路径。
- WSL / Lima / Podman：
  - WSL / Podman：确认 `packages/core/src/sandbox/wsl/mounts.ts` 从策略的 `readWrite` / `readOnly` 生成挂载；若 home 在数据目录内、被 denyRead 挡住，按 workspace / toolchains 同款重开。
  - Lima：`~` 同径挂载 + VM 内 srt（`packages/core/src/sandbox/lima/yaml.ts`），不是从策略推导挂载；验证 VM 内 srt 能看到 home 且写权限正确。
  - 为每个后端加策略级测试（不需要真实 VM；验证 mount plan / yaml 包含 home、读写角色正确；敏感 glob 只对 srt 断言）。
- `packages/core/src/skills/authoring-tools.ts:102`、`authoring.ts:361`、`wiki/source.ts:239` 的 `buildSandboxPolicy` 调用若类型新增必填字段：传当前 Bot 的 home 或改为可选；按最小改动选择，但不允许 home 在这些受控执行里被误写。

**并行**：1A（domain）与 1D（沙箱策略）可并行；1B / 1C 有文件交集（gateway / workdir service），顺序做或同一子代理做。

**验收**：定向网关 / 沙箱 / 租约测试；`pnpm --filter @kepcup/core typecheck`。

---

### Phase 2：任务语义（cwd / 默认 / 后台 / 相对路径 / ACP）

**目标**：`cwd:'home'` 全链路可用；无 workdir 默认 home；后台任务默认 home；相对路径跟随 task cwd；ACP 同步。

**2A `start_task` / TaskHost**

- `packages/core/src/tools/task-tools.ts`
  - `StartTaskInput.cwd` 加 `'home'`。
  - schema / 校验 / 错误文案加 home。
  - `writes` 描述：后台任务默认 home、允许 workspace、禁 workdir / worktree / glob 写域。
  - **home 任务不支持 glob 写域**：`cwd:'home'` + `writes: string[]` → `INVALID_INPUT`；`writes` 只支持 `true` / `false`。
- `packages/core/src/dispatch/tasks.ts`
  - `TaskHost` 的 `resolveCwd` 类型加 `'home'`。
  - `#startTask`：**后台写任务省略 cwd 时在调用 `resolveCwd` 前特判为 `'home'`**，即使 workdir 可用；显式 home / workspace 允许；显式 workdir、worktree、glob 写域拒绝。后台只读任务走普通默认（workdir 可用 → workdir，否则 home）。
  - `#retry`：后台写任务若原 `task_cwd` 是 home / workspace，按原 cwd 重试；原 cwd 是 workdir 的旧行直接 `INVALID_INPUT`（不静默改到 home，也不复用 workdir）。普通任务沿用原 cwd。
  - `cwdKind`：`view()` 的 `describeCwd` 支持 home。
  - `TaskView` / `task_cwd` 投影不变（path 存绝对路径）。
  - 同步 `tasks.ts` 里 glob 写域错误文案（`:1128`、`:2929`）的 `cwd: "workspace"` → `cwd: "home" / "workspace"`。
- `packages/core/src/dispatch/orchestrator.ts`
  - `resolveCwd`：`'home'` → `botHomePath`（只解析，不 ensure）；缺省 → workdir 可用 ? workdir : home；`'workspace'` → workspace。**后台写任务的默认 home 由 TaskHost 在调用前特判**，不要只靠 resolveCwd 的普适缺省；`TaskHost` 在启动任务时若解析出的 `cwd === botHomePath(botId)`，调用 `ensureBotHome`（读或写任务都需要目录存在）。
  - `#describeTaskCwd`：识别 home，`kind: 'home'`，`changes: null`。
  - `agentCwd` / 外部智能体会话 cwd 使用任务 cwd（已有）。
  - 写任务启动：内置 home 任务取 `home:{botId}` 共享租约；外部智能体 home 任务取独占；不取 shadow window（`beginTaskWindow` 要求 task_cwd 在 workdir 内，自然跳过）。
  - `clearToolOutputSpill` / 生成媒体仍走 workspace；home 任务产物需要保留时由任务自己写 home。
- `packages/core/src/tools/coding-tools.ts`
  - `CodingToolDeps` 增加 `taskCwdPath: string`（或 `baseDir`）；`baseDir = taskCwdPath`；bash cwd 用它。
  - 对话轮：传 workdir 或 workspace；任务：传 `task_cwd`。
  - 子代理工具（`buildSubagentResearchTools`）同样传父 run 的 task cwd。
- `packages/core/src/tools/index.ts` 的 `request_unsandboxed`（`:1150`）改用 `taskCwdPath`，不要再用 `workdirPath ?? workspacePath`。
- `apps/desktop/src/renderer/src/lib/features/tasks/TaskRunView.svelte`
  - `cwdKind === 'home'` 显示「Bot 文件夹」；`task-view.test.ts` 补 fixture / 断言。
  - i18n `task.run.home`（zh-CN / en-US）。
- `packages/core/src/gateway/index.ts` 相对路径基准同步（Phase 1B）。
- 测试：
  - `packages/core/test/integration/task-bot-home.test.ts`（新）：无 workdir 默认 home；有 workdir 默认 workdir；`cwd:'home'` 在绑 workdir 时仍写 home；`cwd:'workspace'` 相对路径在 workspace；**绑定 workdir + 后台写任务 + 省略 cwd → home**；home 任务 `request_unsandboxed` cwd = home；**首轮对话 / `bots.home.info` 不创建 home，首个解析出 cwd=home 的任务（读或写）创建 0700**。
  - `packages/core/test/integration/task-background-start.test.ts`（更新：默认 home、显式 workspace、禁 workdir、绑定 workdir 时仍 home）。
  - `packages/core/test/integration/workspace-tools.test.ts`（更新路径基准）。
  - `packages/core/test/integration/task-plan.test.ts` / `task-token-budget.test.ts` 的 `cwdKind` fixture 更新。

**2B ACP / 外部智能体**（以下为 D154 严格语义；信任模式默认开启，变体见 §6「补充 2」）

- `packages/core/src/agent/external/permission-bridge.ts`
  - `#roots`：`exempt` 加入本 Bot home（读；信任模式还要求 home 为已存在的真实目录）；`cwdRoots` 只在 cwd = home 时包含 home（写；home 形状不安全时不放入）。
  - `isolationFor`：`allowRead` 在 home 形状安全时加 home；**`AgentIsolation` 没有 `allowWrite` 字段**，写语义靠 `denyWrite` 与 cwd：
    - cwd = home：`denyWrite` 不包含 home，包含数据库 / 日志 / 备份 / toolchains / 技能目录；
    - cwd = workspace（数据目录内）：`denyWrite` 必须包含 home，防止 workspace 任务写 home（信任开启且形状安全时不包含）；
    - cwd = workdir（数据目录外）：`denyWrite` 已覆盖整个数据目录，home 自然只读。
  - `#pathVerdict`：home 读允许；home 写只在 cwd = home 时允许，其他 cwd 返回 reject / ask（按档位）。信任开启且网关 `allowed` 时任何 cwd / 档位允许；home 缺失的首个 trusted 写在网关 `ensure` 后重新确认信任再放行。
  - `unattendedCommandVerdict` 的 `exemptDirs` 加 home（读；信任模式要求形状安全）。
- `packages/core/src/agent/external/types.ts:101-110` 注释同步（`allowRead` / `exemptDirs` 仅在 home 形状安全——canonical == 词法且已存在真实目录——时包含 home；home 的写靠 cwd + denyWrite）。
- 测试：`packages/core/test/unit/permission-bridge.test.ts`（补 home）；新增 `isolationFor` 三种 cwd 的 `denyWrite` 断言；信任模式补 home 缺失首写 ensure 后放行、符号链接 / 缺失时 `allowRead` 不含 home。

**并行**：2A 与 2B 文件不相交（task/orchestrator vs external），可并行；2A 内部 task-tools / tasks / orchestrator / coding-tools 有调用关系，同一子代理做或按文件顺序。

**验收**：定向 task / gateway / coding-tools / ACP 测试；类型检查。

---

### Phase 3：全局提示词适配（用户明确要求）

**目标**：Bot 的全局提示词完整表达三层目录与 Bot Home 边界；不能只改工具描述。

**3A 内置引擎提示词**

- `packages/core/src/agent/context/system-prompt.ts`
  - `SystemPromptInput` 增加 `botHome?: { path: string }`。
  - 新增 `botHomeSection`，`section('bot_home', ...)`，顺序在 `section('workdir', ...)` 之后、`section('workspace', ...)` 之前（`buildSystemPrompt` 的段序 `:1375` 附近）。
  - `<bot_home>` 文案按设计 §7.1；**不列顶层条目**。
  - `<workspace>` 文案改为“对话临时区”，并说明相对路径基准跟随任务 cwd。
  - `SELF_MANAGEMENT_RULES` 加入“你的文件夹”，写明不是记忆 / 知识 / 凭据库。
  - `NOTES_RULES_TURN` / `NOTES_RULES_TASK` 加入“或 Bot 文件夹”。
  - **改写现有旧口径，不能只追加**：
    - `PLATFORM_RULES` 的 `:579`“读取 workspace 以外……”与 `:580`“处理 workdir 中的文件时以该目录为默认工作目录” → 相对路径基准 = 本次任务 cwd，home 附件可读，写 home 需 cwd:'home'；
    - `TURN_PLATFORM_RULES` 补默认 cwd 与三层目录边界；
    - `AGENT_PLATFORM_RULES` 的 `:1529`“默认只在工作目录（workdir；未绑定则 workspace）内操作” → “本次任务 cwd（workdir / home / workspace）”；
    - 项目组规则补“每个 Bot 的 home 私有，项目 workdir 共享”。
  - `buildRunVolatileContext` 不新增 home（home 路径稳定，留在 system；不列条目，保 prompt cache）。
- `packages/core/src/agent/context/system-prompt.ts:1829-1848`（ACP 版）
  - `AgentRunContextInput` 增加 `botHome` **与 `taskCwd` / `cwdKind`**；`<bot_home>` 段；`<workspace>` 文案按本次任务执行根说明，不再固定“你的工作目录就是这个 workspace”。
- `packages/core/src/agent/subagent.ts:150-170`
  - `buildSubagentSystemPrompt` 增加 `cwd` / `cwdKind`；home 任务的子代理以 home 为只读工作目录，不再固定 workdir。
- `packages/core/src/dispatch/orchestrator.ts`
  - 构建 `buildSystemPrompt` / `buildAgentRunContext` 时传入 `botHomePath`（identity.botId 非空时）与任务 cwd / cwdKind；精简装配缺省 undefined，段整段省略（现有测试不炸）。
- `packages/core/src/dispatch/tasks.ts`
  - `buildTaskBriefSegment` 增加 `cwdKind` 参数（workdir / home / workspace），由 TaskHost 从 `task.task_cwd` 与各根比较得出；简报按类型说明执行根。同步 `docs/dev/04-agent-runtime.md:497` 的示例。
- `packages/core/src/agent/context/conversation.ts` 若有触发段目录说明，同步；没有则不动。
- 测试：
  - 提示词快照 / 单测：`<bot_home>` 在 `<workdir>` 后、`<workspace>` 前；不含顶层条目；`SELF_MANAGEMENT_RULES` 含“不是记忆库”；`NOTES_RULES` 含“Bot 文件夹”；ACP 版含 `<bot_home>` 与任务 cwd。
  - 旧口径断言：`PLATFORM_RULES` / `AGENT_PLATFORM_RULES` / 子代理 / `send_message` / `request_access` 不再出现“否则 workspace”“相对路径以 workdir 为基准”等旧句。
  - `packages/core/test/integration/prompt-cache.test.ts`：两次构建前缀逐字节相等（home 路径稳定、不列条目）。

**3B 工具描述**

- `packages/core/src/tools/task-tools.ts`：`start_task` 描述加 `cwd:'home'`、默认规则、后台规则（Phase 2A 已改代码，这里补文案）。
- `packages/core/src/tools/index.ts` / `coding-tools.ts`：相对路径 / 工作目录描述加 home；`request_access`（`:982/984`）改为任务 cwd 基准；`send_message`（`:554/572`）附件可读 home。
- `packages/core/src/tools/index.ts` 的 `acquire_workdir_write` 描述：明确 home 不需要这个工具，写 home 用 home 任务。
- 测试：工具描述快照（若有）。

**3C 后台事务提示词**

- `packages/core/src/agent/context/system-prompt.ts:BACKGROUND_CONTEXT_*`：后台写任务默认 home（即使绑定 workdir）、允许 workspace、禁 workdir。
- `packages/core/src/dispatch/tasks.ts` 的后台任务简报同步。

**并行**：3A 与 3B / 3C 文件有交集（system-prompt / task-tools），建议 3A 一个子代理，3B/3C 另一个但等 3A 的接口定型；或同一子代理顺序做。提示词快照测试与代码同阶段。

**验收**：提示词快照全绿；`pnpm --filter @kepcup/core test -- system-prompt`（按实际测试名）；类型检查。

---

### Phase 4：RPC + UI「文件夹」tab

**目标**：用户可查看 / 打开 / 清空 Bot Home；删除预览显示占用；设置目录不误报。

**4A core RPC**

- `packages/core/src/rpc/bindings.ts`
  - `'bots.home.info'`：`botHome.info(botId)`；Bot 不存在 → `NOT_FOUND`。
  - `'bots.home.clear'`：`botHome.clear(botId)`；`confirm !== true` → `INVALID_INPUT`；运行中的 home 任务 → `BOT_HOME_BUSY`；home 不存在 → no-op。
  - 团队权限拆分：`bots.home.info` 走“能看到该 Bot”的可见性；`bots.home.clear` 走 `bot-edit`（私有仓 method-policy 跟进）。
- `packages/core/src/start.ts` 装配 `domain.botHome`。
- `packages/core/src/domain/lifecycle.ts`
  - `deletionPreview` 加 `homeBytes` / `homeFiles` / `homeTruncated`（复用 `BotHomeService.info` 的扫描，截断时近似；`BOT_HOME_INVALID` 时降级为 0 并标 truncated，不阻塞删除）。
- 测试：`packages/core/test/unit/bot-home-service.test.ts`（新）、`packages/core/test/integration/bot-home-rpc.test.ts`（新）、`packages/core/test/unit/lifecycle-deletion-preview.test.ts`（新或更新）。

**4B desktop UI**

- 新增 `apps/desktop/src/renderer/src/lib/features/right-panel/BotHomeTab.svelte`：
  - `bots.home.info` 加载；路径复制；刷新；打开目录（`window.kepcup.openPath`，仅桌面；web / 移动端隐藏）；清空（Dialog 二次确认，`bots.home.clear`）。
  - 摘要 + 顶层条目列表 + 空状态 + truncated 提示 + `BOT_HOME_BUSY` / `BOT_HOME_INVALID` 错误提示。
  - Bot id 变化重载；清空后刷新。
- `RightPanel.svelte`
  - `PANEL_TABS` 加 `files`（`Folder` 图标）；顺序固定为详情 / 组件 / 任务 / 便签 / 文件夹（私聊第五项；非私聊无便签，是第四项）。
  - `TAB_LABEL_KEYS` 加 `files`；渲染分支 `<BotHomeTab botId={bot.id} />`。
- `panel-tab-persist.ts`：`PANEL_TAB_IDS` 加 `'files'`；单测更新。
- i18n：`zh-CN.ts` / `en-US.ts` 加 `botHome.*`、tab 标签、`BOT_HOME_READ_ONLY` / `BOT_HOME_BUSY` / `BOT_HOME_INVALID` 错误文案（按 `errorCode` 取）。
- 删除预览 UI：`ContactsSection.svelte`、`RetireBotButton.svelte`、`RightPanel.svelte` 显示 `homeBytes` / `homeFiles`（`homeTruncated` 时显示「约」）。
- `contacts.svelte.ts` 删除预览类型加字段。
- 测试：优先用纯函数 / store 测试覆盖 `BotHomeTab` 的数据整形与错误分支（仓库没有现成 Svelte render harness，不要为此引入新依赖）；`panel-tab-persist.test.ts` 更新；删除预览测试更新。
- e2e：`apps/desktop/test/e2e/bot-home.spec.ts`（新）：打开 tab、显示路径 / 占用、清空确认、空状态；桌面 open 按钮存在（不实际打开系统窗口）。

**4C 设置目录**

- `packages/shared/src/settings-catalog/coverage.ts` 已加排除；跑 `settings-catalog.test.ts` / `settings-adapters-coverage`（无新设置条目，不应失败）。

**并行**：4A（core RPC）与 4B（UI 组件骨架）可并行；4B 依赖 4A 的 schema，但可按 Phase 0 的契约先写。

**验收**：定向 RPC / 组件测试；`pnpm --filter @kepcup/desktop typecheck`；e2e。

---

### Phase 5：生命周期、文档、全量验收

**目标**：收口所有文档、删除 / 移交 / 模板边界、全量测试。

**5A 生命周期**

- `lifecycle.deleteBot` 现有删除 `bots/{id}` 已覆盖 home；补测试：
  - 删除 Bot 后 home 不存在；
  - 删除对话后 home 保留；
  - 删除预览含 home 大小；
  - 归档 / 移出项目组不动 home。
- `BotHomeService.clear` 与活动 home 任务的互斥测试。

**5B 文档同步**

已在本轮完成设计文档；实施时核对代码与以下文档一致，发现偏差补文档（只写新方案）：

- `docs/design/67-bot-home.md`
- `docs/design/README.md`（索引 / D154）
- `docs/design/03-bot.md`、`06`、`08`、`10`、`11`、`13`（含 ACP 段）、`19`、`28`、`30`、`37`、`42`、`48`、`56`、`59`、`66`
- `docs/design/02-execution.md`、`docs/dev/02-architecture.md`、`docs/dev/04-agent-runtime.md`
- `docs/dev/03-data-model.md`：零迁移，如有需要只加“无新表”说明
- `docs/dev/PROGRESS.md`：阶段记录
- `docs/dev/DEVIATIONS.md`：实施偏差
- 收口前用 `rg` 搜旧口径：`否则 workspace`、`只能写.*workspace`、`相对路径以 workdir 为基准`、`cwd = workdir 否则 workspace`、`allowWrite`（AgentIsolation），逐条确认已改或明确不适用。

**5C 全量验收**

- `pnpm --filter @kepcup/shared build`
- `pnpm test`（只在收口跑一次）
- `pnpm --filter @kepcup/core typecheck`、`pnpm --filter @kepcup/desktop typecheck`、`pnpm --filter @kepcup/shared typecheck`
- `pnpm schema:generate:check`、`pnpm schema:parity`（零迁移应不变）
- e2e：`apps/desktop/test/e2e/bot-home.spec.ts`，以及现有任务 / 工作目录 / 提示词相关 e2e 回归。
- 手动验收清单（设计 §12 逐条）。

**阶段提交**：`feat(core): ...` / `feat(desktop): ...` / `docs(design): ...`；最后可合并为一个 feature commit 或按阶段保留。不 push。

## 5. 测试矩阵（至少覆盖）

| 层 | 测试 | 关注点 |
|---|---|---|
| paths | `paths` 单测 | `botHomePath` 唯一来源、0700、`assertPath` |
| shared | `rpc-methods` / `settings-catalog` | 新 RPC schema、`cwdKind: 'home'`、错误码、排除表 |
| gateway | 新 `gateway-bot-home.test.ts` | 本 Bot 读 / 写、其他 Bot 拒绝、home 符号链接、硬链接、`.git`、敏感文件、相对路径基准 |
| sandbox | 新 `sandbox-policy-bot-home.test.ts` | srt readWrite/readOnly、denyRead 重开、敏感 glob；WSL/Lima/Podman mount plan / yaml |
| lease | `workdir-lease` 补例 | `home:{botId}` 内置共享 / 外部智能体独占、同文件认领、cancel 释放 |
| task | 新 `task-bot-home.test.ts` | 默认 home、绑 workdir 默认 workdir、后台写任务绑 workdir 仍 home、`cwd:'home'` 写、`cwd:'workspace'` 基准、retry |
| ACP | `permission-bridge.test.ts` 补例 | 读 home、cwd=home 可写、workspace cwd 的 `denyWrite` 覆盖 home、isolationFor |
| prompt | `system-prompt` / `prompt-cache` | `<bot_home>` 位置 / 内容、SELF_MANAGEMENT、notes、PLATFORM/AGENT 旧口径、ACP task cwd、前缀稳定 |
| RPC | 新 `bot-home-rpc.test.ts` | info / clear / busy / confirm / NOT_FOUND / homeTruncated |
| UI | `BotHomeTab` 纯函数 / store 测试 | 加载、空状态、truncated、清空确认、错误分支 |
| lifecycle | 新 `lifecycle-deletion-preview.test.ts` / 删除测试 | home 随 Bot 删除、随对话保留、`homeBytes` / `homeFiles` / `homeTruncated` |
| e2e | `bot-home.spec.ts` | tab、路径、占用、清空、空状态 |

## 6. 进度与决策

> 执行代理在每阶段完成后在此追加：阶段、commit、测试命令与结果、决策 / 偏差、遗留。

### Phase 0

- 状态：完成（2026-12-11）
- Commit：`e8bd57d4` `feat(shared,core): D154 Bot Home 契约与路径/租约键基础`
- 测试：
  - `pnpm --filter @kepcup/shared build`（通过）
  - `node scripts/run-tests.mjs run packages/shared/test/unit/bot-home-contracts.test.ts packages/shared/test/unit/settings-catalog.test.ts packages/core/test/unit/paths.test.ts packages/core/test/unit/workdir-lease.test.ts`（4 文件 / 97 例通过）
  - `pnpm --filter @kepcup/shared typecheck`、`pnpm --filter @kepcup/core typecheck`（通过）
- 决策 / 偏差：
  - `botsDeletionPreviewOutputSchema` 的 `homeBytes` / `homeFiles` / `homeTruncated` 从 Phase 0 移到 Phase 4：契约、core 实现与 UI 同一次提交，避免共享契约先落地导致 core 类型检查失败或写占位值。
  - settings-catalog 的 `bot-panel-tab: files` 排除条目同样移到 Phase 4，与真实 tab 同时落地；Phase 0 不引入测试侧假扫描。
  - 路径 helper 只解析、不创建；realpath / 0700 守卫归 `BotHomeService`（Phase 1）。
  - 私有仓 `apps/team-server` 的 method-policy 拆分按用户指示不在公开仓修改，见下方遗留。
- 遗留：team-server method-policy 需在私有仓单独跟进——`bots.home.info` 按「能看到该 Bot」的可见性放行（只读查看）、`bots.home.clear` 归 `bot-edit`。公开 CI 不含 team，不影响公开验收。

### Phase 1

- 状态：完成（2026-12-11）
- Commit：`185239e7` `feat(core): D154 Bot Home 访问控制与沙箱策略`
- 测试：
  - 定向 16 文件 / 308 例通过（bot-home-service / gateway-bot-home / workdir-home-lease / approvals-bot-home / sandbox-policy-bot-home / paths / workdir-lease / gateway-check-path / gateway-read-only / coding-tools-wrap / permission-bridge / policy / wsl-mounts / lima-setup / workspace-lease / approvals）
  - `pnpm --filter @kepcup/core typecheck`（通过）
- 决策 / 偏差：
  - 相对路径基准（coding-tools / bash / `request_unsandboxed` / `gateway.exec` 的 task cwd）并入本阶段，避免「网关用了 task cwd、工具仍用 workdir」的半套语义；Phase 2 只补 `start_task` / TaskHost / 默认 / retry / cwdKind / ACP。
  - Bot Home 的 `.env.example` 与其它 `.env*` 一样读写拒绝（不用 workdir 的模板放行）；凭据只走设置 / keystore。
  - 沙箱敏感名能力如实：读侧 glob 在 srt（macOS / Linux）生效；写侧逐文件 glob 仅 macOS 宿主 srt 生效（srt 0.0.78 在 Linux 丢弃 glob 形式的 `denyWrite`）；Lima / WSL / Podman 只有整目录 ro/rw。设计 67 §5.3 / §12-4 与设计 10 已同步。
  - `ensureBotHome` 仅由任务启动路径调用（Phase 2 接 orchestrator `#startTask`），`checkPath` / `resolveCwd` / 对话轮不创建。
  - `holdsLease` 增加 home 分支；`isInsidePath` 下沉到 `infra/paths.ts`，消除 domain → sandbox 反向依赖。
- 遗留：无（team-server method-policy 见 Phase 0 遗留）。

### Phase 2

- 状态：完成（2026-12-11）
- Commit：`3a24f9ad` `feat(core): D154 任务 cwd 语义与 ACP home 访问`
- 测试：
  - 全量 core：653 files passed / 2 skipped；7272 tests passed / 44 skipped / 0 failed
  - desktop：task-view / task-run-view / locales 共 105 例通过；desktop 全量 2143 例通过
  - `pnpm --filter @kepcup/core typecheck`、`pnpm --filter @kepcup/desktop typecheck`（0 errors / 0 warnings）
- 决策 / 偏差：
  - 后台写任务默认 home 的特判在 `TaskHost.start` 调 `resolveCwd` 之前完成；后台只读任务走普通默认。
  - home 不支持 glob 写域：除显式 `cwd:'home'` 的早退检查外，`resolveCwd` 之后再按解析出的 cwd 拒一次（覆盖省略 cwd + 无 workdir）。
  - retry 只认原 cwd 为 home / workspace 的后台写任务；workdir / null / 其他一律 `INVALID_INPUT`，不静默改 home。
  - `ensureBotHome` 唯一调用点在 orchestrator `#startTask`（任务启动路径），失败 settle failed。
  - 无沙箱模式：confined 命令与已批准 `request_unsandboxed` 仅在 owning home 写任务且命令 cwd 在 home 内时豁免数据目录底线；workdir / workspace 任务仍拒绝。
  - ACP：home 目标先走网关 `checkPath`（把 canonical 目标重挂回词法 home 路径以命中 realpath 前守卫），读恒允许、写只在 cwd=home 按档位；workspace cwd 的 `denyWrite` 覆盖 home。
  - UI：`cwdKindLabelKey` 纯函数映射四值；`task.run.home` 双语。
- 遗留：无。

### Phase 3

- 状态：完成（2026-12-11）
- Commit：`ac4a39ab` `feat(core): D154 全局提示词与任务简报适配`
- 测试：
  - 定向 16 文件 / 217 例通过（含 `bot-home-prompt` 25 例、`prompt-cache` 5 例）
  - 回归 4 文件 / 53 例、提示词相关 11 文件 / 171 例、wiki 文件来源预检 7 例通过
  - `pnpm --filter @kepcup/core typecheck` 通过
- 决策 / 偏差：
  - `<bot_home>` 放在 `<workdir>` 后、`<workspace>` 前，只放稳定路径与边界，**不列顶层条目**、不进 `<run_context>`，prompt cache 前缀稳定。
  - 对话轮与任务分别表述相对路径基准：对话轮 = 绑定 workdir（未绑定 workspace）；任务 = 各自 cwd（workdir / home / workspace）。workspace 读写不需要授权（只在 cwd 与 workspace 之外才请求授权）。
  - “后台默认 home”一律限定为“后台写任务”；后台只读任务按普通默认。
  - 任务简报 `cwd_kind` 保持三值；worktree 树根归为 workdir，正文另标“隔离工作树（worktree）”。
  - wiki 相对 file ref 在登记时解析为绝对路径（工具入口与反思建议入口一致），避免入库 job 按错误根解析。
- 遗留：`docs/design/08-workdir.md:51` 等处旧口径留待 Phase 5 文档同步；子代理 worktree 标签与任务简报的“隔离工作树”措辞可在 Phase 5 统一。

### Phase 4

- 状态：完成（2026-12-11）
- Commit：`18e9e1ca` `feat(core,desktop): D154 Bot 文件夹 RPC、文件夹 tab 与删除预览`
- 测试：
  - shared/core 4 文件 / 77 例通过（bot-home-contracts / settings-catalog / lifecycle-deletion-preview / bot-home-rpc）
  - desktop 4 文件 / 19 例通过（bot-home / panel-tab-persist / delete-preview-home / locales）
  - e2e `bot-home.spec.ts` + `right-panel-tabs.spec.ts` 3 passed
  - shared / core / desktop typecheck 通过（svelte-check 0 error / 0 warning）
- 决策 / 偏差：
  - `bots.deletionPreview` 的 home 字段与 `bot-panel-tab: files` 排除条目在本阶段落地（与真实 tab 同次提交），补齐 Phase 0 的推迟项。
  - 删除预览：home 不存在也标 `homeTruncated=true`（设计 §9 的“没有可确认占用”口径）；`BOT_HOME_INVALID` / 其他异常降级 0/0/true 并 warn，绝不阻塞删除。
  - `bots.home.info` 读不创建目录；未知 Bot NOT_FOUND；clear 的 `confirm:true` 由 zod 保证，`BOT_HOME_BUSY` 原样冒泡。
  - UI：tab 顺序详情 / 组件 / 任务 / 便签 / 文件夹（便签仅私聊）；非私聊顺序由 `visiblePanelTabs` 纯函数钉住；“打开目录”仅桌面（`window.kepcup.openPath`），web 隐藏。
  - e2e 预置 home 文件验证摘要 / 条目 / 清空成功（不只空态）。
- 遗留：私有仓 team-server method-policy 跟进（`bots.home.info` 可见性只读、`bots.home.clear` 归 `bot-edit`）；5C 复核实证 policy 测试 + typecheck 双失败（缺这两个方法的归类），确定性失败，按用户决定在私有仓处理；公开仓不引用私有路径。

### Phase 5

- 状态：完成（2026-12-11）
- Commit：① `017da938` `fix(core): 对话轮提示词不再点名 acquire_workdir_write`；② `docs(test): D154 生命周期边界测试与文档收口`（提交见 `git log`）
- 测试：
  - 全量 `pnpm test` 三次：第一次（1145 文件 / 13111 例）2 例失败——闭源 `team-server` method-policy（缺 `bots.home.info` / `bots.home.clear` 归类）与 `workdirs` 提示词回归（Phase 3 的对话轮规则点名 `acquire_workdir_write`）；修复后第二次仅剩 `team-server` 与 `ssh-broker` ProxyJump 一例超时（单跑 32/32，负载偶发）。最终 HEAD 第三次（1146 文件 / 13114 例）：公开包 13067 passed / 45 skipped，仍仅剩 `team-server`（用户接受的私有仓遗留）与同一 `ssh-broker` 偶发。
  - e2e：`bot-home.spec.ts` 2 例 + `right-panel-tabs.spec.ts` 1 例 + `tasks.spec.ts` 5 例 + `workdirs.spec.ts` 2 例，全部通过。
  - `pnpm --filter @kepcup/{shared,core,desktop} typecheck` 全部通过（svelte-check 0 errors / 0 warnings）。
  - `pnpm schema:generate:check` OK（4 files / 114 frozen hashes）；`pnpm schema:parity` 全部 OK（main / runs / memory / wiki + PG），零迁移。
  - 5A 生命周期测试 6 例：删除对话保留 home、移出项目组保留 home、删除 Bot 删除 home、模板导出不含 home、归档 / 只读不触碰 home、移交不盘点不复制 home。
- 决策 / 偏差：
  - 设计 67 / README 状态改为「已实施」；design 02 / 03 / 06 / 08 / 10 / 11 / 12 / 13 / 19 / 28 / 30 / 37 / 42 / 48 / 56 / 59 / 66 与 dev 02 / 03 / 04 的旧口径逐条按代码修正；新增 PROGRESS D154 小节与 DEVIATIONS DEV-170。
  - 文档只写最终方案，不保留「旧 workspace 默认」等历史口径；「后台写任务只能 home / workspace」「home 无影子检查点」「home 写仅 cwd:'home'」等真实限制保留。
  - 全量首跑发现 Phase 3 的对话轮提示词点名字符串导致 `workdirs.test.ts` 回归：从 `TURN_PLATFORM_RULES` 删除 `acquire_workdir_write` 提及（任务版 / 工具描述保留），复审通过后二次全量确认。
- 遗留：闭源团队服务器 method-policy 未改（`bots.home.info` 可见性只读、`bots.home.clear` 归 `bot-edit`）；5C 复核实证为 **policy 测试 + typecheck 双失败**（缺这两个方法的归类），确定性失败，按用户决定在私有仓跟进，公开仓不改。

### 补充：启动补齐（2026-12-11）

- 状态：完成（2026-12-11）
- 需求：产品负责人要求“所有 bot 都要有自己的 home，就用原来的默认工作路径，如果缺少，启动时就自动补充”。
- 决策：
  - 路径不变（`botHomePath` = `{dataHome}/bots/{botId}/home/`）；不搬迁旧 workspace 内容，home 从空目录开始。
  - 启动时对 `bots.listActive()` 的每个 Bot 幂等补齐：缺少则创建（0700），已存在保持内容与权限不变；单个 Bot 失败（home 被替换成符号链接、父目录是符号链接、路径是普通文件等）只记录失败，不跟随符号链接、不删除 / 覆盖任何东西，不阻塞启动。
  - `ensure` 在 `mkdir` 前增加父链守卫：逐级 `lstat` `paths.home` 之下的已存在组件（`bots/`、`bots/{botId}/`），任一级是符号链接或非目录即 `BOT_HOME_INVALID`，在创建任何东西之前拒绝（`paths.home` 自身由 `resolvePaths` 规范化，不检查）；缺失组件允许，由 `mkdir` 建成真实目录。检查与 `mkdir` 之间的 TOCTOU 残余风险不在本期解决。`assertPath` 的最终守卫保持不变。
  - 运行时新建的 Bot 仍只在首个 `cwd = home` 任务启动时懒创建；对话轮 / `bots.home.info` 不创建。这是对 Phase 2「任务启动时创建」的补充，不扩散创建入口；无 RPC / UI / 数据库迁移。
  - 不写审计：启动维护不是用户操作。
- 实现位置：
  - `packages/core/src/domain/bot-home.ts`：`BotHomeService.backfill(botIds)`，返回 `{ created, existing, failed: Array<{ botId, code, message }> }`。
  - `packages/core/src/start.ts`：`createCoreServices` 在 `services.executorsArmed = true` 之前调用；成功 info（Bot 数 / created / existing）、失败逐条 warn，整段 try/catch 不阻塞启动。
- 测试：
  - `packages/core/test/unit/bot-home-service.test.ts`：缺失创建 0700、已存在内容 / 权限不变、符号链接与普通文件 failed 且目标未动、`bots/` / `bots/{botId}/` 父目录符号链接与普通文件父目录在创建前被拒（`ensure` 抛错、`backfill` 记 failed；符号链接用例断言外部目标无新目录，普通文件用例断言文件保留）、第二次 created=0、空数组 no-op。
  - `packages/core/test/integration/bot-home-startup.test.ts`：同一 home / keystore 重启后 bot1 的 home 内容不变、bot2 的 home 已创建且 0700 且为空目录（不搬迁 workspace）、`bots.home.info` 两者 exists=true；deleted 占位 Bot 重启后仍不创建 home。
  - `node scripts/run-tests.mjs run packages/core/test/unit/bot-home-service.test.ts packages/core/test/integration/bot-home-startup.test.ts packages/core/test/integration/bot-home-rpc.test.ts packages/core/test/integration/task-bot-home.test.ts packages/core/test/integration/bot-home-lifecycle.test.ts`（5 文件 / 65 例通过）；`pnpm --filter @kepcup/core typecheck`、改动文件的 eslint / prettier 通过。

### 补充 2：信任模式（2026-12-11）

- 状态：完成（2026-12-11）
- 需求（产品负责人确认）：新增全局安全设置 `botHomeTrusted`，含义「Bot 文件夹内自由操作」，**默认开启**；用户可关闭。开启时该 Bot 的**所有 run**（对话轮、只读任务、workdir / workspace 任务、子代理）都可直接读写**自己的** home，文件工具不弹授权卡，home 内的敏感文件名（`.env*`、`*.pem`、`*.key`、`id_rsa*` 等）与 `.git` 控制文件也放行。关闭时回到 D154 的严格语义（只有 `cwd:'home'` 写任务可写；对话轮 / 只读任务 / 其他 cwd 任务写 home 返回 `BOT_HOME_READ_ONLY`；敏感文件名读写拒绝；`.git` 控制文件走授权）。
- 决策：
  - 边界不变：home 的 `assertPath` 词法 + realpath 守卫、启动补齐的父链守卫、其他 Bot 的 home 永远拒绝、应用数据目录红线（数据库 / 日志 / 备份 / toolchains / skills）、外部硬链接拒绝、SSH 围栏、密钥不进数据库 / 日志 / 审计。`cwd:'home'` 的**写任务**之间写 claims / `WRITE_CLAIMED` 照常；信任新增的写入者（对话轮 / 只读任务 / 其他 cwd 任务，含 `writes:false` 的 home 任务）不持租约、不参与 claims，是 **last-writer-wins**（与 shell 写入同级，Bot 自行协调）。
  - home 内的符号链接解析到 home 之外时**不享受信任**：`trustedHome` 要求词法路径在 home 内且 resolved 也在 home 内，按解析后的真实路径走原规则；非 Windows 用 resolved 与 home 的**精确大小写**比较，大小写不同的 sibling 不继承信任。home 缺失时没有内部链接：trusted 写进入 home 分支并调用 `ensure`（父链守卫 + 0700），只对写生效、读不创建，失败仍 `BOT_HOME_INVALID`。
  - shell 仍走沙箱，不做免沙箱执行。信任时内置引擎的沙箱策略把 home 对所有 run 设为 `readWrite`，并跳过 home 的 protect globs（读和写）；关闭时维持原策略。srt 内置的 `.git/config` / hooks 强制 deny 不要求绕过（文件工具在宿主侧放行）。
  - ACP / 审批：信任时 `isolationFor` 只在 cwd 位于数据目录内（home / workspace）时不把 home 放进 `denyWrite`；cwd 在数据目录外（workdir）仍保留整个数据目录的 `denyWrite`（不能把 wiki / 其他 Bot 目录变成可写）。**所有 home 豁免（ACP `allowRead` / `exemptDirs` / `denyWrite` 放宽 / 命令豁免、审批 `exemptDirs`）都要求 home 形状安全**：`canonicalPath(botHomePath) === botHomePath` 且 `lstat` 是已存在的真实目录（home 缺失 / home 或父链符号链接即不豁免）。权限桥在**网关返回 `allowed` 且 home 形状安全**时放行 home 写（任何 cwd / 档位；缺失 home 的首个 trusted 写在网关 `ensure` 后重新确认），命令工作目录与参数豁免含 home。外部智能体自身原生沙箱可能仍拒绝 home 写——如实记录，不承诺“一定可写”。
  - 审批：无人值守 / 自动批准的数据目录底线把本 Bot 的 home 视为豁免目录（命令与 `agent_tool` 都适用，不再要求 `owningTask.cwd = home`）；不改变“沙箱外执行仍需确认 / 灾难命令守卫”。
  - 提示词与工具描述：`<bot_home>` 信任时多一句「用户已允许你在自己的文件夹内自由操作：任何对话轮或任务都可以直接读写、整理这里的文件，不需要再申请授权。」；内置平台规则（对话轮 / 任务）、ACP `AGENT_PLATFORM_RULES` / `<access>` 档位文案、`request_access` / `acquire_workdir_write` 描述同步切成信任口径，关闭时全部逐字节不变。ACP session prompt 的信任值由 orchestrator 从 settings 传入。子代理提示词不渲染 `<bot_home>`，但其执行根标签改为「Bot 文件夹（研究任务）」，不再宣称只读。
- 实现位置：
  - `packages/shared/src/domain/types.ts`（`settingsSchema.botHomeTrusted`，默认 `true`）、`packages/shared/src/rpc/methods.ts`（`settingsUpdateInputSchema.botHomeTrusted`）。
  - `packages/shared/src/settings-catalog/items.ts`：`general.bot-home-trust`（global、`write('user-only')`、`card: 'field-editor'`、`store.generic` paths `['botHomeTrusted']`、锚点 `general-bot-home-trust`）。
  - `apps/desktop/src/renderer/src/lib/features/settings/GeneralSection.svelte`：root 列表新增带 `data-settings-anchor="general-bot-home-trust"` 的区块，渲染 `SettingsCatalogFields itemIds={['general.bot-home-trust']}`。
  - `packages/core/src/gateway/index.ts`：`GatewayDeps.botHomeTrusted`、公开 `botHomeTrusted()`、`checkPath` 的 `trustedHome`（词法在 home 内 + resolved 在 home 内或 home 缺失才读设置；非 win32 精确大小写）、写分支跳过 `writeDenial` / `writeOutOfDomain` 但保留 claims、home 分支跳过 protect / `homeWriteDenial` / `.git` 控制文件但保留硬链接拒绝、trusted 写到缺失 home 时调用 `ensure`、exec 策略传 `trusted`、confined / unsandboxed 数据目录豁免。
  - `packages/core/src/sandbox/policy.ts`：`PolicyInput.botHome.trusted`；trusted 时 home 对所有 run 进 `readWrite` 且不产生 protect globs。
  - `packages/core/src/agent/external/permission-bridge.ts`：`AgentPermissionBridgeDeps.botHomeTrusted`、`Roots.trusted` / `Roots.homeShapeSafe`（`canonicalPath(botHomePath)` 与词法 home 精确相等且 `lstat` 为已存在真实目录；符号链接 / 父链符号链接 / 缺失即关闭信任与所有 home 豁免）、`isolationFor` / `#pathVerdict` / `#decideExec` / `#homeCommandExempt`；home 缺失的首个 trusted 写在网关 `ensure` 后由 `#pathVerdict` 重新确认信任。
  - `packages/core/src/permissions/approvals.ts`：`ApprovalsDeps.botHomeTrusted`；`#autoDecideSync` 的 `homeExempt` 在 trusted 且 home 形状安全时含本 Bot home；trusted 与 strict owning-task 两个分支都要求 home 形状安全（`canonicalPath === botHomePath` 且 `lstat` 为已存在真实目录），缺失 / 符号链接不加入。
  - `packages/core/src/start.ts`：`const botHomeTrusted = async () => (await settings.get()).botHomeTrusted === true;` 传给 gateway / approvals / ACP bridge。
  - `packages/core/src/agent/context/system-prompt.ts`（`botHomeBody` / `botHomeSection` / `SystemPromptInput.botHome` / `AgentRunContextInput.botHome`）与 `packages/core/src/dispatch/orchestrator.ts`（turn / task / ACP 三处传当前设置值；同一 run 只读一次 settings）。
- 测试：
  - 既有 D154 用例显式关闭信任：`approvals-bot-home` / `permission-bridge` 的 fixture 传 `botHomeTrusted: async () => false`，`task-bot-home` 在 `createTestStack` 后 `settings.update({ botHomeTrusted: false })`，`bot-home-claims` 的网关显式 false。
  - 新增 trusted 用例：gateway（turn / 只读任务 / workdir 任务 / 子代理写 home、敏感名读写、`.git` 控制文件、其他 Bot 仍拒、home 外仍只读、符号链接逃逸、外部硬链接、home 写任务之间 `WRITE_CLAIMED` 而 trusted turn / `writes:false` home 任务同路径 last-writer-wins、缺失 home 写触发 ensure 0700 / 读不创建、父链符号链接 `BOT_HOME_INVALID` 且外部无新目录、darwin 大小写 sibling 不信任、wiki / DB / logs / skills 与 SSH 围栏仍拒、沙箱策略全 run 读写且无 protect globs、真实 `write` 工具在 workdir 任务里创建运行时新建 Bot 的 home）；sandbox policy（trusted 全 run `readWrite` / 无 globs，WSL / Podman rw）；ACP（数据目录内 cwd 的 `denyWrite` 不含 home、workdir cwd 仍整个数据目录、home 写任何 cwd / 档位放行、命令豁免；home 符号链接或缺失时 `allowRead` / `exemptDirs` 不含 home、`denyWrite` 覆盖、信任关闭；home 缺失时首个 trusted 写由网关 `ensure` 0700 后权限桥重新确认信任并放行；不安全 home 作为 cwd 时 canonical target 不进入 `cwdRoots` / `allowRead`）；approvals（非 home cwd 的 unattended command / `agent_tool` 豁免 home，关闭时拒绝；home 缺失 / 符号链接时不豁免，创建后恢复）；prompt（trusted / strict 两套平台规则（含对话轮只读句、workspace 只读句、无授权 `<access>` 行）/ 工具描述 / 子代理标签；真实 orchestrator 下 `settings.update` 切 true/false 的 turn 提示词立即变化）。
  - 定向：`node scripts/run-tests.mjs run packages/core/test/unit/gateway-bot-home.test.ts packages/core/test/unit/sandbox-policy-bot-home.test.ts packages/core/test/unit/approvals-bot-home.test.ts packages/core/test/unit/bot-home-prompt.test.ts packages/core/test/unit/permission-bridge.test.ts packages/core/test/integration/task-bot-home.test.ts packages/core/test/integration/bot-home-claims.test.ts packages/core/test/integration/bot-home-lifecycle.test.ts packages/core/test/integration/bot-home-startup.test.ts packages/core/test/integration/bot-home-rpc.test.ts packages/shared/test/unit/settings-catalog.test.ts packages/core/test/unit/settings-adapters-coverage.test.ts packages/core/test/unit/settings-item-writes.test.ts apps/desktop/src/renderer/src/lib/features/settings-card/card-components.test.ts`（通过）。
  - `pnpm --filter @kepcup/shared build`、`pnpm --filter @kepcup/core typecheck`、`pnpm --filter @kepcup/desktop typecheck`（svelte-check 0 errors / 0 warnings）。
- 全量：`pnpm test` 1147 文件 / 13167 例，13012 passed / 154 skipped / 1 failed——唯一失败为闭源 `team-server` 的 `policy.test.ts`（缺 `bots.home.info` / `bots.home.clear` 归类，用户接受的私有仓遗留）；公开包 1140 文件全绿。
- 遗留：见下「后续小项」。零迁移、无新 RPC。

**补充 3：新建 Bot 创建即有 home（2026-12-11）**

- 状态：完成（2026-12-11）
- 需求：新建的 Bot 应处于完整正确状态；home 不再等首次写入 / 任务或下次启动。
- 实现：
  - `packages/core/src/domain/bots.ts`：`BotsService` 新增 `#botCreated: ((bot: Bot) => void) | null` 与 `attachBotCreatedHook(hook)`；`create()` 在 `getOrThrow(id)` 后调用钩子，并在 `BotsService` 内 try/catch + 可选 logger warn（钩子异常不影响创建）。所有建 Bot 路径（RPC / 模板导入 / 管家提议 / 移交新建 / `ensureButler`）都经 `BotsService.create`，因此都覆盖。钩子假设 Bot 行已提交——当前调用方都不把 `create` 放进事务；未来若支持事务，须在提交后调用钩子或在回滚时清理 home。
  - `packages/core/src/start.ts`：`botHome` 构造后 `bots.attachBotCreatedHook((bot) => { try { botHome.ensure(bot.id); } catch (error) { logger.warn(..., 'bot home creation on bot create failed'); } })`。启动 backfill 保留，覆盖钩子 attach 前创建的 Bot 与历史无 home 的旧 Bot；任务启动 / 信任写入 / 显式 `ensureBotHome` 仍是兜底。
- 测试：
  - `bot-home-rpc.test.ts`：新 Bot 创建后 home 立即存在、0700、空；`bots.home.info` 返回 `exists:true` / 0 文件；手工删除 home 后 `info` 仍不创建（保留 info 不创建语义）。`clear` 的 absent-home no-op 与删除预览的 absent 降级改为手工删除 home 后验证。
  - `task-bot-home.test.ts`：首个用例改为「Bot 创建即有空 home；对话轮 / info 不写入；cwd=home 任务以它执行」；legacy retry 用例改断言 home 仍为空；trusted 首次写入用例先手工删除 home，继续覆盖网关 ensure 兜底。
  - `bot-home-startup.test.ts`：重启前手工删除新建 Bot 的 home，继续验证「旧 Bot 无 home → 重启补齐」；已删除占位 Bot 同样先删除 home 再重启，验证不补齐。
  - `bot-home-lifecycle.test.ts` 模板 / 移交断言按「空 home」语义仍通过；e2e `apps/desktop/test/e2e/bot-home.spec.ts` 注释更新为「创建即有空 home」，空状态断言保留。
- 文档：design 67 §4 / §12-1 改为「Bot 创建时 ensure（0700）；启动补齐 / 任务启动 / 信任写入为兜底」；本小节；PROGRESS D154 段末一句。
- 全量复核（本改动后）：`pnpm test` 1147 文件 / 13167 例，13012 passed / 154 skipped / 1 failed——仍仅闭源 `team-server` 的 `policy.test.ts`（既有遗留）；公开包 1140 文件全绿。

**后续小项（未完，不阻塞）**：1) 跨 run 的 trust 缓存（目前同一 run 已用一份 settings 快照，跨 run 仍每次现读；home 路径外不读设置）；2) strict 黄金文案快照（现有断言覆盖关键句与逐字节关键段，但未做整段 golden）；3) 真实 `start.ts` 装配下的 gateway–approvals–ACP 端到端（当前 gateway 用真实 services + 生产 `ToolGateway`、审批 / ACP 用各自单测与真实 settings getter；`createCoreServices` 未公开 gateway 实例）。

### 补充 4：闭源 team-server method-policy 跟进（2026-12-12）

- 背景：D154 新增 `bots.home.info` / `bots.home.clear` 进入 `APP_METHODS`；闭源团队服务器的方法策略表按 `satisfies Record<AppMethodName, MethodRule>` 全量归类，未归类即 typecheck 失败 + `policy.test.ts` 确定性失败（Phase 0 / Phase 5 遗留）。
- 适配（私有仓内改动，公开仓无代码改动）：
  - `bots.home.info` → `guarded('botVisibility')`：能看到该 Bot 的成员只读查看（私聊可见性 / 项目名册同口径），看不到 `BOT_NOT_VISIBLE`。
  - `bots.home.clear` → `guarded('botOwner')`：bot-edit 面，与 `team.bots.update` 的 `requireOwnedBot` 同一归属口径；可见性行 owner 才可清空，只读成员可看不可清空，他人 Bot / 管理员共享 Bot 一律 `NOT_FOUND`（不泄露存在性）。
  - resolver 注释同步：`botOwner` 的职责从「外观写」扩为「Bot 写（外观 + 文件夹清空）」。
- 测试：`policy.test.ts` 新增「可见性只读概览 + owner-only 清空」用例（restricted / all 可见放行、不可见 `BOT_NOT_VISIBLE`、owner 放行、非 owner / 管理员共享 Bot `NOT_FOUND`）。
- 验证：`pnpm --filter @kepcup/team-server typecheck` 通过；`pnpm --filter @kepcup/team-server test` 51 文件 / 633 通过（23 skipped）。

## 7. 已知风险与实施注意

1. **相对路径基准是本期最容易出错的地方**：现有 `coding-tools` 的 `baseDir = workdirPath ?? workspacePath`，`checkPath` 的 `base = taskWorktree ?? boundWorkdir ?? workspace`。home 任务在绑定了 workdir 的对话里必须仍然以 home 为基准；否则会把文件写进用户目录。Phase 1 / 2 必须用测试钉住“绑定 workdir 时 `cwd:'home'` 的相对路径写 home，不写 workdir”。
2. **后台默认 cwd 有专门优先级**：`background && writes` 且省略 cwd → home，即使 workdir 可用；这个特判必须在 `TaskHost` 调 `resolveCwd` 之前，不能只靠 `resolveCwd` 的普适缺省。补“绑定 workdir + 后台写任务 + 省略 cwd → home”的测试。
3. **home 自身符号链接是安全边界**：`ensure` / `info` / `clear` / 网关都要跑 `assertPath`；home 被替换为指向 `wiki/`、其他 Bot home 或数据目录外的符号链接时 `BOT_HOME_INVALID`，不能 fallthrough 到 grants。
4. **`writeDenial` 不能按路径改**：它没有路径参数、且在 `checkPath` 路径分支之前调用；home 写判定必须放在网关 home 分支的 `homeWriteDenial(identity, resolvedPath)`。补“home 任务写 home 允许、workdir/workspace 任务写 home 拒绝、只读任务写 home 拒绝”。
5. **沙箱 deny-then-allow 顺序**：home 在 `paths.home` 内，必须先 allow 再 deny 其他部分；WSL / Podman 是挂载式，验证 mount plan 而不是 srt 规则；WSL / Podman 的逐文件敏感名 glob 不适用，文档与验收按实际能力写。
6. **租约键不是路径**：`home:{botId}` 不能与 workdir / grant 路径比较；`leaseKeysConflict` 的谓词要按 key 类型分支，不能把 `home:` 当相对路径。
7. **`clear` 与活动任务竞态**：clear 前查非终态 home 任务；查完到删除之间仍可能启动新任务（窗口极小）。加一次删除前复查；若仍有活动任务，返回 `BOT_HOME_BUSY`，不删除。不要用“先删再报错”。home 不存在时 no-op。
8. **提示词缓存**：`<bot_home>` 不列条目；home 路径稳定，放 system；不要放进 `<run_context>`（否则每次构建位置变化）。`prompt-cache.test.ts` 必须验证前缀稳定。
9. **提示词旧口径必须替换，不是追加**：`PLATFORM_RULES` / `AGENT_PLATFORM_RULES` / 子代理 / `send_message` / `request_access` 里“否则 workspace”“相对路径以 workdir 为基准”的旧句会与新的 cwd 语义冲突；Phase 3 用快照断言旧句不再出现。
10. **无人值守数据目录豁免**：`approvals.ts` 的 `exemptDirs` 只在 `owningTask.taskCwd === home` 时加入 home；不要无条件扩，否则 workdir / workspace 任务的沙箱外命令可触 home。
11. **团队版**：`bots.home.info` 按可见性、`bots.home.clear` 按 `bot-edit`；私有仓 method-policy 按此拆分。公开仓只保证 RPC 与 shared 契约，不要在公开仓引用私有路径 / 表名。
12. **删除 Bot 清理**：现有 `deleteBot` 删除 `bots/{id}` 已覆盖 home；不要新增第二个清理路径。测试要钉住“删除 Bot 后 home 不存在”。
13. **旧数据**：不迁移、不兼容。旧任务 `task_cwd` 可能指向 workspace / workdir；普通任务重试沿用原 cwd；后台写任务原 cwd 是 home / workspace 时沿用，原 cwd 是 workdir 时直接 `INVALID_INPUT`（不静默改到 home）。不写迁移代码，也不为旧任务保留 fallback 分支。

## 8. 交接给开发主代理的消息模板

见本轮对话最终回复中的「交接消息」；核心要求：

- 先读设计 67 与本文；
- 主代理只调度，不写业务代码；
- 每阶段：编码子代理 → 独立审查子代理 → 修正全部 P0/P1 → 阶段提交 → 下一阶段；
- 可并行多个子代理（文件不相交）；
- 决策按长期收益最大化，不停下来等用户；
- 无运营债务：不考虑旧数据、向后兼容、旧方案兜底；
- 阶段 5 全量 `pnpm test` 一次，完成所有验收。
