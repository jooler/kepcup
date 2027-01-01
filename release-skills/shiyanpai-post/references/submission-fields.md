# 实研派投稿字段与规则

面向 `shiyanpai-post` CLI 的 `context` / `categories` / `submit` / `resubmit`。字段限制与实研派 App
发布接口一致；提交前 CLI 会先做本地校验，再上传图片 / 视频并调用平台接口。

## 1. 投稿类型（`--content-kind`）

四种类型**全部走 `POST /post/submit`**，靠三要素区分：
`postType`（1 图文 / 2 视频）× `publishSite`（1 首页 / 2 市集）× `publishExt.source`：

| `--content-kind` | 中文 | `postType` | `publishSite` | `publishExt.source` |
|---|---|---|---|---|
| `image` | 图文组图 | 1 | 1 | `desktop-gallery` |
| `video` | 视频 | 2 | 1 | `desktop-video` |
| `longform` | 写长文 | 1 | 1 | `desktop-longform` |
| `market` | 市集 | 1（纯图）/ 2（带视频） | 2 | `desktop-market` |

不传 `--content-kind` 时按旧参数推断（兼容 0.3.0）：`--site 市集` → `market`；`--post-type 视频` → `video`；
图文带 `--images` → `image`；图文只有文字 → `longform`。显式类型与 `--post-type` / `--site` 冲突时
本地报 `CONTENT_KIND_CONFLICT`。

其他概念：

| 概念 | 取值 | 说明 |
|---|---|---|
| 发布站点 `--site` | `首页`（默认，`publishSite=1`）、`市集`（`publishSite=2`） | 类别按站点区分；`market` 必须发市集，其余必须发首页 |
| 帖子类型 `--post-type` | `图文`（默认，`postType=1`）、`视频`（`postType=2`） | 旧参数；建议改用 `--content-kind` |

发布者由当前登录凭据决定，恒为当前登录用户；接口没有 `userId`，不能替其他账号发帖。

## 2. 字段一览

| CLI 选项 | 提交字段 | 必填 | 限制 / 说明 |
|---|---|---|---|
| `--content-kind` | （推导三要素） | 否（推荐显式） | `image` / `video` / `longform` / `market` |
| `--title` | `title` | 是 | 纯文本，≤ 255 字，不要写 HTML |
| `--summary` | `summary` | 否 | 首页帖 ≤ 500 字；**市集帖简要说明 ≤ 100 字**；写长文留空自动取正文前 120 字 |
| `--post-type` | `postType` | 否 | 旧参数，默认 `图文` |
| `--site` | `publishSite` | 否 | 旧参数，默认 `首页` |
| `--images` | `images` | image 必填；market 纯图必填 | 可重复传；有序，≤ 54 张；http(s) URL、`data:` URI 或本机绝对路径。video / longform 不要传 |
| `--content` / `--content-file` | `content` | 按类型 | image：纯文本描述 ≤ 1000 字（可含 `#话题`，不转 HTML）；video：正文描述 ≤ 1000 字（可空）；longform：Markdown 排版源（不支持插图）；market：详细说明（必填 ≤ 1000 字）。`--content-file -` 从 stdin 读取 |
| `--content-html` / `--content-html-file` | （排版源） | 与 `--content` 二选一 | **仅 longform**：已排版 HTML（不支持 `<img>`）；其他类型不接受（`CONTENT_HTML_NOT_ALLOWED`） |
| `--cover` | `coverImg` | 否 | image：默认 `images[0]`；video：可省略（本机装了 ffmpeg 时自动截帧）；longform：传了渲染自定义封面页；market：可省略（默认首张截帧 / 首张图） |
| `--category-id` | `categoryId` | 平台要求时必填 | 正整数，来自 `categories` 命令（按站点区分：首页供 image / video / longform，市集供 market） |
| `--allow-copy` | `allowCopy` | 否 | `true`（默认）/ `false`；false 时读者不能复制全文。**`resubmit` 不传则不写该字段，保留原帖原值** |
| `--declare-original` | `declareOriginal` | 否 | 开关；默认不声明原创。**`resubmit` 不传则不写该字段，保留原帖原值**（显式传 `--declare-original` 才声明） |
| `--video` | `videoUrl` | video 必填；market 带视频必填 | http(s) MP4 地址或本机 MP4 绝对路径；仅 MP4；大小上限读后台配置（默认 200 MB，1–200） |
| `--video-width` / `--video-height` | `videoWidth` / `videoHeight` | 远程 URL 必填；本机 MP4 可省略 | 正整数像素；本机 MP4 自动解析（`tkhd` 16.16 定点），传了以传入为准 |
| `--demands` / `--demands-file` | `demands` | 否 | **全类型可选、最多 1 条**（平台限制：只能添加一条需求）；JSON 数组 |
| `--demand-amount` | `demands`（自动生成 1 条） | 否 | **仅 market**：0–999999 整数；生成 `{name: summary, description: summary, amount, img: 封面, sort: 0}`；与 `--demands` 二选一 |
| `--collection-id` | `collectionId` | 否 | image / video / longform 可选；顶层与 `publishExt.collectionId` 都写；**market 不支持**（`COLLECTION_NOT_ALLOWED`） |
| `--draft-id` | `draftId` | 否 | 仅 `submit`：从草稿发布时带上，发布成功后后端删除该草稿 |
| `--post-id` | 路径参数 `{id}` | resubmit 必填 | 仅 `resubmit`：要重提的帖子 id |

> 标签已废弃：平台不再接收 `tagIds`（旧请求里的 `tagIds` 会被忽略并写 NULL），CLI 0.3.0 起不再有 `--tags` 与 `tags` 命令。

### 四种投稿形态

| 形态 | `content_kind` | `images` | `content` | `publishExt.source` |
|---|---|---|---|---|
| 图文组图 | `image` | 1–54 张（首张默认封面） | `--content` 纯文本 ≤ 1000 字 | `desktop-gallery` |
| 视频 | `video` | 不传 | `--content` 正文描述 ≤ 1000 字（可空） | `desktop-video` |
| 写长文 | `longform` | 渲染并上传的页面图（封面 + 正文页 ≤ 54） | **原文纯文本** | `desktop-longform` |
| 市集（纯图 / 带视频） | `market` | ≥1 张 / 可选截帧 | `--content` 详细说明（必填 ≤ 1000） | `desktop-market` |

- **组图**：`coverImg` 以 `--cover` 为准，否则 `images[0]`；`publishExt`：
  `{v:1, source:'desktop-gallery', activeIndex:0, categoryId, declareOriginal, content, summary?, allowCopy?, collectionId?, collectionName?, images}`。
- **视频**：本机 MP4 先校验文件头（`ftyp` 且不是 QuickTime `qt  `）与大小，再解析宽高与编码；非 MP4 / MOV 本地报 `VIDEO_TYPE`（带转码命令与 ffmpeg 安装指引），不产生网络请求。`publishExt`：
  `{v:1, source:'desktop-video', categoryId, content, summary?, allowCopy=false?, declareOriginal=true?, cover?:{url}, videoWidth, videoHeight, collectionId?, collectionName?}`。
- **写长文**：固定发首页；正文按实研派官方长文版式排版（375×500 逻辑画布 3:4：封面 `clear` 模板 + 正文页，页脚「作者 · 标题」与 `页码/总页数`），页面图经本机 KepCup 桌面端渲染桥出 PNG（1125×1500），上传后作为 `images`；`content` 存原文纯文本（不能是 HTML）；`summary` 为摘要（详情页显示摘要、隐藏正文）；`publishExt`：
  `{v:1, source:'desktop-longform', categoryId, declareOriginal, allowCopy, summary, collectionId?, longform:{templateId:'clear', paletteId:'white', fontId:'sans', titleColor:'', coverMode:'template'|'custom', rawText, customCover?}}`（超 20000 字符按官方顺序裁剪：先丢 `pageHashes` → `rawText`（`rawTextOmitted:true`）→ `summary` → 丢自定义封面的 `crop` → 丢整个 `customCover`（`coverMode` 回 `template`）→ 退化最小对象）。`resubmit` 未传 `--allow-copy` / `--declare-original` 时这两个键不出现在 `publishExt` 里。
  - 需要桌面端渲染桥：读取本机 KepCup 桌面端写入的 `poster-render-bridge.json`（`<主目录>/.kepcup/runtime/`，可用环境变量 `SHIYANPAI_RENDER_BRIDGE_FILE` 覆盖）；不可用时返回 `RENDER_UNAVAILABLE`，请改用 `--images` 发组图。超过 54 页返回 `LONG_FORM_TOO_LONG`；正文含图片返回 `LONG_FORM_IMAGE`；发市集返回 `CONTENT_KIND_CONFLICT`。
- **市集**：`publishSite=2`，`summary` 是简要说明（≤ 100 字），`--content` 详细说明必填（≤ 1000 字）；纯图 `postType=1` 且 `images` ≥ 1 张；带视频 `postType=2`（传 `--video`，`images` 为可选截帧，宽高可选）。封面三级回退：`--cover` → `images[0]` → 本机装了 ffmpeg 时截帧并追加进 `images`（没装则不阻塞，只在 `warnings` 提示）。**不带 `collectionId`**。`publishExt`：
  `{v:1, source:'desktop-market', activeIndex:0, categoryId, declareOriginal, content, summary?, allowCopy=false?, images?, demandAmount?, videoUrl?, videoWidth?, videoHeight?, coverUrl?}`。

### 需求 `demands` 与 `--demand-amount`

数组每一项：

```json
{ "name": "需求名称", "description": "需求说明", "amount": 1200, "img": "https://...", "sort": 0 }
```

- **全类型可用，单帖最多 1 条**（后端限制「只能添加一条需求」；超出报 `DEMANDS_INVALID`）。
- `name` / `description` / `amount` / `img` 至少一项非空；`description` 会回落为 `name`；后端无长度限制。
- `amount`：0–999999 的整数（可省略；0 也是合法金额）。
- `sort`：非负整数，缺省按数组顺序。
- `img`：http(s) URL、`data:` URI 或本机绝对路径（本机图片会先上传）。
- `--demand-amount <整数>`（仅 market）：自动生成一条需求，名称 / 说明取 `--summary`、图片取封面、`sort=0`；与 `--demands` 二选一（同时传报 `DEMAND_CONFLICT`）。

## 3. 正文规则（Markdown / HTML）

- **图文组图**：`--content` 是**纯文本描述**，原样提交（不做 Markdown→HTML），平台解析 `#话题`；上限 1000 字（`CONTENT_TOO_LONG`，更长请改走写长文）。不接受 `--content-html`（`CONTENT_HTML_NOT_ALLOWED`）。
- **视频**：`--content` 是纯文本正文描述，上限 1000 字（可空）；不接受 `--content-html`。
- **市集**：`--content` 是纯文本详细说明，**必填**且 ≤ 1000 字；不接受 `--content-html`。
- **写长文**：`--content` 的 Markdown 先转 HTML 再按白名单清洗，作为排版源（`<h1>`~`<h6>`、段落、列表、引用、代码块、表格、分割线；不支持图片）。
- **Markdown**：GFM（标题、列表、表格、代码块、引用、删除线、任务列表、链接、图片）。CLI 用 `marked` 转成 HTML 后再清洗。
- **HTML（进阶，仅长文）**：与 Markdown 正文二选一（`CONTENT_CONFLICT`）；保留的标签包括 `p` `br` `h1`–`h6` `strong` `b` `em` `i` `u` `s` `strike` `del` `ins` `blockquote` `ul` `ol` `li` `pre` `code` `table` `thead` `tbody` `tfoot` `tr` `th` `td` `img` `a` `hr` `span` `div` `sup` `sub` `figure` `figcaption`。
- 脚本 / 样式 / iframe / `on*` 事件 / `javascript:` 链接等会被白名单丢弃；`img` 只允许 `http` / `https`。
- 内联 `style` 只保留少量安全属性：`text-align`、`font-weight`、`font-style`、`text-decoration`、`color`、`background-color`、`font-size`、`line-height`。
- 清洗后必须还有可发布内容（非空白文字或一张图片），否则 `MISSING_CONTENT`；正文清洗 / 图片替换后长度上限 2,000,000 字符（`CONTENT_TOO_LONG`）。

## 4. 图片、视频与 ffmpeg

- 支持图片格式（按文件头识别，不看扩展名 / Content-Type）：`png` `jpg` `webp` `gif` `bmp` `tiff`。
- 单张图片 / 封面 ≤ **20MB**（`IMAGE_TOO_LARGE`）；视频大小读后台配置 `app_video_max_size_mb`（`GET /mall/config/queryByKey?key=app_video_max_size_mb`，1–200，取不到回退默认 **200MB**），超限报 `VIDEO_TOO_LARGE`。
- 视频只接受 MP4（文件头 `ftyp` 且 major brand 不是 QuickTime `qt  `），不支持 `data:` URI；
  **平台没有转码接口，CLI 也不做转码**。非 MP4 / MOV 报 `VIDEO_TYPE`，错误信息带参考命令
  `ffmpeg -i <input> -c:v libx264 -pix_fmt yuv420p -c:a aac -movflags +faststart <output>.mp4`
  与各平台安装指引（macOS `brew install ffmpeg` / Windows `winget install Gyan.FFmpeg` / Linux 包管理器）。
  **CLI 不会自动执行转码或安装命令**，把指引转给用户自行处理后重试。
- **ffmpeg 截帧（可选）**：本机装了 ffmpeg（`ffmpeg -version` 探测，可用环境变量 `SHIYANPAI_FFMPEG_BIN`
  指向替身）时，视频未传 `--cover` 会自动截 1 帧 PNG（`-ss 0 -frames:v 1 -vf scale='min(1280,iw)':-2`，
  10 秒超时）上传作封面；失败降级：video 报 `MISSING_COVER`（附安装指引），market 只记 `warnings`。
  子进程异步运行，超时即终止；输出按 8 字节 PNG 文件头校验。转码参考命令里的路径用 POSIX 单引号引用，
  输入已是 `.mp4` 时输出名为 `<base>.converted.mp4`。
- 视频大小配置读取失败（超时 / 网络错误）不缓存，下次调用重新读取（成功才缓存 10 分钟）。
- 封面：image 省略时默认第一张；video 省略时尝试截帧；longform 用官方 `clear` 封面页（传 `--cover` 则自定义封面页）；market 三级回退。
- 上传失败（OSS 返回非 2xx 或网络错误）时 CLI 会丢弃已缓存的 OSS 签名并返回 `UPLOAD` 错误，**同一次命令内不会自动重试**；重新运行命令时会重新获取签名。

### 审核拒绝帖重提（`resubmit`）

- `resubmit --post-id <id> <其余同 submit 的选项> --confirm` → `POST /post/resubmit/{id}`，请求体同
  submit 但**不带 `draftId`**（传 `--draft-id` 报 `DRAFT_NOT_ALLOWED`）；`collectionId` 不传为 `null`，
  后端选择性更新不覆盖原值。
- **`--allow-copy` / `--declare-original` 重提时不传则保留原帖原值**：请求体与 `publishExt` 都不写这两个字段
  （后端对 `allowCopy=null` 保留原值、`declareOriginal` 只有显式 `true` 才声明，`false` 会清回未声明）。
  输出里未传的字段为 `null`，并在 `preserved` 数组里列出 `allow_copy` / `declare_original`。
- 仅审核拒绝（`auditResult=3`）且 `rePublishable` 的帖子可重提；同样必须先请用户明确确认再加 `--confirm`。

### 从草稿发布（`--draft-id`）

- `--draft-id` 只把草稿 ID 传给发布接口；CLI 没有「读取草稿」命令，草稿正文不在 CLI 可读范围内。
- 带 `--draft-id` 提交前同样必须先把要发布的内容要点（草稿 ID、标题、简介、正文要点、封面、类型 / 站点）展示给用户并取得**明确确认**，确认后才加 `--confirm`。
- 发布成功后后端删除该草稿；`draftId` 必须是正整数。`resubmit` 不接受 `--draft-id`。

## 5. 类别与站点

- 用 `categories` 命令拉取当前可用类别与平台投稿配置：不传 `--site` 返回 `首页` 与 `市集` 两组；传 `--site 市集` 只返回市集组；返回里的 `contentConfig.categoryRequired` 表示平台是否要求必须选类别（`contentConfig.categoryMode` 为 `tag` / `category`）。
- `--category-id` 传类别 id；**类别按站点区分**：首页帖（image / video / longform）只能选 `site=1` 的类别，市集帖（market）只能选 `site=2` 的类别。
- 平台开启「类别必填」而未传 `--category-id`：CLI 在本地报 `CATEGORY_REQUIRED` 并列出当前站点可用类别（不发投稿请求；只读查询 content-config / category-list）；传了不存在的或不属于该站点的类别报 `CATEGORY_INVALID` 并列可用类别。
- 类别随平台运营变化，每次投稿前实时用 `categories` 获取，不要硬编码 id。

## 6. 登录与凭据

- 登录接口：发送短信验证码 `GET /api/sms/sendCode?mobile=...&scene=MOBILE_LOGIN`；换成员 JWT `GET /auth/token?mobile=...&verificationCode=...&type=1`。验证码单次有效；发送过于频繁返回 `40000`（CLI 映射为 `SMS_RATE_LIMIT`，等约 1 分钟）。
- 凭据由 CLI 保存在 `~/.config/shiyanpai-post/credentials.json`（目录 0700 / 文件 0600）：
  `{ "version": 1, "token": "...", "savedAt": ..., "mobileMasked": "138****0000", "account": { ... } }`。
  **Agent 不得读取该文件**；CLI 输出与错误信息只显示掩码手机号，不打印 token。
- 两段式登录的临时状态：`~/.config/shiyanpai-post/pending-login.json`（15 分钟有效，验证成功或 `logout` 后删除）。
- 单账号：只保留一份凭据；换账号先 `logout` 再 `login`。
- 服务端判定凭据失效（HTTP 401/403 或业务码 401/403/40003/40005，错误码 `AUTH`），或本地 JWT 已过期（错误码 `AUTH_EXPIRED`）时，CLI 清除本机旧凭据并提示重新登录。
- 请求头 `Authorization` 直接放 JWT 原文（**不带 `Bearer`**）；接口地址固定为 `https://app.shiypai.com/wechat`，不提供覆盖方式。

## 7. 输出与退出码

- 成功：`submit` / `resubmit` / `context` / `categories` / `status` / `login` 输出一份 JSON；`submissions` 默认输出可读文本，加 `--json` 输出 JSON。`submit` / `resubmit` 成功输出包含 `ok`、`postId`、`kind`、`mode`（组图 / 写长文 / 视频 / 市集）、`postType`、`site`、`title`、`summary`、`content`、`category`、`imageCount`、`coverUrl`、`coverSource`（视频自动截帧时）、`videoUrl`、`video`（宽高 / 编码）、`allowCopy`、`declareOriginal`、`demands`、`demandAmount`（市集）、`collectionId`、`publishExtSource`、`resubmitted`、`pages`（写长文）、`warnings`（如有）、`account.mobile`、`message`。
- 失败：标准错误输出 `错误（CODE）：可读说明`，退出码 1；不会产生投稿（但已上传到 OSS 的封面 / 图片可能已存在，重试时用同一份文件即可）。
- `CONFIRM_REQUIRED`：未带 `--confirm` 时在本地直接拒绝，不会读取正文文件、访问网络或上传任何内容。
- 投稿提交后进入「敏感词 + 人工审核」，可用 `submissions --post-id <postId>` 查询审核结果（接口 `GET /post/mine`）：字段有 `status`（`reviewing` / `published` / `failed` / `unknown`）、`statusText`、`auditResult`（1 待审核 / 2 通过 / 3 拒绝）、`rejectReason`（无驳回为 `null`）、`rePublishable`、时间与计数。`/post/mine` 不返回 `publishExt`，列表行无法区分图文组图、写长文与市集（只能看 `postType` + `publishSite`）。
- 审核时序：提交后会先同步跑 AI 审核，人工审核可能改判；没有推送，只能按需查询；只有三档状态与驳回原因，没有人审意见 / 审核人 / 审核时间 / AI 审核明细。
- `GET /post/mine` 不支持按 id 过滤，`submissions --post-id` 是本地跨页（每页 50 条）匹配。

## 8. 已知限制

- 接口是实研派 App 私有接口（无公开文档、无版本承诺），平台改字段 / 路径 / 校验时 CLI 需要更新后重新构建。
- 不支持编辑 / 删除已发布帖子；审核结果只能查三档状态与驳回原因（无人工审核明细、无推送）。
- 不支持多账号 / 多目标切换；只有一份本机凭据。
- **视频只支持 MP4**，平台无转码接口；宽高：本机 MP4 可自动解析，远程 URL 必须显式提供。
- **ffmpeg 截帧仅在装了 ffmpeg 时启用**（可选增强，失败不影响主流程）；CLI 不会自动安装或转码。
- 视频大小上限以后台配置 `app_video_max_size_mb` 为准（默认 200MB，1–200）；与 0.3.0 记录的 OSS
  policy 20MB 是否已同步放宽待真机实测。
- 本地文件图片 / 视频会读入内存后上传（图片单文件上限 20MB）。
