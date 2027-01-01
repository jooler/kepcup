# 实研派投稿字段与规则

面向 `shiyanpai-post` CLI 的 `context` / `categories` / `submit`。字段限制与实研派 App 发布接口一致；提交前 CLI 会先做本地校验，再上传图片 / 视频并调用平台接口。

## 1. 站点与帖子类型

| 概念 | 取值 | 说明 |
|---|---|---|
| 发布站点 `--site` | `首页`（默认，`publishSite=1`）、`市集`（`publishSite=2`） | 类别按站点区分；写长文只能发首页；只有市集帖可以带 `--demands` |
| 帖子类型 `--post-type` | `图文`（默认，`postType=1`）、`视频`（`postType=2`） | 图文分两种：带 `--images` 是组图帖，只给文字是写长文；视频不要正文，必须视频 + 宽高 + 封面 |

发布者由当前登录凭据决定，恒为当前登录用户；接口没有 `userId`，不能替其他账号发帖。

## 2. 字段一览

| CLI 选项 | 提交字段 | 必填 | 限制 / 说明 |
|---|---|---|---|
| `--title` | `title` | 是 | 纯文本，≤ 255 字，不要写 HTML |
| `--summary` | `summary` | 否 | ≤ 500 字；写长文时留空自动取正文前 120 字；视频帖的说明写这里 |
| `--post-type` | `postType` | 否 | 默认 `图文` |
| `--site` | `publishSite` | 否 | 默认 `首页`；写长文只能发首页 |
| `--images` | `images` | 组图必填 | 可重复传；有序，≤ 54 张，首张封面；http(s) URL、`data:` URI 或本机绝对路径 |
| `--content` / `--content-file` | `content` | 图文必填（与 HTML 二选一） | 组图帖：纯文本描述 ≤ 1000 字（可含 `#话题`，不转 HTML）；写长文：Markdown 排版源（不支持插图）。`--content-file -` 从 stdin 读取 |
| `--content-html` / `--content-html-file` | `content` | 与 `--content` 二选一 | 仅写长文：已排版 HTML 作为排版源（不支持 `<img>`）；组图帖不接受（`CONTENT_HTML_NOT_ALLOWED`） |
| `--cover` | `coverImg` | 视频必填 | 视频必填；组图可省略（默认 `images[0]`）；写长文时传了就用它渲染自定义封面页 |
| `--category-id` | `categoryId` | 平台要求时必填 | 正整数，来自 `categories` 命令（按站点区分）；缺失且平台要求必填时本地报错并列可用类别 |
| `--allow-copy` | `allowCopy` | 否 | `true`（默认）/ `false`；false 时读者不能复制全文 |
| `--declare-original` | `declareOriginal` | 否 | 开关；默认不声明原创 |
| `--video` | `videoUrl` | 视频必填 | http(s) MP4 地址或本机 MP4 绝对路径（≤ 20MB） |
| `--video-width` / `--video-height` | `videoWidth` / `videoHeight` | 视频必填 | 正整数像素 |
| `--demands` / `--demands-file` | `demands` | 否 | 仅市集帖；JSON 数组，最多 20 条 |
| `--draft-id` | `draftId` | 否 | 正整数；从草稿发布时带上，发布成功后后端删除该草稿 |

> 标签已废弃：平台不再接收 `tagIds`（旧请求里的 `tagIds` 会被忽略并写 NULL），CLI 0.3.0 起不再有 `--tags` 与 `tags` 命令。

### 三种投稿形态

| 形态 | 条件 | `images` | `content` | `publishExt.source` |
|---|---|---|---|---|
| 视频 | `--post-type 视频` | 不传 | 空 | 不传 |
| 组图 | 图文 + 传了 `--images` | 已上传组图（≤54） | `--content` 纯文本 ≤1000 字（不接受 `--content-html`） | `desktop-gallery` |
| 写长文 | 图文 + 没传 `--images` | 渲染并上传的页面图（封面 + 正文页 ≤54） | **原文纯文本** | `desktop-longform` |

- **组图**：`coverImg` 以 `--cover` 为准，否则 `images[0]`；附带 `publishExt`（`{v:1, source:'desktop-gallery', activeIndex:0, categoryId, declareOriginal, content, summary?, allowCopy?, images}`）。
- **写长文**：固定发首页；正文按实研派官方长文版式排版（375×500 逻辑画布 3:4：封面 `clear` 模板 + 正文页，页脚「作者 · 标题」与 `页码/总页数`），页面图经本机 KepCup 桌面端渲染桥出 PNG（1125×1500），上传后作为 `images`；`content` 存原文纯文本（不能是 HTML）；`summary` 为摘要（详情页显示摘要、隐藏正文）；`publishExt` 为 `{v:1, source:'desktop-longform', categoryId, declareOriginal, allowCopy, summary, longform:{templateId:'clear', paletteId:'white', fontId:'sans', titleColor:'', coverMode:'template'|'custom', rawText, customCover?}}`（超 20000 字符按 rawText → summary 顺序裁剪）。
- **写长文需要桌面端渲染桥**：读取本机 KepCup 桌面端写入的 `poster-render-bridge.json`（`<主目录>/.kepcup/runtime/`，可用环境变量 `SHIYANPAI_RENDER_BRIDGE_FILE` 覆盖）；不可用时返回 `RENDER_UNAVAILABLE`，请改用 `--images` 发组图。超过 54 页返回 `LONG_FORM_TOO_LONG`（请精简或拆分）；正文含图片返回 `LONG_FORM_IMAGE`；发市集返回 `LONG_FORM_SITE`。

### 市集需求 `demands`

数组每一项：

```json
{ "name": "需求名称", "description": "需求说明", "amount": 1200, "img": "https://...", "sort": 0 }
```

- `name` / `description` / `amount` / `img` 至少一项非空；`description` 会回落为 `name`。
- `amount`：0–999999 的整数（可省略）。
- `description`：≤ 50 字。
- `sort`：非负整数，缺省按数组顺序。
- `img`：http(s) URL、`data:` URI 或本机绝对路径（本机图片会先上传）。
- 最多 20 条；首页帖带 `demands` 会被拒绝（`DEMANDS_NOT_ALLOWED`）。注：这是 CLI 本地限制，后端已按 2026-09-29 口径放开首页 demands，待产品确认后再放开。

## 3. 正文规则（Markdown / HTML）

- **组图帖**：`--content` 是**纯文本描述**，原样提交（不做 Markdown→HTML），平台解析 `#话题`；上限 1000 字（`CONTENT_TOO_LONG`，更长请改走写长文）。组图帖不接受 `--content-html`（`CONTENT_HTML_NOT_ALLOWED`）。
- **写长文**：`--content` 的 Markdown 先转 HTML 再按白名单清洗，作为排版源（`<h1>`~`<h6>`、段落、列表、引用、代码块、表格、分割线；不支持图片）。
- **Markdown**：GFM（标题、列表、表格、代码块、引用、删除线、任务列表、链接、图片）。CLI 用 `marked` 转成 HTML 后再清洗。
- **HTML（进阶，仅写长文）**：与 Markdown 正文二选一（`CONTENT_CONFLICT`）；保留的标签包括 `p` `br` `h1`–`h6` `strong` `b` `em` `i` `u` `s` `strike` `del` `ins` `blockquote` `ul` `ol` `li` `pre` `code` `table` `thead` `tbody` `tfoot` `tr` `th` `td` `img` `a` `hr` `span` `div` `sup` `sub` `figure` `figcaption`。
- 脚本 / 样式 / iframe / `on*` 事件 / `javascript:` 链接等会被白名单丢弃；`img` 只允许 `http` / `https`。
- 内联 `style` 只保留少量安全属性：`text-align`、`font-weight`、`font-style`、`text-decoration`、`color`、`background-color`、`font-size`、`line-height`。
- 清洗后必须还有可发布内容（非空白文字或一张图片），否则 `MISSING_CONTENT`；正文清洗 / 图片替换后长度上限 2,000,000 字符（`CONTENT_TOO_LONG`）。
- 视频帖不要传正文（`CONTENT_NOT_ALLOWED`），说明写进 `--summary`。
- 正文中的图片写 `![说明](地址)`：
  - `http(s)` 图片：原样交给平台渲染，**CLI 不下载远程图片**（避免 SSRF）；
  - 本机绝对路径（`/abs/path.png`、`file:///...`、Windows `C:\...`）：CLI 读取文件头确认是图片后上传到实研派 OSS，再替换为平台 URL；
  - `data:` URI：解码后按图片上传。
  - 只上传清洗后仍存活的图片：被白名单删掉的 `<script>` / 模板里的图片不会先被上传。

## 4. 图片与视频

- 支持图片格式（按文件头识别，不看扩展名 / Content-Type）：`png` `jpg` `webp` `gif` `bmp` `tiff`。
- 单张图片、封面、视频上限均为 **20MB**（平台 OSS 直传签名的实测上限）；超过返回 `IMAGE_TOO_LARGE` / `VIDEO_TOO_LARGE`。
- 视频只接受 MP4（按文件头识别），不支持 `data:` URI，不支持自动截帧——封面必须显式提供。
- 封面：视频帖必填；组图帖省略时默认第一张；写长文用官方 `clear` 封面页（传 `--cover` 则自定义封面页）。
- 上传失败（OSS 返回非 2xx 或网络错误）时 CLI 会丢弃已缓存的 OSS 签名并返回 `UPLOAD` 错误，**同一次命令内不会自动重试**；重新运行命令时会重新获取签名。

### 从草稿发布（`--draft-id`）

- `--draft-id` 只把草稿 ID 传给发布接口；CLI 没有「读取草稿」命令，草稿正文不在 CLI 可读范围内。
- 带 `--draft-id` 提交前同样必须先把要发布的内容要点（草稿 ID、标题、简介、正文要点、标签、封面、站点 / 类型）展示给用户并取得**明确确认**，确认后才加 `--confirm`。
- 发布成功后后端删除该草稿；`draftId` 必须是正整数。

## 5. 类别与站点

- 用 `categories` 命令拉取当前可用类别与平台投稿配置：不传 `--site` 返回 `首页` 与 `市集` 两组；传 `--site 市集` 只返回市集组；返回里的 `contentConfig.categoryRequired` 表示平台是否要求必须选类别（`contentConfig.categoryMode` 为 `tag` / `category`）。
- `--category-id` 传类别 id；**类别按站点区分**：首页帖只能选 `site=1` 的类别，市集帖只能选 `site=2` 的类别。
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

- 成功：`submit` / `context` / `categories` / `status` / `login` 输出一份 JSON；`submissions` 默认输出可读文本，加 `--json` 输出 JSON。`submit` 成功输出包含 `ok`、`postId`、`mode`（组图 / 写长文 / 视频）、`postType`、`site`、`title`、`summary`、`category`、`imageCount`、`coverUrl`、`videoUrl`、`allowCopy`、`declareOriginal`、`pages`（写长文）、`account.mobile`、`message`。
- 失败：标准错误输出 `错误（CODE）：可读说明`，退出码 1；不会产生投稿（但已上传到 OSS 的封面 / 图片可能已存在，重试时用同一份文件即可）。
- `CONFIRM_REQUIRED`：未带 `--confirm` 时在本地直接拒绝，不会读取正文文件、访问网络或上传任何内容。
- 投稿提交后进入「敏感词 + 人工审核」，可用 `submissions --post-id <postId>` 查询审核结果（接口 `GET /post/mine`）：字段有 `status`（`reviewing` / `published` / `failed` / `unknown`）、`statusText`、`auditResult`（1 待审核 / 2 通过 / 3 拒绝）、`rejectReason`（无驳回为 `null`）、`rePublishable`、时间与计数。
- 审核时序：提交后会先同步跑 AI 审核，人工审核可能改判；没有推送，只能按需查询；只有三档状态与驳回原因，没有人审意见 / 审核人 / 审核时间 / AI 审核明细。
- `GET /post/mine` 不支持按 id 过滤，`submissions --post-id` 是本地跨页（每页 50 条）匹配。

## 8. 已知限制

- 接口是实研派 App 私有接口（无公开文档、无版本承诺），平台改字段 / 路径 / 校验时 CLI 需要更新后重新构建。
- 不支持编辑 / 删除已发布帖子；审核结果只能查三档状态与驳回原因（无人工审核明细、无推送）。
- 不支持多账号 / 多目标切换；只有一份本机凭据。
- 视频仅 MP4，且受 20MB 上限约束；视频宽度 / 高度需要用户或上游提供。
- 封面必填；不会自动截帧或从正文取首图。
- 本地文件图片会读取进内存后上传（单文件上限 20MB）。