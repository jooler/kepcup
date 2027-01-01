# 实研派投稿（shiyanpai-post）— 标准 Agent Skill

把图文（组图 / 写长文）与视频帖子投稿到实研派（[app.shiypai.com](https://app.shiypai.com)）的标准 **Agent Skill**：一份 `SKILL.md` + 一个单文件 Node CLI。0.3.0 对应 CLI 1.1.0：新增组图 `--images`、类别 `--category-id` / `categories` 命令、写长文（文字自动排版成页面图）、`--allow-copy` / `--declare-original`；标签已废弃（`--tags` / `tags` 命令删除）。

- 支持 [Agent Skills 开放标准](https://agentskills.io)：`SKILL.md`（frontmatter 含 `name`、`description`）+ `references/` + `scripts/`，可被 Claude Code、Codex、Cursor、Gemini CLI 等直接加载。
- 运行时**零 npm 依赖**，只需要 Node.js ≥ 20（`scripts/shiyanpai-post.mjs` 已内嵌 marked 与 sanitize-html）。
- 登录用手机号 + 短信验证码；**凭证只由 CLI 保存与读取，Agent 全程不接触、不读取、不打印**。
- `submit` 必须由用户明确确认后带 `--confirm` 才能提交；不带时在本地直接拒绝（`CONFIRM_REQUIRED`），不读文件、不联网。

---

## 支持哪些 Agent 与安装位置

| Agent | 技能目录（二选一） |
|---|---|
| Claude Code | `~/.claude/skills/shiyanpai-post/`（个人）或项目内 `.claude/skills/shiyanpai-post/` |
| Codex | `~/.agents/skills/shiyanpai-post/`、`~/.codex/skills/shiyanpai-post/`（`npx skills add` 装到的地方）或项目内 `.agents/skills/shiyanpai-post/` |
| Cursor | 兼容 `.claude/skills/` 与 `.agents/skills/` |
| Gemini CLI | `.agents/skills/shiyanpai-post/`（别名） |

安装目录名必须是 `shiyanpai-post`（与 `SKILL.md` 的 `name` 一致）。`~/.agents/skills/`、`~/.claude/skills/`、`~/.codex/skills/` 也是 KepCup 本地技能扫描器支持的三个根目录，装到任意一个都能被对应 Agent 识别。

## 安装

### 方式一：交给 Agent 照做（推荐）

把下面这段话发给你的 Agent（Claude Code / Codex / Cursor / Gemini CLI 等）：

> 从 `https://github.com/jooler/shiyanpai-post-skill` 安装实研派投稿 skill：`git clone` 到临时目录，把仓库里的全部文件复制到 `~/.agents/skills/shiyanpai-post/`（Claude Code 用 `~/.claude/skills/shiyanpai-post/`，Codex 也可用 `~/.codex/skills/shiyanpai-post/`；目录名必须是 `shiyanpai-post`），然后运行 `node <技能目录>/scripts/shiyanpai-post.mjs --help` 确认可用。之后进入该技能，按 `SKILL.md` 操作。

### 方式二：手动安装

```sh
git clone https://github.com/jooler/shiyanpai-post-skill.git shiyanpai-post
mkdir -p ~/.agents/skills ~/.claude/skills
cp -R shiyanpai-post ~/.agents/skills/shiyanpai-post
cp -R shiyanpai-post ~/.claude/skills/shiyanpai-post
# Codex 用户也可以放到 ~/.codex/skills/：
# mkdir -p ~/.codex/skills && cp -R shiyanpai-post ~/.codex/skills/shiyanpai-post
node ~/.agents/skills/shiyanpai-post/scripts/shiyanpai-post.mjs --help
```

- 不需要 `npm install`：`scripts/shiyanpai-post.mjs` 是已构建好的单文件 CLI。
- Agent 实际只读取 `SKILL.md`、`references/` 与 `scripts/shiyanpai-post.mjs`；`src/`、`test/`、`build.mjs`、`build-deps/`、`package.json` 只用于维护与重建。
- 安装后用 `node <技能目录>/scripts/shiyanpai-post.mjs status` 可确认 CLI 可运行。

## 环境要求

- **Node.js ≥ 20**（`node --version`）。无其它运行时依赖；macOS / Linux / Windows 均可。
- 能访问 `https://app.shiypai.com`。
- 一个实研派账号（手机号 + 短信验证码登录）。

## 登录与凭证

凭证（成员 JWT）由 CLI 保存到 `~/.config/shiyanpai-post/credentials.json`（目录 0700 / 文件 0600，原子写；只存 token、保存时间、脱敏手机号与账号展示信息，不存原始手机号）。两段式登录的临时状态在同目录的 `pending-login.json`（0600，15 分钟有效）。

**硬规则（`SKILL.md` 同样写明）**：Agent 不得读取、打印、回显、转述、复制、备份或修改 `credentials.json` 与 `pending-login.json`；不得向用户索要 token 或让用户把 token 粘进对话；CLI 不接受 token 参数或环境变量，不要尝试绕过。CLI 的输出与错误信息都会脱敏（只显示掩码手机号，不出现 token）。

### 方式 A：用户自己在终端登录（推荐，验证码不经过 Agent）

```sh
node ~/.agents/skills/shiyanpai-post/scripts/shiyanpai-post.mjs login
```

按提示输入手机号 → CLI 发送短信验证码 → 按提示输入验证码 → CLI 校验并保存凭证。验证码不进入对话记录。

### 方式 B：Agent 代跑两段式

1. 用户把手机号告诉 Agent，Agent 执行：

   ```sh
   node <技能目录>/scripts/shiyanpai-post.mjs login --phone <11位手机号>
   ```

2. 用户把收到的短信验证码告诉 Agent，Agent 执行：

   ```sh
   node <技能目录>/scripts/shiyanpai-post.mjs login --verify <验证码>
   ```

   验证码只用于这一次命令，不要写入文件、记忆或日志。

3. 成功后凭证由 CLI 自行保存，Agent 看不到也不需要看。用 `status` 确认 `loggedIn: true` 即可。

其他：

- `status` / `whoami` 只输出脱敏手机号与账号信息；`logout` 删除本机凭证与待验证状态。
- 单账号：换账号先 `logout`，再 `login`。
- `AUTH`（服务端判定失效）与 `AUTH_EXPIRED`（本地 JWT 已过期）时 CLI 会自动清除失效的旧凭证，按提示重新登录即可。

## 常用命令

```sh
node <技能目录>/scripts/shiyanpai-post.mjs <命令> [选项]
```

| 命令 | 作用 |
|---|---|
| `status` / `whoami` | 查看登录状态、脱敏手机号与账号信息 |
| `login` | 交互式登录（提示手机号 → 发码 → 提示验证码 → 保存） |
| `login --phone <手机号>` | 两段式第 1 步：发送短信验证码 |
| `login --verify <验证码>` | 两段式第 2 步：验证并保存凭证 |
| `logout` | 删除本机保存的凭证与待验证状态 |
| `context` | 登录状态、投稿字段说明 `parameters`、平台投稿配置 `contentConfig` 与两个站点的类别 `categories` |
| `categories [--site 首页\|市集]` | 拉取可用类别与是否必须选类别（不传 `--site` 返回两组） |
| `submissions [选项]` | 查询我的投稿审核状态、驳回原因与能否重投（只读；默认文本，`--json` 输出 JSON） |
| `submit <选项> --confirm` | 提交投稿（**必须带 `--confirm`**） |

### submissions 选项

```text
--status reviewing|published|failed   按审核状态筛选（不传或 all 为全部）
--type <图文|视频>                    按帖子类型筛选
--site <首页|市集>                    按发布站点筛选
--post-id <正整数>                    按帖子 ID 本地跨页查找（每页 50 条，最多 20 页 = 最近 1000 条；超出未命中返回 truncated: true）
--page <正整数>                       页码，默认 1
--page-size <1-50>                    每页条数，默认 10，上限 50
--json                                输出 JSON（不加时输出可读文本）
```

示例：

```sh
node <技能目录>/scripts/shiyanpai-post.mjs submissions --post-id 4321
node <技能目录>/scripts/shiyanpai-post.mjs submissions --status failed --json
```

审核结果字段：`status`（`reviewing` 审核中 / `published` 已发布 / `failed` 发布失败 / `unknown`）、`statusText`、`auditResult`（1 / 2 / 3）、`rejectReason`（无驳回时为 `null`）、`rePublishable`（是否可修改后重新提交）、`gmtCreated` / `publishTime` 等。通常只有三档状态与驳回原因，**没有人工审核意见、审核人、审核时间或 AI 审核明细**；审核结果没有推送，只能按需查询。`failed` / `auditResult=3` 不是终态：AI 拒稿后后台人工仍可能复核改判为通过，可稍后重新查询。

### submit 选项

```text
--post-type <图文|视频>       默认 图文
--site <首页|市集>            默认 首页；写长文只能发首页
--title <文本>                必填，≤255 字
--summary <文本>              ≤500 字（写长文留空自动取正文前 120 字；视频帖的说明写这里）
--images <图片>               组图（可重复，≤54 张，首张封面）；http(s)、data: URI 或本机绝对路径
--content <文本|Markdown>     组图帖：≤1000 字纯文本描述；写长文：Markdown 排版源（不支持图片）
--content-file <路径>         从文件读正文；传 - 从 stdin 读
--content-html <HTML>         已排版 HTML，仅写长文作排版源（组图帖不接受）；与 --content 二选一
--content-html-file <路径>
--cover <地址|本机路径>       视频必填；组图可省略（默认第一张）；写长文时用于自定义封面页
--category-id <正整数>        类别 id（来自 categories 命令；平台要求必填时必须传）
--allow-copy <true|false>     是否允许复制全文，默认 true
--declare-original            声明原创（默认不声明）
--video <地址|本机路径>       视频帖必填；MP4，≤20MB
--video-width <正整数>
--video-height <正整数>
--demands <JSON数组>          仅市集帖；或 --demands-file <路径>
--draft-id <正整数>           从草稿发布时带上
--confirm                     用户明确确认后由 Agent 加上
```

> 写长文的页面图由本机 KepCup 桌面端的渲染桥出图（`~/.kepcup/runtime/poster-render-bridge.json`，可用 `SHIYANPAI_RENDER_BRIDGE_FILE` 覆盖）；桌面端未运行时返回 `RENDER_UNAVAILABLE`，改用 `--images` 发组图。

### 从草稿发布（`--draft-id`）

CLI 不读取平台草稿的内容（没有「读取草稿」命令）。带 `--draft-id` 提交时，先把要发布草稿的要点（草稿 ID、标题、简介、正文要点 / 字数、类别、封面 / 组图来源、站点与帖子类型）整理给用户看，**经用户明确确认后**再加 `--confirm --draft-id <ID>` 提交。发布成功后平台会删除该草稿。

## 提交前必须由用户确认（对 Agent 的硬规则）

1. 调用 `submit` 前，先把要提交的内容展示给用户，至少包括：发布站点（首页 / 市集）与帖子类型（图文 / 视频；组图还是写长文）、标题、摘要、类别、封面来源、正文要点（字数、结构、图片数量与来源；写长文说明会排版成页面图；视频则给路径与宽高）、是否声明原创 / 允许复制全文、市集帖的需求卡片（如有）；草稿流再附上草稿 ID。
2. 只有用户明确同意（例如「确认提交」「可以发」）后，才在命令里加 `--confirm`。用户改了任何内容，就重新展示、重新确认。
3. 不带 `--confirm` 时 CLI 会在本地直接拒绝（`CONFIRM_REQUIRED`），不读取正文文件、不访问网络、不上传任何内容。不要尝试绕过。
4. 提交后帖子进入「敏感词 + 人工审核」，审核通过前不会在 App 展示。响应的 `postId` 可用于 `submissions --post-id <postId>` 查询审核结果；仅查询到 `published` 才能说审核通过，**不要说「已经发布成功」**。
5. 如果用户只想准备内容、还没确认，不要运行带 `--confirm` 的 `submit`。

## 输出与退出码

- 成功：stdout 输出一份 JSON（2 空格缩进），退出码 0。
- 失败：stderr 输出 `错误（CODE）：可读说明`，退出码 1。
- 常见错误码：`CONFIRM_REQUIRED`、`AUTH_MISSING` / `AUTH_EXPIRED` / `AUTH`、`CREDENTIALS_CORRUPT`、`PENDING_MISSING` / `PENDING_EXPIRED`、`LOGIN_FAILED`、`SMS_RATE_LIMIT`、`CATEGORY_REQUIRED` / `CATEGORY_INVALID`、`RENDER_UNAVAILABLE` / `LONG_FORM_*`、`MISSING_*` 等参数错误、`NETWORK` / `HTTP` / `TIMEOUT`。详细字段与规则见 `references/submission-fields.md`。

## 开发与测试

```sh
node build.mjs                    # 重建 scripts/shiyanpai-post.mjs
node build.mjs --out /tmp/x.mjs   # 只写到临时路径（一致性校验用）
node --test test/cli.test.mjs test/skill.test.mjs test/bundle.test.mjs
```

- 构建期依赖锁在 `build-deps/package.json` + `build-deps/package-lock.json`（esbuild 0.28.2 / marked 18.0.11 / sanitize-html 2.17.0）；`build.mjs` 用 `npm ci` 装到系统临时目录（用完清理），不污染仓库（需要联网）。
- 构建脚本输出确定性的单文件 ESM（带 `#!/usr/bin/env node` 与可执行位），产物入库；`test/bundle.test.mjs` 会重建到临时目录并与入库产物比对 sha256（离线时自动跳过并说明原因）。
- 测试全部使用本机 mock HTTP server（不访问真实网络），覆盖：两段式 / 交互式登录、0600 凭据、`status` 脱敏、`context` / `categories`、`submissions`（状态 / 类型 / 站点筛选、分页、`--post-id` 跨页匹配与未找到、空 `rejectReason`、非法参数、401）、`submit` 的 `--confirm` 门槛与请求体、`--draft-id`、HTML 清洗、本地图片 / `data:` URI 上传、`--demands-file`、`logout` 清 pending、`AUTH_EXPIRED` 清凭据、错误映射与凭据失效、损坏凭证提示、输出 / 错误脱敏、`SKILL.md` frontmatter 与硬规则关键字。
- `test/cli.test.mjs` 直接导入构建后的 `scripts/shiyanpai-post.mjs` 的 `main()`，以注入 `baseUrl` / `configDir` / stdin / stdout / stderr 的方式端到端测试；真正运行时 `baseUrl` 固定为正式接口，不接受环境变量覆盖。

## 已知限制

- 实研派使用的是 App 私有接口（`/wechat/*`，无公开文档、无版本承诺）；平台改版时需更新 `src/api.mjs` 并重新构建。
- 单账号；不支持多账号 / 多目标切换。
- 封面：视频必填；组图可省略（默认第一张）；写长文用模板封面页或 `--cover` 自定义封面页。视频只支持 MP4（≤20MB），必须显式提供宽高，不自动截帧。
- 写长文依赖本机 KepCup 桌面端的渲染桥；排版按字符宽度估算分页（≤54 页，超出报 `LONG_FORM_TOO_LONG`），正文不支持插图。
- 不支持编辑 / 删除已发布帖子。
- 审核结果通常只能查到三档状态（审核中 / 已发布 / 发布失败；未识别文案为 `unknown`）与驳回原因；没有人工审核意见、审核人、审核时间或 AI 审核明细，也没有推送，只能按需查询。
- `GET /post/mine` 不支持按 id 过滤：`submissions --post-id` 是 CLI 按提交时间倒序逐页（每页 50 条，最多 20 页 = 最近 1000 条）本地匹配，超出未命中返回 `truncated: true`；翻页期间若列表变化可能影响排序。
- 类别按站点区分，只能用 `categories` 返回的类别；标签已废弃。
- 交互式登录的提示写到 stderr，stdout 保持纯 JSON；管道喂入两行（手机号、验证码）也能完成登录。
- 上传失败时不会在同一次命令内自动重试（重跑命令即可重新获取签名）。

## 许可

[MIT](./LICENSE)。单文件 CLI 内嵌的 [marked](https://github.com/markedjs/marked) 与 [sanitize-html](https://github.com/apostrophecms/sanitize-html) 同为 MIT；第三方归属声明见 [NOTICE.md](./NOTICE.md)。