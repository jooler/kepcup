# 实研派投稿

让 Bot 以**当前登录用户的身份**把帖子投稿到实研派（`app.shiypai.com`）。0.4.0 起支持实研派
的四种投稿类型，统一用 `content_kind` 显式指定（也兼容 0.3.0 的 `post_type` + `publish_site`）：

| 类型 | `content_kind` | 对应 App 流程 | 要点 |
|---|---|---|---|
| 图文组图 | `image` | 图文（多图） | `images` 1–54 张（首张默认封面）+ 纯文本描述 ≤1000 字 |
| 视频 | `video` | 视频 | 本机 MP4 或 http(s) 地址 + 宽高 + 封面；正文描述 ≤1000 字 |
| 写长文 | `longform` | 写长文 | 只有文字，插件按官方版式排版成页面图（≤54 页）上传，原文纯文本随帖保存 |
| 市集 | `market` | 市集 | 纯图或带视频；`summary` ≤100 + 详细说明 ≤1000 必填；需求金额 `demand_amount` |

三种站点 / 类型映射（全部走 `POST /wechat/post/submit`，不是四个接口）：

| 类型 | `postType` | `publishSite` | `publishExt.source` |
|---|---|---|---|
| 图文组图 | 1 | 1 | `desktop-gallery` |
| 视频 | 2 | 1 | `desktop-video` |
| 写长文 | 1 | 1 | `desktop-longform` |
| 市集（纯图 / 带视频） | 1 / 2 | 2 | `desktop-market` |

另有类别（`category_id`，按站点区分，平台可配置必填）、合集（`collection_id`，image / video / longform，
市集不支持）、原创声明、`allow_copy`、全类型最多 1 条 `demands`、被拒帖重提（`resubmit_post`）。
标签已废弃（平台不再接收 `tagIds`）。

投稿后还能查询审核状态、驳回原因，以及新字段（组图张数、原创声明、类别、话题、评论 / 收藏数）。

条目里只需要两样东西：**备注**与**登录手机号**。没有需要手填的 API token：第一次使用时 Bot 发短信
验证码，你把收到的验证码告诉它，插件用验证码换到成员凭据并**自己保存**在本机
（`~/.kepcup/plugin-data/io.kepcup/shiyanpai-post/`，文件权限 0600）。

> 使用的是实研派 App 的公开接口（`/wechat/*`，实测记录见 [API.md](./API.md)），不是管理后台接口。
> 平台改版时行为可能变化；所有请求集中在 `src/api.mjs`，便于跟随调整。

## 安装与配置

1. 在扩展中心安装本插件（推荐安装 `pack` 产出的 `.kepcup` 文件；开发目录含 `src/`
   与测试，直接按文件夹安装会把它们一起带进安装目录）。
2. 打开「扩展中心 → 已安装 → 实研派投稿 → 管理」，添加一个投稿条目：
   - **备注名**：插件列表 / Bot 插件卡片里显示的名字；
   - **备注**：会传给 Bot（工具描述里能看到），多条目时建议填写；
   - **登录手机号**：实研派账号的 11 位手机号。
   一个手机号一个条目；需要换账号时改手机号后重新登录即可。
3. 到 Bot 详情展开「插件」卡片，勾选该条目；Bot 才能使用这个条目投稿。

### 写长文需要桌面端渲染桥

写长文的页面图由 **KepCup 桌面端的应用内置渲染桥**渲染（与「海报生成」插件同一套机制：
桌面端把渲染桥地址与令牌写在 `~/.kepcup/runtime/poster-render-bridge.json`，插件起一个本机
临时静态页并调用桥出 PNG）。因此写长文时 KepCup 桌面端需要在运行；渲染桥不可用时会返回
`RENDER_UNAVAILABLE` 并提示改用 `images` 直接发组图帖。组图 / 视频投稿不需要渲染桥。

## 从 0.1.x / 0.2.x 升级

- 0.2.0 起条目里不再有 API token 字段；0.3.0 不再有标签参数（`tags` 入参、`list_tags` 工具已删除），
  新增 `images`、`category_id`、`allow_copy`、`declare_original` 与 `list_categories` 工具。
- 0.4.0 新增四种投稿类型（`content_kind`：image / video / longform / market）、`resubmit_post` 工具、
  `collection_id`、`demand_amount`；需求上限改为全类型最多 1 条；视频支持本机 MP4 自动解析宽高与
  可选 ffmpeg 截帧封面，大小上限读后台配置（默认 200MB）。
- 升级后请在档案里确认登录仍有效（必要时到管理界面重新登录）；已有条目的备注与手机号不变。

## 登录

条目里没有 token 输入框——凭据是**换出来的**，不是手填的，而且**只在插件管理界面完成**：
在条目的「登录手机号」下方点「发送验证码」→ 输入手机收到的验证码 → 点「登录」；出现绿色提示
「登录成功，请点击下方保存按钮，完成账号添加」后点保存即可。任一字段改动都会重置登录状态，
需要重新登录。

发码 / 登录这两个工具只在宿主拉起**登录临时进程**时可见（宿主注入 `KEPCUP_INSTANCE_LOGIN=1`），
Bot 的工具面里没有登录工具——未登录时 Bot 只会提示你到管理界面登录。

之后所有请求都以该用户身份发出：**发布者 = 当前登录用户**，payload 里没有 `userId`，
插件不能替其他账号发帖。凭据只保存在本机插件数据目录（`0600`，按手机号哈希分文件），
应用重启后仍然有效。凭据过期或被服务端判定失效时，到管理界面重新登录即可。

## Bot 怎么用

条目绑定到 Bot 后，Bot 会看到五个工具：

| 工具 | 作用 |
|---|---|
| `get_submission_context` | 读取登录状态、账号信息、投稿配置（`categoryRequired`）、站点类别与完整投稿参数说明。**投稿前先调用** |
| `list_categories` | 拉取首页 / 市集可用类别（`category_id` 只能从这里返回的类别里选）与是否必填 |
| `list_my_submissions` | 查询当前账号的投稿列表与审核状态（只读）：按状态 / 类型 / 站点筛选、分页；传 `post_id` 时返回含 `images` 的完整行 |
| `submit_post` | 投稿（需要审批）：四种类型用 `content_kind` 指定 |
| `resubmit_post` | 审核拒绝帖重提（需要审批）：`POST /post/resubmit/{id}`，参数同 `submit_post` 但多 `post_id`、不接受 `draft_id` |

典型流程：

1. Bot 调 `get_submission_context`：看到当前账号（未登录则提示你到管理界面登录）、平台配置与类别；
2. Bot 按对话内容决定类型并填参数（`content_kind`）：
   - `image`：`images`（有序，≤54）＋ `content_markdown`（纯文本描述，≤1000 字）；
   - `video`：`video_url`（本机 MP4 或 http(s)）＋ `cover`；宽高可省略（本机 MP4 自动解析）；
   - `longform`：`content_markdown` / `content_html`（不传 `images`）；
   - `market`：`title` + `summary`（≤100）+ `content_markdown`（必填 ≤1000）+ 纯图 `images` 或 `video_url`；
   - 若平台要求必填类别（`contentConfig.categoryRequired=true`），必须带 `category_id`；
3. 用户批准后：插件上传图片 / 视频（组图并发 3、保序），或把长文排版成页面图（逐页串行渲染、并发 3 上传，整次投稿 300 秒总预算），然后提交，
   返回 `postId`、形态（`mode`）、`imageCount`、`coverUrl`、类别、`allowCopy` / `declareOriginal`；
4. 帖子进入平台「敏感词 + 人工审核」，通过后才在 App 展示；用 `list_my_submissions`（通常传 `post_id`）
   查询：`status` 为 `reviewing` / `published` / `failed`，失败时 `rejectReason` 给出驳回原因、
   `rePublishable` 表示可编辑后重新提交；列表行还有 `imageCount`、`original` / `originalFlag`、
   `categoryId` / `categoryName`、`topics`、`commentCount`、`collectCount` 等字段。

### 投稿参数（`submit_post` / `resubmit_post` 共用，`resubmit_post` 多 `post_id`、不接受 `draft_id`）

| 参数 | 说明 |
|---|---|
| `content_kind` | `image` / `video` / `longform` / `market`（推荐显式指定）；不传时按旧参数推断：`publish_site=市集` → market；`post_type=视频` → video；图文带 `images` → image；图文只有文字 → longform |
| `post_type` / `publish_site` | 旧参数（兼容）：`图文`（默认）/ `视频`；`首页`（默认）/ `市集`。与 `content_kind` 冲突时本地报 `CONTENT_KIND_CONFLICT` |
| `title` | 必填，≤255 字 |
| `summary` | 摘要 / 简介：首页帖 ≤500 字，**市集帖「简要说明」≤100 字**；长文留空时自动取正文前 120 字 |
| `content_markdown` | 按类型：image 纯文本描述（≤1000）；video 正文描述（≤1000，可空）；longform Markdown 排版源；market 详细说明（必填 ≤1000）。与 `content_html` 二选一 |
| `content_html` | 进阶（仅 longform）：已排版 HTML 作为排版源（不支持 `<img>`） |
| `images` | image 必填 1–54 张；market 纯图必填 ≥1 张、带视频可选截帧；video / longform 不要传。每项 http(s) URL、`data:` URI 或本机绝对路径（≤20MB） |
| `cover` | 封面：image 可省略（默认 `images[0]`）；video 可省略（本机装了 ffmpeg 时自动截帧，否则报 `MISSING_COVER`）；longform 传了渲染自定义封面页；market 可省略（默认首张截帧 / 首张图） |
| `video_url` | video 必填；market 带视频时必填。http(s) MP4 地址或本机 MP4 绝对路径（仅 MP4；大小上限读后台配置 `app_video_max_size_mb`，默认 200MB） |
| `video_width` / `video_height` | 正整数像素。本机 MP4 自动解析（`tkhd` 16.16 定点）；远程 URL 必须显式传；传了以传入为准 |
| `category_id` | 类别 id（来自 `list_categories`，按站点区分：首页供 image / video / longform，市集供 market） |
| `allow_copy` | 默认 `true`；`false` 表示不允许复制全文。**重提（`resubmit_post`）时不传则保留原帖原值**（payload 不出现该键） |
| `declare_original` | 默认 `false`；`true` 声明原创。**重提（`resubmit_post`）时不传则保留原帖原值**（payload 不出现该键） |
| `demands` | 全类型可选，**最多 1 条**（平台限制：只能添加一条需求）`{ name?, description?, amount?(0–999999 整数), img?, sort? }`；description 无长度限制 |
| `demand_amount` | 仅市集：显式需求金额（0–999999 整数），插件自动生成一条需求（名称 / 说明取 `summary`，图片取封面，`sort=0`）；与 `demands` 二选一 |
| `collection_id` | image / video / longform 可选，同时写入 `payload.collectionId` 与 `publishExt.collectionId`；市集不支持（`COLLECTION_NOT_ALLOWED`） |
| `draft_id` | 仅 `submit_post`：从草稿发布时带上，发布成功后后端删除该草稿 |
| `post_id` | 仅 `resubmit_post`：要重提的帖子 id（审核拒绝帖） |

### 四种形态的细节

**图文组图（`content_kind=image`）**

- 图片顺序即展示顺序，首张即封面（`coverImg` 非空时以 `cover` 为准）。每张 ≤20MB，按文件头识别
  真实类型（png / jpg / webp / gif / bmp / tiff）。
- 正文只支持纯文本：`content_markdown` 原样作为 `content` 提交（不做 Markdown→HTML），平台会解析
  `#话题`；组图帖不接受 `content_html`（本地报 `CONTENT_HTML_NOT_ALLOWED`）。
- `publishExt`：`{v:1, source:'desktop-gallery', activeIndex:0, categoryId, declareOriginal,
  content, summary?, allowCopy?, collectionId?, collectionName?, images}`（超 20000 字符按
  images → content → summary 裁剪）。

**视频（`content_kind=video`）**

- 本机文件在**取 OSS 签名前**先做文件头校验：offset 4..8 必须是 `ftyp` 且 major brand 不是
  QuickTime `qt  `（MOV）；是则直接报 `VIDEO_TYPE`，给出转码命令与各平台 ffmpeg 安装指引，
  不产生任何网络请求。
- 纯 JS 解析 MP4（无第三方依赖）：`tkhd` 宽高（16.16 定点数）与 `stsd` 视频编码 fourcc；
  调用方不传 `video_width` / `video_height` 时用解析值，传了以传入为准（不校验一致）。
- 上传大小上限读 `GET /wechat/mall/config/queryByKey?key=app_video_max_size_mb`（归一 1–200，
  取不到回退默认 **200MB**；读取成功缓存 10 分钟（失败不缓存，下次重试）；后台以后台配置为准）。
- 正文描述 `content_markdown` ≤1000 字纯文本（0.4.0 起放开；0.3.0 为禁止）。
- `publishExt`：`{v:1, source:'desktop-video', categoryId, content, summary?, allowCopy=false?,
  declareOriginal=true?, cover?:{url}, videoWidth, videoHeight, collectionId?, collectionName?}`。
- 封面：显式 `cover` 优先；未传时若本机是 MP4 且**本机装了 ffmpeg**，调用
  `ffmpeg -ss 0 -i <file> -frames:v 1 -vf scale='min(1280,iw)':-2 -f image2 <tmp>.png`（10 秒超时）
  截帧并上传作封面（`coverSource: 'video-frame'`）；ffmpeg 不在或失败则报 `MISSING_COVER` 并给出
  安装指引（**提示用户装，插件不自动安装、不自动转码**）。

**写长文（`content_kind=longform`）**

- 版式与官方桌面端长文流程一致（`app/desktop/src/features/publish/longform/**`）：逻辑画布 375×500
  （3:4），颜色 / 字体用官方默认（白色配色、无衬线系统字体）。第 1 页为封面（官方 `clear` 模板：
  强调色条 + `LONGFORM · 长文` + 标题 + 摘要 + 作者 / 日期），正文页带页脚「作者 · 标题」与 `页码/总页数`。
- 正文排版：标题 / 段落 / 列表 / 引用 / 代码块 / 表格 / 分割线；渲染桥只出图不给 DOM 测量，
  折行宽度按字符宽度经验值估算（带安全系数）后自行分页，页面只会略松不会溢出；单个块超过
  一页容量会按比例缩小（下限 0.5），仍放不下就本地报错请拆分或精简。正文**不支持插图**（请用
  `images` 发组图帖）。
- 页面图 375×500 逻辑像素 × 3 = 1125×1500 PNG；临时文件写在系统临时目录并在提交后删除。
- 提交的 `content` 是**原文纯文本**；`images` 为渲染并上传的页面图（封面 + 正文页 ≤54）；`publishExt` 为
  `{v:1, source:'desktop-longform', categoryId, declareOriginal, allowCopy, summary, collectionId?, longform:{
  templateId:'clear', paletteId:'white', fontId:'sans', titleColor:'', coverMode:'template'|'custom',
  rawText, customCover?}}`（超 20000 字符时按官方顺序裁剪）。
- 超过 54 页会本地报错（`LONG_FORM_TOO_LONG`）；整次投稿共用 300 秒预算（渲染逐页串行、上传并发 3），
  超预算在本地报 `TIMEOUT` 并带上已完成页数。
- 自定义封面：`cover` 传图时上传存档（`coverMode:'custom'`，`customCover.url`），并用原图渲染 3:4
  封面页作为第一张页面图。

**市集（`content_kind=market`）**

- `publishSite=2`、`source='desktop-market'`，**不带 `collectionId`**。
- 纯图：`postType=1`，`images` ≥1 张；带视频：`postType=2`，`video_url` 必填，`images` 是可选截帧
  （≤54），`video_width` / `video_height` 可选。
- `summary` 是「简要说明」≤100 字；`content_markdown` 是「详细说明」**必填** ≤1000 字；不接受 `content_html`。
- 封面三级回退：显式 `cover` → `images[0]` → （带视频时）用 ffmpeg 截帧并追加进 `images`。
  没装 ffmpeg 又不传封面时**不阻塞投稿**，只在返回的 `warnings` 里提示。
- 需求：`demand_amount`（显式金额）时自动生成一条需求：`{ name: summary, description: summary,
  amount, img: coverUrl, sort: 0 }`；或 `demands` 传完整需求（最多 1 条）。
- `publishExt`：`{v:1, source:'desktop-market', activeIndex:0, categoryId, declareOriginal, content,
  summary?, allowCopy=false?, images?, demandAmount?, videoUrl?, videoWidth?, videoHeight?, coverUrl?}`。

### 审核拒绝帖重提（`resubmit_post`）

- `POST /wechat/post/resubmit/{id}`，请求体与 `submit_post` 相同但**不带 `draftId`**；
  `collectionId` 不传时为 `null`（后端选择性更新，不覆盖原值）。
- **`allow_copy` / `declare_original` 重提时不传则保留原帖原值**：payload 与 `publishExt` 都不写这两个键
  （后端对 `allowCopy=null` 保留原值；`declareOriginal` 只有显式 `true` 才声明），要不要改由调用方显式传；
  显式传 `declare_original=false` 仍会按后端规则把原帖清回未声明。返回结果里未传的字段为 `null`
  （并出现在 `preserved` 数组里）。
- 写操作（风险档同为 destructive）；仅审核拒绝（`auditResult=3`）且 `rePublishable` 的帖子可重提。

## 安全边界

- **凭据不手填、不进对话**：条目表单里没有 token 字段；短信验证码换到的成员凭据由插件写入
  本机插件数据目录（`0600`），工具参数、工具输出、审批卡与日志都不含凭据。
- **发布者是唯一确定的**：请求里没有 `userId`，只能用当前登录账号发帖。
- **发布需要审批**：`submit_post` 命中写动词，风险档为 destructive；无人值守下不会静默发布。
  `list_categories` / `list_my_submissions` / `get_submission_context` 是只读工具
  （`readOnlyHint: true`），不修改账号数据，也不返回凭据。
- **内容清洗**：写长文的排版源（`content_html` 或 Markdown 转换结果）经 `sanitize-html` 白名单清洗；
  平台侧仍会做自己的审核。
- **不需要 CORS 例外**：所有 HTTP 请求都在本地 MCP 子进程里用 Node `fetch` 发出，渲染层不直连
  `app.shiypai.com`。
- **远程图片不代下载**：`images` / 封面里的 `http(s)` 图片原样交给平台，避免模型把本机内网地址
  当图片 URL 触发 SSRF；只有本机绝对路径与 `data:` URI 会被读取并上传。写长文的自定义封面会下载
  一次 http(s) 封面图（≤20MB）内联给渲染桥出封面页；下载前校验地址与 DNS：拒绝回环 / 私网 / 链路本地 /
  CGNAT / 未指定地址（IPv4 与 IPv6，含 `::ffff:127.0.0.1` 这类 IPv4-mapped IPv6 的 hex 写法与 NAT64），
  域名解析出的任一地址命中即拒；不跟随重定向；先看 `content-length` 再流式读取，超 20MB 立即中止。
  已知剩余风险：校验用 `dns.lookup`、随后 `fetch` 会再解析一次（两次独立解析的 DNS rebinding 未固定连接地址）。

## 构建与发布

```sh
cd plugins/shiyanpai-post
node build.mjs                     # 安装构建期 marked + sanitize-html + esbuild 打包 + 生成 mcp/shiyanpai-post.mcpb
                                   # 构建缓存在系统临时目录，插件目录保持干净
cd ../..
node packages/app-validator/dist/cli.js validate plugins/shiyanpai-post
node packages/app-validator/dist/cli.js pack plugins/shiyanpai-post --out /tmp/shiyanpai-post.kepcup
```

- `src/`、`build.mjs`、`test/`、`mcp/manifest.json` 不进入 `.kepcup`；包里只需要 `.mcpb`。
- 只跑测试 / 校验时可用 `node build.mjs --no-zip`（跳过 MCPB 打包，测试脚本会自动调用）；
  `node build.mjs --out <path>` 把 MCPB 写到指定路径（不碰入库产物）。MCPB 由 build.mjs 纯 Node 写
  ZIP 生成，不依赖系统 `zip`，并对内嵌的临时目录 / 源码路径做归一化，不同机器、不同仓库路径、不同
  TMPDIR 下重建出的字节一致。
- **兼容旧宿主**：管理界面的登录区声明在包内 `mcp/manifest.json` 的 `kepcup.instanceLogin`
  块里（不是 `plugin.json`）。旧宿主没有管理界面登录，此时插件仍把发码 / 登录工具暴露给 Bot
  （`KEPCUP_INSTANCE_LOGIN_UI` 标记不存在），对话里可以登录。新宿主在普通实例进程注入该标记 → Bot
  的工具面只有五个内容工具。
- `build.mjs` 会校验 `plugin.json` 的 `instanceFields` 与 `mcp/manifest.json` 的 `user_config`
  同键、同类型、同 `sensitive` / `required`，以及 env 注入与代码读取三向一致；改字段时一起改。
- 升版本时同步改 `plugin.json`、`mcp/manifest.json`、`package.json` 与 `src/main.mjs` 的
  `SERVER_VERSION`；`build.mjs` 会检查四者一致。

## 已知限制

- **写长文依赖桌面端渲染桥**：桌面端未运行时只能发组图 / 视频；渲染桥出图在本机进行，渲染逐页串行
  （桌面端渲染桥的并发渲染能力未经实测）、上传并发 3；整次投稿有 300 秒总预算（宿主本机 MCPB 调用上限
  330 秒），超预算在本地报 `TIMEOUT` 并给出已完成页数，不会生成帖子。
- **长文分页是估算排版**：没有 DOM 实测，行宽按字符宽度经验值估算（偏保守），页面底部可能留白；
  遇到单块（代码块 / 表格 / 列表）超过一页容量会缩放或报错。不用于替代官方客户端的精确排版。
- **组图正文上限 1000 字**（官方图文多图口径）：更长请走写长文。
- **写长文只能发首页**（官方长文流程 `publishSite=1`）。
- **类别按站点校验**：`category_id` 必须属于所选站点；平台开启类别必填后不带会在本地报错。
- **审核状态通常为三档**：`list_my_submissions` 依据 `GET /wechat/post/mine`，返回「审核中 / 已发布 /
  发布失败」和驳回原因（可能为空）；出现未识别文案时为 `unknown`。`failed` / `auditResult=3` 不是终态：
  AI 拒稿后人工仍可能改判通过，可稍后重查。平台没有审核推送。
- **不支持按 `post_id` 直接查询**：接口没有 id 过滤参数；传 `post_id` 时跨页匹配（每页 50 条，最多
  20 页 = 最近 1000 条），超出返回 `submission: null` 且 `search.truncated: true`。
- **视频只支持 MP4**：平台没有转码接口（阿里云侧另有处理，插件不实现转码）；非 MP4 / MOV 本地直接报错
  并给出 ffmpeg 转码命令与安装指引。大小上限以后台 `app_video_max_size_mb` 为准（默认 200MB，1–200）。
  0.3.0 记录的「OSS policy 实测 20MB」与后台配置冲突尚未实测确认（见 API.md §4）；离线按后台配置
  校验，若上传被 OSS 拒绝请核对 policy。
- **ffmpeg 截帧是可选增强**：本机装了 ffmpeg 时视频未传封面会自动截帧（10 秒超时，失败降级；
  子进程异步 `spawn`，超时或调用方取消时立即终止）；缺 ffmpeg 时视频帖报 `MISSING_COVER` 并给出各平台
  安装指引（不会自动安装），市集带视频帖只给 `warnings` 不阻塞投稿。转码参考命令里的路径按 POSIX 单引号
  引用（粘贴到终端不会被文件名里的 `$()` / 反引号 / 引号展开）；输入已是 `.mp4` 时输出名为 `<base>.converted.mp4`。
- **大视频内存占用**：本机 MP4 整文件读入内存解析（`moov` 可能在文件尾部），上传时 `FormData` 的 Blob
  再持有一份，峰值内存约为文件大小的 2 倍（上限 200MB 时约 400MB）。
- **市集不支持合集**（`collection_id` 会本地报 `COLLECTION_NOT_ALLOWED`）；`demand_amount` 仅市集可用。
- **`/post/mine` 不返回 `publishExt`**：列表 / 详情行按 `postType` + `publishSite` 只能区分图文 / 视频与
  首页 / 市集，无法区分图文组图、写长文与市集；区分类型需看投稿时的返回结果。
- 不支持编辑 / 删除已发布帖子；请到 App 或后台操作。
- 平台接口没有在线文档，若平台改字段或接口路径，需要更新 `src/api.mjs` 后重新构建。