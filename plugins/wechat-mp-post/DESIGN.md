# `wechat-mp-post` 插件设计文档

插件 id：`io.kepcup/wechat-mp-post` ｜ 版本：`0.1.0` ｜ 目录：`plugins/wechat-mp-post/`

本插件让 KepCup Bot 把文章按公众号要求排版成 **HTML（内联样式）**，调用微信公众平台官方服务端接口保存为指定公众号的**草稿**，在用户确认后**提交发布**。支持添加多个公众号条目并分别绑定给不同 Bot；AppSecret 只保存在宿主密钥库并通过环境变量注入进程。

---

## 1. 需求梳理（用户原话 → 拆解）

> 用户原话（2026-12-16）：  
> 「需要开发一个 微信公众号 投稿 的功能，这个功能微信官方是支持的，你先调研一下确认实施方案，插件同样要支持添加多个公众号的支持，同时插件的系统提示词中要明确说明，微信公众号文章内容可以使用HTML，但样式一定要是內联，不能使用 class，投稿内容要求使用HTML，注意问题：由于微信有明暗风格，主体文字颜色不能自己设置，让微信自己设置，其它需要设置颜色的文字，也要确保在亮色、暗色两种背景下文字都要能显眼的显示；必须对排版做必要的美化，例如章节标题可以选择大号、加粗字体，添加必要的装饰细节等，引用、代码片段、强调内容等，都可以给出必要的美化，你可以搜索一些 公众号 排版指南等文章作为参考，当然同时要明确告知 Bot 指南只是建议，可以根据内容做自定义美化，不是必须要遵守指南。梳理一下我前文的描述，然后创建这个插件，完成之后我在本地安装先测试。」

| # | 需求 | 落点 |
|---|---|---|
| R1 | 使用微信官方-supported 的投稿方式，先调研确认方案 | 官方服务端接口：草稿箱 `draft/*` + 正文图片 `media/uploadimg` + 永久素材 `material/add_material` + 发布 `freepublish/*`（见 `API.md`） |
| R2 | 支持添加多个公众号 | `instances: ["mcp"]` + mcpb 实例模板，每条实例 = 一个公众号（备注 / AppID / AppSecret / 默认作者）；token 缓存按 AppID 隔离；工具描述带「当前公众号：<备注>」 |
| R3 | 插件的系统提示词明确说明：内容用 HTML、样式必须内联、不能用 class | `skills/wechat-mp-post/SKILL.md` 的 `description`（进入 `<skills>` 系统提示段）+ 正文硬性规则 + 工具 description（`validate_content` / `create_draft` / `update_draft`） |
| R4 | 投稿内容要求使用 HTML | `validateHtml` 把无标签 / Markdown 判为 error（`not_html` / `markdown_detected`），`create_draft` 拒绝创建草稿 |
| R5 | 微信有明暗风格：主体文字颜色不能自己设置 | SKILL 硬性规则 + `validateHtml` 报错 `body_color_set`（外层容器）/ `body_text_color`（普通段落），`create_draft` 拒绝；排版范式正文容器不写 `color` |
| R6 | 其它需要设色的文字要确保亮色、暗色背景下都显眼 | SKILL 给颜色策略与验算过的参考色；`validateHtml` 对每个 `color` 计算白底与暗底（≈`#181818`）WCAG 对比度，低于 3:1 警告、低于 2.2:1 强警告、纯黑 / 纯白提示；返回 `colors` 报告 |
| R7 | 必须做必要排版美化：章节标题大号加粗 + 装饰细节、引用、代码、强调等 | SKILL「排版范式」给可直接套用的 inline style 组件（容器、章节标题、段落强调、引用块、代码块、行内代码、列表、图片图注、分割线）；`validateHtml` 在无任何内联样式时警告 `no_inline_style` |
| R8 | 搜索公众号排版指南作参考；明确告知「指南只是建议，可按内容自定义美化，不是必须遵守」 | SKILL 顶部与 `references/layout-guide.md` 均显式声明「指南只是建议」；`get_account_context` 的 `contentRules.guideNote` 也重复声明 |
| R9 | 创建插件，用户在本地安装先测试 | 产出 `mcp/wechat-mp-post.mcpb` + `.kepcup` 安装包（`dist/`），未 commit / 未发布市场 |

---

## 2. 方案结论

### 2.1 插件形态

**技能贡献（排版规范 / 行为规范） + `instances: ["mcp"]` + `contributions.mcp` 的 mcpb 实例模板（node/stdio） + `contributions.skills`**

理由（已核对仓库代码与同类插件）：

- 本地 MCPB（`kind: "mcpb"`）是宿主唯一允许在本地跑自定义代码的插件形态（`HOW-TO-CREATE-A-PLUGIN.md` §1 / §4.3）；进程是普通 Node 子进程，直接用全局 `fetch` 调 `https://api.weixin.qq.com`，**不需要改 core**。
- `instances: ["mcp"]` + `instanceFields` 让用户在扩展中心「管理」里添加多个条目（每个条目一个公众号），分别绑定给不同 Bot；每个条目由宿主拉起独立的 MCPB 实例进程，字段经 `user_config` 注入环境变量，`sensitive: true` 的 AppSecret 只进宿主 secrets（`secret:env:...`），不落非敏感配置、不回显。
- `contributions.skills` 的技能会按 Bot 启用集注入 `<skills>` 系统提示段（`plugin://io.kepcup/wechat-mp-post/wechat-mp-post`），SKILL.md 全文在 Bot 可按需读取的技能目录里。**不需要 core 新增「系统提示词」机制**：关键硬规则写进 SKILL.md frontmatter `description`（始终在系统提示里可见），完整规则与范式写进正文，工具 description 里再点明一次。
- 同构成品：`plugins/shiyanpai-post`（mcpb 实例模板 + 本地状态目录 + 工具描述带备注）、`plugins/mcp-aliyun-ops`（mcpb + skills）、`plugins/mcp-nocobase`（DESIGN 结构）。

### 2.2 多公众号实例与账号字段

| 字段 | key | 类型 | 必填 | 敏感 | 说明 |
|---|---|---|---|---|---|
| 备注 | `note` | string | 否 | 否 | 出现在每个工具 description 前缀「当前公众号：<备注>」；多公众号时 Bot 据此确认目标 |
| AppID | `appId` | string | 是 | 否 | `wx` 开头；工具输出只显示脱敏值（前 4 后 4，如 `wx12****cdef`） |
| AppSecret | `appSecret` | string | 是 | **是** | 宿主注入环境变量 `WECHAT_MP_APP_SECRET`；只存 secrets；不写日志 / 输出 / 错误消息 |
| 默认作者 | `defaultAuthor` | string | 否 | 否 | `create_draft` / `update_draft` 未传 `author` 时使用（≤16 字） |

`plugin.json` 的 `instanceFields` 与 `mcp/manifest.json` 的 `user_config` / `server.mcp_config.env` 由 `build.mjs` 做三向一致性校验，缺一项直接构建失败。

### 2.3 工具清单与审批风险

宿主按工具名与注解分级（`packages/shared/src/policy/risk.ts`）：`readOnlyHint: true` 且名字无写动词 → 只读免审批；名字命中写动词 / `readOnlyHint: false` → write（每次确认）；`destructiveHint: true` → destructive（每次确认、卡片警示）。

| 工具 | 类型 | 风险档 | 作用 |
|---|---|---|---|
| `get_account_context` | 读 | read | 当前条目备注 / 脱敏 AppID / 默认作者、token 缓存状态、连通性（`draft/count`）、IP 白名单错误指引、正文规范与流程摘要 |
| `validate_content` | 读 | read（本地，不联网） | 标题 / 作者 / 摘要长度、HTML 规则、内联样式、颜色亮度对比、本机图片格式 / 大小 |
| `upload_content_image` | 写 | write | 正文图片上传（`media/uploadimg`），本机绝对路径 / data URI，jpg/png <1MB |
| `upload_cover_image` | 写 | write | 封面上传永久素材（`material/add_material?type=image`），返回 `thumb_media_id` |
| `create_draft` | 写 | write | 创建图文草稿（自动上传正文图片并替换 src、自动上传封面）；校验 errors 时拒绝 |
| `get_draft` | 读 | read | 按 `media_id` 查草稿详情（可选返回正文） |
| `list_drafts` | 读 | read | 草稿列表（`draft/batchget`，count 1–20） |
| `update_draft` | 写 | write | 更新草稿（`draft/update`，整篇覆盖） |
| `delete_draft` | 写 | destructive | 删除草稿（不可撤销） |
| `publish_draft` | 写 | destructive | 提交发布（`freepublish/submit`），描述写明公开 / 不可撤回 / 需用户确认 / 可能审核失败 |
| `get_freepublish_status` | 读 | read | 发布状态（`freepublish/get`，publish_status 0–6 映射说明）。名字不含独立写动词 `publish`，不会被宿主风险规则按名字否决为 destructive |
| `list_published` | 读 | read | 已发布列表（`freepublish/batchget`） |

未包含（有意留白）：`freepublish/delete`（删除已发布文章，风险高且非需求）、`draft/switch`（官方废弃）、图片消息 `newspic` / 多图文草稿（首版聚焦单篇图文）。

### 2.4 关键流程（与 SKILL.md 一致）

`get_account_context` → 生成 HTML → `validate_content` → `create_draft` → `get_draft` 复核 → 向用户复述目标公众号 + 标题并确认 → `publish_draft` → `get_freepublish_status`。

---

## 3. 微信官方能力调研结论（摘要；详见 `API.md`）

- **token**：官方推荐稳定版 `POST /cgi-bin/stable_token`（普通模式有效期内复用；`force_refresh: true` 刷新且每天限 20 次 / 间隔 30s）；有效期 7200 秒；与旧 `cgi-bin/token` 隔离。插件按 AppID 缓存到本机 0600 文件，遇 40001 等失效码清缓存 + 强制刷新重试一次。
- **草稿**：`draft/add` 单篇图文（`articles` 数组）；标题 ≤32 字、作者 ≤16 字、摘要 ≤120 字、正文 <2 万字符且 <1MB；`thumb_media_id` 对 `news` 必填且必须是永久素材；正文外部图片 URL 会被过滤。`draft/get / update / delete / batchget / count` 按官方字段实现（`update` 的 `articles` 是对象）。
- **正文图片**：`media/uploadimg`，jpg/png，**<1MB**，返回 `mmbiz.qpic.cn` URL，不占 10 万永久素材额度。
- **封面**：`material/add_material?type=image`（永久素材），jpg/png/bmp/gif，**≤10MB**；返回 `media_id` 作 `thumb_media_id`。
- **发布**：`freepublish/submit` → `publish_id` 只代表任务提交成功；`freepublish/get` 的 `publish_status`：0 成功 / 1 发布中 / 2 原创失败 / 3 常规失败 / 4 平台审核不通过 / 5 成功后已删除 / 6 成功后系统封禁。`freepublish/batchget` 列已发布。不使用 `message/mass/*` 群发接口。
- **权限门槛**：官方标注发布能力适用「公众号：仅认证、服务号：✔」，且 **2025 年 7 月起个人主体账号、企业主体未认证账号及不支持认证的账号会被回收发布接口调用权限**（`48001`）。未认证账号仍可创建草稿。获取 token 需要把本机出口 IP 加入公众号后台 IP 白名单（`40164` 会返回当前出口 IP）。
- **暗色模式**：官方只有网页（H5）DarkMode 适配文档；公众号文章正文不能用 `<style>` / 媒体查询，只能靠内联样式与颜色策略规避。插件按「主体不设色 + 局部颜色双背景对比 ≥3:1 + 不设固定白底 + 深色块自带深底浅字」落地，并在 `validate_content` 中自动检查。
- **文档确认 vs 真机验证**：以上接口字段、长度 / 大小限制、错误码、权限范围均为官方文档确认；自动化测试全部基于本地 mock 微信接口。真实公众号的草稿链路已由用户真机测试通过（2026-12-16）；接口发布（需已认证账号）与手机微信暗色模式下的实际渲染未单独真机验证。

官方链接见 `API.md` 各节与文末；核心入口：
- 稳定版 token：<https://developers.weixin.qq.com/doc/subscription/api/base/api_getstableaccesstoken>
- 新增草稿：<https://developers.weixin.qq.com/doc/subscription/api/draftbox/draftmanage/api_draft_add.html>
- 正文图片：<https://developers.weixin.qq.com/doc/subscription/api/notify/message/api_uploadimage.html>
- 上传永久素材：<https://developers.weixin.qq.com/doc/subscription/api/material/permanent/api_addmaterial.html>
- 发布草稿：<https://developers.weixin.qq.com/doc/subscription/api/public/api_freepublish_submit.html>
- 发布状态：<https://developers.weixin.qq.com/doc/subscription/api/public/api_freepublish_get.html>
- 发布能力指南（权限回收说明）：<https://developers.weixin.qq.com/doc/subscription/guide/product/publish.html>
- 接口限制：<https://developers.weixin.qq.com/doc/subscription/guide/dev/api/limit.html>

---

## 4. 正文校验规则（`src/html.mjs`）

**errors（阻止创建草稿）**：空正文；≥2 万字符 / ≥1MB；无任何 HTML 标签（`not_html`）；疑似 Markdown（`markdown_detected`）；`class` 属性；`<style>`；`<link>`；`<script>`；`iframe/object/embed/form`；事件属性（`on*`）；`javascript:` 链接；**主体容器设 `color`（`body_color_set`）与普通段落直接设 `color`（`body_text_color`）**；图片缺 `src` / 相对路径 / 本机或 data 图片读取失败或格式大小不符；标题 / 作者 / 摘要超长、原文链接非法。

**warnings（建议修正，透明返回）**：无任何内联样式；文字颜色对白底 / 暗底对比不足（<3:1 提示、<2.2:1 强提示）；纯黑 / 纯白文字；接近纯白的固定背景（暗色模式风险）；外部 http(s) 图片 URL；残留 Markdown 语法；未填摘要（微信抓取前 54 字）。

**颜色报告**：每个设色元素给出 `{ tag, color, light, dark, background }`（自身 / 继承背景时给出对背景的对比度）。主体容器 / 普通段落设色是 error，会阻止创建草稿；对比度不足仍是 advisory warning，不阻止创建草稿（便于自定义美化），但 SKILL 要求 Bot 先看报告。

---

## 5. 安全与凭据边界

- AppSecret：实例 `sensitive: true` → 宿主 secrets → 注入进程 env `WECHAT_MP_APP_SECRET`；插件不写盘、不写日志；错误消息与结果统一经 `redactSecrets` / `api.redact` 把 AppSecret 与当前 token 替换成 `[REDACTED]`。
- access_token：只缓存在 `{KEPCUP_HOME:-~/.kepcup}/plugin-data/io.kepcup/wechat-mp-post/token-<sha256(appId)前24位>.json`（0600，目录 0700，原子写入，不含 AppSecret）；按 AppID 隔离；错误 / 输出不包含 token；测试断言输出与缓存文件均不含密钥。
- AppID 脱敏：工具输出只展示 `前4****后4`。
- 图片：只读本机绝对路径（`file://` / 盘符路径）与 data URI；**不下载远程图片**（拒绝 `http(s)` 作为上传源，避免 SSRF）；按文件头识别真实格式并校验大小。
- 写操作：发布 / 删除为 destructive；`publish_draft` 描述明确要求先向用户复述并取得明确同意；发布后仍可能被平台审核拒绝。
- 正文校验只提示、不改写用户 HTML（不做破坏性清洗）；图片替换只替换 `<img src>`。

---

## 6. 文件结构

```
plugins/wechat-mp-post/
  plugin.json              清单（mcpb 模板 + 实例字段 + skill）
  icon.svg                 原创图标
  mcp/manifest.json        内嵌工具包清单（user_config 镜像实例字段）
  mcp/wechat-mp-post.mcpb  构建产物（已打进插件包）
  src/
    main.mjs               MCP stdio server + 12 个工具 + 参数校验
    api.mjs                微信官方接口客户端（stable_token / 草稿 / 素材 / 发布）
    lib.mjs                常量、ToolError、错误码指引、脱敏、发布状态映射
    html.mjs               HTML / 元数据 / 颜色对比度校验、图片提取替换
    images.mjs             图片来源读取、文件头识别、大小格式限制
    session.mjs            token 本机缓存（按 AppID，0600）
  skills/wechat-mp-post/
    SKILL.md               系统提示词 / 行为规范 / 硬性规则 / 排版范式
    references/layout-guide.md  排版参考指南（明确为建议）
  test/
    html.test.js           13 个单元用例（校验 / 图片 / 脱敏 / 缓存）
    integration.test.js    13 个端到端用例（MCP stdio + mock 微信接口）
  build.mjs                校验清单一致性 + esbuild 单文件 + 确定性 zip
  README.md                用户使用与构建说明
  DESIGN.md                本文件
  API.md                   微信官方接口调研记录
  NOTICE.md                来源声明
  dist/wechat-mp-post-0.1.0.kepcup  打包产物
```

---

## 7. 测试与验证

- `node --test test/html.test.js test/integration.test.js`：26/26 通过（13 单元 + 13 端到端）。集成测试用本地 HTTP mock 模拟微信接口，通过 MCP SDK 真实拉起构建后的 `server.mjs`。
- 覆盖：token 获取 / 磁盘缓存 / 重启复用 / 过期刷新 / 40001 强制刷新重试一次；多实例隔离（同 stateDir 不同 AppID 的 token / 备注 / 撮合互不串）；HTML 校验（class / `<style>` / 外链 / 脚本 / Markdown / 非 HTML / 主体容器与普通段落设色为 error 且 create_draft 拒绝 / 对比度 warning / 纯白背景 / 自定义美化不误伤）；正文本机路径 + data URI 图片上传与 src 替换；封面上传永久素材；草稿创建 / 查询 / 列表 / 更新 / 删除；发布 / 状态（成功、发布中、审核不通过）/ 已发布列表 / 48001；40164 IP 白名单指引；敏感信息不回显（含上游 errmsg 恶意回显密钥的场景）；缺配置与错误 AppID。
- `node packages/app-validator/dist/cli.js validate plugins/wechat-mp-post` 结果与 `.kepcup` 打包 sha256 见交付报告。

## 8. 未实测项（需真机测试确认）

1. 真实公众号的发布接口调用（`freepublish/submit` / `freepublish/get` / `freepublish/batchget`）与认证门槛；草稿链路已真机测试通过（2026-12-16）。
2. 微信公众号 IP 白名单保存后的生效时间与 VPN 切换出口 IP 的实际提示。
3. 手机微信亮色 / 深色模式下实际排版与颜色表现（特别是引用块半透明底、代码块深底浅字、图注 `#6b7280`）。
4. `update_draft` 未传 `thumb_media_id` 时微信是否保留原封面（官方字段为可选，行为未实测，工具描述已提示完整传入）。
5. `freepublish/get` 的实际完成耗时（发布可能为异步，建议 300 秒后再查）。
