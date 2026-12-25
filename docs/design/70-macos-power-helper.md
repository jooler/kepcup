# 70 电源控制（macOS LaunchDaemon / Windows / Linux）

> 状态：已实现三平台（macOS LaunchDaemon helper、Windows 系统命令、Linux systemd-logind + polkit 规则）。
> 用户原话约束：「先做 Mac 上的 LaunchDaemon 方案，应用本身就已经在过签名、公证流程了」；
> 「关机不能弹出授权申请或者要求用户手动操作，因为用户本身就是因为不在电脑旁，所以才需要 Bot 来关机」。

## 1. 目标与安全模型

让 Bot 在长任务结束时能关闭、重启或休眠这台 Mac——**运行期不弹任何授权框、不要求用户输入密码、
也不弹应用内确认卡**（用户不在电脑旁）。同时不扩大权限面：

- **安装与授权都在用户主动操作阶段**：设置页 `设置 › 电源控制` 打开 user-only 开关（默认关闭）。
  macOS 在同一页点击「安装电源 helper」，经 `osascript … with administrator privileges` 弹**一次**系统管理员授权，
  由 root 安装固定脚本；Linux 点击「安装 polkit 规则」，经 `pkexec` 弹**一次**管理员授权写入固定规则；
  Windows 使用系统自带命令，无需安装，也不会出现 UAC。
- **开关即一次性预授权**：`powerEnabled`（顶层布尔，`write: user-only`，目录条目 `power.control`）
  默认 `false`。开启后任务 loop 才注册 `power` 工具；Bot 执行关机 / 重启 / 休眠 / 取消时不再走
  审批卡、不弹系统框。关闭开关即收回工具（helper 可继续保留，也可在设置页卸载）。
- **运行期零弹窗、零回退**：执行路径只连接本机 Unix domain socket 与已安装的 root LaunchDaemon
  通信；绝不调用 `sudo`、`osascript`、System Events 或任何需要认证的路径。helper 未安装 / 未运行 /
  平台不支持时只返回结构化错误（`POWER_HELPER_UNAVAILABLE` / `POWER_UNSUPPORTED`），指引用户去设置页
  安装，不弹窗、不静默失败、不换技术重试。
- **动作与参数双侧白名单写死**：TS 主进程与 Swift helper 各自校验同一套白名单；helper 只执行
  写死的绝对路径命令与固定参数，不经过 shell，不接受任意命令或路径。

## 2. 架构

```
设置页 PowerSection.svelte ──IPC──▶ main PowerHost.status / install / uninstall / cancelScheduled
                                       │
core 任务 loop（power 工具，设置 powerEnabled 开启）                       │
  └─ PowerHostRpc 门面（packages/core/src/power/facade.ts）                 │
       └─ 端口 B：powerControl.invoke ──▶ main PowerHost.invoke（按 process.platform 选执行器）
                                             ├─ darwin: Unix socket → root LaunchDaemon（Swift）
                                             │          固定命令 /sbin/shutdown、/usr/bin/pmset
                                             ├─ win32:  固定路径 shutdown.exe / rundll32.exe（参数数组）
                                             └─ linux:  固定路径 systemctl --no-ask-password --no-block
                                                         + 设置页一次性安装的 polkit 规则
```

### 2.1 文件落位（三平台共用 + 各平台执行器）

- Swift helper 源码：`apps/desktop/macos/PowerHelper/main.swift`（无第三方依赖，编译为单个 Mach-O）。
- 构建脚本：`apps/desktop/scripts/build-power-helper.mjs`（`swiftc`，输出
  `resources/power-helper/darwin-<arch>/kepcup-power-helper`；有 Developer ID 身份时立即签名）。
- 打包：`electron-builder.yml` 的 mac `extraResources` → `Contents/Resources/power-helper/`；
  `mac.signIgnore` 加 `/power-helper/`，避免 electron-builder 重签改标识；
  `dist.mjs` 的 mac 步骤先运行构建脚本；`pack-hooks.cjs` 在 `afterPack` 校验 Mach-O / 可执行权限，
  在 `afterSign` 校验签名（Identifier、TeamIdentifier、`codesign --verify --strict`）；
  `.github/workflows/release.yml` 的 mac 成品守卫再次确认 helper 随包、签名有效且与应用同 Team。
- 设置页：`apps/desktop/src/renderer/src/lib/features/settings/PowerSection.svelte`（分区 `power`，
  锚点 `power-control`）；开关走 `SettingsCatalogFields itemIds={['power.control']}`；
  `power-status / power-install / power-uninstall / power-cancel` 经 preload `window.kepcup.power*` IPC。
- 主进程：`apps/desktop/src/main/power/`：公共 `common.ts`（入参校验 + 固定参数数组命令运行器）、
  macOS `protocol.ts` / `helper-client.ts` / `helper-install.ts`、Windows `windows-power.ts`、
  Linux `linux-power.ts` + `linux-install.ts`；`power-host.ts` 按 `process.platform` 选择执行器；
  端口 B 方法 `apps/desktop/src/main/power-methods.ts`。
- core：`packages/core/src/tools/power-tools.ts`（`power` 工具）、`packages/core/src/power/facade.ts`
  （端口 B 客户端门面）；`orchestrator.#powerToolDeps` 仅任务 loop 且 `powerEnabled === true` 注入。
- 共享契约：`packages/shared/src/domain/power.ts`、`rpc/methods.ts`（`powerControl.invoke`）。

## 3. macOS 安装、卸载与升级

### 3.1 安装（设置页按钮，仅此一次管理员授权）

1. 校验应用资源里的 helper：`checkHelperSignature`（正式打包构建必须通过：应用有 TeamIdentifier；
   `codesign --verify --strict` 通过；helper Identifier 固定 `app.kepcup.power-helper` 且
   TeamIdentifier 与应用一致；未打包开发构建跳过强制校验，仅本地验证用），并计算 helper 文件
   SHA-256 写入安装脚本；root 脚本复制到 `/Library/PrivilegedHelperTools` 后再核对一次 SHA-256，
   不一致立即删除并失败（防止管理员授权等待期间源文件被替换）。
2. 生成固定安装脚本（`buildInstallScript`），**不落盘**，直接经 argv 交给
   `/usr/bin/osascript` 的 `do shell script (item 1 of argv) with administrator privileges`
   （避免 root 执行用户可写临时脚本的 TOCTOU 提权面；脚本内容不拼进 AppleScript 源码）。
   脚本只做：`launchctl bootout` 旧服务 → `cp` helper 到
   `/Library/PrivilegedHelperTools/kepcup-power-helper`（root:wheel 0755）→ 写入
   `/Library/LaunchDaemons/app.kepcup.power-helper.plist`（root:wheel 0644，`RunAtLoad` +
   `KeepAlive`，参数含 `--allowed-uid <当前用户 uid>` 与固定 socket 路径）→ `launchctl bootstrap
   system` → `launchctl enable`。
3. 等待 helper socket 可响应（最长约 2 秒轮询），不响应则返回 `POWER_HELPER_NOT_RUNNING`。
4. 用户取消时返回 `POWER_INSTALL_CANCELLED`；脚本不产生任何落盘临时文件。

### 3.2 卸载

同一页面按钮触发一次管理员授权脚本：`launchctl bootout system/app.kepcup.power-helper` 后删除
plist、`/Library/PrivilegedHelperTools/kepcup-power-helper` 与 socket。取消 / 失败分别返回
`POWER_UNINSTALL_CANCELLED` / `POWER_UNINSTALL_FAILED`。

### 3.3 升级与回退

- 应用升级替换的是包内 helper；**已安装到系统的旧 helper 不会静默替换**（不允许运行期弹窗提权）。
  设置页可显示已安装 helper 的版本；协议 / 行为变化时需用户在设置页点一次「安装」重装（安装脚本会
  bootout 旧服务再装新的）。
- 安装时记录授权 uid 为执行安装的当前用户；换用户使用需用目标用户身份重装（helper 的 socket 属主
  与 peer uid 校验都按该 uid）。
- 回退：旧版应用与 helper 协议兼容（无新帧类型）；若不兼容，在设置页卸载（或手工移除
  `/Library/LaunchDaemons/app.kepcup.power-helper.plist` 与 `/Library/PrivilegedHelperTools/kepcup-power-helper`
  并 `launchctl bootout system/app.kepcup.power-helper`），再使用旧版应用。
- 失败回退原则：helper 缺失 / 未运行 / 无响应 / 平台不支持一律返回明确结构化错误并说明去设置页安装，
  **绝不**回退到 `sudo`、`osascript`、System Events 或任何需人工输入密码的方式。

## 4. macOS 运行期协议与白名单

- Socket：`/var/run/app.kepcup.power-helper.sock`。helper 启动时创建，属主为安装时记录的
  授权 uid（同主组），权限 `0600`；接受连接后用 `getsockopt(SOL_LOCAL, LOCAL_PEERCRED)` 核对
  对端 `xucred.cr_uid`，不等于授权 uid 直接关闭。root 自身不在授权列表（除非安装时 uid=0）。
- 传输：单连接单请求，一行 JSON（请求 ≤ 8192 字节、响应 ≤ 16384 字节），超时 5 秒；响应回显 `id`。
- 请求字段只允许 `id`（1–128 字符字符串）、`action`、可选 `delaySeconds`；未知字段拒绝。
- 动作白名单：

| action | 参数 | helper 内固定命令 | 说明 |
|---|---|---|---|
| `shutdown` | 可选 `delaySeconds` 整数 0–3600，缺省 60 | `/sbin/shutdown -h now` | 延迟由 helper 内存定时器计时，到期直接 exec 绝对路径，无 shell |
| `restart` | 同上 | `/sbin/shutdown -r now` | 同上 |
| `sleep` | 不允许 `delaySeconds` | `/usr/bin/pmset sleepnow` | 立即异步执行 |
| `cancel` | 不允许 `delaySeconds` | 无 | 取消待执行的关机 / 重启定时器 |
| `status` | 不允许 `delaySeconds` | 无 | 返回版本 / pid / allowedUid / 待执行计划 |

- 同一时刻最多一个待执行计划；已有计划时再请求 `shutdown / restart / sleep` 返回 `ALREADY_PENDING`，
  须先 `cancel`。取消返回 `cancelled: true/false`。
- 校验失败错误码：`INVALID_REQUEST`（坏 JSON、缺 id、未知字段、非法 delay、非白名单参数组合）、
  `UNSUPPORTED_ACTION`（action 不在表内）、`ALREADY_PENDING`。
- `--dry-run` 只用于测试：不执行任何命令，只记录将要执行的固定命令；生产 plist 不带此参数。
- 延迟的意义：`power` 工具默认 `delaySeconds=60`，给当前 run 收尾、落库与回复留时间；期间 Bot 或用户
  可在设置页 / 再次调用 `action=cancel` 取消。helper 未做跨重启持久化（重启即无待执行计划）。

### 4.1 错误码到工具层

| 层 | 错误码 | 含义 / 文案 |
|---|---|---|
| main → core（端口 B AppError） | `POWER_UNSUPPORTED` | 未知平台（非 macOS / Windows / Linux）；工具明示支持范围，不要改用其它命令 |
| | `POWER_INVALID_REQUEST` | 入参 / 执行器拒绝的非法动作或参数 |
| | `POWER_HELPER_UNAVAILABLE` | 执行器 / 授权规则未就绪：macOS helper 未安装或未运行、Linux 缺 systemd/polkit 或 polkit 拒绝、Windows 系统命令缺失；提示去 设置 › 电源控制 检查 / 安装，说明不会弹窗 |
| | `POWER_ALREADY_PENDING` | 已有待执行计划，需先 cancel |
| | `POWER_NOT_CANCELLABLE` | 待执行计划已到执行时间 / 系统关机已在进行等无法取消的情形（不假装取消成功） |
| | `POWER_HELPER_ERROR` | 执行器返回无效响应或命令失败 |
| core 门面 | `POWER_UNAVAILABLE` | 无主进程宿主（headless / 远程端点未绑端口 B） |
| IPC 安装动作 | macOS：`POWER_UNSUPPORTED` / `POWER_HELPER_MISSING` / `POWER_HELPER_SIGNATURE_INVALID` / `POWER_INSTALL_CANCELLED` / `POWER_INSTALL_FAILED` / `POWER_HELPER_NOT_RUNNING` / `POWER_UNINSTALL_*`；Linux：`POWER_SYSTEMD_UNAVAILABLE` / `POWER_POLKIT_UNAVAILABLE` / `POWER_INSTALL_*` / `POWER_UNINSTALL_*`；Windows 安装 / 卸载返回 `POWER_UNSUPPORTED`（无需安装） | 设置页显示错误文本；不静默失败 |

## 5. 审批与权限语义

- 本功能**不新增审批 kind / 数据库迁移**：运行期无审批卡（用户要求无人值守不弹授权 / 确认）。
  授权模型是「设置页 user-only 安全开关 = 一次性预授权」：默认关闭；Bot 的 `settings_change`
  无法代用户打开（user-only 宿主不采用 Bot 给的 values）；只有用户在设置页打开后任务 loop 才注册 `power` 工具，
  且安装 helper 也只能在设置页由用户点击。
- 仍受常规约束：`power` 工具只注册在任务 loop（对话轮不注册）；任务本身由用户或既有规则发起。
- 需要撤销时：关闭开关即移除工具；卸载 helper 则任何残留调用都收到 `POWER_HELPER_UNAVAILABLE`。
- 远程 / 团队 / 服务端端点：`power-control` 登记为 desktop-only endpoint capability；
  web 端点不提供设置页操作与 IPC，端口 B 无宿主时 core 返回 `POWER_UNAVAILABLE`；团队服务端
  `settings.update` 白名单不含 `powerEnabled`，服务端宿主机不会被 Bot 关机。

## 6. 构建、签名与公证（macOS；Windows / Linux 无额外产物）

- Windows 使用系统自带 `System32\shutdown.exe` / `System32\rundll32.exe`，Linux 使用系统
  `systemctl` 与运行时生成的 polkit 规则脚本：**不需要随包附带任何二进制或模板文件**，
  `electron-vite` 打包主进程 TS 即可；`electron-builder.yml` 的 win/linux 块无需新增 extraResources。
- macOS helper 的构建 / 签名 / 公证 / 守卫如下。

- `build-power-helper.mjs` 用 `/usr/bin/swiftc -O -swift-version 5 -target <arch>-apple-macos12.0`
  编译（arm64 / x64 可交叉编译）；钥匙串存在 Developer ID Application 身份（`KEPCUP_POWER_HELPER_SIGN_IDENTITY`
  / `CSC_NAME` / 钥匙串首项）时执行：
  `codesign --force --sign <identity> --identifier app.kepcup.power-helper --options runtime --timestamp <bin>`
  并 `codesign --verify --strict` 自检；签名身份选不到时警告（仅本地开发，构建仍出未签名产物）。
- 本地未打包开发：`dev.mjs` 在 macOS 按宿主架构按需构建（源码更新才重编），失败只警告；
  主进程按 `resources/power-helper/darwin-<arch>/kepcup-power-helper` 读取；未打包构建安装时跳过强制签名校验。
- 正式打包：`dist.mjs` 对每个 mac 目标架构构建；`electron-builder.yml` 把它放进
  `Contents/Resources/power-helper/` 并通过 `signIgnore` 保留我们签好的签名；app 整体签名与公证沿现有流程
  （hardened runtime + notarize），helper 作为嵌套 Mach-O 随 app 一起公证。
- 守卫：`pack-hooks.cjs afterPack` 检查文件存在、可执行、Mach-O magic；`afterSign` 在应用签名时要求
  helper `codesign --verify --strict` 通过、`Identifier=app.kepcup.power-helper`、`TeamIdentifier` 与应用一致；
  `release.yml` 的 mac `Verify packaged app` 步骤再对最终产物复核一次（缺 helper / 签名不符 → 发版失败）。
- 安装时再校验一次（运行机器上可能被替换）：见 §3.1。`checkHelperSignature` 在 `isPackaged=true` 时强制，
  要求应用与 helper 同 Team；失败返回 `POWER_HELPER_SIGNATURE_INVALID`，不执行安装脚本。

## 7. 测试与验证

- `apps/desktop/src/main/power/protocol.test.ts`：响应解析、严格字段 / 类型 / 长度 / 布尔伪装整数 / 越界拒绝、pending 映射。
- `apps/desktop/src/main/power/helper-client.test.ts`：真实临时 Unix socket 往返、id 不匹配 / 坏 JSON → `HELPER_INVALID_RESPONSE`、缺失 socket → `HELPER_UNAVAILABLE`、无响应 → `HELPER_TIMEOUT`。
- `apps/desktop/src/main/power/helper-install.test.ts`：plist / 安装 / 卸载脚本构造与 shell 转义、uid / 路径 / sha256 注入拒绝、root 侧 SHA-256 复核、osascript argv 内联脚本文本（无临时文件）、取消识别、打包签名校验全分支。
- `apps/desktop/src/main/power/power-host.test.ts`、`apps/desktop/src/main/power-methods.test.ts`：平台不支持、未安装提示、状态 / pending、白名单动作、错误码映射、安装签名/取消/失败/未启动、卸载、取消、端口 B spec。
- `apps/desktop/src/main/power/native-helper.test.ts`（仅 macOS + 有 swiftc）：现场编译 Swift helper → `--self-test` → `--dry-run` 启动真实 socket 服务，验证 socket 属主 / 0600、status / schedule / cancel、`ALREADY_PENDING`、非法动作 / 附加字段拒绝；全程 dry-run，不执行真实关机。
- `apps/desktop/src/main/power/power-pack-hooks.test.ts`：打包产物 Mach-O / 可执行校验。
- `apps/desktop/src/main/power/windows-power.test.ts`：`shutdown.exe /s /f /t`、`/r`、`/a`、`rundll32 SetSuspendState`、默认 / 自定义延迟、休眠与取消、过期 pending、`NOT_CANCELLABLE`、命令失败与参数校验（全部 mock）。
- `apps/desktop/src/main/power/linux-install.test.ts`：polkit 规则内容（仅当前用户 + 本地会话 + 固定动作）、安装 / 卸载脚本与 heredoc、路径 / 用户名注入拒绝、pkexec argv 内联与取消 / 失败映射。
- `apps/desktop/src/main/power/linux-power.test.ts`：systemd / polkit 检测与不可用错误、立即动作 `systemctl --no-ask-password --no-block`、延迟定时器与实际执行、取消与过期 `NOT_CANCELLABLE`、polkit 拒绝 / 命令失败、规则安装验证 / 卸载、无 pkexec 与取消 / 失败路径（全部 mock）。
- `packages/core/test/unit/power-tools.test.ts`：工具成功 / 参数校验 / 错误映射 / 无 sudo 回退 / 描述口径。
- `packages/shared/test/unit/power-schema.test.ts`：设置默认值与 catalog 条目、RPC schema、endpoint capability、团队 surface。
- 未做：真实 Mac 管理员安装 / 真实关机（危险动作绝不自动测试）；需人工在签名构建上点一次安装确认。

## 8. 已知限制

- 平台范围：macOS / Windows / Linux；其它平台 `power` 工具返回 `POWER_UNSUPPORTED`。
- 延迟计划只保存在当前进程 / helper 内存，不跨应用重启或系统重启持久化（macOS helper 与 Windows / Linux 执行器一致）。
- `sleep` 立即执行、不可延迟；`cancel` 只能取消待执行的 shutdown / restart（已进入执行阶段后返回 `POWER_NOT_CANCELLABLE`）。
- macOS：单实例 / 单授权 uid；换 uid 需重装；应用卸载不会自动移除 LaunchDaemon / helper；开发（未打包）构建不强制 helper 签名校验，正式签名包强制。
- Linux：polkit 规则只覆盖当前安装用户的本机会话（含非活跃 / 锁屏）；换用户需重新安装；远程 SSH 会话不在规则放行范围（桌面应用运行在本机图形会话即可用）；无 systemd / polkit 环境不支持；不依赖 `shutdown -c`，取消由执行器内存定时器精确完成，因此应用退出后待执行计划消失。
- Windows：取消依赖系统 `shutdown.exe /a`（仅延迟窗口内有效）；`sleep` 映射为 `rundll32 powrprof.dll,SetSuspendState 0,1,0`，若系统启用了休眠 / 混合睡眠可能进入休眠而非睡眠；延迟到期后由 Windows 自主执行，应用退出不会取消系统已排定的关机。

## 9. Windows 执行器（`windows-power.ts`）

- **权限模型**：使用 `%SystemRoot%\System32\shutdown.exe` 与 `%SystemRoot%\System32\rundll32.exe`
  的固定绝对路径 + 参数数组（`shell: false`、`windowsHide: true`），普通用户权限即可执行，
  **不触发 UAC、不弹任何确认框**，无需安装 / 卸载步骤；设置页只显示「就绪（无需安装）」。
- **动作映射**：
  | action | 固定参数 | 说明 |
  |---|---|---|
  | `shutdown` | `shutdown.exe /s /f /t <delay>` | 默认 60 秒，由 Windows 自身计时；`/f` 保证无人值守时强制收尾（风险与 macOS 立即 shutdown 对齐） |
  | `restart` | `shutdown.exe /r /f /t <delay>` | 同上 |
  | `sleep` | `rundll32.exe powrprof.dll,SetSuspendState 0,1,0` | 立即、无窗口、普通用户可用；若系统启用休眠 / 混合睡眠，Windows 可能进入休眠而非睡眠（系统既定行为） |
  | `cancel` | `shutdown.exe /a` | 仅延迟窗口内可取消；退出码 0 → 已取消，1116（当前无关机计划）→ `cancelled: false`，1115 / 1190 或本地计划仍活动但取消失败 → `POWER_NOT_CANCELLABLE` |
- **状态**：`backend = 'windows-shutdown'`、`available` 取决于系统命令是否存在；`pending` 来自本地
  待执行标记（延迟到期时由定时器清理，与系统实际关机独立）；`installSupported = false`。
- **已知限制**：延迟到期后关机由 Windows 自主执行，应用退出不会撤销系统已排定的操作；
  待执行标记不跨进程重启；`sleep` 的休眠 / 睡眠差异见上。

## 10. Linux 执行器（`linux-power.ts` + `linux-install.ts`）

- **后端**：systemd-logind。命令固定为 `systemctl --no-ask-password --no-block poweroff|reboot|suspend`
  （绝对路径按 `/usr/bin/systemctl`、`/bin/systemctl`、`/usr/local/bin/systemctl` 探测，参数数组、
  `shell: false`）。`--no-ask-password` 让未授权请求立即失败并返回结构化错误（`POWER_HELPER_UNAVAILABLE`），
  **绝不触发 polkit 交互式认证弹窗**；`--no-block` 让调用立即返回，避免关机过程中响应被截断。
- **权限模型与一次性安装**：
  - 本地活跃图形会话下，默认 polkit 策略通常允许普通用户直接关机 / 重启 / 休眠。
  - 锁屏 / 非活跃会话 / 无图形会话（无人值守）需要设置页一次性安装 polkit 规则
    `/etc/polkit-1/rules.d/49-kepcup-power.rules`（root:root 0644）。安装按钮经
    `pkexec /bin/sh -c <固定脚本>` 弹**一次**管理员授权（脚本经 argv 内联，不落用户可写临时文件），
    随后核对规则文件存在，并校验其元数据为 `root:root`、权限 `0644`（不符或无法读取均返回 `POWER_INSTALL_FAILED`）。
    运行期不调用 pkexec / sudo，不弹任何授权框。
  - 规则只匹配 `subject.user === "<当前用户名>"` 且 `subject.local`（本机会话，含活跃 / 非活跃 /
    锁屏），只放行 `org.freedesktop.login1.power-off` / `reboot` / `suspend` / `hybrid-sleep`
    及其 `-multiple-sessions` 变体；远程 SSH 会话与其它用户不匹配，交回系统默认策略。
    用户名为空或不符合 `^[A-Za-z_][A-Za-z0-9_.-]{0,63}$` 时拒绝生成规则。
  - 无 `pkexec` 时安装 / 卸载返回结构化错误并提示以 root 手动写 / 删该规则文件（规则内容见本节 / 构建脚本）。
- **延迟与取消**：延迟关机 / 重启由执行器内存定时器计时（保持秒级精度与三平台一致的
  `delaySeconds` 语义），到期执行 `systemctl`；`cancel` 直接清除定时器与待执行计划。
  **不使用** `shutdown -c` / `shutdown -h +m`（后者只支持分钟级且各发行版实现不一致）。
  定时器到点后执行失败（如 polkit 拒绝）不会抛异步异常，而是写入状态 `error` 供设置页显示。
  已过 `executeAt` 的取消返回 `POWER_NOT_CANCELLABLE`，且不会偷偷撤销已到期计划。
  与 macOS helper 一致，待执行计划不跨应用重启持久化。
- **不可用降级**：缺 `systemctl` 或 `/run/systemd/system`（容器 / OpenRC 等）→ 状态
  `backend: null`、`available: false`、`error` 说明原因，`invoke` 返回 `POWER_HELPER_UNAVAILABLE`，
  安装返回 `POWER_SYSTEMD_UNAVAILABLE`；缺 polkit（`/etc/polkit-1`、`/usr/share/polkit-1`、
  `/usr/lib/polkit-1` 均不存在）→ 安装返回 `POWER_POLKIT_UNAVAILABLE`。不回退到 sudo / shutdown。
- **状态**：`backend = 'linux-systemd-logind'`（systemd 可用时，否则 null）、
  `helperInstalled` = polkit 规则文件是否存在、`installSupported = true`、`available` = systemd + polkit 就绪。
