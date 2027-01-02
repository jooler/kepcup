# 10 沙箱实现

分级原则见 [06-isolation-and-storage.md](06-isolation-and-storage.md#执行隔离)。

## 选型

| 平台 | 默认使用 | 增强级 |
|---|---|---|
| macOS | `srt`（Seatbelt） | Lima |
| Linux | `srt`（bubblewrap） | rootless Podman |
| Windows | 私有 WSL2 发行版，内部运行 `srt` | 同左 |

`srt` 即 Anthropic 开源的 `@anthropic-ai/sandbox-runtime`（Apache-2.0），可作为 Node 库调用。

## 默认级：srt

- 核心服务以库的方式调用 `srt` 包装每一条命令；沙箱规则在每条命令执行前按当前授权实时生成，见 [13-permissions.md](13-permissions.md)。
- 沙箱初始化失败时不执行命令，转入降级执行策略；**只有在内置只读白名单、或命令可被静态证明限定在工作路径内时，才会不经确认直接在沙箱外执行，其余命令需用户明确确认**（白名单命令用加固环境——`PATH` 只留工作区 / workdir 之外的绝对路径、关闭工具链下载、git 只在要读的仓库在可读范围内且仓库配置不会执行程序时才豁免；自定义条目在只读 run 与污点期间不豁免，见 [13 §只读命令白名单](13-permissions.md#只读命令白名单) 与 [13 §沙箱不可用时](13-permissions.md#沙箱不可用时降级执行策略)）。
- `srt` 仍是 0.0.x 研究预览版：锁定版本，封装在我们自己的接口之后，必要时 fork。
- 应用自带其依赖：`rg`（所有平台），`bwrap`、`socat`（Linux）。
- `srt` 会记录每条命令的沙箱违规，可在界面中展示。

### 文件系统规则

**D140-2 修订（读宽写窄）**：沙箱内**可读整机**——与文件工具的「只读默认放行」对齐；写入范围逐字节不变。

| 路径 | 权限 |
|---|---|
| 当前 workspace | 读写（对话轮 / 只读任务只读） |
| 本 Bot 的 Bot Home（D154） | 信任模式默认开启：所有 run 读写，不套敏感名 protect globs；关闭后任务 `cwd:'home'` 时读写，其他 run（对话轮、workdir / workspace 任务、只读任务）只读，保护规则中的敏感文件名禁止读写 |
| workdir 目录 | 持有写入租约时读写，否则只读；保护规则中的文件禁止读取 |
| 应用缓存目录、临时目录 | 读写 |
| 本 Bot 的 Skills | 只读 |
| 本 Bot 的 Wiki | 只读（Wiki 维护 loop 为读写） |
| 所在项目组的项目 Wiki（D92 T1b） | 只读（项目 wiki 的维护 loop 为读写） |
| 系统目录、工具链目录（nvm、pyenv、brew 等） | 只读 |
| 本机其他位置 | **默认可读**（D140-2 起，含用户主目录其余部分与其他检出）；写入仍需授权 |
| `~/.ssh`、系统钥匙串、`~/.aws`、`~/.config/gh`、其他应用的数据目录 | 禁止读取（敏感清单，`sandbox/sensitive-paths.ts`，是主目录读保护的唯一防线）；可授权，但授权卡片醒目警告；对 ssh-ops 生效的 Bot 由网关硬拒绝（`SSH_FENCE`，不可授权，见 [65](65-ssh-ops.md) §10） |
| `~/.kepcup` 中未列出的部分 | 永远禁止 |
| `.git/config`、`.git/hooks`、shell 配置文件 | 不可写（`srt` 内置规则） |

- 读侧 = 整机减清单：`denyRead` 只含应用数据目录（红线）、敏感凭证清单、workdir 保护规则 globs 与 `.worktree/` 内部目录（D140-4，worktree 任务自己的树精确重开）；不再整目录禁读用户主目录。
- **Bot Home（D154）**：位于应用数据目录内，按 deny-then-allow 精确重开本 Bot 的 `bots/{id}/home/`；其他 Bot 的 home 仍被数据目录红线拒绝。**信任模式（`botHomeTrusted`，默认开启）**：home 对**所有 run**（对话轮、只读任务、workdir / workspace 任务、子代理）加入 `readWrite`，并跳过 home 的敏感名 protect globs（读和写）；WSL / Podman 的 home 挂载随之为 rw。关闭信任时回到严格语义：`cwd:'home'` 的写任务加入 `readWrite`，其余 run 加入 `readOnly`，protect globs 生效。home 内的敏感文件名 glob：**读侧在 srt（macOS / Linux）生效；写侧逐文件 glob 只有 macOS 宿主 srt 生效**（srt 0.0.78 在 Linux 上丢弃 glob 形式的 `denyWrite`）。**WSL / Podman 是整目录挂载，Lima 是 `~` 同径挂载 + Linux VM 内 srt**——这三类后端只保证 home 整体只读 / 读写，逐文件敏感名保护不适用。Lima 的挂载计划与 WSL / Podman 的策略推导必须逐一验证，不允许只支持 srt 的隐性降级。
- 写侧：除 D154 Bot Home 的 protect names（仅 macOS 宿主 srt 生效；信任模式开启时整体跳过）外逐字节不变。读宽后 `srt` 会自动放开其默认便利写路径（`~/.npm/_logs`、`~/.claude/debug`，见 `srtFilesystemFor` 的显式 `denyWrite`），已全部锁死；「本机其他位置写入需授权」不变。
- 增强后端：Lima 在 VM 内跑同一套 srt 规则（home 同径挂载，读宽同样生效；写侧逐文件 glob 在 Linux VM 内不生效，见上）；**Podman / WSL 是挂载式，宿主 home 不进 guest，读宽不适用**，行为不变。

### worktree 双根（D140-4 修订）

`start_task({ isolation: 'worktree' })` 的写任务在 `<workdir 父目录>/.worktree/<basename>-<短id>/` 的 linked worktree 中执行，沙箱策略按**一个 workdir + 可选 worktree 根**生成：

| 路径 | 权限 |
|---|---|
| 任务自己的树根（`<workdir 父>/.worktree/<basename>-<短id>/`） | 读写（任务独占租约；默认可写、不经授权卡） |
| `<git-common-dir>/worktrees/<name>/`（index / HEAD / logs 等） | 读写（精确子目录） |
| `<git-common-dir>/objects/` | 读写（`git add` / `commit` 写共享对象库，DEV-152） |
| 主 workdir（`<workdir>`） | 只读（文件工具写主目录被拒，提示在隔离目录里改） |
| 其余 `.git`（`config`、`hooks`、主仓库 `index`、refs …） | 不可写 |
| `.worktree/` home、同级其他任务的树 | 读禁（`.worktreeinclude` 可能复制了受保护文件） |

- **protect 规则随树根重锚**：主 workdir 的 `denyReadGlobs` 以树根为前缀重新拼接，`.env` 等拒读规则在副本上同样生效。
- `.worktree/` home 对绑定该 workdir 的**所有 run** 读禁；worktree 任务自己的树经 srt 的 deny-then-allow（末条命中）精确重开。宿主每次写检查都读树的 `.git` 指针并**结构化校验**（`<commondir>/worktrees/<name>` + `commondir` / `gitdir` 回指一致）——指针被改写时任务失去写挂载，而不是把挂载指到别处。
- 首次创建 `.worktree/` 时写入内容为 `*` 的 `.gitignore` 并置 0700（已存在则不 chmod、不覆盖）；`.worktreeinclude`（gitignore 语法）列出的**被忽略、存在且非符号链接**的文件从 workdir 复制进树，已存在的目标不覆盖，`node_modules` 不自动复制。
- **worktree 任务强制 srt**：执行时绕过增强后端（Lima 在 VM 内跑同一套规则，但本期不接树挂载），默认后端为 WSL / Podman / Lima 时任务以 `WORKTREE_NOT_AVAILABLE` 失败；srt 本身不可用时按降级执行策略运行（内置只读白名单与工作路径内可静态证明的命令自动执行，其余逐条确认，不静默脱离沙箱）；ACP 引擎在派发时即 `INVALID_INPUT`（[28](28-external-agents-acp.md) §6）。
- **DEV-152 残余风险（如实记录）**：放行的是整个 `<git-common-dir>/objects` 子树，其中 `objects/info/alternates`（及 `http-alternates`）也在可写范围内——沙箱内的 shell 可直接写它（文件工具写这些路径会走仓库控制文件的授权卡，shell 不会）。影响仅限「未来 git 读对象时的后备库」：不能改 refs / config / hooks，也不能伪造与已有哈希冲突的对象，但可让主仓在未来读到攻击者预置的、正常不可达的对象。彻底关闭需要给 `SandboxPolicy` 增 `denyWrite` 并透传到 srt，本期未做（独立策略面）。

### 网络

- 沙箱内网络只能经过 `srt` 的本地代理，按 Profile 配置为禁止、白名单、开放三档。
- 所有模式下都拦截：内网地址（RFC1918，需显式配置）、链路本地地址、云服务器元数据接口。
- 主机回环地址（localhost）：
  - 对话绑定了 workdir 时，该对话中的沙箱命令**允许监听本机端口，并访问本机端口**，用于启动和测试开发服务器；每个 workdir 可以限定允许的端口范围（默认不限）。
  - 未绑定 workdir 时拦截。
  - 通过 `srt` 的网络配置实现，实现时验证；Windows 上还需验证 WSL2 与 Windows 之间的本机端口转发。
- 浏览器工具不经过沙箱，其网络规则见 [14-models-and-browser.md](14-models-and-browser.md#网络)。
- **污点断网（D140-3 修订）**：对话处于污点期时，沙箱命令的网络策略统一压成「无外网」（保留 localhost 与绑定 workdir 的允许端口；`open` / `allowlist` 同样断），不再逐命令弹外发卡。模型调用 `request_network` 获批后按所选时长（仅这一次 / 本任务内 / 本对话内）放开；带 hosts 时改为 `allowlist` 主机白名单，不带 hosts 时恢复 Bot 自身的网络策略（Bot 策略为 `none` 时不放开）。ACP 不受此机制影响（其沙箱网络自控，仍逐请求卡）。已知限制：srt 的网络配置是全局单例，策略不同的命令不能并发（切换先排空在途命令），`request_network` 的主机白名单会加剧切换。
- 已知限制：不遵循代理设置的工具无法联网。

### 缓存

`npm_config_cache`、`PIP_CACHE_DIR`、`XDG_CACHE_HOME`、`CARGO_HOME` 指向应用自己的缓存目录，不写入用户真实的缓存，防止缓存被投毒。

### 平台注意事项

- **macOS**：`sandbox-exec` 已被标记为废弃，但仍可用，Chrome、Claude Code、Codex 都依赖它。沙箱内禁止 `open` / `osascript`。srt 0.0.78 生成的 Seatbelt profile 由 `allowMacosStartupSysctls` 补上两条只读系统查询：`kern.iossupportversion`（macOS 26 进程启动读取）与 `system-info` 的 `vfs.disk-space`（`statfs` / `df` / `node` / `git` 查询磁盘空间），避免每条命令都记录无害的「被沙箱拦截」日志。
- **Linux**：启动时检测用户命名空间是否可用。Ubuntu 24.04 等发行版受 AppArmor 限制时，引导用户执行一次 sudo 命令解除；解除前处于降级执行策略（白名单/工作路径内自动，其余逐条确认）。

## Windows：私有 WSL2 发行版

- 应用自带精简的 Linux 根文件系统，通过 `wsl --import` 导入到应用数据目录，内部运行 `srt`。
- 支持 Windows 10（版本 19041 及以上）与 Windows 11。
- 首次启用 WSL2 需要一次管理员授权和一次重启；之后导入发行版不需要管理员权限。
- `wsl.conf` 中关闭自动挂载（`automount`）与 Windows 程序调用（`interop`），否则整个 C 盘会暴露，发行版还能启动沙箱外的 Windows 程序。
- 只实时挂载当前 workdir 目录，以及用户授权的目录（授权后动态挂载，失效后卸载）。
- workspace 放在发行版内部的文件系统中以获得更好的性能（实现时验证）。
- WSL2 尚未启用，或企业策略禁用 WSL 时，处于降级执行策略并说明原因（白名单/工作路径内自动，其余逐条确认）。
- 已知限制：同一台机器上的所有 WSL2 发行版共享一个虚拟机。
- 沙箱接口保持可替换，WSL 容器（`wslc`）等方案成熟后可以迁移。

## 增强级

- macOS 使用 Lima（支持所有 macOS 版本与 Intel 机器）；Linux 使用 rootless Podman；Windows 与默认使用的方案相同。
- 按需安装，每次需用户确认。
- Linux 的增强镜像（`rootfs.tar`）**不随发行包分发**（只随 Windows 安装包提供，默认 srt 不需要它）；需要增强级时另行导入为 `kepcup-sandbox:1`（`podman import rootfs.tar kepcup-sandbox:1`），由设置页探测。这样 Linux 安装包不再多出上百 MB。

## git

- workdir 中的本地 git 操作（status、diff、commit 等）在沙箱内执行；git 命令行作为宿主层环境按申请流程安装。
- 远程操作（push / pull / fetch）以及改写 git 配置的操作（`git init`、`git remote add` 等），由核心服务在沙箱外代为执行（`git_remote` 工具），使用用户本机已有的 git 凭据配置，凭据不进入沙箱——沙箱内没有远端网络与凭据，push / pull / fetch 必然失败，Bot 也不应为绕过它走代理 / SOCKS 或读取凭据来源，而是改用 `git_remote`。每次需用户确认；push / pull / fetch（后续参数不带选项）的审批卡可选「本对话内一直允许 / 对该 Bot 总是允许」，选了即落持续授权（`git_remote_grants`，键为 Bot + 操作 + 远端），命中后免卡（撤销随对话删除 / Bot 删除、移出群级联）；`clone` / `remote_add` / `init` 与带选项（`--force` / `--delete` 等）的调用始终逐次确认。无人值守模式下 git 远程操作按 [13 §无人值守](13-permissions.md) 自动批准（数据目录底线同样适用），但自动批准不落持续授权。

## SSH（D152）

- 对 effective 插件集含 `io.kepcup/ssh-ops` 的 Bot，网关文件工具读写 `~/.ssh` 直接 `SSH_FENCE`（不可授权、不进审批卡）；`bash` 内直连 `ssh` / `scp` / `sftp`、带远端 `host:path` 或 `-e ssh` / `--rsh=ssh` 的 `rsync` 在沙箱 / 免沙箱判决**之前**硬拒绝，`bypass` 与无人值守下同样生效。`git` 的远程操作按同一围栏的「git 的 SSH 策略」判决：github.com 的 SSH 传输（显式 URL，或 `origin` 等配置化 remote 名解析出的 GitHub SSH URL）放行，其它主机的 SSH 远端 / `ext::` / `-c` 配置覆盖 / `--recurse-submodules` 仍 `SSH_FENCE`（[65](65-ssh-ops.md) §10.2）。受支持的远程执行走 core broker（`ssh_exec`，审批 / 命令级 grant / 审计），不依赖沙箱里的 OpenSSH 或用户 `~/.ssh/known_hosts`（见 [65](65-ssh-ops.md) §10）。
- 沙箱继续保留 `~/.ssh` 敏感清单与 `NETWORK_PROGRAMS`（`ssh/scp/sftp/rsync`）；围栏是产品级拒绝，不是完整网络隔离。
- **残余风险**：沙箱外任意代码（`python -c` / `node -e` / 编译产物）、`docker` / `podman` / `kubectl` / 云 CLI、ACP 外部智能体自带 shell 仍可自行触达远端；围栏不拦，也不能宣称「Bot 绝对无法绕过 broker」（见 [65](65-ssh-ops.md) §2.3 / §10.4）。
