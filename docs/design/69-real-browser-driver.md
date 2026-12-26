# 69 真实浏览器可选驱动（Chrome MV3 扩展 + 本地 relay）

> 状态：已实现最小闭环（默认关闭；内置 Electron BrowserHost 为默认驱动，行为不变）。
> 相关：`docs/design/14-models-and-browser.md`（内置浏览器 / 网络规则）、`infra/chrome-extension/README.md`（扩展加载步骤）。

## 1. 目标与取舍

用户拍板「先修内置继承 + 真实浏览器可选接入」：第一阶段把内置 `BrowserHost` 的页面提升到
Bot 级完成跨任务继承；本阶段新增**可选的**真实浏览器驱动，用来复用用户真实 Chrome 的登录态，
同时保留内置驱动的完整安全边界作为默认路径。

- 默认仍是内置 Electron `BrowserHost`（9 个 `browser_*` 工具语义、快照 / 三态 outcome /
  任务租约 / 下载隔离 / web 监看 / 网络 fail-closed 全部不变）。
- 设置 → 浏览器 → 「真实浏览器（可选）」打开后，core 把交互类 `browser.*` 调用路由到
  `realBrowser.*`（main 进程实现，经本地 loopback relay 与已配对扩展通信）。
- 真实浏览器路线参考 OpenCode Browse 形态：Chrome MV3 扩展 + 桌面本地 relay + 扩展内
  `chrome.debugger` 执行 CDP。原因是 Chrome 136+ 对默认 profile 禁用
  `--remote-debugging-port`；扩展内 `chrome.debugger` 不需要用户启动调试端口、不换浏览器。

## 2. 架构

```
core 工具层 (packages/core/src/tools/browser.ts，9 个 browser_* 不变)
  └─ BrowserHostRpc 门面 (packages/core/src/browser/facade.ts)
       ├─ 内置驱动: browser.*            → apps/desktop/src/main/browser-host.ts (Electron WebContentsView)
       └─ 真实驱动: realBrowser.*        → apps/desktop/src/main/real-browser-host.ts
             ├─ RealBrowserRelay（本地 WS server，仅 127.0.0.1 随机端口）
             └─ Chrome MV3 扩展（infra/chrome-extension/，扩展内 chrome.debugger）
```

### 2.1 驱动选择与设置

- 设置项：`browser.real-driver`（设置目录条目，`group: 'browser'`，全局，`write: user-only`，
  `store.generic: true` 走通用标量适配器）：
  - `browserRealEnabled`（平铺顶层布尔，默认 `false`）：安全开关。
  - 不再提供域名白名单：真实浏览器放行所有公网域名，仍走内置网络规则（DNS fail-closed，
    内网 / 链路本地 / 云元数据拦截，loopback 仅绑定 workdir 的对话可访问）。
- 卡片：`apps/desktop/src/renderer/src/lib/features/settings/BrowserRealSection.svelte`
  （设置页 `browser` 分区锚点 `browser-real` + 对话内设置卡 `card: 'browser-real'`），
  含开关、安装浏览器扩展按钮、本地 relay 状态 / 扩展在线信息、生成一次性配对码、重置配对、风险提示。
  「安装浏览器扩展」经系统浏览器打开扩展包下载地址（R2 `updates.kepcup.com`，Edge 商店审核通过后改为 Edge 商店地址；扩展 ID 见 §2.4）。
- 路由：core `start.ts` 在 settings 就绪后调用 `services.browserRpc.configureDriver(...)`；
  `DeferredRpc` 每次调用实时读设置：
  - 交互方法（ensurePage / navigate / snapshot / click / type / press / scroll / screenshot /
    back / close / setNetworkContext）开启时映射为 `realBrowser.<name>`，否则保持 `browser.<name>`；
  - `fetchText`（W7 网页监看后台取正文）固定走内置宿主（`browser.fetchText`）；
  - `clearBotData` / `closeBotPages` / `clearProfileData` 两个驱动都尽力清理（主驱动失败才报错）。
- 控制面：app RPC `browserReal.status` / `browserReal.createPairing` / `browserReal.resetPairing`
  → core bindings → 端口 B `realBrowser.relayStatus` / `realBrowser.createPairing` /
  `realBrowser.resetPairing`。状态接口不返回 token 或配对码。
- 每 Bot 覆盖：本阶段**只有全局开关**（未新增 Bot Profile 字段与迁移）。
  取舍：真实 Chrome 共用同一 profile / 登录态，按 Bot 切换驱动意义有限，且减少 Profile 迁移面；
  后续若需要按 Bot 灰度，可在 `botRuntimeSchema` 加 `browser_driver: '' | 'builtin' | 'real'`。

### 2.2 本地 relay 与配对（`apps/desktop/src/main/real-browser-relay.ts` / `ws-server-lite.ts`）

- 仅监听 `127.0.0.1` 的随机端口（`LocalWsServer` 手写最小 RFC6455 服务端，不引入 `ws` 依赖；
  4 MiB 消息上限；拒绝非 loopback 来源与 `http(s)` 网页 Origin，只接受无 Origin / 
  `chrome-extension://` / `moz-extension://`）。relay 按需启动（首次配对 / ensurePage / 状态查询
  不启动监听，`createPairing` / `ensurePage` 时才 `listen`）。
- 两层鉴权：
  1. 一次性配对码 `kepcup-<port>-<16位hex>`，5 分钟 TTL、用一次即作废；用户在设置卡点
     「生成配对码」，粘贴到扩展弹窗。
  2. 配对成功签发 32 字节随机 token 发给扩展（只此一次，扩展存 `chrome.storage.local`）；
     桌面磁盘只存 `sha256(token)` 到 `<sessionDataRoot>/real-extension.json`（0600 权限，
     `~/.kepcup/browser/real-extension.json`），不落明文；重连用 token 常量时间比对。
- 单一活动扩展连接：新认证连接替换旧连接；断开时 fail 所有挂起请求；`resetPairing`
  删除 token 哈希、断开连接、作废配对码。
- 协议：`auth` / `auth_ok`；桌面→扩展 `{type:'req', id, method, params}` / 扩展回
  `{type:'res', id, ok, value|error}`；扩展→桌面请求（仅允许 `net.decide`）；事件
  `{type:'event', method, params}`（`page.navigated` / `tab.state` / `page.closed`）；
  `ping`/`pong` 保活。日志与状态不回显 token / 配对码。

### 2.3 真实浏览器驱动（`apps/desktop/src/main/real-browser-host.ts`）

- 与内置 Host 对齐同一组 `browser.*` 语义，核心逻辑复用内置驱动的纯函数：
  - 动作流程与三态 `phase`：`browser-actions.ts` 的 `clickAction` / `typeAction` /
    `pressAction` / `scrollAction` / `backAction` / `axStateDigest`，`PageOps.send` 经 relay
    转发 `cdp` 命令给扩展的 `chrome.debugger.sendCommand`；
  - 快照：扩展返回 AX 树（裁剪为 `nodeId/ignored/role/name/value/properties/backendDOMNodeId`），
    宿主用 shared 的 `buildSnapshotSummary` 生成元素 / refs / 文本与 `stateDigest`，ref 指纹
    `{backendNodeId, role, name}` 与预检逻辑同内置；
  - 每 Bot 单页面状态（`bot:{botId}`），`PageOperationQueue` 等价串行队列 + core 任务租约；
  - 用户接管（handoff）：扩展弹窗「暂停 Bot」→ `tab.state {botId, paused:true}`；暂停期间
    交互动作抛 `BROWSER_USER_CONTROL`（与内置用户接管同错误码），`ask_user` 提示用户在扩展
    弹窗手动完成登录 / 验证码后点「恢复 Bot」。`browser_snapshot` / `browser_screenshot`
    仍可用。
- 扩展标签页归属：每 Bot 一个受控标签页（`chrome.tabs.group` + 标题 `KepCup Bot`）；
  不同 Bot 各自独立标签页；不共用 tab。弹窗可「改用当前标签页」把用户当前 tab 借给某 Bot
  （原受控 tab 关闭），或「归还标签页」（detach debugger + ungroup，保留标签页）。
- 下载：`ensurePage` 传入的 `downloadsDir`（core 已按 run 子目录隔离）经 relay 到扩展，
  用 CDP `Page.setDownloadBehavior {behavior:'allow', downloadPath}` 落到受控目录；
  宿主拒绝相对路径。

### 2.4 Chrome MV3 扩展（`infra/chrome-extension/`）

- `manifest.json`：MV3，`permissions: debugger / tabs / tabGroups / storage / alarms`，
  `host_permissions: http://127.0.0.1/*`，`icons` / `action.default_icon` 指向
  `icons/icon{16,32,48,128}.png`（由 `scripts/generate-extension-icons.mjs` 从桌面品牌图标复制），
  service worker + popup，无内联脚本（符合 MV3 CSP）。
- `service-worker.js`：连 `ws://127.0.0.1:<port>`、鉴权与自动重连、保活 ping；按 Bot 管理
  标签页与 `chrome.debugger` attach/detach；CDP 方法白名单（DOM / Accessibility / Runtime /
  Input / Page 的已用方法，拒绝任意方法）；`Fetch.enable` 拦截 `http://*/*` 与 `https://*/*`
  请求，暂停后向桌面端 `net.decide` 判定，拒绝则 `Fetch.failRequest(BlockedByClient)`；
  AI 导航被拦截时宿主得到 `BROWSER_BLOCKED` + 原因文案。
- `popup.html` / `popup.js` / `popup.css`：配对码输入、连接状态、受控标签页列表 +
  暂停 / 恢复 Bot、改用当前标签页、归还、关闭；显示限制提示。
- 扩展 ID：`manifest.json` 的 `key`（`infra/chrome-extension.pem` 对应公钥）固定为
  `dadnflioflaefjdeafmlbojpdpffojij`，本地打包 CRX 与用同一 key 上传商店
  都得到这个 ID（`@kepcup/shared` 的 `REAL_BROWSER_EXTENSION_ID` / 商店详情页地址）。
  当前只上架 Microsoft Edge 加载项商店（Chrome 商店暂缓）；上架 zip 由
  `scripts/pack-extension.mjs` 生成（manifest 为根，只带运行时文件，输出到 gitignore 的
  `release-extension/`）。
- 安装方式：Chromium 禁止应用 / 网页静默安装第三方扩展，系统策略（`ExtensionInstallForcelist` /
  External Extensions）需要管理员权限且商店外扩展会被拦截，因此设置页只提供跳转按钮：
  Edge 商店审核通过前打开 R2 上的扩展包下载地址（`@kepcup/shared` 的
  `REAL_BROWSER_EXTENSION_DOWNLOAD_URL`，`updates.kepcup.com/browser-extension/` 下，
  手工上传；扩展升版时同步更新该常量），用户解压后在 `edge://extensions` 开发者模式
  「加载解压缩的扩展」安装；审核通过后改为打开 Edge 商店地址（替换该常量；Chrome 商店
  占位地址见 `REAL_BROWSER_EXTENSION_STORE_URL`）。本地开发也可直接加载已解压的
  `infra/chrome-extension/`。

## 3. 安全基线与已知限制（如实说明）

| 项 | 内置驱动 | 真实驱动（本实现） |
|---|---|---|
| 网络拦截 | Electron session `onBeforeRequest`：DNS fail-closed（内网 / 链路本地 / 云元数据拦截；loopback 仅绑定 workdir 的对话可访问） | 扩展 `Fetch.requestPaused` 暂停页面 http/https 请求 → 桌面端 `decideRealBrowserRequest`（同一 `HostDnsResolver` + `decideBrowserRequest` fail-closed；放行所有公网域名）→ 拒绝则 failRequest。**限制**：service worker 发出的请求不经页面目标 Fetch 域，不在拦截范围；ws/wss 等非 http(s) 请求不经此拦截（与内置只拦截 http/https 一致） |
| 下载 | 受控下载目录（按 run 子目录） | `Page.setDownloadBehavior` 落到同一受控目录；**限制**：部分 Chrome 版本可能在页面目标上拒绝该 CDP 方法，失败被忽略（不阻断操作，下载仍落 Chrome 默认目录）——待真机验证 |
| 站点权限 | session 全部拒绝（摄像头 / 麦克风 / 通知等） | **无法全局拒绝**：真实 Chrome 使用用户自身站点权限设置；风险提示已写明 |
| Bot 隔离 | 每 Bot 独立 `persist:bot-{botId}` 分区，共享资料显式选择 | **无每 Bot Cookie / 存储隔离**：同一真实 Chrome profile 共享登录态（这是复用真实登录态的前提与代价）；仅标签页按 Bot 归属隔离 |
| 用户接管 | 查看窗口 + ControlLease 自动接管 / 交还 | 扩展弹窗显式「暂停 Bot / 恢复 Bot」；暂停期间动作返回 `BROWSER_USER_CONTROL`；**无自动检测**用户在标签页里的操作 |
| 网页监看 `fetchText` | 隐藏后台页（独立 `bg:` key、不改 Bot 页） | **固定走内置宿主**（不路由到真实驱动） |
| 共享浏览器资料 / 数据清理 | 按 partition 清 storage / 缓存 / 目录 | `clearBotData` / `closeBotPages` / `clearProfileData` 只关闭归属标签页并清宿主状态；**不能清空真实 Chrome 的 cookie / storage**（按 profile 删除会伤及用户全部网站） |
| 权限 / 审批 / 污点 / 三态 outcome | 工具层统一 | 工具层（core `browser.ts`）完全复用：审批卡、污点 egress 门、无进展熔断、ref 指纹、`outcome` 三态与 phase 不变 |
| 默认关闭 | 默认 | 默认关闭；user-only 安全开关；启用 + 配对均有风险提示 |

## 4. 启用与回退步骤

1. 在 KepCup 设置 → 浏览器 → 真实浏览器（可选）点「下载浏览器扩展」下载 zip 并解压
   （Edge 商店审核通过后改为直接打开商店详情页安装；也可在 Edge / Chrome / Brave 打开
   `edge://extensions` / `chrome://extensions` → 开发者模式 → 加载已解压的扩展 →
   选择解压后的文件夹或仓库 `infra/chrome-extension/` 目录）。
2. 回到设置卡点「生成配对码」（默认关闭时也可先生成），在扩展弹窗粘贴配对码完成配对。
3. 设置卡打开「启用真实浏览器」；之后 `browser_*` 工具走真实驱动。
4. 回退：关闭开关立即回到内置驱动（已打开的受控标签页与内置页面互不影响）；弹窗「归还标签页」
   或设置卡「重置配对」可撤销扩展配对。

## 5. 测试

- `packages/shared/test/unit/real-browser-net.test.ts`：设置目录条目（仅开关）、请求判定基线。
- `packages/core/test/unit/browser-driver-router.test.ts`：开关路由、fetchText 固定内置、
  清理双驱动、控制面转调、开关失败回落内置。
- `apps/desktop/src/main/real-browser-net.test.ts`：DNS fail-closed 判定（无域名白名单）。
- `apps/desktop/src/main/real-browser-relay.test.ts`：本地 loopback 监听、配对码 TTL /
  一次性、token 哈希落盘、重连、reset、协议往返（真实 WebSocket）。
- `apps/desktop/src/main/real-browser-host.test.ts`：模拟扩展端到端测试 ensurePage /
  snapshot ref / 网络判定回问 / 暂停时 `BROWSER_USER_CONTROL` / 清理。
- `apps/desktop/src/main/real-browser-extension.test.ts`：MV3 manifest / 图标（存在且尺寸匹配）/ CSP（无内联脚本）/
  脚本语法校验、`key` 推导的扩展 ID 与固定 ID 一致。
- `apps/desktop/src/renderer/src/lib/features/settings/browser-extension.test.ts`：扩展包下载地址（Edge 上架前）与打开链路。
