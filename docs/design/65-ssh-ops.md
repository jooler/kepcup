# 65 SSH 运维（官方插件 + 宿主连接代理）

> 状态：**已实施（2026-12-08）：P0 + P1 桌面版落地；P2 未做** · 决策：**D152** · 上游：[51 插件系统](51-plugin-system.md)（D104/D105）、[61 插件运行时平台](61-plugin-runtime-platform.md)（D125 Host API v1）、[13 访问授权](13-permissions.md)（无人值守 / `NEVER_AUTO_DECIDED` / `git_remote_grants`）、[10 沙箱](10-sandbox.md)（`git_remote` 凭据外置、`~/.ssh` 敏感路径、`NETWORK_PROGRAMS`）、[11 存储](11-storage.md)（`SecretsService` / 钥匙串）、[23 MCP 与子代理](23-mcp-and-subagent.md)（`mcp_server_ids` / `mcp.server_status`）、[35 邮件通道](35-mail-channel.md)（`mail_accounts` + `mail_account_bots` + `mail_send`）、[54 IM 通道](54-im-channel.md)（按 Bot 绑定）。
>
> **部署范围**：P0 只在桌面应用（macOS / Windows / Linux）启用。team server（`apps/team-server`）在 P2 的主体 / 管理权限模型完成前不暴露 SSH 运维；RPC 返回 `SSH_UNSUPPORTED_HOST`，UI 不渲染入口。
>
> **实施现状（2026-12-08，as-built）**：Phase 0–6 的 P0 + P1 已在桌面版落地（多主机 / Host key 设置页信任 / `ssh_exec` 审批与命令级 grant / 围栏 / ProxyJump / SFTP / ssh_config 导入 / 流式活动行 / 撤销与移交）。**2026-12-22 增补只读分级**：所有权限档（含 `manual`，以及 `auto` / `bypass` / 无人值守）对静态可证明的纯只读远程命令免审批自动放行（`sshReadOnlyCommandVerdict`，fail closed；污点期、写操作与歧义命令仍逐次卡），`ssh_exec` 仍 ∈ `NEVER_AUTO_DECIDED`（**2026-12-26 增补完全控制档**：bypass 且非无人值守时 `ssh_exec` / `ssh_sftp` 经内置判定免卡放行，硬命令守卫仍拦截灾难性命令）。实现比设计更严格的点：grant hash 额外绑定 `cwd`（exec）与 `overwrite`（SFTP write）；审批 payload `chain` 只含跳板（最终主机在顶层字段）；`SSH_MAX_JUMP_DEPTH=4` 指跳板数（不含最终主机）；插件停用保留跳板链、卸载先清 jump 边；SFTP 上限 32 MiB / 操作超时 120s。未做：每日 grant reaper（启动 sweep + lazy 过期）、对话删除主动断会话、per-Bot 移除但项目仍叠加时的精确收窄（保守全撤）、真实 macOS/Windows dist 取证（Phase 6 记录）。P2（agent 认证 / team / Windows 远程目标 / TTY / 端口转发）不在本次。
>
> **与 [46 远程遥控](46-remote-control.md)（D96）的分界**：46 是「手机当桌面应用的遥控器」——执行与密钥仍在本机桌面；本设计是「本地 Bot 经 SSH 运维用户已有的目标主机」——连接由宿主在本机打开，命令在**远程机**上执行。二者不可互换，也不互相替代。

## 决策（D152）

1. **官方第一方插件 + 宿主侧 SSH 连接代理（broker）**。插件 id：`io.kepcup/ssh-ops`（与 `io.kepcup/mcp-aliyun-ops` 等同命名空间惯例）。插件是**纯数据包**：只声明 `instances: ['ssh-host']`，不携带建连代码、不拿 Host API 子进程。主机表单字段由 core 的 `ssh-host` kind 适配器内置；主机库存、建连、会话保活、凭据取用、工具执行、审批与审计一律在 core。
2. **Host API v1 边界不变（D125 决策 5）**：不向插件开放文件系统、子进程、环境变量。SSH 客户端能力是**内核新增域**（对标 `git_remote` / 邮件 IMAP·SMTP），不是「给插件放宽 Host API」。
3. **多主机库存 + 按 Bot 勾选授权**：用户在扩展中心 → 已安装 → SSH 运维 →「管理」添加多台主机；在 Bot 的插件设置里勾选主机条目，勾中后该 Bot 才能对该主机调用工具。绑定用独立表 `ssh_host_bots`（对标 `mail_account_bots`），不把多台主机塞进一个共享 MCP 进程再靠提示词自律隔离。插件启用口径是 effective 集（`profile.runtime.plugin_ids ∪ 项目叠加`）；主机绑定仍只看 `ssh_host_bots`，项目叠加不会自动绑定主机。
4. **凭据只进 `SecretsService`**：字段级 AES-256-GCM（`main.db`）+ 主密钥经 `@napi-rs/keyring` / Linux Secret Service。UI 只显示「已设置」，永不回显私钥 / 密码。Bot、模型上下文、沙箱、插件子进程、日志、审批卡明文均不得出现密钥材料。
5. **工具面走工具网关内置工具（`git_remote` 范式）**，不走 MCP。Bot 只传 `host_id` + 命令（及可选超时、`cwd` 等非秘密参数）；私钥不进工具 schema。
6. **远程执行默认视为写入 / 破坏性**：新增审批 kind `ssh_exec`，加入 `NEVER_AUTO_DECIDED`。写操作、变更、无法判定只读的命令与污点期在自动授权档下不自动批准、不排空、不重放；2026-12-31 起全局无人值守模式移除，完全控制（bypass）档为黑名单模式——不在黑名单（硬命令守卫 / SSH 围栏）里的 `ssh_exec` / `ssh_sftp` 一律免卡自动放行（含污点期），命中黑名单的直接拒绝并返回原因（`CATASTROPHIC_COMMAND` / `COMMAND_GUARD_BLOCKED`），不再建卡（[13](13-permissions.md)「完全控制的黑名单模式」）；任务阻塞等待用户决定，30 分钟 TTL 到期后任务以 `SSH_APPROVAL_TIMEOUT` 失败。**纯只读命令分级**（2026-12-22）：静态可证明的只读远程查询在所有权限档（含 `manual`）下自动放行（§9.1.1），不建审批行、不创建 grant。持续授权**只允许「这条命令」**（command-scoped），不提供「该主机任意 exec」档；root 用户、`sudo` / `doas` / `su` / `pkexec`、明显破坏性命令永不落 grant。
7. **Host key 必须校验，首次信任只在设置页发生**：主机创建不联网；用户在扩展中心点「测试连接」看到指纹并显式确认后才 pin（`ssh_known_hosts`）并置 `verified_at`。执行遇到未 pin 主机、指纹不匹配或 key type 未 pin 一律失败并提示回设置页处理；不存在「自动接受」「关闭校验」或隐藏开关。不读取、不写入用户家目录 `~/.ssh/known_hosts`。
8. **跨平台客户端在 core Node**：broker 使用 `ssh2`（实施时 pin 版本，随应用发版），不依赖 Bot 沙箱里的 `ssh`/`scp`/`sftp`，不依赖 WSL 里的 OpenSSH，不要求用户本机预装 `ssh`。Windows / macOS / Linux 同一套会话语义。P0 远程目标限定 POSIX shell（Linux / macOS / NAS）；Windows 远程目标 P2。
9. **远程执行围栏（fence）**：对 ssh-ops 生效的 Bot，宿主强制两条硬边界——`~/.ssh` 对 Bot 文件工具不可读 / 不可写；`bash` 内直连 `ssh` / `scp` / `sftp`、以及带远端目标或 `-e ssh` / `--rsh=ssh` 的 `rsync` 硬拒绝。它们与主机密钥、审批、grant 一起保证「受支持的远程执行只能走 broker」。任意沙箱外代码、`docker` / `kubectl` / 云 CLI、ACP 外部智能体自带 shell 不在围栏内，作为残余风险明确写出（§2.4），不伪装成完全封闭。
10. **审批与授权语义固定**：`ssh_exec` 是阻塞式人工卡（`approvals.request`），30 分钟 TTL；写操作 / 变更 / 歧义命令在无人值守下也只建卡（完全控制 bypass 档例外，见 §9.1）。grant 在用户点击后由 core 创建，命令 hash + host + bot + conversation 作用域，7 天过期；每次执行仍重新过「例行门」。污点期（D140-3）无视 grant，强制逐次卡。所有权限档（含 `manual`）的纯只读命令走 §9.1.1 的只读分级，不经过审批卡，也不创建 grant。
11. **部署与兼容**：P0 桌面 only；插件清单用 `engines.kepcup` 锁定最低应用版本；新审批 kind / instance kind 需要新版客户端，不承诺旧客户端可决定 `ssh_exec`。P2 再评估 team / 移动端。
12. **设置目录零新增**：主机与绑定是插件资源（与 MCP server / 邮箱同级），不进 `settings-catalog`。若后续增加全局开关，再按设置目录流程登记。

## 1. 目标与非目标

### 1.1 目标

- 用户在应用内维护**多台**已有 SSH 主机（含 P1 的 ProxyJump 链），完成主机字段与凭据录入。
- 将主机**指定给某个 Bot**（插件启用 + 主机勾选）后，该 Bot 可在任务中对已授权主机执行远程 shell（P0）与后续传文件（P1）。
- 应用负责连上并保活；Bot 在连接成功后只负责发命令 / 收输出，不发起 TCP/SSH，不碰密钥。
- 密钥、known_hosts、会话状态、审批、审计均有明确落点，可撤销、可中断在途任务。
- 对已启用 ssh-ops 的 Bot，直连 SSH 与 `~/.ssh` 读取被宿主硬拒绝，避免绕过 broker。

### 1.2 非目标

- 给 Bot 配「持久电脑 / 云桌面 / 容器宿主机 / Firecracker microVM」类产品路径。
- 以沙箱内 `ssh` / `scp` / `sftp` / `rsync` 作为受支持的运维客户端。它们在 `permissions/confined-command.ts` 的 `NETWORK_PROGRAMS` 中，命中后只能走沙箱外审批；本设计对启用 ssh-ops 的 Bot 进一步硬拒绝。
- 把私钥、密码、passphrase、agent socket 路径或明文口令放进模型上下文、工具参数、MCP env、插件 `storage`、run 记录或审批卡正文。
- 让社区 / 第三方执行型插件通过 Host API 获得通用 `child_process` 或原始 socket 来「自己做 SSH」。
- 替换或扩展 D96 远程遥控（手机遥控桌面）。
- P0 支持：交互式 TTY 全屏（vim 等）、SSH 端口转发 / 动态代理、agent 认证、FIDO / PKCS11 / 证书认证、Ansible 控制节点内嵌、Windows 远程目标、外部智能体（ACP）注入 SSH 工具、对 root 无审批舰队编排。
- 把 `ssh-ops` 当作远端 jail：远程命令的破坏半径 = 该 SSH 用户在目标机上的权限。

## 2. 威胁模型与安全边界

### 2.1 资产

1. SSH 私钥 / 密码 / passphrase（`SecretsService`）。
2. Host key 信任状态（`ssh_known_hosts`）与用户显式 pin 的语义。
3. 远程 shell 的执行能力（等于目标机上该 SSH 用户的权限）。
4. 远程命令 / 输出中的业务数据与可能的远端密钥。
5. 主机库存、Bot 绑定、命令 grant 与审计记录。

### 2.2 信任边界

| 边界 | 信任假设 | 控制 |
|---|---|---|
| Renderer / UI | 用户直接操作，可信但不持有密钥明文 | 敏感字段只显示「已设置」；表单提交经 core 校验；审批 payload hash 防界面显示与实际执行不一致 |
| 官方插件清单 | 纯数据，不含代码 | 不开放 Host API；实例字段由 core 内置；清单只声明 `instances: ['ssh-host']` |
| Bot / 模型 | 不可信，可能被远程输出提示注入 | 工具无密钥参数；`<untrusted>` 包裹输出；审批 / grant / 围栏 |
| Host key 校验 | 首次连接可能遇到中间人 | 只在设置页由用户确认指纹后 pin；未 pin 不认证、不执行 |
| 远程主机 | 可能被攻破或恶意 | 输出视为不可信；审批卡展示完整命令；审计；不做远端 jail 承诺 |
| 插件运行时 | 不接触 SSH | 无 fs / 子进程 / env；SSH 能力在 core |
| 其他 Bot | 不能复用会话或授权 | 会话键含 botId；每次执行复检绑定；grant 按 bot |

### 2.3 受支持路径与绕过

| 通道 | 策略 |
|---|---|
| `ssh_exec` / `ssh_sftp_*` → core broker | **唯一受支持路径**：绑定 + 主机已验证 + 审批 / 命令级 grant + 审计 |
| `bash` 内 `ssh` / `scp` / `sftp` / 远端 `rsync` | ssh-ops 生效的 Bot：**硬拒绝** `SSH_FENCE`（`bypass` 黑名单同样命中，直接拒绝；审批层也按黑名单复核） |
| `~/.ssh` 文件读取 / 写入 | ssh-ops 生效的 Bot：网关文件工具**硬拒绝**，不可授权；命令文本命中 `~/.ssh` 的尽力拦截；沙箱继续禁读 |
| MCP / 第三方插件 | 不提供密钥、不提供 broker；MCP 即使能联网，也不是本设计的受支持路径 |
| 沙箱外任意代码（`python -c` / `node -e` / 脚本） | **残余风险**：可自行打开 socket；除非另立 per-Bot egress / 沙箱外执行策略，否则不是硬边界 |
| `docker` / `podman` / `kubectl` / 云 CLI | **残余风险**：可借容器 / 云 API 触达远端；不纳入 P0 围栏 |
| ACP 外部智能体自带 shell | **残余风险**：宿主切不断其沙箱网络；P0/P1 不向 ACP 注入 SSH 工具，也不宣称围栏覆盖 |
| 用户手动在终端使用 ssh | 不在 Bot 范围；宿主不干预 |

### 2.4 安全不变量

1. **密钥不进模型**：SSH 功能的工具参数、工具返回、审批 payload、审计、日志、插件 storage 均不含私钥 / 密码 / passphrase 明文；`SecretsService` 只在 broker 建连路径短时取值。
2. **无授权不执行**：远程执行必须同时满足「主机 live + Bot 绑定 + 插件生效 + 主机已验证 + 审批或未过期的命令级 grant」。
3. **Host key 先于认证**：未 pin / 不匹配时在发送任何凭据前终止连接。
4. **直连被围栏**：对 ssh-ops 生效的 Bot，`bash` 直连 SSH 与 `~/.ssh` 读取不可用；这是产品级硬拒绝，不是提示词建议。
5. **全部可审计**：主机增删改、指纹信任 / 替换、绑定变更、每次执行、grant 创建 / 使用 / 撤销、围栏拒绝都进审计。
6. **可撤销**：取消绑定、停用插件、删除主机、撤销 grant、编辑主机身份字段都会断开会话、取消待决审批并中断依赖该授权的在途任务。
7. **不夸大边界**：§2.3 的残余风险必须随功能一起对用户可见；不能宣称「Bot 绝对无法用其他方式访问远端」。

## 3. 架构

```text
┌─ UI（renderer）──────────────────────────────────────────────┐
│ 扩展中心 · io.kepcup/ssh-ops 插件卡「管理」                     │
│   主机列表 / 添加·编辑·删除 / 测试连接 / 指纹确认 / 跳板链       │
│ Bot 详情 · 插件设置：勾选本 Bot 可用的主机条目                  │
│ 任务页 / 审批 dock：ssh_exec 卡 · 会话状态徽标 · 审计入口        │
└──────────────────────────────┬───────────────────────────────┘
                               │ app RPC
┌─ 插件（形态 A，数据型）───────┴───────────────────────────────┐
│ io.kepcup/ssh-ops：instances: ['ssh-host']                    │
│ 不携带建连代码；实例字段由 core 的 ssh-host kind 适配器内置       │
└──────────────────────────────┬───────────────────────────────┘
                               │ materializer / 领域写入
┌─ 宿主内核（永不插件化）──────────────────────────────────────┐
│ SshHostsService     主机库存 + ssh_host_bots + ssh_host_jumps  │
│ SecretsService      私钥 / 密码 / passphrase 字段               │
│ SshKnownHosts       指纹 pin / 多 key type / 变更替换           │
│ SshBroker           建连 · 连接复用 · 重连 · 输出/超时/取消      │
│ SshFence            ~/.ssh 与直连 SSH 的硬拒绝                  │
│ Tool gateway        ssh_hosts / ssh_exec（P1 ssh_sftp_*）       │
│ Approvals           kind=ssh_exec ∈ NEVER_AUTO_DECIDED          │
│ SshHostGrants       命令级持续授权（Bot+host+command hash）      │
│ Audit + redact      命令/输出脱敏、密钥永不落盘明文              │
└──────────────────────────────────────────────────────────────┘
           │ SSH (ssh2，core 进程内)
           ▼
     用户的目标主机 / 跳板机（P1）
```

职责切分：

| 层 | 做什么 | 不做什么 |
|---|---|---|
| 插件清单 | 声明 `instances: ['ssh-host']`、插件元数据与最低应用版本 | 读私钥明文、建 TCP、跑 ssh、声明实例字段 |
| 扩展中心 UI | 主机表单、测试连接、指纹确认、跳板链、授权列表 | 直接持有密钥明文（提交即走 RPC） |
| `SshHostsService` | CRUD、绑定、跳板链、删除级联、撤销中断 | 持有明文密钥缓存出进程 |
| `SshBroker` | 仅在需要时 `SecretsService.getValue`，连上后不保留明文；会话按 (botId, hostId) 隔离 | 把 socket 交给插件或沙箱 |
| `SshFence` | 对生效 Bot 拒绝 `~/.ssh` 与直连 SSH 程序 | 假装能拦住任意沙箱外代码 |
| 工具网关 | 校验绑定 → 审批 / grant → broker.exec → redact → 截断回模型 | 接受私钥参数 |
| 沙箱 | 继续拒绝 `~/.ssh` 与网络族 `ssh`/`scp`/`sftp` | 充当 SSH 客户端 |

## 4. 数据模型

### 4.1 主机条目 `ssh_hosts`

| 列 | 类型 / 约束 | 说明 |
|---|---|---|
| `id` | TEXT PRIMARY KEY | `ssh_…` |
| `instance_id` | TEXT NULL REFERENCES `plugin_instances(id)` ON DELETE SET NULL | 与插件实例 1:1；插件卸载时 materializer 软删并置 NULL |
| `label` | TEXT NOT NULL | 展示名 |
| `host` | TEXT NOT NULL | 主机名 / IP；不存 `user@` |
| `port` | INTEGER NOT NULL DEFAULT 22 CHECK 1–65535 | 默认 22 |
| `username` | TEXT NOT NULL | 远程用户 |
| `auth_method` | TEXT NOT NULL CHECK (`private_key`,`password`) | agent 不在 P0 |
| `default_shell` | TEXT NULL | 可选；空 = 远程用户默认 shell |
| `tags` | TEXT NOT NULL DEFAULT '' | 逗号分隔，仅展示 / 筛选 |
| `notes` | TEXT NOT NULL DEFAULT '' | 非密备注 |
| `verified_at` | INTEGER NULL | 用户完成指纹确认后置位；主机地址 / 端口 / 用户名 / auth method 变更清空 |
| `created_at` | INTEGER NOT NULL | `timestampMs` |
| `updated_at` | INTEGER NOT NULL | `timestampMs` |
| `deleted_at` | INTEGER NULL | 软删；列表 / 执行 / 绑定只认 live 行 |

索引：`ssh_hosts_instance`（`instance_id`，WHERE `instance_id IS NOT NULL`）、`ssh_hosts_live`（`deleted_at`，或列表按 `created_at`）。`host` 不做全局唯一：同一地址可以有多条不同用户 / 用途的条目，靠 label 区分。

### 4.2 跳板链 `ssh_host_jumps`（P1 使用，P0 建表但拒绝非空）

| 列 | 类型 / 约束 | 说明 |
|---|---|---|
| `host_id` | TEXT NOT NULL REFERENCES `ssh_hosts(id)` ON DELETE CASCADE | 最终主机 |
| `jump_host_id` | TEXT NOT NULL REFERENCES `ssh_hosts(id)` ON DELETE RESTRICT | 跳板主机；被引用时禁止删除 |
| `position` | INTEGER NOT NULL CHECK >= 0 | 从 0 开始的顺序 |
| — | PRIMARY KEY (`host_id`, `position`) | |
| — | UNIQUE (`host_id`, `jump_host_id`) | |
| — | CHECK (`host_id <> jump_host_id`) | 自环 |

索引：`ssh_host_jumps_by_jump`（`jump_host_id`）。服务层用 DFS / 递归 CTE 检测长环；P1 最大链深 4。跳板不要求单独绑定给 Bot，但审批卡展示完整链路；跳板各自必须有 `verified_at` 与 known_hosts。

### 4.3 按 Bot 授权 `ssh_host_bots`

| 列 | 类型 / 约束 |
|---|---|
| `host_id` | TEXT NOT NULL REFERENCES `ssh_hosts(id)` ON DELETE CASCADE |
| `bot_id` | TEXT NOT NULL |
| `created_at` | INTEGER NOT NULL |
| — | PRIMARY KEY (`host_id`, `bot_id`) |

索引：`ssh_host_bots_bot`（`bot_id`）。`bot_id` 不建外键：Bot 是软删（`bots.status='deleted'`），FK 不会触发；Bot 删除 / 移交 / 停用时由服务层显式清理，和 `mail_account_bots` 同构。

### 4.4 主机密钥 `ssh_known_hosts`

| 列 | 类型 / 约束 | 说明 |
|---|---|---|
| `host_id` | TEXT NOT NULL REFERENCES `ssh_hosts(id)` ON DELETE CASCADE | 主机条目 |
| `host_port_key` | TEXT NOT NULL | 规范化 `host:port`；IPv6 用 `[addr]:port`；小写主机名 |
| `key_type` | TEXT NOT NULL | `ssh-ed25519` / `ssh-rsa` / `ecdsa-sha2-*` 等 |
| `fingerprint_sha256` | TEXT NOT NULL | 展示 / 比较；SHA256 base64 |
| `public_key` | TEXT NOT NULL | base64 key blob；信任时服务端从 key 重新计算指纹 |
| `source` | TEXT NOT NULL CHECK (`user_pin`,`user_replaced`) | 首次 pin / 用户显式替换 |
| `created_at` | INTEGER NOT NULL | |
| `updated_at` | INTEGER NOT NULL | |
| — | PRIMARY KEY (`host_id`, `host_port_key`, `key_type`) | 同一 host:port 可有多把不同算法 |

索引：`ssh_known_hosts_port`（`host_port_key`）。匹配语义：连接某一跳时，只看该跳 `host_id` + 当前 `host_port_key` 的行；presented key 与任一行的 `public_key` / 指纹匹配即通过；有 pin 但没有匹配 = `SSH_HOST_KEY_MISMATCH`；没有 pin = `SSH_HOST_UNVERIFIED`。同一 `host:port` 新增未 pin 的 key type 视为不匹配，需用户回设置页重新探测并显式信任。

### 4.5 持续授权 `ssh_host_grants`

| 列 | 类型 / 约束 | 说明 |
|---|---|---|
| `id` | TEXT PRIMARY KEY | `sshg_…` |
| `bot_id` | TEXT NOT NULL | |
| `host_id` | TEXT NOT NULL REFERENCES `ssh_hosts(id)` ON DELETE CASCADE | |
| `conversation_id` | TEXT NULL REFERENCES `conversations(id)` ON DELETE CASCADE | NULL = 对该 Bot 总是允许 |
| `verb` | TEXT NOT NULL CHECK (`exec`,`sftp_read`,`sftp_write`) | P0 只写 `exec`；P1 用后两者 |
| `action_hash` | TEXT NOT NULL | exec = 精确命令字符串的 SHA-256；SFTP = 规范化 target 的 SHA-256 |
| `action_preview` | TEXT NOT NULL | 脱敏 / 截断后的展示串，≤512 字符；不参与匹配 |
| `approval_id` | TEXT NULL | 来源审批卡 |
| `created_at` | INTEGER NOT NULL | |
| `expires_at` | INTEGER NOT NULL | 固定 7 天；到期视为无效 |
| `last_used_at` | INTEGER NULL | |
| `revoked_at` | INTEGER NULL | 撤销写这列，行保留审计 |

索引：

- `ssh_host_grants_live`（`bot_id`, `host_id`, `verb`, `action_hash`，WHERE `revoked_at IS NULL`）。
- `ssh_host_grants_conversation`（`conversation_id`，WHERE `conversation_id IS NOT NULL`）。
- `ssh_host_grants_expiry`（`expires_at`，WHERE `revoked_at IS NULL`）。

服务层在插入前按 `(bot_id, host_id, verb, action_hash, conversation 等值)` 查 live 行，幂等复用；不依赖 SQLite 的部分唯一索引处理 NULL。

### 4.6 枚举重建

初始迁移需要重建两张既有表的 `kind` CHECK：

- `approvals.kind` 增加 `ssh_exec`、`ssh_sftp`。`ssh_sftp` 在 P0 只预留，P1 才产生卡，避免 P1 再重建一次。
- `plugin_instances.kind` 增加 `ssh-host`。
- `plugin_items.kind` **不变**：SSH 主机是实例，不进插件条目账本；`ssh-host` 的 adapter 只做实例落库与空投影。

### 4.7 迁移与 schema 流程

按仓库硬约束执行，不手改生成 SQL / 历史迁移：

1. 改 `packages/core/schema/model.ts`（5 张新表 + 两张 CHECK 重建后的完整定义）。
2. 新增不可变 spec：`migrations-src/core/main/0091_ssh_ops.ts`。`versions: { sqlite: 91, postgres: <私有 adapter 当前最大 + 1> }`；`requiresForeignKeysOff: true`（两张 rebuild）；`createTable` 内联完整 `TableDef`，`rebuildTable` 内联完整新旧定义；只允许 `import type`。operations 顺序先 `rebuildTable` `approvals` / `plugin_instances`，再 `createTable` 五张新表（`ssh_hosts` 引用 `plugin_instances`，避免引用被重建的旧表名）。
3. `pnpm schema:generate` 生成 `packages/core/migrations/main/0091_ssh_ops.sql`；`pnpm schema:generate:check` 校验。
4. `pnpm schema:parity`（SQLite 必须全绿；私有 clone + 真库时含 PG）。
5. 私有仓侧生成 PG SQL 并在 `apps/team-server` 内单独提交；公开仓只提交 SQLite + spec + model。
6. `pnpm schema:typecheck`；不改 frozen 历史文件，不用 `--update` 掩盖漂移。

类型规则：UTC 毫秒一律 `timestampMs`；端口用 `int`；计数 / 字节用 `bigint`；0/1 标志用 `bool01`；JSON 用 `json`。本设计没有布尔列；`tags` 是普通 TEXT。

## 5. 插件与实例契约

### 5.1 插件清单

`plugins/ssh-ops/plugin.json`（形态 A，纯实例）：

```json
{
  "format_version": 1,
  "id": "io.kepcup/ssh-ops",
  "name": "SSH 运维",
  "icon": "icon.svg",
  "version": "0.1.0",
  "description": "让 Bot 经宿主连接你已有的 SSH 主机，在审批后执行远程命令；私钥与密码只保存在本机。",
  "usage": "安装后到扩展中心 → 已安装 → SSH 运维 →「管理」添加主机并测试连接、确认指纹；再到 Bot 详情的插件卡片勾选该 Bot 可用的主机。",
  "author": { "name": "KepCup", "url": "https://kepcup.com" },
  "homepage": "https://kepcup.com",
  "engines": { "kepcup": ">=0.6.15" },
  "platforms": ["darwin", "win32", "linux"],
  "instances": ["ssh-host"]
}
```

- **不声明** `contributions`，也不在清单里声明实例字段。`ssh-host` 的字段由 core 的 `sshHostInstanceFields()` 内置，避免清单改写凭据字段 / 新增顶层 `instanceFields` 契约。
- `engines.kepcup` 是安装门槛；`>=0.6.15` 是实际首个包含 `ssh-host` 的宿主版本（D152 并入 v0.6.15）。市场索引按应用版本过滤，老版本应用读到未知 `instances` 值会拒绝清单，这是预期行为。
- 插件不携带代码、不声明 `runtime`；Host API 不变。

### 5.2 `ssh-host` instance kind 注册

新增实例 kind 会触发插件系统的固定契约。实施必须一次性补齐：

| 位置 | 变更 |
|---|---|
| `packages/shared/src/domain/plugin-manifest.ts` | `PLUGIN_INSTANCE_KINDS` 增 `'ssh-host'`；`PluginField` 增可选 `options`（string 枚举，≤32 项）、`maxLength`（string，1–65536，缺省 10000）、`multiline`（string 多行）；`pluginFieldSummaryOf` 透传 |
| `packages/shared/src/domain/plugins.ts` | `PluginSummary.instanceCounts` 增 `ssh: number`；`providesInstances` 自动跟随枚举；`PluginInstanceSummary` 不变 |
| `packages/core/src/plugins/kinds.ts` | 新增 `sshHostKind` 适配器：`kind:'ssh-host'`、`contributionSchema: z.never()`、`consentKey:'sshHosts'`、`hasInstances:true`、`instanceFields: sshHostInstanceFields`、`hasContribution: () => false`、`consentItems: () => []`、`createProjector: () => new NoopProjector('ssh-host')`；追加进 `CAPABILITY_KINDS` |
| `packages/core/src/plugins/projectors/index.ts` | `ProjectedKind` 增 `'ssh-host'`；`emptyOwned()` 增键；新增 `NoopProjector`（inspect 空、project / unproject / setEnabled 无操作） |
| `packages/core/src/plugins/permissions.ts` | `ConsentItems` 增 `sshHosts: []`；`permissionTokens` 不为 SSH 产生 token（不是贡献，不扩权） |
| `packages/core/src/plugins/instances.ts` | `countsOf()` 返回 `{ mail, mcp, im, ssh }`；查询含 `ssh-host`；`capabilityKindOf('ssh-host')` 可解析；条件必填由 materializer 校验 |
| `packages/core/src/plugins/registry.ts` / `builtin.ts` | 摘要投影包含新 count / fields；卸载时无 ledger 项可回滚，materializer 负责领域清理 |
| Desktop 扩展中心 | `tabs.ts` / `ExtensionInstalled.svelte` 增 SSH 筛选与「管理」分支；新增 `ExtensionSshHosts.svelte`；i18n |
| 测试 | `plugin-manifest` 枚举 / field 扩展；`kinds` 覆盖；`instances.countsOf`；扩展中心筛选 |

`PluginField` 扩展是通用小改：UI 的 `PluginFieldForm` 对 `options` 渲染 select、对 `multiline` 渲染 textarea；敏感多行字段（私钥）在已存值后显示「已设置，留空保持不变」占位，不显示掩码单行。`instances.ts#checkScalar` 用 `field.maxLength ?? 10_000` 校验字符串，并校验 `options` 成员。

### 5.3 内置实例字段

`sshHostInstanceFields()` 返回（顺序即表单顺序）：

| key | 类型 | 约束 | 说明 |
|---|---|---|---|
| `label` | string | required；maxLength 100 | 展示名 |
| `host` | string | required；maxLength 255 | 主机名 / IP |
| `port` | number | required false；default 22；min 1；max 65535 | |
| `username` | string | required；maxLength 64 | |
| `auth_method` | string | required；options `['private_key','password']`；default `private_key` | 下拉 |
| `private_key` | string | sensitive；required false；multiline；maxLength 32768 | 私钥全文 |
| `passphrase` | string | sensitive；required false；multiline；maxLength 4096 | 私钥口令 |
| `password` | string | sensitive；required false；maxLength 4096 | 密码认证 |
| `default_shell` | string | required false；maxLength 256 | 如 `/bin/bash`；空 = 远程默认 |
| `tags` | string | required false；maxLength 200 | 逗号分隔 |
| `notes` | string | required false；maxLength 2000 | 非密备注 |

条件必填不在通用 schema 表达，由 `SshMaterializer` 校验：

- `auth_method='private_key'` → `private_key` 有值或已有存值；`password` 可空。
- `auth_method='password'` → `password` 有值或已有存值。
- 切换 auth method 时，旧 secret 不自动删除（用户可清空），但 new method 的必填必须满足。
- `host` 去除首尾空白；拒绝含空白 / 换行；`username` 不允许 `@`（避免 `user@host` 旁路）。
- `port` 整数；`label` 非空；`default_shell` 必须是绝对路径或空。

`proxy_jump` **不是**实例字段：创建时跳板主机可能还不存在。P1 用 `ssh.hosts.setJumps` 单独写入 `ssh_host_jumps`，UI 用主机多选；P0 该 RPC 接受空数组，非空返回 `SSH_JUMP_NOT_SUPPORTED`。

### 5.4 实例生命周期

- **创建**：`plugins.instances.create(kind:'ssh-host', values)` → `InstancesService` 先落 secrets（`plugin:{scope}:instance:{instanceId}:{fieldKey}`）→ `SshMaterializer.create` 校验并插入 `ssh_hosts`（`verified_at NULL`，`instance_id` 指向实例）→ 返回 `title = label`。创建**不联网**，不触发 host key 信任。
- **更新**：非密字段由 `plugins.instances.update` 合并；materializer 校验条件必填。`host` / `port` 变化时：删除该 host 的 known_hosts 行、置 `verified_at NULL`、撤销该 host 的全部 grant、断开会话；`username` / `auth_method` 变化时：保留 known_hosts、置 `verified_at NULL`、撤销 grant、断会话；`private_key` / `password` / `passphrase` 变化时：断开会话，不撤销 grant（命令授权与凭据独立）。
- **删除**：materializer `remove` 软删 `ssh_hosts`（`deleted_at=now`）、置 `instance_id NULL`、删除 `ssh_host_bots`、撤销 grants、删除 known_hosts、断开会话；secrets 由 `InstancesService` 删除。保留行供审计 / 历史引用。
- **插件卸载**：注册表的实例 teardown 对每个 `ssh-host` 调用同一 `remove`；不硬删 host 行。重装插件不会复活旧主机。

### 5.5 双源禁止

- 非密连接字段只在 `ssh_hosts`；`plugin_instances.config_json` 保持 `{}`，不复制 host / port / user。
- 敏感字段只在 instance secret；不写 `config_json`、不写 `ssh_hosts`。
- `proxy_jump` 只在 `ssh_host_jumps`；不写 JSON 副本。
- `verified_at` 只在 `ssh_hosts`；known_hosts 只存密钥行。

## 6. 凭据与 Host key

### 6.1 Secret 命名与使用

沿用 `packages/core/src/plugins/instances.ts`：

- 作用域：`pluginSecretScope('io.kepcup/ssh-ops')` → `plugin:io_dkepcup_sssh-ops`（`_`→`_u`、`.`→`_d`、`/`→`_s`；这是编码结果，不是笔误）。
- 主机字段：`plugin:{scope}:instance:{instanceId}:{fieldKey}`，例如 `…:private_key`、`…:passphrase`、`…:password`。
- 不新增 host 级 secret 前缀；主机与实例 1:1，instance 键是唯一来源。`SECRET_NAME_PATTERN` ≤128；超长在落库前报 `INVALID_INPUT`。
- UI 复用 `PluginInstanceSummary.storedSensitiveKeys` 的「已设置」投影；不新开回显通道。

### 6.2 认证方式

| 方法 | P0 | 说明 |
|---|---|---|
| `private_key` | 支持 | OpenSSH 新格式、PEM PKCS#1 / PKCS#8、加密私钥 + passphrase；不支持 PuTTY PPK。创建时 `ssh2.utils.parseKey` 校验，失败 `SSH_KEY_INVALID` |
| `password` | 支持 | 密码 secret；审批 / 审计按高风险标注；`tryKeyboard: true` 支持 keyboard-interactive（很多服务器只开这个） |
| `agent` | 不做 P0 | 依赖 `SSH_AUTH_SOCK` / Pageant；P2 单独立项。默认关闭，清单 / 表单不出现 |
| 证书 / PKCS11 / FIDO | 不做 | P2 后续 |

私钥 / 密码只在 broker 建连路径短时 `getValue`；密钥材料优先用 `Buffer`，不写入日志、磁盘缓存、插件 storage、事件 payload。**JS 字符串 / Buffer 无法保证 zeroize**；文档与实现都按「尽快释放引用、最小化副本、绝不落日志」描述，不承诺内存清零。

### 6.3 Host key 信任（只在设置页）

状态机：

```text
创建主机（verified_at NULL, unverified）
        │ 用户点「测试连接」
        ▼
探测握手 → 得到 presented key(s)
        ├─ 无 pin → unverified（展示 key type + SHA256 指纹）
        │      └─ 用户确认 → ssh.hosts.trustKey → 写 known_hosts(source=user_pin), verified_at=now
        ├─ 有 pin 且匹配 → 继续认证
        │      ├─ 认证成功 → ready / 测试通过
        │      └─ 认证失败 → auth_failed（host key 仍可信）
        └─ 有 pin 但不匹配 → host_key_mismatch（展示旧 / 新指纹）
               └─ 用户显式「替换并信任」→ ssh.hosts.replaceKey(source=user_replaced), verified_at=now
```

规则：

1. **创建不联网**。首次信任只由用户在扩展中心「测试连接」触发；任务 / Bot 不能触发首次 pin。
2. **未 pin 不认证**：`hostVerifier` 在 SSH 认证前返回失败；不发送私钥 / 密码。测试探测在未知 key 时也只完成握手，不进入认证。
3. **多 key type**：同一 `host:port` 可存多行（ed25519 / rsa / ecdsa）。验证接受任一已 pin 行；presented key type 未 pin = `SSH_HOST_KEY_MISMATCH`，用户需在设置页「重新探测」并显式信任。P1 可一次探测收集多算法。
4. **主机身份变更**：`host` / `port` 变化 → 删除旧 `host_port_key` 的 known_hosts、`verified_at=NULL`；`username` / `auth_method` 变化 → `verified_at=NULL`（host key 可保留，但需重新测试）；上述任一变化都撤销该 host 的 grants 并断会话。
5. **跳板**：每一跳按自己的 `host_id` + `host_port_key` 校验；任一跳未验证 / 不匹配整链失败并标明跳点。
6. **不读写用户 `~/.ssh/known_hosts`**；应用不把运维状态混进 OpenSSH 配置。
7. **没有关闭校验的设置 / 隐藏开关 / `StrictHostKeyChecking=no`**。配置里不拼 ssh_config；`ssh2` 必须提供 `hostVerifier`，缺省 `false`。

### 6.4 部署与 keystore

- 桌面：系统钥匙串（`@napi-rs/keyring`；Linux 强制 Secret Service）。系统钥匙串不可用时 SSH 功能不可用，沿用 `KEYSTORE_UNAVAILABLE`。
- team server：P2 前禁用；多 principal 下谁能添加主机、查看主机、审批、撤销需要单独模型。

## 7. 连接、会话与执行

### 7.1 会话

- 懒连：首次 `ssh_exec`（或设置页测试）建连；会话键 `(botId, hostId)`；不同 Bot 不共享 session / channel。
- 连接复用：同一 `(botId, hostId)` 复用一条 SSH 连接；同一会话内的 exec **串行**（一个 channel 完成后再开下一个），不同主机可并行；宿主上限 `SSH_MAX_SESSIONS=16`、每会话并发 1。
- 每次 exec 是独立的非交互 channel：不保留 `cd` / 环境变量 / shell 历史；没有 PTY。远程命令使用用户默认 shell 的 `-c`（非登录 shell）；`default_shell` 非空时包成 `<shell> -lc <quoted command>`；`cwd` 非空时前缀 `cd <single-quoted cwd> &&`。P0 只支持 POSIX 远程目标。
- 保活：`keepaliveInterval=30s`、`keepaliveCountMax=3`；空闲 15 分钟断开；下次调用重连。重连前复检主机 live、绑定、插件生效、`verified_at` 与 known_hosts。
- 认证失败不自动重试（防止账号锁定）；凭据更新、主机身份变更、绑定移除、插件停用、grant 撤销都会主动断会话。
- 应用退出 / 窗口关闭：`SshBroker.disconnectAll()`，销毁所有 client / channel。

### 7.2 执行限制

| 项 | 值 |
|---|---|
| 默认超时 | 120s（工具参数可调） |
| 最大超时 | 600s（宿主钳制） |
| 命令最大长度 | 16 KiB（`SSH_COMMAND_MAX_CHARS`） |
| 原始输出上限 | 256 KiB（`SSH_OUTPUT_MAX_BYTES`）；达到即销毁 channel，标记 truncated |
| 回模型输出 | 经 `SecretsService.redact` + `truncateToBudget`（沿用工具输出预算） |
| `cwd` | 绝对 POSIX 路径，≤1024 字符；单引号转义 |
| 并发 | 同一 `(botId, hostId)` 串行；不同主机并行 |

超时 / 运行取消 / 输出超限都会 `stream.destroy()` 并关闭 channel；**不保证远端进程终止**（没有 PTY，远端可能继续运行）。审计记录 `cancelled` / `timeout` / `output_limit`；工具返回稳定错误码。不自动重放。

### 7.3 跳板（P1）

- P0：`ssh_host_jumps` 表存在，但服务拒绝非空链（`SSH_JUMP_NOT_SUPPORTED`）；UI 隐藏跳板编辑。
- P1：按 `position` 顺序建链；每跳独立 known_hosts / 认证；跳板主机的凭据从自己的 `ssh_hosts` 行取；链深 ≤4；DFS 环检测；任一跳失败标明跳点。最终主机的审批卡展示完整链路 label / user@host:port。

### 7.4 状态与错误码

事件 `ssh.host_status`（对标 `mcp.server_status`）：

```ts
{
  botId: string | null;
  hostId: string;
  status:
    | 'disconnected' | 'connecting' | 'verifying_host_key'
    | 'authenticating' | 'ready' | 'unverified' | 'host_key_mismatch'
    | 'auth_failed' | 'forbidden' | 'error';
  detail?: string; // 脱敏；不含密钥 / 命令
  at: number;
}
```

`ssh.hosts.list` 的初始快照带同一 `status`（事件只负责变化）；UI 插件卡 / Bot 详情可读。

稳定错误码（模型侧只看到码 + 安全文案）：

`SSH_UNSUPPORTED_HOST`、`SSH_HOST_UNKNOWN`、`SSH_HOST_FORBIDDEN`、`SSH_HOST_UNVERIFIED`、`SSH_HOST_KEY_MISMATCH`、`SSH_AUTH_FAILED`、`SSH_CONNECT_FAILED`、`SSH_NETWORK_DISABLED`、`SSH_TIMEOUT`、`SSH_OUTPUT_LIMIT`、`SSH_COMMAND_TOO_LONG`、`SSH_SECRET_IN_COMMAND`、`SSH_FENCE`、`SSH_APPROVAL_TIMEOUT`、`SSH_GRANT_INVALID`、`SSH_JUMP_INVALID`、`SSH_JUMP_NOT_SUPPORTED`、`SSH_HOST_IN_USE_AS_JUMP`、`SSH_KEY_INVALID`。

## 8. 工具接口

### 8.1 `ssh_hosts`

- 只读；对话轮 / 任务 / 只读子代理可用（前提是工具已注册）。
- 无参数；返回**本 Bot 已绑定**的 live 主机：`id`、`label`、`host`、`port`、`username`、`verified`、`status`、`tags`；不含链 / 密钥 / 凭据状态细节。
- 输出包 `<untrusted>`；label / tags 由用户填写，仍需按不可信文本处理。

### 8.2 `ssh_exec`

```ts
{
  host_id: string;      // ^ssh_[A-Za-z0-9_-]+$，必须是已绑定 live 主机
  command: string;      // 1..16384；原样执行
  reason: string;       // 1..500；进审批卡
  timeout_ms?: number;  // 1000..600000；默认 120000
  cwd?: string;         // 绝对 POSIX 路径；可选
}
```

- **任务专用**：入口调用 `readOnlyRefusal`；对话轮 / 只读任务 / 只读子代理返回 `RUN_READ_ONLY`。`ssh_hosts` 不受此限。
- 执行前校验：插件生效 + 绑定 + 主机 live + `verified_at` + known_hosts 匹配 + Bot 网络策略不是 `none`；缺一失败。
- 审批 / grant：见 §9。无审批 / grant 不执行。
- 返回：`<untrusted>` 包裹的 stdout/stderr、exit code、signal、duration、truncated 标记；失败给稳定错误码。
- 命令 / reason 先做 secret 扫描：命中 `SecretsService` 已知值或 `-----BEGIN … PRIVATE KEY-----` → `SSH_SECRET_IN_COMMAND`，不建卡、不执行、不落明文。

### 8.3 Schema 硬约束

- 参数集**禁止**出现：`private_key`、`password`、`passphrase`、`pem`、`identity_file`、`agent`、原始 `host+user+key` 旁路、`env`、`shell`。
- 只接受库存 `host_id`；拒绝临时主机字符串（防模型把密钥当 host 用、防绕过库存审批）。
- `command` / `reason` 长度上限；`timeout_ms` 钳制；`cwd` 绝对路径。
- 系统提示：说明「用 `ssh_exec`，不要在沙箱里调用 ssh/scp/sftp；不要向用户索要私钥粘贴进对话」。

### 8.4 注册、提示词与只读

- 工具注册条件：桌面宿主 + effective 插件启用 + 至少一个 live `ssh_host_bots` 绑定。任一不满足不注册；绑定全部移除后工具消失。
- P0/P1 只注入内置引擎；外部智能体（ACP）不获得 SSH 工具（P2 才评估能力包）。
- 系统提示新增 `<ssh_hosts>` 段：绑定主机清单（id / label / user@host:port / verified / status / tags），无密钥；仅在有工具时注入。标签经 `sanitizeDisplayText`。
- 只读：`ssh_hosts` 与只读列目录的 `ssh_sftp_list` 可用（对话轮 / 只读任务 / 任务）；`ssh_exec`、`ssh_sftp_read`、`ssh_sftp_write` 任务专用（`readOnlyRefusal`）。
- 审批去重：`ssh_exec` / `ssh_sftp` **不参与 D78 的「已完成 / 已拒绝」去重**（`approvals.request` 里与 `egress` 一样跳过 effect gate）。远程命令不幂等，被去重直接返回会跳过执行。每次调用都必须重新审批或命中命令级 grant。
- 只读子代理的工具集不包含写工具；`ssh_exec` 必须在排除名单里。

### 8.5 输出与脱敏

- 输出先按字节限额流式收集（超出即销毁 channel），再 `SecretsService.redact`，再 `truncateToBudget`；顺序不能反。
- 远端输出可能包含远端密钥 / token；本地 `redact` 只认识本地 secret，**不承诺**清除远端秘密。提示词与文档明确：不要把远端 `env` / 私钥 / 凭据文件整段打印；输出仍是不可信数据。
- 错误对象只保留 code / 安全文案；不把 `ssh2` 的 config、key、原始错误对象整体序列化进日志。

## 9. 审批与持续授权

### 9.1 `ssh_exec` 审批

- `ApprovalKind = 'ssh_exec'`；加入 `NEVER_AUTO_DECIDED`（与 `mail_send` / `computer_control` / `worktree_apply` 同类）。
- Payload（shared schema，`sshExecApprovalPayloadSchema`）：

```ts
{
  hostId: string;
  hostLabel: string;
  host: string;
  port: number;
  username: string;
  hostUpdatedAt: number;       // 决策后主机身份变更检测
  chain: Array<{ hostId: string; label: string; host: string; port: number; username: string }>;
  command: string;             // 已过 secret 扫描；展示原文
  commandSha256: string;
  reason: string;
  cwd?: string;
  timeoutMs?: number;
  durations: Array<'once' | 'conversation' | 'bot'>; // 未过例行门只有 ['once']
  tainted?: true;
  taintedSince?: number;
}
```

- 卡片展示：Bot、主机 label、`user@host:port`、跳板链、命令全文（可滚动，超长截断并标注）、`reason`、grant 风险文案。命令按纯文本渲染，不做 Markdown / 终端转义执行。
- 阻塞：`approvals.request`；30 分钟 TTL（`APPROVAL_TTL_MS`）。写操作 / 变更 / 无法判定只读的命令在无人值守下仍不自动批准，卡留在任务审批 dock；用户决定或 TTL 到期后任务继续 / 失败。TTL 到期 → `SSH_APPROVAL_TIMEOUT`，**不自动重放**。
- `approvals.decide` 必须校验：`payloadHash` 匹配；`duration` ∈ payload.durations；`conversation` 需要非空 conversationId；`bot` 需要用户显式选择（高风险管理）。不接受渲染层伪造的 duration。
- 决策后执行前复检：主机 live、`updated_at` 与 payload.hostUpdatedAt 一致、绑定仍有效、插件仍生效、`verified_at` / known_hosts 仍匹配、命令 hash 一致。任一变化 → `SSH_GRANT_INVALID` / `APPROVAL_STALE`，不执行。
- 审批服务对其它档位自动批准恒为否（无人值守 / 自动授权 / 手动确认）；`autoApproved` 不得为 true（`decision.via = 'decision'` 与 `bypass` 两种内置放行除外，见下）。不需要审批卡的自动放行有两类：① 下方 §9.1.1 的只读分级——在 `SshExecService` 内直接跳过 `approvals.request`，不落 `approvals` 行，也不创建 grant；② **完全控制（bypass）档**（仅 `source !== 'unattended'`）：`approvals.request` 在硬命令守卫通过后直接自动批准（`autoApproved: true`、`decision.via = 'bypass'`，不弹卡、不建 grant；SSH 服务层记 `approvedBy: 'bypass'`）；硬命令守卫命中时不出卡，抛 `CATASTROPHIC_COMMAND` / `COMMAND_GUARD_BLOCKED` 并附可读原因；污点期、`requireHuman` 与去重标记卡仍逐次卡；无人值守（`source = 'unattended'`，即使 mode 为 bypass）不变。

### 9.1.1 只读命令分级（所有权限档免审批，含 `manual`）

与本地只读命令白名单同一思路（因远程主机无法放进沙箱，改为命令级静态分级；fail closed，宁可漏判退回审批卡也不误判放行）：

- 判定：`packages/core/src/ssh/read-only-command.ts` 的 `sshReadOnlyCommandVerdict(command)`，基于 `bash-parser` 语法树。只有全部段都是保守白名单里的只读程序、参数 / 重定向 / 展开都通过校验才返回 `readOnly: true`；任何解析失败、未知命令 / 结构、歧义都返回 `false`。
- 放行条件：未污点、且命令判定为纯只读 → `SshExecService` 直接执行（`approvedBy: 'auto'`，审计带 `autoReadOnly: true` 与 `permissionMode`），不弹审批卡、不写 approval 行、不创建 grant；`manual` / `auto` / `bypass`（无人值守解析为 `bypass`）各权限档一致，权限档只记入审计字段。污点期即使 `bypass` / 有 grant 也强制逐次卡（§9.4）。完全控制（bypass，非无人值守）档的写 / 歧义 / 污点外命令由审批层内置放行（§9.1），不经过只读分级。
- 允许的形状：`;` / `&&` / `||` / 管道；只读命令替换 `$(...)` / 反引号（递归校验）；写向 `/dev/null` 的 `>` / `2>` 与 fd 复制 `2>&1`。
- 只读白名单：`ls` / `cat` / `head` / `tail` / `wc` / `stat` / `find` / `du` / `df` / `ps` / `pgrep` / `grep` / `sort` / `uniq` / `cut` / `md5sum` / `sha256sum` / `echo` / `which` / `unzip -l|-t|-v` / `awk`（程序拒绝 `system` / `getline` / `close` / `fflush` / 管道 / `>` / `@` / `-f`，程序之后拒绝 `-` 选项与通配符）以及 `java -version`、`node --version` 等版本探针等。`tail -f` / `sort -o|-T` / `find -exec|-delete` / `uniq` 双位置参数写输出等一律拒绝。
- 一律拒绝（仍出审批卡）：任何写 / 删除 / 权限 / 服务变更 / 提权 / 网络 / 内联解释器命令；重定向写文件；变量 / 算术 / 进程替换；花括号展开（`{a,b}` / `{1..3}`）；对带危险选项命令（`find` / `sort` / `tail` / `rg` / `file` / `tree` / `uniq` / `unzip` / `awk`）出现通配符参数（防止 shell 展开成 `-o` / `--pre` 之类选项或额外输出参数）；后台 `&`、子 shell、复合语句、赋值前缀；未加引号的 `#`、换行 / 控制字符、heredoc；无法解析的命令。`root` 主机上的只读查询不因用户是 root 被拒（root 只限制 grant 资格，§9.3）。
- 风险口径：分级只声称「无远端副作用、无提权 / 无代码加载」，不声称输出不敏感；远端输出仍按不可信数据处理。分类按远程 POSIX shell 与系统标准命令理解（不改变原命令、不重写远程 PATH）；远程主机若被攻破或 PATH 指向非标准可执行文件，不在分级承诺内。分级是保守启发式，不是远端沙箱；真正的高风险命令仍由用户亲手审批。

### 9.2 命令级持续授权

- 键：`(bot_id, host_id, verb, action_hash, conversation_id)`；`action_hash` 对 exec 是**精确命令字符串**的 SHA-256（不归一化空白，保守）。
- 作用域：
  - `once`：不落库。
  - `conversation`：`conversation_id` 非空；对话删除级联删除。
  - `bot`：`conversation_id NULL`；对该 Bot 总是允许**这条命令**。
- 有效期 7 天（`SSH_GRANT_TTL_MS`）；过期失效；UI 显示创建 / 到期时间，可逐条撤销。
- 创建：只在用户点击且 `autoApproved !== true` 时；core 用 payload 的 `commandSha256` 重新计算并校验；重复插入幂等复用 live 行。
- 匹配：先查 conversation 作用域，再查 bot 作用域；`revoked_at IS NULL` 且 `expires_at > now`。命中后仍重新执行 §9.3 例行门；未过门则回到逐次卡（只提供 once）。
- 撤销：写 `revoked_at`；断该 `(bot, host)` 会话、取消该 host 的待决 `ssh_exec` 审批、中断依赖该 grant 的在途任务。撤销来源：手动、主机身份字段变更、绑定移除、插件停用 / 卸载、主机删除、对话删除。（现状：除对话删除外均发 `scope:'ssh'` 撤销事件并以 `ssh_revoked` 中断任务；对话删除只按外键级联删除该对话作用域的 grant 行，不断会话、不额外发中断事件。）
- 审计：创建、使用、撤销都写 `ssh_grant_*`；使用记录 `grantId` / `approvedBy:'grant'`。

### 9.3 例行门（grant 资格）

grant 只在命令同时满足以下条件时提供（fail closed）：

1. 主机 `username` 不是 `root`（大小写不敏感）。
2. 命令不包含 `sudo` / `doas` / `su` / `pkexec` 作为程序或明显参数（静态 token 扫描；保守）。
3. 不命中硬拒绝列表：`rm -rf /`、`mkfs`、`dd of=/dev/`、`wipefs`、`fdisk`、`parted`、`shutdown` / `reboot` / `poweroff`、fork bomb、`chmod -R 777 /`、`chown -R … /`、写 `/dev/sd*`、`zpool destroy`、`docker system prune -a` 等。
4. 命令长度 ≤4 KiB（grant 只给短命令；长脚本每次人工）。
5. 命令已过 secret 扫描。

不满足 → 卡片只有「仅这一次 / 拒绝」。例行门是**保守启发式**，不是沙箱；真正的控制是「用户看到并批准了精确命令」。文档 / UI 不把启发式说成安全边界。

### 9.4 污点期（D140-3）

- 远程 exec 是外发 / 高风险通道；污点期**无视 `ssh_host_grants`** 且**不走 §9.1.1 只读免审批**，强制逐次 `ssh_exec` 卡（卡带 `tainted` 标记）。完全控制（bypass）档的内置自动放行同样不适用于污点期。
- `ssh_sftp_*` 同属远程通道：污点期无视 SFTP grant；`ssh_sftp_read/write` 逐次卡（`ssh_sftp_list` 仍只读审计）。
- 污点期 `request_network` 的放行不适用于 SSH 通道；`ssh_exec` 单独走审批。
- 注意：`git_remote` 当前在 grant 命中时先返回 approved 再检查 taint（`gateway/index.ts` 的 `standingGrant` 分支）；SSH 实现必须在 grant 查找**之前**检查 taint，不复制该行为。

### 9.5 Host key 确认不是审批卡

Host key 的首次信任 / 替换全部在扩展中心设置页完成，使用 `ssh.hosts.test` / `trustKey` / `replaceKey` RPC，不新增 approval kind。任务中遇到未验证 / 不匹配主机只失败并提示用户回设置页；不弹对话卡、不自动信任。

### 9.6 移交与删除

- D88 移交：主机绑定可作为移交项（用户勾选）；grant **不随行**；移交前后断两边会话；新 Bot 的命令需要重新审批 / 新 grant。
- Bot 软删：服务层删除 `ssh_host_bots`、撤销该 Bot 的 grants、断会话、取消待决审批；`bots.status='deleted'` 不会触发 FK，必须显式清理。
- 主机删除：软删 + 清绑定 / grants / known_hosts / secrets / 会话；被当作跳板的主机删除返回 `SSH_HOST_IN_USE_AS_JUMP`。

## 10. 远程执行围栏

### 10.1 生效范围

「ssh-ops 生效」= 该 Bot 的 effective 插件集包含 `io.kepcup/ssh-ops`（`profile.runtime.plugin_ids ∪ 项目叠加`）。只看 effective 集，不看是否有主机绑定；启用即围栏，避免用户以为启用了但还能直连。

### 10.2 强制点

| 强制点 | 行为 |
|---|---|
| 网关文件工具 `checkPath` | 对围栏 Bot 的 `~/.ssh` 读 / 写直接 `forbidden`（`SSH_FENCE`），不可授权、不进审批卡；`read` / `ls` / `find` / `grep` / 附件 / 写入都覆盖 |
| `bash` 命令围栏 | 在 sandbox / unsandboxed 判决之前：程序 family 为 `ssh` / `scp` / `sftp` / `ssh-copy-id` / `ssh-keyscan` → `SSH_FENCE`；`rsync` 带远端 `host:path` 或 `-e ssh` / `--rsh=ssh` → `SSH_FENCE`；`git` 见下方「git 的 SSH 策略」；`flock -c` 等携带命令串的 wrapper 递归检查；命令文本命中 `~/.ssh` / `$HOME/.ssh` / `%USERPROFILE%\.ssh` → 尽力拒绝。`git_remote` 工具在围栏生效时与 bash **同一策略**（`ssh/fence.ts` 的 `evaluateGitCommand`），放行时若走的是 GitHub SSH 传输则保留 SSH 传输，否则仍对子进程禁用 SSH / ext 协议（`GIT_ALLOW_PROTOCOL=http:https:file` + `GIT_SSH_COMMAND=false`） |
| 沙箱 | 继续保留 `~/.ssh` 敏感路径与 `NETWORK_PROGRAMS`；沙箱内本来就读不到 key |
| 提示词 | 系统提示明确：远程执行用 `ssh_exec`；直连会被拒绝 |
| 审计 | `ssh_fence_denied`：botId、conversationId、程序、拒绝原因；命令文本脱敏 / 截断 |

围栏在 `bypass` 下同样生效（黑名单的一部分）；与 `NEVER_AUTO_DECIDED` 互补，堵住「`unsandboxed` 自动批准」的旁路。

**git 的 SSH 策略（bash / script 与 `git_remote` 一致）**：

| 情况 | 判决 |
|---|---|
| github.com 的 SSH 传输：`git@github.com:owner/repo`、`ssh://git@github.com[:port]/owner/repo`、`git+ssh://` / `ssh+git://`（显式 URL，或配置化 remote 名解析出的 URL） | 放行（push / pull / fetch / clone / ls-remote 等远程子命令；`git_remote` 保留 SSH 传输） |
| HTTPS / HTTP / `file://` / 本地路径的 remote（显式参数或配置解析结果） | 放行（`git_remote` 仍对子进程禁用 SSH / ext 协议） |
| 非 github 主机的 SSH 远端（含 `github.com.evil.example` 之类仿冒）、`ext::`、`-c` / `--config` / `--config-env` 覆盖、`--recurse-submodules`、`--upload-pack` / `--receive-pack` / `--exec` / `-u` 命令挂钩、`fetch --all` / `pull --all` / `--multiple` | `SSH_FENCE` |
| 配置化 remote 名（`git push origin`、`git fetch` 的默认远端）：网关（`ssh/git-remote-config.ts`）读命令 cwd 仓库的本地 git 配置解析 URL——全部是 GitHub SSH / HTTPS / 本地路径才放行；解析不出（不在 git 仓库、remote 不存在）、配置含 `core.sshCommand` / `url.*.insteadOf` / `pushInsteadOf` / `include`、命令里有 `cd` 或 `git -C` / `--git-dir` / `--work-tree`（仓库可能不是 cwd 这个）、或没有 resolver 时 | `SSH_FENCE`（fail-closed） |
| 命令无法解析（含 `#` / 变量展开 / glob / 赋值前缀等走 token 扫描的路径） | 保守：不启用 GitHub 放行与 remote 解析，维持原来的拒绝规则 |
| `ssh` / `scp` / `sftp` / `ssh-copy-id` / `ssh-keyscan` / 带远端目标或 `-e ssh` 的 `rsync` | 始终 `SSH_FENCE`（不属于 git 通道） |

remote 解析只读文件（`readFileSync`，不跑 shell / git 子进程），`push` 方向优先用 `remote.<name>.pushurl`（缺省回落 `url`）；`branch.<name>.pushRemote` / `remote.pushDefault` / `branch.<name>.remote` 决定不写远端名时的默认远端。审批层的 `blacklistSshFenceVerdict`（`approvals.ts`）用同一套策略与同一个 resolver（取 payload 的 `cwd`），避免 `bypass` 与 `auto` / `manual` 档判决不一致。

### 10.3 为什么不能只靠 `NETWORK_PROGRAMS`

`NETWORK_PROGRAMS` 的语义是「无法放进沙箱静态检查」，命中后走 `unsandboxed` 审批；`bypass`（黑名单模式）下 `unsandboxed` 会自动批准，因此直连 `ssh` 必须在判决之前硬拒绝（作为黑名单直接拒绝），不能把它当作「自动拒绝」。

### 10.4 残余风险（必须写进产品文案）

- 沙箱外任意代码（`python -c`、`node -e`、编译出的二进制）可以自行打开 socket；围栏不拦。
- `docker` / `podman` / `kubectl` / 云 CLI / `gh` 等可以触达远端；围栏不拦。
- ACP 外部智能体自带 shell 不受宿主围栏控制；P0/P1 不向其注入 SSH 工具，但也不能宣称其无法访问远端。
- git 的 GitHub SSH 放行只解析**本地仓库配置**：用户全局 / 系统 git 配置（`~/.gitconfig` / `/etc/gitconfig`）里的 `url.*.insteadOf` / `core.sshCommand` 不在解析范围内（用户自己的配置，模型不能经围栏内路径改写；被用户自己改写成其它主机属于本机已失陷）。`git` 命令经脚本文件（`bash x.sh` 里再调 git）、或经 `eval` / 解释器内联代码构造的不在围栏内。
- 如果产品需要「Bot 绝对无法绕过 broker」的硬边界，必须另立 per-Bot egress / 沙箱外执行策略；本设计不把围栏包装成完整网络隔离。

## 11. 审计与脱敏

### 11.1 审计事件

| action | 关键字段 |
|---|---|
| `ssh_host_created` / `ssh_host_updated` / `ssh_host_deleted` | hostId、instanceId、label、host、port、username、authMethod（无密钥） |
| `ssh_host_trusted` / `ssh_host_key_replaced` | hostId、hostPortKey、keyType、fingerprintSha256、source |
| `ssh_bot_bindings_changed` | botId、added / removed hostIds |
| `ssh_connect` / `ssh_disconnect` / `ssh_connect_failed` | botId、hostId、status、errorCode、durationMs |
| `ssh_exec` | botId、hostId、conversationId、runId、command（redacted）、commandSha256、chainHostIds、exitCode、signal、durationMs、outputBytes、truncated、approvedBy（user/grant）、approvalId / grantId、tainted |
| `ssh_grant_created` / `ssh_grant_used` / `ssh_grant_revoked` | grantId、botId、hostId、verb、actionSha256、actionPreview、expiresAt |
| `ssh_fence_denied` | botId、conversationId、program、reason |
| `ssh_host_key_mismatch` | hostId、hostPortKey、expected / presented keyType + 指纹（不含 key 内容） |

### 11.2 脱敏规则

- `command` / `reason` 在进审批 payload、审计、日志前先做 secret 扫描；命中 `SecretsService` 已知值或私钥头 → `SSH_SECRET_IN_COMMAND` 拒绝，不执行。
- 审计里的命令保留原文（用户需要复核），但先 `secrets.redact`；长度截断 16 KiB。
- 输出经 `secrets.redact` 后再进 run 记录 / 模型；远端秘密不在本地 redact 的覆盖范围，文档不承诺。
- 日志只记录 id / 状态 / 错误码；不记录 `privateKey`、`passphrase`、`password`、client config、认证 payload。
- `approvals.payload_json` 不存密钥；命令若含本地已知 secret 已在建卡前拒绝。
- 错误对象序列化前走同一 redact；避免 `ssh2` error 携带 config。

## 12. 沙箱、网络与隔离

- 本机 srt / WSL 沙箱不是远程主机的 jail；远程命令的破坏半径 = 该 SSH 用户在目标机上的权限。
- 产品文案写清：勾选主机 ≈ 授予该 Bot「以该用户在远程机上执行命令」的能力。
- 本地隔离继续保护：应用数据目录、`~/.ssh`（对围栏 Bot 硬拒绝）、钥匙串、其它 Bot 的密钥。
- 多 Bot 绑定同一主机：共享库存与 known_hosts，**会话按 botId 分开**；A 的 channel 不得复用为 B 的执行上下文；授权独立撤销。
- Bot 网络策略：
  - `none`：`ssh_exec` 拒绝 `SSH_NETWORK_DISABLED`，不绕过用户的断网选择。
  - `allowlist` / `open`：主机绑定本身就是逐主机授权，不再做域名白名单二次匹配。
- 污点期：见 §9.4；远程 exec 是外发通道，强制逐次卡。
- 外部智能体：P0/P1 不注入 SSH 工具；其自带 shell 的远端访问不在围栏承诺内。

## 13. 部署、兼容与迁移

- **桌面 P0**：macOS / Windows / Linux；Linux 需要 Secret Service；`ssh2` 随 Electron 主进程打包。Windows 上 `ssh2` 的可选 native 依赖（如 `cpu-features`）需要 asar / 打包验证；失败时回退纯 JS 路径。
- **team P0 禁用**：`apps/team-server` 的 core 装配不启动 SSH 服务；RPC 返回 `SSH_UNSUPPORTED_HOST`；扩展中心不显示插件入口。P2 再补主体 / 管理权限 / keystore 评审。
- **旧客户端**：`ssh_exec` / `ssh_sftp` 是新审批 kind；`ssh.host_status` 是新事件；`ssh-host` 是新 instance kind。P0 桌面随应用升级；不承诺旧版桌面或移动端能决定 `ssh_exec` 卡。未知事件按现有事件分发忽略；未知审批 kind 不崩溃。
- **插件版本门槛**：`engines.kepcup` 指向首个包含 `ssh-host` 的版本；市场索引按版本过滤；老应用拒绝清单是预期行为。
- **settings-catalog**：零新增。主机 / 绑定 / grant 是插件资源，挂扩展中心与 Bot 详情；若未来加全局开关，再登记目录条目、适配器与设置卡。
- **i18n**：主机表单、测试 / 指纹 / 错误、审批卡、授权列表、围栏提示全部 zh / en 双语。
- **数据迁移**：见 §4.7；PG 生成物在私有仓单独提交；team schema 不进公开仓。

## 14. 宿主改动清单

> 以模块为单位；实施时以实际文件为准。所有新增工具 / RPC / 事件 / kind 都要有 shared 类型与测试。

| 模块 | 变更 |
|---|---|
| `packages/shared/src/domain/plugin-manifest.ts` | `PLUGIN_INSTANCE_KINDS` 增 `'ssh-host'`；`PluginField` 增 `options` / `maxLength` / `multiline`；`pluginFieldSummaryOf` 透传 |
| `packages/shared/src/domain/plugins.ts` | `PluginSummary.instanceCounts` 增 `ssh` |
| `packages/shared/src/domain/types.ts` | `approvalKindSchema` 增 `ssh_exec` / `ssh_sftp`；`sshExecApprovalPayloadSchema`；SSH 相关展示类型 |
| `packages/shared/src/rpc/methods.ts` | `ssh.hosts.list` / `test` / `trustKey` / `replaceKey` / `setJumps` / `listKeys`；`ssh.botHosts.list` / `set`；`ssh.grants.list` / `revoke` |
| `packages/shared/src/rpc/events.ts` | `ssh.host_status` payload |
| `packages/shared/src/constants.ts` | `SSH_*` 常量（超时、输出、命令长度、grant TTL、跳板深度） |
| `packages/shared/src/ids.ts` | `ssh_` / `sshg_` id 前缀 |
| `packages/core/schema/model.ts` | 5 张新表；`approvals.kind` / `plugin_instances.kind` CHECK 重建 |
| `migrations-src/core/main/0091_ssh_ops.ts` | 不可变 spec；`versions.sqlite=91`；PG 版本按私有 adapter；`requiresForeignKeysOff` |
| `packages/core/migrations/main/0091_ssh_ops.sql` | `pnpm schema:generate` 生成，不手改 |
| `packages/core/src/plugins/kinds.ts` | `sshHostKind` 适配器 / 内置字段 |
| `packages/core/src/plugins/projectors/index.ts` | `ProjectedKind` + `NoopProjector` |
| `packages/core/src/plugins/permissions.ts` | `ConsentItems.sshHosts` |
| `packages/core/src/plugins/instances.ts` | `countsOf` 增 `ssh`；字段校验 `options` / `maxLength` |
| `packages/core/src/plugins/materializers/ssh.ts`（新） | 创建 / 更新 / 软删 host、条件必填、身份变更清理、会话 / grant 撤销 |
| `packages/core/src/domain/ssh-hosts.ts`（新） | host CRUD、jumps、bindings、列表投影 |
| `packages/core/src/ssh/`（新） | `broker.ts`、`known-hosts.ts`、`grants.ts`、`fence.ts`、`store.ts`、`types.ts` |
| `packages/core/src/permissions/approvals.ts` | NEVER_AUTO 增 `ssh_exec` / `ssh_sftp`；`ssh_exec` 去重排除；describe / renderContextLine / summary 分支 |
| `packages/core/src/permissions/command-guard.ts` / `confined-command.ts` | 围栏直连程序 / `~/.ssh` 命令文本检查 |
| `packages/core/src/gateway/index.ts` | `~/.ssh` 对围栏 Bot 硬拒绝；`sshExec` 网关方法；路径 / 网络策略 |
| `packages/core/src/tools/ssh-tools.ts`（新） + `tools/index.ts` | `ssh_hosts` / `ssh_exec`；任务专用；注册条件；输出脱敏 |
| `packages/core/src/agent/context/system-prompt.ts` | `<ssh_hosts>` 段 |
| `packages/core/src/dispatch/orchestrator.ts` | 工具可用性 / 上下文输入 |
| `packages/core/src/dispatch/tasks.ts` | 任务中断原因 `ssh_revoked`（绑定 / grant / 主机 / 插件 / Bot 变更共用；有 hostId 时只中断用过该主机的任务，缺省时中断该 Bot 全部进行中任务） |
| `packages/core/src/dispatch/handover.ts` / `handover-tools.ts` | 主机绑定移交项；grant 不随行 |
| `packages/core/src/domain/bots.ts` / lifecycle | Bot 软删清理绑定 / grant / 会话 |
| `packages/core/src/start.ts` | 装配 broker / known hosts / grants / fence / RPC / 事件 / 桌面门禁 |
| `apps/desktop/.../extension-center/ExtensionSshHosts.svelte`（新） | 主机列表 / 表单 / 测试 / 指纹 / 跳板 / 授权 |
| `apps/desktop/.../extension-center/ExtensionInstalled.svelte` / `tabs.ts` | SSH 筛选与「管理」 |
| `apps/desktop/.../bot-panel/BotPluginsSection.svelte` | 插件卡主机勾选 |
| `apps/desktop/.../approvals/ApprovalCard.svelte` | `ssh_exec` / `ssh_sftp` 卡 |
| `apps/desktop/.../i18n` | 全部文案 |
| `plugins/ssh-ops/` | `plugin.json`、icon、README、测试 |
| `docs/design/13` / `10` / `51` / `61` / `README.md` | 交叉引用、`NEVER_AUTO_DECIDED` 名单同步；README 的 D152 / 65 行已登记，实施后更新状态 |
| 测试 | shared 契约、schema parity、插件实例、broker（真实 / 假 SSH server）、审批 / grant / 围栏、迁移、桌面组件 |

## 15. 实施阶段

### P0（可交付的最小闭环）

1. shared 契约 + schema / 迁移（5 表 + 2 个 CHECK 重建）。
2. `ssh-host` instance kind + materializer + 扩展中心主机管理（创建 / 编辑 / 删除 / 测试 / 指纹）。
3. `SshBroker`：私钥 / 密码、单跳、keepalive、状态事件、输出 / 超时 / 取消限制。
4. Host key 设置页信任流程（探测 / pin / 替换 / 多 key / 主机身份变更）。
5. `ssh_hosts` / `ssh_exec` + `ssh_exec` ∈ `NEVER_AUTO_DECIDED` + 命令级 grants。
6. 远程执行围栏（`~/.ssh` 硬拒绝 + 直连 SSH 硬拒绝）。
7. Bot 绑定 / 撤销 / 会话断开 / 任务中断 / 审计 / 移交。
8. 桌面 UI、i18n、验收测试。

### P1

- ProxyJump 多跳（`ssh_host_jumps` + 环检测 + 逐跳 host key）。
- SFTP：`ssh_sftp_list/read/write`。`ssh_sftp_list` 只读、不设审批（仍审计）；`ssh_sftp_read` / `ssh_sftp_write` 走 `ssh_sftp` 审批与 verb `sftp_read` / `sftp_write` 的命令级 grant。下载到 run workspace、上传仅 workspace 文件、大小 / 覆盖 / 路径限制。
- 输出流式进活动行；连接测试 / 指纹管理页完善。
- 主机导入：只读解析用户选择的 `ssh_config` 片段（host / port / user / IdentityFile 提示；不导入 key、`ProxyCommand`、`StrictHostKeyChecking no`、`UserKnownHostsFile`）。
- 更细的例行门 / 只读命令策略包（仍不把启发式当安全边界）。

### P2

- Agent 认证（审计 / 平台差异方案单独立项）、证书 / PKCS11 / FIDO。
- team 部署（主体 / 管理权限 / keystore）。
- 持久待决命令（任务结算后审批执行）。
- 外部智能体 SSH 能力包。
- Windows 远程目标、交互式 TTY、端口转发、Ansible 控制节点。

## 16. 验收与测试

### 16.1 安全验收（必须全绿）

1. `auto` / `manual` 下仅静态可证明的纯只读命令可走 §9.1.1 自动放行（不建 approval 行、不创建 grant）；写 / 删除 / 变更 / 歧义命令与 `ssh_sftp` 在 `auto` 下永不自动批准，30 分钟 TTL 后任务失败，不自动重放。**完全控制（`bypass`）档**为黑名单模式：写 / 变更 / 歧义命令与 `ssh_sftp` 经内置判定自动批准（`decision.via = 'bypass'`，不弹卡、不建 grant，审计 `approvedBy: 'bypass'`）；硬命令守卫仍拦截灾难性 / 关键应用数据破坏（不出卡，抛 `CATASTROPHIC_COMMAND` / `COMMAND_GUARD_BLOCKED`）；污点期与 `requireHuman` 仍逐次卡。
2. `bash` 直连 `ssh` / `scp` / `sftp` / 远端 `rsync` → `SSH_FENCE`，`bypass` 下作为黑名单直接拒绝。
3. 围栏 Bot 的文件工具读 / 写 `~/.ssh` → `SSH_FENCE`，不进审批卡、不可授权。
4. 未 pin 主机执行 → `SSH_HOST_UNVERIFIED`；host key 不匹配 → `SSH_HOST_KEY_MISMATCH`；两者都在认证前终止。
5. 私钥 / 密码 / passphrase 不出现在工具参数、工具输出、审批 payload、审计、日志、插件 storage；`plugins.instances.list` 只返回「已设置」。
6. 命令 / reason 含本地已知 secret 或私钥头 → `SSH_SECRET_IN_COMMAND`，不建卡、不执行、不落明文。
7. grant 只对完全相同的命令生效；换命令必须重新审批；root / `sudo` / 破坏性命令不产生 grant。
8. 撤销绑定 / 停用插件 / 删除主机 / 撤销 grant / 编辑主机身份字段 → 会话断开、待决审批取消、在途任务中断（`ssh_*_revoked`）。
9. 多 Bot 同主机：会话隔离；A 的 grant / channel 不影响 B。
10. 污点期 grant 失效，强制逐次卡。
11. `ssh_exec` 不参与 D78 去重；相同命令仍会重新判断。
12. 只读分级 fail closed：只读组合（含管道 / `2>/dev/null` / 只读命令替换）在所有权限档（含 `manual`）免卡；变量展开、重定向写文件、管道写入、后台 / 子 shell、提权、未知命令与无法解析的命令仍出卡；污点期只读命令仍出卡；权限档缺省 / 读取失败按 `manual` 记入审计（只读仍放行，写命令照常出卡）。

### 16.2 功能验收

- 主机 CRUD、条件必填、auth method 切换、secret 保留 / 清除。
- 测试连接：未知指纹 / 匹配 / 认证失败 / 指纹替换 / 多 key type。
- 主机身份变更清空 pin、撤销 grant、断会话。
- 跳板（P1）：顺序、环检测、被引用主机删除拦截、逐跳指纹、失败标明跳点。
- 输出超限、超时、取消、远端进程可能继续的行为提示。
- SFTP（P1）：下载 / 上传 / 覆盖 / 大小 / 路径逃逸 / 权限。
- 插件卸载 / 重装：主机软删、secrets 清理、不复活。
- Bot 移交：绑定可选、grant 不随行、两边会话断开。
- 桌面 UI：扩展中心 / Bot 详情 / 审批卡 / 状态徽标 / i18n。

### 16.3 迁移与打包

- `pnpm schema:typecheck`、`schema:generate:check`、`schema:parity`（SQLite；私有 PG 用 `--require-pg`）。
- `approvals` / `plugin_instances` 重建后旧行保留、旧 kind 可读、新 kind 可写。
- 插件实例 CRUD 的敏感字段走 secrets、删除清理。
- Electron / Windows / macOS 打包 `ssh2` 可用；无 native 依赖时纯 JS 回退。
- 定向测试优先；阶段收口 / 最终交付前跑一次全量 `pnpm test`。

## 17. 风险与后续

| 风险 | 对策 |
|---|---|
| 密钥泄漏进模型 / 日志 | 工具无密钥参数；broker 短时取用；secret 扫描；`redact`；日志 / 错误对象审计 |
| 静默远程执行 | 写操作 / 变更 / 歧义命令 `ssh_exec` ∈ NEVER_AUTO（`auto` 档仍等用户）；仅静态可证明的纯只读命令在所有权限档（含 `manual`）按 §9.1.1 fail-closed 放行；完全控制（bypass）档为黑名单模式：不在黑名单的 `ssh_exec` / `ssh_sftp` 免卡自动放行，命中硬命令守卫 / SSH 围栏的直接拒绝（2026-12-31）；直连 SSH / `~/.ssh` 围栏；不把 MCP / unsandboxed 当自动通道 |
| 沙箱外任意代码绕过 | 明确残余风险；需要硬边界时另立 per-Bot egress / 沙箱外执行策略 |
| Host key 中间人 | 设置页显式 pin；未 pin 不认证；不匹配拒绝；无关闭开关 |
| grant 过宽 | 命令级 hash；root / sudo / 破坏性永不 grant；7 天过期；逐次复检 |
| 主机身份被改后旧信任 / 授权 | 地址 / 端口变化清 known_hosts 与 `verified_at`；用户 / auth 变化清 `verified_at`；两种都撤 grant、断会话 |
| 跳板配置环 / 误连 | 独立表 + DFS 环检测 + 深度上限；被引用跳板删除拦截 |
| 多 Bot 共用连接串权 | 会话键含 botId；每次执行复检绑定；独立撤销 |
| 插件 kind 固定契约遗漏 | §5.2 全量清单 + coverage 测试 |
| 老客户端 / team | 版本门槛；P0 桌面 only；P2 主体模型前禁用 |
| 远端输出提示注入 | `<untrusted>`；审批卡；系统提示；不把远端内容当指令 |
| 与 D96 概念混淆 | 文档入口互链；设置文案「远程遥控」vs「SSH 运维」分开 |
