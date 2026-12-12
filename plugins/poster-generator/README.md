# 海报生成

让 Bot 用 **poster_generator** 的 AI 为文章、视频和社交媒体生成**封面 / 海报**：按主题、文案、
补充要求、风格与尺寸出图，生成结果自动下载并保存到本机，可直接用于投稿，也可以在后续对话里
反复取用。

- 生成服务：[poster.kepcup.app](https://poster.kepcup.app)（poster_generator）；
- 登录账号：**poster_generator 自己的账号**（邮箱 + 密码），与实研派 / 其他应用无关；
- 插件独立调用 poster_generator 的登录、AI 生成、参考图与导出接口，不依赖宿主或第三方账号；
- 没有需要手填的 API token：登录成功后插件自己保存会话（`pg_session` token）。

> 接口与错误码的实测记录见 [API.md](./API.md)。上游没有公开版本承诺，平台升级时可能需要更新
> `src/api.mjs` 后重新构建。

## 安装与配置

1. 在扩展中心安装本插件（推荐安装 `pack` 产出的 `.kepcup`；开发目录含 `src/` 与测试，
   直接按文件夹安装会把它们一起带进安装目录）。
2. 打开「扩展中心 → 已安装 → 海报生成 → 管理」，添加一个海报条目：
   - **备注**：给这个条目起一个便于识别的名字（会出现在工具描述里），例如「主账号 · 小红书」；
   - **登录邮箱 / 登录密码**：poster_generator 账号的邮箱与密码。密码是敏感字段，只进 secrets。
3. 点条目下方的「登录」；出现绿色提示「登录成功，请点击下方保存按钮，完成账号添加」后保存。
4. 到 Bot 详情展开「插件」卡片，勾选该条目；Bot 才能使用这个条目生成海报。

一个账号一个条目；换账号时**必须同时重填新账号的密码**（只改邮箱会沿用旧账号的已存密码，
登录会失败）。会话 token 按邮箱哈希保存，应用重启后仍然有效；会话过期（7 天）或密码变更后
到管理界面重新登录。

> 如果宿主版本较旧、管理界面还没有「登录」按钮，插件仍会把 `login_with_password` 暴露给 Bot：
> 条目里保存好邮箱 / 密码后，让 Bot 直接登录即可（密码不会进入对话）。

## Bot 怎么用

条目绑定到 Bot 后，Bot 会看到六个内容工具：

| 工具 | 作用 |
|---|---|
| `get_poster_context` | 读取登录状态、账号、**完整参数说明**、尺寸预设、配额与本机已保存海报。生成前先调用 |
| `generate_poster` | 后台启动 AI 生成 + 导出，在调用预算内等待；成功即下载保存并返回图片 |
| `get_poster_status` | 继续等待 / 领取已提交的 job；已保存的 jobId 直接返回本地图片 |
| `list_saved_posters` | 列出本机已保存的海报（jobId、文件名、绝对路径、标题、尺寸、时间） |
| `get_saved_poster` | 按 jobId / 文件名取回已保存的图片 |
| `cancel_poster` | 取消尚未完成的 job（中止本地 AI 流 / 导出轮询） |

### 生成参数（Bot 会按这些字段与用户确认）

| 参数 | 必填 | 说明 |
|---|---|---|
| `title` | **是** | 海报主题 / 主标题（服务端 `theme`），≤120 字；建议 30 字以内 |
| `content` | 否 | 文案 / 正文 / 要点（服务端 `copy`），≤50000 字 |
| `requirement` | **是** | 补充要求（服务端 `instruction`）：必须出现的文字 / 信息、装饰元素、配色、氛围，≤1000 字 |
| `style` | 否 | 风格关键词，≤60 字：报刊编辑 / 瑞士网格 / 暗色信号 / 手写人文 / 高饱和波普 / 节庆红金 / 清新自然 / 极简单色 / 数据图谱 / 孔版拼贴 |
| `size_preset` | 否 | 尺寸预设，默认 `xhs-vertical`；见下表 |
| `purpose` | 否 | 用途，默认「发布封面」：文章封面 / 视频封面 / 活动海报 / 产品宣传等 |
| `reference_image` | 否 | 本机参考图绝对路径（png / jpg / webp，≤4MB）；插件先上传到当前海报账号 |
| `wait_seconds` | 否 | 本次调用最多等多少秒（0–35，默认 30）；0 = 只提交不等 |

> `requirement` 是**插件强制要求**（服务端 `instruction` 本身可选），用于保证 Bot 先与用户
> 确认画面要求；不传会被插件在本地拒绝。

`get_poster_context` 会返回同样的字段清单，并附带提问建议（例如「问用户准备发在哪里，再决定
尺寸」）。Bot 的典型流程：

1. 调 `get_poster_context`：确认已登录、看参数说明与最近保存的海报；
2. 按对话内容补齐主题、文案、补充要求、风格和发布渠道；用户没有风格想法时给 2–3 个具体方向；
3. 调 `generate_poster`：
   - 生成较快时直接返回 `succeeded` + 本地绝对路径 + 图片内容块；
   - 超过本次等待预算时返回 `pending` + `jobId`，Bot 再调 `get_poster_status` 继续等，
     **不会重复提交**；
4. 后续要再用这张图：`list_saved_posters` 找到路径，或 `get_saved_poster` 取回图片。

### 尺寸预设

| `size_preset` | 尺寸 | 适用 |
|---|---|---|
| `xhs-vertical` | 1080×1440 | 小红书 / 竖版海报（默认） |
| `xhs-note` | 1242×1660 | 小红书笔记长图 |
| `square-1080` | 1080×1080 | 方形海报 / 朋友圈 |
| `video-cover` | 1920×1080 | 视频封面 / B 站 |
| `classic-4-3` | 1200×900 | 文章封面 / 发布页横版 |
| `wechat-cover` | 900×383 | 公众号头图 |

## 图片保存在哪里

AI 生成完成后，插件把导出的 PNG 下载到自己的数据目录，**不依赖服务端的临时链接**：

```
{KEPCUP_HOME:-~/.kepcup}/plugin-data/io.kepcup/poster-generator/
  accounts/<邮箱 sha256 前 16 位>/posters/
    pjob_xxx-20261212-224200.png      # 图片（0600）
    pjob_xxx-20261212-224200.png.json # 元数据：jobId、标题、要求、风格、尺寸、保存时间、账号昵称
```

- 图片与 job 快照按邮箱哈希隔离：同一插件的多个账号（多个条目）互不可见。
- 生成成功 / 失败后 job 记录保留 7 天（便于回看）；`list_saved_posters` / `get_saved_poster`
  只读当前账号目录。
- **卸载插件会删除 `plugin-data/io.kepcup/poster-generator/` 下的会话、job 与已保存图片**；
  长期保留请把图片复制到其他目录。
- 图片绝对路径可以直接作为封面交给投稿 / 内容工具，或在对话里继续处理。

## 服务限制

- AI 生成：**20 次 / 天 / 账号**（服务端按 UTC 日界计数）；
- 图片导出：**20 次 / 天 / 账号**（与 AI 生成分开计数）；
- 参考图：单张 ≤4MB，只支持 png / jpg / webp；
- **每个海报条目（实例）** 最多同时跑 **3 个** job；同一账号的多个条目各自计数。
  服务端还有模型并发闸门，忙时返回 `model_busy`；
- AI 生成没有进度百分比，阶段只有排队 / 检索 / 生成 / 校验 / 渲染 / 下载；
- 每次生成会在 poster_generator 账号里创建一个**私有模板草稿**（可在编辑器里继续修改），
  以及一条 AI 生成记录。

## 登录与安全

- **密码只进 secrets**：`password` 字段声明 `sensitive: true`，只保存在宿主的 secrets 中；
  插件日志、工具参数、工具输出与审批卡都不含密码。密码会保留供再次登录（旧宿主 Bot 登录 /
  重新登录）使用，不会在登录后删除。
- **会话由插件自己保存**：登录成功后保存 `pg_session` token 到本机插件数据目录（`0600`，
  按邮箱哈希分文件）；插件自己的数据目录不写密码。工具输出只显示掩码邮箱与昵称。
- 登录工具 `login_with_password` 只在宿主拉起**登录临时进程**时可见（`KEPCUP_INSTANCE_LOGIN=1`）；
  普通实例进程在支持密码登录的宿主上只暴露内容工具。旧宿主没有密码登录 UI 时，插件把
  `login_with_password` 暴露给 Bot，对话里也能登录（账号 / 密码仍来自条目，不让用户粘贴）。
- 所有 HTTP 请求都在本地 MCP 子进程里用 Node `fetch` 发出，不经过渲染层，因此没有 CORS /
  HttpOnly Cookie 限制；请求只发往配置的海报服务 origin。
- 生成内容会进入 poster_generator 的账号生成记录 / AI 审计（按服务端策略保留）。不要把
  不该给海报服务处理的内容发给它。
- 参考图会上传到当前海报账号；未被设计稿关联的参考图由服务端在 24 小时后机会式清理。
  只传用户**明确提供**的图片，不要根据提示词猜本机路径（避免把无关截图 / 照片上传出去）。

## 构建与发布

```sh
cd plugins/poster-generator
node build.mjs                     # 构建 server.mjs + mcp/poster-generator.mcpb
cd ../..
node packages/app-validator/dist/cli.js validate plugins/poster-generator
node packages/app-validator/dist/cli.js pack plugins/poster-generator --out /tmp/poster-generator.kepcup
```

- `src/`、`build.mjs`、`test/`、`mcp/manifest.json` 不进入 `.kepcup`；包里包含 `.mcpb`、
  README / NOTICE / API.md（API 参考随包发布）。
- 只跑测试 / 校验时可用 `node build.mjs --no-zip`（不依赖系统 `zip`，测试脚本会自动调用）。
- 升版本时同步改 `plugin.json`、`mcp/manifest.json`、`package.json` 与 `src/main.mjs` 的
  `SERVER_VERSION`；`build.mjs` 会检查版本、实例字段、env 注入与代码读取是否一致。
- 本地联调可用环境变量覆盖：`POSTER_GENERATOR_BASE`（海报服务地址）、
  `POSTER_GENERATOR_STATE_DIR`、`POSTER_GENERATOR_DEBUG=1`。

## 已知限制

- 只支持 poster_generator 已开放的 AI / 导出接口；不能指定模型、seed 或精确设计方向 id。
- 生成要求里不要写真实品牌 logo、明星肖像或大段文字；容易触发校验失败。
- 导出接口没有取消端点；`cancel_poster` 只中止本地轮询，服务端任务可能仍会完成。
- 每日 AI / 导出各有 20 次配额；失败任务也会消耗 AI 配额。
- 上游接口没有公开文档与版本承诺，平台改字段 / 路径时需要更新 `src/api.mjs` 后重新构建。
