---
name: shiyanpai-post
description: 实研派投稿技能：当用户要求把文章、图文组图、视频或市集帖子投稿或发布到实研派（实研派 App，app.shiypai.com），或查询已投稿件的审核状态、驳回原因、重提被拒帖时使用。通过随技能附带的单文件 Node CLI 完成短信验证码登录、读取投稿上下文与可用类别、上传本地图片或视频（图文组图 / 视频 / 写长文页面图 / 市集）并提交投稿、查询审核结果。凭证只由 CLI 自行保存与读取，Agent 不得接触；提交前必须展示内容并取得用户明确确认。
---

# 实研派投稿（shiyanpai-post）

把一篇图文组图、视频、写长文或市集帖子以**当前登录用户**的身份投稿到实研派（`app.shiypai.com`）。所有操作通过本技能目录下的单文件 CLI 完成，运行时只需要 Node.js ≥ 20，不需要安装依赖。

实研派有四种投稿类型（0.4.0 起统一用 `--content-kind` 显式指定）：

- **图文组图**（`image`）：传 `--images`（有序，≤ 54 张，首张封面），`--content` 是 ≤ 1000 字的纯文本描述（不接受 `--content-html`）；
- **视频**（`video`）：`--video`（本机 MP4 或 http(s) 地址）+ 封面 + 宽高（本机 MP4 自动解析）；正文描述 `--content` ≤ 1000 字，可空；
- **写长文**（`longform`）：只给文字、不传 `--images`，CLI 按实研派官方长文版式把正文排版成页面图（封面 + 正文页，≤ 54 页）并上传，正文原文纯文本仍随帖保存。写长文需要本机 KepCup 桌面端正在运行（渲染桥出图）；不可用时改用 `--images` 发组图；
- **市集**（`market`）：`--title` + `--summary`（简要说明 ≤ 100 字）+ `--content`（详细说明必填 ≤ 1000 字）+ 纯图 `--images` 或 `--video`；需求金额用 `--demand-amount`（显式金额）或 `--demands`（最多 1 条）；不支持 `--collection-id`。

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
   - 投稿类型（`--content-kind`：图文组图 / 视频 / 写长文 / 市集）与发布站点（首页 / 市集；市集即 `market`）；图文要说明是**组图**（带 `--images`）还是**写长文**（只有文字）；
   - 标题、摘要；
   - 类别（`--category-id` 与类别名，来自 `categories` 命令）；
   - 封面来源（http(s) 地址或本机文件路径；组图可省略即用第一张；视频可省略时说明会用 ffmpeg 截帧）；
   - 正文要点：字数、标题 / 小节结构、图片数量与来源（远程 URL 还是本机文件）、是否来自文件或 stdin；写长文时说明会排版成多少页页面图；或视频路径与宽高；
   - 是否声明原创（`--declare-original`）与是否允许复制全文（`--allow-copy`）；
   - 需求卡片或市集需求金额（如有，全类型最多 1 条）；合集 id `--collection-id`（如有，市集不支持）；
2. 只有用户明确同意（例如「确认提交」「可以发」）后，才在命令里加 `--confirm`。用户修改了任何内容，就重新展示并重新确认。
3. **`submit` 不带 `--confirm` 会被 CLI 直接拒绝（`CONFIRM_REQUIRED`），不会发出任何网络请求。** 不要通过其他方式绕过这个门槛；收到 `CONFIRM_REQUIRED` 时回到第 1 步向用户确认。
4. 投稿提交后进入平台「敏感词 + 人工审核」，审核通过前不会在 App 展示。提交响应的 `postId` 用于后续查询：用 `submissions --post-id <postId>` 查询审核状态（无需用户去 App 查看）。审核结果不等于发布成功，不要说「已经发布成功」。被拒帖可用 `resubmit --post-id <postId>` 重提（同样需要用户先明确确认）。

---

## 三、标准工作流程

1. **确认登录状态**：运行 `status`（或 `whoami`）。若 `loggedIn` 为 `false`，按「凭证安全硬规则」第 4 条引导登录后再继续。
2. **读取上下文与类别**：运行 `context` 查看投稿参数说明、账号信息、平台投稿配置（`contentConfig.categoryRequired`）与两站点可用类别；需要时运行 `categories [--site 首页|市集]` 获取当前站点可用类别。`--category-id` 只能用返回的类别（按站点区分）；平台要求类别必填时必须带。标签已废弃，不要再传 `--tags`。
3. **整理投稿内容**：按用户要求与 `references/submission-fields.md` 准备各字段。正文较长时写到临时文件再用 `--content-file <路径>`，或通过 stdin（`--content-file -`）传入。
4. **展示并确认**：按「投稿确认硬规则」把完整投稿摘要给用户看，等待明确确认。
5. **提交**：用户确认后运行 `submit ... --confirm`，把返回的 JSON（`kind` / `mode`、站点、`postType`、标题、类别、图片数 `imageCount`、封面 `coverUrl`、`videoUrl`、`demands` / `demandAmount`、`collectionId`、`publishExtSource`、`warnings`、`postId`、message）简要汇报给用户，并告诉用户可用 `submissions --post-id <postId>` 查询审核结果。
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
| `context` | 返回登录状态、参数说明 `parameters`、平台投稿配置 `contentConfig` 与 `categories`（首页 / 市集两组） |
| `categories [--site 首页\|市集]` | 拉取可用类别与是否必须选类别；不传 `--site` 返回两组 |
| `submissions [选项]` | 查询我的投稿审核状态、驳回原因与能否重投（只读；默认文本，`--json` 输出 JSON） |
| `submit <选项> --confirm` | 提交投稿；必须带 `--confirm` |
| `resubmit --post-id <id> <选项> --confirm` | 审核拒绝帖重新提交（`POST /post/resubmit/{id}`，参数同 `submit`，不支持 `--draft-id`）；必须带 `--confirm` |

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

### submit / resubmit 选项

四种投稿类型用 `--content-kind` 指定（也兼容 `--post-type` / `--site` / 是否传 `--images` 的旧组合）：

| 类型 | `--content-kind` | 要点 |
|---|---|---|
| 图文组图 | `image` | `--images` 1–54 张（首张默认封面）+ `--content` 纯文本描述（≤1000 字） |
| 视频 | `video` | `--video`（本机 MP4 或 http(s)）+ 封面 + 宽高（本机 MP4 自动解析）+ 正文描述（≤1000 字） |
| 写长文 | `longform` | 只有文字，CLI 排版成页面图（封面 + 正文页 ≤54）并上传，原文纯文本随帖保存 |
| 市集 | `market` | `--summary` ≤100 字 + `--content` 详细说明（必填 ≤1000 字）+ 纯图 `--images` 或 `--video`；可传 `--demand-amount`（显式金额）或 `--demands`（最多 1 条）；不支持合集 |

| 选项 | 说明 |
|---|---|
| `--content-kind <image\|video\|longform\|market>` | 投稿类型（推荐显式传；不传按旧参数推断） |
| `--post-type <图文\|视频>` | 旧参数（兼容），建议改用 `--content-kind`；默认 `图文` |
| `--site <首页\|市集>` | 旧参数（兼容），默认 `首页`；市集请用 `--content-kind market` |
| `--title <文本>` | **必填**，≤ 255 字，纯文本 |
| `--summary <文本>` | 首页帖 ≤ 500 字；**市集帖简要说明 ≤ 100 字**；写长文留空自动取正文前 120 字 |
| `--images <图片>` | 可重复传，≤ 54 张；http(s) URL、`data:` URI 或本机绝对路径。image 必填；market 纯图必填 / 带视频可选截帧；video / longform 不要传 |
| `--content <文本>` / `--content-file <路径>` | 按类型：image 纯文本描述（≤1000）；video 正文描述（≤1000，可空）；longform Markdown 排版源；market 详细说明（必填 ≤1000）。`--content-file -` 从 stdin 读取 |
| `--content-html <HTML>` / `--content-html-file <路径>` | 已排版 HTML 正文，仅 longform 作排版源（与 `--content` 系列二选一；其他类型不接受） |
| `--cover <地址\|本机路径>` | 封面：image 可省略（默认首图）；video 可省略（本机装了 ffmpeg 时自动截帧，否则报 `MISSING_COVER`）；longform 传了做自定义封面页；market 可省略（默认首张截帧 / 首张图） |
| `--category-id <正整数>` | 类别 id（来自 `categories`；首页供 image / video / longform，市集供 market；平台要求必填时必须传） |
| `--allow-copy <true\|false>` | 是否允许复制全文，默认 `true`；**`resubmit` 不传则保留原帖原值**（不写该字段） |
| `--declare-original` | 声明原创（默认不声明）；**`resubmit` 不传则保留原帖原值**（不写该字段）；显式传 `--declare-original` 才会声明，显式 `--allow-copy false` 才会关闭复制 |
| `--video <地址\|本机路径>` | video 必填；market 带视频时必填。仅 MP4（默认上限 200 MB，读后台配置 `app_video_max_size_mb`，1–200） |
| `--video-width <正整数>` / `--video-height <正整数>` | 正整数像素；本机 MP4 自动解析可省略，远程 URL 必须显式传，传了以传入为准 |
| `--demands <JSON数组>` / `--demands-file <路径>` | 需求卡片，**全类型可选、最多 1 条**（平台限制：只能添加一条需求）；每项 `{ name?, description?, amount?(0–999999 整数), img?, sort? }` |
| `--demand-amount <整数>` | 仅市集：显式需求金额（0–999999），CLI 自动生成一条需求（名称 / 说明取 `--summary`，图片取封面）；与 `--demands` 二选一 |
| `--collection-id <正整数>` | 合集 id（image / video / longform 可选；市集不支持） |
| `--draft-id <正整数>` | 仅 `submit`：从草稿发布时带上（见下文「从草稿发布」） |
| `--post-id <正整数>` | 仅 `resubmit`：要重提的帖子 id（审核拒绝帖） |
| `--confirm` | **用户明确确认后才可加** |

视频转码与 ffmpeg 截帧（平台无转码接口）：

- 平台只接受 MP4（H.264 视频）。非 MP4 / MOV 会被 CLI 在本地直接拒绝（`VIDEO_TYPE`），错误信息里带
  参考转码命令 `ffmpeg -i <input> -c:v libx264 -pix_fmt yuv420p -c:a aac -movflags +faststart <output>.mp4`
  与各平台安装指引（macOS `brew install ffmpeg`、Windows `winget install Gyan.FFmpeg`、Linux 包管理器）。
  **CLI 不会自动执行转码或安装命令**；请把指引转给用户，由用户自行处理后再投稿。
- 本机装了 ffmpeg 时，video 未传 `--cover` 会自动截帧（10 秒超时）作封面；缺 ffmpeg 则报 `MISSING_COVER`
  并附安装指引。market 带视频未传封面且没装 ffmpeg 时不阻塞投稿，只在返回的 `warnings` 里提示。

### 示例（确认后）

图文组图（首页，带合集）：

```sh
node <skill-dir>/scripts/shiyanpai-post.mjs submit --confirm \
  --content-kind image --title "示例标题" --summary "一句话简介" \
  --content "纯文本描述 #话题" --images ./1.png --images ./2.png \
  --category-id 11 --collection-id 5 --declare-original
```

视频（本机 MP4 自动解析宽高；封面可省略，装了 ffmpeg 时自动截帧）：

```sh
node <skill-dir>/scripts/shiyanpai-post.mjs submit --confirm \
  --content-kind video --title "实验记录" --summary "视频说明" \
  --content "视频正文描述 #话题" --video ./demo.mp4 --cover ./cover.png --category-id 11
```

写长文（只有文字，自动排版成页面图；需要本机 KepCup 桌面端渲染桥）：

```sh
node <skill-dir>/scripts/shiyanpai-post.mjs submit --confirm \
  --content-kind longform --title "长文标题" --summary "摘要（可省略）" \
  --content-file ./article.md --category-id 11 --allow-copy false
```

市集（纯图 + 显式需求金额；正文从 stdin 读）：

```sh
cat ./desc.md | node <skill-dir>/scripts/shiyanpai-post.mjs submit --confirm \
  --content-kind market --title "求购抗体" --summary "求购抗体" \
  --content-file - --images https://example.com/1.png --category-id 21 \
  --demand-amount 1200
```

审核拒绝帖重提（`--post-id` 来自 `submissions --status failed`；不传 `--allow-copy` / `--declare-original` 时保留原帖原值，要改就显式传）：

```sh
node <skill-dir>/scripts/shiyanpai-post.mjs resubmit --post-id 4321 --confirm \
  --content-kind image --title "改后标题" --content "修改后的描述" \
  --images ./new.png --category-id 11
```

### 从草稿发布（`--draft-id`）

平台上的草稿内容不由 CLI 读取（没有「读取草稿」命令）。用户要求把他已有的某篇草稿发布出去时：

1. 先把**要发布的草稿内容要点**整理给用户看（草稿 ID、标题、简介、正文要点 / 字数、类别、封面 / 组图来源、站点与帖子类型；这些来自用户提供或此前对话，不要编造），按「投稿确认硬规则」等待用户**明确确认**。
2. 用户确认后，才运行带 `--confirm --draft-id <草稿ID>` 的 `submit`（其余字段仍按实际内容传）。
3. 发布成功后后端会删除该草稿；结果按第 5 步汇报。

---

## 五、错误处理

| 错误码 / 情况 | 处理方式 |
|---|---|
| `CONFIRM_REQUIRED` | 回到「投稿确认硬规则」，展示内容并等用户明确确认后再加 `--confirm` |
| `CONTENT_KIND_CONFLICT` / `VIDEO_NOT_ALLOWED` / `IMAGES_NOT_ALLOWED` / `COLLECTION_NOT_ALLOWED` / `DEMAND_AMOUNT_NOT_ALLOWED` | 类型与字段冲突（如 market 带合集、image 带 `--video`）：按提示改正参数后重新确认 |
| `VIDEO_TYPE` / `VIDEO_TOO_LARGE` / `MISSING_VIDEO` / `MISSING_COVER` / `INVALID_VIDEO_SIZE` | 视频问题：非 MP4 / MOV 把转码命令与 ffmpeg 安装指引转给用户（CLI 不会自动转码或安装）；超大小上限请压缩或改用 http(s) 地址；缺封面可传 `--cover` 或安装 ffmpeg 后重试 |
| `DEMANDS_INVALID` | 需求最多 1 条、金额须为 0–999999 整数，按提示修正 |
| `AUTH_MISSING` / `AUTH_EXPIRED` / `AUTH` | 引导用户重新登录（方式 A 或 B）；其中 `AUTH_EXPIRED`（本机已过期）与 `AUTH`（服务端判定失效）会清除失效的旧凭据 |
| `CREDENTIALS_CORRUPT` | 让用户运行 `logout` 后重新登录 |
| `PENDING_MISSING` / `PENDING_EXPIRED` | 重新运行 `login --phone <手机号>` 发码 |
| `LOGIN_FAILED` | 请用户核对短信验证码，或重新发送验证码；不要把验证码写入日志 |
| `SMS_RATE_LIMIT` | 验证码发送过于频繁，请用户等待约 1 分钟后重试 |
| `CATEGORY_REQUIRED` / `CATEGORY_INVALID` | 运行 `categories` 获取当前站点可用类别（`contentConfig.categoryRequired` 表示是否必须选）后传 `--category-id` |
| `RENDER_UNAVAILABLE` / `RENDER_FAILED` | 写长文的页面图渲染需要本机 KepCup 桌面端渲染桥；确认桌面端在运行后重试，或改用 `--images` 发组图 |
| `LONG_FORM_TOO_LONG` / `LONG_FORM_BLOCK_TOO_LARGE` / `LONG_FORM_IMAGE` / `LONG_FORM_SITE` | 写长文正文太长（> 54 页）、单块放不下、正文含图片、发到市集：按提示精简 / 拆分 / 改用 `--images` 组图 |
| `INVALID_ARGS` | 参数值非法（如 `--status` / `--type` / `--site` / `--page-size` 超出允许范围）；按提示修正后重试 |
| `MISSING_COVER` / `MISSING_CONTENT` / `MISSING_TITLE` 等参数错误 | 按错误提示补全字段后重新展示给用户确认 |
| `NETWORK` / `HTTP` / `TIMEOUT` | 告诉用户实研派接口暂时不可用，不要自动反复重试投稿 |

其他错误按标准错误里的中文说明处理；不要猜测成功，也不要在未确认的情况下重试带 `--confirm` 的提交。

---

## 六、进一步参考

- 字段、限制与正文 / 图片 / 视频规则：`references/submission-fields.md`
- 安装与维护：`README.md`
- 先读懂 `context` 的输出再投稿：`parameters` 列出了全部字段说明；`contentConfig` 给出是否必须选类别；`categories` 给出当前可用类别。