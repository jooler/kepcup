# 实研派投稿

让 Bot 把**图文帖**投稿到实研派管理后台（`admin.shiypai.com`）：标题、简介、封面、Markdown 正文与标签。
每个「投稿条目」有自己的 API token、默认作者、默认站点与预填字段；API token 只保存在本机钥匙串，
不写入数据库、日志或模型上下文。

> 使用的是实研派后台内部接口（`/prod/admin/api/*`），不是公开 API。平台改版时行为可能变化；
> 本插件把请求集中在 `src/api.mjs`，便于跟随调整。

## 安装与配置

1. 在扩展中心安装本插件（推荐安装 `pack` 产出的 `.kepcup` 文件；开发目录含 `src/`
   与测试，直接按文件夹安装会把它们一起带进安装目录）。
2. 打开「扩展中心 → 已安装 → 实研派投稿 → 管理」，添加一个投稿条目：
   - **备注**：便于识别的名字，Bot 会在工具描述里看到；
   - **API token**：见下；
   - **默认发布用户**：昵称 / 手机号 / 用户ID；
   - 可选：默认站点（首页 / 市集）、默认标题、默认简介、默认封面、默认标签、默认正文。
   一个插件可以添加多个条目（不同账号、不同作者或不同站点各一条）。
   「备注名」是插件列表 / Bot 绑定处显示的名称；「备注」会传给 Bot（工具描述与投稿上下文），
   多条目的场景建议两个都填。
3. 到 Bot 详情展开「插件」卡片，勾选该条目；Bot 才能使用这个条目投稿。
4. `submit_post` 是 destructive 工具：本地安装（developer 级）下宿主默认每次调用都请求确认，
   且不能放宽为自动执行；只读的 `get_submission_context` / `list_tags` 不需要确认。

### 获取 API token

API token 由实研派后台提供。拿到后粘贴到条目的 **API token** 字段；插件只把它保存在本机钥匙串。

API token 有有效期。过期后投稿会返回「API token 已失效」，更新条目里的 token 即可。
API token 等同于后台访问凭据，请只保存在本机，不要发到对话里。

## Bot 怎么用

条目绑定到 Bot 后，Bot 会看到三个工具：

| 工具 | 作用 |
|---|---|
| `get_submission_context` | 读取字段说明、条目预填值、仍缺的必填项、当前站点可用标签、API token 状态。**投稿前先调用** |
| `list_tags` | 列出首页 / 市集当前可用标签 |
| `submit_post` | 发布图文帖（需要审批） |

典型流程：

1. Bot 调 `get_submission_context`，看到「默认作者、默认站点首页、缺 title / content / cover」；
2. Bot 根据对话内容写标题、简介与 **Markdown 正文**，选封面（或用户给图）；
3. Bot 调 `submit_post`，传入 `title`、`summary`、`content_markdown`、`cover`、`tags`；
4. 用户批准后，插件把 Markdown 转成 HTML、把本机图片上传到平台图床、发布；
5. 返回 `postId`。帖子进入平台「敏感词 + 图片审核 + 人工审核」，通过后才在 App 展示。

### 正文

- 推荐 `content_markdown`（GFM）：支持标题、列表、表格、代码块、引用、链接、图片；
  服务端用 `marked` 转 HTML，再用 `sanitize-html` 按白名单清洗标签、属性与链接协议
  （脚本 / iframe / `on*` / `javascript:` 都会被移除）。
- 进阶可用 `content_html` 直接传 HTML；与 `content_markdown` 二选一。
- 图片两种写法：
  - `![说明](https://…)`：公网图片原样保留；
  - `![说明](/Users/you/workspace/figure.png)`：本机绝对路径，插件读取后上传到实研派 OSS，
    再替换成平台 URL。支持 png / jpg / webp / gif / bmp / tiff，单张 ≤20MB。
- 封面：`cover` 传 http(s) URL、`data:` URI 或本机绝对路径；不传时用条目默认封面，或用正文第一张图。

### 标签与站点

- 「默认正文」是单行文本，建议 ≤8K 字符（它会作为启动环境变量传给本地服务；长正文请让 Bot 在投稿时提供）。
- 标签用**名称**或 **id**（优先用 id，名称里可能含空格 / 表情），数组或逗号分隔字符串均可；
  必须是当前站点已有的标签，未知标签会报错并列出可用标签。不传时用条目默认标签。
- 站点：`首页`（`publishSite=1`，标签组 `tagType=2`）或 `市集`（`publishSite=2`，`tagType=3`）。
  不传时用条目默认站点；切换站点会换标签组。

## 安全边界

- **API token 只进密钥链**：条目字段标了 `sensitive`，宿主写入 SecretsService；启动 MCP 进程时经
  `secret:env:` 注入。工具参数、工具输出、审批卡、日志都不含 API token。
- **发布需要审批**：`submit_post` 命中写动词，风险档为 destructive；无人值守下不会静默发布。
- **内容清洗**：Markdown 转出的 HTML 与 `content_html` 都经 `sanitize-html` 白名单清洗：
  只保留文章需要的标签/属性，链接仅允许 http(s)/mailto，内联样式只允许对齐/颜色/字号等
  安全子集；脚本、iframe、事件属性与 `javascript:` 协议都会被移除。平台侧仍会做自己的审核。
- **不需要 CORS 例外**：所有 HTTP 请求都在本地 MCP 子进程里用 Node `fetch` 发出，渲染层不直连
  `admin.shiypai.com`。
- **远程图片不代下载**：正文/封面里的 `http(s)` 图片原样交给平台渲染，避免模型把本机内网地址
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
- 只跑测试/校验时可用 `node build.mjs --no-zip`（不依赖系统 `zip`，测试脚本会自动调用）。
- `build.mjs` 会校验 `plugin.json` 的 `instanceFields` 与 `mcp/manifest.json` 的 `user_config`
  同键、同类型、同 `sensitive` / `required`；改字段时两处一起改。
- 升版本时同步改 `plugin.json`、`mcp/manifest.json` 与 `src/main.mjs` 的 `SERVER_VERSION`；
  `build.mjs` 会检查前两者一致。

## 已知限制

- P0 只支持**图文帖**；视频帖（视频文件、宽高、需求说明 / 金额 / 需求图片）后续版本再加。
- 不支持编辑 / 删除已发布帖子；请到后台操作。
- 后台接口没有公开文档，若平台改字段或接口路径，需要更新 `src/api.mjs` 后重新构建。
- 作者必须是后台能搜到的真实用户；搜索有多个同名结果时请用手机号或用户ID。
