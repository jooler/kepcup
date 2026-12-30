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
             ├─ RealBrowserRelay（本地 WS server，仅 127.0.0.1；持久端口 → 固定候选端口段）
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
  含开关、「从 Edge 扩展商店安装」按钮、本地 relay 状态 / 扩展在线信息、生成一次性配对码、重置配对、风险提示。
  「从 Edge 扩展商店安装」经系统浏览器打开 Microsoft Edge 加载项商店详情页（`REAL_BROWSER_EXTENSION_EDGE_STORE_URL`；扩展 ID 见 §2.4）。
- 路由：core `start.ts` 在 settings 就绪后调用 `services.browserRpc.configureDriver(...)`；
  `DeferredRpc` 每次调用实时读设置：
  - 交互方法（ensurePage / navigate / snapshot / click / type / press / scroll / screenshot /
    back / close / setNetworkContext）开启时映射为 `realBrowser.<name>`，否则保持 `browser.<name>`；
  - `fetchText`（W7 网页监看后台取正文）固定走内置宿主（`browser.fetchText`）；
  - `clearBotData` / `closeBotPages` / `clearProfileData` 两个驱动都尽力清理（主驱动失败才报错）。
- 控制面：app RPC `browserReal.status` / `browserReal.createPairing` / `browserReal.resetPairing`
  → core bindings → 端口 B `realBrowser.relayStatus` / `realBrowser.createPairing` /
  `realBrowser.resetPairing`；core 另在开关开启时经端口 B `realBrowser.ensureStarted`
  启动本地 relay。状态接口不返回 token 或配对码。
- 每 Bot 覆盖：本阶段**只有全局开关**（未新增 Bot Profile 字段与迁移）。
  取舍：真实 Chrome 共用同一 profile / 登录态，按 Bot 切换驱动意义有限，且减少 Profile 迁移面；
  后续若需要按 Bot 灰度，可在 `botRuntimeSchema` 加 `browser_driver: '' | 'builtin' | 'real'`。

### 2.2 本地 relay、端口段与自动握手（`apps/desktop/src/main/real-browser-relay.ts` / `ws-server-lite.ts`）

**免配对方案 A：固定端口段 + 公钥签名握手**（扩展自动发现连接，重启 / 重载免重新配对；手动配对码保留为兜底）。

- 仅监听 `127.0.0.1`（`LocalWsServer` 手写最小 RFC6455 服务端，不引入 `ws` 依赖；4 MiB 消息上限）。
  Origin 校验**精确匹配**扩展白名单（`@kepcup/shared` 的 `REAL_BROWSER_ALLOWED_EXTENSION_ORIGINS`）：
  - 侧载 / 本地开发：`chrome-extension://dadnflioflaefjdeafmlbojpdpffojij`（`REAL_BROWSER_EXTENSION_ID`）；
  - Edge 加载项商店版：`chrome-extension://peaepahlajfkekkckhfpdmokmnaomnjg`（`REAL_BROWSER_EXTENSION_EDGE_ID`）。
  无 Origin、其它扩展、`http(s)` 网页 Origin 一律 403（不再放行无 Origin 或任意 `chrome-extension://`）。
- **固定候选端口段**：`REAL_BROWSER_RELAY_PORTS` = `127.0.0.1` 上 16 个连续端口 `17420–17435`
  （`@kepcup/shared` 与扩展 `service-worker.js` 内嵌同一列表，单测校验一致）。
  `ensureStarted()` 顺序：上次持久化的端口 → 候选段内顺延取空闲端口 → 全部不可用时退回系统
  随机端口（此时手动配对码仍可用）。实际监听端口写入 `real-extension.json`。
- **启动监听时机**：
  - 已配对（`real-extension.json` 有合法 `tokenHash`）：桌面主进程启动即调用
    `RealBrowserHost.startIfPaired()` 自动 `ensureStarted()`；
  - 未配对但「启用真实浏览器」开关（`browser.real-driver`）开启：core 启动时 / 收到
    `settings.changed`（`browser.real-driver`）时经端口 B `realBrowser.ensureStarted` 启动监听；
  - 未配对且开关关闭：不监听；直到用户点「生成配对码」或实际使用（`ensurePage`）。
- **自动握手协议**（JSON 文本帧）：
  1. 扩展连上 `ws://127.0.0.1:<port>`（Chrome 自动带 `Origin: chrome-extension://<扩展 ID>`），
     发送 `{ type: 'hello', nonce, name?, version? }`；nonce 为 16–64 字节小写十六进制串（扩展用 24 字节随机）。
  2. relay 校验 nonce 格式且未在 5 分钟重放窗口内出现过，用**内置 Ed25519 私钥**对
     `REAL_BROWSER_RELAY_SIGNING_PREFIX + nonce`（`kepcup-real-browser-relay-auth/v1:<nonce>`）签名，
     回 `{ type: 'signed', signature }`（base64）。
  3. 扩展用钉扎公钥（`REAL_BROWSER_RELAY_SIGNING_PUBLIC_KEY`，raw Ed25519 32 字节 base64）验签；
     验签失败 / 不是 KepCup relay 的端口直接关闭并探测下一个候选端口。
  4. 验签通过后扩展发 `{ type: 'auth', mode: 'auto', nonce, name?, version? }`；relay 要求
     nonce 与本连接 `hello` 的 nonce 完全一致（未 hello / 不匹配 / 重放 / 仅带未文档化的 `auto:true` → 4003，不签发 token）。
  5. relay 回 `{ type: 'auth_ok', token }`。token 策略：首次配对或重启后只有哈希时签发新
     token（轮换并写盘一次，内存缓存明文）；内存里已有与 `tokenHash` 匹配的当前 token 时
     直接复用（不轮换、不写盘）。auto 签发 / 轮换 token 全局最小间隔 1 秒，间隔内超限直接
     4003 拒绝（由扩展退避重试）。扩展存 `chrome.storage.local` 的 `{ port, token }`；
     relay 只持久化 `sha256(token)`。
- **限额与连接约束**：未认证并发连接 ≤ 16（超出直接 1013 关闭）；每个连接只允许一次
  `hello`；已用 nonce 表上限 256 条（每次 hello 先清 5 分钟过期项，仍满则拒绝新 hello /
  4003）；原子写临时文件在 rename 失败时清理遗留 `.tmp`。这些限额只用于防误用 / 资源放大，
  **不防本机同用户进程 DoS**（属上文「本机同用户进程可信边界」内：本机同用户进程可占满未认证
  连接槽或 nonce 表，使真扩展的握手被 1013 / 4003 拒绝）。
- **持久化**：`<sessionDataRoot>/real-extension.json`（`~/.kepcup/browser/real-extension.json`，
  0600，临时文件 + rename 原子写）同时存 `tokenHash` 与实际监听 `port`，不落明文 token。
- **手动配对码（兜底）**：`createPairing` 生成一次性 `kepcup-<port>-<16位hex>`（5 分钟 TTL、用一次即作废）；
  扩展弹窗粘贴后发 `auth { code }`，流程与旧版一致。`auth { token }` 旧令牌重连也保持兼容。
- **威胁模型（如实说明，方案 A 取舍）**：
  - Origin 白名单只阻止普通网页 / 其它扩展，**不阻止本机同用户进程伪造 Origin 头**；
  - relay 对 auto 握手客户端**无认证**：任何本机同用户进程伪造白名单 Origin 走
    `hello → signed → auth` 即可拿到持久 token 并冒充扩展（可接收发往扩展的 `req` / 伪造
    `res`、`event`）；
  - 签名**不绑定连接通道**：本机进程可先占住候选端口起伪 relay，把扩展的 `hello` 代理给
    真 relay 换取合法 `signed`，再做 MITM（即使扩展端握手状态机已修好，仍只能防裸
    `auth_ok`，不能防代理取签）；
  - 签名私钥固化在桌面端代码里、可被逆向提取。
  - 因此方案 A 把「本机同用户进程」整体视为可信边界；若要防本机伪装 / 代理取签，需方案外
    改动（如 wss + 固定自签证书钉扎、OS 级凭据等）。设置页风险提示同步说明这一点。
  - 扩展端 `probeAndHandshake` 采用显式状态机 `awaiting-signed → verifying →
    awaiting-auth-ok`：只有 `awaiting-signed` 接受 `signed`，验签通过且 `auth {mode:'auto'}`
    成功发出后才进入 `awaiting-auth-ok`，只有该阶段收到 `token` 符合 `/^[0-9a-f]{64}$/`
    （与 relay 签发的 64 位小写 hex 一致）的 `auth_ok` 才 adopt；重复 `signed`、提前 `req`
    等顺序不符消息一律失败并探测下一端口。手动配对码流程的 `auth_ok` 同样校验该 token 格式。
- **开关 / 重置语义**：关闭开关只切回内置驱动（relay 可继续监听，与既有语义一致）；
  `resetPairing` 清除 `tokenHash`、`activeToken` 与持久化 `port`（删除 `real-extension.json`）、
  断开当前扩展（4001 `pairing reset`）、作废配对码、清空挂起请求并**停止本地监听**（`LocalWsServer.stop()`）；
  扩展收到 `kc.reset` 或 4001 `pairing reset` 后写入持久抑制标志（`kepcupAutoConnectDisabled`），
  闹钟 / 退避重连路径跳过探测，直到用户点弹窗「立即自动连接」或重新手动配对。
  需要重新使用时由用户重新开启开关（core 调 `ensureStarted`）或生成配对码。
- 单一活动扩展连接：新认证连接替换旧连接时，先 fail 旧连接上所有挂起请求
  （`BROWSER_UNAVAILABLE`），再以 4001 `replaced` 关闭旧连接；扩展端收到 `replaced` 后写入
  带 5 分钟 TTL 的替换冷却（`kepcupReplacedCooldownUntil`，持久化），冷却期内 alarm 与退避重连
  都跳过自动探测，直到用户点「立即自动连接」或手动配对才清除。这样双扩展并存（如侧载 + 商店版）
  不会每 ≤60s 互相替换，而是每个冷却窗口内最多互相替换一次。其它情况下扩展连接断开同样 fail
  所有挂起请求。
- 协议（认证后）：桌面→扩展 `{type:'req', id, method, params}` / 扩展回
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
- 扩展自动连接（service worker 启动 / `chrome.alarms` 唤醒 / 断线退避）：按「上次端口 + 候选端口段」
  探测 `ws://127.0.0.1:<port>`，完成 `hello` → 验签 `signed` → `auth {mode:'auto'}` → `auth_ok`
  握手（显式状态机，见 §2.2）；扩展内嵌公钥并用纯 JS Ed25519 验签（只依赖 WebCrypto SHA-512，
  兼容 Chromium 116+）。收到 4001 `replaced` 写入 5 分钟替换冷却（`kepcupReplacedCooldownUntil`，
  冷却期内闹钟 / 退避路径跳过自动探测，点「立即自动连接」或重新手动配对清除）；收到 4001
  `pairing reset` 与弹窗「断开并暂停自动连接」（`kc.reset`）会写入 `kepcupAutoConnectDisabled`
  持久标志，闹钟 / 退避路径跳过自动探测，直到点「立即自动连接」（`kc.reconnect`）或重新手动配对；
  暂停态 popup 只显示状态行，不再把暂停文案写成红色 `lastError`；收到 4003 清掉旧 token 后按退避
  重新探测握手，不再用失效 token 无限重试。
- `popup.html` / `popup.js` / `popup.css`：自动连接状态与「立即自动连接」按钮、受控标签页列表 +
  暂停 / 恢复 Bot、改用当前标签页、归还、关闭；手动配对码输入保留为兜底（附说明）。
- 扩展 ID：`manifest.json` 的 `key`（`infra/chrome-extension.pem` 对应公钥）固定为
  `dadnflioflaefjdeafmlbojpdpffojij`，本地打包 CRX 与用同一 key 上传商店
  都得到这个 ID（`@kepcup/shared` 的 `REAL_BROWSER_EXTENSION_ID` / 商店详情页地址）。
  当前只上架 Microsoft Edge 加载项商店（Chrome 商店暂缓）；上架 zip 由
  `scripts/pack-extension.mjs` 生成（manifest 为根，只带运行时文件，输出到 gitignore 的
  `release-extension/`）。
- 安装方式：Chromium 禁止应用 / 网页静默安装第三方扩展，系统策略（`ExtensionInstallForcelist` /
  External Extensions）需要管理员权限且商店外扩展会被拦截，因此设置页只提供跳转按钮：
  打开 Microsoft Edge 加载项商店详情页（`@kepcup/shared` 的
  `REAL_BROWSER_EXTENSION_EDGE_STORE_URL`），用户在商店页安装扩展；Chrome 商店占位地址见
  `REAL_BROWSER_EXTENSION_STORE_URL`。本地开发也可直接加载已解压的
  `infra/chrome-extension/`（`edge://extensions` / `chrome://extensions` 开发者模式
  「加载解压缩的扩展」）。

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

1. 在 KepCup 设置 → 浏览器 → 真实浏览器（可选）点「从 Edge 扩展商店安装」打开商店详情页
   安装扩展（也可在 Edge / Chrome / Brave 打开 `edge://extensions` / `chrome://extensions`
   → 开发者模式 → 加载已解压的扩展 → 选择仓库 `infra/chrome-extension/` 目录）。
2. 设置卡打开「启用真实浏览器」：relay 自动在固定端口段监听，扩展会自动探测并完成签名握手，
   无需粘贴配对码；重启 KepCup / 浏览器后自动重连。
3. 兜底：若自动连接不可用（例如候选端口全被占用、扩展未更新），在设置卡点「生成配对码」，
   在扩展弹窗「手动配对码（兜底）」粘贴完成配对。之后 `browser_*` 工具走真实驱动。
4. 回退：关闭开关立即回到内置驱动（已打开的受控标签页与内置页面互不影响）；弹窗「断开并暂停
   自动连接」或设置卡「重置配对」会断开扩展、停止本地监听并暂停扩展自动重连（弹窗里可手动
   「立即自动连接」恢复）。

## 5. 测试

- `packages/shared/test/unit/real-browser-net.test.ts`：设置目录条目（仅开关）、请求判定基线。
- `packages/core/test/unit/browser-driver-router.test.ts`：开关路由、fetchText 固定内置、
  清理双驱动、控制面转调、开关失败回落内置。
- `apps/desktop/src/main/real-browser-net.test.ts`：DNS fail-closed 判定（无域名白名单）。
- `apps/desktop/src/main/real-browser-relay.test.ts`：本地 loopback 监听、固定端口段 / 持久端口复用 /
  端口占用顺延 / 全部占用退回随机端口、签名握手（验签、nonce 缺失 / 错配 / 重放 / 过期复用 / 表满、
  同一连接二次 hello 4003、token 复用与 1 秒签发限流、未认证并发连接上限）、Origin 精确白名单、
  配对码 TTL / 一次性、token 哈希 + 端口原子落盘、重连、reset 停止监听、协议往返（真实 WebSocket）。
- `apps/desktop/src/main/real-browser-host.test.ts`：模拟扩展端到端测试 ensurePage /
  snapshot ref / 网络判定回问 / 暂停时 `BROWSER_USER_CONTROL` / 清理 / `startIfPaired()`。
- `apps/desktop/src/main/real-browser-extension.test.ts`：MV3 manifest / 图标（存在且尺寸匹配）/ CSP（无内联脚本）/
  脚本语法校验、`key` 推导的扩展 ID 与固定 ID 一致、内嵌端口段 / 验签公钥 / 前缀与 `@kepcup/shared` 一致、
  内嵌纯 JS Ed25519 验签（pinned-key 固定向量 + 篡改拒绝）、**加载真实 service-worker.js 的动态握手测试**
  （伪服务直推 auth_ok / 非法 signed 后立刻 auth_ok / 握手前 req / 重复 signed 均不 adopt、不执行命令、
  不写 storage；正常握手成功；断开后暂停自动连接、闹钟跳过、`kc.reconnect` 恢复）。
- `apps/desktop/src/renderer/src/lib/features/settings/browser-extension.test.ts`：扩展 ID、Edge 加载项商店地址与打开链路。
