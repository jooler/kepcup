# 实研派投稿

让 Bot 以**当前登录用户的身份**把帖子投稿到实研派（`app.shiypai.com`）。0.3.0 起对齐实研派新的
内容形态，图文帖分两种：

- **组图帖**（传了 `images`）：最多 54 张有序图片（首张即封面），正文是 ≤1000 字的纯文本描述；
- **写长文**（只给文字、不传 `images`）：插件把正文按实研派官方长文版式排版成页面图（封面 + 正文页，
  共 ≤54 页）并上传，帖子里仍然保存**原文纯文本**（详情页展示摘要；`allow_copy` 默认 true，
  读者可通过「复制原文」复制全文）；
- 另有**视频帖**、首页 / 市集、类别（`category_id`，平台可配置为必填）、原创声明与市集需求。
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

条目绑定到 Bot 后，Bot 会看到四个工具：

| 工具 | 作用 |
|---|---|
| `get_submission_context` | 读取登录状态、账号信息、投稿配置（`categoryRequired`）、站点类别与完整投稿参数说明。**投稿前先调用** |
| `list_categories` | 拉取首页 / 市集可用类别（`category_id` 只能从这里返回的类别里选）与是否必填 |
| `list_my_submissions` | 查询当前账号的投稿列表与审核状态（只读）：按状态 / 类型 / 站点筛选、分页；传 `post_id` 时返回含 `images` 的完整行 |
| `submit_post` | 投稿（需要审批） |

典型流程：

1. Bot 调 `get_submission_context`：看到当前账号（未登录则提示你到管理界面登录）、平台配置与类别；
2. Bot 按对话内容决定形态并填参数：
   - 有图：`images`（有序，≤54）＋ `content_markdown`（纯文本描述，≤1000 字）；
   - 只有文字：`content_markdown` / `content_html`（不传 `images` → 写长文）；
   - 视频：`post_type=视频` ＋ `video_url` / `video_width` / `video_height` / `cover`；
   - 若平台要求必填类别（`contentConfig.categoryRequired=true`），必须带 `category_id`；
3. 用户批准后：插件上传图片 / 视频（组图并发 3、保序），或把长文排版成页面图（逐页串行渲染、并发 3 上传，整次投稿 300 秒总预算），然后提交，
   返回 `postId`、形态（`mode`）、`imageCount`、`coverUrl`、类别、`allowCopy` / `declareOriginal`；
4. 帖子进入平台「敏感词 + 人工审核」，通过后才在 App 展示；用 `list_my_submissions`（通常传 `post_id`）
   查询：`status` 为 `reviewing` / `published` / `failed`，失败时 `rejectReason` 给出驳回原因、
   `rePublishable` 表示可编辑后重新提交；列表行还有 `imageCount`、`original` / `originalFlag`、
   `categoryId` / `categoryName`、`topics`、`commentCount`、`collectCount` 等字段。

### 投稿参数（与 App 发布接口一致）

| 参数 | 说明 |
|---|---|
| `post_type` | `图文`（默认）/ `视频` |
| `publish_site` | `首页`（默认）/ `市集`；写长文只能发首页 |
| `title` | 必填，≤255 字 |
| `summary` | 摘要 / 简介，≤500 字；长文留空时自动取正文前 120 字 |
| `content_markdown` | 组图帖：纯文本描述（≤1000 字，可含 `#话题`）；写长文：Markdown 排版源（不支持图片） |
| `content_html` | 进阶（仅写长文）：已排版 HTML，作为排版源（不支持 `<img>`）；与 `content_markdown` 二选一，组图帖不接受 |
| `images` | 组图数组（有序，≤54）：http(s) URL、`data:` URI 或本机绝对路径；传了它就走组图帖 |
| `cover` | 封面：视频帖必填；组图可省略（默认 `images[0]`）；写长文时传了就用它渲染自定义封面页 |
| `category_id` | 类别 id（来自 `list_categories`）；平台要求必填时缺失会本地报错并列可用类别 |
| `allow_copy` | 默认 `true`；`false` 表示不允许复制全文 |
| `declare_original` | 默认 `false`；`true` 声明原创 |
| `video_url` / `video_width` / `video_height` | 视频帖必填；本机 MP4（≤20MB）或 http(s) 地址 |
| `demands` | 仅市集帖：需求卡片 `{ name?, description?, amount?, img?, sort? }`，最多 20 条 |
| `draft_id` | 从草稿发布时带上，发布成功后后端删除该草稿 |

### 三种形态的细节

**组图帖（`images` 非空）**

- 图片顺序即展示顺序，首张即封面（`coverImg` 非空时以 `cover` 为准）。每张 ≤20MB，按文件头识别
  真实类型（png / jpg / webp / gif / bmp / tiff）。
- 正文只支持纯文本：`content_markdown` 原样作为 `content` 提交（不做 Markdown→HTML），平台会解析
  `#话题`；组图帖不接受 `content_html`（本地报 `CONTENT_HTML_NOT_ALLOWED`，避免详情页组图与 HTML 正文重复展示）。
- 附带 `publishExt`：`{v:1, source:'desktop-gallery', activeIndex:0, categoryId, declareOriginal,
  content, summary?, allowCopy?, images}`（超 20000 字符按 images → content → summary 裁剪）。

**写长文（图文、无 `images`）**

- 版式与官方桌面端长文流程一致（`app/desktop/src/features/publish/longform/**`）：逻辑画布 375×500
  （3:4），颜色 / 字体用官方默认（白色配色、无衬线系统字体）。第 1 页为封面（官方 `clear` 模板：
  强调色条 + `LONGFORM · 长文` + 标题 + 摘要 + 作者 / 日期），正文页带页脚「作者 · 标题」与 `页码/总页数`。
- 正文排版：标题 / 段落 / 列表 / 引用 / 代码块 / 表格 / 分割线；渲染桥只出图不给 DOM 测量，
  折行宽度按字符宽度经验值估算（带安全系数）后自行分页，页面只会略松不会溢出；单个块超过
  一页容量会按比例缩小（下限 0.5），仍放不下就本地报错请拆分或精简。正文**不支持插图**（请用
  `images` 发组图帖）。
- 页面图 375×500 逻辑像素 × 3 = 1125×1500 PNG；临时文件写在系统临时目录并在提交后删除。
- 提交的 `content` 是**原文纯文本**（不是 HTML，避免被详情页判成旧 HTML 帖导致正文与图片重复）；
  `images` 为渲染并上传的页面图（封面 + 正文页 ≤54）；`publishExt` 为
  `{v:1, source:'desktop-longform', categoryId, declareOriginal, allowCopy, summary, longform:{
  templateId:'clear', paletteId:'white', fontId:'sans', titleColor:'', coverMode:'template'|'custom',
  rawText, customCover?}}`（超 20000 字符时按官方顺序裁剪：先丢 rawText → 再丢 summary → 退化最小对象）。
- 超过 54 页会本地报错（`LONG_FORM_TOO_LONG`），请精简或拆分；整次投稿共用 300 秒预算（渲染逐页串行、上传并发 3），
  超预算在本地报 `TIMEOUT` 并带上已完成页数。
- 自定义封面：`cover` 传图时上传存档（`coverMode:'custom'`，`customCover.url`），并用原图渲染 3:4
  封面页作为第一张页面图。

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
  一次 http(s) 封面图（≤20MB）内联给渲染桥出封面页；下载前解析域名，拒绝回环 / 私网 / 链路本地地址且不跟随重定向。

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
  的工具面只有四个内容工具。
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
- 视频只支持 MP4（受 OSS 直传签名 policy 限制 20MB），不支持自动截帧，必须显式提供封面。
- 不支持编辑 / 删除已发布帖子；请到 App 或后台操作。
- 平台接口没有在线文档，若平台改字段或接口路径，需要更新 `src/api.mjs` 后重新构建。