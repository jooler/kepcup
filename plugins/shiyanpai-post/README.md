# 实研派投稿

让 Bot 以**当前登录用户的身份**把帖子投稿到实研派（`app.shiypai.com`）：图文 / 视频、首页 / 市集、
标题、简介、封面、Markdown 正文、平台标签与市集需求；投稿后还能查询审核状态与驳回原因。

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

## 从 0.1.x 升级

0.2.0 起条目里不再有 API token / 默认作者 / 默认站点等字段。升级插件后：

1. 打开「扩展中心 → 已安装 → 实研派投稿 → 管理」，编辑原条目；
2. 填写**登录手机号**并保存（旧条目没有这个值，保存会要求补上）；
3. 在该条目的管理界面重新登录（发送验证码 → 验证码 → 登录 → 保存）。

旧条目在改过之前仍会用旧包启动（宿主行为），改完即切到新接口；旧的 API token 凭据不再被读取。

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
| `get_submission_context` | 读取登录状态、账号信息、完整的投稿参数说明与两个站点的标签。**投稿前先调用** |
| `list_tags` | 拉取首页 / 市集当前可用的标签（投稿的 `tags` 只能从这里返回的条目里选） |
| `list_my_submissions` | 查询当前账号的投稿列表与审核状态（只读）：可按审核状态 / 类型 / 站点筛选、分页；传 `post_id` 时额外返回该帖（跨页匹配） |
| `submit_post` | 投稿（需要审批） |

典型流程：

1. Bot 调 `get_submission_context`：看到当前账号（未登录则提示你到插件管理界面登录）与全部参数说明；
2. 已登录后，Bot 按对话内容填写 `post_type`、`publish_site`、`title`、`summary`、正文、`cover`、`tags`；
   标签先 `list_tags` 拉取，只能从返回条目里选；
3. 用户批准后，插件把 Markdown 转成 HTML、清洗、把本机图片 / 视频上传到平台图床并提交，返回 `postId`；
4. 帖子进入平台「敏感词 + 人工审核」，通过后才在 App 展示；需要确认结果时，Bot 用
   `list_my_submissions`（通常传 `post_id`）查询：`status` 为 `reviewing`（审核中）/ `published`（已发布）/
   `failed`（发布失败），失败时 `rejectReason` 给出驳回原因、`rePublishable` 表示可编辑后重新提交；
5. 平台不推送审核结果，Bot 只能在需要时查询或按你的要求轮询。

### 投稿参数（与 App 发布接口一致）

| 参数 | 说明 |
|---|---|
| `post_type` | `图文`（默认）/ `视频` |
| `publish_site` | `首页`（默认，标签组 `tagType=2`）/ `市集`（`tagType=3`） |
| `title` | 必填，≤255 字 |
| `summary` | ≤100 字；视频帖的说明写这里 |
| `content_markdown` / `content_html` | 图文帖必填（二选一）；视频帖不要传 |
| `cover` | 必填；http(s) 图片 URL、`data:` URI 或本机绝对路径 |
| `tags` | 标签 id 或名称数组；必须是当前站点 `list_tags` 返回的条目 |
| `video_url` / `video_width` / `video_height` | 视频帖必填；本机 MP4（≤20MB）或 http(s) 地址 |
| `demands` | 仅市集帖：需求卡片 `{ name?, description?, amount?, img?, sort? }`，最多 20 条 |
| `draft_id` | 从草稿发布时带上，发布成功后后端删除该草稿 |

### 正文与图片

- 推荐 `content_markdown`（GFM）：支持标题、列表、表格、代码块、引用、链接、图片；
  插件用 `marked` 转 HTML，再用 `sanitize-html` 按白名单清洗标签、属性与链接协议
  （脚本 / iframe / `on*` / `javascript:` 都会被移除）。
- 进阶可用 `content_html` 直接传 HTML；与 `content_markdown` 二选一。
- 图片三种写法：
  - `![说明](https://…)`：公网图片原样保留；
  - `![说明](/Users/you/workspace/figure.png)`：本机绝对路径，插件读取后上传到实研派 OSS，
    再替换成平台 URL。支持 png / jpg / webp / gif / bmp / tiff，单张 ≤20MB；
  - `data:` URI 也可以，插件会解码后上传。
- 封面、视频与需求图片同样支持本机绝对路径；视频只接受 MP4（按文件头校验，不信扩展名）。

### 标签与站点

- 标签用**名称**或 **id**（优先用 id，名称里可能含空格 / 表情），数组或逗号分隔字符串均可；
  必须是当前站点已有的标签，未知标签会报错并提示先调用 `list_tags`。
- 站点：`首页`（`publishSite=1`，标签组 `tagType=2`）或 `市集`（`publishSite=2`，`tagType=3`）。
  切换站点会换标签组；只有市集帖能带 `demands`。

## 安全边界

- **凭据不手填、不进对话**：条目表单里没有 token 字段；短信验证码换到的成员凭据由插件写入
  本机插件数据目录（`0600`），工具参数、工具输出、审批卡与日志都不含凭据。
- **发布者是唯一确定的**：请求里没有 `userId`，只能用当前登录账号发帖。
- **发布需要审批**：`submit_post` 命中写动词，风险档为 destructive；无人值守下不会静默发布。
  `list_my_submissions` 是只读工具（`readOnlyHint: true`），不修改账号数据，也不返回凭据。
- **内容清洗**：Markdown 转出的 HTML 与 `content_html` 都经 `sanitize-html` 白名单清洗；
  平台侧仍会做自己的审核。
- **不需要 CORS 例外**：所有 HTTP 请求都在本地 MCP 子进程里用 Node `fetch` 发出，渲染层不直连
  `app.shiypai.com`。
- **远程图片不代下载**：正文 / 封面里的 `http(s)` 图片原样交给平台渲染，避免模型把本机内网地址
  当图片 URL 触发 SSRF；只有本机绝对路径与 `data:` URI 会被读取并上传。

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
- 只跑测试 / 校验时可用 `node build.mjs --no-zip`（跳过 MCPB 打包，测试脚本会自动调用）。MCPB 由 build.mjs 纯 Node 写 ZIP 生成，不依赖系统 `zip`，三端产物字节一致。
- **兼容旧宿主**：管理界面的登录区声明在包内 `mcp/manifest.json` 的 `kepcup.instanceLogin`
  块里（不是 `plugin.json`）。MCPB 清单是 looseObject，旧宿主会忽略它、照常安装；旧宿主没有
  管理界面登录，此时插件仍把发码 / 登录工具暴露给 Bot（`KEPCUP_INSTANCE_LOGIN_UI` 标记
  不存在），对话里可以登录。新宿主在普通实例进程注入该标记 → Bot 的工具面只有四个内容工具，
  登录统一走管理界面。`engines.kepcup` 不需要因此抬高。
- `build.mjs` 会校验 `plugin.json` 的 `instanceFields` 与 `mcp/manifest.json` 的 `user_config`
  同键、同类型、同 `sensitive` / `required`，以及 env 注入与代码读取三向一致；改字段时一起改。
- 升版本时同步改 `plugin.json`、`mcp/manifest.json`、`package.json` 与 `src/main.mjs` 的
  `SERVER_VERSION`；`build.mjs` 会检查前三者与实际版本一致。

## 已知限制

- **审核状态通常为三档**：`list_my_submissions` 依据 App 端 `GET /wechat/post/mine`，返回「审核中 /
  已发布 / 发布失败」和驳回原因（`rejectReason`，失败时偶尔为空）；出现未识别文案时为 `unknown`。
  `failed` / `auditResult=3` **不是终态**：AI 拒稿后后台人工仍可能复核改判为通过（改判后 `rejectReason`
  清空并发布），可稍后重新查询。App 端没有人工审核明细、审核人、审核时间与 AI 审核摘要；平台也没有
  审核结果推送或通知，需要时请让 Bot 主动查询（人工审核没有固定时长）。
- **不支持按 `post_id` 直接查询**：接口没有 id 过滤参数且按帖子 id 倒序；传 `post_id` 时插件逐页跨页匹配
  （每页 50 条，最多翻 20 页 = 最近 1000 条），超出范围返回 `submission: null` 且 `search.truncated: true`，
  此时请翻页查看或到实研派 App「我的发布」确认。`search.pages` 是实际翻查页数（含首页），
  `search.scanned` 是实际逐条比对的条数（传入非默认分页时首页与重查页可能重叠计数）；筛选条件
  （status / post_type / site）同样作用于 `post_id` 检索，会缩短扫描范围。
- 投稿接口的响应 `data` 即新帖 id（正整数），插件解析为 `postId`；异常返回非正整数时归一为 `null`。
- 视频只支持 MP4，且受 OSS 直传签名 policy 限制（实测 20MB）。
- 标签只能从后端已有条目里选，不能创建新标签。
- 不支持视频自动截帧：视频帖必须显式提供封面。
- 不支持编辑 / 删除已发布帖子；请到 App 或后台操作。
- 平台接口没有公开文档，若平台改字段或接口路径，需要更新 `src/api.mjs` 后重新构建。
