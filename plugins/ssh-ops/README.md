# SSH 运维

让 Bot 经宿主（KepCup 桌面应用）连接你已有的 SSH 主机，在用户审批后执行远程命令、
传输文件。插件本身是**纯数据包**：不含可执行代码，不接触密钥；主机库存、建连、会话、
host key 校验、审批与审计全部在宿主内核完成。

## 开发状态

D152 的 P0 + P1 已在桌面版（macOS / Windows / Linux）落地：主机管理、测试连接与 host key
指纹 pin、按 Bot 勾选主机、`ssh_hosts` / `ssh_exec` 工具、命令级持续授权、ProxyJump
跳板链、SFTP 列目录 / 下载 / 上传、`ssh_config` 只读导入、输出流式活动行、撤销与移交。
P2（agent 认证、headless / team / 移动端、Windows 远程目标、交互式 TTY、端口转发等）
尚未实现。

## 安装与启用

1. 在扩展中心安装本插件。安装时不填写任何主机或凭据。
2. 打开「扩展中心 → 已安装 → SSH 运维 → 管理」，添加主机：
   - 展示名（如「生产 Web」）、主机名 / IP、端口（默认 22）、用户名；
   - 认证方式：私钥（粘贴 OpenSSH / PEM 私钥，可填 passphrase，保存前校验格式与口令）
     或密码；
   - 可选：默认 shell（如 `/bin/bash`，留空用远程默认）、标签、备注。
   参数填写框由宿主内置，表单字段不来自插件清单。
3. 保存后点「测试连接」。首次连接会显示服务器 host key 的类型与 SHA256 指纹；
   核对无误后**显式确认**才完成 pin。创建主机本身不联网，未 pin 的主机不会进入认证。
   测试跳板链失败时，请到对应跳板主机自己的行上重新测试并信任指纹。
4. 到 Bot 详情展开本插件卡片，勾选该 Bot 可使用的主机。可多选，不同 Bot 可以勾选
   不同主机；未勾选的主机对该 Bot 不可见。
5. 之后在任务中让 Bot 对已授权主机执行命令或传文件。未命中审批或持续授权的执行会弹出
   审批卡，卡上展示目标主机（与跳板链）和完整命令 / 路径。

## 能力

- `ssh_hosts`：只读，列出本 Bot 已绑定的可用主机（无密钥、无凭据细节）。
- `ssh_exec`：在已绑定且已验证的主机上执行单条 POSIX shell 命令。非交互、无 PTY，
  每次执行是独立 channel，不保留 `cd`、环境变量或 shell 历史；支持超时、`cwd` 与取消。
  仅任务可用，对话轮与只读任务会被拒绝。
- `ssh_sftp_list`：只读列出一层远端目录，不递归、不读文件内容；对话轮 / 任务均可用，
  无需审批但仍审计。
- `ssh_sftp_read` / `ssh_sftp_write`：仅任务；经 `ssh_sftp` 审批或路径级 grant，
  下载到任务的 run workspace（`<workspace>/.ssh-transfers/<runId>/`），上传仅限
  workspace 内的普通文件，受大小、覆盖与路径限制。
- **跳板（ProxyJump）**：多跳链按自己的 host key 逐跳校验，任一跳未验证 / 不匹配则整链
  失败并标明跳点；链深上限 4 个跳板。
- **主机导入**：只读解析用户选择的 `ssh_config` 片段（host / port / user / IdentityFile
  提示）；不导入 key、`ProxyCommand`、`StrictHostKeyChecking`、`UserKnownHostsFile` 等
  指令。

P0/P1 远程目标限定 POSIX shell（Linux / macOS / NAS）。Windows 远程目标、交互式 TTY
（vim 等）、端口转发、agent 认证、证书 / PKCS11 / FIDO、Ansible 控制节点均不在当前范围。

## 安全边界

- **密钥只在本机**：私钥、密码、passphrase 只写入宿主的 SecretsService（字段级
  AES-256-GCM，主密钥由系统钥匙串保护）。界面只显示「已设置」，永不回显；工具参数、
  工具输出、审批 payload、审计、日志与插件 storage 都不含密钥材料。系统钥匙串不可用时
  SSH 功能不可用。
- **Host key 必须由用户显式 pin**：首次信任只发生在扩展中心「测试连接」并由用户确认
  指纹之后。未 pin、指纹不匹配、key type 未 pin 时，宿主在发送任何凭据之前终止连接。
  不读取、不写入用户家目录的 `~/.ssh/known_hosts`；没有「自动接受」或关闭校验的开关。
- **远程执行必须审批**：`ssh_exec` 属于 `NEVER_AUTO_DECIDED`，无人值守下也不会自动
  批准；任务阻塞等待用户决定，30 分钟未决定则以 `SSH_APPROVAL_TIMEOUT` 失败，不自动
  排空或重放。持续授权只覆盖「完全相同的命令」（主机 + Bot + 会话 + 命令 hash 作用域，
  7 天过期），每次执行仍要重新过例行门；root、`sudo` / `doas` / `su` / `pkexec` 与明显
  破坏性命令永不产生 grant；污点期无视 grant，强制逐次审批。
- **直连通道被围栏**：对本插件生效的 Bot，网关文件工具读写 `~/.ssh` 直接拒绝
  （`SSH_FENCE`，不可授权、不进审批卡）；`bash` 中调用 `ssh` / `scp` / `sftp` /
  `ssh-copy-id` / `ssh-keyscan`、通过 `git` 使用 SSH 传输、带远端目标或 `-e ssh` /
  `--rsh=ssh` 的 `rsync` 同样硬拒绝；`git_remote` 工具在围栏生效时拒绝 SSH 传输与
  git 配置覆盖，并对已配置远端禁用 SSH / ext 协议。`bypass` 与无人值守下也生效。
  受支持的远程执行只能走宿主 broker。
- **可撤销**：取消绑定、停用插件、移出项目会话、删除主机、撤销 grant，或修改主机地址 /
  端口 / 用户名 / 认证方式，都会断开会话、取消待决审批、中断依赖该授权的在途任务
  （含仅使用过 SFTP 工具的任务）。
- **可审计**：主机增删改、指纹信任 / 替换、绑定变更、每次执行、grant 创建 / 使用 /
  撤销、围栏拒绝均有审计记录；命令与输出经 secret 脱敏后入库。

### 残余风险

围栏覆盖的是宿主已知的通道，不是完整的网络隔离。以下路径不受围栏控制，产品文案不宣称
「Bot 绝对无法绕过 broker」：

- 沙箱外任意代码（`python -c`、`node -e`、自编二进制等）可以自行打开 socket；
- `docker` / `podman` / `kubectl` / 云 CLI / `gh` 等可借容器或云 API 触达远端；
- ACP 外部智能体自带的 shell 不受宿主围栏控制；
- 远程命令的破坏半径 = 该 SSH 用户在目标机上的权限，宿主不提供远端 jail；
- 远端输出可能包含提示注入内容，宿主按不可信文本处理，但不保证其语义安全。

## 部署范围

- 当前只在桌面应用（macOS / Windows / Linux）启用：桌面 core 提供 SSH 能力，headless
  server 与 team server 关闭该能力（RPC 返回 `SSH_UNSUPPORTED_HOST`），界面不渲染入口。
- `engines.kepcup` 固定 `>=0.6.15`：`ssh-host` 实例与 `ssh_exec` 审批需要该版本起的
  内核支持。旧客户端读到未知 `instances` 值会拒绝清单，这是预期行为，不会以不完整的
  形态运行。
- P2 才评估 headless / team / 移动端；团队多主体下「谁能添加主机、查看主机、审批、
  撤销」需要单独权限模型，届时另行评审。

## 与「远程遥控」的区别

远程遥控（D96）是用手机遥控本机桌面应用，执行与密钥仍在本机；本插件是本地 Bot 经
SSH 运维**远程目标主机**，命令在远程机上执行。两者入口与密钥落点不同，不能互相替代。
