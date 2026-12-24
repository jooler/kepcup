# 70 macOS 电源特权 helper（LaunchDaemon）

> 状态：已实现（仅 macOS；Windows / Linux 平台返回结构化「暂不支持」，接口预留扩展位）。
> 用户原话约束：「先做 Mac 上的 LaunchDaemon 方案，应用本身就已经在过签名、公证流程了」；
> 「关机不能弹出授权申请或者要求用户手动操作，因为用户本身就是因为不在电脑旁，所以才需要 Bot 来关机」。

## 1. 目标与安全模型

让 Bot 在长任务结束时能关闭、重启或休眠这台 Mac——**运行期不弹任何授权框、不要求用户输入密码、
也不弹应用内确认卡**（用户不在电脑旁）。同时不扩大权限面：

- **安装与授权都在用户主动操作阶段**：设置页 `设置 › 电源控制` 打开 user-only 开关（默认关闭），
  并在同一页点击「安装电源 helper」；安装 / 卸载会经 `osascript … with administrator privileges`
  弹**一次**系统管理员授权，由 root 安装固定脚本。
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
       └─ 端口 B：powerControl.invoke ──▶ main PowerHost.invoke ──▶ Unix socket
                                                                    │
                                                       root LaunchDaemon（Swift）
                                                     app.kepcup.power-helper
                                                       固定命令 /sbin/shutdown、/usr/bin/pmset
```

### 2.1 文件落位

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
- 主进程：`apps/desktop/src/main/power/`（`protocol.ts`、`helper-client.ts`、`helper-install.ts`、
  `power-host.ts`）；端口 B 方法 `apps/desktop/src/main/power-methods.ts`。
- core：`packages/core/src/tools/power-tools.ts`（`power` 工具）、`packages/core/src/power/facade.ts`
  （端口 B 客户端门面）；`orchestrator.#powerToolDeps` 仅任务 loop 且 `powerEnabled === true` 注入。
- 共享契约：`packages/shared/src/domain/power.ts`、`rpc/methods.ts`（`powerControl.invoke`）。

## 3. 安装、卸载与升级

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

## 4. 运行期协议与白名单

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
| main → core（端口 B AppError） | `POWER_UNSUPPORTED` | 非 macOS 平台；工具明示「目前仅支持 macOS」，不要改用其它命令 |
| | `POWER_INVALID_REQUEST` | 入参 / helper 拒绝的非法动作或参数 |
| | `POWER_HELPER_UNAVAILABLE` | helper 未安装 / 未运行 / socket 不可达；提示去 设置 › 电源控制 安装，说明不会弹窗 |
| | `POWER_ALREADY_PENDING` | 已有待执行计划，需先 cancel |
| | `POWER_HELPER_ERROR` | helper 返回无效响应或其它错误 |
| core 门面 | `POWER_UNAVAILABLE` | 无主进程宿主（headless / 远程端点未绑端口 B） |
| IPC 安装动作 | `POWER_UNSUPPORTED` / `POWER_HELPER_MISSING` / `POWER_HELPER_SIGNATURE_INVALID` / `POWER_INSTALL_CANCELLED` / `POWER_INSTALL_FAILED` / `POWER_HELPER_NOT_RUNNING` / `POWER_UNINSTALL_*` | 设置页显示错误文本；不静默失败 |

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

## 6. 构建、签名与公证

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
- `packages/core/test/unit/power-tools.test.ts`：工具成功 / 参数校验 / 错误映射 / 无 sudo 回退 / 描述口径。
- `packages/shared/test/unit/power-schema.test.ts`：设置默认值与 catalog 条目、RPC schema、endpoint capability、团队 surface。
- 未做：真实 Mac 管理员安装 / 真实关机（危险动作绝不自动测试）；需人工在签名构建上点一次安装确认。

## 8. 已知限制

- 仅 macOS；Windows / Linux 的 `power` 工具返回 `POWER_UNSUPPORTED`（接口已按动作白名单预留，后续可加平台实现）。
- 单实例 / 单授权 uid；换 uid 需重装；socket 与 helper 无并发队列外的持久化计划（重启后计划消失）。
- `sleep` 立即执行、不可延迟；`cancel` 只能取消待执行的 shutdown / restart（已进入 `shutdown -h now` 后无法取消）。
- 应用卸载不会自动移除 LaunchDaemon / helper；用户需先在设置页卸载，或手工删两个文件并 bootout。
- 开发（未打包）构建不强制 helper 签名校验（本地无 Developer ID）；正式签名包的安装与发版守卫均强制。
