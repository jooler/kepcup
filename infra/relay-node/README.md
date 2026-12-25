# relay-node — `remote.kepcup.com` 中转的 Node 部署版（阿里云 ECS）

与 `infra/cloudflare/relay/` 的 Cloudflare Worker 版**协议完全一致**的远程遥控中转，可直接部署到自建服务器（阿里云 ECS 等）。
客户端（桌面 core、手机 PWA、原生壳）无需改动：仍使用 `https://remote.kepcup.com` 同源托管 PWA 与 `wss://remote.kepcup.com/ws/{sid}`。

```
infra/relay-node/
  src/server.ts          Node 入口：node:http + ws，/healthz、/ws/{sid}?role=anchor|viewer 与内置静态 PWA
  src/config.ts          环境变量解析（HOST / PORT / TRUST_PROXY / STATIC_DIR / APNS_*）
  src/apns.ts            APNs 发送器：ES256 JWT 缓存（node:crypto）+ HTTP/2（node:http2）
  src/main.ts            进程入口：启动 + SIGTERM/SIGINT 优雅退出
  scripts/build.mjs      esbuild 打成单文件 dist/main.cjs（含 ws，部署无需 node_modules）
  deploy/nginx-remote.kepcup.conf   静态 PWA 托管 + /healthz、/ws/ 反代
  deploy/relay-node.service         systemd unit（单实例）
  .env.example           运行配置样例
  test/                  定向单测（真实本机端口 + ws 客户端）
```

## 复用关系（不复制协议逻辑）

- 路由 / 生命周期 / 令牌桶 / 帧校验全部复用 `infra/cloudflare/relay/src/relay-session-logic.ts` 的纯类 `RelaySessionLogic`
  （从原 `relay-session.ts` 抽出，Worker 的 DO 接线与 Node 入口共用同一份代码；原先的 `./relay-session` 导出保持不变）。
- per-IP 会话上限复用 `infra/cloudflare/relay/src/ip-limiter.ts` 的 `IpSessionLimiter`，常量与 Worker 相同（上限 10、TTL 10 分钟、同 sid 重连幂等续期）。
- 替换的只有运行层：`Map<sid, RelaySessionLogic>` 代替每会话一个 Durable Object；`noServer` WebSocket 升级与连接事件接线；
  会话内 anchor / viewers 全空即删除并释放 TTL 定时器。
- 转发规则、viewers ≤5、单帧 ≤512KB、30 msg/s 突发 60、viewer 同源 Origin 校验、anchor TTL 与 `session_idle` 等行为与 Worker 版一致
  （详见 `infra/cloudflare/relay/README.md` 的「转发规则 / 生命周期与滥用防护」）。

Node 运行层与 Worker 的差异：

| 项 | Cloudflare Worker 版 | Node 版 |
| --- | --- | --- |
| 会话/连接状态 | Durable Object（hibernation） | 单进程内存 `Map`；会话为空即释放 |
| 静态 PWA | Worker Assets（SPA 回退） | Node 内置静态托管 `public/`（`STATIC_DIR`，SPA 回退 `index.html`）；也可继续由 Nginx 托管 |
| 客户端 IP | `cf-connecting-ip` | 默认 `socket.remoteAddress`；`TRUST_PROXY=1` 时才读取 Nginx 写入的 `X-Real-IP` / `X-Forwarded-For` |
| 监听范围 | 公网 | 默认只绑 `127.0.0.1:8787`，仅本机 Nginx 反代可达 |

## 环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | 监听地址；默认只允许本机 Nginx 反代访问 |
| `PORT` | `8787` | 监听端口（1–65535 整数） |
| `TRUST_PROXY` | `0` | `1/true/yes/on` 时信任 `X-Real-IP`（其次 `X-Forwarded-For` 首跳，必须是合法 IP）作为 per-IP 限流键；其他布尔写法为关；未知值启动报错 |
| `STATIC_DIR` | `public` | 静态 PWA 目录（相对运行目录解析为绝对路径）；`/healthz`、`/ws/` 优先，`/api` 与 `/admin` 恒回 JSON 404、`/rpc` 回 404（配对模式语义，不落 SPA 回退），其余 GET/HEAD 读文件，页面请求/未知路径回退 `index.html`，缺失资源 404，拒绝点文件与路径穿越 |
| `APNS_ENABLED` | 自动（凭据齐全即启用） | `0/false/no/off` 显式关闭；非法值降级 disabled（不阻塞启动） |
| `APNS_KEY_ID` | — | Apple Developer AuthKey 的 Key ID（JWT `kid`） |
| `APNS_TEAM_ID` | — | Apple Developer Team ID（JWT `iss`） |
| `APNS_KEY_P8` | — | `.p8` 私钥：文件路径（如 `/etc/kepcup-relay/AuthKey_XXX.p8`，权限 600）、PEM 文本或 base64 编码的 PEM；必须是 P-256 EC 私钥 |
| `APNS_BUNDLE_ID` | — | iOS App 的 bundle id（`apns-topic`，当前 `app.kepcup.desktop`） |

### APNs 推送（可选）

iPhone 遥控端（Capacitor 原生壳）需要「对话弹出授权请求时收到系统通知」：桌面 core（anchor）经已有中转会话上行明文
`push.request`（`did` = 目标配对设备，`data` = `{ requestId, token, platform: 'ios', environment, payload? }`），
中转用环境变量里的 APNs 密钥调用 Apple 推送服务，再以 `push.result`（`data` = `{ requestId, status, httpStatus?, reason?, retryable? }`）
回给同一个 anchor。

- 结果状态：`sent`（APNs 200）/ `unregistered`（APNs 410，token 失效）/ `failed`（其它 APNs / 网络错误）/
  `disabled`（中转未配置 APNs，降级不发送）/ `invalid`（请求校验失败）/ `throttled`（并发队列满）。
- 默认文案固定通用（标题 `KepCup`、正文「有新的授权请求」），避免通知栏泄露对话 / 审批内容；桌面 core 可显式覆盖
  `payload.title/body`，可选 `collapseId`（`apns-collapse-id`）、`threadId`（`aps.thread-id`）、`pushType`（`alert` / `background`）。
- 幂等：同一会话内相同 `requestId` 进行中合并为一次 APNs 调用，`sent` / `unregistered` 终态在内存缓存 5 分钟（尽力而为，
  重启即失）；可重试失败不缓存，允许同 id 重试。
- JWT 缓存 50 分钟；`403 ExpiredProviderToken` 自动刷新重试一次；并发闸门默认 4 并发 + 32 排队，超出回 `throttled`。
- 中转不持久化 token / payload；错误日志只输出 APNs 状态与 `reason`，不记录 token、通知内容、会话 id 或 IP。
- 未配置 `APNS_*` 时启动日志会打印 `apns push disabled (...)`，中转转发不受影响。
- 线上部署（`remote.yihu.team` / `remote.kepcup.com`）需在服务器环境变量里补齐上述 `APNS_*` 并重建 `dist/main.cjs` 后重启；
  **不要把真实密钥写进仓库**。

- 生产建议：Node 保持 `HOST=127.0.0.1` + `TRUST_PROXY=1`（Nginx 在 `location /ws/` 用 `$remote_addr` 覆写 `X-Real-IP`），
  安全组不要放行 8787；这样客户端直连不到 Node，无法伪造 IP 头绕过限流。
- 如果 Node 直接对公网暴露（不推荐），必须 `TRUST_PROXY=0`。
- 日志只输出生命周期事件（监听地址、信号、关闭、服务器级错误），**不记录客户端 IP 或会话 id**。

## 本地构建 / 测试 / 运行

```bash
pnpm install --frozen-lockfile
pnpm --filter @kepcup/relay-node typecheck
pnpm --filter @kepcup/relay-node build          # → infra/relay-node/dist/main.cjs（单文件）
node scripts/run-tests.mjs run infra/relay-node # 定向单测（40 例）
HOST=127.0.0.1 PORT=8787 node infra/relay-node/dist/main.cjs
curl -fsS http://127.0.0.1:8787/healthz         # → ok
```

`dist/main.cjs` 是自包含 bundle（`ws` 已打入，仅保留可选原生加速依赖 `bufferutil` / `utf-8-validate` 为 external，未安装时走纯 JS），
复制到服务器即可运行，不需要在 ECS 上安装 `node_modules`（需要 Node.js ≥ 22.19）。

> 已验证范围：本仓库本机通过上述构建、typecheck、eslint/prettier、40 个定向单测，并在**没有 node_modules 的临时目录**里用 `node dist/main.cjs`
> 验证 `/healthz` 与静态/路由响应。ECS 上的 systemd、Nginx、证书、DNS 切换步骤需按实际环境逐项核对。

## 两种静态托管方式

- **Nginx 托管静态 + 部分路径反代**（`deploy/nginx-remote.kepcup.conf`，见下方步骤）：Nginx 直接把 `/` 指向 `public/`，只把 `/healthz`、`/ws/` 反代给 Node。
- **整域名反代给 Node**（例如宝塔「Node 项目 → 外网映射」）：Nginx 把 `location /` 全部反代到 `127.0.0.1:8787`，此时由 Node 从 `public/`（或 `STATIC_DIR` 指定目录）托管 PWA，开箱即用。Node 的同源 Origin 校验已兼容反代传 `Host $host:$server_port`（如 `remote.yihu.team:443`）。

## 部署到阿里云 ECS

以下以 Ubuntu / Debian 系命令为例（Alibaba Cloud Linux / CentOS 换成 `dnf` / `nginx` / `certbot` 对应包）。
这些 ECS 侧步骤是操作步骤模板，本次只在本机验证了构建、测试与 `dist/main.cjs` 独立运行，**未实际在 ECS 上执行**；每步按实际环境核对后再继续。

### 0. 前置条件

- 域名 `remote.kepcup.com`；ECS 安全组只放行 TCP 80/443（以及你的 SSH 管理端口），**不要放行 8787**。
- **国内地域 ECS**：域名需先完成 ICP 备案，否则 80/443 会被拦截；未备案时可先选非大陆地域验证。
- 安装 Node.js ≥ 22.19、Nginx、certbot（示例：NodeSource `setup_22.x`；或发行版自带满足版本要求的 nodejs）。
  `curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt-get install -y nodejs nginx certbot python3-certbot-nginx`

### 1. 准备产物

在构建机（或在 ECS 上 clone 仓库）执行：

```bash
pnpm install --frozen-lockfile
pnpm --filter @kepcup/relay-node build
pnpm --filter @kepcup/desktop build:web   # PWA 产物输出到 infra/cloudflare/relay/public/
```

复制到 ECS：

```bash
sudo install -d /opt/kepcup-relay/dist /var/www/remote-kepcup /etc/kepcup-relay
sudo install -m 644 infra/relay-node/dist/main.cjs /opt/kepcup-relay/dist/main.cjs
sudo cp -r infra/cloudflare/relay/public/. /var/www/remote-kepcup/
```

### 2. systemd 运行 Node 中转

```bash
sudo useradd --system --no-create-home --shell /usr/sbin/nologin kepcup-relay || true
sudo install -m 640 -g kepcup-relay infra/relay-node/.env.example /etc/kepcup-relay/relay.env
# 编辑 /etc/kepcup-relay/relay.env：HOST=127.0.0.1、PORT=8787、TRUST_PROXY=1
sudo install -m 644 infra/relay-node/deploy/relay-node.service /etc/systemd/system/relay-node.service
# 如 `command -v node` 不是 /usr/bin/node，改 unit 里的 ExecStart
sudo systemctl daemon-reload
sudo systemctl enable --now relay-node
curl -fsS http://127.0.0.1:8787/healthz   # → ok
```

### 3. Nginx 静态托管 + 反向代理 + TLS

```bash
sudo install -m 644 infra/relay-node/deploy/nginx-remote.kepcup.conf /etc/nginx/conf.d/remote.kepcup.conf
# Debian/Ubuntu 若 nginx.conf 已 include sites-enabled，可放到 /etc/nginx/sites-available 并链接过去
sudo nginx -t && sudo systemctl reload nginx
sudo certbot --nginx -d remote.kepcup.com --redirect   # 自动加 443/TLS 与 HTTP→HTTPS 跳转
curl -fsS https://remote.kepcup.com/healthz            # → ok
curl -fsSI https://remote.kepcup.com/ | head -1        # → HTTP/2 200（PWA index.html）
```

配置关键点（见 `deploy/nginx-remote.kepcup.conf` 注释）：`location /ws/` 必须保留原始 Host（`proxy_set_header Host $host`），
否则 viewer 的 Origin 同源校验会返回 403；需要 `Upgrade` / `Connection "upgrade"`、`proxy_buffering off`，
`proxy_read_timeout` 大于应用层 30s 心跳；`X-Real-IP $remote_addr` 供 Node 在 `TRUST_PROXY=1` 时做每 IP 限流。
`$host` 不带端口，标准 443 访问与原 Worker 的 `url.host` 语义一致；若临时在非 443 端口测试，需改用 `$http_host` 并同步调整 Origin 比较预期。

### 4. 冒烟验证

在仓库目录（任意能联网的机器）运行现有冒烟脚本：

```bash
node infra/cloudflare/relay/verify.mjs https://remote.kepcup.com
```

会检查 `/healthz`、静态资产 `/` 与 WSS 握手（合法 ULID viewer 可升级，非法 sid/role 被 400 拒绝）。
另可用真实桌面端发起配对 + 手机扫码完成端到端验收。

### 5. DNS 切到 ECS 并停用 Worker custom domain

1. 提前把 `remote.kepcup.com` 的 DNS TTL 调低（如 60s），等旧 TTL 过期。
2. 在 Cloudflare 控制台（或 `wrangler`）**移除 Worker `kepcup-relay` 的 custom domain `remote.kepcup.com`**，使 Cloudflare 不再用
   Worker 接管该主机名（对应 `infra/cloudflare/relay/wrangler.jsonc` 的 `routes` 配置需在真正切换时同步调整/移除）。
3. 在同一 DNS 区添加 `A` 记录 `remote.kepcup.com → <ECS 公网 IP>`，**代理状态关闭（灰云 / DNS only）**：让域名直接解析到 ECS，
   避免 Cloudflare 代理链路带来的额外时延与 WSS/证书复杂度。若域名 DNS 不在 Cloudflare，直接在 DNS 服务商改 A 记录即可。
4. 等待 DNS 生效后再次执行 `verify.mjs` 与真机扫码验收；确认 `dig +short remote.kepcup.com` 指向 ECS 公网 IP。
   切换判据：`verify.mjs` 全绿 + 真机扫码配对成功 + `journalctl -u relay-node` 无持续报错。
5. 回滚兜底：Worker 代码与部署先保留。若 `verify.mjs` 失败、握手出现 403/5xx 或静态资源 502/404，先删除该 A 记录并
   恢复 Worker 的 custom domain（`wrangler deploy`），不要继续删除 Worker 部署；客户端会自动重连回 Worker。
   中转零持久化，两侧都无状态数据需要迁移；配对设备 / 会话 id 保存在桌面端，不受影响。

### 6. 日常运维

- 查看日志：`journalctl -u relay-node -f`（只有生命周期 / 服务器级错误，不含客户端 IP）。
- 重启 / 升级：替换 `/opt/kepcup-relay/dist/main.cjs` 后 `sudo systemctl restart relay-node`；
  升级 PWA：重建 `public/` 后用 `rsync`/`cp -r` 覆盖 `/var/www/remote-kepcup/`（无需重启 Node）。
- 单实例约束：会话表与 per-IP 限流都在进程内存中，**只能单实例运行**；多实例需要额外做同 sid 粘性与共享限流，当前不支持。
- 资源与滥用防护与 Worker 版一致（viewer ≤5、令牌桶 30 msg/s 突发 60、单帧 ≤512KB、每 IP 会话上限 10、viewer 同源 Origin 校验）。
