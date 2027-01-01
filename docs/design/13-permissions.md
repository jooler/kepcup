# 13 访问授权（软隔离）

> **D155（2026-12-14）**：命令守卫的窄化与决策模型见 [68-command-guard-and-decision-model.md](68-command-guard-and-decision-model.md)。P0 已实施：删除“整个 `~/.kepcup` 只读也拦”的底线，只保留硬灾难性与关键应用数据破坏；应用数据读取、`/dev/null`、普通 `killall -9 <name>`、非根目录 `xargs rm -rf` 放行。决策模型是可选后续。

## 原则

- 与主流编程 Agent 一致：**只读默认放行，写入默认收窄**——普通文件可直接读取（便于跨仓库、查系统信息）；workspace / workdir / 本 Bot 的 Bot Home（D154；信任模式默认开启时该 Bot 的所有 run 都可读写自己的 home，关闭后仅 `cwd:'home'` 写任务可写）以外的**写入**、敏感位置与应用数据目录仍按授权处理。
- 软硬结合：
  - **文件工具**（读、写、编辑、搜索、列目录）由工具网关按路径精确检查：普通读取放行，越界写入与敏感读取请求授权（软隔离）。
  - **命令行**在沙箱中执行，沙箱规则在每条命令执行前按当前授权实时生成（硬隔离）。命令可能间接访问任意路径，无法靠解析命令判断，因此不能只靠软隔离。

## 默认可访问范围

| 位置 | 默认 |
|---|---|
| 当前 workspace | 读写（对话轮 / 只读任务只读；仓库控制文件除外，见下） |
| 本 Bot 的 Bot Home（D154） | 信任模式默认开启：该 Bot 的所有 run 都可读写自己的 home，敏感文件名也放行；信任新增的写入者不持 home 租约 / 不参与 claims（last-writer-wins），home 任务之间仍共享写租约 + 文件级认领。关闭后读直接放行、写仅 `cwd:'home'` 的写任务（内置引擎共享写租约 + 文件级认领，外部智能体独占 `home:{botId}`），敏感文件名拒绝 |
| 当前对话的 workdir | 读写（写入需持有写入租约，D140-1 起可多个共享写任务并存，见 [08-workdir.md](08-workdir.md#并发写入租约)；仓库控制文件除外） |
| worktree 任务的隔离目录（D140-4） | 读写（不经授权卡；主工作目录对该任务只读）。位置与双根规则见 [10-sandbox.md](10-sandbox.md#worktree-双根d140-4-修订) |
| 系统目录、工具链目录 | 只读 |
| 本机其他位置 | 读：直接放行；写：需授权 |
| `~/.ssh`、系统钥匙串、`~/.aws`、`~/.config/gh` 等敏感位置 | 需授权，授权卡片醒目警告；对 ssh-ops 生效的 Bot 是硬拒绝（不可授权，见 [65](65-ssh-ops.md) §10） |
| `~/.kepcup`（应用数据目录） | 永远不可授权（本 run 的 workspace 与本 Bot 的 Bot Home 是精确例外，见 [10-sandbox.md](10-sandbox.md#文件系统规则)）。Bot Home 例外要求 home 为已存在的真实目录且 `canonicalPath(botHomePath)` 等于词法路径；home 缺失或 home / 父链是符号链接时不豁免（fail closed） |

- **D140-2 修订（沙箱读侧对齐）**：沙箱内命令同样**可读整机**（用户主目录其余部分、其他检出直接可读），只禁读应用数据目录、敏感凭证清单、workdir 保护规则与 `.worktree/` 内部目录（其他任务的树）；写入范围不变（越界写入与敏感读取仍按授权处理）。**信任模式例外**：本 Bot 的 home 在信任开启时对任何 run 可读写（含 `.env*` 等敏感名），关闭后回到 home 的严格读写规则；其他数据目录仍只读 / 不可写。见 [67 §5.4](67-bot-home.md#54-信任模式d154-补充-2默认开启)。

- **仓库控制文件**（`.git/config`、`config.worktree`、`.git/modules/*/config`、任何 `hooks/` 下的文件、`info/attributes`（含子模块的），以及会把 git 指向别的仓库的文件：`.git` 指针文件本身、`commondir`、`worktrees/<名>/gitdir`、`objects/info/alternates`）：在 workspace / 持有租约的 workdir / 本 Bot 的 Bot Home（信任关闭时的 `cwd:'home'` 任务）内，文件工具写入也需授权（卡片按敏感位置醒目警告）。**信任模式开启（默认）时，本 Bot home 内的这些文件直接放行**（host 侧不再出卡；srt 内置的 `.git` 强制 deny 不要求绕过）。workspace / workdir 内的仓库控制文件两种模式下都仍需授权。git 会按这些文件执行程序（fsmonitor、diff / filter 驱动、hooks）或改读别的仓库，而只读白名单里的 git 命令在逐条确认模式下不经确认、在沙箱外运行（审查修复，DEV-028）。读取不受影响。
- **宿主页面的例外**：宿主自己往 `<workspace>/.attachments/` 复制附件（`get_attachment` 的二进制分支、D94 分享附件的 workspace 副本）不经模型授权——字节与文件名都来自宿主，不是模型给的路径。例外只覆盖 `<workspace>/.attachments/` 目录本身（`checkHostCopyPath`）：`hostDir` 被符号链接指到别处、或文件有指向 workspace 外的硬链接时一律拒绝。D94 的分享副本物化在上下文组装时由宿主发起，同样走这个例外——只读 run（对话轮、只读任务）也能拿到副本路径。

## 授权

```text
Grant
  id
  bot_id
  conversation_id
  path            -- 文件或目录
  access          -- read | write（write 包含 read）
  duration        -- once | task | conversation
  run_id          -- once / task 时绑定的执行（D140）
  created_at
  revoked_at
```

- 授权**只给提出申请的 Bot，只在当前对话内有效**。项目组里其他 Bot 需要时各自申请。
- **一张卡可含多条路径（D140 §1.2）**：一条命令被沙箱拦截多个路径时合并成**一张** `access` 卡（payload `paths: [{path, access}]`），批准后逐路径建 grant（同一 Bot、同一对话、同一时长）；历史单路径卡（`path`）照常可决定。`request_access` 仍是单路径工具（批量写入按路径逐个申请）。
- 有效期三种：
  - **仅这一次**：本次执行结束即失效。（**D75 修订**：收紧为**单次工具调用**即失效，并加绝对时限 `GRANT_ABSOLUTE_TTL_MS`（10 分钟）兜底——任务可长达数小时，「随 run 结束才失效」在长任务里等于「整个任务一直允许」；需要整任务有效的改用「本任务内」或「本对话内一直允许」。「单次工具调用」= **使用该授权的那一次调用**：越界当场批准的授权归批准它的调用、调用结束即撤销；`request_access` 的预授权在被用到前不属于任何调用，由**随后第一次真正用到它的调用认领并消费**（文件工具命中，或并入某条命令的沙箱策略——`bash` 把可见的 once 授权全部并入并消费）；同一 run 内并行的调用不共享 once 授权；外部智能体权限请求的「仅这一次」不落授权。见 DEV-009 与 [30 §7.3](30-supervisor-and-tasks.md#73-授权与审批d37-收紧)）
  - **本任务内允许（D140 §1.2，`task`）**：有效期到**该 run 结束**（`runs` 行终态，`grants.expireForRun` 随 run 一起失效）。跨该 run 的多次工具调用有效，不跨任务 / 接续 / 子 run（子 run 是新 run，需要自己的授权），也没有独立的绝对时限。`access`、外部智能体的 `agent_tool` 路径请求与网络授权（`request_network`）提供该档；`mcp_tool` / `git_remote` / 非网络通道的 `egress` 卡不提供。
  - **本对话内一直允许**：直到用户撤销。
- 没有永久授权。
- 用户可以在界面中查看当前对话的全部授权，随时撤销。
- **撤销即中断（D78）**：用户在任务运行中主动收紧授权时，受影响的进行中任务（`running` / `waiting_approval` / `waiting_lease`）立即中断：取消其（含子代理的）待决审批，任务记为 `interrupted`（原因 `permission_revoked`，任务卡显示「授权已被撤销，任务已中断。请检查已完成的操作后再重试」），之后只能由用户在任务卡上检查后重试；撤销处提示「已中断 N 个进行中的任务」，不弹确认。中断的执行过程与重试闸门见 [30 §7.4](30-supervisor-and-tasks.md#74-崩溃与恢复d49d67)。
  - 撤销路径授权（`grants.revoke`）→ 中断该授权所属 Bot 在该对话里的任务；「仅这一次」与「本任务内」授权只中断它所属 run 的任务（子代理的上溯到父任务；属于对话轮的不中断任何任务）。
  - MCP 设置收紧（`settings.update` / `bots.update`）：server 被删除 / 停用、被移出 Bot 的勾选（`mcp_server_ids`）、`autoApprove` 由开改关（工具列表已知时只算真正由免审变成确认的工具，未知时按整个 server）、逐工具停用或有效审批由免审改为确认（含只读工具的默认免审被改为确认）→ 中断勾选了该 server 的 Bot 的任务（按 Bot 粒度，不看任务是否用过该工具）。
  - 切换 Bot 的浏览器资料（D77；`bots.update`，或共享资料被删除后改回私有）→ 只中断该 Bot「用过浏览器」的任务（判定见 [30 §7.4](30-supervisor-and-tasks.md#74-崩溃与恢复d49d67)），原因 `browser_profile_changed`，任务卡显示「浏览器资料已切换，任务已中断。请检查已完成的操作后再重试」（[14 §隔离](14-models-and-browser.md#隔离)）。
  - 不算撤销：「仅这一次」授权随调用结束或绝对时限自动失效、「本任务内」授权随该 run 结束自动失效、任务自然结束、无关设置的保存。还在排队（submitted）的任务不中断，启动时按新权限执行；对话轮不中断（它只读，撤销后其后续调用自然失败）。
- 删除对话、删除 Bot、从群中移除 Bot 时，相关授权一并失效。
- 授权范围内的写入同样需要写入租约（按目录）。
- **污点 = 断网（D140-3）**：对话处于污点期（读取过连接应用数据，[29 §8.3](29-connected-apps.md#83-prompt-注入与数据外泄致命三要素)）时，沙箱命令的**外部网络被切断**（localhost 与绑定 workdir 的开发服务器端口保留；`open` / `allowlist` 策略同样断），不再为每条命令弹外发卡；「完全控制」级别在污点期也不脱离沙箱联网（沙箱不可用时降级为逐条确认）。模型需要联网时调用 `request_network(hosts?, reason)`：只弹**一张** `egress` 卡（通道「外部网络」，内容为主机列表或「任意外部主机」），时长**仅这一次 / 本任务内 / 本对话内**三档（自动批准时按「仅这一次」写入）；批准后外网按所选时长放开（带 hosts 时放开为主机白名单；Bot 自身网络策略为 `none` 时仍不放开）。放行的有效期不超过污点窗口（**60 分钟滑动续期**，D140-3 由 24 小时收紧）；「本任务 / 仅一次」随 run 结束失效，应用数据被再次读取（污点置位 / 续期）即全部作废。其他外发通道（联网读取、浏览器、应用与 MCP 写工具、git 远程）在污点期仍逐次确认。**外部智能体（ACP）不受断网机制影响**：其沙箱网络由智能体自身控制，宿主切不断，污点期保持逐请求卡（[28](28-external-agents-acp.md)）。已知限制：srt 的网络配置是全局单例，网络策略不同的命令不能并发（切换会先排空在途命令），`request_network` 的主机白名单会加剧切换。
- 可回退性：
  - 文件工具的写入在修改前逐文件备份，可以回退。
  - 命令行对授权目录的改动不保证可以回退，授权卡片中会注明。

## 流程

### 文件工具越界

普通读取不受限：workspace 以外的文件可直接读取（敏感位置与应用数据目录除外）。**写入**越出 workspace / workdir / 本 Bot 的 Bot Home（信任模式默认开启时该 Bot 的所有 run 可写自己的 home；关闭后仅 `cwd:'home'` 写任务可写，D154），或读取敏感位置时，才走授权：

1. 工具网关发现目标路径超出当前可访问范围，loop 暂停，对话中出现**授权卡片**：申请的 Bot、路径、读还是写、Bot 给出的原因。一条命令被沙箱拦下多个路径时，合并成**一张**卡（逐项列出路径与读 / 写）。
2. 用户选择：仅这一次 / 本任务内 / 本对话内一直允许 / 拒绝。
3. 批准后继续执行（多路径卡逐路径建授权）；拒绝时工具向 Bot 返回“用户拒绝”，由 Bot 自行调整做法。

- 即使用户在消息中明确要求处理工作目录外的文件，**写入**仍会弹出授权卡片（一次点击即可），防止 Bot 误解路径。
- Bot 也可以在批量操作前主动调用 `request_access(path, access, reason)` 逐个路径预申请（主要用于批量写入；普通读取无需申请）。
- 等待授权期间 loop 处于暂停状态，不消耗 token；用户的新消息照常在下一步注入。（**D75 修订**：只有**任务**会等审批——对话轮永不等用户，敏感读取与越界写入当场失败（`PATH_OUT_OF_SCOPE`）并提示派任务，不发起审批（见 DEV-014）；任务等审批期间用户的新消息进入下一个对话轮，由 Bot 决定是否 `inject_task`。）

### 命令行

- 每条命令执行前，按 workspace、workdir（写入租约）、本 Bot 的 Bot Home（D154；信任开启时对所有 run 读写，关闭时仅 `cwd:'home'` 写任务读写）与当前有效授权生成沙箱规则。
- 命令因沙箱限制失败时，沙箱会报告被拦截的路径；一次命令拦下多个路径时合并成**一张** `access` 卡（批准后逐路径建授权）。Bot 据此调用 `request_access` 申请授权，批准后重新执行（选「仅这一次」时，预授权由重跑的那条命令认领；中间若先跑了一条无关命令，预授权会被它用掉，需要重新申请）。
- 命令的交互执行（交互模式、凭据注入）与各平台的降级规则见 [15-interactive-execution.md](15-interactive-execution.md)。

### worktree 隔离（D140-4）

- `start_task({ isolation: 'worktree' })` 的写任务在 `<workdir 父目录>/.worktree/<basename>-<短id>/` 的独立 git worktree 中执行（起点 = 含未提交改动的工作区状态）。**隔离目录对该任务默认可读可写、不经授权卡**：写入租约键在树根，沙箱可写挂载 = 树根 + `<git-common-dir>/worktrees/<name>` + `<git-common-dir>/objects`；主工作目录对该任务只读，文件工具写主目录被拒（提示把改动写在隔离目录，任务结束后应用）。
- workdir `protectRules` 的禁读 glob 随树根重锚（同一份 `.env` 在副本上仍不可读）；`.worktree/` home 对绑定该 workdir 的所有其他 run 读禁，只有本任务自己的树经 deny-then-allow 精确重开。
- 任务结算且有改动时出**一张** `worktree_apply` 卡（改动文件与增删行）；批准 → 宿主以三方合并应用回主工作目录并删除隔离目录；冲突 / 拒绝 → 保留隔离目录（`applyState` = `conflict` / `kept`），可在终端手动合并。
- `worktree_apply` 在自动授权档下**不自动批准**（`NEVER_AUTO_DECIDED`），由用户亲手决定；完全控制（`bypass`）档是黑名单模式，不在黑名单里，按用户要求免卡自动批准（2026-12-31 口径）。
- 只有内置引擎 + srt 支持 worktree；ACP 引擎返回 `INVALID_INPUT`，挂载式沙箱后端（WSL / Podman / Lima）返回 `WORKTREE_NOT_AVAILABLE`（见 [28](28-external-agents-acp.md) §6、[10](10-sandbox.md#worktree-双根d140-4-修订)）。

### 沙箱外执行

- Bot 可以调用 `request_unsandboxed(command, reason)`，申请在沙箱外执行某一条命令（例如需要调用 Docker、系统钥匙串的命令）。
- **每次都必须由用户确认**，没有“一直允许”；卡片显示完整命令并醒目标出风险。
- 沙箱外执行的改动不保证可以回退。

### git 远程操作

- 远程操作走 `git_remote` 工具，由核心服务在沙箱外用用户本机凭据代为执行（凭据不进沙箱，见 [10 §git](10-sandbox.md#git)）；每次需用户确认。
- push / pull / fetch（后续参数**不带选项**）的审批卡可选「仅这一次 / 本对话内一直允许 / 对该 Bot 总是允许」；选了后两者即落持续授权（`git_remote_grants`，键为 Bot + 操作 + 远端），命中后同操作同远端免卡。`clone` / `remote_add` / `init` 与带选项（`--force` / `--delete` 等）的调用不落授权、始终逐次确认。
- 授权随对话删除（外键级联）、Bot 删除 / 移出群（core 撤销）失效；撤销界面沿用授权面板。

### SSH 运维（D152）

- 远程命令走内核的 `ssh_exec`（P1 SFTP 走 `ssh_sftp`），由 core 的 SSH broker 在宿主建连；插件清单只是纯数据（`instances: ['ssh-host']`），Bot 与插件都不接触私钥 / 密码，凭据只在 `SecretsService`。每次执行需审批或命中命令级持续授权（`ssh_host_grants`：Bot + 主机 + verb + 精确命令 hash，7 天），root / `sudo` / 破坏性命令永不落 grant，污点期无视 grant 强制逐次卡；静态可证明的纯只读命令在所有权限档（含 `manual`）下走只读分级免审批（`approvedBy: 'auto'`，不建 grant；fail closed，写 / 删除 / 歧义命令仍出卡；见 [65](65-ssh-ops.md) §9.1.1）。完全控制（`bypass`）档是黑名单模式：不在黑名单的 `ssh_exec` / `ssh_sftp`（含污点期）经内置判定免卡放行（`approvedBy: 'bypass'`，不建 grant），命中黑名单（硬灾难性命令、关键应用数据破坏）的直接拒绝并返回原因（`CATASTROPHIC_COMMAND` / `COMMAND_GUARD_BLOCKED`）。
- **撤销来源**：手动撤销 grant、取消 Bot 主机绑定、停用 / 卸载插件、Bot 软删 / 移交、主机删除、主机身份字段变更。撤销即断该 `(Bot, 主机)` 会话、取消待决 `ssh_exec` 审批并中断在途任务：只中断用过该主机的任务；SSH 能力被整体收回（如 Bot 软删）时保守地中断该 Bot 全部进行中的任务。任务中断原因为 `ssh_revoked`；绑定变更审计为 `ssh_bot_bindings_changed`，grant 撤销审计为 `ssh_grant_revoked`。对话删除只按外键级联删除该对话作用域的 grant 行，不断开会话、不额外发中断事件。
- **围栏**：对 effective 插件集含 `io.kepcup/ssh-ops` 的 Bot，文件工具读写 `~/.ssh` 直接 `SSH_FENCE`（不可授权、不进审批卡）；`bash` 内直连 `ssh` / `scp` / `sftp` 与带远端目标或 `-e ssh` / `--rsh=ssh` 的 `rsync` 在沙箱 / 免沙箱判决之前硬拒绝；`git` 走 github.com 的 SSH 传输放行（含 `origin` 等配置化 remote 名解析出的 GitHub SSH URL），其它主机的 SSH / 仿冒域名 / `ext::` / 配置覆盖仍拒；`bypass` 档下这也是黑名单的一部分（命中直接拒绝，不建卡）（[65](65-ssh-ops.md) §10）。
- **审计**：主机增删改、指纹信任 / 替换、绑定变更、每次执行、grant 创建 / 使用 / 撤销、围栏拒绝都写 `audit_log`（action 以 `ssh_` 开头）。桌面当前没有独立的审计查看页：命令级授权在主机编辑页逐条展示 / 撤销，其余审计随本机审计日志查看（[65](65-ssh-ops.md) §11）。

### 沙箱不可用时：降级执行策略

- 当前机器上沙箱不可用时（例如 Windows 尚未启用 WSL2、Linux 尚未解除用户命名空间限制），代码执行按下面的顺序判定：
  1. **内置只读白名单**：命中内置条目且参数路径通过读取检查（敏感位置、应用数据目录仍按原规则）→ 不弹卡，直接在沙箱外执行。用户自定义条目不证明只读，只读 run 与污点期不豁免（不变）。
  2. **工作路径内可静态证明的命令**：命令是可解析的字面量（无变量 / 命令替换 / 通配 / 子 shell / 赋值前缀 / 后台；含 `#` 的命令一律不进入此通道——解析器与 shell 的注释语义不一致），不改变目录或包装执行其他命令（`cd`、`env`、`sudo`、`xargs`、shell、`timeout`、`xcrun`、`git -C` 等一律不进入此通道），不使用内联代码（`node -e`、`python -c/-m`、`perl -e`、`sed` 内联脚本等；`sed` 只允许 `-f` 指向工作路径内的脚本文件且不带 `-e`）、网络 / 安装 / 远端操作（`curl`、`wget`、`ssh`、`docker`、`npm install`、`git push` 等）或会执行其他程序的选项（`find -exec`、`rg --pre` 等），也不递归删除工作路径根目录；并且命令里**所有**可见路径操作数（含 `--opt=value` 的值、`name=value` 的整词与值、重定向目标）按符号链接解析后都落在 workspace、绑定的 workdir、任务隔离树或本 Bot 的 Bot Home（后者在信任开启时对所有 run，关闭时仅 `cwd:'home'` 任务，D154）内 → 不弹卡。每条路径同时过**读取与写入**检查：读取检查保证 workdir `denyRead` 与敏感路径仍生效，写入检查保证写域 / claims / git 控制文件；需要写入租约的路径回落到确认卡（不在判定阶段替用户取租约）。git 命令还会跑 `gitExemptionRisk`（仓库配置 / gitdir 间接），被撤销的命令不进入此通道。只读 run 不会走到这里。
  3. **其余命令**：逐条确认，批准后在沙箱外执行。
- 污点期（D73）保持逐条确认（内置只读白名单除外）：自动执行不能成为读取过连接应用数据后的静默外发通道。只读 run（D75）仍只能执行内置只读白名单。
- 每次沙箱外执行前仍过灾难命令守卫（`permissions/command-guard.ts`），「完全控制」只会放宽审批，不放宽这条底线。D155 起守卫只拦**硬灾难性**与**关键应用数据破坏**：`~/.kepcup` 根、main.db / runs.db / config.json、logs / backups、`bots` 整体与 `bots/*/home` 写入的破坏性命令仍拒；应用数据读取、skills-library / toolchains / plugins / cache 与 workspaces 的普通写入放行。目录例外仍有本 run 的 workspace 与本 Bot 的 Bot Home（信任模式开启时对任何 run，关闭时仅 `cwd:'home'` 任务）。
- 边界：通道 2 是**文本级**策略，不是沙箱——工作路径里的项目代码（`npm test`、`node script.js`、`make`）被视为可信，脚本内部可以写出工作路径；静态扫描只保证命令行上可见的路径与危险形态。无法证明的命令仍然逐条确认。

沙箱外执行只在这些情形发生：用户对每一条命令明确确认、当前对话处于「完全控制」级别，或命令通过上面的只读白名单 / 工作路径内静态策略。

### 外部智能体引擎（D72）

Bot 使用外部智能体引擎（Claude Agent / Codex 等，见 [28-external-agents-acp.md](28-external-agents-acp.md)）时，智能体自带的文件与命令工具在其**自身进程与自身沙箱**中运行，不经工具网关的路径检查，也不在 KepCup 沙箱中执行——这是对 D35 / D27 的明确让渡。规则：

- 同样不成立的还有：workdir `protectRules` 的禁读 / 禁写、Bot 的 `network_policy`，以及「workdir 以外的普通读取」——内置网关与智能体沙箱一样允许整机只读（敏感位置与应用数据目录除外）。只有智能体主动请求权限时才能拦截。
- 智能体的工作目录限定为本次任务 cwd（workdir / home / workspace）；智能体自身沙箱必须开启（Claude 原生沙箱、Codex `workspace-write`），**永不**使用其 bypass / auto / full-access 模式；智能体侧的仓库配置（Claude `.claude/settings.json` 的 hooks 与 allow 规则）不加载。
- 智能体发起的权限请求（ACP `session/request_permission`）由宿主分级：KepCup 自身工具（经宿主 MCP 桥）直接放行、在桥内另走本文的审批；路径先判「本次任务 cwd、本 Bot 的 Bot Home 与技能目录」→「应用数据目录其余部分：一律拒绝」→ 常规访问范围；普通读取直接放行，越界写入与敏感读取走「授权」卡片（审批类型 `agent_tool`，有效期为“仅这一次 / 本任务内 / 本对话内”，`task` = 到该 run 结束，D140 §1.2；目标可能与展示路径不同的 `targetUncertain` 请求只有「仅这一次」）。三个权限档位实际做的事（f2b9627 起；`ask` 档界面名「编辑前确认（沙箱内命令自动）」，键名不变）：

  | | 只读 `read_only` | 工作区 `workspace`（默认） | 编辑前确认 `ask` |
  |---|---|---|---|
  | 工作目录内的文件工具写入（Edit / Write …） | 拒绝 | 自动放行（`.git` 内与智能体配置文件除外：弹卡） | 逐次弹卡（「本对话内」授权后不再问） |
  | 沙箱内命令（智能体确认在其 OS 沙箱内，目前只有 Claude） | Claude 禁用 Bash；其余拒绝（内置只读白名单除外） | 自动放行 | 自动放行 |
  | 沙箱内命令的写入（如 `sed -i`、`npm install`、构建产物） | — | 随命令放行，只受智能体沙箱的写入范围约束（工作目录） | **同样随命令放行，不逐次确认**——「编辑前确认」只管文件工具 |
  | 沙箱内命令要连接新主机（Claude 沙箱代理逐主机询问） | 拒绝 | 弹卡；批准后该会话内对此主机不再询问 | 同左 |
  | 沙箱外命令（无 OS 沙箱的智能体、Codex 的全部命令请求） | 拒绝 | 逐条弹卡（只有「仅这一次」） | 逐条弹卡 |
  | 联网读取（WebFetch / WebSearch） | 放行 | 放行 | 逐次弹卡 |
  | 污点期间（D73，见下） | 联网读取弹外发卡 | 沙箱内命令、主机询问、联网读取都逐次弹外发卡（内置只读白名单命令除外）；ACP 不改为断网（D140-3 的断网模型只作用于内置引擎的沙箱，宿主切不断智能体自身的沙箱网络） | 同左 |

  命令命中**内置**只读白名单且在智能体沙箱内可直接放行；用户自定义条目在只读档与污点期间不算。
- **沙箱内命令的自动放行由谁执行（D73 × f2b9627，DEV-028）**：Claude 的 `autoAllowBashIfSandboxed` 让 Claude Code 自己放行沙箱内 Bash，宿主看不到这些命令，污点外发闸门就无从生效；而 SDK 只在建会话时读沙箱设置（ACP 没有中途修改的入口），污点又可能在会话中途出现。因此**污点外发控制开着时（默认）**宿主关掉 SDK 的自动放行，每条 Bash 经权限请求由宿主裁决：未污点时照样自动放行（用户感受不变，并留下审计），污点期间逐条弹外发卡；该开关关闭时交给 Claude Code 自动放行。开关进会话指纹，切换后会话不再复用。
  - **残留风险**：沙箱代理对**本会话里已批准过的主机**不再询问（Claude Code 按会话记住），所以污点出现前已在运行、且连接的是此前批准过的主机的命令，其流量不会再弹卡；「加载我的个人配置」开启时，用户 Claude 配置里的 `sandbox.network.allowedDomains` / `WebFetch(domain:…)` 放行规则同样不经宿主。污点出现**之后**发起的每条命令都会先弹外发卡。
- 完全控制（`bypass`）档对 `agent_tool` 免卡自动批准并审计，但保留 `agent_tool` 自己的数据目录底线（与 D155 后沙箱外命令的“关键应用数据”守卫是两套；命中即按黑名单直接拒绝）：**路径读取** workspace / 本 Bot 的 Bot Home / 技能目录放行；**路径写入** workspace（按档位）、Bot Home 仅当会话 cwd 为 home（**信任模式开启时任何 cwd**）、技能目录只读；其余数据目录拒绝。
- 写入租约在 run 开工前显式取得、整个 run 持有，检查点按租约起止前后快照，回退照常可用。（D75：外部智能体只跑任务；只读任务强制 `read_only` 档、不取租约，写任务的租约由任务层在启动前取得。）
- 没有 OS 沙箱的智能体（如 OpenCode）在「工作区」档下工作目录内编辑可放行，但每条命令都弹卡；沙箱不可用的平台（如 Windows 上的 Claude Agent）强制「每次确认」档，等同逐条确认模式。
- Bot 详情持续标示「隔离由外部智能体自身沙箱提供」，并披露读取让渡：智能体自带的联网读取在只读 / 工作区档不逐次确认；部分智能体（如 Codex）的沙箱可不经请求读取整台电脑，包括应用数据目录。
- 只读命令白名单只对智能体能确认「在其自身沙箱内运行」的命令生效；其余命令（包括 Codex 发来的全部命令请求——它只为越出沙箱的命令发请求）一律弹卡，只读档直接拒绝。命令的工作目录位于应用数据目录（workspace、技能目录、或会话 cwd 为 home 时的 Bot Home 除外；**信任模式开启时此 Bot 的 home 从任何 cwd 都除外**）时直接拒绝。

## 只读命令白名单

逐条确认模式下，白名单中的命令**无需确认**直接执行。沙箱可用时命令本就无需确认，白名单不起作用。

- 内置默认白名单只包含只读 / 探测命令，例如 `ls`、`pwd`、`cat`、`head`、`tail`、`wc`、`file`、`stat`、`du`、`tree`、`which`、`grep`、`rg`、`find`、`echo`、`dirname`、`basename`、`realpath`，`git status` / `diff` / `log` / `show` / `branch`（只豁免列出）/ `rev-parse` / `blame` / `ls-files` 等，以及 `node` / `npm` / `python` / `pip` / `tsc` / `eslint` / `prettier` / `ruby` / `php` 的版本探测。**不**包含会加载项目控制的代码或联网下载工具链的探测：`pnpm` / `yarn`（corepack 按 `packageManager` 下载）、`cargo` / `rustc`（rustup 按 `rust-toolchain.toml`）、`go version`（`GOTOOLCHAIN`）；也不包含 `npm test`、`pnpm build`、`curl`、`rm` 等（用户可自定义添加并自担风险）。内置集合由单测按形状钉住，新增条目要显式决定；旧版本补种过的这些探测在升级后删除。
- 新版本新增的内置条目在已有安装上默认启用（用户停用过的条目不会被重新启用）；界面暂无「新增」标记（DEV-028）。
- 豁免执行的命令（沙箱外、无卡片）用加固的环境：`PATH` 只留绝对路径，且去掉位于 workspace / workdir / Bot Home（D154）内的项（`.`、`node_modules/.bin`、direnv 加的 `bin`）；Windows 另设 `NoDefaultCurrentDirectoryInExePath=1`、PowerShell 用绝对路径（不从工作目录捡同名程序）；关闭 corepack / go / npm / pip 的下载与更新检查，Volta shim 绕过（`VOLTA_BYPASS=1`，探测可能报系统版本或失败；pyenv / rbenv / asdf 等 shim 仍可能按工作目录里的版本文件**选择**已安装的版本，不执行项目代码）；git 不用 pager、不取可选锁、`core.fsmonitor=false`、`diff.ignoreSubmodules=all`（不进子模块）。豁免的 git 命令执行前（异步、5 秒上限，git 从清理后的 PATH 解析为绝对路径）先问 git 两件事，任一不过或问不出来（含 git < 2.26）就改为弹卡：① 要读的仓库——git dir、common dir、`objects/info/alternates` 里的对象目录都必须在可读范围内（防 `.git` 指针文件把 `git show HEAD:secrets.env` 引到别的仓库）；② 仓库级配置（local / worktree）里有没有只读命令真会执行的项：`core.fsmonitor`、`diff.external`、`diff.*.textconv` / `command`、`filter.*`、`include.path` / `includeIf`、`core.worktree`、`gpg.program`。`core.hooksPath`（husky）、`core.editor`、`sequence.editor`、`core.sshCommand`、`merge.*.driver`、`core.pager` / `pager.*` 不算（只读命令不会运行它们；输出不是终端时 git 不分页）。**残留**：检查与执行之间仍有极短窗口，期间另一条并行的、已获批准的沙箱外命令若改了配置或加了 filter 驱动，git 会照新配置执行（文件工具写这些文件要授权，沙箱内命令写不了 `.git/config` / hooks）。
- `git branch` 只豁免列出形式（`-a` / `-r` / `-v` / `-l` 及其组合、`--list`、`--show-current` 等），按 git 自己的参数规则解析：`--format` / `--sort` / `--points-at` 的取值是**下一个词**（`--format -l evil` 里 `-l` 是格式、`evil` 会新建分支），`--contains` / `--merged` 一类只在下一个词不以 `-` 开头时取值，`--abbrev` / `--color` / `--column` 只认 `=` 形式；取完值之后，剩下的位置参数只有在 `--list` / `-l` 下才是模式，否则就是新建分支、要确认。未知选项、缩写、`-d` / `-D` / `-m` / `-c` / `-f` / `-u` 等及其捆绑写法（如 `-qD`）都要确认。`--submodule` / `--recurse-submodules` / `-O` 在任何 git 命令里都不豁免。
- 严格匹配，以下情况不豁免：
  - 整条命令中有任何一段不在白名单中（管道、`&&`、`;` 连接的每一段都要命中）
  - 出现写入重定向（`>`、`>>`）、`tee`、命令替换（`$()`、反引号）、后台执行（`&`）、子 shell、变量赋值前缀
  - 带有写入或执行语义的参数，例如 `find -exec`、`find -delete`、`sed -i`、`git -c`
- 白名单不放宽访问范围：命令参数中的路径超出可访问范围时，仍需访问授权。
- 用户可以在设置中查看、增删白名单条目。自定义条目不一定是只读的（例如 `npm test` 会执行项目代码），添加时提示风险由用户承担。因此自定义条目：只读 run（D75 对话轮、只读任务）里不执行（`RUN_READ_ONLY`）；污点期间（D73）不豁免，改为带污点标记的命令卡；沙箱可用时污点期的联网也不再走外发卡——外网被直接切断，联网需 `request_network`（D140-3），白名单命令同样不放开外网。
- 不能添加的条目（`allowlist.add` 拒绝，审批卡「加入白名单」也不会建议）按一条原则判断：条目按前缀匹配，后面还能接任意参数，所以条目里必须已经固定下要执行的东西（具体脚本 / 子命令），固定部分本身不含加载代码、联网、改配置的参数。具体：shell、包装器（`env` / `sudo` / `xargs` / `timeout` …）、`npx` 一类下载执行、联网（`curl` / `wget` / `ssh` / `dig` …）、删改（`rm` / `mv` / `cp` / `chmod` …）程序，以及参数决定一切、没有安全前缀的程序（`awk`、`sed`、`tar`、`docker`、`podman`、`kubectl`、`gh`、`make`、`man`、编辑器）——任何形式；解释器必须写到具体脚本（`python scripts/check.py`），脚本前只允许 `-u` / `--no-warnings` 等少数无害选项，`-c` / `-e` / `-m` / `-r` / `--import` / `--require` / `--loader` 等与远程脚本一律拒绝，只有选项的前缀（`python -u`）拒绝；包管理器的动词取第一个非选项词，只有选项的前缀（`npm --silent`）拒绝，安装 / 下载执行类动词（`install` / `add` / `exec` / `dlx` …）拒绝，`run` 后必须跟具体脚本；`git` 必须带子命令，全局选项与 `config` / `submodule` / `rebase` / `push` / `fetch` 等改配置、联网、跑外部程序的子命令拒绝；含管道、重定向、替换的条目拒绝。审批卡的默认建议是第一段**完整**命令，从不缩短。

## 完全控制的黑名单模式（2026-12-31）

以前有一个**全局无人值守模式**和完全控制（`bypass`）级别两套入口；2026-12-31 起全局无人值守模式**已移除**（其效果等价于把会话设为完全控制），且完全控制改为**黑名单模式**：

- **不再弹任何需要人点的审批卡**。完全控制档下每个审批请求要么按黑名单直接拒绝并把原因作为工具错误返回，要么直接免卡放行（`decision.via = 'bypass'`，`approval_auto` 审计 `via: 'bypass'`）。覆盖所有审批类别（`access`、`command`、`unsandboxed`、`mcp_tool`、`agent_tool`、`egress`、`git_remote`、`ssh_exec`、`ssh_sftp`、`environment`、`skill_import` / `skill_preset`、`computer_control`、`mail_send`、`butler_proposal`、`bot_handover`、`profile_change`、`worktree_apply`、`group_leader_action`）；原来 `NEVER_AUTO_DECIDED`、去重标记（`priorEffect`）、污点期、`requireHuman` 挡回建卡等待的分支在完全控制档下都不再建卡。唯一例外：界面发起的 MCP App 写操作（`origin: 'app_ui'`，D73 P3）仍保留人工确认。
- **黑名单**（`packages/core/src/permissions/blacklist.ts`，只复用已有硬规则，不新增条目）：
  1. 命令守卫硬拒绝（`command-guard.ts`）：硬灾难性命令（删除 / 破坏根目录、家目录、系统树、原始磁盘、fork 炸弹）与关键应用数据破坏（`~/.kepcup` 的数据库 / 配置 / 日志 / 备份等）；歧义项（`ambiguous`，非硬）不在黑名单内。
  2. SSH 围栏硬拒绝（`ssh/fence.ts`）：ssh-ops Bot 本地命令直连 `ssh` / `scp` / `sftp` / 带远端目标的 `rsync`，以及触及 `~/.ssh` 的命令文本；git 的非 github.com SSH 传输（含解析不出 / 非 GitHub 的配置化 remote）、`ext::`、git 配置覆盖、`--recurse-submodules` 与 upload-pack / receive-pack 命令挂钩（bash 与 `git_remote` 同一策略，github.com 的 SSH 传输放行）。
  3. 数据目录底线：`git_remote` 的 URL / 参数 / cwd 触及应用数据目录；`agent_tool` 的未知目标（未识别 `kind` / 无 location 的写入 / `targetUncertain`）或触及应用数据目录。
  命中黑名单时**不建卡**，直接抛错并附可读原因（`CATASTROPHIC_COMMAND` / `COMMAND_GUARD_BLOCKED` / `SSH_FENCE`），工具结果里看得到；外部智能体权限桥把拒绝原因作为 `reject` 回答给智能体。每次拒绝写 `approval_auto`（`approved: false, refused: true, category, reason`）审计。
- **W4 去重门仍然生效**（先于黑名单放行）：已完成的重复操作（MCP 为 `completed`，其他类别为 `repeat`）按原规则不建卡、直接返回 `DUPLICATE_EFFECT`（`repeat` 的原因「上一次相同操作已完成，完全控制档不会重复执行，请先核实结果或换一种方式」，审计 `category: 'completed-prior-effect'`）；上一次结果未知（`uncertain`）的重复调用不自动重放——完全控制档直接拒绝（`DUPLICATE_EFFECT`，原因「上一次相同操作的结果未知，完全控制档不会自动重放，请先核实结果」，审计 `category: 'uncertain-prior-effect'`），不建卡也不再等用户。
- **沙箱与外网**：与之前完全控制档一致——网络策略为 `open` 且沙箱可用时脱离沙箱执行；污点期不脱离沙箱（命令仍在沙箱内断网执行，`request_network` 的 `egress` 审批自动批准）；只读 run（D75）仍只读。Bot 网络策略为 `allowlist` / `none` 时保留沙箱。
- **自动批准的访问授权**按「仅这一次」处理，级别关闭后不遗留授权；`ssh_exec` / `ssh_sftp` 自动批准不建 grant。检查点照常生成，可以回退。
- **旧数据兼容**：`settings.unattended` 字段已从 `settingsSchema` 移除，旧库里的 `settings.unattended` 在读取时被 schema 静默剥离、不影响启动；审计与审批里历史的 `via: 'unattended'`（以及更早无 `via`）行保留只读兼容（`approvalDecisionSchema` 仍接受该值，Bot 详情的「污点外发」旧汇总只统计这些历史行，不再计入 `bypass` 行）。RPC `unattended.get/enable/disable/summary`、事件 `unattended.changed` / `platform.unattended`、设置目录条目 `unattended.enable/disable`、桌面端托盘与横幅、team-server 的 `unattended.*` 拒绝规则已一并删除。
- 桌面端设置：原来的「无人值守」分区改为「定时与监看」（`schedules`）；污点外发保护开关移到「通用」分区（锚点 `general-taint-guard`）。（2027-01-01：「定时与监看」分区已移除——与工作台「事项」重复，设置页不再有该入口；定时任务改在工作台「事项」与员工详情的定时详情管理。）

## 权限级别

三档，与主流编程 Agent 的默认 / 自动授权 / 绕过权限一致。级别**按对话**保存（`permissions.mode.get` / `permissions.mode.set`），并持久化在 main.db 的 `permission_modes`（迁移 0090）——**重启应用后恢复上次选择**，不回落「手动确认」；没有全局开关。

| 级别 | 自动批准的类别 | 命令执行 |
|---|---|---|
| 手动确认（`manual`，默认） | 无（静态可证明的纯只读 SSH 命令除外，见 [65](65-ssh-ops.md) §9.1.1） | 沙箱内正常执行；沙箱外逐条确认 |
| 自动授权（`auto`） | 文件访问（`access`，含 workspace 以外的写入）、环境安装、技能导入 / 预设；静态可证明的纯只读 SSH 命令（污点期除外） | 与手动档相同（**不**脱离沙箱） |
| 完全控制（`bypass`） | **黑名单模式**：除黑名单（命令守卫硬拒绝 / SSH 围栏 / 数据目录底线）外的全部类别一律免卡放行（唯一例外：`app_ui` 发起的 MCP 写操作仍人工确认）；静态可证明的纯只读 SSH 命令 | 网络策略为 `open` 时脱离沙箱执行；只读 run（D75）仍只读；污点期不脱离沙箱 |

- 提升到自动授权 / 完全控制需要弹框勾选风险（`acknowledgeRisk: true`），可选「N 小时后自动关闭」。
- 只有 `auto` / `bypass` 落库；`manual` 是默认档，不留记录（降回手动或显式清除时删行）。时间盒存绝对到期时间：重启后未到期继续生效，到期后由读路径回落 `manual` 并删行。
- 宿主上限（62.11 C14 `permissionCeiling`）在启动载入时同样生效：库里超出上限的行（例如更宽松的旧版本写入的 `bypass`）丢弃并记 warn，该对话回落 `manual`。
- 删除对话时记录随 `conversations` 行 FK 级联删除（main 0090）。
- `NEVER_AUTO_DECIDED`（邮件发送、资产移交、Profile 修改、键鼠操控、管家提议、worktree 应用、SSH 远程命令 / 文件传输、分组负责人跨成员操作）在自动授权（`auto`）档下仍只建卡等用户；在完全控制档下不再适用（黑名单模式，见上）。例外：所有权限档（含 `manual`）下静态可证明的纯只读 SSH 命令走 SSH 服务层只读分级直接放行（不建 grant；污点期与写 / 歧义命令仍出卡）。
- 自动批准的文件访问按「仅这一次」处理，级别关闭后不遗留授权。
- **决策模型复核（可选，2026-12-25）**：配置 `settings.capabilityModels.decision` 后，静态鉴权已经判定需要弹卡的文件 / 命令 / SSH 类审批（`access`、`command`、`unsandboxed`、`ssh_exec`、`ssh_sftp`、`git_remote`、`mcp_tool`、`agent_tool`）会先交给决策模型，按当前授权级别的判断标准（见 [68 §5.5](68-command-guard-and-decision-model.md#55-第一个场景工具权限弹卡判定已实施)）复核。只有 `safe` 且置信度达标才免卡；其余结论、超时、解析失败一律保留弹卡。自动授权档的敏感 `access` 不再静态自动批准，进入决策模型 / 弹卡路径；自动授权档只复核敏感 `access`，其它类别在 `auto` 档仍按静态规则弹卡、不交给模型。`auto` 档下 `NEVER_AUTO_DECIDED`（含 SSH）与去重标记卡不交给模型；完全控制（`bypass`）档是黑名单模式、不进模型（先过黑名单再免卡放行 / 直接拒绝）；`manual` 档的 `ssh_exec` / `ssh_sftp` 仍可复核；`requireHuman`、污点、硬灾难性命令与关键应用数据破坏（含 `git_remote` 数据目录底线）不可被模型覆盖；`ssh_exec` / `ssh_sftp` 的模型 `safe` 判定生效且不落 grant。未配置时不调用模型，行为与静态规则一致。每次实际模型调用的脱敏输入与输出（含原始返回、解析结果、预览结果与异常）写入 `{logsDir}/decision-model.jsonl`（2 MiB 轮转，保留 1 个旧文件；缓存命中只记 `cached: true`；见 [68 §5.6](68-command-guard-and-decision-model.md)）。
- **拒绝（完全控制也不放行，不弹卡、不可批准）**：由 `permissions/command-guard.ts` 在**每次**沙箱外执行前检查：
  - 删除根目录 / 用户主目录 / 系统目录（`/etc`、`/usr`、`/System`、`/Library`、`C:\Windows` …）或它们的通配子项；`rm -rf /`、`sudo rm -rf /`、`bash -c "rm -rf /"`、`find / -delete`；
  - 写裸设备 / 格式化磁盘（`dd of=/dev/sda`、`mkfs.*`、`wipefs`、`diskutil eraseDisk`、`format`、`diskpart`）；
  - 递归改权限 / 属主、移动受保护目录（`chmod -R 777 /`、`chown -R … /`、`mv / …`）；
  - 关机 / 重启、向所有进程发 SIGKILL、fork bomb；
  - 破坏关键应用数据（`~/.kepcup` 根、main.db / runs.db / config.json、logs / backups、`bots` 整体、`bots/*/home` 写入）；应用数据读取放行（该 run 的 workspace 与本 Bot 的 Bot Home 仍是精确例外，见 D154）。
- **歧义软拦（P0 未配置决策模型时同样拦截）**：`killall -9` 无目标 / `-r` / `-u`；裸 `xargs rm -rf` 或无法从前一段取得路径来源。硬灾难性与关键应用数据破坏不可被模型覆盖。
- **外部智能体工具请求的 fail-closed 底线**（完全控制黑名单同一规则，安全复核 M1）：`agent_tool` 的数据目录底线只能按请求**展示的** locations 判断，因此无法判断的请求自动拒绝而非自动批准——未识别的 `kind`、没有任何 location 的写入、以及真实目标可能与展示路径不同的 `targetUncertain` 请求（如 Codex 的 move）。Bot 可补全信息后重试，或等用户在卡上决定。
- **限制**：守卫是文本级尽力而为——`eval`、解释器内脚本、未知变量拼接可以绕过，吞掉命令的 wrapper 选项值（如 `sudo -u user …`）也不跟进。它不能替代沙箱，只是显式选择「完全控制」之后的最后一道底线；因此完全控制仍建议配合检查点 / 回退使用。守卫的命中与拒绝写入审计（`exec_blocked`，带 category / hard / guard），工具得到 `CATASTROPHIC_COMMAND`（硬灾难性）或 `COMMAND_GUARD_BLOCKED`（关键应用数据破坏 / 歧义）并说明原因，Bot 可改写命令重试。

### 级别的归属与继承

- **普通对话**：级别属于该对话本身。
- **项目组对话**：级别属于项目组对话；组内所有 Bot 执行任务时都按它执行（任务 run 的 `conversationId` 就是项目组对话）。
- **委派对话**：A 在某个对话里委派 B，B 的 run 落在 A、B 的持久配对 `bot_direct` 会话中。D157 起配对会话被多条委派共享，级别不再按会话查找：按 run / 任务解析所属委派（`delegationOfRun`），**继承该委派的发起对话**（用户↔A 的私聊或项目组对话）的级别；多级委派沿 `fromConversationId` 链上溯到发起对话（有环保护）。因此「用户↔A 为完全控制」意味着 A 委托 B 的委派会话里双方都按完全控制执行——审批决定只看 B 的 run，不改变 A 或用户的级别。`bot_direct` 会话自身不写 `permission_modes` 行。
- **无委派行的 `bot_direct` 运行（2027-01-02）**：`message_bot` 自由对话轮（`bot_chat`）及其按该消息派生的任务不属于任何委派行。权限档先按**执行方 Bot 自己的私聊**（同 owner 桶，与审批卡归属 `executionUserHomeOf` 同口径）继承；执行方按自身档位要弹卡时再走**委托第二轮机**（排在决策模型之前，发起方完全控制时不再调模型，也不把裁决记成 `via: 'decision'`）：按**发起方**（配对会话的另一方 Bot）自己的私聊档位看一次——只有发起方为**完全控制**才动作：按同一黑名单口径直接裁决（不在黑名单 → 放行，命中 → 直接拒绝并给出原因，均不出卡），放行记为 `via: 'bypass'`；发起方为手动 / 自动授权（`manual` / `auto`）时不参与第二轮机（`auto` 只是执行方自身判定），维持执行方档位的原流程（出卡等用户）。**方向判定（审查 M1）**：只有本轮 run 的触发消息来自对端 Bot（`message_bot` 唤醒的 `bot_chat` 轮，或 `start_task` 显式引用对端消息作为 `source_message_ids` 派生的任务）才把对端当发起方；执行方在配对会话里自行 `start_task`（触发消息不含对端消息）不算对端发起，不继承对端档位（不读会过期的 `bot_chat_state.last_from_bot_id`）。界面发起的 MCP 写操作（`app_ui` + `requireHuman`）在完全控制档下仍保留人工卡，第二轮机同样不越过。第二轮机同时覆盖阻塞的 `approvals.request` 与非阻塞的 `approvals.submitNonBlocking`（环境安装 / 技能导入 / 管家提议 / 资产移交 / worktree 应用 / Profile 修改：执行方档位本要建卡时也按发起方档位裁决；非阻塞路径无 `requireHuman` 入参，`app_ui` + `requireHuman` 例外在两端都不越过）。裁决审计带 `delegatedByBotId`（`approval_auto` / `egress_tainted` / `agent_permission`，放行日志同带）；第二轮机命中去重门拒绝时同样带该字段，且文案写明是委托发起方完全控制档。有委派行的 run 仍按上一条「继承发起对话」的档位，不再走第二轮机。多级委派爬升在 `bot_direct` 上找不到可继续上溯的委派行时：首跳（本就没有委派行）回退到当前执行方私聊；爬升后的下一跳若没有 `from_run_id`（链用尽，如历史委派行）则停在当前会话按默认 `manual`，不误用原执行方私聊。
- **看板卡对话**（隐藏的 `card` 对话）：继承其项目组对话（`parentProjectId`）的级别。
- 在这些继承方调用 `permissions.mode.set` 会写到它们归属的对话上（界面只在普通 / 项目组对话上提供入口）。

### 全局无人值守模式（已移除）

- 全局无人值守模式已移除：它的效果等价于把会话设为完全控制（`bypass`）。原 `source: 'unattended'` 的生效来源随之删除（`permissionModeSourceSchema` 只剩 `conversation`），`permissions.mode.get` 的 `source` 只会是 `conversation`。
- 原来「无人值守下不自动批准」的类别（`NEVER_AUTO_DECIDED` 等）现在在完全控制档下按黑名单模式自动批准（详见上文「完全控制的黑名单模式」）；`auto` 档行为不变。

## 审批去重与执行回执（D78）

审批卡以外部副作用台账（[24 §10](24-durable-execution.md#10-外部副作用台账d78)）为依据：同一任务链里重复的外部操作不会无提示地重复弹卡，已批准的操作在卡上显示执行结果。

**去重门**：任务里会记台账的调用（`external`）发起审批时，在建卡之前（也在自动批准之前，含完全控制档）比对**同一任务链**（重试 / 接续链及各 run 的子代理子 run）里同工具、同脱敏参数哈希的更早台账行：

| 更早的行 | 结果 |
|---|---|
| 有 `completed` 行 | `mcp_tool`：不建卡，工具得到 `DUPLICATE_EFFECT`「相同操作已在本任务中完成（回执：…），不要重复执行；如确需再做一次，用 ask_user 征得用户同意」，本次调用的台账行删除（它没有执行）。其他类别（`git_remote`、沙箱外命令等依赖状态的操作）：照常建卡，顶部提示「本任务中已执行过相同操作（回执：…），请确认是否需要再次执行」 |
| 否则取 `uncertain` 行与**用户亲手拒绝**的 `denied` 行中最新的一行 | `uncertain` → 照常建卡，顶部提示「上次同样的操作结果未知，请先确认是否已生效」；用户拒绝 → 不建卡，工具得到 `APPROVAL_DENIED`「用户已拒绝相同操作…」，台账行结为 `denied` 并带原审批，之后仍算用户拒绝 |
| 只有 `failed` 行、仍在进行的行（并行调用），或没有 | 照常建卡 |

- 「用户亲手拒绝」= 该行关联的审批由用户决定为拒绝（非自动决定）。审批被取消、中断或退出重启时被取消、超时中止、黑名单拒绝造成的 `denied` 不算，等同 `failed`。
- 同意：用户在本任务链里对 `ask_user` 的真实回答（超时未答是 `ASK_USER_UNANSWERED` 失败，不算）放行它之前落定的 `completed` 与用户拒绝行，放行后的再一次执行完成后，下一次相同调用又会被拦；**从不**放行 `uncertain` 行。
- 不去重：对话轮、子代理、别的任务链；不经审批的调用（逐工具策略或 server `autoApprove` 免审、只读 MCP 工具）；确认模式下 `bash` 命令的审批（发生在写台账行之前）；非阻塞提交的审批。脱敏后的参数含脱敏占位（`[REDACTED]` / `«redacted…»`）时整次不比对（两个不同的密钥脱敏后相同）。
- 门拦下的调用记审计 `approval_deduped`。带提示的卡（结果未知、已执行过）在自动授权档下也**不自动批准**，等用户；完全控制档不建卡——`uncertain` 行直接以 `DUPLICATE_EFFECT` 拒绝（不自动重放）；带「上次结果未知」提示的卡到任务时限仍未决定时，任务失败（`errorReason='uncertain_repeat_timeout'`）。

**防过期决定**：审批输出带 `payloadHash`（payload 规范化 JSON 的 sha256，读取时算、不落库）；界面决定时回传卡片渲染时的值，与当前不符 → `APPROVAL_STALE`，界面提示并重新拉取该对话的审批。不传则不校验。

**多客户端归属**：`approvals.decide` 可带可选 `client {id, name}`；`approval.resolved` 事件与首胜冲突的错误 details 带 `decidedBy`，竞争失败方显示「已被 X 处理」。首胜语义不变（见 [57](57-multi-client-collaboration.md) §6.3）。

**来源对话**：Bot 间对话（配对会话 / 委派交换会话）里执行的审批，读取投影附带可选 `sourceConversation {conversationId, participants: [{botId, name?}]}`（`approvalAudienceProjectionOf` 读取时计算、不落库；普通审批缺失）；`ApprovalCard` 在待确认卡标题下显示「来自 {A} 和 {B} 的对话」（中英文案），三处界面（配对会话 dock、任务详情、任一方与用户的私聊）共用同一张卡即同一标注。

**执行回执**：审批输出带 `effect {status, receipt?, settledAt?}`（来自台账，[24 §10.4](24-durable-execution.md#104-审批关联与回执)），见于 `approvals.list`、`approvals.decide` 的返回值、`approval.created` / `approval.resolved` 事件与自动批准汇总；台账落定时重推 `approval.resolved`。折叠记录末尾显示 已完成 / 失败 / 结果未知 / 已拒绝 / 执行中 与回执文本（纯文本，不做链接；折叠行里可见回执截断为前 7 个字符加「…」，完整回执保留在悬停 `title`，并以 `sr-only` 全文给读屏）；自动批准记录的汇总条目显示执行结果。折叠记录只出现在留在对话里的卡上（ef2a565 起）：中途权限卡（访问、命令、MCP、git 远程、沙箱外执行、`agent_tool`、外发）用户在输入区上方处理后不在对话里留记录，回执随之只在审计 / 台账里；**自动决定的卡**（`auto` / `bypass` / 决策模型）与**外发 / 带污点标记的卡**决定后留一行折叠记录（含回执）——仅限**当前会话**：这类定时卡通知是随 `message.created` 事件送达界面的内存态消息，不写 `messages` 表、不进 Bot 上下文，切换对话或重启应用后不再出现（2026-10 改）。

**收件方完整列出**：写入 / 破坏性 MCP 工具的审批卡把参数里的收件方类字段（键名归一后为 to / cc / bcc / recipient(s) / channel(s) / channel_id / email(s) / phone / phone_number / user(s) / user_id / chat_id；嵌套对象最多 3 层，键路径如 `message.to`；值只取字符串 / 数字及其数组）逐项完整列出（经 `secrets.redact`，最多 20 项），不参与参数摘要的 400 字截断；系统通知与自动批准汇总里截到 200 字。

## 系统通知

手动确认 / 自动授权档下，有待确认的操作且窗口不在前台时，发送系统通知（完全控制档不建卡，不会触发）。

## 界面

- 待确认卡片（授权、沙箱外执行确认、逐条确认模式下的命令确认、MCP / 智能体工具、外发）在输入区上方弹出，处理后消失、不留在对话里（ef2a565）；例外是自动决定的卡与外发 / 污点相关的卡，决定后在**当前会话**里留一行折叠记录（内存态：不落库、不进 Bot 上下文，切对话 / 重启后消失）。技能导入、环境安装、移交等卡片一直留在对话里。任务执行过程页打开期间对话隐藏，卡片改在该页时间线下方呈现（[42-task-run-view.md](42-task-run-view.md)）。
- 顶栏的盾牌是权限级别入口：绿色 = 手动确认，深橙色 = 自动授权，红色（盾牌关闭）= 完全控制。点击后下拉选择三档；提升到自动授权 / 完全控制时弹框要求勾选风险。完全控制不额外显示浮动横幅——红盾即为状态；全局无人值守模式已移除，不再有横幅 / 托盘开关。
- 右栏显示当前对话中各 Bot 的有效授权列表，可以撤销。
