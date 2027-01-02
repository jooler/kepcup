# 实研派投稿 API 使用记录（App 公开接口）

> 记录时间：2026-12-08（2027-01-02 按 0.4.0 更新）· 对应插件版本：0.4.0
> （0.4.0：四种投稿类型 `content_kind`（image / video / longform / market）、合集 `collectionId`、
> 全类型 demands 上限 1 条、市集显式金额 `demand_amount`、视频本机 MP4 解析与 ffmpeg 截帧、
> 视频大小上限读后台配置（默认 200MB）、`POST /post/resubmit/{id}` 重提；契约以实研派仓库
> `app/desktop/docs/api/app-api.md` §3.3.12 与后端 `PostSaveDto` / `PostServiceImpl` 为准）
> （0.3.0：组图 `images`、类别 `categoryId` 与内容配置、写长文页面图 + `publishExt`、
> `allowCopy` / `declareOriginal`，标签 `tagIds` 已废弃）
>
> 0.2.0 起插件改用实研派 **App 公开接口**（`https://app.shiypai.com/wechat`），不再使用管理后台
> 接口：用手机号 + 短信验证码换成员凭据，发布者恒为当前登录用户。字段与行为的完整实测记录见
> 实研派桌面端仓库的 `docs/api/app-api.md`；本文只记录**本插件实际调用**的端点与坑位。
> 不要把登录凭据、手机号等敏感信息写进日志或仓库。

## 1. 基础约定

| 项 | 值 |
|---|---|
| Base URL | `https://app.shiypai.com/wechat`（`/wechat` 是后端 context-path，所有路径都带） |
| 鉴权头 | `Authorization: <JWT 原文>`（**裸 token，不带 `Bearer` 前缀**） |
| JSON 请求头 | `Content-Type: application/json` |
| 响应包络 | `{"code":0,"msg":"OK","data":...}`；`code === 0` 为成功 |
| 业务失败 | HTTP 通常恒为 200，**必须看 `code`**；`msg` 可读 |
| 登录态失效 | `code` 为 `401/403/40003/40005`（App 会清 token 回登录页） |
| 时间 | `yyyy-MM-dd HH:mm:ss`（UTC+8，无时区后缀） |

## 2. 登录

### 2.1 发送短信验证码

```http
GET /wechat/api/sms/sendCode?mobile=<11 位手机号>&scene=MOBILE_LOGIN
```

- 公开接口（不带 `Authorization`）；`data` 无业务内容。
- 发送过于频繁返回 `code 40000`。

### 2.2 换取成员凭据

```http
GET /wechat/auth/token?mobile=<11 位手机号>&verificationCode=<6 位验证码>&type=1
```

- 公开接口；`data` 是 JWT 字符串（实测长度 461）。
- `type`：`0` 微信 code / `1` 手机号验证码 / `2` 第三方密钥；本插件只用 `1`。
- 验证码**单次有效**；错误 / 过期通常是 `code 50000`，`msg` 可读。

### 2.3 当前账号

```http
GET /wechat/web/member/mine
Authorization: <JWT>
```

`data`（实测）：`{ userId, headImg, nickName, mobile, availableScore, fansCount, followCount,
signedToday, signature, postPermission, msgPermission, institutionStatus, institutionName }`。

- 插件用它校验凭据是否仍有效，并在上下文里显示账号昵称 / `userId` / `postPermission`。
- 手机号在工具输出里只出现掩码（`138****0000`）。

## 3. 标签（已废弃）与类别

标签：`GET /wechat/tag/list?tagType=2|3` 仍存在，但只用于信息流筛选；**投稿的 `tagIds` 已废弃**
（后端忽略并写 NULL），插件 0.3.0 已删除 `tags` 入参与 `list_tags` 工具。

### 3.1 内容发布配置

```http
GET /wechat/post/content-config
```

- 游客可读（不带 `Authorization` 也可以）；`data`: `{ categoryMode: 'tag' | 'category', categoryRequired: boolean }`。
- `categoryRequired=true` 时投稿不传 `categoryId` 会被后端拒绝（`msg: 请选择类别`）。
- 插件不做缓存，每次投稿前实时读取。

### 3.2 可用类别

```http
GET /wechat/post/category/list?site=1
GET /wechat/post/category/list?site=2
```

- 游客可读；`data`: `[{ id, name, site, sort }]`（后端按 `sort` 倒序，插件保持返回顺序）。
- `site`：1 首页 / 2 市集；**类别按站点区分**，`categoryId` 必须属于 `publishSite` 对应站点，否则后端报
  「所选类别不存在或已停用」。
- 插件提交时校验：`categoryRequired` 且缺 `category_id` → 本地 `CATEGORY_REQUIRED` 并列出可用类别；
  传了但不在当前站点类别列表里 → `CATEGORY_INVALID` 并列出可用类别。

## 4. OSS 直传

### 4.1 取签名

```http
GET /wechat/api/oss/info
Authorization: <JWT>
```

`data`：`{ accessid, signature, policy, dir, host, cdnDomain }`。

- `dir` 必须以 `wmshop_temp/` 开头；`cdnDomain` 有值时用它拼结果 URL，否则用 `host`。
- App 公开接口不返回 `expire`；插件按 10 分钟缓存签名，上传失败会丢缓存重取。

### 4.2 上传文件

`multipart/form-data` POST 到 `host`，字段（与 App 实测一致）：

`name=file`、`signature`、`OSSAccessKeyId=<accessid>`、`policy`、`key=${dir}${uuid}.${ext}`、
`success_action_status=200`、`file`。

- MIME 白名单：`image/png|jpeg|gif|bmp|webp|tiff`、`video/mp4`、`audio/mp4`、`pdf`、`doc/docx`、
  `xls/xlsx`、`ppt/pptx`。
- 签名 policy 实测上限 **20MB**（图片与视频同口径），超过会被 OSS 拒绝。
  > TODO（0.4.0）：后台已把视频上限配置改为默认 **200MB**（`app_video_max_size_mb`），与 0.3.0 实测的
  > policy 20MB 冲突——离线无法确认 policy 是否已同步放宽。当前实现按后台配置（默认 200MB）本地校验；
  > 若线上 policy 仍是 20MB，>20MB 的视频会在 OSS 被拒（UPLOAD 错误），需真机实测确认。
- 成功后 URL = `${cdnDomain || host}/${key}`；成功返回 HTTP 200（空响应体）。
- 插件只上传「本机绝对路径 / `data:` URI」的图片与本机 MP4 视频；公网 http(s) 图片原样交给平台
  渲染（避免把本机内网地址当图片 URL 触发 SSRF）。上传前按文件头校验真实类型。

## 5. 投稿

```http
POST /wechat/post/submit
Authorization: <JWT>
Content-Type: application/json
```

Body（`PostSaveDto`，契约见实研派 `docs/api/app-api.md` §3.3.12）：

| 字段 | 类型 | 说明 |
|---|---|---|
| `postType` | number | 1 图文 / 2 视频 |
| `publishSite` | number | 1 首页 / 2 市集 |
| `title` | string? | 标题（后端上限 255 字） |
| `summary` | string? | 简介 / 摘要（后端上限 **500** 字） |
| `coverImg` | string? | 封面；非空优先，为空才回退 `images[0]`（后端 `resolveCoverImg`） |
| `images` | string[]? | 组图 URL 列表（有序，≤54，单个 ≤1024 字符，去空白保序） |
| `publishExt` | string? | 投稿编辑器状态 JSON（≤20000 字符；`{v:1, source, ...}`） |
| `content` | string? | 正文（原样存 `mem_post.content`）：图文/视频纯文本描述、长文为**原文纯文本**（不能是 HTML） |
| `categoryId` | number? | 所属类别 id；`post_category_required=1` 时必填，且须属于 `publishSite` 站点 |
| `declareOriginal` | boolean? | 是否声明原创（默认 false）；新建投稿恒携带；**重提（resubmit）未传时不写该键**：后端只有显式 `true` 才声明，`false` 会清回未声明 |
| `allowCopy` | boolean? | 是否允许复制全文（默认 true；显式 false 存 0）；新建投稿恒携带；**重提（resubmit）未传时不写该键**：后端 `null` 保留原值 |
| `videoUrl` / `videoWidth` / `videoHeight` | 视频帖 / 市集带视频 | 视频 OSS 地址与宽高（正整数像素；市集带视频宽高可选） |
| `collectionId` | number \| null | 合集 id：image / video / longform 顶层恒带（未选为 null）；**市集不带** |
| `tagIds` | — | **已废弃**：后端忽略并写 NULL；插件不再发送 |
| `demands` | `IDemandPayload[]` | 需求列表（**最多 1 条**，全类型、两站点都允许），`{ img?, amount?(0–999999 整数), name?, description?(无长度上限), sort? }` |
| `draftId` | number? | 从草稿发布时带上；发布成功后后端删除该草稿 |

要点：

- **没有 `userId`**：发布者由 `Authorization` 决定，恒为当前登录用户。
- 响应 `data` 是新帖 id（`JsonResult<Long>`）：插件解析为 `postId`。
- 提交后进审核：敏感词检测 → 人工审核，通过后才在 App 展示。
- 视频帖正文描述在 `content`（≤1000 字，可空）；封面可省略（本机装了 ffmpeg 时插件自动截帧，见 §5.2）。

### 5.1 四种投稿形态（插件 0.4.0 的上传内容）

四类共用 `POST /wechat/post/submit`，用 `postType` × `publishSite` × `publishExt.source` 区分：

| 形态 | `content_kind` | `postType` | `publishSite` | `source` | `images` | `content` |
|---|---|---|---|---|---|---|
| 图文组图 | `image` | 1 | 1 | `desktop-gallery` | 1–54 张（首张默认封面） | 纯文本描述（≤1000 字，可含 `#话题`） |
| 视频 | `video` | 2 | 1 | `desktop-video` | 不传 | 正文描述（≤1000 字，可空） |
| 写长文 | `longform` | 1 | 1 | `desktop-longform` | 页面图（含封面 ≤54） | **原文纯文本** |
| 市集（纯图） | `market` | 1 | 2 | `desktop-market` | ≥1 张 | 详细说明（必填 ≤1000 字） |
| 市集（带视频） | `market` | 2 | 2 | `desktop-market` | 可选截帧 | 详细说明（必填 ≤1000 字） |

- **封面**：显式 `coverImg` 非空优先，否则后端回退 `images[0]`（`resolveCoverImg`）。市集带视频且未传封面时：
  有 `images` 取 `images[0]`；否则本机装了 ffmpeg 时截帧并追加进 `images`。
- **合集**：image / video / longform 顶层恒传 `collectionId`（未选为 `null`），并写入 `publishExt.collectionId`
  （字符串）；**市集 payload 与 publishExt 都没有 `collectionId`**。
- **需求 `demands`**：后端 `replaceDemands` 只接受 0 或 1 条（报错「只能添加一条需求」），两个站点、所有类型都允许。
  每项 `{ img?, amount?(0–999999 整数，缺失不下发), name?, description?, sort? }`；`description` 后端无长度限制。
- **`publishExt`**（≤20000 字符，超长按类型逐级裁剪）：
  - 组图：`{"v":1,"source":"desktop-gallery","activeIndex":0,"categoryId":…,"declareOriginal":…,"content":…,
    "summary"?,"allowCopy"?,"collectionId"?,"collectionName"?,"images":[…]}`；
  - 视频：`{"v":1,"source":"desktop-video","categoryId":…,"content":…,"summary"?,"allowCopy"?:false,
    "declareOriginal"?:true,"cover"?:{"url":…},"videoWidth":…,"videoHeight":…,"collectionId"?,"collectionName"?}`；
  - 写长文：`{"v":1,"source":"desktop-longform","categoryId":…,"declareOriginal":…,"allowCopy":…,"summary":…,
    "collectionId"?,"longform":{"templateId":"clear","paletteId":"white","fontId":"sans","titleColor":"",
    "coverMode":"template"|"custom","rawText":"<排版源 HTML>","customCover"?}}`；超长顺序：丢 `pageHashes` →
    `rawText`（置 `rawTextOmitted:true`）→ `summary` → 退化 `{v:1, source}`；
  - 市集：`{"v":1,"source":"desktop-market","activeIndex":0,"categoryId":…,"declareOriginal":…,"content":…,
    "summary"?,"allowCopy"?:false,"images"?,"demandAmount"?,"videoUrl"?,"videoWidth"?,"videoHeight"?,"coverUrl"?}`；
    超长按 images → content → summary → coverUrl → 宽高 → videoUrl 裁剪。
- **无障碍标识**：详情页（游客 / 非作者视角拿不到 `publishExt`）据「`summary` 非空」判定新流程长文帖并
  显示摘要、隐藏正文；所以长文 `content` 绝不能存 HTML（否则被当成旧 HTML 帖、正文与图片重复）。
- **`demand_amount`**：仅市集，插件生成 1 条需求 `{ name: summary, description: summary, amount, img: coverUrl, sort: 0 }`。
- **图片 / 封面文件**：`images` 与 `cover` 里的 http(s) 图片原样提交（不下载）；`data:` URI 与本机路径才上传。

### 5.2 视频（`content_kind=video`）与转码 / 截帧

- 平台**没有转码接口**（阿里云侧另有处理，插件不实现转码）。非 MP4 容器（`ftyp` 缺失 / EBML 等）或
  major brand 为 QuickTime `qt  ` 的文件在取 OSS 签名**之前**就报 `VIDEO_TYPE`，附参考转码命令
  `ffmpeg -i <input> -c:v libx264 -pix_fmt yuv420p -c:a aac -movflags +faststart <output>.mp4`
  与各平台安装指引（macOS `brew install ffmpeg` / Windows `winget install Gyan.FFmpeg` / Linux 包管理器）。
- 宽高：纯 JS 解析 MP4（ISO BMFF）`tkhd` 16.16 定点宽高与 `stsd` 视频编码 fourcc；未显式传宽高时用解析值，
  传了以传入为准。远程 http(s) 视频无法解析，必须显式传 `video_width` / `video_height`。
- 大小上限：`GET /wechat/mall/config/queryByKey?key=app_video_max_size_mb`（游客可读），归一为 1–200
  的整数；取不到 / 非法回退默认 **200MB**（本地兜底口径，以后台配置为准）；读取成功缓存 10 分钟（失败不缓存，下次重试）。
- 封面截帧（可选增强）：本机装了 ffmpeg 时用
  `ffmpeg -y -v error -ss 0 -i <file> -frames:v 1 -vf scale='min(1280,iw)':-2 -f image2 <tmp>.png`
  （10 秒超时）截 1 帧 PNG 并上传。视频帖无封面且截帧失败报 `MISSING_COVER`（附安装指引）；
  市集带视频帖只记 `warnings` 不阻塞。
- 本机 MP4 先 `stat` 检查文件 → 读 64 字节文件头校验 `ftyp` 与 major brand → 读后台配置比大小（`app_video_max_size_mb`）→ 读全文解析宽高 / 编码 → 取 OSS 签名并上传，全部在本地完成。
- `content_kind=video` 的正文 `content` 是 `content_markdown` 纯文本（≤1000 字，可空）；不接受 `content_html`。

### 5.3 审核拒绝帖重提

```http
POST /wechat/post/resubmit/{id}
Authorization: <JWT>
Content-Type: application/json
```

- 请求体与 `POST /post/submit` 相同，但**不带 `draftId`**（本地传 `draft_id` 报 `DRAFT_NOT_ALLOWED`）；
  `collectionId` 传 `null` 时不覆盖原值（后端 selective 更新）。
- `allowCopy` / `declareOriginal` **未显式传时不写这两个键**（payload 与 `publishExt` 都不写）：后端对
  `allowCopy=null` 保留原值、`declareOriginal` 只有 `true` 才声明（`false` 会清回未声明），未传即不动原帖。
- 仅审核拒绝（`auditResult=3`）且 `rePublishable` 的帖子可重提；响应 `data` 仍是该帖 id。

### 5.4 长文页面图（官方版式参数）

来源：实研派桌面端 `src/utils/publish/longform*.ts`、`features/publish/longform/LongformPages.tsx(+css)`、
`coverTemplates/CoverTemplateView.tsx(+css)`。

- 逻辑画布 375×500（3:4）；正文可用区宽 375-24×2=327、高 500-28-46=426（上 28、页脚 46：下 14 + 高 22）。
- 配色默认 `white`（bg `#ffffff` / surface `#f6f7f8` / title `#111111` / body `#2b2b2b` /
  muted `#8a8f98` / accent `#2f6fd0` / border `#e8eaed`）；字体默认 `sans` 系统字体栈。
- 正文排版：字号 15px / 行高 1.75（26.25px）；h1 22 / h2 19 / h3 17 / h4~h6 15（行高 1.32，
  margin 0.72em / 0.36em）；p margin-bottom 0.7em；列表 padding-left 1.4em、li margin 0.18em；
  引用左边框 3px accent + padding-left 0.9em；代码块 12px/1.6、padding 10/12、圆角 6、白底 surface；
  表格 12px/1.5、单元格 padding 4/6、1px 边框；hr 上下 0.9em。
- 封面（`clear` 模板）：padding 44/30/28；强调色条 56×8（圆角 4、margin-bottom 22）；kicker
  `LONGFORM · 长文`（12px、字距 0.14em、muted）；标题 38px/1.22（最多 4 行）；摘要 15px/1.7
  （margin-top 18、最多 3 行）；页脚 flex 两端（作者 / 日期，12px muted，margin-top auto）。
- 正文页页脚：左侧「作者 · 标题」（max-width 70%、省略号），右侧 `页码/总页数`（11px muted）。
- 分页：第 1 页封面；正文最多 53 页（含封面共 54 = `images` 上限）；段落按行拆分可跨页；不可拆块
  （列表 / 引用 / 代码块 / 表格）整块放不下另起一页，单块超一页按比例缩小（下限 0.5）；标题为下一块
  预留 48px 同页。
- 导出：插件用逻辑 375×500 × scale 3 → **1125×1500 PNG**（官方为 pixelRatio 1080/375 的 1080×1440
  JPEG，同 3:4）；渲染走 KepCup 桌面端渲染桥（`~/.kepcup/runtime/poster-render-bridge.json`），
  临时 PNG 写系统临时目录并在提交后删除。

## 6. 我的发布（审核状态）

```http
GET /wechat/post/mine?pageNum=1&pageSize=10&postType=&publishSite=&auditResult=
Authorization: <JWT>
```

- App 端**唯一**返回审核状态的接口；`GET /wechat/post/detail/{id}` 不含任何审核字段。
- 只返回当前登录用户自己的帖子，按 `p.id DESC`（最新在前）排序；**没有 `id` 过滤参数**。

Query 参数（都可选）：

| 参数 | 值 | 说明 |
|---|---|---|
| `pageNum` | 正整数 | 页码，默认 1 |
| `pageSize` | 正整数 | 每页条数，默认 10；插件上限 50 |
| `postType` | 1 图文 / 2 视频 | 帖子类型筛选 |
| `publishSite` | 1 首页 / 2 市集 | 发布站点筛选 |
| `auditResult` | 1 待审核 / 2 审核通过 / 3 审核拒绝 | 审核状态筛选（展示口径：审核中 / 已发布 / 发布失败） |

响应 `data`：`{ total, list: [AppPostMineDto] }`。行字段（只列插件用到的）：

| 字段 | 类型 | 说明 |
|---|---|---|
| `id` | number | 帖子 id（与 `POST /post/submit` 返回的 `data` 一致） |
| `postType` / `publishSite` | number | 1 图文 / 2 视频；1 首页 / 2 市集 |
| `title` / `summary` | string | 标题 / 简介 |
| `coverImg` / `videoUrl` | string \| null | 封面图 / 视频地址 |
| `images` | string[] | 组图 / 页面图 URL 列表（旧单封面帖为 `[]`；封面以 `coverImg` 为准） |
| `categoryId` / `categoryName` | number / string? | 所属类别 id 与名称 |
| `topics` | `[{id,name}]` | 正文里解析出的话题（`#XXX`） |
| `original` / `originalFlag` | boolean / number | 是否已声明原创；`0` 未声明 / `1` 已声明有效 / `2` 已撤销 |
| `tagNames` | string | 标签名称快照，**逗号分隔**（历史数据；新投稿不再有标签） |
| `gmtCreated` / `publishTime` | string \| null | 提交时间 / 发布时间（`yyyy-MM-dd HH:mm:ss`，UTC+8；未过审时 `publishTime` 为空） |
| `auditResult` | number | 1 待审核 / 2 审核通过 / 3 审核拒绝（由敏感词审核 + 人工审核推导） |
| `statusText` | string | 审核中 / 已发布 / 发布失败 |
| `rePublishable` | boolean | 是否可编辑后重新提交（发布失败时为 true） |
| `rejectReason` | string \| null | 驳回原因（≤500 字；AI 拒稿写 AI 理由，敏感词拒绝兜底「命中敏感词」；**失败时也可能为空串**） |
| `sensitiveStatus` / `auditStatus` | number | 底层两列：敏感词 1/2/3、人工 1/2/3（插件不输出） |
| `readCount` / `likeCount` / `commentCount` / `collectCount` | number | 阅读 / 点赞 / 评论 / 收藏数 |

### 6.1 插件侧的状态推导（`list_my_submissions`）

- `status`：`statusText` 优先——含「已发布」或「通过」→ `published`、含「失败」或「拒绝」→ `failed`、
  含「审核」→ `reviewing`；`statusText` 为空或不命中时回退 `auditResult`（2→`published`、1→`reviewing`、
  3→`failed`）；都不命中为 `unknown`。
- 工具入参 `status`（`all|reviewing|published|failed`）映射为 `auditResult`：`reviewing`→1、`published`→2、
  `failed`→3、`all` 不传；`post_type`→`postType`（图文=1、视频=2）；`site`→`publishSite`（首页=1、市集=2）。
- 行输出字段：`id`、`title`、`summary`、`postType`、`site`、`status`、`statusText`、`auditResult`、
  `rejectReason`、`rePublishable`、`tagNames`、`coverImg`、`images`、`original`、`originalFlag`、
  `categoryId`、`categoryName`、`topics`、`videoUrl`、`gmtCreated`、`publishTime`、`readCount`、
  `likeCount`、`commentCount`、`collectCount`；其中 `postType` 输出「图文 / 视频」、`site` 输出
  「首页 / 市集」、`tagNames` 拆成数组、空 `rejectReason` 归一为 `null`。
- 列表输出里每行的 `images` 折叠为 `imageCount`（最多 54 条长 URL 会顶到工具输出 30,000 字符上限）；
  传 `post_id` 命中时 `submission` 为完整行（含 `images`）。
- `post_id` 匹配：接口没有 id 过滤，插件先查请求的分页，再按每页 50 条逐页翻查（最多 20 页 = 最近
  1000 条）直到命中或翻完；传 `post_id` 时 `page` / `page_size` 只影响首屏范围（非法值忽略并回退默认值）。
  筛选条件（status / post_type / site）同样作用于 `post_id` 检索。返回值额外带 `submission`（命中行或
  `null`）与 `search: { pages, scanned, truncated }`：`pages` 为实际翻查页数（含首页），`scanned` 为实际
  逐条比对的条数（传入非默认分页时首页与重查页可能重叠计数）；超过 1000 条仍未命中时 `truncated: true`。
- `failed` / `auditResult=3` 不是终态：AI 拒稿后后台人工仍可能复核改判为通过（改判后 `rejectReason` 清空
  并发布），调用方应允许稍后重新查询。

### 6.2 已知边界

- App 端没有「审核意见 / 审核人 / 审核时间 / AI 审核明细（issues）」；这些只在管理后台 `PostDto` 里。
- 平台没有审核结果的推送或通知；人工审核没有固定时长，插件只能按需查询或轮询。

## 7. 插件本地的凭据文件

- 目录：`{KEPCUP_HOME:-~/.kepcup}/plugin-data/io.kepcup/shiyanpai-post/`（目录 0700）。
- 文件：`session-<sha256(手机号) 前 24 位>.json`（0600，原子写入）：
  `{ version, token, savedAt, account }`。**不保存手机号**；手机号来自条目表单。
- `SHIYANPAI_STATE_DIR` 可覆盖目录（测试 / 联调）；`SHIYANPAI_API_BASE` 可覆盖接口地址。
- 宿主卸载插件时会清理该插件数据目录（`plugin-data/{ns}/{name}`）。

## 8. 已知限制与注意事项

- **内部接口**：无公开文档、无版本承诺；平台升级可能改路径 / 字段 / 校验规则。
- **凭据是账号身份**：只保存在本机插件数据目录（0600），不要写日志、不要发到对话、不要入库明文。
- **发布者不可指定**：没有「替别人发帖」的能力；需要换账号就换条目里的手机号并重新登录。
- **封面**：image 默认 `images[0]`（`cover` 非空优先）；video 可省略（ffmpeg 截帧）；longform 用模板封面页（传 `cover` 则自定义封面页）；market 三级回退（`cover` → `images[0]` → 截帧）。
- **长文自定义封面的远程下载**（仅长文 `cover` 为 http(s) 时）：校验协议 http(s)、拒绝回环 / 私网 / 链路本地 / CGNAT / 未指定地址（IPv4 与 IPv6，含 IPv4-mapped IPv6 `::ffff:a.b.c.d` 的 hex 写法、NAT64）、DNS 解析出的任一地址命中即拒、不跟随重定向；先看 `content-length` 再流式读取，超 20MB 立即中止。校验与 `fetch` 是两次 DNS 解析（未固定连接地址），残余 DNS rebinding 风险已记录在 README。
- **组图正文 ≤1000 字**：按官方图文多图口径，更长请走写长文。
- **写长文只能发首页**，正文不支持插图，超过 54 页本地报错。
- **写长文依赖桌面端渲染桥**：桌面端未运行时报 `RENDER_UNAVAILABLE`，可改用 `images` 发组图帖；整次投稿 300 秒总预算（渲染逐页串行、上传并发 3），超预算报 `TIMEOUT`（带已完成页数）。
- **视频只支持 MP4**：平台无转码接口；非 MP4 / MOV 本地直接报 `VIDEO_TYPE` 并给 ffmpeg 指引。大小上限读 `app_video_max_size_mb`（默认 200MB，1–200），与 §4 OSS policy 20MB 的冲突待实测。
- **/post/mine 不返回 `publishExt`**：只能按 `postType` + `publishSite` 区分图文 / 视频与首页 / 市集，无法区分图文组图、写长文与市集。
- **审核异步**：提交成功只代表进入审核队列；用 `list_my_submissions`（`GET /wechat/post/mine`）查询结果。
- **视频实测范围**：视频宽高解析与 ffmpeg 截帧只在本地单测 / mock 验证，真实接口未联调。