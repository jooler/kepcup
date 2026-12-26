# 67 Bot 文件夹（Bot Home）

> 状态：**已实施（2026-12-11）** · 决策：**D154**（含启动补齐与信任模式两个补充） · 执行方案：[todo/bot-home.md](../../todo/bot-home.md) · 实施记录与偏差见 [todo/bot-home.md §6](../../todo/bot-home.md#6-进度与决策) 与 [docs/dev/DEVIATIONS.md DEV-170](../dev/DEVIATIONS.md#dev-170-d154-bot-文件夹的实现偏差)
> 相关：[03 Bot](03-bot.md)、[06 隔离](06-isolation-and-storage.md)、[08 Workdir](08-workdir.md)、[10 沙箱](10-sandbox.md)、[11 存储](11-storage.md)、[13 权限](13-permissions.md)、[56 Bot 详情](56-task-steering-and-bot-detail-tabs.md)、[66 后台事务](66-bot-background-transactions.md)

## 1 问题

Bot 的长期资产目前只有记忆、Wiki、Skills 三类，都是平台托管的结构化数据；Bot 没有一个**由自己长期持有、可以自由组织文件**的工作目录。

现有 `workspace` 不是这个目录：

- 它是**按“Bot + 对话”**分配的：`bots/{botId}/workspaces/{conversationId}/`（[11 存储](11-storage.md)）。
- 绑定 workdir 后，它被降级为“临时脚本与中间产物”，相对路径与命令默认切到 workdir（`system-prompt.ts` 的 `<workspace>` 段）。
- 对话删除时它被一并删除（`domain/lifecycle.ts` 的 `#deleteConversationWorkspaces`）。
- 它不进 Bot 移交、不进模板导出，用户界面也看不到它。
- 同一个 Bot 在单聊、项目组、看板卡、Bot 间配对会话（`bot_direct`）里各有各的 workspace，互相不共享；委派里做的脚本 / 数据回到单聊就找不到了。

这与“Bot 是独立个体、与用户是合作关系”的定位不一致（D153 已把这条定位落到运行时语义）。Bot 需要一个**跨对话持久、由自己管理、用户可查看**的私有目录；用户指定的 workdir 是**用户的事务目录**，不是 Bot 自己的家。

## 2 决策

**D154：每个 Bot 有一个 Bot 文件夹（Bot Home）。**

- 路径：`{数据目录}/bots/{botId}/home/`（`botHomePath`）。
- 归属：该 Bot 私有；其他 Bot 不可访问；删除 Bot 时随 `bots/{id}` 整个目录删除。
- 生命周期：跨对话持久；删除对话、归档对话、移出项目组都不影响它。
- 默认执行根：**没有绑定 workdir 时，任务默认在 Bot Home 执行**；绑定 workdir 时，用户任务默认在 workdir，Bot Home 仍可读，任务可显式 `cwd: 'home'` 在其中写。**例外：后台写任务即使绑定了 workdir 也默认 home**（见 §6.1 / §6.2）。
- 管理权：Bot 自主组织文件；用户可通过 Bot 详情的「文件夹」tab 查看占用、打开目录、清空。
- 边界：Bot Home 是**工作文件**的家，不是记忆库、不是知识库、不是凭据库。长期事实仍走 `remember`，可复用流程仍走 Skill，领域知识仍进 Wiki；密钥 / 密码 / token 只进 keystore。

这不是把现有 workspace 改名，也不是用 Bot Home 替换 workspace。三个目录并存，职责不同：

| 目录 | 归属 | 用途 | 生命周期 | 默认 cwd |
|---|---|---|---|---|
| **Bot Home** | Bot | 脚本、工具、缓存、数据集、自我维护状态、长期草稿 | 随 Bot 删除 | 没有 workdir 时；后台写任务始终（即使有 workdir，见 §6.1） |
| **Conversation workspace** | 对话 | 宿主管理的附件副本、生成媒体、工具输出溢出、单次对话的临时产物 | 随对话删除 | 不默认；显式 `cwd: 'workspace'` |
| **Workdir** | 用户 | 用户的项目 / 事务目录，Bot 协助管理 | 用户决定 | 绑定且可用时 |

## 3 概念边界

### 3.1 Bot Home 是“工作文件的家”，不是“第二个大脑”

平台已有的长期存储各有唯一写入者与检索链路：

- 记忆：`bots/{id}/memory.db`，有 FTS / 向量索引、证据链、反思、移交复制。
- Wiki：`bots/{id}/wiki/`，有维护 loop、检索、入库审批。
- Skills：`bots/{id}/skills/`，有 git、导入 / 自写、执行沙箱。

Bot Home 里的文件**不参与**这些链路。Bot 在里面建一个 SQLite 管理自己的缓存、队列、索引，是允许的；但**不能**把用户事实、承诺、领域知识只写进这个 SQLite——平台检索不到、反思看不到、备份带不走、移交复制不了，用户也无法在记忆 / Wiki 面板里查看。提示词必须把这条边界写清楚。

### 3.2 Bot Home 不是用户数据的分区

Bot Home 是 **Bot 级**目录，不是“按用户 / 按项目”的目录。单用户桌面版没有歧义；团队版里一个 Bot 可能被多个成员使用，Bot Home 仍是同一个目录。因此：

- Bot Home 只放 **Bot 自己的运行资产**（工具、脚本、缓存、索引、草稿）。
- 不存放某个成员的用户数据；用户数据走该会话的记忆受众过滤与项目 / Wiki 的共享通道。
- 团队版：`bots.home.info` 按“能看到该 Bot”的可见性放行（只读查看）；`bots.home.clear` 按 `bot-edit` 权限（私有仓 method-policy 跟进）。不能因为能对话就清空别人的 Bot 文件夹。

### 3.3 Bot Home 不是凭据库

- 密钥 / 密码 / token 只能进 `SecretsService`，不得写进 Bot Home。
- Bot Home 默认套用 workdir 的敏感文件名保护（`.env*`、`*.pem`、`*.key` 等）；workdir 默认规则只有 denyRead，home 需要显式把同一列表同时用作 denyWrite，读写都拒绝，防止 Bot 把凭据藏进自己的目录。
- 文件类数据不做应用层加密，依赖操作系统磁盘加密（与 workspace / Wiki / Skills 同口径）。

## 4 路径与生命周期

```text
{dataHome}/bots/{botId}/
  home/                 -- D154：Bot 文件夹（新建）
  memory.db
  wiki/
  skills/
  workspaces/{conversationId}/
  maintenance/{loopType}/
  browser/
```

- `botHomePath(paths, botId)` 是唯一路径事实来源，放在 `infra/paths.ts`；其他模块不得自行拼接。
- **创建时机**：**Bot 创建时立即 ensure home**（`BotsService.attachBotCreatedHook` → `BotHomeService.ensure`；`0700` + 父链守卫；钩子异常只 warn，不影响 Bot 创建成功）。所有建 Bot 路径（RPC `bots.create`、模板导入、管家提议 / 移交卡的「新建目标」、`ensureButler`）都经 `BotsService.create`，因此都覆盖；钩子假设 Bot 行已提交（当前调用方都不把 `create` 放进事务；未来若支持事务，须在提交后调用钩子或在回滚时清理 home）。兜底路径仍保留：首个解析出 `cwd = Bot Home` 的**任务**（读或写）、首个 home 写入（信任模式）、`ensureBotHome` 被显式调用时；启动时对所有 active Bot 幂等补齐（覆盖钩子 attach 之前创建的 Bot 与历史无 home 的旧 Bot）。对话轮、`bots.home.info` 不创建；`clear` 后重建空目录。`resolveCwd` 只解析路径，不负责创建；`TaskHost` 在任务启动时若 `cwd === botHomePath` 则 ensure（只读任务也需要目录存在，沙箱 cwd 才有落点）。首次创建权限 `0700`。**信任模式补充**：默认信任开启时，**任何 run 的首次 home 写入**（文件工具 `mkdir` / `write` / `edit`）也会触发 `ensure`：home 不存在则在 `checkPath` 的 home 分支调用 `BotHomeService.ensure`（同样走父链守卫并以 `0700` 创建），只对写生效，读永远不创建；`ensure` 失败仍是 `BOT_HOME_INVALID`。
- **路径守卫**：`BotHomeService.assertPath`（或同等的 `assertBotHomePath`）在所有入口（`ensure` / `info` / `clear` / 网关 home 分支）执行：home 已存在时 `lstat` 必须是目录且不是符号链接，`realpath(home)` 必须精确等于预期的 `{dataHome}/bots/{botId}/home`；否则 `BOT_HOME_INVALID`，**硬拒且不 fallthrough 到 grants / 数据目录例外**。防止 home 被替换为指向 `wiki/`、其他 Bot home 或数据目录外的符号链接。**2026-12-11 补充**：`ensure` 在 `mkdir` 之前逐级 `lstat` 已存在的父链组件（`bots/`、`bots/{botId}/`；`paths.home` 本身由 `resolvePaths` 规范化，不重复检查）：任一级是符号链接或非目录即 `BOT_HOME_INVALID`，在创建任何东西之前拒绝；缺失组件由随后的 `mkdir` 建成真实目录。检查与 `mkdir` 之间的 TOCTOU 残余风险不在本期解决。
- 删除 Bot：现有 `deleteBot` 已删除整个 `bots/{id}`，Bot Home 自动消失；删除预览新增占用大小 / 文件数。
- 删除 / 归档对话：不触碰 Bot Home。
- 移出项目组：不触碰 Bot Home。
- Bot 移交（D88）：**不移交** Bot Home（与 workspace 同源：新 Bot 是新的个体）。未来如需要“把工具箱交给新 Bot”，另立可选资产类型。
- Bot 模板导出（D48）：**不包含** Bot Home。
- 不做旧数据迁移：现有 workspace 原样保留，Bot Home 从空开始。没有“旧 workspace 自动搬进 home”的兼容逻辑。**2026-12-11 补充**：启动补齐只补缺失的空目录（`0700`），不搬迁任何旧 workspace 内容。

## 5 访问与权限

### 5.1 Bot 侧

> **D154 补充 2「信任模式」（默认开启，见 §5.4）**：全局设置 `botHomeTrusted` 开启时，下表「写 Bot Home」一列对所有执行形态都变为**允许**（敏感文件名与 `.git` 控制文件也放行）；关闭时按下表的严格语义执行。

| 执行形态 | 读 Bot Home | 写 Bot Home |
|---|---|---|
| 对话轮（turn） | 允许 | 禁止（D75 只读） |
| 只读任务（`writes` 为 false） | 允许 | 禁止 |
| 写任务，`cwd: 'home'` | 允许 | 允许（持 home 写租约） |
| 写任务，`cwd: 'workdir'` / `'workspace'` | 允许 | 禁止（要写 home 请另派 `cwd: 'home'` 的任务） |
| 子代理（subagent） | 继承父 run | 继承父 run |
| 后台写任务（默认 `cwd:'home'`） | 允许 | 允许（持 home 写租约） |
| 其他 Bot | 禁止 | 禁止 |

- **信任关闭时**，写任务要写 Bot Home 时任务的 `cwd` 必须是 `home`；这与“钉住的租约不能换目标”的规则一致，避免一个 workdir 任务顺手写 home 造成跨对话的并发写。信任开启时任何 run 都可以写自己的 home；home 任务之间的写租约与认领照常，信任新增的写入者（对话轮 / 只读任务 / 其他 cwd 任务）不持租约、不参与认领，是 last-writer-wins（见 §6.3）。
- 任务里要同时读用户 workdir 和写 home，拆成两个任务；或者先在 workdir 任务里产出，再派一个 home 任务归档。
- `send_message` 的附件、`read` / `grep` / `find` / `bash` 的读取不受 cwd 限制，只要在本 Bot Home 内即可。

### 5.2 用户侧

- Bot 详情新增「文件夹」tab：路径、占用大小、文件数、顶层条目、打开目录、刷新、清空。
- 「打开目录」走桌面主进程 `shell.openPath`；web / 移动端只显示路径，不提供打开（与本地文件对话框能力同口径）。
- 「清空」需要二次确认；有非终态任务以 `cwd: 'home'` 运行时禁止清空，提示先停止这些任务；home 不存在时 no-op（不创建空目录）。
- 清空写审计 `bot_home_cleared`（Bot、文件数、字节数、操作者）；不记录文件名列表。
- 团队版权限拆分：`bots.home.info` 按**能看到该 Bot** 的可见性放行（只读查看）；`bots.home.clear` 归 `bot-edit` 面。私有仓 method-policy 按此拆分，不能因为能对话就清空别人的 Bot 文件夹。

### 5.3 沙箱与网关

- 网关 `checkPath`：**开头**先用 `path.resolve(base, expanded)` 得到的**词法绝对路径**（未 realpath）判断是否位于 `botHomePath`；是则先跑 `assertBotHomePath`，再 `resolveStandingPath` 并继续。之后在“当前 workspace”分支之后增加“本 Bot Home”分支，位于“应用数据目录不可访问”之前；只匹配 `botHomePath(identity.botId)`，其他 Bot 的 home 仍落入数据目录红线。这样 home 自身被替换为指向 `wiki/`、其他 Bot home 或数据目录外的符号链接时，词法路径仍在 home 下，会命中守卫并 `BOT_HOME_INVALID`，不会因为 `resolved` 变成目标路径而绕过。不要对无关路径全局跑守卫。
- **写权限是路径感知的**：保留 `writeDenial(identity)` 的 run 级只读语义（它没有路径参数，不能用来判定 home）；新增 `homeWriteDenial(identity, resolvedPath)` 只在网关 home 分支调用：`cwd:'home'` 的写任务及其子代理放行，其他 turn / task / 子代理写 home 返回 `BOT_HOME_READ_ONLY`。不要把这个判定塞进 `writeDenial` 或 `ensureWriteLease`。**D154 补充 2**：信任开启时 `checkPath` 先算 `trustedHome`（本 Bot + 词法路径在 home 内 + resolved 也在 home 内 + 设置开启），写分支跳过 `writeDenial` 与 `writeOutOfDomain`（claims 仍检查）；home 分支跳过 protect 规则、`homeWriteDenial` 与 `.git` 控制文件授权，只保留外部硬链接拒绝。信任关闭时上述判定逐字节不变。
- 硬链接、符号链接、`.git` 控制文件的处理与 workspace 相同：硬链接有外部条目拒绝；`.git/config`、hooks、`info/attributes` 等写入走授权卡（信任开启时 home 内的 `.git` 控制文件直接放行）。
- 敏感文件名：Bot Home 默认（信任关闭时）套用 `WORKDIR_DEFAULT_PROTECT_RULES.denyRead` 的 glob（`.env*`、`*.pem`、`*.key` 等），**读和写都拒绝**；`WORKDIR_DEFAULT_PROTECT_RULES.denyWrite` 自身为空，home 需要显式把 denyRead 列表同时用作 denyWrite。`.env.example` 等模板同样拒绝（默认按 `.env*` 一并拒绝，Bot 需要配置时用非敏感文件名或 keystore）。**信任开启时 home 内的敏感文件名读写都放行**（用户显式选择“Bot 文件夹内自由操作”）；密钥仍只能进设置与 keystore，提示词保留这条建议。
- 沙箱策略：
  - `cwd: 'home'` 的写任务：home 加入 `readWrite`；
  - 其他任务 / 只读任务 / 对话轮：home 加入 `readOnly`；
  - **信任开启（默认）**：home 对所有 run（对话轮、只读任务、workdir / workspace 任务、子代理）加入 `readWrite`，并跳过 home 的敏感名 protect globs（读和写都跳过）；关闭时回到上面两条的严格语义。
  - `denyRead` 里的数据目录条目按 home 重开（deny-then-allow），与 workspace / toolchains / skills 同款；
  - home 内重新 deny 默认敏感文件名 glob（`.env*`、`*.pem`、`*.key` 等）。**读侧逐文件 glob 在 srt（macOS / Linux）生效；写侧逐文件 glob 只有 macOS 宿主 srt 生效**（srt 0.0.78 在 Linux 上丢弃 glob 形式的 `denyWrite`）。**WSL / Podman 是整目录挂载，Lima 是 `~` 同径挂载 + Linux VM 内 srt**——这三类后端只能保证 home 整体只读 / 读写，逐文件敏感名保护不适用；与 workdir 的既有挂载式残余风险一致，文档与验收按实际能力写，不要承诺“挂载后端也读不到”。
- 后端覆盖：srt、WSL2、Lima、Podman 都要验证 home 的可读 / 可写语义。Lima 是 `~` 同径挂载 + VM 内 srt（不是从策略推导挂载）；WSL / Podman 的挂载计划从策略推导。不允许“只支持 srt”的隐性降级。信任开启时 WSL / Podman 的 home 挂载为 rw（不只是 srt）。
- 外部智能体（ACP）：
  - `isolationFor` 的 `allowRead` 在 **home 形状安全**（`canonicalPath(botHomePath) === botHomePath` 且是已存在的真实目录）时包含本 Bot Home；home 缺失或 home / 父链是符号链接时不包含（fail closed）。`AgentIsolation` **没有 `allowWrite` 字段**，写语义靠 `denyWrite` 与 cwd：
    - cwd = home：`denyWrite` 不包含 home，包含数据库 / 日志 / 备份 / toolchains / 技能目录等敏感子集；
    - cwd = workspace（同属数据目录）：`denyWrite` 必须包含 home，防止 workspace 任务的智能体顺手写 home（**信任开启且形状安全时不再包含**，改为只有敏感子集）；
    - cwd = workdir（数据目录外）：`denyWrite` 已覆盖整个数据目录，home 自然只读。**信任开启也不改这一条**（不能把整个数据目录缩小成敏感子集，否则 wiki / 其他 Bot 目录会变成可写）；此时 home 是否可写由智能体自身沙箱决定，属“如果可以”的限制。
  - 权限桥的路径优先级把 home 放在“本 run 的 workspace”同一档：cwd = home 时可写，其他 cwd 只读；**信任开启且网关返回 `allowed` 时任何 cwd / 档位都允许 home 写**。home 缺失时的首个 trusted 写在网关 `ensure`（0700）后由权限桥**重新确认**设置开启且 home 现在形状安全，再放行——不会出现“创建后拒绝”。非信任时 `cwd:'home'` 写任务仍按原 cwd / 档位逻辑。
  - 权限桥的命令豁免：**信任开启且 home 形状安全时** home 加入任何 cwd 的命令工作目录与参数豁免（数据目录底线不再拦 home）；关闭时只有 `cwd = home` 的 run 豁免。
  - `<bot_home>` 段注入 ACP 的 run context，并带上本次任务的 cwd / cwdKind（见 §7.3）；信任开启时多一句“用户已允许你在自己的文件夹内自由操作”。
  - 外部智能体的原生沙箱若无法表达“读 home、写 cwd”，按现有 fail-closed 原则降级为逐请求确认，不静默放行；信任模式不承诺“外部智能体一定可写 home”。
- **无人值守 / 自动批准的数据目录底线**：`approvals.ts` 只保留 `agent_tool`（以及 `git_remote`）的数据目录底线，命令类底线已删除（D155）。沙箱外命令由网关的静态守卫在每次执行前判断：home 在 `owningTask.taskCwd === botHomePath` 且命令 cwd 在 home 内时豁免；**信任开启且 home 形状安全（已存在、非符号链接、realpath 等于词法路径）时任何 cwd 都豁免**；home 缺失 / 符号链接时不豁免，写入按关键应用数据拒绝。`agentToolTouchesDataDir` 的 `locationExemptDirs` 仍按“安全且已存在”的 home 同步。信任模式不把命令变成免沙箱执行。

### 5.4 信任模式（D154 补充 2，默认开启）

全局安全设置 `botHomeTrusted`（设置目录条目 `general.bot-home-trust`，**默认开启**，`write('user-only')`——Bot 不能自己改这个开关）：

- **语义**：信任开启时，该 Bot 的**所有 run**（对话轮、只读任务、`cwd:'home'` / `workdir` / `workspace` 任务、子代理）都可以直接读写**它自己的** home；文件工具不弹授权卡，home 内的敏感文件名（`.env*`、`*.pem`、`*.key`、`id_rsa*` 等）与 `.git` 控制文件（`.git/config`、hooks 等）也放行。home 不存在时，首次 trusted 写会走 `BotHomeService.ensure`（父链守卫 + `0700`），读不创建；失败仍 `BOT_HOME_INVALID`。信任新增的写入者不持 home 租约、不参与 claims（last-writer-wins，见 §6.3）。
- **关闭**：回到 §5.1–§5.3 的严格语义——只有 `cwd:'home'` 的写任务可写，对话轮 / 只读任务 / 其他 cwd 任务写 home 返回 `BOT_HOME_READ_ONLY`，敏感文件名读写拒绝，`.git` 控制文件走授权；沙箱里 home 仅对 `cwd:'home'` 写任务读写、其余只读，protect globs 生效。
- **shell 仍走沙箱**：信任不改变“代码在沙箱中执行”。内置引擎的沙箱策略在信任时把 home 对**所有 run** 设为 `readWrite` 并跳过 home 的 protect globs（读和写），关闭时维持原策略。srt 内置的 `.git/config`、hooks 等强制 deny 不要求绕过（文件工具在宿主侧放行即可）。信任也**不**把沙箱外命令变成免沙箱执行：每次沙箱外执行仍有确认 / 灾难命令守卫。
- **边界不变（两种模式都保持）**：
  - 其他 Bot 的 home 永远拒绝（应用数据目录红线，不可授权）；
  - home 自身的 `assertPath` 词法 + realpath 守卫、启动补齐的父链守卫照常；网关的 `trustedHome` 还要求**解析后的真实路径**也在 home 内（home 内的符号链接指向外部时不享受信任）；非 Windows 用 resolved 与 home 的**精确大小写**比较，大小写不同的 sibling 不继承信任；
  - 应用数据目录红线（数据库 / 日志 / 备份 / toolchains / skills）照常；
  - 外部硬链接拒绝照常；
  - home 内的符号链接解析到 home 之外时**不享受信任**，按解析后的真实路径走原规则；
  - SSH 围栏照常；
  - home 写任务之间的写 claims 照常——并发冲突仍返回 `WRITE_CLAIMED`；信任新增的写入者（含 `writes:false` 的 home 任务）不参与 claims，是 last-writer-wins（见 §6.3）；
  - 密钥不进数据库 / 日志 / 审计（提示词保留“不要放密钥 / 凭据只走设置与 keystore”的建议）。
- **ACP**：信任时 `isolationFor` 对数据目录内的 cwd（home / workspace）不再把 home 放进 `denyWrite`；cwd 在数据目录外（workdir）仍保留整个数据目录的 `denyWrite`（不能因此让 wiki / 其他 Bot 目录可写）——此时外部智能体的原生沙箱可能仍拒绝 home 写，属如实记录的限制。**所有 home 豁免（`allowRead` / `exemptDirs` / `denyWrite` 放宽 / 命令豁免，以及审批侧的数据目录豁免）都要求 home 形状安全**：`canonicalPath(botHomePath)` 必须精确等于词法 home 路径，且 home 是已存在的真实目录（`lstat` 非符号链接）；home 缺失或 home / 父链被换成符号链接时，`allowRead` 与 `exemptDirs` 不含 home、`denyWrite` 照旧覆盖、信任关闭。ACP 不保证首建 0700，home 缺失时由网关写入 `ensure`。权限桥在网关返回 `allowed` 且 home 形状安全时放行 home 写（任何 cwd / 档位），命令豁免也含 home。
- **审批**：信任时无人值守 / 自动批准的数据目录底线把本 Bot 的 home 视为豁免目录（命令与 `agent_tool` 都适用，不再要求 `owningTask.cwd = home`）；关闭时只有 `cwd:'home'` 写任务的 owning task 可加入，且两种模式都要求 home 形状安全（canonical == 词法 + 已存在的真实目录；缺失或符号链接时 `exemptDirs` 不含 home）。
- **提示词与工具描述**：`<bot_home>` 在信任时多一句“用户已允许你在自己的文件夹内自由操作：任何对话轮或任务都可以直接读写、整理这里的文件，不需要再申请授权。”；内置平台规则（对话轮 / 任务，含对话轮「这一轮只读」的 home 例外）、无授权时的 `<access>` 行、ACP `AGENT_PLATFORM_RULES` / `<access>` 档位文案、`request_access` / `acquire_workdir_write` 描述（home 不算越界）同步切成信任口径；关闭时全部逐字节不变。ACP session prompt 的信任值由 orchestrator 从 settings 传入。

## 6 任务语义

### 6.1 `start_task.cwd`

```text
cwd?: 'workdir' | 'workspace' | 'home'
```

- 省略 `cwd` 时的优先级（**必须按此顺序**）：
  1. **后台写任务**（`background === true && writes === true`）→ `home`，**即使对话绑定了可用 workdir**；
  2. 否则对话绑定可用 workdir → `workdir`；
  3. 否则 → `home`。
  后台只读任务没有写需求，按 2 / 3 的普通默认解析。
- `'workdir'`：要求对话绑定可用 workdir，否则 `INVALID_INPUT`。
- `'workspace'`：对话级临时区（宿主附件副本、生成媒体、一次性脚本）。
- `'home'`：Bot 文件夹，跨对话持久；**不支持 glob 写域**（`writes` 只支持 `true` / `false`），需要收窄范围时在任务说明里写清楚。

**相对路径与命令 cwd 跟随任务的 `task_cwd`**：写任务的相对路径基准与 `bash` 工作目录 = 该任务的 `task_cwd`（workdir / home / workspace）；对话轮 = 绑定的 workdir，否则本对话 workspace。这样 `cwd:'home'` 的任务不会因为对话同时绑定了 workdir 而把相对路径解析到用户目录。网关 `checkPath`、编码工具、子代理工具、ACP 权限桥必须用同一口径。

`TaskView.cwdKind` 增加 `'home'`；任务详情显示「Bot 文件夹」。

### 6.2 后台任务（D153-11 修订）

原 D153-11 规定后台写任务只能写 `cwd: 'workspace'`。D154 起：

- 后台写任务默认 `cwd: 'home'`，**即使对话绑定了可用 workdir 也不落到 workdir**；
- 允许显式 `cwd: 'workspace'`（仍属于 Bot 自己的草稿区）；
- 禁止 `cwd: 'workdir'` 与 `isolation: 'worktree'`；
- 仍禁止 glob 写域（写域要求 cwd 为绑定 workdir，与后台规则冲突）。

这样自我维护的脚本、缓存、索引不再随对话删除而消失。

**重试**：已落在 `home` 或 `workspace` 的后台写任务按原 `task_cwd` 重试；`task_cwd` 指向 workdir 的旧行直接 `INVALID_INPUT`（不静默改到 home，也不退回复用 workdir）。新建后台写任务省略 cwd 时才走“默认 home”。

### 6.3 写租约与并发

- 租约键：`home:{botId}`，与 workspace 的 `ws:{botId}:{conversationId}` 并列；不是路径，不会与 workdir / grant 键冲突。
- 写模式：**内置引擎** home 写任务沿用 D140-1 的**共享写租约 + 文件级自动认领**；**外部智能体** home 写任务仍取**独占** `home:{botId}`（与 D140-1 对外部智能体 run 的整根独占一致），避免外部智能体写入不走认领、与内置任务互相覆盖。共享 × 共享 = 并行；共享 × 独占 / 独占 × 独占 = 串行。
- 同一 Bot 的多个**内置** home 任务可以并行写不同文件；同一路径第二次写入得到 `WRITE_CLAIMED`。外部智能体 home 任务会与其他 home 任务串行。
- **信任模式（默认开启）下的写入者优先级**：信任模式新增的写入者——对话轮、只读任务（含 `writes:false` 且 `cwd:'home'` 的任务）、workdir / workspace 任务、它们的子代理——**不持有 home 租约、也不参与 home claims**。它们与 home 写任务同时写同一文件时是 **last-writer-wins**（与 shell 写入同级）：平台不拦截，由 Bot 自行协调（`send_to_task` / `wait_for_task` / `claim` 或让 home 任务统一写）。`cwd:'home'` 的**写任务**之间仍按上面的共享租约 + 文件级认领互斥，`WRITE_CLAIMED` 照样生效。
- 已知边界（与 workspace 相同）：`bash` 里的 `sed -i`、`npm install`、浏览器下载不自动认领；两个任务用 shell 写同一文件时平台不拦截，靠任务协调（`send_to_task` / `wait_for_task` / `claim`）或串行。
- 没有影子仓库检查点：home 任务没有 `run_changes` / 整次回退；取消不提供改动摘要与整次回退。用户清空是粗粒度兜底。
- 自管理 SQLite：平台不托管其事务；建议 Bot 使用单写者或 WAL。共享租约不替代 SQLite 自己的锁。

### 6.4 与 worktree 的关系

`isolation: 'worktree'` 只用于用户 workdir（git 仓库），不适用于 Bot Home。Home 任务没有 worktree 隔离。

## 7 上下文与提示词

### 7.1 `<bot_home>` 段

新增稳定的 system 段（顺序在 `<workdir>` 之后、`<workspace>` 之前）：

```text
<bot_home>
你的文件夹（Bot 自己的持久工作区，跨对话存在）：{path}
用途：存放你自己的脚本、工具、缓存、数据、长期草稿；由你自行组织。
它不是记忆库：值得长期记住的事实用 remember，可复用流程用 Skill，领域知识进 Wiki。
不要放密钥 / 令牌 / 密码；凭据只走设置与 keystore。
没有绑定工作目录时，任务默认在这里执行；绑定工作目录时，它仍可读，任务可显式 cwd: "home" 在这里写。
需要看内容时用 ls / find / read；不要假设里面有什么。
</bot_home>
```

- **不列顶层条目**：目录内容变化频繁，列进去会破坏 prompt cache（D151）；Bot 需要时自己 `ls`。
- `<workspace>` 文案改为“对话临时区”：说明它由宿主管理附件副本 / 生成媒体 / 溢出文件，跨对话不共享，任务可显式 `cwd: 'workspace'`。
- `SELF_MANAGEMENT_RULES` 的资产清单加入“你的文件夹”，并注明“工作文件的家，不是记忆 / 知识 / 凭据”。
- `NOTES_RULES_TURN` / `NOTES_RULES_TASK` 的临时文件清理条款加入“或你的文件夹”，避免把一次性产物堆进 home。
- ACP 的 `buildAgentRunContext` 增加 `<bot_home>`，`<workspace>` 文案同步。

### 7.2 任务简报

`buildTaskBriefSegment` 在 cwd 说明里带上目标目录类型（workdir / home / workspace），让任务知道自己在哪工作。任务说明仍由派单方写，不额外注入 home 内容。

### 7.3 全局提示词适配清单

Bot 的全局提示词必须按 D154 整体适配，不能只在工具描述里加一句。落地时逐项检查：

| 位置 | 现状 | D154 后 |
|---|---|---|
| `SELF_MANAGEMENT_RULES` | 资产清单只有记忆 / Wiki / 技能 / 定时 / 监看 / 组件 / 邮箱 / 应用 | 加入“你的文件夹”：Bot 自己的工作文件，由 Bot 组织；明确“不是记忆 / 知识 / 凭据库”；“值得长期记住的用 remember，可复用流程用 Skill，领域知识进 Wiki”；自我维护生成的临时文件结束前清理 |
| 对话轮平台规则（`TURN_PLATFORM_RULES`） | 只说“对话轮只读、要动手派任务” | 补一句：没有绑定工作目录时任务默认在 Bot 文件夹；绑定工作目录时用户文件在 workdir，自己的工具 / 缓存进 Bot 文件夹；不要把用户项目文件搬进 Bot 文件夹 |
| 任务平台规则（`PLATFORM_RULES`） | 任务 cwd 只提 workdir / workspace | 补 `cwd:'home'` 的语义与写权限；说明 home 是 Bot 自己的持久目录，workdir 是用户事务目录，workspace 是对话临时区 |
| `<workspace>` 段 | “你的 workspace（专属目录）；这一轮只读，任务可读写”；绑 workdir 后“用于临时脚本与中间产物” | 改为“对话临时区”：宿主管理的附件副本 / 生成媒体 / 溢出文件；跨对话不共享；要长期保留的东西放 Bot 文件夹（见 `<bot_home>`）；相对路径基准跟随任务 cwd |
| `<bot_home>` 段（新增） | — | 路径 + 用途 + 三条边界（不是记忆 / 知识 / 凭据库）+ 默认 cwd 规则 + “需要时自己 `ls`” |
| `<notes>` | 临时文件“不留在仓库或 workspace” | 加入“或你的文件夹” |
| `start_task` 描述 | `cwd` 只有 workspace / workdir；后台只能 workspace | `cwd` 增加 `'home'`；缺省说明改为“后台写任务 → home；否则 workdir，否则 home”；后台默认 home、允许 workspace、禁 workdir / worktree / glob 写域 |
| `acquire_workdir_write` 描述 | 只讲 workdir 租约 | 明确 home 不需要这个工具：写 home 用 `cwd:'home'` 的任务，任务启动即持 home 写租约；对话轮 / 非 home 任务写 home 会被拒。该说明仅在任务规则与工具描述保留，对话轮平台规则不点名此工具 |
| `PLATFORM_RULES` 两条旧口径（`system-prompt.ts:579-580`） | “读取 workspace 以外…写入 workspace 以外需授权”“处理 workdir 中的文件时以该目录为默认工作目录” | 改写为“相对路径基准 = 本次任务 cwd（workdir / home / workspace）；home 附件可读；写 home 需 cwd:'home' 任务”；不能只追加一段，旧句必须替换 |
| `AGENT_PLATFORM_RULES`（`system-prompt.ts:1529`） | “默认只在工作目录（对话绑定的 workdir；未绑定时是你的 workspace）内操作” | 改为“默认只在本次任务 cwd（workdir / home / workspace）内操作” |
| `buildSubagentSystemPrompt`（`agent/subagent.ts:160-161`） | “当前 workdir……命令以它为工作目录” | 传入父任务的 cwd / cwdKind；home 任务的子代理以 home 为只读工作目录，不再固定 workdir |
| `send_message` 描述（`tools/index.ts:554/572`） | 附件只写“workspace 中的文件” | 附件可读 workspace / workdir / home；home 附件只读不写 |
| `request_access` 描述（`tools/index.ts:982/984`） | 相对路径以 workspace 为基准 | 相对路径基准 = 本次任务 cwd；home 只读场景说明 |
| `request_unsandboxed` 的 cwd（`tools/index.ts:1150`） | `workdirPath ?? workspacePath` | 改用任务 cwd（`taskCwdPath`），否则 home 任务无法以 home 为 cwd 申请沙箱外执行 |
| 项目组规则（负责人 / 成员） | workdir 是共享目录 | 补一句：项目 workdir 是共享的；每个 Bot 的 Bot 文件夹是自己的，不因同组而共享；需要交付给项目的文件写 workdir |
| 后台事务上下文（`BACKGROUND_CONTEXT_*`） | 后台写任务只能 workspace | 后台写任务默认 home（即使绑定 workdir）、允许 workspace；仍不得写用户 workdir |
| 任务简报（`buildTaskBriefSegment`） | 只有 `cwd` 路径 | 增加 `cwdKind`（workdir / home / workspace），由 TaskHost 比较 task_cwd 与各根得出；简报按类型说明执行根 |
| ACP 会话 / run 上下文 | `<workspace>` 是“KepCup 为你分配的专属目录” | 增加 `<bot_home>`；`<workspace>` 改为“对话临时区”；`AgentRunContextInput` 增加 `taskCwd` / `cwdKind`，说明本次任务执行根；权限桥 / 沙箱同步 |
| 语音 / 委派 / 轮次提示 | 不涉及目录 | 不改；委派任务在配对会话里按执行 Bot 同 owner 动态解析到自己的用户私聊 workdir（若绑定）否则 home，由宿主 cwd 规则决定，不新增措辞（D157） |

验收时用提示词快照测试钉住：`<bot_home>` 出现在 `<workdir>` 之后、`<workspace>` 之前；不列顶层条目；`SELF_MANAGEMENT_RULES` 含“不是记忆库”；`start_task` 描述含 `home`；后台任务描述含“默认 home / 禁止 workdir”；`PLATFORM_RULES` / `AGENT_PLATFORM_RULES` / 子代理 / `send_message` / `request_access` 不再出现旧的“否则 workspace / 相对路径以 workdir 为基准”口径。

**提示词条款草案（实施时按此措辞，可微调语气，不改语义）**：

```text
[SELF_MANAGEMENT_RULES 追加]
- 你的文件夹（见 <bot_home>）是你自己的工作文件目录：脚本、工具、缓存、数据、长期草稿由你组织。它是工作文件的家，不是记忆库、知识库或凭据库；值得长期记住的用 remember，可复用流程用 Skill，领域知识进 Wiki。
- 没有绑定工作目录时，任务默认在你的文件夹里执行；绑定工作目录时，用户的事务文件在 workdir，你的工具与缓存放回自己的文件夹，不要把用户项目文件搬进来。
- 自己生成的临时文件在任务结束前清理；确需保留的写进结果说明路径与原因。

[TURN_PLATFORM_RULES / PLATFORM_RULES 追加]
- 任务 cwd 有三种：workdir（用户的事务目录，绑定且可用时默认）、home（你的文件夹，没有 workdir 时默认；后台写任务即使绑定 workdir 也默认 home）、workspace（本对话的临时区）。要长期保留的东西放 home；一次性的附件副本 / 生成媒体 / 中间产物放 workspace。
- 写 home 必须用 cwd: "home" 的任务；对话轮和其他 cwd 的任务对 home 只读。
  [信任模式（默认开启）替换为] home 默认可写：任何 run（对话轮、任务、子代理）都可以直接读写自己的 home；用户关闭信任后只有 cwd: "home" 的写任务可写，其他 run 对 home 只读。
- 相对路径与命令工作目录跟随本次任务的 cwd；不要假设一律以 workdir 为基准。

[BACKGROUND_CONTEXT_TASK 追加]
- 后台写任务默认写你的文件夹（home），即使对话绑定了 workdir；也可以显式写 workspace；不得写用户的 workdir。
```

## 8 UI

### 8.1 Bot 详情「文件夹」tab

- 位置：Bot 详情 tab 条「文件夹」，图标 `Folder`；在私聊里是第五项（详情 / 组件 / 任务 / 便签 / 文件夹），在其他对话类型里便签不显示，它是第四项。Bot Home 是 Bot 级资产，不依赖对话类型。
- 内容：
  - 头部：完整路径 + 复制按钮；
  - 操作：打开目录（桌面）、刷新、清空（危险按钮）；
  - 摘要：占用大小、文件数、最近修改时间；扫描被截断时显示「约」；
  - 顶层条目列表：名称、类型（文件 / 目录）、大小、修改时间；符号链接显示为“链接”，不跟随；
  - 空状态：说明这个文件夹会在 Bot 第一次需要时创建。
- 不提供内置文件编辑器；完整浏览用系统文件管理器。
- 清空确认框说明“只删除 Bot 文件夹里的内容，不影响工作目录、对话与记忆”。

### 8.2 tab 记忆与设置目录

- `PanelTab` 增加 `'files'`；`panel-tab-persist.ts` 的 `PANEL_TAB_IDS` 同步；按对话记忆。
- 设置目录排除表增加 `bot-panel-tab: files`，理由：“Bot 文件夹是 Bot 的工作数据，不是设置”。

## 9 数据与生命周期

- 不加数据库表 / 列；路径由 Bot id 推导。**零迁移**。
- 删除预览 `bots.deletionPreview` 增加 `homeBytes` / `homeFiles` / `homeTruncated`（扫描截断时 `homeTruncated=true`，UI 显示「约」）。`home` 不存在或 `BOT_HOME_INVALID` 时降级为 0 并标 `homeTruncated=true`，**不阻塞删除 Bot**。
- `clear` 时 home 不存在 → no-op（不创建空目录）；成功后重建一个空的 0700 目录。
- 删除 Bot 现有逻辑删除整个 `bots/{id}`，无需新增清理分支；测试要钉住“home 随 Bot 删除”。
- 删除对话不触碰 home；测试要钉住“home 保留”。
- 移交 / 模板保持“不包含”，文档同步。
- 备份：文件类数据不做应用层加密，也不在数据库备份内；桌面用户可通过“打开目录”自行备份。本期不做自动备份 / 导出。

## 10 安全与隐私

- Bot Home 只对所属 Bot 的 run 开放；网关按 `identity.botId` 构造路径，不接受模型传入的 bot id。
- 其他 Bot 的 home 仍被“应用数据目录不可访问”硬拒，不可授权。
- 敏感文件名保护与 workdir 默认规则同源；凭据只进 keystore。
- 团队版：`bots.home.info` 按“能看到该 Bot”的可见性放行；`bots.home.clear` 按 `bot-edit` 权限；只读成员可看，不可清空。
- 清空审计只记数量，不记文件名 / 内容。
- Bot Home 是 Bot 级共享目录，不按成员分区；成员特定数据不得写入，团队版的成员数据仍走记忆受众与项目 / Wiki 通道。

## 11 备选方案

| 方案 | 为什么不做 |
|---|---|
| 继续用对话 workspace 当 Bot 的目录 | 跨对话不共享；随对话删除；绑定 workdir 后被降级；用户不可见 |
| 把 Bot 单聊的 workspace 提升为 home | 项目组 / 看板卡 / Bot 间配对会话仍各有 workspace；对话删除语义纠缠 |
| 给 Bot 一个平台托管的 KV / SQLite，而不是文件目录 | 适合结构化状态，不适合脚本、数据集、工具链；两者互补，本期先做文件目录 |
| 不做 Bot Home，继续用记忆 / Wiki / Skills | 这三类都不是“可自由组织的工作文件”；委派与跨对话产物仍然丢失 |

## 12 验收标准

1. **创建时机**：Bot 创建时立即 ensure home（`0700`、空目录、走父链守卫；钩子异常只 warn，不影响创建）。所有建 Bot 路径（RPC、模板导入、管家提议 / 移交新建、`ensureButler`）都经 `BotsService.create`；钩子假设 Bot 行已提交（当前调用方不在事务里）。兜底仍覆盖：首个解析出 `cwd = Bot Home` 的任务（读或写）、首个 home 写入与显式 `ensureBotHome`；启动时对所有 active Bot 幂等补齐 0700（覆盖钩子 attach 前创建的 Bot 与历史无 home 的旧 Bot，已存在保持内容与权限不变）。对话轮 / `bots.home.info` 不创建；`clear` 后重建空目录。
2. 对话绑定 workdir 后，普通任务省略 `cwd` 默认 workdir；**后台写任务省略 `cwd` 仍默认 home**；`cwd: 'home'` 的任务在 home 执行并可写；`cwd: 'workspace'` 的任务在对话 workspace 执行，且相对路径基准是 workspace 而不是 workdir。
3. 对话轮 / 只读任务读 home 成功；**信任关闭时**写 home 被拒并返回 `BOT_HOME_READ_ONLY`，workdir / workspace 任务写 home 同样被拒；**信任开启（默认）时**任何 run 写自己的 home 都成功。两种模式下其他 Bot 读写均被拒。
4. 沙箱内 `cwd: 'home'` 的写任务可以创建 / 修改文件；**信任关闭时**其他任务对 home 只读，**信任开启（默认）时**所有 run 的 home 在策略里为 `readWrite` 且无 protect globs；srt / WSL / Lima / Podman 至少各有一个策略测试；WSL / Podman / Lima（Linux VM 内 srt）的逐文件敏感名 glob 限制如实记录（读侧 srt 生效；写侧逐文件仅 macOS 宿主 srt 生效）。
5. 外部智能体任务 `cwd: 'home'` 可写 home；**信任关闭时** `cwd: 'workdir'` / `'workspace'` 写 home 被拒 / 走确认卡，**信任开启（默认）时**数据目录内且 home 形状安全的 cwd（home / workspace）不 denyWrite home、权限桥在网关 `allowed` 后允许 home 写（home 缺失时网关 ensure 0700 后权限桥重新确认信任再放行），`cwd:'workdir'`（数据目录外）仍整个数据目录不可写（原生沙箱可能仍拒绝 home 写）；`isolationFor` 的 `allowRead` 只在 home 为已存在真实目录时包含 home，`denyWrite` 按 cwd 与 home 形状（符号链接 / 缺失即关闭信任）正确覆盖。
6. 后台写任务默认 home（**即使绑定 workdir**）；显式 workspace 允许；workdir / worktree / glob 写域被拒；重试按 §6.2（home / workspace 沿用，workdir 旧行 `INVALID_INPUT`）。
7. 两个**内置** home 写任务写不同文件可并行；写同一文件第二个得到 `WRITE_CLAIMED`；**外部智能体** home 任务与其他 home 任务串行（独占 `home:{botId}`）。
8. Bot 详情「文件夹」tab 显示路径、占用、顶层条目；桌面可打开目录；清空有确认，运行中的 home 任务阻止清空；home 不存在时 clear 为 no-op；清空写 `bot_home_cleared` 审计（数量 / 字节，不含文件名）。
9. 删除 Bot 后 home 消失；删除对话后 home 保留；删除预览显示 `homeBytes` / `homeFiles` / `homeTruncated`；`BOT_HOME_INVALID` 时预览降级为 0 且不阻塞删除。
10. 移交 / 模板不包含 home；文档与代码一致。
11. **路径安全**：home 自身是符号链接、realpath 不等于 `{dataHome}/bots/{id}/home`、或指向 `wiki/` / 其他 Bot home / 数据目录外时，`ensure` / `info` / `clear` / 网关一律 `BOT_HOME_INVALID`，不 fallthrough 到 grants。敏感文件名（`.env*`、`*.pem`、`*.key`）在网关 / 文件工具层**信任关闭时**读写均被拒；**信任开启（默认）时**放行（`.git` 控制文件同样放行），但其他 Bot home / 数据目录红线 / 硬链接 / 符号链接逃逸边界不变。沙箱层的逐文件保护受后端限制（写侧逐文件仅 macOS 宿主 srt 生效），见 §5.3。
12. 全局提示词：`<bot_home>` 在 `<workdir>` 后、`<workspace>` 前；不列顶层条目；`SELF_MANAGEMENT_RULES` 含“不是记忆库”；`NOTES_RULES` 含“Bot 文件夹”；`start_task` / `acquire_workdir_write` 描述含 home；后台事务提示写“默认 home / 禁 workdir”；`PLATFORM_RULES` / `AGENT_PLATFORM_RULES` / 子代理 / `send_message` / `request_access` 不再有旧的“否则 workspace / 相对路径以 workdir 为基准”口径；ACP 上下文含 `<bot_home>` 与任务 cwd。
13. 全量 `pnpm test` 通过；`pnpm schema:generate:check` / `pnpm schema:parity` 不因本改动失败（零迁移）。
14. **信任模式（D154 补充 2，默认开启）**：默认设置 `botHomeTrusted=true` 时，对话轮 / 只读任务 / workdir 任务 / 子代理都能读写自己的 home，`.env*` / `*.pem` / `*.key` 与 `.git/config` 读写放行；home 缺失时 trusted 写触发 `ensure`（父链守卫 + 0700），读不创建；沙箱策略对所有 run 把 home 放进 `readWrite` 且无 protect globs（srt / WSL / Podman 的策略输出各有测试；Lima 在 VM 内跑同一份策略，宿主 `~` 是同径挂载，逐文件 glob 受 Linux srt 限制）；ACP 在数据目录内的 cwd 不再 `denyWrite` home、权限桥允许 home 写，home 形状不安全（符号链接 / 父链符号链接）时信任关闭；无人值守命令 / `agent_tool` 的 home 底线豁免不再要求 cwd=home；提示词 / 工具描述切换为信任口径。关闭该设置后 §12-3 / §12-4 / §12-5 / §12-11 与 §5.3 的严格语义逐字节恢复。两种模式下其他 Bot 的 home、应用数据目录、外部硬链接、符号链接逃逸、SSH 围栏均不变；`cwd:'home'` 写任务之间的 `WRITE_CLAIMED` 照常，信任新增的写入者（含 `writes:false` 的 home 任务）不参与 claims（last-writer-wins）；ACP / 审批的所有 home 豁免都要求 home 为已存在的真实目录（符号链接或缺失即不豁免）；shell 仍走沙箱。

## 13 非目标 / 后续

- 不做按成员 / 按项目的 home 分区（团队版后续按需）。
- 不做 home 的自动备份 / 导出 / 移交。
- 不做内置文件浏览器（只做顶层摘要 + 系统文件管理器）。
- 不做 home 的 git 版本管理 / 检查点 / 整次回退。
- 不做配额硬限制（先展示占用；配额另立决策）。
- 不做旧 workspace 到 home 的迁移：home 内容不搬迁，启动补齐只建空目录。
- 信任模式不是“免沙箱”：不让 shell 脱离沙箱执行，也不绕过 srt 内置的 `.git/config` / hooks 写入 deny。
- 信任模式不跨 Bot、不豁免应用数据目录红线、不豁免外部硬链接与符号链接逃逸；home 内的符号链接解析到 home 之外仍按原路径规则处理。
- 不承诺外部智能体一定能在 home 写：其原生沙箱可能仍拒绝（`isolationFor` 只在数据目录内的 cwd 放开 home 的 `denyWrite`）。
