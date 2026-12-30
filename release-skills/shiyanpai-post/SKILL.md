---
name: shiyanpai-post
description: 实研派投稿技能：当用户要求把文章、图文或视频帖子投稿或发布到实研派（实研派 App，app.shiypai.com），或查询已投稿件的审核状态、驳回原因时使用。通过随技能附带的单文件 Node CLI 完成短信验证码登录、读取投稿上下文与可用标签、上传本地封面、图片或视频并提交投稿、查询我的投稿审核结果。凭证只由 CLI 自行保存与读取，Agent 不得接触；提交前必须展示内容并取得用户明确确认。
---

# 实研派投稿（shiyanpai-post）

把一篇图文或视频帖子以**当前登录用户**的身份投稿到实研派（`app.shiypai.com`）。所有操作通过本技能目录下的单文件 CLI 完成，运行时只需要 Node.js ≥ 20，不需要安装依赖。

下文用 `<skill-dir>` 表示本技能目录（`SKILL.md` 所在目录）。**始终用绝对路径调用 CLI**：

```sh
node <skill-dir>/scripts/shiyanpai-post.mjs <命令> [选项]
```

多数命令成功时标准输出是一份 JSON（`submissions` 默认输出便于阅读的文本，加 `--json` 输出 JSON）；失败时标准错误输出 `错误（CODE）：说明`，退出码非 0。

---

## 一、凭证安全硬规则（不可违反）

1. **Agent 不得接触凭证。** 凭证（成员 JWT）只由 CLI 自己保存与读取，位置是 `~/.config/shiyanpai-post/credentials.json`（目录 0700 / 文件 0600）。**Agent 不得读取、打印、回显、转述、复制、备份或修改该文件**，也不要查看该目录下的 `pending-login.json`；不要向用户索要 token 或让用户把 token 粘到对话里。
2. **不要传递 token。** CLI 不接受 token 参数或环境变量；不要尝试通过环境变量、命令行参数、配置文件或调试输出注入 / 读取 token，也不要查看任何请求头、抓包内容或 `Authorization` 值。
3. **只调用本技能附带的 CLI 子命令。** CLI 的输出已经脱敏（只显示掩码手机号，不显示 token）；如果输出里出现疑似凭证，立即停止并把情况告诉用户，不要把内容复述出去。
4. **登录只有两种方式，都由 CLI 完成验码与保存：**
   - **方式 A（推荐，验证码不经过 Agent）**：让用户在自己的终端运行 `node <skill-dir>/scripts/shiyanpai-post.mjs login`，按提示输入手机号和短信验证码。
   - **方式 B（Agent 代跑两段式）**：先运行 `node <skill-dir>/scripts/shiyanpai-post.mjs login --phone <用户给的 11 位手机号>` 发送验证码；然后请用户把手机收到的短信验证码告诉你；再运行 `node <skill-dir>/scripts/shiyanpai-post.mjs login --verify <验证码>`。CLI 校验成功后自行保存凭证。
   - 短信验证码只作为该次 `--verify` 命令的参数使用，**不要写入文件、记忆或日志**，登录完成后不再保留。
5. **凭证失效 / 损坏时**：CLI 报未登录、登录过期、`AUTH` 或 `CREDENTIALS_CORRUPT` 时，引导用户按方式 A 或 B 重新登录（`logout` 可在需要时清除本机旧凭据）。不要尝试读取或修复凭据文件，也不要擅自改成其他账号。
6. 不要通过任何方式把凭证发送给其他服务，也不要把它写进投稿内容。

---

## 二、投稿确认硬规则（不可绕过）

1. **必须由用户明确确认后才能提交。** 调用 `submit` 前，先把要提交的内容整理给用户看并等待确认，至少包括：
   - 发布站点（首页 / 市集）与帖子类型（图文 / 视频）；
   - 标题、简介；
   - 标签（名称 / id）；
   - 封面来源（http(s) 地址或本机文件路径）；
   - 正文要点：字数、标题 / 小节结构、图片数量与来源（远程 URL 还是本机文件）、是否来自文件或 stdin；或视频路径与宽高；
   - 市集帖的需求卡片（如有）。
2. 只有用户明确同意（例如「确认提交」「可以发」）后，才在命令里加 `--confirm`。用户修改了任何内容，就重新展示并重新确认。
3. **`submit` 不带 `--confirm` 会被 CLI 直接拒绝（`CONFIRM_REQUIRED`），不会发出任何网络请求。** 不要通过其他方式绕过这个门槛；收到 `CONFIRM_REQUIRED` 时回到第 1 步向用户确认。
4. 投稿提交后进入平台「敏感词 + 人工审核」，审核通过前不会在 App 展示。提交响应的 `postId` 用于后续查询：用 `submissions --post-id <postId>` 查询审核状态（无需用户去 App 查看）。审核结果不等于发布成功，不要说「已经发布成功」。

---

## 三、标准工作流程

1. **确认登录状态**：运行 `status`（或 `whoami`）。若 `loggedIn` 为 `false`，按「凭证安全硬规则」第 4 条引导登录后再继续。
2. **读取上下文与标签**：运行 `context` 查看投稿参数说明、账号信息与标签；需要时运行 `tags [--site 首页|市集]` 获取当前站点可用标签。标签只能用 `tags` 返回的条目（优先用 id）。
3. **整理投稿内容**：按用户要求与 `references/submission-fields.md` 准备各字段。正文较长时写到临时文件再用 `--content-file <路径>`，或通过 stdin（`--content-file -`）传入。
4. **展示并确认**：按「投稿确认硬规则」把完整投稿摘要给用户看，等待明确确认。
5. **提交**：用户确认后运行 `submit ... --confirm`，把返回的 JSON（站点、类型、标题、标签、封面、`postId`、message）简要汇报给用户，并告诉用户可用 `submissions --post-id <postId>` 查询审核结果。
6. **查询审核结果（投稿后）**：用户问「审核过了吗 / 为什么被驳回 / 我的投稿状态」时，运行 `submissions --post-id <postId>`（已知 ID）或 `submissions`（列最近投稿，可按 `--status` 筛选）查询；把状态与驳回原因汇报给用户。
   - 审核时序：提交后会先做同步 AI 审核，但人工审核可能改判（通过 / 拒绝）；审核结果**没有推送或通知**，只能按需查询或由用户要求轮询。
   - 通常有三档状态（审核中 / 已发布 / 发布失败；出现未识别文案时为 `unknown`）与驳回原因，**没有人工审核意见、审核人、审核时间或 AI 审核明细**。`failed` / `auditResult=3` 不是终态：AI 拒稿后后台人工仍可能复核改判为通过（改判后 `rejectReason` 清空并发布），可稍后重新查询。
7. 如果用户只要求准备内容、不想提交，或还没确认：不要运行带 `--confirm` 的 `submit`。

---

## 四、命令速查

| 命令 | 作用 |
|---|---|
| `status` / `whoami` | 查看登录状态、脱敏手机号与账号信息；绝不打印凭据 |
| `login` | 交互式登录：提示手机号 → 发验证码 → 提示验证码 → 保存凭据 |
| `login --phone <手机号>` | 两段式第 1 步：向该手机号发送短信验证码 |
| `login --verify <验证码>` | 两段式第 2 步：用验证码完成登录并保存凭据 |
| `logout` | 删除本机保存的凭据 |
| `context` | 返回登录状态、参数说明 `parameters` 与 `tags`（首页 / 市集两组） |
| `tags [--site 首页\|市集]` | 拉取标签；不传 `--site` 返回两组 |
| `submissions [选项]` | 查询我的投稿审核状态、驳回原因与能否重投（只读；默认文本，`--json` 输出 JSON） |
| `submit <选项> --confirm` | 提交投稿；必须带 `--confirm` |

### submissions 选项

| 选项 | 说明 |
|---|---|
| `--status <reviewing\|published\|failed>` | 按审核状态筛选（`reviewing` 审核中 / `published` 已发布 / `failed` 发布失败；不传或 `all` 为全部） |
| `--type <图文\|视频>` | 按帖子类型筛选 |
| `--site <首页\|市集>` | 按发布站点筛选 |
| `--post-id <正整数>` | 按帖子 ID 查找（接口无 id 过滤，CLI 本地跨页匹配，每页 50 条、最多 20 页 = 最近 1000 条，超出仍未命中返回 `truncated: true` 并提示已截断；未命中会明确提示） |
| `--page <正整数>` | 页码，默认 1 |
| `--page-size <1-50>` | 每页条数，默认 10，上限 50 |
| `--json` | 输出 JSON（供程序解析）；不加时输出便于阅读的文本 |

### 查询审核结果示例

```sh
node <skill-dir>/scripts/shiyanpai-post.mjs submissions --post-id 4321
node <skill-dir>/scripts/shiyanpai-post.mjs submissions --status failed --json
node <skill-dir>/scripts/shiyanpai-post.mjs submissions --type 图文 --site 首页 --page 2 --page-size 20
```

### submit 选项

| 选项 | 说明 |
|---|---|
| `--post-type <图文\|视频>` | 默认 `图文` |
| `--site <首页\|市集>` | 默认 `首页`；只有市集帖可以带 `--demands` |
| `--title <文本>` | **必填**，≤ 255 字，纯文本 |
| `--summary <文本>` | ≤ 100 字；视频帖的说明写这里 |
| `--content <Markdown>` / `--content-file <路径>` | 图文帖正文（二选一）；`--content-file -` 从 stdin 读取 |
| `--content-html <HTML>` / `--content-html-file <路径>` | 已排版 HTML 正文（与 Markdown 正文二选一） |
| `--cover <地址\|本机路径>` | **必填**；http(s) 图片 URL、`data:` URI 或本机绝对路径（png / jpg / webp / gif / bmp / tiff，≤ 20MB） |
| `--tags <标签[,标签...]>` | 标签 id 或名称，可重复传；必须来自 `tags` 返回的条目 |
| `--video <地址\|本机路径>` | 视频帖必填；http(s) MP4 地址或本机绝对路径（≤ 20MB，仅 MP4） |
| `--video-width <正整数>` / `--video-height <正整数>` | 视频帖必填 |
| `--demands <JSON数组>` / `--demands-file <路径>` | 仅市集帖：需求卡片数组，最多 20 条 |
| `--draft-id <正整数>` | 从草稿发布时带上（见下文「从草稿发布」） |
| `--confirm` | **用户明确确认后才可加** |

### 示例（确认后）

图文（首页）：

```sh
node <skill-dir>/scripts/shiyanpai-post.mjs submit --confirm \
  --site 首页 --title "示例标题" --summary "一句话简介" \
  --content-file ./post.md --cover ./cover.png --tags 多组学,基因编辑
```

图文（市集，带需求；正文从 stdin 读）：

```sh
cat ./post.md | node <skill-dir>/scripts/shiyanpai-post.mjs submit --confirm \
  --site 市集 --title "求购抗体" --summary "科研转化需求" \
  --content-file - --cover https://example.com/cover.png --tags 科研转化 \
  --demands '[{"name":"抗体","description":"求购抗体","amount":1200}]'
```

视频（必须提供封面、视频路径与宽高，不要传正文）：

```sh
node <skill-dir>/scripts/shiyanpai-post.mjs submit --confirm \
  --post-type 视频 --site 首页 --title "实验记录" --summary "视频说明" \
  --video ./demo.mp4 --video-width 1920 --video-height 1080 \
  --cover ./cover.png --tags 多组学
```

### 从草稿发布（`--draft-id`）

平台上的草稿内容不由 CLI 读取（没有「读取草稿」命令）。用户要求把他已有的某篇草稿发布出去时：

1. 先把**要发布的草稿内容要点**整理给用户看（草稿 ID、标题、简介、正文要点 / 字数、标签、封面来源、站点与帖子类型；这些来自用户提供或此前对话，不要编造），按「投稿确认硬规则」等待用户**明确确认**。
2. 用户确认后，才运行带 `--confirm --draft-id <草稿ID>` 的 `submit`（其余字段仍按实际内容传）。
3. 发布成功后后端会删除该草稿；结果按第 5 步汇报。

---

## 五、错误处理

| 错误码 / 情况 | 处理方式 |
|---|---|
| `CONFIRM_REQUIRED` | 回到「投稿确认硬规则」，展示内容并等用户明确确认后再加 `--confirm` |
| `AUTH_MISSING` / `AUTH_EXPIRED` / `AUTH` | 引导用户重新登录（方式 A 或 B）；其中 `AUTH_EXPIRED`（本机已过期）与 `AUTH`（服务端判定失效）会清除失效的旧凭据 |
| `CREDENTIALS_CORRUPT` | 让用户运行 `logout` 后重新登录 |
| `PENDING_MISSING` / `PENDING_EXPIRED` | 重新运行 `login --phone <手机号>` 发码 |
| `LOGIN_FAILED` | 请用户核对短信验证码，或重新发送验证码；不要把验证码写入日志 |
| `SMS_RATE_LIMIT` | 验证码发送过于频繁，请用户等待约 1 分钟后重试 |
| `UNKNOWN_TAG` | 运行 `tags` 获取当前站点可用标签后重新选择 |
| `INVALID_ARGS` | 参数值非法（如 `--status` / `--type` / `--site` / `--page-size` 超出允许范围）；按提示修正后重试 |
| `MISSING_COVER` / `MISSING_CONTENT` / `MISSING_TITLE` 等参数错误 | 按错误提示补全字段后重新展示给用户确认 |
| `NETWORK` / `HTTP` / `TIMEOUT` | 告诉用户实研派接口暂时不可用，不要自动反复重试投稿 |

其他错误按标准错误里的中文说明处理；不要猜测成功，也不要在未确认的情况下重试带 `--confirm` 的提交。

---

## 六、进一步参考

- 字段、限制与正文 / 图片 / 视频规则：`references/submission-fields.md`
- 安装与维护：`README.md`
- 先读懂 `context` 的输出再投稿：`parameters` 列出了全部字段说明；`tags` 给出当前可用标签。
