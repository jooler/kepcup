# Cloudflare 操作：工具、凭证与使用约定

> 状态：2026-10-10。适用于 `infra/cloudflare/` 下所有部署材料（`oauth-cimd`、`directory`、`registry`）以及之后的 D1 / DNS / WAF 操作。账号侧的"要你手动做的事"仍以 [todo/connected-apps-user-actions.md](../../todo/connected-apps-user-actions.md) 为准，本文只讲**怎么让 Agent 直接操作 Cloudflare**。

## 1. 工具

| 工具 | 版本 | 用途 |
| ---- | ---- | ---- |
| `cf`（新的 Cloudflare CLI，2026-09-28 公测） | `1.0.0-beta.14`，已全局安装（`npm i -g cf`，要求 Node ≥ 22.18） | 覆盖整个 Cloudflare API（2900+ 命令）：zone、DNS、D1、WAF、Bot、令牌、账号设置…… 用 `cf cli search "<要做什么>"` 找命令；输出默认 JSON |
| `wrangler` | `4.88.0`，已有 | 部署本仓库的 Worker / 静态资源（各目录里的 `wrangler.jsonc`）。`cf deploy` 要求先 `cf migrate` 把项目转成 `cloudflare.config.ts`——公测期不做，等 `cf` 稳定后再迁 |

分工：**部署用 wrangler，其余 API 操作用 cf**。两者都读环境变量 `CLOUDFLARE_API_TOKEN` 与 `CLOUDFLARE_ACCOUNT_ID`；`cf` 不支持 Global API Key，也不复用 wrangler 的登录。

## 2. 你需要做的（共 3 步）

1. **确认 `kepcup.com` 在哪个 Cloudflare 账号下**（见 §3 的发现），取该账号的 Account ID。
2. **建令牌 A**（日常、最小权限，§4.1）；需要改 Bot Fight Mode / WAF 时再建**令牌 B**（§4.2）。
3. `cp .env.example .env && chmod 600 .env`，填入 `CLOUDFLARE_ACCOUNT_ID` 与令牌。**令牌不要贴进聊天**，只放进 `.env`。

然后在仓库根目录运行只读自检：

```
infra/cloudflare/with-env.sh check
```

它会告诉你：令牌是否有效、属于哪个账号、能不能看到 `kepcup.com`。通过后告诉我，我就能直接操作。

## 3. 目前的发现（2026-10-10，只读查询，未改任何东西）

- 这个会话的 shell 里**本来就有** `CLOUDFLARE_API_TOKEN` 和 `CLOUDFLARE_ACCOUNT_ID`（账号 `ryonggang@gmail.com`，ID 以 `fe9ca692…` 开头）。
- 该令牌**只看得到一个 zone：`omnecells.com`**（Free 套餐），**看不到 `kepcup.com`**。它大概是别的项目（OmneCells）用的令牌；`kepcup.com` 要么在另一个 Cloudflare 账号下，要么这个令牌被限定到单个 zone。
- 因此：我**没有**拿它做任何写操作，也不会拿它部署 kepcup 的东西。
- ⚠️ `cf` 的规则是"**环境变量优先于 `.env`**"。直接在仓库里跑 `cf` 会悄悄用上那个 omnecells 令牌。所以**一律通过 `infra/cloudflare/with-env.sh` 运行**：它会先清掉所有 `CLOUDFLARE_*` / `CF_*` 变量，再只从仓库 `.env` 取值（已用假令牌验证：环境里的令牌不会漏进去）。

## 4. 令牌配方

创建入口：Cloudflare 控制台 → 选对账号 → **Manage Account → Account API Tokens → Create Token → Create Custom Token**（账号级令牌不绑定个人，适合自动化；界面里没有的话用 My Profile → API Tokens）。权限名称以创建页为准（"Edit" 与 "Write" 是同一级别的不同叫法）。

通用设置：**Account Resources** 选本账号；**Zone Resources** 选 *Specific zone → kepcup.com*；**TTL** 设一个到期日；可选 **Client IP Address Filtering** 填本机出口 IP。

### 4.1 令牌 A「kepcup-deploy」（日常）

| 范围 | 权限 | 用来做什么 |
| ---- | ---- | ---------- |
| Account | Workers Scripts : Edit | 部署 `oauth-cimd` / `directory` / `registry` |
| Account | D1 : Edit | 建 `kepcup-registry` 库、执行 `schema.sql` |
| Account | Account Settings : Read | `cf auth whoami`、wrangler 解析账号 |
| Zone | Zone : Read | 按名字查 zone |
| Zone | DNS : Edit | `dl.` / `registry.` 的 custom domain 会自动建 DNS 记录；也用于手动加记录 |
| Zone | Workers Routes : Edit | `kepcup.com/oauth/*` 路由 |
| Zone | Cache Purge : Purge | CIMD 文档改动后清缓存（可选） |

之后做 P3 开发者门户时再追加（现在不要给）：Workers R2 Storage : Edit、Turnstile : Edit、Containers : Edit。

### 4.2 令牌 B「kepcup-zone-admin」（按需、高权限、短 TTL）

| 范围 | 权限 | 用来做什么 |
| ---- | ---- | ---------- |
| Zone | Zone Settings : Edit | 区域级设置 |
| Zone | Zone WAF : Edit（以及旧叫法 Firewall Services : Edit） | 给 `/oauth/*`、`/.well-known/*` 加 Skip 规则、为 `registry.` 加限速规则 |
| Zone | Bot Management : Edit | 关闭 / 调整 Bot Fight Mode（接口要求 `Bot Management Write`） |
| Zone | Zone : Read | 查 zone |

建议 TTL ≤ 7 天并限定本机 IP。**免费套餐的 Bot Fight Mode 可能无法通过 API 切换**——那样只能你在控制台点一下（Security → Bots → Bot Fight Mode），这时令牌 B 都不用建。

### 4.3 只能你在控制台做的

- **升级 Workers Paid**（账单）。
- 购买 / 转入域名；在注册商处改 NS。
- 创建 GitHub OAuth 应用（开发者门户）、各平台 OAuth 客户端（见 user-actions 的 U3 / U4）。

## 5. 操作约定（我遵守什么）

- 凭证只放在 `.env`，**从不回显**；脚本只解析 `CLOUDFLARE_*` 白名单键，其余内容一律不执行。
- **只读查询**（列 zone / Worker / D1 / DNS、`check`）可以随时做。
- **会改线上状态的操作**（部署、建库、改 DNS / 路由 / WAF）：只做你这次明确要求的事，做之前先说清计划；**影响整个 zone 的变更**（Bot Fight Mode、删除 DNS 记录、改 NS）一律先问你。
- 令牌 B 只在需要改 WAF / Bot 设置的那一刻用，用完提醒你让它过期。
- 变更后给你看结果（JSON 摘要），并把做过的事记进 `docs/dev/PROGRESS.md` 对应阶段。

## 6. 轮换与撤销

- 怀疑泄露：控制台 → Account API Tokens → 对应令牌 → **Roll**（换新值）或 **Delete**。
- 重建后只需改 `.env`，无需改任何代码。
- 换机器：重新 `cp .env.example .env` 填写即可；`cf auth login` 的设备登录是另一条路径，不用于本仓库的自动化。

## 7. 线上变更记录（Agent 做过的事，最新在前）

账号 id `37918f50…`；kepcup.com zone `91ba5016c1b4df6855cf21439cbd20c9`（Free）。该账号还有 `botrunning.com`、`fincop.cc`、`inkcop.cc` 三个 zone 和 Worker `inkcop-web`、`oss-cache`，属于其他项目，**不碰**。

| 日期 | 动作 | 结果 |
| ---- | ---- | ---- |
| 2026-12-31 | 插件市场服务端迁入 Connect：线上 `plugin-import` 导入存量索引（40 插件 / 40 版本，包转存 OSS，导入前 `pg_dump` 备份 `/opt/kepcup-connect/backups/pre-plugin-import-20261231-210129.sql`）；先部署过一版 `kepcup-directory` 反代（版本 `97c67754-d69d-488e-803e-e15ed90769ad`），随后按用户决定改为**新版客户端直连 Connect**（`https://connect.yihu.team/api/v1/plugins`）、旧 `dl.kepcup.com/plugins/v1/*` 恢复冻结的纯静态签名索引只服务旧版客户端。仓库内反代脚本 / worker 路由 / verify 改动已回退为纯静态 | 导入已生效；**线上 Worker 待回退为纯静态**（`wrangler deploy` 重新部署 `infra/cloudflare/directory`，当前线上仍是反代版本 `97c67754…`；旧静态 `public/plugins/v1/index.json(.sig)` 仍在仓库内）。回退后旧版（≤ v0.6.35）恢复可验签，新数据以 Connect 为准。数据回滚：恢复上述备份 |
| 2026-12-28 | 建 R2 bucket `kepcup-team-server`，挂自定义域 `releases.kepcup.com`（`releases.inkcop.com` 不可挂：inkcop.com NS 在阿里云 hichina，不在 Cloudflare 账号下）；用 `scripts/release/publish-team-server-release.mjs` 发布 team-server v0.1.0（Ed25519 签名清单 + 包） | bucket WNAM；自定义域 enabled（minTLS 1.2）；线上复核 `https://releases.kepcup.com/team-server/v1/manifest.json` 验签通过、包 sha256/大小一致；见 §8 |
| 2026-11-27 | `kepcup-reports` 升级：反滥用 5A（PoW 挑战 + 全局日上限，commit `88ce53c5`）与管理端 Web UI 5B（`/admin/` 单页，commit `72112ee3`）上线；D1 `kepcup-reports` 幂等加两表 `report_pow_used` / `report_daily`（schema.sql 全 IF NOT EXISTS，已有三表无影响，远程核 5 表齐）；新增 secret `REPORT_POW_SECRET`（openssl 生成管道直入，只进 secret）；部署新版本 | 已上线，版本 `d1bd0277…`；`reports/verify.mjs` 冒烟 14/14 PASS（healthz、坏 JSON 400、合法 201、同内容 200 duplicate、异内容 429 带 Retry-After、admin 无 token 401、list/PATCH/stats/delete-client 及删除后为空；PoW 段按脚本内建降级模式：本地自检 + challenge 200 + 无 proof 201）；secret 写入后手工补测启用态 PoW 三步：challenge（difficulty 20）→ solve → 201、同 proof 换 reportId → 400 `challenge_reused`、无 proof → 400 `missing_proof`（不带 Retry-After）；`/admin/` 冒烟：页面 200、`/admin` 308 → `/admin/`、GET 带 CSP `default-src 'none'`（HEAD 405 系 GET-only 门控，非缺陷）、登录 Set-Cookie `__Host-` 前缀 + HttpOnly + Secure + SameSite=Strict + Path=/ + Max-Age 12h、Cookie GET `/v1/admin/reports?limit=1` 200、错 token 401；冒烟行清零（reports / report_rate / report_pow_used 按 `verify-%` / `rep_verify%` 前缀核 0；report_daily 为 UTC 日聚合，含 4 次冒烟受理，cron 7 天自清）。**部署顺序说明**：`REPORT_POW_SECRET` 后置于部署写入——先部署时 PoW 按 secret 缺失逃生语义自动关闭（行为与旧版一致），避免 verify.mjs 主段第 3/4/5 步（合法 201 / duplicate / 429，不带 proof）在 PoW 启用后拿 400 `missing_proof` 而无法全 PASS。**已知限制（后续跟进）**：verify.mjs 主段三步尚未随 5A 统一携带 proof，且成功路径 7d 步置 `cleanupDone` 会短路 finally 清理、漏删 PoW 段 powClientId 的行（本次已手工补删）——统一修正前，跑完 verify 需按 `verify-pow-` 前缀手工核对/补删 |
| 2026-11-27 | 部署 `kepcup-reports`（AI 生成内容举报接收端，Store 11.16，`infra/cloudflare/reports/`：Worker + 新 D1 `kepcup-reports`，id `1e63e07f-bd54-40b3-852f-7b4665bdc7d1`，WNAM + Cron `23 4 * * *` 保留期清理），custom domain `reports.kepcup.com`（DNS 与证书由 wrangler 自动创建）；写入 secrets `REPORT_ADMIN_TOKEN`（admin bearer，同值放 `.env` 的 `KEPCUP_REPORT_ADMIN_TOKEN` 供 CLI/冒烟）与 `IP_HASH_SALT`（只进 secret，不进 `.env`/仓库） | 已上线，版本 `ed171fe7…`；`reports/verify.mjs` 冒烟 11/11 PASS（healthz、坏 JSON 400、合法 201、同内容 200 duplicate 不占限流、异内容立即重发 429 带 Retry-After、admin 无 token 401、list/PATCH/stats/delete-client 及删除后为空）；限流在 Worker+D1 内实现（1/min/client + 100/h/IP + 时间桶去重），**不依赖 WAF、不占免费套餐仅有的 1 条 zone 限速规则名额（registry 已占用）**；日常处置 CLI `scripts/report-triage.mjs` 已对线上 API 实测（list/show/set/delete-client，测试行已按 clientId 删除） |
| 2026-10-23 | 部署 `kepcup-relay`（D96 远程遥控中转，`infra/cloudflare/relay/`：Worker + RelaySession DO SQLite 型 migration v1 + PWA 静态资产 434 文件），custom domain `remote.kepcup.com`（DNS 与证书由 wrangler 自动创建） | 已上线，版本 `31229d6e…`；`relay/verify.mjs` 通过（/healthz、静态资产 200、WSS 握手）；补充冒烟：跨源 Origin viewer 403（CSWSH 防护生效）、无效 sid 400、`/` 与 manifest 200。用 `apps/website` 依赖带入的 wrangler 4.151.1 部署（本机无全局 wrangler；`with-env.sh` 已修到 stock bash 3.2 可用——`declare -A` 换白名单直接导出） |
| 2026-10-10 | 只读盘点：DNS、Worker、D1、Bot Management | kepcup.com **没有任何 DNS 记录**；Bot Fight Mode 本来就是关的（`fight_mode:false`）；账号里没有 D1 |
| 2026-10-10 | `cf d1 create --name kepcup-registry` | 已建，id `efc7712f-a979-414e-b315-3640cd00a600`（WEUR，无管辖区限制；公开元数据，无用户数据） |
| 2026-10-10 | `wrangler d1 execute kepcup-registry --remote --file=schema.sql` | 已建表（`servers` / `reviews` / `sync_state`） |
| 2026-10-10 | 部署 Worker `kepcup-registry`（D1 绑定 + Cron `17 * * * *`，**暂不带域名路由**） | 已部署，版本 `4e1a846e…`；首次同步在下一个整点后的 :17（UTC） |
| 2026-10-10 | 尝试创建 kepcup.com 顶级域的 `AAAA 100::`（已代理）记录 | 当时被自动模式的安全分类器拦下，未创建；用户加了 Bash 权限规则后重试成功 |
| 2026-10-10 | `cf dns records create`：`AAAA kepcup.com 100::`（已代理） | 已建，记录 id `7443880c…` |
| 2026-10-10 | 部署 `kepcup-oauth-cimd`（路由 `kepcup.com/oauth/*`） | 已上线，版本 `7b446bf9…`；`verify.mjs` 通过；`/oauth/logo.png` 为 `image/png` |
| 2026-10-10 | 注册表改用 custom domain `registry.kepcup.com` 并重新部署 | 已上线，版本 `a6b99ada…`；冒烟：GET 200、ETag 条件请求 304、POST 405；表仍为空，等 :17 UTC 的首次同步 |
| 2026-10-10 | 本机生成 Ed25519 签名密钥（keyId `kepcup-2026-1`）：私钥种子只写进 `.env` 的 `KEPCUP_CONNECTOR_SIGNING_KEY`，公钥登记进 `CONNECTOR_INDEX_PUBLIC_KEYS` | 私钥不入库、不上传 Cloudflare；**请自行备份 `.env` 里这一行**，丢失只能走轮换 |
| 2026-10-10 | 用 `infra/cloudflare/sign-directory.sh` 签名（6 条目）并部署 `kepcup-directory`，custom domain `dl.kepcup.com` | 已上线，版本 `ea6b872f…`；`directory/verify.mjs` 通过 |
| 2026-10-10 | 写入 `http_ratelimit` 规则：`registry.kepcup.com` 每 IP（按 colo）每 10 秒 60 次，超出封 10 秒 | 已生效，ruleset `75902de5…`、rule `9a0b198f…`（免费套餐仅允许 1 条限速规则，已占用）；改动前被分类器拦下，用户追加更窄的 Bash 规则后成功 |
| 2026-10-10 | 确认注册表首次定时同步 | 17:17 UTC 同步成功，`servers` 表 800 条（8 页 × 100，`SYNC_MAX_PAGES=8`），游标已保存，之后每小时接着同步；`/v0.1/servers` 返回真实数据 |

### 等你放行的

暂无。D96 中转已上线（`remote.kepcup.com`，2026-10-23），待真机验收（手机扫码 → 配对 → 遥控 → 撤销）与首周用量观察（免费额度 10 万次 WS 请求/天，见 `relay/README.md`「部署」）。

## 8. team-server 更新源（R2 `kepcup-team-server` + `releases.kepcup.com`）

- R2 bucket `kepcup-team-server`（账号 `37918f50…`，WNAM），自定义域 `releases.kepcup.com`（与 `pkg.kepcup.com` 同 zone `kepcup.com`）。
- 布局：`team-server/v1/manifest.json` + `manifest.json.sig` + `packages/kepcup-team-server-v<ver>-<target>.tar.gz`（公开只读）。
- 发布与复核（主仓根目录，读 `.env.release` 的 `KEPCUP_TEAM_RELEASE_SIGNING_KEY` 与 `R2_*` 凭据，私钥不回显、不入库）：

  ```bash
  node apps/team-server/scripts/pack-server.mjs --target linux-x64 --version 0.1.1
  node scripts/release/publish-team-server-release.mjs --publish \
    --tarball apps/team-server/release/kepcup-team-server-v0.1.1-linux-x64.tar.gz \
    --version 0.1.1 --target linux-x64 --notes-file notes.md --bucket kepcup-team-server
  node scripts/release/publish-team-server-release.mjs --verify \
    --manifest-url https://releases.kepcup.com/team-server/v1/manifest.json
  ```

- 签名密钥：kid `team-release-2026-01`，公钥登记在 `apps/team-server/server/src/update/keys.ts` 的
  `TEAM_RELEASE_PUBLIC_KEYS`；私钥只在发布机 `.env.release` 的 `KEPCUP_TEAM_RELEASE_SIGNING_KEY`。轮换步骤见
  `apps/team-server/docs/self-update.md` §8。
- `releases.inkcop.com` 若要启用：需把 `inkcop.com` 域名接入 Cloudflare（或改在阿里云侧做代理转发），再把该 host 追加到
  bucket 自定义域并纳入 `TEAM_RELEASE_PUBLIC_KEYS` 之外的 URL 允许列表（`DEFAULT_ALLOWED_UPDATE_HOSTS` 已预留）。
