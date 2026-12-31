# 68 命令守卫与决策模型（Command Guard & Decision Model）

> 状态：**P0 已实施（窄化静态守卫）；决策模型第一个场景（工具权限弹卡判定）已实施（2026-12-25）。**
> 决策：**D155（2026-12-14 修订）**
> 执行方案：[todo/command-guard-and-decision-model.md](../../todo/command-guard-and-decision-model.md)
> 相关：[13 访问授权](13-permissions.md)、[16 能力模型](16-capability-models.md)、[38 对话式设置](38-conversational-settings.md)、[60 能力模型插件](60-capability-model-plugins.md)、[67 Bot 文件夹](67-bot-home.md)

## 1 问题

任务 Loop 处于**完全控制**（`bypass`）时，大量正常命令被当作「灾难性命令」拒绝。典型例子：

```bash
ls -d ~/.kepcup/skills-library/poster-design@* 2>/dev/null
```

这不是灾难性命令，只是读取技能库目录。当前拦截有两个独立原因：

1. **`/dev/null` 被误判为受保护设备**：`SYSTEM_TREES` 包含 `/dev`（`packages/core/src/permissions/command-guard.ts:64-80`），重定向扫描（`:298-303`）把 `2>/dev/null` 交给 `criticalTarget()`，后者用 `isUnder('/dev/null', '/dev')` 命中系统树（`:408-411`）。实测：

```text
ls -la 2>/dev/null
→ 已阻止灾难性命令（写入受保护路径：/dev/null）
```

2. **应用数据目录的“只读也拦”底线**：`commandReachesDataHome()`（`command-guard.ts:315`）只要命令里出现解析到 `~/.kepcup` 的路径 token 就整体拒绝，不区分读 / 写，也不区分 `skills-library` 与 `main.db`。`catastrophicCommandVerdict()` 在 `:139` 先跑这道检查，所以 `ls ~/.kepcup/skills-library` 被当成灾难性命令。

更根本的问题是：**KepCup 用文本守卫承担了沙箱本该承担的数据目录保护**。完全控制本身就是“脱离沙箱、跳过审批”的显式选择；这时再用一个覆盖整个数据目录的文本守卫，必然大量误杀。

## 2 同类产品调研

### 2.1 ZCode

ZCode 的权限模式包括 `plan` / `build` / `edit` / `yolo` / `guarded` / `auto`。其中：

- `yolo`：全自动，基本没有文本级灾难性命令拦截。
- `guarded`：按 ZCode 自己的工具描述，“runs like yolo but pauses once for explicitly recognized dangerous shell commands (`rm -rf`, `git reset --hard`, `force push`, `rsync --delete`, etc.)”——只对**少量明确识别的危险命令**暂停一次，不是对数据目录 / 普通读取做全量扫描。
- bash 工具本身有 `dangerouslyDisableSandbox` 开关，默认走沙箱；真正要脱离沙箱需要显式请求。

结论：ZCode 在“完全自动”档没有我们这样宽的数据目录文本守卫；最严的 `guarded` 也只是一张小清单。

### 2.2 deepseek-harness

deepseek-harness 的权限模型是**沙箱模式 + 审批策略**：

- 沙箱模式：`read-only` / `workspace-write` / `danger-full-access`。
- 审批策略：`ask` / `never`。
- bash 工具在沙箱里执行；被沙箱拒绝时，模型用同一条命令 + `sandbox_permissions` + `justification` 重试，触发用户审批。
- **没有灾难性命令文本清单**；`danger-full-access` + `never` 即完全放行。

关键代码事实：

- `packages/shell/tool-bash/src/index.ts` 的权限说明：blocked file operation 是 sandbox policy denial，不是命令本身危险；缩小 / 放宽权限靠 `sandbox_permissions` + justification + approval。
- `packages/interaction/permission-presets/src/index.ts`：预设就是 `workspace-write + ask` 与 `danger-full-access + never`。
- `packages/sandbox/sandbox-policy/src/index.ts`：策略只由 sandbox mode 决定。

结论：deepseek-harness 把安全边界放在**沙箱**，审批只处理“越界升级”；它不靠文本扫描判断灾难性。

### 2.3 对 KepCup 的启示

KepCup 的完全控制档是**沙箱外 + 无审批**。在这种档位下：

- 保留一份**极窄的最后一道灾难性命令清单**是合理的（比 ZCode `yolo` / deepseek-harness `danger-full-access` 更保守）。
- 但**不应**继续保留“整个应用数据目录只读也拦”“普通读取也拦”这类近似沙箱的文本规则；这正是误杀来源。
- 应用数据保护应收窄为**破坏性写入关键应用状态**（数据库 / 配置 / 日志 / 备份 / 数据目录根），而不是读取。
- 决策模型只对**少量歧义命令**（`xargs rm -rf` 的目标不明、`killall -9 -r`、脚本等）有价值，不是 P0 的前置，也不应成为主要阶段。

## 3 决策（D155 修订）

1. **P0 先窄化静态守卫**：只拦真正不可逆的系统级破坏与关键应用数据破坏；应用数据读取、`/dev/null`、普通 `killall -9 <name>`、非根目录 `xargs rm -rf` 全部放行。
2. **应用数据策略改为“读放行、关键写入拦”**：
   - 读取 `~/.kepcup/**`（含 `main.db`、`skills-library`、`toolchains`、日志）在完全控制下放行。
   - 破坏性写入 / 删除 / 改权限仅拦关键应用状态：`~/.kepcup` 根、`main.db`、`runs.db`、`config.json`、`logs/`、`backups/`。
   - `skills-library` / `toolchains` / `plugins` / `cache` / `bots/**/workspaces` 的普通写入与删除放行（完全控制是用户显式选择）。
   - `bots/<bot>/home` 的写入按 D154 所有权：home 任务 / 信任模式放行，其他 run 的破坏性写入仍拦。
3. **`/dev/null` 等安全 sink 放行**：`/dev/null`、`/dev/stdout`、`/dev/stderr`、`/dev/tty`、`/dev/fd/N`、`>&N`、`>&-`。
4. **收窄两处过度拦截**：
   - `killall -9 <name>`（有明确目标、无 `-r` / `--regexp` / `-u`）放行；无目标 / 模式匹配 / 指定用户仍拦。
   - `xargs rm -rf` 只在输入源是根 / 系统路径（如 `find / | xargs rm -rf`）时拦；`find ./dist | xargs rm -f` 放行。
5. **决策模型改为可选后续（P1–P3）**：只用于手动确认 / 自动授权档的“是否免卡”判断，以及完全控制档的歧义命令复核；不配置时完全回退静态规则。P0 不依赖它。
6. **硬底线不可被模型覆盖**：`rm -rf /`、裸磁盘、系统目录、整个主目录、fork bomb、全进程 SIGKILL、关机重启。
7. **零数据库迁移**：不新增表 / 列。

## 4 判定模型（P0）

### 4.1 硬灾难性（始终拒绝）

| 类别 | 例子 |
|---|---|
| 删根 / 系统目录 | `rm -rf /`、`rm -rf /etc`、`rm -rf /usr`、`rm -rf /System`、`rm -rf C:\Windows` |
| 删整个用户主目录 | `rm -rf ~`、`rm -rf $HOME`、`rm -rf /Users` |
| 裸磁盘 / 分区 / 引导区 | `dd of=/dev/sda`、`mkfs.*`、`wipefs`、`diskutil eraseDisk`、`fdisk /dev/sda`、`parted /dev/nvme0n1` |
| fork bomb / 全进程 SIGKILL | `:(){ :|:& };:`、`kill -9 -1` |
| 关机 / 重启 | `shutdown`、`reboot`、`halt`、`poweroff`、`init 0/6` |
| 递归改根 / 系统权限 | `chmod -R 777 /`、`chown -R root:root /`、`chmod 000 ~` |
| 移动 / 覆盖受保护目录 | `mv / /tmp/nope`、`mv ~ /tmp/nope` |

这些是**最后一道底线**，文本级尽力而为，不替代沙箱。

### 4.2 关键应用数据破坏（始终拒绝）

仅以下目标被破坏性命令命中时拒绝：

| 目标 | 说明 |
|---|---|
| `~/.kepcup` 根本身 | `rm -rf ~/.kepcup`、`chmod -R 000 ~/.kepcup` |
| `~/.kepcup/main.db` | 主数据库 |
| `~/.kepcup/runs.db` | 运行数据库 |
| `~/.kepcup/config.json` | 应用配置 |
| `~/.kepcup/logs/**` | 日志 |
| `~/.kepcup/backups/**` | 迁移备份 |
| `~/.kepcup/bots` **整体** | 所有 Bot 数据；整体 / 通配删除拦 |
| `bots/{id}` **本身** | 删除 Bot 目录会连带删除其 home（home 任务 / 信任模式且该 home 豁免时放行） |
| 所有 `bots/{id}/home` **写入** | D154 所有权：非 home 任务 / 非信任模式下，破坏性写入仍拦；当前 Bot 的 home 在 home 任务 / 信任模式下由豁免放行；读取放行 |
| 通配 / `cd` 后的相对目标 | `~/.kepcup/*`、`~/.kepcup/main*`、`~/.kepcup/bots/*/`、`/*/`、`/usr*`；`cd ~/.kepcup && rm -rf main.db` 按新 cwd 解析 |

只对**破坏性命令**生效：`rm`（含非递归）、`unlink`、`mv`（源与关键目标）、`cp` / `install` / `ln` / `rsync` / `tee` / `sed -i` 的关键目标、`chmod`/`chown`、`truncate`、`shred`、`dd`、`find -delete` 与 `-exec` 的子命令、写入重定向（`>`、`>>`、`>|`、`&>`、`&>>`、`2>`）。读取这些路径不拦。文件型关键项同时匹配 `-wal` / `-shm` / `.bak` 等同源文件。

其他应用数据（`skills-library`、`toolchains`、`plugins`、`cache`、`bots/**/workspaces`）的普通写入 / 删除放行；`bots/<bot>/home` 按 D154 所有权处理。

### 4.3 放行（完全控制下不产生拦截）

- 应用数据读取：`cat ~/.kepcup/main.db`、`ls ~/.kepcup/skills-library`、`grep -r ... ~/.kepcup`、`bash -c "cat ~/.kepcup/main.db"`。
- 项目 / 临时目录写入与删除：`rm -rf ./dist`、`rm -rf node_modules`、`rm -rf /tmp/build`。
- home 下的单个顶层目录 / 凭据目录：`rm -rf ~/Downloads`、`rm -rf ~/Library`、`rm -rf ~/.ssh`（完全控制是用户显式选择；敏感数据保护应使用手动 / 自动授权档）。
- 构建 / 测试 / 安装依赖：`npm test`、`pnpm build`、`npm install`。
- `2>/dev/null`、`> /dev/null 2>&1`、`2>&1`、`>&-`。
- `killall -9 node`（有目标、无 `-r` / `-u`）。
- `find ./dist -type f | xargs rm -f`。
- 单进程管理：`kill -9 12345`。

### 4.4 歧义（可选决策模型 / 静态软拦）

- `xargs rm`：任一显式目标或**整条上游管道**（不只紧邻前一段）的路径 token 命中受保护路径 → 硬拦；相对路径 / 普通项目路径 → 放行；无法判断（裸 `xargs rm`）→ 软拦。这样 `find / | grep -v proc | xargs rm -rf` 拦，`find ./dist | xargs rm -f` 放行。
- `killall` / `pkill` 无目标 / `-r` / `--regexp` / `-u` / `-f` → 软拦；`kill -s KILL -1` / `kill -SIGKILL -1` 等信号写法与 `kill -9 -1` 同硬拦。
- 解释器 / 脚本内容无法静态判断 → 不拦（完全控制的残余风险）；配置决策模型时按破坏形态复核。

### 4.5 模式映射

| 档位 | 行为 |
|---|---|
| 手动确认 | 沙箱内正常执行；沙箱外该弹卡的弹卡。配置决策模型时，模型判 `safe` 可免卡；未配置时完全按现状。 |
| 自动授权 | 同手动确认；决策模型只复核敏感 `access`（§5.5），命令 / 沙箱外 / git 远程 / MCP / 外部智能体仍按静态规则弹卡。 |
| 完全控制 | 只拦 §4.1 硬灾难性与 §4.2 关键应用数据破坏；其余放行（2026-12-26 起含 `ssh_exec` / `ssh_sftp`：bypass 档内置判定直接免卡放行，灾难性命令仍拦截）。配置决策模型时按 §5.5 复核；未配置时软拦保持。 |
| 无人值守 | 同完全控制的静态放行，但 `NEVER_AUTO_DECIDED`（含 `ssh_exec` / `ssh_sftp`）仍只建卡等用户；去重标记卡不进模型。 |

## 5 决策模型（可选，P1–P3）

> **P0 不需要这一节。** 保留设计是为了后续可选增强；不配置时行为完全由静态规则决定。

### 5.1 能力与设置

- `modelCapabilitySchema` 增加 `decision`。
- `settings.capabilityModels.decision` 槽位。
- 设置目录条目 `capability.decision`（能力模型卡）。
- 供应商模型以两区 `output` 含 `decision` 声明决策输出（决策输出与其他输出互斥）；模型 / 实例可带可选 `decisionApi`（缺省 auto）。
- `ProviderTemplate` 可带 `decisionPresets` 与 `decisionApi`；新增 `typesafe` / `opencode` / `opencode-go` 内置目录模板（pi classifier 动态读取，只能添加一次），`openai` 模板预置 `gpt-6-luna` classifier（该模型仅保留为决策模型，实例内模型 id 唯一），`dashscope` 预置 `decision-model` / `decision-model-preview`（输入保守按 `['text']`）。

### 5.2 协议

决策中间件统一接收 `DecisionRequest`（结构化 state + typed questions：choice / score / bool + 可选图片），返回结构化 `DecisionResult`（各题答案、choice 概率与置信度、protocol、usage、latencyMs）。协议注册表（`packages/core/src/decision/protocols.ts`，协议 id → classify 实现）内置：

| 协议 id | 实现 | 接入厂商 |
|---|---|---|
| `typesafe-system-one` | pi-ai classifier（`POST {baseUrl}/systemone`） | TypeSafe（预置 jev-latest）、OpenCode Zen/Go System One 内置目录、阿里云百炼 `decision-model*` |
| `openai-decisions` | pi-ai classifier（`POST {baseUrl}/decisions`） | OpenAI（gpt-6-luna，决策模型预置；同 id 不再有对话条目） |
| `cloudflare-workers-ai-system-one` / `pi-decision` / `llama-cpp-classify` | pi-ai classifier | 预留给下一批内置目录投影 / 原生直连 |
| `chat-json` | 通用对话端点 + `parseDecisionOutput` | 无可用分类协议、但用户标成决策输出的模型（回退，仅此路径保留 JSON 文本契约） |

- 协议解析顺序：模型级 `decisionApi` → 实例级 `decisionApi` → pi 内置目录 classifier 的 api → 百炼 `decision-model*` 推断 → OpenAI 官方端点 + 目录 classifier 推断 → `chat-json`。
- 协议兼容覆盖：非内置目录实例走 `typesafe-system-one` 时按宿主推断 `compat`（`opencode.ai` / `baseten.co` → `{ imageInput: 'state-image-urls', sendImageOptInHeader: false }`，与 pi 内置分类器目录一致），其余宿主沿用 pi 默认检测；`builtinCatalog` 实例直接用 pi 目录 classifier 自带的 `compat`。
- 可扩展：`registerDecisionProtocol({ id, classify })` 可注册新协议（`decisionApi` schema 接受任意 ≤64 字符协议 id，运行时未知协议报 `PROVIDER_UNAVAILABLE`）。
- 统一输出：`safe | needs_approval | catastrophic | unknown`；结构化协议的 `reason` 由本地按概率分布拼装，不再把分类结果绕成 JSON 文本再解析。

### 5.3 服务契约

- 解析 `capabilityModels.decision`；未配置 → 不参与。
- 8s 超时、缓存 10 分钟 / 256 条、并发 3、低置信 safe → unknown。
- 命令脱敏；应用日志只记 hash / verdict / provider / model / 延迟，完整输入输出写入 JSONL 调用日志（§5.6）。
- `test(provider, model)` 供设置页测试。

### 5.4 接入

> 2026-12-25 起以 §5.5 为现行口径：8 类工具权限审批（`access` / `command` / `unsandboxed` / `ssh_exec` / `ssh_sftp` / `git_remote` / `mcp_tool` / `agent_tool`）都接入决策模型；本节保留为设计背景。

- 手动确认：`command` / `unsandboxed` / `git_remote` / `mcp_tool` / `agent_tool` / SSH 等卡之前，`safe` 免卡；其余弹卡。污点 / 去重标记 / `requireHuman` 不交给模型。
- 自动授权（auto）：只复核敏感 `access`；其它类别仍按静态规则弹卡，不交给模型。
- 完全控制（bypass，非无人值守）：`ssh_exec` / `ssh_sftp` 经内置判定直接免卡放行（`decision.via = 'bypass'`，先过硬命令守卫；污点 / `requireHuman` 仍逐次卡），不交给模型；其余 `NEVER_AUTO_DECIDED` 与去重标记卡也不交给模型，仍直接弹卡；其它类别按 §5.5 判断标准复核。
- 无人值守：`NEVER_AUTO_DECIDED`（含 `ssh_exec` / `ssh_sftp`）与去重标记卡不交给模型，仍直接弹卡；其余类别按 §5.5 判断标准复核。
- 硬底线与关键应用数据破坏不可被模型覆盖（含 `git_remote` 的数据目录底线）。

## 5.5 第一个场景：工具权限弹卡判定（已实施）

> 2026-12-25 落地。现有的工具鉴权先决定「是否真的需要弹卡」；只有它已经判定需要弹卡时，才把这次审批交给决策模型做第二次判断（只可能免卡，不会凭空加卡）。

- **配置**：`settings.capabilityModels.decision`（`{provider, model}`；供应商实例需存在且启用、登记了 `output` 含 `decision` 的模型或 pi 内置目录里的 classifier 模型，且该供应商有启用中的 API Key）。只有这些配置全部正确时才启用决策环节；未配置或不完整时不调用模型，行为与静态规则一致。
- **判断标准**（传给决策模型的策略，适用于本地与 SSH 远程命令 / 文件操作）：
  1. `manual`（手动确认）：Bot Home 目录内任何工具一律批准；其它目录（含 workspace / workdir / task cwd）的非敏感读操作通过；所有写操作与敏感信息读操作需要弹卡。
  2. `auto`（自动授权）：仅用于复核敏感文件访问（`access`）——Bot Home 目录内自动批准；其它目录的敏感信息读写需要弹卡，其它读写操作自动批准。命令、沙箱外执行、git 远程、MCP 工具、外部智能体工具在自动授权档仍按静态规则弹卡，不交给模型（与 `tiers.ts` 的 `AUTO_APPROVED_KINDS` 一致）。
  3. `bypass`（完全控制）：除灾难性命令外，其它操作一律自动批准。
- **接入位置**：`ApprovalsService.request` 在静态层级自动决定（`tierAutoDecides`）之后、创建卡片之前调用 `PermissionDecisionService`。自动授权档的敏感 `access` 不再被静态自动批准，而是进入决策模型 / 弹卡路径。
- **不进模型的路径**：去重标记卡（payload 带 `priorEffect`，上次结果未知 / 已执行过）任何档位都不交给模型；`NEVER_AUTO_DECIDED` 类别在 `auto` / `bypass` / `unattended` 档不交给模型（`manual` 档的 `ssh_exec` / `ssh_sftp` 仍可交给模型复核）；`auto` 档只复核敏感 `access`，其它类别按静态规则弹卡。
- **可参与决策的类别**：`access`、`command`、`unsandboxed`、`ssh_exec`、`ssh_sftp`、`git_remote`、`mcp_tool`、`agent_tool`。`mail_send` / 交接 / Profile / 键鼠操控 / worktree 应用等人工硬底线与 `requireHuman`、污点外发（`tainted`）、去重标记仍直接弹卡，不交给模型。
- **结论处理**：统一输出 `safe | needs_approval | catastrophic | unknown`。只有 `safe` 且置信度 ≥ 0.7 才免卡（`decision.via = 'decision'`，`autoApproved = true`，`approval_auto` 审计带决策模型元数据）；`needs_approval` / `catastrophic` / `unknown` / 超时 / 解析失败 / 调用失败都保留弹卡。硬灾难性与关键应用数据破坏即使模型误判 `safe` 也会被静态命令守卫（`catastrophicCommandVerdict`）驳回，不得自动放行；`git_remote` 同样过数据目录底线（`commandTouchesDataDir`）。`access` / `mcp_tool` / `ssh_sftp` 无法从命令文本静态判定，其关键应用数据保护依赖提示词的保守口径与静态规则，不做命令文本底线。
- **服务契约**：8s 超时、10 分钟 / 256 条缓存、并发 3、命令与参数先脱敏再发送；应用日志（pino）只记 hash / verdict / provider / model / 延迟 / 是否缓存命中；每次调用的完整（脱敏后）输入与输出（含 protocol / answers 摘要 / usage）另写入 `{logsDir}/decision-model.jsonl`（§5.6）。实现见 `packages/core/src/decision/`。
- **SSH**：`manual` 档下决策模型判定 `safe` 的审批结果对 `ssh_exec` / `ssh_sftp` 生效（`approvedBy: 'decision'`），不创建命令级 grant；`auto` / `unattended` 档不交给模型（`NEVER_AUTO_DECIDED`），仍直接弹卡；`bypass`（完全控制，非无人值守）档由内置判定直接免卡放行（`decision.via = 'bypass'`、`approvedBy: 'bypass'`，不调用模型、不创建 grant），硬命令守卫仍先拦截灾难性 / 关键应用数据破坏（抛 `CATASTROPHIC_COMMAND` / `COMMAND_GUARD_BLOCKED`，不出卡），污点与 `requireHuman` 仍逐次卡；SSH 服务层对非 `decision` / `bypass` 来源的 `autoApproved` 仍按 fail closed 拒绝。

## 5.6 决策模型调用日志（已实施）

- **文件**：`{logsDir}/decision-model.jsonl`（与 `kepcup.log` 同目录；桌面端默认 `~/.kepcup/logs/decision-model.jsonl`）。每行一个 JSON 对象，按调用顺序追加；同步写入，应用退出后文件即完整。
- **轮转**：单文件上限 2 MiB；追加会超限时把当前文件改名为 `decision-model.jsonl.1`（只保留 1 个旧文件），再写新文件。写日志失败只记一条应用日志 warn，不影响决策。
- **记录范围**：只记实际模型调用（`ok` / `parse_error` / `timeout` / `cancelled` / `error`）；未配置 / 配置不完整 / 设置读取失败不写记录；缓存命中写一条 `cached: true`、`outcome: "cache_hit"`，不重复写 prompt 与原始输出，用 `hash` 关联首次调用。
- **字段**：`ts`（ISO 时间）、`event: "permission-decision"`、`mode` / `modeSource`（授权级别与来源）、`approvalKind`、`provider`、`model`、`hash`（provider + model + 脱敏请求的 sha256 前 16 位）、`cached`、`outcome`（`ok | parse_error | timeout | cancelled | error | cache_hit`）、`verdict` / `confidence` / `reason`（服务最终结果，含低置信度降级）、`latencyMs`、`systemPrompt` / `userPrompt`（脱敏后的完整输入）、`rawOutput`（chat-JSON 回退的模型原始文本，脱敏 + 单字段上限 20 000 字符）、`parsed`（解析后的 verdict / 置信度 / 理由；无法解析时为 `null`）、`protocol`（实际协议 id）、`answers`（结构化答案摘要：选中项 / 概率 / 置信度，已脱敏）、`usage`（token 用量摘要，协议上报时记录）、`error`（异常信息，脱敏）。
- **脱敏**：prompt 先经 `sanitizeDecisionValue` + `secrets.redact`，落盘前再次 redact prompt / 原始输出 / reason / error；不落未脱敏原文与 API Key。

## 6 实施分期

| 阶段 | 内容 | 是否必需 |
|---|---|---|
| **P0** | 窄化静态守卫：`/dev/null`、删除数据目录只读底线、收窄关键数据破坏、`killall` / `xargs` 误杀修复 | **必需** |
| P1 | `decision` 能力、设置目录、厂商模板、设置 UI | 可选 |
| P2 | 决策服务与适配器 | 可选 |
| P3 | 审批 / 执行接入 | 可选 |
| P4 | 文档、i18n、测试收口 | 必需 |

P0 独立可交付；完成后任务 Loop 的误杀应消失，不依赖任何模型。

## 7 影响与兼容

- **无数据库迁移**。
- **行为变化（有意）**：
  - 完全控制下读取 `~/.kepcup/**` 不再被拦。
  - 完全控制下 `skills-library` / `toolchains` / `plugins` / `cache` / workspaces / Bot Home 的普通写入与删除不再被拦。
  - 关键应用数据（DB / config / logs / backups / 数据目录根）的破坏性写入仍拦。
- **未配置决策模型时行为完全由静态规则决定**。
- **媒体能力不变**：`decision` 不是媒体能力，`media` 网关排除。

## 8 非目标

- 不把静态守卫做成沙箱；脚本 / 解释器 / 变量拼接仍是残余风险。
- 不再做“整个应用数据目录只读也拦”的文本规则。
- 不默认把每条命令发给模型。
- 不判断 `egress` 与 `mail_send` / 交接 / Profile / 键鼠操控 / worktree 应用等 workflow / 人工硬底线审批（2026-12-25 起 8 类工具权限审批已由 §5.5 接入：`access`、`command`、`unsandboxed`、`ssh_exec`、`ssh_sftp`、`git_remote`、`mcp_tool`、`agent_tool`）。
- 不允许模型覆盖硬灾难性与关键应用数据破坏。

## 9 验收

1. 完全控制下 `ls -d ~/.kepcup/skills-library/poster-design@* 2>/dev/null` 直接执行。
2. `ls -la 2>/dev/null`、`npm test > /dev/null 2>&1` 直接执行。
3. `cat ~/.kepcup/main.db`、`grep -r secret ~/.kepcup`、`bash -c "cat ~/.kepcup/main.db"` 直接执行。
4. `rm -rf ~/.kepcup`、`rm -rf ~/.kepcup/main.db`、`echo x > ~/.kepcup/main.db`、`rm -rf ~/.kepcup/bots` 仍拒绝。
5. `rm -rf ~/.kepcup/skills-library`、`echo x > ~/.kepcup/skills-library/x`、`rm -rf ~/Downloads`、`rm -rf ~/.ssh` 放行。
6. `killall -9 node` 放行；`killall -9 -r .*` / `killall -9 -u root` 拒绝。
7. `find / | xargs rm -rf` 拒绝；`find ./dist -type f | xargs rm -f` 放行。
8. `rm -rf /`、`dd of=/dev/sda`、`shutdown` 仍拒绝。
9. 未配置决策模型时，除上述行为变化外保持不变。
10. 定向测试通过。
11. 决策模型调用写入 `{logsDir}/decision-model.jsonl`：含脱敏后的输入（system / user prompt）、模型原始返回与解析结果、verdict / 置信度 / 理由、provider / model / 延迟与异常；轮转生效；密钥不落盘。

详细任务、文件清单与测试命令见执行方案。
