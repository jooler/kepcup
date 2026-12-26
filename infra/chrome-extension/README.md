# KepCup 真实浏览器桥接（Chromium MV3 扩展）

桌面端「真实浏览器（可选）」驱动的浏览器侧组件：通过本地 loopback relay（`127.0.0.1`
随机端口）连接 KepCup 主进程，用 `chrome.debugger` 在 Bot 归属的标签页里执行 CDP。
设计与安全边界 / 已知限制见 `docs/design/69-real-browser-driver.md`。

## 支持的浏览器

仅 Chromium 系（扩展使用 `chrome.debugger` / `chrome.tabGroups` / MV3 service worker，
需要 Chrome / Edge / Brave 等 **116+**）。Firefox / Safari 不支持。

## 上架状态

**当前只上架 Microsoft Edge 加载项商店**（Chrome 应用商店暂缓）。Edge 审核通过、拿到商店链接
后，设置页「安装浏览器扩展」按钮会改为指向 Edge 商店地址；在那之前按钮打开 R2 上的扩展包
下载地址（`@kepcup/shared` 的 `REAL_BROWSER_EXTENSION_DOWNLOAD_URL`，
`https://updates.kepcup.com/browser-extension/kepcup-browser-extension-0.1.0.zip`）。
该 zip 由 `scripts/pack-extension.mjs` 生成后手工上传到 R2 bucket `kepcup-updates` 的
`browser-extension/kepcup-browser-extension-<version>.zip`；扩展升版时同步更新该常量。

## 加载步骤

1. 启动 KepCup 桌面端，打开 设置 → 浏览器 → 真实浏览器（可选），点「下载浏览器扩展」下载
   zip 并解压（Edge 商店上架后改为直接打开商店详情页安装）。
   扩展 ID 由 `manifest.json` 的 `key` 固定为 `dadnflioflaefjdeafmlbojpdpffojij`，与
   `infra/chrome-extension.pem` 打包出的 CRX 一致；上架时用同一 key 上传即可保持该 ID。
2. 在 Edge 打开 `edge://extensions`（或 Chrome 的 `chrome://extensions`），开启「开发者模式」，
   点「加载解压缩的扩展」，选择解压后的文件夹（或本目录 `infra/chrome-extension/`）。
3. 回到 KepCup 设置卡点「生成配对码」（5 分钟有效、仅一次有效），把配对码粘贴进扩展弹窗并点
   「配对」；状态变为「已连接」即可。
4. 回到 KepCup 设置卡打开「启用真实浏览器」；之后 `browser_open` 等工具会驱动真实浏览器
   （每个 Bot 自动创建一个归它管理的标签页，带 `KepCup Bot` 分组）。

## 弹窗功能

- 连接状态、受控标签页列表。
- **暂停 Bot / 恢复 Bot**：需要登录 / 2FA / 验证码时手动接管当前标签页；暂停期间 Bot 的
  交互动作返回 `BROWSER_USER_CONTROL`，不会抢页面。
- **改用当前标签页**：把用户当前活动标签页借给该 Bot（原受控标签页关闭）。
- **归还标签页**：解除 debugger 与分组，保留标签页给用户。
- **关闭标签页** / **断开并清除配对**。

## 安全与限制（务必阅读）

- 只连接本机 `127.0.0.1` 的本地 relay；配对码一次性、5 分钟过期；持久令牌只保存在
  扩展本地存储与桌面端哈希文件中。
- **共用你当前 Chrome 的登录态与 profile**：无法按 Bot 隔离 Cookie / 站点存储；
  任何受控 Bot 都能访问你已登录的网站。
- **站点权限无法像内置浏览器那样全部拒绝**；采用你浏览器自身的站点权限设置。
- 网络拦截基于页面目标的 CDP `Fetch` 域：拦截内网 / 链路本地 / 云元数据地址（fail-closed），
  只拦截 http/https；**service worker 自己发出的请求不在拦截范围**（已知限制）。
- 下载通过 `Page.setDownloadBehavior` 落到桌面端给定的受控目录；部分 Chrome 版本可能
  拒绝页面目标的该 CDP 命令（失败时下载落默认目录，设计文档已记录）。
- 网页监看（watch 的 `fetchText`）固定使用内置宿主，不走真实浏览器。
- 扩展不记录、不输出 token 或配对码；所有 CDP 方法走白名单（`service-worker.js` 的
  `CDP_ALLOWED`），不发任意 CDP 命令。

## 图标与打包

- 图标：`icons/icon{16,32,48,128}.png` 由 `node scripts/generate-extension-icons.mjs` 从
  `apps/desktop/resources/icons/` 的已入库品牌图标复制而来（单一来源 `KepCup.svg`）。
  加 `--store-logo <out.png>` 会额外把 512px 品牌图重采样成 300×300 的商店列表 Logo
  （写到仓库外，不入库）。
- 上架 zip：`node scripts/pack-extension.mjs [--out <dir>]`，缺省输出到
  `release-extension/kepcup-browser-extension-<version>.zip`（已 gitignore）。zip 以
  `manifest.json` 为根，只带运行时文件（manifest、popup.*、service-worker.js、icons/），
  不带 README / `.pem` / `.crx`；保留 `key` 以固定扩展 ID；时间戳固定，可复现。

## 开发校验

单测校验 manifest / 图标 / CSP / 脚本语法：`node scripts/run-tests.mjs run apps/desktop/src/main/real-browser-extension.test.ts`。
