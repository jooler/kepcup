# 65 SSH 运维（官方插件 + 宿主连接代理）

> 状态：**提案 / 待审查（2026-12-07）** · 决策：**D152** · 上游：[51 插件系统](51-plugin-system.md)（D104/D105）、[61 插件运行时平台](61-plugin-runtime-platform.md)（D125 Host API v1）、[13 访问授权](13-permissions.md)（无人值守 / `NEVER_AUTO_DECIDED` / `git_remote_grants`）、[10 沙箱](10-sandbox.md)（`git_remote` 凭据外置、`~/.ssh` 敏感路径、`NETWORK_PROGRAMS`）、[11 存储](11-storage.md)（`SecretsService` / 钥匙串）、[23 MCP 与子代理](23-mcp-and-subagent.md)（`mcp_server_ids` / `mcp.server_status`）、[35 邮件通道](35-mail-channel.md)（`mail_accounts` + `mail_account_bots` + `mail_send`）、[54 IM 通道](54-im-channel.md)（按 Bot 绑定）。**本文是审查用提案，不是 as-built。**
>
> **与 [46 远程遥控](46-remote-control.md)（D96）的分界**：46 是「手机当桌面应用的遥控器」——执行与密钥仍在本机桌面；本设计是「本地 Bot 经 SSH 运维用户已有的目标主机」——连接由宿主在本机打开，命令在**远程机**上执行。二者不可互换，也不互相替代。

## 决策（D152）

1. **官方第一方插件 + 宿主侧 SSH 连接代理（broker）**。插件 id：`io.kepcup/ssh-ops`（与 `io.kepcup/mcp-aliyun-ops` 等同命名空间惯例）。UI / 主机库存 / 实例字段声明在插件；**建连、会话保活、凭据取用、工具执行、审批与审计一律在 core**。不采用「第三方插件自己握密钥、自己 `child_process`/`ssh` 建连」；不采用「给 Bot 配一台持久电脑 / 云桌面 / Docker exec / Firecracker」作为主路径。
2. **Host API v1 边界不变（D125 决策 5）**：不向插件开放文件系统、子进程、环境变量。SSH 客户端能力是**内核新增域**（对标 `git_remote` / 邮件 IMAP·SMTP），不是「给插件放宽 Host API」。
3. **多主机库存 + 按 Bot 勾选授权**：用户在插件管理页添加多台主机；在 Bot 启用该插件后，于 Bot 插件设置里**勾选主机条目**，勾中后该 Bot 才能对该主机调用工具。绑定用独立表 `ssh_host_bots`（对标 `mail_account_bots`），**不用**把多台主机塞进一个共享 MCP 进程再靠提示词自律隔离。
4. **凭据只进 `SecretsService`**：字段级 AES-256-GCM（`main.db`）+ 主密钥经 `@napi-rs/keyring` / Linux Secret Service（[11](11-storage.md)）。UI 只显示「已设置」，永不回显私钥 / 密码。Bot、模型上下文、沙箱、插件子进程、日志、审批卡明文均不得出现密钥材料。
5. **工具面走工具网关内置工具（`git_remote` 范式）**，优先于松散监管的 MCPB。Bot 只传 `host_id` + 命令（及可选超时等非秘密参数）；**私钥不进工具 schema**。
6. **远程执行默认视为写入 / 破坏性**：新增审批 kind `ssh_exec`，并加入 `NEVER_AUTO_DECIDED`（与 `mail_send` / `computer_control` / `worktree_apply` 同类）——无人值守下默认只建卡、等用户回来。对已信任主机上的例行操作，提供 `ssh_host_grants` 持续授权（对标 `git_remote_grants`：Bot + host + verb），由用户在审批卡上显式勾选后落库；**无约束 root / 舰队级静默自动放行不在范围**。
7. **known_hosts 必须校验**：默认 TOFU（首次信任并钉死到本机库），指纹变更必须用户确认；禁止「关闭 host-key 校验」作为默认或隐藏开关（明确拒绝 nanoinfra 式 verification-off）。
8. **跨平台客户端在 core Node**：broker 使用可移植的 SSH 实现（首选 `ssh2` 一类纯 JS/原生绑定，随应用发版），**不依赖** Bot 沙箱里的 `ssh`/`scp`/`sftp`，不依赖 WSL 里的 OpenSSH，不要求用户本机预装 `ssh`。Windows / macOS / Linux 同一套会话语义。

## 1. 目标与非目标

### 1.1 目标

- 用户在应用内维护**多台**已有 SSH 主机（含跳板 / ProxyJump 链），完成授权信息录入。
- 将主机**指定给某个 Bot**（插件启用 + 主机勾选）后，该 Bot 可在任务中对已授权主机执行远程 shell（P0）与后续传文件（P1+）。
- **应用负责连上并保活**；Bot 在连接成功后只负责发命令 / 收输出，不发起 TCP/SSH，不碰密钥。
- 密钥、known_hosts、会话状态、审批、审计均有明确落点，可撤销、可中断在途任务。

### 1.2 非目标

- 给 Bot 配「持久电脑 / 云桌面 / 容器宿主机 / Firecracker microVM」类产品路径（调研中的 OpenMausBot / Rakazo / RokBot 等）。
- 以沙箱内 `ssh` / `scp` / `sftp` 作为**受支持**的客户端（它们已在 `permissions/confined-command.ts` 的 `NETWORK_PROGRAMS`；`~/.ssh` 已在 `sandbox/sensitive-paths.ts` 禁止读取——保持并加固，见 §7 / §11）。
- 把私钥、密码、agent socket 路径或明文口令放进模型上下文、工具参数、MCP env、插件 `storage`、run 记录或审批卡正文。
- 让社区 / 第三方执行型插件通过 Host API 获得通用 `child_process` 或原始 socket 来「自己做 SSH」。
- 替换或扩展 D96 远程遥控（手机遥控桌面）。
- P0 即支持：交互式 TTY 全屏（vim 等）、SSH 端口转发当通用 VPN、Ansible 控制节点内嵌、对 root 无审批舰队编排。

## 2. 整体架构

```text
┌─ UI（renderer）──────────────────────────────────────────────┐
│ 扩展中心 · io.kepcup/ssh-ops 插件卡「管理」                     │
│   主机列表 / 添加·编辑·删除 / 测试连接 / 指纹确认               │
│ Bot 详情 · 插件设置：勾选本 Bot 可用的主机条目                  │
│ 对话：ssh_exec 审批卡 · 会话状态徽标 · 审计入口                 │
└──────────────────────────────┬───────────────────────────────┘
                               │ app RPC
┌─ 插件（形态 A，数据型）───────┴───────────────────────────────┐
│ io.kepcup/ssh-ops：instances: ['ssh-host']                    │
│ 清单声明 instanceFields；不携带建连代码、不拿 Host API 子进程   │
└──────────────────────────────┬───────────────────────────────┘
                               │ materializer / 领域写入
┌─ 宿主内核（永不插件化）──────────────────────────────────────┐
│ SshHostsService     主机库存 + ssh_host_bots 绑定              │
│ SecretsService      私钥/密码字段                              │
│ SshKnownHosts       指纹钉死 / 变更确认                        │
│ SshBroker           建连 · ControlMaster 语义保活 · 重连        │
│ Tool gateway        ssh_hosts / ssh_exec（+ 后期 SFTP）        │
│ Approvals           kind=ssh_exec ∈ NEVER_AUTO_DECIDED         │
│ SshHostGrants       可选持续授权（Bot+host+verb）              │
│ Audit + redact      输出脱敏、密钥永不落盘明文                  │
└──────────────────────────────────────────────────────────────┘
           │ SSH (ssh2 等，core 进程内)
           ▼
     用户的目标主机 / 跳板机
```

职责切分：

| 层 | 做什么 | 不做什么 |
|---|---|---|
| 插件 UI / 清单 | 主机表单、字段 schema、扩展中心入口、Bot 勾选投影 | 读私钥明文、建 TCP、跑 ssh |
| `SshHostsService` | CRUD、绑定、删除级联、撤销中断 | 持有明文密钥缓存出进程 |
| `SshBroker` | 仅在需要时 `SecretsService.getValue`，连上后立刻结束密钥局部变量生命周期；会话按 (botId, hostId) 隔离 | 把 socket 交给插件或沙箱 |
| 工具网关 | 校验绑定 → 审批 / grant → broker.exec → redact → 截断回模型 | 接受私钥参数 |
| 沙箱 | 继续拒绝 `~/.ssh` 与网络族 `ssh`/`scp`/`sftp` 作为运维通道 | 充当 SSH 客户端 |

## 3. 数据模型

### 3.1 主机条目 `ssh_hosts`

| 列 | 说明 |
|---|---|
| `id` | 稳定 id（如 `ssh_…`） |
| `instance_id` | 可选 FK → `plugin_instances`（插件卸载级联，对标 `mail_accounts.instance_id`） |
| `label` | 展示名（「生产跳板」「家里 NAS」） |
| `host` | 主机名或 IP |
| `port` | 默认 22 |
| `username` | 远程用户 |
| `auth_method` | 见 §3.2 |
| `proxy_jump` | JSON 数组：有序跳板 `host_id[]`（只引用本库存其它条目；禁止环） |
| `default_shell` | 可选；空 = 远程默认 |
| `tags` / `notes` | 可选标签与备注（非密） |
| `host_key_policy` | `tofu`（默认）\| `pin`（用户已确认指纹） |
| `created_at` / `updated_at` | |

非密连接参数进 `plugin_instances.config_json` 与/或 `ssh_hosts`；**密钥材料只进 secrets**。

### 3.2 认证方式（v1）

| 方法 | v1 | 说明 |
|---|---|---|
| `private_key` | **支持** | PEM/OpenSSH 私钥；可选 passphrase（另一 secret 字段） |
| `password` | **支持** | 密码 secret；审批与审计按高风险标注 |
| `agent` | **不做 v1** | 依赖本机 `SSH_AUTH_SOCK` / Pageant，边界难审计；记入开放问题，默认关闭 |
| 证书 / PKCS11 / FIDO | 非目标 | 后续单独立项 |

### 3.3 按 Bot 授权 `ssh_host_bots`

```sql
CREATE TABLE ssh_host_bots (
  host_id   TEXT NOT NULL REFERENCES ssh_hosts(id) ON DELETE CASCADE,
  bot_id    TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (host_id, bot_id)
);
```

- Bot 启用插件 `io.kepcup/ssh-ops`（`profile.runtime.plugin_ids`）**且**存在绑定行，工具面才暴露对应主机。
- 取消勾选 / 停用插件 / 删除主机 → 立即断开该 Bot 相关会话，并中断依赖该授权的在途任务（对标 [13](13-permissions.md) 对 `mcp_server_ids` 收紧时的中断语义）。

**不**把主机 id 塞进 `mcp_server_ids`，也**不**默认复用「一个多主机 MCP + Bot 勾选 server」——见 §8。

可选投影：Bot 运行时只读缓存 `ssh_host_ids`（由绑定表派生，非第二真相）。

### 3.4 Secret 键名

沿用 `packages/core/src/plugins/instances.ts` 的编码与模式：

- 作用域：`pluginSecretScope('io.kepcup/ssh-ops')` → `plugin:io_dkepcup_sssh-ops`
- 主机字段（若主机 = 插件实例）：`plugin:{scope}:instance:{instanceId}:{fieldKey}`
  - 例：`…:private_key`、`…:passphrase`、`…:password`
- 若实现期主机行与实例 1:1，禁止再发明第二套前缀；若必须 host 级键，文档与迁移写死为 `plugin:{scope}:host:{hostId}:{fieldKey}`，并保证 `SECRET_NAME_PATTERN`（≤128）与删除前缀清理。

UI：`PluginInstanceSummary` 既有「敏感字段已存储 → 显示「已设置」」投影；SSH 表单复用，不新开回显通道。

### 3.5 known_hosts 存储

表 `ssh_known_hosts`（或等价）：

| 列 | 说明 |
|---|---|
| `host_id` | FK |
| `host_port_key` | 规范化 `host:port`（跳板链上每一跳各自一行） |
| `key_type` | `ssh-ed25519` / `ssh-rsa` / … |
| `fingerprint_sha256` | 展示与比较用 |
| `public_key` | 钉死校验用 |
| `source` | `tofu` / `user_pin` / `user_replaced` |
| `updated_at` | |

不读取、不写入用户家目录 `~/.ssh/known_hosts`（沙箱已禁；应用也不把运维状态混进用户 OpenSSH 配置）。

### 3.6 持续授权 `ssh_host_grants`

对标 `packages/core/src/permissions/git-remote-grants.ts`：

| 列 | 说明 |
|---|---|
| `bot_id` | |
| `host_id` | |
| `verb` | v1：`exec`（后期 `sftp_read` / `sftp_write`） |
| `conversation_id` | null = 对该 Bot 总是允许；非 null = 本对话内 |
| `approval_id` | 来源卡 |
| `created_at` / `revoked_at` | 撤销写 `revoked_at`，行保留审计 |

**可授权条件（fail closed）**：仅当命令通过「例行」门（见 §9）——例如非 root 用户、非明文高危模式、长度/元字符策略通过。`sudo`、改关键路径、管道外连等**不**落 grant，始终逐次确认。无人值守自动批准（若未来某路径放开）**不**落持续授权（与 git_remote 现状一致，[10 §git](10-sandbox.md)）。

## 4. 密钥与 known_hosts

1. **录入**：私钥 / 密码经设置表单 → `SecretsService.setValue`；进程内 `redact` 缓存纳入已知值（[11](11-storage.md)、`SecretsService.redact`）。
2. **使用**：仅 `SshBroker` 在 `connect` 路径短时 `getValue`；连接建立或失败后不把明文写入日志、磁盘缓存、插件 `storage`、事件 payload。
3. **TOFU**：某 `host:port` 首次见到公钥 → 弹确认卡（展示指纹与 key type）→ 用户确认后钉死为 `user_pin`（或明确「信任并记住」= TOFU 转 pin）。
4. **变更**：指纹与库中不一致 → **拒绝连接**，弹「主机密钥已变更」卡（警告中间人），用户显式「替换并信任」才更新；无「自动接受变更」。
5. **禁止**：设置项或隐藏 flag 关闭校验；把 `StrictHostKeyChecking=no` 写进任何由应用拼出的 ssh 配置作为默认。

## 5. 连接 / 会话生命周期

| 阶段 | 行为 |
|---|---|
| 懒连 | 首次 `ssh_exec`（或「测试连接」）时建连；同一 `(botId, hostId)` 共用会话 |
| 鉴权 | 再次确认 `ssh_host_bots` 仍有效 + 插件仍启用 + 主机未删 |
| 保活 | 应用层 keepalive（ssh2 `keepaliveInterval`）+ 空闲超时（默认建议 15–30 min，可配置上限） |
| 执行 | 每条 `exec` 开 channel（非必须交互 shell）；超时由工具参数与宿主上限钳制 |
| 重连 | 断线后下次调用重连；**重连前复检绑定**；绑定已撤 → 失败并中断任务 |
| 撤销 | 取消勾选 / 删主机 / 撤 grant / 停插件 → `SshBroker.disconnect(botId, hostId\|*)`，在途 channel 取消 |
| 状态 | 事件 `ssh.host_status`（对标 `mcp.server_status`）：`disconnected` / `connecting` / `ready` / `needs_host_key` / `auth_failed` / `forbidden` / `error`；UI 插件卡与 Bot 详情可读 |

跳板：按 `proxy_jump` 顺序建链；每一跳独立 known_hosts；任一跳失败则整链失败并标明跳点。

## 6. Bot 工具接口

### 6.1 P0 工具

| 工具 | 参数 | 说明 |
|---|---|---|
| `ssh_hosts` | （无 / 可选 filter） | 列出**本 Bot 已绑定**主机：id、label、host、user、状态；无密钥 |
| `ssh_exec` | `host_id`, `command`, `reason`, 可选 `timeout_ms`, `cwd` | 远程非交互执行；`reason` 进审批卡 |

返回：经 `SecretsService.redact` + 输出预算截断，包在 `<untrusted>…</untrusted>`（与 `git_remote` 工具输出一致，`packages/core/src/tools/index.ts`）。

### 6.2 Schema 硬约束

- 参数集**禁止**出现：`private_key`、`password`、`passphrase`、`pem`、`identity_file`、`agent`、原始 `host+user+key` 旁路。
- 只接受库存 `host_id`；拒绝临时主机字符串（防模型把密钥当 host 用、防绕过库存审批）。
- 系统提示：说明「用 `ssh_exec`，不要在沙箱里调用 ssh/scp/sftp；不要向用户索要私钥粘贴进对话」。

### 6.3 禁用沙箱 SSH 客户端作为产品通道

- 保持 `NETWORK_PROGRAMS` 含 `ssh` / `scp` / `sftp`（`permissions/confined-command.ts`）。
- 保持 `~/.ssh` ∈ `sandbox/sensitive-paths.ts`；`command-guard.ts` 对 `.ssh` 底线不变。
- 文档与提示词明确：运维远程机 = `ssh_exec`；沙箱里的 ssh 即使在「完全控制」下仍受网络/敏感路径策略约束，**不是**受支持的运维路径。
- 后续可评估：对已启用 ssh-ops 的 Bot，将沙箱 `ssh`/`scp`/`sftp` 升为硬拒绝并提示改用工具（实现期权衡兼容性）。

## 7. 与 `mcp_server_ids` 的对齐（及为何不走多主机 MCP）

| 方案 | 结论 |
|---|---|
| **A. 专用绑定表 `ssh_host_bots` + 内置工具（推荐，本设计）** | 与邮件 `mail_account_bots`、git_remote 授权模型一致；core 强制 Bot 隔离；密钥永不进 MCP env |
| B. 每主机一个 MCP server，Bot 用 `mcp_server_ids` 勾选 | UX 类似阿里云运维多账号，但 MCP 进程易触碰 env 注入密钥；Host API/MCPB 难做 TOFU 卡与 `NEVER_AUTO_DECIDED` 细粒度；多主机 = 多进程成本高 |
| C. 单一多主机 MCP，靠工具参数选 host | **拒绝作为默认**：隔离靠模型自觉；一个 server 被勾给 Bot 后难做「只允许主机子集」的服务端强制（除非 MCP 内再实现一遍绑定——重复造 broker） |

若未来有人坚持 MCP 封装：仍须 **core broker 做唯一建连点**，MCP 只做薄工具转发，且 MCP 进程**零密钥**；Bot 隔离仍以 `ssh_host_bots` 为准在 broker 强制。本设计 P0 不走该路径。

阿里云运维（`io.kepcup/mcp-aliyun-ops`）用 MCP 实例是因为厂商协议已是 MCPB；SSH 运维的安全核心是密钥与会话，应留在内核（决策 1、5）。

## 8. 无人值守与审批

### 8.1 现状事实（须尊重）

[13 §无人值守](13-permissions.md)：开启后几乎所有确认类操作自动批准；**例外** `NEVER_AUTO_DECIDED`。设计文档列举：`butler_proposal`、`mail_send`、`bot_handover`、`profile_change`、`worktree_apply`。代码（`packages/core/src/permissions/approvals.ts`）另含 `computer_control`。**MCP 工具审批不在该名单**——无人值守下 `mcp_tool` 今日可被自动批准。

因此：**SSH 若做成普通 MCP 写工具，会在无人值守下被静默自动放行**——与「远程破坏性默认」冲突。这是选择内置 `ssh_exec` + 新 kind 的原因之一。

### 8.2 推荐（本设计采纳）

1. 新增 `ApprovalKind`：`ssh_exec`。
2. 将 `ssh_exec` 加入 `NEVER_AUTO_DECIDED`（修订 [13](13-permissions.md) 与 `approvals.ts`；文档与代码同步列出 `computer_control`）。
3. 默认：每次 `ssh_exec` 建卡，展示 Bot、主机 label、`user@host:port`、跳板链、命令全文、`reason`；用户选：
   - **仅这一次**
   - **本对话内允许对该主机 exec**（落 `ssh_host_grants`，`conversation_id` 非空）——仅当命令通过例行门
   - **对该 Bot 总是允许对该主机 exec**（`conversation_id` null）——仅当命令通过例行门；文案强调风险
4. 未过例行门（root、明显破坏性、过长脚本、sudo 等）：只提供「仅这一次」，不提供持续授权档。
5. 无人值守：不自动点批准；卡留在对话，用户回来再决（行为对齐 `mail_send`）。
6. 撤销：设置 / Bot 详情「SSH 授权」列表可逐条撤销；撤销即断会话（§5）。
7. 污点期（D140-3）：远程 exec 视为外发/高风险通道，**即使有 grant 仍可要求额外确认或禁止**——实现期与 `egress` 策略对齐，默认建议：污点期忽略 standing grant、强制逐次卡。

### 8.3 审批卡文案（草案）

> **远程 SSH 执行**  
> Bot「运维助手」将在主机「生产跳板」（`ops@10.0.0.5:22`，经跳板「堡垒」）执行：  
> `systemctl restart nginx`  
> 原因：用户要求恢复站点。  
> 私钥由本机保管，不会发给模型。  
> [仅这一次] [本对话允许] [对该 Bot 总是允许] [拒绝]

「对本对话 / 总是」按钮在未过例行门时隐藏或禁用并注明原因。

## 9. 审计与脱敏

- 每条 `ssh_exec`：记 botId、hostId、conversationId、runId、命令、exitCode、时长、审批结果 / grant id、是否自动（恒为否，因 NEVER_AUTO）、跳板链 id 列表。
- 输出进 run 记录前 `secrets.redact`；禁止把 `getValue` 结果写入 effect 原文。
- 活动抽屉 / 插件卡：连接成功/失败原因（`auth_failed` 不区分「密码错」细节到模型侧可利用的粒度时，对用户可显示完整、对模型返回稳定错误码）。
- 导出 / 移交（D88）：主机绑定可作为移交项；**密钥不随对话导出**；移交需用户确认（已有 `bot_handover` ∈ NEVER_AUTO）。

## 10. 沙箱与远程隔离

- 本机 srt / WSL 沙箱**不是**远程主机的 jail；远程命令的破坏半径 = 该 SSH 用户在目标机上的权限。
- 产品文案必须写清：勾选主机 ≈ 授予该 Bot「以该用户在远程机上执行命令」的能力。
- 本地隔离继续保护：应用数据目录、`~/.ssh`、钥匙串、其它 Bot 的密钥。
- 多 Bot 绑定同一主机：共享库存与 known_hosts，**会话按 botId 分开**；A 的 channel 不得复用为 B 的执行上下文；授权独立撤销。

## 11. 主要风险与对策

| 风险 | 对策 |
|---|---|
| 密钥泄漏进模型 / 日志 | 工具无密钥参数；broker 短时取用；`redact`；RPC 快照规则（D96 §1.6 同类） |
| 无人值守静默毁机 | `ssh_exec` ∈ `NEVER_AUTO_DECIDED`；禁 MCP 默认路径蹭自动批准 |
| 沙箱 ssh 绕过审批 | 保持 NETWORK_PROGRAMS + 敏感路径；提示词引导；可选硬拒绝 |
| Host key 中间人 | TOFU/pin + 变更必确认；禁 verification-off |
| 跳板配置环 / 误连 | `proxy_jump` 存 id、建链前检测环；测试连接 UI |
| 插件要 child_process | 拒绝扩 Host API；能力放内核（D125） |
| Windows OpenSSH / WSL 差异 | core 内 `ssh2`（或等价）统一实现；不依赖 Bot WSL |
| 多 Bot 共用一连接串权 | 会话键含 botId；每次 exec 复检绑定 |
| standing grant 过宽 | 例行门 fail closed；root/sudo 永不进 grant；污点期作废或加码 |
| 与 D96 概念混淆 | 文档入口互链；设置文案「远程遥控」vs「SSH 运维」分开 |

## 12. 宿主改动清单（模块级）

| 模块 | 变更 |
|---|---|
| `packages/shared` | `PLUGIN_INSTANCE_KINDS` 增 `'ssh-host'`；`approvalKindSchema` 增 `ssh_exec`；RPC / 事件 `ssh.host_status`；工具与设置类型 |
| `packages/core/src/plugins/kinds.ts` + materializer | `ssh-host` 实例字段、落 `ssh_hosts`、删实例级联 |
| `packages/core/src/domain/ssh-hosts.ts`（新） | 库存 CRUD、`ssh_host_bots`、列表投影 |
| `packages/core/src/ssh/`（新） | `SshBroker`、`SshKnownHosts`、会话表 |
| `packages/core/src/permissions/` | `NEVER_AUTO_DECIDED` + `ssh-host-grants.ts`；撤销 → 断连钩子 |
| `packages/core/src/gateway` + `tools` | `ssh_hosts` / `ssh_exec`（对标 `gitRemote`） |
| `packages/core/src/dispatch/tasks.ts` | 授权收紧中断原因（如 `ssh_grant_revoked`） |
| 官方插件 `plugins/ssh-ops/` | `plugin.json` id `io.kepcup/ssh-ops`，形态 A，`instances: ["ssh-host"]` |
| desktop UI | 插件管理页、Bot 勾选、指纹卡、审批卡、授权列表 |
| `docs/design/13` / `10` / `51` / `61` | 实施后回写交叉引用（本提案先自洽） |

**明确不改**：Host API v1 仍无 fs / 子进程 / env（[61](61-plugin-runtime-platform.md)）；不把 SSH 塞进社区执行型插件能力披露里当「可申请的通用壳」。

## 13. 分阶段实现

### P0（可审查落地的最小闭环）

1. 表：`ssh_hosts` / `ssh_host_bots` / `ssh_known_hosts` / `ssh_host_grants` + 迁移。
2. 插件 `io.kepcup/ssh-ops` + 实例字段（host/user/port/auth + 密钥）。
3. `SecretsService` 键与「已设置」UI。
4. `SshBroker`：私钥/密码认证、单跳、keepalive、状态事件。
5. TOFU / 变更确认卡。
6. 工具 `ssh_hosts` / `ssh_exec` + 审批 `ssh_exec` ∈ `NEVER_AUTO_DECIDED` + grants。
7. 撤销勾选断连与任务中断；审计与 redact。
8. 沙箱策略保持；系统提示补充。

### P1

- ProxyJump 多跳；连接测试与指纹管理页；输出流式进活动行；更细的例行门。
- SFTP：`ssh_sftp_list/read/write`（write 默认更高审批档，可独立 verb grant）。
- 主机导入：只读解析用户选择的 `ssh_config` 片段进表单（**不**自动导入私钥文件内容到对话）。

### P2+

- `agent` 认证（若能做好审计与平台差异）；证书认证；只读命令策略包；与传感器/定时任务联动的「已授权例行检查」；团队版主体隔离（多 principals 下禁全局无人值守已有先例）。

## 14. 开放问题（产品选择，不阻塞核心形状）

1. **例行门具体规则**：首版用保守静态启发式（禁 root 用户名、禁 `sudo`、`rm -rf`、磁盘分区命令等），还是完全不做启发式、凡要 grant 一律人工审命令模式？**推荐**：P0 用小而硬的拒绝列表 + 非 root；不做「AI 分类安全」。
2. **是否允许密码认证长期保留**：有的设备只有密码。**推荐**：v1 支持，但 UI 警告并默认引导密钥。
3. **污点期是否一律无视 `ssh_host_grants`**：**推荐**是（§8.2.7），与「应用数据外泄」通道一致。
4. **Agent 认证是否进 P1**：**推荐**默认仍不做，直到钥匙串/审计方案单独立项。

核心形状（官方插件 + core broker + 绑定表 + 内置工具 + NEVER_AUTO + TOFU）不因上述问题摇摆。

## 15. 审查修订记录

| 日期 | 说明 |
|---|---|
| 2026-12-07 | 初稿（D152）：提案 / 待审查。基线来自产品确认的「应用建连、Bot 只执行、SecretsService、按 Bot 勾选主机」；排除 Bot 电脑类方案与第三方插件自握密钥。 |
