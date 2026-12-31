# 52 计算机操控（Computer Use）

Bot 通过**无障碍树优先、截屏与键鼠兜底**读取并操作本机原生桌面应用的 UI：语义寻址（元素索引）、精确、可作用于后台应用、不抢焦点；树读不到的（canvas / 游戏 / Electron 内容区）退到截屏坐标与键盘。能力最初拆自 [stablyai/orca](https://github.com/stablyai/orca)（MIT，快照 commit `55507b87` / v1.4.214），**2026-11-10 起 provider 改为 CuaDriver（trycua/cua），原 vendored 原生层已删除**；TS 编排层与集成层（工具 / 审批 / 设置 / RPC）保留在 KepCup。**2026-11 三端启用修订：darwin / win32 / linux 全部启用，驱动产物随发行版安装包分发**（Linux 部分桌面受限——上游声明 Wayland / 非 GNOME 桌面可能只在前台可用）。

**状态：已实施（2026-10-31 P0 原生 helper；2026-11-10 P-B2 全面切换为 CuaDriver；2026-11-26 三端启用）**；执行方案与工作包见 [todo/computer-use.md](../../todo/computer-use.md) 与 [todo/computer-use-cua-adapter.md](../../todo/computer-use-cua-adapter.md)。无 DB 迁移。

> ## 实现修订（2026-11-10）：只保留 CuaDriver
>
> 用户确认：计算机操控**只使用 CuaDriver**（trycua/cua，pin 0.90.0），不再自行实现；
> 后续跟随上游版本更新适配。自研 macOS Swift helper、vendored orca 原生层、
> native / desktop-script provider 及其构建/打包链路已删除。CuaDriver 不能满足的
> 原设计要求按下表妥协（本表与 [docs/dev/DEVIATIONS.md](../dev/DEVIATIONS.md)
> DEV-083~086 为准）：
>
> | # | 原设计要求 | CuaDriver 现实 | 妥协 |
> |---|---|---|---|
> | 1 | 独立 helper `.app` 承载 TCC，不污染宿主（D105-2） | embedded 模式 TCC 记在 KepCup 主应用名下 | 无独立 helper；老用户需重新授权（未接线的重置工具一并删除） |
> | 2 | vendored orca 原生层，人工 diff（D105-1） | 上游独立二进制 | 不再 vendored；lock pin + 按季度吸收 |
> | 3 | 跨快照稳定元素索引 | 索引每次快照重排 | 沿用 `ADDRESS_RULE`：旧索引失效→重新观察 |
> | 4 | `focusedElementId` 有值 | driver 无此字段 | 固定 `null` |
> | 5 | `annotatedScreenshot` / `ocr` | 不支持 | 能力上报 `false` |
> | 6 | scroll/drag 读回验证 | 只有 `effect`/`evidence`，无布局指纹 | 保持 `unverified`，不得报 verified |
> | 7 | 后台输入 | 带修饰键点击需前台；web 内容元素直写被拒；后台合成拖拽在 Finder 内容区完全无效 | 修饰键点击显式拒绝；web 内容走键盘/坐标 + 焦点输入；`computer_drag` 默认 `foreground`（后台合成拖拽拿不到系统拖放会话），可显式传 `background`；其余动作仍只有后台 |
> | 8 | 大树完整可用 | `max_elements` 顺序截断 | 如实上报 `truncated`；分页/角色过滤留待后续 |
> | 9 | 截图稳定可用 | driver 默认不尝试采集（避免弹框抢焦点），embedded 下 `check_permissions` 的 prompt 也被忽略 | daemon 带 `CUA_DRIVER_ALLOW_CAPTURE_CONSENT_ALERT=1` 真去采集（宿主已有屏幕录制时通常直接成功；macOS 要求时由系统弹一次同意框）；设置页「检测截屏」做真实抓帧自检；失败时如实报 `screenshot_failed` + 指引 |
> | 10 | 权限引导自动弹窗 | embedded daemon 默认不弹窗；TCC 按进程缓存 | 主进程用 `systemPreferences` 读状态/触发 AX 提示；屏幕录制只开面板；直采同意只能由真实采集触发（设置页「检测截屏」或首次截图时由系统弹）；下一次动作前重启 daemon |
> | 11 | 安装包体积 | CuaDriver.app 每架构约 +60MB | release note 写明；禁止重签上游产物 |
> | 12 | Windows/Linux 自研 runtime | 上游支持三端 | ~~本期只接 macOS~~ **2026-11-26 三端已启用**（同版本 pin；win/linux 是运行时目录形态，随发行版安装包分发） |
>
> 未受影响的硬约束：审批、敏感参数掩码、`outcome: 'uncertain'` 语义与工具面
> 全部留在 core（`packages/core/src/tools/computer-tools.ts`），provider 替换不触碰。
>
> **2026-11-10 真机复检补充（直采）**：宿主（打包版 KepCup / dev 壳）的辅助功能与
> 屏幕录制都已授权、daemon 也报 `source.attribution: "host"` 时，截图仍会以
> `direct_capture_consent_required` 失败——根因不是 macOS 拒绝，而是 driver 在「直采
> 同意状态未知」时**默认不尝试采集**（避免系统弹框抢焦点）。处理：daemon 固定带
> `CUA_DRIVER_ALLOW_CAPTURE_CONSENT_ALERT=1` 真去采集；复检机上宿主已有屏幕录制，
> 采集直接成功、系统不弹框；若系统确实要求同意，则由这次采集弹一次框。另注：embedded
> 模式下 `check_permissions` 的 `prompt` 会被忽略（driver 回「never raises its own
> prompt」），所以自检只能真抓一帧：设置页「直接采集」状态行 +「检测截屏」
> （`computer:permissions-probe-capture` → sidecar `probeDirectCapture`）；
> `computer.permissionsStatus` 增加 `directCapture` 三态（宿主 API 读不到，未自检为
> `unknown`）。
>
> **2026-11-10 真机复检补充（拖拽）**：Finder 列表视图实测——后台（`delivery_mode:
> "background"`）合成拖拽在内容区**完全无效**（连框选都不响应），前台能恢复框选、
> 窗口缩放这类普通拖拽；但**文件拖放（Finder 行 → 文件夹行）后台与前台都不落盘**，
> macOS 的拖放会话要真实指针。所以 `computer_drag` 的 `delivery` **默认 foreground**
>（后台合成拖拽默认就会静默无效），需要不抢焦点时显式传 `background`；工具描述明确
>「系统级文件拖放可能仍失败，改用应用自带的『移动到』或文件系统操作」。另：`get_window_state` 在 `include_screenshot:false`
> 时不回任何像素元数据（实测），动作后的补观察必须沿用上一帧栅格，否则下一次坐标
> 寻址会被误判成「还没拿过截屏」。
>
> **2026-11-10 真机复检补充（截屏落盘）**：外部 Bot 没有图像能力，只靠
> `ToolResult.images` 里的 base64 做不了像素读回。截图改为写到 provider socket 目录
> 下的 `computer-screenshots/`（目录 0700、文件预创建为 0600；每写入新帧后按「最近
> 20 张 / 30 分钟」修剪），`computerGetAppState` 的文本提示追加「文件：<路径>（本次
> 会话有效）」；base64 照旧返回给有视觉能力的客户端。路径只在本次 provider 会话内
> 有效——sidecar 停止时 socket 目录整体删除。见 DEV-090。

相关：D75 任务分治（[30](30-supervisor-and-tasks.md)，工具只在任务面注册）、D89 设置目录（[38](38-conversational-settings.md)，开关条目）、D58 失败续跑与审批卡（[18](18-inline-setup.md)）、浏览器宿主（main serve `browser.*` 的 B 口先例）、D96 host-capabilities（[46](46-remote-control.md)）。

## 决策

- **D105 计算机操控**：
  1. **拆用 orca（MIT），三层对应搬运**：原生层 vendored 照搬（macOS Swift helper / Windows PowerShell / Linux Python，与宿主只有 unix socket / stdio JSON-line 协议边界，是 orca 全仓库里与宿主耦合最少、最可拆的部分）；TS 编排层移植进 `apps/desktop/src/main/computer/`（保持与 orca 相同的相对路径便于后续 diff 上游；解耦点仅 `@orca/process-host` 等少量工具函数）；orca 的 CLI 与 runtime RPC 层**不搬**（KepCup 用自己的 B 口 birpc 与工具体系）。上游以 vendored 快照固定，跟进走人工 diff 不自动同步；vendored 目录携带 `NOTICE.md`（来源、commit、MIT 声明，对齐插件 NOTICE 惯例）。**（2026-11-10 修订：不再 vendored；原生层改为 CuaDriver 上游二进制，TS 编排层与 core 工具面保留。）**
  2. **独立 helper .app 承载系统权限**（继承 orca 关键设计）：macOS 辅助功能（AX）与屏幕录制的 TCC 授权授给 `KepCup Computer Use.app`（bundle id `app.kepcup.desktop.computer-use`，G0 确认），不污染宿主应用；helper 无特殊 entitlement，经 Unix socket 与 main 通信，单会话互斥（并发第二个会话报 `CONTROLLER_BUSY`）。重命名、重签名，不直接复用 orca 产物。**（2026-11-10 修订：已删除独立 helper；CuaDriver embedded 模式的 TCC 归 KepCup 主应用。）**
  3. **能力宿主在 main 进程，core 经 B 口调用 `computer.*`**：镜像 browser 的「平台能力由 main serve 给 core」模式。main 负责 CuaDriver / sidecar 生命周期、权限状态检测与引导（仿 `sensor-permission.ts`）；core 不直接 spawn。理由：权限引导是 main 职责、core 保持平台无关；截图经 B 口的量级与 browser_screenshot 相同，可接受。B 口无此能力 → 工具不可用即拒调（对齐 `DeferredBrowserHostRpc`），并进 host-capabilities（desktop-only）。
  4. **工具面与 sidecar 方法一对一，粒度仿 browser 工具**：`computer_list_apps` / `computer_list_windows` / `computer_get_app_state` / `computer_click` / `computer_perform_action` / `computer_scroll` / `computer_drag` / `computer_type` / `computer_key` / `computer_paste` / `computer_set_value` / `computer_stop`（pressKey/hotkey 在工具层合一为 `computer_key`，sidecar 方法面不变；orca 的 selectText sidecar 未实现，P0 不暴露）。截图并入 `computer_get_app_state`（`screenshot` 参数）与各动作的可选返回，走 `ToolResult.images`；树文本复用输出截断。仅当「平台支持 + 设置开启 + helper 可用」时注册；**P0 仅任务 loop 注册**（重副作用能力，对话轮不需要），提示词规则进工具描述、不进常驻提示词、不新增技能。
  5. **审批与安全第一版做全**：新增 `ApprovalKind` `computer_control`，审批时长复用 once / conversation / bot 分档，**不设「永不问」档**；动作防重放对齐 orca / ZCode 验证过的语义——`ComputerActionVerification`（可能已下发）映射到 `ToolResult.outcome: 'uncertain'`，重试前必须先观察；`type` / `paste` / `set_value` 的文本参数标 `sensitiveParams`，不进审批卡明文与日志；粘贴走 orca 的剪贴板校验（防提示注入）；stop 三通道：模型 `computer_stop`、用户 renderer 常驻「停止操控」（main `ipcMain.handle` 直达 sidecar，不经 core）、sidecar 单会话互斥。**已知限制明示**：桌面级「用户正在手动操作」检测 v1 不做（技术上不可靠），靠审批档位与显式 stop 兜底；**权限被拒后绝不切换到 osascript / AppleScript / 系统事件等其他 UI 自动化技术**（写入工具描述与错误文案）。
  6. **设置目录一处开关 + 权限引导走设置页**：条目 `browser.computer-use`（group `browser`，anchor `computer-use`；条目增多再迁独立组），字段 toggle `enabled`，`store: { kind: 'settings', generic: true }`（顶层键 `computerUse.enabled`，默认关）+ `card: 'field-editor'`，`maxMode: 'user-only'`（安全开关，Bot 可出卡但宿主不采用 values，符合 D89 惯例），不进 `DIRECT_ITEM_IDS`。macOS 权限引导不做卡片：设置页 anchor 区块显示 helper 的 AX / 屏幕录制权限状态，一键打开对应系统设置 pane 并首次拉起 helper 注册 TCC（main 新增 `computer:permissions-status` / `computer:permissions-open` IPC，仿 sensor-permission）。
  7. **构建与分发跟随 KepCup mac 现有策略**：SwiftPM 按 arm64 / x64 分架构出包（不做 universal lipo，同 rg「平台私有二进制只打本机架构一份」）；`apps/desktop/scripts/build-computer-use-macos.mjs` 改造自 orca 构建脚本（重命名 / bundle id / icon / 签名）；release 用 Developer ID + runtime + timestamp + **helper 独立公证**（嵌入主包前单独 notarize，验收项），dev 用 Apple Development 身份；无有效签名身份时构建跳过 helper、能力整体不可用并明确报错（不静默降级）。electron-builder：helper 走 `extraResources`，sidecar 入口走 `asarUnpack`（`ELECTRON_RUN_AS_NODE` fork，对齐 stdio-proxy 先例）；pack-hooks 加「mac 包必须含 helper」校验。**（2026-11-10 修订：不再构建 Swift helper；改为 `fetch-cua-driver.mjs` 获取 pinned `CuaDriver.app`，上游签名禁止重签，pack-hooks 改为强制校验 CuaDriver + lock 文件。）**
  8. **平台分期**：P0 macOS（helper 需 macOS 14+，沿 orca 门控）；P1 Windows；P2 Linux（依赖 GNOME AT-SPI，KDE / 其他桌面明确报能力不可用）。能力集按平台经 `capabilities` 裁剪，工具描述不承诺跨平台一致。**（2026-11-26 三端启用修订：P1/P2 随 CuaDriver 上游三端运行时一并启用——原「Windows runtime.ps1 / Linux runtime.py 自研」路线已随 vendored 原生层删除；Windows 无系统授权概念，Linux 依赖桌面环境辅助功能（GNOME AT-SPI；Wayland 会话需要随包的 wayland-helper），真机冒烟状态见文末「三端启用」节。）**

## 1 调研结论摘要

### 1.1 orca computer-use 的三层构成（拆的就是这些）

| 层 | orca 位置 | 规模 | 与宿主的耦合 |
|---|---|---|---|
| 原生 helper | `native/computer-use-macos`（SwiftPM，18 文件 / ~6.2k 行 Swift；产物 `Orca Computer Use.app`，构建脚本 `config/scripts/build-computer-macos.mjs`，entitlements 为空 dict，release 签名 runtime+timestamp） | macOS | Unix socket + JSON-line；helper 独立 bundle 独立 TCC |
| | `native/computer-use-windows/runtime.ps1`（~1.4k 行，UIAutomation + Win32 P/Invoke，`-Serve` 常驻模式） | Windows | stdio JSON-line；**零第三方依赖** |
| | `native/computer-use-linux/runtime.py`（~1.5k 行，`gi.repository.Atspi`） | Linux | stdio JSON-line；依赖 GNOME |
| TS 编排层 | `src/main/computer/`（生产 ~5-6k 行，含测试 ~12k） | 全平台 | 出口仅 `@orca/process-host` 等 spawn 工具函数；`sidecar-client.ts` fork `computer-sidecar.js`（`COMPUTER_SIDECAR_ENTRY_FILENAME`，构建独立入口、asar.unpacked 解出） |
| 集成层 | `src/main/runtime/rpc/methods/computer.ts`（runtime RPC）+ `src/cli/specs/computer.ts` + `src/cli/handlers/computer.ts`（CLI）+ `skills/computer-use`（agent 技能文档）+ `src/shared/computer-use-runtime-types.ts`（206 行类型契约） | 薄 | 与 orca 自有 RPC / CLI 深绑，**不搬** |

sidecar 方法面（`computer-sidecar.ts` dispatch，树 diff 基线在 sidecar 进程内持有）：`capabilities` / `permissionsStatus` / `listApps` / `listWindows` / `getAppState` / `click` / `performSecondaryAction` / `scroll` / `drag` / `typeText` / `pressKey` / `hotkey` / `pasteText` / `setValue`。provider 选择在 `computer-provider-lifecycle.ts`：darwin / win32 / linux → `CuaDriverProviderClient`（2026-11-26 三端启用；其它平台返回 null）。

原 macOS 原生层的关键机制（稳定元素索引、后台输入注入、键盘安全、权限信任静置、会话所有权与连接鉴权、Unix socket 路径安全）随 P-B2 删除；CuaDriver 对应能力由上游实现，KepCup 只保留树 diff 与大树裁剪（祖先保留）。

### 1.2 拆出可行性结论（调研于 2026-10-31）

- **MIT**，允许改名、再签名、商用。
- **先例**：本机 ZCode（ZCode.app）已走过同一条路——`/Applications/ZCode.app/Contents/Resources/cua-helper/ZCode Computer Use.app`（独立 helper .app + 自建 broker + SDK 插件；错误码语义 `CONTROLLER_BUSY` / `actionSent` 防重放等可参照）。
- **KepCup 侧每层都有先例**：B 口 birpc serve 宿主能力（browser.*）、`ToolResult.images`、external agent spawn / utilityProcess.fork / stdio-proxy asarUnpack、`extraResources` + 分架构（rg）、`ApprovalKind` 枚举与审批分档、`ControlLease`（人机接管语义）、settings-catalog 五层接入、sensor-permission IPC、pack-hooks 硬校验。
- 详细对接点核对见执行文档 WP 各节。

## 2 总体架构

```
任务 run（core, pi 引擎）
  └─ computer_* 工具（packages/core/src/tools/computer-tools.ts，新）
       ├─ 审批：gateway ensureControlApproval（ApprovalKind 'computer_control'）
       └─ B 口 birpc（core → main，镜像 browser.* 的 serverMethods）
            └─ main（apps/desktop/src/main/computer/，移植自 orca）
                 ├─ sidecar-client ──fork──► computer-sidecar.js（独立构建入口，
                 │        Node IPC dispatch；asar.unpacked 解出 + ELECTRON_RUN_AS_NODE）
                 │        ├─ 树 diff 基线（ComputerTreeBaselines，sidecar 进程内）
                 │        └─ darwin: CuaDriverProviderClient ──unix socket──► CuaDriver.app
                 │                （embedded；TCC 归 KepCup 主应用）
                 └─ 权限状态检测 / 系统设置引导（sensor-permission 式 IPC，供 renderer）
```

数据流要点：

- **观察**：`get_app_state` 返回紧凑树文本（首次全量，之后对基线做增量 diff；大树按优先级裁剪、索引可跳号），可选同帧截屏（base64 PNG）；`elements()` 级全量树按需。
- **动作**：元素索引寻址优先（索引绑定最近一次观察，观察重排索引），坐标兜底（坐标只来自最近一帧截屏栅格，转换由 helper 内部完成）；动作结果带验证元数据（可能已下发与否）。
- **会话**：helper 单会话互斥；main 持有 sidecar 生命周期（空闲回收 / 退出清理，沿 orca 的 reaping 与 shutdown 处理）。

## 3 main 进程集成（WP2）

> **2026-11-10 修订**：原生 provider、权限 helper 与 desktop-script 分支已删除；
> 保留的是 sidecar / provider lifecycle（cua-only）/ 树 diff / 动作验证归一化 /
> 粘贴校验 / capabilities record。下面的移植清单保留为历史记录。

- **移植清单**（orca `src/main/computer/` → `apps/desktop/src/main/computer/`，保持文件名）：`sidecar-client` / `computer-sidecar` / `computer-provider-lifecycle` / `computer-snapshot-tree-diff` / `computer-action-verification-normalization` / `computer-{clipboard,sidecar}-paste-validation` / `runtime-client-error` / `macos-native-provider-*`（client / socket / transport / paths / availability / contract / line-buffer / process-reaping / startup-cleanup）/ `macos-computer-use-permissions*`（含 permission-status）/ `desktop-script-*`（win/linux，随 P1/P2 激活）。解耦点：`@orca/process-host` 的 `spawnProcess` / `windows-system-binary` 换成 KepCup 等价（`node:child_process` 薄封装）；orca `forked-child-entry-path` 换成 KepCup 的入口解析（asar.unpacked 约定同 stdio-proxy）；诊断日志对接 KepCup main 日志。
- **B 口 serverMethods**（core → main，控制面与数据面分离，main 保持薄）：`computer.invoke { method, params }`（method 白名单 = sidecar 方法面，透传）、`computer.capabilities`、`computer.permissionsStatus`、`computer.permissionsOpen`、`computer.stop`。core 侧由 `packages/core/src/start.ts` 装配（对齐 browser host 的可选注入与 `DeferredComputerHostRpc` 拒调）。
- **用户 kill switch 走 main 直达**：`ipcMain.handle('computer:stop')` + preload `window.kepcup`，不依赖 core（core 卡死也要能停）；托盘 / 输入坞入口见 WP5。
- **打包**：sidecar 入口进 `asarUnpack`，fork 用 `ELECTRON_RUN_AS_NODE=1`（对齐 stdio-proxy.mjs 先例）。sidecar 必须由 `scripts/build-computer-sidecar.mjs`（electron.vite.config.ts 的 `computerSidecarPlugin`）用 esbuild 打成**自包含单文件**（内联 `@kepcup/shared`、不拆 `./chunks/*`）：`app.asar.unpacked/out/main/` 向上解析看不到 `app.asar` 里的 chunk 与 node_modules，2026-12-17 0.6.22 的打包版曾因此 `computer sidecar exited with code 1`；pack-hooks afterPack 静态守卫 + Electron Node 模式真实 `import()` 冒烟防回归。

## 4 core 工具面（WP4）

| 工具 | sidecar 方法 | 关键参数 |
|---|---|---|
| `computer_list_apps` | listApps | — |
| `computer_list_windows` | listWindows | `app` |
| `computer_get_app_state` | getAppState | `app`、`window_id?/window_index?`、`query?`、`max_elements?`、`screenshot?`（默认 false） |
| `computer_click` | click | `app` + `element_index` 或 `x,y`、`mouse_button?`、`click_count?`、`modifiers?`、`return_state?` |
| `computer_perform_action` | performSecondaryAction | `app`、`element_index`、`action` |
| `computer_scroll` | scroll | `app` + 目标、`direction`、`pages?` |
| `computer_drag` | drag | `app` + 起止（索引或坐标） |
| `computer_type` | typeText | `app`、`text`（sensitive）、`element_index?` |
| `computer_key` | pressKey / hotkey | `app`、`text`（键或 `+` 弦）、`repeat?`、`hold_seconds?` |
| `computer_paste` | pasteText | `app`、`text`（sensitive）、`format?` |
| `computer_set_value` | setValue | `app`、`element_index`、`value`（sensitive） |
| `computer_stop` | （stop 会话） | `reason?` |

- **结果语义**：树文本进 `content`（超长走 `TOOL_OUTPUT_MAX_CHARS` 截断）；截屏进 `ToolResult.images`（模型不支持图像时按 `SCREENSHOT_OMITTED_NOTE` 惯例降级）；动作的 `ComputerActionVerification` 映射 `outcome`（未下发 → 正常；可能已下发 → `uncertain`，工具结果明示「先观察再决定重试」）。
- **scroll 没有可断言属性**：`computer_scroll` 没有 `focusedText` / `selection` / `value` 这类可读回的目标值，helper 投递后在 150–400ms 内重取一次快照（不带截图），用元素签名（role/title/label，**不含 frame**）配取整的窗口内 y 做指纹，比较滚动前后的布局：移动了也不报 `verified`（仍按 `synthetic_input` / `accessibility_action_unasserted`），位移写进 `actualPreview`；「读回明确说没动」才换像素单位（480pt/页）重试一次，仍没动 → `suspected_noop`；树重排导致可比样本不足 → `readback_unsupported`；AX `AXScroll*ByPage` 被接受但没动时回落到指针路径（`fallbackReason: accessibilityActionNoop`）。后台投递滚轮前必须先发一个带窗口戳的 `mouseMoved`（前台路径一直这么做），否则 pid 投递的滚轮不进目标窗口（`BackgroundInputTransport.scrollEvents`）。**（2026-11-10 修订：CuaDriver 只提供 `effect`/`evidence`，无布局指纹；滚动/拖拽保持 `unverified`（`synthetic_input` / `accessibility_action_unasserted`），不得报 `verified`。）**
- **注册与门控**：`buildResponseTools` 按条件装配——任务 loop、平台支持（B 口 capabilities）、`computerUse.enabled` 为真；否则整组不出现。工具描述承载用法规则（无障碍优先、观察-动作-再观察、索引寻址、坐标只取当前帧栅格、权限被拒不换技术、验证后才算完成），浓缩自 orca `skills/computer-use`。
- **错误**：`RuntimeClientError` 的 code 原样透传（`PERMISSION_DENIED` / `APP_NOT_FOUND` / `CONTROLLER_BUSY` / `STALE_STATE` …），工具层补人话与引导（如权限被拒 → 指设置页 anchor）。

## 5 审批与安全（WP4）

- 新 `ApprovalKind` `computer_control`（`packages/shared/src/domain/types.ts` 审批枚举扩展 + 审批卡文案 + 加入 `NEVER_AUTO_DECIDED`）。2026-12-31 口径：`auto` 档仍只建卡等用户；完全控制（`bypass`）档改为黑名单模式，`computer_control` 不再属于永不自动批准，按用户要求免卡自动批准（[13](13-permissions.md)「完全控制的黑名单模式」）。
- 授权范围：复用 once / conversation / bot 分档，默认 conversation（G0 确认）；同一 run 内首个 computer 动作前出卡。
- 敏感参数：`type` / `paste` / `set_value` 的文本在审批卡与日志脱敏（`sensitiveParams` 机制）；粘贴前过 orca 剪贴板校验。
- 防重放：`uncertain` outcome 的动作禁止引擎盲目重试（提示词规则 + 工具结果明示）；sidecar 单会话互斥兜底并发。
- 边界：web 页面内操作一律走 browser 工具（工具描述写明）；不支持全屏自由坐标操控（能力是「应用窗口级」），多屏 / 负坐标窗口观察沿用 orca 能力。

## 6 设置与权限引导（WP3 + WP5）

- settings-catalog 条目 `browser.computer-use`：fields `[toggle enabled]`、`write: write('user-only')`、`card: 'field-editor'`、`store: { kind: 'settings', generic: true }`（路径 `computerUse.enabled`）、`deepLink: settings/browser/computer-use`；按目录惯例补 contributions 适配器、渲染层卡片分支、`data-settings-anchor`、覆盖率测试（漏登记会挂 `settings-adapters-coverage.test.ts`）。
- 设置页 anchor 区块（独立「计算机操控」分区）：开关 + 宿主 TCC 权限状态（AX / 屏幕录制 / 直接采集，各自「已授权 / 未授权 / 未知」）+「打开系统设置」按钮 + 「检测截屏」按钮（`computer:permissions-probe-capture`：真抓一帧判断 macOS 26+ 直采可用性，未授权时就地显示 driver 原因，可能触发系统同意框）；状态与打开动作走 main 的 `computer:permissions-status` / `computer:permissions-open` IPC（P-B2：直接读 Electron `systemPreferences`；AX 触发系统提示，屏幕录制只开面板）。
- 权限未就绪时工具返回结构化 `PERMISSION_DENIED` + 引导文案，Bot 可用设置工具指路（deepLink）。

## 7 构建与打包（WP1 / WP5）

> **2026-11-10 修订**：本节的原生 helper 构建/打包流程已删除。当前流程：
> `apps/desktop/scripts/fetch-cua-driver.mjs` 获取 pinned `CuaDriver.app` →
> `electron-builder.yml` 的 `resources/cua-driver/darwin-${arch}` 与
> `resources/cua-driver.lock.json` → `pack-hooks.cjs` 强制校验 bundle / lock / 签名。
> `mac.signIgnore: ['/cua-driver/']` 禁止 electron-builder 重签上游产物；
> `afterSign` 在最终产物上再次校验可执行文件哈希与上游签名。
> 安装包每架构约 +60MB。

- vendored 目录（保持 orca 相对布局便于 diff 上游）：`apps/desktop/native/computer-use-macos/`（SwiftPM 原样）+ `NOTICE.md`（来源 URL、commit `55507b87`、MIT、修改说明）。Windows / Linux 原生目录随 P1 / P2 搬。
- 构建脚本 `apps/desktop/scripts/build-computer-use-macos.mjs`（改造自 orca `build-computer-macos.mjs`）：产物 `resources/computer-use/darwin-${arch}/KepCup Computer Use.app`；bundle id `app.kepcup.desktop.computer-use`；图标用 KepCup icns；签名身份解析沿 orca 逻辑（env 显式指定 > Apple Development（dev）> Developer ID（release）> 无身份则跳过并让打包校验报错）；release 加 `--options runtime --timestamp --entitlements`（entitlements 空 dict，随 KepCup 资源放置）。
- electron-builder.yml（mac 块）：`extraResources` 加 `from: resources/computer-use/darwin-${arch}` → `to: KepCup Computer Use.app`；`asarUnpack` 加 sidecar 入口；pack-hooks.cjs 加 mac 包 helper 存在性校验；公证流水线补「helper 先单独公证再嵌入」（验收用真公证构建验证）。
- CI：macOS runner 需 SwiftPM（脚本在非 darwin 直接 exit 0 的语义保留）；打包机无 Xcode 时 fail-fast。

## 8 分期、边界与风险

- **M1** helper + sidecar 独立冒烟（node 脚本直调 fork，不经 core）→ **M2** B 口 + core 工具端到端 → **M3** 审批 / 设置 / 权限引导 / stop UI → **M4** 打包公证 + 真机验收 + 收口。WP ↔ M 映射见执行文档。
- **P0 范围**：macOS arm64 + x64；任务 loop；12 个工具；conversation 默认审批档。
- **不做**（永不做或 P1+）：全屏自由坐标桌面操控；对话轮注册；「永不问」审批档；桌面级用户接管检测；AppleScript / 系统事件兜底路径；自动同步上游。
- **风险**：① 签名 / 公证是最大非代码成本——helper 无有效公证时 TCC 授权在升级后可能反复丢失，体验回退（缓解：CI 公证 + 验收项）；② 上游漂移——orca 每日发版，vendored 快照 + 人工 diff，协议（socket / stdio JSON-line）稳定则跟进成本低；③ 树过大 —— max_elements + 截断 + diff 已是 orca 成熟方案，但真机要测大应用（浏览器 / IDE）；④ Windows / Linux 在 P1 / P2 才验证，工作量估计不含返工。

> **2026-11-10 修订**：风险①（独立 helper 签名 / 公证）随 helper 删除而消失；
> 新增风险为 CuaDriver 上游签名 / AMFI、安装包体积（每架构约 +60MB）、TCC 归属变化
> （老用户需重新授权）与上游契约漂移（版本 pin + 季度吸收）。

## 9 三端启用（2026-11-26 修订）

用户确认启用 CuaDriver 的全平台能力，驱动产物随发行版安装包分发。上游同一 tag
（`cua-driver-rs-v0.46.1`，2026-12-04 起为 `cua-driver-rs-v0.73.0`，2026-12-06 起为
`cua-driver-rs-v0.73.1`，2026-12-16 起为 `cua-driver-rs-v0.76.2`，2026-12-31 起为 `cua-driver-rs-v0.90.0`）分发三端资产；
KepCup 侧改动集中在 provider 门控、分发链路与权限面板状态源，core / preload /
host-capabilities 本就平台盲，零改动。

### 9.1 平台事实与形态差异

| | darwin | win32 | linux |
|---|---|---|---|
| 上游资产 | `*.tar.gz`（CuaDriver.app bundle，AMFI 要求） | `*.zip`（运行时目录：`cua-driver.exe` + `cua-driver-uia.exe` + `cua_driver_sdk.dll` 等） | `*.tar.gz`（运行时目录：`cua-driver` + `libcua_driver_sdk.so` 等 + `wayland-helper/`；0.90.0 起不再带 `cua-cursor-theme`） |
| daemon 端点 | Unix socket（104 字节路径上限） | named pipe `\\.\pipe\kepcup-cua-<sha256(socket目录)前12位>`（Node `net` 与 unix socket 同 API；名字跨重启稳定供孤儿清理） | Unix socket |
| 系统授权 | TCC（AX / 屏幕录制 / 26+ 直采同意） | 无 OS 授权概念（UIA 开箱可用） | 依赖桌面环境：GNOME AT-SPI；Wayland 会话需随包 wayland-helper；部分桌面只在前台可用 |
| lock pin | 主二进制（bundle 内） | 主二进制 + uia helper + sdk dll | 主二进制 + 运行时根 pin 文件 |

### 9.2 改动面

- **门控**：`computer-provider-lifecycle.ts` 三端创建 provider；`cua-driver-paths.ts`
  按 OS 解析运行时（打包 `<resources>/cua-driver/<exe>`，dev
  `resources/cua-driver/<os>-<arch>/`）与 socket 端点（win32 走 pipe，跳过 0700/104
  字节语义）；能力合成传真实 `process.platform`；`pasteText` 弦按平台（darwin
  `cmd+v`，其余 `ctrl+v`）。
- **分发**：lock 新增 `win-x64|arm64` / `linux-x64|arm64` 四条目（同版本 0.46.1；
  2026-12-04 升版 0.73.0、2026-12-06 升版 0.73.1、2026-12-16 升版 0.76.2、2026-12-31 升版 0.90.0，六个资产同批更新，资产名与目录形态未变）；
  `fetch-cua-driver.mjs` 支持 `--os` + zip 解包（win 用 PowerShell
  Expand-Archive；MSYS tar 需 `--force-local`、用 cwd 替代 `-C`）；`dist.mjs` 按
  `--win/--linux` 目标 fetch；`electron-builder.yml` win/linux 平台块加
  `extraResources`（`to: cua-driver`，每包只含本 arch 一份）+ lock 随包；
  `pack-hooks.cjs` 三平台校验（win/linux 校验全部 pin 文件哈希 + linux 的
  wayland-helper 目录随包；codesign 仅 darwin）。
- **CI**：release.yml 的成品守卫步骤扩为三平台（win/linux 用
  `scripts/release/verify-cua-driver-package.mjs` 校验最终解包目录的 lock pin；
  codesign / TeamIdentifier 检查仍仅 mac）。
- **权限面板状态源**：win/linux 无 TCC——`computer-host.permissionsStatus` 改走
  sidecar 新方法 `permissionsStatus`（daemon `check_permissions`，embedded 只读），
  读不到如实报 unknown；「打开系统设置」按钮仅 darwin 渲染；「检测截屏」探针
  全平台保留（机制本就跨平台）。
- **文案**：catalog summary、设置页 hint、core `PERMISSION_DENIED` 引导均改为按
  平台表述（i18n 新增 `computerUseCapture` / `computerUsePermissionHintOther`）。

### 9.3 验证状态与遗留

- **Windows 真机（开发机，win-x64）已验证**：fetch/`--record` 全链路 + lock 全绿；
  编排冒烟 3/3（capabilities 握手 `platform: 'win32'`、listApps、stop 清理 daemon）；
  侧车探针确认 getAppState 真实 UIA 树（Notepad 36 元素）+ 真帧截图（~430KB PNG）、
  daemon `check_permissions` 经 sidecar `permissionsStatus` 方法可读。冒烟暴露并修掉
  四个 Windows 特有问题：
  1. 运行时目录候选扫描把「目录存在」当命中——`apps/`、仓库根必然存在，win/linux
     候选必须验证目录里**装有主二进制**（darwin 候选带 `.app` 后缀无此问题）；
  2. win32 目录前缀是 `win-<arch>`（lock / fetch / extraResources 键），不是平台
     枚举的 `win32-<arch>`；
  3. named pipe 的 `fs.existsSync` 恒 false（stat 抛错）——启动等待与孤儿清理改用
     真连一次的探针（带 500ms 超时防挂死），启动失败时回收 daemon 子进程避免
     「already running」卡死；
  4. 「检测截屏」探针结果被状态源覆盖——非 darwin 的 permissionsStatus 直接读
     daemon verdict，而 `screen_recording_capturable` 在 Windows 上不可靠（报
     unknown 的同时真帧采集成功），导致探针后状态行停在「未知」。修法：真帧自检
     的结论（granted / not-granted）缓存进 `#directCapture` 并优先于 daemon
     verdict（与 darwin 的缓存合并语义对齐）。
- Windows 平台差异备忘：driver 上报的应用名带 `.exe` 后缀（`Notepad.exe`）；
  `check_permissions` 在 Windows 上报 `accessibility/screen_recording: false`——
  Windows 没有 OS 授权概念、上游平台 crate 也没有对应检测物（实测报 false 的同时
  UIA 与真帧截屏都可用），**设置页据此在 win 上整行隐藏「辅助功能 / 屏幕录制」**
  （保留可用性 + 检测截屏的真实自检，提示文案按平台改写；darwin 是 TCC 真状态、
  linux 保留——GNOME AT-SPI 是真实依赖）；同一用户下并发第二个 daemon 会启动失败
  （exit 1，疑似上游单实例锁）——KepCup 单实例拓扑下不出现。
- win-arm64 / linux 仅代码 + CI 打包链路就位，**真机冒烟待后续**（风险④顺延）；
  冒烟清单需含：`normalizeCuaClickAction` 的动作词表核对——现有映射是 macOS AX
  风格（press/show_menu/pick/confirm/cancel/open），若 win（UIA）/ linux 树的
  actions 词表不同，`computer_perform_action` 会以可行动的 `action_not_supported`
  拒绝（不静默），届时按 driver 实际词表扩充映射：
  Linux 需 GNOME / X11 桌面实测（AT-SPI 可用性、wayland-helper 安装脚本、部分
  桌面只前台可用）。
- snap/flatpak 沙箱对 daemon spawn 的限制未验证（AppImage/deb/rpm 为主要目标）；
  sandboxed 场景若 spawn 失败按「provider 不可用」如实报错，无静默降级。
- 安装包体积：win/linux 各架构运行时目录约 +40–60MB（含 sdk dll / node runtime），
  release note 写明。

### 9.4 升版 0.73.0（2026-12-04）

0.46.1 → 0.73.0（跨 27 个 minor）。结论：**纯版本升级，适配层零改动**，只回填 lock 与文档。

- **工具面**：唯一 affecting breaking 是 0.48.0 删除 `escalate_session` / `get_session_state`
  （已弃用，适配层从未调用）；新增 `agent_display` / `browser_motion_policy` /
  `set_agent_cursor_badge` 均在浏览器 / 光标面，不在 KepCup 工具面。我们使用的 14 个工具
  输入 schema 纯加法（`ui_tree_revision` / `locked_input` / `literal` / `delivery_mode`），
  无字段删除、改名、类型或 required 变化。
- **输出面**：`check_permissions` / `list_apps` / `list_windows` / `get_window_state` 顶层字段
  一致（新增 `parent_pid` / `responsible_*` / `observations` / `ui_tree_revision` 为加法）；
  动作 `structuredContent`（`effect` / `route` / `evidence` / `delivery` / `summary` / `hint` /
  `next_call`）与 refused 结构一致，仅 `summary` 文案加了「Sent, effect not verified:」前缀
  （KepCup 只按 `effect` / `route` / `evidence` 判定 verification，不受影响）。
- **树文本**：上游「keep named macOS accessibility groups in the tree」后，`tree_markdown`
  保留无索引命名分组行（如 `AXGroup (Notifications alt+T)`）。KepCup 的整形器本就把无索引行
  挂在上一元素下（`computer-use-tree-text.ts` 契约），无需处理；`max_elements` 现在同时
  计入这些分组行，等价于「每快照可用索引元素略少」，`truncated` 语义不变。
- **权限模型**：0.73 的 `serve` 新增 `--permission-mode`（standard / bounded / unrestricted）、
  `--capability-manifest` 等 flag；KepCup 不传，仍走默认 `standard`（与 0.46 行为一致，
  AX / 合成输入 / 剪贴板工具都不需要额外 approval）。session 标签仍是生命周期元数据、
  不是授权凭证；`session_end` 之后同 transport 的调用会被拒到 `start_session`（客户端不调用
  `sessionEnd`）。`stale_revision` / `target_changed` 只在显式传 `ui_tree_revision` 或
  `set_config` 的实验 guard 下出现，默认路径不触发，错误映射表无需新增条目。
- **协议版本**：上游 SDK 的 daemon contract version 0.8.0 → 0.9.0（新 CLI 会拒绝连旧
  daemon）。KepCup 是原始 JSON-line 客户端、不校验该版本；双版本 daemon 同帧实测均正常。
  升级路径安全：新二进制 `stop --socket` 能关掉旧 daemon（实测 exit 0、socket 清理干净）。

### 9.5 升版 0.73.1（2026-12-06）

0.73.0 → 0.73.1（patch）。结论：**纯补丁升级，适配层零改动**，只回填 lock 与文档。

- **上游 release**：`cua-driver-rs-v0.73.1`（2026-12-05T00:29Z）。GitHub 仍标
  `prerelease: true` 是上游 monorepo 惯例（说明写明 SemVer 即稳定版）；npm
  `@trycua/cua-driver` 的 dist-tag `latest` = 0.73.1。唯一变更是 macOS `launch_app` 为
  启动的应用显式构造用户环境（`HOME` / `USER` / `LOGNAME` / `SHELL` / `PATH` / `TMPDIR` /
  locale，PR #9196），避免 driver 以私有 `HOME` 运行时被启动的应用（如 Safari）把用户数据
  写到 driver 的私有目录。KepCup 适配层不调用 `launch_app`，工具面 / 输出结构 / 错误码零变化。
- **资产与 lock**：六个平台资产名与 sha256 与官方 `SHA256SUMS` 一致（darwin-arm64
  `6db284…`、darwin-x64 `88f4d8…`、win-x64 `e6108a…`、win-arm64 `a2863f…`、linux-x64
  `b87f1b…`、linux-arm64 `d09120…`）；`--record` 回填 files；`LICENSE.md` 未变，
  `licenseSha256` 不动。darwin 仍是 universal `CuaDriver.app`（TeamIdentifier
  `YCK386LBJ7`、CFBundleShortVersionString 0.73.1、`codesign --verify --strict` 通过）；
  win / linux 运行时根文件集合与 0.73.0 相同。
- **契约**：上游 tag diff 只涉及 `libs/cua-driver/rust/crates/platform-macos/src/apps/`
  （`launch_env.rs` 新增、`nsworkspace.rs` / `mod.rs` 接线）；14 个在用工具 `describe` 与
  `list-tools` 输出与 0.73.0 逐字节一致。
- **验证**：desktop computer 定向 159 passed / 1 skipped；live 真机闭环（0.73.1 二进制）
  通过——listApps → listWindows → 快照（含截图）→ `typeText` → `setValue` → `click`（按索引）
  → 再观测；desktop typecheck 0 error（svelte-check 仅既有 warning）。
- **未做**：win / linux 真机（无环境）；打包产物签名 / 公证链复核（release.yml 守卫未变，
  未本地跑 dist）。

### 9.6 升版 0.76.2（2026-12-16）

0.73.1 → 0.76.2（跨 3 个 minor）；中间还有 0.73.2–0.73.7 与 0.76.1 的修复版本。
结论：**纯版本升级，适配层零改动**，只回填 lock 与文档。

- **上游版本**：npm `@trycua/cua-driver` 的 dist-tag `latest` = 0.76.2；GitHub release
  `cua-driver-rs-v0.76.2`（2026-12-15T01:58Z）。0.76.3 的 GitHub release（04:37Z，修
  macOS Open panel 字段按键归属）已发布但 npm 未发布，0.76.4 只有 tag 没有 release，
  因此按跨通道确认的 0.76.2 升级。变更均为平台修复 / 弹窗安全行为：capture approval
  读 account home（#9238）、限时 macOS 采集同意读取（#9143）、CDP 帧消息预算（#9252）、
  私有 worker 关闭兜底（#9268）、`get_guide` 结构化结果（#9269）、弹窗所属窗口命名
  （#9271）、owned dialog 的 window_id（#9277）、KWin keep-groups 只传 Podman（#9626）、
  SDK 宿主 `launch_app`（#9623）、Linux 无 ScreenReaderEnabled 时仍设 IsEnabled（#9624）、
  macOS Open/Save sheet 按键发往绘制服务（#9631）。
- **资产与 lock**：六个平台资产名与 sha256 与官方 `SHA256SUMS` 一致（darwin-arm64
  `0537e6…`、darwin-x64 `743033…`、win-x64 `cbc89f…`、win-arm64 `c9cc5e…`、linux-x64
  `9f65db…`、linux-arm64 `142642…`）；`--record` 回填 files（darwin 主二进制 `788323…`，
  两架构同 universal 哈希；win 8 / linux 7 个运行时根顶层普通文件，集合与 0.73.1 相同）。
  LICENSE.md 未变（`c07792…`），`licenseSha256` 不动。darwin 仍是 `CuaDriver.app`
  （两架构 TeamIdentifier `YCK386LBJ7`、CFBundleShortVersionString 0.76.2、`codesign --verify --strict`
  通过）。
- **契约**：工具清单与 0.73.1 逐行一致（仅 `list-tools` / `describe` 输出开头多一行
  telemetry 默认开启提示横幅）；14 个在用工具 `describe` 的 input_schema 逐字段一致（仅
  `get_window_state.timeout_ms` 描述文本变化）。描述 / 行为变化：`click` / `right_click` /
  `press_key` / `set_value` 在后台遇到被其他应用窗口遮挡的弹窗 / 菜单时，以
  `background_unavailable`（`popup_menu_would_raise_window` / `context_menu_would_raise_window`）
  拒绝，不再打开会抬升窗口的菜单；SwiftUI 菜单按钮仅在用户输入空闲后发送，8s 仍忙返回
  `user_busy`；`get_window_state` 的 `window_id_not_found` 附带 `stale_pid_alive`，新增
  `ax_host_window_id` / `app_unresponsive` 降级线索；`set_value` 新增 `popup_route:"type_select"`
  / `user_disturbance`（纯加法）。`background_unavailable` 已有映射；`user_busy` 走未知码兜底
  `accessibility_error` 并把原始码写入 message，不误报为 INTERNAL；适配层零改动。宿主
  spawn 的 daemon 环境本就设置 `CUA_DRIVER_RS_TELEMETRY_ENABLED=0` / `CUA_DRIVER_RS_UPDATE_CHECK=0`。
- **验证**：lock 完整性测试 5 passed；computer 定向 159 passed / 1 skipped；live 真机闭环
  （`KEPCUP_CUA_DRIVER_BIN` 指向 0.76.2）通过——listApps → listWindows → 快照（含截图）→
  `typeText` → `setValue` → `click`（按索引）→ 再观测；desktop typecheck 0 error。
- **未做**：win / linux 真机（无环境）；打包产物签名 / 公证链复核（未本地跑 dist）；
  0.76.3（npm 未发布）与 0.76.4（tag 无 release）未纳入。

### 9.7 升版 0.90.0（2026-12-31）

0.76.2 → 0.90.0（跨 14 个 minor，中间有 0.79 传输层、0.88 CLI 精简、0.89 ExcludedAppsPolicy 等）。
结论：**破坏性升级——上游移除 3 个在用工具（`double_click` / `right_click` / `hotkey`），需适配层改造 + 单测更新**。

- **上游版本**：npm `@trycua/cua-driver` dist-tag `latest` = 0.90.0；GitHub release
  `cua-driver-rs-v0.90.0`（2026-12-30T16:37Z，仍标 `prerelease: true` 是上游 monorepo 惯例）。
  release notes：新增 OS 默认/首选应用发现（#11439），修复 macOS Open/Save 面板探测、WinUI
  菜单首次点击、锁屏下输入准入性能与缓存（#11411 / #11432 / #11446 / #11448 / #11468）。三个
  移除工具是 0.76.2 → 0.90.0 区间累积的契约变化（0.90.0 `describe` 报 `Unknown tool`）。
- **资产与 lock**：六个平台资产名与 sha256 与 GitHub release digest 一致（darwin-arm64
  `7a0dd7…`、darwin-x64 `6d9f04…`、win-x64 `b0b3d7…`、win-arm64 `89ace4…`、linux-x64
  `da9faa…`、linux-arm64 `4bd694…`）；darwin 仍是 universal `CuaDriver.app`（两架构主二进制
  同哈希 `d7673c…`、TeamIdentifier `YCK386LBJ7`、CFBundleShortVersionString 0.90.0，
  `codesign --verify --strict` 通过）。**运行时根文件集合变化**：win / linux 不再带
  `cua-cursor-theme(.exe)`（win 8→7 个 pin、linux 7→6 个 pin）；`THIRD_PARTY_NOTICES.md`
  哈希变化，`LICENSE` / `licenseSha256` 未变（`c07792…`）；linux 仍带 `wayland-helper/`。
  `cua-driver-lock.test.ts` 的 linux 必备文件清单同步去掉 `cua-cursor-theme`。
- **契约（0.90.0 `describe` + 临时 daemon 实测）**：
  - 移除 `double_click` / `right_click` / `hotkey`（`call` 报 `Unknown tool: …`）。
  - `click` 新增 `button`（`left|right|middle`）与 `count`（左键 1–3 次，默认 1），像素与
    元素寻址都生效（token 右键走 `AXShowMenu`；双击在元素支持时走 `AXOpen`，否则元素
    中心）；带修饰键的点击字段叫 `modifier`（数组）且需 `foreground`（KepCup 仍拒绝，不
    静默丢修饰键）。`action` 可选值扩到 `show_alternate_ui` / `show_default_ui`（未使用）。
  - `press_key` 支持 `key` + `modifiers`（数组：cmd / shift / option(alt) / ctrl / fn）或
    单串 `"cmd+c"`。
  - `drag` 新增 `path`、`from_*` / `to_*` 不再必填（KepCup 仍传四点）；`get_window_state`
    去掉 `capture_mode` / `max_dimension`（改用 `max_image_dimension`，KepCup 本就传它）、
    `click` 去掉 `from_zoom`（均未使用）；`scroll` / `type_text` / `set_value` /
    `clipboard_write` / `list_windows` / `list_apps` / `check_permissions` 在用参数不变。
- **适配层（`cua-driver-actions.ts`，对外方法名与参数不变）**：
  - `click`：`mouseButton` right / middle → `click{button}`；`clickCount > 1` → `click{count}`
    （上游上限 3，更大的 clickCount 按 3 次下发）；单击保持裸 `click`；`actionName` 沿用
    `right_click` / `double_click`。中键多击不再落进双击分支（旧分支顺序行为）。
  - `hotkey`：`parseHotkeyKeys` 换成 `parsePressKeyChord`——和弦拆成 `key`（小写）+
    `modifiers` 数组；修饰键别名归一（`cmd` / `command` / `meta` / `super` / `win` → `cmd`，
    `cmdorctrl` / `commandorcontrol` 按平台 cmd 或 ctrl，`ctrl` / `control` → `ctrl`，
    `alt` / `option` / `shift` 原样）、去重；`repeat` 仍循环调用。
  - `pasteText`：`clipboard_write` + `press_key{key:'v', modifiers:[cmd|ctrl]}`，验证语义
    不变（恒 `unverified/clipboard_paste`）。
- **验证**：`cua-driver-lock.test.ts` + `cua-driver-provider.test.ts` 65 passed；computer 定向
  165 passed / 1 skipped（live 测试需 `KEPCUP_CUA_DRIVER_BIN`）；pack-hooks +
  computer-contracts 59 passed；desktop typecheck 0 error。live 探针（0.90.0 darwin-arm64
  临时 daemon、独立 socket，不连用户 daemon）：`list_apps` / `list_windows` /
  `check_permissions` / `get_window_state`（`tree_format:'both'`，返回 `snapshot_id` 与
  `elements`）正常；`double_click` / `right_click` / `hotkey` 报 `Unknown tool`；
  `click{count:2}` / `click{button:'right'|'middle'}` / `press_key{key,modifiers}` 被 0.90.0
  接受（不存在的目标得到运行时拒绝而非参数错误）。
- **未做 / 风险**：运行中的 daemon 仍是旧二进制，**需重启应用才切到 0.90.0**；未跑 live 全闭环
  （`cua-driver-provider.live.test.ts` 会起 TextEdit 并实点/实键，未在用户桌面执行）与打包 /
  公证复核；win / linux 无真机（0.79 传输层、0.88 CLI 精简、0.89 ExcludedAppsPolicy 只能真机
  复核）；真实 Electron 内容区的多击 / 右键 / 组合键行为未在真机验证。
