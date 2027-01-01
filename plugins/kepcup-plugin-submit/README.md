# KepCup 插件投稿（io.kepcup/plugin-submit）

把 KepCup 插件投稿到官方插件市场（Connect 标准投稿流程）：短信验证码登录 Connect、本地校验插件目录与 `.kepcup` 插件包、查阅内置开发者指南、申请预签名直传并提交新插件 / 新版本、查看审核状态、修改插件信息、上传 README 图片、撤回待审投稿或自主下架。

- 形态：`instances: ['mcp']` 的 **MCPB 实例模版** + 一个短技能（`skills/plugin-submit/SKILL.md`）；不改宿主 core，也不依赖客户端登录态。
- 登录：**用户在终端运行插件自带的登录 CLI** 输入手机号与短信验证码（Agent 全程不接触验证码），凭据只保存在本机；插件进程与 CLI 按手机号哈希读取同一份凭据。
- 依赖：内嵌工具（`mcp/kepcup-plugin-submit.mcpb`）只用 Node 内置模块，无第三方运行时依赖，离线可构建。

## 工具清单

只读工具可直接调用；写操作每次需要确认（提交 / 撤回 / 下架的卡片带警示色）。

| 工具 | 风险分级 | 作用 |
|---|---|---|
| `get_connect_account` | read | 查看当前条目登录状态、Connect 账号与绑定身份（不返回 token） |
| `get_login_command` | read | 返回当前安装目录下的真实终端登录命令（含 status / logout 命令） |
| `list_my_plugins` | read | 查询我名下的插件投稿与审核状态（status / rejectReason / pendingVersion） |
| `check_plugin_package` | read | 本地预检 `.kepcup` 插件包（不联网、不上传），返回 errors / warnings / sha256 / 提取的 id 与版本 |
| `get_plugin_guide` | read | 读取内置开发者指南（overview / manifest / contributions / fields-credentials / security / validate-pack / submit-review / checklist） |
| `validate_plugin` | read | 离线校验插件源码目录（精简复刻仓库 `kepcup-app validate` 的 plugin 模式） |
| `init_plugin` | write | 在指定目录生成插件骨架（plugin.json + README + NOTICE + icon + 示例技能） |
| `create_plugin_upload` | write | 申请预签名直传票据（本地记录票据，返回 uploadId；不上传文件） |
| `put_plugin_package` | write | 把插件包直传到预签名地址（只允许 https、不跟随重定向、不带 Authorization） |
| `submit_plugin` | destructive | 提交新插件投稿（进入 pending_review；支持 `upload_id` 或 `package_path` 单步） |
| `submit_plugin_version` | destructive | 为已有插件提交新版本（版本号必须严格大于当前最高版本） |
| `update_my_plugin` | write | 修改我名下插件的名称 / 简介 / README |
| `withdraw_plugin_submission` | destructive | 撤回待审核投稿（仅 pending_review） |
| `unpublish_my_plugin` | destructive | 自主下架已上架插件（从市场索引移除） |
| `upload_readme_image` | write | 上传 README 图片（PNG / JPEG / WebP / GIF ≤10MiB，拒 SVG）并返回 `kepcup-media://{mediaKey}` |

## 安装与启用

1. 安装插件后进入「扩展中心 → 已安装 → KepCup 插件投稿 → 管理」添加条目：
   - `note`（选填）：便于识别的备注，Bot 会在工具描述里看到「当前条目：…」。
   - `phone`（必填）：Connect 账号手机号，**E.164 格式**（带 `+`、无空格，如 `+8613800000000`）。
2. 在 Bot 详情展开本插件卡片勾选绑定该条目。
3. 登录见下一节；未登录时账号 / 投稿类工具会返回 `NOT_LOGGED_IN` 并提示先调用 `get_login_command`。

## 登录（CLI，验证码不经过对话）

在对话里让 Bot 调用 `get_login_command`，把返回的 `command` 复制到本机终端运行（命令包含当前安装目录的实际 node 与 `cli.mjs` 路径）：

```sh
"<node>" "<安装目录>/cli.mjs" login                      # 交互输入手机号 + 短信验证码
"<node>" "<安装目录>/cli.mjs" login --phone +86138...    # 指定手机号
"<node>" "<安装目录>/cli.mjs" status [--phone +86138...] # 查看本机登录状态（不显示 token）
"<node>" "<安装目录>/cli.mjs" logout --phone +86138...   # 登出并删除本机凭据
```

- CLI 登录的手机号必须与插件条目里填写的手机号一致；两者按 `sha256(E.164 手机号)` 前 32 位定位同一份凭据文件，**凭据文件不保存明文手机号**。
- 验证码 5 分钟有效、60 秒后可重发、单条最多 5 次尝试；超限返回 `429 SMS_RESEND_TOO_SOON` / `SMS_RATE_LIMITED`（带建议等待秒数）。
- 凭据目录：`{KEPCUP_HOME 或 ~/.kepcup}/plugin-data/io.kepcup/plugin-submit/`，目录权限 0700、文件 `session-<hash>.json` 0600，原子写入（临时文件 + rename）。
- access token 15 分钟；refresh token 30 天滑动、会话上限 90 天。**refresh 轮换**：旧 refresh 重放会吊销整个会话，因此刷新与 CLI 写盘都在同一把文件锁内串行进行，并在锁内重读最新凭据——如果别的进程已经换过 refresh 就直接用新的，不会重复提交旧 refresh。
- 插件进程每次处理工具调用时从磁盘读取凭据，CLI 重新登录后无需重启插件进程。
- 如果宿主使用自定义 `KEPCUP_HOME`，运行 CLI 前需在同一终端设置同名环境变量（`get_login_command` 会提示）。
- 凭据只在本机；工具输出、错误消息与日志不包含 token / 密码，手机号只显示掩码（如 `+86****0000`）。
- **卸载 / 重装插件会清掉本机 `{KEPCUP_HOME}/plugin-data/io.kepcup/plugin-submit/` 下的凭据与待上传票据**（宿主删除插件私有数据目录），重新安装后需要重新运行终端登录；已上传未提交的 `uploadId` 也会失效。
- `KEPCUP_PLUGIN_SUBMIT_API_BASE`（Connect 基地址）与 `KEPCUP_PLUGIN_SUBMIT_STATE_DIR`（凭据目录）仅用于本地测试 / 排查：前者不经 `plugin.json` 注入，正常使用不要设置；非本机地址必须使用 `https`。

## 投稿流程（Connect 标准投稿）

典型流程（短技能 `skills/plugin-submit/SKILL.md` 也写了同一套步骤）：

1. **准备插件**：`init_plugin` 生成骨架 → 编辑 `plugin.json` 与贡献 → `validate_plugin` 到 0 error；参考资料用 `get_plugin_guide`。
2. **打包 .kepcup**：本插件不提供打包工具。在 KepCup 仓库内用
   `node packages/app-validator/dist/cli.js pack <插件目录> --out <file.kepcup>`（按 `.kepcup-ignore` 排除开发期文件、忽略 `.git` / `node_modules` / 非执行型插件的顶层 `dist/`）。
3. **本地预检**：`check_plugin_package(package_path)` 必须 `ok: true`。
4. **确认登录**：`get_connect_account` → 未登录时 `get_login_command` → 用户在终端登录。
5. **用户确认**：提交前明确列出插件 id、版本号、名称、新插件 / 新版本，以及「提交后进入人工审核（无 SLA，通过后自动上架）」。
6. **提交**：
   - 大包（约 20MB 以上，工具调用上限 60 秒）：`create_plugin_upload` → `put_plugin_package` → `submit_plugin` / `submit_plugin_version`（传 `upload_id`）。
   - 小包：直接 `submit_plugin` / `submit_plugin_version` 传 `package_path`（自动完成申请票据 → 直传 → 提交）。
   - 预签名地址 15 分钟过期（过期就重新 `create_plugin_upload`）；`uploadId` 24 小时有效。
   - 加密投稿：申请票据与提交都传 `encrypted: true`，提交时提供 `password`（8–128 字节，不回显、不保存）。
   - README 可传 `readme_markdown` 或 `readme_path`（≤64KiB）；图片先用 `upload_readme_image` 上传，再在 README 里写 `kepcup-media://{mediaKey}`（每插件最多 20 张）。
7. **查询状态**：`list_my_plugins` 轮询：`pending_review` / `published` / `rejected`（`rejectReason`）/ `unpublished` / `destroyed`。接口没有分页、详情、审核历史、通知，人工审核无 SLA，通过后服务端自动推进市场索引。
8. **被拒 / 纠错**：被拒版本也计入最高版本，必须提升版本号重新打包提交；被拒 / 已存在的版本号不能复用（`409 PLUGIN_VERSION_EXISTS`）；待审期间不能再提交新版本（`409 PLUGIN_STATE_CONFLICT`），可等待或先撤回。
9. **其他管理**：`update_my_plugin`（名称 / 简介 / README）、`withdraw_plugin_submission`（撤回待审）、`unpublish_my_plugin`（自主下架；加密插件已交托管年费不退）。

### Connect 接口契约（已按 `packages/shared/src/connect/openapi.yaml` 与 `apps/connect` 源码核对）

- Base：`https://connect.yihu.team`，API 前缀 `/api/v1`；错误信封 `{ error: { code, message, details?, requestId? } }`。
- 登录：`POST /api/v1/auth/sms/send`（`{ phone, clientType, purpose }`）、`POST /api/v1/auth/sms/verify`（`{ phone, code, requestId?, device }`）、`POST /api/v1/auth/refresh`（`{ refreshToken, deviceId? }`）、`POST /api/v1/auth/logout`、`GET /api/v1/me`。
- 投稿：`POST /api/v1/me/plugins/uploads` → `PUT uploadUrl`（不带 Authorization，原样带 `uploadHeaders`，禁止跟随 3xx）→ `POST /api/v1/me/plugins` 或 `POST /api/v1/me/plugins/{pluginId}/versions`；`GET /api/v1/me/plugins`；`PATCH /api/v1/me/plugins/{pluginId}`；`POST .../withdraw`；`POST .../unpublish`；`POST /api/v1/me/plugins/media`（multipart 字段 `file`）。路径里的 `pluginId` 用 `encodeURIComponent` 编码（`/` → `%2F`）。
- 元数据（name / description / icon / author / categories / engines / platforms）全部由服务端从 `plugin.json` 抽取，请求不传，也没有 license 字段；新投稿 `tier` 固定 `community`。
- 包限制：`.kepcup` ZIP ≤200MiB；根 `plugin.json`（≤64KiB、`format_version=1`、id/version 与票据一致、name ≤100、description ≤1000、usage 必填 ≤500、至少一类贡献或 instances）；icon ≤64KiB 且 SVG / PNG 魔数合法；单文件文本源码 ≤5000 行（md / txt / json / yaml 不计）；解压 ≤512MiB；≤5000 个 ZIP 条目；无符号链接 / 路径穿越 / 大小写重名 / ZIP64 / 加密条目。服务端只做结构校验，没有桌面端的 AI 预审。
- **存量官方插件**（`owner_user_id` 为空）同 id 申请直传会被 409 拒绝（`plugin id ... is not available`），提交新版本会被 403 拒绝（`PLUGIN_FORBIDDEN`）：不要改用新 id 绕过，需维护者通过 Connect 侧处理。插件会把这些错误映射成可操作的中文提示。

## 开发者指南工具

- `get_plugin_guide(topic)`：精简自仓库 `plugins/HOW-TO-CREATE-A-PLUGIN.md`，随插件打包，安装后无需仓库即可查 `plugin.json` 字段、贡献类型契约、字段 / 凭据、安全规则、校验打包、Connect 投稿审核流程与投稿前自检清单。
- `init_plugin`：生成 `plugin.json`、`README.md`、`NOTICE.md`、`icon.svg`、`skills/hello/SKILL.md`；目录不存在自动创建，非空需 `force=true`；id 缺省为 `io.github.your-name/<目录名>`，保留命名空间与非法 id 直接拒绝。
- `validate_plugin`（离线校验插件源码目录）与 `check_plugin_package`（离线预检 `.kepcup` 文件）：
  - **实现取舍**：插件安装后拿不到 KepCup 仓库，因此自带精简校验器（纯 Node 读目录 / ZIP，不执行目录内任何代码，不依赖 `@kepcup/shared` / `@kepcup/app-validator` 包）。`check_plugin_package` 对齐 core `submission-precheck` 与 Connect `submission_package.go` 的静态口径；`validate_plugin` 对齐 app-validator plugin 模式的主要检查项（清单字段与 strict 顶层字段、usage、图标、技能 frontmatter、内嵌 MCPB 基础结构、连接器基础检查、目录树安全与体积上限）。
  - **未覆盖项**（工具结果 `limitations` 中也会列出）：不是完整 zod 严格 schema（mail / im 的专属字段组合、connector catalog 完整 schema 未逐条复刻）；不做执行型插件静态扫描（请在仓库内运行 `node scripts/scan-plugin-runtime.mjs --dir plugins/<x>`）；内嵌 MCPB 只做基础结构检查（运行时兼容性、全部 user_config 规则在安装时由宿主校验）；不负责打包（`.kepcup` 由仓库 `kepcup-app pack` 生成）。

## 安全与隐私

- 预签名直传 URL 只允许 `https`，拒绝 3xx 重定向，不携带 `Authorization`，流式读取文件并带 `Content-Length`；直传票据只保存在本机 `pending-uploads.json`（0600），不返回给 Agent。
- 账号令牌、密码只在本机内存 / 私有目录；工具输出与错误消息对手机号做掩码，不包含 token / 密码 / 上传签名 URL。
- `upload_readme_image` 按文件头识别格式，拒绝 SVG 与无法识别的文件（≤10MiB）。
- 日志仅在 `KEPCUP_PLUGIN_SUBMIT_DEBUG=1` 时写 stderr（不打印 token / 密码）。

## 错误提示速查

| 错误码 | 含义与处理 |
|---|---|
| `NOT_LOGGED_IN` / `PHONE_MISSING` | 未登录 / 条目缺手机号：用 `get_login_command` 让用户在终端登录；或在条目里补手机号 |
| `REFRESH_TOKEN_REUSED` / `REFRESH_TOKEN_REVOKED` / `INVALID_REFRESH_TOKEN` | 会话已失效（refresh 被吊销 / 过期），重新登录 |
| `SMS_RESEND_TOO_SOON` / `SMS_RATE_LIMITED` | 验证码重发间隔 / 限流，按提示等待秒数后重试 |
| `INVALID_CODE` / `CODE_EXPIRED` / `TOO_MANY_ATTEMPTS` / `ACCOUNT_SUSPENDED` | 验证码错误 / 过期 / 尝试用尽 / 账号冻结 |
| `PACKAGE_INVALID` / `PLUGIN_PACKAGE_INVALID` / `PLUGIN_PACKAGE_LINE_LIMIT` / `PLUGIN_PACKAGE_TOO_LARGE` | 包结构 / 清单 / 行数 / 体积不合规：先看 `check_plugin_package` 的 errors |
| `PLUGIN_VERSION_EXISTS` | 版本号已存在（被拒版本也占用），提升版本号重新打包 |
| `INVALID_REQUEST`（version must be greater…） | 新版本号必须大于当前最高版本 |
| `PLUGIN_STATE_CONFLICT` | 待审期间重复提交 / 插件 id 不可用（含存量官方条目）/ 状态不允许当前操作 |
| `PLUGIN_UPLOAD_NOT_FOUND` / `UPLOAD_EXPIRED` / `PRESIGN_EXPIRED` | 直传票据过期或已使用：重新 `create_plugin_upload` |
| `PACKAGE_CHANGED` | 票据申请后文件被改动：重新 `create_plugin_upload` |
| `PLUGIN_FORBIDDEN` | 不是该插件投稿人（存量官方条目 owner 为空，需维护者处理） |
| `PLUGIN_RATE_LIMITED` | 频繁请求，按提示秒数等待 |
| `PLUGIN_MEDIA_TYPE_NOT_ALLOWED` / `PLUGIN_MEDIA_TOO_LARGE` | README 图片格式不支持（拒 SVG）或超过 10MiB |

## 构建与自检

构建产物 `mcp/kepcup-plugin-submit.mcpb` 入库（含 `manifest.json` + `server.mjs` + `cli.mjs`）：

```sh
# 构建（离线；esbuild 取自仓库 apps/desktop 依赖，无第三方运行时依赖）
node plugins/kepcup-plugin-submit/build.mjs
node plugins/kepcup-plugin-submit/build.mjs --no-zip   # 只构建 server.mjs / cli.mjs（测试用）
# 校验清单 / 目录
node packages/app-validator/dist/cli.js validate plugins/kepcup-plugin-submit
# 单元 + 集成测试（全部 mock fetch / 本地 HTTP，不联网）
node --test plugins/kepcup-plugin-submit/test/*.test.mjs
```

构建期做三向一致性检查：`plugin.json` / `mcp/manifest.json` / `package.json` 版本一致；实例字段与 `user_config` 的 key / type / required / sensitive / title / description 一致；`KEPCUP_PLUGIN_SUBMIT_*` 环境变量注入与源码读取一致。MCPB 用纯 Node 写确定性 ZIP（条目排序、固定时间戳与权限），重复构建 sha256 一致。

## 目录结构

```
plugins/kepcup-plugin-submit/
  plugin.json                # 插件清单（instances: ['mcp'] + mcpb 贡献 + 技能）
  icon.svg                   # 插件图标（原创）
  README.md                  # 本文件（详情页展示）
  NOTICE.md                  # 来源声明
  mcp/manifest.json          # MCPB 源清单（构建时内嵌，不进 .kepcup）
  mcp/kepcup-plugin-submit.mcpb  # 构建产物（manifest.json + server.mjs + cli.mjs）
  skills/plugin-submit/SKILL.md  # 短技能：投稿工作流与确认规则
  src/                       # 源码（不随 .kepcup 发布）
    main.mjs                 # MCP server 入口（读环境变量 → 创建工具）
    server.mjs               # JSON-RPC stdio 协议层
    tools.mjs                # 15 个 MCP 工具定义与调度
    connect.mjs              # Connect API 客户端（短信登录 / 串行刷新 / 直传 / 投稿）
    session.mjs              # 本机凭据与待上传票据存储（哈希命名 / 文件锁 / 原子写）
    package.mjs              # .kepcup 本地预检（ZIP / 清单 / 图标 / 行数 / 体积）
    validate.mjs             # 插件目录校验 + init 骨架
    guides.mjs               # 内置开发者指南
    zip.mjs                  # 纯 Node ZIP 读写（确定性打包 MCPB）
    lib.mjs                  # 公共常量与纯函数
    cli.mjs                  # 终端登录 CLI（login / status / logout）
  test/                      # node --test 测试（mock fetch / 本地 HTTP，不联网）
  build.mjs                  # esbuild 单文件打包 + MCPB 构建
  package.json / .gitignore / .kepcup-ignore
```

## 已知限制

- 只实现短信验证码登录（Connect 的第三方 OAuth 本期未接入）。
- 不提供打包工具（`pack_plugin`）：`.kepcup` 请在 KepCup 仓库用 `kepcup-app pack` 生成。
- 大包直传受 MCP 工具 60 秒上限约束（内嵌直传超时 55 秒）。
- 审核没有通知 / 历史接口，只能轮询 `list_my_plugins`；人工审核无 SLA。
- Connect 没有幂等键：同一投稿重试可能得到 409（按错误提示处理即可）。
