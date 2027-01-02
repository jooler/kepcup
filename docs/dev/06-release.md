# 发行与更新

KepCup 怎么打包、发布到哪些渠道、用户怎么收到更新，以及每次发版要做什么。打包配置本身（产物剔除、原生模块、平台资源）见 [phases/P13-release.md](phases/P13-release.md) 与 `apps/desktop/electron-builder.yml` 的注释。

## 一览

| 平台 | 渠道 | 构建与发布 | 用户怎么更新 |
|---|---|---|---|
| macOS（arm64 / x64） | GitHub Releases：dmg（首次安装）+ zip（更新用） | 发版时手动触发 release 工作流构建、签名、公证、发布 | 应用内自动更新（electron-updater） |
| Windows（x64 / arm64） | GitHub Releases：一个合并 NSIS 安装包 | 发版时手动触发 release 工作流构建、发布 | 应用内自动更新 |
| Windows | Microsoft Store：MSIX（x64，arm64 机器走仿真） | CI 构建 MSIX；首次在 Partner Center 手工提交，上架后 CI 自动提交更新 | 商店更新，应用内更新关闭 |
| Linux（x64 / arm64） | GitHub Releases：AppImage + deb | 发版时手动触发 release 工作流构建、发布 | AppImage 应用内静默更新；deb 应用内更新（会弹 pkexec 要密码） |
| Linux RHEL 9 / 10（x86_64 / aarch64） | GitHub Releases：rpm（`kepcup-<version>.x86_64.rpm`，AlmaLinux 9 基线） | 发版时手动触发 release 工作流，在 AlmaLinux 9 容器里构建，再分别在 RHEL 9/10 容器安装冒烟 | 应用内更新（electron-updater 按 rpm 安装类型更新；会弹 pkexec 要密码） |
| Linux Flatpak（x64 / arm64） | GitHub Releases：`.flatpak` bundle（freedesktop 26.08 运行时） | 发版时手动触发 release 工作流构建；不上 Flathub（见下文） | 由 Flatpak 渠道更新（重新安装新 bundle）；应用内更新关闭 |
| Linux Snap（x64 / arm64） | GitHub Releases：`.snap`（core24，classic） | 发版时手动触发 release 工作流用 snapcraft 构建；不自动上架 Snap Store | 由 snapd 更新（`snap refresh`）；应用内更新关闭 |

**不做的渠道：**

- **Mac App Store**：上架必须开 App Sandbox，子进程会继承应用的沙箱，用户机器上的 CLI（git、claude、brew 装的工具）读不到家目录和 `/opt/homebrew`；KepCup 自己的命令沙箱用的 `sandbox-exec` 在 App Sandbox 里也用不了。另外审核指南 2.5.2 禁止执行会改变功能的代码。核心能力无法保留，所以不做 Mac App Store。Developer ID 签名 + 公证同样没有「未知开发者」警告，你的 Apple 开发者身份用在这里。
- **Flathub**：不上架（原因见 [Linux 与 Flathub](#linux-与-flathub)），但 CI 会构建自托管的 `.flatpak` bundle，作为 GitHub Release 资产分发。

## 分支与版本

- `main`：只接收「要发布的东西」。**不会自动发版**。推送/合并到 `main` 只跑 `ci.yml` 的 `quality` 兜底（几分钟）；PR 阶段已经跑过双 OS 测试门，不再在 `main` 上重复跑 test / e2e。
- 版本分支 `vX.Y.Z`（如 `v0.6`/`v0.6.28`）：日常开发在这里。发版时把版本分支经 PR 合并进 main，让 main 同步为该版本分支的状态；PR CI（5 job 快速门，约 30 分钟）全绿后合并，手动触发发行流水线（`gh workflow run release.yml --ref main`）。
- **CI 去重（2026-12-30）**：PR 保留 `quality` + `test` / `e2e`（Ubuntu + Windows）快速门；`push` 到 main 只跑 `quality`；macOS 单测与 E2E 移入 `release.yml` 的 `verify-macos-unit` + `verify-macos-e2e` 两个并行 job，与 `build` 并行执行，`publish` 依赖两者（任一 macOS 验证失败不发布）。相比旧的 PR 5 job + main 7 job + release 三段，每次发版省去合并后重复的双 OS test/e2e，并保留 macOS 覆盖。
- **main-first（不做默认）**：若用户明确要求「发版前直接合并 main、在 main 修到全绿再发版」，技术上可行，但会撞 main 分支保护（要求 PR + 必需检查），且每次修复都吃多 job 矩阵；需要同时改分支保护与 `ci.yml` 矩阵（恢复 `push: main` 的 test/e2e，并决定 `verify-macos-unit` / `verify-macos-e2e` 是否保留）。改前先与用户确认。
- 版本号来源：`apps/desktop/package.json` 的 `version`（electron-builder 只读这里，根 `package.json` 与 `apps/mobile/package.json` 同步更新）。
- **是否真正发版由版本号决定。** release.yml 的 prepare job 读版本号：tag `vX.Y.Z` 不存在就构建并发布，已存在就跳过。所以：
  - 手动触发时版本号没改（tag 已存在）→ 什么都不发布（Actions 的运行摘要里写明「已发布，跳过」）。
  - `0.0.0`（当前占位）和预发布版本（`1.0.0-beta.1`）永不发布。先从 `0.1.0` 开始。
  - 不用手动打 tag：发布时 CI 用 `gh release create` 在被构建的那个提交上建 tag。
- 修复（hotfix）：在当前版本分支修，`prepare.mjs patch` 升补丁号，同样合并推送。

## 发版前自检（2027-01-01 约定）

- 发版任务（Bot 任务）**不跑本地自检 / 全量测试**（`pnpm ci:local` 之类），最多跑 `node scripts/ci-local.mjs --only lint`（直接 `pnpm lint` 会被本机 gitignored 产物污染，见 docs/dev/05-testing.md）；直接提交、push 开 PR，由 PR CI 的 5 个 job（`quality` + Ubuntu / Windows 的 `test` / `e2e`）判定。
- CI 修红按改动性质分流：测试夹具 / 测试数据 / lint 类改动免审，直接修；触及源码、公共契约、并发或权限等产品逻辑的改动走一次轻量独立审查后再提交。

## 发一个版本

```bash
# 1. 在版本分支上
git switch release/0.2
node scripts/release/prepare.mjs minor        # 或 patch / major / 0.2.0
#    → 改 apps/desktop/package.json 版本号（tag 已存在会拒绝）
#    → 生成 docs/releases/v0.2.0.md 草稿（提交记录列表），改写成用户能看懂的说明
git add -A && git commit -m "release: v0.2.0"

# 2. 合并进 main 并推送（经 PR 合并，merge commit，与历史一致）
gh pr create --base main --head v0.2 && gh pr merge --merge
#    → PR CI（5 job 快速门：quality + Ubuntu/Windows test/e2e）全绿后合并
#    → 合并到 main 只再跑 quality 兜底（不重复跑 test/e2e）

# 3. 手动触发发行流水线（只从 main 发）
gh workflow run release.yml --ref main
#    → release.yml 构建 5 个平台 job（约 30–60 分钟，macOS 公证占大头）；
#      verify-macos-unit（macOS 单测）与 verify-macos-e2e（pnpm build + E2E）与 build 并行，
#      publish 依赖两者，失败不发布
#    → 全部成功后：草稿 Release 上传所有文件 → 转为正式 → 已安装的用户开始收到更新；
#      mirrors（R2 / OSS 镜像）与 store（商店提交）各自与其它 job 并行，不阻塞发布

# 4. Release 发布后，本地提交 Microsoft Store
node scripts/release/store-upload.mjs 0.2.0   # 可加 --draft 先只上传不提交审核
```

`docs/releases/vX.Y.Z.md` 是 GitHub Release 的正文；没有这个文件时用 GitHub 自动生成的说明。

任一平台构建或任一 macOS 验证 job（`verify-macos-unit` / `verify-macos-e2e`）失败时整个版本都不发布（publish job 依赖全部 build job 与这两个 verify job），**不会**先把缺文件的草稿发出去；修好后重新手动重跑 release 工作流（`gh workflow run release.yml --ref main` 或在 Actions 页 Run workflow），tag 还没建，版本号不用改。

### 等待 CI 时的轮询与注入响应（任务约定）

发版任务（Bot 任务）盯 CI / release 进度时遵守以下约定，避免一条长命令把注入卡死：

- **禁止** `gh run watch`（阻塞到结束、输出刷屏且打断不了）和 **超过 30 秒的 sleep**（例如一次 `sleep 180` 或循环 `sleep 30 × 18`）。
- 改为**短查询 + 短等待**：一次只做 `gh run view <run-id> --json status,conclusion,jobs`（加 `--jq` 只取需要的字段），需要等时单独 `sleep 20`（≤ 30 秒），再查下一轮。
- **收到注入（用户消息 / 邮件 / `inject_task`）后立即重查当前状态并响应**，不要先把当前轮询跑完；单条命令短、无阻塞，宿主才能及时把新消息投递进来。
- 轮询间隔可以放宽到 20–30 秒，不要用 `sleep` 堆出分钟级静默；等待期间发现 job 失败先抓失败 job 的日志（`gh run view --job <id> --log-failed`）再决定是否修/重跑。

## 一次性准备

按顺序做。全部凭据都填在 `.env.release` 一个文件里：

```bash
cp .env.release.example .env.release && chmod 600 .env.release
# 逐项填写（文件内有每一项的取得路径）
node scripts/release/sync-github-secrets.mjs --dry-run   # 看会同步哪些
node scripts/release/sync-github-secrets.mjs             # 写入 GitHub Actions 机密/变量
```

同步脚本只写非空项，从不删除；证书和密钥文件按路径读取，base64 后经 stdin 交给 `gh`，不出现在命令行参数里。

### 1. GitHub

- 仓库 `jooler/kepcup` 保持**公开**：用户端 electron-updater 匿名读 Releases，私有仓库收不到更新。
- 本机装 [GitHub CLI](https://cli.github.com/) 并 `gh auth login`（同步脚本、商店上传脚本都用它）。
- 工作流用自带的 `GITHUB_TOKEN`（`contents: write`），不需要额外的 token。
- 分支保护：`main` 要求经 PR 合并、禁止 force push 与删除；release.yml 只在手动触发后运行，触发前确认 main CI 全绿。

### 2. Apple（macOS 签名与公证）

1. [developer.apple.com](https://developer.apple.com/account/resources/certificates/list) → Certificates → 新建 **Developer ID Application** 证书（不是 Apple Development / Apple Distribution）。用 Mac 的钥匙串生成 CSR，下载证书后双击装进钥匙串，再在「我的证书」里右键导出为 `.p12`（要含私钥），设一个密码。→ `MAC_CSC_P12_PATH`、`MAC_CSC_KEY_PASSWORD`
2. [App Store Connect](https://appstoreconnect.apple.com/access/integrations/api) → 用户和访问 → 集成 → App Store Connect API → 团队密钥，新建一个（角色「开发者」即可），下载 `.p8`（只能下载一次）。→ `APPLE_API_KEY_P8_PATH`、`APPLE_API_KEY_ID`、`APPLE_API_ISSUER`

没配 `MAC_CSC_LINK` 时 macOS job 仍会出包，但会打出警告：未签名的包会被 Gatekeeper 拦截，而且 macOS 的自动更新要求应用已签名，所以这样的版本不应该发布。

签名与公证的接线：`electron-builder.yml` 的 `mac` 段开 hardened runtime，配 `resources/entitlements.mac.expanded.plist`（JIT、原生模块、麦克风、摄像头；App Group 的 TeamID 前缀由 beforePack 钩子展开，源模板是 `resources/entitlements.mac.plist`）；有 `CSC_LINK` 时签名，签名成功后检测到 `APPLE_API_KEY*` 三件套就公证。electron-builder 26 的 `APPLE_API_KEY` 要求是 `.p8` 的**文件路径**，所以 CI 把机密 `APPLE_API_KEY_BASE64` 解码成临时文件再传路径。

computer-use（D105 / P-B2）：`dist.mjs` 的 0c 步骤在每个 mac 目标架构上调用 `fetch-cua-driver.mjs --arch <arch>`，从 pinned GitHub Release 获取并校验 `CuaDriver.app`（sha256 与 `resources/cua-driver.lock.json` 一致），随 `extraResources` 进包；`cua-driver.lock.json` 也随包（运行时校验版本）。上游产物带自己的签名，**禁止重签**（会破坏 AMFI / 公证链）。`KEPCUP_SKIP_COMPUTER_USE=1` 可跳过获取（产物将不带计算机操控能力，pack-hooks 会明确警告）。安装包每架构约 +60MB。TCC 归属：CuaDriver 以 embedded 模式运行，授权记在 KepCup 主应用名下；老用户从原生 helper 升级后需要重新授权（release note 写明）。dev 壳（Electron）与 release 包的 TCC 身份不同，互不共用授权。

release.yml 的 mac job 在构建后还有一道**成品守卫**（`Verify CuaDriver in the packaged app`）：产物里必须有 `CuaDriver.app` 与 `cua-driver.lock.json`、可执行文件 sha256 与随包 lock 一致、driver 的 `TeamIdentifier` 必须异于本应用（证明上游签名没被替换）。所以 `KEPCUP_SKIP_COMPUTER_USE=1` 或 extraResources 被改坏时，发版会在这里失败，而不是静默发出一个没有计算机操控能力的包。

macOS 电源特权 helper（docs/design/70-macos-power-helper.md）：`dist.mjs` 在 mac 架构上调用 `build-power-helper.mjs` 编译 `macos/PowerHelper/main.swift`（Swift）为 `resources/power-helper/darwin-<arch>/kepcup-power-helper`，有 Developer ID 身份时用 `--identifier app.kepcup.power-helper --options runtime --timestamp` 签名；`electron-builder.yml` 以 extraResources 放进 `Contents/Resources/power-helper/` 并加入 `mac.signIgnore`（避免重签改标识）。`pack-hooks.cjs` 的 afterPack 校验 Mach-O，afterSign 在应用已签名时校验 helper `codesign --verify --strict`、Identifier 与 TeamIdentifier 同应用；`release.yml` 的 `Verify packaged app` 再复核一次。安装到 `/Library/PrivilegedHelperTools` 时主进程再次校验签名，缺失或签名不符时发版 / 安装失败而不是静默跳过。该 helper 随 app 一起公证，运行期关机不弹任何系统授权框（仅设置页安装 / 卸载时弹一次管理员授权）。Windows / Linux 电源控制不需要随包附带额外二进制或模板：Windows 使用系统自带 `shutdown.exe` / `rundll32.exe`，Linux 使用系统 `systemctl` 与运行时生成的 polkit 规则脚本（仅设置页显式安装时经 `pkexec` 一次授权）。

### 3. Microsoft Store

1. Partner Center 里新建应用、保留名称「KepCup」，在「产品管理 → 产品标识」页复制三项 → `MSSTORE_IDENTITY_NAME`、`MSSTORE_PUBLISHER`、`MSSTORE_PUBLISHER_DISPLAY_NAME`，并把同页的商店产品 ID（Store ID，`9N…`）填到 `MSSTORE_PRODUCT_ID`，跑一次同步脚本（写成仓库变量）。之后每次发版，CI 的 Windows job 都会额外产出商店用 MSIX（workflow 工件 `store-msix`，保留 90 天）。
   - 产物是 `.msix`（electron-builder 的 appx target，和 `.appx` 同一个容器格式；`msstore` CLI 只认 `.msix`/`.msixbundle`/`.msixupload`）。CI 用 `Verify store MSIX` 校验身份、版本 `X.Y.Z.0`、x64、`runFullTrust`、`MinVersion ≥ 10.0.17763`，以及品牌资产 / CuaDriver / WSL rootfs 是否随包。
2. **首次提交手工做**：发出第一个版本后跑 `node scripts/release/store-upload.mjs X.Y.Z --download-only`，MSIX 会下载到 `apps/desktop/release/store/vX.Y.Z/`。在 Partner Center 新建提交，上传这个包（不需要签名，见下），填好商店信息、年龄分级、隐私政策 URL（`https://kepcup.app/privacy/`）并提交审核。商店 API 只能更新已经上线的应用。
3. **上架后开启自动更新**：开通提交 API，并把上架后的版本自动提交交给 CI：
   - 账户设置 → 租户：关联一个 Microsoft Entra ID 租户（可以在页面里免费新建）。
   - 用户管理 → Microsoft Entra 应用程序：添加应用，角色选 **Manager**，生成客户端密钥。
   - 把租户 ID、卖家 ID、客户端 ID、客户端密钥填进 `.env.release` 的「Microsoft Store 提交 API」段，并把 `MSSTORE_AUTO_PUBLISH` 改成 `true`；再跑一次同步脚本（凭据写成机密，开关和产品 ID 写成变量）。
   - 之后每个正式 Release 发布后，`release.yml` 的 `store` job 会下载同一份 `store-msix` 并调用 `msstore publish` 提交认证（认证通常几个小时到 3 个工作日）。失败不会回滚 GitHub Release；可在 Actions 里对本次运行「Re-run failed jobs」重试，或本地跑 `node scripts/release/store-upload.mjs X.Y.Z` 幂等重试。
   - ⚠️ 官方文档没有明确说个人开发者账户也能关联租户。如果你的账户设置里没有「租户」「用户管理」入口，就只能在 Partner Center 手工上传包；`--download-only` 仍然能帮你取包，自动提交只能在有入口后启用。
   - CLI 的更新操作目前只支持**免费**产品（KepCup 免费）；收费应用仍需在 Partner Center 手工提交。
4. 本机安装 [Microsoft Store Developer CLI](https://github.com/microsoft/msstore-cli)（`msstore`，Windows/macOS/Linux 都支持；CI 用官方 action 安装并钉在 `v0.4.4`）。

MSIX 不需要代码签名证书：Partner Center 接受未签名的 `.msix`，认证通过后由商店重签（用 Windows 证书签反而会因发布者与商店身份不符而失败，CI 会清掉 `CSC_LINK` 并确认包里没有 `AppxSignature.p7x`）。商店版里应用内更新是关闭的（`apps/desktop/src/main/updater.ts` 检测到 `process.windowsStore` 后不检查更新源），由商店负责更新；所有应用内更新入口（设置页的检查/下载/安装、侧栏圆钮、进度卡片、托盘「检查更新…」、版本过低页的检查按钮）都隐藏，设置页只保留版本号与「更新由 Microsoft Store 提供」的说明。`appx` 的图标资产来自 `apps/desktop/resources/appx/`（`pnpm --filter @kepcup/desktop icons` 生成）；缺失时 electron-builder 会回退到自带的 Sample 图。Partner Center 的 Submission options 可能要求说明 `runFullTrust`（桌面桥应用必需；KepCup 需要执行本机 CLI/子进程并读写用户文件），按实际用途填写；这是人工提交项，CI 不参与。

### 4. Windows 签名（可选，可以以后再做）

只影响 GitHub 直接下载的 NSIS 安装包。不签名时，首次运行会出现 SmartScreen「Windows 已保护你的电脑」，用户要点「更多信息 → 仍要运行」；商店版不受影响。个人开发者可选：

| 方案 | 成本 | 限制 |
|---|---|---|
| 不签名，引导用户优先用商店版 | 0 | 直接下载的版本有 SmartScreen 提示 |
| [SignPath Foundation](https://signpath.org/)（开源免费） | 0 | 要求 OSI 许可证（GPL-3.0 可以）、全部在 GitHub 托管 runner 上从源码构建、每次签名人工批准、主页上要有代码签名政策；对新项目有「可验证声誉」门槛，可能被拒；证书署名是 SignPath Foundation |
| [Certum 开源代码签名证书](https://shop.certum.eu/open-source-code-signing-on-simplysign.html) | 云版约 €49/年 | 署名「Open Source Developer 你的姓名」，要个人证件；云签名（SimplySign）需要手机动态码，CI 里无人值守只能靠社区方案 |
| Azure Artifact Signing（原 Trusted Signing） | — | 个人开发者只限美国、加拿大，中国大陆不可用 |

拿到 `.pfx` 证书后填 `WIN_CSC_P12_PATH`、`WIN_CSC_KEY_PASSWORD` 并同步即可，工作流已经接好。

## 流水线做了什么

`.github/workflows/release.yml`：

1. **prepare**：读版本号，判定是否发布（见上文）。
2. **rootfs**：构建 Windows 私有 WSL2 发行版的 rootfs（P12/P13）——x64 + arm64 双架构（arm64 走 `docker/setup-qemu-action`），产物按架构落 `apps/desktop/resources/wsl/{x64,arm64}/`，只由 win build job 经 artifact 消费；electron-builder `from: resources/wsl/${arch}` 保证每个架构负载只带匹配的 rootfs。**Linux 发行包不带 rootfs**：默认 srt 沙箱只用宿主 `bwrap` / `socat`，带 rootfs 只会增大 AppImage/deb/rpm/flatpak/snap 体积；Linux 增强级 Podman 镜像需另行准备。本地 `pnpm dist --win` 缺产物时默认自建（`scripts/dist.mjs` 步骤 0；`KEPCUP_DIST_SKIP_ROOTFS=1` 跳过）。
3. **build**（5 个 job，统一 `--publish never`，只出文件）：
   - `macos-latest`（arm64）和 `macos-15-intel`（x64）：dmg + zip，签名 + 公证。
   - `windows-latest`：`--x64 --arm64` 在同一次构建里出合并的 NSIS 安装包和唯一的 `latest.yml`（分开构建的话，两个 `latest.yml` 会互相覆盖）。配了商店变量时再单独构建一次 x64 MSIX（`.msix`，不签名；用 Windows 证书签会因为发布者和商店身份不符而失败），输出到 `release-store/`，并跑 `Verify store MSIX` 校验包内身份/版本/架构/资产（见「Microsoft Store」）。
   - 每个 job 都写全目标（如 `--mac dmg zip --arm64`）：只给架构时 electron-builder 会沿用配置里的 arch 列表，两个架构都构建。
   - `ubuntu-24.04` / `ubuntu-24.04-arm`：AppImage + deb。
4. **verify-macos-unit** / **verify-macos-e2e**（两个并行 job，均 `macos-latest`、`needs: prepare`、`TZ: Asia/Shanghai`）：与 build 并行、互不串行，且不占 build 的时间。`verify-macos-unit` 跑 `pnpm test` + 插件测试（`pnpm test:plugins`）+ release-skill 测试（`pnpm test:skills`），保留 `shared` / `package-guard` 的 build；`verify-macos-e2e` 跑 `pnpm build` + `pnpm test:e2e`（失败时上传 `e2e-test-results-macos` 快照）。E2E **不做分片**（每个分片都要在 macOS runner 上重跑一次 8GB 堆的 `pnpm build`，且 macOS runner 并发从 4 升到 5、取消风险升高）。`publish` 依赖两个 job，任一失败则整个版本不发布。原 `ci.yml` 的 `push: main` 三 OS 矩阵已取消，macOS 覆盖只剩这里。
5. **linux-rpm**（2 个 job：x86_64 / aarch64）：在 `almalinux:9` 容器里 `pnpm install` + `pnpm -r build` + `dist.mjs --linux rpm`，而不是在 Ubuntu 上交叉打包。选 RHEL 9 作基线是因为 glibc 向后兼容（RHEL 10 能跑 2.34 构建的二进制），一份 rpm 同时支持 RHEL 9/10；同时避免 Ubuntu 24.04 的 glibc 2.39 污染原生模块（RHEL 9 加载时报 missing symbol）。构建容器里还要 `dnf install` 与 `rpm.depends` 相同的 Electron 运行时库（`nss` 等）：`afterPack` 会用打包后的二进制做组件查询冒烟，最小镜像里没有 `libnspr4.so`。另外要装 `libxcrypt-compat`（`libcrypt.so.1`）：electron-builder 自带的 fpm Ruby 在 AlmaLinux 9 上缺这个库，冒烟通过后打包会失败。
   - `es-git@0.7.0` 的官方 gnu 预编译绑定引用 glibc 2.38 才有的 `__isoc23_strtol`，RHEL 9 上 Node 加载即失败（core 启动就 import es-git）。构建前跑 `scripts/release/rebuild-es-git.sh`：官方绑定已能在构建机加载则跳过重建（`0.6.0` 只要求 GLIBC_2.17，源码也没有 `rust-toolchain.toml`）；否则从同一 tag 源码重建。
   - rpm job 产出的 `latest-linux*.yml` 里有 rpm 的 sha512/size；publish 会把它和 AppImage/deb 的清单合并，rpm 安装才能走应用内更新。
6. **linux-rpm-verify**（5 个 job：RHEL 9/10 × x86_64/aarch64 + Fedora x64）：下载 rpm 后在对应发行版容器里 `dnf install`，再对 `/opt/KepCup/KepCup` 跑 `ldd` 确认没有 missing shared library，并断言默认沙箱依赖 `bwrap` / `socat` 已安装。rpm 的 AutoReq 被 fpm 关闭，只校验我们显式声明的 `depends`，所以必须真装一遍。
7. **linux-flatpak**（x64 / arm64）：Ubuntu runner 上安装 `flatpak` + `flatpak-builder`，从 Flathub 拉 freedesktop `26.08` runtime/sdk 和 `org.electronjs.Electron2.BaseApp`，由 electron-builder 的 `flatpak` target 打 `.flatpak` bundle；构建后用 `flatpak build-import-bundle` 导入一遍验证结构。
8. **linux-snap**（x64 / arm64）：Ubuntu runner 上 `snap install snapcraft --classic --channel=8.x/stable`（不要装 latest：snapcraft 9.1+ 的 GUI 中介回归会让 `meta/gui/*.desktop` 在 prime 时找不到，见 [canonical/snapcraft#6519](https://github.com/canonical/snapcraft/issues/6519)），electron-builder 生成 `snapcraft.yaml`（core24、classic）并以 `--destructive-mode` 构建（不需要 LXD/Multipass）；构建后用 `unsquashfs -l` 校验 `meta/snap.yaml` 与应用入口。
9. **publish**：依赖 `build`、`verify-macos-unit`、`verify-macos-e2e` 与各 Linux 渠道 job。同名文件出现在两个 job 的产物里时直接失败。两个 macOS job 各写了一份 `latest-mac.yml`，用 `scripts/release/merge-update-manifests.mjs` 合并成一份（electron-updater 按文件名里有没有 `arm64` 选架构）；Linux 每个架构的 AppImage/deb 与 rpm 清单同样合并。确认 4 份更新清单齐全后，建草稿 Release、上传全部文件，再转为正式版并标记为 latest。上次中途失败留下的同名草稿会先删掉。
10. **mirrors**（`ubuntu-24.04`，`needs: [prepare, publish]`）：Release 正式发布后把资产同步到 R2 / OSS 更新镜像（`scripts/release/sync-mirrors.mjs`），与 `store` 并行、不占 `publish` 关键路径（v0.6.37 实测同步串行 10.6 分钟）。凭据（`R2_*` / `OSS_*`）缺失时自动跳过；同步失败只打 `::warning::` 与 step summary，**不使 job / run 失败**（GitHub 渠道已就绪），本地可幂等重跑。
11. **store**：`MSSTORE_AUTO_PUBLISH=true` 时，在 Release 正式发布后下载构建 job 的 `store-msix` 工件，用 `msstore publish` 提交 Microsoft Store 认证（`scripts/release/store-submit.mjs`）。首次提交仍必须在 Partner Center 手工完成；失败不回滚 Release，本地 `store-upload.mjs` 可重试。

上传到 Release 的文件：

| 文件 | 用途 |
|---|---|
| `latest.yml`、`latest-mac.yml`、`latest-linux.yml`、`latest-linux-arm64.yml` | electron-updater 的更新清单 |
| `*.exe`、`*-mac.zip`、`*.AppImage`、`*.deb`、`*.rpm` 及各自的 `.blockmap` | 安装与增量更新 |
| `*.dmg` | macOS 首次安装 |
| `*.flatpak`、`*.snap` | Linux 渠道包（手动安装；无应用内更新） |

## 各渠道的更新方式

- **GitHub 渠道**（dmg/zip、NSIS、AppImage、deb、rpm）：electron-updater 读 `electron-builder.yml` 里 `publish` 写入的 `app-update.yml`（`jooler/kepcup`），启动后延迟检查、之后定时检查，后台下载；有执行在进行时由 update-gate 等它结束或请用户确认后再重启安装（P13 任务 2）。`KEPCUP_UPDATE_URL` 环境变量可以在运行时改成任意 generic HTTPS 源。
- **商店 / Flatpak / Snap 渠道**：`externalUpdateChannel()` 检测到 `process.windowsStore`、`process.mas`、`FLATPAK_ID` 或 `SNAP_NAME` 时不配置更新源、不检查，更新状态一直是 idle。Flatpak / Snap 的只读挂载无法被 electron-updater 替换，更新由对应渠道负责。同一渠道快照经 `platform.info().updateChannel` 送到渲染层，设置页 / 侧栏 / 进度卡片 / 版本过低页 / 托盘的更新入口全部隐藏（设置页仅显示「更新由 Microsoft Store / App Store / Flatpak / Snap 提供」）。

## 更新镜像与选源（R2 + OSS）

GitHub Releases 是唯一写入口；`mirrors` job（`needs: [prepare, publish]`，与 `store` 并行）在 publish 转正式后把 Release 资产同步成两个只读副本（`scripts/release/sync-mirrors.mjs`）：**R2**（`updates.kepcup.com`，国际第二源，流出免费）与**阿里云 OSS**（bucket 默认域名即可用、无需备案，国内首选）。OSS bucket 必须开**公共读**；账号若开启了「阻止公共访问」（Block Public Access），bucket 级和对象级的公共 ACL 都会被拦（报 `Put public bucket acl is not allowed`），需先在 OSS 控制台「权限控制」里关闭再设公共读。同步失败不阻塞发布（GitHub 渠道已就绪），`mirrors` job 只打 warning 与 step summary 而不失败，本地 `node scripts/release/sync-mirrors.mjs <tag>` 幂等重跑即可。凭据在 `.env.release`「CI · 更新镜像」段，经 `sync-github-secrets.mjs` 同步为 GitHub 机密；全空时该 job 的同步步骤自动跳过。

三条自洽保障：

1. **顺序红线**：安装包与 blockmap 先传、`latest*.yml` 最后传——镜像上的清单永远不会指向缺失文件，半同步状态表现为「探测失败」（客户端落回别的源）而不是让用户下到坏包。
2. **内容校验**：每个对象 PUT 后 HEAD 回读比大小，清单再逐字节比对并校验 `version:` 等于本次 tag。
3. **完整性兜底**：`latest.yml` 里的 sha512 由客户端校验，镜像内容本身不被信任；写权限只给 CI（R2 限定 scope 的 API 令牌、OSS 只能写该 bucket 的 RAM 子账号）。

客户端不按地理位置硬切，按**实际可达性**选源（`apps/desktop/src/main/update-sources.ts`）：每次选源按优先级（github → r2 → oss）发轻量探测（GitHub 打 `api.github.com/rate_limit` 免费端点，镜像直接拉 `latest.yml`，各 4 秒超时），第一个可用者胜出并持久化到 `<userData>/update-source.json`，之后检查直达不再探测；失败一次才重新探测并排除坏源。国内用户自然落到 OSS，能直连 GitHub 的用户零开销。`KEPCUP_UPDATE_MIRRORS`（逗号分隔 generic 基 URL，首位 r2 次位 oss）整体替换烘焙镜像，本地调选源逻辑用；`KEPCUP_UPDATE_URL` 仍是最高优先级的整源覆盖。main 进程日志已接 `autoUpdater.logger`，差量下载的块数/字节数看 `[updater]` 前缀日志。

## Linux 与 Flathub

原设想是「推 main 后 Flathub 自动构建并更新」。这条路目前走不通，原因按严重程度排列：

1. **生成式 AI 政策（2026-01）**：Flathub 要求在应用里披露 AI 生成的代码；清单（manifest）不能含 AI 生成或辅助的内容；提交 PR、提交说明、回复都不能由 AI 工具完成。最关键的一条：只要软件或申请里有 LLM 参与的迹象，就**不批**沙箱逃逸类例外（`--filesystem=home`/`host`、`flatpak-spawn --host`）。KepCup 大量代码由 AI 编写，而它又离不开这些例外。
2. **必须从源码构建（2026-02 起）**：开源应用不能再重新打包 GitHub Release 里的二进制。需要在 flatpak-builder 里离线构建 pnpm monorepo 和三个原生模块（better-sqlite3-multiple-ciphers、@napi-rs/keyring、es-git）。
3. **沙箱冲突**：Flatpak 的 seccomp 禁止建新的用户命名空间，KepCup 在 Linux 上用的 bubblewrap 沙箱（srt）在 Flatpak 里跑不起来；执行用户机器上的工具也要走 `flatpak-spawn --host`，需要改执行层代码。
4. **更新节奏不是「推送触发」**：Flathub 靠 external-data-checker 定时检查上游 Release，一个仓库大约每 24 小时轮到一次，然后开 PR、构建、合并；自动合并（`automerge-flathubbot-prs`）还要申请 linter 例外，只批给已验证的应用。

结论：**不上 Flathub**，但 CI 会构建自托管的 `.flatpak` bundle（GitHub Release 资产）；Linux 同时还出 RPM 与 Snap，见下节。

## Linux 渠道包（RPM / Flatpak / Snap）

三类包都在 release.yml 里随版本构建。RPM 与 AppImage/deb 一样走 electron-updater（见 `latest-linux.yml`）；Flatpak/Snap 是只读安装，无法应用内替换，更新由对应渠道负责。

**Linux 包不内置 rootfs**：默认 srt 沙箱只用宿主 `bwrap` / `socat`（由 deb/rpm 的 `depends` 拉取，AppImage 用户自行安装）；增强级 Podman 的镜像（`rootfs.tar`）只随 Windows 安装包分发，Linux 各渠道不再携带，安装包体积因此减小。需要增强级时由用户/管家另行准备镜像（`podman import` 为 `kepcup-sandbox:1`）。

**RPM（RHEL 9 / 10、Fedora）**

- 在 `almalinux:9` 容器里从源码构建，一份 rpm 同时支持 RHEL 9 / 10（glibc 向后兼容）与 Fedora，覆盖 x86_64 与 aarch64。不要在 Ubuntu runner 上出 rpm：Ubuntu 24.04 的 glibc 2.39 会让 `npmRebuild` 产出的原生模块依赖 RHEL 9（2.34）没有的符号。构建容器要装上 `electron-builder.yml` 里 `rpm.depends` 的 **Electron 运行时那一组**（AlmaLinux 9 包名；`bubblewrap` / `socat` 是给最终用户的 `Requires`，构建容器不需要），否则 `afterPack` 冒烟加载 Electron 时会缺 `libnspr4.so`。这些包仍然是安装时的 `Requires`，`linux-rpm-verify` 的 `ldd` 检查不变。同一条 `dnf install` 还要带 `libxcrypt-compat`，给 electron-builder 自带的 fpm Ruby 提供 `libcrypt.so.1`。
- **默认沙箱依赖**：Linux 的 srt 在宿主上跑 `bwrap` + `socat`，包不自带（DEV-003）。`rpm.depends` 必须含 `bubblewrap` 与 `socat`，`linux-rpm` job 会断言 `rpm -qp --requires` 里有这两条；`linux-rpm-verify` 会在 RHEL 9/10 与 Fedora 容器里装包，并断言 `bwrap` / `socat` 已落到 PATH。v0.6.11 漏了这两条，Fedora 上装完提示沙箱不可用；只补装依赖也修不了同版本里 apply-seccomp 在 asar 内导致的退出码 126，需要升级到含 `e8cc34f4` 的版本。
- `es-git@0.7.0` 的 gnu 预编译绑定引用 `__isoc23_strtol`（glibc 2.38），RHEL 9 上 Node 一加载就失败。构建前用 `scripts/release/rebuild-es-git.sh` 先对官方绑定做加载冒烟，能加载且不引用该符号就跳过重建；否则从同一 tag 源码重建。脚本跟随 `packages/core/package.json` 的版本。若需要重建而源码构建失败，CI 会直接失败，不会静默发布一个起不来的包。
- 安装：`sudo dnf install ./kepcup-<version>.x86_64.rpm`（aarch64 文件名对应 `aarch64`）。安装后应用内更新会按 rpm 类型走 electron-updater（与 deb 一样会弹 pkexec 要密码）。CI 的 `linux-rpm-verify` 会在 RHEL 9、RHEL 10 与 Fedora 容器里各装一次，检查 `ldd` 与 `bwrap` / `socat`。
- **不要让包拥有 `/usr/lib/.build-id`**。AlmaLinux 9 的 rpm 4.x 默认给每个 ELF 生成一条 build-id 符号链接，路径只由 GNU build-id 决定。KepCup 自带的 `rg` 与 ZCode、Cursor 等应用里的是同一份预编译二进制（linux-x64 的 BuildID 是 `4d3c2035eb828d86dce13de20f01283b4517d1ef`），链接路径相同，后装的包会被 dnf 拒绝。`electron-builder.yml` 的 `rpm.fpm` 传 `--rpm-rpmbuild-define=_build_id_links none`（fpm 1.17 转成 `rpmbuild --define`）。electron-builder 26.15.3 不会自己加这条；升级构建器之后它若已默认关闭，这条显式参数仍然保持关闭。ELF 内的 build-id 不变，应用不读这些链接。`linux-rpm` job 会检查产物文件列表里没有 `/.build-id/`。

**Flatpak（freedesktop 26.08）**

- `.flatpak` bundle 由 electron-builder 的 `flatpak` target 产出，runtime/sdk 用当前最新的 freedesktop 26.08，`org.electronjs.Electron2.BaseApp//26.08`；Fedora 43+ 及更老版本都能安装（runtime 与宿主发行版解耦）。
- 安装：`flatpak install --user ./kepcup-<version>-x86_64.flatpak`，运行 `flatpak run app.kepcup.desktop`。finish-args 给了 `home`、网络、摄像头/麦克风（`--device=all`）与 `org.freedesktop.Flatpak`（供 `flatpak-spawn --host`）。
- **已知限制**：Flatpak 的 seccomp 禁止创建用户命名空间，KepCup 在 Linux 上的 bubblewrap/srt 命令沙箱在 Flatpak 内跑不起来；执行宿主工具也需要执行层改用 `flatpak-spawn --host`（当前没改）。这两项属于产品适配，不是打包问题。

**Snap（core24，classic）**

- CI 在 Ubuntu 24.04 runner 上用 snapcraft 8.x（`--channel=8.x/stable`）和 `--destructive-mode` 构建，不需要 LXD/Multipass。base 是 core24（Ubuntu 24.04 用户态），同一份 snap 可运行在 Ubuntu 22.04 / 24.04 / 最新版上。snapcraft 9.1+ 不能用：electron-builder 把桌面文件写在 `snap/gui/` 并设置 `desktop: meta/gui/<app>.desktop`，9.1 的中介逻辑会去不存在的 `snap/meta/gui/` 找它（[canonical/snapcraft#6519](https://github.com/canonical/snapcraft/issues/6519)）。
- 采用 **classic confinement**：应用要执行用户机器上的 CLI/工具，严格约束下这些都不可见。代价是 classic snap 不能直接自动上架 Snap Store（需要人工审核），本地安装要显式加 `--classic`：
  `sudo snap install --dangerous --classic ./kepcup_<version>_amd64.snap`
- 若以后要上架 Snap Store，先确认其经典约束审核政策；打包本身已就绪。

## 团队服务端（apps/team-server）

**不随 release.yml 发布。** `apps/team-server` 与 `apps/team-console` 不进任何 GitHub Release 资产；两者也**不进 main**（只在 `team-server` 分支推进，首个商业发布前拆入闭源仓，见 [design/62-team-server/08-architecture-and-rollout.md](../design/62-team-server/08-architecture-and-rollout.md) §5）。注意 `release.yml` 各 build job 与 ci.yml 的 e2e 都会跑 `pnpm -r build`——team-server / team-console 只要进了被测分支就会被构建（依赖已进 `pnpm-lock.yaml`），不发布 ≠ 不构建。

- **部署产物**：宿主仓根 `pnpm build --team-server --target linux-x64|linux-arm64` 产出 `apps/team-server/deploy-out/`（自包含 `dist/` + `node_modules/` + `migrations/` + `web/` + `console/`）与 `apps/team-server/release/*.tar.gz`；Linux 手动运行见 `apps/team-server/server/DEPLOY.md`。
- **Docker 镜像构建**：样例与要点在 `apps/team-server/server/deploy/Dockerfile`（node:22-slim、非 root `kepcup`、`/data` 卷、EXPOSE 8643、镜像内零安装——直接 COPY `deploy-out/`，含 `node_modules`）与 `apps/team-server/server/deploy/docker-compose.yml`（Caddy / Nginx 反代 TLS、管理台暴露两方案）。镜像构建不在本仓库 CI 流程内执行，由运维环境构建；构建顺序 = `pnpm build --team-server --target linux-<arch>`（跨平台时走 Docker）→ `docker build --platform linux/<arch> -f apps/team-server/server/deploy/Dockerfile apps/team-server`。运行、首启、备份与安全边界见 [`apps/team-server/server/README.md`](../../apps/team-server/server/README.md)。
- **拆仓前提**：`apps/team-server` / `apps/team-console` 自成一包（依赖仅 `@kepcup/core` / `@kepcup/shared` / `ws` 与前端栈），拆入闭源仓后改依赖已发布的 core / shared 版本并确认权属（D134）。

## 待补充

发版前需要确认或补齐的事项：

- [ ] **首跑验证**：第一次发版（建议 `0.1.0`）时观察 release.yml 全流程。重点看：Windows 在 x64 runner 上交叉编译 arm64 原生模块；`-c.appx.*` 覆盖项生效且 `Verify store MSIX` 通过；`macos-15-intel` 上原生模块重编译；合并后的 `latest-mac.yml` 在 Intel 和 Apple Silicon 两种 Mac 上都能更新。
  - 已修：`scripts/dist.mjs` 用 `process.execPath` 直接跑 `electron-vite` / `electron-builder` CLI（避免 Windows 上 `spawnSync('pnpm')` 找不到 `pnpm.cmd`）；Linux `executableName: KepCup`（避免 AppImage 因 `@kepcup/desktop` 含 `@` 失败）。
- [ ] **商店首版与自动提交**：第一个带 `MSSTORE_*` 变量的版本构建后，用 `store-upload.mjs X.Y.Z --download-only` 取包并在 Partner Center 手工提交；审核通过、应用上架后把 `MSSTORE_AUTO_PUBLISH` 设为 `true` 并同步，观察下一版本的 `store` job 成功提交（注意上一个商店提交仍在认证中时不能重复提交）。
- [ ] **自动更新端到端**：装 `0.1.0` → 发 `0.1.1` → 三平台确认能收到更新并安装（[todo/cross-platform-acceptance.md](../../todo/cross-platform-acceptance.md) P13「自动更新端到端」）。
- [ ] **商店版开机自启**：MSIX 里 `app.setLoginItemSettings` 不生效，需要在清单里声明 StartupTask（electron-builder `appx.customExtensionsPath`），运行时改用 StartupTask API。在此之前，商店版设置页的「开机自启」开关不起作用。
- [x] **商店版更新界面**（2026-11-30）：`platform.info().updateChannel` 携带 `microsoft-store` / `mac-app-store` / `flatpak` / `snap`；渲染层隐藏设置页的检查/下载/安装入口、侧栏圆钮、进度卡片与版本过低页的检查按钮，设置页只显示「更新由 {store} 提供」；主进程托盘去掉「检查更新…」。普通安装（渠道为 null）行为不变。
- [ ] **Linux 新渠道首跑**：第一次带 rpm/flatpak/snap 的版本观察 `linux-rpm`（2 个容器 job）、`linux-rpm-verify`（5 个）、`linux-flatpak`、`linux-snap`。重点看 RHEL 9/10 容器里 `dnf install` 的依赖解析、es-git 源码重建耗时（vendored libgit2/openssl，约 10 分钟）、flatpak-builder 在 GitHub runner 上的 bwrap/rofiles-fuse 可用性。失败只影响该版本发布，修好后重跑工作流即可。
- [x] **Windows arm64 的 WSL rootfs**（2026-10-18 双架构接线解决）：rootfs job 现产 `resources/wsl/{x64,arm64}/` 双目录（arm64 容器跑在 qemu 上，`--platform` 与目标架构一一对应），electron-builder 按 `${arch}` 子目录取件；arm64 安装包不再带 x64 rootfs。**arm64 WSL2 真机自检仍留验证**——见 [todo/cross-platform-acceptance.md](../../todo/cross-platform-acceptance.md) P12。
- [ ] **品牌信息统一**：`apps/desktop/package.json` 的 `homepage`/`author.email` 用的是 `kepcup.app`，公开站点也是 `kepcup.app`；`kepcup.com` 只托管 OAuth/下载/注册表服务。商店和 Linux 包的元数据都会显示这些值。
- [x] **隐私政策 URL**（2026-11-30 更新）：`https://kepcup.app/privacy/` 是应用完整隐私政策（含 Store 版本、设备访问、AI 举报数据专节、365 天保留、IP 哈希、用户权利/儿童/政策变更；中英双语 `/zh/privacy/` 同步）。Store 提交的「隐私政策 URL」填它；`kepcup.com/privacy` 目前不是可用页面（营销站是 `kepcup.app`）。产品条款（`/terms/`）已增补 AI 生成内容与举报即同意条款。
- [ ] **商店 11.16 生成式 AI 披露（Partner Center 人工提交项）**：举报机制已内置——Bot 消息 👎 → 本机队列 → `reports.kepcup.com`（服务端去重/限流/365 天保留，处置流程见 [design/64-ai-content-reporting.md](../design/64-ai-content-reporting.md) 与 `scripts/report-triage.mjs`）。提交审核时还需人工完成：在 Partner Center 提交流程里勾选 live generative AI，并在商店描述 / 提交备注里披露生成式 AI 与举报渠道。建议文案（可按商店字数调整）：
  - 中文：KepCup 的 Bot 回复由实时生成式 AI 动态产生，可能不准确或不合适；应用内 Bot 消息旁提供 👎 举报入口，开发者会审查每条举报并采取相应措施。
  - English: KepCup's Bot replies are dynamically generated by live generative AI and may be inaccurate or inappropriate; a report tool (thumbs-down next to a Bot message) is built in, and the developer reviews each report and takes appropriate action.
- [ ] 可选：winget（`wingetcreate` / Komac 可以在 CI 里自动给 winget-pkgs 提 PR）、Homebrew Cask。两者都会自动跟踪 GitHub Release 的新版本。

## 故障排查

| 现象 | 原因与处理 |
|---|---|
| 手动触发 release 后没有发布 | 看 release 工作流 prepare job 的运行摘要：版本号没改（tag 已存在）、仍是 `0.0.0`，或带了预发布后缀 |
| Snap 报 `Failed to generate desktop file .../snap/meta/gui/kepcup.desktop` | snapcraft 9.1+ 回归。`linux-snap` 必须钉 `8.x/stable`，不要改回不带 `--channel` 的 `snap install snapcraft --classic` |
| RPM 冒烟报 `libnspr4.so: cannot open shared object file` | AlmaLinux 9 构建容器没装 Electron 运行时库。`dnf install` 要包含 `rpm.depends` 那一组（`nss` 带上 `nspr`），不能只写进 spec |
| RPM 报 `ruby: ... libcrypt.so.1: cannot open shared object file` | fpm 自带的 Ruby 需要 `libxcrypt-compat`。AlmaLinux 9 的 `libxcrypt` 只提供 `libcrypt.so.2` |
| RPM 装完设置页提示「沙箱不可用」（Fedora / RHEL） | 先看 `rpm -qp --requires` 是否含 `bubblewrap` / `socat`，再 `command -v bwrap socat`。v0.6.11 缺这两条 Requires，且 apply-seccomp 在 asar 内导致自检退出码 126；两者都已在下一版修复，补装依赖不能救 v0.6.11，需要升级 |
| Fedora / RHEL 上安装报 `file /usr/lib/.build-id/… conflicts with file from package zcode`（或 Cursor 等） | 两个包都拥有同一条 build-id 链接。自带 `rg` 与对方包里的是同一份 ELF。保持 `rpm.fpm` 的 `--rpm-rpmbuild-define=_build_id_links none`，不要改成带空格的单个参数（fpm 认不出） |
| macOS job 报 notarization 需要 3 个变量 | `APPLE_API_KEY_P8_PATH`/`APPLE_API_KEY_ID`/`APPLE_API_ISSUER` 只填了一部分。同步脚本会拦截这种情况，但 GitHub 网页上手改机密时不会 |
| 公证失败 `The signature of the binary is invalid` | 证书类型不对（必须是 Developer ID Application），或 `.p12` 导出时没带私钥 |
| publish job 报 `expected 2 latest-mac.yml` | 某个 macOS job 没产出更新清单。看该 job 日志，通常是签名失败 |
| `store-upload.mjs` 报 no release.yml run with a store-msix artifact 或下载失败 | 该 tag 对应提交的 release 工作流没走到 Windows 产物（构建失败），或 `store-msix` 工件已过期（90 天）。重跑工作流会因为 tag 已存在而跳过，所以过期的版本只能随下一个版本一起上商店；发版后尽快提交 |
| `msstore` 报 could not find a project publisher | 包不是 `.msix` 扩展名。CI 产物是 `KepCup-X.Y.Z-x64.msix`；`.appx` 虽然 Partner Center 手工接受，但 `msstore` CLI 只认 `.msix`/`.msixbundle`/`.msixupload` |
| `store` job 报应用不存在 / 没有已发布的提交 | 首次提交还没在 Partner Center 手工完成，或应用还没上架。先手工提交并等审核通过，再把 `MSSTORE_AUTO_PUBLISH` 设为 `true` |
| `store` job 报 submission 冲突 / 无法创建提交 | 上一个商店版本还在认证中。等认证结束（通常 1–3 个工作日）后本地跑 `store-upload.mjs` 重试；不要同时保留多个待审提交 |
| `Verify store MSIX` 报 Identity/Publisher 不匹配 | 仓库变量与 Partner Center「产品标识」不一致（大小写、`CN=` 前缀、空格都要完全一致）。改 `.env.release` 后重新跑同步脚本 |
| `Verify store MSIX` 报 MinVersion 低于商店门槛 | `electron-builder.yml` 的 `appx.minVersion` 被改低了。商店最低接受 `10.0.17763.0`（Windows 10 1809） |
| 打包版计算机操控报 `computer sidecar exited with code 1`（capabilities 记录），Electron Node 模式加载 `app.asar.unpacked/out/main/computer-sidecar.js` 报 `ERR_MODULE_NOT_FOUND`（`@kepcup/shared` 或 `./chunks/*`） | sidecar 不是自包含单文件（被拆出 chunk 或把 `@kepcup/shared` 留成 external）。它从 `app.asar.unpacked` 加载，看不到 `app.asar` 里的 chunk 与 node_modules。保持 `electron.vite.config.ts` 的 `computerSidecarPlugin`（`scripts/build-computer-sidecar.mjs`，esbuild 单文件内联），不要把它加回 main 的多入口 rollup；`pack-hooks.cjs` 的 afterPack 会静态阻止并做真实 import() 冒烟 |
| `msstore` 鉴权失败 | 客户端密钥过期，到 Partner Center 重新生成后更新 `.env.release` 并重跑同步脚本 |
